import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import test from 'node:test';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {localMemoryFor} from '../../apps/server/dist/local-memory.js';
import {withFixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';
import {inertClaudeHandoff} from '../shared/inert-claude-handoff.mjs';
import {ownedChroma} from '../memory/portability-fixture.mjs';

for(const engine of ['codex','claude'])test(`Native ${engine} Assistant text settles one exact memory-on reply`,{timeout:90_000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  const prefix='/api/branches/engine', coord=new CoordinationV3Store(store.sqlite);
  const grants=prefix+'/local-memory/grants/'+app.chatId;
  if(engine==='codex'){
   const current=f.ok(await f.api('GET',grants));
   if(!current.readGlobal)f.ok(await f.api('PUT',grants,{readGlobal:true,expectedRevision:current.revision}));
  }
  const sessionInputCount=async()=>engine==='codex'
   ? (await native.requests()).filter(row=>row.method==='turn/start').length
   : (await native.frames()).filter(row=>row.kind==='input'&&row.frame?.type==='user').length;
  const prior=[];
  let lostAcknowledgements=0;
  if(engine==='codex'){
   const inject=f.app.inject.bind(f.app);
   f.app.inject=async options=>{
    const result=await inject(options);
    if(!lostAcknowledgements&&options.headers?.['x-ponderosa-text-publication']&&result.statusCode>=200&&result.statusCode<300){
     lostAcknowledgements++;
     throw Error('Controlled acknowledgement loss after canonical commit');
    }
    return result;
   };
  }
  for(const text of ['Controlled cold answer.','Controlled retained answer.']){
   const sent=f.ok(await f.api('POST',prefix+'/agents/'+app.agentId+'/messages',{text:'Answer '+text,idempotencyKey:randomUUID()}));
   await until(async()=>await sessionInputCount()===prior.length+1,'native provider received exact input',20_000);
   const run=await until(()=>coord.activeAgentRun(app.agentId),'first Run');
   const sourceId=sent.communicationEventId;
   const statusPath=prefix+'/conversations/'+app.chatId+'/reply-streams/'+encodeURIComponent(sourceId)+'/'+app.agentId;
   const status=async()=>f.ok(await f.api('GET',statusPath));
   await native.replyFragment('start','');
   const open=await until(async()=>{const current=await status();return current.reply?.state==='open'&&current.reply.itemId&&current;},'host binds exact native item to provisional stream');
   assert.equal(open.memoryExposure.state,'valid');
   assert.equal(await localMemoryFor(f.app).speechStatus(run.id),undefined,'native text never opens speech exposure');
   // A word ending in a hex digit can overlap a split capability token.
   const prefixText=text.slice(0,text.lastIndexOf(' ')+1);
   await native.replyFragment('delta',prefixText);
   try{await until(async()=>(await status()).reply?.text===prefixText,'observed preterminal fragment');}
   catch(error){
    const current=await status();
    t.diagnostic(JSON.stringify({run:run.id,stream:current.reply?.streamId,item:current.reply?.itemId,
     state:current.reply?.state,context:current.memoryExposure?.state,phase:current.runStatus}));
    throw error;
   }
   await native.replyFragment('delta',text.slice(prefixText.length));
   await until(async()=>(await status()).reply?.text===text,'observed second preterminal fragment');
   assert.equal((await f.detail(app.agentId,prefix)).messages.filter(m=>m.text===text).length,0,'preview is not a canonical message');
   const final=prior.length?text+'\n\n'+('## Exact bytes\n\n**Unicode café 🦊**\n\n').repeat(550).trim():text;
   const terminalSentAt=Date.now();
   await native.replyFragment('complete',final);
   const detail=await f.settled(app.agentId,prior,prefix);
   const answer=detail.messages.filter(m=>m.authorAgentId===app.agentId&&m.replyStream?.sourceId===sourceId);
   assert.equal(answer.length,1);
   if(prior.length){
    const artifacts=coord.runtimeArtifacts('communication',answer[0].communicationEventId);
    assert.equal(artifacts.length,1);
    const download=await f.api('GET',prefix+'/projects/'+app.projectId+'/artifacts/'+artifacts[0].id+'/download');
    assert.equal(download.status,200);
    assert.deepEqual(download.rawBody,Buffer.from(final));
   }else assert.equal(answer[0].text,final);
   assert.equal(answer[0].replyStream?.streamId,open.reply.streamId);
   assert.equal(answer[0].replyStream?.sourceId,sourceId);
   const obligations=coord.requiredReplyObligationsForRun(run.id);
   assert.equal(obligations.filter(o=>o.satisfiedCommunicationId===answer[0].communicationEventId).length,1);
   assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE agent_id=? AND kind='required_reply_recovery'").get(app.agentId).n,0);
   const memory=store.sqlite.prepare('SELECT attempted,pending,uncertain,unverified FROM memory_exposure_runs WHERE run_id=?').get(run.id);
   assert.deepEqual(memory,{attempted:0,pending:0,uncertain:0,unverified:0});
   assert.equal(await sessionInputCount(),prior.length+1);
   const terminal=store.readEvents(app.agentId).find(row=>row.event.type==='turn_done'&&row.event.executionId===run.id);
   t.diagnostic(JSON.stringify({engine,run:run.id,sourceId,streamId:open.reply.streamId,eventId:answer[0].communicationEventId,
    context:prior.length?'retained':'cold',artifact:prior.length>0,terminalDispatchToCommitMs:Date.parse(answer[0].createdAt)-terminalSentAt,
    terminalObservedToCommitMs:Date.parse(answer[0].createdAt)-Date.parse(terminal?.ts)}));
   prior.push(run.id);
  }
  const runs=store.sqlite.prepare('SELECT provider_session_id session FROM scheduler_runs WHERE agent_id=? ORDER BY created_at').all(app.agentId);
  assert.equal(runs.length,2);
  assert.ok(runs[0].session);
  assert.equal(runs[1].session,runs[0].session,'the second input used the same retained provider session');
  if(engine!=='codex')return;
  assert.equal(lostAcknowledgements,1);
  const send=async text=>f.ok(await f.api('POST',prefix+'/agents/'+app.agentId+'/messages',{text,idempotencyKey:randomUUID()}));
  const explicitInput=await send('Controlled explicit publication');
  await until(async()=>await sessionInputCount()===3,'explicit message Run');
  const explicitStatus=async()=>f.ok(await f.api('GET',prefix+'/conversations/'+app.chatId+'/reply-streams/'+
   encodeURIComponent(explicitInput.communicationEventId)+'/'+app.agentId));
  await native.replyFragment('start','');
  await until(async()=>(await explicitStatus()).reply?.itemId,'explicit publication preview bound to the native item');
  await native.replyFragment('delta','Provisional response before explicit publication.');
  const preview=await until(async()=>{const current=await explicitStatus();return current.reply?.state==='streaming'&&current.reply;},
   'explicit publication has an active preview');
  await native.sendTool('ponderosa_message',{text:'Explicit receipt owns this answer.'},{keepTurnOpen:true});
  await until(async()=>(await f.detail(app.agentId,prefix)).messages.some(m=>m.text==='Explicit receipt owns this answer.'),'explicit canonical reply');
  await native.sendAnswer('Native trailing words must not duplicate the explicit reply.');
  const explicit=await f.settled(app.agentId,prior,prefix);
  const explicitReplies=explicit.messages.filter(m=>m.text==='Explicit receipt owns this answer.');
  assert.equal(explicitReplies.length,1);
  assert.equal(explicitReplies[0].replyStream?.streamId,preview.streamId);
  assert.equal(explicit.messages.filter(m=>m.text==='Native trailing words must not duplicate the explicit reply.').length,0);
  assert.equal(await sessionInputCount(),3);

  await send('Controlled missing result');
  await until(async()=>await sessionInputCount()===4,'missing result Run');
  await native.sendTool('ponderosa_history',{action:'search',query:'synthetic nonexistent receipt'});
  await until(async()=>await sessionInputCount()===5,'required reply recovery provider input');
  const recoveries=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='required_reply_recovery'").all(app.agentId);
  assert.equal(recoveries.length,1);
  const missingRuns=store.sqlite.prepare('SELECT id FROM scheduler_runs WHERE agent_id=? ORDER BY created_at LIMIT 4').all(app.agentId).map(r=>r.id);
  await native.sendTool('ponderosa_message',{text:'One genuine recovery reply.'});
  assert.equal((await f.settled(app.agentId,missingRuns,prefix)).messages.filter(m=>m.text==='One genuine recovery reply.').length,1);

  const sent=await send('Controlled grant change');
  await until(async()=>await sessionInputCount()===6,'grant change Run');
  const revokedRun=await until(()=>coord.activeAgentRun(app.agentId),'Run owning the grant preview');
  const statusPath=prefix+'/conversations/'+app.chatId+'/reply-streams/'+encodeURIComponent(sent.communicationEventId)+'/'+app.agentId;
  const status=async()=>f.ok(await f.api('GET',statusPath));
  await native.replyFragment('start','');
  await until(async()=>(await status()).reply?.state==='open','grant fixture opens preview');
  await native.replyFragment('delta','Allowed before revocation.');
  await until(async()=>(await status()).reply?.text==='Allowed before revocation.','permitted prefix');
  const grant=f.ok(await f.api('GET',grants));
  f.ok(await f.api('PUT',grants,{readGlobal:false,expectedRevision:grant.revision}));
  const revoked=await until(async()=>{const current=await status();return current.reply?.state==='failed'&&current;},'changed memory grant revokes preview');
  assert.equal(revoked.reply.text,'');
  await until(()=>store.sqlite.prepare('SELECT side_effects_fenced_at FROM scheduler_runs WHERE id=?').get(revokedRun.id)?.side_effects_fenced_at,
   'grant revocation fences the exact Run');
  assert.equal(coord.requiredReplyObligationsForRun(revokedRun.id).some(o=>o.state==='satisfied'),false);
  t.diagnostic(JSON.stringify({lostAcknowledgements,recoveries:recoveries.length,revokedRun:revokedRun.id}));
 },{storeFactory:directory=>(store=new AgentStore(directory)),
  nativeAdapterForEngine:async root=>(native=await(engine==='codex'?inertCodex(root,{advertiseModels:true,uniqueThreads:true}):inertClaudeHandoff(root))).adapter,
  localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'native_text_'+engine,
   modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:join(root,'memory-policy'),provision:true}),
 });
});

