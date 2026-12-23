import test from 'node:test';
import assert from 'node:assert/strict';
import {AgentStore,CapabilityPolicyStore,CoordinationV3Store} from '../../packages/agents/dist/index.js';
import {CAPABILITY_IDS} from '../../packages/core/dist/index.js';
import {withFixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';
import {ownedChroma} from '../memory/portability-fixture.mjs';
import {localMemoryFor} from '../../apps/server/dist/local-memory.js';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

/** Drive every explicit provider turn: source handoff, replacement check,
 * then the exact original task. Inspect the retained queue at each boundary. */
async function managedTask({store,native,agent,originalText,initialTurns=1,expectedModel,excludeThread}) {
 const pending=await until(()=>store.sqlite.prepare(`SELECT id,state FROM agent_activations
   WHERE agent_id=? AND json_extract(payload_json,'$.communication.text')=?
   ORDER BY created_at DESC LIMIT 1`).get(agent.id,originalText),'exact original activation',20000);
 const taskRunIds=()=>store.sqlite.prepare(`SELECT DISTINCT injection.run_id
   FROM scheduler_prompt_injections injection, json_each(injection.activation_ids_json) member
   WHERE injection.kind='turn' AND injection.submitted_at IS NOT NULL AND member.value=?`).all(pending.id).map(row=>row.run_id);
 const providerTurns=async()=>(await native.requests()).filter(x=>x.method==='turn/start'&&x.params.threadId!==excludeThread);
 const old=await until(async()=>{const turns=await providerTurns();return turns.length>=initialTurns+1?turns:undefined;},'old-session handoff',20000);
 const source=old[initialTurns-1],handoff=old[initialTurns];
 assert.equal(handoff.params.threadId,source.params.threadId,'handoff is bound to the accepted old session');
 assert.equal(handoff.params.model,source.params.model,'handoff keeps the accepted old model');
 assert.match(JSON.stringify(handoff),/continuation handoff/i);
 assert.ok(!JSON.stringify(handoff).includes(originalText),'queued task is not delivered to the handoff');
 assert.ok(['pending','retry_pending'].includes(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(pending.id).state));
 assert.deepEqual(taskRunIds(),[]);
 const summary='Original objective and completed work retained for the next session.';
 await native.sendAnswer(summary,handoff.params.threadId);
 const confirmation=await until(async()=>{const turns=await providerTurns();return turns.length>=initialTurns+2?turns[initialTurns+1]:undefined;},'replacement confirmation',20000);
 assert.notEqual(confirmation.params.threadId,source.params.threadId,'replacement uses a separate thread');
 if(expectedModel)assert.equal(confirmation.params.model,expectedModel);
 assert.ok(JSON.stringify(confirmation).includes(summary),'replacement receives the actual handoff');
 assert.ok(!JSON.stringify(confirmation).includes(originalText),'confirmation does not execute the queued task');
 assert.ok(['pending','retry_pending'].includes(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(pending.id).state));
 await native.sendAnswer('Continuity context received.',confirmation.params.threadId);
 const task=await until(async()=>{const turns=await providerTurns();return turns.length>=initialTurns+3?turns[initialTurns+2]:undefined;},'original queued task',20000);
 assert.equal(task.params.threadId,confirmation.params.threadId);
 if(expectedModel)assert.equal(task.params.model,expectedModel);
 assert.ok(JSON.stringify(task).includes(originalText),'the original task reaches the replacement');
 const runIds=taskRunIds();
 assert.equal(runIds.length,1,'the original task is delivered to exactly one Run');
 return {source,handoff,confirmation,task,runId:runIds[0],activationId:pending.id};
}

async function retainedVoiceTurn(store,native,agent,originalText,initialTurns=1) {
 const generation=store.resumeSessionId(agent.id);
 const turns=await until(async()=>{
  const seen=(await native.requests()).filter(row=>row.method==='turn/start');
  return seen.length>initialTurns?seen:undefined;
 },'retained voice turn',20000);
 assert.equal(turns.length,initialTurns+1);
 assert.equal(turns.at(-1).params.threadId,generation);
 assert.ok(JSON.stringify(turns.at(-1)).includes(originalText));
 const run=await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status='running'").get(agent.id),'voice Run');
 return {runId:run.id};
}

for (const source of ['saved settings','message override']) test(`a Codex model change from ${source} submits the exact task on a fresh native thread`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Retained model context');
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Preserve these Chat instructions.'}));
  const agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Remember the entire original objective.',source==='saved settings'?{effort:''}:{});
  await until(async()=>(await native.requests()).find(x=>x.method==='turn/start'),'first native turn');
  const text='Continue the same objective with the new model.';
  if (source==='message override') {
   await f.send(agent.id,text,{model:'fixture-next',activeRunDelivery:'steer'});
   await until(()=>store.sqlite.prepare(`SELECT 1 FROM agent_activations
     WHERE agent_id=? AND json_extract(payload_json,'$.dispatch.text')=?
       AND dispatch_policy='next_run'`).get(agent.id,text),'model override queued after the active turn');
   assert.ok(!(await native.requests()).some(x=>JSON.stringify(x).includes(text)));
  }
  const firstRun=await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status='running'").get(agent.id),'first running task');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(firstRun.id),'first task settled');
  const accepted=store.resumeSessionState(agent.id);assert.ok(accepted?.toolContractHash);
  if(source==='saved settings'){
   assert.equal(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract.effort,undefined);
  }
  if (source==='saved settings') {
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
   await f.send(agent.id,text);
  }
  const moved = await managedTask({store,native,agent,originalText:text,expectedModel:'fixture-next'});
  assert.notEqual(moved.task.params.threadId,accepted.sessionId);
  assert.equal((await native.requests()).filter(x=>x.method==='thread/start').length,2);
  await native.sendTool('ponderosa_message',{text:'Second task complete.'});
  await f.settled(agent.id);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,moved.task.params.threadId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

for (const source of ['peer message', 'scheduler claim']) test(`a Codex model change at ${source} preserves the exact queued task until verified handoff`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Model change at admission'),agent=await f.createIdleAgent(chat,'Worker');
  const peer=source==='peer message'?await f.createIdleAgent(chat,'Peer'):undefined;
  const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  await f.send(agent.id,'First objective.');
  const first=await until(async()=>(await turns())[0],'first turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'},{threadId:first.params.threadId});
  await f.settled(agent.id);
  const accepted=store.resumeSessionId(agent.id),text='Continue the objective on the new model.';
  let excludeThread,peerRun;
  if(peer){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
   await f.send(peer.id,'Send the next task to Worker.');
   excludeThread=(await until(async()=>(await turns())[1],'peer turn')).params.threadId;
   peerRun=await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status='running'").get(peer.id),'peer Run');
   await native.sendTool('ponderosa_message',{intent:'collaboration',recipientAgentIds:[agent.id],text,idempotencyKey:randomUUID()},
    {threadId:excludeThread,keepTurnOpen:true});
  }else{
   const claim=CoordinationV3Store.prototype.leaseNextRun;
   let racedRun;
   CoordinationV3Store.prototype.leaseNextRun=function(options){
    const selected=store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND agent_id=? AND json_extract(payload_json,'$.dispatch.text')=?")
      .get(options.expectedActivationId??'',agent.id,text);
    if(racedRun||!selected)return claim.call(this,options);
    store.updateAgent(agent.id,{model:'fixture-next'});
    const lease=claim.call(this,options);
    racedRun=lease?.runId;
    return lease;
   };
   try{
    await f.send(agent.id,text);
    await until(()=>racedRun&&store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='cancelled' AND prompt_injection_state='not_injected' AND started_at IS NULL").get(racedRun),'uninjected claim deferred');
    assert.equal(store.resumeSessionId(agent.id),accepted);
    const receipt=store.sqlite.prepare("SELECT state,submitted_at,acknowledged_at FROM scheduler_prompt_injections WHERE run_id=?").get(racedRun);
    assert.deepEqual(receipt,{state:'cancelled',submitted_at:null,acknowledged_at:null});
   }finally{
    CoordinationV3Store.prototype.leaseNextRun=claim;
   }
  }
  const moved=await managedTask({store,native,agent,originalText:text,expectedModel:'fixture-next',excludeThread});
  assert.equal(moved.source.params.threadId,accepted);
  await native.sendTool('ponderosa_message',{text:'Second task complete.'},{threadId:moved.task.params.threadId});
  await f.settled(agent.id);
  if(peer){
   assert.equal(store.sqlite.prepare("SELECT status FROM scheduler_runs WHERE id=?").get(peerRun.id)?.status,'running');
   await native.sendAnswer('The next task was sent to Worker.',excludeThread);
   await f.settled(peer.id);
  }
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

for (const active of [true,false]) test(`a blank model override inherits the saved model on an ${active?'active':'idle'} Codex Agent`,{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Blank model override'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  const calls=async method=>(await native.requests()).filter(row=>row.method===method);
  await f.send(agent.id,'First objective.');
  const first=await until(async()=>(await calls('turn/start'))[0],'first turn');
  assert.equal(first.params.model,'fixture-next');
  if(!active){
   await native.sendTool('ponderosa_message',{text:'First task complete.'});
   await f.settled(agent.id);
  }
  const text='Continue the objective with the saved model.';
  const delivery=await f.send(agent.id,text,{model:'   '});
  const payload=store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(delivery.deliveryId);
  assert.equal(JSON.parse(payload.payload_json).dispatch.model,null);
  const next=await until(async()=>(await calls(active?'turn/steer':'turn/start'))[active?0:1],'delivery with saved model');
  assert.equal(next.params.threadId,first.params.threadId);
  if(!active)assert.equal(next.params.model,first.params.model);
  assert.ok(JSON.stringify(next).includes(text));
  assert.equal((await calls('thread/start')).length,1);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('changed policy reaches the replacement while the handoff uses the old policy',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Changed context policy'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  await f.send(agent.id,'First objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  store.updateAgent(agent.id,{model:'fixture-next',role:'A changed standing instruction'});
  const text='Continue after changed policy.';await f.send(agent.id,text);
  const moved=await managedTask({store,native,agent,originalText:text,expectedModel:'fixture-next'});
  const calls=await native.requests(),starts=calls.filter(x=>x.method==='thread/start');
  assert.equal(starts.length,2);
  assert.ok(!JSON.stringify(starts[0]).includes('A changed standing instruction'),'old provider policy stays unchanged');
  assert.ok(JSON.stringify(starts[1]).includes('A changed standing instruction'),'replacement receives current policy');
  await native.sendTool('ponderosa_message',{text:'Second task complete.'});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(moved.runId),'original task completed');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('a mismatched native resume never sends a new turn or seeds a fresh thread',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Mismatched native thread'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  await f.send(agent.id,'Keep this original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  store.updateAgent(agent.id,{effort:'high'});
  await f.send(agent.id,'Continue with a different effort.');
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'resume attempt');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('failed','outcome_unknown')").get(agent.id,JSON.stringify(prior)),'rejected continuation');
  await new Promise(resolve=>setTimeout(resolve,250));
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'no fresh thread after failed resume');
  assert.equal(calls.filter(x=>x.method==='thread/resume').length,1,'failed resume is not silently repeated');
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no new input reaches an unconfirmed thread');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
  assert.equal(store.resumeSessionState(agent.id)?.toolContractHash,old.toolContractHash);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,mismatchedResume:true})).adapter});
});

