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
  const nextTurn=async()=> {
   const turn=await until(async()=>(await native.requests()).filter(row=>row.method==='turn/start')[index],'native fixture turn',20000);
   index++;
   return turn;
  };
  const send=async text=>{
   const saved=f.ok(await f.api('POST',prefix+'/agents/'+agentId+'/messages',{text,idempotencyKey:randomUUID()}));
   const turn=await nextTurn();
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
   const sent=await tool(turn,'ponderosa_message',{text},false);
   await f.settled(agentId,undefined,prefix);
   return sent;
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
  const earlierText='The original synthetic note is available.';
  const earlier=await reply(first,earlierText);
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

  const link='ponderosa://artifact/'+artifact.id;
  const providerPacket=turn=>JSON.stringify(turn.params.input);
  const resolvesNote=turn=>providerPacket(turn).includes(artifact.sha256);
  const peer=f.ok(await f.api('POST',prefix+'/projects/'+projectId+'/agents',{
   title:'Artifact-reference peer',engine:'codex',conversationId:chatId,idempotencyKey:randomUUID(),
  }));
  f.ok(await f.api('POST',prefix+'/agents/'+peer.id+'/messages',{
   text:'Queue the fixture note identifier to the Assistant.',idempotencyKey:randomUUID(),
  }));
  const peerTurn=await nextTurn();
  const peerInput={threadId:peerTurn.params.threadId};
  const queued=await tool(peerInput,'ponderosa_message',{
   delivery:'next_run',recipientAgentIds:[agentId],text:'New passive note with an old link: '+link,
   idempotencyKey:randomUUID(),
  });
  await tool(peerInput,'ponderosa_message',{text:'The fixture note has been queued.'},false);
  await f.settled(peer.id,undefined,prefix);
  const passive=await send('Check the new passive note without opening any files.');
  assert.equal(providerPacket(passive.turn).includes(link),true,'the current passive text still arrives');
  const historicalText='The passive note was received. Its reference was '+link;
  const historical=await reply(passive,historicalText);
  assert.ok(historical.eventId,'the Assistant reply has a canonical identity');
  assert.equal(store.sqlite.prepare('SELECT state FROM communication_v4_next_run_recipients WHERE delivery_id=? AND agent_id=?')
   .get(queued.deliveryId,agentId)?.state,'delivered');

  const deliberate=await send('Open this exact test file for me: '+link);
  assert.equal(resolvesNote(deliberate.turn),true,'the operator’s current explicit reference still resolves');
  await reply(deliberate,'The requested test file is available.');

  // Keep the linked reply outside the actual bounded successor tail.
  for(let index=0;index<45;index++){
   const event={schemaVersion:2,eventId:randomUUID(),projectId,conversationId:chatId,
    sender:{kind:'user',userId:'local-operator'},intent:'user_dm',
    audience:{kind:'user_agent',userId:'local-operator',agentId},
    text:'Newer bounded item '+index+' '+('Controlled later evidence. '.repeat(150)),
    createdAt:new Date().toISOString()};
   store.appendCommunicationEvent(event);
   store.appendEvent(agentId,{type:'communication_projection',communicationEventId:event.eventId,text:event.text,role:'user'});
  }
  await f.reopen();
  f.ok(await f.api('PATCH',prefix+'/workspace/preferences',{
   contextRolloverTokens:150000,globalInstructions:'Fixture guidance for a verified rollover.',
  }));
  const followup='Check the previously recorded passive note.';
  f.ok(await f.api('POST',prefix+'/agents/'+agentId+'/messages',{text:followup,idempotencyKey:randomUUID()}));
  const handoff=await nextTurn();
  assert.equal(handoff.params.threadId,deliberate.threadId);
  assert.equal(providerPacket(handoff).includes(followup),false);
  await native.sendAnswer('No earlier task remains. The current context is ready.',handoff.params.threadId);
  const replacement=await nextTurn();
  assert.notEqual(replacement.params.threadId,handoff.params.threadId);
  const replacementContainsFile=resolvesNote(replacement);
  await native.sendAnswer('Updated context received.',replacement.params.threadId);
  const afterRollover=await nextTurn();
  const current={turn:afterRollover,threadId:afterRollover.params.threadId};
  assert.equal(current.threadId,replacement.params.threadId);
  assert.equal(providerPacket(afterRollover).includes(followup),true);
  const found=await tool(current,'ponderosa_history',{action:'search',query:'The passive note was received'});
  assert.equal(found.hits.some(hit=>hit.communicationEventId===historical.eventId),true);
  const exact=await tool(current,'ponderosa_history',{action:'read',communicationEventId:historical.eventId,before:0,after:0});
  assert.equal(exact.messages[0].text,historicalText);
  const old=await tool(current,'ponderosa_history',{action:'search',query:earlierText});
  const earlierHit=old.hits.find(item=>item.communicationEventId===earlier.eventId);
  const older=earlierHit && await tool(current,'ponderosa_history',{
   action:'read',communicationEventId:earlier.eventId,before:0,after:0,
  });
  const file=exact.messages[0].referencedFiles.find(item=>item.artifactId===artifact.id);
  await reply(current,'The historical note was verified.');
  assert.deepEqual({
   passivePath:resolvesNote(passive.turn),replacementPath:replacementContainsFile,
   historicalPath:Boolean(file?.localPath),earlierText:older?.messages[0].text,
  },{passivePath:false,replacementPath:false,historicalPath:true,earlierText},'only deliberate exact history can reopen the file');
  assert.equal(file.sha256,artifact.sha256);
 },{storeFactory:root=>store=new AgentStore(root),
  nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,holdMemoryCompletion:true,holdHistoryCompletion:true,uniqueThreads:true})).adapter,
  localMemoryForRoot:async root=>({chromaUrl:await ownedChroma(),collectionPrefix:'retired_artifact_'+randomUUID().replaceAll('-',''),
   modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true})});
});
