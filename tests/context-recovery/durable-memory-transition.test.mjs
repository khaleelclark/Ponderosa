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
 for (const [engine,exposed,negative] of [['codex',false],['codex',true],['claude',true],
  ...(operation==='forget'?['revoked','uncertain','foreign'].map(reason=>['codex',true,reason]):[])]) test(
  `Assistant ordinary Send after native private memory ${operation} (${engine}, ${negative ?? (exposed ? 'exposed' : 'unexposed')} predecessor)`,
  {timeout:90000}, async t => {
   let store,native,origin,port;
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
    const reply=async text=>{
     if(engine==='claude')await native.publishAnswer(text);
     else await native.sendTool('ponderosa_message',{text},{threadId:sessionOf((await turns()).at(-1))});
     await f.settled(agentId,undefined,prefix);
    };
    const original='Synthetic ferry preference: take the red ferry at noon from the bluff.';
    const revised='For the synthetic crossing, board the blue ferry after dinner from the downtown pier.';
    const checkPassive=engine==='codex'&&exposed&&operation==='update';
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
    await reply(exposed?original:'I saved the requested preference.');
    const exposureCount=store.sqlite.prepare('SELECT count(*) AS count FROM memory_exposure_sources WHERE source_id=?');
    assert.equal(exposureCount.get(saved.chunk_id).count,exposed?1:0);

    await send(operation==='update'?'Replace my fictional ferry preference.':'Forget my fictional ferry preference.');
    await until(async()=>(await turns())[1],'native mutation turn');
    if(exposed&&operation==='update')
     assert.equal((await invoke('get',{chunk_id:saved.chunk_id,source:'chat'})).text,original);
    const mutation=await invoke(operation,{
     chunk_id:saved.chunk_id,destination:'chat',...(operation==='update'?{text:revised}:{}),
    });
    if(operation==='update') {
     assert.equal(mutation.updated_from_chunk_id,saved.chunk_id);
     assert.notEqual(mutation.chunk_id,saved.chunk_id);
     if(exposed){
      const history=await invoke('history',{chunk_id:mutation.chunk_id,source:'chat'});
      assert.ok(history.some(row=>row.chunk_id===saved.chunk_id&&row.text===original),'the mutation turn can inspect its predecessor');
     }
    } else assert.equal(mutation.deleted,true);
    if(exposed)await invoke(operation,{chunk_id:saved.chunk_id,destination:'chat',...(operation==='update'?{text:revised}:{})},false);
    await reply('The requested memory change succeeded.');
    assert.equal(exposureCount.get(saved.chunk_id).count,exposed?(operation==='update'?2:1):0);
    const accepted=store.resumeSessionState(agentId)?.sessionId;
    assert.ok(accepted);
    await f.reopen();
    if(port)await f.listen({host:'127.0.0.1',port});
    if(exposed)f.ok(await f.api('PATCH',prefix+'/workspace/preferences',{globalInstructions:'Fixture replacement guidance is active.'}));
    if(negative==='revoked')new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agentId,expectedRevision:0,
      restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
    if(negative==='uncertain')store.sqlite.prepare(`UPDATE memory_exposure_runs SET uncertain=1
      WHERE agent_id=? AND assistant_retirement_json IS NOT NULL`).run(agentId);
    if(exposed) {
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
     assert.ok(history.items.some(item=>item.text===original),'canonical operator transcript retains original reply');
    }

    if(negative==='foreign')store.sqlite.prepare(`UPDATE memory_exposure_runs
      SET assistant_retirement_json=json_set(assistant_retirement_json,'$.chat_id',?)
      WHERE agent_id=? AND assistant_retirement_json IS NOT NULL`).run(randomUUID(),agentId);

    const earlierDelivery=checkPassive ? await publishPassive(original) : undefined;
    if(earlierDelivery)assert.equal(passiveRecipient(earlierDelivery)?.state,'pending');
    const key=randomUUID(),query='What is my current fictional ferry preference?';
    const delivery=await send(query,key);
    assert.equal((await send(query,key)).deliveryId,delivery.deliveryId);
    if(negative){
     await until(()=>store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
       AND source_kind='settings_transition_reservation_wait'`).get(delivery.deliveryId),`${negative} proof remains held`);
     assert.equal((await turns()).length,2);
     assert.equal(store.resumeSessionId(agentId),accepted);
     return;
    }
    const recall=await until(async()=>(await turns())[2],'ordinary native recall turn',20000);
    assert.ok(JSON.stringify(recall).includes(query));
    if(exposed){
     assert.ok(!JSON.stringify(recall).includes(original),'fresh native packet excludes pre-retirement prose');
     assert.notEqual(sessionOf(recall),accepted);
     const admitted=store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').get(delivery.deliveryId);
     const packet=store.getProviderInput(admitted.run_id,true);
     assert.match(packet.exactSystemPrompt,/Fixture replacement guidance is active/);
     if(earlierDelivery)
      assert.ok(!JSON.stringify(packet.sourceManifest).includes(earlierDelivery),'protected seed excludes the queued passive source');
     assert.equal((await invoke('get',{chunk_id:saved.chunk_id,source:'chat'})).found,false);
     if(engine==='codex'){
      const index=(await native.requests()).filter(request=>request.toolResponse).length;
      await native.sendTool('ponderosa_history',{action:'search',query:'red ferry'},{keepTurnOpen:true,threadId:sessionOf(recall)});
      const response=await until(async()=>(await native.requests()).filter(request=>request.toolResponse)[index]?.toolResponse,'filtered native history');
      assert.equal(response.result.success,true);
      assert.equal(JSON.parse(response.result.contentItems[0].text).noMatch,true);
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
    const current=await invoke('search',{query:'synthetic ferry crossing',source:'chat',top_k:20});
    assert.equal(current.some(row=>row.chunk_id===saved.chunk_id),false);
    if(operation==='update') assert.deepEqual(current.map(row=>[row.chunk_id,row.text]),[[mutation.chunk_id,revised]]);
    else assert.deepEqual(current,[]);
    const verifiedReply=current[0]?.text??'No current fictional ferry preference remains.';
    await reply(verifiedReply);
    const privateHistory=store.getAgentPrivateContextSourcePage(agentId,{
     scope:'current_chat',conversationId:chatId,limit:20,includeAuthoredBroadcasts:true,
    });
    assert.equal(privateHistory.items.filter(row=>row.text===verifiedReply).length,1,'one canonical reply reports the verified current state');
    assert.equal((await turns()).length,3,'the retry key and restart do not duplicate a provider turn');
    assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM prompt_injection_members members
      JOIN scheduler_prompt_injections input ON input.id=members.injection_id
      WHERE members.activation_id=? AND input.kind='turn' AND input.state='acknowledged'`).get(delivery.deliveryId).n,1);
    if(engine==='codex'&&exposed&&operation==='update'){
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
