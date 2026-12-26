import '../shared/workspace-resolution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {AgentStore,AssistantTaskStore,CapabilityPolicyStore,CoordinationV3Store,WorkspaceStore} from '@ponderosa/agents';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {withFixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';
import {inertClaudeHandoff} from '../shared/inert-claude-handoff.mjs';
import {createServer as createTcpServer} from 'node:net';
import {fileURLToPath} from 'node:url';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';

async function assistant(f){return f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;}
async function run(f,store,agent,work){
 let done=false,result,error;const before=store.sqlite.prepare('SELECT count(*) n FROM runs WHERE agent_id=?').get(agent.agentId??agent.id).n;
 const id=agent.agentId??agent.id,chatId=agent.chatId??agent.conversationId,projectId=agent.projectId;
 f.plans.set(id,[{output:false,run:async session=>{try{result=await work(session);}catch(e){error=e;}finally{done=true;}}}]);
 new CoordinationV3Store(store.sqlite).enqueueMessageActivation({projectId,agentId:id,scopeKey:`conversation:${chatId}`,messageId:randomUUID(),kind:'ordinary',payload:{text:'Execute the explicit controlled workspace tool check.'}});
 await until(()=>done,'workspace tool execution',20000);
 await until(()=>store.sqlite.prepare("SELECT count(*) n FROM runs WHERE agent_id=? AND status IN ('completed','failed','cancelled')").get(id).n>before,'settled workspace Run',20000);
 if(error)throw error;return result;
}
async function restrict(f,path,ids){const current=f.ok(await f.api('GET',path));return f.ok(await f.api('PUT',path,{revision:current.policy.revision,restrictedCapabilityIds:ids}));}
const options={timeout:60000};

test('shared and Assistant skill discovery follows the active tool grant', options, t => {
  let store;
  const skillPath = name => JSON.stringify(fileURLToPath(new URL(`../../skills/${name}/SKILL.md`, import.meta.url)));
  return withFixture(t, async f => {
    const app = await assistant(f);
    const chat = await f.createChat('Operational skill discovery fixture');
    const worker = await f.createIdleAgent(chat, 'Reader');
    await run(f, store, worker, () => {});
    await run(f, store, app, () => {});
    const workerPrompt = f.turns.find(turn => turn.agentId === worker.id).input.prompt;
    const assistantPrompt = f.turns.find(turn => turn.agentId === app.agentId).input.prompt;
    assert.ok(workerPrompt.includes(skillPath('ponderosa')));
    assert.ok(!workerPrompt.includes(skillPath('ponderosa-assistant')));
    assert.ok(assistantPrompt.includes(skillPath('ponderosa')));
    assert.ok(assistantPrompt.includes(skillPath('ponderosa-assistant')));
    await restrict(f, `/api/branches/${app.branchId}/agents/${app.agentId}/capabilities`, [CAPABILITY_IDS.workspaceRead]);
    await run(f, store, app, () => {});
    const restrictedPrompt = f.turns.filter(turn => turn.agentId === app.agentId).at(-1).input.prompt;
    assert.ok(restrictedPrompt.includes(skillPath('ponderosa')));
    assert.ok(!restrictedPrompt.includes(skillPath('ponderosa-assistant')));
  }, {storeFactory: directory => store = new AgentStore(directory)});
});

test('Assistant Chat status uses native health and returns only scoped pending Decisions',options,t=>{
 let store;
 return withFixture(t,async f=>{
  const app=await assistant(f),chat=await f.createChat('Photo Culler fixture');
  const worker=await f.createIdleAgent(chat,'Export worker');
  const running=await f.createIdleAgent(chat,'Review worker');
  const session=await f.hold(worker.id);
  const decision=f.ok(await f.tool(session,'ponderosa_decision',{question:'Which export format?',mode:'choice',
    options:[{id:'jpeg',label:'JPEG'},{id:'original',label:'Original'}]}));
  await f.hold(running.id);
  await run(f,store,app,async assistantRun=>{
   const report=f.ok(await f.tool(assistantRun,'ponderosa_workspace_chat_status',{title:'Photo Culler fixture'}));
   const health=f.ok(await f.api('GET',`/api/conversations/${chat.id}/agent-health`));
   assert.equal(report.chat.id,chat.id);
   assert.equal(report.partial,false);
   assert.deepEqual(report.agents.map(item=>[item.id,item.status]).sort(),health.agents.map(item=>[item.agentId,item.status]).sort());
   assert.equal(report.decisions.length,1);
   assert.equal(report.decisions[0].question,'Which export format?');
   assert.match(report.decisions[0].href,/decision/);
   if(decision.decisionId) assert.equal(report.decisions[0].id,decision.decisionId);
  });
  await restrict(f,`/api/conversations/${chat.id}/capabilities`,[CAPABILITY_IDS.workspaceRead]);
  await run(f,store,app,async assistantRun=>{
   assert.equal((await f.tool(assistantRun,'ponderosa_workspace_chat_status',{chatId:chat.id})).status,403);
  });
 },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('Assistant waits for provider setup and provisions once when the provider becomes usable',options,async t=>{
 let installed=false;
 await withFixture(t,async f=>{
  let status=f.ok(await f.api('GET','/api/branches/assistant'));
  assert.equal(status.waitingForProvider,true);
  assert.equal(status.setupError,undefined);
  assert.equal(status.app,undefined);
  installed=true;
  f.ok(await f.api('POST','/api/engines/codex/recheck'));
  await until(async()=>{status=f.ok(await f.api('GET','/api/branches/assistant'));return Boolean(status.app);},'automatic Assistant setup');
  const same=await Promise.all([assistant(f),assistant(f)]);
  assert.deepEqual(same.map(app=>app.agentId),[status.app.agentId,status.app.agentId]);
 },{providerInstalled:()=>installed});
});

for(const engine of ['codex','claude'])test(`Assistant standing instructions preserve active, queued and restarted ${engine} work`,{timeout:90000},async t=>{
 let store,native;
 const codex=engine==='codex';
 const socket=createTcpServer();
 await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
 const {port}=socket.address();
 await new Promise(resolve=>socket.close(resolve));
 const agentBaseUrl=`http://127.0.0.1:${port}`;
 await withFixture(t,async f=>{
  await f.listen({host:'127.0.0.1',port});
  const app=await assistant(f),id=app.agentId,prefix='/api/branches/engine';
  const status=async()=>f.ok(await f.api('GET','/api/branches/assistant')).app;
  const rolePath=`${prefix}/agents/${id}`;
  const setRole=async (role,expectedRole)=>f.ok(await f.api('PATCH',rolePath,{role,expectedRole}));
  const send=async (text,activeRunDelivery)=>f.ok(await f.api('POST',rolePath+'/messages',{text,activeRunDelivery,idempotencyKey:randomUUID()}));
  const current=()=>new CoordinationV3Store(store.sqlite).activeAgentRun(id);
  const replies=async()=> (await f.detail(id,prefix)).messages.map(message=>message.text);
  const readTurns=async()=>codex
   ? (await native.requests()).filter(event=>event.method==='turn/start').map(event=>({session:event.params.threadId,text:JSON.stringify(event.params.input)}))
   : (await native.frames()).filter(event=>event.kind==='input'&&event.frame.type==='user').map(event=>({session:event.session,text:JSON.stringify(event.frame.message)}));
  const turn=async(index,label)=>until(async()=> (await readTurns())[index],label,20000);
  const accepted=async label=>until(()=>{
   const run=current();
   return run?.promptInjectionState==='injected'&&store.getProviderInput(run.id,true);
  },label,20000);
  const answer=text=>codex?native.sendAnswer(text):native.answer(text);
  const publish=async packet=>{
   const match=packet.exactSystemPrompt.match(/Start the reply with (ALPHA|BRAVO)/);
   assert.ok(match,'the accepted provider input contains the standing role');
   const text=`${match[1]} — controlled reply`;
   if(codex)await native.sendTool('ponderosa_message',{text});
   else await native.publishAnswer(text);
  };
  const originals='Start the reply with ALPHA.\nGive one sentence.';
  const revised='Start the reply with BRAVO.\nGive one sentence.';
  assert.equal(app.engine,engine);
  assert.match(app.role,/user’s personal assistant/);
  assert.equal(store.getAgent(id).role,app.role);
  assert.equal((await setRole('   Start the reply with ALPHA.\r\nGive one sentence.  ',app.role)).role,originals);
  assert.equal((await status()).role,originals);
  assert.equal((await f.detail(id,prefix)).agent.role,originals);
  assert.equal((await f.api('PATCH',rolePath,{role:'stale edit',expectedRole:app.role})).status,409);
  assert.equal((await f.api('PATCH',rolePath,{role:'a'.repeat(8001),expectedRole:originals})).status,400);
  assert.equal((await f.api('PATCH',`/api/agents/${id}`,{role:'wrong scope'})).status,404);
  const global='Fixture global guidance.', chat='Fixture Chat guidance.';
  f.ok(await f.api('PATCH','/api/workspace/preferences',{globalInstructions:global}));
  f.ok(await f.api('PATCH',`${prefix}/conversations/${app.chatId}`,{instructions:chat}));

  await send('Controlled opening with current role');
  const first=await turn(0,'opening native turn');
  const before=await accepted('first accepted provider input');
  const positions=['POLICY · SESSION SNAPSHOT',global,chat,originals].map(text=>before.exactSystemPrompt.indexOf(text));
  assert.ok(positions.every((position,index)=>position>=0&&(index===0||position>positions[index-1])));
  assert.ok(before.exactPrompt.includes('Controlled opening with current role'));
  if(codex){
   await native.sendWorkResult('Synthetic private observation for continuity.');
   await until(()=>store.sqlite.prepare("SELECT 1 FROM events WHERE agent_id=? AND type='context_usage'").get(id),'first native occupancy');
  }
  const queuedText='Separate queued work must run once';
  const queue=await send(queuedText,'queue');
  const queued=store.sqlite.prepare("SELECT id,state,dispatch_policy FROM agent_activations WHERE id=?").get(queue.deliveryId);
  assert.deepEqual(queued,{id:queue.deliveryId,state:'pending',dispatch_policy:'next_run'});
  assert.equal((await setRole(revised,originals)).role,revised);
  assert.equal(current().id,before.executionId);
  assert.deepEqual(store.getProviderInput(before.executionId,true),before,'accepted active input remains intact');
  await publish(before);

  const handoff=await turn(1,'managed handoff on the accepted session');
  assert.equal(handoff.session,first.session);
  assert.ok(!handoff.text.includes(queuedText));
  const summary='Retain the finished opening and the current objective.';
  await answer(summary);
  const replacement=await turn(2,'verified replacement turn');
  assert.notEqual(replacement.session,first.session);
  assert.ok(replacement.text.includes(summary));
  assert.ok(!replacement.text.includes(queuedText));
  await answer('Retained context confirmed.');
  const next=await turn(3,'the original queued instruction reaches the replacement');
  assert.equal(next.session,replacement.session);
  assert.ok(next.text.includes(queuedText));
  const queuedInput=await accepted('accepted queued provider input');
  assert.ok(queuedInput.exactPrompt.includes(queuedText));
  assert.ok(queuedInput.exactSystemPrompt.includes(revised));
  await publish(queuedInput);
  await until(async()=> (await replies()).includes('BRAVO — controlled reply'),'queued reply uses revised role');
  const settled=await f.settled(id,[],prefix);
  assert.equal((await replies()).filter(text=>text==='ALPHA — controlled reply').length,1);
  assert.equal((await replies()).filter(text=>text==='BRAVO — controlled reply').length,1);
  assert.deepEqual(store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(queued.id),[{run_id:queuedInput.executionId}]);
  assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(queued.id).state,'consumed');
  assert.equal((await readTurns()).filter(turn=>turn.text.includes(queuedText)).length,1);

  await f.reopen();
  await f.listen({host:'127.0.0.1',port});
  assert.equal((await status()).role,revised);
  await send('Follow-up after disposable server restart');
  const restarted=await turn(4,'native work after restart');
  assert.ok(restarted.text.includes('Follow-up after disposable server restart'));
  const after=await accepted('accepted provider input after restart');
  assert.ok(after.exactSystemPrompt.includes(revised));
  await publish(after);
  await f.settled(id,settled.runs.map(run=>run.id),prefix);
  assert.equal((await replies()).filter(text=>text==='BRAVO — controlled reply').length,2);
  t.diagnostic(JSON.stringify({engine,originalRun:before.executionId,queuedRun:queuedInput.executionId,
   restartRun:after.executionId,originalSession:first.session,revisedSession:replacement.session}));

  await setRole('  ',revised);
  await f.reopen();
  assert.equal((await status()).role,undefined);
  assert.equal((await f.detail(id,prefix)).agent.role,undefined);
 },{agentBaseUrl,storeFactory:dir=>(store=new AgentStore(dir)),nativeAdapterForEngine:async root=>
  (native=codex?await inertCodex(root,{advertiseModels:true,uniqueThreads:true})
   :await inertClaudeHandoff(root,{expectedOrigin:agentBaseUrl})).adapter});
});

test('Assistant creates Chat and starts cross-project work with exact durable source provenance, replay and conflict checks',options,t=>{
 let store;return withFixture(t,async f=>{
  const app=await assistant(f),key=randomUUID();let created,started;
  await run(f,store,app,async session=>{
   created=f.ok(await f.tool(session,'ponderosa_workspace_create_chat',{label:'Requested work',engine:'codex',idempotencyKey:key}));
   const replay=f.ok(await f.tool(session,'ponderosa_workspace_create_chat',{label:'Requested work',engine:'codex',idempotencyKey:key}));assert.equal(replay.chat.id,created.chat.id);assert.equal(replay.replayed,true);
   assert.equal((await f.tool(session,'ponderosa_workspace_create_chat',{label:'Changed',engine:'codex',idempotencyKey:key})).status,409);
   const recovering=randomUUID();store.sqlite.exec("CREATE TEMP TRIGGER interrupt_chat_receipt BEFORE UPDATE ON workspace_agent_actions BEGIN SELECT RAISE(ABORT,'Controlled receipt interruption'); END");
   assert.equal((await f.tool(session,'ponderosa_workspace_create_chat',{label:'Recover original Chat',engine:'codex',idempotencyKey:recovering})).status,409);
   store.sqlite.exec('DROP TRIGGER interrupt_chat_receipt');
   const pending=store.sqlite.prepare("SELECT * FROM workspace_agent_actions WHERE idempotency_key=?").get(recovering);assert.equal(JSON.parse(pending.result_json).pending,true);
   const recovered=f.ok(await f.tool(session,'ponderosa_workspace_create_chat',{label:'Recover original Chat',engine:'codex',idempotencyKey:recovering}));assert.equal(recovered.sourceRunId,pending.source_run_id);assert.equal(recovered.chat.title,'Recover original Chat');

   started=f.ok(await f.tool(session,'ponderosa_workspace_start_work',{chatId:created.chat.id,title:'Worker',engine:'codex',text:'Build the requested report',idempotencyKey:key}));
   const again=f.ok(await f.tool(session,'ponderosa_workspace_start_work',{chatId:created.chat.id,title:'Worker',engine:'codex',text:'Build the requested report',idempotencyKey:key}));assert.equal(again.agentId,started.agentId);assert.equal(again.replayed,true);
  });
  const resolvePath=path=>f.api('GET','/api/workspace/open-resource?'+new URLSearchParams({path}));
  const canonical=`/projects/${created.chat.projectId}/chats/${created.chat.id}`;
  assert.equal(created.chat.href,canonical);
  for(const path of ['/chat/'+created.chat.id,`/projects/${created.chat.projectId}?chat=${created.chat.id}`]){
   const resolved=await resolvePath(path);
   assert.equal(resolved.status,302);
   assert.equal(resolved.headers.location,canonical);
  }
  assert.equal((await resolvePath(started.requestHref)).headers.location,started.requestHref);
  assert.equal((await resolvePath(`/projects/${app.projectId}?chat=${created.chat.id}`)).status,404);
  assert.equal((await resolvePath(`/projects/${app.projectId}/agents/${started.agentId}`)).status,404);
  assert.equal((await resolvePath('/chat/'+randomUUID())).status,404);
  assert.equal((await resolvePath('//foreign.invalid/chat/'+created.chat.id)).status,404);
  assert.notEqual(created.chat.projectId,app.projectId);const target=store.getAgent(started.agentId);assert.equal(target.conversationId,created.chat.id);assert.equal(target.spawnedByAgentId,app.agentId);assert.equal(target.spawnedByExecutionId,started.sourceRunId);
  const row=store.sqlite.prepare('SELECT * FROM workspace_agent_actions WHERE id=?').get(started.actionId);assert.equal(row.source_agent_id,app.agentId);assert.equal(row.source_run_id,started.sourceRunId);
  const communication=JSON.parse(store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(started.communicationId).payload_json);
  assert.equal(communication.communication.sender.kind,'system');assert.equal(communication.communication.sender.component,'workspace-relay');assert.deepEqual(communication.workspaceOrigin,{agentId:app.agentId,runId:started.sourceRunId,actionId:started.actionId});
  assert.equal(new CoordinationV3Store(store.sqlite).getRequest(started.requestId).recipientAgentId,started.agentId);
  assert.equal(communication.communication.projectId,created.chat.projectId);assert.equal(communication.communication.text,'Build the requested report');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM agents WHERE spawned_by_agent_id=?').get(app.agentId).n,1);
  await until(()=>f.turns.some(turn=>turn.agentId===started.agentId),'target provider receives work');
  assert.ok(JSON.stringify(f.turns.find(turn=>turn.agentId===started.agentId)).includes('Build the requested report'));
  await f.reopen();assert.equal(store.sqlite.prepare('SELECT source_agent_id FROM workspace_agent_actions WHERE id=?').get(started.actionId).source_agent_id,app.agentId);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('human source and destination grants deny workspace reads and writes, including live revocation',options,t=>{
 let store;const tokens=new Map();return withFixture(t,async f=>{
  const app=await assistant(f),chat=await f.createChat('Restricted Project'),target=await f.createIdleAgent(chat,'Existing Worker');
  const source=`/api/branches/${app.branchId}/agents/${app.agentId}/capabilities`,dest=`/api/conversations/${chat.id}/capabilities`;
  const rawWorkspace=body=>f.api('POST','/api/agent-workspace',body,{authorization:`Bearer ${tokens.get(app.agentId)}`});
  await restrict(f,dest,[CAPABILITY_IDS.workspaceRead,CAPABILITY_IDS.workspaceStartWork]);
  await restrict(f,source,[CAPABILITY_IDS.workspaceCreateChat]);
  await run(f,store,app,async session=>{
   const list=f.ok(await f.tool(session,'ponderosa_workspace_projects',{}));assert.equal(list.items.some(item=>item.id===chat.id),false);
   assert.equal((await f.tool(session,'ponderosa_workspace_start_work',{chatId:chat.id,agentId:target.id,text:'Do not run',idempotencyKey:randomUUID()})).status,403);
   assert.equal((await rawWorkspace({operation:'create_chat',label:'Denied',engine:'codex',idempotencyKey:randomUUID()})).status,403);
  });
  await restrict(f,source,[CAPABILITY_IDS.workspaceRead,CAPABILITY_IDS.workspaceStartWork]);
  await run(f,store,app,async session=>{
   assert.equal((await rawWorkspace({operation:'projects'})).status,403);
   assert.equal((await rawWorkspace({operation:'start_work',chatId:chat.id,agentId:target.id,text:'Still denied',idempotencyKey:randomUUID()})).status,403);
  });
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM workspace_agent_actions').get().n,0);assert.equal(f.turns.some(turn=>turn.agentId===target.id),false);
  await restrict(f,source,[]);await restrict(f,dest,[]);
  f.plans.set(target.id,[{output:false,run:async worker=>{f.ok(await f.tool(worker,'ponderosa_update_request',{kind:'completed',text:'The explicitly allowed cross-project task finished'}));}}]);
  let accepted;
  await run(f,store,app,async session=>{assert.ok(f.ok(await f.tool(session,'ponderosa_workspace_projects',{})).items.some(item=>item.id===chat.id));accepted=f.ok(await f.tool(session,'ponderosa_workspace_start_work',{chatId:chat.id,agentId:target.id,text:'Explicitly allowed now',idempotencyKey:randomUUID()}));});
  await until(()=>new CoordinationV3Store(store.sqlite).getRequest(accepted.requestId)?.state==='completed','granted target completes the exact created work');
  const acceptedKey=store.sqlite.prepare('SELECT idempotency_key key FROM workspace_agent_actions WHERE id=?').get(accepted.actionId).key;
  await restrict(f,dest,[CAPABILITY_IDS.workspaceStartWork]);
  await run(f,store,app,async session=>{assert.equal((await f.tool(session,'ponderosa_workspace_start_work',{chatId:chat.id,agentId:target.id,text:'Explicitly allowed now',idempotencyKey:acceptedKey})).status,403,'replay also rechecks destination permission');});
  await restrict(f,dest,[]);
  await run(f,store,app,async session=>{const digest=f.ok(await f.tool(session,'ponderosa_assistant_check',{}));assert.equal(digest.published,true);assert.ok(digest.sources.some(key=>key.startsWith('request:'+accepted.requestId+':')));});

  // A restriction added during a live Run fences its entire capability, so a
  // stale tool request is unauthorized even before its operation is checked.
  const original='Preserve the unfinished workspace task after live revocation.';
  const actionsBefore=store.sqlite.prepare('SELECT count(*) n FROM workspace_agent_actions').get().n;
  let liveResult,callbackError,liveRunId,oldFence;
  f.plans.set(app.agentId,[{output:false,run:async session=>{
   try{
    assert.ok(f.ok(await f.tool(session,'ponderosa_workspace_projects',{})).items.some(item=>item.id===chat.id));
    const active=store.sqlite.prepare("SELECT id,fencing_token FROM scheduler_runs WHERE agent_id=? AND status='running'").get(app.agentId);
    assert.ok(active);liveRunId=active.id;oldFence=active.fencing_token;
    await restrict(f,source,[CAPABILITY_IDS.workspaceCreateChat]);
    liveResult=await f.tool(session,'ponderosa_workspace_create_chat',{label:'Denied after live revocation',engine:'codex',idempotencyKey:randomUUID()});
   }catch(error){callbackError=error;}
  }}]);
  new CoordinationV3Store(store.sqlite).enqueueMessageActivation({projectId:app.projectId,agentId:app.agentId,scopeKey:`conversation:${app.chatId}`,messageId:randomUUID(),kind:'ordinary',payload:{text:original}});
  await until(()=>liveResult||callbackError,'live revocation tool result',20000);
  if(callbackError)throw callbackError;
  assert.equal(liveResult.status,401,'the old Run capability is fenced after live revocation');
  const paused=store.sqlite.prepare("SELECT run_id,state,checkpoint_json,last_error FROM agent_run_pauses WHERE agent_id=? ORDER BY paused_at DESC LIMIT 1").get(app.agentId);
  assert.ok(paused);assert.equal(paused.run_id,liveRunId);assert.equal(paused.state,'paused');
  const checkpoint=JSON.parse(paused.checkpoint_json);
  assert.equal(checkpoint.accessRevocationHold,true);assert.match(JSON.stringify(checkpoint.sourceActivations),/Preserve the unfinished workspace task/);
  assert.match(paused.last_error,/uncertain effects/);
  const fenced=store.sqlite.prepare('SELECT status,fencing_token,side_effects_fenced_at FROM scheduler_runs WHERE id=?').get(liveRunId);
  assert.equal(fenced.status,'cancelled');assert.ok(fenced.fencing_token>oldFence);assert.ok(fenced.side_effects_fenced_at);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM workspace_agent_actions').get().n,actionsBefore,'no unauthorized workspace action was created');
 },{storeFactory:dir=>(store=new AgentStore(dir)),nativeAdapterForOpen:opts=>{tokens.set(opts.agentId,opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN);return undefined;}});
});

for(const enabled of [false,true,'muted','attention'])test(`Assistant check aggregates completion and planted issue, persists dedup and respects notifications=${enabled}`,options,t=>{
 let store;return withFixture(t,async f=>{
  const app=await assistant(f),chat=await f.createChat('Launch'),completed=await f.createIdleAgent(chat,'Delivery'),broken=await f.createIdleAgent(chat,'Inspection');
  f.ok(await f.api('PATCH','/api/workspace/preferences',{notifications:{directResponses:enabled!==false,broadcasts:false}}));
  f.ok(await f.api('PATCH',`/api/branches/engine/agents/${app.agentId}`,{title:'Pine Partner',expectedTitle:app.title}));
  const alerts=enabled===true;
  if(typeof enabled==='string')f.ok(await f.api('PUT',`/api/branches/engine/notification-settings/agent/${app.agentId}`,{mode:enabled}));
  // These are real tracked task outcomes, not fabricated successful Run statuses.
  const coordination=new CoordinationV3Store(store.sqlite);
  f.plans.set(completed.id,[{output:false,run:async s=>{f.ok(await f.tool(s,'ponderosa_update_request',{kind:'completed',text:'Report delivered and verified'}));}}]);
  f.plans.set(broken.id,[{output:false,run:async s=>{f.ok(await f.tool(s,'ponderosa_update_request',{kind:'failed',text:'Planted issue: release checklist is missing'}));}}]);
  const receipts=coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{recipientAgentId:completed.id,payload:{text:'Deliver report'},lifetime:{kind:'indefinite'}},{recipientAgentId:broken.id,payload:{text:'Inspect release'},lifetime:{kind:'indefinite'}}]});
  await until(()=>receipts.requestIds.every(id=>['completed','failed'].includes(coordination.getRequest(id)?.state)),'real terminal task outcomes');
  const colleague=f.ok(await f.api('POST',`/api/branches/engine/projects/${app.projectId}/agents`,{title:'Same Project colleague',engine:'codex',conversationId:app.chatId,idempotencyKey:randomUUID()}));
  f.plans.set(colleague.id,[{output:false,run:async s=>{f.ok(await f.tool(s,'ponderosa_update_request',{kind:'completed',text:'Same Project work is also finished'}));}}]);
  const own=coordination.coordinate({projectId:app.projectId,conversationId:app.chatId,actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{recipientAgentId:colleague.id,payload:{text:'Finish local work'},lifetime:{kind:'indefinite'}}]});
  await until(()=>coordination.getRequest(own.requestIds[0])?.state==='completed','same-Project colleague result');

  const {BranchStore}=await import('@ponderosa/agents'),branches=new BranchStore(store.sqlite,coordination),trigger=branches.trigger(app.branchId);
  const standing='Use the audit tone for the scheduled digest.';
  const definition=branches.version(app.branchId,app.versionId);
  f.ok(await f.api('PATCH',`/api/branches/engine/agents/${app.agentId}`,{role:standing,expectedRole:app.role}));
  assert.deepEqual(branches.trigger(app.branchId),trigger);
  const confirmed=f.ok(await f.api('GET','/api/branches/assistant')).app;
  assert.equal(confirmed.versionId,app.versionId);
  assert.equal(confirmed.bindingRevisionId,app.bindingRevisionId);
  assert.equal(confirmed.settingsRevision,app.settingsRevision);
  assert.equal(branches.versions(app.branchId).length,1);
  let digest;f.plans.set(app.agentId,[{output:false,run:async (s,input)=>{
   const run=coordination.activeAgentRun(app.agentId);
   const packet=store.getProviderInput(run.id,true);
   assert.ok(packet.exactSystemPrompt.includes(standing));
   assert.ok(input.prompt.includes(definition.definition.steps[0].instructions));
   const [requestId]=coordination.requestIdsAttachedToRun(run.id,app.agentId);
   assert.ok(requestId);
   assert.equal(coordination.getRequest(requestId).recipientAgentId,app.agentId);
   digest=f.ok(await f.tool(s,'ponderosa_assistant_check',{}));assert.equal(digest.published,true);
   f.plans.set(completed.id,[{output:false,run:async worker=>{f.ok(await f.tool(worker,'ponderosa_update_request',{kind:'completed',text:'Additional work finished after the digest'}));}}]);
   const extra=coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{recipientAgentId:completed.id,payload:{text:'Follow-up task'},lifetime:{kind:'indefinite'}}]});
   await until(()=>coordination.getRequest(extra.requestIds[0])?.state==='completed','new activity after digest');
   // Source-time regressions cannot reorder the monotonic observation index.
   store.sqlite.prepare("UPDATE assistant_status_sources SET observed_at='1900-01-01T00:00:00.000Z' WHERE source_id=?").run(extra.requestIds[0]);
   for(let i=0;i<30;i++)assert.equal(f.ok(await f.tool(s,'ponderosa_assistant_check',{})).published,false);
   f.ok(await f.tool(s,'ponderosa_update_request',{kind:'completed',text:'Scheduled check finished.'}));
  }}]);
  branches.triggers.updateTriggerDefinition(trigger.id,{nextFireAt:new Date(Date.now()-1).toISOString()});
  await until(()=>digest,'automatic scheduled digest',20000);
  await until(()=>store.sqlite.prepare("SELECT 1 FROM branch_executions WHERE branch_id=? AND state='completed'").get(app.branchId),'scheduled report execution completes',20000);
  const report=JSON.parse(store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(digest.communicationId).payload_json);
  assert.match(report.communication.text,/Completed.*Report delivered and verified/s);assert.match(report.communication.text,/Issue.*Planted issue: release checklist is missing/s);assert.equal(report.assistantSources.length,3);assert.match(report.communication.text,/Same Project work is also finished/);
  const notices=f.ok(await f.api('GET','/api/branches/engine/notifications')).items.filter(n=>n.communicationEventId===digest.communicationId);assert.equal(notices.length,alerts?1:0);if(alerts)assert.equal(notices[0].title,'Pine Partner');
  const projection=f.ok(await f.api('POST','/api/branches/engine/notifications/projection',{projectIds:[app.projectId],conversationIds:[app.chatId]}));assert.equal(projection.conversations[app.chatId].quietUnreadCount??0,alerts?0:1,'quiet unread activity is preserved without alert tags');

  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_report_sources WHERE speaker_agent_id=?').get(app.agentId).n,3);
  f.ok(await f.api('POST','/api/branches/engine/notifications/read-visible',{communicationEventIds:[digest.communicationId]}));
  const read=f.ok(await f.api('POST','/api/branches/engine/notifications/projection',{projectIds:[app.projectId],conversationIds:[app.chatId]}));assert.equal(read.conversations[app.chatId].quietUnreadCount??0,0);assert.equal(read.conversations[app.chatId].totalCount,0);
  // Interval elapsed/restart: source receipts still prevent the same report.
  store.sqlite.prepare("UPDATE assistant_report_sources SET reported_at='2000-01-01T00:00:00.000Z'").run();await f.reopen();
  await run(f,store,app,async s=>{const next=f.ok(await f.tool(s,'ponderosa_assistant_check',{}));assert.equal(next.published,true);assert.equal(next.sources.length,1,'only the deferred new task is reported after restart');assert.equal(f.ok(await f.tool(s,'ponderosa_assistant_check',{})).published,false);});
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE json_extract(payload_json,'$.assistantSources') IS NOT NULL").get().n,2);
  const version=f.ok(await f.api('GET',`/api/branches/${app.branchId}/versions/${app.versionId}`));assert.equal(app.everyMs,600000);assert.equal(version.definition.steps[0].requireUserCommunication,false);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('direct milestone links exact outcomes, survives interrupted publication and deduplicates the mixed digest',options,t=>{
 let store, interrupt=false, interrupted=false;
 const webDist=process.env.PONDEROSA_TEST_ASSISTANT_SUMMARY_WEB_DIST;
 return withFixture(t,async f=>{
  const app=await assistant(f), chat=await f.createChat('Summary evidence');
  const restrictedChat=await f.createChat('Private summary evidence');
  const makeResult=async (chat,label,text,apiPrefix='/api')=>{
   const coordination=new CoordinationV3Store(store.sqlite);
   const worker=f.ok(await f.api('POST',`${apiPrefix}/projects/${chat.projectId}/agents`,{
    title:label,engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID(),
   }));
   f.plans.set(worker.id,[{output:false,run:async session=>{
    f.ok(await f.tool(session,'ponderosa_update_request',{text}));
   }}]);
   const {requestIds:[requestId]}=coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,
    actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,
      lifetime:{kind:'indefinite'},payload:{text:label}}]});
   await f.settled(worker.id,[],apiPrefix);
   const row=coordination.getRequest(requestId);
   assert.equal(row?.state,'completed');
   return {requestId,version:row.version};
  };
  const exactInline='First source exact outcome\n~~~\n![Inactive image](https://example.invalid/image)';
  const exactDownload=('Second source exact outcome\n'+'Extended verification. '.repeat(760)).trimEnd();
  const [first,second,fresh,restricted]=await Promise.all([
   makeResult(chat,'First source',exactInline),
   makeResult(chat,'Second source',exactDownload),
   makeResult(chat,'Fresh source','Fresh source terminal result'),
   makeResult(restrictedChat,'Restricted source','Private outcome must stay in its Chat'),
  ]);
  const branchResult=await makeResult({id:app.chatId,projectId:app.projectId},'Branch source','Branch source exact outcome','/api/branches/engine');
  await restrict(f,`/api/conversations/${restrictedChat.id}/capabilities`,[CAPABILITY_IDS.workspaceRead]);
  const ledger=()=>store.sqlite.prepare('SELECT source_key key, communication_id id FROM assistant_report_sources WHERE speaker_agent_id=? ORDER BY source_key').all(app.agentId);
  const summary=await run(f,store,app,async session=>{
   const message={intent:'direct_to_user',text:'Summary evidence · Compared both outputs and verified the sample.',terminalResults:[first,second,branchResult],idempotencyKey:'exact-summary'};
   const invalid=await f.tool(session,'ponderosa_message',{...message,terminalResults:[{...first,version:first.version+1}]});
   assert.equal(invalid.status,409);
   assert.equal((await f.tool(session,'ponderosa_message',{...message,terminalResults:[first,restricted]})).status,409);
   store.sqlite.exec("CREATE TEMP TRIGGER interrupt_summary BEFORE INSERT ON assistant_report_sources BEGIN SELECT RAISE(ABORT,'fixture interrupted coverage'); END");
   try {
    assert.equal((await f.tool(session,'ponderosa_message',message)).status,409);
    assert.equal(store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE json_type(payload_json,'$.terminalResults')='array'").get().n,0);
    assert.deepEqual(ledger(),[]);
   } finally {
    store.sqlite.exec('DROP TRIGGER interrupt_summary');
   }
   interrupt=true;
   let firstReply;
   try {
    firstReply=f.ok(await f.tool(session,'ponderosa_message',message));
    assert.equal(firstReply.recovering,true);
    assert.equal(ledger().length,3);
    assert.equal(store.getCommunicationEvent(app.projectId,firstReply.eventId),undefined);
   } finally {
    interrupt=false;
   }
   const retry=f.ok(await f.tool(session,'ponderosa_message',message));
   assert.equal(retry.eventId,firstReply.eventId);
   assert.equal(retry.replayed,true);
   assert.equal((await f.tool(session,'ponderosa_message',{...message,terminalResults:[first,fresh]})).status,409);
   assert.equal((await f.tool(session,'ponderosa_message',{...message,idempotencyKey:'duplicate-summary'})).status,409);
   return firstReply.eventId;
  });
  assert(interrupted);
  const covered=ledger();
  assert.equal(covered.length,3);
  assert(covered.every(row=>row.id===summary));
  await f.reopen();
  assert.deepEqual(ledger(),covered);
  const digest=await run(f,store,app,async session=>f.ok(await f.tool(session,'ponderosa_assistant_check',{})));
  assert.deepEqual(digest.sources,[`request:${fresh.requestId}:${fresh.version}`]);
  const messages=(await f.detail(app.agentId,'/api/branches/engine')).messages;
  const direct=messages.filter(item=>item.communicationEventId===summary);
  assert.equal(direct.length,1);
  assert(!direct[0].text.includes(exactInline));
  assert.match(direct[0].text,/Summary evidence · Compared both outputs and verified the sample/);
  assert.match(direct[0].text,/focus=request%3A/);
  const href=direct[0].text.match(/\[Verified result \d+\]\(([^)]*\/download)\)/)?.[1];
  assert(href);
  assert.equal(f.ok(await f.api('GET',href)),exactDownload);
  const digestNotice=messages.filter(item=>item.communicationEventId===digest.communicationId);
  assert.equal(digestNotice.length,1);
  assert.match(digestNotice[0].text,/Fresh source terminal result/);
  assert.doesNotMatch(JSON.stringify(messages),/Private outcome must stay in its Chat/);
  assert.equal(ledger().length,4);

  if(webDist){
   const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
   const origin=await f.listen();
   const browser=await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE??'/usr/bin/google-chrome',headless:true});
   try {
    const context=await browser.newContext({serviceWorkers:'block'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=await context.newPage();
    const previews=[];
    context.on('request',request=>{
     const url=new URL(request.url());
     if(url.pathname.endsWith('/files/view') || url.pathname.includes('/workspace-files/') || url.searchParams.get('workspace')?.includes('/files/view')) previews.push(request.url());
    });
    await page.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
    const frames=page.locator('[data-assistant-layout] .chat-message-frame');
    const report=frames.filter({hasText:'Compared both outputs and verified the sample'});
    await report.waitFor();
    assert.equal(await report.count(),1);
    assert.equal(await report.locator('pre').count(),0);
    assert.equal(await report.getByRole('img',{name:'Inactive image'}).count(),0);
    const link=report.getByRole('link',{name:/Verified result/}).and(report.locator('a[href$="/download"]'));
    assert.equal(await link.getAttribute('href'),href);
    const [download]=await Promise.all([page.waitForEvent('download'),link.click()]);
    assert.equal(await download.failure(),null);
    const requestTrace=direct[0].text.match(/\[Verified result \d+\]\((\/projects\/[^)]*)\)/)?.[1];
    assert(requestTrace,direct[0].text);
    const traceLink=report.getByRole('link',{name:/Verified result/}).and(report.locator('a[href^="/projects/"]'));
    await Promise.all([page.waitForURL(origin+requestTrace),traceLink.click()]);
    assert.equal(new URL(page.url()).searchParams.get('focus'),`request:${first.requestId}`);
    await page.goBack();
    await report.waitFor();
    const [,branchLabel,branchTrace]=direct[0].text.match(/\[(Verified result \d+)\]\((\/branches\?[^)]*)\)/)??[];
    assert(branchTrace);
    const branchLink=report.getByRole('link',{name:branchLabel,exact:true});
    await Promise.all([page.waitForURL(origin+branchTrace),branchLink.click()]);
    const branchDestination=new URL(page.url());
    assert.equal(branchDestination.searchParams.get('branch'),app.branchId);
    assert.equal(branchDestination.searchParams.get('chat'),app.chatId);
    const branchWorkspace=new URL(branchDestination.searchParams.get('workspace'),origin);
    assert.equal(branchWorkspace.searchParams.get('focus'),`request:${branchResult.requestId}`);
    assert.deepEqual(previews,[]);
    await page.goBack();
    await report.waitFor();
    assert.equal(await frames.filter({hasText:'Fresh source terminal result'}).count(),1);
    assert.equal(await frames.filter({hasText:'Private outcome must stay in its Chat'}).count(),0);
    console.log('Mounted Assistant opened both exact Request traces without file previews and downloaded the verified result.');
   } finally {
    await browser.close();
   }
  }
  const backedResult=await makeResult(chat,'Artifact-backed summary source','Outcome preserved in the inline document');
  const backedId=await run(f,store,app,async session=>{
   const message={intent:'direct_to_user',text:'Detailed summary. '.repeat(960),terminalResults:[backedResult],idempotencyKey:'backed-summary'};
   const conflict=await f.tool(session,'ponderosa_message',{...message,document:{title:'Separate file',content:'Separate file contents'}});
   assert.equal(conflict.status,400);
   assert.equal(ledger().length,4);
   return f.ok(await f.tool(session,'ponderosa_message',message)).eventId;
  });
  const backed=(await f.detail(app.agentId,'/api/branches/engine')).messages.find(row=>row.communicationEventId===backedId);
  assert.equal(backed.document.presentation,'inline');
  const contents=f.ok(await f.api('GET',backed.document.downloadUrl));
  assert.match(contents,/Verified result 1[\s\S]*Detailed summary/);
  assert.doesNotMatch(contents,/Outcome preserved in the inline document/);
  assert.equal(ledger().filter(row=>row.id===backedId).length,1);
 },{webDist,storeFactory:dir=>{
  store=new AgentStore(dir);
  const append=store.appendCommunicationEvent.bind(store);
  store.appendCommunicationEvent=event=>{
   if(interrupt && event.text.includes('Compared both outputs and verified the sample')){
    interrupted=true;
    throw Error('fixture interrupted summary publication');
   }
   return append(event);
  };
  return store;
 }});
});

