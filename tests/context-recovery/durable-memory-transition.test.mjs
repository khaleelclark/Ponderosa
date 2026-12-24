import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentStore, CoordinationV3Store, CapabilityPolicyStore } from '../../packages/agents/dist/index.js';
import { CAPABILITY_IDS } from '../../packages/core/dist/index.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';
import { inertClaudeHandoff } from '../shared/inert-claude-handoff.mjs';
import net from 'node:net';
import { ownedChroma } from '../memory/portability-fixture.mjs';
import { localMemoryFor } from '../../apps/server/dist/local-memory.js';
import { memorySourceMutations } from '../../apps/server/dist/memory-source-mutations.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

function assertContextReview(items, agent, chat, held, reason) {
 const matching=items.filter(item=>item.kind==='information'&&item.category==='coordination'&&item.severity==='info'
  &&item.status==='open'&&!item.recoveredAt&&item.projectId===agent.projectId&&item.agentId===agent.id
  &&item.conversationId===agent.conversationId&&item.workContext?.kind==='activation'
  &&(item.workContext.recordId===held.id||item.workContext.activationIds?.includes(held.id))
  &&item.workContext.state==='blocked'&&item.action?.kind==='open_agent'&&item.action.targetId===agent.id);
 assert.equal(matching.length,1,'one diagnostic update names this exact owner and held work');
 assert.equal(matching[0].title,`${agent.title}${chat.title?` · ${chat.title}`:''} · Context Needs Review`);
 assert.ok(matching[0].body.includes(reason));
}

for (const operation of ['get','save']) test(`durable memory receipt supports ${operation} through a normal restart and model change`,{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Durable memory transition'),agent=await f.createIdleAgent(chat,'Worker');
  let id;
  if(operation==='get'){
   const now=new Date().toISOString();
   store.sqlite.prepare('INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES (?,10)').run(agent.id);
   store.sqlite.prepare(`INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,
    prompt_injection_state,provider_session_id,heartbeat_at,created_at,updated_at,terminal_at,scope_key)
    VALUES(?,?,?,'outcome_unknown','synthetic',?,1,'injected','retired-generation',?,?,?,?,?)`)
    .run(randomUUID(),chat.projectId,agent.id,now,now,now,now,now,`conversation:${chat.id}`);
   f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
   const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic durable source.',destination:'global'}));
   id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  }
  await f.send(agent.id,'Retain the original objective across restart.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool(operation==='get'?'ponderosa_local_memory_get':'ponderosa_local_memory_save',
   operation==='get'?{chunk_id:id,source:'global'}:{text:'Synthetic completed saved fact.',destination:'chat'});
  const reply=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory result');
  assert.equal(reply.result.success,true);
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  const receipt=store.sqlite.prepare('SELECT * FROM memory_exposure_runs WHERE agent_id=?').get(agent.id);
  assert.equal(receipt.pending,0);assert.equal(receipt.uncertain,0);assert.equal(receipt.attempted,1);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM memory_exposure_sources WHERE run_id=?').get(receipt.run_id).n,operation==='get'?1:0);
  await f.reopen();
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  await f.send(agent.id,'Continue using the new model.');
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old session handoff after restart',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);assert.equal(old[1].params.model,'fixture');
  assert.ok(!JSON.stringify(old[1]).includes('Continue using the new model.'));
  await native.sendAnswer('The original objective and completed research are retained.');
  const next=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=3?x:undefined;},'replacement after restart',20000);
  assert.equal(next[2].params.model,'fixture-next');
  assert.ok(JSON.stringify(next[2]).includes('The original objective and completed research are retained.'));
  await native.sendAnswer('Continuity context received.');
  const final=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=4?x:undefined;},'original task after restart',20000);
  assert.ok(JSON.stringify(final[3]).includes('Continue using the new model.'));
  await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  if(operation==='get'){
   const source=store.providerCommandContextBoundary(agent.id);
   assert.ok(source);
   const origin=store.providerSessionOriginRunId(agent.id,source.providerSessionId);
   assert.ok(origin);
   const authorize=()=>localMemoryFor(f.app).transitionAuthorization(agent.id,chat.id,source.providerSessionId,origin,source.executionId);
   assert.ok(authorize(),'unrelated retired history does not block an inherited session');
   store.sqlite.exec('SAVEPOINT uncertain_inherited_run');
   try{
    store.sqlite.prepare("UPDATE scheduler_runs SET status='outcome_unknown' WHERE id=?").run(receipt.run_id);
    assert.equal(authorize(),undefined,'uncertainty in the inherited session still blocks transfer');
   }finally{store.sqlite.exec('ROLLBACK TO uncertain_inherited_run; RELEASE uncertain_inherited_run');}
  }
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('ordinary text after restart and memory revocation waits for context review',{timeout:90000},async t=>{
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
  await f.reopen();
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'revoked or changed');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('legacy session with possible post-origin revocation holds original ordinary text',{timeout:90000},async t=>{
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
  // Simulate a session created before exposure receipts existed.
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE agent_id=?').run(agent.id);
  await f.reopen();
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'may have been removed');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('legacy packet without runtime contract detects possible later revocation',{timeout:90000},async t=>{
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
  // Simulate a session created before exposure receipts existed.
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE agent_id=?').run(agent.id);
  const packet=store.acceptedProviderSessionInput(agent.id);
  assert.ok(packet?.executionId);
  store.sqlite.prepare("UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.normalRuntimeContract') WHERE execution_id=?").run(packet.executionId);
  assert.equal(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract,undefined);
  await f.reopen();
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'may have been removed');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('legacy packet with recorded forgotten source holds ordinary text',{timeout:90000},async t=>{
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
  // Simulate a session created before exposure receipts existed.
  const packet=store.acceptedProviderSessionInput(agent.id);
  assert.ok(packet?.executionId);
  store.sqlite.prepare("UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.normalRuntimeContract') WHERE execution_id=?").run(packet.executionId);
  assert.equal(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract,undefined);
  await f.reopen();
  f.ok(await f.api('POST','/api/local-memory/global',{operation:'forget',chunk_id:id,destination:'global'}));
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'revoked or changed');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('legacy packet without runtime contract quietly holds ordinary work absent verified instructions',{timeout:90000},async t=>{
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
  // Simulate a session created before exposure receipts existed.
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE agent_id=?').run(agent.id);
  const packet=store.acceptedProviderSessionInput(agent.id);
  assert.ok(packet?.executionId);
  store.sqlite.prepare("UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.normalRuntimeContract') WHERE execution_id=?").run(packet.executionId);
  assert.equal(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract,undefined);
  await f.reopen();
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'incomplete saved-contract evidence held quietly',20000);
  const inputs=store.sqlite.prepare('SELECT * FROM provider_inputs WHERE agent_id=? ORDER BY execution_id').all(agent.id);
  const assertQuietHold=async()=>{
   assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
   assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(held.id).state,'pending');
   assert.ok(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(held.id),'the exact admission fence survives restart');
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
   assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'missing instructions never authorize replay or a fresh seed');
   assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
   assert.deepEqual(store.sqlite.prepare('SELECT * FROM provider_inputs WHERE agent_id=? ORDER BY execution_id').all(agent.id),inputs);
   assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(item=>item.agentId===agent.id&&item.category==='coordination'&&item.status==='open'&&item.severity==='attention'),false,'internal evidence repair does not ask the user to repair saved instructions');
  };
  await assertQuietHold();await f.reopen();await assertQuietHold();

 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('recorded unverified memory with no source IDs holds ordinary text',{timeout:90000},async t=>{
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
  // Model a receipt whose result could not be attributed to individual sources.
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('UPDATE memory_exposure_runs SET unverified=1 WHERE agent_id=?').run(agent.id);
  await f.reopen();
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'could not be checked');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1,'no old or fresh thread receives unsafe seed text');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId,'accepted context remains intact for review');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('legacy session with removed memory-read capability holds original ordinary text',{timeout:90000},async t=>{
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
  // Simulate a session created before exposure receipts existed.
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE agent_id=?').run(agent.id);
  await f.reopen();
  new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
  await f.send(agent.id,'Continue the original user objective in text.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state='pending'`).get(agent.id),'context-review hold',20000);
  assert.ok(held.payload_json.includes('Continue the original user objective in text.'));
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'Memory read access was removed');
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
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  await f.send(agent.id,'Continue the same objective using the new model.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'durable exact hold',20000);
  assert.equal(attempts,1);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'could not prepare');
  await new Promise(resolve=>setTimeout(resolve,300));assert.equal(attempts,1,'same failure is not retried automatically');
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,1);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  await f.reopen();await new Promise(resolve=>setTimeout(resolve,400));
  assert.equal(attempts,1,'restart must preserve the same hold without replay');
  assert.equal(store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(held.id).state,'pending');
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,uniqueThreads:true})).adapter});
});