test('a rejected replacement preserves the old session and holds the original task',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Rejected model change'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id);
  store.updateAgent(agent.id,{model:'fixture-next',role:'Updated standing instructions.'});
  const text='Continue with a different model.';await f.send(agent.id,text);
  const prior=await until(async()=>{const a=(await native.requests()).filter(x=>x.method==='turn/start');return a.length>=2?a:undefined;},'old-session handoff',20000);
  assert.equal(prior[1].params.threadId,prior[0].params.threadId);assert.equal(prior[1].params.model,'fixture');
  assert.ok(!JSON.stringify(prior[1]).includes(text));
  await native.sendAnswer('Retain the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'&&x.params.model==='fixture-next'),'rejected replacement',20000);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE agent_id=? AND state IN ('failed','outcome_unknown')").get(agent.id),'replacement rejection recorded',20000);
  const calls=await native.requests(),turns=calls.filter(x=>x.method==='turn/start');
  assert.equal(turns.filter(x=>x.params.model==='fixture-next').length,1,'rejected replacement is not repeated');
  assert.ok(!turns.some(x=>JSON.stringify(x).includes(text)),'original task was never sent');
  const queued=store.sqlite.prepare("SELECT id,state FROM agent_activations WHERE agent_id=? AND json_extract(payload_json,'$.communication.text')=?").get(agent.id,text);
  assert.ok(['pending','retry_pending'].includes(queued.state));
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,0);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
  assert.equal(store.resumeSessionState(agent.id)?.toolContractHash,old.toolContractHash);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,rejectChangedModelTurn:true,uniqueThreads:true})).adapter});
});