test('default ten-minute automation skips the provider without changes, and its interval is configurable',options,t=>{
 let store;return withFixture(t,async f=>{
  const app=await assistant(f);
  // Advance only the source's due marker; the live schedule service and scheduler do the rest.
  const {BranchStore}=await import('@ponderosa/agents'),branches=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
  const trigger=branches.trigger(app.branchId);assert.equal(trigger.sourceConfig.everyMs,600000);
  branches.triggers.updateTriggerDefinition(trigger.id,{nextFireAt:new Date(Date.now()-1).toISOString()});
  await until(()=>store.sqlite.prepare("SELECT 1 FROM trigger_occurrences WHERE branch_id=? AND json_extract(provenance_json,'$.assistantCheck')='quiet'").get(app.branchId),'quiet automatic check completes',20000);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM branch_executions WHERE branch_id=?").get(app.branchId).n,0);
  assert.equal(f.turns.filter(turn=>turn.agentId===app.agentId).length,0);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE json_extract(payload_json,'$.assistantSources') IS NOT NULL").get().n,0);
  const changed=f.ok(await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:true,everyMs:1200000}));assert.equal(changed.everyMs,1200000);assert.equal(branches.trigger(app.branchId).sourceConfig.everyMs,1200000);
  assert.equal((await f.api('POST','/api/agent-workspace',{operation:'projects'})).status,401);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('workspace schema upgrade refuses hybrid predecessors and preserves malformed state',async()=>{
 const {mkdtempSync,mkdirSync,readFileSync,readdirSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),path=await import('node:path'),{createRequire}=await import('node:module');
 const require=createRequire(new URL('../../apps/server/package.json',import.meta.url)),Database=require('better-sqlite3');
 for(const scenario of ['hybrid predecessor','missing one table']){
  const root=mkdtempSync(path.join(tmpdir(),'assistant-state-upgrade-')),state=path.join(root,'data'),folder=path.join(root,'work');mkdirSync(folder);
  try{
   let store=new AgentStore(state);const chat=store.createProject({label:'Preserved Project',chatOwned:true,hostPath:folder,defaultEngine:'codex'});store.close();
   const db=new Database(path.join(state,'ponderosa.db'));
   db.exec(scenario==='hybrid predecessor'?"DROP TRIGGER assistant_status_communication; DROP TRIGGER assistant_status_request; DROP TRIGGER assistant_status_run; DROP TABLE assistant_status_sources; DROP TABLE assistant_report_scan; DROP TABLE assistant_report_sources; DROP TABLE workspace_agent_actions; DELETE FROM sqlite_sequence WHERE name='assistant_status_sources'":'DROP TABLE assistant_report_scan');
   if(scenario==='hybrid predecessor'){
    // Deliberately retain 0031+ objects: this is a hybrid, not a published 0028 prefix.
    db.exec('DROP TABLE agent_pause_recoveries; DROP TABLE agent_run_pauses');
    db.prepare('DELETE FROM _schema_version WHERE name IN (?,?)').run('0030_agent_run_pauses.sql','0029_assistant_workspace.sql');
   }
   db.close();
   const snapshot=()=>JSON.stringify(readdirSync(state).filter(name=>name.endsWith('.db')||name.endsWith('.json')||name.includes('layout-version')).sort().map(name=>[name,readFileSync(path.join(state,name)).toString('base64')]));const before=snapshot();
   assert.throws(()=>new AgentStore(state));assert.equal(snapshot(),before);
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});

test('bundled MCP forwards every workspace tool through the dedicated Run-capability endpoint',options,async()=>{
 const {createServer}=await import('node:http'),{spawn}=await import('node:child_process'),{createInterface}=await import('node:readline'),{once}=await import('node:events'),{fileURLToPath}=await import('node:url');
 const {PONDEROSA_WORKSPACE_TOOLS,PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL,PONDEROSA_WORKSPACE_MANAGE_TOOL}=await import('@ponderosa/core'),{encodeSessionTools}=await import('../../packages/engines/dist/ponderosa-mcp-contract.js');
 const workspaceTools = [...PONDEROSA_WORKSPACE_TOOLS, PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL, PONDEROSA_WORKSPACE_MANAGE_TOOL];
 const requests=[],pending=new Map();let child,exited;
 const server=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);requests.push({url:req.url,authorization:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks).toString())});res.setHeader('content-type','application/json');res.end(JSON.stringify({forwarded:true}));});
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  child=spawn(process.execPath,[fileURLToPath(new URL('../../packages/engines/dist/ponderosa-mcp.js',import.meta.url))],{env:{PATH:process.env.PATH,PONDEROSA_AGENT_MESSAGE_URL:`http://127.0.0.1:${server.address().port}/api/agent-messages`,PONDEROSA_AGENT_MESSAGE_TOKEN:'inert-test-only',PONDEROSA_AGENT_TOOL_DEFINITIONS:encodeSessionTools(workspaceTools)},stdio:['pipe','pipe','pipe']});exited=once(child,'exit');let errors='';child.stderr.on('data',b=>{errors+=b;});
  createInterface({input:child.stdout}).on('line',line=>{const value=JSON.parse(line);pending.get(value.id)?.(value);});
  const rpc=(id,method,params)=>new Promise(resolve=>{pending.set(id,resolve);child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
  const list=await rpc('list','tools/list');assert.deepEqual(list.result.tools.map(t=>t.name),workspaceTools.map(t=>t.name.replace('ponderosa_','')));
  for(const tool of workspaceTools){const response=await rpc(tool.name,'tools/call',{name:tool.name.replace('ponderosa_',''),arguments:{fixtureMarker:tool.name}});assert.notEqual(response.result.isError,true);}
  assert.deepEqual(requests.map(r=>r.body.operation),['projects','chat_status','create_chat','start_work','check','delete_chats','manage']);assert.ok(requests.every(r=>r.url==='/api/agent-workspace'&&r.authorization==='Bearer inert-test-only'));assert.deepEqual(requests.map(r=>r.body.fixtureMarker),workspaceTools.map(t=>t.name));assert.equal(errors,'');
  child.stdin.end();await exited;child=undefined;
 }finally{if(child){child.kill();await exited;}server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('Assistant exists before page initialization; explicit speaker move is compare-and-set and survives restart',options,t=>withFixture(t,async f=>{
 const initial=f.ok(await f.api('GET','/api/branches/assistant'));assert.equal(initial.enabled,true);assert.equal(initial.app.speaker,true);
 const original=initial.app,identity={agentId:original.agentId,branchId:original.branchId};
 assert.deepEqual((await assistant(f)).agentId,identity.agentId,'Opening Assistant does not provision another workflow');
 const branch=f.ok(await f.api('POST','/api/branches',{name:'Moved speaker workflow',idempotencyKey:randomUUID()}));
 const chat=f.ok(await f.api('POST',`/api/branches/${branch.id}/chats`,{label:'Moved speaker',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
 const agent=f.ok(await f.api('POST',`/api/branches/engine/projects/${chat.projectId}/agents`,{title:'New speaker',engine:'codex',conversationId:chat.id}));
 assert.equal((await f.api('POST','/api/branches/assistant/speaker',{agentId:agent.id,expectedSpeakerId:null})).status,409);
 const moved=f.ok(await f.api('POST','/api/branches/assistant/speaker',{agentId:agent.id,expectedSpeakerId:original.agentId}));assert.equal(moved.app.agentId,agent.id);
 assert.equal(f.ok(await f.api('GET',`/api/branches/output-apps/${original.agentId}`)).speaker,false);
 assert.equal(f.ok(await f.api('GET',`/api/branches/${original.branchId}/trigger`)).enabled,false);
 await f.reopen();assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,agent.id);
 f.ok(await f.api('PATCH',`/api/branches/engine/agents/${agent.id}`,{model:null}));assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).app.agentId,agent.id);
}));


test('Assistant Name uses canonical validation, exact independent conflict checks and survives reinitialization/restart',options,t=>withFixture(t,async f=>{
 const app=await assistant(f),path=`/api/branches/engine/agents/${app.agentId}`;
 const old=f.ok(await f.api('GET',path)).agent;
 for(const title of ['', '   ', 'Bad\u0001Name', 'Line\nBreak'])assert.equal((await f.api('PATCH',path,{title,expectedTitle:old.title})).status,400);
 const name='Pine Partner Λ '+ 'Long Name '.repeat(30).trim();
 const renamed=f.ok(await f.api('PATCH',path,{title:name,expectedTitle:old.title}));assert.equal(renamed.title,name);assert.equal(renamed.id,app.agentId);assert.notEqual(renamed.handle,old.handle);
 const rejected=await f.api('PATCH',path,{title:'Stale Editor',expectedTitle:old.title});assert.equal(rejected.status,409);
 assert.equal((await f.api('PATCH',path,{expectedTitle:name})).status,400);
 const restored=f.ok(await f.api('PATCH',path,{title:old.title,expectedTitle:name}));assert.notEqual(restored.handle,old.handle,'Old mention handles remain reserved');
 f.ok(await f.api('PATCH',path,{title:'Pine Partner',expectedTitle:restored.title}));
 assert.equal((await assistant(f)).title,'Pine Partner');await f.reopen();
 const reopened=await assistant(f);assert.equal(reopened.title,'Pine Partner');assert.equal(reopened.agentId,app.agentId);assert.equal(reopened.chatId,app.chatId);
}));

test('normal Assistant reply covers the exact result before a native replay and restart', options, async t => {
  let store, rootId, completeWorker, terminal, nativeReplay;
  const waitForEditorial = new Promise(resolve => { completeWorker = resolve; });
  const workerText = 'Worker-only trace: verified the Friday fare and fare rules.';
  const editorialText = 'Flights · Verified the Friday fare and checked the fare rules.';
  await withFixture(t, async f => {
    const app = await assistant(f);
    rootId = app.agentId;
    f.plans.set(rootId, [{hold:true, output:false}]);
    f.ok(await f.api('POST', `/api/branches/engine/agents/${rootId}/messages`,
      {text:'Please report the checked itinerary here.',idempotencyKey:'flights-milestone-root'}));
    const josh = await until(() => f.sessions.get(rootId) && f.turns.some(turn=>turn.agentId===rootId) &&
      f.sessions.get(rootId), 'foreground Assistant held');
    try {
      const {task} = f.ok(await f.api('POST','/api/branches/assistant/tasks',
        {text:'Verify the Friday itinerary',idempotencyKey:'flights-milestone-task'},
        {'x-ponderosa-assistant':rootId}));
      const reference = await until(() => terminal, 'terminal result saved before native publication');
      assert.equal((await f.tool(josh,'ponderosa_message',{text:editorialText,terminalResults:[reference]})).status,409);
      const {task:verified} = f.ok(await f.tool(josh,'ponderosa_assistant_task',{operation:'update',
        taskId:task.id,revision:task.revision,patch:{result:editorialText}}));
      const promise = 'I will report the verified itinerary after review.';
      assert.equal((await f.tool(josh,'ponderosa_message',{text:promise,terminalResults:[reference]})).status,409);
      const reply = f.ok(await f.tool(josh,'ponderosa_message',{text:editorialText,terminalResults:[reference]}));
      const key = `task-result:${task.id}:${verified.resultVerification.receiptId}`;
      const coverage = () => store.sqlite.prepare('SELECT communication_id id FROM assistant_report_sources WHERE speaker_agent_id=? AND source_key=?').get(rootId,key);
      assert.deepEqual(coverage(), {id:reply.eventId});
      const readDelivery = async () => {
        const {deliveries} = f.ok(await f.tool(josh,'ponderosa_assistant_task',{operation:'get',taskId:task.id}));
        assert.equal(deliveries[0].communicationEventId,reply.eventId);
        assert.equal(deliveries[0].result,editorialText);
      };
      await readDelivery();
      store.sqlite.prepare("UPDATE runtime_communications SET payload_json=json_remove(payload_json,'$.assistantResultText') WHERE id=?").run(reply.eventId);
      await readDelivery();
      completeWorker();
      await until(() => nativeReplay, 'identical native result replay reached its adapter');
      assert(nativeReplay.success,nativeReplay.text);
      assert.equal(JSON.parse(nativeReplay.text).replayed,true);
      const verify = async () => {
        const entries = (await f.detail(rootId,'/api/branches/engine')).messages;
        assert.equal(entries.filter(row=>row.text.includes(editorialText)).length,1);
        assert(!entries.some(row=>row.text.includes(workerText)));
        assert.deepEqual(coverage(), {id:reply.eventId});
      };
      await verify();
      josh.finish();
      await f.settled(rootId,[], '/api/branches/engine');
      await f.reopen();
      await verify();
    } finally {
      completeWorker();
    }
  }, {
    storeFactory:directory => store = new AgentStore(directory),
    providerRunPlan:({agentId,input}) => agentId !== rootId && input.prompt.includes('Verify the Friday itinerary')
      ? {output:false,run:async session => {
        const coordination = new CoordinationV3Store(store.sqlite);
        await until(() => coordination.activeAgentRun(agentId)?.promptInjectionState === 'injected',
          'worker provider input acknowledged');
        const run = store.sqlite.prepare(`SELECT r.id,r.fencing_token fence,p.execution_id executionId
          FROM scheduler_runs r JOIN provider_inputs p ON p.scheduler_run_id=r.id
          WHERE r.agent_id=? AND r.status='running'`).get(agentId);
        const [requestId] = coordination.requestIdsAttachedToRun(run.id,agentId);
        const updateId = randomUUID();
        const {version} = coordination.updateRequest({requestId,updateId,kind:'completed',actor:{kind:'agent',id:agentId},
          runAuthorization:{runId:run.id,agentId,fencingToken:run.fence},
          payload:{text:workerText,executionId:run.executionId,canonicalHandoff:true}});
        terminal = {requestId,version};
        await waitForEditorial;
        nativeReplay = await session.tool('ponderosa_update_request',{requestId,updateId,text:workerText});
      }} : undefined,
  });
});

test('Assistant Chat deletion uses one exact Decision and resumes the approved batch after restart', options, async t => {
 const webDist = process.env.PONDEROSA_TEST_ASSISTANT_DELETION_WEB_DIST;
 let store;
 await withFixture(t, async f => {
  const app = await assistant(f);
  const [single, first, second, stale, declined, pending, untouched, queued, queuedSibling] = await Promise.all(
   ['Single', 'Batch first', 'Batch second', 'Stale review', 'Declined', 'Unanswered', 'Unrelated', 'Queued change', 'Queued sibling'].map(title => f.createChat(title)));
  const affected = await f.createIdleAgent(first, 'Reviewed Agent');
  const queuedAgent = await f.createIdleAgent(queued, 'Queued worker');
  const decisionUrl = id => `/api/branches/engine/decisions/${id}/respond`;
  const decisionStatus = id => `/api/branches/engine/decisions?id=${id}`;
  const batchId = id => 'assistant-chat-deletion:' + id;
  const createPlan = (session, chats, key = randomUUID()) =>
   f.tool(session, 'ponderosa_workspace_delete_chats', { chatIds: chats.map(chat => chat.id), idempotencyKey: key });
  let plans;
  await run(f, store, app, async session => {
   const key = randomUUID();
   const batch = f.ok(await createPlan(session, [first, second], key));
   assert.equal(batch.state, 'awaiting_approval');
   assert.deepEqual(f.ok(await createPlan(session, [second, first], key)), batch);
   assert.equal((await createPlan(session, [untouched], key)).status, 409);
   assert.equal((await createPlan(session, [{ id: app.chatId }])).status, 409);
   plans = { batch, single: f.ok(await createPlan(session, [single])),
    stale: f.ok(await createPlan(session, [stale, untouched])), declined: f.ok(await createPlan(session, [declined])),
    pending: f.ok(await createPlan(session, [pending])),
    queued: f.ok(await createPlan(session, [queued, queuedSibling])) };
  });
  const [decision] = f.ok(await f.api('GET', decisionStatus(plans.batch.decisionId)));
  assert.equal(decision.blocking, false);
  assert.equal(decision.allowOther, false);
  assert.deepEqual(decision.options.map(x => x.id), ['approve', 'decline']);
  assert.equal(decision.approvalScope.kind, 'assistant_chat_deletion');
  for (const id of [first.id, second.id, affected.id]) assert.ok(decision.context.includes(id));
  assert.match(decision.context, /Reviewed Agent/);
  const inbox = '/api/branches/engine/notifications';
  const open = await f.api('GET', inbox);
  assert.equal(f.ok(open).items.filter(item => item.decision?.id === decision.id).length, 1);
  assert.equal(f.ok(open).openActionCount, 6);
  for (const chat of [single, first, second, stale, declined, pending]) assert.equal(store.getConversationDeletionReceipt(chat.id), undefined);

  await run(f, store, app, async session => {
   const known = f.ok(await f.tool(session, 'ponderosa_workspace_chat_status', { chatId: untouched.id }));
   assert.equal(known.chat.id, untouched.id, 'pending deletion Decisions do not block unrelated work');
  });
  assert.equal((await f.api('POST', '/api/decisions/' + decision.id + '/respond', { optionId: 'approve' })).status, 404);
  f.ok(await f.api('POST', decisionUrl(plans.declined.decisionId), { optionId: 'decline' }));
  const staleWorker = await f.createIdleAgent(stale, 'Joined after review');
  f.ok(await f.api('POST', decisionUrl(plans.stale.decisionId), { optionId: 'approve' }));
  await until(() => store.sqlite.prepare("SELECT 1 FROM chat_deletion_batch_members WHERE batch_id=? AND refusal IS NOT NULL").get(batchId(plans.stale.decisionId)), 'changed membership refused');
  assert.ok(store.getAgent(staleWorker.id));
  assert.equal(store.getConversationDeletionReceipt(stale.id), undefined);
  assert.equal(store.getConversationDeletionReceipt(untouched.id), undefined, 'one stale member refuses the whole batch');

  const queuedSource = randomUUID();
  new CoordinationV3Store(store.sqlite).enqueueMessageActivation({
   projectId: queued.projectId, agentId: queuedAgent.id, scopeKey: 'conversation:' + queued.id,
   messageId: queuedSource, kind: 'ordinary', dispatchPolicy: 'next_run', payload: { text: 'New queued work after review' },
   now: '2090-01-01T00:00:00.000Z',
  });
  await run(f, store, app, async session => assert.equal((await createPlan(session, [queued])).status, 409));
  f.ok(await f.api('POST', decisionUrl(plans.queued.decisionId), { optionId: 'approve' }));
  await until(() => store.sqlite.prepare("SELECT count(*) n FROM chat_deletion_batch_members WHERE batch_id=? AND refusal LIKE '%queued work%'")
   .get(batchId(plans.queued.decisionId)).n === 2, 'post-review queued work refused the entire batch');
  for (const chat of [queued, queuedSibling]) assert.equal(store.getConversationDeletionReceipt(chat.id), undefined);
  assert.ok(store.getAgent(queuedAgent.id));

  if (webDist) {
   const origin = await f.listen();
   const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
   const browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE ?? '/usr/bin/google-chrome', headless: true });
   try {
    for (const width of [390, 1440]) {
     const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390, serviceWorkers: 'block' });
     await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
     const page = await context.newPage();
     await page.goto(origin + '/assistant', { waitUntil: 'domcontentloaded' });
     const card = page.getByRole('region', { name: 'Decision', exact: true }).filter({ hasText: single.id });
     const approve = card.getByRole('button', { name: 'Approve', exact: true });
     await approve.waitFor({ timeout: 12_000 });
     assert.ok(await card.getByRole('button', { name: 'Decline', exact: true }).isVisible());
     if (width === 1440) {
      const [posted] = await Promise.all([
       page.waitForResponse(response => new URL(response.url()).pathname === decisionUrl(plans.single.decisionId)),
       approve.click(),
      ]);
      assert.equal(posted.status(), 200);
      assert.deepEqual(posted.request().postDataJSON(), { optionId: 'approve' });
     }
     t.diagnostic(`Mounted exact Assistant Decision at ${width}px`);
     await context.close();
    }
   } finally { await browser.close(); }
  } else f.ok(await f.api('POST', decisionUrl(plans.single.decisionId), { optionId: 'approve' }));
  await until(() => store.getConversationDeletionReceipt(single.id)?.serverCleanupCompleted, 'single Chat removed');
  store.sqlite.exec(`CREATE TEMP TRIGGER hold_assistant_delete BEFORE INSERT ON chat_deletion_batches
    WHEN NEW.id='${batchId(decision.id)}' BEGIN SELECT RAISE(ABORT,'controlled interruption before batch admission'); END`);
  const authorized = f.ok(await f.api('POST', decisionUrl(decision.id), { optionId: 'approve' }));
  assert.equal(authorized.response.optionId, 'approve');
  assert.equal(store.getConversationDeletionReceipt(first.id), undefined);
  assert.equal(store.getConversationDeletionReceipt(second.id), undefined);
  await f.reopen();
  await until(() => [first, second].every(chat => store.getConversationDeletionReceipt(chat.id)?.serverCleanupCompleted), 'approved batch recovered on startup');
  const replay = f.ok(await f.api('POST', decisionUrl(decision.id), { optionId: 'approve' }));
  assert.deepEqual(replay.response, authorized.response);
  assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM chat_deletion_batch_members WHERE batch_id=?').get(batchId(decision.id)).n, 2);
  for (const chat of [stale, declined, pending, untouched, queued, queuedSibling]) assert.ok(store.getConversation(chat.id));
  assert.equal(store.getAgent(affected.id), undefined);
  const completion = await until(async () => f.ok(await f.api('GET', inbox)).items
   .filter(item => item.dedupeKey === 'chat-deletion-batch:' + batchId(decision.id)).length || false, 'completion notice');
  assert.equal(completion, 1);
  const after = f.ok(await f.api('GET', inbox));
  assert.equal(after.openActionCount, 1);
  assert.equal(after.items.find(item => item.kind === 'decision').decision.id, plans.pending.decisionId);
  await run(f, store, app, async session => {
   const result = f.ok(await f.tool(session, 'ponderosa_workspace_delete_chats', { decisionId: decision.id }));
   assert.equal(result.decisionId, decision.id);
   assert.ok(result.batch.items.every(item => item.state === 'removed'));
  });
 }, { webDist, storeFactory: dir => store = new AgentStore(dir) });
});

