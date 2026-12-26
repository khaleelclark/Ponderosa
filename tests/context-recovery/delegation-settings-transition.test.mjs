import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { CodexAppServerSession } from '../../packages/engines/dist/index.js';
import { inertCodex } from '../shared/inert-codex.mjs';
import { ResourceAdmission } from '../../apps/server/dist/resource-admission.js';

for (const mode of ['settled','open join','open decision','worker question','race','late race']) test(`three-worker Chat handoff (${mode})`, {timeout:90_000}, async t=>{
 const workerQuestion=mode==='worker question';
 const racing=mode.endsWith('race');
 const waitForLastWorker=mode.startsWith('open')||workerQuestion;
 let store,native,decisionReplacementThread;
 if(mode==='open decision'){
  const steer=CodexAppServerSession.prototype.steer;
  CodexAppServerSession.prototype.steer=async function(input){
   // This branch exercises a queued Decision answer. Prove non-delivery
   // before calling the inert RPC, which has no steering receipt.
   if(this.engineAgentId===decisionReplacementThread)return {status:'unsupported',deliveryEvidence:'not_written'};
   return steer.call(this,input);
  };
  t.after(()=>{CodexAppServerSession.prototype.steer=steer;});
 }
 await withFixture(t,async f=>{
  const chat=await f.createChat('Three-worker Chat handoff');
  const lead=await f.createIdleAgent(chat,'Lead');
  const workers=await Promise.all(['One','Two','Three'].map(name=>f.createIdleAgent(chat,name,lead.id)));
  const turns=async()=> (await native.requests()).filter(event=>event.method==='turn/start');
  const nextTurn=async (count,label)=>until(async()=> (await turns())[count-1],label,12_000);
  const tool=async (threadId,name,args,keepTurnOpen=false)=>{
   const previous=(await native.requests()).filter(event=>event.toolResponse).length;
   await native.sendTool(name,args,{threadId,keepTurnOpen});
   const response=await until(async()=> (await native.requests()).filter(event=>event.toolResponse)[previous]?.toolResponse,'fixture tool response',12_000);
   assert.equal(response.result.success,true,JSON.stringify(response.result));
   return JSON.parse(response.result.contentItems[0].text);
  };
  const original=await f.send(lead.id,'Synthesize three synthetic reports.');
  const first=await nextTurn(1,'lead starts');
  const leadThread=first.params.threadId;
  const workerThreads=[];
  const assignments=[];
  for(const [index,worker] of workers.entries()){
   const assigned=await tool(leadThread,'ponderosa_coordinate',{
    recipientAgentId:worker.id,text:`Research item ${index+1}.`,completionMode:'join',wakePolicy:'final_only',
   },true);
   assignments.push(assigned.requestIds[0]);
   workerThreads.push((await nextTurn(index+2,'worker starts')).params.threadId);
  }
  assert.equal(new Set([leadThread,...workerThreads]).size,4);
  const decision=mode==='open decision'?await tool(leadThread,'ponderosa_decision',{
   mode:'text',question:'How should the failed result be described?',blocking:true,
  },true):undefined;
  const finishWorker=async index=>tool(workerThreads[index],'ponderosa_update_request',{
   kind:waitForLastWorker&&!workerQuestion&&index===2?'failed':'completed',text:`Exact report ${index+1} earned.`,
  });
  for(const index of waitForLastWorker?[1,0]:[2,1,0]){
   if(mode==='race'&&index===1){
    const args={requestId:assignments[index],kind:'completed',text:'Exact report 2 earned.'};
    await tool(workerThreads[index],'ponderosa_update_request',args,true);
    await tool(workerThreads[index],'ponderosa_update_request',args);
   }else await finishWorker(index);
  }
  const wakes=()=>store.sqlite.prepare("SELECT id,kind,state FROM agent_activations WHERE agent_id=? AND kind LIKE 'coordination_join_%' ORDER BY rowid").all(lead.id);
  assert.equal(wakes().length,waitForLastWorker?2:3);
  assert.ok(wakes().every(wake=>wake.state==='pending'));
  let racedRun,holdReplacement=mode==='settled'||workerQuestion;
  if(racing||holdReplacement){
   const lease=CoordinationV3Store.prototype.leaseNextRun;
   CoordinationV3Store.prototype.leaseNextRun=function(...args){
    if(holdReplacement&&store.sqlite.prepare(`SELECT 1 FROM context_rollovers
     WHERE agent_id=? AND continuation_activation_id=? AND state='continuation_ready'`).get(lead.id,args[0].expectedActivationId??null))return undefined;
    const claim=lease.apply(this,args);
    if(racing&&!racedRun&&claim?.agentId===lead.id&&claim.activations.some(activation=>activation.kind==='coordination_join_satisfied')){
     racedRun=claim.runId;
     if(mode==='race')store.updateConversation(chat.id,{instructions:'New standing guidance for synthesis.'});
    }
    return claim;
   };
   t.after(()=>{CoordinationV3Store.prototype.leaseNextRun=lease;});
  }
  if(mode==='late race'){
   const observe=ResourceAdmission.prototype.observe;
   let changed=false;
   ResourceAdmission.prototype.observe=async function(){
    const atRoute=new Error().stack.includes('at Object.resourceAdmissionHeld');
    const result=await observe.call(this);
    if(atRoute&&racedRun&&!changed){
     changed=true;
     store.updateConversation(chat.id,{instructions:'New standing guidance for synthesis.'});
    }
    return result;
   };
   t.after(()=>{ResourceAdmission.prototype.observe=observe;});
  }
  if(workerQuestion)f.ok(await f.api('PATCH',`/api/agents/${lead.id}`,{role:'New standing guidance for synthesis.'}));
  else if(!racing)f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{instructions:'New standing guidance for synthesis.'}));
  await native.sendAnswer('Await or integrate the three reports.',leadThread);
  const handoff=await nextTurn(5,'old-thread handoff before any join wake');
  assert.equal(handoff.params.threadId,leadThread);
  assert.doesNotMatch(JSON.stringify(handoff),/Exact report [1-3] earned/);
  await native.sendAnswer('Retain the objective; findings are tracked as canonical Requests.',leadThread);
  if(holdReplacement&&!workerQuestion){
   await until(()=>store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='continuation_ready'").get(lead.id),'durable replacement admission',12_000);
   await f.settled(lead.id);
   await f.reopen();
   assert.equal((await turns()).length,5);
   holdReplacement=false;
  }
  let decisionWakeId,queuedInstruction;
  if(waitForLastWorker){
   await until(()=>store.sqlite.prepare("SELECT id FROM context_rollovers WHERE agent_id=? AND state='session_retiring'").get(lead.id),'durable retirement wait',12_000);
   await f.settled(lead.id);
   queuedInstruction=await f.send(lead.id,'Queued instruction: include failure explicitly.',{activeRunDelivery:'queue'});
   const health=f.ok(await f.api('GET',`/api/conversations/${chat.id}/agent-health`)).agents.find(agent=>agent.agentId===lead.id);
   assert.equal(health.status,decision?'needs_decision':'waiting');
   if(!decision)assert.deepEqual(health.phase.requestIds,[assignments[2]]);
   assert.equal((await turns()).length,5);
   if(workerQuestion){
    await tool(workerThreads[2],'ponderosa_update_request',{requestId:assignments[2],question:'Which exact synthetic category should I use?'});
    await f.settled(workers[2].id);
    const request=store.sqlite.prepare("SELECT state,open_question_update_id FROM coordination_requests WHERE id=?").get(assignments[2]);
    assert.equal(request.state,'awaiting_answer');
    assert.ok(request.open_question_update_id);
    await until(()=>store.sqlite.prepare("SELECT 1 FROM context_rollovers WHERE agent_id=? AND state='continuation_ready'").get(lead.id),
     'verified question permits replacement admission',12_000);
    await f.reopen();
    assert.equal((await turns()).length,5);
    holdReplacement=false;
   }else{
    // The third worker reports failure while the durable handoff owns the old context.
    await finishWorker(2);
    await f.settled(workers[2].id);
   }
   if(decision){
    await f.reopen();
    assert.equal(store.sqlite.prepare("SELECT state FROM context_rollovers WHERE agent_id=?").get(lead.id).state,'session_retiring');
    assert.equal((await turns()).length,5,'unanswered Decision still owns the wait after restart');
    const response=f.ok(await f.api('POST',`/api/decisions/${decision.id}/respond`,{text:'Exact decision: mark the last result failed.'}));
    const wake=store.sqlite.prepare(`SELECT wake.id,wake.payload_json,json_extract(handoff.payload_json,'$.settingsTransition.activationId') AS reserved
      FROM agent_activations wake JOIN activation_sources task ON task.activation_id=wake.id AND task.source_kind='task_decision'
      JOIN activation_sources message ON message.activation_id=wake.id AND message.source_kind='message'
      JOIN context_rollovers r ON r.agent_id=wake.agent_id
      JOIN activation_sources source ON source.source_kind='context_rollover' AND source.source_id=r.id
      JOIN agent_activations handoff ON handoff.id=source.activation_id AND handoff.kind='context_rollover_handoff'
      WHERE wake.agent_id=? AND task.source_id=? AND message.source_id=? AND wake.dedupe_key=?`)
     .get(lead.id,decision.id,`decision:${decision.id}:response`,`message:decision:${decision.id}:response`);
    assert.ok(wake?.reserved);
    assert.notEqual(wake.id,wake.reserved);
    assert.deepEqual(JSON.parse(wake.payload_json).decision.response,response.response);
    decisionWakeId=wake.id;
   }
  }
  const replacement=await nextTurn(6,'replacement verification after dependencies settle');
  assert.notEqual(replacement.params.threadId,leadThread);
  assert.doesNotMatch(JSON.stringify(replacement),/Exact report [1-3] earned/);
  assert.ok(wakes().every(wake=>wake.state==='pending'));
  if(decisionWakeId)assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(decisionWakeId).state,'pending');
  if(decisionWakeId)decisionReplacementThread=replacement.params.threadId;
  await native.sendAnswer('Reconstructed and verified.',replacement.params.threadId);
  const delivered=[];
  let next=7;
  if(workerQuestion){
   const question=await nextTurn(next++,'exact question after replacement verification');
   const prompt=JSON.stringify(question);
   assert.equal(question.params.threadId,replacement.params.threadId);
   assert.match(prompt,/Which exact synthetic category should I use/);
   assert.doesNotMatch(prompt,/Exact report [1-3] earned|Queued instruction: include failure explicitly/);
   const questionId=store.sqlite.prepare('SELECT open_question_update_id FROM coordination_requests WHERE id=?').get(assignments[2]).open_question_update_id;
   assert.ok(prompt.includes(questionId)&&prompt.includes(assignments[2]));
   await tool(replacement.params.threadId,'ponderosa_update_request',{
    requestId:assignments[2],kind:'answer',inReplyToUpdateId:questionId,text:'Use the approved synthetic category.',
   });
   let workerTurn;
   while(next<=10){
    const turn=await nextTurn(next++,'worker receives exact correlated answer');
    const input=JSON.stringify(turn);
    if(turn.params.threadId===workerThreads[2]){
     assert.match(input,/Use the approved synthetic category/);
     workerTurn=turn;
     break;
    }
    const pending=turn.params.input.map(item=>item.text).join('');
    delivered.push(pending);
    if(pending.includes('Queued instruction: include failure explicitly.'))await tool(replacement.params.threadId,'ponderosa_message',{intent:'direct_to_user',text:'Failure was explicitly included.'});
    else await native.sendAnswer('Keeping the exact queued source for the synthesis.',replacement.params.threadId);
   }
   assert.ok(workerTurn);
   await finishWorker(2);
   const answer=store.sqlite.prepare("SELECT in_reply_to_update_id FROM coordination_request_updates WHERE request_id=? AND kind='answer'").all(assignments[2]);
   assert.deepEqual(answer,[{in_reply_to_update_id:questionId}]);
  }
  const allReports=['Exact report 1 earned.','Exact report 2 earned.','Exact report 3 earned.'];
  let published=false;
  for(let count=next; count<=(workerQuestion?14:waitForLastWorker?11:9); count++){
   const turn=await nextTurn(count,'original queued wake reaches the replacement');
   assert.equal(turn.params.threadId,replacement.params.threadId);
   const prompt=turn.params.input.map(item=>item.text).join('');
   delivered.push(prompt);
   const seen=marker=>delivered.some(text=>text.includes(marker));
   if(prompt.includes('Queued instruction: include failure explicitly.')){
    await tool(replacement.params.threadId,'ponderosa_message',{intent:'direct_to_user',text:'Failure was explicitly included.'});
   }else if(allReports.every(seen)&&(!decision||seen('Exact decision: mark the last result failed.'))){
    await tool(replacement.params.threadId,'ponderosa_message',{
     intent:'direct_to_user',taskDelivery:'final',text:'Synthesized the three exact reports.',
    });
    published=true;
   }else await native.sendAnswer('Retain this exact input for synthesis.',replacement.params.threadId);
   if(published&&(!waitForLastWorker||seen('Queued instruction: include failure explicitly.')))break;
  }
  assert.equal(published,true);
  await f.settled(lead.id);
  const rows=store.sqlite.prepare("SELECT id,kind,state FROM agent_activations WHERE agent_id=? ORDER BY rowid").all(lead.id);
  for(const wake of rows.filter(row=>row.kind.startsWith('coordination_join_')||row.kind==='coordination_question'||row.kind==='human_message')){
   assert.equal(wake.state,wake.kind==='coordination_question'?'cancelled':'consumed',JSON.stringify(wake));
   const acknowledged=store.sqlite.prepare(`SELECT count(*) AS n FROM scheduler_prompt_injections injection
     JOIN json_each(injection.activation_ids_json) member ON member.value=?
     WHERE injection.state='acknowledged'`).get(wake.id);
   assert.equal(acknowledged.n,1,JSON.stringify(wake));
  }
  if(decisionWakeId){
   const latest=store.sqlite.prepare(`SELECT root.state,root.delivery_phase,root.blocking_decision_id
    FROM required_reply_obligations root JOIN scheduler_runs run ON run.id=root.run_id
    WHERE root.agent_id=? AND root.scope_key=? AND root.source_activation_id=? ORDER BY run.rowid DESC LIMIT 1`);
   const scope='conversation:'+chat.id;
   assert.deepEqual(latest.get(lead.id,scope,original.deliveryId),
    {state:'satisfied',delivery_phase:'final',blocking_decision_id:null});
   assert.deepEqual(latest.get(lead.id,scope,queuedInstruction.deliveryId),
    {state:'satisfied',delivery_phase:'initial',blocking_decision_id:null});
   assert.equal(latest.get(lead.id,scope,decisionWakeId),undefined);
  }
  for (const marker of [...allReports,...(decision?['Exact decision: mark the last result failed.']:[]),...(waitForLastWorker?['Queued instruction: include failure explicitly.']:[])]) {
   assert.equal(delivered.filter(prompt=>prompt.includes(marker)).length,1,marker);
  }
  assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM scheduler_runs WHERE agent_id=? AND status='cancelled'").get(lead.id).n,racing?1:0);
  if(racing)assert.deepEqual(store.sqlite.prepare('SELECT status,prompt_injection_state,started_at FROM scheduler_runs WHERE id=?').get(racedRun),
   {status:'cancelled',prompt_injection_state:'not_injected',started_at:null});
  assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM context_rollovers WHERE agent_id=?').get(lead.id).n,1);
  assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM coordination_requests WHERE requester_agent_id=?').get(lead.id).n,assignments.length);
  assert.equal((await f.detail(lead.id)).messages.filter(message=>message.text==='Synthesized the three exact reports.').length,1);
  const reportHashes=assignments.map((requestId,index)=>{
   const result=store.sqlite.prepare(`SELECT json_extract(payload_json,'$.text') AS text FROM coordination_request_updates
     WHERE request_id=? AND kind IN ('completed','failed')`).all(requestId);
   assert.deepEqual(result,[{text:allReports[index]}]);
   return createHash('sha256').update(result[0].text).digest('hex');
  });
  t.diagnostic(JSON.stringify({leadThread,replacementThread:replacement.params.threadId,turns:(await turns()).length,wakes:wakes().length,reportHashes}));
 },{schedulerMaxConcurrentRuns:5,storeFactory:p=>(store=new AgentStore(p)),nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true,uniqueThreads:true})).adapter});
});