test('stopping during resumed provider admission prevents effort-continuation input',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Stopped effort change'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  store.updateAgent(agent.id,{effort:'high'});
  await f.send(agent.id,'Continue with the new effort.');
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'second provider admission');
  const run=await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('leased','running')").get(agent.id,JSON.stringify(prior)),'second active Run');
  f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:run.id,idempotencyKey:randomUUID()}));
  await native.releaseThread();
  await new Promise(resolve=>setTimeout(resolve,300));
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no effort-continuation input after Stop');
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'no fresh thread after Stop');
  // Stop may retire the saved session; no later turn is submitted automatically.
  assert.ok(old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter});
});

for(const change of ['role','capability','chat','title'])test(`${change} changed while Codex resume is paused prevents submission`,{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Changed during resume'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  store.updateAgent(agent.id,{effort:'high'});
  await f.send(agent.id,'Continue with the new effort.');
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused native resume');
  if(change==='role')f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{role:'New standing policy after resume started'}));
  else if(change==='chat')f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'New Chat rules after resume started'}));
  else if(change==='title')f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{title:'Renamed while resuming'}));
  else new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.managedAgentCreate]});
  await native.releaseThread();
  if (change === 'title') {
    const calls = await until(async () => {
      const rows = await native.requests();
      return rows.filter(x => x.method === 'turn/start').length === 2 ? rows : undefined;
    }, 'renamed Agent continues its paused native resume');
    const turns = calls.filter(x => x.method === 'turn/start');
    assert.equal(turns[1].params.threadId, old.sessionId);
    assert.equal(turns[1].params.effort, 'high');
    assert.equal(turns.filter(x => JSON.stringify(x).includes('Continue with the new effort.')).length, 1);
    assert.equal(calls.filter(x => x.method === 'thread/start').length, 1);
    await native.sendTool('ponderosa_message', { text: 'The retained turn completed.' });
    const detail = await f.settled(agent.id, prior);
    assert.equal(detail.messages.filter(x => x.text === 'The retained turn completed.').length, 1);
    const accepted = store.acceptedProviderSessionInput(agent.id);
    assert.equal(store.resumeSessionState(agent.id).sessionId, old.sessionId);
    assert.equal(accepted.sourceManifest.normalRuntimeContract.effort, 'high');
    assert.notEqual(accepted.sourceManifest.normalRuntimeContract.contractHash, old.toolContractHash);
    return;
  }
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('failed','outcome_unknown')").get(agent.id,JSON.stringify(prior)),'policy change rejected');
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no prompt after policy changed');
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'no fresh seed after the failed continuation');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
  assert.equal(store.resumeSessionState(agent.id)?.toolContractHash,old.toolContractHash);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter});
});