test('Assistant and delegated Agent deletion require a plan-bound approval even with automatic permission', options, async t => {
 let store;
 await withFixture(t, async f => {
  const app = await assistant(f);
  const delegate = store.createAgent(app.projectId, { title: 'Delegated manager', engine: 'codex', conversationId: app.chatId, managerAgentId: app.agentId });
  const delegatedChild = store.createAgent(app.projectId, { title: 'Delegated child', engine: 'codex', conversationId: app.chatId, managerAgentId: delegate.id });
  const ordinaryChat = await f.createChat('Ordinary automatic permissions');
  const ordinary = await f.createIdleAgent(ordinaryChat, 'Ordinary manager');
  const ordinaryChild = await f.createIdleAgent(ordinaryChat, 'Ordinary child', ordinary.id);
  const permissions = { allowAutomaticDescendantDeletion: true, allowAutomaticDescendantReorganization: false };
  for (const [agentId, prefix] of [[app.agentId, '/api/branches/engine'], [delegate.id, '/api/branches/engine'], [ordinary.id, '/api']]) {
   f.ok(await f.api('PATCH', `${prefix}/agents/${agentId}`, { managementPermissions: permissions }));
  }
  const planDeletion = (session, targetAgentId) => f.tool(session, 'ponderosa_manage', {
   action: 'plan', idempotencyKey: randomUUID(), operations: [{ kind: 'delete_agent', targetAgentId }],
  });
  let delegatedPlan, delegatedProblem;
  f.plans.set(delegate.id, [{ output: false, run: async session => {
   try {
    const description = f.ok(await f.tool(session, 'ponderosa_manage', { action: 'describe' }));
    assert.ok(description.permissions.requiresApprovalDecision.includes('delete_agent'));
    delegatedPlan = f.ok(await planDeletion(session, delegatedChild.id));
    const early = await f.tool(session, 'ponderosa_manage', { action: 'apply', planId: delegatedPlan.planId });
    assert.equal(early.status, 409);
   } catch (error) { delegatedProblem = error; }
  } }]);
  await run(f, store, app, async session => {
   const plan = f.ok(await planDeletion(session, delegate.id));
   assert.equal(plan.approvalStatus, 'pending');
   assert.equal((await f.tool(session, 'ponderosa_manage', { action: 'apply', planId: plan.planId })).status, 409);
   f.ok(await f.tool(session, 'ponderosa_coordinate', {
    recipientAgentId: delegate.id, text: 'Review deletion of your exact child and request confirmation.',
   }));
  });
  await until(() => delegatedPlan || delegatedProblem, 'delegated destruction plan');
  if (delegatedProblem) throw delegatedProblem;
  assert.equal(delegatedPlan.approvalStatus, 'pending');
  assert.ok(store.getAgent(delegatedChild.id));
  assert.ok(store.getAgent(delegate.id));
  let delegatedResult;
  f.plans.set(delegate.id, [{ output: false, run: async session => {
   try { delegatedResult = f.ok(await f.tool(session, 'ponderosa_manage', { action: 'apply', planId: delegatedPlan.planId })); }
   catch (error) { delegatedProblem = error; }
  } }]);
  f.ok(await f.api('POST', `/api/branches/engine/decisions/${delegatedPlan.approvalDecisionId}/respond`, { optionId: 'approve' }));
  await until(() => delegatedResult || delegatedProblem, 'exact approved delegated deletion');
  if (delegatedProblem) throw delegatedProblem;
  assert.deepEqual(delegatedResult.result.deletedAgentIds, [delegatedChild.id]);
  assert.equal(store.getAgent(delegatedChild.id), undefined);
  await run(f, store, ordinary, async session => {
   assert.equal((await f.tool(session, 'ponderosa_workspace_delete_chats', {
    chatIds: [ordinaryChat.id], idempotencyKey: randomUUID(),
   })).status, undefined, 'ordinary Agent has no Assistant deletion tool in its runtime contract');
   const plan = f.ok(await planDeletion(session, ordinaryChild.id));
   assert.equal(plan.approvalDecisionId, undefined);
   const applied = f.ok(await f.tool(session, 'ponderosa_manage', { action: 'apply', planId: plan.planId }));
   assert.deepEqual(applied.result.deletedAgentIds, [ordinaryChild.id]);
  });
  assert.equal(store.getAgent(ordinaryChild.id), undefined);
 }, { storeFactory: dir => store = new AgentStore(dir) });
});

test('automatic deletion stays gated through an indirect durable workspace relay after speaker removal', options, async t => {
 let store;
 await withFixture(t, async f => {
  const app=await assistant(f), middleChat=await f.createChat('Middle relay'), leafChat=await f.createChat('Final relay');
  const middle=await f.createIdleAgent(middleChat,'Middle worker'), leaf=await f.createIdleAgent(leafChat,'Final manager');
  const child=await f.createIdleAgent(leafChat,'Protected child',leaf.id);
  f.ok(await f.api('PATCH',`/api/agents/${leaf.id}`,{managementPermissions:{allowAutomaticDescendantDeletion:true,allowAutomaticDescendantReorganization:false}}));
  let finalPlan, issue, middleRelay;
  f.plans.set(leaf.id,[{output:false,run:async session=>{
   try {
    finalPlan=f.ok(await f.tool(session,'ponderosa_manage',{action:'plan',idempotencyKey:randomUUID(),operations:[{kind:'delete_agent',targetAgentId:child.id}]}));
    assert.equal(finalPlan.approvalStatus,'pending');
    assert.equal((await f.tool(session,'ponderosa_manage',{action:'apply',planId:finalPlan.planId})).status,409);
   } catch(error){issue=error;}
  }}]);
  f.plans.set(middle.id,[{output:false,run:async session=>{
   try{
    middleRelay=f.ok(await f.tool(session,'ponderosa_workspace_start_work',{
     chatId:leafChat.id,agentId:leaf.id,text:'Controlled indirect relay',idempotencyKey:randomUUID(),
    }));
   }catch(error){issue=error;}
  }}]);
  await run(f,store,app,async session=>{
   assert.equal(f.ok(await f.api('POST','/api/branches/assistant',{enabled:false})).enabled,false);
   f.ok(await f.tool(session,'ponderosa_workspace_start_work',{
    chatId:middleChat.id,agentId:middle.id,text:'Controlled first relay',idempotencyKey:randomUUID(),
   }));
  });
  await until(()=>issue||finalPlan,'indirect relay approval');
  if(issue)throw issue;
  assert.ok(finalPlan.approvalDecisionId);
  await until(()=>middleRelay,'middle workspace receipt');
  assert.equal(middleRelay.sourceAgentId,middle.id);
  assert.equal(store.sqlite.prepare("SELECT source_run_id FROM workspace_agent_actions WHERE id=?").get(middleRelay.actionId).source_run_id,middleRelay.sourceRunId);
  assert.ok(store.getAgent(child.id));
  assert.equal(store.sqlite.prepare('SELECT 1 FROM agent_deletion_tombstones WHERE agent_id=?').get(child.id),undefined);
 },{storeFactory:dir=>store=new AgentStore(dir)});
});

