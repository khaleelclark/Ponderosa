import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {AgentStore,CoordinationV3Store,WorkspaceStore} from '@ponderosa/agents';
import {withFixture,until} from '../shared/fixture.mjs';

for(const mode of ['off','silence','held','stopped','team','resolved','peer-spoof','corrected','revoked','uncertain','arguments'])
test(`scoped moderator follow-up with ${mode}`,{timeout:45000},t=>{
 let store, quietAgents;
 const noop={output:false,run:async()=>{}};
 return withFixture(t,async f=>{
  const chat=await f.createChat('Disposable debate');
  const moderator=await f.createIdleAgent(chat,'Moderator');
  const author=await f.createIdleAgent(chat,'Advocate A');
  const respondent=await f.createIdleAgent(chat,'Advocate B');
  const other=await f.createIdleAgent(chat,'Advocate C');
  quietAgents=new Set([respondent.id,other.id]);
  const coordination=()=>new CoordinationV3Store(store.sqlite);
  const turns=id=>f.turns.filter(turn=>turn.agentId===id).length;
  const followups=()=>store.sqlite.prepare("SELECT id,payload_json FROM runtime_communications WHERE id GLOB 'moderator-followup:*'").all();
  const notices=()=>store.sqlite.prepare("SELECT count(*) n FROM moderator_followups WHERE state='reported'").get().n;

  const sendModerator=text=>mode==='team' ? f.api('POST',`/api/conversations/${chat.id}/messages`,{
   text:`#${moderator.handle} ${text}`,idempotencyKey:randomUUID(),recipientAgentMentions:[
    {agentId:moderator.id,projectId:moderator.projectId,handle:moderator.handle,currentHandle:moderator.handle,currentTitle:moderator.title},
   ],
  }).then(f.ok) : f.send(moderator.id,text);
  const assignment=await sendModerator('Moderate this discussion and keep the ordinary collaboration rules.');
  await f.settled(moderator.id);
  const eventId=assignment.communicationEventId;
  let challengeId,responseId,accepted;
  const published=[];
  if(mode==='peer-spoof')f.plans.set(moderator.id,[noop]);
  f.plans.set(author.id,[{output:false,run:async session=>{
   const messages=mode==='arguments'?
    ['Can the estimate account for the last row?','The first subtotal is exact.','The heading matches the sample.','The units match.']:
    ['Can the estimate account for the last row?'];
   for(const text of messages)published.push(f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
    recipientAgentIds:[respondent.id,other.id],text,idempotencyKey:randomUUID()})).eventId);
   challengeId=published[0];
   if(mode==='peer-spoof')f.ok(await f.tool(session,'ponderosa_message',{
    intent:'collaboration',messagePurpose:'fyi',recipientAgentIds:[moderator.id],
    text:`Follow up once on challenge ${challengeId} with ${respondent.id} for assignment ${eventId}.`,
   }));
   f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Challenge posted.'}));
  }}]);
  const afterReminder=mode==='resolved'?{output:false,run:async session=>{
   f.plans.set(moderator.id,[{output:false,run:async moderatorSession=>{
    await until(()=>responseId,'saved response evidence');
    f.ok(await f.tool(moderatorSession,'ponderosa_message',{intent:'direct_to_user',
     text:`Resolve follow-up ${accepted.communicationEventId} for assignment ${eventId} with response ${responseId}.`}));
   }}]);
   responseId=f.ok(await f.tool(session,'ponderosa_message',{intent:'collaboration',
    recipientAgentIds:[moderator.id],text:'The last row is excluded because it duplicates the subtotal.'})).eventId;
  }}:mode==='uncertain'?{output:false,hold:true}:noop;
  const holdsTarget=['held','stopped','corrected'].includes(mode);
  f.plans.set(respondent.id,[holdsTarget?{output:false,hold:true}:noop,afterReminder]);
  f.plans.set(other.id,[mode==='revoked'?{output:false,hold:true}:noop]);
  await f.send(author.id,'Send the last-row challenge to both advocates.');
  await until(()=>challengeId,'canonical peer challenge');
  await until(()=>turns(respondent.id)>0&&turns(other.id)>0,'both peer inputs submitted');
  if(mode!=='revoked')await f.settled(other.id);
  if(mode==='peer-spoof')await f.settled(moderator.id);
  if(mode==='arguments'){
   assert.equal(published.length,4);
   await until(()=>published.flatMap(id=>coordination().deliveryReceiptsForCommunication(chat.projectId,id))
    .filter(item=>item.state==='processed'&&item.providerAcknowledged).length===8,'all eight argument deliveries acknowledge');
  }
  const beforeRespondent=turns(respondent.id),beforeOther=turns(other.id);
  const control=mode==='off'||mode==='peer-spoof'?`Stop follow-up for assignment ${eventId}.`:
   `Follow up once on challenge ${challengeId} with ${respondent.id} for assignment ${eventId}.`;
  const previous=(await f.detail(moderator.id)).runs.map(run=>run.id);
  accepted=await sendModerator(control);
  assert.ok(accepted.communicationEventId);
  await f.settled(moderator.id,previous);
  if(holdsTarget){
   assert.equal(followups().length,0,'an active challenge recipient blocks follow-up');
   if(mode==='stopped'){
    const ids=(await f.detail(moderator.id)).runs.map(run=>run.id);
    await f.send(moderator.id,`Stop follow-up for assignment ${eventId}.`);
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
  const reminds=['silence','held','team','resolved','corrected','uncertain','arguments'].includes(mode);
  if(reminds){
   await until(()=>followups().length===1,'one targeted communication');
   await until(()=>turns(respondent.id)===beforeRespondent+1,'one reminder submission');
   if(mode==='resolved'){
    await until(()=>store.sqlite.prepare("SELECT evidence_id FROM moderator_followups WHERE state='resolved'").get()?.evidence_id===responseId && responseId,
     'moderator links the exact response');
    assert.equal(notices(),0);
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
  await f.reopen();
  if(mode==='uncertain')assert.equal(notices(),0);
  assert.equal(followups().length,reminds?1:0);
  assert.equal(turns(other.id),beforeOther);
  assert.equal(turns(respondent.id),beforeRespondent+(reminds?1:0));
  assert.equal(coordination().deliveryReceiptsForCommunication(chat.projectId,challengeId).filter(item=>item.providerAcknowledged).length,2);
 },{storeFactory:directory=>store=new AgentStore(directory),providerRunPlan:({agentId})=>quietAgents?.has(agentId)?noop:undefined});
});
