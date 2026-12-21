import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';

const baseline=process.env.PONDEROSA_DM_RECOVERY_BASELINE_ROOT;
const from=relative=>import(baseline?pathToFileURL(path.join(baseline,relative)):new URL('../../'+relative,import.meta.url));
if(baseline)await from('tests/shared/workspace-resolution.mjs');
const {AgentStore,CoordinationV3Store,CapabilityPolicyStore,retainedDirectMessageHistory}=await from('packages/agents/dist/index.js');
const {CAPABILITY_IDS,PONDEROSA_BROWSER_TOOLS}=await from('packages/core/dist/index.js');
const {withFixture,until}=await from('tests/shared/fixture.mjs');
const {inertCodex}=await from('tests/shared/inert-codex.mjs');

const hash=text=>createHash('sha256').update(text).digest('hex');
const previousDescription="Open a temporary browser by default unless this Run has an operator-granted chat browser. Temporary local edits vanish at Run end/failure; for multi-Run editing ask for the persistent operator browser and save/publish before ending work. browser:saved selects the signed-in saved browser only with prior Agent authorization; it persists until revoked and is not replaced. Close the active temporary/chat browser before switching. Open saved without a URL, inspect tabs, then navigate/open a tab deliberately. Only http(s) URLs; returns a bounded semantic snapshot.";

const documentCases=['document-three','document-two','document-revoked','document-packet-mismatch','document-owner-mismatch',
 'document-path-mismatch','document-changed-after-handoff','document-revoked-after-handoff'];
