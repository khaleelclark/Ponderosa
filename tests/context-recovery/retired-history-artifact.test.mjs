import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';
import { ownedChroma } from '../memory/portability-fixture.mjs';

test('Assistant memory refresh keeps pinned generated files without supplying unproven history', {timeout:90000}, async t=>{
 let store,native;
 await withFixture(t,async f=>{
  const prefix='/api/branches/engine';
  const {agentId,chatId}=f.ok(await f.api('POST',prefix+'/branches/assistant',{initialize:true})).app;
  const {projectId}=store.getAgent(agentId);
  let index=0;
  const send=async text=>{
   const saved=f.ok(await f.api('POST',prefix+'/agents/'+agentId+'/messages',{text,idempotencyKey:randomUUID()}));
   const turn=await until(async()=>(await native.requests()).filter(row=>row.method==='turn/start')[index],'native Assistant turn',20000);
   index++;
   return {turn,saved,threadId:turn.params.threadId};
  };
  const tool=async (turn,name,args,keepTurnOpen=true)=>{
   const seen=(await native.requests()).filter(row=>row.toolResponse).length;
   await native.sendTool(name,args,{threadId:turn.threadId,keepTurnOpen});
   const receipt=await until(async()=>(await native.requests()).filter(row=>row.toolResponse)[seen]?.toolResponse,'native tool receipt');
   assert.equal(receipt.result.success,true,JSON.stringify(receipt.result.contentItems));
   return JSON.parse(receipt.result.contentItems[0].text);
  };
  const reply=async(turn,text)=>{
   await tool(turn,'ponderosa_message',{text},false);
   await f.settled(agentId,undefined,prefix);
  };
  const first=await send('Privately save the synthetic archive preference and prepare its test note.');
  const note='The synthetic archive password hint is the cobalt lantern.';
  const saved=(await tool(first,'ponderosa_local_memory_save',{text:note,destination:'chat',visibility:'private'})).structuredContent.result;
  assert.equal((await tool(first,'ponderosa_local_memory_get',{chunk_id:saved.chunk_id,source:'chat'})).structuredContent.result.found,true);
  const cwd=(await native.requests()).find(row=>row.method==='thread/start')?.params.cwd;
  assert.ok(cwd?.startsWith(f.root+path.sep),'native launch uses the disposable fixture folder');
  const filename='synthetic-retired-memory-note.txt';
  await writeFile(path.join(cwd,filename),note);
  const artifact=(await tool(first,'ponderosa_import_file',{path:filename})).artifact;
  assert.ok(artifact?.id);
  await reply(first,'The synthetic note is available.');
  f.ok(await f.api('PATCH',prefix+'/projects/'+projectId+'/artifacts/'+artifact.id,{pinned:true}));
  assert.equal(store.getProjectContextArtifacts(projectId,100,chatId).some(item=>item.id===artifact.id),true);

  const forget=await send('Forget the synthetic archive preference.');
  const hasNote=turn=>JSON.stringify(turn.params.input).includes(filename)||JSON.stringify(turn.params.input).includes(artifact.id);
  assert.equal(hasNote(forget.turn),true,'pinning supplies ordinary context before withdrawal');
  const deleted=(await tool(forget,'ponderosa_local_memory_forget',{chunk_id:saved.chunk_id,destination:'chat'})).structuredContent.result;
  assert.equal(deleted.deleted,true);
  await reply(forget,'The synthetic preference was forgotten.');
  const fresh=await send('Answer the separate test question.');
  assert.notEqual(fresh.threadId,forget.threadId);
  assert.ok(store.assistantMemoryHistoryFloor(agentId,projectId)>0);
  await reply(fresh,'The unrelated test question is complete.');
  assert.equal(store.getProjectArtifact(projectId,artifact.id)?.pinned,true);
  const download=artifact.downloadUrl.startsWith(prefix+'/')?artifact.downloadUrl:
   artifact.downloadUrl.replace(/^\/api\//,prefix+'/');
  assert.equal((await f.api('GET',download)).body,note);
  assert.equal(hasNote(fresh.turn),false,'the new provider packet carries no automatic reference to the historical note');
  await f.reopen();
  const afterRestart=await send('Check a separate test result after restart.');
  assert.equal(hasNote(afterRestart.turn),false);
  await reply(afterRestart,'The separate test result is available.');
 },{storeFactory:root=>store=new AgentStore(root),
  nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,uniqueThreads:true})).adapter,
  localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'retired_artifact_'+randomUUID().replaceAll('-',''),
   modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});