for(const access of ['restricted','unused'])for(const mode of ['model','voice'])test(`memory-${access} ${mode} preserves authorized context`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Memory restricted continuation'),agent=await f.createIdleAgent(chat,'Worker');
  if(access==='restricted')new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead,CAPABILITY_IDS.memoryWrite]});
  await f.send(agent.id,'Preserve the complete initial objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  const initial=(await native.requests()).find(x=>x.method==='thread/start');
  assert.equal(initial.params.dynamicTools.some(tool=>tool.name.startsWith('ponderosa_local_memory_')),access==='unused');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id);
  let voiceInput,runId;
  if(mode==='model'){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
   const text='Continue the objective on the new model.';
   await f.send(agent.id,text);
   const moved=await managedTask({store,native,agent,originalText:text,expectedModel:'fixture-next'});
   runId=moved.runId;
   assert.notEqual(store.resumeSessionId(agent.id),old.sessionId);
   await native.sendTool('ponderosa_message',{text:'Second task complete.'});
  }else{
   const text='Continue the objective aloud.';
   voiceInput=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{
    text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
   const moved=await retainedVoiceTurn(store,native,agent,text);
   runId=moved.runId;
   assert.equal(store.resumeSessionId(agent.id),old.sessionId);
   assert.ok(voiceInput.message.communicationEventId);
   await native.sendTool('ponderosa_voice_reply',{});
   const response=await until(async()=>{const replies=(await native.requests()).filter(call=>call.toolResponse);return replies.length>=2?replies.at(-1).toolResponse:undefined;},'voice tool response');
   assert.equal(response.result.success,true,'the original voice turn is authorized');
  }
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(runId),'exact task completed',20000);
  if(mode==='voice'){
   const status=await until(async()=>{const result=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voiceInput.message.communicationEventId}/${agent.id}`));return result.reply.state==='completed'?result:undefined;},'completed voice reply',20000);
   assert.equal(status.memoryExposure.state,'valid');
   assert.equal(status.reply.text,'The objective continues safely.');
  }
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('revoking memory tools holds a later voice request without replacing the accepted thread',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Memory grant changed'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'First objective with memory available.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  const initial=(await native.requests()).find(x=>x.method==='thread/start');
  assert.ok(initial.params.dynamicTools.some(tool=>tool.name.startsWith('ponderosa_local_memory_')));
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await f.settled(agent.id);
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead,CAPABILITY_IDS.memoryWrite]});
  const prior=(await f.detail(agent.id)).runs.map(run=>run.id),accepted=store.resumeSessionState(agent.id),packet=store.acceptedProviderSessionInput(agent.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'revoked memory context held before voice submission');
  assert.ok(held.payload_json.includes('Continue aloud.'));
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no voice task crosses changed permissions');
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'a fresh seed cannot bypass retained-context guards');
  assert.equal(calls.filter(x=>x.method==='thread/resume').length,0);
  assert.deepEqual(store.resumeSessionState(agent.id),accepted);assert.deepEqual(store.acceptedProviderSessionInput(agent.id),packet);
  assert.deepEqual((await f.detail(agent.id)).runs.map(run=>run.id),prior);
  const notice=f.ok(await f.api('GET','/api/notifications')).items.find(item=>item.agentId===agent.id&&item.projectId===chat.projectId&&item.status==='open'&&item.severity==='info'&&(item.workContext?.recordId===held.id||item.workContext?.activationIds?.includes(held.id)));
  assert.ok(notice);assert.match(notice.body,/Capability restrictions changed/);assert.deepEqual(notice.action,{kind:'open_agent',targetId:agent.id});
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('memory capability changed while voice thread resume is paused prevents submission',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Memory access changed during resume'),agent=await f.createIdleAgent(chat,'Worker');
  const policies=new CapabilityPolicyStore(store.sqlite);
  policies.put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead,CAPABILITY_IDS.memoryWrite]});
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});
  await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused voice thread resume');
  policies.put({scopeKind:'agent',scopeId:agent.id,expectedRevision:1,restrictedCapabilityIds:[CAPABILITY_IDS.memoryWrite]});
  await native.releaseThread();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('failed','outcome_unknown')").get(agent.id,JSON.stringify(prior)),'changed memory capability rejected');
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no voice input sent with a stale capability snapshot');
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'no fresh replacement after failed prewrite check');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('malformed native-history fork evidence is not used to authorize the original voice task',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Malformed prior native fork'),agent=await f.createIdleAgent(chat,'Worker');
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead,CAPABILITY_IDS.memoryWrite]});
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const key=randomUUID(),malformed={kind:'fork',targetAgentId:agent.id,state:null};
  store.sqlite.prepare("INSERT INTO coordination_idempotency(project_id,actor_scope,operation,idempotency_key,payload_hash,result_json,created_at) VALUES (?,?,'native_history',?,?,?,?)").run(chat.projectId,'operator:native-history:synthetic-source',key,'synthetic',JSON.stringify(malformed),new Date().toISOString());
  const text='Continue aloud.';
  const voice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const moved=await retainedVoiceTurn(store,native,agent,text);
  assert.deepEqual(JSON.parse(store.sqlite.prepare("SELECT result_json FROM coordination_idempotency WHERE actor_scope=? AND idempotency_key=?").get('operator:native-history:synthetic-source',key).result_json),malformed);
  await native.sendTool('ponderosa_voice_reply',{});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(moved.runId),'original voice task completed',20000);
  const status=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voice.message.communicationEventId}/${agent.id}`));
  assert.equal(status.reply.state,'completed');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