for(const boundary of ['steering','cancel'])test(`Native text withdraws its exact preview on ${boundary}`,{timeout:30_000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Native turn fence'),agent=await f.createIdleAgent(chat,'Fixture reader');
  const coord=new CoordinationV3Store(store.sqlite);
  const input=await f.send(agent.id,'Original synthetic question');
  const turn=await until(()=>f.turns.find(x=>x.agentId===agent.id),'provider received input');
  const session=f.sessions.get(agent.id);
  const run=await until(()=>coord.activeAgentRun(agent.id),'current lease');
  const source=input.communicationEventId;
  const event=(kind,text)=>({type:'response_text',phase:'final_answer',providerTurnId:turn.turnId,itemId:'exact',kind,text});
  session.events.push(event('start',''));
  session.events.push(event('delta','Original provisional text'));
  const path='/api/conversations/'+chat.id+'/reply-streams/'+encodeURIComponent(source)+'/'+agent.id;
  const status=async()=>f.ok(await f.api('GET',path));
  await until(async()=>(await status()).reply?.text==='Original provisional text','original scoped preview visible in status');
  if(boundary==='steering'){
   await f.send(agent.id,'New synthetic steering',{activeRunDelivery:'steer'});
   const fence=await until(()=>coord.latestAcknowledgedSteeringInjection(run.id),'native steering acknowledged');
   const blocked=await status();
   assert.equal(blocked.reply.state,'failed');
   assert.equal(blocked.reply.text,'');
   session.events.push(event('delta','Late text for the first input'));
   f.ok(await f.tool(session,'ponderosa_message',{text:'Response for the new fenced input.',steeringInjectionId:fence}));
   session.finish({providerTurnId:turn.turnId,text:'Stale native final'});
   const detail=await f.settled(agent.id);
   assert.equal(detail.messages.filter(m=>m.text==='Response for the new fenced input.').length,1);
   assert.equal(detail.messages.filter(m=>m.text==='Stale native final').length,0);
  }else{
   f.ok(await f.api('POST','/api/agents/'+agent.id+'/cancel',{targetRunId:run.id,idempotencyKey:randomUUID()}));
   session.finish({providerTurnId:turn.turnId,text:'Stale native final'});
   const blocked=await status();
   assert.notEqual(blocked.reply?.state,'streaming');
   assert.equal(coord.requiredReplyObligationsForRun(run.id).some(o=>o.state==='satisfied'),false);
  }
 },{storeFactory:directory=>(store=new AgentStore(directory)),supportsVoiceReplyStream:true,
  providerRunPlan:()=>({hold:true,output:false}),steeringResponse:async()=>({status:'accepted'})});
});

