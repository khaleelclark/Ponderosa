import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentStore, CoordinationV3Store, CapabilityPolicyStore } from '../../packages/agents/dist/index.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';
import { inertClaudeHandoff } from '../shared/inert-claude-handoff.mjs';
import { ownedChroma } from '../memory/portability-fixture.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { CAPABILITY_IDS } from '@ponderosa/core';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {localMemoryFor} from '../../apps/server/dist/local-memory.js';
import {runtimeManagedRules, runtimePromptCompatibilityHash, runtimeSystemPrompt} from '../../apps/server/dist/prompts.js';
import {environmentFactsPrompt} from '../../apps/server/dist/runtime-environment-facts.js';

async function accessRevocationPause(store,agentId,phase,kind){
 const pause=await until(()=>store.sqlite.prepare(`SELECT p.id,p.run_id,p.state,p.rollover_id,p.checkpoint_json,r.status,r.side_effects_fenced_at
  FROM agent_run_pauses p JOIN scheduler_runs r ON r.id=p.run_id
  WHERE p.agent_id=? AND p.state=? AND json_extract(p.checkpoint_json,?)=?
    AND json_extract(p.checkpoint_json,?)=1 AND r.status=? AND r.side_effects_fenced_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM scheduler_run_activations a JOIN agent_activations x ON x.id=a.activation_id WHERE a.run_id=r.id AND x.kind=?)`).get(agentId,"paused","$.phase",phase,"$.accessRevocationHold","cancelled",kind),"exact revoked Run paused and fenced",20000);
 await until(()=>store.sqlite.prepare("SELECT 1 FROM provider_operation_outbox WHERE idempotency_key=? AND state=?").get("pause:"+pause.id,"completed"),"revoked provider drained",20000);
 return pause;
}