for(const scenario of ['mismatched','stop'])test(`voice ${scenario} during thread resume cannot publish or seed a replacement`,{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Interrupted voice resume'),agent=await f.createIdleAgent(chat,'Worker');
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead,CAPABILITY_IDS.memoryWrite]});
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'voice resume');
  if(scenario==='stop'){
   const run=await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('leased','running')").get(agent.id,JSON.stringify(prior)),'voice Run');
   f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:run.id,idempotencyKey:randomUUID()}));
   await native.releaseThread();
  }else await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('failed','outcome_unknown')").get(agent.id,JSON.stringify(prior)),'mismatched resume rejected');
  await new Promise(resolve=>setTimeout(resolve,250));
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='thread/start').length,1,'no fresh thread');
  assert.equal(calls.filter(x=>x.method==='thread/resume').length,1,'no automatic replay');
  assert.equal(calls.filter(x=>x.method==='turn/start').length,1,'no voice input on an unconfirmed or stopped Run');
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.state==='completed'));
  if(scenario==='mismatched')assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,mismatchedResume:scenario==='mismatched',holdResume:scenario==='stop'})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('two ordinary no-call Runs retain the context directly for voice',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Multiple untouched memory turns'),agent=await f.createIdleAgent(chat,'Worker');
  for(let index=0;index<2;index++){
   const before=(await f.detail(agent.id)).runs.map(run=>run.id);
   await f.send(agent.id,'Original objective turn '+index);
   await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===index+1,'ordinary turn');
   await native.sendTool('ponderosa_message',{text:'Ordinary task complete '+index});
   await f.settled(agent.id,before);
  }
  const text='Continue aloud.';
  const voice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const moved=await retainedVoiceTurn(store,native,agent,text,2);
  await native.sendTool('ponderosa_voice_reply',{});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(moved.runId),'voice task completed',20000);
  const status=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voice.message.communicationEventId}/${agent.id}`));
  assert.equal(status.memoryExposure.state,'valid');assert.equal(status.reply.state,'completed');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

for(const operation of ['search','save','invalid'])test(`a prior ${operation} memory attempt allows verified voice continuity`,{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Memory attempt'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  const tool=operation==='save'?'ponderosa_local_memory_save':'ponderosa_local_memory_search';
  const args=operation==='save'?{text:'Synthetic fact.',destination:'chat'}:operation==='search'?{query:'Synthetic search'}:{};
  await native.sendTool(tool,args);
  const response=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory result');
  if(operation==='invalid')assert.equal(response.result.success,false);else assert.equal(response.result.success,true);
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await retainedVoiceTurn(store,native,agent,'Continue aloud.');
  await native.sendTool('ponderosa_voice_reply',{});await f.settled(agent.id,prior);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('re-registering the same Run cannot erase a memory attempt',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Reentered memory witness'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  const response=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory response');
  assert.equal(response.result.success,true);
  const memory=localMemoryFor(f.app),active=memory.ports.activeRuns.get(agent.id);
  assert.ok(active?.messageCapability);memory.beginUnusedMemoryWitness(active.messageCapability);
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await retainedVoiceTurn(store,native,agent,'Continue aloud.');
  await native.sendTool('ponderosa_voice_reply',{});await f.settled(agent.id,prior);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

for(const change of ['grant','restart'])test(`${change} after a no-call Run keeps the voice task on the same thread`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Changed memory authority'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  if(change==='grant')f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  else await f.reopen();
  const text='Continue aloud.';
  const voice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const moved=await retainedVoiceTurn(store,native,agent,text);
  await native.sendTool('ponderosa_voice_reply',{});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(moved.runId),'voice task completed',20000);
  const status=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voice.message.communicationEventId}/${agent.id}`));
  assert.equal(status.reply.state,'completed');assert.equal(status.memoryExposure.state,'valid');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('grant removal while no-call voice resume is paused prevents provider submission',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Grant changed during resume'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused voice resume');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await native.releaseThread();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND id NOT IN (SELECT value FROM json_each(?)) AND status IN ('failed','outcome_unknown','cancelled')").get(agent.id,JSON.stringify(prior)),'grant change rejected');
  const calls=await native.requests();assert.equal(calls.filter(x=>x.method==='turn/start').length,1);assert.equal(calls.filter(x=>x.method==='thread/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.state==='completed'));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('a newly discovered prior unknown Run blocks no-call voice submission',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prior unknown Run'),agent=await f.createIdleAgent(chat,'Worker');
  store.sqlite.prepare("INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES (?,2) ON CONFLICT(agent_id) DO UPDATE SET next_fencing_token=2").run(agent.id);
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  const first=store.sqlite.prepare('SELECT fencing_token,scope_key FROM scheduler_runs WHERE id=?').get(prior[0]);assert.equal(first.fencing_token,2);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused voice resume');
  const now=new Date().toISOString();
  store.sqlite.prepare("INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,scope_key) VALUES (?,?,?,'outcome_unknown','synthetic',?,1,'injecting',?,?,?,?)").run(randomUUID(),chat.projectId,agent.id,now,now,now,now,first.scope_key);
  await native.releaseThread();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND fencing_token>2 AND status IN ('failed','outcome_unknown')").get(agent.id),'unknown history rejected');
  const calls=await native.requests();assert.equal(calls.filter(x=>x.method==='turn/start').length,1);assert.equal(calls.filter(x=>x.method==='thread/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('a newly discovered prior unknown Run blocks an effort continuation without Local Memory',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prior unknown Run'),agent=await f.createIdleAgent(chat,'Worker');
  store.sqlite.prepare("INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES (?,2) ON CONFLICT(agent_id) DO UPDATE SET next_fencing_token=2").run(agent.id);
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  const first=store.sqlite.prepare('SELECT fencing_token,scope_key FROM scheduler_runs WHERE id=?').get(prior[0]);assert.equal(first.fencing_token,2);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{effort:'high'}));
  await f.send(agent.id,'Continue the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused voice resume');
  const now=new Date().toISOString();
  store.sqlite.prepare("INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,scope_key) VALUES (?,?,?,'outcome_unknown','synthetic',?,1,'injecting',?,?,?,?)").run(randomUUID(),chat.projectId,agent.id,now,now,now,now,first.scope_key);
  await native.releaseThread();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND fencing_token>2 AND status IN ('failed','outcome_unknown')").get(agent.id),'unknown history rejected');
  const calls=await native.requests();assert.equal(calls.filter(x=>x.method==='turn/start').length,1);assert.equal(calls.filter(x=>x.method==='thread/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter});
});