for(const [kind,text] of [
 ['generic completion','I applied the requested correction.'],
 ['untyped question','Which task should use 716?'],
 ['typed question','Which task should use 716?'],
])test(`Native text leaves a marked correction to typed publication (${kind})`,{timeout:30_000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  f.ok(await f.api('PUT','/api/branches/output-apps/'+app.agentId+'/schedule',{
   expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,everyMs:600_000,
  }));
  const prefix='/api/branches/engine', coord=new CoordinationV3Store(store.sqlite);
  const send=text=>f.api('POST',prefix+'/agents/'+app.agentId+'/messages',{text,idempotencyKey:randomUUID()}).then(f.ok);
  await send('Hold the foreground.');
  await until(()=>f.turns.some(turn=>turn.agentId===app.agentId),'foreground active');
  const held=f.sessions.get(app.agentId);
  const choices=[];
  for(const text of ['Rent calculator','Desk plan']){
   const {task}=f.ok(await f.api('POST','/api/branches/assistant/tasks',{text,idempotencyKey:randomUUID()},
    {'x-ponderosa-assistant':app.agentId}));
   choices.push({taskId:task.id,revision:task.revision,label:text});
  }
  const sent=await send('Use 716 for that one.');
  const marker=await until(()=>store.sqlite.prepare("SELECT json_extract(payload_json,'$.assistantCorrectionNeedsTarget') marker FROM agent_activations WHERE id=?").get(sent.deliveryId)?.marker,'classified target clarification');
  assert.equal(marker,1);
  f.ok(await f.tool(held,'ponderosa_message',{text:'I answered the preceding question.'}));
  held.finish();
  const turn=await until(()=>f.turns.find(turn=>turn.agentId===app.agentId&&turn.input.prompt.includes(sent.communicationEventId)),'clarification Run');
  assert.match(turn.input.prompt,/Ask which task they mean using ponderosa_message/);
  const live=f.sessions.get(app.agentId), run=coord.activeAgentRun(app.agentId);
  const event=(kind,value)=>({type:'response_text',phase:'unknown',providerTurnId:turn.turnId,itemId:'one',kind,text:value});
  live.events.push(event('start',''));
  live.events.push(event('delta',text));
  const barrier='Controlled receipt of preceding native events.';
  live.events.push({type:'reasoning',delta:barrier});
  await until(()=>store.readEvents(app.agentId).some(row=>row.event.type==='reasoning'&&row.event.delta===barrier),
   'host consumed both native text events');
  const status=f.ok(await f.api('GET',prefix+'/conversations/'+app.chatId+'/reply-streams/'+
   encodeURIComponent(sent.communicationEventId)+'/'+app.agentId));
  assert.equal(status.runId,run.id);
  const typed=kind==='typed question' ? f.ok(await f.tool(live,'ponderosa_message',{
   text,assistantCorrectionSourceEventId:sent.communicationEventId,assistantCorrectionChoices:choices,
  })) : undefined;
  live.finish({providerTurnId:turn.turnId,text});
  await until(()=>!coord.activeAgentRun(app.agentId)||coord.activeAgentRun(app.agentId).id!==run.id,'initial clarification Run settled');
  const obligation=coord.requiredReplyObligationsForRun(run.id).find(o=>o.sourceActivationId===sent.deliveryId);
  const receipt=obligation?.satisfiedCommunicationId&&coord.runtimeCommunication(obligation.satisfiedCommunicationId);
  const eventRows=store.readEvents(app.agentId).filter(row=>row.event.type==='voice_reply'&&row.event.reply.runId===run.id);
  const recoveries=store.sqlite.prepare(`SELECT id FROM agent_activations WHERE kind='required_reply_recovery'
    AND json_extract(payload_json,'$.requiredReplyRecovery.sourceRunId')=?
    AND json_extract(payload_json,'$.requiredReplyRecovery.sourceActivationId')=?`).all(run.id,sent.deliveryId);
  t.diagnostic(JSON.stringify({kind,marker,state:obligation?.state,canonical:receipt?.payload?.communication?.text,
   typedSource:receipt?.payload?.assistantCorrectionSourceEventId??null,preview:status.reply?.text??null,
   nativeStreamEvents:eventRows.length,recoveries:recoveries.length}));
  assert.equal(status.reply,undefined,'marked correction cannot expose generic provisional text');
  assert.equal(eventRows.length,0,'neither incremental output nor terminal fallback opens a native stream');
  if(typed){
   assert.equal(obligation?.state,'satisfied');
   assert.equal(receipt?.id,typed.eventId);
   assert.deepEqual(receipt.payload.assistantCorrectionChoices,choices);
   assert.equal(receipt?.payload?.assistantCorrectionSourceEventId,sent.communicationEventId);
   assert.equal(recoveries.length,0);
  }else{
   assert.equal(obligation?.state,'recovery_pending');
   assert.equal(receipt,undefined);
   assert.equal(recoveries.length,1,'missing typed reply preserves exact required-reply recovery');
   const retry=await until(()=>f.turns.some(t=>t.agentId===app.agentId&&t.turnId!==turn.turnId&&
    t.input.prompt.includes('previous provider Run ended without publishing')),'exact recovery activated');
   assert.ok(retry);
   f.sessions.get(app.agentId).finish();
  }
 },{storeFactory:directory=>(store=new AgentStore(directory)),supportsVoiceReplyStream:true,
  providerRunPlan:()=>({hold:true,output:false}),assistantIntakeOracle:async()=>'{"kind":"clarify_correction"}'});
});
