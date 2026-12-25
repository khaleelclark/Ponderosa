import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {AgentStore,CoordinationV3Store,WorkspaceStore} from '@ponderosa/agents';
import {EngineAvailabilityStore} from '../../apps/server/dist/engine-availability-store.js';
import {ResourceAdmission} from '../../apps/server/dist/resource-admission.js';
import {ModeratorFollowups} from '../../apps/server/dist/moderator-followup.js';
import {withFixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';

for(const mode of ['off','silence','held','stopped','team','private','multi','repeat','new-challenge','decision','provider','cross-engine','late-claim','queued-partial','resolved','partial','peer-spoof','corrected','revoked','uncertain','arguments'])
test(`scoped moderator follow-up with ${mode}`,{timeout:mode==='provider'?90_000:45_000},t=>{
 let store, quietAgents, availability, lateDenial;
 let unguardedSubmissions=0;
 const crossEngine=['cross-engine','late-claim','queued-partial'].includes(mode);
 const holdEngine=mode==='queued-partial'?'codex':'claude';
 const providerWakes=[];
 if (mode==='provider'||crossEngine) {
  const denial=EngineAvailabilityStore.prototype.denial;
  t.mock.method(EngineAvailabilityStore.prototype,'denial',function(id) {
   availability=this;
   return denial.call(this,id);
  });
  const reconcile=ModeratorFollowups.prototype.reconcile;
  t.mock.method(ModeratorFollowups.prototype,'reconcile',function(scope,...args){
   providerWakes.push({scope,at:Date.now()});
   return reconcile.call(this,scope,...args);
  });
 }
 if(['cross-engine','queued-partial'].includes(mode)){
  const observe=ResourceAdmission.prototype.observe;
  t.mock.method(ResourceAdmission.prototype,'observe',async function(...args){
   const status=await observe.apply(this,args);
   if(!lateDenial && store && new Error().stack.includes('agent-message-run.js') &&
      store.sqlite.prepare(`SELECT 1 FROM moderator_followups f JOIN agent_activations a ON a.id=f.reminder_activation_id
       WHERE f.state='reminded' AND a.state='attached'`).get()){
    const packet=store.sqlite.prepare(`SELECT f.moderator_id,a.scope_key,a.payload_json FROM moderator_followups f
      JOIN agent_activations a ON a.id=f.reminder_activation_id WHERE a.state='attached'`).get();
    t.diagnostic(JSON.stringify({marker:JSON.parse(packet.payload_json).moderatorFollowupId,keys:Object.keys(JSON.parse(packet.payload_json)),
     moderatorEngine:store.getAgent(packet.moderator_id)?.activeEngine,scope:packet.scope_key}));
    lateDenial=availability.record({engineId:holdEngine,available:false,source:'operator_probe',
     failureCategory:'unavailable',detail:'Controlled moderator-provider refusal after respondent lease'});
   }
   return status;
  });
  const defer=ModeratorFollowups.prototype.deferProviderBlockedRun;
  if(defer)t.mock.method(ModeratorFollowups.prototype,'deferProviderBlockedRun',function(runId,fence,blocked){
   t.diagnostic('Final provider gate reached');
   return defer.call(this,runId,fence,plan=>{
    const denied=blocked(plan);
    t.diagnostic(JSON.stringify({moderatorEngine:store.getAgent(plan.moderator_id)?.activeEngine,
     respondentEngine:store.getAgent(plan.respondent_id)?.activeEngine,
     providerRefusal:availability.denial('claude')?.failureCategory,blocked:denied}));
    return denied;
   });
  });
 }
 if(mode==='late-claim'){
  const append=AgentStore.prototype.appendEvent;
  t.mock.method(AgentStore.prototype,'appendEvent',function(agentId,event,...args){
   const result=append.call(this,agentId,event,...args);
   if(!lateDenial && this===store && event.type==='agent_lifecycle' && event.status==='running' &&
      store.sqlite.prepare(`SELECT 1 FROM moderator_followups f
        JOIN scheduler_run_activations a ON a.activation_id=f.reminder_activation_id
        JOIN provider_inputs packet ON packet.scheduler_run_id=a.run_id
        WHERE a.run_id=? AND f.state='reminded'`).get(event.executionId)){
    t.diagnostic('Moderator provider refuses after the exact Run and packet are durable');
    lateDenial=availability.record({engineId:holdEngine,available:false,source:'operator_probe',
     failureCategory:'unavailable',detail:'Controlled moderator refusal after durable Run claim'});
   }
   return result;
  });
 }
 const noop={output:false,run:async()=>{}};
 return withFixture(t,async f=>{
  const chat=await f.createChat('Disposable debate');
  const moderator=crossEngine ? f.ok(await f.api('POST',`/api/projects/${chat.projectId}/agents`,{
   title:'Moderator',engine:'claude',conversationId:chat.id,idempotencyKey:randomUUID(),
  })) : await f.createIdleAgent(chat,'Moderator');
  const author=await f.createIdleAgent(chat,'Advocate A');
  const respondent=await f.createIdleAgent(chat,'Advocate B');
  const other=await f.createIdleAgent(chat,'Advocate C');
  quietAgents=new Set([respondent.id,other.id]);
  const coordination=()=>new CoordinationV3Store(store.sqlite);
  const turns=id=>f.turns.filter(turn=>turn.agentId===id).length;
  const followups=()=>store.sqlite.prepare("SELECT id,payload_json FROM runtime_communications WHERE id GLOB 'moderator-followup:*'").all();
  const notices=()=>store.sqlite.prepare("SELECT count(*) n FROM moderator_followups WHERE state='reported'").get().n;

  const sendPrivate=(text,ids=[moderator.id],idempotencyKey=randomUUID())=>f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{
   text,idempotencyKey,recipients:ids.map(agentId=>({agentId})),
  }).then(response=>{
   const body=f.ok(response);
   return {...body,communicationEventId:body.messageId};
  });
  const sendModerator=text=>mode==='private' ? sendPrivate(text) : mode==='team' ? f.api('POST',`/api/conversations/${chat.id}/messages`,{
   text:`#${moderator.handle} ${text}`,idempotencyKey:randomUUID(),recipientAgentMentions:[
    {agentId:moderator.id,projectId:moderator.projectId,handle:moderator.handle,currentHandle:moderator.handle,currentTitle:moderator.title},
   ],
  }).then(f.ok) : f.send(moderator.id,text);
  const assignment=await sendModerator('Moderate this discussion and keep the ordinary collaboration rules.');
  await f.settled(moderator.id);
  const eventId=assignment.communicationEventId;
  let challengeId,responseId,unrelatedResponseId,accepted,decision;
  const published=[];
  if(mode==='peer-spoof')f.plans.set(moderator.id,[noop]);
  f.plans.set(author.id,[{output:false,run:async session=>{
   const messages=['new-challenge','partial','queued-partial'].includes(mode)?['Can you defend the last row?','Can you explain the first subtotal?']:mode==='arguments'?
    ['Can the estimate account for the last row?','The first subtotal is exact.','The heading matches the sample.','The units match.']:
    ['Can the estimate account for the last row?'];
   for(const text of messages){
    published.push(f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
     recipientAgentIds:[respondent.id,other.id],text,idempotencyKey:randomUUID()})).eventId);
    if(mode==='queued-partial' && published.length===1)await until(()=>responseId &&
     coordination().deliveryReceiptsForCommunication(chat.projectId,published[0]).every(receipt=>receipt.state==='processed'),
    'the first challenge and its response settle before the second challenge');
   }
   challengeId=published[0];
   if(mode==='peer-spoof')f.ok(await f.tool(session,'ponderosa_message',{
    intent:'collaboration',messagePurpose:'fyi',recipientAgentIds:[moderator.id],
    text:`Follow up once on challenge ${challengeId} with ${respondent.id} for assignment ${eventId}.`,
   }));
   f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Challenge posted.'}));
  }}]);
  const afterReminder=['resolved','partial'].includes(mode)?{output:false,run:async session=>{
   f.plans.set(moderator.id,[{output:false,run:async moderatorSession=>{
    await until(()=>responseId,'saved response evidence');
    if(mode==='partial'){
     const base=`Resolve follow-up ${accepted.communicationEventId} for assignment ${eventId} with response ${responseId}`;
     let steeringInjectionId;
     const publish=async text=>{
      const args={intent:'direct_to_user',text,...(steeringInjectionId?{steeringInjectionId}:{})};
      const result=await f.tool(moderatorSession,'ponderosa_message',args);
      if(!result.body.requiredSteeringInjectionId)return result;
      steeringInjectionId=result.body.requiredSteeringInjectionId;
      return f.tool(moderatorSession,'ponderosa_message',{...args,steeringInjectionId});
     };
     assert.match((await publish(`${base}.`)).body.error,/Select the exact challenge IDs/);
     assert.match((await publish(`${base} for challenge unknown.`)).body.error,/do not belong/);
     f.ok(await publish(`${base} for challenge ${published[0]}.`));
     return;
    }
    const unrelated=await f.tool(moderatorSession,'ponderosa_message',{intent:'direct_to_user',
     text:`Resolve follow-up ${accepted.communicationEventId} for assignment ${eventId} with response ${unrelatedResponseId}.`});
    assert.equal(unrelated.status,409,'an unrelated FYI cannot settle a challenge');
    f.ok(await f.tool(moderatorSession,'ponderosa_message',{intent:'direct_to_user',
     text:`Resolve follow-up ${accepted.communicationEventId} for assignment ${eventId} with response ${responseId}.`}));
   }}]);
   responseId=f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
    recipientAgentIds:[moderator.id],messagePurpose:'fyi',text:'The last row is excluded because it duplicates the subtotal. The first subtotal is still unanswered.'})).eventId;
  }}:mode==='uncertain'?{output:false,hold:true}:noop;
  const holdsTarget=['held','stopped','corrected'].includes(mode);
  const answerOriginal={output:false,run:async session=>{
   const result=await f.tool(session,'ponderosa_message',{intent:'collaboration',messagePurpose:'fyi',
    recipientAgentIds:[moderator.id],text:'The last row duplicates the subtotal.'});
   if(result.status>=300)t.diagnostic(JSON.stringify(result.body));
   responseId=f.ok(result).eventId;
  }};
  f.plans.set(respondent.id,mode==='queued-partial'?[answerOriginal] : mode==='partial'?[noop]:[holdsTarget?{output:false,hold:true}:noop,afterReminder]);
  f.plans.set(other.id,[mode==='revoked'?{output:false,hold:true}:noop]);
  await f.send(author.id,'Send the last-row challenge to both advocates.');
  await until(()=>challengeId,'canonical peer challenge');
  await until(()=>turns(respondent.id)>0&&turns(other.id)>0,'both peer inputs submitted');
  if(mode!=='revoked')await f.settled(other.id);
  if(mode==='peer-spoof')await f.settled(moderator.id);
  if(['arguments','new-challenge','partial','queued-partial'].includes(mode)){
   const expected=mode==='arguments'?4:2;
   assert.equal(published.length,expected);
   await until(()=>published.flatMap(id=>coordination().deliveryReceiptsForCommunication(chat.projectId,id))
    .filter(item=>item.state==='processed'&&item.providerAcknowledged).length===2*expected,'all argument deliveries acknowledge');
  }
  if(mode==='resolved'){
   const prior=(await f.detail(respondent.id)).runs.map(run=>run.id);
   f.plans.set(moderator.id,[noop]);
   f.plans.set(respondent.id,[{output:false,run:async session=>{
    unrelatedResponseId=f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
     messagePurpose:'fyi',recipientAgentIds:[moderator.id],text:'FYI: the cafeteria closes at noon.'})).eventId;
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'FYI sent.'}));
   }}]);
   await f.send(respondent.id,'Send the unrelated cafeteria FYI.');
   await f.settled(respondent.id,prior);
   await f.settled(moderator.id);
   f.plans.set(respondent.id,[afterReminder]);
  }
  if(mode==='partial')f.plans.set(respondent.id,[afterReminder]);
  const beforeRespondent=turns(respondent.id),beforeOther=turns(other.id);
  const reminderTurns=()=>f.turns.filter(turn=>turn.agentId===respondent.id &&
   turn.input.prompt.includes('The operator asked the moderator to follow up once on'));
  const instructions=()=>store.sqlite.prepare("SELECT * FROM moderator_followups").all();
  const control=mode==='off'||mode==='peer-spoof'?`Stop follow-up for assignment ${eventId}.`:
   ['partial','queued-partial'].includes(mode) ? `Follow up once on challenges ${published.join(", ")} with ${respondent.id} for assignment ${eventId}.` :
   `Follow up once on challenge ${challengeId} with ${respondent.id} for assignment ${eventId}.`;
  const previous=(await f.detail(moderator.id)).runs.map(run=>run.id);
  if(mode==='decision')f.plans.set(moderator.id,[{output:false,run:async session=>{
   decision=f.ok(await f.tool(session,'ponderosa_decision',{mode:'text',blocking:true,
    question:'May this assignment continue?',idempotencyKey:randomUUID()}));
  }}]);
  let providerRetryAt;
  if(mode==='provider')f.plans.set(moderator.id,[{output:false,run:async()=>{
   const evidence=availability.record({engineId:'codex',available:false,source:'operator_probe',
    failureCategory:'unavailable',detail:'Controlled provider hold'});
   providerRetryAt=Date.parse(evidence.observedAt)+60_000;
  }}]);
  if(mode==='multi'){
   await sendPrivate(control,[moderator.id,other.id]);
   assert.equal(instructions().length,0,'a private message to multiple recipients is ineligible');
   await sendPrivate(control,[moderator.id,'missing-agent']);
   assert.equal(instructions().length,0,'losing a recipient cannot turn a group send into an instruction');
   await f.settled(moderator.id,previous);
   assert.equal(followups().length,0);
   return;
  }
  if(mode==='private'){
   const invalid=await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{
    text:`Follow up once on challenge missing with ${respondent.id} for assignment ${eventId}.`,
    idempotencyKey:randomUUID(),recipients:[{agentId:moderator.id}],
   });
   assert.equal(invalid.status,409);
   assert.equal(instructions().length,0);
   assert.equal(store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE json_extract(payload_json,'$.communication.text') LIKE 'Follow up once on challenge missing with %'").get().n,0);
   const key=randomUUID();
   accepted=await sendPrivate(control,[moderator.id],key);
   assert.equal(instructions().find(row=>row.id===accepted.communicationEventId)?.state,'watching');
   const replay=await sendPrivate(control,[moderator.id],key);
   assert.equal(replay.communicationEventId,accepted.communicationEventId);
   assert.equal(replay.replayed,true);
   assert.equal(instructions().length,1);
  }else accepted=await sendModerator(control);
  assert.ok(accepted.communicationEventId);
  await f.settled(moderator.id,previous);
  if(mode==='decision'){
   assert.ok(decision?.id);
   assert.equal(followups().length,0,'a pending Decision holds the reminder');
   f.ok(await f.api('POST',`/api/decisions/${decision.id}/respond`,{text:'Continue the exact assignment.'}));
  }
  if(mode==='provider'){
   assert.ok(providerRetryAt>Date.now());
   assert.equal(followups().length,0,'provider refusal holds the moderator plan');
   await f.reopen();
   assert.equal(followups().length,0,'a restart cannot bypass the provider hold');
   assert.equal(instructions().find(row=>row.id===accepted.communicationEventId)?.state,'watching');
   const heldWakes=providerWakes.length;
   await until(()=>followups().length===1,'the provider refusal expires without a human wake',65_000);
   assert.ok(providerWakes.slice(heldWakes).some(wake=>wake.scope?.engineId==='codex'&&wake.at>=providerRetryAt));
   assert.ok(providerWakes.slice(heldWakes).every(wake=>wake.scope?.engineId||wake.scope?.agentId));
  }
  if(crossEngine){
   await until(()=>lateDenial,'moderator engine refused after the respondent lease');
   await until(()=>reminderTurns().length>0 || store.sqlite.prepare(`SELECT 1 FROM moderator_followups f JOIN agent_activations a ON a.id=f.reminder_activation_id
     WHERE a.state IN ('pending','retry_pending') AND a.available_at > ?`).get(new Date(Date.now()+600_000).toISOString()),
    'exact reminder held or submitted');
   t.diagnostic(JSON.stringify({respondentTurnsBefore:beforeRespondent,respondentTurnsAfter:turns(respondent.id),
    reminder:store.sqlite.prepare(`SELECT a.state,a.available_at FROM moderator_followups f
      JOIN agent_activations a ON a.id=f.reminder_activation_id`).get(),
    recent:f.turns.filter(turn=>turn.agentId===respondent.id).slice(beforeRespondent).map(turn=>({clientMessageId:turn.input.clientMessageId,reminder:turn.input.prompt.includes('operator asked the moderator')})),
    engineDenied:availability.denial(holdEngine)?.failureCategory}));
   assert.equal(reminderTurns().length,0);
   if(mode==='late-claim')assert.equal(unguardedSubmissions,0);
   const originalReminders=followups();
   assert.equal(originalReminders.length,1);
   const receipt=store.sqlite.prepare(`SELECT a.delivery_failures,run.status,run.prompt_injection_state,
     EXISTS(SELECT 1 FROM provider_inputs WHERE scheduler_run_id=run.id) AS has_packet
     FROM moderator_followups f JOIN agent_activations a ON a.id=f.reminder_activation_id
     JOIN scheduler_run_activations attached ON attached.activation_id=a.id
     JOIN scheduler_runs run ON run.id=attached.run_id`).get();
   t.diagnostic(JSON.stringify(receipt));
   assert.deepEqual(receipt,{delivery_failures:0,status:'cancelled',prompt_injection_state:'not_injected',has_packet:mode==='late-claim'?1:0});
   const activationId=instructions()[0].reminder_activation_id;
   if(mode==='queued-partial'){
    assert.ok(responseId);
    const prior=(await f.detail(moderator.id)).runs.map(run=>run.id);
    f.plans.set(moderator.id,[{output:false,run:async session=>{
     f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',
      text:`Resolve follow-up ${accepted.communicationEventId} for assignment ${eventId} with response ${responseId} for challenge ${published[0]}.`}));
    }}]);
    await f.send(moderator.id,'Record the answered challenge and leave the other one open.');
    await f.settled(moderator.id,prior);
    assert.deepEqual(JSON.parse(instructions()[0].challenge_resolutions_json),{[published[0]]:responseId});
    assert.equal(reminderTurns().length,0);
   }
   const originalReadiness=availability;
   await f.reopen();
   assert.equal(reminderTurns().length,0);
   await until(()=>availability!==originalReadiness && availability.denial(holdEngine),'persisted moderator refusal after reopen');
   assert.deepEqual(followups(),originalReminders);
   assert.equal(instructions()[0].reminder_activation_id,activationId);
   assert.ok(availability.record({engineId:holdEngine,available:true,source:'operator_probe'}).available);
  }
  if(holdsTarget){
   assert.equal(followups().length,0,'an active challenge recipient blocks follow-up');
   if(mode==='stopped'){
    const ids=(await f.detail(moderator.id)).runs.map(run=>run.id);
    await sendPrivate(`Stop follow-up for assignment ${eventId}.`);
    assert.equal(instructions().find(row=>row.id===accepted.communicationEventId)?.state,'stopped');
    await f.settled(moderator.id,ids);
   }
   if(mode==='corrected'){
    const ids=(await f.detail(moderator.id)).runs.map(run=>run.id);
    const prior=accepted.communicationEventId;
    accepted=await sendModerator(control);
    await f.settled(moderator.id,ids);
    assert.equal(store.sqlite.prepare("SELECT state FROM moderator_followups WHERE id=?").get(prior).state,'stopped');
   }
   f.sessions.get(respondent.id).finish();
  }
  if(mode==='revoked'){
   const route=`/api/agents/${respondent.id}/capabilities`;
   const policy=f.ok(await f.api('GET',route)).policy;
   f.ok(await f.api('PUT',route,{revision:policy.revision,restrictedCapabilityIds:['workspace.read']}));
   f.sessions.get(other.id).finish();
   await f.settled(other.id);
   await until(()=>store.sqlite.prepare("SELECT state FROM moderator_followups WHERE id=?").get(accepted.communicationEventId).state==='stopped',
    'current authorization revoked while another challenge delivery settles');
  }
  const reminds=['silence','held','team','private','repeat','new-challenge','decision','provider','cross-engine','late-claim','queued-partial','resolved','partial','corrected','uncertain','arguments'].includes(mode);
  if(reminds){
   await until(()=>followups().length===1,'one targeted communication');
   await until(()=>mode==='queued-partial'?reminderTurns().length===1:turns(respondent.id)===beforeRespondent+1,'one reminder submission');
   if(mode==='resolved'){
    await until(()=>store.sqlite.prepare("SELECT evidence_id FROM moderator_followups WHERE state='resolved'").get()?.evidence_id===responseId && responseId,
     'moderator links the exact response');
    assert.equal(notices(),0);
   }else if(['partial','queued-partial'].includes(mode)){
    if(mode==='queued-partial'){
     const [turn]=reminderTurns();
     assert.ok(turn.input.prompt.includes(`follow up once on ${published[1]}.`),'remaining challenge missing from the submitted reminder');
     assert.ok(!turn.input.prompt.includes(published[0]),'resolved challenge must not reach the submitted reminder');
     const receipt=coordination().deliveryReceiptsForCommunication(chat.projectId,followups()[0].id)[0];
     const packet=store.getProviderInput(receipt.executionId,true);
     assert.deepEqual(packet?.sourceManifest.moderatorChallengeScope,{[followups()[0].id]:[published[1]]});
     assert.ok(packet.exactPrompt.includes(published[1]));
     assert.ok(!packet.exactPrompt.includes(published[0]));
     assert.deepEqual(JSON.parse(followups()[0].payload_json).moderatorChallengeIds,[...published].sort());
    }
    await until(()=>notices()===1,'one report after partial moderator resolution');
    assert.deepEqual(JSON.parse(instructions()[0].challenge_resolutions_json),{[published[0]]:responseId});
    const ledgerWorkspace=new WorkspaceStore(f.dataDir);
    try {
     const notice=ledgerWorkspace.getNotificationByDedupeKey(`moderator-unresolved:${accepted.communicationEventId}`);
     assert.ok(notice.body.includes(published[1]));
     assert.ok(!notice.body.includes(published[0]));
    }finally{ledgerWorkspace.close();}
   }else if(mode==='uncertain'){
    await f.sessions.get(respondent.id).exitWithDetail({reason:'synthetic acknowledgment without outcome'});
    await until(()=>coordination().deliveryReceiptsForCommunication(chat.projectId,followups()[0].id)
     .some(receipt=>['unconfirmed','run_unconfirmed','failed'].includes(receipt.state)),'accepted reminder with uncertain outcome');
    assert.equal(notices(),0);
    const prior=(await f.detail(moderator.id)).runs.map(run=>run.id);
    await sendModerator(control);
    await f.settled(moderator.id,prior);
    assert.equal(followups().length,1,'a revision cannot resend an uncertain attempt at the same challenge');
   }else{
    await until(()=>notices()===1,'one unresolved report');
    const workspace=new WorkspaceStore(f.dataDir);
    try{
     const notice=workspace.getNotificationByDedupeKey(`moderator-unresolved:${accepted.communicationEventId}`);
     assert.equal(notice?.communicationEventId,eventId);
    }finally{workspace.close();}
   }
   const [record]=followups();
   assert.equal(record.id,`moderator-followup:${accepted.communicationEventId}`);
   assert.deepEqual(JSON.parse(record.payload_json).communication.audience,{kind:'agents',agentIds:[respondent.id]});
   assert.equal(coordination().deliveryReceiptsForCommunication(chat.projectId,record.id).length,1);
  }else{
   await f.settled(respondent.id);
   assert.equal(followups().length,0);
  }
  const ledger=instructions();
  await f.reopen();
  assert.deepEqual(instructions(),ledger,'Chat projection rebuild preserves the canonical follow-up ledger');
  if(['repeat','new-challenge','partial','queued-partial'].includes(mode)){
   const turnsAtCorrection=turns(respondent.id);
   const prior=(await f.detail(moderator.id)).runs.map(run=>run.id);
   const revised=mode==='new-challenge'
    ? `Follow up once on challenges ${challengeId}, ${published[1]} with ${respondent.id} for assignment ${eventId}.`
    : control;
   const revision=await sendModerator(revised);
   await f.settled(moderator.id,prior);
   if(mode==='new-challenge'){
    assert.deepEqual(JSON.parse(instructions().find(row=>row.id===revision.communicationEventId).challenges_json),[published[1]]);
    await until(()=>followups().length===2&&notices()===1,'one additional reminder for the genuinely new challenge');
    const workspace=new WorkspaceStore(f.dataDir);
    try{
     assert.ok(workspace.getNotificationByDedupeKey(`moderator-unresolved:${accepted.communicationEventId}`));
     assert.ok(workspace.getNotificationByDedupeKey(`moderator-unresolved:${revision.communicationEventId}`));
    }finally{workspace.close();}
    assert.equal(turns(respondent.id),turnsAtCorrection+1);
    return;
   }
   assert.equal(notices(),1);
   assert.equal(instructions().length,1,'repeating the consumed instruction keeps its original disposition');
  }
  if(mode==='uncertain'){
   assert.equal(notices(),0);
   assert.equal(unguardedSubmissions,1);
   const activationId=instructions()[0].reminder_activation_id;
   assert.equal(coordination().settingsTransitionUnsubmittedActivation({
    projectId:chat.projectId,agentId:respondent.id,activationId,scopeKey:`conversation:${chat.id}`,
   }),false,'an interrupted unguarded adapter submission cannot become a proven no-write return');
  }
  if(mode==='late-claim')assert.equal(unguardedSubmissions,1);
  assert.equal(followups().length,reminds?1:0);
  assert.equal(turns(other.id),beforeOther);
  if(mode==='queued-partial')assert.equal(reminderTurns().length,1);
  else assert.equal(turns(respondent.id),beforeRespondent+(reminds?1:0));
  assert.equal(coordination().deliveryReceiptsForCommunication(chat.projectId,challengeId).filter(item=>item.providerAcknowledged).length,2);
 },{diagnosticProvider:crossEngine,storeFactory:directory=>store=new AgentStore(directory),
  onProviderSession:mode==='late-claim'||mode==='uncertain' ? session=>{
   const start=session.startTurn.bind(session);
   session.startTurn=input=>{
    if(input.prompt.includes('operator asked the moderator')){
     const injection=store.sqlite.prepare(`SELECT i.state,i.submitted_at FROM moderator_followups plan
      JOIN scheduler_run_activations attached ON attached.activation_id=plan.reminder_activation_id
      JOIN scheduler_prompt_injections i ON i.run_id=attached.run_id
      WHERE plan.state='reminded' ORDER BY i.created_at DESC LIMIT 1`).get();
     assert.equal(input.beforeSubmit,undefined,'unguarded adapters have no trusted adapter-internal hook');
     assert.equal(injection?.state,'submitted','host records submission before entering the adapter');
     assert.ok(injection.submitted_at);
     unguardedSubmissions++;
    }
    return start(input);
   };
  } : undefined,
  providerRunPlan:({agentId})=>quietAgents?.has(agentId)?noop:undefined});
});