test('a newly discovered later unknown Run blocks an effort continuation without Local Memory',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prior unknown Run'),agent=await f.createIdleAgent(chat,'Worker');
  store.sqlite.prepare("INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES (?,2) ON CONFLICT(agent_id) DO UPDATE SET next_fencing_token=2").run(agent.id);
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const old=store.resumeSessionState(agent.id),prior=(await f.detail(agent.id)).runs.map(run=>run.id);
  const first=store.sqlite.prepare('SELECT fencing_token,scope_key FROM scheduler_runs WHERE id=?').get(prior[0]);assert.equal(first.fencing_token,2);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{effort:'high'}));
  await f.send(agent.id,'Continue the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='thread/resume'),'paused voice resume');
  const now=new Date().toISOString(),synthetic=randomUUID();
  store.sqlite.prepare("INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,scope_key) VALUES (?,?,?,'outcome_unknown','synthetic',?,100,'injecting',?,?,?,?)").run(synthetic,chat.projectId,agent.id,now,now,now,now,first.scope_key);
  await native.releaseThread();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND fencing_token>2 AND id<>? AND status IN ('failed','outcome_unknown')").get(agent.id,synthetic),'unknown history rejected');
  const calls=await native.requests();assert.equal(calls.filter(x=>x.method==='turn/start').length,1);assert.equal(calls.filter(x=>x.method==='thread/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,old.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdResume:true})).adapter});
});

test('memory revoked after the retained voice turn begins invalidates the live stream',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Revoked during retained voice'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'First task complete.'});await f.settled(agent.id);
  const prior=(await f.detail(agent.id)).runs.map(run=>run.id),text='Continue aloud.';
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const moved=await retainedVoiceTurn(store,native,agent,text),run={id:moved.runId};
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  const search=await until(async()=>{const calls=(await native.requests()).filter(x=>x.toolResponse);return calls.length>=2?calls.at(-1).toolResponse:undefined;},'memory search response');
  assert.equal(search.result.success,true);
  await native.sendTool('ponderosa_voice_reply',{});
  const streaming=await until(()=>store.readEvents(agent.id).find(row=>row.event.type==='voice_reply'&&row.event.reply.state==='streaming'),'voice streaming');
  assert.match(streaming.event.reply.text,/objective continues safely/);
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
  const invalid=await until(()=>store.readEvents(agent.id).find(row=>row.event.type==='voice_reply'&&row.event.reply.failureReason==='context_changed'),'voice invalidation');
  assert.equal(invalid.event.reply.state,'failed');
  await native.releaseVoice();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status IN ('completed','failed','cancelled','outcome_unknown')").get(run.id),'revoked voice Run terminal',20000);
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.state==='completed'));
  const communications=new CoordinationV3Store(store.sqlite).runtimeCommunications(chat.projectId).filter(row=>row.payload.communication?.sender.kind==='agent'&&row.payload.communication.sender.executionId===run.id);
  assert.equal(communications.length,0,'stale voice context must not publish a canonical reply');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,holdVoiceCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


for(const [label,restriction] of [['workflow-only','workflow.scripts'],['other-provider connector','connector:claude:other']])test(`unrelated ${label} change during native open does not block exact Codex input`,{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Unrelated capability during native open'),agent=await f.createIdleAgent(chat,'Worker');
  store.updateAgent(agent.id,{model:'fixture',effort:'medium'});
  const text='Original task after unrelated capability change.';
  await f.send(agent.id,text);
  await until(async()=>(await native.requests()).some(row=>row.method==='thread/start'),'native open held',10000);
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[restriction]});
  await native.releaseThread();
  const submitted=await until(async()=>(await native.requests()).find(row=>row.method==='turn/start'),'exact input after unrelated policy change',5000);
  assert.ok(JSON.stringify(submitted).includes(text));
  const run=store.sqlite.prepare("SELECT * FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(agent.id);
  assert.ok(run);assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_run_pauses WHERE agent_id=? AND state IN ('paused','resume_requested')").get(agent.id).n,0);
  await native.sendTool('ponderosa_message',{text:'Original task completed after unrelated change.'});
  await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{holdThreadStart:true,advertiseModels:true})).adapter});
});