test('ordinary workspace delegation keeps its configured policy when the Assistant is disabled', options, async t => {
 let store;
 await withFixture(t, async f => {
  await assistant(f);
  const disabled = f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
  assert.equal(disabled.enabled,false);
  const sourceChat = await f.createChat('Ordinary sender');
  const targetChat = await f.createChat('Ordinary destination');
  const source = await f.createIdleAgent(sourceChat,'Sender without Output designation');
  const target = await f.createIdleAgent(targetChat,'Manager with automatic permission');
  const child = await f.createIdleAgent(targetChat,'Disposable child',target.id);
  f.ok(await f.api('PATCH','/api/agents/'+target.id,{managementPermissions:{
   allowAutomaticDescendantDeletion:true,allowAutomaticDescendantReorganization:false
  }}));
  let plan, problem, applied;
  f.plans.set(target.id,[{output:false,run:async session=>{
   try {
    plan=f.ok(await f.tool(session,'ponderosa_manage',{action:'plan',idempotencyKey:randomUUID(),
     operations:[{kind:'delete_agent',targetAgentId:child.id}]}));
    assert.equal(plan.approvalDecisionId,undefined);
    const result=f.ok(await f.tool(session,'ponderosa_manage',{action:'apply',planId:plan.planId}));
    assert.deepEqual(result.result.deletedAgentIds,[child.id]);
    applied=true;
   } catch(error) { problem=error; }
  }}]);
  await run(f,store,source,async session=>f.ok(await f.tool(session,'ponderosa_workspace_start_work',{
   chatId:targetChat.id,agentId:target.id,text:'Check policy for a disposable management plan only.',idempotencyKey:randomUUID()
  })));
  await until(()=>applied||problem,'ordinary destination policy');
  if(problem) throw problem;
  assert.equal(plan.approvalDecisionId,undefined,
   'a verified ordinary relay must keep the ordinary automatic permission when no speaker is designated');
  assert.equal(store.getAgent(child.id),undefined);
 },{storeFactory:dir=>store=new AgentStore(dir)});
});

test('a canonical Next Run delivery after review refuses the whole approved batch', options, async t => {
 let store;
 await withFixture(t, async f => {
  const app=await assistant(f);
  const chat=await f.createChat('Next Run work');
  const sibling=await f.createChat('Batch sibling');
  const sender=await f.createIdleAgent(chat,'Information sender');
  const recipient=await f.createIdleAgent(chat,'Information recipient');
  const createPlan=(session, ids)=>f.tool(session,'ponderosa_workspace_delete_chats',{chatIds:ids,idempotencyKey:randomUUID()});
  const plan=await run(f,store,app,async session=>f.ok(await createPlan(session,[chat.id,sibling.id])));
  await run(f,store,sender,async session=>f.ok(await f.tool(session,'ponderosa_message',{
   delivery:'next_run',recipientAgentIds:[recipient.id],text:'Retain this pending information.',idempotencyKey:randomUUID()
  })));
  const delivered=store.sqlite.prepare('SELECT state FROM communication_v4_next_run_recipients WHERE agent_id=?').get(recipient.id);
  assert.equal(delivered.state,'pending');
  await run(f,store,app,async session=>assert.equal((await createPlan(session,[chat.id])).status,409));
  f.ok(await f.api('POST','/api/branches/engine/decisions/'+plan.decisionId+'/respond',{optionId:'approve'}));
  const batch='assistant-chat-deletion:'+plan.decisionId;
  await until(()=>store.sqlite.prepare(
   "SELECT count(*) n FROM chat_deletion_batch_members WHERE batch_id=? AND refusal LIKE '%queued work%' AND receipt_ownership_token IS NULL"
  ).get(batch).n===2,'whole batch refusal');
  for(const target of [chat,sibling]) {
   assert.equal(store.getConversationDeletionReceipt(target.id),undefined);
   assert.ok(store.getConversation(target.id));
  }
  assert.ok(store.getAgent(recipient.id));
  assert.equal(store.sqlite.prepare('SELECT state FROM communication_v4_next_run_recipients WHERE agent_id=?').get(recipient.id).state,'pending');
 },{storeFactory:dir=>store=new AgentStore(dir)});
});

test('an already running Assistant never gains automatic descendant deletion on speaker removal', options, async t => {
 let store;
 await withFixture(t, async f => {
  const app=await assistant(f);
  const child=store.createAgent(app.projectId,{title:'Protected child',engine:'codex',conversationId:app.chatId,managerAgentId:app.agentId});
  f.ok(await f.api('PATCH','/api/branches/engine/agents/'+app.agentId,{managementPermissions:{
   allowAutomaticDescendantDeletion:true,allowAutomaticDescendantReorganization:false
  }}));
  await restrict(f,`/api/branches/${app.branchId}/agents/${app.agentId}/capabilities`,[CAPABILITY_IDS.workspaceRead]);
  await run(f,store,app,async session=>{
   const {source_manifest_json}=store.sqlite.prepare(`SELECT source_manifest_json FROM provider_inputs
    WHERE agent_id=? ORDER BY created_at DESC LIMIT 1`).get(app.agentId);
   const packet=JSON.parse(source_manifest_json);
   assert.equal(packet.assistantSpeakerAgentId,app.agentId);
   assert.ok(!packet.normalRuntimeContract.dynamicTools.some(tool=>tool.name==='ponderosa_assistant_task'));
   const before=f.ok(await f.tool(session,'ponderosa_manage',{action:'describe'}));
   assert.ok(before.permissions.requiresApprovalDecision.includes('delete_agent'));
   const disabled=f.ok(await f.api('POST','/api/branches/assistant',{enabled:false}));
   assert.equal(disabled.enabled,false);
   const current=await f.tool(session,'ponderosa_manage',{action:'plan',idempotencyKey:randomUUID(),
    operations:[{kind:'delete_agent',targetAgentId:child.id}]});
   const plan=f.ok(current);
   assert.equal(plan.approvalStatus,'pending');
   assert.equal((await f.tool(session,'ponderosa_manage',{action:'apply',planId:plan.planId})).status,409);
   assert.ok(store.getAgent(child.id));
   assert.equal(store.sqlite.prepare('SELECT 1 FROM agent_deletion_tombstones WHERE agent_id=?').get(child.id),undefined);
  });
 },{storeFactory:dir=>store=new AgentStore(dir)});
});

test('management holds an ordinary relay when its durable source binding does not match', options, async t => {
 let store;
 await withFixture(t, async f => {
  await assistant(f);
  const sourceChat=await f.createChat('Ordinary relay origin');
  const targetChat=await f.createChat('Ordinary relay reception');
  const source=await f.createIdleAgent(sourceChat,'Sender');
  const target=await f.createIdleAgent(targetChat,'Automatic manager');
  const child=await f.createIdleAgent(targetChat,'Protected child',target.id);
  f.ok(await f.api('PATCH','/api/agents/'+target.id,{managementPermissions:{
   allowAutomaticDescendantDeletion:true,allowAutomaticDescendantReorganization:false
  }}));
  let checked, problem;
  f.plans.set(target.id,[{output:false,run:async session=>{
   try {
    const describe=async()=>f.ok(await f.tool(session,'ponderosa_manage',{action:'describe'})).permissions;
    assert.ok((await describe()).autonomous.includes('delete_agent'));
    const changed=store.sqlite.prepare("UPDATE workspace_agent_actions SET result_json=json_set(result_json,'$.sourceRunId',?) WHERE source_agent_id=? AND operation='start_work'").run(randomUUID(),source.id);
    assert.equal(changed.changes,1);
    assert.ok((await describe()).requiresApprovalDecision.includes('delete_agent'));
    const plan=f.ok(await f.tool(session,'ponderosa_manage',{action:'plan',idempotencyKey:randomUUID(),
     operations:[{kind:'delete_agent',targetAgentId:child.id}]}));
    assert.equal(plan.approvalStatus,'pending');
    assert.equal((await f.tool(session,'ponderosa_manage',{action:'apply',planId:plan.planId})).status,409);
    assert.ok(store.getAgent(child.id));
    checked=true;
   } catch(error) { problem=error; }
  }}]);
  await run(f,store,source,async session=>f.ok(await f.tool(session,'ponderosa_workspace_start_work',{
   chatId:targetChat.id,agentId:target.id,text:'Check normal permissions in a disposable fixture.',idempotencyKey:randomUUID()
  })));
  await until(()=>checked||problem,'verified and uncertain relay checks');
  if(problem) throw problem;
 },{storeFactory:dir=>store=new AgentStore(dir)});
});

test('native Assistant workspace management scopes mutations, files, receipts and exact Runs', options, t => {
  let store;
  return withFixture(t, async f => {
    const current = await assistant(f);
    const ordinary = await f.createChat('Native management target');
    const other = await f.createChat('Native management target');
    const agent = await f.createIdleAgent(ordinary, 'Original role holder');
    const unrelated = await f.createIdleAgent(other, 'Unrelated worker');
    const denied = await f.createIdleAgent(ordinary, 'Restricted worker');
    const branch = f.ok(await f.api('POST', '/api/branches', { name: 'Native management Branch', idempotencyKey: randomUUID() }));
    const branchChat = f.ok(await f.api('POST', `/api/branches/${branch.id}/chats`, { label: 'Resident Chat', defaultEngine: 'codex' },
      { 'idempotency-key': randomUUID() }));
    await restrict(f, `/api/agents/${denied.id}/capabilities`, [CAPABILITY_IDS.workspaceManage]);
    await writeFile(join(ordinary.workingDirectory, 'fixture.txt'), 'exact workspace evidence\n');
    await writeFile(join(ordinary.workingDirectory, '.env.test'), 'synthetic excluded file\n');
    await f.hold(unrelated.id);
    const coordinator = new CoordinationV3Store(store.sqlite);
    const currentRun = coordinator.agentSnapshot(unrelated.id).activeRun.id;
    const update = { action: 'update_agent_role', chatId: ordinary.id, agentId: agent.id,
      role: 'Use the current fixture.', expectedRole: null, idempotencyKey: randomUUID() };
    await run(f, store, current, async session => {
      const manage = args => f.tool(session, 'ponderosa_workspace_manage', { chatId: ordinary.id, ...args });
      const status = f.ok(await f.tool(session, 'ponderosa_workspace_chat_status', { title: ordinary.title }));
      assert.equal(status.needsSelection, true);
      assert.deepEqual(new Set(status.choices.map(x => x.id)), new Set([other.id, ordinary.id]));
      assert.equal(f.ok(await manage({ action: 'inspect_agent', agentId: agent.id })).agent.role, null);
      const opened = f.ok(await f.tool(session, 'ponderosa_workspace_start_work', { chatId: branchChat.id,
        title: 'Branch resident with standing role', role: 'Keep the fixture board.', engine: 'codex',
        text: 'Complete the fixture check.', idempotencyKey: randomUUID() }));
      const resident = f.ok(await manage({ action: 'inspect_agent', chatId: branchChat.id, agentId: opened.agentId }));
      assert.equal(resident.agent.role, 'Keep the fixture board.');
      assert.equal(store.getConversation(resident.agent.chatId).branchId, branch.id);
      const edited = f.ok(await manage({ action: 'update_agent_role', chatId: branchChat.id, agentId: opened.agentId,
        expectedRole: resident.agent.role, role: 'Use the revised board.', idempotencyKey: randomUUID() }));
      assert.equal(edited.role, 'Use the revised board.');
      assert.equal((await manage({ action: 'archive_chat', chatId: branchChat.id, idempotencyKey: randomUUID() })).status, 409);
      const work = await until(async () => {
        const result = f.ok(await manage({ action: 'inspect_request', chatId: branchChat.id, requestId: opened.requestId }));
        return result.state === 'completed' && result;
      }, 'exact Branch resident Request settles');
      assert.equal(work.result.text, 'Controlled worker result');
      assert.equal((await manage({ action: 'inspect_agent', agentId: unrelated.id })).status, 404);
      assert.equal((await manage({ action: 'inspect_agent', agentId: denied.id })).status, 403);
      const saved = f.ok(await manage(update));
      const replay = f.ok(await manage(update));
      assert.equal(replay.replayed, true);
      assert.equal(replay.actionId, saved.actionId);
      assert.equal((await manage({ ...update, role: 'Conflicting input' })).status, 409);
      assert.equal((await manage({ ...update, idempotencyKey: randomUUID(), role: 'Stale edit' })).status, 409);
      assert.equal(store.getAgent(agent.id).role, update.role);
      assert.equal((await manage({ action: 'read_file', agentId: agent.id, path: '.env.test' })).status, 400);
      assert.equal(f.ok(await manage({ action: 'read_file', agentId: agent.id, path: 'fixture.txt' })).content, 'exact workspace evidence\n');
      const recover = {action:'read_file',agentId:agent.id,path:'late.txt'};
      assert.equal(f.ok(await manage(recover)).exists,false);
      await writeFile(join(ordinary.workingDirectory,'late.txt'),'Recovered exact file');
      assert.equal(f.ok(await manage(recover)).content,'Recovered exact file');
      assert.equal((await manage({action:'transfer_chat'})).status,400);
      assert.equal((await manage({ action: 'stop_run', chatId: other.id, agentId: unrelated.id,
        targetRunId: 'obsolete-run', idempotencyKey: randomUUID() })).status, 409);
      assert.equal(coordinator.agentSnapshot(unrelated.id).activeRun.id, currentRun);
      const stop = { action: 'stop_run', chatId: other.id, agentId: unrelated.id, targetRunId: currentRun, idempotencyKey: randomUUID() };
      assert.equal(f.ok(await manage(stop)).cancelled, true);
      assert.equal(f.ok(await manage(stop)).replayed, true);
      const rename = { action: 'rename_chat', expectedTitle: ordinary.title, title: 'Renamed native Chat', idempotencyKey: randomUUID() };
      assert.equal(f.ok(await manage(rename)).title, rename.title);
      assert.equal((await manage({ ...rename, title: 'Wrong prior title', idempotencyKey: randomUUID() })).status, 409);
      assert.equal((await manage({ action: 'archive_chat', idempotencyKey: randomUUID() })).status, 403);
      await restrict(f, `/api/agents/${denied.id}/capabilities`, []);
      assert.equal(f.ok(await manage({ action: 'archive_chat', idempotencyKey: randomUUID() })).archived, true);
      assert.equal(f.ok(await manage({ action: 'inspect_chat' })).chat.archive, 'archived');
      assert.equal(f.ok(await manage({ action: 'restore_chat', idempotencyKey: randomUUID() })).restored, true);
    });
    await run(f, store, agent, async session => {
      const response = await f.tool(session, 'ponderosa_workspace_manage', { action: 'inspect_chat', chatId: ordinary.id });
      assert.match(String(response.body), /unavailable/i);
      assert.ok(f.ok(await f.tool(session, 'ponderosa_manage', { action: 'describe' })).descendants.length === 0);
    });
    const forged = await f.api('PATCH', `/api/agents/${agent.id}`, { role: 'forged internal route' },
      { 'x-ponderosa-assistant-workspace-dispatch': 'invalid' });
    assert.equal(forged.status, 403);
    assert.equal(store.getAgent(agent.id).role, update.role);
  }, { storeFactory: directory => store = new AgentStore(directory) });
});

test('native Assistant Decision relay uses the exact accepted human message', options, t => {
  let store;
  return withFixture(t, async f => {
    const current = await assistant(f);
    const chat = await f.createChat('Decision relay target');
    const worker = await f.createIdleAgent(chat, 'Decision worker');
    const held = await f.hold(worker.id);
    const created = f.ok(await f.tool(held, 'ponderosa_decision', {
      mode: 'choice', question: 'Which rendering?', options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
    }));
    const base = { action: 'answer_decision', chatId: chat.id, decisionId: created.id, idempotencyKey: randomUUID() };
    let answer, settled = false, failure;
    f.plans.set(current.agentId, [{ output: false, run: async session => {
      try {
        const pending = f.ok(await f.tool(session, 'ponderosa_workspace_chat_status', { chatId: chat.id })).decisions[0];
        assert.equal(pending.id, base.decisionId);
        const send = extra => f.tool(session, 'ponderosa_workspace_manage', {
          ...base, expectedUpdatedAt: pending.updatedAt, sourceEventId: answer.communicationEventId, ...extra,
        });
        assert.equal((await send({ sourceEventId: 'invented-human-source' })).status, 403);
        assert.equal((await send({ expectedUpdatedAt: 'obsolete-revision' })).status, 409);
        assert.equal(f.ok(await send()).status, 'resolved');
        assert.equal(f.ok(await send()).replayed, true);
      } catch (error) { failure = error; }
      finally { settled = true; }
    }}]);
    answer = f.ok(await f.api('POST', `/api/branches/engine/agents/${current.agentId}/messages`, {
      text: `Choose two for Decision ${base.decisionId}`, idempotencyKey: randomUUID(),
    }));
    await until(() => settled, 'native Decision relay finishes');
    if (failure) throw failure;
    const result = f.ok(await f.api('GET', `/api/decisions?id=${base.decisionId}`))[0];
    assert.equal(result.response.optionId, 'two');
    assert.equal(result.status, 'resolved');
  }, { storeFactory: directory => store = new AgentStore(directory) });
});

test('native Assistant Agent deletion consumes the exact human-approved plan', options, t => {
  let store;
  return withFixture(t, async f => {
    const current = await assistant(f);
    const chat = await f.createChat('Disposable deletion scope');
    const other = await f.createChat('Unrelated project');
    const root = await f.createIdleAgent(chat, 'Reviewed worker');
    const child = await f.createIdleAgent(chat, 'Reviewed descendant', root.id);
    const unrelated = await f.createIdleAgent(other, 'Unrelated worker');
    const key = randomUUID();
    const plan = await run(f, store, current, async session => {
      const manage = args => f.tool(session, 'ponderosa_workspace_manage', { chatId: chat.id, ...args });
      const planned = f.ok(await manage({ action: 'plan_agent_deletion', agentId: root.id, idempotencyKey: key }));
      assert.equal(planned.approvalStatus, 'pending');
      assert.equal(f.ok(await manage({ action: 'plan_agent_deletion', agentId: root.id, idempotencyKey: key })).decisionId, planned.decisionId);
      assert.equal((await manage({ action: 'apply_agent_deletion', planId: planned.planId })).status, 409);
      assert.equal((await f.tool(session, 'ponderosa_manage', { action: 'apply', planId: planned.planId })).status, 403);
      assert.ok(store.getAgent(root.id));
      return planned;
    });
    let applied, failure, settled = false;
    f.plans.set(current.agentId, [{ output: false, run: async session => {
      try {
        const apply = (target = chat.id) => f.tool(session, 'ponderosa_workspace_manage', {
          action: 'apply_agent_deletion', chatId: target, planId: plan.planId,
        });
        assert.equal((await apply(other.id)).status, 409);
        applied = f.ok(await apply());
        const replay = f.ok(await apply());
        assert.equal(applied.deletionReceiptId, replay.deletionReceiptId);
        assert.equal(replay.replayed, true);
      } catch (error) { failure = error; }
      finally { settled = true; }
    }}]);
    f.ok(await f.api('POST', `/api/branches/engine/decisions/${plan.decisionId}/respond`, { optionId: 'approve' }));
    await until(() => settled, 'human approval resumes exact native Agent deletion', 20000);
    if (failure) throw failure;
    assert.deepEqual(new Set(applied.deletedAgentIds), new Set([root.id, child.id]));
    assert.equal(store.getAgent(root.id), undefined);
    assert.ok(store.getAgent(unrelated.id));
    const row = store.sqlite.prepare("SELECT status FROM agent_management_approvals WHERE decision_id=?").get(plan.decisionId);
    assert.equal(row.status, 'consumed');

    const staleTarget = await f.createIdleAgent(chat, 'Changes after review');
    const stale = await run(f, store, current, async session => f.ok(await f.tool(session, 'ponderosa_workspace_manage', {
      action: 'plan_agent_deletion', chatId: chat.id, agentId: staleTarget.id, idempotencyKey: randomUUID(),
    })));
    f.ok(await f.api('PATCH', `/api/agents/${staleTarget.id}`, { title: 'Changed after review' }));
    let staleResult;
    f.plans.set(current.agentId, [{ output: false, run: async session => {
      staleResult = await f.tool(session, 'ponderosa_workspace_manage', {
        action: 'apply_agent_deletion', chatId: chat.id, planId: stale.planId,
      });
    }}]);
    f.ok(await f.api('POST', `/api/branches/engine/decisions/${stale.decisionId}/respond`, { optionId: 'approve' }));
    await until(() => staleResult, 'stale plan fails without deletion', 20000);
    assert.equal(staleResult.status, 409);
    assert.equal(store.getAgent(staleTarget.id).title, 'Changed after review');
    assert.equal(store.sqlite.prepare("SELECT status FROM agent_management_approvals WHERE decision_id=?").get(stale.decisionId).status, 'approved');
  }, { storeFactory: directory => store = new AgentStore(directory) });
});

const runtimePatch = (activeEngine, model = null, effort = null, speed = null) => ({ activeEngine, model, effort, speed });
const runtimeIntent = (agentId, expectedRuntimeSettings, runtimeSettings) =>
  `Set next-Run settings for Agent ${agentId}: ${JSON.stringify({expectedRuntimeSettings, runtimeSettings})}`;