for(const concurrentChange of ['access','prompt'])test(`memory-enabled voice preserves earlier work through an isolated managed handoff (${concurrentChange})`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Managed voice transition'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  store.sqlite.prepare('INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES (?,10)').run(agent.id);
  await f.send(agent.id,'Preserve the original objective and its completed research.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  const response=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory result');
  assert.equal(response.result.success,true);
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  store.sqlite.prepare('UPDATE scheduler_agent_fences SET next_fencing_token=20 WHERE agent_id=?').run(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  const voice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue the original objective aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const transition=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'settings handoff requested',20000);
  assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(item=>(item.kind==='operational'||['attention','urgent'].includes(item.severity))&&(item.agentId===agent.id||item.conversationId===chat.id)),false,'requested automatic handoff is quiet');
  const pending=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending' ORDER BY created_at DESC LIMIT 1").get(agent.id);
  assert.ok(pending,'the voice task remains queued');
  const starts=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old-session handoff',20000);
  assert.equal(starts[1].params.threadId,starts[0].params.threadId);
  assert.equal(starts[1].params.model,starts[0].params.model,'handoff uses the old accepted model');
  assert.equal(starts[1].params.effort,starts[0].params.effort,'handoff uses the old accepted effort');
  assert.ok(!JSON.stringify(starts[1]).includes('Continue the original objective aloud.'),'queued voice work is not submitted to the old thread');
  await native.sendAnswer('Objective: finish the original work. Research is complete; continue with the remaining work.');
  const continuation=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement confirmation',20000);
  assert.notEqual(continuation[2].params.threadId,starts[0].params.threadId);
  assert.ok(JSON.stringify(continuation[2]).includes('Research is complete; continue with the remaining work.'),'replacement input includes the actual managed handoff');
  assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(pending.id).state,'pending');
  assert.ok(!JSON.stringify(continuation[2]).includes('Continue the original objective aloud.'));
  await native.sendAnswer('Continuity context received.');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state='completed' AND completion_reason='replacement_verified'").get(transition.id),'replacement verified',20000);
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'queued voice task',20000);
  assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(item=>(item.kind==='operational'||['attention','urgent'].includes(item.severity))&&(item.agentId===agent.id||item.conversationId===chat.id)),false,'verified replacement and admitted task stay quiet');
  assert.equal(final[3].params.threadId,continuation[2].params.threadId);
  assert.ok(JSON.stringify(final[3]).includes('Continue the original objective aloud.'));
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1,'one managed transition serves this voice task');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(pending.id).n,1,'original voice task attaches exactly once');
  await native.sendTool('ponderosa_voice_reply',{});await f.settled(agent.id);
  const reply=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voice.message.communicationEventId}/${agent.id}`));
  assert.equal(reply.reply.state,'completed');
  const retainedMemory=localMemoryFor(f.app),retainedPacket=store.acceptedProviderSessionInput(agent.id),retainedBoundary=store.providerCommandContextBoundary(agent.id);
  const retainedProof=await retainedMemory.prepareRetainedInputProof({agentId:agent.id,chatId:chat.id,sessionId:store.resumeSessionId(agent.id),
   originRunId:retainedPacket.executionId,sourceRunId:retainedBoundary.executionId,currentRunId:randomUUID()});
  assert.equal(retainedProof.isCurrent(),true);
  store.sqlite.exec('SAVEPOINT inherited_memory_uncertainty');
  try{
   const now=new Date().toISOString();
   store.sqlite.prepare(`INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,scope_key)
    VALUES(?,?,?,'outcome_unknown','synthetic',?,15,'injecting',?,?,?,?)`).run(randomUUID(),chat.projectId,agent.id,now,now,now,now,`conversation:${chat.id}`);
   assert.equal(retainedProof.isCurrent(),false,'uncertainty in inherited context below the replacement origin still fences admission');
  }finally{store.sqlite.exec('ROLLBACK TO inherited_memory_uncertainty; RELEASE inherited_memory_uncertainty');}
  assert.equal(retainedProof.isCurrent(),true);
  store.sqlite.exec('SAVEPOINT inherited_memory_ancestry');
  try{
   store.sqlite.prepare("UPDATE agent_activations SET payload_json=json_set(payload_json,'$.settingsTransition.authorizationOriginRunId',?) WHERE kind='context_rollover_handoff' AND json_extract(payload_json,'$.rolloverId')=?").run(randomUUID(),transition.id);
   assert.equal(retainedProof.isCurrent(),false,'a captured proof cannot outlive its exact handoff lineage');
  }finally{store.sqlite.exec('ROLLBACK TO inherited_memory_ancestry; RELEASE inherited_memory_ancestry');}
  assert.equal(retainedProof.isCurrent(),true);
  for(const text of ['A second compatible voice turn.','A third compatible voice turn.']){
   const before=(await native.requests()).filter(x=>x.method==='turn/start').length;
   f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text,idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
   const turns=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length>before?rows:undefined;},'compatible voice continuation',20000);
   assert.equal(turns.length,before+1,'compatible voice does not submit another handoff');
   assert.equal(turns.at(-1).params.threadId,continuation[2].params.threadId,'completed managed generation is retained');
   assert.ok(JSON.stringify(turns.at(-1)).includes(text));
   await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic later memory search'});
   await native.sendTool('ponderosa_voice_reply',{});await f.settled(agent.id);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1,'successive compatible turns reuse one verified transition');
  }
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assert.equal(notices.items.some(item=>(item.kind==='operational'||['attention','urgent'].includes(item.severity))&&(item.agentId===agent.id||item.conversationId===chat.id)),false,'owned automatic handoff never interrupts the user');
  const beforeRevocation=(await native.requests()).filter(x=>x.method==='turn/start').length;
  const memory=localMemoryFor(f.app),prepare=memory.prepareRetainedInputProof;
  let checkedRun,release;const paused=new Promise(resolve=>release=resolve);
  memory.prepareRetainedInputProof=async function(input){
   const proof=await prepare.call(this,input);
   if(input.agentId===agent.id&&!checkedRun){checkedRun=input.currentRunId;await paused;}
   return proof;
  };
  let racedVoice;
  try{
   racedVoice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Access changed; do not reuse old memory.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
   await until(()=>checkedRun,'retained generation proof paused before provider input');
   if(concurrentChange==='access')f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
   else f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Guidance changed while retained voice memory was being verified.'}));
  }finally{release();memory.prepareRetainedInputProof=prepare;}
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status IN ('failed','cancelled')").get(checkedRun),'stale retained input is refused',20000);
  const afterRevocation=(await native.requests()).filter(x=>x.method==='turn/start').slice(beforeRevocation);
  assert.ok(afterRevocation.every(turn=>!JSON.stringify(turn).includes('Access changed; do not reuse old memory.')),'changed access cannot reuse the old task context');
  const racedStatus=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${racedVoice.message.communicationEventId}/${agent.id}`));
  assert.ok(!racedStatus.reply?.text,'no voice reply is published from the stale retained input');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,emitVoiceContextUsage:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('revoking memory during a managed handoff prevents the old summary from being carried forward',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Managed transition revocation'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const rollover=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'handoff requested',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old-session handoff',20000);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await native.sendAnswer('Synthetic revoked summary must never transfer.');
  const pause=await accessRevocationPause(store,agent.id,'handoff','context_rollover_handoff');
  assert.equal(pause.rollover_id,rollover.id,'the exact rollover owns the paused handoff');
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending' AND payload_json LIKE ?").get(agent.id,'%Continue aloud.%'),'original voice task remains queued');
  const record=store.sqlite.prepare('SELECT handoff_event_id,state FROM context_rollovers WHERE id=?').get(rollover.id);
  assert.equal(record.handoff_event_id,null,'revoked content must never become a continuation handoff');
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='continuation_handoff'&&row.event.text?.includes('Synthetic revoked summary')));
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('Synthetic revoked summary')));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('revoking memory while replacement opens prevents the handoff from being submitted',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Replacement revocation'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff',20000);
  const rollover=store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id);assert.ok(rollover);
  await native.sendAnswer('Synthetic source summary, permitted before revocation.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='thread/start').length>=2,'replacement opening',20000);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await native.releaseThread();
  const pause=await accessRevocationPause(store,agent.id,'replacement','context_rollover_continuation');
  assert.equal(pause.rollover_id,rollover.id,'the exact rollover owns the paused replacement');
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending' AND payload_json LIKE ?").get(agent.id,'%Continue aloud.%'),'original voice task remains queued');
  const calls=await native.requests();
  assert.ok(!calls.filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('Synthetic source summary, permitted before revocation.')),'revoked handoff never reaches replacement');
  assert.equal(calls.filter(x=>x.method==='turn/start'&&x.params?.threadId==='inert-reviewed-thread-2').length,0);
  const active=store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(agent.id);
  if(active)f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:active.id,idempotencyKey:randomUUID()}));
  await new Promise(resolve=>setTimeout(resolve,250));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true,holdReplacementStart:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('revoking memory while the managed voice reply streams invalidates publication',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Voice stream revocation'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  const voice=f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'handoff turn',20000);
  await native.sendAnswer('Original objective retained.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=3,'replacement confirmation',20000);
  await native.sendAnswer('Continuity context received.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=4,'voice turn',20000);
  await native.sendTool('ponderosa_voice_reply',{});
  await until(()=>store.readEvents(agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.state==='streaming'),'voice streaming',20000);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await native.releaseVoice();
  const pause=await accessRevocationPause(store,agent.id,'source','human_message');
  assert.ok(JSON.stringify(JSON.parse(pause.checkpoint_json).sourceActivations).includes('Continue aloud.'),'original voice task remains in the durable pause');
  const status=await until(async()=>{const s=f.ok(await f.api('GET',`/api/conversations/${chat.id}/voice-replies/${voice.message.communicationEventId}/${agent.id}`));return s.runStatus==='cancelled'&&s.reply?.state==='failed'?s:undefined;},'cancelled voice projected as failed',20000);
  assert.equal(status.memoryExposure.state,'invalid');
  assert.notEqual(status.reply.state,'completed');
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.runId===pause.run_id&&row.event.reply.state==='completed'),'no completed voice event is published');
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE payload_json LIKE '%The objective continues safely.%'").get().n,0,'no stale final answer becomes canonical Communication');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,holdVoiceCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('interrupted managed handoff is not automatically replayed after restart',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Interrupted handoff'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const rollover=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'handoff requested',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff submitted',20000);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_prompt_injections i JOIN scheduler_run_activations a ON a.run_id=i.run_id JOIN agent_activations x ON x.id=a.activation_id WHERE x.kind='context_rollover_handoff' AND i.state='acknowledged'").get(),'handoff acknowledged',20000);
  await f.reopen();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state IN ('failed','outcome_unknown')").get(rollover.id),'interrupted handoff recorded',20000);
  await new Promise(resolve=>setTimeout(resolve,300));
  const rows=store.sqlite.prepare("SELECT state FROM agent_activations WHERE kind='context_rollover_handoff' AND json_extract(payload_json,'$.rolloverId')=?").all(rollover.id);
  assert.equal(rows.length,1,'an uncertain handoff must not be scheduled a second time');
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start'&&x.params?.threadId==='inert-reviewed-thread-1').length,2,'no repeated input on the old thread');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('interrupted transition exposes one retained-input incident after restart',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Interrupted handoff'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const rollover=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'handoff requested',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff submitted',20000);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_prompt_injections i JOIN scheduler_run_activations a ON a.run_id=i.run_id JOIN agent_activations x ON x.id=a.activation_id WHERE x.kind='context_rollover_handoff' AND i.state='acknowledged'").get(),'handoff acknowledged',20000);
  // Isolate the notice projection for an original task in retry_pending.
  const original=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending'").get(agent.id);
  assert.ok(original);
  store.sqlite.prepare("UPDATE agent_activations SET state='retry_pending' WHERE id=?").run(original.id);
  await f.reopen();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state IN ('failed','outcome_unknown')").get(rollover.id),'interrupted handoff recorded',20000);
  const notice=await until(async()=>f.ok(await f.api('GET','/api/notifications')).items.find(item=>item.title.includes('Cannot Respond Yet')&&item.body.includes('messages are retained')),'canonical retained-input incident',20000);
  for(let i=0;i<4;i++)assert.equal(f.ok(await f.api('GET','/api/notifications')).items.find(item=>item.id===notice.id)?.body,notice.body,'repeated reconciliation preserves one canonical reason instead of alternating handoff failures');
  assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(original.id).state,'retry_pending');
  const rows=store.sqlite.prepare("SELECT state FROM agent_activations WHERE kind='context_rollover_handoff' AND json_extract(payload_json,'$.rolloverId')=?").all(rollover.id);
  assert.equal(rows.length,1,'an uncertain handoff must not be scheduled a second time');
  const calls=await native.requests();
  assert.equal(calls.filter(x=>x.method==='turn/start'&&x.params?.threadId==='inert-reviewed-thread-1').length,2,'no repeated input on the old thread');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('model change after a memory read transfers the objective before queued work',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Managed model transition'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Keep the original objective through the model change.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic search'});
  await until(async()=>(await native.requests()).some(x=>x.toolResponse),'memory result');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next',role:'Updated standing instructions.'}));
  await f.send(agent.id,'Continue work using the selected model.');
  const turns=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old handoff',20000);
  assert.equal(turns[1].params.threadId,turns[0].params.threadId);
  assert.equal(turns[1].params.model,'fixture','handoff uses the old accepted model');
  assert.ok(!JSON.stringify(turns[1]).includes('Continue work using the selected model.'));
  await native.sendAnswer('Research is complete. Continue the original objective.');
  const confirmation=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement confirmation',20000);
  assert.notEqual(confirmation[2].params.threadId,turns[0].params.threadId);
  assert.equal(confirmation[2].params.model,'fixture-next');
  assert.ok(JSON.stringify(confirmation[2]).includes('Research is complete. Continue the original objective.'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'queued model task',20000);
  assert.equal(final[3].params.threadId,confirmation[2].params.threadId);
  assert.equal(final[3].params.model,'fixture-next');
  assert.ok(JSON.stringify(final[3]).includes('Continue work using the selected model.'));
  await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('forgetting a previously read source during handoff prevents stale summary transfer',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Forgotten memory source'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic coral lighthouse source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id,'synthetic source was saved');
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  const response=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory read');
  assert.ok(JSON.stringify(response).includes('Synthetic coral lighthouse source.'));
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated standing guidance requires a managed session transition.'}));
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/direct-messages`,{text:'Continue aloud.',idempotencyKey:randomUUID(),recipients:[{agentId:agent.id}],activeRunDelivery:'steer',voiceReply:true}));
  const rollover=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'handoff requested',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff submitted',20000);
  f.ok(await f.api('POST','/api/local-memory/global',{operation:'forget',chunk_id:id,destination:'global'}));
  await native.sendAnswer('Synthetic coral lighthouse source must no longer be transferred.');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs r JOIN scheduler_run_activations a ON a.run_id=r.id JOIN agent_activations x ON x.id=a.activation_id WHERE x.kind='context_rollover_handoff' AND r.status IN ('failed','outcome_unknown')").get(),'changed source stopped handoff',20000);
  assert.equal(store.sqlite.prepare('SELECT handoff_event_id FROM context_rollovers WHERE id=?').get(rollover.id).handoff_event_id,null);
  assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='continuation_handoff'&&row.event.text?.includes('Synthetic coral lighthouse')));
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('Synthetic coral lighthouse source must no longer')));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


test('peer Request waits for the new model handoff and retains its exact assignment',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Peer model transition'),peer=await f.createIdleAgent(chat,'Manager'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Keep the original worker objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first worker turn');
  await native.sendTool('ponderosa_message',{text:'Initial research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next',role:'Updated standing instructions.'}));
  const coordination=new CoordinationV3Store(store.sqlite),request=coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,
   requesterAgentId:peer.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
   requests:[{recipientAgentId:agent.id,lifetime:{kind:'indefinite'},payload:{text:'Peer assignment: compare the two synthetic results.'}}]}).requestIds[0];
  const activation=store.sqlite.prepare("SELECT a.id FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id WHERE s.source_kind='request' AND s.source_id=? AND a.kind='coordination_request'").get(request);
  assert.ok(activation);
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'peer old-session handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);assert.equal(old[1].params.model,'fixture');
  assert.ok(!JSON.stringify(old[1]).includes('Peer assignment: compare'));
  assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(activation.id).state,'pending');
  await native.sendAnswer('Worker objective and initial research retained.');
  const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'peer replacement confirmation',20000);
  assert.equal(next[2].params.model,'fixture-next');assert.ok(JSON.stringify(next[2]).includes('Worker objective and initial research retained.'));
  assert.ok(!JSON.stringify(next[2]).includes('Peer assignment: compare'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'peer Request',20000);
  assert.equal(final[3].params.threadId,next[2].params.threadId);assert.ok(JSON.stringify(final[3]).includes('Peer assignment: compare the two synthetic results.'));
  await native.sendTool('ponderosa_update_request',{requestId:request,kind:'completed',text:'Synthetic comparison complete.'});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM coordination_requests WHERE id=? AND state='completed'").get(request),'peer Request completed',20000);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(activation.id).n,1,'original Request attached exactly once');
  await f.settled(agent.id);
  const peerRun=store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(peer.id);
  if(peerRun)f.ok(await f.api('POST',`/api/agents/${peer.id}/cancel`,{targetRunId:peerRun.id,idempotencyKey:randomUUID()}));
  await new Promise(resolve=>setTimeout(resolve,300));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter});
});

test('ordinary text after a real global-memory revocation waits for safe context review',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Text after source revocation'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic revoked coral source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Preserve the original user objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original task');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  const read=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  assert.ok(JSON.stringify(read).includes('Synthetic revoked coral source.'));
  await native.sendTool('ponderosa_message',{text:'Earlier result: Synthetic revoked coral source.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id);assert.ok(accepted?.sessionId);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assert.ok(notices.items.some(item=>item.title.includes('Context Needs Review')&&item.body.includes('revoked or changed')));
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('a failed handoff reservation keeps the exact task queued and does not retry after restart',{timeout:90000},async t=>{
 let store,native,attempts=0;
 const original=CoordinationV3Store.prototype.requestContextRollover;
 CoordinationV3Store.prototype.requestContextRollover=function(input){
  if(input.settingsTransition){attempts++;throw new Error('Synthetic known pre-dispatch reservation failure');}
  return original.call(this,input);
 };
 t.after(()=>{CoordinationV3Store.prototype.requestContextRollover=original;});
 await withFixture(t,async f=>{
  const chat=await f.createChat('Handoff reservation failure'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Preserve this original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'First work complete.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next',role:'Updated standing instructions.'}));
  await f.send(agent.id,'Continue the same objective using the new model.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'durable exact hold',20000);
  assert.equal(attempts,1);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assert.ok(notices.items.some(item=>item.title.includes('Context Needs Review')&&item.body.includes('could not prepare')));
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(attempts,1,'same failure is not retried automatically');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  await f.reopen();await new Promise(resolve=>setTimeout(resolve,400));
  assert.equal(attempts,1,'restart must preserve the same hold without replay');
  assert.equal(store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(held.id).state,'pending');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  const incident=notices.items.find(item=>item.title.includes('Context Needs Review'));
  const key=randomUUID(),retry=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/message-deliveries/${held.id}/retry`,{idempotencyKey:key}));
  assert.equal(retry.activationId,held.id,'retry preserves the exact original message');
  await until(()=>attempts===2,'one human-requested retry');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(held.id),'second failed hold');
  const again=f.ok(await f.api('GET','/api/notifications'));
  assert.ok(again.items.some(item=>item.title.includes('Context Needs Review')&&(item.status??'open')==='open'),'a later failure retains the notice');
  assert.equal(again.items.find(item=>item.title.includes('Context Needs Review')).id,incident.id,'accepted retry never resolves/reopens the same incident');
  const replay=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/message-deliveries/${held.id}/retry`,{idempotencyKey:key}));
  assert.equal(replay.replayed,true,'replaying the same retry response cannot dispatch again');
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(attempts,2);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter});
});

test('changed Chat guidance uses accepted old handoff and current replacement instructions',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Changed guidance transition');
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Synthetic old Chat guidance.'}));
  const agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Preserve the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'Original work complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Synthetic new Chat guidance.'}));
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  await f.send(agent.id,'Continue using the updated guidance.');
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);assert.equal(old[1].params.model,'fixture');
  assert.ok(!JSON.stringify(old[1]).includes('Continue using the updated guidance.'));
  await native.sendAnswer('The original objective and prior work remain relevant.');
  const confirmed=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'new confirmation',20000);
  const opened=(await native.requests()).filter(x=>x.method==='thread/start');
  assert.equal(opened.length,2);assert.ok(JSON.stringify(opened[1]).includes('Synthetic new Chat guidance.'));
  assert.ok(JSON.stringify(confirmed[2]).includes('The original objective and prior work remain relevant.'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'queued task',20000);
  assert.equal(final[3].params.threadId,confirmed[2].params.threadId);assert.ok(JSON.stringify(final[3]).includes('Continue using the updated guidance.'));
  await native.sendTool('ponderosa_message',{text:'Updated task complete.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter});
});


test('same-model Chat guidance preserves the original objective through one managed handoff',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Same-model guidance transition');
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Synthetic earlier guidance.'}));
  const agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Preserve the original objective and completed research.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'Research completed.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Synthetic updated guidance.'}));
  await f.send(agent.id,'Continue with the updated guidance.');
  const pending=await until(()=>store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending' AND payload_json LIKE ?").get(agent.id,'%Continue with the updated guidance.%'),'original task stays pending',20000);
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);
  assert.equal(old[1].params.model,old[0].params.model);
  assert.ok(!JSON.stringify(old[1]).includes('Continue with the updated guidance.'));
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{title:'Renamed During Handoff'}));
  await native.sendAnswer('The original objective remains; earlier research is complete.');
  const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement',20000);
  assert.notEqual(next[2].params.threadId,old[0].params.threadId);
  assert.ok(JSON.stringify(next[2]).includes('The original objective remains; earlier research is complete.'));
  const opened=(await native.requests()).filter(x=>x.method==='thread/start');
  assert.equal(opened.length,2);
  assert.ok(JSON.stringify(opened[1]).includes('Synthetic updated guidance.'));
  assert.ok(JSON.stringify(opened[1]).includes('Renamed During Handoff'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'original queued task',20000);
  assert.equal(final[3].params.threadId,next[2].params.threadId);
  assert.ok(JSON.stringify(final[3]).includes('Continue with the updated guidance.'));
  await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(pending.id).n,1);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


test('guidance changed after lease defers the uninjected task into a managed handoff',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prompt edit during admission'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective and prior work.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'Initial work complete.'});await f.settled(agent.id);
  const originalLease=CoordinationV3Store.prototype.leaseNextRun;let changed=false;
  CoordinationV3Store.prototype.leaseNextRun=function(...args){
   const lease=originalLease.apply(this,args);
   if(lease && !changed && lease.agentId===agent.id && lease.activations.some(a=>a.kind==='human_message')){
    changed=true;assert.ok(store.updateConversation(chat.id,{instructions:'Guidance edited after preflight.'}));
   }
   return lease;
  };
  t.after(()=>{CoordinationV3Store.prototype.leaseNextRun=originalLease;});
  await f.send(agent.id,'The exact queued objective.');
  const handoff=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old session handoff after deferral',20000);
  assert.equal(changed,true);
  assert.equal(handoff[1].params.threadId,handoff[0].params.threadId);
  assert.ok(!JSON.stringify(handoff[1]).includes('The exact queued objective.'));
  const task=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND payload_json LIKE ? ORDER BY created_at DESC LIMIT 1").get(agent.id,'%The exact queued objective.%');assert.ok(task);
  const prior=store.sqlite.prepare("SELECT r.* FROM scheduler_runs r JOIN scheduler_run_activations a ON a.run_id=r.id WHERE a.activation_id=? AND r.status='cancelled'").get(task.id);
  assert.ok(prior);assert.equal(prior.prompt_injection_state,'not_injected');assert.equal(prior.started_at,null);
  await native.sendAnswer('The objective and earlier work remain.');
  const confirmation=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement confirmation',20000);
  assert.ok(JSON.stringify(confirmation[2]).includes('The objective and earlier work remain.'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'queued task',20000);
  assert.equal(final[3].params.threadId,confirmation[2].params.threadId);
  assert.ok(JSON.stringify(final[3]).includes('The exact queued objective.'));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start'&&JSON.stringify(x).includes('The exact queued objective.')).length,1);
  await native.sendTool('ponderosa_message',{text:'Finished the exact task.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('a later guidance change during the handoff cannot publish a stale replacement',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prompt changes during handoff'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'Initial work complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'First updated guidance.'}));
  await f.send(agent.id,'Original pending task.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff',20000);
  const rollover=store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id);assert.ok(rollover);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Second updated guidance.'}));
  await native.sendAnswer('This stale handoff must not be transferred.');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state IN ('failed','outcome_unknown')").get(rollover.id),'held stale handoff',20000);
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND state IN ('pending','retry_pending') AND payload_json LIKE ?").get(agent.id,'%Original pending task.%'));
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('This stale handoff must not be transferred.')));
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('Original pending task.')));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


test('same-model guidance handoff retains an unchanged authorized memory source',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prompt transition with memory'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic violet observatory source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Preserve the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  const read=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory read');
  assert.ok(JSON.stringify(read).includes('Synthetic violet observatory source.'));
  await native.sendTool('ponderosa_message',{text:'Initial research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated guidance for the same model.'}));
  await f.send(agent.id,'Continue the original objective.');
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);
  await native.sendAnswer('Objective retained, including the authorized violet source.');
  const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement',20000);
  assert.ok(JSON.stringify(next[2]).includes('Objective retained, including the authorized violet source.'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'original queued task',20000);
  assert.equal(final[3].params.threadId,next[2].params.threadId);
  assert.ok(JSON.stringify(final[3]).includes('Continue the original objective.'));
  await native.sendTool('ponderosa_message',{text:'The objective is complete.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'prompt_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('revoking a read memory during a same-model guidance handoff prevents transfer',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prompt transition revoked memory'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic revoked violet source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Preserve the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  const read=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory read');
  assert.ok(JSON.stringify(read).includes('Synthetic revoked violet source.'));
  await native.sendTool('ponderosa_message',{text:'Initial research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated guidance for the same model.'}));
  await f.send(agent.id,'Continue the original objective.');
  const rollover=await until(()=>store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'prompt handoff',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff',20000);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await native.sendAnswer('Synthetic revoked source must never transfer.');
  const pause=await accessRevocationPause(store,agent.id,'handoff','context_rollover_handoff');
  assert.equal(pause.rollover_id,rollover.id);
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND state IN ('pending','retry_pending') AND payload_json LIKE ?").get(agent.id,'%Continue the original objective.%'));
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('Synthetic revoked source must never transfer.')));
  assert.equal(store.sqlite.prepare('SELECT handoff_event_id FROM context_rollovers WHERE id=?').get(rollover.id).handoff_event_id,null);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'prompt_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


for (const mode of ['disabled','stopped','dismissed','enabled','retired','retired-dismiss','revoked','retired-dismiss-revoked']) test(`Retry recovers an interrupted prompt handoff after restart without replay (mode ${mode})`,{timeout:90000},async t=>{
 const retiredDismiss=mode.startsWith('retired-dismiss');
 const memoryMode=['stopped','dismissed'].includes(mode)?'disabled':mode.endsWith('revoked')?'revoked':retiredDismiss?'retired':mode;
 let store,native;
 let billingMode='subscription';
 await withFixture(t,async f=>{
  const chat=await f.createChat('Interrupted prompt handoff'),agent=await f.createIdleAgent(chat,'Worker');
  if(memoryMode==='revoked')f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  await f.send(agent.id,'Preserve the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Guidance changed for this task.'}));
  const attachment=f.ok(await f.api('POST',`/api/agents/${agent.id}/attachments`,Buffer.from('Original saved attachment'),{
    'content-type':'application/octet-stream','x-ponderosa-filename':'original-feedback.txt','x-ponderosa-media-type':'text/plain',
  }));
  const sent=await f.send(agent.id,'The original queued task remains.',{attachmentIds:[attachment.id]});
  const rollover=await until(()=>store.sqlite.prepare("SELECT * FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'prompt handoff',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'handoff submitted',20000);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_prompt_injections i JOIN scheduler_run_activations a ON a.run_id=i.run_id JOIN agent_activations x ON x.id=a.activation_id WHERE x.kind='context_rollover_handoff' AND i.state='acknowledged' AND json_extract(x.payload_json,'$.rolloverId')=?").get(rollover.id),'handoff acknowledged',20000);
  billingMode='api';
  await f.reopen();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state IN ('failed','outcome_unknown')").get(rollover.id),'interrupted handoff recorded',20000);
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE kind='context_rollover_handoff' AND json_extract(payload_json,'$.rolloverId')=?").get(rollover.id).n,1);
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND state IN ('pending','retry_pending') AND payload_json LIKE ?").get(agent.id,'%The original queued task remains.%'));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_context_recovery_requests WHERE agent_id=?').get(agent.id).n,0,'the handoff stays held until the operator retries');
  const receipt=(await f.detail(agent.id)).messages.find(message=>message.communicationEventId===sent.communicationEventId)?.deliveryReceipts?.[0];
  const boundary=store.uncertainProviderContextRecoveryBoundary(agent.id);
  assert.ok(boundary,'the interrupted handoff has an exact retained-session boundary');
  assert.equal(receipt?.settingsTransitionHold,'retry_available');
  assert.equal(receipt.canRetry,true);
  const target=`/api/projects/${chat.projectId}/message-deliveries/${receipt.activationId}/retry`;
  const coordinator=new CoordinationV3Store(store.sqlite);
  const handoff=coordinator.contextRecovery.interruptedSettingsHandoff(boundary,receipt.activationId);
  assert.equal(handoff?.id,rollover.id);
  assert.equal(Boolean(handoff.authorizationSignatureHash),memoryMode!=='disabled');
  store.sqlite.exec('SAVEPOINT handoff_work');
  try {
    store.sqlite.prepare(`INSERT INTO events(agent_id,seq,type,payload_json,created_at)
      SELECT ?,coalesce(max(seq),0)+1,'work_start',?,? FROM events WHERE agent_id=?`)
      .run(agent.id,JSON.stringify({type:'work_start',kind:'command',executionId:boundary.sourceRunId}),new Date().toISOString(),agent.id);
    assert.equal(coordinator.contextRecovery.interruptedSettingsHandoff(boundary,receipt.activationId),undefined,'observed tool work requires review');
  } finally {store.sqlite.exec('ROLLBACK TO handoff_work; RELEASE handoff_work');}
  const blocked=await f.api('POST',target,{idempotencyKey:'retry-provider-mismatch'});
  assert.equal(blocked.status,409);
  assert.match(blocked.body.error,/Recheck provider sign-in/);
  assert.equal(coordinator.contextRecovery.active(agent.id),undefined);
  let stoppedId, dismissedRetired;
  if(mode==='stopped'||mode==='dismissed'){
   coordinator.contextRecovery.requestDeliveryRetry(boundary,receipt.activationId);
   stoppedId=coordinator.contextRecovery.active(agent.id).id;
   const recoveryPath='/api/agents/'+agent.id+'/context-recoveries/'+stoppedId;
   const stopped=f.ok(await f.api('POST',recoveryPath+'/stop'));
   assert.equal(stopped.request.progress.phase,'held');
   assert.equal(stopped.sourceWork,'held_unknown');
   billingMode='subscription';
   await f.reopen();
   assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id)?.progress?.phase,'held');
   assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
   if(mode==='dismissed'){
    const retry=CoordinationV3Store.prototype.retryMessageDelivery;
    CoordinationV3Store.prototype.retryMessageDelivery=function(input){
     const recovery=this.contextRecovery;
     if(input.idempotencyKey==='retry-racing-dismiss'){
      recovery.dismiss(agent.id,stoppedId);
     }else if(input.idempotencyKey==='retry-racing-replacement'){
      const observed=recovery.deliveryRetryObservation(agent.id,receipt.activationId);
      recovery.requestDeliveryRetry(boundary,receipt.activationId,observed);
      const replacement=recovery.active(agent.id).id;
      recovery.stopDeliveryRetry(agent.id,replacement);
      recovery.dismiss(agent.id,replacement);
     }
     return retry.call(this,input);
    };
    try{
     for(const idempotencyKey of ['retry-racing-dismiss','retry-racing-replacement']){
      const stale=await f.api('POST',target,{idempotencyKey});
      assert.equal(stale.status,409);
      assert.match(stale.body.error,/Delivery recovery changed/);
      assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id),undefined);
     }
    }finally{CoordinationV3Store.prototype.retryMessageDelivery=retry;}
    const dismissed=f.ok(await f.api('POST',recoveryPath+'/dismiss',{acknowledgeStillBlocked:true}));
    assert.equal(dismissed.request.state,'dismissed');
    assert.equal(dismissed.sourceWork,'held_unknown');
   }
  }
  billingMode='subscription';
  if(memoryMode==='retired'||memoryMode==='revoked'){
   const memory=localMemoryFor(f.app), validate=memory.transitionAuthorizationStillValid.bind(memory);
   memory.transitionAuthorizationStillValid=(...args)=>Boolean(store.resumeSessionState(agent.id))&&validate(...args);
   assert.equal((await f.api('POST',target,{idempotencyKey:'retry-before-restart'})).status,202);
   const retired=await until(()=>{
    const progress=coordinator.contextRecovery.active(agent.id)?.progress;
    return progress?.reconstructionRolloverId&&progress.maintenanceAttempts===3&&progress;
   },'retired recovery with exhausted attempts',20000);
   assert.ok(retired.reconstructionRolloverId);
   const beforeStop=coordinator.contextRecovery.active(agent.id);
   const held=f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${beforeStop.id}/stop`));
   assert.equal(held.request.progress.phase,'held');
   assert.equal(held.request.progress.reconstructionRolloverId,retired.reconstructionRolloverId);
   assert.equal((await f.api('POST',target,{idempotencyKey:'retry-before-restart'})).status,409);
   assert.equal(store.resumeSessionState(agent.id),undefined);
   assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
   if(retiredDismiss){
    const dismissed=f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${beforeStop.id}/dismiss`,{acknowledgeStillBlocked:true}));
    assert.equal(dismissed.request.state,'dismissed');
    assert.equal(dismissed.request.progress.phase,'held');
    dismissedRetired=dismissed.request;
   }
   await f.reopen();
   if(retiredDismiss){
    assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id),undefined);
    assert.equal((await f.api('POST',target,{idempotencyKey:'retry-before-restart'})).status,409);
    const projected=(await f.detail(agent.id)).messages.find(message=>message.communicationEventId===sent.communicationEventId)?.deliveryReceipts?.[0];
    assert.equal(projected.settingsTransitionHold,'retry_available');
    assert.equal(projected.canRetry,true);
   }
   if(memoryMode==='revoked'){
    f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
    const denied=await f.api('POST',target,{idempotencyKey:'retry-after-revocation'});
    assert.equal(denied.status,409);
    assert.match(denied.body.error,/memory access could not be verified/);
    assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(receipt.activationId).n,0);
    return;
   }
  }
  if(retiredDismiss){
   const retry=CoordinationV3Store.prototype.retryMessageDelivery;
   CoordinationV3Store.prototype.retryMessageDelivery=function(input){
    if(input.idempotencyKey==='retired-race'){
     const recovery=this.contextRecovery;
     const observed=recovery.deliveryRetryObservation(agent.id,receipt.activationId);
     recovery.requestDeliveryRetry(boundary,receipt.activationId,observed);
     const replacement=recovery.active(agent.id);
     recovery.stopDeliveryRetry(agent.id,replacement.id);
     recovery.dismiss(agent.id,replacement.id);
    }
    if(['retired-process-pending','retired-generation-changed'].includes(input.idempotencyKey)){
     store.sqlite.exec('SAVEPOINT changed_retirement');
     try {
      if(input.idempotencyKey==='retired-process-pending'){
       store.sqlite.prepare(`INSERT INTO provider_process_authority
         (id,worker_id,purpose,agent_id,project_id,run_id,pid,pgid,birth_marker,created_at)
         VALUES('test-drain','test','native',?,?,?,2147483647,2147483647,'fixture',?)`)
         .run(agent.id,chat.projectId,boundary.sourceRunId,new Date().toISOString());
      }else{
       store.sqlite.prepare(`INSERT INTO events(agent_id,seq,type,payload_json,created_at)
         SELECT ?,coalesce(max(seq),0)+1,'session_reset','{"reason":"tool_contract_changed"}',? FROM events WHERE agent_id=?`)
         .run(agent.id,new Date().toISOString(),agent.id);
      }
      return retry.call(this,input);
     } finally {store.sqlite.exec('ROLLBACK TO changed_retirement; RELEASE changed_retirement');}
    }
    return retry.call(this,input);
   };
   try {
    for(const [idempotencyKey,error] of [['retired-race',/Delivery recovery changed/],
      ['retired-process-pending',/generation has not drained/],['retired-generation-changed',/retirement changed/]]){
     const stale=await f.api('POST',target,{idempotencyKey});
     assert.equal(stale.status,409);
     assert.match(stale.body.error,error);
     assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id),undefined);
    }
    assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
   } finally {CoordinationV3Store.prototype.retryMessageDelivery=retry;}
  }
  const retry=await f.api('POST',target,{idempotencyKey:'retry-original'});
  assert.equal(retry.status,202,JSON.stringify(retry.body));
  const activeReplay=await f.api('POST',target,{idempotencyKey:'retry-original'});
  assert.equal(activeReplay.status,202);
  assert.equal(activeReplay.body.replayed,true);
  assert.equal(activeReplay.body.activationId,receipt.activationId);
  const turns=await until(async()=>{
    const requests=(await native.requests()).filter(x=>x.method==='turn/start');return requests.length>=3?requests:undefined;
  },'saved delivery starts with recovered context',20000);
  assert.equal(turns.length,3,'no second handoff turn');
  assert.notEqual(turns[2].params.threadId,turns[1].params.threadId);
  assert.ok(JSON.stringify(turns[2]).includes('The original queued task remains.'));
  assert.ok(JSON.stringify(turns[2]).includes('original-feedback.txt'));
  assert.equal(turns.filter(turn=>JSON.stringify(turn).includes('The original queued task remains.')).length,1);
  await native.sendTool('ponderosa_message',{text:'Feedback received.'});await f.settled(agent.id,[boundary.sourceRunId]);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(receipt.activationId).n,1);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM provider_context_recovery_requests WHERE agent_id=? AND state='dismissed' AND json_extract(progress_json,'$.phase')='canonical_reconstructed'").get(agent.id).n,1);
  assert.deepEqual(store.sqlite.prepare('SELECT status,fencing_token FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),
   {status:'outcome_unknown',fencing_token:boundary.sourceFence});
  if(dismissedRetired){
   const receipts=store.sqlite.prepare('SELECT id,state,progress_json FROM provider_context_recovery_requests WHERE agent_id=? ORDER BY rowid').all(agent.id);
   assert.equal(receipts.length,3,'the stale request creates no receipt alongside the competing and successful reservations');
   assert.deepEqual(receipts[0],{id:dismissedRetired.id,state:'dismissed',progress_json:JSON.stringify(dismissedRetired.progress)});
   const latest=JSON.parse(receipts.at(-1).progress_json);
   assert.equal(latest.phase,'canonical_reconstructed');
   assert.equal(latest.reconstructionRolloverId,dismissedRetired.progress.reconstructionRolloverId);
   assert.equal(latest.reconstructionPredecessorRolloverId,dismissedRetired.progress.reconstructionPredecessorRolloverId);
   assert.notEqual(latest.deliveryRetryAttemptId,dismissedRetired.progress.deliveryRetryAttemptId);
  }
  if(stoppedId){
   const rows=store.sqlite.prepare(`SELECT id,state,json_extract(progress_json,'$.phase') phase
     FROM provider_context_recovery_requests WHERE agent_id=? ORDER BY created_at`).all(agent.id);
   assert.equal(rows.length,mode==='dismissed'?3:1);
   assert.equal(rows[0].id,stoppedId);
   assert.equal(rows.at(-1).phase,'canonical_reconstructed');
   if(mode==='dismissed')assert.equal(rows[0].phase,'held');
   assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${stoppedId}/stop`)).status,409);
  }
  const replay=await f.api('POST',target,{idempotencyKey:'retry-original'});
  assert.equal(replay.status,409);
  assert.equal(replay.body.replayed,true);
  assert.equal(replay.body.state,'not_retryable');
  assert.equal((await f.api('POST',target,{idempotencyKey:'different-retry'})).status,409);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,3);
 },{providerAuthStatus:async()=>({authenticated:true,billingMode,source:'cli_status'}),storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:memoryMode==='disabled'?undefined:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'retry_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


test('combined model and prompt change holds if target guidance changes before replacement',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Combined transition target'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first turn');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'First target guidance.'}));
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  await f.send(agent.id,'The original queued task.');
  const rollover=await until(()=>store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='requested'").get(agent.id),'handoff',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff',20000);
  const originalLease=CoordinationV3Store.prototype.leaseNextRun;let changed=false;
  CoordinationV3Store.prototype.leaseNextRun=function(...args){
   const lease=originalLease.apply(this,args);
   if(lease && !changed && lease.agentId===agent.id && lease.activations.some(a=>a.kind==='context_rollover_continuation')){
    changed=true;assert.ok(store.updateConversation(chat.id,{instructions:'Later target guidance.'}));
   }
   return lease;
  };
  t.after(()=>{CoordinationV3Store.prototype.leaseNextRun=originalLease;});
  await native.sendAnswer('Original objective preserved in the handoff.');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state IN ('failed','outcome_unknown')").get(rollover.id),'changed target held',20000);
  assert.equal(changed,true);
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE agent_id=? AND state IN ('pending','retry_pending') AND payload_json LIKE ?").get(agent.id,'%The original queued task.%'));
  const turns=(await native.requests()).filter(x=>x.method==='turn/start');
  assert.equal(turns.length,2,'the changed target never receives the handoff or queued work');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

for(const missingPrompt of [false,true])test('legacy prompt boundary holds original task; missing prompt='+missingPrompt,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Legacy prompt change'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Preserve earlier objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first turn');
  await native.sendTool('ponderosa_message',{text:'Initial work complete.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id),packet=store.acceptedProviderSessionInput(agent.id);assert.ok(packet?.exactSystemPrompt);
  store.sqlite.prepare("UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.normalRuntimeContract'), provider_system_prompt=CASE WHEN ? THEN '' ELSE provider_system_prompt END WHERE execution_id=?").run(Number(missingPrompt),packet.executionId);
  assert.equal(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract,undefined);
  if(missingPrompt)f.ok(await f.api('PATCH','/api/workspace/preferences',{globalInstructions:'Changed workspace guidance after legacy session.'}));
  else f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Changed guidance after legacy session.'}));
  await f.send(agent.id,'The original queued work.');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM activation_sources h JOIN agent_activations a ON a.id=h.activation_id WHERE a.agent_id=? AND h.source_kind='settings_transition_reservation_wait' AND a.state IN ('pending','retry_pending')").get(agent.id),'legacy prompt review hold',20000);
  assert.equal(store.resumeSessionState(agent.id).sessionId,accepted.sessionId);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1);
  assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(item=>item.agentId===agent.id&&['attention','urgent'].includes(item.severity)),false,'Incomplete internal evidence remains quiet and retains work');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('capability change after verified replacement holds the exact queued task',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Access changes after replacement'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first turn');
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Updated guidance.'}));
  await f.send(agent.id,'The exact pending objective.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=2,'old handoff',20000);
  await native.sendAnswer('Original objective retained.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=3,'replacement confirmation',20000);
  const originalLease=CoordinationV3Store.prototype.leaseNextRun;let changed=false;
  CoordinationV3Store.prototype.leaseNextRun=function(...args){
   const lease=originalLease.apply(this,args);
   if(lease && !changed && lease.agentId===agent.id && lease.activations.some(a=>a.kind==='human_message')){
    changed=true;new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserRead]});
   }
   return lease;
  };
  t.after(()=>{CoordinationV3Store.prototype.leaseNextRun=originalLease;});
  await native.sendAnswer('Continuity context received.');
  await until(()=>changed,'queued-task lease',20000);
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.state FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.payload_json LIKE ? AND s.source_kind='settings_transition_reservation_wait' AND a.state IN ('pending','retry_pending')`).get(agent.id,'%The exact pending objective.%'),'exact task held for access review',20000);
  assert.ok(held);
  assert.ok(!(await native.requests()).filter(x=>x.method==='turn/start').some(x=>JSON.stringify(x).includes('The exact pending objective.')));
  assert.ok(!store.readEvents(agent.id).some(e=>e.event.type==='session_reset'&&e.event.reason==='tool_contract_changed'));
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


for(const timing of ['idle','during-run'])test('workspace prompt refresh preserves native-only work across '+timing+' edit',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Workspace prompt continuity'),agent=await f.createIdleAgent(chat,'Worker');
  const finding='Synthetic private tool finding: violet relay is disconnected.';
  const objective='Inspect the relay, preserve findings, and finish the original objective.';
  const history=()=>store.sqlite.prepare('SELECT row_key,text FROM chat_search_messages WHERE project_id=? ORDER BY row_key').all(agent.projectId);
  await f.send(agent.id,objective);
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial native work');
  await native.sendWorkResult(finding);
  await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output===finding),'native-only tool result retained');
  assert.ok(!JSON.stringify(history()).includes(finding),'tool work is not silently published as Communication');
  const edit=async()=>{
   const before=history(),accepted=store.resumeSessionState(agent.id);
   const preferences=f.ok(await f.api('GET','/api/workspace/preferences'));
   const patch=timing==='idle'?{globalInstructions:'Keep relay verification explicit.'}:{profile:{...preferences.profile,displayName:'Relay Reviewer'}};
   f.ok(await f.api('PATCH','/api/workspace/preferences',patch));
   assert.deepEqual(history(),before,'workspace edit leaves canonical history unchanged');
   assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted?.sessionId,'edit retains accepted context until verified handoff');
  };
  if(timing==='during-run')await edit();
  await native.sendTool('ponderosa_message',{text:'Inspection progressed; the original objective is not complete.'});await f.settled(agent.id);
  assert.ok(store.resumeSessionState(agent.id)?.sessionId);
  if(timing==='idle')await edit();
  const followup='Continue the original relay objective.';
  await f.send(agent.id,followup);
  const starts=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length>=2?rows:undefined;},'old-context handoff',20000);
  assert.equal(starts[1].params.threadId,starts[0].params.threadId,'handoff inspects the context that observed tool work');
  assert.ok(!JSON.stringify(starts[1]).includes(followup),'queued task is not replayed into old context');
  const summary=objective+' '+finding+' The objective remains unfinished.';
  await native.sendAnswer(summary);
  const replacement=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length>=3?rows:undefined;},'verified replacement input',20000);
  assert.notEqual(replacement[2].params.threadId,starts[0].params.threadId);
  assert.ok(JSON.stringify(replacement[2]).includes(summary),'actual handoff carries native-only finding and unfinished objective');
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length>=4?rows:undefined;},'original queued input',20000);
  assert.equal(final[3].params.threadId,replacement[2].params.threadId);
  assert.ok(JSON.stringify(final[3]).includes(followup));
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.equal(store.readEvents(agent.id).filter(x=>x.event.type==='session_reset').length,0,'no direct bounded fresh-seed reset');
  await native.sendTool('ponderosa_message',{text:'The original objective is complete.'});await f.settled(agent.id);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,4,'no uncertain replay or extra provider turn');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


test('unchanged known prompt continues the accepted native session',{timeout:90000},async t=>{
 let store,native;await withFixture(t,async f=>{
  const chat=await f.createChat('Unchanged prompt'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'The original objective remains unfinished.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'Progress only.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id);assert.ok(store.acceptedProviderSessionInput(agent.id)?.exactSystemPrompt);
  await f.send(agent.id,'Continue the same objective.');
  const rows=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length===2?x:undefined;},'compatible continuation');
  assert.equal(rows[1].params.threadId,rows[0].params.threadId);
  assert.equal(store.resumeSessionState(agent.id).sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,0);
  await native.sendTool('ponderosa_message',{text:'Objective complete.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

// Pine DEV (Nov 16): switching Codex to Claude left the Codex session and held
// the next message for context review forever. A switch starts fresh instead.
test('switching engines starts the next message fresh instead of holding it for context review',{timeout:90000},async t=>{
 let store,native;await withFixture(t,async f=>{
  const chat=await f.createChat('Engine switch'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Original Codex objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_message',{text:'Progress only.'});await f.settled(agent.id);
  assert.ok(store.resumeSessionState(agent.id),'the Codex session is retained before the switch');
  f.ok(await f.api('PATCH','/api/workspace/preferences',{globalInstructions:'Engine-specific instructions differ.'}));
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{activeEngine:'claude'}));
  await f.send(agent.id,'First message after switching to Claude.');
  const message=await until(()=>store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND json_extract(payload_json,'$.dispatch.text')=?").get(agent.id,'First message after switching to Claude.'),'queued message');
  await until(()=>store.sqlite.prepare('SELECT 1 FROM scheduler_run_activations WHERE activation_id=?').get(message.id),'message admitted to a Run',20000);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(message.id).n,0,'no context-review hold');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,0,'no cross-engine handoff is attempted');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'the old Codex session receives nothing');
 },{diagnosticProvider:true,storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('fresh prompt lookup failure preserves its redacted cause and exact queued work',{timeout:90000},async t=>{
 let store,native,fail=false;
 const secret='synthetic-prompt-token-7342',name='PONDEROSA_TEST_PROMPT_TOKEN',prior=process.env[name];process.env[name]=secret;
 t.after(()=>{if(prior===undefined)delete process.env[name];else process.env[name]=prior;});
 const original=AgentStore.prototype.acceptedProviderSessionInput;
 AgentStore.prototype.acceptedProviderSessionInput=function(...args){const packet=original.apply(this,args);return fail&&packet?{...packet,get exactSystemPrompt(){throw new Error('Synthetic saved prompt lookup failed '+secret);}}:packet;};
 t.after(()=>{AgentStore.prototype.acceptedProviderSessionInput=original;});
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prompt lookup failure'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Preserve original objective.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first turn');
  await native.sendTool('ponderosa_message',{text:'Progress only.'});await f.settled(agent.id);
  const diagnostics=[],log=f.app.log,info=log.info;log.info=(...args)=>{diagnostics.push(JSON.stringify(args));};t.after(()=>{log.info=info;});
  const accepted=store.resumeSessionState(agent.id);fail=true;
  f.ok(await f.api('PATCH','/api/workspace/preferences',{globalInstructions:'Changed workspace instructions.'}));
  await f.send(agent.id,'The exact queued objective.');
  const held=await until(()=>store.sqlite.prepare("SELECT a.id FROM agent_activations a JOIN activation_sources h ON h.activation_id=a.id WHERE a.agent_id=? AND a.state='pending' AND h.source_kind='settings_transition_reservation_wait'").get(agent.id),'exact context hold',20000);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assert.equal(notices.items.some(x=>x.agentId===agent.id&&['attention','urgent'].includes(x.severity)),false,'Unreadable saved evidence is retained quietly');
  assert.ok(diagnostics.some(value=>value.includes('Synthetic saved prompt lookup failed')),'Fresh bounded cause remains in developer diagnostics');
  assert.ok(!JSON.stringify([notices,diagnostics]).includes(secret),'Known secret is redacted from private diagnostic and public presentation');
  assert.equal(store.resumeSessionState(agent.id).sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'failure does not dispatch or replay');
  fail=false;
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


test('human capability grant preserves native-only work through the old restrictive handoff',{timeout:90000},async t=>{
 let store,native,selectedAgent,validatedGrant=false;
 const requestTransition=CoordinationV3Store.prototype.requestContextRollover;
 CoordinationV3Store.prototype.requestContextRollover=function(input){
  if(input.agentId===selectedAgent&&input.settingsTransition){
   for(const key of ['targetRestrictionsHash','targetSystemPromptHash'])assert.throws(()=>requestTransition.call(this,{...input,settingsTransition:{...input.settingsTransition,[key]:'0'.repeat(64)}}),/exact capability grant/,'canonical transaction rejects a substituted grant or instruction binding');
   validatedGrant=true;
  }
  return requestTransition.call(this,input);
 };
 t.after(()=>{CoordinationV3Store.prototype.requestContextRollover=requestTransition;});
 await withFixture(t,async f=>{
  const chat=await f.createChat('Grant continuity'),agent=await f.createIdleAgent(chat,'Worker');
  selectedAgent=agent.id;
  const url=`/api/agents/${agent.id}/capabilities`,finding='Synthetic native-only result: amber relay requires verification.';
  f.ok(await f.api('PUT',url,{revision:0,restrictedCapabilityIds:[CAPABILITY_IDS.hostFileImport]}));
  await f.send(agent.id,'Preserve relay findings and finish the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial native turn');
  await native.sendWorkResult(finding);
  await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output===finding),'native-only finding');
  await native.sendTool('ponderosa_message',{text:'Research progressed; relay verification remains.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id),before=store.sqlite.prepare('SELECT row_key,text FROM chat_search_messages WHERE project_id=? ORDER BY row_key').all(agent.projectId);
  assert.ok(!JSON.stringify(before).includes(finding));
  const granted=f.ok(await f.api('PUT',url,{revision:1,restrictedCapabilityIds:[]}));
  assert.deepEqual(granted.effective.restrictedCapabilityIds,[]);
  assert.deepEqual(store.sqlite.prepare('SELECT row_key,text FROM chat_search_messages WHERE project_id=? ORDER BY row_key').all(agent.projectId),before,'Save changes policy, never original history');
  assert.equal(store.resumeSessionState(agent.id).sessionId,accepted.sessionId);
  const followup='Continue relay verification with the newly approved tools.';await f.send(agent.id,followup);
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'owned old-restriction handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);assert.ok(!JSON.stringify(old[1]).includes(followup));
  const rollover=store.sqlite.prepare('SELECT * FROM context_rollovers WHERE agent_id=?').get(agent.id);assert.ok(rollover);assert.equal(validatedGrant,true);
  const handoffRun=store.sqlite.prepare("SELECT x.run_id FROM scheduler_run_activations x JOIN agent_activations a ON a.id=x.activation_id WHERE a.kind='context_rollover_handoff' AND json_extract(a.payload_json,'$.rolloverId')=?").get(rollover.id);assert.ok(handoffRun);
  const oldPacket=store.getProviderInput(handoffRun.run_id,true);assert.ok(oldPacket);
  assert.deepEqual(oldPacket.sourceManifest.normalRuntimeContract.capabilityRestrictions.restrictedCapabilityIds,[CAPABILITY_IDS.hostFileImport]);
  assert.ok(!oldPacket.sourceManifest.normalRuntimeContract.dynamicTools.some(x=>x.name==='ponderosa_import_file'));
  const summary='The original relay objective is unfinished. '+finding;await native.sendAnswer(summary);
  const replacement=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'expanded replacement',20000);
  assert.notEqual(replacement[2].params.threadId,old[0].params.threadId);assert.ok(JSON.stringify(replacement[2]).includes(summary));
  const current=store.sqlite.prepare('SELECT * FROM context_rollovers WHERE id=?').get(rollover.id),packet=store.getProviderInput(current.replacement_run_id,true);
  assert.deepEqual(packet.sourceManifest.normalRuntimeContract.capabilityRestrictions.restrictedCapabilityIds,[]);
  assert.ok(packet.sourceManifest.normalRuntimeContract.dynamicTools.some(x=>x.name==='ponderosa_import_file'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'original queued task',20000);
  assert.equal(final[3].params.threadId,replacement[2].params.threadId);assert.ok(JSON.stringify(final[3]).includes(followup));
  const pending=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND payload_json LIKE ?").get(agent.id,'%'+followup+'%');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(pending.id).n,1);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.ok(!store.readEvents(agent.id).some(x=>x.event.type==='session_reset'&&x.event.reason==='tool_contract_changed'));
  await native.sendTool('ponderosa_message',{text:'The relay objective is complete.'});await f.settled(agent.id);
  const savedPolicy=f.ok(await f.api('GET',url));assert.equal(savedPolicy.policy.revision,2);assert.deepEqual(savedPolicy.effective.restrictedCapabilityIds,[],'handoff never restores old human policy');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,4);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

async function prepareFolderGit(f,store,chat){
 const {writeFile}=await import('node:fs/promises'),{execFileSync}=await import('node:child_process');
 const cwd=store.getChatContext(chat.id).hostPath;
 assert.ok(cwd===f.root||cwd.startsWith(f.root+path.sep),'Git setup is confined to the owned fixture');
 const git=args=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=fixture@localhost',...args],{cwd,stdio:'pipe'});
 git(['init','--initial-branch=main']);await writeFile(path.join(cwd,'owned-fixture.txt'),'owned folder fixture\n');git(['add','owned-fixture.txt']);git(['commit','-m','Owned fixture']);
 return cwd;
}
async function folderStatus(f,id){return f.ok(await f.api('GET',`/api/agents/${id}/working-folder-change`));}

test('idle working-folder changes preserve native-only findings and verify the actual new cwd before queued work',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Working-folder continuity'),agent=await f.createIdleAgent(chat,'Worker');
  const shared=await prepareFolderGit(f,store,chat);
  await f.send(agent.id,'Preserve this objective and its private native research.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendWorkResult('Private native finding: violet gearbox 641.');
  await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.id==='synthetic-private-work'&&x.event.output==='Private native finding: violet gearbox 641.'),'native-only work');
  await native.sendTool('ponderosa_message',{text:'Research is recorded.'});await f.settled(agent.id);
  let expectedStarts=1;
  for(const mode of ['separate_git','shared']){
   const before=store.getAgent(agent.id),response=await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:mode});assert.equal(response.status,202);const first=f.ok(response);
   assert.equal(first.workingCopy.mode,before.workingCopy.mode,'pending Save does not pretend its mode is saved');
   assert.equal(first.workingCopyChange.phase,'handoff');
   const repeated=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:mode}));
   assert.equal(repeated.workingCopyChange.rolloverId,first.workingCopyChange.rolloverId);
   const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length===expectedStarts+1?x:undefined;},'one old-session handoff',20000);
   assert.equal(old.at(-1).params.threadId,old.at(-2).params.threadId);
   assert.equal(store.getAgent(agent.id).workingCopy.id,before.workingCopy.id,'handoff precedes folder mutation');
   if(mode==='shared')await f.send(agent.id,'Now complete the original objective once.');
   await native.sendAnswer('Continue the preserved objective. Private native finding: violet gearbox 641.');
   const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length===expectedStarts+2?x:undefined;},'new-cwd verification',20000);
   assert.notEqual(next.at(-1).params.threadId,old.at(-1).params.threadId);
   assert.ok(JSON.stringify(next.at(-1)).includes('violet gearbox 641'),'noncanonical native finding survives via the real handoff');
   const pending=await folderStatus(f,agent.id);assert.equal(pending.workingCopy.mode,mode);assert.equal(pending.workingCopyChange.phase,'verifying');
   const calls=await native.requests();assert.equal(calls.filter(x=>x.method==='thread/start').at(-1).params.cwd,pending.workingCopy.rootPath);
   assert.equal(calls.filter(x=>x.launchCwd).at(-1).launchCwd,pending.workingCopy.rootPath,'provider process actually launches at the new cwd');
   if(mode==='shared')assert.equal(pending.workingCopy.rootPath,shared);
   assert.equal(next.length,expectedStarts+2,'queued work stays out until replacement verification');
   await native.sendAnswer('Preserved context verified.');
   await until(async()=>(await folderStatus(f,agent.id)).workingCopyChange.phase==='completed','accepted new context',20000);
   expectedStarts+=2;
   if(mode==='shared'){
    const work=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length===expectedStarts+1?x:undefined;},'queued objective',20000);
    assert.equal(work.at(-1).params.threadId,next.at(-1).params.threadId);assert.ok(JSON.stringify(work.at(-1)).includes('Now complete the original objective once.'));
    await native.sendTool('ponderosa_message',{text:'Objective completed.'});expectedStarts++;
   }
   await f.settled(agent.id);
   const count=store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n;
   const same=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:mode}));assert.equal(same.workingCopy.mode,mode);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,count,'same-mode Save is a no-op');
  }
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,expectedStarts);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true,recordCwd:true})).adapter});
});

test('working-folder mutation refusal retains context and retries the same committed handoff without replay',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const {writeFile,unlink}=await import('node:fs/promises');
  const chat=await f.createChat('Folder failure and retry'),agent=await f.createIdleAgent(chat,'Worker');await prepareFolderGit(f,store,chat);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'}));
  await f.send(agent.id,'Keep the working-folder objective.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');
  await native.sendWorkResult('Native work is retained.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Native work is retained.'),'actual native work before reply');await native.sendTool('ponderosa_message',{text:'Native research is recorded.'});await f.settled(agent.id);
  const old=store.getAgent(agent.id),dirty=path.join(old.workingCopy.rootPath,'owned-untracked.txt');await writeFile(dirty,'preserve me');
  const saved=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'shared'}));
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'handoff');await native.sendAnswer('Keep the objective and native working state.');
  const held=await until(async()=>{const x=await folderStatus(f,agent.id);return x.workingCopyChange?.phase==='held'?x:undefined;},'dirty-copy refusal',20000);
  assert.equal(held.workingCopy.id,old.workingCopy.id);assert.equal(held.workingCopyChange.canKeepCurrent,true);assert.match(held.workingCopyChange.message,/changed|untracked|ignored|preserv/i);
  await f.send(agent.id,'Queued work must not silently reseed.');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
  await unlink(dirty);
  const retry=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'shared'}));assert.equal(retry.workingCopyChange.rolloverId,saved.workingCopyChange.rolloverId);
  const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length===3?x:undefined;},'same-handoff replacement',20000);
  assert.ok(JSON.stringify(next[2]).includes('Keep the objective and native working state.'));
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE agent_id=? AND kind='context_rollover_handoff'").get(agent.id).n,1,'retry never repeats compaction/handoff');
  await native.sendAnswer('Context verified.');await until(async()=>(await folderStatus(f,agent.id)).workingCopyChange.phase==='completed','verified',20000);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===4,'retained queued work',20000);
  await native.sendTool('ponderosa_message',{text:'Queued objective completed.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('restart during a working-folder handoff can keep the verified original folder without replay',{timeout:90000},async t=>{
 let store,native,authCache;
 const { EngineAuthStatusCache } = await import('../../apps/server/dist/engine-auth-cache.js');
 const snapshot=EngineAuthStatusCache.prototype.snapshot;
 t.mock.method(EngineAuthStatusCache.prototype,'snapshot',function(id){
  if(id==='codex')authCache=this;
  return snapshot.call(this,id);
 });
 let auth={authenticated:true,billingMode:'subscription',source:'cli_status'};
 await withFixture(t,async f=>{
  const chat=await f.createChat('Interrupted folder Save'),agent=await f.createIdleAgent(chat,'Worker');await prepareFolderGit(f,store,chat);
  f.ok(await f.api('POST','/api/engines/codex/recheck'));
  await f.send(agent.id,'Preserve the original working context.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');await native.sendWorkResult('Prior native context retained.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Prior native context retained.'),'prior native work before reply');await native.sendTool('ponderosa_message',{text:'Prior research is recorded.'});await f.settled(agent.id);
  const accepted=store.resumeSessionState(agent.id);
  const sourceInput=store.acceptedProviderSessionInput(agent.id,true);
  assert.equal(sourceInput.sourceManifest.normalRuntimeContract.observedBillingMode,'subscription');
  const before=store.getAgent(agent.id),saved=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'}));
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'handoff submitted');
  await f.reopen();
  const held=await until(async()=>{const x=await folderStatus(f,agent.id);return x.workingCopyChange?.phase==='held'?x:undefined;},'interrupted Save retained',20000);
  assert.equal(held.workingCopy.id,before.workingCopy.id);assert.equal(held.workingCopyChange.rolloverId,saved.workingCopyChange.rolloverId);
  assert.equal(held.workingCopyChange.canKeepCurrent,true,'the original folder is still verified');
  const keep=()=>f.api('POST',`/api/agents/${agent.id}/working-folder-change/${saved.workingCopyChange.rolloverId}/keep`,{});
  for (const observed of [
    {authenticated:false,status:'unknown',source:'cli_status'},
    {authenticated:true,billingMode:'api',source:'cli_status'},
  ]) {
    auth=observed;
    await f.api('POST','/api/engines/codex/recheck');
    const refused=await keep();
    assert.equal(refused.status,409);
    assert.match(refused.body.error,/Retained native authentication.*recheck native sign-in/);
    assert.equal((await folderStatus(f,agent.id)).workingCopyChange.phase,'held');
    assert.deepEqual(store.resumeSessionState(agent.id),accepted);
    assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
  }
  auth={authenticated:true,billingMode:'subscription',source:'cli_status'};
  f.ok(await f.api('POST','/api/engines/codex/recheck'));
  // Expire only the current observation. The accepted packet and saved folder do not change.
  const entry=authCache.entries.get('codex');
  assert.ok(entry?.value?.authenticated);
  entry.expiresAt=Date.now()-1;
  const stale=await keep();
  assert.equal(stale.status,409);
  assert.match(stale.body.error,/Retained native authentication.*recheck native sign-in/);
  f.ok(await f.api('POST','/api/engines/codex/recheck'));
  const policies=new CapabilityPolicyStore(store.sqlite);
  policies.put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserRead]});
  const restricted=await keep();
  assert.equal(restricted.status,409);
  assert.match(restricted.body.error,/Settings or access changed/);
  assert.equal((await folderStatus(f,agent.id)).workingCopyChange.phase,'held');
  assert.deepEqual(store.resumeSessionState(agent.id),accepted);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
  policies.put({scopeKind:'agent',scopeId:agent.id,expectedRevision:1,restrictedCapabilityIds:[]});
  const kept=f.ok(await keep());
  assert.equal(kept.workingCopyChange.phase,'kept_current');
  assert.equal(kept.workingCopy.id,before.workingCopy.id);
  assert.deepEqual(store.resumeSessionState(agent.id),accepted);
  assert.deepEqual(store.acceptedProviderSessionInput(agent.id,true),sourceInput);
  assert.deepEqual(f.ok(await keep()).workingCopyChange,kept.workingCopyChange);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2,'the old handoff is not replayed by recovery');
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE agent_id=? AND kind='context_rollover_handoff'").get(agent.id).n,1);
 },{providerAuthStatus:async()=>auth,storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});


test('a verified applied folder can be kept after the confirmation Run stops',{timeout:30000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Stopped folder confirmation'),agent=await f.createIdleAgent(chat,'Worker');
  await prepareFolderGit(f,store,chat);
  const turns=async()=>(await native.requests()).filter(item=>item.method==='turn/start');
  await f.send(agent.id,'Record completed context.');
  await until(async()=>(await turns()).length===1,'initial turn');
  await native.sendTool('ponderosa_message',{text:'Research recorded.'});await f.settled(agent.id);
  const original=store.resumeSessionId(agent.id);
  const saved=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'}));
  await until(async()=>(await turns()).length===2,'working-folder handoff');
  await native.sendAnswer('The earlier research is complete.');
  await until(async()=>(await turns()).length===3,'replacement confirmation');
  const run=await until(()=>new CoordinationV3Store(store.sqlite).activeAgentRun(agent.id),'confirmation Run');
  f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:run.id,idempotencyKey:randomUUID()}));
  const status=await until(async()=>{
   const current=await folderStatus(f,agent.id);
   return current.workingCopyChange?.canUseFreshContext ? current : undefined;
  },'new folder and cleanup verified');
  assert.equal(status.workingCopy.mode,'separate_git');
  const kept=f.ok(await f.api('POST',`/api/agents/${agent.id}/working-folder-change/${saved.workingCopyChange.rolloverId}/keep`,{freshContext:true}));
  assert.equal(kept.workingCopyChange.freshContext,true);
  assert.equal(kept.workingCopy.rootPath,status.workingCopy.rootPath);
  assert.equal(store.resumeSessionId(agent.id),undefined);
  await f.send(agent.id,'Start new work here.');
  const next=await until(async()=>(await turns())[3],'new independent Run');
  assert.notEqual(next.params.threadId,original);assert.match(JSON.stringify(next),/Start new work here/);
  await native.sendTool('ponderosa_message',{text:'New work complete.'});
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('dirty working-folder refusal can explicitly keep the unchanged folder and native context',{timeout:90000},async t=>{
 let store,native;await withFixture(t,async f=>{
  const {writeFile,readFile}=await import('node:fs/promises');
  const chat=await f.createChat('Keep unchanged folder'),agent=await f.createIdleAgent(chat,'Worker');await prepareFolderGit(f,store,chat);
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'}));
  await f.send(agent.id,'Retain the original objective and native work.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial turn');await native.sendWorkResult('Private finding remains in the accepted native session.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.id==='synthetic-private-work'&&x.event.output==='Private finding remains in the accepted native session.'),'actual private native finding');await native.sendTool('ponderosa_message',{text:'Progress recorded.'});await f.settled(agent.id);
  const before=store.getAgent(agent.id),session=store.resumeSessionState(agent.id),dirty=path.join(before.workingCopy.rootPath,'owned-untracked.txt');await writeFile(dirty,'retain unchanged bytes');
  const saved=f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'shared'}));
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'handoff');await native.sendAnswer('Preserve the native finding and original objective.');
  const held=await until(async()=>{const value=await folderStatus(f,agent.id);return value.workingCopyChange?.phase==='held'&&value.workingCopyChange.canKeepCurrent?value:undefined;},'safe unchanged-folder escape',20000);
  assert.equal(held.workingCopy.id,before.workingCopy.id);await f.send(agent.id,'Continue the original task in the unchanged folder.');assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
  const url=`/api/agents/${agent.id}/working-folder-change/${saved.workingCopyChange.rolloverId}/keep`,kept=f.ok(await f.api('POST',url,{}));assert.equal(kept.workingCopyChange.phase,'kept_current');assert.equal(kept.workingCopy.id,before.workingCopy.id);
  f.ok(await f.api('POST',url,{}));
  const work=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length===3?rows:undefined;},'queued work in retained native context',20000);
  assert.equal(work[2].params.threadId,work[0].params.threadId);assert.ok(JSON.stringify(work[2]).includes('Continue the original task in the unchanged folder.'));
  assert.equal(store.resumeSessionState(agent.id).sessionId,session.sessionId);assert.equal(await readFile(dirty,'utf8'),'retain unchanged bytes');
  assert.equal((await native.requests()).find(x=>x.method==='thread/start').params.cwd,before.workingCopy.rootPath,'retained native session actually opened in the unchanged folder');
  await native.sendWorkResult('Continuation retained the native finding in the unchanged session.');
  await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Continuation retained the native finding in the unchanged session.'),'fresh owned usage before another turn');
  await native.sendTool('ponderosa_message',{text:'Original objective continued.'});await f.settled(agent.id);
  const prior=f.ok(await f.api('GET',`/api/agents/${agent.id}`)).runs.map(x=>x.id);
  await f.send(agent.id,'Use the retained private finding to finish the next step after keeping this folder.');
  const fresh=await until(async()=>{const rows=(await native.requests()).filter(x=>x.method==='turn/start');return rows.length===4?rows:undefined;},'new instruction after Keep',20000);
  assert.equal(fresh[3].params.threadId,work[0].params.threadId);assert.ok(JSON.stringify(fresh[3]).includes('Use the retained private finding'));
  await native.sendTool('ponderosa_message',{text:'Next step completed using retained native context.'});await f.settled(agent.id,prior);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,4);assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE agent_id=? AND kind='context_rollover_handoff'").get(agent.id).n,1);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('working-folder history preserves older uncertainty but newer unresolved input blocks reservation and Keep',{timeout:90000},async t=>{
 const original=CoordinationV3Store.prototype.requestContextRollover;let requested;
 CoordinationV3Store.prototype.requestContextRollover=function(input){if(input.workingCopyTransition)requested=structuredClone(input);return original.call(this,input);};
 t.after(()=>{CoordinationV3Store.prototype.requestContextRollover=original;});
 for(const newer of [false,'source','later']){
  let store,native;await withFixture(t,async f=>{
   const {writeFile}=await import('node:fs/promises');
   const chat=await f.createChat('Retained historical uncertainty '+newer),agent=await f.createIdleAgent(chat,'Worker');await prepareFolderGit(f,store,chat);
   await f.send(agent.id,'Preserve the current valid objective.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'initial native turn');
   await native.sendWorkResult('Original native finding.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Original native finding.'),'actual finding');await native.sendTool('ponderosa_message',{text:'Progress recorded.'});await f.settled(agent.id);
   const historical=store.providerCommandContextBoundary(agent.id).executionId;
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'}));
   await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'first actual handoff');await native.sendAnswer('Preserve original native finding and objective.');
   await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===3,'accepted new generation');await native.sendAnswer('Native context reconstructed.');
   await until(async()=>(await folderStatus(f,agent.id)).workingCopyChange.phase==='completed','first folder verified');await f.settled(agent.id);
   const current=store.providerCommandContextBoundary(agent.id);assert.ok(current.fencingToken>store.sqlite.prepare('SELECT fencing_token FROM scheduler_runs WHERE id=?').get(historical).fencing_token);
   // Seed a retained older unknown row after constructing a real newer accepted
   // generation. This qualifies guard scope, not an external recovery workflow.
   store.sqlite.prepare("UPDATE scheduler_runs SET status='outcome_unknown',prompt_injection_state='injecting' WHERE id=?").run(historical);
   const oldBytes=JSON.stringify(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(historical));
   const before=store.getAgent(agent.id);await writeFile(path.join(before.workingCopy.rootPath,'owned-untracked.txt'),'preserve historical fixture');
   const save=await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'shared'});assert.equal(save.status,202,'older retained uncertainty does not veto a valid newer source');const saved=f.ok(save),intent=structuredClone(requested);
   await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===4,'current generation handoff');await native.sendAnswer('Keep current native context and objective.');
   const held=await until(async()=>{const value=await folderStatus(f,agent.id);return value.workingCopyChange?.phase==='held'?value:undefined;},'dirty failure with older history');assert.equal(held.workingCopyChange.canKeepCurrent,true,'older uncertainty does not permanently lock the unchanged folder');
   if(newer){
    const row=store.sqlite.prepare('SELECT source_execution_id FROM continuation_handoffs WHERE id=(SELECT handoff_event_id FROM context_rollovers WHERE id=?)').get(saved.workingCopyChange.rolloverId);
    store.sqlite.prepare("UPDATE scheduler_runs SET status='outcome_unknown',prompt_injection_state='injecting' WHERE id=?").run(newer==='source'?intent.sourceRunId:row.source_execution_id);
    assert.equal((await folderStatus(f,agent.id)).workingCopyChange.canKeepCurrent,false,'later unresolved input still vetoes Keep');
    assert.equal((await f.api('POST',`/api/agents/${agent.id}/working-folder-change/${saved.workingCopyChange.rolloverId}/keep`,{})).status,409);
    assert.throws(()=>new CoordinationV3Store(store.sqlite).requestContextRollover(intent),/saved working-folder context boundary changed/,'later uncertainty still vetoes canonical reservation');
   }else{
    const kept=f.ok(await f.api('POST',`/api/agents/${agent.id}/working-folder-change/${saved.workingCopyChange.rolloverId}/keep`,{}));assert.equal(kept.workingCopyChange.phase,'kept_current');assert.equal(kept.workingCopy.id,before.workingCopy.id);
   }
   assert.equal(JSON.stringify(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(historical)),oldBytes,'older uncertainty is neither rewritten nor certified resolved');
  },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 }
});

test('working-folder memory authorization includes earlier reads before a later completed native Run',{timeout:90000},async t=>{
 let store,native;await withFixture(t,async f=>{
  const chat=await f.createChat('Earlier native memory read'),agent=await f.createIdleAgent(chat,'Worker');await prepareFolderGit(f,store,chat);
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const savedMemory=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic earlier folder lineage source.',destination:'global'}));
  const memoryId=savedMemory.structuredContent?.result?.chunk_id;assert.ok(memoryId,'real synthetic memory source saved');
  await f.send(agent.id,'Read memory and preserve the original objective.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first memory turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:memoryId,source:'global'});const response=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'actual memory result');assert.equal(response.result.success,true);assert.ok(JSON.stringify(response).includes('Synthetic earlier folder lineage source.'),'earlier source was actually disclosed');
  await native.sendWorkResult('Earlier memory read completed.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Earlier memory read completed.'),'fresh memory-turn usage');await native.sendTool('ponderosa_message',{text:'Research recorded.'});await f.settled(agent.id);
  const origin=store.acceptedProviderSessionInput(agent.id).executionId;
  await f.send(agent.id,'Continue without another memory read.');await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'later native turn');
  await native.sendWorkResult('Later work completed.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Later work completed.'),'later fresh usage');await native.sendTool('ponderosa_message',{text:'Later work recorded.'});await f.settled(agent.id);
  assert.notEqual(store.providerCommandContextBoundary(agent.id).executionId,origin,'the latest source differs from generation origin');
  const save=await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'separate_git'});assert.equal(save.status,202);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===3,'memory-authorized old-session handoff');await native.sendAnswer('Preserve the earlier authorized memory research and original objective.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===4,'memory-authorized folder replacement');await native.sendAnswer('Earlier memory context reconstructed.');
  await until(async()=>(await folderStatus(f,agent.id)).workingCopyChange.phase==='completed','memory-enabled folder verified');await f.settled(agent.id);
  await f.send(agent.id,'Continue the original objective after the folder change without a new memory read.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===5,'normal task traverses folder memory lineage');
  await native.sendWorkResult('Post-folder work completed.');await until(()=>store.readEvents(agent.id).some(x=>x.event.type==='tool_result'&&x.event.output==='Post-folder work completed.'),'post-folder fresh usage');await native.sendTool('ponderosa_message',{text:'Post-folder work recorded.'});await f.settled(agent.id);
  const before=store.getAgent(agent.id),accepted=store.resumeSessionState(agent.id),count=store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n;
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  const result=await f.api('PATCH',`/api/agents/${agent.id}`,{workingCopyMode:'shared'});assert.equal(result.status,409);assert.match(result.body.error,/memory access changed|memory.*verif/i);
  assert.equal(store.getAgent(agent.id).workingCopy.id,before.workingCopy.id);assert.equal(store.resumeSessionState(agent.id).sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,count,'revoked earlier memory cannot enter another summary');assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,5,'no unreviewed native replay');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true,holdMemoryCompletion:true})).adapter,
  localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'folder_origin_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

for(const update of ['description','schema'])test(`retained tools survive a ${update}-only release update without replay`,{timeout:60000},async t=>{
 const {PONDEROSA_RUNTIME_TOOLS}=await import('@ponderosa/core');
 const tool=PONDEROSA_RUNTIME_TOOLS.find(tool=>tool.name==='ponderosa_import_file'),before=structuredClone(tool);
 let store,native;
 try{await withFixture(t,async f=>{
  const chat=await f.createChat('Saved tool contract'),agent=await f.createIdleAgent(chat,'Worker');
  await f.send(agent.id,'Complete the original research.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original native input');
  await native.sendTool('ponderosa_message',{text:'Original research completed.'});await f.settled(agent.id);
  const packet=store.acceptedProviderSessionInput(agent.id),oldTools=structuredClone(packet.sourceManifest.normalRuntimeContract.dynamicTools);
  if(update==='description')tool.description+=' Description-only release update.';
  else tool.inputSchema={...tool.inputSchema,properties:{...tool.inputSchema.properties,ui025_optional_note:{type:'string'}}};
  await f.reopen();
  await f.send(agent.id,'Continue the remaining objective after the release.');
  const turns=async()=>(await native.requests()).filter(x=>x.method==='turn/start');
  const old=await until(async()=>{const x=await turns();return x.length>=2?x:undefined;},'old-session contract handoff',15000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);
  assert.ok(!JSON.stringify(old[1]).includes('Continue the remaining objective after the release.'),'the queued task is never injected into the old generation');
  const handoff=store.sqlite.prepare("SELECT r.id FROM scheduler_runs r JOIN scheduler_run_activations x ON x.run_id=r.id JOIN agent_activations a ON a.id=x.activation_id WHERE r.agent_id=? AND a.kind='context_rollover_handoff' ORDER BY r.fencing_token DESC LIMIT 1").get(agent.id);
  assert.ok(handoff,'the second native input is the managed handoff');
  assert.deepEqual(store.getProviderInput(handoff.id,true).sourceManifest.normalRuntimeContract.dynamicTools,oldTools,'old side uses the exact accepted definitions');
  await native.sendAnswer('Original research is complete; finish the remaining objective.');
  const next=await until(async()=>{const x=await turns();return x.length>=3?x:undefined;},'current-contract replacement',15000);
  assert.notEqual(next[2].params.threadId,old[0].params.threadId);
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=await turns();return x.length>=4?x:undefined;},'queued input admitted exactly once',15000);
  assert.equal(final.length,4);assert.equal(final[3].params.threadId,next[2].params.threadId);assert.ok(JSON.stringify(final[3]).includes('Continue the remaining objective after the release.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));assert.equal(notices.items.some(item=>item.agentId===agent.id&&['attention','urgent'].includes(item.severity)&&item.kind==='operational'),false,'automatic internal contract handling never creates Needs Action');
  await native.sendTool('ponderosa_message',{text:'The remaining objective is complete.'});await f.settled(agent.id);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.deepEqual(store.getProviderInput(packet.executionId,true).sourceManifest.normalRuntimeContract.dynamicTools,oldTools,'historical evidence is never restamped');
  assert.deepEqual(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract.dynamicTools.find(value=>value.name===tool.name),tool,'replacement uses current definitions');
 },{storeFactory:root=>(store=new AgentStore(root)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});}
 finally{Object.assign(tool,before);}
});

// Use actual owned process opens/turn requests, never a guessed idle threshold.
test('message startup separates cold, warm and resumed acknowledgement phases',{timeout:60000},async t=>{
 let store,native;const rows=[],opened=[];
 const oldPool=process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS='1';t.after(()=>{if(oldPool===undefined)delete process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;else process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS=oldPool;});
 const {CodexAdapter}=await import('../../packages/engines/dist/index.js'),originalOpen=CodexAdapter.prototype.openSession;
 CodexAdapter.prototype.openSession=async function(options){const start=performance.now();const session=await originalOpen.call(this,options);opened.push({durationMs:Math.round(performance.now()-start)});return session;};t.after(()=>{CodexAdapter.prototype.openSession=originalOpen;});
 await withFixture(t,async f=>{
  const chat=await f.createChat('Measured startup'),agent=await f.createIdleAgent(chat,'Worker');
  for(const [index,temperature] of ['cold','warm','resumed'].entries()){
   if(temperature==='resumed')await f.reopen();
   const opens=opened.length;
   await f.send(agent.id,`Controlled startup ${index}.`);
   await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===index+1,'native input');
   const receipt=await until(()=>store.sqlite.prepare("SELECT a.created_at saved,r.created_at run_created,p.created_at prepared,i.submitted_at submitted,i.acknowledged_at acknowledged,r.id run_id FROM agent_activations a JOIN scheduler_run_activations x ON x.activation_id=a.id JOIN scheduler_runs r ON r.id=x.run_id JOIN provider_inputs p ON p.scheduler_run_id=r.id JOIN scheduler_prompt_injections i ON i.run_id=r.id AND i.kind='turn' WHERE a.agent_id=? AND a.kind='human_message' AND i.acknowledged_at IS NOT NULL AND r.id<>? ORDER BY a.created_at DESC LIMIT 1").get(agent.id,rows.at(-1)?.runId??''),'durable native acknowledgement');
   const newOpens=opened.length-opens;assert.equal(newOpens,temperature==='warm'?0:1,'Observed native opens prove warm reuse and cold/resumed reopening');
   const diff=(a,b)=>Date.parse(receipt[b])-Date.parse(receipt[a]);rows.push({temperature,actualRuntime:newOpens?'opened':'reused',runtimeOpenMs:opened.slice(opens).reduce((sum,value)=>sum+value.durationMs,0),runId:receipt.run_id,nativeOpenCount:newOpens,admissionMs:diff('saved','run_created'),preparationMs:diff('run_created','prepared'),preparedToSubmitMs:diff('prepared','submitted'),acknowledgementMs:diff('submitted','acknowledged'),totalMs:diff('saved','acknowledged')});
   await native.sendTool('ponderosa_message',{text:`Controlled completion ${index}.`});await f.settled(agent.id);
  }
 },{storeFactory:root=>(store=new AgentStore(root)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 t.diagnostic(JSON.stringify({controlledNative:true,realProvider:false,rows}));
});

for(const damage of ['tools','version','hash'])test(`incomplete retained ${damage} stays visible and rechecks repaired exact evidence`,{timeout:60000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Incomplete saved evidence'),agent=await f.createIdleAgent(chat,'Worker');await f.send(agent.id,'Original completed research.');await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first input');await native.sendTool('ponderosa_message',{text:'Research completed.'});await f.settled(agent.id);
  const packet=store.acceptedProviderSessionInput(agent.id),saved=store.sqlite.prepare('SELECT source_manifest_json FROM provider_inputs WHERE execution_id=?').get(packet.executionId).source_manifest_json;
  const damaged=JSON.parse(saved);if(damage==='tools')delete damaged.normalRuntimeContract.dynamicTools;else if(damage==='version')damaged.normalRuntimeContract.version=999;else damaged.normalRuntimeContract.dynamicTools[0].description+=' Unverified alteration.';
  store.sqlite.prepare('UPDATE provider_inputs SET source_manifest_json=? WHERE execution_id=?').run(JSON.stringify(damaged),packet.executionId);
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'New controlled instructions.'}));await f.send(agent.id,'The exact remaining objective.');
  const held = await until(()=>store.sqlite.prepare("SELECT a.id FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id WHERE a.agent_id=? AND s.source_kind='settings_transition_reservation_wait'").get(agent.id),'safe internal reservation');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'No unverified old-session submission');assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(item=>item.agentId===agent.id&&['attention','urgent'].includes(item.severity)),false,'Incomplete evidence is not a user-repairable attention incident');
  const notice = readFileSync(path.join(f.dataDir,'workspace-events.jsonl'),'utf8').trim().split('\n')
   .map(line=>JSON.parse(line).mutation?.notification)
   .findLast(item=>item?.agentId===agent.id&&item.projectId===chat.projectId&&item.conversationId===chat.id&&
    item.workContext?.state==='contract_evidence_pending'&&item.workContext.activationIds?.includes(held.id));
  assert.equal(notice?.kind,'information','the evidence hold retains its internal diagnostic');
  assert.ok(notice.readAt,'the internal diagnostic does not require human attention');
  assert.deepEqual(notice.action,{kind:'open_agent',targetId:agent.id});
  store.sqlite.prepare('UPDATE provider_inputs SET source_manifest_json=? WHERE execution_id=?').run(saved,packet.executionId);
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'Changed exact evidence releases reservation for verified admission',15000);await native.sendAnswer('Research is complete; the remaining objective is open.');await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===3,'replacement confirmation');await native.sendAnswer('Continuity context received.');await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===4,'original task admitted once');await native.sendTool('ponderosa_message',{text:'Remaining objective completed.'});await f.settled(agent.id);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,4,'No replay or duplicate task');
 },{storeFactory:root=>(store=new AgentStore(root)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});

test('cosmetic prompt comparison preserves standing role, identity, and filesystem observations', () => {
  const agent = {id:'stable-agent', title:'Display A', projectId:'stable-project', role:'Standing instructions'};
  const facts = {cwd:'/fixture', platform:'linux', executables:[{name:'python3', availability:'available'}]};
  const render = (subject = agent, environment = facts) => runtimePromptCompatibilityHash(runtimeSystemPrompt(subject,
    runtimeManagedRules(subject, '', '', {displayName:'Operator', handle:'operator'}, [], environmentFactsPrompt(environment))));
  const original = render();
  assert.equal(render({...agent, title:'Display B'}, {...facts, executables:[{name:'python3', availability:'not_found'}]}), original);
  assert.notEqual(render({...agent, id:'other-agent'}), original);
  assert.notEqual(render({...agent, projectId:'other-project'}), original);
  assert.notEqual(render({...agent, role:'Different role'}), original);
  assert.notEqual(render({...agent, managerAgentId:'other-manager'}), original);
  assert.notEqual(render(agent, {...facts, cwd:'/other'}), original);
  assert.notEqual(render(agent, {...facts, reportOutputRoot:'/other/report'}), original);
});

for (const engine of ['codex', 'claude']) test(`${engine}: cosmetic renames keep the accepted session and exact instructions`, {timeout:60000}, async t => {
  let store, native;
  const wire = async () => engine === 'codex'
    ? (await native.requests()).filter(frame => frame.method === 'turn/start')
      .map(frame => ({session:frame.params.threadId, input:JSON.stringify(frame.params.input)}))
    : (await native.frames()).filter(frame => frame.kind === 'input' && frame.frame.type === 'user')
      .map(frame => ({session:frame.session, input:JSON.stringify(frame.frame.message.content)}));
  const finish = text => engine === 'codex' ? native.sendAnswer(text) : native.answer(text);
  const readTurn = (number, label) => until(async () => (await wire())[number - 1], label, 12000);
  await withFixture(t, async f => {
    const chat = f.ok(await f.api('POST', '/api/chats', {label:'New Chat', defaultEngine:engine},
      {'idempotency-key':randomUUID()}));
    const agent = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, {
      title:'Cedar Breaks', engine, conversationId:chat.id, initialMessage:'Inspect the synthetic orchard conditions.',
      idempotencyKey:randomUUID(),
    }));
    const first = await readTurn(1, 'opening input');
    const changed = f.ok(await f.api('POST', `/api/conversations/${chat.id}/generate-title`));
    assert.equal(changed.generated, true);
    const active = store.sqlite.prepare("SELECT id,fencing_token FROM scheduler_runs WHERE agent_id=? AND status='running'").get(agent.id);
    assert.ok(active);
    f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, {title:'Active Rename'}));
    assert.deepEqual(store.sqlite.prepare("SELECT id,fencing_token FROM scheduler_runs WHERE agent_id=? AND status='running'").get(agent.id), active);
    await finish('Opening complete.');
    const settled = await f.settled(agent.id);
    const exact = store.acceptedProviderSessionInput(agent.id);
    assert.ok(exact?.exactSystemPrompt?.includes('Cedar Breaks'));
    f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, {title:'Idle Rename'}));
    f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, {title:'Renamed Chat'}));
    const secondText = 'Continue with the uniquely labeled follow-up.';
    await f.send(agent.id, secondText);
    const second = await readTurn(2, 'ordinary follow-up input');
    assert.equal(second.session, first.session);
    assert.ok(second.input.includes(secondText), 'the second call is the ordinary input');
    assert.ok(second.input.includes('Idle Rename'));
    await finish('Follow-up complete.');
    const final = await f.settled(agent.id, settled.runs.map(run => run.id));
    assert.equal(final.agent.id, agent.id);
    assert.equal(final.agent.title, 'Idle Rename');
    const packet = store.getProviderInput(final.runs.find(run => run.title === secondText).id, true);
    assert.equal(packet.exactSystemPrompt, exact.exactSystemPrompt);
    assert.equal(packet.systemPromptHash, exact.systemPromptHash);
    assert.equal(store.resumeSessionId(agent.id), first.session);
    assert.equal((await wire()).length, 2);
    const opens = engine === 'codex'
      ? (await native.requests()).filter(frame => ['thread/start', 'thread/resume'].includes(frame.method))
      : (await native.frames()).filter(frame => frame.kind === 'open');
    const freshOpens = opens.filter(frame => engine === 'codex' ? frame.method === 'thread/start' : !frame.resume);
    const resumed = opens.filter(frame => engine === 'codex' ? frame.method === 'thread/resume' : frame.resume);
    assert.equal(freshOpens.length, 1);
    assert.ok(resumed.every(frame => (engine === 'codex' ? frame.params.threadId : frame.session) === first.session));
    const runs = store.sqlite.prepare('SELECT id, status, provider_session_id, scope_key FROM scheduler_runs WHERE agent_id=?').all(agent.id);
    assert.equal(runs.length, 2);
    assert.ok(runs.every(row => row.status === 'completed' && row.provider_session_id === first.session && row.scope_key === `conversation:${chat.id}`));
    assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM context_rollovers WHERE agent_id=?').get(agent.id).n, 0);
    const injections = store.sqlite.prepare(`
      SELECT i.id, i.run_id, i.state FROM scheduler_prompt_injections i
      JOIN scheduler_runs r ON r.id=i.run_id WHERE r.agent_id=? AND i.kind='turn'
    `).all(agent.id);
    assert.equal(injections.length, 2);
    assert.ok(injections.every(injection => injection.state === 'acknowledged'));
    t.diagnostic(JSON.stringify({injections, freshOpens:freshOpens.length, resumes:resumed.length, engine, agentId:agent.id, chatId:chat.id, originalSessionId:first.session, finalSessionId:store.resumeSessionId(agent.id), runs:runs.map(run=>run.id), openingInput:exact.executionId, followupInput:packet.executionId}));

    if (engine !== 'codex') return;
    const worker = await f.createIdleAgent(chat, 'Orchard Worker', agent.id);
    await f.send(agent.id, 'Delegate the synthetic comparison.');
    const delegate = await readTurn(3, 'lead delegation input');
    assert.equal(delegate.session, first.session);
    await native.sendTool('ponderosa_coordinate', {
      recipientAgentId:worker.id, text:'Compare the synthetic rows.', completionMode:'join', wakePolicy:'final_only',
    });
    const workerTurn = await readTurn(4, 'worker request input');
    assert.notEqual(workerTurn.session, first.session);
    assert.ok(workerTurn.input.includes('Compare the synthetic rows.'));
    f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, {title:'Renamed During Delegation'}));
    const result = 'Synthetic orchard result: row A';
    await native.sendTool('ponderosa_update_request', {text:result});
    const wake = await readTurn(5, 'settled worker wake without operator input');
    assert.equal(wake.session, first.session);
    assert.ok(wake.input.includes(result));
    assert.ok(wake.input.includes('Renamed During Delegation'));
    const synthesis = 'The original lead synthesized the synthetic result.';
    await native.sendTool('ponderosa_message', {intent:'direct_to_user', text:synthesis});
    const leadFinal = await f.settled(agent.id, final.runs.map(run => run.id));
    assert.equal(leadFinal.messages.filter(message => message.text === synthesis).length, 1);
    assert.equal((await wire()).length, 5);
    assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM context_rollovers WHERE agent_id=?').get(agent.id).n, 0);
    const outcome = store.sqlite.prepare("SELECT id, state, payload_json FROM agent_activations WHERE agent_id=? AND kind='coordination_join_satisfied'").all(agent.id);
    assert.equal(outcome.length, 1);
    assert.equal(outcome[0].state, 'consumed');
    t.diagnostic(JSON.stringify({leadSession:first.session, workerSession:workerTurn.session, wakeSession:wake.session,
      consumedWake:outcome[0].id, reportHash:createHash('sha256').update(result).digest('hex')}));
  }, {
    schedulerMaxConcurrentRuns:1,
    storeFactory:root => store = new AgentStore(root),
    nativeAdapterForEngine:async root => (native = engine === 'codex'
      ? await inertCodex(root, {advertiseModels:true, uniqueThreads:true})
      : await inertClaudeHandoff(root)).adapter,
  });
});

for (const boundary of ['resource admission', 'native submission']) {
 test(`exact resume returns a guidance edit during ${boundary} without stale input`, {timeout:60000}, async t => {
  let store,native;
  const {ResourceAdmission}=await import('../../apps/server/dist/resource-admission.js');
  const {CodexAppServerSession}=await import('../../packages/engines/dist/index.js');
  const observe=ResourceAdmission.prototype.observe,start=CodexAppServerSession.prototype.startTurn;
  const release=Promise.withResolvers();
  let armed=false,agentId,interruptedRun;
  const halt=async()=>{
   if(!armed)return;
   armed=false;
   interruptedRun=store.sqlite.prepare("SELECT id, status FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(agentId);
   await release.promise;
  };
  if(boundary==='resource admission'){
   ResourceAdmission.prototype.observe=async function(){
    if(armed && new Error().stack.includes('resourceAdmissionHeld'))await halt();
    return observe.call(this);
   };
  }else{
   CodexAppServerSession.prototype.startTurn=async function(input){
    if(input.prompt.includes('Unique queued continuation'))await halt();
    return start.call(this,input);
   };
  }
  t.after(()=>{
   ResourceAdmission.prototype.observe=observe;
   CodexAppServerSession.prototype.startTurn=start;
   release.resolve();
  });
  await withFixture(t,async f=>{
   const chat=await f.createChat('Exact resume admission race'),agent=await f.createIdleAgent(chat,'Worker');
   agentId=agent.id;
   const turns=async()=>(await native.requests()).filter(x=>x.method==='turn/start');
   await f.send(agent.id,'Prepare the original synthetic objective.');
   await until(async()=>(await turns()).length===1,'initial turn');
   await native.sendTool('ponderosa_message',{text:'Initial work complete.'});
   await f.settled(agent.id);
   const accepted=store.resumeSessionState(agent.id);
   try{
    armed=true;
    await f.send(agent.id,'Unique queued continuation');
    await until(()=>interruptedRun,'async admission fault',10000);
    assert.equal(interruptedRun.status,boundary==='resource admission'?'leased':'running');
    f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Use the newly approved fixture rules.'}));
    assert.equal((await turns()).length,1);
   }finally{release.resolve();}
   const handoff=await until(async()=>(await turns())[1],'old checkpoint handoff',20000);
   assert.equal(handoff.params.threadId,accepted.sessionId);
   assert.doesNotMatch(JSON.stringify(handoff),/Unique queued continuation/);
   const returned=store.sqlite.prepare('SELECT status,prompt_injection_state FROM scheduler_runs WHERE id=?').get(interruptedRun.id);
   assert.deepEqual(returned,{status:'cancelled',prompt_injection_state:'not_injected'});
   const rejectedInjection=store.sqlite.prepare("SELECT state,submitted_at,acknowledged_at FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'").get(interruptedRun.id);
   assert.deepEqual(rejectedInjection,{state:'cancelled',submitted_at:null,acknowledged_at:null});
   assert.equal(Boolean(store.getProviderInput(interruptedRun.id)),boundary==='native submission');
   const activation=store.sqlite.prepare('SELECT activation_id FROM scheduler_run_activations WHERE run_id=?').get(interruptedRun.id);
   assert.equal(store.sqlite.prepare('SELECT delivery_failures FROM agent_activations WHERE id=?').get(activation.activation_id).delivery_failures,0);
   assert.deepEqual(store.resumeSessionState(agent.id),accepted);
   await native.sendAnswer('Preserve the original objective and completed synthetic research.');
   await until(async()=>(await turns())[2],'replacement verification',20000);
   await native.sendAnswer('Saved work verified.');
   const final=await until(async()=>(await turns())[3],'same queued objective',20000);
   assert.match(JSON.stringify(final),/Unique queued continuation/);
   assert.notEqual(final.params.threadId,accepted.sessionId);
   await native.sendTool('ponderosa_message',{text:'Continuation complete under the updated rules.'});
   const detail=await f.settled(agent.id);
   assert.equal(detail.messages.filter(x=>x.text==='Continuation complete under the updated rules.').length,1);
   assert.equal((await turns()).filter(x=>JSON.stringify(x).includes('Unique queued continuation')).length,1);
   t.diagnostic(JSON.stringify({boundary,returnedRun:interruptedRun.id,activation:activation.activation_id,
     oldSession:accepted.sessionId,replacementSession:final.params.threadId,staleCalls:0}));
  },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 });
}

for (const persistent of [false, true]) {
 test(`native submission ${persistent ? 'holds three unchanged refusals across restart' : 'retries one transient refusal'}`, {timeout:60000}, async t => {
  const {CodexAppServerSession}=await import('../../packages/engines/dist/index.js');
  const start=CodexAppServerSession.prototype.startTurn;
  const objective='Deliver this exact native continuation once.';
  const refusedRuns=[];
  let store,native,agentId,reject=true;
  CodexAppServerSession.prototype.startTurn=function(input){
   if(!reject || !input.prompt.includes(objective))return start.call(this,input);
   const beforeSubmit=input.beforeSubmit;
   assert.equal(typeof beforeSubmit,'function');
   return start.call(this,{...input,beforeSubmit:()=>{
    const claim=store.sqlite.prepare("SELECT id,fencing_token FROM scheduler_runs WHERE agent_id=? AND status='running'").get(agentId);
    assert.ok(claim && store.getProviderInput(claim.id),'the immutable packet precedes the native write guard');
    refusedRuns.push(claim);
    if(!persistent)reject=false;
    const getAgent=store.getAgent;
    store.getAgent=function(id){
     const agent=getAgent.call(this,id);
     return id===agentId ? {...agent,role:'Controlled read mismatch at the native write boundary.'} : agent;
    };
    try{beforeSubmit();}finally{store.getAgent=getAgent;}
   }});
  };
  t.after(()=>{CodexAppServerSession.prototype.startTurn=start;});

  await withFixture(t,async f=>{
   const chat=await f.createChat('Native contract return'),agent=await f.createIdleAgent(chat,'Worker');
   agentId=agent.id;
   const turns=async()=>(await native.requests()).filter(x=>x.method==='turn/start');
   await f.send(agent.id,'Prepare the initial synthetic objective.');
   await until(async()=>(await turns()).length===1,'initial native turn');
   await native.sendTool('ponderosa_message',{text:'Initial work complete.'});
   await f.settled(agent.id);
   const accepted=store.resumeSessionState(agent.id);
   await f.send(agent.id,objective);
   const activation=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a
    JOIN scheduler_run_activations attached ON attached.activation_id=a.id WHERE attached.run_id=?`)
    .get(refusedRuns[0]?.id??''),'returned activation');
   const state=()=>store.sqlite.prepare('SELECT state,delivery_failures,last_delivery_error,available_at FROM agent_activations WHERE id=?').get(activation.id);
   const holds=()=>store.sqlite.prepare(`SELECT source_id FROM activation_sources WHERE activation_id=?
    AND source_kind='settings_transition_reservation_wait'`).all(activation.id);
   const evidence=()=>store.sqlite.prepare(`SELECT run.id,run.fencing_token,run.status,run.prompt_injection_state,
    attached.consumed_at,i.state AS injection_state,i.submitted_at,i.acknowledged_at,i.provider_turn_id,
    receipt.source_id AS receipt
    FROM scheduler_run_activations attached JOIN scheduler_runs run ON run.id=attached.run_id
    JOIN scheduler_prompt_injections i ON i.run_id=run.id AND i.kind='turn'
    JOIN activation_sources receipt ON receipt.activation_id=attached.activation_id
      AND receipt.source_kind='retained_prompt_admission_deferred' AND receipt.source_id=run.id
    WHERE attached.activation_id=? ORDER BY run.created_at,run.id`).all(activation.id);
   const checkReturns=count=>{
    assert.equal(refusedRuns.length,count);
    const returned=evidence();
    assert.equal(returned.length,count);
    for(const {fencing_token,...row} of returned){
     const claim=refusedRuns.find(x=>x.id===row.id);
     assert.ok(claim && fencing_token>claim.fencing_token);
     assert.deepEqual(row,{id:claim.id,status:'cancelled',
      prompt_injection_state:'not_injected',consumed_at:null,injection_state:'cancelled',
      submitted_at:null,acknowledged_at:null,provider_turn_id:null,receipt:row.id});
     assert.ok(store.getProviderInput(row.id));
    }
    assert.equal(state().delivery_failures,0);
   };
   if(persistent){
    const [hold]=await until(()=>holds().length===1&&holds(),'one native reservation hold',9000);
    checkReturns(3);
    assert.equal(state().state,'retry_pending');
    assert.match(state().last_delivery_error,/original work remains queued/);
    assert.deepEqual(store.resumeSessionState(agent.id),accepted);
    assert.equal((await turns()).length,1,'no provider turn after any of the three refusals');
    const notices=async()=>f.ok(await f.api('GET','/api/notifications')).items.filter(
     item=>item.agentId===agent.id&&item.status==='open'&&item.severity==='info'&&
      item.workContext?.state==='blocked'&&item.workContext.activationIds?.includes(activation.id));
    const [notice]=await until(async()=>(await notices()).length===1&&await notices(),'one visible hold',10000);
    await f.reopen();
    assert.deepEqual(holds(),[hold]);
    assert.deepEqual((await notices()).map(x=>x.id),[notice.id]);
    await until(()=>Date.now()>Date.parse(state().available_at)+100,'ordinary retry would already be due');
    assert.equal((await turns()).length,1,'restart adds no turn to the native protocol log');
    checkReturns(3);
    reject=false;
    assert.deepEqual(holds(),[hold],'removing a transient fault alone does not bypass the saved condition');
    f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'Use the revised synthetic guidance.'}));
    const handoff=await until(async()=>(await turns())[1],'old context handoff',20000);
    assert.doesNotMatch(JSON.stringify(handoff),/Deliver this exact native continuation once/);
    await native.sendAnswer('Completed the initial objective. Retain that synthetic progress.');
    await until(async()=>(await turns())[2],'replacement verification',20000);
    await native.sendAnswer('Saved context verified.');
   }
   await until(async()=>(await turns()).find(turn=>JSON.stringify(turn).includes(objective)),'original input submitted',20000);
   await native.sendTool('ponderosa_message',{text:'The original native continuation completed.'});
   const detail=await f.settled(agent.id);
   checkReturns(persistent?3:1);
   assert.equal(state().state,'consumed');
   assert.deepEqual(holds(),[]);
   assert.equal((await turns()).filter(turn=>JSON.stringify(turn).includes(objective)).length,1);
   assert.equal(detail.messages.filter(x=>x.text==='The original native continuation completed.').length,1);
   t.diagnostic(JSON.stringify({persistent,activation:activation.id,returned:evidence(),acceptedInputs:1}));
  },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 });
}