for (const interruption of ['pause','stop','restart','peer request','changed access']) {
 test(interruption==='changed access' ? 'Codex reconstructs authorized context after changed access' : `Codex retains the native thread after ${interruption}`,{timeout:30000},async t=>{
  let store,native;
  await withFixture(t,async f=>{
   const chat=await f.createChat('Interrupted native generation');
   const agent=await f.createIdleAgent(chat,'Worker');
   const turns=async()=>(await native.requests()).filter(item=>item.method==='turn/start');
   await f.send(agent.id,'First completed objective.');
   await until(async()=>(await turns()).length===1,'first native turn');
   await native.sendTool('ponderosa_message',{text:'First objective complete.'});
   await f.settled(agent.id);
   const accepted=store.resumeSessionState(agent.id);
   await f.send(agent.id,'Interrupted task with an unverified effect.');
   await until(async()=>(await turns()).length===2,'interrupted turn');
   const active=await until(()=>store.sqlite.prepare(`SELECT r.id FROM scheduler_runs r
      JOIN scheduler_prompt_injections i ON i.run_id=r.id WHERE r.agent_id=? AND r.status='running'
      AND i.kind='turn' AND i.state='acknowledged'`).get(agent.id),'acknowledged interrupted input');
   if(interruption==='restart'||interruption==='changed access') {
    await f.reopen();
    await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='outcome_unknown'").get(active.id),'restart fences prior Run');
   } else {
    const action=interruption==='pause'?'pause':'cancel';
    const result=f.ok(await f.api('POST',`/api/agents/${agent.id}/${action}`,{targetRunId:active.id,idempotencyKey:randomUUID()}));
    await until(()=>store.sqlite.prepare("SELECT 1 FROM provider_operation_outbox WHERE run_id=? AND operation='interrupt' AND state='completed'").get(active.id),'exact cleanup');
    if(interruption==='pause') f.ok(await f.api('POST',`/api/agents/${agent.id}/resume`,{pauseId:result.pauseId,idempotencyKey:randomUUID()}));
   }
   if(interruption==='changed access') new CapabilityPolicyStore(store.sqlite).put({
    scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserRead],
   });
   if(interruption==='peer request'){
    const peer=await f.createIdleAgent(chat,'Peer');
    new CoordinationV3Store(store.sqlite).coordinate({projectId:chat.projectId,conversationId:chat.id,
     requesterAgentId:peer.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
     requests:[{recipientAgentId:agent.id,lifetime:{kind:'indefinite'},payload:{text:'Independent objective after interruption.'}}]});
   }else if(interruption!=='pause') await f.send(agent.id,'Independent objective after interruption.');
   const next=await until(async()=>(await turns())[2],'native continuation',10000);
   if (interruption==='changed access') {
    assert.notEqual(next.params.threadId,accepted.sessionId);
    assert.match(JSON.stringify(next), /First objective complete/);
    assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(active.id).status,'outcome_unknown');
   } else assert.equal(next.params.threadId,accepted.sessionId);
   assert.match(JSON.stringify(next),interruption==='pause'?/human resumed/:/Independent objective after interruption/);
   if (interruption==='changed access') {
    const prompt=next.params.input[0].text;
    const current=prompt.slice(prompt.indexOf('Current request:'));
    assert.match(current,/Do not resume, repeat or claim completion/);
    assert.doesNotMatch(current,/Interrupted task with an unverified effect/);
   } else assert.doesNotMatch(JSON.stringify(next),/Interrupted task with an unverified effect/);
   assert.equal((await native.requests()).filter(x=>x.method==='thread/start').length,interruption==='changed access'?2:1);
   assert.equal((await native.requests()).filter(x=>x.method==='thread/compact/start').length,0);
   if(interruption==='peer request')await native.sendTool('ponderosa_update_request',{text:'Synthetic continuation complete.'});
   else await native.sendTool('ponderosa_message',{text:'Synthetic continuation complete.'});
   await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND fencing_token>(SELECT fencing_token FROM scheduler_runs WHERE id=?) AND status='completed'").get(agent.id,active.id),'continuation completes');
  },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine: async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 });
}