for (const [engine, action] of [['codex', 'rename_chat'], ['claude', 'rename_chat'],
  ['codex', 'update_agent_runtime'], ['claude', 'update_agent_runtime']]) test(`native Assistant workspace management ${action} on the controlled ${engine} harness`, { timeout: 60000 }, async t => {
  let native;
  const listener = createTcpServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const agentBaseUrl = `http://127.0.0.1:${port}`;
  await withFixture(t, async f => {
    await f.listen({ host: '127.0.0.1', port });
    const app = await assistant(f);
    const target = f.ok(await f.api('POST', '/api/chats', {
      label: 'Provider-neutral workspace target', defaultEngine: engine, defaultModel: engine === 'codex' ? 'fixture' : 'sonnet',
    }, { 'idempotency-key': randomUUID() }));
    const path = `/api/branches/engine/agents/${app.agentId}/messages`;
    const args = { action, chatId: target.id, idempotencyKey: randomUUID() };
    if (action === 'update_agent_runtime') {
      const worker = f.ok(await f.api('POST', `/api/projects/${target.projectId}/agents`, {
        conversationId: target.id, title: 'Next-Run target', engine, idempotencyKey: randomUUID(),
      }));
      const expectedRuntimeSettings = runtimePatch(worker.activeEngine, worker.model, worker.effort, worker.speed);
      const runtimeSettings = runtimePatch(engine, expectedRuntimeSettings.model === null ? (engine === 'codex' ? 'fixture' : 'sonnet') : null);
      const sent = f.ok(await f.api('POST', path, {
        text: runtimeIntent(worker.id, expectedRuntimeSettings, runtimeSettings), idempotencyKey: randomUUID(),
      }));
      Object.assign(args, {agentId: worker.id, expectedRuntimeSettings, runtimeSettings, sourceEventId: sent.communicationEventId});
    } else {
      f.ok(await f.api('POST', path, { text: 'Rename the workspace fixture.', idempotencyKey: randomUUID() }));
      Object.assign(args, {expectedTitle: target.title, title: `${engine} native rename`});
    }
    if (engine === 'codex') {
      await until(async () => (await native.requests()).some(frame => frame.method === 'turn/start'), 'Codex received the Assistant turn', 25000);
      await native.sendTool('ponderosa_workspace_manage', args);
      const frame = await until(async () => (await native.requests()).find(frame => frame.toolResponse), 'Codex workspace tool receipt', 25000);
      assert.equal(frame.toolResponse.result.success, true, JSON.stringify(frame.toolResponse));
    } else {
      await until(async () => (await native.frames()).some(frame => frame.kind === 'input' && frame.frame.type === 'user'), 'Claude received the Assistant turn', 25000);
      await native.workspace(args);
      const frame = await until(async () => (await native.frames()).find(frame => frame.kind === 'workspace-result'), 'Claude workspace MCP receipt', 25000);
      assert.notEqual(frame.result.isError, true, JSON.stringify(frame.result));
      await native.answer('Renamed the workspace fixture.');
    }
    if (action === 'update_agent_runtime') {
      const {agent} = f.ok(await f.api('GET', `/api/agents/${args.agentId}`));
      assert.deepEqual(runtimePatch(agent.activeEngine, agent.model, agent.effort, agent.speed), args.runtimeSettings);
    } else {
      const verified = f.ok(await f.api('GET', `/api/conversations/${target.id}`));
      assert.equal(verified.conversation.title, args.title);
    }
  }, { agentBaseUrl, nativeAdapterForEngine: async root => {
    native = engine === 'codex' ? await inertCodex(root, { uniqueThreads: true, advertiseModels: true }) : await inertClaudeHandoff(root, { expectedOrigin: agentBaseUrl });
    return native.adapter;
  } });
});

test('native Assistant Task actions require current human intent and revision', options, t => {
  let store;
  return withFixture(t, async f => {
    const current = await assistant(f);
    const path = '/api/branches/assistant/tasks';
    const headers = { 'x-ponderosa-assistant': current.agentId };
    const created = f.ok(await f.api('POST', path, {
      text: 'Keep the disposable verification open.', idempotencyKey: randomUUID(),
    }, headers)).task;
    let response, failure, settled = false;
    f.plans.set(current.agentId, [{ output: false, run: async session => {
      try {
        const task = f.ok(await f.api('GET', path, undefined, headers)).tasks.find(item => item.id === created.id);
        const args = { action: 'change_task_state', chatId: current.chatId, taskId: task.id, taskAction: 'cancel',
          expectedRevision: task.revision, sourceEventId: response.communicationEventId, idempotencyKey: randomUUID() };
        const manage = params => f.tool(session, 'ponderosa_workspace_manage', params);
        assert.equal((await manage({ ...args, taskAction: 'pause' })).status, 403);
        assert.equal((await manage({ ...args, expectedRevision: task.revision + 1, idempotencyKey: randomUUID() })).status, 409);
        assert.equal(f.ok(await manage(args)).task.state, 'cancelled');
        assert.equal(f.ok(await manage(args)).replayed, true);
      } catch (error) { failure = error; }
      finally { settled = true; }
    }}]);
    response = f.ok(await f.api('POST', `/api/branches/engine/agents/${current.agentId}/messages`, {
      text: `Cancel Task ${created.id}`, idempotencyKey: randomUUID(),
    }));
    await until(() => settled, 'native Task action finishes');
    if (failure) throw failure;
    assert.equal(f.ok(await f.api('GET', path, undefined, headers)).tasks.find(item => item.id === created.id).state, 'cancelled');
  }, { storeFactory: directory => store = new AgentStore(directory), providerRunPlan: () => ({ hold: true, output: false }) });
});

test('native Assistant Claude transport round-trips the complete Local Memory and history contract', async () => {
  const { providerDynamicTools } = await import('../../apps/server/dist/runtime-selection.js');
  const { PONDEROSA_HISTORY_TOOL } = await import('@ponderosa/core');
  const { encodeSessionTools, decodeSessionTools } = await import('../../packages/engines/dist/ponderosa-mcp-contract.js');
  const selected = [...providerDynamicTools(true, false, true), PONDEROSA_HISTORY_TOOL];
  const encoded = encodeSessionTools(selected);
  assert.ok(encoded.length <= 20 * 1024);
  assert.deepEqual(decodeSessionTools(encoded), selected);
});