for(const shape of baseline?['legacy','legacy-steer']:['legacy','legacy-steer','evidenced','unchanged','missing-input','changed-input','changed-evidenced','uncertain','revoked','approval-revoked-after-handoff','cross-chat','edited',...documentCases])
test(`Branches direct messages: ${shape} browser-tool transition`,{timeout:80000},async t=>{
 let store,native;
 const document=shape.startsWith('document');
 const documentRevokedAfter=shape==='document-revoked-after-handoff';
 const documentRecovery=['document-two','document-three','document-changed-after-handoff'].includes(shape)||documentRevokedAfter;
 const legacy=shape.startsWith('legacy')||document;
 const revokeAfter=shape==='approval-revoked-after-handoff';
 const browser=PONDEROSA_BROWSER_TOOLS.find(tool=>tool.name==='ponderosa_browser_open');
 const current={description:browser.description,values:[...browser.inputSchema.properties.browser.enum]};
 const old=()=>{browser.description=previousDescription;browser.inputSchema.properties.browser.enum=['temporary','saved'];};
 const modern=()=>{browser.description=current.description;browser.inputSchema.properties.browser.enum=current.values;};
 old();
 try { await withFixture(t,async f=>{
  const base='/api/branches/engine';
  const owner=f.ok(await f.api('POST','/api/branches',{name:'Disposable Radar application',idempotencyKey:randomUUID()}));
  const chat=f.ok(await f.api('POST',`/api/branches/${owner.id}/chats`,{label:'Disposable application conversation',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
  const agent=f.ok(await f.api('POST',`${base}/projects/${chat.projectId}/agents`,{title:'Application reviewer',engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID()}));
  const stateful=!baseline&&(legacy&&!document||documentRecovery||shape==='evidenced'||revokeAfter);
  let savedDraft,savedAttachment,approvalBefore;
  const draftUrl=`${base}/conversations/${chat.id}/draft`;
  const approvalUrl=`${base}/workspace/capabilities/tool-approvals`;
  if(stateful){
   const draftOwner='fixture-application';
   const attachment=savedAttachment=f.ok(await f.api('POST',`${base}/conversations/${chat.id}/draft-attachments`,Buffer.from('Disposable answer attachment.'),{
    'content-type':'application/octet-stream','x-ponderosa-filename':'answer.txt','x-ponderosa-media-type':'text/plain','x-ponderosa-draft-owner':draftOwner,
   }));
   const before=f.ok(await f.api('GET',draftUrl+'?ownerId='+draftOwner));
   savedDraft=f.ok(await f.api('PUT',draftUrl,{ownerId:draftOwner,clientId:'fixture-tab',
    expectedRevision:before.revision,text:'Revision 7. Saved application answer: available in March.',
    attachmentIds:[attachment.id]}));
   f.ok(await f.api('PUT',approvalUrl,{server:'fixture',tool:'search',allow:true}));
   approvalBefore=f.ok(await f.api('GET',approvalUrl));
  }
  const send=async text=>{
   const response=f.ok(await f.api('POST',`${base}/conversations/${chat.id}/direct-messages`,{
    recipients:[{agentId:agent.id}],text,activeRunDelivery:shape==='legacy-steer'?'steer':'queue',idempotencyKey:randomUUID(),
   }));
   const activationId=response.recipients[0].deliveryId;
   assert.ok(activationId);
   return {text,activationId,eventId:response.messageId};
  };
  const providerTurns=async()=>(await native.requests()).filter(row=>row.method==='turn/start');
  const turn=number=>until(async()=>(await providerTurns())[number-1],`provider turn ${number}`,15000);
  const applicationPacket= '# Application packet · revision 7\n\n' +
    'Read the saved application answers and report the current status only.\n\n' +
    'Review only. Do not submit or write to Tracker.\n'.repeat(380) + '\nSaved answer: available in March.';
  const original=await send(document?applicationPacket:'Read the saved application answers and report the current status only.');
  const originalTurn=await turn(1);
  await native.sendAnswer('The employer submission has not been made.');
  await f.settled(agent.id,[],base);
  const source=store.providerCommandContextBoundary(agent.id);
  assert.ok(source);
  const readPacket=()=>store.sqlite.prepare('SELECT * FROM provider_inputs WHERE execution_id=?').get(source.executionId);
  const stored=readPacket(),manifest=JSON.parse(stored.source_manifest_json);
  const event=store.getCommunicationEvent(chat.projectId,original.eventId);
  const inputDocument=manifest.inputFiles?.find(file=>file.id===event.document?.artifactId);
  if(document){
   assert.ok(event.document&&inputDocument);
   assert.match(stored.provider_prompt,/Current input files \(host-selected metadata/);
   assert.match(stored.provider_prompt,/Referenced files \(server-validated/);
   assert.equal(readFileSync(inputDocument.original.localPath,'utf8'),applicationPacket);
   assert.equal(inputDocument.original.sha256,hash(applicationPacket));
   assert.equal(inputDocument.source.id,original.eventId);
  }
  const tool=manifest.normalRuntimeContract.dynamicTools.find(item=>item.name===browser.name);
  assert.deepEqual(tool.inputSchema.properties.browser.enum,['temporary','saved']);
  const entry=manifest.sources.find(item=>item.kind==='communication'&&item.ref===original.eventId);
  assert.ok(entry&&entry.delivery==='submitted');
  if(!baseline&&!document){
   assert.equal(entry.hash,hash(original.text));
   assert.ok(manifest.historyContext.fullyIncludedCommunicationEventIds.includes(original.eventId));
   assert.equal(retainedDirectMessageHistory(store,store.getAgent(agent.id),source.executionId,source.providerSessionId).code,'manifest_verified');
  }
  if(!revokeAfter&&!['evidenced','unchanged','changed-evidenced'].includes(shape)){
   delete entry.hash;
   manifest.historyContext.fullyIncludedCommunicationEventIds=manifest.historyContext.fullyIncludedCommunicationEventIds.filter(id=>id!==original.eventId);
   store.sqlite.prepare('UPDATE provider_inputs SET source_manifest_json=? WHERE execution_id=?').run(JSON.stringify(manifest),source.executionId);
  }
  const retainedPacket=readPacket();
  if(stateful&&legacy&&!document){
   const proof=retainedDirectMessageHistory(store,store.getAgent(agent.id),source.executionId,source.providerSessionId);
   const injection=store.sqlite.prepare("SELECT exact_prompt,prompt_hash FROM scheduler_prompt_injections WHERE run_id=?").get(source.executionId);
   assert.equal(proof.code,'legacy_recovered',JSON.stringify({proof,packetEnd:stored.provider_prompt.slice(-220),
     injectionEnd:injection?.exact_prompt?.slice(-1500)}));
  }
  if(shape==='missing-input')store.sqlite.prepare('DELETE FROM provider_inputs WHERE execution_id=?').run(source.executionId);
  if(shape==='changed-input'||shape==='changed-evidenced'){
   const changed=stored.provider_prompt.replace(original.text,'Unrelated content at the current-request boundary.');
   store.sqlite.prepare('UPDATE provider_inputs SET provider_prompt=?,prompt_hash=? WHERE execution_id=?').run(changed,hash(changed),source.executionId);
  }
  if(shape==='uncertain')store.sqlite.prepare("UPDATE scheduler_prompt_injections SET state='outcome_unknown' WHERE run_id=?").run(source.executionId);
  if(shape==='revoked'||shape==='document-revoked')new CapabilityPolicyStore(store.sqlite).put({
   scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserInteract],
  });
  if(shape==='document-packet-mismatch'){
   const changed=stored.provider_prompt.replace(inputDocument.original.sha256,'a'.repeat(64));
   assert.notEqual(changed,stored.provider_prompt);
   store.sqlite.prepare('UPDATE provider_inputs SET provider_prompt=?,prompt_hash=? WHERE execution_id=?')
    .run(changed,hash(changed),source.executionId);
  }
  if(shape==='document-owner-mismatch')store.sqlite.prepare('UPDATE runtime_artifacts SET owner_id=? WHERE id=?')
   .run(randomUUID(),inputDocument.id);
  if(shape==='document-path-mismatch'){
   const from=inputDocument.original.localPath,to=from.replace(chat.projectId,randomUUID());
   assert.notEqual(from,to);
   const changed=stored.provider_prompt.replaceAll(JSON.stringify(from),JSON.stringify(to));
   assert.notEqual(changed,stored.provider_prompt);
   inputDocument.original.localPath=to;
   store.sqlite.prepare('UPDATE provider_inputs SET provider_prompt=?,prompt_hash=?,source_manifest_json=? WHERE execution_id=?')
    .run(changed,hash(changed),JSON.stringify(manifest),source.executionId);
  }
  if(shape==='cross-chat')store.sqlite.prepare(`UPDATE agent_activations
    SET payload_json=json_set(payload_json,'$.communication.conversationId','foreign-chat') WHERE id=?`).run(original.activationId);
  if(shape==='edited'){
   store.appendCommunicationRevision({schemaVersion:1,kind:'edit',eventId:randomUUID(),idempotencyKey:randomUUID(),
    projectId:chat.projectId,conversationId:chat.id,targetEventId:original.eventId,
    sender:{kind:'user',userId:'local-operator'},text:'Revised original instruction',createdAt:new Date().toISOString()});
  }
  if(shape!=='unchanged')modern();
  const exerciseNotice=stateful&&(shape==='legacy'||documentRecovery);
  if(exerciseNotice){
   const temporarilyUnverified=stored.provider_prompt.replace(event.text,'The current request frame was changed.');
   store.sqlite.prepare('UPDATE provider_inputs SET provider_prompt=?,prompt_hash=? WHERE execution_id=?')
    .run(temporarilyUnverified,hash(temporarilyUnverified),source.executionId);
  }

  // Populate both original queue rows before admission selects either one.
  const peek=CoordinationV3Store.prototype.peekNextRunnable;
  let saved;
  CoordinationV3Store.prototype.peekNextRunnable=()=>undefined;
  try{
   saved=[await send('What is the original draft answer?'),await send('Has the application been sent?')];
   if(shape==='document-three')saved.push(await send('What is the next review step?'));
   if(stateful&&!exerciseNotice){
    const authority=new CoordinationV3Store(store.sqlite);
    for(const item of saved) assert.ok(authority.holdSettingsTransitionReservation({
     projectId:chat.projectId,agentId:agent.id,activationId:item.activationId,fingerprint:'a'.repeat(64),
    }));
   }
  }finally{CoordinationV3Store.prototype.peekNextRunnable=peek;}
  const admissions=id=>store.sqlite.prepare(`SELECT run_id FROM scheduler_prompt_injections i, json_each(i.activation_ids_json) a
    WHERE a.value=? AND i.kind='turn' AND i.submitted_at IS NOT NULL ORDER BY i.submitted_at`).all(id);
  const queueRows=()=>saved.map(({activationId})=>store.sqlite.prepare('SELECT * FROM agent_activations WHERE id=?').get(activationId));
  const receipts=()=>f.api('POST',`${base}/conversations/${chat.id}/message-delivery-receipts`,
   {communicationEventIds:[],activationIds:saved.map(item=>item.activationId)});
  if(baseline||(!stateful&&shape!=='unchanged')){
   await until(()=>store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE source_kind='settings_transition_reservation_wait'
      AND activation_id=?`).get(saved[0].activationId),'original question remains held',12000);
   assert.equal((await providerTurns()).length,1);
   for(const item of saved)assert.deepEqual(admissions(item.activationId),[]);
   if(baseline) assert.deepEqual(store.acceptedProviderSessionCommunicationEventIds(agent.id),[]);
   return;
  }
  if(shape==='unchanged'){
   const next=await turn(2);
   assert.equal(next.params.threadId,originalTurn.params.threadId);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers').get().n,0);
   await native.sendAnswer('Existing context continued.');
   await f.settled(agent.id,[],base);
   return;
  }
  // Stop admission while reopening so the original generation and queue are
  // recovered before the handoff can start.
  const notices=async()=>f.ok(await f.api('GET',`${base}/notifications`)).items;
  const openNotice=exerciseNotice ? await until(async()=> (await notices()).find(item=>
   item.status==='open'&&item.title.includes('Context Needs Review')&&
   saved.every(question=>item.workContext?.activationIds?.includes(question.activationId))), 'one review notice covers both held messages') : undefined;
  CoordinationV3Store.prototype.peekNextRunnable=()=>undefined;
  try{
   if(exerciseNotice){
    for(const item of saved)assert.deepEqual(admissions(item.activationId),[]);
    if(document){
     const before=queueRows();
     const receipt=f.ok(await receipts());
     assert.deepEqual(receipt.items.map(item=>item.communicationEventId),saved.map(item=>item.eventId));
     assert.deepEqual(f.ok(await receipts()),receipt);
     assert.deepEqual(queueRows(),before);
     assert.equal((await providerTurns()).length,1);
    }
    store.sqlite.prepare('UPDATE provider_inputs SET provider_prompt=?,prompt_hash=? WHERE execution_id=?')
     .run(retainedPacket.provider_prompt,retainedPacket.prompt_hash,source.executionId);
   }
   await f.shutdownProduct();
  }finally{CoordinationV3Store.prototype.peekNextRunnable=peek;}
  let requested;
  if(documentRecovery){
   // Restart after reservation, before any provider receives the handoff.
   CoordinationV3Store.prototype.peekNextRunnable=function(...args){
    const candidate=peek.apply(this,args);
    return candidate && store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND kind='context_rollover_handoff'")
     .get(candidate.activationId)?undefined:candidate;
   };
   try{
    await f.restartAfterProductShutdown();
    requested=await until(()=>store.sqlite.prepare(`SELECT rollover.id, source.activation_id FROM context_rollovers rollover
     JOIN activation_sources source ON source.source_kind='context_rollover' AND source.source_id=rollover.id
     JOIN agent_activations a ON a.id=source.activation_id AND a.kind='context_rollover_handoff'
     WHERE rollover.agent_id=? AND rollover.state='requested'`).get(agent.id),'durable unsubmitted handoff reservation');
    assert.equal((await providerTurns()).length,1);
    await f.shutdownProduct();
   }finally{CoordinationV3Store.prototype.peekNextRunnable=peek;}
  }
  await f.restartAfterProductShutdown();
  const handoff=await turn(2).catch(async error=>{
    console.log(JSON.stringify({
      holds:store.sqlite.prepare("SELECT activation_id,source_kind FROM activation_sources WHERE source_kind LIKE 'settings_transition%'").all(),
      rollovers:store.sqlite.prepare('SELECT state,last_error,failure_signal FROM context_rollovers WHERE agent_id=?').all(agent.id),
      notices:f.ok(await f.api('GET',`${base}/notifications`)).items.map(({title,body,status})=>({title,body,status})),
      rpcMethods:(await native.requests()).map(row=>row.method),
      proof:retainedDirectMessageHistory(store,store.getAgent(agent.id),source.executionId,source.providerSessionId).code
    }));
    throw error;
  });
  assert.equal(handoff.params.threadId,originalTurn.params.threadId);
  assert.match(JSON.stringify(handoff),/continuation handoff/i);
  assert.ok(!JSON.stringify(handoff).includes(saved[0].text));
  const row=await until(()=>store.sqlite.prepare(`SELECT r.id,h.id activation_id,h.payload_json FROM context_rollovers r
    JOIN activation_sources s ON s.source_kind='context_rollover' AND s.source_id=r.id
    JOIN agent_activations h ON h.id=s.activation_id AND h.kind='context_rollover_handoff' WHERE r.agent_id=?`).get(agent.id),'durable handoff');
  if(requested)assert.deepEqual({id:row.id,activation_id:row.activation_id},requested);
  const diagnostics=JSON.parse(row.payload_json).settingsTransition.diagnostics;
  assert.deepEqual(diagnostics.contractChanges,['dynamic_tools']);
  assert.equal(diagnostics.historyProof,legacy?'legacy_recovered':'manifest_verified');
  if(legacy)assert.deepEqual(diagnostics.derivedDirectMessage,{
   eventId:original.eventId,sourceActivationId:original.activationId,contentSha256:hash(event.text),providerInputSha256:stored.prompt_hash,
   ...(document?{document:{artifactId:inputDocument.id,sha256:hash(applicationPacket),byteLength:Buffer.byteLength(applicationPacket)}}:{}),
  });
  if(document)assert.deepEqual(diagnostics.recoveredDirectActivationIds,saved.map(item=>item.activationId));
  await native.sendAnswer('Prior work is inspection only. Keep the existing draft and answers. No submission occurred.');
  const confirmation=await turn(3);
  assert.notEqual(confirmation.params.threadId,originalTurn.params.threadId);
  assert.match(JSON.stringify(confirmation),/No submission occurred/);
  assert.ok(!JSON.stringify(confirmation).includes(saved[0].text));
  if(document){
   assert.ok(confirmation.params.input[0].text.includes(inputDocument.id));
   assert.ok(confirmation.params.input[0].text.includes(hash(applicationPacket)));
   assert.equal(readFileSync(inputDocument.original.localPath,'utf8'),applicationPacket);
  }
  const blockDelivery=CoordinationV3Store.prototype.peekNextRunnable;
  CoordinationV3Store.prototype.peekNextRunnable=function(...args){
   const candidate=blockDelivery.apply(this,args);
   return saved.some(item=>candidate?.activationId===item.activationId)?undefined:candidate;
  };
  try{
   await native.sendAnswer('Continuity verified.');
   await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE id=? AND state='completed'").get(row.id),'verified handoff before delivery');
   for(const item of saved)assert.deepEqual(admissions(item.activationId),[]);
   await f.settled(agent.id,[],base);
   if(revokeAfter)f.ok(await f.api('PUT',approvalUrl,{server:'fixture',tool:'search',allow:false}));
   if(documentRevokedAfter)new CapabilityPolicyStore(store.sqlite).put({
    scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserInteract],
   });
   if(shape==='document-changed-after-handoff')writeFileSync(inputDocument.original.localPath,applicationPacket.replace('revision 7','revision 8'));
   await f.shutdownProduct();
  }finally{CoordinationV3Store.prototype.peekNextRunnable=blockDelivery;}
  await f.restartAfterProductShutdown();
  if(revokeAfter||documentRevokedAfter||shape==='document-changed-after-handoff'){
   const reason = revokeAfter ? /Tool approvals changed after the context handoff/
    : documentRevokedAfter ? /Access changed after the context handoff/ : /document no longer matches the verified handoff/;
   const held = store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'");
   await until(()=>saved.every(item=>held.get(item.activationId)),'changed authority keeps the exact questions held');
   const diagnostic = readFileSync(path.join(f.dataDir,'workspace-events.jsonl'),'utf8').trim().split('\n')
    .map(line=>JSON.parse(line).mutation?.notification)
    .findLast(item=>item?.projectId===chat.projectId&&item.agentId===agent.id&&item.conversationId===chat.id&&
      item.status==='open'&&item.kind==='information'&&reason.test(item.body)&&
      item.workContext?.activationIds?.some(id=>saved.some(question=>question.activationId===id)));
   assert.ok(diagnostic,'the action-free diagnostic retains the exact authority-change reason');
   for(const item of saved)assert.deepEqual(admissions(item.activationId),[]);
   assert.equal((await providerTurns()).length,3);
   return;
  }
  for(const [index,item] of saved.entries()){
   const delivery=await turn(index+4).catch(async error=>{
    console.log(JSON.stringify({queued:store.sqlite.prepare("SELECT id,state,last_delivery_error FROM agent_activations WHERE agent_id=?").all(agent.id),
      holds:store.sqlite.prepare("SELECT activation_id,source_kind,source_id FROM activation_sources WHERE source_kind LIKE 'settings_transition%'").all(),
      runs:store.sqlite.prepare("SELECT id,status,provider_failure_json FROM scheduler_runs WHERE agent_id=?").all(agent.id),
      notices:f.ok(await f.api('GET',`${base}/notifications`)).items.map(({title,body,status})=>({title,body,status}))}));
    throw error;
   });
   assert.equal(delivery.params.threadId,confirmation.params.threadId);
   assert.equal(delivery.params.input[0].text.split(item.text).length-1,1);
   assert.match(delivery.params.input[0].text,/Do not repeat an earlier external action/);
   await native.sendAnswer(`Answer ${index+1}. No application was sent.`);
   await until(()=>store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND state='consumed'").get(item.activationId),'original message answered');
   const [admission,...duplicates]=admissions(item.activationId);
   assert.ok(admission);
   assert.deepEqual(duplicates,[]);
   assert.deepEqual(store.sqlite.prepare('SELECT agent_id,scope_key FROM scheduler_runs WHERE id=?').get(admission.run_id),
    {agent_id:agent.id,scope_key:'conversation:'+chat.id});
   assert.equal(store.getCommunicationEvent(chat.projectId,item.eventId).text,item.text);
  }
  assert.deepEqual(readPacket(),retainedPacket,'historical provider evidence was preserved');
  assert.deepEqual(admissions(original.activationId),[{run_id:source.executionId}]);
  assert.equal((await providerTurns()).length,3+saved.length);
  assert.deepEqual(f.ok(await f.api('GET',draftUrl+'?ownerId=fixture-application')),savedDraft);
  assert.deepEqual(f.ok(await f.api('GET',approvalUrl)),approvalBefore);
  assert.equal(f.ok(await f.api('GET',savedAttachment.downloadUrl)), 'Disposable answer attachment.');
  if(document){
   assert.equal(store.sqlite.prepare("SELECT count(*) n FROM context_rollovers WHERE agent_id=?").get(agent.id).n,1);
   assert.deepEqual(store.getCommunicationEvent(chat.projectId,original.eventId).document,event.document);
   assert.equal(hash(readFileSync(inputDocument.original.localPath)),hash(applicationPacket));
   const observed=f.ok(await receipts());
   for(const item of saved){
    const entry=observed.items.find(receipt=>receipt.communicationEventId===item.eventId);
    assert.ok(entry.deliveryReceipts.some(receipt=>receipt.activationId===item.activationId&&
     receipt.targetAgentId===agent.id&&receipt.executionId===admissions(item.activationId)[0].run_id));
   }
  }
  if(openNotice)await until(async()=>!(await notices()).some(item=>item.id===openNotice.id&&item.status==='open'&&!item.recoveredAt),
   'the exact review notice resolves');
  assert.ok(!(await native.requests()).some(row=>row.toolResponse),'disposable provider ran no external tools or submissions');
 },{storeFactory:root=>(store=new AgentStore(root)),nativeAdapterForEngine:async root=>
    (native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
 }finally{modern();}
});