test('forgetting an unreturned search candidate does not block later model handoff',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Unreturned search candidate'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const first=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic bright coral lighthouse.',destination:'global'}));
  const second=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic quiet woodland cabin.',destination:'global'}));
  const ids=[first.structuredContent?.result?.chunk_id,second.structuredContent?.result?.chunk_id];assert.ok(ids.every(Boolean));
  await f.send(agent.id,'Retain this objective across a settings change.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first native turn');
  await native.sendTool('ponderosa_local_memory_search',{query:'Synthetic coral lighthouse',source:'global',top_k:1});
  const reply=await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'search result');
  assert.equal(reply.result.success,true);
  await native.sendTool('ponderosa_message',{text:'Research complete.'});await f.settled(agent.id);
  const refs=store.sqlite.prepare(`SELECT e.source_id FROM memory_exposure_sources e
   JOIN memory_exposure_runs r ON r.run_id=e.run_id WHERE r.agent_id=?`).all(agent.id);
  assert.equal(refs.length,1,'only the source actually returned by search is recorded');
  const unreturned=ids.find(id=>id!==refs[0].source_id);assert.ok(unreturned);
  f.ok(await f.api('POST','/api/local-memory/global',{operation:'forget',chunk_id:unreturned,destination:'global'}));
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model:'fixture-next'}));
  await f.send(agent.id,'Continue using the selected model.');
  const old=await until(async()=>{const x=(await native.requests()).filter(x=>x.method==='turn/start');return x.length>=2?x:undefined;},'old session handoff',20000);
  assert.equal(old[1].params.threadId,old[0].params.threadId);
  await native.sendAnswer('The original objective and research remain available.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=3,'replacement',20000);
  await native.sendAnswer('Continuity context received.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length>=4,'queued task',20000);
  await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


test('recorded memory plus a missing later receipt holds ordinary work for review',{timeout:90000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Incomplete exposure coverage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic previously read source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'First objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'first turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'memory result');
  await native.sendTool('ponderosa_message',{text:'First work complete.'});await f.settled(agent.id);
  await f.send(agent.id,'Second objective.');
  await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===2,'second turn');
  await native.sendTool('ponderosa_message',{text:'Second work complete.'});await f.settled(agent.id);
  const runs=store.sqlite.prepare('SELECT id FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token').all(agent.id);
  assert.equal(runs.length,2);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM memory_exposure_sources WHERE run_id=?').get(runs[0].id).n,1);
  store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE run_id=?').run(runs[1].id);
  await f.send(agent.id,'Third objective remains queued.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'incomplete exposure hold',20000);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'could not be checked');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,2);
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});


test('memory source lineage survives two handoffs and restart before revocation',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next','fixture']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);await f.reopen();
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'revoked or changed');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('unverified rollover parent with recorded sources holds ordinary work',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);
  // Model a legacy pressure-rollover parent which has no settings marker.
  const parent=store.sqlite.prepare(`SELECT h.id FROM context_rollovers r JOIN activation_sources x
   ON x.source_kind='context_rollover' AND x.source_id=r.id JOIN agent_activations h ON h.id=x.activation_id
   WHERE r.agent_id=? AND r.state='completed' AND h.kind='context_rollover_handoff'`).get(agent.id);
  assert.ok(parent);
  store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.settingsTransition') WHERE id=?`).run(parent.id);
  await f.reopen();
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'could not be checked');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('forgetting inherited memory during the second handoff stops its summary',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next','fixture']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   if(model==='fixture'){
    f.ok(await f.api('POST','/api/local-memory/global',{operation:'forget',chunk_id:id,destination:'global'}));
    await native.sendAnswer('A stale Synthetic inherited source must not be transferred.');
    await until(()=>store.sqlite.prepare(`SELECT 1 FROM scheduler_runs r JOIN scheduler_run_activations a ON a.run_id=r.id
     JOIN agent_activations x ON x.id=a.activation_id WHERE x.kind='context_rollover_handoff'
      AND r.agent_id=? AND r.status IN ('failed','outcome_unknown')`).get(agent.id),'inherited source stopped handoff',20000);
    const handoff=store.sqlite.prepare("SELECT handoff_event_id FROM context_rollovers WHERE agent_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(agent.id);
    assert.equal(handoff.handoff_event_id,null);
    assert.ok(!store.readEvents(agent.id).some(row=>row.event.type==='continuation_handoff'&&row.event.text?.includes('stale Synthetic inherited source')));
    return;
   }
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);await f.reopen();
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:false,expectedRevision:1}));
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'revoked or changed');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('memory-off generic parent with recorded sources holds ordinary work',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);
  // Model a legacy pressure-rollover parent which has no settings marker.
  const parent=store.sqlite.prepare(`SELECT h.id FROM context_rollovers r JOIN activation_sources x
   ON x.source_kind='context_rollover' AND x.source_id=r.id JOIN agent_activations h ON h.id=x.activation_id
   WHERE r.agent_id=? AND r.state='completed' AND h.kind='context_rollover_handoff'`).get(agent.id);
  assert.ok(parent);
  store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.settingsTransition') WHERE id=?`).run(parent.id);
  await f.reopenWithoutMemory();
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'Local Memory is unavailable');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('memory-off legacy packet holds inherited generic-parent sources',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);
  // Model a legacy pressure-rollover parent which has no settings marker.
  const parent=store.sqlite.prepare(`SELECT h.id FROM context_rollovers r JOIN activation_sources x
   ON x.source_kind='context_rollover' AND x.source_id=r.id JOIN agent_activations h ON h.id=x.activation_id
   WHERE r.agent_id=? AND r.state='completed' AND h.kind='context_rollover_handoff'`).get(agent.id);
  assert.ok(parent);
  store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.settingsTransition') WHERE id=?`).run(parent.id);
  const packet=store.acceptedProviderSessionInput(agent.id);assert.ok(packet?.executionId);
  store.sqlite.prepare("UPDATE provider_inputs SET source_manifest_json=json_remove(source_manifest_json,'$.normalRuntimeContract') WHERE execution_id=?").run(packet.executionId);
  await f.reopenWithoutMemory();
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'Local Memory is unavailable');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('memory-off generic parent with unverified zero-ID receipt holds ordinary work',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);
  // Model a legacy pressure-rollover parent which has no settings marker.
  const parent=store.sqlite.prepare(`SELECT h.id FROM context_rollovers r JOIN activation_sources x
   ON x.source_kind='context_rollover' AND x.source_id=r.id JOIN agent_activations h ON h.id=x.activation_id
   WHERE r.agent_id=? AND r.state='completed' AND h.kind='context_rollover_handoff'`).get(agent.id);
  assert.ok(parent);
  store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.settingsTransition') WHERE id=?`).run(parent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('UPDATE memory_exposure_runs SET unverified=1 WHERE agent_id=? AND attempted=1').run(agent.id);
  await f.reopenWithoutMemory();
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'Local Memory is unavailable');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