test('native Task mutation and exact receipt commit atomically and replay across Runs', options, t => {
  let store;
  return withFixture(t, async f => {
    const current = await assistant(f);
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':current.agentId};
    const task = f.ok(await f.api('POST',path,{text:'Disposable receipt fixture.',idempotencyKey:randomUUID()},headers)).task;
    const read = async () => f.ok(await f.api('GET',path,undefined,headers)).tasks.find(item=>item.id===task.id);
    let sent, args, receipt, error, done;
    f.plans.set(current.agentId,[{output:false,run:async session=>{
      try {
        args = {action:'change_task_state',chatId:current.chatId,taskId:task.id,taskAction:'pause',
          expectedRevision:(await read()).revision,sourceEventId:sent.communicationEventId,idempotencyKey:randomUUID()};
        const invoke = () => f.tool(session,'ponderosa_workspace_manage',args);
        store.sqlite.exec(`CREATE TEMP TRIGGER interrupt_task_receipt BEFORE UPDATE OF result_json ON workspace_agent_actions
          WHEN NEW.operation='manage' BEGIN SELECT RAISE(ABORT,'fixture lost receipt commit'); END`);
        try {
          const refused = await invoke();
          assert.equal(refused.status,409,JSON.stringify(refused.body));
          assert.equal((await read()).state,'open');
          assert.equal((await read()).revision,args.expectedRevision);
        } finally {store.sqlite.exec('DROP TRIGGER interrupt_task_receipt');}
        receipt = f.ok(await invoke());
        assert.equal(receipt.task.state,'paused');
      } catch (cause) {error=cause;}
      finally {done=true;}
    }}]);
    sent = f.ok(await f.api('POST',`/api/branches/engine/agents/${current.agentId}/messages`,{
      text:`Pause Task ${task.id}`,idempotencyKey:randomUUID(),
    }));
    await until(()=>done,'Task receipt saved');
    if(error)throw error;
    await f.settled(current.agentId,[],'/api/branches/engine');
    await f.reopen();
    const currentTask = f.ok(await f.api('PATCH',path+'/'+task.id,{action:'resume',revision:receipt.task.revision},headers)).task;
    assert.equal(currentTask.state,'open');
    await run(f,store,current,async session=>{
      const invoke = input=>f.tool(session,'ponderosa_workspace_manage',input);
      assert.deepEqual(f.ok(await invoke(args)),{...receipt,replayed:true});
      assert.equal((await invoke({...args,expectedRevision:args.expectedRevision+1})).status,409);
      assert.equal((await invoke({...args,idempotencyKey:randomUUID()})).status,403);
    });
    assert.equal((await read()).revision,currentTask.revision);
  },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('native workspace move accepts a managerless Agent and checks the exact subtree', options, t => {
  let store;
  return withFixture(t,async f=>{
    const current = await assistant(f);
    const chat = await f.createChat('Move target');
    const root = await f.createIdleAgent(chat,'Managerless root');
    const child = await f.createIdleAgent(chat,'Protected child',root.id);
    const manager = await f.createIdleAgent(chat,'New manager');
    await restrict(f,`/api/agents/${child.id}/capabilities`,[CAPABILITY_IDS.workspaceManage]);
    let sent,error,done;
    f.plans.set(current.agentId,[{output:false,run:async session=>{
      try {
        const args = {action:'move_agent',chatId:chat.id,agentId:root.id,managerAgentId:manager.id,
          expectedManagerAgentId:null,sourceEventId:sent.communicationEventId,idempotencyKey:randomUUID()};
        const invoke = input=>f.tool(session,'ponderosa_workspace_manage',input);
        const denied = await invoke(args);
        assert.equal(denied.status,403,JSON.stringify(denied.body));
        assert.equal(store.getAgent(root.id).managerAgentId,undefined);
        await restrict(f,`/api/agents/${child.id}/capabilities`,[]);
        assert.equal((await invoke({...args,expectedManagerAgentId:manager.id,idempotencyKey:randomUUID()})).status,409);
        const moved = f.ok(await invoke(args));
        assert.equal(moved.managerAgentId,manager.id);
        assert.equal(store.getAgent(child.id).managerAgentId,root.id);
        await restrict(f,`/api/agents/${child.id}/capabilities`,[CAPABILITY_IDS.workspaceManage]);
        assert.equal((await invoke(args)).status,403);
      } catch (cause) {error=cause;}
      finally {done=true;}
    }}]);
    sent = f.ok(await f.api('POST',`/api/branches/engine/agents/${current.agentId}/messages`,{
      text:`Move Agent ${root.id} under Agent ${manager.id}`,idempotencyKey:randomUUID(),
    }));
    await until(()=>done,'native managerless move');
    if(error)throw error;
    assert.equal(store.getAgent(root.id).managerAgentId,manager.id);
  },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('native Chat folders create, rename and move under exact product and revision scope', options, t => {
  let store;
  return withFixture(t,async f=>{
    const current = await assistant(f);
    const chat = await f.createChat('Folder member');
    const other = await f.createChat('Another member');
    await run(f,store,current,async session=>{
      const manage = (args,chatId=chat.id)=>f.tool(session,'ponderosa_workspace_manage',{chatId,...args});
      const initial = f.ok(await manage({action:'inspect_chat'}));
      const create = {action:'create_chat_folder',name:'First folder',expectedRevision:initial.folderRevision,idempotencyKey:randomUUID()};
      const folder = f.ok(await manage(create));
      assert.equal(f.ok(await manage(create)).folderId,folder.folderId);
      assert.equal(f.ok(await manage({action:'inspect_chat'})).folders.find(x=>x.id===folder.folderId).containsChat,true);
      const rename = {action:'rename_chat_folder',folderId:folder.folderId,name:'Reviewed folder',
        expectedRevision:folder.folderRevision,idempotencyKey:randomUUID()};
      assert.equal((await manage({...rename,expectedRevision:initial.folderRevision,idempotencyKey:randomUUID()})).status,409);
      assert.equal(f.ok(await manage(rename)).name,'Reviewed folder');
      const currentFolder = f.ok(await manage({action:'inspect_chat'}));
      const moved = f.ok(await manage({action:'move_chat_to_folder',folderId:folder.folderId,
        expectedRevision:currentFolder.folderRevision,idempotencyKey:randomUUID()},other.id));
      await restrict(f,`/api/conversations/${other.id}/capabilities`,[CAPABILITY_IDS.workspaceManage]);
      const latest = f.ok(await manage({action:'inspect_chat'}));
      assert.ok(latest.folderRevision >= moved.folderRevision);
      assert.equal((await manage({...rename,expectedRevision:latest.folderRevision,idempotencyKey:randomUUID()})).status,404);
      assert.equal((await manage(rename)).status,404);
      assert.equal(f.ok(await manage({action:'inspect_chat'})).folders.find(x=>x.id===folder.folderId).name,'Reviewed folder');
    });
  },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('native cross-workspace Request steers the exact active destination with durable receipt', options, t => {
  let store;
  return withFixture(t,async f=>{
    const current = await assistant(f);
    const chat = await f.createChat('Separate steering workspace');
    const worker = await f.createIdleAgent(chat,'Working Agent');
    const session = await f.hold(worker.id);
    const coordination = new CoordinationV3Store(store.sqlite);
    const active = coordination.agentSnapshot(worker.id).activeRun.id;
    await run(f,store,current,async assistantSession=>{
      const args = {chatId:chat.id,agentId:worker.id,text:'Verify the updated synthetic acceptance criterion.',idempotencyKey:randomUUID()};
      const invoke = ()=>f.tool(assistantSession,'ponderosa_workspace_start_work',args);
      const request = f.ok(await invoke());
      assert.equal(request.agentId,worker.id);
      assert.equal(f.ok(await invoke()).requestId,request.requestId);
      const delivered = await until(()=>f.steers.find(item=>item.agentId===worker.id),'cross-workspace tracked steering');
      assert.equal(coordination.agentSnapshot(worker.id).activeRun.id,active);
      assert.ok(delivered.input.prompt.includes(args.text));
      const row = coordination.getRequest(request.requestId);
      assert.equal(row.conversationId,chat.id);
      assert.equal(row.recipientAgentId,worker.id);
      assert.equal(row.payload.workspaceOrigin.agentId,current.agentId);
    });
    session.finish();
  },{storeFactory:directory=>store=new AgentStore(directory)});
});

test('exact workspace artifact lookup uses current visibility and native import preserves captured bytes', options, t => {
  let store;
  return withFixture(t,async f=>{
    const current = await assistant(f);
    const chat = await f.createChat('Artifact owner');
    const other = await f.createChat('Another artifact scope');
    const worker = await f.createIdleAgent(chat,'Artifact producer');
    await writeFile(join(chat.workingDirectory,'proof.txt'),'Exact retained fixture');
    const workerSession = await f.hold(worker.id);
    const {artifact} = f.ok(await f.tool(workerSession,'ponderosa_import_file',{path:'proof.txt'}));
    await writeFile(join(chat.workingDirectory,'proof.txt'),'Changed workspace file');
    assert.equal((await f.api('GET',artifact.downloadUrl)).body,'Exact retained fixture');

    // An operator document belongs to one Chat, and private Agent evidence
    // keeps its audience even when the Assistant knows its exact ID.
    const {publishManagedArtifactContent} = await import('@ponderosa/agents');
    const docId = 'fixture-'+randomUUID();
    const bytes = Buffer.from('Reviewed Chat document');
    const published = publishManagedArtifactContent(f.dataDir,chat.projectId,docId,bytes);
    store.recordOperatorChatArtifact({id:docId,projectId:chat.projectId,agentId:chat.id,
      origin:{kind:'operator',conversationId:chat.id},kind:'document',visibility:'project',path:'reviewed.txt',summary:'Reviewed fixture document',
      createdAt:new Date().toISOString(),mediaType:'text/plain',size:published.size,sha256:published.sha256});
    const privateId = 'private-'+randomUUID();
    const privateBytes = publishManagedArtifactContent(f.dataDir,chat.projectId,privateId,'Private fixture document');
    store.recordProjectArtifact({id:privateId,projectId:chat.projectId,agentId:worker.id,originAgentId:worker.id,
      kind:'generated_file',visibility:'project',path:'private.txt',summary:'Private fixture document',
      createdAt:new Date().toISOString(),mediaType:'text/plain',size:privateBytes.size,sha256:privateBytes.sha256},
    {ownerKind:'communication',ownerId:randomUUID(),audience:{kind:'user_agent',agentId:worker.id,userId:'local-operator'}});
    await run(f,store,current,async session=>{
      const inspect = (chatId,artifactId)=>f.tool(session,'ponderosa_workspace_manage',{action:'inspect_artifact',chatId,artifactId});
      const visible = f.ok(await inspect(chat.id,docId)).artifact;
      assert.equal(visible.id,docId);
      assert.equal((await f.api('GET',visible.downloadUrl)).body,bytes.toString());
      assert.equal((await inspect(other.id,docId)).status,404);
      assert.equal(f.ok(await inspect(chat.id,artifact.id)).artifact.id,artifact.id);
      assert.equal((await inspect(chat.id,privateId)).status,404);
      const {artifacts} = f.ok(await f.tool(session,'ponderosa_workspace_manage',{action:'list_artifacts',chatId:chat.id}));
      assert.deepEqual(new Set(artifacts.map(item=>item.id)),new Set([docId,artifact.id]));
    });
    workerSession.finish();
  },{storeFactory:directory=>store=new AgentStore(directory)});
});

for (const action of ['rename_chat_folder', 'move_agent']) {
  for (const lostAfterWrite of [false, true]) {
    test(`native Gateway ${action} ${lostAfterWrite ? 'replays its committed dispatch' : 'refuses to claim an operator edit'}`, options, t => {
      let store;
      return withFixture(t, async f => {
        const current = await assistant(f);
        const chat = await f.createChat('Dispatch receipt fixture');
        const folderAction = action === 'rename_chat_folder';
        const peer = folderAction ? null : await f.createIdleAgent(chat, 'Managerless peer');
        const manager = folderAction ? null : await f.createIdleAgent(chat, 'New manager');
        const method = folderAction ? 'PATCH' : 'PUT';
        const url = folderAction ? '/api/workspace/preferences' : `/api/agents/${peer.id}/manager`;
        const name = 'Reviewed folder';
        const initial = folderAction ? f.ok(await f.api('GET', url)) : null;
        const folder = {id: randomUUID(), name: 'Original folder', conversationIds: [chat.id], expanded: true};
        const patch = (revision, folderName) => ({
          chatFoldersRevision: revision, chatFolders: [{...folder, name: folderName}],
        });
        const seeded = folderAction
          ? f.ok(await f.api(method, url, patch(initial.revision, folder.name)))
          : null;
        const read = async () => folderAction
          ? f.ok(await f.api('GET', url)).chatFolders.find(item => item.id === folder.id).name
          : store.getAgent(peer.id).managerAgentId ?? null;
        const expected = folderAction ? name : manager.id;
        const key = randomUUID();
        const receipts = () => store.sqlite.prepare(
          "SELECT result_json FROM workspace_agent_actions WHERE operation='manage' AND idempotency_key=?",
        ).all(key).map(row => JSON.parse(row.result_json));
        let sent, done, problem, args, committed;
        f.plans.set(current.agentId, [{output: false, run: async session => {
          try {
            args = {action, chatId: chat.id, idempotencyKey: key, ...(folderAction
              ? {folderId: folder.id, name, expectedRevision: seeded.revision}
              : {agentId: peer.id, managerAgentId: manager.id, expectedManagerAgentId: null,
                sourceEventId: sent.communicationEventId})};
            const invoke = () => f.tool(session, 'ponderosa_workspace_manage', args);
            const inject = f.app.inject;
            let dispatched = 0;
            f.app.inject = async function(options, ...rest) {
              if (options.method !== method || options.url !== url ||
                  !options.headers?.['x-ponderosa-assistant-workspace-dispatch']) {
                return inject.call(this, options, ...rest);
              }
              dispatched++;
              if (lostAfterWrite || dispatched > 1) {
                const response = await inject.call(this, options, ...rest);
                if (dispatched > 1) return response;
                assert.equal(response.statusCode, 200, response.body);
              }
              return {statusCode: 503, json: () => ({error: 'Synthetic dispatch response loss'})};
            };
            try {
              assert.equal((await invoke()).status, 503);
              assert.equal(await read(), lostAfterWrite ? expected : folderAction ? folder.name : null);
              const [firstReceipt] = receipts();
              if (!lostAfterWrite) {
                assert.equal(firstReceipt.pending, true);
                f.ok(await f.api(method, url, folderAction
                  ? patch(seeded.revision, name)
                  : {managerAgentId: manager.id}));
              } else {
                assert.equal(firstReceipt.pending, undefined);
                committed = firstReceipt;
              }
              const retried = await invoke();
              if (lostAfterWrite) {
                assert.deepEqual(f.ok(retried), {...committed, replayed: true});
                assert.equal(committed.recoveredByReadback, undefined);
                if (folderAction) assert.equal(committed.folderRevision, seeded.revision + 1);
                else assert.equal(committed.sourceEventId, sent.communicationEventId);
              } else {
                assert.equal(retried.status, 409, JSON.stringify(retried.body));
                assert.match(retried.body.error, /could not verify.*committed/i);
                assert.deepEqual(receipts(), [firstReceipt]);
                const {pending, ...identity} = firstReceipt;
                const legacy = {...identity, recoveredByReadback: true, ...(folderAction
                  ? {folderId: folder.id, name, folderRevision: seeded.revision + 1}
                  : {agentId: peer.id, managerAgentId: manager.id, sourceEventId: sent.communicationEventId})};
                store.sqlite.prepare("UPDATE workspace_agent_actions SET result_json=? WHERE id=?")
                  .run(JSON.stringify(legacy), firstReceipt.actionId);
                assert.equal((await invoke()).status, 409, 'legacy state-only receipt also refuses replay');
                assert.deepEqual(receipts(), [legacy]);
              }
              assert.equal(receipts().length, 1);
              assert.equal(dispatched, 1);
              assert.equal(await read(), expected);
              if (folderAction) assert.equal(f.ok(await f.api('GET', url)).revision, seeded.revision + 1);
            } finally {
              f.app.inject = inject;
            }
          } catch (error) {
            problem = error;
          } finally {
            done = true;
          }
        }}]);
        sent = f.ok(await f.api('POST', `/api/branches/engine/agents/${current.agentId}/messages`, {
          text: folderAction ? 'Rename the reviewed folder' : `Move Agent ${peer.id} under Agent ${manager.id}`,
          idempotencyKey: randomUUID(),
        }));
        await until(() => done, 'Gateway dispatch receipt');
        if (problem) throw problem;
        if (lostAfterWrite) {
          await f.settled(current.agentId, [], '/api/branches/engine');
          await f.reopen();
          await run(f, store, current, async session => {
            const replay = f.ok(await f.tool(session, 'ponderosa_workspace_manage', args));
            assert.deepEqual(replay, {...committed, replayed: true});
          });
        }
      }, {storeFactory: directory => store = new AgentStore(directory)});
    });
  }
}

for (const committed of [true, false]) test(`next-Run runtime settings ${committed ? 'replay exact native receipts and preserve the held Run' : 'refuse unrelated operator attribution'}`, options, t => {
  let store;
  return withFixture(t, async f => {
    const app = await assistant(f);
    const chat = await f.createChat('Runtime selection target');
    const foreign = await f.createChat('Different Chat');
    const worker = await f.createIdleAgent(chat, 'Existing worker');
    const restricted = await f.createIdleAgent(chat, 'Restricted worker');
    await restrict(f, `/api/agents/${restricted.id}/capabilities`, [CAPABILITY_IDS.workspaceManage]);
    const path = `/api/agents/${worker.id}`;
    const operatorSettings = async settings => f.ok(await f.api('PATCH', path, settings));
    const read = () => {
      const row = store.getAgent(worker.id);
      return runtimePatch(row.activeEngine, row.model, row.effort, row.speed);
    };
    const baseline = read();
    const next = runtimePatch('claude', 'fixture', 'medium', 'standard');
    const held = await f.hold(worker.id);
    const coordination = new CoordinationV3Store(store.sqlite);
    const activeRun = coordination.agentSnapshot(worker.id).activeRun.id;
    let sent, args, receipt, problem, done;
    const key = randomUUID();
    const receipts = () => store.sqlite.prepare(
      "SELECT result_json FROM workspace_agent_actions WHERE operation='manage' AND idempotency_key=?",
    ).all(key).map(row => JSON.parse(row.result_json));
    f.plans.set(app.agentId, [{output: false, run: async session => {
      try {
        const invoke = input => f.tool(session, 'ponderosa_workspace_manage', input);
        args = {action: 'update_agent_runtime', chatId: chat.id, agentId: worker.id, runtimeSettings: next,
          expectedRuntimeSettings: baseline, sourceEventId: sent.communicationEventId, idempotencyKey: key};
        assert.deepEqual(f.ok(await invoke({action: 'inspect_agent', chatId: chat.id, agentId: worker.id})).runtimeSettings, baseline);
        assert.equal((await invoke({...args, chatId: foreign.id})).status, 404);
        assert.equal((await invoke({...args, runtimeSettings: {...next, model: null}})).status, 403);
        assert.equal((await invoke({...args, runtimeSettings: {...next, workingCopyMode: 'shared'}})).status, 400);
        const denied = await invoke({...args, agentId: restricted.id});
        assert.equal(denied.status, 403);
        assert.match(denied.body.error, /capability settings restrict/i);
        await operatorSettings({...baseline, model: baseline.model === null ? 'fixture' : null});
        const stale = await invoke({...args, idempotencyKey: randomUUID()});
        assert.equal(stale.status, 409);
        assert.match(stale.body.error, /model settings changed/i);
        await operatorSettings(baseline);

        const inject = f.app.inject;
        let dispatches = 0;
        f.app.inject = async function(options, ...rest) {
          if (options.method !== 'PATCH' || options.url !== path ||
              !options.headers?.['x-ponderosa-assistant-workspace-dispatch']) {
            return inject.call(this, options, ...rest);
          }
          dispatches++;
          if (committed) assert.equal((await inject.call(this, options, ...rest)).statusCode, 200);
          return {statusCode: 503, json: () => ({error: 'Synthetic loss at the native dispatch boundary'})};
        };
        try {
          assert.equal((await invoke(args)).status, 503);
          assert.deepEqual(read(), committed ? next : baseline);
          [receipt] = receipts();
          if (committed) {
            assert.deepEqual(receipt.runtimeSettings, next);
            assert.equal(receipt.sourceEventId, sent.communicationEventId);
            assert.deepEqual(f.ok(await invoke(args)), {...receipt, replayed: true});
            const conflict = await invoke({...args, runtimeSettings: {...next, speed: null}});
            assert.equal(conflict.status, 409);
            assert.match(conflict.body.error, /idempotency conflict/i);
          } else {
            assert.equal(receipt.pending, true);
            await operatorSettings(next);
            const refused = await invoke(args);
            assert.equal(refused.status, 409);
            assert.match(refused.body.error, /could not verify/i);
          }
          assert.equal(dispatches, 1);
          assert.deepEqual(receipts(), [receipt]);
          assert.equal(coordination.agentSnapshot(worker.id).activeRun.id, activeRun);
          assert.equal(f.sessions.get(worker.id), held);
          assert.equal((await f.detail(worker.id)).runs.find(run => run.id === activeRun).engine, 'codex');
        } finally {
          f.app.inject = inject;
        }
      } catch (error) {
        problem = error;
      } finally {
        done = true;
      }
    }}]);
    sent = f.ok(await f.api('POST', `/api/branches/engine/agents/${app.agentId}/messages`, {
      text: runtimeIntent(worker.id, baseline, next), idempotencyKey: randomUUID(),
    }));
    await until(() => done, 'runtime settings dispatch');
    if (problem) throw problem;
    held.finish();
    await f.settled(worker.id);
    await f.send(worker.id, 'Run using the saved selection');
    const detail = await f.settled(worker.id, [activeRun]);
    assert.equal(detail.runs.find(run => run.id !== activeRun).engine, 'claude');
    await f.settled(app.agentId, [], '/api/branches/engine');
    await f.reopen();
    await run(f, store, app, async session => {
      const replay = await f.tool(session, 'ponderosa_workspace_manage', args);
      if (committed) {
        assert.deepEqual(f.ok(replay), {...receipt, replayed: true});
        await restrict(f, `${path}/capabilities`, [CAPABILITY_IDS.workspaceManage]);
        const denied = await f.tool(session, 'ponderosa_workspace_manage', args);
        assert.equal(denied.status, 403);
        assert.match(denied.body.error, /capability settings restrict/i);
      } else assert.equal(replay.status, 409);
    });
    assert.deepEqual(read(), next);
  }, {diagnosticProvider: true, storeFactory: directory => store = new AgentStore(directory)});
});

test('busy Assistant routes exact next-Run settings Send to foreground with no assignment', options, t => {
  let store, proposals = 0;
  return withFixture(t, async f => {
    const app = await assistant(f);
    const chat = await f.createChat('Foreground settings target');
    const worker = await f.createIdleAgent(chat, 'Existing settings target');
    const expected = runtimePatch(worker.activeEngine, worker.model, worker.effort, worker.speed);
    const requested = {...expected, speed: expected.speed === null ? 'standard' : null};
    const path = `/api/branches/engine/agents/${app.agentId}/messages`;
    const send = async text => f.ok(await f.api('POST', path, {text, idempotencyKey: randomUUID()}));

    await send('Hold this foreground turn for the routing check.');
    await until(() => f.turns.some(turn => turn.agentId === app.agentId), 'held foreground Assistant');
    const held = f.sessions.get(app.agentId);
    const source = await send(runtimeIntent(worker.id, expected, requested));
    const classified = await until(() => {
      const row = store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(source.deliveryId);
      const payload = row && JSON.parse(row.payload_json);
      return payload?.assistantDisposition && payload;
    }, 'settings Send disposition');
    assert.equal(classified.assistantDisposition, 'conversation');
    assert.equal(classified.assistantClassification.reason, 'foreground_control');
    assert.equal(proposals, 0);

    held.finish();
    await until(() => f.turns.filter(turn => turn.agentId === app.agentId).length === 2, 'queued foreground settings turn');
    const foreground = f.sessions.get(app.agentId);
    const response = f.ok(await f.tool(foreground, 'ponderosa_workspace_manage', {
      action: 'update_agent_runtime', chatId: chat.id, agentId: worker.id,
      expectedRuntimeSettings: expected, runtimeSettings: requested, sourceEventId: source.communicationEventId,
      idempotencyKey: randomUUID(),
    }));
    assert.equal(response.sourceEventId, source.communicationEventId);
    assert.deepEqual(response.runtimeSettings, requested);
    assert.equal(store.getAgent(worker.id).speed ?? null, requested.speed);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n, 0);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM coordination_requests').get().n, 0);
    foreground.finish();
  }, {
    storeFactory: directory => store = new AgentStore(directory),
    providerRunPlan: () => ({hold: true, output: false}),
    assistantIntakeOracle: async () => { proposals++; return '{"kind":"assignment"}'; },
  });
});

for(const ordinaryCorrection of [false,true])
test(`Assistant binds ordinary AMBER and INDIGO Requests and applies the correction to the exact builder (${ordinaryCorrection?'ordinary clarification':'explicit feedback'})`,options,t=>{
 const amberAmount=ordinaryCorrection?'6924.40':'48008';
 const indigoBefore=ordinaryCorrection?'11100.40':'19292';
 const indigoAmount=ordinaryCorrection?'11110.40':'19303';
 const addition=ordinaryCorrection?10:11;
 const clarification='Which worksheet should change?';
 let store, assistantId, confirmationPlan, creationPlan, reportPlan;
 const webDist=process.env.PONDEROSA_TEST_AMBER_INDIGO_WEB_DIST;
 return withFixture(t,async f=>{
  const app=await assistant(f), route='/api/branches/assistant/tasks';
  assistantId=app.agentId;
  const headers={'x-ponderosa-assistant':app.agentId};
  const request=id=>new CoordinationV3Store(store.sqlite).getRequest(id);
  const complete=(agent,text)=>f.plans.set(agent,[{output:false,run:async session=>
   f.ok(await f.tool(session,'ponderosa_update_request',{text}))}]);
  const rows=[];
  const queuedText='Task queued for the worksheet.';
  const queueMessage=(taskId,instructionRevision,text=queuedText)=>({
   intent:'direct_to_user',messagePurpose:'progress',text,taskProgress:{taskId,instructionRevision,milestone:'queued'},
  });
  for(const name of ['AMBER','INDIGO']){
   const chat=await f.createChat(name);
   let worker=name==='AMBER'?undefined:await f.createIdleAgent(chat,name+' builder');
   const reviewer=await f.createIdleAgent(chat,name+' reviewer');
   if (worker) f.plans.set(worker.id,[{hold:true}]);
   const text='Build '+name+' ('+randomUUID()+')';
   let input, created=false, createError;
   creationPlan={text,plan:{output:false,run:async session=>{
    try {
     await until(()=>input,'saved origin for '+name);
     const call=body=>f.tool(session,'ponderosa_assistant_task',body);
     const {task}=f.ok(await call({operation:'create',assignment:{
      communicationEventId:input.communicationEventId,outcome:'Build '+name,acceptanceCriteria:['Check the exact total'],
     }}));
     const start=(agent,taskAssignment)=>f.tool(session,'ponderosa_workspace_start_work',{chatId:chat.id,
      ...(agent ? {agentId:agent.id} : {title:name+' builder',engine:'codex'}),
      ...(taskAssignment?{taskAssignment}:{}),
      text:(agent?.id===reviewer.id?'Review ':'Build ')+name,idempotencyKey:randomUUID()});
     const premature=await f.tool(session,'ponderosa_message',queueMessage(task.id,1));
     assert.equal(premature.status,409,'A saved Task alone is not proof of dispatch');
     assert.match(premature.body.error,/committed Task admission/);
     const primary=f.ok(await start(worker,name==='AMBER'?{taskId:task.id,revision:task.revision,role:'builder'}:undefined));
     const review=f.ok(await start(reviewer,name==='INDIGO'?{taskId:task.id,revision:task.revision,role:'reviewer'}:undefined));
     if(name==='AMBER')assert.equal(primary.taskAssignment.instructionRevision,1);
     else assert.equal(review.taskAssignment.role,'reviewer');
     worker ??= store.getAgent(primary.agentId);
     assert.notEqual(primary.projectId,app.projectId);
     assert.equal(request(primary.requestId).requesterAgentId,undefined);
     for(const req of [primary,review])f.ok(await call({operation:'watch',taskId:task.id,watch:{
      target:{kind:'request',id:req.requestId},event:'terminal',commitment:'follow_through',
     }}));
     const get=()=>call({operation:'get',taskId:task.id}).then(f.ok).then(x=>x.task);
     const bind=async (req,assignmentRole)=>call({operation:'bindAssignment',taskId:task.id,
      revision:(await get()).revision,workspaceActionId:req.actionId,assignmentRole,
      ...(name==='AMBER' && req===primary && assignmentRole==='builder'?{temporary:true}:{})});
     assert.equal((await bind({actionId:randomUUID()},'builder')).status,409);
     const bound=f.ok(await bind(primary,'builder')).task;
     const builder=bound.assignments.find(item=>item.role==='builder');
     assert.equal(builder.requestId,primary.requestId);
     assert.equal(builder.destinationProjectId,chat.projectId);
     assert.equal((await bind(review,'builder')).status,409);
     if(name==='INDIGO')f.ok(await bind(review,'reviewer'));
     assert.equal((await bind(primary,'reviewer')).status,409);
     const queued=f.ok(await f.tool(session,'ponderosa_message',queueMessage(task.id,1)));
     rows.push({taskId:task.id,worker,reviewer,chat,primary,review,queued:queued.eventId});
     f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Work assigned.'}));
    } catch(error){createError=error;}
    finally{created=true;}
   }}};
   input=f.ok(await f.api('POST','/api/branches/engine/agents/'+app.agentId+'/messages',{text,idempotencyKey:randomUUID()}));
   await until(()=>created,'ordinary human assignment Run for '+name);
   if(createError)throw createError;
  }
  const load=()=>f.api('GET',route,undefined,headers).then(f.ok).then(result=>result.tasks);
  const [amber,indigo]=rows;
  for(const row of rows) {
   await until(()=>request(row.review.requestId)?.state==='completed','original cross-chat reviewer completion');
   await f.settled(row.reviewer.id);
  }
  await f.settled(amber.worker.id);
  await until(()=>f.turns.some(turn=>turn.agentId===indigo.worker.id),'active INDIGO builder');
  const indigoSession=f.sessions.get(indigo.worker.id);
  const before=await load();
  complete(indigo.worker.id,`INDIGO revised total ${indigoAmount}, addition applied once.`);
  const input={text:'For INDIGO only, add 11 once',idempotencyKey:'indigo-add-11-once',revision:before.find(item=>item.id===indigo.taskId).revision};
  const endpoint=route+'/'+indigo.taskId+'/feedback';
  const capabilityPath='/api/conversations/'+amber.chat.id+'/capabilities';
  const amberRevision=before.find(item=>item.id===amber.taskId).revision;
  await restrict(f,capabilityPath,[CAPABILITY_IDS.workspaceStartWork]);
  assert.equal((await f.api('POST',route+'/'+amber.taskId+'/feedback',{
   text:'Apply an unauthorized AMBER correction',idempotencyKey:'restricted-amber',revision:amberRevision,
  },headers)).status,403,'revoked workspace work capability');
  assert.equal((await load()).find(item=>item.id===amber.taskId).revision,amberRevision);
  await restrict(f,capabilityPath,[]);
  const updated=ordinaryCorrection?await (async()=>{
   let sourceId;
   await humanReply('Add ten to that one.',async(session,input)=>{
    sourceId=input.communicationEventId;
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:clarification,
     assistantCorrectionSourceEventId:sourceId,
     assistantCorrectionChoices:rows.map((row,index)=>({taskId:row.taskId,
      revision:before.find(item=>item.id===row.taskId).revision,label:index?'INDIGO':'AMBER'}))}));
   });
   return humanReply('INDIGO',async(session,input)=>{
    const command={operation:'correct',taskId:indigo.taskId,
     revision:before.find(item=>item.id===indigo.taskId).revision,sourceEventId:sourceId};
    const applied=f.ok(await f.tool(session,'ponderosa_assistant_task',command));
    assert.equal(applied.correction.resolution.answerId,input.communicationEventId);
    const replay=f.ok(await f.tool(session,'ponderosa_assistant_task',command));
    assert.equal(replay.replayed,true);
    assert.equal(replay.correction.requestId,applied.correction.requestId);
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'INDIGO correction recorded.'}));
    return applied.task;
   });
  })():f.ok(await f.api('POST',endpoint,input,headers)).task;
  const receipt=updated.corrections.at(-1);
  assert.ok(receipt.requestId,receipt.reason);
  assert.equal(request(receipt.requestId).recipientAgentId,indigo.worker.id);
  assert.equal(request(receipt.requestId).conversationId,indigo.chat.id);
  assert.equal(request(receipt.requestId).payload.assistantTaskRevision,receipt.revision);
  if(!ordinaryCorrection)assert.equal(f.ok(await f.api('POST',endpoint,input,headers)).task.corrections.length,1);
  assert.equal((await load()).find(item=>item.id===amber.taskId).revision,before.find(item=>item.id===amber.taskId).revision);
  assert.match(receipt.status,/queued_for_handoff/);
  assert.equal(f.steers.some(event=>event.agentId===indigo.worker.id),false);
  f.ok(await f.tool(indigoSession,'ponderosa_update_request',{requestId:indigo.primary.requestId,text:`INDIGO original total ${indigoBefore}.`}));
  indigoSession.finish();
  const builderVersion=await until(()=>{
   const current=request(receipt.requestId);
   return current?.state==='completed'&&current.version;
  },'exact INDIGO corrected result');
  const call=(session,body)=>f.tool(session,'ponderosa_assistant_task',body);
  const get=(session,row)=>call(session,{operation:'get',taskId:row.taskId}).then(f.ok);
  const patch=async(session,row,data)=>{
   const {task}=await get(session,row);
   return call(session,{operation:'update',taskId:task.id,revision:task.revision,patch:data});
  };
  let initialReview,correctedReview,earlierAmberReceipt,earlierAmberDetails;
  await run(f,store,app,async session=>{
   const duplicate=f.ok(await f.tool(session,'ponderosa_message',queueMessage(amber.taskId,1)));
   assert.equal(duplicate.eventId,amber.queued);
   assert.equal(duplicate.replayed,true);
   assert.notEqual(amber.queued,indigo.queued,'Identical authored text can describe distinct Task milestones');
   const stale=await f.tool(session,'ponderosa_message',queueMessage(indigo.taskId,1));
   assert.equal(stale.status,409,'An archived instruction cannot acquire new progress');
   const next=f.ok(await f.tool(session,'ponderosa_message',queueMessage(indigo.taskId,receipt.revision)));
   assert.notEqual(next.eventId,indigo.queued,'A distinct instruction revision has its own milestone');
   indigo.correctedQueue=next.eventId;
  });
  complete(indigo.reviewer.id,JSON.stringify({accepted:false,reason:'Retain the original total in the evidence.'}));
  await run(f,store,app,async session=>{
   assert.equal((await patch(session,indigo,{resultEvidence:{requestId:receipt.requestId,version:builderVersion}})).status,409,
    'corrected output is not final before the independent review');
   const {task}=await get(session,indigo);
   assert.equal((await call(session,{operation:'reviewCorrection',taskId:task.id,revision:task.revision,reviewerAgentId:indigo.worker.id})).status,409);
   correctedReview=f.ok(await call(session,{operation:'reviewCorrection',taskId:task.id,revision:task.revision,reviewerAgentId:indigo.reviewer.id})).receipt.reviewRequestId;
   const saved=f.ok(await patch(session,amber,{resultEvidence:{requestId:amber.primary.requestId,version:request(amber.primary.requestId).version}})).task;
   assert.equal(saved.resultVerification.sources.length,1,'builder-only verification existed before the human required review');
   earlierAmberReceipt=saved.resultVerification.receiptId;
   earlierAmberDetails=store.sqlite.prepare('SELECT details_json FROM assistant_tasks WHERE id=?')
    .get(amber.taskId).details_json;
   assert.ok(earlierAmberReceipt);
   const blocked = await f.tool(session,'ponderosa_message',{
    intent:'direct_to_user',text:'Both totals are ready.',taskResults:[
     {taskId:amber.taskId,receipt:saved.resultVerification.receiptId},
     {taskId:indigo.taskId,receipt:'not-yet-reviewed'},
    ],
   });
   assert.equal(blocked.status,409,'the blocked sibling prevents partial combined publication');
   assert.deepEqual((await get(session,amber)).deliveries,[]);
   assert.deepEqual((await get(session,indigo)).deliveries,[]);
  });
  assert.equal(request(correctedReview).payload.reviewedRequestId,receipt.requestId);
  assert.equal(request(correctedReview).payload.reviewedRequestVersion,builderVersion);
  await until(()=>request(correctedReview)?.state==='completed','native correction review');
  await f.settled(indigo.reviewer.id);
  complete(indigo.worker.id,`INDIGO ${indigoBefore} + ${addition} = ${indigoAmount}, verified once.`);
  let rework,finalReview;
  await run(f,store,app,async session=>{
   const {task}=await get(session,indigo);
   assert.equal(task.corrections.at(-1).reviewState,'changes_required');
   assert.equal((await patch(session,indigo,{state:'completed'})).status,409);
   rework=f.ok(await call(session,{operation:'reworkCorrection',taskId:task.id,revision:task.revision,reviewRequestId:correctedReview})).receipt.requestId;
  });
  const reworked=await until(()=>request(rework)?.state==='completed'&&request(rework),'rework output for exact instruction');
  assert.equal(reworked.recipientAgentId,indigo.worker.id);
  assert.equal(reworked.payload.assistantTaskRevision,receipt.revision);
  complete(indigo.reviewer.id,JSON.stringify({accepted:true}));
  await run(f,store,app,async session=>{
   const {task}=await get(session,indigo);
   finalReview=f.ok(await call(session,{operation:'reviewCorrection',taskId:task.id,revision:task.revision,reviewerAgentId:indigo.reviewer.id})).receipt.reviewRequestId;
  });
  await until(()=>request(finalReview)?.state==='completed','accepted exact corrected result');
  await f.reopen();
  if(ordinaryCorrection)assert.equal((await load()).find(item=>item.id===indigo.taskId).corrections.length,1);
  else assert.equal(f.ok(await f.api('POST',endpoint,input,headers)).task.corrections.length,1,'source replay after restart');
  let confirmation,confirmed=false,confirmationError;
  confirmationPlan={output:false,run:async session=>{
   try {
    await until(()=>confirmation,'durable foreground confirmation receipt');
    for(const row of rows){
     const {task}=await get(session,row);
     const result=f.ok(await call(session,{operation:'confirmReview',taskId:task.id,revision:task.revision,
      sourceEventId:confirmation.communicationEventId})).task;
     assert.equal(result.reviewConfirmation.sourceEventId,confirmation.communicationEventId);
     assert.equal(result.reviewConfirmation.instructionRevision,task.instructionRevision);
    }
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Review confirmation recorded.'}));
   } catch(error){confirmationError=error;}
   finally{confirmed=true;}
  }};
  confirmation=f.ok(await f.api('POST','/api/branches/engine/agents/'+app.agentId+'/messages',{
   text:'I confirm review for AMBER and INDIGO.',idempotencyKey:randomUUID(),
  }));
  await until(()=>confirmed,'exact shared human confirmation');
  if(confirmationError)throw confirmationError;
  await f.reopen();
  complete(amber.reviewer.id,JSON.stringify({accepted:true}));
  await run(f,store,app,async session=>{
   const {task,deliveries}=await get(session,amber);
   assert.equal(task.reviewConfirmation.sourceEventId,confirmation.communicationEventId);
   assert.equal(task.reviewConfirmation.instructionRevision,1);
   assert.equal(task.assignments.some(item=>item.role==='reviewer'),false);
   assert.deepEqual(deliveries,[]);
   const evidence=task.evidence.find(item=>item.referenceId===amber.primary.requestId&&item.state==='completed');
   assert.ok(evidence);
   const publication=await call(session,{operation:'notify',taskId:task.id,evidenceId:evidence.id,text:task.result});
   assert.equal(publication.status,409,'the earlier builder-only verification cannot publish after confirmation');
   assert.equal(task.resultVerification,undefined);
   assert.equal((await patch(session,amber,{resultEvidence:{requestId:amber.primary.requestId,version:request(amber.primary.requestId).version}})).status,409);
   assert.equal((await patch(session,amber,{state:'completed'})).status,409);
   const progressed=f.ok(await patch(session,amber,{progress:'Waiting for independent review.'})).task;
   assert.equal(progressed.reviewConfirmation.instructionRevision,1);
   assert.equal(progressed.resultVerification,undefined);
   const bound=f.ok(await call(session,{operation:'bindAssignment',taskId:task.id,revision:progressed.revision,
    workspaceActionId:amber.review.actionId,assignmentRole:'reviewer'})).task;
   assert.equal((await call(session,{operation:'reviewAssignment',taskId:task.id,revision:bound.revision,
    reviewerAgentId:amber.worker.id})).status,409);
   initialReview=f.ok(await call(session,{operation:'reviewAssignment',taskId:task.id,revision:bound.revision,
    reviewerAgentId:amber.reviewer.id})).task.assignments.at(-1).requestId;
  });
  const reviewed=await until(()=>request(initialReview)?.state==='completed'&&request(initialReview),'exact AMBER review after confirmation');
  assert.equal(reviewed.payload.reviewedRequestId,amber.primary.requestId);
  assert.equal(reviewed.payload.reviewedRequestVersion,request(amber.primary.requestId).version);
  const verified=[];
  await run(f,store,app,async session=>{
   for(const [row,workerRequest,reviewRequest] of [[amber,amber.primary.requestId,initialReview],[indigo,rework,finalReview]]){
    const result=f.ok(await patch(session,row,{resultEvidence:{requestId:workerRequest,version:request(workerRequest).version}})).task;
    const ver=result.resultVerification;
    assert.equal(ver.instructionRevision,row===amber?1:receipt.revision);
    assert.deepEqual(ver.sources,[workerRequest,reviewRequest].map(id=>`request:${id}:${request(id).version}`).sort());
    const progress=f.ok(await patch(session,row,{progress:'Both original and review receipts checked.'})).task;
    assert.deepEqual(progress.resultVerification,ver,'progress does not change the instruction receipt');
    assert.equal((await patch(session,row,{state:'completed'})).status,409,'publication still gates closure');
    const {taskResultRef}=await get(session,row);
    assert.deepEqual(taskResultRef,{taskId:row.taskId,receipt:ver.receiptId});
    verified.push({row,workerRequest,ver,taskResultRef});
   }
  });
  const reportText=ordinaryCorrection?'AMBER and INDIGO totals are independently verified. Combined total $18,034.80.':
   'AMBER and INDIGO totals are independently verified.';
  const taskResults=verified.map(({taskResultRef})=>taskResultRef);
  let sentReport;
  async function humanReply(text,callback){
   let input;
   const done=Promise.withResolvers();
   reportPlan={text,plan:{output:false,run:async session=>{
    try {
     await until(()=>input,'durable human report request');
     done.resolve(await callback(session,input));
    } catch(error){done.reject(error);}
   }}};
   input=f.ok(await f.api('POST','/api/branches/engine/agents/'+app.agentId+'/messages',
    {text,idempotencyKey:randomUUID()}));
   return done.promise;
  }
  const lateText='Late support result: the worksheet is still open.';
  const supportRow=ordinaryCorrection?amber:indigo;
  const supportRevision=ordinaryCorrection?1:verified[1].ver.instructionRevision;
  const supportChat=await f.createChat('Late supporting work');
  const support=await f.createIdleAgent(supportChat,'Late supporting worker');
  f.plans.set(support.id,[{hold:true}]);
  const supportRequest=await run(f,store,app,async session=>{
   const {task}=await get(session,supportRow);
   const work=f.ok(await f.tool(session,'ponderosa_workspace_start_work',{
    chatId:supportChat.id,agentId:support.id,text:'Send supporting notes later.',idempotencyKey:randomUUID(),
    taskAssignment:{taskId:task.id,revision:task.revision,role:'support'},
   }));
   assert.equal(work.taskAssignment.instructionRevision,supportRevision);
   return work.requestId;
  });
  let pendingDecision;
  const published=await humanReply('Publish one combined report for AMBER and INDIGO.',async(session,input)=>{
   const report=sentReport={intent:'direct_to_user',text:reportText,taskResults,taskResultsReplySourceEventId:input.communicationEventId};
   const obligation=()=>store.sqlite.prepare(`SELECT state,satisfied_communication_id
    FROM required_reply_obligations WHERE source_activation_id=?`).get(input.deliveryId);
   const message=body=>f.tool(session,'ponderosa_message',body);
   const refusals=[];
   for(const wrongKey of ['verificationReceiptId','receiptId']){
    const failure=await message({...report,taskResults:taskResults.map(({taskId,receipt})=>({taskId,[wrongKey]:receipt}))});
    assert.equal(failure.status,400);
    assert.match(failure.body.error,/\{taskId, receipt\}/);
    refusals.push(failure);
   }
   const requestResults=verified.map(({workerRequest})=>({requestId:workerRequest,version:request(workerRequest).version}));
   const wrongShape=await message({intent:'direct_to_user',text:reportText,
    terminalResults:[{...requestResults[0],taskId:amber.taskId}]});
   assert.equal(wrongShape.status,400);
   assert.match(wrongShape.body.error,/taskResults/);
   const wrongRoute=await message({intent:'direct_to_user',text:reportText,terminalResults:requestResults});
   assert.equal(wrongRoute.status,409);
   assert.match(wrongRoute.body.error,/taskResultRef into taskResults/);
   assert.notEqual(earlierAmberReceipt,taskResults[0].receipt);
   const stale=await message({...report,taskResults:[{taskId:amber.taskId,receipt:earlierAmberReceipt},taskResults[1]]});
   assert.equal(stale.status,409);
   assert.match(stale.body.error,/receipt changed/);
   const wrongSource=await message({...report,taskResultsReplySourceEventId:confirmation.communicationEventId});
   assert.equal(wrongSource.status,409);
   assert.match(wrongSource.body.error,/exact current/);
   assert.equal((await message({...report,messagePurpose:'progress'})).status,400);
   const progressBody={intent:'direct_to_user',messagePurpose:'progress',text:'I am preparing the combined report.',idempotencyKey:'combined-progress'};
   const progress=f.ok(await message(progressBody));
   const progressReplay=f.ok(await message(progressBody));
   assert.equal(progressReplay.eventId,progress.eventId);
   assert.equal(progressReplay.replayed,true);
   const question={mode:'text',question:'Which format should be used for the next sample?',blocking:false,
    idempotencyKey:'unrelated-format-question'};
   pendingDecision=f.ok(await f.tool(session,'ponderosa_decision',question));
   assert.equal(f.ok(await f.tool(session,'ponderosa_decision',question)).id,pendingDecision.id);

   assert.deepEqual(obligation(),{state:'pending',satisfied_communication_id:null});
   const policyPath='/api/conversations/'+indigo.chat.id+'/capabilities';
   await restrict(f,policyPath,[CAPABILITY_IDS.workspaceRead]);
   try {
    assert.equal((await get(session,indigo)).taskResultRef,undefined);
    assert.deepEqual((await get(session,amber)).taskResultRef,taskResults[0]);
    const denied=await message(report);
    assert.equal(denied.status,409,'prepared coverage cannot be submitted after destination read revocation');
   } finally { await restrict(f,policyPath,[]); }
   for(const {row,taskResultRef} of verified){
    const readback=await get(session,row);
    assert.deepEqual(readback.taskResultRef,taskResultRef);
    assert.deepEqual(readback.deliveries,[]);
    assert.ok(['open','waiting'].includes(readback.task.state));
   }
   assert.deepEqual(obligation(),{state:'pending',satisfied_communication_id:null});
   t.diagnostic(JSON.stringify({wrongField:refusals[0],wrongShape,wrongRoute,stale,wrongSource,progress:progress.eventId}));
   // Advance the selected Task's version after the outer receipt read but before commit.
   const originalVerify=AssistantTaskStore.prototype.verifiedResultKey;
   let advanced=false;
   AssistantTaskStore.prototype.verifiedResultKey=function(task, source) {
    const key=originalVerify.call(this,task,source);
    if (!advanced && task.id===indigo.taskId && key && !store.sqlite.inTransaction) {
     advanced=true;
     this.update({agentId:task.agentId,projectId:task.projectId,conversationId:task.conversationId},
      task.id,task.revision,{progress:'Independent review completed before publication.'});
    }
    return key;
   };
   try {
    const stale=await message(report);
    assert.ok(advanced);
    assert.equal(stale.status,409);
    assert.match(stale.body.error,/changed before publication/);
    assert.deepEqual(obligation(),{state:'pending',satisfied_communication_id:null});
   } finally {
    AssistantTaskStore.prototype.verifiedResultKey=originalVerify;
   }
   // Stage two genuine Task snapshots already written by the fixture's native tools.
   // The older one was accepted before the operator requested independent review.
   const selectAmber=()=>store.sqlite.prepare('SELECT revision,details_json FROM assistant_tasks WHERE id=?').get(amber.taskId);
   const latestAmber=selectAmber();
   const swap=store.sqlite.prepare('UPDATE assistant_tasks SET details_json=?,revision=revision+1 WHERE id=? AND revision=?');
   assert.equal(swap.run(earlierAmberDetails,amber.taskId,latestAmber.revision).changes,1);
   const oldRef=(await get(session,amber)).taskResultRef;
   assert.deepEqual(oldRef,{taskId:amber.taskId,receipt:earlierAmberReceipt});
   const original=AssistantTaskStore.prototype.verifiedResultKey;
   let readBeforeCommit;
   AssistantTaskStore.prototype.verifiedResultKey=function(task,source){
    const key=original.call(this,task,source);
    if (!readBeforeCommit && task.id===amber.taskId && key && !store.sqlite.inTransaction) {
     assert.equal(task.resultVerification.receiptId,earlierAmberReceipt);
     assert.equal(swap.run(latestAmber.details_json,task.id,task.revision).changes,1);
     readBeforeCommit={oldVersion:task.revision,newVersion:selectAmber().revision};
    }
    return key;
   };
   let raced;
   try {
    raced=await message({...report,taskResults:[oldRef,taskResults[1]]});
   } finally {
    AssistantTaskStore.prototype.verifiedResultKey=original;
    if (!readBeforeCommit) swap.run(latestAmber.details_json,amber.taskId,selectAmber().revision);
   }
   assert.ok(readBeforeCommit,'Both real receipts crossed the outer-selection / immediate-transaction boundary');
   assert.equal(readBeforeCommit.newVersion,readBeforeCommit.oldVersion+1);
   assert.equal(raced.status,409);
   assert.match(raced.body.error,/receipt changed/u);
   assert.deepEqual(obligation(),{state:'pending',satisfied_communication_id:null});
   const coverage=(...refs)=>store.sqlite.prepare(
    'SELECT COUNT(*) AS count FROM assistant_report_sources WHERE speaker_agent_id=? AND source_key IN (SELECT value FROM json_each(?))',
   ).get(app.agentId,JSON.stringify(refs.map(({taskId,receipt})=>'task-result:'+taskId+':'+receipt))).count;
   assert.equal(coverage(oldRef,...taskResults),0);
   const newest=await get(session,amber);
   assert.deepEqual(newest.taskResultRef,taskResults[0]);
   assert.ok(newest.task.resultVerification.sources.length>=2,'Newest result includes independent review evidence');
   assert.equal(request(amber.primary.requestId).state,'completed','Original builder evidence remains readable');
   t.diagnostic(JSON.stringify({receiptRace:true,oldRef,newRef:newest.taskResultRef,
    ...readBeforeCommit,reply:obligation().state,staleCoverage:coverage(oldRef),status:raced.status}));

   const first=f.ok(await f.tool(session,'ponderosa_message',report));
   const replay=f.ok(await f.tool(session,'ponderosa_message',{...report,text:'Retry the same exact receipts.'}));
   assert.equal(replay.eventId,first.eventId);
   assert.equal(replay.replayed,true);
   assert.deepEqual(obligation(),{state:'satisfied',satisfied_communication_id:first.eventId});
   return first;
  });
  const archivePaths=taskResults.map(({taskId,receipt})=>route+'/'+encodeURIComponent(taskId)+'/receipts/'+encodeURIComponent(receipt));
  const oldReceiptText=f.ok(await f.api('GET',archivePaths[1]));
  assert.equal((await f.api('GET',route+'/'+encodeURIComponent(amber.taskId)+'/receipts/'+taskResults[1].receipt)).status,404);
  await restrict(f,'/api/conversations/'+indigo.chat.id+'/capabilities',[CAPABILITY_IDS.workspaceRead]);
  try { assert.equal((await f.api('GET',archivePaths[1])).status,404); }
  finally { await restrict(f,'/api/conversations/'+indigo.chat.id+'/capabilities',[]); }
  async function rejectLateSupport(currentRevision) {
   const lateSession=await until(()=>f.sessions.get(support.id),'held support worker');
   f.ok(await f.tool(lateSession,'ponderosa_update_request',{text:lateText}));
   lateSession.finish();
   await until(()=>request(supportRequest)?.state==='completed','separate late native worker result');
   await run(f,store,app,async session=>{
    const {task}=await get(session,supportRow);
    assert.ok(['open','waiting'].includes(task.state),'window before Task closure');
    assert.equal(task.instructionRevision,currentRevision);
    assert.equal(task.assignments.find(row=>row.requestId===supportRequest).instructionRevision,supportRevision);
    const evidence=task.evidence.find(item=>item.referenceId===supportRequest && item.state==='completed');
    assert.ok(evidence);
    const eventId='assistant-watch-update:'+evidence.id;
    const communication=()=>new CoordinationV3Store(store.sqlite).runtimeCommunication(eventId);
    assert.equal(communication(),undefined);
    const refused=await call(session,{operation:'notify',taskId:task.id,evidenceId:evidence.id,text:lateText});
    assert.equal(refused.status,409);
    assert.match(refused.body.error,/historical watch evidence/);
    assert.equal(communication(),undefined,'late update must not enter the canonical outbox');
    t.diagnostic(JSON.stringify({supportRequest,supportRevision,currentRevision,noticeStatus:refused.status,newCommunication:0}));
    if(ordinaryCorrection){
     const exact=task.evidence.find(item=>item.referenceId===amber.primary.requestId&&item.state==='completed');
     const replay=f.ok(await call(session,{operation:'notify',taskId:task.id,evidenceId:exact.id,text:task.result}));
     assert.equal(replay.communicationEventId,published.eventId);
     assert.equal(replay.replayed,true);
    }
   });
  }
  if(ordinaryCorrection)await rejectLateSupport(supportRevision);
  await run(f,store,app,async session=>{
   for(const {row,ver} of verified){
    const {task,deliveries,taskResultRef}=await get(session,row);
    assert.equal(taskResultRef,undefined);
    assert.equal(deliveries[0].communicationEventId,published.eventId);
    assert.deepEqual(task.resultVerification,ver);
    assert.equal(f.ok(await patch(session,row,{state:'completed'})).task.state,'completed');
   }
   assert.equal((await call(session,{operation:'retireWorker',taskId:indigo.taskId,workerAgentId:indigo.worker.id})).status,404);
   const retired=f.ok(await call(session,{operation:'retireWorker',taskId:amber.taskId,workerAgentId:amber.worker.id}));
   assert.equal(retired.workerAgentId,amber.worker.id);
   assert.equal(request(amber.primary.requestId).state,'completed','retirement retains native result history');
  });
  if(ordinaryCorrection)await f.reopen();
  const recap=await humanReply('Please summarize those results again.',async(session,input)=>{
   const late=f.ok(await f.tool(session,'ponderosa_message',
    queueMessage(amber.taskId,1,'The worksheet is still open.')));
   assert.equal(late.eventId,amber.queued);
   assert.equal(late.replayed,true,'A final cannot be followed by a replacement of the canonical queued milestone');
   const reopened=f.ok(await f.tool(session,'ponderosa_message',sentReport));
   assert.equal(reopened.eventId,published.eventId);
   assert.equal(reopened.replayed,true);
   assert.equal(store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE source_activation_id=?').pluck()
    .get(input.deliveryId),'pending');
   for(const {row} of verified)assert.equal((await get(session,row)).task.state,'completed');
   return f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Recap: AMBER and INDIGO are complete.'}));
  });
  assert.notEqual(recap.eventId,published.eventId);
  const detail=await f.detail(app.agentId,'/api/branches/engine');
  const report=detail.messages.filter(item=>item.text.startsWith(reportText));
  assert.equal(report.length,1);
  assert.ok(report[0].text.includes(amberAmount));
  assert.ok(report[0].text.includes(indigoAmount));
  if(ordinaryCorrection){
   const questions=store.sqlite.prepare(`SELECT id,json_extract(payload_json,'$.assistantCorrectionChoices') choices
    FROM runtime_communications WHERE project_id=? AND json_extract(payload_json,'$.assistantCorrectionSourceEventId')=?`)
    .all(app.projectId,receipt.sourceId);
   assert.equal(questions.length,1);
   assert.equal(questions[0].id,receipt.resolution.questionId);
   assert.deepEqual(JSON.parse(questions[0].choices).map(choice=>choice.taskId),rows.map(row=>row.taskId));
   t.diagnostic(JSON.stringify({clarifications:questions.length,corrections:1,selected:'INDIGO',amberAmount,indigoAmount,
    combinedTotal:'18034.80',reports:report.length}));
  }
  for(const {row} of verified)assert.ok(report[0].text.includes('#assistant-task='+row.taskId));
  assert.equal(detail.messages.filter(item=>item.text==='Recap: AMBER and INDIGO are complete.').length,1);
  assert.equal(detail.messages.filter(item=>item.text==='I am preparing the combined report.').length,1);
  assert.deepEqual(detail.messages.filter(item=>item.text===queuedText).map(item=>item.communicationEventId).sort(),
   [amber.queued,indigo.queued,indigo.correctedQueue].sort());
  assert.equal(detail.messages.some(item=>item.text==='The worksheet is still open.'),false);
  t.diagnostic(JSON.stringify({report:published.eventId,recap:recap.eventId,
   tasks:verified.map(({row,ver})=>({task:row.taskId,sources:ver.sources,revision:ver.instructionRevision}))}));
  assert.equal(detail.messages.some(item=>item.text.includes(lateText)),false);
  const later=(await load()).find(item=>item.id===indigo.taskId);
  const amended=f.ok(await f.api('POST',endpoint,{
   text:'For INDIGO only, recheck the total against the new sheet.',idempotencyKey:'indigo-new-sheet',revision:later.revision,
  },headers)).task;
  const currentRevision=amended.corrections.at(-1).revision;
  assert.ok(currentRevision>receipt.revision);
  if(!ordinaryCorrection)await rejectLateSupport(currentRevision);
  await f.reopen();
  const historical=(await load()).find(item=>item.id===supportRow.taskId).evidenceLinks.find(link=>
   link.label.startsWith('Historical watch evidence') && new URL(link.href,'http://localhost').searchParams.get('focus')==='request:'+supportRequest);
  assert.ok(historical,'the exact historic Request stays inspectable after reopen');
  assert.deepEqual(f.ok(await f.api('GET',archivePaths[1])),oldReceiptText,'saved receipt stays exact after revision and reopen');
  if(webDist){
   const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
   const origin=await f.listen();
   const browser=await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE??'/usr/bin/google-chrome',headless:true});
   try {
    const context=await browser.newContext({serviceWorkers:'block',
     viewport:{width:Number(process.env.TEST_WIDTH??1365),height:800}});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const tabs=await Promise.all([context.newPage(),context.newPage()]);
    const question=tab=>tab.getByRole('region',{name:'Chat Questions',exact:true})
     .locator('details[id="decision:'+pendingDecision.id+'"]');
    const check=async tab=>{
     const message=tab.locator('.chat-message-frame').filter({hasText:reportText});
     await message.waitFor({timeout:8000});
     await tab.locator('.chat-scroll-region:not([aria-busy=true])').waitFor({timeout:8000});
     assert.equal(await message.count(),1);
     assert.equal(await message.getByRole('link',{name:'Verified Task evidence'}).count(),2);
     const milestones=tab.locator('.chat-message-frame').filter({hasText:queuedText});
     const older=tab.getByRole('button',{name:/Load Older (Messages|History)/u});
     if (await milestones.count()<3 && await older.isVisible()) await older.click();
     await milestones.nth(2).waitFor({state:'attached',timeout:8000});
     assert.equal(await milestones.count(),3);
     assert.equal(await tab.locator('.chat-message-frame').filter({hasText:'The worksheet is still open.'}).count(),0);
     const row=question(tab);
     await row.waitFor();
     assert.equal(await row.count(),1);
     assert.equal(await row.getByRole('button',{name:'Answer',exact:true}).isEnabled(),true);
    };
    await Promise.all(tabs.map(tab=>tab.goto(origin+'/assistant')));
    await Promise.all(tabs.map(check));
    await tabs[0].reload();
    await check(tabs[0]);
    const archived=tabs[0].locator('.chat-message-frame').filter({hasText:reportText})
     .getByRole('link',{name:'Saved receipt',exact:true}).nth(1);
    assert.equal(await archived.getAttribute('href'),archivePaths[1]);
    const receiptPage=tabs[0];
    await Promise.all([receiptPage.waitForURL(origin+archivePaths[1]),archived.click()]);
    const renderedReceipt=await receiptPage.locator('body').innerText();
    assert.match(renderedReceipt,/Published \d{4}-\d{2}-\d{2}T/u);
    assert.equal(renderedReceipt,oldReceiptText);
    await receiptPage.goBack();
    await check(receiptPage);

    await question(tabs[1]).getByRole('button',{name:'Answer',exact:true}).click();
    await question(tabs[1]).getByRole('textbox',{name:'Your Answer',exact:true}).fill('Use the same worksheet format.');
    await question(tabs[1]).getByRole('button',{name:'Send Response',exact:true}).click();
    await until(async()=>f.ok(await f.api('GET','/api/branches/engine/decisions?id='+pendingDecision.id))[0]?.status==='resolved',
     'one canonical Decision answer');
    const answers=store.sqlite.prepare('SELECT count(*) AS n FROM agent_activations WHERE dedupe_key=?')
     .get('message:decision:'+pendingDecision.id+':response').n;
    assert.equal(answers,1);
    await tabs[0].goto(origin+'/assistant#assistant-task='+encodeURIComponent(supportRow.taskId));
    const historical=tabs[0].getByRole('link',{name:/Historical watch evidence/u})
     .and(tabs[0].locator(`a[href*="${encodeURIComponent(supportRequest)}"]`));
    await historical.waitFor();
    const destination=new URL(await historical.getAttribute('href'),origin);
    assert.equal(destination.searchParams.get('focus'),'request:'+supportRequest);
    const [trace]=await Promise.all([tabs[0].waitForEvent('popup'),historical.click()]);
    await trace.waitForURL(destination.href,{timeout:8000});
    await trace.close();
    t.diagnostic(JSON.stringify({oldReceiptAfterCorrection:true,lateNativeEvidenceAfterReopen:true,tabs:2,reload:1,canonicalMilestones:3,oneFinal:true,
     decisionId:pendingDecision.id,decisionAnswers:answers}));

   } finally { await browser.close(); }
  }
  if(!ordinaryCorrection)await run(f,store,app,async session=>{
   const milestone=queueMessage(indigo.taskId,currentRevision,'Current INDIGO revision queued.');
   const notice=f.ok(await f.tool(session,'ponderosa_message',milestone));
   assert.equal(f.ok(await f.tool(session,'ponderosa_message',milestone)).eventId,notice.eventId);
   t.diagnostic(JSON.stringify({currentMilestone:notice.eventId,currentRevision}));
  });
 },{webDist,storeFactory:directory=>store=new AgentStore(directory),
  providerRunPlan:({agentId,input})=>{
   if(agentId!==assistantId){
    if(input.prompt.includes('Build AMBER')) return {output:false,run:async session=>
     assert.equal((await session.tool('ponderosa_update_request',{text:`AMBER verified total ${amberAmount}.`})).success,true)};
    return;
   }
   if(creationPlan&&input.prompt.includes(creationPlan.text)){
    const {plan}=creationPlan;
    creationPlan=undefined;
    return plan;
   }
   if(reportPlan&&input.prompt.includes(reportPlan.text)){
    const {plan}=reportPlan;
    reportPlan=undefined;
    return plan;
   }
   if(confirmationPlan&&input.prompt.includes('I confirm review for AMBER and INDIGO.'))return confirmationPlan;
   return {output:false,run:async()=>{}};
  }});
});