test('workflow-only Codex refresh admits the existing request in a fresh session', {timeout:30000}, async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const owner=f.ok(await f.api('POST','/api/branches',{name:'Profile workflow',idempotencyKey:randomUUID()}));
  const chat=f.ok(await f.api('POST',`/api/branches/${owner.id}/chats`,{label:'Workflow-only context',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
  const agent=f.ok(await f.api('POST',`/api/branches/engine/projects/${chat.projectId}/agents`,{
   title:'Profile worker',engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID(),
  }));
  const definition={
   schema:'ponderosa.branch.v1',name:'Profile workflow',trigger:{kind:'manual'},entry:'qualify',controls:[],
   steps:[{id:'qualify',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:'Apply the workflow qualification criteria.'}],
   edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}},
  };
  const branch=f.ok(await f.api('POST','/api/branches/deploy',{
   chatId:'',branchId:owner.id,expectedVersionId:'',idempotencyKey:randomUUID(),definition,bindings:{agents:{worker:agent.id},directories:{}},
  }));
  const start=input=>f.api('POST',`/api/branches/${branch.id}/executions`,{occurrenceKey:randomUUID(),input}).then(f.ok);
  const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  const settled=execution=>until(()=>store.sqlite.prepare("SELECT 1 FROM branch_executions WHERE id=? AND state='completed'").get(execution.id),'workflow completed');
  const first=await start('Initial profile record');
  const initial=await until(async()=>(await turns())[0],'first workflow task');
  assert.match(JSON.stringify(initial),/Initial profile record/);
  await native.sendTool('ponderosa_update_request',{text:'Initial profile verified'});
  await settled(first);
  await f.settled(agent.id,[],'/api/branches/engine');
  assert.deepEqual(store.acceptedProviderSessionCommunicationEventIds(agent.id),[]);
  const oldSession=store.resumeSessionId(agent.id);
  f.ok(await f.api('PATCH',`/api/branches/engine/agents/${agent.id}`,{model:'fixture-next'}));
  const second=await start('Current profile input from the workflow');
  const task=await until(async()=>(await turns())[1],'current workflow task');
  assert.notEqual(task.params.threadId,oldSession);
  assert.equal(task.params.model,'fixture-next');
  assert.match(JSON.stringify(task),/Current profile input from the workflow/);
  assert.match(JSON.stringify(task),/Apply the workflow qualification criteria/);
  assert.doesNotMatch(JSON.stringify(task),/Initial profile record|continuation handoff/i);
  await native.sendTool('ponderosa_update_request',{text:'Current profile verified'});
  await settled(second);
  for(const {id} of [first,second]){
   const result=store.sqlite.prepare(`SELECT attempt.request_id, attempt.state FROM branch_attempts attempt
    JOIN branch_step_executions step ON step.id=attempt.step_execution_id WHERE step.execution_id=?`).all(id);
   assert.equal(result.length,1);
   assert.equal(result[0].state,'completed');
  }
  assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM scheduler_runs WHERE agent_id=? AND provider_session_id=? AND status='completed'").get(agent.id,oldSession).n,1);
  assert.equal(store.resumeSessionId(agent.id),task.params.threadId);
  assert.equal((await turns()).length,2);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('incompatible native refresh recovers saved messages without carrying forward employer work', {timeout:45000}, async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Submission reconciliation'),agent=await f.createIdleAgent(chat,'Worker');
  const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  await f.send(agent.id,'Original employer action.');
  const original=await until(async()=>(await turns())[0],'original task');
  await native.sendTool('ponderosa_message',{text:'The result of the original action is uncertain.'});
  await f.settled(agent.id);
  const source=store.providerCommandContextBoundary(agent.id);
  const originalRun=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(source.executionId);
  const delivered=store.sqlite.prepare('SELECT activation_id FROM scheduler_run_activations WHERE run_id=?').get(source.executionId).activation_id;
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Reconcile uncertain results using current permissions.'}));
  new CapabilityPolicyStore(store.sqlite).put({
   scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserInteract],
  });

  // Save both messages with their existing reservation holds before the scheduler runs.
  const peek=CoordinationV3Store.prototype.peekNextRunnable;
  CoordinationV3Store.prototype.peekNextRunnable=()=>undefined;
  const saved=[];
  let rollover,ambiguous;
  try {
   rollover=f.ok(await f.api('POST',`/api/agents/${agent.id}/compact`,{}));
   const authority=new CoordinationV3Store(store.sqlite);
   for(const message of ['Try again.','What evidence is available?']){
    await f.send(agent.id,message);
    const row=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND json_extract(payload_json,'$.dispatch.text')=?").get(agent.id,message);
    assert.ok(row);
    assert.ok(authority.holdSettingsTransitionReservation({projectId:chat.projectId,agentId:agent.id,activationId:row.id,fingerprint:'a'.repeat(64)}));
    saved.push({id:row.id,message});
   }
   await f.send(agent.id,'Already dispatched input.');
   ambiguous=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND json_extract(payload_json,'$.dispatch.text')='Already dispatched input.'").get(agent.id).id;
   store.sqlite.prepare("INSERT INTO scheduler_run_activations(run_id,activation_id,attached_at) VALUES(?,?,?)")
    .run(source.executionId,ambiguous,new Date().toISOString());
   assert.ok(authority.holdUncertainSettingsTransitionReservation({
    projectId:chat.projectId,agentId:agent.id,activationId:ambiguous,scopeKey:originalRun.scope_key,fingerprint:'a'.repeat(64),
   }));
  } finally { CoordinationV3Store.prototype.peekNextRunnable=peek; }
  await f.reopen();
  const failed=await until(()=>store.sqlite.prepare("SELECT last_error FROM context_rollovers WHERE id=? AND state='failed'").get(rollover.rolloverId),'native preflight failure');
  assert.match(failed.last_error,/handoff contract is incompatible/);
  const {runtimeCapabilityAllows}=await import('../../apps/server/dist/runtime-capability-policy.js');
  for(const [index,item] of saved.entries()){
   const next=await until(async()=>(await turns())[index+1],'saved reconciliation message');
   assert.notEqual(next.params.threadId,original.params.threadId);
   const prompt=next.params.input[0].text;
   assert.match(prompt,/CONTEXT RECOVERY/);
   assert.equal(prompt.split(item.message).length-1,1,'saved input appears exactly once in its provider turn');
   assert.match(JSON.stringify(next),/result of the original action is uncertain/);
   const attached=store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(item.id);
   assert.equal(attached.length,1);
   const capability={agentId:agent.id,runId:attached[0].run_id};
   assert.ok(runtimeCapabilityAllows(store,capability,'ponderosa_browser_inspect'));
   assert.ok(!runtimeCapabilityAllows(store,capability,'ponderosa_browser_act'));
   assert.ok(!runtimeCapabilityAllows(store,capability,'ponderosa_browser_open'));
   assert.ok(!runtimeCapabilityAllows(store,capability,'ponderosa_browser_upload'));
   await native.sendTool('ponderosa_message',{text:'The earlier outcome remains uncertain.'});
   await until(()=>store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND state='consumed'").get(item.id),'saved message answered');
  }
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(source.executionId),originalRun);
  assert.equal((await turns()).length,3,'no native handoff or earlier task was submitted again');
  assert.equal(store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(delivered).state,'consumed');
  assert.equal(store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(ambiguous).state,'pending');
  assert.ok(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(ambiguous));
  for(const id of [delivered,ambiguous]){
   assert.deepEqual(store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(id),[{run_id:originalRun.id}]);
   assert.equal(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='incompatible_handoff_recovery'").get(id),undefined);
  }
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});