test('memory-on generic parent with unverified zero-ID receipt holds ordinary work',{timeout:120000},async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Inherited memory lineage'),agent=await f.createIdleAgent(chat,'Worker');
  f.ok(await f.api('PUT',`/api/local-memory/grants/${chat.id}`,{readGlobal:true,expectedRevision:0}));
  const saved=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',text:'Synthetic inherited source.',destination:'global'}));
  const id=saved.structuredContent?.result?.chunk_id;assert.ok(id);
  await f.send(agent.id,'Keep the original objective.');
  await until(async()=>(await native.requests()).some(x=>x.method==='turn/start'),'original turn');
  await native.sendTool('ponderosa_local_memory_get',{chunk_id:id,source:'global'});
  await until(async()=>(await native.requests()).find(x=>x.toolResponse)?.toolResponse,'source read');
  await native.sendTool('ponderosa_message',{text:'Read the inherited source.'});await f.settled(agent.id);
  let count=1;
  for(const model of ['fixture-next']){
   f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{model}));
   await f.send(agent.id,`Continue original objective with ${model}.`);
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'old generation handoff',20000);
   await native.sendAnswer('The original objective includes Synthetic inherited source.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'replacement confirmation',20000);
   await native.sendAnswer('Continuity context received.');
   count++;await until(async()=>(await native.requests()).filter(x=>x.method==='turn/start').length===count,'queued objective',20000);
   await native.sendTool('ponderosa_message',{text:'Continued work complete.'});await f.settled(agent.id);
  }
  const accepted=store.resumeSessionState(agent.id);
  // Model a legacy pressure-rollover parent which has no settings marker.
  const parent=store.sqlite.prepare(`SELECT h.id FROM context_rollovers r JOIN activation_sources x
   ON x.source_kind='context_rollover' AND x.source_id=r.id JOIN agent_activations h ON h.id=x.activation_id
   WHERE r.agent_id=? AND r.state='completed' AND h.kind='context_rollover_handoff'`).get(agent.id);
  assert.ok(parent);
  store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.settingsTransition') WHERE id=?`).run(parent.id);
  store.sqlite.prepare('DELETE FROM memory_exposure_sources WHERE run_id IN (SELECT run_id FROM memory_exposure_runs WHERE agent_id=?)').run(agent.id);
  store.sqlite.prepare('UPDATE memory_exposure_runs SET unverified=1 WHERE agent_id=? AND attempted=1').run(agent.id);
  await f.reopen();
  await f.send(agent.id,'Continue after access change.');
  const held=await until(()=>store.sqlite.prepare(`SELECT a.id FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
   WHERE a.agent_id=? AND a.state='pending' AND s.source_kind='settings_transition_reservation_wait'`).get(agent.id),'inherited source hold',20000);
  assert.equal((await native.requests()).filter(x=>x.method==='turn/start').length,count);
  assert.equal(store.resumeSessionState(agent.id)?.sessionId,accepted.sessionId);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,0);
  const notices=f.ok(await f.api('GET','/api/notifications'));
  assertContextReview(notices.items,agent,chat,held,'could not be checked');
 },{storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,emitVoiceReply:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
   localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'context_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});

for (const operation of ['update', 'forget']) {
 for (const [engine,exposed,negative,ancestors=0,interruption] of [['codex',false],['codex',true],['claude',true],
  ...(operation==='forget'?['revoked','uncertain','foreign'].map(reason=>['codex',true,reason]):
   [['codex',true,undefined,1,'persisted hold'],['codex',false,undefined,2,'failed open'],
    ['codex',true,undefined,1,'combined preview retirement'],
    ['codex',true,undefined,1,'combined final publish retirement'],
    ['codex',true,undefined,1,'combined callback startup'],
    ['codex',true,undefined,1,'combined callback retry'],
    ['codex',true,undefined,1,'restart during open'],['codex',true,undefined,1,'independent native-open recheck'],['codex',true,undefined,1,'ancestor epoch race'],
    ['codex',true,undefined,1,'restart after reservation'],['codex',true,undefined,1,'restart after verified submission'],
    ['codex',true,'ancestor-unverified',1],['codex',false,'independent-origin-suffix',1],
    ['codex',true,'ancestor-source-mismatch',1],['codex',true,'unrelated-global-mutation',1],
    ['codex',true,'ancestor-global-revoked',1],['codex',true,'inflight-chat-write',1]])]) test(
  `Assistant ordinary Send after native private memory ${operation} (${engine}, ${negative ?? (exposed ? 'exposed' : 'unexposed')} predecessor)${ancestors ? ` after ${ancestors} verified rollovers` : ''}${interruption ? ` with ${interruption}` : ''}`,
  {timeout:150000}, async t => {
   let store,native,origin,port,reservationGate;
   if(engine==='claude'){
    const reservation=net.createServer();
    await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
    port=reservation.address().port;
    await new Promise(resolve=>reservation.close(resolve));
    origin=`http://127.0.0.1:${port}`;
   }
   await withFixture(t,async f=>{
    if(port)await f.listen({host:'127.0.0.1',port});
    const prefix='/api/branches/engine';
    const {agentId,chatId}=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const agent=store.getAgent(agentId),chat=store.getConversation(chatId);
    const peerInstruction='Publish a controlled passive note.';
    const peerThreads=new Set();
    const turns=async()=>engine==='codex'?(await native.requests()).filter(request=>request.method==='turn/start'&&
     !peerThreads.has(request.params.threadId)):
     (await native.frames()).filter(frame=>frame.kind==='input'&&frame.frame.type==='user');
    const sessionOf=turn=>engine==='codex'?turn.params.threadId:turn.session;
    const send=async (text,idempotencyKey=randomUUID())=>
     f.ok(await f.api('POST',`${prefix}/agents/${agentId}/messages`,{text,idempotencyKey}));
    const invoke=async (operation,args,expected=true)=>{
     if(engine==='claude'){
      const count=(await native.frames()).filter(frame=>frame.kind==='memory').length;
      await native.memory(operation,args);
      const response=await until(async()=>(await native.frames()).filter(frame=>frame.kind==='memory')[count],`Claude ${operation} response`);
      assert.equal(response.status,expected?200:409,JSON.stringify(response));
      return response.result.structuredContent?.result;
     }
     const before=(await native.requests()).filter(request=>request.toolResponse).length;
     await native.sendTool('ponderosa_local_memory_'+operation,args,{keepTurnOpen:true,threadId:sessionOf((await turns()).at(-1))});
     const response=await until(async()=>(await native.requests()).filter(request=>request.toolResponse)[before]?.toolResponse,
      `native ${operation} response`);
     assert.equal(response.result.success,expected,JSON.stringify(response.result));
     return JSON.parse(response.result.contentItems[0].text).structuredContent?.result;
    };
    const reply=async (text,activationId)=>{
     if(engine==='claude')await native.publishAnswer(text);
     else await native.sendTool('ponderosa_message',{text},{threadId:sessionOf((await turns()).at(-1))});
     if(activationId)await until(()=>store.sqlite.prepare(`SELECT r.id FROM scheduler_run_activations a
      JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='completed' AND a.consumed_at IS NOT NULL`)
      .get(activationId),'exact reply Run completed');
     else await f.settled(agentId,undefined,prefix);
    };
    const original='Synthetic ferry preference: take the red ferry at noon from the bluff.';
    const revised='For the synthetic crossing, board the blue ferry after dinner from the downtown pier.';
    let globalSource;
    if(['unrelated-global-mutation','ancestor-global-revoked','independent-origin-suffix'].includes(negative)){
     f.ok(await f.api('PUT',`${prefix}/local-memory/grants/${chatId}`,{readGlobal:true,expectedRevision:0}));
     globalSource=f.ok(await f.api('POST','/api/local-memory/global',{operation:'save',destination:'global',
      text:'An unrelated synthetic source for ancestral memory verification.'})).structuredContent.result.chunk_id;
    }
    const checkPassive=engine==='codex'&&exposed&&operation==='update'&&!ancestors;
    const publishPassive=async text=>{
     const peer=f.ok(await f.api('POST',`${prefix}/projects/${chat.projectId}/agents`,{
      title:'Passive note peer',engine:'codex',conversationId:chatId,idempotencyKey:randomUUID(),
     }));
     const logLength=(await native.requests()).length;
     const key=randomUUID();
     f.ok(await f.api('POST',`${prefix}/agents/${peer.id}/messages`,{text:peerInstruction,idempotencyKey:randomUUID()}));
     const turn=await until(async()=>(await native.requests()).slice(logLength).find(request=>
      request.method==='turn/start'&&JSON.stringify(request.params.input).includes(peerInstruction)),'peer native turn');
     const threadId=sessionOf(turn);
     peerThreads.add(threadId);
     await native.sendTool('ponderosa_message',{delivery:'next_run',recipientAgentIds:[agentId],text,idempotencyKey:key},{threadId,keepTurnOpen:true});
     const response=await until(async()=>(await native.requests()).slice(logLength).find(request=>request.toolResponse)?.toolResponse,
      'peer native passive delivery receipt');
     assert.equal(response.result.success,true,JSON.stringify(response.result));
     await native.sendTool('ponderosa_message',{text:'I queued the requested note.'},{threadId});
     await f.settled(peer.id,undefined,prefix);
     return JSON.parse(response.result.contentItems[0].text).deliveryId;
    };
    const passiveRecipient=id=>store.sqlite.prepare('SELECT state,delivered_run_id FROM communication_v4_next_run_recipients WHERE delivery_id=? AND agent_id=?').get(id,agentId);
    await send('Save my fictional ferry preference privately.');
    await until(async()=>(await turns())[0],'initial native Assistant turn');
    const saved=await invoke('save',{text:original,destination:'chat',visibility:'private'});
    assert.equal(saved.stored,true);
    if(exposed) {
     const read=await invoke('get',{chunk_id:saved.chunk_id,source:'chat'});
     assert.equal(read.text,original);
    }
    if(globalSource)assert.equal((await invoke('get',{chunk_id:globalSource,source:'global'})).found,true);
    await reply(exposed?original:'I saved the requested preference.');
    const exposureCount=store.sqlite.prepare('SELECT count(*) AS count FROM memory_exposure_sources WHERE source_id=?');
    assert.equal(exposureCount.get(saved.chunk_id).count,exposed?1:0);
    const ancestorOrigin=store.providerSessionOriginRunId(agentId,sessionOf((await turns())[0]));

    let nextTurn=1;
    if(negative==='independent-origin-suffix'){
     await send('Complete another turn in the original generation without recalling the global source.');
     await until(async()=>(await turns())[nextTurn],'later original-generation Run');
     nextTurn++;
     await reply('That independent turn is complete.');
    }
    for(let i=0;i<ancestors;i++){
     f.ok(await f.api('PATCH',prefix+'/workspace/preferences',{globalInstructions:`Synthetic verified generation ${i+1}.`}));
     const step=`Continue the fixture in verified generation ${i+1}.`;
     await send(step);
     const handoff=await until(async()=>(await turns())[nextTurn],'ancestor handoff',20000);
     nextTurn++;
     await native.sendAnswer('The fixture remains ready.',sessionOf(handoff));
     const replacement=await until(async()=>(await turns())[nextTurn],'ancestor replacement',20000);
     nextTurn++;
     assert.notEqual(sessionOf(replacement),sessionOf(handoff));
     await native.sendAnswer('New context ready.',sessionOf(replacement));
     const continuation=await until(async()=>(await turns())[nextTurn],'ancestor continuation',20000);
     nextTurn++;
     assert.ok(JSON.stringify(continuation).includes(step));
     await reply('Verified generation is active.');
    }
    assert.equal(store.sqlite.prepare("SELECT count(*) AS count FROM context_rollovers WHERE agent_id=? AND completion_reason='replacement_verified'").get(agentId).count,ancestors);

    const previewRetirement=interruption==='combined preview retirement';
    const finalRetirement=interruption==='combined final publish retirement';
    const callbackStartup=interruption==='combined callback startup';
    const callbackRetry=interruption==='combined callback retry';
    if(callbackStartup||callbackRetry){
     for(let i=1;i<=3;i++){
      const warm=await send('Qualify a foreground turn '+i);
      await until(async()=>(await turns())[nextTurn],'warm input');
      nextTurn++;
      await reply('Completed foreground turn '+i,warm.deliveryId);
     }
    }
    const mutationSend=await send(operation==='update'?'Replace my fictional ferry preference.':'Forget my fictional ferry preference.');
    await until(async()=>(await turns())[nextTurn],'native mutation turn');
    nextTurn++;
    const retirementExpected=exposed||ancestors>0;
    if(retirementExpected&&operation==='update'&&!ancestors)
     assert.equal((await invoke('get',{chunk_id:saved.chunk_id,source:'chat'})).text,original);
    // One generation uses the ancestor's exposure alone. The other records its first exposure now.
    if(ancestors&&!exposed)assert.equal((await invoke('get',{chunk_id:saved.chunk_id,source:'chat'})).text,original);
    const mutationArgs={chunk_id:saved.chunk_id,destination:'chat',...(operation==='update'?{text:revised}:{})};
    const mutationRun=store.sqlite.prepare(`SELECT r.id FROM scheduler_run_activations a JOIN scheduler_runs r ON r.id=a.run_id
     WHERE a.activation_id=? AND r.status='running'`).get(mutationSend.deliveryId)?.id;
    const stale='Stale provisional answer about the inherited preference.';
    const statusPath=prefix+'/conversations/'+chatId+'/reply-streams/'+encodeURIComponent(mutationSend.communicationEventId)+'/'+agentId;
    const status=async()=>f.ok(await f.api('GET',statusPath));
    let mutation, firstReplyEnd, withdrawnRecoveryId;
    if(previewRetirement||finalRetirement){
     assert.ok(mutationRun);
     assert.equal(exposureCount.get(saved.chunk_id).count,1,'only the ancestor disclosed the exact source');
     await native.replyFragment('start','');
     await until(async()=>(await status()).reply?.state==='open','open native reply preview');
     await native.replyFragment('delta',stale);
     await until(async()=>(await status()).reply?.text===stale,'inherited preview visible');
     if(previewRetirement) mutation=await invoke(operation,mutationArgs);
     else {
      const inject=f.app.inject.bind(f.app);
      let publicationEntered=false, settleMutation;
      firstReplyEnd=new Promise(resolve=>{settleMutation=resolve;});
      f.app.inject=async input=>{
       if(!publicationEntered&&input.headers?.['x-ponderosa-text-publication']){
        publicationEntered=true;
        const response=await inject({method:'POST',url:'/api/agent-local-memory',
         headers:{authorization:input.headers.authorization},payload:{operation,...mutationArgs}});
        settleMutation({status:response.statusCode,result:response.json()?.structuredContent?.result});
       }
       return inject(input);
      };
     }
     await native.replyFragment('complete',stale);
     if(firstReplyEnd){
      const outcome=await Promise.race([firstReplyEnd,until(()=>store.sqlite.prepare(
       "SELECT id FROM scheduler_runs WHERE id=? AND status<>'running'").get(mutationRun),'final publication boundary',15_000)]);
      assert.equal(outcome.status,200,'actual owned mutation succeeded at canonical commit boundary');
      mutation=outcome.result;
     }
    }else mutation=await invoke(operation,mutationArgs);
    if(operation==='update') {
     assert.equal(mutation.updated_from_chunk_id,saved.chunk_id);
     assert.notEqual(mutation.chunk_id,saved.chunk_id);
     if(exposed&&!ancestors){
      const history=await invoke('history',{chunk_id:mutation.chunk_id,source:'chat'});
      assert.ok(history.some(row=>row.chunk_id===saved.chunk_id&&row.text===original),'the mutation turn can inspect its predecessor');
     }
    } else assert.equal(mutation.deleted,true);
    if(previewRetirement||finalRetirement){
     const coordination=new CoordinationV3Store(store.sqlite);
     await until(()=>store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE id=? AND terminal_at IS NOT NULL").get(mutationRun),
      'withdrawn preview Run settles');
     const withdrawn=await status();
     const obligations=coordination.requiredReplyObligationsForRun(mutationRun);
     const messages=(await f.detail(agentId,prefix)).messages;
     t.diagnostic(JSON.stringify({withdrawn:withdrawn.reply?.state,textBytes:withdrawn.reply?.text?.length,
      stalePublications:messages.filter(m=>m.authorAgentId===agentId&&m.text===stale).length,
      obligations:obligations.map(o=>({state:o.state,recovery:!!o.recoveryActivationId}))}));
     assert.equal(withdrawn.reply?.state,'failed','retirement withdraws the exact preview');
     assert.equal(withdrawn.reply?.text,'');
     assert.equal(messages.filter(m=>m.authorAgentId===agentId&&m.text===stale).length,0);
     assert.equal(obligations.length,1);
     assert.equal(obligations[0].sourceActivationId,mutationSend.deliveryId);
     assert.equal(obligations[0].state,'recovery_pending','withdrawn output leaves the exact reply obligation recoverable');
     withdrawnRecoveryId=obligations[0].recoveryActivationId;
     assert.ok(withdrawnRecoveryId);
     assert.notEqual(withdrawnRecoveryId,mutationSend.deliveryId);
    } else {
     if(retirementExpected)await invoke(operation,mutationArgs,false);
     await reply('The requested memory change succeeded.',callbackStartup||callbackRetry?mutationSend.deliveryId:undefined);
    }
    assert.equal(exposureCount.get(saved.chunk_id).count,ancestors?1:exposed?(operation==='update'?2:1):0);
    const accepted=store.resumeSessionState(agentId)?.sessionId;
    assert.ok(accepted);
    await f.reopen();
    if(port)await f.listen({host:'127.0.0.1',port});
    if(retirementExpected)f.ok(await f.api('PATCH',prefix+'/workspace/preferences',{globalInstructions:'Fixture replacement guidance is active.'}));
    if(negative==='revoked')new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agentId,expectedRevision:0,
      restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
    if(negative==='uncertain')store.sqlite.prepare(`UPDATE memory_exposure_runs SET uncertain=1
      WHERE agent_id=? AND assistant_retirement_json IS NOT NULL`).run(agentId);
    if(retirementExpected) {
     const row=store.sqlite.prepare('SELECT assistant_retirement_json FROM memory_exposure_runs WHERE assistant_retirement_json IS NOT NULL').get();
     const receipt=row&&JSON.parse(row.assistant_retirement_json);
     assert.ok(receipt,'native mutation recorded exact source retirement');
     assert.equal(receipt.agent_id,agentId);
     assert.equal(receipt.chat_id,chatId);
     assert.equal(receipt.provider_session_id,accepted);
     assert.equal(receipt.replacement_id,operation==='update'?mutation.chunk_id:null);
     assert.equal(receipt.old_hash,store.sqlite.prepare('SELECT content_hash FROM memory_exposure_sources WHERE source_id=?').get(saved.chunk_id).content_hash);
     const history=store.getAgentPrivateContextSourcePage(agentId,{
      scope:'current_chat',conversationId:chatId,limit:20,includeAuthoredBroadcasts:true,
     });
     if(exposed)assert.ok(history.items.some(item=>item.text===original),'canonical operator transcript retains original reply');
    }

    if(negative==='foreign')store.sqlite.prepare(`UPDATE memory_exposure_runs
      SET assistant_retirement_json=json_set(assistant_retirement_json,'$.chat_id',?)
      WHERE agent_id=? AND assistant_retirement_json IS NOT NULL`).run(randomUUID(),agentId);
    if(negative==='ancestor-unverified')store.sqlite.prepare('UPDATE memory_exposure_runs SET unverified=1 WHERE run_id=?').run(ancestorOrigin);
    if(negative==='ancestor-source-mismatch')store.sqlite.prepare('UPDATE memory_exposure_sources SET content_hash=? WHERE run_id=? AND source_id=?')
     .run('a'.repeat(64),ancestorOrigin,saved.chunk_id);
    if(negative==='unrelated-global-mutation')f.ok(await f.api('POST','/api/local-memory/global',
     {operation:'forget',destination:'global',chunk_id:globalSource}));
    if(negative==='independent-origin-suffix'){
     const parent=store.sqlite.prepare(`SELECT r.source_run_id,h.id activation_id,
        json_extract(h.payload_json,'$.settingsTransition.authorizationOriginRunId') origin
       FROM context_rollovers r JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
       JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
       WHERE r.agent_id=? AND r.completion_reason='replacement_verified'`).get(agentId);
     assert.equal(parent.origin,ancestorOrigin);
     assert.notEqual(parent.source_run_id,ancestorOrigin);
     assert.equal(store.sqlite.prepare('SELECT count(*) n FROM memory_exposure_sources WHERE source_id=? AND run_id=?')
       .get(globalSource,parent.source_run_id).n,0);
     store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_set(payload_json,
       '$.settingsTransition.authorizationOriginRunId',?) WHERE id=?`).run(parent.source_run_id,parent.activation_id);
     f.ok(await f.api('POST','/api/local-memory/global',{operation:'forget',destination:'global',chunk_id:globalSource}));
    }
    if(negative==='ancestor-global-revoked')f.ok(await f.api('PUT',`${prefix}/local-memory/grants/${chatId}`,
     {readGlobal:false,expectedRevision:1}));
    let finishWrite;
    if(negative==='inflight-chat-write'){
     const journal=memorySourceMutations(path.join(f.root,'memory-policy','source-mutation-holds'));
     let releaseWrite;
     const hold=journal.run(()=>new Promise(resolve=>{releaseWrite=resolve;}),{scope:`chat:${chatId}`,log:false,operation:'update'});
     finishWrite=async()=>{releaseWrite();await hold;};
     t.after(finishWrite);
    }

    const earlierDelivery=checkPassive ? await publishPassive(original) : undefined;
    if(earlierDelivery)assert.equal(passiveRecipient(earlierDelivery)?.state,'pending');
    const key=randomUUID(),query='What is my current fictional ferry preference?';
    const dueCallback=callbackStartup||callbackRetry?randomUUID():null;
    if(interruption==='persisted hold'||dueCallback)f.ok(await f.api('POST','/api/deployment/drain'));
    if(dueCallback){
     const db=store.sqlite, scope='conversation:'+chatId;
     const recent=db.prepare(`SELECT r.id, r.created_at FROM scheduler_runs r
      JOIN scheduler_prompt_injections i ON i.run_id=r.id AND i.sequence=0 AND i.state='acknowledged'
      JOIN agent_activations a ON a.id=json_extract(i.activation_ids_json,'$[0]')
      WHERE r.agent_id=? AND r.status='completed' AND a.kind='human_message'
       AND json_extract(a.payload_json,'$.assistantForegroundInput')=1
      ORDER BY r.fencing_token DESC LIMIT 4`).all(agentId);
     assert.equal(recent.length,4,'four acknowledged native foreground Runs');
     assert.equal(recent[0].id,mutationRun);
     const due=recent.at(-1).created_at;
     db.prepare(`INSERT INTO coordination_joins
      (id,project_id,owner_agent_id,mode,quorum,satisfying_outcomes_json,state,created_at,updated_at,conversation_id)
      VALUES(?,?,?,'all',1,'["completed"]','satisfied',?,?,?)`).run(dueCallback,agent.projectId,agentId,due,due,chatId);
     db.prepare(`INSERT INTO agent_activations
      (id,project_id,agent_id,scope_key,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'coordination_join_satisfied',70,'next_run','coordination','pending',?,?,?,?,?)`)
      .run(dueCallback,agent.projectId,agentId,scope,dueCallback,JSON.stringify({joinId:dueCallback}),due,due,due);
     db.prepare("INSERT INTO activation_sources VALUES(?,'join',?)").run(dueCallback,dueCallback);
    }
    if(interruption==='failed open')await native.failNextThreadStart();
    if(['restart during open','independent native-open recheck'].includes(interruption))await native.holdNextThreadStart();
    let epochChanged=false;
    let releaseReservation;
    if(interruption==='restart after reservation'){
     reservationGate={entered:false,wait:new Promise(resolve=>{releaseReservation=resolve;})};
     t.after(()=>releaseReservation());
     const memory=localMemoryFor(f.app),prepare=memory.prepareRetainedInputProof.bind(memory);
     memory.prepareRetainedInputProof=async input=>{
      if(reservationGate&&input.retirement&&input.currentRunId!==input.sourceRunId){
       reservationGate.entered=true;
       await reservationGate.wait;
      }
      return prepare(input);
     };
    }
    if(interruption==='ancestor epoch race'){
     const database=localMemoryFor(f.app).core.database,read=database.get.bind(database);
     database.get=async (id,...args)=>{
      const value=await read(id,...args);
      if(id===saved.chunk_id&&!epochChanged){
       epochChanged=true;
       store.sqlite.prepare('UPDATE memory_exposure_runs SET mutation_epoch=mutation_epoch+1 WHERE run_id=?').run(ancestorOrigin);
      }
      return value;
     };
    }
    const delivery=await send(query,key);
    assert.equal((await send(query,key)).deliveryId,delivery.deliveryId);
    let queued;
    if(interruption==='persisted hold'||dueCallback){
     const coordination=new CoordinationV3Store(store.sqlite);
     assert.equal(coordination.holdSettingsTransitionReservation({
      agentId,activationId:delivery.deliveryId,projectId:agent.projectId,fingerprint:'a'.repeat(64),
     }),true,'populate a pre-fix admission hold before startup');
     queued=await send('Confirm the independent queued question after recovery.');
     assert.equal((await turns()).length,nextTurn);
     if(callbackRetry){
      f.ok(await f.api('POST','/api/deployment/resume'));
      const retry=f.ok(await f.api('POST',`${prefix}/projects/${agent.projectId}/message-deliveries/${delivery.deliveryId}/retry`,
       {idempotencyKey:randomUUID()}));
      assert.equal(retry.accepted,true);
     }else await f.reopen();
    }
    let interruptedRun;
    if(interruption==='restart after reservation'){
     await until(()=>reservationGate.entered,'memory reservation entered leased preparation',20000);
     interruptedRun=store.sqlite.prepare(`SELECT r.id,r.prompt_injection_state FROM scheduler_run_activations a
      JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='leased'`).get(delivery.deliveryId);
     assert.equal(interruptedRun?.prompt_injection_state,'not_injected');
     assert.equal(store.getProviderInput(interruptedRun.id),undefined);
     const stopping=f.app.prepareForShutdown();
     releaseReservation();
     reservationGate=undefined;
     await stopping;
     await f.reopen();
    }
    if(interruption==='restart during open'){
     await until(()=>native.threadStartHeld(),'fresh native open staged before input',20000);
     interruptedRun=store.sqlite.prepare(`SELECT r.id,r.prompt_injection_state FROM scheduler_run_activations a
      JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='running'`).get(delivery.deliveryId);
     assert.equal(interruptedRun?.prompt_injection_state,'not_injected');
     assert.ok(store.getProviderInput(interruptedRun.id),'the exact packet was durable before restart');
     assert.equal((await turns()).length,nextTurn);
     await f.reopen();
    }
    if(interruption==='independent native-open recheck'){
     await until(()=>native.threadStartHeld(),'fresh native open staged before input',20000);
     const candidate=store.sqlite.prepare(`SELECT r.id FROM scheduler_run_activations a
       JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='running'`).get(delivery.deliveryId);
     assert.ok(store.getProviderInput(candidate.id),'exact input already persisted');
     assert.equal((await turns()).length,nextTurn);
     const previousHash=store.sqlite.prepare('SELECT content_hash FROM memory_exposure_sources WHERE run_id=? AND source_id=?')
       .get(ancestorOrigin,saved.chunk_id).content_hash;
     store.sqlite.prepare('UPDATE memory_exposure_sources SET content_hash=? WHERE run_id=? AND source_id=?')
       .run('b'.repeat(64),ancestorOrigin,saved.chunk_id);
     await native.releaseThread();
     await until(()=>store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
       AND source_kind='settings_transition_reservation_wait'`).get(delivery.deliveryId),'synchronous receipt change held the exact delivery',20000);
     const run=store.sqlite.prepare('SELECT status,prompt_injection_state FROM scheduler_runs WHERE id=?').get(candidate.id);
     assert.ok(['failed','cancelled'].includes(run.status));
     assert.equal(run.prompt_injection_state,'not_injected');
     const queuedState=store.sqlite.prepare('SELECT state,last_delivery_error FROM agent_activations WHERE id=?').get(delivery.deliveryId);
     t.diagnostic(JSON.stringify({run, queuedState}));
     assert.equal((await turns()).length,nextTurn);
     assert.equal(store.resumeSessionId(agentId),accepted);
     t.diagnostic('The immutable packet existed before the ancestor receipt changed. No native turn write followed.');
     store.sqlite.prepare('UPDATE memory_exposure_sources SET content_hash=? WHERE run_id=? AND source_id=?')
       .run(previousHash,ancestorOrigin,saved.chunk_id);
     const retry=f.ok(await f.api('POST',`${prefix}/projects/${agent.projectId}/message-deliveries/${delivery.deliveryId}/retry`,
       {idempotencyKey:randomUUID()}));
     assert.equal(retry.accepted,true);
     interruptedRun=candidate;
    }
    if(interruption==='ancestor epoch race'){
     await until(()=>store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
       AND source_kind='settings_transition_reservation_wait'`).get(delivery.deliveryId),'changed ancestor epoch keeps the initial input held');
     assert.equal(epochChanged,true);
     assert.equal((await turns()).length,nextTurn);
     const retry=f.ok(await f.api('POST',`${prefix}/projects/${agent.projectId}/message-deliveries/${delivery.deliveryId}/retry`,
      {idempotencyKey:randomUUID()}));
     assert.equal(retry.accepted,true);
    }
    if(negative==='independent-origin-suffix'){
     const result=await until(async()=>{
      if((await turns()).length>nextTurn)return 'submitted';
      return store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
        AND source_kind='settings_transition_reservation_wait'`).get(delivery.deliveryId)&&'held';
     },'invalid ancestry admitted or refused');
     assert.equal(result,'held','a later Run cannot substitute for the original session origin and hide a changed earlier disclosure');
     return;
    }
    if(negative){
     await until(()=>store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
       AND source_kind='settings_transition_reservation_wait'`).get(delivery.deliveryId),`${negative} proof remains held`);
     assert.equal((await turns()).length,nextTurn);
     assert.equal(store.resumeSessionId(agentId),accepted);
     await finishWrite?.();
     return;
    }
    const recall=await until(async()=>(await turns())[nextTurn],'ordinary native recall turn',20000);
    nextTurn++;
    if(interruption==='failed open'){
     const attempts=store.sqlite.prepare(`SELECT r.status,r.prompt_injection_state,r.provider_session_id FROM scheduler_run_activations a
      JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? ORDER BY a.attached_at,r.fencing_token`).all(delivery.deliveryId);
     assert.equal(attempts.length,2);
     assert.deepEqual(attempts[0],{status:'cancelled',prompt_injection_state:'not_injected',provider_session_id:null});
    }
    if(interruptedRun){
     const interrupted=store.sqlite.prepare('SELECT status,prompt_injection_state FROM scheduler_runs WHERE id=?').get(interruptedRun.id);
     assert.ok(['failed','cancelled'].includes(interrupted.status));
     assert.equal(interrupted.prompt_injection_state,'not_injected');
    }
    assert.ok(JSON.stringify(recall).includes(query));
    if(retirementExpected){
     assert.ok(!JSON.stringify(recall).includes(original),'fresh native packet excludes pre-retirement prose');
     assert.notEqual(sessionOf(recall),accepted);
     const admitted=await until(()=>store.sqlite.prepare(`SELECT input.run_id FROM prompt_injection_members member
      JOIN scheduler_prompt_injections input ON input.id=member.injection_id
      WHERE member.activation_id=? AND input.kind='turn' AND input.state='acknowledged'`).get(delivery.deliveryId),'exact recovery input acknowledgement');
     const packet=store.getProviderInput(admitted.run_id,true);
     assert.match(packet.exactSystemPrompt,/Fixture replacement guidance is active/);
     if(earlierDelivery)
      assert.ok(!JSON.stringify(packet.sourceManifest).includes(earlierDelivery),'protected seed excludes the queued passive source');
     assert.equal((await invoke('get',{chunk_id:saved.chunk_id,source:'chat'})).found,false);
     if(engine==='codex'&&exposed){
      const index=(await native.requests()).filter(request=>request.toolResponse).length;
      await native.sendTool('ponderosa_history',{action:'search',query:'red ferry'},{keepTurnOpen:true,threadId:sessionOf(recall)});
      const response=await until(async()=>(await native.requests()).filter(request=>request.toolResponse)[index]?.toolResponse,'deliberate native history after refresh');
      assert.equal(response.result.success,true);
      assert.ok(JSON.parse(response.result.contentItems[0].text).hits.some(hit=>hit.excerpt.text.includes(original)));
     }
     const cutoff=store.assistantMemoryHistoryFloor(agentId,agent.projectId);
     assert.ok(cutoff>0);
     if(earlierDelivery){
      const boundary=store.sqlite.prepare(`SELECT json_extract(receipt.assistant_retirement_json,'$.pending_delivery_cutoff') AS ids
       FROM activation_sources source JOIN memory_exposure_runs receipt ON receipt.run_id=source.source_id
       WHERE source.activation_id=? AND source.source_kind='assistant_memory_refresh'`).get(delivery.deliveryId);
      assert.deepEqual(JSON.parse(boundary.ids),[earlierDelivery]);
     }
     if(operation==='update'){
      const history=await invoke('history',{chunk_id:mutation.chunk_id,source:'chat'});
      assert.ok(history.some(row=>row.chunk_id===mutation.chunk_id));
      assert.ok(!JSON.stringify(history).includes(original),'replacement version history excludes the retired predecessor');
     }
    }
    if(interruption==='restart after verified submission'){
     const acknowledged=()=>store.sqlite.prepare(`SELECT input.run_id FROM prompt_injection_members m
      JOIN scheduler_prompt_injections input ON input.id=m.injection_id
      WHERE m.activation_id=? AND input.kind='turn' AND input.state='acknowledged'`).all(delivery.deliveryId);
     const verified=await until(()=>acknowledged()[0],'exact replacement input acknowledged');
     await f.reopen();
     const settled=store.sqlite.prepare('SELECT status,prompt_injection_state FROM scheduler_runs WHERE id=?').get(verified.run_id);
     assert.equal(settled.status,'outcome_unknown','terminal effects are unresolved when the verified input loses its provider');
     assert.notEqual(settled.prompt_injection_state,'not_injected');
     assert.equal(acknowledged().length,1);
     assert.equal((await turns()).filter(turn=>JSON.stringify(turn).includes(query)).length,1);
     return;
    }
    const current=await invoke('search',{query:'synthetic ferry crossing',source:'chat',top_k:20});
    assert.equal(current.some(row=>row.chunk_id===saved.chunk_id),false);
    if(operation==='update') assert.deepEqual(current.map(row=>[row.chunk_id,row.text]),[[mutation.chunk_id,revised]]);
    else assert.deepEqual(current,[]);
    if(dueCallback)assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(dueCallback).state,'pending',
     'routine callback does not overtake the recovered foreground');
    const verifiedReply=current[0]?.text??'No current fictional ferry preference remains.';
    if(!withdrawnRecoveryId)await reply(verifiedReply,queued||interruptedRun?delivery.deliveryId:undefined);
    if(withdrawnRecoveryId){
     const freshStatus=async()=>f.ok(await f.api('GET',prefix+'/conversations/'+chatId+'/reply-streams/'+
      encodeURIComponent(delivery.communicationEventId)+'/'+agentId));
     const waitFresh=async (predicate,label)=>{
      try{return await until(async()=>{const snapshot=await freshStatus();return predicate(snapshot)&&snapshot;},label,8000);}
      catch(error){t.diagnostic(JSON.stringify({stage:label,status:await freshStatus()}));throw error;}
     };
     await native.replyFragment('start','');
     await waitFresh(s=>s.reply?.state==='open'&&s.reply.itemId,'fresh native item opened');
     const partial=verifiedReply.slice(0,24);
     await native.replyFragment('delta',partial);
     await waitFresh(s=>s.reply?.state==='streaming'&&s.reply.text===partial,'fresh native delta displayed');
     await native.replyFragment('complete',verifiedReply);
     const terminal=await waitFresh(s=>s.reply?.state==='completed','fresh automatic canonical publication');
     const recoverySnapshot=()=>{
      const db=store.sqlite;
      const queued=db.prepare(`SELECT kind,state,last_delivery_error,terminal_outcome,
       json_extract(payload_json,'$.requiredReplyRecovery.sourceRunId') source_run,
       json_extract(payload_json,'$.requiredReplyRecovery.sourceActivationId') source_activation
       FROM agent_activations WHERE id=?`).get(withdrawnRecoveryId);
      const hold=db.prepare("SELECT source_kind FROM activation_sources WHERE activation_id=? ORDER BY source_kind")
       .all(withdrawnRecoveryId).map(row=>row.source_kind);
      return {...queued,hold};
     };
     t.diagnostic(JSON.stringify({freshNativeState:terminal.reply.state,recovery:recoverySnapshot()}));
     const coordination=new CoordinationV3Store(store.sqlite);
     const acknowledged=store.sqlite.prepare(`SELECT i.run_id FROM prompt_injection_members m
      JOIN scheduler_prompt_injections i ON i.id=m.injection_id
      WHERE m.activation_id=? AND i.kind='turn' AND i.state='acknowledged'`);
     assert.equal(acknowledged.all(mutationSend.deliveryId).length,1,'the original input is never replayed');
     const fresh=acknowledged.all(delivery.deliveryId);
     assert.equal(fresh.length,1);
     const [freshObligation]=coordination.requiredReplyObligationsForRun(fresh[0].run_id);
     assert.equal(freshObligation.sourceActivationId,delivery.deliveryId);
     assert.equal(freshObligation.state,'satisfied');
     const freshMessages=(await f.detail(agentId,prefix)).messages.filter(m=>m.authorAgentId===agentId&&
      m.replyStream?.sourceId===delivery.communicationEventId&&m.replyStream.streamId===terminal.reply.streamId);
     assert.equal(freshMessages.length,1);
     assert.equal(freshMessages[0].text,verifiedReply);
     assert.equal(freshObligation.satisfiedCommunicationId,freshMessages[0].communicationEventId,
      'the native stream and exact reply obligation share one canonical receipt');
     assert.equal(recoverySnapshot().source_run,mutationRun);
     assert.equal(recoverySnapshot().source_activation,mutationSend.deliveryId);
     const recovery=await until(()=>acknowledged.all(withdrawnRecoveryId)[0],'original exact reply recovery input',8000);
     const recoveryInput=store.sqlite.prepare(`SELECT activation_ids_json FROM scheduler_prompt_injections
      WHERE run_id=? AND kind='turn' AND state='acknowledged'`).get(recovery.run_id);
     assert.deepEqual(JSON.parse(recoveryInput.activation_ids_json),[withdrawnRecoveryId]);
     const resumed=await until(async()=>(await turns())[nextTurn],'recovery native turn');
     assert.equal(sessionOf(resumed),sessionOf(recall),'reply recovery runs only in the verified fresh context');
     assert.ok(!JSON.stringify(resumed).includes(original));
     assert.ok(!JSON.stringify(resumed).includes(stale));
     const obligations=coordination.requiredReplyObligationsForRun(recovery.run_id);
     assert.equal(obligations.length,1);
     assert.equal(obligations[0].sourceActivationId,withdrawnRecoveryId);
     assert.deepEqual(obligations[0].replyAuthority,coordination.requiredReplyObligationsForRun(mutationRun)[0].replyAuthority);
     const recoveredReply='The requested change already succeeded. The current preference is the blue ferry.';
     await reply(recoveredReply,withdrawnRecoveryId);
     const detail=await f.detail(agentId,prefix);
     const recoveryMessages=detail.messages.filter(m=>m.authorAgentId===agentId&&m.text===recoveredReply);
     assert.equal(recoveryMessages.length,1);
     const [settledRecovery]=coordination.requiredReplyObligationsForRun(recovery.run_id);
     assert.equal(settledRecovery.state,'satisfied');
     assert.equal(settledRecovery.satisfiedCommunicationId,recoveryMessages[0].communicationEventId);
     assert.equal(coordination.requiredReplyObligationsForRun(mutationRun)[0].state,'superseded');
     assert.equal(detail.messages.filter(m=>m.authorAgentId===agentId&&m.text===stale).length,0);
     assert.equal(acknowledged.all(withdrawnRecoveryId).length,1);
     assert.equal(acknowledged.all(mutationSend.deliveryId).length,1);
     assert.equal(acknowledged.all(delivery.deliveryId).length,1);
     assert.equal(store.sqlite.prepare("SELECT count(*) n FROM memory_exposure_runs WHERE agent_id=? AND assistant_retirement_json IS NOT NULL")
      .get(agentId).n,1,'the original mutation was never repeated');
     t.diagnostic(JSON.stringify({freshAcknowledged:fresh.length,originalAcknowledged:1,originalReplyRecoveryAcknowledged:1}));
    }
    const privateHistory=store.getAgentPrivateContextSourcePage(agentId,{
     scope:'current_chat',conversationId:chatId,limit:20,includeAuthoredBroadcasts:true,
    });
    assert.equal(privateHistory.items.filter(row=>row.text===verifiedReply).length,1,'one canonical reply reports the verified current state');
    if(!queued&&!withdrawnRecoveryId)assert.equal((await turns()).length,nextTurn,'the retry key and restart do not duplicate a provider turn');
    assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM prompt_injection_members members
      JOIN scheduler_prompt_injections input ON input.id=members.injection_id
      WHERE members.activation_id=? AND input.kind='turn' AND input.state='acknowledged'`).get(delivery.deliveryId).n,1);
    if(queued){
     const subsequent=await until(async()=>(await turns())[nextTurn],'second queued input after startup recovery',20000);
     nextTurn++;
     assert.equal(sessionOf(subsequent),sessionOf(recall));
     assert.ok(JSON.stringify(subsequent).includes('Confirm the independent queued question after recovery.'));
     assert.ok(!JSON.stringify(subsequent).includes(original));
     await reply('I confirmed the second queued question.');
     assert.equal((await turns()).length,nextTurn);
     assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM prompt_injection_members members
       JOIN scheduler_prompt_injections input ON input.id=members.injection_id
       WHERE members.activation_id=? AND input.kind='turn' AND input.state='acknowledged'`).get(queued.deliveryId).n,1);
     if(dueCallback){
      const submitted=store.sqlite.prepare(`SELECT m.activation_id FROM prompt_injection_members m
       JOIN scheduler_prompt_injections i ON i.id=m.injection_id JOIN scheduler_runs r ON r.id=i.run_id
       WHERE m.activation_id IN (?,?,?) AND i.kind='turn' AND i.state='acknowledged'
       ORDER BY r.fencing_token`).all(delivery.deliveryId,queued.deliveryId,dueCallback);
      assert.deepEqual(submitted.slice(0,2).map(row=>row.activation_id),[delivery.deliveryId,queued.deliveryId]);
      t.diagnostic(JSON.stringify({acknowledged:submitted.map(row=>row.activation_id),callback:dueCallback}));
      return;
     }
     await send('Forget the updated fictional ferry preference.');
     const forgetTurn=await until(async()=>(await turns())[nextTurn],'forget in the recovered generation',20000);
     nextTurn++;
     assert.equal(sessionOf(forgetTurn),sessionOf(recall));
     assert.equal((await invoke('forget',{chunk_id:mutation.chunk_id,destination:'chat'})).deleted,true);
     await reply('I forgot the updated preference.');
     await send('Check for the forgotten preference and answer the unrelated question.');
     const afterForget=await until(async()=>(await turns())[nextTurn],'fresh ordinary input after forget',20000);
     nextTurn++;
     assert.notEqual(sessionOf(afterForget),sessionOf(forgetTurn));
     assert.ok(!JSON.stringify(afterForget).includes(revised));
     assert.equal((await invoke('get',{chunk_id:mutation.chunk_id,source:'chat'})).found,false);
     await reply('The preference is absent. The unrelated answer is four.');
     assert.equal((await turns()).length,nextTurn);
    }
    if(checkPassive){
     const newNote='A newly authored passive note after recovery.';
     const laterDelivery=await publishPassive(newNote);
     await f.reopen();
     await send('Confirm the new context is available.');
     const warm=await until(async()=>(await turns())[3],'fresh-generation warm turn after restart',20000);
     assert.equal(sessionOf(warm),sessionOf(recall));
     assert.ok(!JSON.stringify(warm).includes(original));
     assert.ok(JSON.stringify(warm).includes(newNote),'fresh passive deliveries remain eligible past the exact boundary');
     await reply('The new context is available.');
     assert.equal(passiveRecipient(laterDelivery)?.state,'delivered');
     f.ok(await f.api('PATCH',prefix+'/workspace/preferences',{globalInstructions:'Fixture later rollover guidance.'}));
     const later='Check the current ferry preference after rollover.';
     const next=await send(later);
     const handoff=await until(async()=>(await turns())[4],'new generation handoff',20000);
     assert.equal(sessionOf(handoff),sessionOf(recall));
     assert.ok(!JSON.stringify(handoff).includes(original));
     assert.ok(!JSON.stringify(handoff).includes(later));
     await native.sendAnswer('Verified current memory is available. No earlier task remains.',sessionOf(handoff));
     const replacement=await until(async()=>(await turns())[5],'later verified replacement',20000);
     assert.notEqual(sessionOf(replacement),sessionOf(handoff));
     assert.ok(!JSON.stringify(replacement).includes(original));
     await native.sendAnswer('Current instructions received.',sessionOf(replacement));
     const final=await until(async()=>(await turns())[6],'exact input after later rollover',20000);
     assert.ok(JSON.stringify(final).includes(later));
     assert.ok(!JSON.stringify(final).includes(original));
     await reply('The verified current preference is the blue ferry.');
     assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(next.deliveryId).n,1);
     assert.equal((await turns()).length,7);
     assert.deepEqual(passiveRecipient(earlierDelivery),{state:'pending',delivered_run_id:null},'excluded delivery remains unsubmitted through restart and rollover');
    }
   },{
    storeFactory:root=>store=new AgentStore(root),
    ...(origin?{agentBaseUrl:origin}:{}),
    nativeAdapterForEngine:async root=>(native=engine==='claude'?await inertClaudeHandoff(root,{expectedOrigin:origin}):
      await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
    localMemoryForRoot:async root=>({
     chromaUrl:await ownedChroma(),collectionPrefix:'assistant_continuity_'+randomUUID().replaceAll('-',''),
     modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true,
    }),
   });
  });
}

test('Assistant retains deliberate history across routine memory retirement', {timeout:120000}, async t => {
 let store,native;
 await withFixture(t,async f=>{
  const prefix='/api/branches/engine';
  const {agentId,chatId}=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  const projectId=store.getAgent(agentId).projectId;
  const archiveText='Ancient persimmon decision: use the covered route.';
  store.setImportedHistory(agentId,'Owned private fixture archive',[
   {role:'user',text:archiveText,createdAt:'2022-01-01T00:00:00.000Z'},
  ]);
  await until(()=>store.getImportedHistoryAvailability(agentId).status==='ready','private archive index ready');
  const marker='JOSH127-LIVE-MEMCHECK-18-DONE';
  const turns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  let index=0;
  const nextTurn=async()=>{
   const turn=await until(async()=>(await turns())[index],'next native Assistant turn',20000);
   index++;
   return {threadId:turn.params.threadId,turn};
  };
  const enqueue=async text=>f.ok(await f.api('POST',prefix+'/agents/'+agentId+'/messages',{text,idempotencyKey:randomUUID()}));
  const send=async text=>{
   const accepted=await enqueue(text);
   return {...await nextTurn(),accepted};
  };
  const call=async(threadId,name,args,keepTurnOpen=true,allowDenied=false)=>{
   const count=(await native.requests()).filter(row=>row.toolResponse).length;
   await native.sendTool(name,args,{threadId,keepTurnOpen});
   const response=await until(async()=>(await native.requests()).filter(row=>row.toolResponse)[count]?.toolResponse,'native tool receipt');
   if(!response.result.success && allowDenied)return undefined;
   assert.equal(response.result.success,true);
   return JSON.parse(response.result.contentItems[0].text);
  };
  const reply=async(turn,text)=>{
   await call(turn.threadId,'ponderosa_message',{text},false);
   await f.settled(agentId,undefined,prefix);
  };
  const memory=async(turn,operation,args)=>(await call(turn.threadId,'ponderosa_local_memory_'+operation,args)).structuredContent.result;
  const first=await send('Save the synthetic red ferry preference privately.');
  const other=await memory(first,'save',{text:'Current independent synthetic preference: use the east gate.',destination:'chat',visibility:'private'});
  const a=await memory(first,'save',{text:'Take the red ferry at noon from the bluff.',destination:'chat',visibility:'private'});
  assert.equal((await memory(first,'get',{source:'chat',chunk_id:a.chunk_id})).found,true);
  await reply(first,'Saved the requested preference.');
  const update=await send('Change my synthetic ferry preference.');
  const updated=await memory(update,'update',{chunk_id:a.chunk_id,destination:'chat',text:'Board the blue ferry at dinner from the downtown pier.'});
  assert.equal(updated.updated_from_chunk_id,a.chunk_id);
  await reply(update,'The preference was updated.');

  // Populate the canonical boundary without hundreds of native turns.
  const padCanonicalBoundary=untilOrdinal=>{
   for(let ordinal=store.communicationHistoryBoundary(projectId).canonicalOrdinal;ordinal<untilOrdinal;ordinal++){
   store.appendCommunicationEvent({schemaVersion:2,eventId:randomUUID(),projectId,conversationId:chatId,
    sender:{kind:'user',userId:'local-operator'},intent:'user_dm',audience:{kind:'user_agent',userId:'local-operator',agentId},
    text:'Independent bounded fixture record '+ordinal,createdAt:new Date().toISOString()});
   }
  };
  padCanonicalBoundary(391);
  const independent=await send('Record the result of a separate synthetic review.');
  assert.notEqual(independent.threadId,update.threadId);
  await reply(independent,marker);
  const current=()=>store.sqlite.prepare('SELECT communication_event_id,canonical_ordinal FROM compaction_history_messages WHERE project_id=? AND text=?').get(projectId,marker);
  const target=current();
  const before=store.assistantMemoryHistoryFloor(agentId,projectId);
  assert.equal(target.canonical_ordinal,393);
  assert.ok(before>0&&target.canonical_ordinal>before);
  const authority={agentId,currentConversationId:chatId,excludedCommunicationEventIds:new Set()};
  const search=()=>store.searchCompactionHistory({...authority,query:marker}).response.hits
   .some(hit=>hit.communicationEventId===target.communication_event_id);
  const read=()=>store.readCompactionHistory({...authority,communicationEventId:target.communication_event_id,before:0,after:0}).response;
  assert.equal(search(),true);
  assert.equal(read().messages[0].text,marker);

  const mapleFact='The maple reading room opens at four.';
  const save=await send('Privately save this synthetic preference. '+mapleFact);
  assert.equal((await memory(save,'get',{source:'chat',chunk_id:updated.chunk_id})).found,true);
  assert.equal((await memory(save,'get',{source:'chat',chunk_id:other.chunk_id})).text,'Current independent synthetic preference: use the east gate.');
  const b=await memory(save,'save',{text:mapleFact,destination:'chat',visibility:'private'});
  assert.notEqual(a.chunk_id,b.chunk_id);
  assert.equal((await memory(save,'get',{source:'chat',chunk_id:b.chunk_id})).found,true);
  const exposedReply='The reading room with maple trim starts service at 4 p.m.';
  await reply(save,exposedReply);
  const derivedEventId=store.sqlite.prepare(
   'SELECT communication_event_id FROM compaction_history_messages WHERE project_id=? AND text=?',
  ).get(projectId,exposedReply).communication_event_id;
  const forget=await send('Forget the separate maple-library preference.');
  assert.equal((await memory(forget,'forget',{destination:'chat',chunk_id:b.chunk_id})).deleted,true);
  await reply(forget,'The maple-library preference was forgotten.');
  padCanonicalBoundary(404);
  const fresh=await send('Continue with an unrelated question.');
  assert.notEqual(fresh.threadId,forget.threadId);
  const after=store.assistantMemoryHistoryFloor(agentId,projectId);
  assert.deepEqual({before,after},{before:392,after:405});
  assert.deepEqual(current(),target);
  const inspect=async(turn,currentFerry,currentFerryText)=>{
   const packet=JSON.stringify(turn.turn.params.input);
   assert.equal(packet.includes(mapleFact),false);
   assert.equal(packet.includes(exposedReply),false);
   assert.equal(packet.includes(marker),false);
   assert.equal(packet.includes(archiveText),false);
   assert.equal((await memory(turn,'get',{source:'chat',chunk_id:b.chunk_id})).found,false);
   assert.equal((await memory(turn,'get',{source:'chat',chunk_id:currentFerry})).text,currentFerryText);
   assert.equal((await memory(turn,'get',{source:'chat',chunk_id:other.chunk_id})).text,'Current independent synthetic preference: use the east gate.');
   const recall=await memory(turn,'search',{source:'chat',query:'Current ferry preference',top_k:5});
   const activeMemory=JSON.stringify(recall);
   assert.equal(activeMemory.includes(currentFerryText),true);
   assert.equal(activeMemory.includes('Take the red ferry at noon from the bluff.'),false);
   assert.equal(activeMemory.includes(mapleFact),false);
   const history=(args)=>call(turn.threadId,'ponderosa_history',args,true,true);
   const found=await history({action:'search',query:marker});
   const exact=await history({action:'read',communicationEventId:target.communication_event_id,before:0,after:0});
   const prior=await history({action:'read',communicationEventId:derivedEventId,before:0,after:0});
   const imported=await history({source:'imported',action:'search',query:'Ancient persimmon decision'});
   const archived=imported?.hits[0] && await history({source:'imported',action:'read',reference:imported.hits[0].reference,before:0,after:0});
   return {
    search:found?.hits.some(hit=>hit.communicationEventId===target.communication_event_id)===true,
    exact:exact?.messages[0].text===marker,
    historicalPreference:prior?.messages[0].text===exposedReply,
    privateArchive:archived?.messages[0].text===archiveText,
   };
  };
  const refreshed=await inspect(fresh,updated.chunk_id,'Board the blue ferry at dinner from the downtown pier.');
  await reply(fresh,'The separate question is complete.');
  const reviseAgain=await send('Update my synthetic ferry preference once more.');
  const latestText='Board the green ferry in the morning from the north pier.';
  const revised=await memory(reviseAgain,'update',{chunk_id:updated.chunk_id,destination:'chat',text:latestText});
  assert.equal(revised.updated_from_chunk_id,updated.chunk_id);
  await reply(reviseAgain,'The ferry preference was updated again.');
  padCanonicalBoundary(409);
  await f.reopen();
  const restarted=await send('Check the current route and review its historical evidence.');
  assert.notEqual(restarted.threadId,reviseAgain.threadId);
  const thirdCutoff=store.assistantMemoryHistoryFloor(agentId,projectId);
  assert.equal(thirdCutoff,410);
  const reopened=await inspect(restarted,revised.chunk_id,latestText);
  const importedBeforeReplacement=await call(restarted.threadId,'ponderosa_history',
   {source:'imported',action:'search',query:'Ancient persimmon decision'},true,true);
  if(importedBeforeReplacement?.hits.length){
   store.setImportedHistory(agentId,'New private fixture archive',[
    {role:'user',text:'New archive is not granted to the existing Run.',createdAt:'2023-01-01T00:00:00.000Z'},
   ]);
   assert.equal(await call(restarted.threadId,'ponderosa_history',
    {source:'imported',action:'read',reference:importedBeforeReplacement.hits[0].reference},true,true),undefined);
  }
  await reply(restarted,'The current route uses the east gate.');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(restarted.accepted.deliveryId).n,1);
  assert.equal(store.getAgent(agentId).conversationId,chatId);
  t.diagnostic(JSON.stringify({before,ordinal:target.canonical_ordinal,after,thirdCutoff,refreshed,reopened}));
  const expected={search:true,exact:true,historicalPreference:true,privateArchive:true};
  assert.deepEqual({refreshed,reopened},{refreshed:expected,reopened:expected});
 },{storeFactory:root=>store=new AgentStore(root),
  nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,holdHistoryCompletion:true,uniqueThreads:true})).adapter,
  localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'history_retirement_'+randomUUID().replaceAll('-',''),
   modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'history-memory-policy'),provision:true})});
});