test('ordinary Send attaches cross-Chat work and its watch before dispatch, then replays the receipt after restart',options,t=>{
 let store;
 return withFixture(t,async f=>{
  const app=await assistant(f);
  const chat=await f.createChat('Worksheet destination');
  const worker=await f.createIdleAgent(chat,'Worksheet worker');
  const sameName=await f.createIdleAgent(chat,'Worksheet worker');
  f.plans.set(worker.id,[{output:false,run:async session=>
   f.ok(await f.tool(session,'ponderosa_update_request',{text:'Worksheet verified'}))}]);
  let input,finished=false,error,receipt,args,taskId;
  const requests=()=>store.sqlite.prepare('SELECT id FROM coordination_requests WHERE recipient_agent_id IN (?,?)').all(worker.id,sameName.id);
  const watches=()=>store.sqlite.prepare('SELECT id FROM assistant_task_watches WHERE task_id=?').all(taskId);
  f.plans.set(app.agentId,[{output:false,run:async session=>{
   try{
    await until(()=>input,'durable ordinary Send');
    const task=f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'create',assignment:{
     communicationEventId:input.communicationEventId,outcome:'Verify this worksheet',acceptanceCriteria:['Return exact total'],
    }})).task;
    taskId=task.id;
    args={chatId:chat.id,agentId:worker.id,text:'Verify this worksheet',idempotencyKey:'exact-worksheet',
     taskAssignment:{taskId,revision:task.revision,role:'builder'}};
    const start=body=>f.tool(session,'ponderosa_workspace_start_work',body);
    const db=store.sqlite;
    db.exec(`CREATE TEMP TRIGGER fixture_rollback_watch BEFORE INSERT ON assistant_task_watches
     BEGIN SELECT RAISE(ABORT,'fixture lost work attachment'); END`);
    try{
     const refused=await start(args);
     assert.equal(refused.status,409);
     assert.match(refused.body.error,/fixture lost work attachment/);
     assert.equal(requests().length,0);
     assert.equal(db.prepare("SELECT count(*) n FROM workspace_agent_actions WHERE idempotency_key='exact-worksheet'").get().n,0);
    }finally{db.exec('DROP TRIGGER fixture_rollback_watch');}
    receipt=f.ok(await start(args));
    assert.equal(receipt.taskAssignment.taskId,taskId);
    assert.equal(receipt.taskAssignment.instructionRevision,1);
    assert.equal(receipt.requestId,receipt.actionId);
    assert.equal(receipt.agentId,worker.id);
    assert.equal(watches().length,1);
    const bound=f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'get',taskId})).task;
    assert.equal(bound.assignments[0].requestId,receipt.requestId);
    assert.equal(bound.watches[0].target.id,receipt.requestId);
    const stale=await start({...args,idempotencyKey:'stale-same-name',agentId:sameName.id});
    assert.equal(stale.status,409);
    assert.match(stale.body.error,/task changed/i);
    const other=await start({...args,idempotencyKey:'duplicate-same-name',agentId:sameName.id,
     taskAssignment:{...args.taskAssignment,revision:bound.revision}});
    assert.equal(other.status,409);
    assert.match(other.body.error,/primary builder/);
    assert.equal(requests().length,1);
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Worksheet assigned.'}));
   }catch(e){error=e;}finally{finished=true;}
  }}]);
  input=f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
   text:'Verify this worksheet in the destination Chat.',idempotencyKey:randomUUID(),
  }));
  await until(()=>finished,'ordinary Send assignment finished');
  if(error)throw error;
  await until(()=>new CoordinationV3Store(store.sqlite).getRequest(receipt.requestId)?.state==='completed','original child finished');
  await f.reopen();
  const path='/api/conversations/'+chat.id+'/capabilities';
  await restrict(f,path,[CAPABILITY_IDS.workspaceStartWork]);
  await run(f,store,app,async session=>{
   const denied=await f.tool(session,'ponderosa_workspace_start_work',args);
   assert.equal(denied.status,403);
   assert.equal(denied.body.requestId,undefined);
  });
  await restrict(f,path,[]);
  await run(f,store,app,async session=>{
   const replay=f.ok(await f.tool(session,'ponderosa_workspace_start_work',args));
   assert.equal(replay.replayed,true);
   assert.equal(replay.requestId,receipt.requestId);
   assert.deepEqual(replay.taskAssignment,receipt.taskAssignment);
  });
  assert.deepEqual(requests(),[{id:receipt.requestId}]);
  assert.equal(watches().length,1);
  assert.equal(f.turns.filter(turn=>turn.agentId===worker.id).length,1);
 },{storeFactory:directory=>store=new AgentStore(directory)});
});