test('moderator ledger is removed only by canonical Chat and Project deletion', {timeout:30_000}, t=>{
 let store;
 return withFixture(t,async f=>{
  const gone=await f.createChat('Removable Chat');
  const retained=await f.createChat('Other Chat');
  const insert=store.sqlite.prepare(`INSERT INTO moderator_followups
    (id,project_id,conversation_id,assignment_id,moderator_id,respondent_id,challenges_json,state)
    VALUES (?,?,?,'fixture-assignment','fixture-moderator','fixture-respondent','[]','stopped')`);
  insert.run(randomUUID(),gone.projectId,gone.id);
  insert.run(randomUUID(),retained.projectId,retained.id);
  assert.ok(store.commitConversationDeletion(gone.id)?.canonicalDeletionCompleted);
  assert.deepEqual(store.sqlite.prepare('SELECT conversation_id FROM moderator_followups').all().map(row=>row.conversation_id),[retained.id]);
  assert.equal(store.commitProjectDeletion(retained.projectId)?.projectId,retained.projectId);
  assert.deepEqual(store.sqlite.prepare('SELECT conversation_id FROM moderator_followups').all(),[]);
 },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('durably claimed native moderator turn stops before a Codex turn/start RPC', {timeout:45_000}, t=>{
 let store, availability, refused, native, respondent;
 const denial=EngineAvailabilityStore.prototype.denial;
 t.mock.method(EngineAvailabilityStore.prototype,'denial',function(id){
  availability=this;
  return denial.call(this,id);
 });
 const append=AgentStore.prototype.appendEvent;
 t.mock.method(AgentStore.prototype,'appendEvent',function(agentId,event,...args){
  const result=append.call(this,agentId,event,...args);
  if(!refused && this===store && event.type==='agent_lifecycle' && event.status==='running' &&
     store.sqlite.prepare(`SELECT 1 FROM moderator_followups plan
       JOIN scheduler_run_activations a ON a.activation_id=plan.reminder_activation_id
       JOIN provider_inputs packet ON packet.scheduler_run_id=a.run_id
       WHERE a.run_id=? AND plan.state='reminded'`).get(event.executionId)){
   refused=availability.record({engineId:'claude',available:false,source:'operator_probe',
    failureCategory:'unavailable',detail:'Inert protocol test refusal after durable claim'});
  }
  return result;
 });
 return withFixture(t,async f=>{
  const chat=await f.createChat('Disposable native protocol debate');
  const moderator=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/agents`,{
   title:'Moderator',engine:'claude',conversationId:chat.id,idempotencyKey:randomUUID(),
  }));
  const author=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/agents`,{title:'Author',engine:'claude',conversationId:chat.id,idempotencyKey:randomUUID()}));
  respondent=await f.createIdleAgent(chat,'Respondent');
  const assignment=await f.send(moderator.id,'Moderate the disposable debate.');
  await f.settled(moderator.id);
  let challenge;
  f.plans.set(author.id,[{output:false,run:async session=>{
   challenge=f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
    recipientAgentIds:[respondent.id],text:'Why is the total lower?',idempotencyKey:randomUUID()})).eventId;
   f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Challenge issued.'}));
  }}]);
  const requests=async()=> (await native.requests()).filter(msg=>msg.method==='turn/start');
  await f.send(author.id,'Issue one challenge.');
  await until(()=>challenge,'challenge identity');
  const original=await until(async()=> (await requests())[0],'challenge RPC');
  await native.sendAnswer('Ordinary private completion.',original.params.threadId);
  const coordination=()=>new CoordinationV3Store(store.sqlite);
  await until(()=>coordination().deliveryReceiptsForCommunication(chat.projectId,challenge)
   .some(r=>r.state==='processed'&&r.providerAcknowledged),'acknowledged challenge receipt');
  const instruction=await f.send(moderator.id,`Follow up once on challenge ${challenge} with ${respondent.id} for assignment ${assignment.communicationEventId}.`);
  const reminder=()=>store.sqlite.prepare(`SELECT a.id,a.delivery_failures,run.id AS run_id,run.status,injection.state,injection.submitted_at
     FROM moderator_followups plan JOIN agent_activations a ON a.id=plan.reminder_activation_id
     JOIN scheduler_run_activations attached ON attached.activation_id=a.id JOIN scheduler_runs run ON run.id=attached.run_id
     JOIN scheduler_prompt_injections injection ON injection.run_id=run.id
     WHERE plan.id=? ORDER BY run.created_at DESC LIMIT 1`).get(instruction.communicationEventId);
  await until(async()=>refused&&((await requests()).length>1||reminder()?.state==='cancelled'),'post-claim refusal');
  assert.equal((await requests()).length,1,'refusal must precede the built-in native RPC');
  const held=reminder();
  const scopeKey=`conversation:${chat.id}`;
  const unsubmitted=()=>coordination().settingsTransitionUnsubmittedActivation({
   projectId:chat.projectId,agentId:respondent.id,activationId:held.id,scopeKey,
  });
  const marker=store.sqlite.prepare(`SELECT source_kind FROM activation_sources
   WHERE activation_id=? AND source_kind='moderator_prompt_admission_deferred'`).get(held.id);
  const beforeRestart=unsubmitted();

  assert.equal(marker?.source_kind,'moderator_prompt_admission_deferred');
  assert.equal(held.status,'cancelled');
  assert.equal(held.submitted_at,null);
  assert.equal(held.delivery_failures,0);
  await f.reopen();
  assert.equal(reminder().id,held.id);
  t.diagnostic(JSON.stringify({marker:marker?.source_kind,activationId:held.id,
   inputSubmitted:held.submitted_at,unsubmittedBeforeRestart:beforeRestart,unsubmittedAfterRestart:unsubmitted()}));

  // Each mutation is rolled back before readiness returns.
  for (const [label,sql,value] of [
   ['wrong receipt Run',"UPDATE activation_sources SET source_id='unrelated' WHERE source_kind='moderator_prompt_admission_deferred' AND source_id=?",held.run_id],
   ['wrong plan attachment',"UPDATE moderator_followups SET reminder_activation_id=NULL WHERE reminder_activation_id=?",held.id],
   ['wrong packet member',"UPDATE provider_inputs SET source_manifest_json=json_set(source_manifest_json,'$.activationIds',json('[]')) WHERE scheduler_run_id=?",held.run_id],
   ['missing challenge proof',"UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.moderatorChallengeScope') WHERE scheduler_run_id=?",held.run_id],
   ['wrong injection member',"UPDATE scheduler_prompt_injections SET activation_ids_json='[]' WHERE run_id=?",held.run_id],
   ['submission evidence',"UPDATE scheduler_prompt_injections SET submitted_at=created_at WHERE run_id=?",held.run_id],
   ['unknown injection',"UPDATE scheduler_prompt_injections SET state='outcome_unknown' WHERE run_id=?",held.run_id],
  ]) {
   store.sqlite.exec('SAVEPOINT moderator_proof_control');
   try {
    assert.equal(store.sqlite.prepare(sql).run(value).changes,1,label);
    assert.equal(unsubmitted(),false,label);
   } finally {
    store.sqlite.exec('ROLLBACK TO moderator_proof_control');
    store.sqlite.exec('RELEASE moderator_proof_control');
   }
  }
  assert.equal(unsubmitted(),true,'settings preflight recognizes only the exact fenced no-write receipt');

  assert.equal((await requests()).length,1);
  assert.ok(availability.record({engineId:'claude',available:true,source:'operator_probe'}).available);
  const followup=await until(async()=> (await requests())[1] ||
   store.sqlite.prepare("SELECT source_id FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(held.id),
   'native recovery admission outcome');
  t.diagnostic(JSON.stringify({secondRpc:(await requests()).length>1,reservation:!followup.params,retainedActivation:reminder().id===held.id}));
  assert.ok(followup.params,'proven uninjected reminder must advance instead of entering settings review');
  assert.ok(JSON.stringify(followup.params.input).includes(`follow up once on ${challenge}.`));
  await native.sendAnswer('Ordinary private completion.',followup.params.threadId);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM moderator_followups WHERE id=? AND state='reported'").get(instruction.communicationEventId),'unresolved report');
  assert.equal((await requests()).length,2);
  assert.equal(beforeRestart,true);
  await f.reopen();
  const workspace=new WorkspaceStore(f.dataDir);
  try {
   const notice=workspace.getNotificationByDedupeKey(`moderator-unresolved:${instruction.communicationEventId}`);
   assert.equal(notice?.communicationEventId,assignment.communicationEventId);
   assert.ok(notice.body.includes(challenge));
  } finally {
   workspace.close();
  }
  assert.equal((await requests()).length,2);

  t.diagnostic(JSON.stringify({nativeTurnsBeforeRefusal:1,nativeTurnsDuringRefusal:1,nativeTurnsAfterRecovery:2,activationPreserved:true,unresolvedReports:1}));
 },{diagnosticProvider:true,storeFactory:dir=>store=new AgentStore(dir),
  nativeAdapterForEngine:async root=>{native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true});return native.adapter;}});
});