for(const edit of ['progress','instruction','revocation'])
test(`a pending Task worker preserves exact custody across restart and ${edit}`,options,t=>{
 let store;
 return withFixture(t,async f=>{
  const app=await assistant(f),chat=await f.createChat('Provisioning destination');
  let input,args,pending,error,done=false;
  const key='provision-exact-worker';
  const readReceipt=()=>JSON.parse(store.sqlite.prepare('SELECT result_json result FROM workspace_agent_actions WHERE idempotency_key=?').get(key).result);
  const request=id=>new CoordinationV3Store(store.sqlite).getRequest(id);
  f.plans.set(app.agentId,[{output:false,run:async session=>{
   try{
    await until(()=>input,'durable provisioning request');
    const task=f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'create',assignment:{
     communicationEventId:input.communicationEventId,outcome:'Check a worksheet',acceptanceCriteria:['Verify the total'],
    }})).task;
    args={chatId:chat.id,title:'Temporary worksheet worker',engine:'codex',text:'Check the worksheet',idempotencyKey:key,
     taskAssignment:{taskId:task.id,revision:task.revision,role:'builder'}};
    const db=store.sqlite;
    db.exec(`CREATE TEMP TRIGGER fixture_interrupt_new_watch BEFORE INSERT ON assistant_task_watches
     BEGIN SELECT RAISE(ABORT,'fixture interrupted after provisioning'); END`);
    try{
     const response=await f.tool(session,'ponderosa_workspace_start_work',args);
     assert.equal(response.status,409);
     assert.match(response.body.error,/interrupted after provisioning/);
     pending=readReceipt();
     assert.equal(pending.pending,true);
     assert.equal(request(pending.actionId),undefined);
     assert.equal(f.turns.filter(turn=>turn.agentId===pending.agentId).length,0);
    }finally{db.exec('DROP TRIGGER fixture_interrupt_new_watch');}
    const milestone=await f.tool(session,'ponderosa_message',{intent:'direct_to_user',messagePurpose:'progress',
     text:'Worksheet worker dispatched.',taskProgress:{taskId:task.id,instructionRevision:task.instructionRevision??1,milestone:'queued'}});
    assert.equal(milestone.status,409);
    assert.match(milestone.body.error,/committed Task admission/);
    f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Worksheet worker is awaiting attachment.'}));
   }catch(e){error=e;}finally{done=true;}
  }}]);
  input=f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
   text:'Provision a worker to check this worksheet.',idempotencyKey:randomUUID(),
  }));
  await until(()=>done,'worker provisioned without dispatch');
  if(error)throw error;
  if(edit==='progress')await run(f,store,app,async session=>{
   const {task}=f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'update',
    taskId:args.taskAssignment.taskId,revision:args.taskAssignment.revision,patch:{progress:'Worksheet acquired'}}));
   assert.ok(task.revision>args.taskAssignment.revision);
  });
  if(edit==='instruction'){
   const {task}=f.ok(await f.api('POST','/api/branches/assistant/tasks/'+args.taskAssignment.taskId+'/feedback',{
    text:'Check a different worksheet',revision:args.taskAssignment.revision,idempotencyKey:randomUUID(),
   },{'x-ponderosa-assistant':app.agentId}));
   assert.ok(task.revision>args.taskAssignment.revision);
   assert.equal(task.corrections.length,1);
  }
  await f.reopen();
  assert.deepEqual(readReceipt(),pending);
  assert.equal(request(pending.actionId),undefined);
  const capabilityPath='/api/conversations/'+chat.id+'/capabilities';
  if(edit==='revocation')await restrict(f,capabilityPath,[CAPABILITY_IDS.workspaceStartWork]);
  f.plans.set(pending.agentId,[{output:false,run:async session=>
   f.ok(await f.tool(session,'ponderosa_update_request',{text:'Provisioned worker completed'}))}]);
  await run(f,store,app,async session=>{
   const start=body=>f.tool(session,'ponderosa_workspace_start_work',body);
   if(edit!=='revocation'){
    const {task}=f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'get',taskId:args.taskAssignment.taskId}));
    const competing=await start({...args,idempotencyKey:'competing-provision',
     taskAssignment:{...args.taskAssignment,revision:task.revision}});
    assert.equal(competing.status,409);
    assert.match(competing.body.error,/Reuse the original workspace key/);
   }
   if(edit!=='progress'){
    const refused=await start(args);
    assert.equal(refused.status,edit==='revocation'?403:409);
    assert.match(refused.body.error,edit==='revocation'?/destination settings/i:/reserved Task instructions changed/i);
    return;
   }
   const admitted=f.ok(await start(args));
   assert.equal(admitted.actionId,pending.actionId);
   assert.equal(admitted.agentId,pending.agentId);
   assert.equal(admitted.sourceRunId,pending.sourceRunId);
   assert.equal(admitted.requestId,pending.actionId);
  });
  if(edit==='instruction'){
   assert.deepEqual(readReceipt(),pending);
   assert.equal(request(pending.actionId),undefined);
   assert.equal(f.turns.filter(turn=>turn.agentId===pending.agentId).length,0);
   assert.equal(store.listAgents(chat.projectId).filter(agent=>agent.conversationId===chat.id).length,1);
   return;
  }
  if(edit==='revocation'){
   assert.deepEqual(readReceipt(),pending);
   assert.equal(request(pending.actionId),undefined);
   assert.equal(f.turns.filter(turn=>turn.agentId===pending.agentId).length,0);
   await restrict(f,capabilityPath,[]);
   await run(f,store,app,async session=>{
    assert.equal(f.ok(await f.tool(session,'ponderosa_workspace_start_work',args)).requestId,pending.actionId);
   });
  }
  await until(()=>request(pending.actionId)?.state==='completed','one provisioned worker completion');
  assert.equal(store.listAgents(chat.projectId).filter(agent=>agent.conversationId===chat.id).length,1);
  assert.equal(f.turns.filter(turn=>turn.agentId===pending.agentId).length,1);
  const row=store.sqlite.prepare('SELECT count(*) n FROM assistant_task_watches WHERE task_id=?').get(args.taskAssignment.taskId);
  assert.equal(row.n,1);
 },{storeFactory:directory=>store=new AgentStore(directory)});
});

for(const [condition,role] of [['source','builder'],['destination','reviewer'],['correction','builder'],['submission','support'],['authorized','support']])
test(`initial Task workspace admission checks ${condition} for ${role}`,options,t=>{
 let store, onWorkerOpen;
 return withFixture(t,async f=>{
  const app=await assistant(f);
  const chat=await f.createChat('Task admission destination');
  const worker=await f.createIdleAgent(chat,'Task admission worker');
  const legacy=await f.createIdleAgent(chat,'Unrelated workspace worker');
  const request=id=>new CoordinationV3Store(store.sqlite).getRequest(id);
  const initialText='Read the original worksheet';
  let revokedAtOpen=false;
  onWorkerOpen=({agentId})=>{
   if(condition!=='submission'||agentId!==worker.id||revokedAtOpen)return;
   new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:worker.id,expectedRevision:0,
    restrictedCapabilityIds:[CAPABILITY_IDS.workspaceStartWork],actor:'operator',reason:'Fixture revocation after admission'});
   revokedAtOpen=true;
  };
  let input, receipt, correction, unrelated, error, finished=false;
  f.plans.set(app.agentId,[{output:false,run:async session=>{
   try{
    await until(()=>input,'canonical Task origin');
    const call=body=>f.tool(session,'ponderosa_assistant_task',body);
    const {task}=f.ok(await call({operation:'create',assignment:{
     communicationEventId:input.communicationEventId,outcome:'Check worksheet',acceptanceCriteria:['Return exact total'],
    }}));
    const start=body=>f.tool(session,'ponderosa_workspace_start_work',{chatId:chat.id,idempotencyKey:randomUUID(),...body});
    receipt=f.ok(await start({agentId:worker.id,text:initialText,
     taskAssignment:{taskId:task.id,revision:task.revision,role}}));
    assert.equal(request(receipt.requestId).state,'open');
    assert.equal(f.turns.filter(turn=>turn.agentId===worker.id).length,0);
    const {task:bound}=f.ok(await call({operation:'get',taskId:task.id}));
    assert.equal(bound.assignments[0].requestId,receipt.requestId);
    assert.equal(bound.watches[0].target.id,receipt.requestId);
    if(condition==='source'){
     unrelated=f.ok(await start({agentId:legacy.id,text:'Unrelated plain Workspace dispatch'}));
     await restrict(f,`/api/branches/${app.branchId}/agents/${app.agentId}/capabilities`,[CAPABILITY_IDS.workspaceStartWork]);
    }
    if(condition==='destination')await restrict(f,'/api/agents/'+worker.id+'/capabilities',[CAPABILITY_IDS.workspaceStartWork]);
    if(condition==='correction'){
     const feedback=f.ok(await f.api('POST','/api/branches/assistant/tasks/'+task.id+'/feedback',{
      text:'Use the revised worksheet only',idempotencyKey:randomUUID(),revision:bound.revision,
     },{'x-ponderosa-assistant':app.agentId}));
     correction=feedback.task.corrections.at(-1);
     assert.equal(request(correction.requestId).recipientAgentId,worker.id);
    }
   }catch(e){error=e;}finally{finished=true;}
  }}]);
  input=f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
   text:'Assign a worksheet check.',idempotencyKey:randomUUID(),
  }));
  await until(()=>finished,'committed assignment and changed admission authority');
  if(error)throw error;
  const attempt=()=>store.sqlite.prepare(`SELECT r.status,r.terminal_at terminalAt,a.last_delivery_error error
    FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id
    JOIN scheduler_run_activations sa ON sa.activation_id=a.id JOIN scheduler_runs r ON r.id=sa.run_id
    WHERE s.source_kind='request' AND s.source_id=? AND r.agent_id=? ORDER BY r.rowid LIMIT 1`)
   .get(receipt.requestId,worker.id);
  const originalTurn=()=>f.turns.find(turn=>turn.agentId===worker.id&&turn.input.prompt.includes(initialText));
  if(condition==='authorized'){
   await until(originalTurn,'authorized Task provider submission');
   await f.settled(worker.id);
   assert.equal(f.turns.filter(turn=>turn.agentId===worker.id).length,1);
  }else{
   await until(()=>attempt()?.terminalAt||originalTurn(),'exact initial Task lease refuses or reaches provider');
   assert.equal(Boolean(originalTurn()),false,'original Task instructions reached the provider after authority changed');
   assert.ok(attempt()?.terminalAt,'the exact initial Task lease reached a terminal refusal');
   if(condition==='submission')assert.equal(revokedAtOpen,true,'the policy changed after provider admission');
   t.diagnostic(`Initial Task lease settled as ${attempt().status} with no original provider submission.`);
   assert.equal(f.turns.filter(turn=>turn.agentId===worker.id&&!turn.input.prompt.includes('Use the revised worksheet only')).length,0);
   if(correction){
    await until(()=>f.turns.some(turn=>turn.agentId===worker.id&&turn.input.prompt.includes('Use the revised worksheet only')),
     'current correction reaches provider');
    assert.equal(f.turns.filter(turn=>turn.agentId===worker.id).length,1);
   }
   if(unrelated){
    await until(()=>f.turns.some(turn=>turn.agentId===legacy.id),'legacy unrelated work reaches provider');
    assert.equal(request(unrelated.requestId).recipientAgentId,legacy.id);
   }
  }
 },{storeFactory:directory=>store=new AgentStore(directory),schedulerMaxConcurrentRuns:1,onProviderOpen:options=>onWorkerOpen?.(options)});
});

for(const olderRecord of [false,true])
test(`a corrected support-only Workspace Task admits the exact current instruction (${olderRecord?'older record':'current record'})`,options,t=>{
 let store;
 return withFixture(t,async f=>{
  const app=await assistant(f),chat=await f.createChat('Corrected Task destination');
  const oldWorker=await f.createIdleAgent(chat,'Original support');
  const newWorker=await f.createIdleAgent(chat,'Corrected assignment');
  const role=olderRecord?'reviewer':'support';
  const owner={agentId:app.agentId,projectId:app.projectId,conversationId:app.chatId};
  const request=id=>new CoordinationV3Store(store.sqlite).getRequest(id);
  const headers={'x-ponderosa-assistant':app.agentId};
  let input,oldReceipt,newReceipt,binding,currentInstruction,storedAfterCorrection,storedAfterBinding,error,finished=false;
  f.plans.set(app.agentId,[{output:false,run:async session=>{
   try{
    await until(()=>input,'canonical support Task origin');
    const call=body=>f.tool(session,'ponderosa_assistant_task',body).then(f.ok);
    const {task}=await call({operation:'create',assignment:{communicationEventId:input.communicationEventId,
     outcome:'Check the worksheet',acceptanceCriteria:['Check all cells']}});
    const load=()=>call({operation:'get',taskId:task.id}).then(result=>result.task);
    const start=(worker,revision,role,text)=>f.tool(session,'ponderosa_workspace_start_work',{
     chatId:chat.id,agentId:worker.id,text,idempotencyKey:randomUUID(),taskAssignment:{taskId:task.id,revision,role},
    }).then(f.ok);
    oldReceipt=await start(oldWorker,task.revision,'support','Original worksheet support');
    const bound=await load();
    assert.equal(bound.assignments.length,1);
    assert.equal(bound.assignments[0].role,'support');

    const workspace=new WorkspaceStore(f.dataDir);
    let edited;
    try{
     // Foreground tools cannot rewrite criteria. Exercise the supported store edit with the real Task and binding.
     const tasks=new AssistantTaskStore(store,new CoordinationV3Store(store.sqlite),workspace,{
      isAssistant:candidate=>candidate.agentId===owner.agentId,
     });
     edited=tasks.update(owner,task.id,bound.revision,{acceptanceCriteria:['Check the first sheet only']});
    }finally{workspace.close();}
    assert.ok(edited.instructionRevision>oldReceipt.taskAssignment.instructionRevision);
    let corrected=edited;
    const corrections=['Include the updated totals from the first sheet'];
    if(olderRecord)corrections.push('Use the closing total from the first sheet');
    for(const text of corrections){
     corrected=f.ok(await f.api('POST','/api/branches/assistant/tasks/'+task.id+'/feedback',{
      text,idempotencyKey:randomUUID(),revision:corrected.revision,
     },headers)).task;
    }
    const correction=corrected.corrections.at(-1);
    assert.equal(correction.requestId,undefined,'the correction precedes any primary binding');
    currentInstruction=correction.revision;
    assert.ok(currentInstruction>edited.instructionRevision);
    storedAfterCorrection=(await load()).instructionRevision;
    if(olderRecord){
     // Replay the pre-fix on-disk shape with an older stored instruction revision and a newer correction.
     store.sqlite.prepare("UPDATE assistant_tasks SET details_json=json_set(details_json,'$.instructionRevision',?) WHERE id=?")
      .run(edited.instructionRevision,task.id);
    }
    newReceipt=await start(newWorker,corrected.revision,role,'Corrected first-sheet assignment');
    const latest=await load();
    binding=latest.assignments.find(item=>item.requestId===newReceipt.requestId);
    storedAfterBinding=latest.instructionRevision;
    assert.ok(latest.watches.some(watch=>watch.target.id===newReceipt.requestId));
    assert.equal(request(oldReceipt.requestId).state,'open');
    assert.equal(f.turns.filter(turn=>turn.agentId===oldWorker.id||turn.agentId===newWorker.id).length,0);
    await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Worksheet Task prepared.'}).then(f.ok);
   }catch(e){error=e;}finally{finished=true;}
  }}]);
  input=f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
   text:'Check the worksheet with supporting work.',idempotencyKey:randomUUID(),
  }));
  await until(()=>finished,'Task correction and fresh Workspace dispatch');
  if(error)throw error;
  const settled=id=>store.sqlite.prepare(`SELECT run.status FROM activation_sources source
   JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
   JOIN scheduler_runs run ON run.id=attached.run_id
   WHERE source.source_kind='request' AND source.source_id=? AND run.terminal_at IS NOT NULL
   ORDER BY run.rowid LIMIT 1`).get(id);
  await until(()=>settled(oldReceipt.requestId)&&settled(newReceipt.requestId),'both exact Request attempts settle');
  const oldTurns=f.turns.filter(turn=>turn.agentId===oldWorker.id).length;
  const newTurns=f.turns.filter(turn=>turn.agentId===newWorker.id).length;
  t.diagnostic(JSON.stringify({olderRecord,role,currentInstruction,storedAfterCorrection,storedAfterBinding,
   receiptRevision:newReceipt.taskAssignment.instructionRevision,bindingRevision:binding.instructionRevision,oldTurns,newTurns,
   oldAttempt:settled(oldReceipt.requestId).status,newAttempt:settled(newReceipt.requestId).status}));
  assert.equal(oldTurns,0,'superseded support never reached the provider');
  assert.equal(newTurns,1,'the new assignment reached the provider exactly once');
  assert.equal(request(newReceipt.requestId).state,'completed');
  assert.equal(newReceipt.taskAssignment.instructionRevision,currentInstruction);
  assert.equal(binding.instructionRevision,currentInstruction);
  assert.equal(storedAfterCorrection,currentInstruction);
  assert.equal(storedAfterBinding,currentInstruction);
 },{storeFactory:directory=>store=new AgentStore(directory),schedulerMaxConcurrentRuns:1});
});
