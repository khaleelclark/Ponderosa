import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assistantTaskTitle } from "../../packages/core/dist/assistant-tasks.js";
import { assistantProjectTitle } from "../../apps/server/dist/assistant-result-delivery.js";
import { normalizeTriggerSourceConfig } from "../../apps/server/dist/branch-trigger-service.js";
import { createServer } from "../../apps/server/dist/app.js";
import { scanAssistantReport } from "../../apps/server/dist/routes/agent-workspace.js";
import { removeAssistantIntakeSql, removePromptInjectionMembershipSql, restorePreAttentionSchema } from "../shared/pre-0060-state.mjs";
import { AgentStore, AssistantTaskStore, BranchStore, CapabilityPolicyStore, CoordinationV3Store, WorkspaceStore } from "@ponderosa/agents";

function fixture(t, gmailArrival) {
  const root = mkdtempSync(join(tmpdir(),"assistant-task-storage-"));
  let store, coordination, workspace, branches, tasks, owner;
  let allowExecution = true;
  const open = () => {
    store = new AgentStore(root);
    coordination = new CoordinationV3Store(store.sqlite);
    workspace = new WorkspaceStore(root);
    branches = new BranchStore(store.sqlite,coordination);
    tasks = new AssistantTaskStore(store,coordination,workspace,{
      gmailArrival,
      isAssistant: candidate => candidate.agentId === owner?.agentId,
      canReadBranch: () => allowExecution,
      canReadExecution: () => allowExecution,
      nextExternalCron: (recurrence,after) => normalizeTriggerSourceConfig("schedule",{scheduleKind:"cron",...recurrence},new Date(after)).nextFireAt,
      canCheckExternal: (_owner,target) => target.id === "approved-target",
    });
  };
  const close = () => { workspace?.close(); store?.close(); };
  open();
  t.after(() => { close(); rmSync(root,{recursive:true,force:true}); });
  const branch = branches.create("Assistant","assistant");
  const project = store.createProject({label:"Assistant Chat",hostPath:root,defaultEngine:"codex",chatOwned:true,branchId:branch.id});
  const agent = store.createAgent(project.id,{title:"Assistant",engine:"codex",conversationId:project.lastConversationId});
  owner = {projectId:project.id,conversationId:project.lastConversationId,agentId:agent.id};
  function human(text, agentId = owner.agentId) {
    const source = {
      eventId:randomUUID(),schemaVersion:2,projectId:owner.projectId,conversationId:owner.conversationId,
      sender:{kind:"user",userId:"local-operator"},audience:{kind:"user_agent",userId:"local-operator",agentId},
      intent:"user_dm",createdAt:new Date().toISOString(),text,
    };
    store.appendCommunicationEvent(source);
    const accepted = coordination.recordRuntimeCommunication({id:source.eventId,projectId:source.projectId,
      scopeKey:"conversation:"+owner.conversationId,sender:source.sender,audience:source.audience,intent:source.intent,
      payload:{communication:source},activation:{agentId,kind:"human_message",promptClass:"human",dispatchPolicy:"next_run",priority:60}});
    // The human's original turn has already run when the task tool is used.
    store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(accepted.activationId);
    return source.eventId;
  }
  const draft = () => ({communicationEventId:human("Track the exact test"),outcome:"Verify the test build",acceptanceCriteria:["Exact sample passes"]});
  const decision = () => workspace.createDecision({...owner,mode:"approval",options:[{id:"yes",label:"Approve"}],
    question:"Approve the fixture",allowOther:false,blocking:true,runId:"retained-run",idempotencyKey:randomUUID()});
  const settle = row => workspace.resolveDecision(row.id,{optionId:"yes",respondedAt:new Date().toISOString()});
  const wakeRows = () => store.sqlite.prepare("SELECT id,state,payload_json FROM agent_activations WHERE kind='assistant_task_watch' ORDER BY rowid").all();
  const execution = () => {
    const workflow = branches.deploy({chatId:"",idempotencyKey:randomUUID(),definition:{schema:"ponderosa.branch.v1",
      name:"Exact review",entry:"review",trigger:{kind:"manual"},steps:[{id:"review",kind:"human_gate",prompt:"Approve",editable:false}],
      edges:[],controls:[],policy:{maxConcurrentExecutions:1,failure:{action:"stop"}}},bindings:{agents:{},directories:{}}});
    const run = branches.accept(workflow.id,"review","test sample");
    branches.advance();
    return {target:{kind:"execution",id:run.id,branchId:workflow.id,versionId:run.versionId},
      gate:branches.detail(run.id).gates[0]};
  };
  return {root,owner,human,draft,decision,settle,wakeRows,execution,
    get tasks(){return tasks;},get coordination(){return coordination;},get branches(){return branches;},get store(){return store;},
    reopen(){close();open();},
    assignSpeaker(){workspace.updatePreferences({outputApps:{agentIds:[owner.agentId],speakerAgentId:owner.agentId,initialized:true}});},
    detachWorkspace(){workspace.close();workspace=undefined;},
    releaseStore(){store=undefined;},
    denyExecution(){allowExecution=false;}};
}

test("Assistant task authority persists the exact authored source, revision, and verified watch receipt",t=>{
  const f=fixture(t);
  const draft=f.draft(), task=f.tasks.create(f.owner,draft);
  assert.equal(f.tasks.create(f.owner,draft).id,task.id);
  assert.throws(()=>f.tasks.create(f.owner,{...draft,outcome:"Replace the assignment"}),/already has/);
  assert.throws(()=>f.tasks.create(f.owner,{...draft,communicationEventId:randomUUID()}),/human communication unavailable/);
  assert.throws(()=>f.tasks.get({...f.owner,conversationId:randomUUID()},task.id),/owner unavailable/);
  const feedbackEventId=f.human("Use the faster sample");
  assert.equal(f.tasks.update(f.owner,task.id,0,{nextAction:"Run sample again",feedbackEventId}).revision,1);
  assert.throws(()=>f.tasks.update(f.owner,task.id,0,{progress:"stale"}),/changed/);

  const row=f.decision();
  f.settle(row);
  const input={target:{kind:"decision",id:row.id},event:"terminal",commitment:"follow_through"};
  const receipt=f.tasks.watch(f.owner,task.id,input);
  assert.equal(f.tasks.watch(f.owner,task.id,input).id,receipt.id);
  assert.equal(f.wakeRows().length,1,"Check-before-register finds an already-resolved Decision");
  const originals=f.tasks.get(f.owner,task.id);
  assert.equal(originals.evidence[0].referenceId,row.id);
  assert.equal(originals.feedbackEventIds[0],feedbackEventId);
  f.reopen();
  assert.equal(f.tasks.reconcile(),0);
  assert.deepEqual(f.tasks.get(f.owner,task.id),originals);
  const lease=f.coordination.leaseNextRun({workerId:"fixture"});
  assert.deepEqual(lease.activations.map(item=>[item.kind,item.payload.taskId]),[["assistant_task_watch",task.id]]);
});

test("Canonical Branch evidence coalesces, survives a missed event, and remains held while a task is paused or cancelled",t=>{
  const f=fixture(t);
  let task=f.tasks.create(f.owner,f.draft());
  const {target,gate}=f.execution();
  const version = {kind:"branch_version",branchId:target.branchId,versionId:target.versionId};
  assert.throws(()=>f.tasks.update(f.owner,task.id,task.revision,{links:[{...version,versionId:randomUUID()}]}),/link unavailable/);
  task=f.tasks.update(f.owner,task.id,task.revision,{links:[version]});
  assert.deepEqual(task.links,[version]);
  assert.throws(()=>f.tasks.watch(f.owner,task.id,{target:{...target,versionId:randomUUID()},event:"terminal",commitment:"notify"}),/target unavailable/);
  f.tasks.watch(f.owner,task.id,{target,event:"terminal",commitment:"follow_through"});
  const decision=f.decision();
  f.tasks.watch(f.owner,task.id,{target:{kind:"decision",id:decision.id},event:"terminal",commitment:"notify"});
  assert.equal(f.tasks.reconcile(),0);
  f.branches.resolveGate(gate.id,{commandKey:"fixture-response",expectedRevision:gate.revision,decision:"approve"});
  f.branches.advance();
  assert.equal(f.branches.execution(target.id).state,"completed");
  assert.equal(f.wakeRows().length,0,"Completion was committed before the watch callback");
  f.reopen();
  assert.equal(f.tasks.reconcile(),1);
  assert.deepEqual(f.tasks.get(f.owner,task.id).links,[version]);
  f.settle(decision);
  assert.equal(f.tasks.reconcile({target:{kind:"decision",id:decision.id}}),0,"The existing queued wake covers both observations");
  assert.deepEqual(f.tasks.get(f.owner,task.id).evidence.map(item=>item.state).sort(),["completed","resolved"]);
  task=f.tasks.update(f.owner,task.id,task.revision,{state:"paused"});
  assert.equal(f.wakeRows()[0].state,"cancelled");
  assert.equal(f.coordination.peekNextRunnable(),undefined);
  assert.equal(f.tasks.reconcile(),0);
  task=f.tasks.update(f.owner,task.id,task.revision,{state:"open"});
  assert.equal(f.wakeRows().length,2);
  task=f.tasks.update(f.owner,task.id,task.revision,{state:"cancelled"});
  assert.equal(f.tasks.reconcile(),0);
  assert.equal(f.tasks.get(f.owner,task.id).evidence.length,2);
  assert.throws(()=>f.tasks.update(f.owner,task.id,task.revision,{state:"open"}),/unavailable/);
});

test("Interrupted native follow-through gets one durable delivery recovery without repeating the workflow",t=>{
  const f=fixture(t),task=f.tasks.create(f.owner,f.draft()),{target,gate}=f.execution();
  f.tasks.watch(f.owner,task.id,{target,event:"terminal",commitment:"follow_through"});
  f.branches.resolveGate(gate.id,{commandKey:"recover-answer",expectedRevision:gate.revision,decision:"approve"});
  f.branches.advance();
  assert.equal(f.tasks.reconcile(),1);
  function interrupt() {
    const run=f.coordination.leaseNextRun({workerId:"watch-fixture"});
    const {runId,injectionId,fencingToken}=run;
    const authorization={runId,injectionId,fencingToken};
    f.coordination.preparePromptInjection({...authorization,prompt:"Follow through from the exact watch"});
    f.coordination.markPromptSubmitted(authorization);
    assert.equal(f.coordination.failRun({runId,fencingToken,workerId:"watch-fixture",sameRunResumable:false}),"outcome_unknown");
  }
  interrupt();
  f.reopen();
  assert.equal(f.tasks.reconcile(),1);
  const saved=f.tasks.get(f.owner,task.id);
  assert.equal(saved.revision,task.revision);
  assert.equal(saved.evidence.length,2);
  assert.equal(f.tasks.currentNativeEvidence(saved,saved.evidence[0]),"completed");
  assert.equal(saved.evidence[0].referenceId,target.id);
  assert.equal(f.branches.execution(target.id).state,"completed");
  interrupt();
  f.reopen();
  assert.equal(f.tasks.reconcile(),0);
  assert.equal(f.wakeRows().length,2);
});

test("Missed periodic checks coalesce per watch and preserve cadence and other tasks",t=>{
  const f=fixture(t),first=f.tasks.create(f.owner,f.draft()),second=f.tasks.create(f.owner,f.draft());
  const target={kind:"external",id:"approved-target",cadenceMs:600000,nextCheckAt:"2026-12-14T12:00:00.000Z"};
  for (const task of [first,second]) f.tasks.watch(f.owner,task.id,{target,event:"poll",commitment:"notify"},
    "2026-12-14T11:59:00.000Z");
  assert.equal(f.tasks.reconcile({includeDue:true,now:"2026-12-14T12:00:00.000Z"}),2);
  f.reopen();
  assert.equal(f.tasks.reconcile({includeDue:true,now:"2026-12-14T13:47:00.000Z"}),0);
  for (const task of [first,second]) {
    const current=f.tasks.get(f.owner,task.id);
    assert.equal(current.evidence.filter(e=>e.state==="check_due").length,1);
    assert.equal(current.watches[0].target.nextCheckAt,"2026-12-14T13:50:00.000Z");
  }
  assert.deepEqual(f.wakeRows().map(row=>JSON.parse(row.payload_json).taskId).sort(),[first.id,second.id].sort());
});

test("Watch reads exclude revoked or foreign evidence, and external cadence only runs on a due sweep",t=>{
  const f=fixture(t);
  const task=f.tasks.create(f.owner,f.draft()),{target,gate}=f.execution();
  f.tasks.watch(f.owner,task.id,{target,event:"attention",commitment:"needs_user"});
  assert.equal(f.tasks.get(f.owner,task.id).evidence[0].referenceId,gate.id);
  f.denyExecution();
  assert.deepEqual(f.tasks.get(f.owner,task.id).evidence,[]);
  const external={kind:"external",id:"approved-target",cadenceMs:600000,nextCheckAt:"2026-12-14T12:00:00.000Z"};
  assert.throws(()=>f.tasks.watch(f.owner,task.id,{target:{...external,id:"unapproved-target"},event:"poll",commitment:"notify"}),/target unavailable/);
  f.tasks.watch(f.owner,task.id,{target:external,event:"poll",commitment:"notify"});
  assert.equal(f.tasks.reconcile({includeDue:true,now:"2026-12-14T11:59:59.000Z"}),0);
  assert.equal(f.tasks.reconcile({now:external.nextCheckAt}),0);
  f.tasks.reconcile({includeDue:true,now:external.nextCheckAt});
  const evidence=f.tasks.get(f.owner,task.id).evidence;
  assert.equal(evidence.length,1);
  assert.equal(evidence[0].state,"check_due");
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].target.nextCheckAt,"2026-12-14T12:10:00.000Z");
  assert.equal(f.tasks.reconcile({includeDue:true,now:external.nextCheckAt}),0);
  const run=f.coordination.leaseNextRun({workerId:'scheduled-check'});
  const checkedAt='2026-12-14T12:05:01.000Z';
  assert.throws(()=>f.tasks.recordSuccessfulCheck(f.owner,task.id,evidence[0].id,'wrong-run',checkedAt),/exact Run/);
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].lastCheckedAt,undefined);
  assert.deepEqual(f.tasks.recordSuccessfulCheck(f.owner,task.id,evidence[0].id,run.runId,checkedAt),
    {checkedAt,replayed:false});
  assert.deepEqual(f.tasks.recordSuccessfulCheck(f.owner,task.id,evidence[0].id,run.runId,'2026-12-14T12:05:02.000Z'),
    {checkedAt,replayed:true});
  f.reopen();
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].lastCheckedAt,checkedAt);
});

test("Exact Assistant predecessors upgrade without discarding task ownership",t=>{
  const f=fixture(t);
  const input=f.draft();
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(removeAssistantIntakeSql);
  f.reopen();
  assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM assistant_intake_inputs").get().n,0);
  const removeGmailSchema=`${removePromptInjectionMembershipSql}
    DROP TABLE assistant_gmail_subscriptions;
    DELETE FROM _schema_version WHERE name='0059_assistant_gmail_subscriptions.sql';
  `;
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(`${removeGmailSchema} DROP TABLE assistant_worker_retirements; DROP TABLE assistant_host_actions; DROP TABLE assistant_task_watch_evidence; DROP TABLE assistant_task_watches; DROP TABLE assistant_tasks;
    DELETE FROM _schema_version WHERE name IN ('0055_assistant_tasks.sql','0056_assistant_host_actions.sql','0057_assistant_worker_retirements.sql','0058_assistant_arrival_checkpoints.sql')`);
  try { f.reopen() } catch (error) { throw Error("Predecessor fixture 1 did not reopen",{cause:error}); }
  const task = f.tasks.create(f.owner,input);
  assert.equal(task.communicationEventId,input.communicationEventId);
  const watchSchema=readFileSync(new URL('../../packages/agents/src/schema/0055_assistant_tasks.sql',import.meta.url),'utf8')
    .split('CREATE TABLE assistant_task_watches')[1];
  const removeArrivalSchema=`${removeGmailSchema} DROP TABLE assistant_task_watch_evidence; DROP TABLE assistant_task_watches;
    CREATE TABLE assistant_task_watches${watchSchema}
    DELETE FROM _schema_version WHERE name='0058_assistant_arrival_checkpoints.sql';`;
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(`${removeArrivalSchema} DROP TABLE assistant_worker_retirements; DROP TABLE assistant_host_actions; DELETE FROM _schema_version WHERE name IN ('0056_assistant_host_actions.sql','0057_assistant_worker_retirements.sql')`);
  try { f.reopen() } catch (error) { throw Error("Predecessor fixture 2 did not reopen",{cause:error}); }
  assert.deepEqual(f.tasks.get(f.owner,task.id),task);
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(removeArrivalSchema+"DROP TABLE assistant_worker_retirements; DELETE FROM _schema_version WHERE name='0057_assistant_worker_retirements.sql'");
  try { f.reopen() } catch (error) { throw Error("Predecessor fixture 3 did not reopen",{cause:error}); }
  assert.deepEqual(f.tasks.get(f.owner,task.id),task);
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(removeArrivalSchema);
  try { f.reopen() } catch (error) { throw Error("Predecessor fixture 4 did not reopen",{cause:error}); }
  assert.deepEqual(f.tasks.get(f.owner,task.id),task);
  restorePreAttentionSchema(f.store.sqlite);
  f.store.sqlite.exec(removeGmailSchema);
  f.reopen();
  assert.deepEqual(f.tasks.get(f.owner,task.id),task);
  assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM assistant_gmail_subscriptions').get().n,0);
});

test("A native Request failure wakes its owner and cannot satisfy another Agent's watch",t=>{
  const f=fixture(t), task=f.tasks.create(f.owner,f.draft());
  const peer=f.store.createAgent(f.owner.projectId,{title:"Specialist",engine:"codex",conversationId:f.owner.conversationId});
  const create=requesterAgentId=>f.coordination.coordinate({projectId:f.owner.projectId,conversationId:f.owner.conversationId,
    requesterAgentId,actorScope:"fixture",idempotencyKey:randomUUID(),requests:[{recipientAgentId:peer.id,lifetime:{kind:"indefinite"},payload:{text:"Perform the test"}}]}).requestIds[0];
  const own=create(f.owner.agentId),foreign=create(peer.id);
  const watch=id=>f.tasks.watch(f.owner,task.id,{target:{kind:"request",id},event:"terminal",commitment:"notify"});
  watch(own);
  assert.throws(()=>watch(foreign),/target unavailable/);
  for (const requestId of [foreign,own]) {
    f.coordination.updateRequest({requestId,updateId:randomUUID(),kind:"failed",actor:{kind:"agent",id:peer.id},payload:{text:"Fixture failure"}});
    assert.equal(f.tasks.reconcile({target:{kind:"request",id:requestId}}),requestId===own?1:0);
  }
  assert.deepEqual(f.tasks.get(f.owner,task.id).evidence.map(item=>[item.referenceId,item.state]),[[own,"failed"]]);
});

test("The Engine's native Decision event enqueues task follow-through with the schedule held",async t=>{
  const f=fixture(t);
  const task=f.tasks.create(f.owner,f.draft()), decision=f.decision();
  f.tasks.watch(f.owner,task.id,{target:{kind:"decision",id:decision.id},event:"terminal",commitment:"notify"});
  f.assignSpeaker();
  f.detachWorkspace();
  const app=createServer({store:f.store,dataDir:f.root,engines:[],startDrained:true,logger:false,allowedBrowseRoots:[f.root]});
  try {
    await app.ready();
    assert.equal(f.wakeRows().length,0);
    const response=await app.inject({method:"POST",url:`/api/branches/engine/decisions/${decision.id}/respond`,payload:{optionId:"yes"}});
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(f.wakeRows().map(row=>JSON.parse(row.payload_json).taskId),[task.id]);
    assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs").get().n,0);
  } finally {
    app.prepareForShutdown();
    await app.close();
    f.releaseStore();
  }
});

test("Assistant runtime creates an owned task and resumes the exact execution after an operator pause", async t => {
  const {withFixture, until} = await import('../shared/fixture.mjs');
  let store;
  await withFixture(t, async f => {
    const assistant = f.ok(await f.api('POST', '/api/branches/assistant', {initialize: true})).app;
    f.ok(await f.api('PUT', `/api/branches/output-apps/${assistant.agentId}/schedule`, {
      expectedVersionId: assistant.versionId, expectedSettingsRevision: assistant.settingsRevision,
      automatic: false, everyMs: 600000,
    }));
    const agentPath = `/api/branches/engine/agents/${assistant.agentId}`;
    const headers = {'x-ponderosa-assistant': assistant.agentId};
    const listPath = '/api/branches/assistant/tasks';
    const get = async () => f.ok(await f.api('GET', listPath, undefined, headers)).tasks[0];
    const call = async (session, name, args) => {
      const result = await session.tool(name, args);
      assert.equal(result.success, true, result.text);
      return JSON.parse(result.text);
    };
    let taskId, executionId, branchId, start, originalDelivery, secondExecutionId, secondDelivery, savedOpposite;
    const approved = 'Exact sample approved.';
    const rejected = 'The exact sample was rejected.';
    f.plans.set(assistant.agentId, [{run: async (session, input) => {
      const match = input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./);
      assert.ok(match, 'the exact authored source appears in the Assistant input');
      const [communicationEventId] = JSON.parse(match[1]);
      const assignment = {communicationEventId, outcome:'Verify the exact sample', acceptanceCriteria:['Review the result']};
      const {task} = await call(session, 'ponderosa_assistant_task', {operation:'create', assignment});
      taskId = task.id;
      assert.equal((await call(session, 'ponderosa_assistant_task', {operation:'create', assignment})).task.id, taskId);
      const draft = await call(session, 'ponderosa_branches', {operation:'create', name:'Task sample', idempotencyKey:'create-sample'});
      branchId = draft.branchId;
      const edited = await call(session, 'ponderosa_branches', {operation:'save', branchId, versionId:'', draftRevision:draft.draftRevision,
        idempotencyKey:'save-sample', definition:{schema:'ponderosa.branch.v1', name:'Task sample', entry:'review',
          trigger:{kind:'manual'}, steps:[{id:'review', kind:'human_gate', prompt:'Approve the sample', editable:false}],
          edges:[], controls:[], policy:{maxConcurrentExecutions:1, failure:{action:'stop'}}},
        bindings:{agents:{}, directories:{}}});
      const saved=await call(session,'ponderosa_branches',{operation:'publish',branchId,versionId:'',draftRevision:edited.draftRevision,idempotencyKey:'publish-sample'});
      start = {operation:'test', branchId, versionId:saved.versionId,
        bindingRevisionId:saved.bindingRevisionId, input:'review sample', idempotencyKey:'run-sample', taskId};
      const refused = await session.tool('ponderosa_branches', {...start, taskId:randomUUID()});
      assert.equal(refused.success, false);
      const result = await call(session, 'ponderosa_branches', start);
      executionId = result.executionId;
      assert.ok(result.watchId);
      const replay = await call(session, 'ponderosa_branches', start);
      assert.equal(replay.executionId, executionId);
      assert.equal(replay.watchId, result.watchId);
      const {watch} = await call(session, 'ponderosa_assistant_task', {operation:'watch', taskId,
        watch:{target:{kind:'execution', id:executionId, branchId, versionId:saved.versionId},
          event:'terminal', commitment:'follow_through'}});
      assert.equal(watch.id, result.watchId);
      await call(session, 'ponderosa_assistant_task', {operation:'update', taskId, revision:task.revision,
        patch:{state:'waiting', waitingOn:'Sample review', links:[{kind:'branch_version', branchId, versionId:saved.versionId}]}});
      await call(session, 'ponderosa_message', {text:'I saved a watch on the exact sample run.'});
    }}]);
    f.ok(await f.api('POST', agentPath + '/messages', {text:'Verify the sample workflow', idempotencyKey:randomUUID()}));
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    const waiting = await get();
    assert.equal(waiting.id, taskId);
    assert.equal(waiting.state, 'waiting');
    assert.ok(waiting.evidenceLinks.some(link => new URL(link.href, 'http://localhost').searchParams.get('execution') === executionId));

    const patch = (action, revision) => f.api('PATCH', listPath + '/' + taskId, {action, revision}, headers);
    assert.equal(waiting.phase,'decision');
    assert.ok(waiting.evidenceLinks.some(link => link.label==='Open workflow decision' && link.href.includes('step=')));
    const paused = f.ok(await patch('pause', waiting.revision)).task;
    assert.equal(paused.state, 'paused');
    assert.equal((await patch('cancel', waiting.revision)).status, 409);
    assert.equal((await f.api('GET', listPath, undefined, {'x-ponderosa-assistant':'other'})).status, 409);
    const detail = await until(async () => {
      const response = f.ok(await f.api('GET', '/api/branch-executions/' + executionId));
      return response.gates.some(gate => gate.state === 'waiting') && response;
    }, 'exact sample gate');
    const gate = detail.gates.find(row => row.state === 'waiting');
    f.ok(await f.api('POST', '/api/branch-gates/' + gate.id + '/resolve',
      {commandKey:'approve-sample', expectedRevision:gate.revision, decision:'approve'}));
    assert.equal((await get()).state, 'paused');
    assert.equal(f.turns.filter(turn => turn.agentId === assistant.agentId).length, 1);

    await f.reopen();
    assert.equal((await get()).state, 'paused');
    f.plans.set(assistant.agentId, [{run: async (session, input) => {
      assert.match(input.prompt, new RegExp('Assistant watch wakes for task IDs: .*' + taskId));
      const {task} = await call(session, 'ponderosa_assistant_task', {operation:'get', taskId});
      assert.ok(task.evidence.some(evidence => evidence.state === 'completed' && evidence.referenceId === executionId));
      const result = await call(session, 'ponderosa_branches', {operation:'execution', branchId, executionId});
      assert.equal(result.execution.state, 'completed');
      const closeTask = {operation:'update', taskId, revision:task.revision,
        patch:{state:'completed', result:'Exact sample approved.'}};
      const undelivered = await session.tool('ponderosa_assistant_task', closeTask);
      assert.equal(undelivered.success,false,'A completed Branch is still internal evidence');
      assert.match(undelivered.text,/Publish the verified current native result/);
      const evidence = task.evidence.find(item => item.referenceId === executionId);
      const notice = {operation:'notify', taskId, evidenceId:evidence.id, text:'Exact sample approved.'};
      const progressText = 'The workflow is done. I will report the verified result after review.';
      const progress = await call(session, 'ponderosa_assistant_task', {...notice,text:progressText});
      assert.equal((await call(session, 'ponderosa_assistant_task', {operation:'get',taskId})).deliveries.length,0);
      assert.equal((await session.tool('ponderosa_assistant_task',closeTask)).success,false);
      const {task:verified} = await call(session, 'ponderosa_assistant_task', {...closeTask,patch:{result:notice.text}});
      assert.equal((await call(session, 'ponderosa_assistant_task', {...notice,text:progressText})).communicationEventId,progress.communicationEventId);
      // Seed the previous format before its first delivery, using the real ledger and publisher.
      store.sqlite.prepare("UPDATE assistant_tasks SET details_json=json_remove(details_json,'$.resultVerification.receiptId') WHERE id=?").run(taskId);
      const first = await call(session, 'ponderosa_assistant_task', notice);
      assert.notEqual(first.communicationEventId,progress.communicationEventId);
      const replay = await call(session, 'ponderosa_assistant_task', notice);
      assert.equal(first.replayed, false);
      originalDelivery = first.communicationEventId;
      store.sqlite.prepare("UPDATE runtime_communications SET payload_json=json_remove(payload_json,'$.assistantResultText') WHERE id=?").run(originalDelivery);
      assert.equal(originalDelivery,`assistant-watch-task-result:${taskId}:${verified.resultVerification.revision}`);
      assert.equal(replay.replayed, true);
      assert.equal(first.communicationEventId, replay.communicationEventId);
      const reported = await call(session, 'ponderosa_assistant_task', {operation:'get', taskId});
      assert.equal(reported.deliveries[0].communicationEventId, first.communicationEventId);
      const changed = await session.tool('ponderosa_assistant_task', {...closeTask,revision:verified.revision,
        patch:{state:'completed',result:'Different result never published.'}});
      assert.equal(changed.success,false);
      const reread = await call(session, 'ponderosa_assistant_task', {operation:'get',taskId});
      assert.equal(reread.task.revision,verified.revision);
    }}]);
    f.ok(await patch('resume', paused.revision));
    await until(() => originalDelivery,'first delivery');
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    await f.reopen();
    const reworded = 'The exact sample was approved.';
    f.plans.set(assistant.agentId, [{run: async session => {
      const {task,deliveries} = await call(session, 'ponderosa_assistant_task', {operation:'get',taskId});
      assert.equal(deliveries[0].communicationEventId,originalDelivery);
      assert.equal(deliveries[0].result,approved);
      const evidence = task.evidence.find(item => item.referenceId === executionId && item.state === 'completed');
      const {task:edited} = await call(session, 'ponderosa_assistant_task', {operation:'update',taskId,
        revision:task.revision,patch:{result:reworded}});
      assert.equal(edited.result,reworded);
      const replay = await call(session, 'ponderosa_assistant_task', {
        operation:'notify',taskId,evidenceId:evidence.id,text:edited.result,
      });
      assert.deepEqual(replay,{communicationEventId:originalDelivery,replayed:true});
      assert.deepEqual(await call(session,'ponderosa_assistant_task',{operation:'notify',taskId,
        evidenceId:evidence.id,text:approved}),{communicationEventId:originalDelivery,replayed:true});
      const criteria = ['Review the result and its recorded gate decision'];
      const refusedCriteria = await session.tool('ponderosa_assistant_task', {operation:'update',taskId,
        revision:edited.revision,patch:{acceptanceCriteria:criteria}});
      assert.equal(refusedCriteria.success,false,'Foreground authority cannot rewrite the human acceptance criteria');
      const owner = {agentId:assistant.agentId,projectId:assistant.projectId,conversationId:assistant.chatId};
      const workspace = new WorkspaceStore(f.dataDir);
      let reviewed;
      try {
        const taskStore = new AssistantTaskStore(store,new CoordinationV3Store(store.sqlite),workspace,{
          isAssistant: candidate => candidate.agentId === owner.agentId,
        });
        // Exercise invalidation after a criteria revision in the store fixture, separately from provider authority.
        reviewed = taskStore.update(owner,taskId,edited.revision,{acceptanceCriteria:criteria});
      } finally {
        workspace.close();
      }
      const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:reviewed.result};
      assert.equal((await session.tool('ponderosa_assistant_task',notice)).success,false,'edited criteria require fresh verification');
      const {task:reverified} = await call(session, 'ponderosa_assistant_task', {operation:'update',taskId,
        revision:reviewed.revision,patch:{result:reviewed.result}});
      assert.deepEqual(await call(session,'ponderosa_assistant_task',{...notice,text:reverified.result}),
        {communicationEventId:originalDelivery,replayed:true},'criteria edits alone do not create new evidence');
      const {task:opposite} = await call(session,'ponderosa_assistant_task',{operation:'update',taskId,
        revision:reverified.revision,patch:{result:rejected}});
      assert.deepEqual(await call(session,'ponderosa_assistant_task',{...notice,text:rejected}),
        {communicationEventId:originalDelivery,replayed:true});
      savedOpposite = opposite.revision;
    }}]);
    f.ok(await f.api('POST',agentPath + '/messages',{text:'Recheck the first receipt.',idempotencyKey:randomUUID()}));
    await until(() => savedOpposite,'opposite wording saved as a draft');
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    const previousConnection = store.sqlite;
    await f.reopen();
    assert.equal(previousConnection.open,false,'The fixture releases every reference before readmission');
    f.plans.set(assistant.agentId, [{run: async session => {
      const {task,deliveries} = await call(session,'ponderosa_assistant_task',{operation:'get',taskId});
      assert.equal(task.revision,savedOpposite);
      assert.equal(task.result,rejected);
      assert.equal(deliveries[0].result,approved);
      const evidence = task.evidence.find(item => item.referenceId === executionId && item.state === 'completed');
      assert.deepEqual(await call(session,'ponderosa_assistant_task',{operation:'notify',taskId,
        evidenceId:evidence.id,text:approved}),{communicationEventId:originalDelivery,replayed:true});
      const denied = await session.tool('ponderosa_assistant_task',{operation:'update',taskId,
        revision:task.revision,patch:{state:'completed'}});
      assert.equal(denied.success,false);
      assert.match(denied.text,/Restore the exact delivered result/);
      assert.equal((await call(session,'ponderosa_assistant_task',{operation:'get',taskId})).task.revision,savedOpposite);
      // Start a distinct execution on the same task and version, requiring a fresh decision.
      const result = await call(session, 'ponderosa_branches', {...start,idempotencyKey:'run-second-sample'});
      secondExecutionId = result.executionId;
    }}]);
    f.ok(await f.api('POST',agentPath + '/messages',{text:'Recheck the receipt and run another sample.',idempotencyKey:randomUUID()}));
    await until(() => secondExecutionId, 'distinct verified source admitted');
    assert.notEqual(secondExecutionId,executionId);
    const secondGate = await until(async () => {
      const response = f.ok(await f.api('GET', '/api/branch-executions/' + secondExecutionId));
      return response.gates.find(gate => gate.state === 'waiting');
    },'second exact sample gate');
    f.plans.set(assistant.agentId, [{run: async session => {
      const {task,deliveries} = await call(session, 'ponderosa_assistant_task', {operation:'get',taskId});
      assert.equal(deliveries.length,0,'the earlier receipt cannot cover newly completed evidence');
      const evidence = task.evidence.find(item => item.referenceId === secondExecutionId && item.state === 'completed');
      const result = 'Both exact samples were approved.';
      const {task:verified} = await call(session, 'ponderosa_assistant_task', {operation:'update',taskId,
        revision:task.revision,patch:{result}});
      const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:result};
      const receipt = await call(session,'ponderosa_assistant_task',notice);
      assert.equal(receipt.replayed,false);
      assert.notEqual(receipt.communicationEventId,originalDelivery);
      const {task:revised} = await call(session,'ponderosa_assistant_task',{operation:'update',taskId,
        revision:verified.revision,patch:{result:'The two exact samples were approved.'}});
      assert.deepEqual(await call(session,'ponderosa_assistant_task',{...notice,text:revised.result}),
        {communicationEventId:receipt.communicationEventId,replayed:true});
      assert.deepEqual(await call(session,'ponderosa_assistant_task',notice),
        {communicationEventId:receipt.communicationEventId,replayed:true},'an exact retry cannot become progress');
      const {task:restored} = await call(session,'ponderosa_assistant_task',{operation:'update',taskId,
        revision:revised.revision,patch:{result}});
      await call(session,'ponderosa_assistant_task',{operation:'update',taskId,
        revision:restored.revision,patch:{state:'completed'}});
      secondDelivery = receipt.communicationEventId;
    }}]);
    f.ok(await f.api('POST', '/api/branch-gates/' + secondGate.id + '/resolve',
      {commandKey:'approve-second-sample',expectedRevision:secondGate.revision,decision:'approve'}));
    await until(() => secondDelivery, 'final receipt for distinct verified evidence');
    assert.equal((await get()).state,'completed');
    assert.equal((await get()).result,'Both exact samples were approved.');
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    await f.reopen();
    const previousRuns = (await f.detail(assistant.agentId,'/api/branches/engine')).runs.map(run => run.id);
    f.plans.set(assistant.agentId, [{run: async session => {
      const {task,deliveries} = await call(session,'ponderosa_assistant_task',{operation:'get',taskId});
      assert.equal(deliveries[0].communicationEventId,secondDelivery);
      const firstEvidence = task.evidence.find(item => item.referenceId === executionId && item.state === 'completed');
      const retry = {operation:'notify',taskId,evidenceId:firstEvidence.id,text:approved};
      const missing = await session.tool('ponderosa_assistant_task',{...retry,evidenceId:randomUUID()});
      assert.equal(missing.success,false);
      assert.match(missing.text,/Exact current watch evidence/);
      assert.deepEqual(await call(session,'ponderosa_assistant_task',retry),
        {communicationEventId:originalDelivery,replayed:true});
      assert.equal((await call(session,'ponderosa_assistant_task',{operation:'get',taskId})).deliveries[0].communicationEventId,
        secondDelivery,'a historical retry does not change the current receipt');
    }}]);
    f.ok(await f.api('POST',agentPath + '/messages',{text:'Retry the original sample receipt.',idempotencyKey:randomUUID()}));
    await f.settled(assistant.agentId, previousRuns, '/api/branches/engine');
    const history = (await f.detail(assistant.agentId,'/api/branches/engine')).messages;
    const finals = history.filter(message => message.communicationEventId?.startsWith('assistant-watch-task-result:'));
    assert.deepEqual(finals.map(message => message.communicationEventId).sort(),[originalDelivery,secondDelivery].sort());
    assert.ok(finals.find(message => message.communicationEventId === originalDelivery).text.includes('execution=' + executionId));
    assert.ok(finals.find(message => message.communicationEventId === secondDelivery).text.includes('execution=' + secondExecutionId));
    assert(!history.some(message => [reworded,rejected,'The two exact samples were approved.'].some(text => message.text.startsWith(text))));
    assert.equal(history.filter(message => message.text.startsWith(approved)).length,1);
  }, {storeFactory: directory => (store = new AgentStore(directory))});
});

test("Scheduled sweep wakes an actionable revision once and leaves quiet and waiting tasks alone", t => {
  const f = fixture(t);
  const waiting = f.tasks.create(f.owner, {...f.draft(), nextAction:'Verify the output'});
  f.tasks.update(f.owner, waiting.id, waiting.revision, {state:'waiting', waitingOn:'Sample execution'});
  const active = f.tasks.create(f.owner, f.draft());
  assert.equal(f.tasks.reconcile({includeDue:true}), 0);
  const planned = f.tasks.update(f.owner, active.id, active.revision, {nextAction:'Review the retained evidence'});
  assert.equal(f.tasks.reconcile(), 0);
  assert.equal(f.tasks.reconcile({includeDue:true}), 1);
  assert.equal(f.tasks.reconcile({includeDue:true}), 0);
  f.store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE kind='assistant_task_watch'").run();
  assert.equal(f.tasks.reconcile({includeDue:true}), 0, 'The same planned revision is not dispatched twice');
  f.tasks.update(f.owner, active.id, planned.revision, {nextAction:'Check the corrected sample'});
  assert.equal(f.tasks.reconcile({includeDue:true}), 1);
});

test("Assistant host actions use live named grants and preserve exact task receipts across restart", async t => {
  const {withFixture} = await import('../shared/fixture.mjs');
  const {mkdir, readFile, symlink, writeFile} = await import('node:fs/promises');
  await withFixture(t, async f => {
    const assistant = f.ok(await f.api('POST', '/api/branches/assistant', {initialize: true})).app;
    const root = join(f.root, 'additional-files');
    const config = join(f.root, 'host-grants.json');
    await mkdir(root);
    await writeFile(join(f.root, 'outside.txt'), 'outside grant');
    await writeFile(join(root, 'sample.txt'), 'verified sample');
    if (process.platform !== 'win32') await symlink(join(f.root, 'outside.txt'), join(root, 'link'));
    const savedConfig = process.env.PONDEROSA_ASSISTANT_HOST_CONFIG;
    process.env.PONDEROSA_ASSISTANT_HOST_CONFIG = config;
    t.after(() => {
      if (savedConfig === undefined) delete process.env.PONDEROSA_ASSISTANT_HOST_CONFIG;
      else process.env.PONDEROSA_ASSISTANT_HOST_CONFIG = savedConfig;
    });
    const grants = {agentId: assistant.agentId, files: {samples: {root, create: true}}, external: {review: 'Approved test queue'}};
    await writeFile(config, JSON.stringify(grants), {mode: 0o600});
    const agentPath = '/api/branches/engine/agents/' + assistant.agentId;
    const listPath = '/api/branches/assistant/tasks';
    const zonePath = '/api/branches/assistant/time-zone';
    assert.equal(f.ok(await f.api('PUT',zonePath,{timeZone:'America/New_York',initialize:true})).timeZone,'America/New_York');
    assert.equal(f.ok(await f.api('PUT',zonePath,{timeZone:'Europe/London',initialize:true})).timeZone,'America/New_York');
    assert.equal((await f.api('PUT',zonePath,{timeZone:'+05:00'})).status,400);
    const run = async handler => {
      f.plans.set(assistant.agentId, [{run: handler}]);
      const requests = (await f.detail(assistant.agentId, '/api/branches/engine')).runs.map(run => run.id);
      f.ok(await f.api('POST', agentPath + '/messages', {text: 'Verify the additional sample', idempotencyKey: randomUUID()}));
      await f.settled(assistant.agentId, requests, '/api/branches/engine');
    };
    const call = async (session, args, allowed = true) => {
      const result = await session.tool('ponderosa_assistant_task', args);
      assert.equal(result.success, allowed, result.text);
      return allowed ? JSON.parse(result.text) : result.text;
    };
    let taskId;
    const host = (session, host, allowed = true) => call(session, {operation: 'host', taskId, host}, allowed);
    const create = {action: 'create', target: 'samples', path: 'verified.txt', text: 'verified sample', key: 'write-sample'};
    await run(async (session, input) => {
      const [communicationEventId] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
      const {task} = await call(session, {operation:'create',
        assignment:{communicationEventId, outcome:'Verify an additional sample', acceptanceCriteria:['Check exact file bytes']}});
      taskId = task.id;
      assert.match(input.prompt,/"operatorTimeZone":"America\/New_York"/);
      assert.match(await call(session,{operation:'watch',taskId,watch:{target:{kind:'gmail_arrival'},event:'poll',commitment:'notify'}},false),/authorized Gmail push subscription/);
      assert.deepEqual((await call(session,{operation:'get',taskId})).task.watches,[]);
      assert.deepEqual((await host(session, {action:'grants'})).external, grants.external);
      assert.equal((await host(session, {action:'read', target:'samples', path:'sample.txt'})).text, 'verified sample');
      assert.match(await host(session, {action:'read', target:'samples', path:'../outside.txt'}, false), /relative/);
      if (process.platform !== 'win32') {
        assert.match(await host(session, {action:'read', target:'samples', path:'link'}, false), /unavailable/);
      }
      assert.match(await host(session, {action:'ssh', target:'other', key:'ssh-sample', argv:['pwd']}, false), /grant/);
      assert.equal((await host(session, create)).state, 'succeeded');
      assert.equal((await host(session, create)).replayed, true);
      assert.match(await host(session, {...create, text:'changed'}, false), /already refers/);
      const watch = id => ({operation:'watch', taskId, watch:{target:{kind:'external', id, cadenceMs:600000,
        nextCheckAt:'2030-01-01T00:00:00.000Z'}, event:'poll', commitment:'follow_through'}});
      assert.match(await call(session, watch('other'), false), /unavailable/);
      assert.ok((await call(session, watch('review'))).watch.id);
    });
    assert.equal(await readFile(join(root, 'verified.txt'), 'utf8'), 'verified sample');
    await f.reopen();
    assert.equal(f.ok(await f.api('GET','/api/branches/assistant')).timeZone,'America/New_York');
    const [task] = f.ok(await f.api('GET', listPath, undefined, {'x-ponderosa-assistant':assistant.agentId})).tasks;
    const evidence = task.evidenceLinks.find(link => link.label.startsWith('File creation'));
    assert.equal(f.ok(await f.api('GET', evidence.href)).result.created, true);

    await run(async session => {
      assert.equal((await host(session, {action:'receipt', key:create.key})).state, 'succeeded');
      await writeFile(config, JSON.stringify({...grants, files:{}, external:{}}));
      assert.match(await host(session, {action:'receipt', key:create.key}, false), /revoked/);
      assert.match(await host(session, {action:'read', target:'samples', path:'sample.txt'}, false), /revoked/);
      assert.deepEqual((await call(session, {operation:'get', taskId})).task.watches, []);
    });
  });
});

test("new Assistant assignments acknowledge at capacity and lease independently in the same Chat", async t => {
  const {withFixture, until} = await import('../shared/fixture.mjs');
  let rootId, firstWorker, store;
  const held = new Promise(resolve => { firstWorker = resolve; });
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await withFixture(t, async f => {
    const root = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true})).app;
    rootId = root.agentId;
    f.ok(await f.api('PUT','/api/branches/output-apps/'+rootId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,everyMs:600000,
    }));
    const agentPath = '/api/branches/engine/agents/' + rootId;
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':rootId};
    const intake = (text,key) => f.api('POST', path, {text,idempotencyKey:key}, headers);
    const tasks = () => f.api('GET', path, undefined, headers).then(f.ok).then(value => value.tasks);
    f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:2}));
    let releaseRoot, workflowExecutionId;
    const rootActive = new Promise(resolve => {
      f.plans.set(rootId,[{run:async (session,input) => {
        const call = async (name,args) => {
          const response = await session.tool(name,args);
          assert.equal(response.success,true,response.text);
          return JSON.parse(response.text);
        };
        const [communicationEventId] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
        const {task} = await call('ponderosa_assistant_task',{operation:'create',
          assignment:{communicationEventId,outcome:'Prepare a workflow',acceptanceCriteria:['Review the sample']}});
        const {branchId,draftRevision} = await call('ponderosa_branches',{operation:'create',name:'Concurrent workflow',idempotencyKey:'parallel-create'});
        const edited = await call('ponderosa_branches',{operation:'save',branchId,versionId:'',draftRevision,idempotencyKey:'parallel-save',
          definition:{schema:'ponderosa.branch.v1',name:'Concurrent workflow',entry:'review',trigger:{kind:'manual'},
            steps:[{id:'review',kind:'human_gate',prompt:'Review the running workflow',editable:false}],controls:[],edges:[],
            policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{}}});
        const saved=await call('ponderosa_branches',{operation:'publish',branchId,versionId:'',draftRevision:edited.draftRevision,idempotencyKey:'parallel-publish'});
        const execution = await call('ponderosa_branches',{operation:'test',branchId,versionId:saved.versionId,
          bindingRevisionId:saved.bindingRevisionId,input:'Review this workflow',idempotencyKey:'parallel-start',taskId:task.id});
        workflowExecutionId = execution.executionId;
        await new Promise(resume => { releaseRoot = resume; resolve(); });
        await call('ponderosa_message',{intent:'direct_to_user',text:'The workflow is waiting for review.'});
      }}]);
    });
    try {
      f.ok(await f.api('POST', agentPath+'/messages',{text:'Prepare a workflow',idempotencyKey:randomUUID()}));
      await until(()=>Boolean(workflowExecutionId),'Assistant workflow started');
      await rootActive;
      const saved = f.ok(await intake('Research flight options','flights-once'));
      const first = saved.task;
      assert.equal(first.dispatch,'queued');
      assert.equal(saved.otherWorkActive,true);
      await until(() => f.turns.some(turn => turn.agentId !== rootId && turn.input.prompt.includes('Research flight options')), 'independent flight turn started');
      assert.notEqual(await held,rootId);
      const workflow = f.ok(await f.api('GET','/api/branch-executions/'+workflowExecutionId));
      assert.ok(workflow.gates.some(gate=>gate.state==='waiting'),'the workflow is active alongside the flight worker');
      const second = f.ok(await intake('Compare train options','trains-once')).task;
      assert.equal(second.dispatch,'queued');
      assert.equal(f.ok(await intake('Compare train options','trains-once')).task.id,second.id);
      assert.equal((await intake('Replace the train request','trains-once')).status,409);
      const activeTasks = await tasks();
      const working = activeTasks.find(task => task.id === first.id);
      assert.equal(working.dispatch,'working');
      assert.equal(working.phase,'running');
      assert.equal(working.workerRunIds.length,1);
      assert.equal(activeTasks.find(task => task.id === second.id).phase,'capacity');
      assert.equal(f.turns.length,2,'at capacity the new assignment is saved without starting or steering a turn');
      assert.equal(f.steers.length,0);
      const feedbackPath = path + '/' + second.id + '/feedback';
      const correction = {text:'Look at overnight trains',idempotencyKey:'trains-feedback'};
      const updated = f.ok(await f.api('POST',feedbackPath,correction,headers)).task;
      assert.equal(updated.id,second.id);
      assert.equal(updated.nextAction,'Review the operator feedback for this task.');
      assert.equal(f.ok(await f.api('POST',feedbackPath,correction,headers)).task.revision,updated.revision);
      assert.notEqual((await tasks()).find(task=>task.id===first.id).nextAction,updated.nextAction);
      release();
      await until(() => f.turns.some(turn => turn.agentId !== rootId && turn.input.prompt.includes('Compare train options')),
        'second assignment started after the independent worker released capacity');
      assert.equal(f.turns.filter(turn => turn.agentId === rootId).length,1);
      assert.ok(f.turns.some(turn=>turn.agentId!==rootId && turn.input.prompt.includes('Look at overnight trains')));
      releaseRoot();
      await until(async () => (await tasks()).filter(task=>[first.id,second.id].includes(task.id))
        .filter(task=>task.state==='completed').length===2,'Assistant reviewed both results',18000).catch(async error => {
          const detail = await f.detail(rootId,'/api/branches/engine');
          t.diagnostic(JSON.stringify({tasks:await tasks(),runs:detail.runs.map(run=>({status:run.status,error:run.error})),
            wakes:f.turns.filter(turn=>turn.agentId===rootId).map(turn=>turn.input.prompt.match(/Assistant watch wakes[^\n]+/)?.[0])}));
          try { await f.settled(rootId,[], '/api/branches/engine'); } catch (failure) { t.diagnostic(failure.message); }
          throw error;
        });
      const updates = await until(async () => {
        const detail = await f.detail(rootId, '/api/branches/engine');
        const saved = detail.messages.filter(message=>message.communicationEventId?.startsWith('assistant-watch-task-result:'));
        assert(!detail.messages.some(message=>message.communicationEventId?.startsWith('request-update-')));
        return saved.some(message=>message.text.includes('Flight evidence collected.')) &&
          saved.some(message=>message.text.includes('Controlled worker result')) && saved;
      }, 'both exact terminal results returned to the Assistant conversation');
      assert.equal(updates.filter(message=>message.text.includes('Flight evidence collected.')).length,1);
      assert.equal(updates.filter(message=>message.text.includes('Controlled worker result')).length,1);
      const dispositions=store.sqlite.prepare(`SELECT source_key,communication_id FROM assistant_report_sources
        WHERE speaker_agent_id=? AND communication_id LIKE 'assistant-watch-task-result:%'`).all(rootId);
      assert.equal(dispositions.length,2);
      assert(dispositions.every(item=>/^task-result:.*:[a-f0-9]{64}$/.test(item.source_key)));
      assert(dispositions.every(item => {
        const payload = new CoordinationV3Store(store.sqlite).runtimeCommunication(item.communication_id).payload.assistantWatch;
        return payload.resultKey === item.source_key && /^request:assistant-assignment:.*:\d+$/.test(payload.sourceKey);
      }));
      const firstId = await held;
      const secondId = f.turns.find(turn=>turn.agentId!==rootId && turn.input.prompt.includes('Compare train options')).agentId;
      for (const id of [rootId,firstId,secondId]) await f.settled(id, [], '/api/branches/engine');
      const previous = (await f.detail(rootId,'/api/branches/engine')).runs.map(run=>run.id);
      let retired;
      f.plans.set(rootId,[{run:async session=>{
        const call = async (name,args) => {
          const response = await session.tool(name,args);
          assert.equal(response.success,true,response.text);
          return JSON.parse(response.text);
        };
        const denied = await session.tool('ponderosa_assistant_task',{operation:'retireWorker',workerAgentId:rootId});
        assert.equal(denied.success,false);
        const digest = await call('ponderosa_assistant_check',{});
        assert(!(digest.sources??[]).some(source=>dispositions.some(item=>source===item.source_key)));
        const describe = await call('ponderosa_manage',{action:'describe'});
        assert.ok(describe.permissions.autonomous.includes('set_manager'));
        const arrange = async (parent,key) => {
          const plan = await call('ponderosa_manage',{action:'plan',idempotencyKey:key,
            operations:[{kind:'set_manager',targetAgentId:secondId,managerAgentId:parent}]});
          assert.equal(plan.approvalDecisionId,undefined);
          await call('ponderosa_manage',{action:'apply',planId:plan.planId});
        };
        await arrange(firstId,'assignment-worker-nest');
        await arrange(rootId,'assignment-worker-restore');
        retired = await call('ponderosa_assistant_task',{operation:'retireWorker',workerAgentId:firstId});
        assert.ok(retired.retiredAt);
        assert.equal((await call('ponderosa_assistant_task',{operation:'retireWorker',workerAgentId:firstId})).replayed,true);
        await call('ponderosa_message',{intent:'direct_to_user',text:'The flight worker is retired and its result is retained.'});
      }}]);
      f.ok(await f.api('POST',agentPath+'/messages',{text:'Reorganize and retire the flight worker',idempotencyKey:randomUUID()}));
      await f.settled(rootId,previous,'/api/branches/engine');
      assert.ok(retired);
      await f.reopen();
      const retained = await tasks();
      assert.ok(retained.some(task=>task.id===first.id && task.result?.startsWith('Flight evidence collected.')),JSON.stringify(retained));
      const refused = await f.api('POST','/api/branches/engine/agents/'+firstId+'/messages',
        {text:'Start new work after retirement',idempotencyKey:randomUUID()});
      assert.ok(refused.status>=400);
    } finally {
      release();
      releaseRoot?.();
    }
  }, {storeFactory:directory=>store=new AgentStore(directory),providerRunPlan:({agentId,input}) => {
    if (agentId !== rootId && input.prompt.includes('Research flight options')) return {run:async session => {
      firstWorker(agentId);
      await wait;
      const result = await session.tool('ponderosa_update_request',{text:'Flight evidence collected.'});
      assert.equal(result.success,true,result.text);
    }};
    if (agentId !== rootId) return undefined;
    const matches = input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./);
    if (!matches) return {run:async ()=>{}};
    return {run:async session => {
      const call = async args => {
        const result = await session.tool('ponderosa_assistant_task',args);
        assert.equal(result.success,true,result.text);
        return JSON.parse(result.text);
      };
      for (const taskId of JSON.parse(matches[1])) {
        const {task,requestResults} = await call({operation:'get',taskId});
        const saved = requestResults.find(item=>item.state==='completed'&&item.text);
        const evidence = task.evidence.find(item=>item.referenceId===saved?.requestId);
        if (!evidence || task.state==='completed') continue;
        const scan = scanAssistantReport(store,rootId,0,new CapabilityPolicyStore(store.sqlite));
        assert.ok(!scan.fresh.some(source=>source.sourceKey===`request:${saved.requestId}:${saved.version}`),
          'The background digest cannot publish a watched internal handoff');
        const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:saved.text};
        const resultEvidence = {requestId:saved.requestId,version:saved.version};
        const wrong = await session.tool('ponderosa_assistant_task', {operation:'update',taskId,revision:task.revision,
          patch:{resultEvidence:{...resultEvidence,version:saved.version+1}}});
        assert.equal(wrong.success,false);
        assert.equal((await call({operation:'get',taskId})).task.revision,task.revision);
        const {task:verified} = await call({operation:'update',taskId,revision:task.revision,patch:{resultEvidence}});
        assert.deepEqual(verified.resultEvidence,resultEvidence);
        assert.equal(verified.result,saved.text);
        await call({operation:'update',taskId,revision:verified.revision,patch:{progress:'Verified the retained worker output.'}});
        const {task:reread} = await call({operation:'get',taskId});
        assert.deepEqual(reread.resultEvidence,resultEvidence);
        assert.deepEqual(reread.resultVerification,verified.resultVerification);
        await call(notice);
        await call({operation:'update',taskId,revision:reread.revision,patch:{state:'completed'}});
      }
    }};
  }});
});

test("saved Assistant assignment starts once after the Engine restarts", async t => {
  const {withFixture, until} = await import('../shared/fixture.mjs');
  await withFixture(t, async f => {
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':root.agentId};
    f.ok(await f.api('POST','/api/deployment/drain'));
    const input = {text:'Collect the saved restart evidence',idempotencyKey:'assignment-before-restart'};
    const saved = f.ok(await f.api('POST',path,input,headers)).task;
    assert.equal(saved.dispatch,'queued');
    assert.equal(f.turns.length,0);
    await f.reopen();
    assert.equal(f.ok(await f.api('POST',path,input,headers)).task.id,saved.id);
    await until(()=>f.turns.some(turn=>turn.agentId!==root.agentId && turn.input.prompt.includes(input.text)),'saved assignment resumed');
    const listing = f.ok(await f.api('GET',path,undefined,headers));
    assert.equal(listing.tasks.filter(item=>item.id===saved.id).length,1);
    assert.equal(f.turns.filter(turn=>turn.agentId!==root.agentId && turn.input.prompt.includes(input.text)).length,1);
  });
});

test("a scheduled watch retains its zone and wake after restart and edits in place",t=>{
  const f=fixture(t), task=f.tasks.create(f.owner,f.draft());
  const at="2026-03-07T15:00:00.000Z";
  const target={kind:"external",id:"approved-target",nextCheckAt:at,recurrence:{expression:"0 9 * * *",timezone:"America/New_York"}};
  const input={target,event:"poll",commitment:"follow_through"};
  const watch=f.tasks.watch(f.owner,task.id,input,at);
  assert.equal(watch.target.nextCheckAt,"2026-03-08T13:00:00.000Z");
  f.reopen();
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].id,watch.id);
  f.tasks.reconcile({owner:f.owner,includeDue:true,now:watch.target.nextCheckAt});
  f.tasks.reconcile({owner:f.owner,includeDue:true,now:watch.target.nextCheckAt});
  assert.equal(f.tasks.get(f.owner,task.id).evidence.filter(item=>item.state==="check_due").length,1);
  const updated=f.tasks.watch(f.owner,task.id,{...input,target:{...target,recurrence:{...target.recurrence,expression:"0 10 * * *"}}},"2026-10-31T15:00:00.000Z");
  assert.equal(updated.id,watch.id);
  assert.equal(updated.target.nextCheckAt,"2026-11-01T15:00:00.000Z");
});

for (const combined of [false,true]) test(combined
  ? "one editorial Assistant delivery closes two independently verified Branch tasks"
  : "explicitly queued Assistant sends preserve separate Branch watches", async t => {
  const {withFixture, until}=await import('../shared/fixture.mjs');
  const taskByText = new Map();
  let assistantId, releaseFirst, firstStarted, releaseSecond, secondActive, store;
  await withFixture(t,async f=>{
    const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    assistantId=assistant.agentId;
    f.ok(await f.api('PUT',`/api/branches/output-apps/${assistantId}/schedule`,{
      expectedVersionId:assistant.versionId,expectedSettingsRevision:assistant.settingsRevision,automatic:false,
    }));
    const path='/api/branches/engine/agents/'+assistantId;
    const send=(text,key)=>f.api('POST',path+'/messages',{text,idempotencyKey:key,activeRunDelivery:'queue'}).then(f.ok);
    firstStarted=new Promise(resolve=>{
      releaseFirst=resolve;
    });
    secondActive=new Promise(resolve=>{releaseSecond=resolve;});
    try {
      const first=await send('Verify the workflow','ordinary-workflow');
      await until(()=>taskByText.get('Verify the workflow'),'first Branch saved');
      const firstTask=taskByText.get('Verify the workflow');
      const second=await send('Also research flights','ordinary-flights');
      assert.notEqual(second.communicationEventId,first.communicationEventId);
      assert.equal(second.assistantTask,undefined);
      assert.equal((await send('Also research flights','ordinary-flights')).deliveryId,second.deliveryId);
      assert.equal(f.steers.length,0);
      releaseFirst();
      await until(()=>taskByText.get('Also research flights'),'second independent assignment saved');
      const secondTask=taskByText.get('Also research flights');
      assert.notEqual(firstTask.taskId,secondTask.taskId);
      assert.equal(secondTask.communicationEventId,second.communicationEventId);
      for(const [text,entry] of taskByText){
        const gate=await until(async()=>{
          const status=f.ok(await f.api('GET','/api/branch-executions/'+entry.executionId));
          return status.gates.find(gate=>gate.state==='waiting');
        },'exact independent gate '+text);
        f.ok(await f.api('POST','/api/branch-gates/'+gate.id+'/resolve',
          {commandKey:'approve-'+entry.taskId,expectedRevision:gate.revision,decision:'approve'}));
      }
      const deferred = store.sqlite.prepare(`SELECT e.id,e.activation_id FROM assistant_task_watch_evidence e
        JOIN assistant_task_watches w ON w.id=e.watch_id WHERE w.task_id=? AND e.state='completed'`);
      await until(()=>deferred.get(firstTask.taskId)&&deferred.get(secondTask.taskId),'both completions saved while Josh is busy');
      assert.equal(deferred.get(firstTask.taskId).activation_id,null);
      assert.equal(deferred.get(secondTask.taskId).activation_id,null);
      const busyRun = store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status='running'").get(assistantId);
      assert(busyRun);
      releaseSecond();
      let reportInput;
      if (combined) {
        await until(() => [...taskByText.values()].every(({taskId}) =>
          store.sqlite.prepare("SELECT json_type(details_json,'$.resultVerification') verified FROM assistant_tasks WHERE id=?")
            .get(taskId)?.verified==='object'), 'two exact verified results before final report');
        reportInput = await send('Publish the first combined report for both samples.','ordinary-final-report');
      }
      const replies=await until(async()=>{
        const detail=await f.detail(assistantId,'/api/branches/engine');
        const updates=detail.messages.filter(message=>message.communicationEventId?.startsWith('assistant-watch-task-result:'));
        if (combined) {
          const report = detail.messages.filter(message=>message.text.startsWith('The two independent samples are ready.'));
          return report.length===1 && [...taskByText.values()].every(({taskId}) =>
            store.sqlite.prepare("SELECT state FROM assistant_tasks WHERE id=?").get(taskId)?.state==='completed') && detail.messages;
        }
        return updates.length===2 && detail.messages;
      },'two verified result notices');
      const runs=(await f.detail(assistantId,'/api/branches/engine')).runs;
      assert(runs.some(run=>run.communicationEventId===first.communicationEventId && run.title==='Verify the workflow'));
      assert(runs.some(run=>run.communicationEventId===second.communicationEventId && run.title==='Also research flights'));
      const settled = store.sqlite.prepare('SELECT terminal_at FROM scheduler_runs WHERE id=?').get(busyRun.id).terminal_at;
      for(const [text,entry] of taskByText){
        const activationId=deferred.get(entry.taskId).activation_id;
        const wake = store.sqlite.prepare('SELECT created_at FROM agent_activations WHERE id=?')
          .get(activationId);
        const latency = Date.parse(wake.created_at)-Date.parse(settled);
        assert(latency>=0 && latency<=5000,'wake is enqueued after settlement within five seconds');
        const lease=store.sqlite.prepare(`SELECT r.created_at FROM scheduler_run_activations a
          JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=?`).get(activationId);
        const result=replies.find(message=>combined ? message.text.includes('Verified: '+text) : message.text.startsWith('Verified: '+text));
        assert(result);
        t.diagnostic(JSON.stringify({settlementToEnqueueMs:latency,
          enqueueToLeaseMs:Date.parse(lease.created_at)-Date.parse(wake.created_at),
          leaseToReplyMs:Date.parse(result.createdAt)-Date.parse(lease.created_at)}));
        assert.equal(replies.filter(message=>message.text===text).length,1);
        assert.equal(replies.filter(message=>message.text.startsWith('Saved: '+text)).length,1);
        assert.equal(replies.filter(message=>message.text.includes('Verified: '+text)).length,1);
        if (combined) {
          assert.ok(result.text.includes('#assistant-task='+entry.taskId));
          assert.equal(store.sqlite.prepare(`SELECT communication_id FROM assistant_report_sources
            WHERE speaker_agent_id=? AND source_key GLOB ?`).get(assistantId,`task-result:${entry.taskId}:*`).communication_id,
            result.communicationEventId);
        }
        const wakes=f.turns.filter(turn=>turn.agentId===assistantId &&
          (turn.input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./)?.[1] ?? '').includes(entry.taskId));
        if (!combined) assert.equal(wakes.length,1);
      }
      if (combined) {
        const report = replies.find(message => message.text.startsWith('The two independent samples are ready.'));
        const reply = store.sqlite.prepare(`SELECT state,satisfied_communication_id FROM required_reply_obligations
          WHERE source_activation_id=?`).get(reportInput.deliveryId);
        assert.deepEqual(reply,{state:'satisfied',satisfied_communication_id:report.communicationEventId});
      }
      assert.equal(f.steers.length,0);
    } finally { releaseFirst?.(); releaseSecond?.(); }
  },{storeFactory:directory=>store=new AgentStore(directory),providerRunPlan:({agentId,input})=>{
    if(agentId!==assistantId) return;
    return {run:async session=>{
      const call=async (name,args)=>{
        const result=await session.tool(name,args);
        assert(result.success,result.text);
        return JSON.parse(result.text);
      };
      const taskTool=args=>call('ponderosa_assistant_task',args);
      const branch=args=>call('ponderosa_branches',args);
      const wakes=input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./);
      const finalReport = combined && input.prompt.includes('Publish the first combined report for both samples.');
      if(wakes || finalReport){
        const ready = [];
        const taskIds = combined ? [...taskByText.values()].map(entry=>entry.taskId) : JSON.parse(wakes[1]);
        for(const taskId of taskIds){
          const {task}=await taskTool({operation:'get',taskId});
          if (task.state==='completed') continue;
          const {target}=task.watches.find(watch=>watch.target.kind==='execution');
          const {execution}=await branch({operation:'execution',branchId:target.branchId,executionId:target.id});
          assert.equal(execution.state,'completed');
          const evidence=task.evidence.find(item=>item.referenceId===execution.id);
          assert(evidence);
          const result='Verified: '+task.outcome;
          const {task:verified} = await taskTool({operation:'update',taskId,revision:task.revision,patch:{result}});
          const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:result};
          if (combined) ready.push({verified,notice});
          else {
            await taskTool(notice);
            await taskTool({operation:'update',taskId,revision:verified.revision,patch:{state:'completed'}});
          }
        }
        if (ready.length && finalReport) {
          assert.equal(ready.length,2);
          const taskResults = ready.map(({verified}) => ({taskId:verified.id,receipt:verified.resultVerification.receiptId}));
          const [taskResultsReplySourceEventId] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
          const report = {intent:'direct_to_user',text:'The two independent samples are ready.',taskResults,taskResultsReplySourceEventId};
          const stale = await session.tool('ponderosa_message',{...report,taskResults:[taskResults[0],{...taskResults[1],receipt:'stale'}]});
          assert.equal(stale.success,false);
          const wrongSource = await session.tool('ponderosa_message',{...report,
            taskResultsReplySourceEventId:taskByText.get('Verify the workflow').communicationEventId});
          assert.equal(wrongSource.success,false);
          assert.match(wrongSource.text,/exact current, unblocked human reply/);
          const publication = await call('ponderosa_message',report);
          const retry = await call('ponderosa_message',{...report,text:'Different editorial wrapper for the same verified results.'});
          assert.equal(retry.eventId,publication.eventId);
          assert.equal(retry.replayed,true);
          for (const {verified,notice} of ready) {
            assert.equal((await taskTool(notice)).communicationEventId,publication.eventId);
            await taskTool({operation:'update',taskId:verified.id,revision:verified.revision,patch:{state:'completed'}});
          }
        }
        return;
      }
      const [communicationEventId]=JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
      const outcome=input.prompt.includes('Also research flights')?'Also research flights':'Verify the workflow';
      const {task}=await taskTool({operation:'create',assignment:{communicationEventId,outcome,acceptanceCriteria:['Review the completed gate']}});
      const {branchId,draftRevision}=await branch({operation:'create',name:outcome,idempotencyKey:task.id+'-create'});
      const edited=await branch({operation:'save',branchId,versionId:'',draftRevision,idempotencyKey:task.id+'-save',
        definition:{schema:'ponderosa.branch.v1',name:outcome,entry:'review',trigger:{kind:'manual'},
          steps:[{id:'review',kind:'human_gate',prompt:'Review the fixture',editable:false}],controls:[],edges:[],
          policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{}}});
      const saved=await branch({operation:'publish',branchId,versionId:'',draftRevision:edited.draftRevision,idempotencyKey:task.id+'-publish'});
      const {executionId}=await branch({operation:'test',branchId,versionId:saved.versionId,bindingRevisionId:saved.bindingRevisionId,
        input:outcome,idempotencyKey:task.id+'-start',taskId:task.id});
      await call('ponderosa_message',{text:'Saved: '+outcome});
      taskByText.set(outcome,{taskId:task.id,executionId,communicationEventId});
      if(outcome==='Verify the workflow') await firstStarted;
      else await secondActive;
    }};
  }});
});

test("Gmail reconciliation deduplicates, catches up after restart, and fences pause and revocation",t=>{
  let grant=true, page;
  const f=fixture(t,{
    subscription:(owner,id)=>grant && owner.agentId===f.owner.agentId && id==='fixture-grant'
      ? {mailboxId:'fixture-mailbox',startCursor:'100',expiresAt:'2099-01-01T00:00:00Z'} : undefined,
    history:(owner,target,after)=>{
      assert.equal(owner.conversationId,f.owner.conversationId);
      if(!page)return;
      const {messages,...checkpoint}=page;
      if(checkpoint.coverage==='incremental' && checkpoint.from!==after)return;
      return {...checkpoint,matchingInboxMessageIds:messages.filter(message=>message.inbox && message.subject.includes(target.query)).map(message=>message.id)};
    },
  });
  let task=f.tasks.create(f.owner,f.draft());
  const target={kind:'gmail_arrival',id:'fixture-grant',mailboxId:'fixture-mailbox',query:'Interview'};
  const watchInput={target,event:'arrival',commitment:'notify'};
  assert.throws(()=>f.tasks.watch(f.owner,task.id,{...watchInput,target:{...target,mailboxId:'other-mailbox'}}),/authorized Gmail/);
  const watch=f.tasks.watch(f.owner,task.id,watchInput);
  assert.equal(f.tasks.watch(f.owner,task.id,watchInput).id,watch.id);
  const checkpoint=()=>f.store.sqlite.prepare('SELECT source_cursor FROM assistant_task_watches WHERE id=?').get(watch.id).source_cursor;
  const sweep=()=>f.tasks.reconcile({includeArrivals:true});
  const matching={id:'match-1',inbox:true,subject:'Interview request'};
  page={from:'100',through:'110',coverage:'incremental',messages:[matching,matching,{id:'unrelated',inbox:true,subject:'Newsletter'}]};
  f.store.sqlite.exec(`CREATE TEMP TRIGGER rollback_arrival BEFORE UPDATE OF source_cursor ON assistant_task_watches
    BEGIN SELECT RAISE(ABORT,'controlled cursor write failure'); END`);
  assert.throws(sweep,/controlled cursor/);
  assert.equal(checkpoint(),'100');
  assert.deepEqual(f.tasks.get(f.owner,task.id).evidence,[]);
  f.reopen();
  assert.equal(sweep(),1);
  assert.equal(sweep(),0);
  assert.equal(checkpoint(),'110');
  page={...page,from:'110',through:'105'};
  assert.equal(sweep(),0);
  assert.equal(checkpoint(),'110');
  task=f.tasks.update(f.owner,task.id,task.revision,{state:'paused'});
  assert.equal(f.wakeRows()[0].state,'cancelled');
  const missed={...matching,id:'match-after-outage'};
  page={from:'100',through:'140',coverage:'from_start',messages:[matching,missed,{...matching,id:'archive-only',inbox:false}]};
  f.reopen();
  assert.equal(sweep(),0);
  assert.equal(checkpoint(),'110');
  task=f.tasks.update(f.owner,task.id,task.revision,{state:'open'});
  assert.equal(checkpoint(),'140');
  assert.deepEqual(task.evidence.map(item=>item.referenceId),[missed.id,matching.id]);
  assert.equal(f.wakeRows().filter(wake=>wake.state==='pending').length,1);
  grant=false;
  assert.equal(sweep(),0);
  assert.equal(f.wakeRows().filter(wake=>wake.state==='pending').length,0);
  assert.deepEqual(f.tasks.get(f.owner,task.id).evidence,[]);
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].needsConnection,true);
  f.reopen();
  assert.equal(sweep(),0);
  assert.equal(checkpoint(),'140');
  assert.equal(f.coordination.leaseNextRun({workerId:'fixture'}),undefined);
});

test("Gmail fixture sends one private evidence update and holds a revoked in-flight notice", async t=>{
  const {withFixture,until}=await import('../shared/fixture.mjs');
  let assistant, taskId, revoke=false, secondReady=false, release;
  const held=new Promise(resolve=>{release=resolve;});
  let through='10', matches=[];
  const target={kind:'gmail_arrival',id:'disposable-subscription',mailboxId:'disposable-mailbox',query:'Interview'};
  const source={
    subscription:(owner,id)=>!revoke && assistant?.agentId===owner.agentId && assistant.chatId===owner.conversationId && id===target.id
      ? {mailboxId:target.mailboxId,startCursor:'10',expiresAt:'2099-01-01T00:00:00Z'} : undefined,
    history:(_owner,observed,after)=>{
      assert.deepEqual(observed,target);
      return {from:after,through,coverage:'incremental',matchingInboxMessageIds:matches};
    },
  };
  await withFixture(t,async f=>{
    assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    try {
      through='11'; // Nonmatching arrival.
      f.ok(await f.api('POST','/api/branches/engine/agents/'+assistant.agentId+'/messages',
        {text:'Watch the disposable mailbox',idempotencyKey:'fixture-email-watch'}));
      await until(()=>taskId,'mailbox watch saved');
      const details=()=>f.detail(assistant.agentId,'/api/branches/engine');
      await f.settled(assistant.agentId,[], '/api/branches/engine');
      assert.equal((await details()).messages.filter(m=>m.communicationEventId?.startsWith('assistant-watch-update:')).length,0);
      through='15'; matches=['match-a','match-a'];
      const receipt=await until(async()=>{
        const {messages}=await details();
        return messages.find(m=>m.text==='Fixture interview arrived.');
      },'private matching update',15000);
      assert(receipt.communicationEventId.startsWith('assistant-watch-update:'));
      await f.settled(assistant.agentId,[], '/api/branches/engine');
      await f.reopen();
      through='22'; matches=['match-a','match-while-active'];
      await until(()=>secondReady,'second arrival attached',15000);
      revoke=true;
      release();
      await f.settled(assistant.agentId,[], '/api/branches/engine');
      const detail=await details();
      assert.equal(detail.messages.filter(m=>m.communicationEventId?.startsWith('assistant-watch-update:')).length,1);
    } finally { release(); }
  },{assistantGmailArrival:source,providerRunPlan:({agentId,input})=>{
    if(agentId!==assistant?.agentId)return;
    return {run:async session=>{
      const call=async args=>{
        const response=await session.tool('ponderosa_assistant_task',args);
        assert(response.success,response.text);
        return JSON.parse(response.text);
      };
      if(!input.prompt.includes('Assistant watch wakes for task IDs:')){
        const [communicationEventId]=JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
        const {task}=await call({operation:'create',assignment:{communicationEventId,
          outcome:'Check the disposable mailbox',acceptanceCriteria:['Only notify on matching Inbox arrivals']}});
        await call({operation:'watch',taskId:task.id,watch:{target,event:'arrival',commitment:'notify'}});
        taskId=task.id;
        const reply=await session.tool('ponderosa_message',{text:'The fixture watch is saved.'});
        assert(reply.success,reply.text);
        return;
      }
      const {task}=await call({operation:'get',taskId});
      const newest=task.evidence[0];
      const args={operation:'notify',taskId,evidenceId:newest.id,text:'Fixture interview arrived.'};
      if(newest.referenceId==='match-while-active'){
        secondReady=true;
        await held;
        const refused=await session.tool('ponderosa_assistant_task',args);
        assert.equal(refused.success,false,refused.text);
      }else{
        assert.equal(newest.referenceId,'match-a');
        assert.equal((await call(args)).replayed,false);
        assert.equal((await call(args)).replayed,true);
      }
    }};
  }});
});

test("production Gmail pull renews the bound lease and reconciles paged and expired history across restart", async t=>{
  const {createAssistantGmailArrival}=await import('../../apps/server/dist/assistant-gmail-arrival.js');
  const {writeFileSync}=await import('node:fs');
  let source;
  const f=fixture(t,{
    subscription:(...args)=>source.subscription(...args),
    history:(...args)=>source.history(...args),
  });
  const config=join(f.root,'host.json');
  const previous=process.env.PONDEROSA_ASSISTANT_HOST_CONFIG;
  process.env.PONDEROSA_ASSISTANT_HOST_CONFIG=config;
  t.after(()=>{if(previous===undefined)delete process.env.PONDEROSA_ASSISTANT_HOST_CONFIG;else process.env.PONDEROSA_ASSISTANT_HOST_CONFIG=previous;});
  const email='fixture@example.invalid';
  const target={kind:'gmail_arrival',id:'fixture-grant',mailboxId:'fixture-mailbox',query:'subject:Interview'};
  const grant={id:target.id,mailboxId:target.mailboxId,email,topic:'projects/fixture-project/topics/mailbox',
    subscription:'projects/fixture-project/subscriptions/private-pull',gmailCredentialFile:join(f.root,'gmail.json'),
    pubsubCredentialFile:join(f.root,'pubsub.json')};
  const configure=(gmailArrival=grant)=>writeFileSync(config,JSON.stringify({agentId:f.owner.agentId,gmailArrival}),{mode:0o600});
  configure();
  for(const [file,client_id] of [[grant.gmailCredentialFile,'gmail'],[grant.pubsubCredentialFile,'pubsub']]){
    writeFileSync(file,JSON.stringify({client_id,client_secret:'synthetic-secret',refresh_token:'synthetic-refresh'}),{mode:0o600});
  }
  let now=Date.now();
  // Advance maintenance time without waiting for the Google watch lease.
  t.mock.method(Date,'now',()=>now);
  const started=now;
  const requests=[], warnings=[], unexpected=[];
  let notices=[], watchCount=0, expired=false, pullFailed=false, reportedEmail=email, pageEnd='150';
  const notification=(historyId,ackId,emailAddress=email)=>({ackId,message:{data:Buffer.from(JSON.stringify({emailAddress,historyId})).toString('base64')}});
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const url=new URL(input), body=init.body;
    requests.push([url.pathname,url.search]);
    const json=(value,status=200)=>Response.json(value,{status});
    if(url.href==='https://oauth2.googleapis.com/token'){
      const client=body.get('client_id');
      assert.equal(body.get('refresh_token'),'synthetic-refresh');
      assert(['gmail','pubsub'].includes(client));
      return json({access_token:client,scope:'https://www.googleapis.com/auth/'+(client==='gmail'?'gmail.readonly':'pubsub'),expires_in:3600});
    }
    if(url.hostname==='pubsub.googleapis.com'){
      assert.equal(init.headers.Authorization,'Bearer pubsub');
      if(url.pathname.endsWith(':pull')){
        const receivedMessages=notices;
        notices=[];
        return json({receivedMessages});
      }
      if(url.pathname.endsWith(':acknowledge')){
        assert.deepEqual(JSON.parse(body).ackIds,['second','duplicate','first']);
        assert.equal(f.store.sqlite.prepare('SELECT notified_through FROM assistant_gmail_subscriptions').get().notified_through,'150');
        if(pullFailed)return json({},503);
        return json({});
      }
    }
    if(url.hostname==='gmail.googleapis.com'){
      assert.equal(init.headers.Authorization,'Bearer gmail');
      switch(url.pathname.split('/').at(-1)){
        case 'profile':return json({emailAddress:reportedEmail,historyId:pageEnd});
        case 'watch':
          assert.deepEqual(JSON.parse(body),{topicName:grant.topic,labelIds:['INBOX'],labelFilterBehavior:'include'});
          return json({historyId:watchCount++?'175':'100',expiration:String(now+7*86400000)});
        case 'history': {
          const after=url.searchParams.get('startHistoryId');
          if(expired)return json({},404);
          if(after===pageEnd)return json({historyId:pageEnd});
          assert.equal(after,'100');
          const next=url.searchParams.get('pageToken');
          return next
            ? json({historyId:pageEnd,history:[{messagesAdded:[{message:{id:'match-a'}},{message:{id:'match-b'}}]}]})
            : json({historyId:pageEnd,nextPageToken:'history-page-2',history:[{messagesAdded:[{message:{id:'match-a'}},{message:{id:'nonmatching'}}]}]});
        }
        case 'messages':
          assert.equal(url.searchParams.get('labelIds'),'INBOX');
          assert(url.searchParams.get('q').endsWith(target.query));
          return url.searchParams.has('pageToken') ? json({messages:[{id:'match-b'},...(expired?[{id:'match-recovered'}]:[])]})
            : json({nextPageToken:'message-page-2',messages:[{id:'match-a'},...(expired?[{id:'too-old'}]:[])]});
        case 'match-a':
          assert.equal(url.searchParams.get('format'),'full');
          assert.equal(url.searchParams.get('fields'),'internalDate,labelIds');
          return json({internalDate:String(started+9999),labelIds:['INBOX']});
        case 'match-b':
        case 'match-recovered':return json({internalDate:String(started+15000),labelIds:['INBOX']});
        case 'too-old':return json({internalDate:String(started-1000),labelIds:['INBOX']});
      }
    }
    unexpected.push(url.pathname);
    throw Error('Unexpected synthetic transport request');
  });
  const createSource=()=>createAssistantGmailArrival(f.store, owner=>owner.conversationId===f.owner.conversationId,message=>warnings.push(message));
  const poll=()=>source.tick(f.owner);
  source=createSource();
  const task=f.tasks.create(f.owner,f.draft());
  const input={target,event:'arrival',commitment:'notify'};
  assert.throws(()=>f.tasks.watch(f.owner,task.id,input),/authorized Gmail push subscription/);
  await poll();
  assert.equal(source.subscription({...f.owner,conversationId:randomUUID()},target.id),undefined);
  assert.equal(f.tasks.watch(f.owner,task.id,input,new Date(started+1000).toISOString()).target.mailboxId,target.mailboxId);
  const later=f.tasks.create(f.owner,f.draft());
  f.tasks.watch(f.owner,later.id,input,new Date(started+10_000).toISOString());
  const evidenceFor=(id)=>f.tasks.get(f.owner,id).evidence.map(item=>item.referenceId).sort();
  const reconcile=()=>f.tasks.reconcile({includeArrivals:true});
  const observed=()=>evidenceFor(task.id);
  notices=[notification('150','second'),notification('150','duplicate'),notification('120','first'),
    notification('999','foreign','different@example.invalid')];
  pullFailed=true; // The provider did not acknowledge our ACK. The hint survives.
  now+=16_000;
  reconcile();
  await poll();
  reconcile();
  assert.deepEqual(observed(),['match-a','match-b']);
  assert.deepEqual(evidenceFor(later.id),['match-b'],'a later watch cannot notify on an earlier arrival');
  const cursor=()=>f.store.sqlite.prepare('SELECT source_cursor FROM assistant_task_watches WHERE task_id=?').get(task.id).source_cursor;
  assert.equal(cursor(),'150');
  const lease=()=>f.store.sqlite.prepare('SELECT start_cursor,notified_through FROM assistant_gmail_subscriptions').get();
  assert.deepEqual(lease(),{start_cursor:'100',notified_through:'150'});
  await source.stop();
  f.reopen();
  assert.deepEqual(lease(),{start_cursor:'100',notified_through:'150'},'rebuilding Agent projections keeps the lease and durable hint');
  source=createSource();
  t.after(()=>source.stop());
  // A renewal can return a newer Gmail baseline. Never skip the task cursor.
  now+=7*86400000;
  expired=true;
  pageEnd='200';
  await poll();
  assert.equal(watchCount,2);
  assert.equal(source.subscription(f.owner,target.id).startCursor,'100');
  assert.equal(cursor(),'150');
  reconcile();
  now+=16_000;
  await poll();
  reconcile();
  assert.deepEqual(observed(),['match-a','match-b','match-recovered']);
  assert.deepEqual(evidenceFor(later.id),['match-b','match-recovered'],'404 recovery still respects each watch start');
  assert.equal(cursor(),'200');
  assert(requests.some(([path,query])=>path.endsWith('/history')&&query.includes('startHistoryId=150')));
  assert(requests.some(([path,query])=>path.endsWith('/history')&&query.includes('pageToken=history-page-2')));
  assert.equal(warnings.length,1,'the lost ACK was reported without dropping the durable hint');
  assert.deepEqual(unexpected,[]);
  reportedEmail='different@example.invalid';
  now+=16_000;
  await poll();
  assert.equal(f.tasks.get(f.owner,task.id).watches[0].needsConnection,true);
  const before=requests.length;
  configure(null);
  now+=16_000;
  await poll();
  assert.equal(requests.length,before);
  assert.equal(cursor(),'200');
});

test("Assistant assignment workers inherit current Browser policy before and during provider work", {timeout: 30000}, async t => {
  const {withFixture, until}=await import('../shared/fixture.mjs');
  let store, assistantId, changeOnOpen;
  const toolsAtOpen=new Map();
  await withFixture(t, async f => {
    const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    assistantId=app.agentId;
    const assistant=store.getAgent(assistantId);
    const scope='/api/branches/'+store.getConversation(assistant.conversationId).branchId;
    const path='/api/branches/assistant/tasks';
    const headers={'x-ponderosa-assistant':assistantId};
    f.ok(await f.api('PUT',`/api/branches/output-apps/${assistantId}/schedule`,{
      expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,
    }));
    const policy=(id,revision,restrictedCapabilityIds)=>f.api('PUT',scope+'/agents/'+id+'/capabilities',{
      revision,restrictedCapabilityIds,
    }).then(f.ok);
    const ordinary=store.createAgent(assistant.projectId,{
      title:'Unrelated reporting child',engine:'codex',conversationId:assistant.conversationId,managerAgentId:assistantId,
    });
    f.ok(await f.api('POST',`/api/branches/engine/agents/${ordinary.id}/messages`,{
      text:'Hold the unrelated work',idempotencyKey:randomUUID(),
    }));
    await until(()=>f.turns.some(turn=>turn.agentId===ordinary.id),'unrelated provider turn');
    const ordinarySession=f.sessions.get(ordinary.id);
    const authority=new CoordinationV3Store(store.sqlite);
    const ordinaryRun=authority.activeAgentRun(ordinary.id);
    // Hold the actual opening at its persisted Request boundary while the
    // operator changes policy. No timing assumption about the scheduler tick.
    store.sqlite.exec(`CREATE TEMP TRIGGER hold_assignment_fixture AFTER INSERT ON activation_sources
      WHEN new.source_kind='request' AND new.source_id GLOB 'assistant-assignment:*'
      BEGIN UPDATE agent_activations SET available_at='9999-12-31T00:00:00.000Z' WHERE id=new.activation_id; END`);
    const task=f.ok(await f.api('POST',path,{
      text:'Inspect the disposable assignment sample',idempotencyKey:'policy-fixture',
    },headers)).task;
    const requestId='assistant-assignment:'+task.id;
    const request=await until(()=>authority.getRequest(requestId),'assignment Request persisted');
    const workerId=request.recipientAgentId;
    const worker=store.getAgent(workerId);
    assert.equal(worker.spawnedByAgentId,undefined,'Legacy-shaped assignment has no spawner');
    assert.equal(worker.managerAgentId,assistantId);
    assert.equal(f.turns.some(turn=>turn.agentId===workerId),false);
    await policy(workerId,0,['files.import_host']);
    await policy(assistantId,0,['browser.read']);
    const inherited=f.ok(await f.api('GET',scope+'/agents/'+workerId+'/capabilities'));
    assert.deepEqual(inherited.policy.restrictedCapabilityIds,['files.import_host']);
    assert.deepEqual([...inherited.effective.restrictedCapabilityIds].sort(),['browser.read','files.import_host']);
    const allowLease=id=>store.sqlite.prepare(`UPDATE agent_activations SET available_at=?
      WHERE id IN (SELECT activation_id FROM activation_sources WHERE source_kind='request' AND source_id=?)`)
      .run(new Date().toISOString(),id);
    allowLease(requestId);
    const turn=await until(()=>f.turns.find(value=>value.agentId===workerId),'restricted provider turn');
    assert.match(turn.input.prompt,/Inspect the disposable assignment sample/);
    const session=f.sessions.get(workerId);
    assert(!toolsAtOpen.get(workerId).includes('ponderosa_browser_inspect'),'Browser Read was removed before provider admission');
    assert(toolsAtOpen.get(ordinary.id).includes('ponderosa_browser_inspect'));
    const run=authority.activeAgentRun(workerId);
    assert.equal(authority.activeAgentRun(ordinary.id).id,ordinaryRun.id);
    await policy(assistantId,1,['browser.read','browser.interact']);
    const pause=await until(()=>store.sqlite.prepare(
      "SELECT run_id,checkpoint_json FROM agent_run_pauses WHERE agent_id=? AND state='paused'"
    ).get(workerId),'assignment Run fenced');
    assert.equal(pause.run_id,run.id);
    assert.equal(JSON.parse(pause.checkpoint_json).accessRevocationHold,true);
    assert.equal((await f.tool(session,'ponderosa_team_directory',{})).status,401,'old worker capability');
    assert.equal(authority.activeAgentRun(ordinary.id).id,ordinaryRun.id);
    assert.notEqual((await f.tool(ordinarySession,'ponderosa_team_directory',{})).status,401);
    const local=f.ok(await f.api('GET',scope+'/agents/'+workerId+'/capabilities'));
    assert.deepEqual(local.policy.restrictedCapabilityIds,['files.import_host']);

    await policy(assistantId,2,[]);
    const preparing=f.ok(await f.api('POST',path,{
      text:'Check the provider preparation boundary',idempotencyKey:'policy-preparation-fixture',
    },headers)).task;
    const preparingId='assistant-assignment:'+preparing.id;
    const preparingRequest=await until(()=>authority.getRequest(preparingId),'second assignment Request persisted');
    changeOnOpen=preparingRequest.recipientAgentId;
    allowLease(preparingId);
    await until(()=>store.sqlite.prepare(`SELECT id FROM scheduler_runs
      WHERE agent_id=? AND status IN ('failed','cancelled','outcome_unknown')`).get(changeOnOpen),'provider submission held');
    assert(toolsAtOpen.get(changeOnOpen).includes('ponderosa_browser_inspect'),'Browser Read was still offered at preparation');
    assert.equal(f.turns.some(item=>item.agentId===changeOnOpen),false,'the stale preparation never reached provider input');
  },{storeFactory:dir=>store=new AgentStore(dir),
    onProviderOpen:options=>{
      toolsAtOpen.set(options.agentId,options.dynamicTools.map(tool=>tool.name));
      // Exercise the submission guard independently of the active-run fence.
      if(options.agentId===changeOnOpen)new CapabilityPolicyStore(store.sqlite).put({
        scopeKind:'agent',scopeId:assistantId,expectedRevision:3,restrictedCapabilityIds:['browser.read'],
      });
    },
    onProviderSession:(session,options)=>{
      if(options.agentId!==changeOnOpen)return;
      const start=session.startTurn.bind(session);
      session.startTurn=input=>{
        input.assertCurrent();
        return start(input);
      };
    },
    providerRunPlan:({agentId})=>agentId===assistantId?{run:async()=>{}}:{hold:true}});
});

for (const supported of [true,false]) test(`STRESS716-STEER exact native correction with steering ${supported ? "accepted" : "refused"}`,
  {timeout:30_000}, async t => {
    const {withFixture,until} = await import('../shared/fixture.mjs');
    let store;
    await withFixture(t, async f => {
      const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
      f.ok(await f.api('PUT','/api/branches/output-apps/'+root.agentId+'/schedule',{
        expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,everyMs:600_000,
      }));
      f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:4}));
      const path = '/api/branches/assistant/tasks';
      const headers = {'x-ponderosa-assistant':root.agentId};
      const tasks = () => f.api('GET',path,undefined,headers).then(f.ok).then(x=>x.tasks);
      const coordination = new CoordinationV3Store(store.sqlite);
      const ids = [];
      for (const [name,key] of [['Rent calculator','rent-original'],['Desk plan','desk-original'],['Music cue','music-original']]) {
        ids.push(f.ok(await f.api('POST',path,{text:name,idempotencyKey:key},headers)).task.id);
      }
      const rentRequest = 'assistant-assignment:'+ids[0];
      const worker = await until(()=>coordination.getRequest(rentRequest),'rent worker admitted');
      await until(()=>f.turns.some(turn=>turn.agentId===worker.recipientAgentId),'rent worker saw original');
      // Keep the worker active independently from when this test observes admission.
      const current = await until(()=>f.sessions.get(worker.recipientAgentId),'native worker session');
      const before = (await tasks()).filter(task=>task.id!==ids[0]).map(({id,revision,outcome})=>({id,revision,outcome}));
      const endpoint = path+'/'+ids[0]+'/feedback';
      const revision = (await tasks()).find(task=>task.id===ids[0]).revision;
      const input = {text:'Use rent 716 rather than 700',idempotencyKey:'rent-correct-once',revision};
      const saved = f.ok(await f.api('POST',endpoint,input,headers)).task;
      const correction = saved.corrections[0];
      assert.equal(correction.revision,saved.revision);
      assert.equal(correction.status,'queued_for_handoff');
      assert.equal(coordination.getRequest(correction.requestId).recipientAgentId,worker.recipientAgentId);
      assert.deepEqual(f.ok(await f.api('POST',endpoint,input,headers)).task.corrections.map(x=>x.requestId),[correction.requestId]);
      assert.equal((await f.api('POST',endpoint,{...input,text:'Other amount'},headers)).status,409);
      assert.equal((await f.api('POST',endpoint,{...input,idempotencyKey:'stale-rent-correction'},headers)).status,409);
      await until(()=>f.steers.find(steer=>steer.agentId===worker.recipientAgentId &&
        steer.input.prompt.includes(input.text)),'exact corrected prompt reached native steering');
      const reflected = await until(async ()=>{
        const row = (await tasks()).find(task=>task.id===ids[0]).corrections[0];
        return supported ? row.status==='delivered_to_worker' && row : row.reason?.includes('could not accept') && row;
      },'durable exact delivery disposition');
      assert.equal(reflected.status,supported?'delivered_to_worker':'queued_for_handoff');
      assert.deepEqual((await tasks()).filter(task=>task.id!==ids[0]).map(({id,revision,outcome})=>({id,revision,outcome})),before);
      const independentReader = new CoordinationV3Store(store.sqlite);
      assert.equal(independentReader.getRequest(correction.requestId).payload.assistantTaskRevision,correction.revision);
      if (supported) {
        const injection = store.sqlite.prepare(`SELECT injection.id FROM scheduler_prompt_injections injection
          JOIN prompt_injection_members member ON member.injection_id=injection.id
          JOIN activation_sources source ON source.activation_id=member.activation_id
          WHERE source.source_kind='request' AND source.source_id=? AND injection.state='acknowledged'`)
          .get(correction.requestId);
        f.ok(await f.tool(current,'ponderosa_update_request',{
          requestId:correction.requestId,steeringInjectionId:injection.id,kind:'progress',text:'Rent correction acknowledged',
        }));
        assert.equal((await tasks()).find(task=>task.id===ids[0]).corrections[0].status,'worker_acknowledged');
      } else {
        f.ok(await f.tool(current,'ponderosa_update_request',{text:'Original rent evidence'}));
      }
      current.finish();
      if (!supported) {
        const attempts = () => f.turns.filter(turn=>turn.agentId===worker.recipientAgentId && turn.input.prompt.includes(input.text));
        await until(()=>attempts().length,'next Run gets the refused live steer');
        const delivered = await until(()=>store.sqlite.prepare(`
          SELECT a.id AS activationId, run.id AS runId FROM activation_sources source
          JOIN agent_activations a ON a.id=source.activation_id
          JOIN scheduler_run_activations attached ON attached.activation_id=a.id
          JOIN scheduler_runs run ON run.id=attached.run_id
          JOIN scheduler_prompt_injections injection ON injection.run_id=run.id
          JOIN prompt_injection_members member ON member.injection_id=injection.id AND member.activation_id=a.id
          WHERE source.source_kind='request' AND source.source_id=? AND run.agent_id=?
            AND injection.kind='turn' AND injection.state='acknowledged'
        `).get(correction.requestId,worker.recipientAgentId),'acknowledged correction turn');
        const packet = store.getProviderInput(delivered.runId, true);
        assert.deepEqual(packet.sourceManifest.activationIds,[delivered.activationId]);
        assert.ok(packet.exactPrompt.includes(input.text));
        assert.equal(independentReader.getRequest(rentRequest).state,'completed');
        assert.equal(independentReader.getRequest(correction.requestId).state,'open');
        const resumed = f.sessions.get(worker.recipientAgentId);
        f.ok(await f.tool(resumed,'ponderosa_update_request',{requestId:correction.requestId,text:'Corrected rent evidence'}));
        resumed.finish();
        await until(()=>store.sqlite.prepare("SELECT status FROM scheduler_runs WHERE id=?").get(delivered.runId)?.status==='completed',
          'the exact fallback Run completes');
        assert.equal(independentReader.getRequest(correction.requestId).state,'completed');
        assert.equal(attempts().length,1,'the correction reached exactly one fallback turn');
        assert.deepEqual((await tasks()).filter(task=>task.id!==ids[0]).map(({id,revision,outcome})=>({id,revision,outcome})),before);
        t.diagnostic(JSON.stringify({originalRequest:rentRequest,correctionRequest:correction.requestId,
          revision:correction.revision,activationId:delivered.activationId,runId:delivered.runId,fallbackTurns:attempts().length}));
      }
      assert.equal(f.steers.filter(steer=>steer.input.prompt.includes(input.text)).length,1);
    }, {
      storeFactory:dataDir=>(store=new AgentStore(dataDir)),
      providerRunPlan:()=>({hold:true}),
      steeringResponse:async()=>({status:supported?'accepted':'unsupported'}),
    });
  });

for (const longResult of [false, true]) test(`STRESS716-STEER revision receipts survive store restart and bind review and rework (${longResult ? '4097 UTF-8 bytes' : 'short result'})`, t => {
  const f = fixture(t);
  const rent = f.tasks.create(f.owner,{...f.draft(),outcome:"Rent calculator"});
  const desk = f.tasks.create(f.owner,{...f.draft(),outcome:"Desk plan"});
  const music = f.tasks.create(f.owner,{...f.draft(),outcome:"Music cue"});
  const agent = title => f.store.createAgent(f.owner.projectId,{
    title,engine:'codex',conversationId:f.owner.conversationId,managerAgentId:f.owner.agentId,
  });
  const worker = agent("Builder"), reviewer = agent("Independent reviewer");
  const oldId = 'assistant-assignment:'+rent.id;
  f.coordination.coordinate({projectId:f.owner.projectId,conversationId:f.owner.conversationId,requesterAgentId:f.owner.agentId,
    actorScope:'user:local-operator',idempotencyKey:oldId,requests:[{requestId:oldId,recipientAgentId:worker.id,
      lifetime:{kind:'indefinite'},payload:{text:'Original rent',assistantTaskId:rent.id,assistantTaskRevision:rent.revision}}]});
  const complete = (requestId,actorId,text) => {
    const lease = f.coordination.leaseNextRun({workerId:'exact-result-fixture',
      excludedAgentIds:[worker.id,reviewer.id,f.owner.agentId].filter(id=>id!==actorId)});
    assert.equal(lease.agentId,actorId);
    assert(lease.activations.some(activation=>activation.payload.requestId===requestId));
    f.coordination.markRunStarted(lease.runId,lease.fencingToken);
    f.coordination.preparePromptInjection({...lease,prompt:'Exact fixture Request'});
    f.coordination.markPromptSubmitted(lease);
    f.coordination.acknowledgePromptInjection(lease);
    f.coordination.updateRequest({requestId,updateId:randomUUID(),
      actor:{kind:'agent',id:actorId},kind:'completed',payload:{text}});
    f.coordination.completeRun(lease.runId,lease.fencingToken);
  };
  complete(oldId,worker.id,'Rent 700');
  const earlier = f.tasks.update(f.owner,rent.id,rent.revision,{result:'Rent 700',state:'completed'});
  const source = f.store.getCommunicationEvent(f.owner.projectId,f.human('Use rent 716'));
  const saved = f.tasks.correct(f.owner,rent.id,earlier.revision,source);
  const receipt = saved.corrections[0];
  assert.equal(receipt.previousRevision,earlier.revision);
  assert.equal(saved.result,'Rent 700');
  assert.ok(saved.resultRevision<receipt.revision);
  assert.throws(()=>f.tasks.update(f.owner,rent.id,saved.revision,{result:'Rent 700',state:'completed'}),/exact correction/);
  f.reopen();
  assert.deepEqual(f.tasks.correct(f.owner,rent.id,earlier.revision,source).corrections,[receipt]);
  assert.equal(f.coordination.getRequest(receipt.requestId).payload.assistantCorrectionSource,source.eventId);
  complete(receipt.requestId,worker.id,'Rent 716');
  f.tasks.wakeForFeedback(f.owner,rent.id);
  const lease = f.coordination.leaseNextRun({workerId:'review-fixture',excludedAgentIds:[worker.id,reviewer.id]});
  assert.equal(lease.agentId,f.owner.agentId);
  f.coordination.markRunStarted(lease.runId,lease.fencingToken);
  const authorization = {runId:lease.runId,agentId:f.owner.agentId,fencingToken:lease.fencingToken};
  assert.throws(()=>f.tasks.reviewCorrection(f.owner,rent.id,saved.revision,worker.id,authorization),/independent/);
  const occupied = f.coordination.coordinate({projectId:f.owner.projectId,conversationId:f.owner.conversationId,
    requesterAgentId:f.owner.agentId,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
    requests:[{recipientAgentId:reviewer.id,lifetime:{kind:'indefinite'},payload:{text:'Separate review already assigned'}}]});
  assert.throws(()=>f.tasks.reviewCorrection(f.owner,rent.id,saved.revision,reviewer.id,authorization),/outstanding work/);
  complete(occupied.requestIds[0],reviewer.id,'Other review settled');
  const firstReview = f.tasks.reviewCorrection(f.owner,rent.id,saved.revision,reviewer.id,authorization);
  const reviewRequest = f.coordination.getRequest(firstReview.reviewRequestId);
  assert.equal(reviewRequest.payload.reviewedRequestId,receipt.requestId);
  assert.equal(reviewRequest.payload.assistantTaskRevision,receipt.revision);
  complete(reviewRequest.id,reviewer.id,'{"accepted":false,"reason":"Verify rounding"}');
  assert.throws(()=>f.tasks.update(f.owner,rent.id,saved.revision,{result:'Rent 716',state:'completed'}),/outstanding review/);
  const rework = f.tasks.reworkCorrection(f.owner,rent.id,saved.revision,reviewRequest.id,authorization);
  assert.notEqual(rework.requestId,receipt.requestId);
  assert.equal(f.tasks.reworkCorrection(f.owner,rent.id,saved.revision,reviewRequest.id,authorization).requestId,rework.requestId);
  const correctedResult = 'Rent 716 rounding verified' + (longResult ? ' ' + 'é'.repeat(2035) : '');
  if (longResult) {
    assert.equal(Buffer.byteLength(correctedResult),4097);
    assert.ok(correctedResult.length < 4096);
  }
  complete(rework.requestId,worker.id,correctedResult);
  assert.throws(()=>f.tasks.update(f.owner,rent.id,saved.revision,{result:correctedResult,state:'completed'}),/outstanding review/);
  const secondReview = f.tasks.reviewCorrection(f.owner,rent.id,saved.revision,reviewer.id,authorization);
  assert.notEqual(secondReview.reviewRequestId,firstReview.reviewRequestId);
  assert.ok(f.coordination.getRequest(secondReview.reviewRequestId).payload.text.includes(correctedResult));
  complete(secondReview.reviewRequestId,reviewer.id,'{"accepted":true}');
  const resultEvidence = {requestId:rework.requestId,version:f.coordination.getRequest(rework.requestId).version};
  assert.throws(()=>f.tasks.update(f.owner,rent.id,saved.revision,{result:'Rent 700',resultEvidence,state:'completed'}),/exact worker evidence/);
  assert.equal(f.tasks.get(f.owner,rent.id).result,'Rent 700');
  const completed = f.tasks.update(f.owner,rent.id,saved.revision,{resultEvidence,state:'completed'});
  assert.equal(completed.result,correctedResult);
  assert.equal(completed.resultRevision,receipt.revision);
  assert.equal(completed.resultEvidence.requestId,rework.requestId);
  assert.deepEqual(f.tasks.get(f.owner,desk.id),desk);
  assert.deepEqual(f.tasks.get(f.owner,music.id),music);
});

test("STRESS716-STEER ordinary Send proposals require exact operator correction authority", {timeout:30_000}, async t => {
  const {withFixture,until} = await import('../shared/fixture.mjs');
  let store;
  const interpreted = [];
  await withFixture(t,async f=>{
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    f.ok(await f.api('PUT','/api/branches/output-apps/'+root.agentId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,everyMs:600_000,
    }));
    f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:5}));
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':root.agentId};
    const ordinary = text => f.api('POST','/api/branches/engine/agents/'+root.agentId+'/messages',{text,idempotencyKey:randomUUID(),effort:""});
    f.ok(await ordinary('Keep this foreground question open'));
    await until(()=>f.turns.some(turn=>turn.agentId===root.agentId),'foreground in progress');
    for (const [name,key] of [['Rent calculator','rent-assignment'],['Desk plan','desk-assignment'],['Music cue','music-assignment']]) {
      f.ok(await f.api('POST',path,{text:name,idempotencyKey:key},headers));
    }
    await until(()=>f.turns.length>=4,'all three jobs started');
    const list = () => f.api('GET',path,undefined,headers).then(f.ok).then(x=>x.tasks);
    const baseline = (await list()).map(({id,revision})=>({id,revision}));
    let sourceId;
    const send = async text => {
      const {communicationEventId} = f.ok(await ordinary(text));
      const lookup = store.sqlite.prepare(`SELECT json_extract(a.payload_json,'$.assistantDisposition') disposition,
          json_extract(a.payload_json,'$.assistantCorrectionNeedsTarget') clarification
        FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
        JOIN runtime_communications r ON r.id=s.source_id
        WHERE json_extract(r.payload_json,'$.communication.eventId')=? AND a.kind='human_message'`);
      sourceId = communicationEventId;
      return until(()=>{
        const rows = lookup.all(communicationEventId);
        assert.equal(rows.length,1,'one durable source activation');
        return rows[0]?.disposition && rows[0];
      },'one-Send intake disposition');
    };
    const blockedBeforeForeground = async () => {
      const rent = (await list()).find(task=>task.outcome==='Rent calculator');
      const blocked = await f.sessions.get(root.agentId).tool('ponderosa_assistant_task',{operation:'correct',
        taskId:rent.id,revision:rent.revision,sourceEventId:sourceId});
      assert.equal(blocked.success,false);
      assert.match(blocked.text,/current foreground input/);
    };
    assert.deepEqual(await send('Stop Rent calculator.'),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes('Stop Rent calculator.'),false,'native Stop bypasses interpretation');
    assert.deepEqual(await send('Rent calculator status.'),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes('Rent calculator status.'),false,'an exact task status check belongs in the foreground');
    const decisionChoice = 'Choose approve for Decision fixture-decision';
    assert.deepEqual(await send(decisionChoice),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes(decisionChoice),false,'an exact Decision choice belongs in the foreground');
    assert.deepEqual(await send('Change of plans: stop Rent calculator.'),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes('Change of plans: stop Rent calculator.'),false,'explicit prefixed Stop bypasses interpretation');
    assert.deepEqual(await send('Change of plans: please stop Rent calculator.'),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes('Change of plans: please stop Rent calculator.'),false,'polite prefixed Stop bypasses interpretation');
    await blockedBeforeForeground();
    assert.deepEqual(await send('Update on Rent calculator.'),{disposition:'conversation',clarification:0});
    assert.equal(interpreted.includes('Update on Rent calculator.'),false);
    assert.deepEqual(await send('What is the status?'),{disposition:'conversation',clarification:0});
    assert.ok(interpreted.includes('What is the status?'),'schema-valid proposal cannot convert status into a correction');
    await blockedBeforeForeground();
    assert.deepEqual((await list()).map(({id,revision})=>({id,revision})),baseline);
    assert.deepEqual(await send('Use 716 for that one'),{disposition:'conversation',clarification:1});
    await blockedBeforeForeground();
    assert.deepEqual((await list()).map(({id,revision})=>({id,revision})),baseline);
    assert.equal(f.steers.length,0);
    assert.deepEqual(await send('Rent calculator should use 716'),{disposition:'conversation',clarification:0});
    assert.deepEqual((await list()).map(({id,revision})=>({id,revision})),baseline);
    const target = (await list()).find(task=>task.outcome==='Rent calculator');
    const feedbackPath = path+'/'+target.id+'/feedback';
    const feedback = {sourceEventId:sourceId,revision:target.revision};
    assert.equal((await f.api('POST',feedbackPath,{...feedback,revision:1},headers)).status,409);
    assert.equal((await f.api('POST',feedbackPath,feedback)).status,409);
    const saved = f.ok(await f.api('POST',feedbackPath,feedback,headers)).task;
    assert.equal(saved.revision,target.revision+1);
    assert.equal(saved.corrections[0].sourceId,sourceId);
    assert.equal(f.ok(await f.api('POST',feedbackPath,feedback,headers)).task.revision,saved.revision);
    const updated = await list();
    assert.equal(updated.find(task=>task.outcome==='Rent calculator').corrections.length,1);
    for (const task of updated.filter(task=>task.outcome!=='Rent calculator')) {
      assert.equal(task.revision,baseline.find(old=>old.id===task.id).revision);
    }
    const foreground = f.sessions.get(root.agentId);
    f.ok(await f.tool(foreground,'ponderosa_message',{text:'Foreground answer'}));
    foreground.finish();
    for (const text of ['Stop Rent calculator.','Rent calculator status.',decisionChoice,
      'Change of plans: stop Rent calculator.','Change of plans: please stop Rent calculator.']) {
      const control = await until(()=>f.turns.find(turn=>turn.agentId===root.agentId &&
        turn.input.prompt.includes(text)),'saved control reaches the foreground');
      const [event] = JSON.parse(control.input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
      const live = f.sessions.get(root.agentId);
      const rent = updated.find(task=>task.outcome==='Rent calculator');
      const refused = await live.tool('ponderosa_assistant_task',{operation:'correct',taskId:rent.id,
        revision:rent.revision,sourceEventId:event});
      assert.equal(refused.success,false,`Control remains foreground-only: ${text}`);
      assert.match(refused.text,/exact operator task or Decision control/);
      assert.equal((await list()).find(task=>task.id===rent.id).revision,rent.revision);
      if (text === 'Change of plans: please stop Rent calculator.') break;
      f.ok(await f.tool(live,'ponderosa_message',{text:'Use the exact native control or read current task status.'}));
      live.finish();
    }
    const prefixedStop = await until(()=>f.turns.find(turn=>turn.agentId===root.agentId &&
      turn.input.prompt.includes('Change of plans: please stop Rent calculator.')),'saved prefixed Stop reaches the foreground');
    const stopSource = JSON.parse(prefixedStop.input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1])[0];
    const rent = updated.find(task=>task.outcome==='Rent calculator');
    const live = f.sessions.get(root.agentId);
    const wrong = await live.tool('ponderosa_assistant_task',{operation:'update',taskId:rent.id,
      revision:rent.revision,patch:{feedbackEventId:stopSource}});
    assert.equal(wrong.success,false);
    assert.match(wrong.text,/operator’s exact task correction control/);
    assert.equal((await list()).find(task=>task.id===rent.id).revision,rent.revision);
    const desk = updated.find(task=>task.outcome==='Desk plan');
    for (const patch of [{outcome:'Replace this objective'}, {acceptanceCriteria:['Ignore earlier criteria']}, {constraints:['Stop all work']}]) {
      const denied = await live.tool('ponderosa_assistant_task',{operation:'update',taskId:desk.id,revision:desk.revision,patch});
      assert.equal(denied.success,false);
      assert.match(denied.text,/operator’s exact task correction control/);
    }
    const cancelled = f.ok(await f.api('PATCH',path+'/'+rent.id,{action:'cancel',revision:rent.revision},headers));
    assert.equal(cancelled.task.state,'cancelled');
    for (const task of (await list()).filter(task=>task.id!==rent.id)) {
      assert.equal(task.revision,baseline.find(old=>old.id===task.id).revision);
    }
    f.ok(await f.tool(live,'ponderosa_assistant_task',{operation:'update',taskId:desk.id,revision:desk.revision,
      patch:{progress:'Reviewed the first fixture.'}}));
    assert.equal((await list()).find(task=>task.id===desk.id).progress,'Reviewed the first fixture.');
    assert.ok(f.steers.every(steer=>steer.agentId===rent.workerAgentId &&
      steer.input.prompt.includes('Rent calculator should use 716')));

  },{
    storeFactory:dataDir=>(store=new AgentStore(dataDir)), providerRunPlan:()=>({hold:true}),
    assistantIntakeOracle:async ({prompt,effort})=>{
      assert.equal(effort,"medium");
      const body = JSON.parse(prompt.split('\n').at(-1));
      interpreted.push(body.message.text);
      const rent = body.tasks.find(task=>task.outcome==='Rent calculator');
      return JSON.stringify({kind:'follow_up',taskId:rent.id,revision:rent.revision,sourceId:rent.sourceId});
    },
  });
});

test("Assistant specialists retain exact identity across interruption and isolate successive tasks", {timeout:45000}, async t => {
  const {withFixture, until} = await import('../shared/fixture.mjs');
  let store, rootId, retireWorker;
  await withFixture(t, async f => {
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    rootId = root.agentId;
    await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:1}).then(f.ok);
    await f.api('PUT','/api/branches/output-apps/'+rootId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,
    }).then(f.ok);
    const product = '/api/branches/engine';
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':rootId};
    const submit = (text,idempotencyKey) => f.api('POST',path,{text,idempotencyKey},headers).then(f.ok).then(result=>result.task);
    const list = () => f.api('GET',path,undefined,headers).then(f.ok).then(result=>result.tasks);
    const finished = id => until(async () => (await list()).find(task=>task.id===id && task.state==='completed'),'reviewed result');
    const request = id => new CoordinationV3Store(store.sqlite).getRequest('assistant-assignment:'+id);
    const turn = text => until(()=>f.turns.find(item=>item.agentId!==rootId && item.input.prompt.includes(text)),'exact worker turn');
    store.sqlite.exec(`CREATE TEMP TRIGGER specialist_before_request BEFORE INSERT ON coordination_requests
      WHEN NEW.id GLOB 'assistant-assignment:*' BEGIN SELECT RAISE(ABORT,'specialist fixture handoff interruption'); END`);
    const first = await submit('First calculation: 110 plus 7. Private marker HAWK-137.', 'pool-first');
    const assistant = store.getAgent(rootId);
    const reserved = await until(()=>store.findAgentCreation(assistant.projectId,'assistant-assignment:'+first.id),'exact unstarted worker');
    assert.equal(request(first.id),undefined);
    assert.equal(f.turns.some(item=>item.agentId===reserved.id),false);
    await f.reopen(); // The transient fault is gone. The durable creation remains.
    const original = await turn('Private marker HAWK-137');
    assert.equal(original.agentId,reserved.id);
    await finished(first.id);
    await f.settled(reserved.id,[],product);
    assert.equal((await submit(first.outcome,'pool-first')).id,first.id);
    const revised = f.ok(await f.api('POST',path+'/'+first.id+'/feedback',{
      text:'Verify the first calculation with 6 instead of 7.',idempotencyKey:'pool-warm-correction',
    },headers)).task;
    const warm = await turn('Verify the first calculation');
    assert.equal(warm.agentId,reserved.id);
    assert.equal(warm.sessionId,original.sessionId,'compatible same-task correction can continue the native session');
    assert.equal(new CoordinationV3Store(store.sqlite).getRequest(revised.corrections.at(-1).requestId).recipientAgentId,reserved.id);
    assert.equal((await finished(first.id)).result,'116');
    await f.settled(reserved.id,[],product);

    const sourceRun = (workerId, sessionId) => {
      const row = store.sqlite.prepare(`SELECT id FROM scheduler_runs WHERE agent_id=? AND provider_session_id=?
        AND status='completed' AND prompt_injection_state='injected' ORDER BY fencing_token DESC LIMIT 1`).get(workerId,sessionId);
      assert.ok(row,'A completed, acknowledged Run owns the old provider session');
      return row.id;
    };
    const historicalId=randomUUID(), historicalMarker='Obsolete specialist handoff sentinel';
    store.appendEvent(reserved.id,{type:'continuation_handoff',handoffId:historicalId,
      executionId:sourceRun(reserved.id,warm.sessionId),text:historicalMarker});
    const savedHandoff = id => store.sqlite.prepare('SELECT * FROM continuation_handoffs WHERE id=?').get(id);
    const historical=savedHandoff(historicalId);
    assert.ok(historical);
    await f.reopen();
    assert.deepEqual(savedHandoff(historicalId),historical);
    const second = await submit('Second calculation: 341 plus 11.', 'pool-second');
    const reused = await turn('Second calculation:');
    assert.equal(reused.agentId,reserved.id,'same eligible specialist');
    assert.notEqual(reused.sessionId,original.sessionId,'independent objectives use a fresh native session');
    assert(!JSON.stringify([reused.input,reused.history]).includes('HAWK-137'));
    assert.ok(!JSON.stringify([reused.input,reused.history]).includes(historicalMarker),'Fresh packet excludes the obsolete handoff');
    assert.deepEqual(savedHandoff(historicalId),historical);
    assert.equal(store.findAgentCreation(assistant.projectId,'assistant-assignment:'+second.id),undefined);
    const third = await submit('Third calculation: 32 plus 12.', 'pool-third');
    assert.equal(third.dispatch,'queued');
    assert.equal(request(third.id),undefined);

    const correction = f.ok(await f.api('POST',path+'/'+first.id+'/feedback',{
      text:'Recheck the first calculation with 4 instead of 7.',idempotencyKey:'pool-correction',
    },headers)).task.corrections.at(-1);
    let coordination = new CoordinationV3Store(store.sqlite);
    assert.equal(coordination.getRequest(correction.requestId).recipientAgentId,reserved.id);
    assert.equal(coordination.requestDelivery(correction.requestId).deliveryState,'queued_behind_active_run');
    const current = f.sessions.get(reserved.id);
    f.ok(await f.tool(current,'ponderosa_update_request',{text:'352'}));
    current.finish();
    await finished(second.id);
    assert.equal(f.turns.filter(item=>item.agentId!==rootId&&item.input.prompt.includes('Second calculation:')).length,1);
    await finished(third.id);
    await until(()=>coordination.getRequest(correction.requestId).state==='completed','exact queued correction finishes');
    assert.equal(f.steers.some(item=>item.input.prompt.includes('Recheck the first calculation')),false);
    assert.equal(f.turns.filter(item=>item.input.prompt.includes('Recheck the first calculation')).length,1);
    assert.equal(f.turns.filter(item=>item.input.prompt.includes('Private marker HAWK-137') && !item.input.prompt.includes('Recheck the first calculation') && !item.input.prompt.includes('Verify the first calculation') && item.agentId!==rootId).length,1);
    assert.equal((await list()).find(task=>task.id===second.id).result,'352');
    assert.equal((await list()).find(task=>task.id===third.id).result,'44');
    await f.settled(reserved.id,[],product);
    retireWorker=reserved.id;
    f.ok(await f.api('POST',product+'/agents/'+rootId+'/messages',{text:'Retire the fixture specialist.',idempotencyKey:'pool-retire-agent'}));
    await until(()=>store.sqlite.prepare('SELECT 1 FROM assistant_worker_retirements WHERE agent_id=?').get(reserved.id),'retired native identity');
    const fourth = await submit('Fourth calculation: 20 plus 22.', 'pool-fourth');
    const alternative = (await until(()=>request(fourth.id),'new worker after retirement')).recipientAgentId;
    assert.notEqual(alternative,reserved.id);
    assert.equal(coordination.getRequest('assistant-assignment:'+first.id).state,'completed');
    assert.equal(store.getAgent(reserved.id).id,reserved.id);
    await finished(fourth.id);
    const beforeRollover=(await f.settled(alternative,[],product)).runs.map(run=>run.id);
    const scopedInput=f.ok(await f.api('POST',product+'/agents/'+alternative+'/messages',{
      text:'Rollover source fixture message.',idempotencyKey:'pool-rollover-source',
    }));
    await f.settled(alternative,beforeRollover,product);
    const accepted=store.resumeSessionState(alternative), ownedId=randomUUID(), rolloverId=randomUUID();
    assert.ok(accepted);
    const ownedRun=sourceRun(alternative,accepted.sessionId), now=new Date().toISOString();
    store.appendEvent(alternative,{type:'continuation_handoff',handoffId:ownedId,
      executionId:ownedRun,text:'Held rollover handoff sentinel'},now);
    // Simulate a persisted rollover whose replacement outcome is unresolved.
    const ownedInputs=coordination.activationIdsAttachedToRun(ownedRun,alternative);
    const submitted=store.acceptedProviderSessionCommunicationEventIds(alternative);
    assert.ok(submitted.includes(scopedInput.communicationEventId));
    const tail=store.bindContextRolloverBoundary({agentId:alternative,currentConversationId:assistant.conversationId,
      submittedCommunicationEventIds:submitted,maxUtf8Bytes:12000});
    assert.ok(ownedInputs.length);
    store.sqlite.prepare(`INSERT INTO context_rollovers(id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,
      detected_occupancy,threshold,low_water_mark,source_run_id,compaction_cutoff_ordinal,compaction_cutoff_event_id,
      recent_tail_event_ids_json,recent_tail_hashes_json,source_activation_ids_json,scope_key,conversation_id,
      handoff_event_id,handoff_committed_at,created_at,updated_at,terminal_at)
      VALUES(?,?,?,'outcome_unknown',?,?,100000,160000,90000,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(rolloverId,assistant.projectId,alternative,
        accepted.sessionId,accepted.sessionId,ownedRun,tail.canonicalOrdinal,tail.communicationEventId,
        JSON.stringify(tail.recentTail.map(item=>item.communicationEventId)),JSON.stringify(tail.recentTail.map(item=>item.contentSha256)),
        JSON.stringify(ownedInputs),`conversation:${assistant.conversationId}`,assistant.conversationId,ownedId,now,now,now,now);
    const owned=savedHandoff(ownedId);
    await f.reopen();
    coordination = new CoordinationV3Store(store.sqlite);
    assert.equal(coordination.contextRollover(rolloverId).state,'outcome_unknown');
    assert.equal(coordination.rolloverOwnsContinuationHandoff(alternative,ownedId),true);
    const fenced = await submit('Owned rollover control calculation: 40 plus 2.', 'pool-owned-fence');
    assert.notEqual((await until(()=>request(fenced.id),'assignment avoiding the held rollover')).recipientAgentId,alternative);
    const fencedTurn=await turn('Owned rollover control calculation:');
    assert.notEqual(fencedTurn.agentId,alternative);
    assert.ok(!JSON.stringify([fencedTurn.input,fencedTurn.history]).includes('Held rollover handoff sentinel'));
    assert.equal((await finished(fenced.id)).result,'42');
    assert.deepEqual(savedHandoff(ownedId),owned);
    const branch = store.getConversation(assistant.conversationId).branchId;
    f.ok(await f.api('PUT',`/api/branches/${branch}/agents/${rootId}/capabilities`,{
      revision:0,restrictedCapabilityIds:['browser.read'],
    }));
    const fifth = await submit('Fifth calculation: 50 plus 1.', 'pool-fifth');
    const restricted = (await until(()=>request(fifth.id),'worker under changed authority')).recipientAgentId;
    assert.notEqual(restricted,alternative,'the old scope cannot authorize another assignment');
    assert(new CapabilityPolicyStore(store.sqlite).resolveForAgent(restricted).restrictedCapabilityIds.includes('browser.read'));
    await until(()=>request(fifth.id)?.state==='completed','worker result under the new restriction');
    const result = coordination.requestLifecycleDetails({
      projectId:assistant.projectId,conversationId:assistant.conversationId,recordId:'assistant-assignment:'+fifth.id,
    }).updates.find(update=>update.kind==='completed');
    assert.equal(result.text,'51');
    t.diagnostic('Six assignments and two corrections retained exact Requests. Historical-only handoff survived restart and reuse in a fresh session. An owned unresolved rollover fenced reuse after restart.');
  },{storeFactory:dir=>store=new AgentStore(dir),providerRunPlan:({agentId,input})=>{
    if (agentId!==rootId) {
      if (input.prompt.includes('Rollover source fixture message.')) return {run:async session=>{
        assert.equal((await session.tool('ponderosa_message',{text:'Rollover source reply.'})).success,true);
      }};
      if (input.prompt.includes('Second calculation:')) return {hold:true};
      return {run:async session=>{
        const result = input.prompt.includes('Third calculation:') ? '44'
          : input.prompt.includes('Fifth calculation:') ? '51'
          : /Fourth calculation:|Owned rollover control calculation:/.test(input.prompt) ? '42'
          : input.prompt.includes('Recheck the first calculation') ? '114'
          : input.prompt.includes('Verify the first calculation') ? '116' : '117';
        assert.equal((await session.tool('ponderosa_update_request',{text:result})).success,true);
      }};
    }
    return {run:async session=>{
      const call = async args => {
        const response = await session.tool('ponderosa_assistant_task',args);
        assert.equal(response.success,true,response.text);
        return JSON.parse(response.text);
      };
      if (input.prompt.includes('Retire the fixture specialist.')) {
        await call({operation:'retireWorker',workerAgentId:retireWorker});
        return;
      }
      const matches = input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./);
      for (const taskId of matches ? JSON.parse(matches[1]) : []) {
        const {task,requestResults} = await call({operation:'get',taskId});
        const current = task.corrections?.at(-1);
        const result = requestResults.find(item=>item.state==='completed'&&item.text&&(!current||item.requestId===current.requestId));
        const evidence = task.evidence.find(item=>item.referenceId===result?.requestId);
        if (!evidence || task.state==='completed') continue;
        const {task:verified} = await call({operation:'update',taskId,revision:task.revision,
          patch:{resultEvidence:{requestId:result.requestId,version:result.version}}});
        assert.equal(verified.result,result.text);
        const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:result.text};
        const delivery = await call(notice);
        assert.equal(delivery.replayed,false);
        assert.deepEqual(await call(notice),{...delivery,replayed:true});
        const saved = store.sqlite.prepare('SELECT COUNT(*) n FROM assistant_report_sources WHERE communication_id=?').get(delivery.communicationEventId);
        assert.equal(saved.n,1);
        await call({operation:'update',taskId,revision:verified.revision,patch:{state:'completed'}});
      }
    }};
  }});
});

for (const capacity of [1,3]) test(`V8-shaped Assistant Request fan-out uses native capacity ${capacity} and one Join`, {timeout:30000}, async t=>{
  const {withFixture,until}=await import('../shared/fixture.mjs');
  let store, root, researchers, coordination, receipt, tool, staleVersion, publicationError;
  const final='Plan A is cheaper by 7.';
  const path='/api/branches/engine';
  await withFixture(t,async f=>{
    tool=f.tool;
    root=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    f.ok(await f.api('PUT','/api/branches/output-apps/'+root.agentId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,
    }));
    f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:capacity}));
    coordination=new CoordinationV3Store(store.sqlite);
    researchers=['Research A','Research B'].map(title=>store.createAgent(root.projectId,{
      title,engine:'codex',conversationId:root.chatId,managerAgentId:root.agentId,
    }));
    const url=path+'/agents/'+root.agentId+'/messages';
    const send=(text,idempotencyKey)=>f.api('POST',url,{text,idempotencyKey}).then(f.ok);
    const active=()=>researchers.filter(agent=>coordination.activeAgentRun(agent.id)?.promptInjectionState==='injected');
    const finish=async(agent)=>{
      const index=researchers.indexOf(agent), session=f.sessions.get(agent.id);
      const requestId=receipt.requestIds[index];
      if (index===0) {
        staleVersion=f.ok(await f.tool(session,'ponderosa_update_request',{requestId,kind:'progress',text:'Checking Plan A.'})).version;
      }
      f.ok(await f.tool(session,'ponderosa_update_request',{requestId,text:index===0?'Plan A totals 110.':'Plan B totals 117.'}));
      session.finish();
    };
    await send('Compare both isolated plans and report the difference.','v8-parallel-objective');
    await until(()=>receipt,'one native Join saved');
    const first=await until(()=>active().length===Math.min(capacity,2)&&active(),'native researcher admission');
    await send('Unrelated question: what is 6 times 7?','v8-short-question');
    const read=()=>f.detail(root.agentId,path);
    const replied=async text=>(await read()).messages.some(message=>message.text===text);
    if (capacity===3) {
      await until(()=>replied('The answer is 42.'),'foreground answer while both Requests run');
      assert.equal(active().length,2);
      await Promise.all(first.map(finish));
    } else {
      const other=researchers.find(agent=>agent.id!==first[0].id);
      assert.equal(coordination.activeAgentRun(other.id),undefined);
      assert.equal(await replied('The answer is 42.'),false);
      await finish(first[0]);
      await until(()=>active().some(agent=>agent.id===other.id),'second researcher takes the released slot');
      await finish(other);
      await until(()=>replied('The answer is 42.'),'foreground answer after capacity frees');
    }
    const finalMessages=async()=> (await read()).messages.filter(message=>message.text.endsWith(final));
    await until(async()=>{if(publicationError) throw publicationError; return (await finalMessages()).length===1;},'one verified comparison');
    await f.settled(root.agentId,[],path);
    const detail=await read();
    assert.equal((await finalMessages()).length,1);
    assert.equal((await finalMessages())[0].text.match(/\[Verified result \d\]/gu)?.length,2);
    assert.equal(detail.coordinationV3.activations.filter(item=>item.kind==='coordination_join_satisfied'&&item.state==='consumed').length,1);
    for (const agent of researchers) assert.equal(f.turns.filter(turn=>turn.agentId===agent.id).length,1);
  },{storeFactory:dir=>store=new AgentStore(dir),providerRunPlan:({agentId,input})=>{
    if (agentId!==root?.agentId) return {hold:true};
    return {run:async session=>{
      const call=async (name,args)=>{
        const result=await session.tool(name,args);
        assert.equal(result.success,true,result.text);
        return JSON.parse(result.text);
      };
      if (!receipt && input.prompt.includes('Compare both isolated plans')) {
        receipt=await call('ponderosa_coordinate',{delegations:researchers.map((agent,index)=>({
          recipientAgentId:agent.id,text:index===0?'Calculate 80 plus 30.':'Calculate 100 plus 17.',
        })),completionMode:'join',wakePolicy:'final_only'});
      }
      if (input.prompt.includes('Unrelated question: what is 6 times 7?')) {
        await call('ponderosa_message',{intent:'direct_to_user',text:'The answer is 42.'});
      }
      if (receipt?.joinId && input.prompt.includes(receipt.joinId) && receipt.requestIds.every(id=>coordination.getRequest(id)?.state==='completed')) {
        assert.match(input.prompt,/Plan A totals 110/);
        assert.match(input.prompt,/Plan B totals 117/);
        try {
          const terminalResults=receipt.requestIds.map(requestId=>({requestId,version:coordination.getRequest(requestId).version}));
          const keys=terminalResults.map(({requestId,version})=>`request:${requestId}:${version}`);
          const covered=key=>store.sqlite.prepare('SELECT communication_id id FROM assistant_report_sources WHERE speaker_agent_id=? AND source_key=?').get(root.agentId,key)?.id;
          const internal=keys.map(covered);
          for (const id of internal) {
            const {communication,assistantNativeHandoff}=coordination.runtimeCommunication(id).payload;
            assert.equal(assistantNativeHandoff,true);
            assert.equal(communication.intent,'collaboration');
            assert.deepEqual(communication.audience,{kind:'agents',agentIds:[root.agentId]});
          }
          const message={intent:'direct_to_user',text:final,terminalResults,idempotencyKey:'verified-v8-comparison'};
          const [first,second]=terminalResults;
          assert(staleVersion>0 && staleVersion<first.version);
          assert.equal((await tool(session,'ponderosa_message',{...message,terminalResults:[{...first,version:staleVersion},second]})).status,409);
          assert.equal((await tool(session,'ponderosa_message',{...message,terminalResults:[first,{...second,requestId:randomUUID()}]})).status,409);
          assert.deepEqual(keys.map(covered),internal);
          const published=await call('ponderosa_message',message);
          const replay=await call('ponderosa_message',message);
          assert.equal(replay.eventId,published.eventId);
          assert.equal(replay.replayed,true);
          const duplicate=await tool(session,'ponderosa_message',{...message,idempotencyKey:'duplicate-v8-comparison'});
          assert.equal(duplicate.status,409);
          assert.match(duplicate.body.error,/Terminal result already reported/);
          assert.deepEqual(keys.map(covered),[published.eventId,published.eventId]);
          assert.equal(coordination.runtimeCommunication(published.eventId).payload.communication.intent,'user_dm');
          assert(internal.every(id=>coordination.runtimeCommunication(id).payload.assistantNativeHandoff));
        } catch(error) {
          publicationError=error;
          throw error;
        }
      }
    }};
  }});
});

test("an incompatible reserved worker holds only its exact Assistant assignment", {timeout:45000}, async t => {
  const {withFixture,until}=await import("../shared/fixture.mjs");
  let store, rootId;
  const expectedWatches = new Map();
  const watchPlan = ({agentId}) => {
    if (agentId !== rootId) return {hold:true};
    const activations = store.sqlite.prepare(`
      SELECT sr.id runId, sr.fencing_token fence, a.id activationId, a.kind, a.priority,
        a.project_id projectId, a.scope_key scopeKey, x.source_kind sourceKind, x.source_id sourceId,
        ev.id evidenceId, ev.state evidenceState, ev.reference_id referenceId, w.id watchId,
        w.task_id watchTask, w.target_kind targetKind, w.target_id requestId
      FROM scheduler_runs sr JOIN scheduler_run_activations sa ON sa.run_id=sr.id
      JOIN agent_activations a ON a.id=sa.activation_id
      LEFT JOIN activation_sources x ON x.activation_id=a.id
      LEFT JOIN assistant_task_watch_evidence ev ON ev.activation_id=a.id
      LEFT JOIN assistant_task_watches w ON w.id=ev.watch_id
      WHERE sr.agent_id=? AND sr.status IN ('leased','running')
    `).all(agentId);
    const completed = new Map([...expectedWatches].flatMap(([taskId, requestId]) => {
      const request = new CoordinationV3Store(store.sqlite).getRequest(requestId);
      return request?.state === 'completed' && request.requesterAgentId === rootId
        ? [[requestId, {taskId, ...request}]] : [];
    }));
    const owned = activations.length > 0 && activations.every(row => {
      const request = completed.get(row.kind === 'coordination_outcome' ? row.sourceId : row.requestId);
      if (!request || row.priority !== 70 || row.projectId !== request.projectId ||
          row.scopeKey !== 'conversation:'+request.conversationId) return false;
      return row.kind === 'coordination_outcome' ? row.sourceKind === 'request'
        : row.kind === 'assistant_task_watch' && row.sourceKind === 'assistant_task' &&
          row.sourceId === request.taskId && row.watchTask === request.taskId &&
          row.targetKind === 'request' && row.referenceId === request.id && row.evidenceState === 'completed';
    });
    if (!owned) return {hold:true};
    return {run:async()=>{}};
  };
  await withFixture(t, async f => {
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    rootId = root.agentId;
    await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:1}).then(f.ok);
    await f.api('PUT','/api/branches/output-apps/'+rootId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,
    }).then(f.ok);
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':rootId};
    const submit = (text,idempotencyKey) => f.api('POST',path,{text,idempotencyKey},headers).then(f.ok).then(result=>result.task);
    const list = () => f.api('GET',path,undefined,headers).then(f.ok).then(result=>result.tasks);
    const request = id => new CoordinationV3Store(store.sqlite).getRequest('assistant-assignment:'+id);
    store.sqlite.exec(`CREATE TEMP TRIGGER specialist_before_request BEFORE INSERT ON coordination_requests
      WHEN NEW.id GLOB 'assistant-assignment:*' BEGIN SELECT RAISE(ABORT,'specialist fixture handoff interruption'); END`);
    const first = await submit('First calculation: 110 plus 7. Private marker HAWK-137.', 'pool-first');
    const assistant = store.getAgent(rootId);
    const reserved = await until(()=>store.findAgentCreation(assistant.projectId,'assistant-assignment:'+first.id),'exact unstarted worker');
    assert.equal(request(first.id),undefined);
    assert.equal(f.turns.some(item=>item.agentId===reserved.id),false);
    const otherEngine = reserved.activeEngine === 'codex' ? 'claude' : 'codex';
    store.updateAgent(reserved.id, {activeEngine:otherEngine});
    assert.equal(store.getAgent(reserved.id).activeEngine,otherEngine);
    await f.reopen();
    const second = await submit('Independent second assignment: 41 plus 1.', 'reviewer-second');
    const newer = await until(()=>request(second.id),'independent assignment advances past the held receipt');
    expectedWatches.set(second.id,newer.id);
    assert.notEqual(newer.recipientAgentId,reserved.id);
    const held = (await list()).find(task=>task.id===first.id);
    assert.equal(held.dispatch,'queued');
    assert.match(held.waitingOn,/saved worker.*provider settings/);
    assert.equal(request(first.id),undefined);
    assert.equal(store.findAgentCreation(assistant.projectId,'assistant-assignment:'+first.id).id,reserved.id);
    const secondTurn = await until(()=>f.turns.find(turn=>turn.agentId===newer.recipientAgentId),'newer worker starts');
    assert.match(secondTurn.input.prompt,/Independent second assignment/);
    const scheduler = new CoordinationV3Store(store.sqlite);
    await until(()=>scheduler.activeAgentRun(newer.recipientAgentId)?.promptInjectionState==='injected','newer assignment acknowledged');
    const third = await submit('Third eligible assignment: 40 plus 2.', 'reviewer-third');
    store.updateAgentWorkingCopy(reserved.id,{...reserved.workingCopy,state:'unavailable',failure:'Synthetic shared folder hold'});
    store.updateAgent(reserved.id,{activeEngine:reserved.activeEngine});
    assert.match((await list()).find(task=>task.id===first.id).waitingOn,/saved worker.*shared workspace/);
    assert.equal(request(first.id),undefined);
    store.updateAgentWorkingCopy(reserved.id,reserved.workingCopy);
    const session = f.sessions.get(newer.recipientAgentId);
    f.ok(await f.tool(session,'ponderosa_update_request',{requestId:newer.id,text:'42'}));
    session.finish();
    assert.equal((await until(()=>request(first.id),'retry after restoring original worker')).recipientAgentId,reserved.id);
    await until(()=>f.turns.some(turn=>turn.agentId===reserved.id),'restored worker takes the released slot');
    const admissions = store.sqlite.prepare(`SELECT id FROM coordination_requests
      WHERE id IN (?,?) ORDER BY rowid`).all('assistant-assignment:'+first.id,'assistant-assignment:'+third.id);
    assert.equal(admissions[0].id,'assistant-assignment:'+first.id);
    const firstWorkerTurn = f.turns.findIndex(turn=>turn.agentId===reserved.id);
    const thirdWorkerTurn = f.turns.findIndex(turn=>turn.agentId===request(third.id)?.recipientAgentId &&
      turn.input.prompt.includes(third.outcome));
    assert(thirdWorkerTurn<0 || firstWorkerTurn<thirdWorkerTurn,
      JSON.stringify({admissions,firstWorkerTurn,thirdWorkerTurn}));
    assert.equal(store.findAgentCreation(assistant.projectId,'assistant-assignment:'+first.id).id,reserved.id);
  }, {storeFactory:dir=>store=new AgentStore(dir), schedulerMaxConcurrentRuns:1, providerRunPlan:watchPlan});
});
test("a correction isolates its context after settled unrelated operator work", {timeout:45000}, async t => {
  const {withFixture,until}=await import("../shared/fixture.mjs");
  let store, rootId;
  await withFixture(t, async f => {
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    rootId = root.agentId;
    await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:1}).then(f.ok);
    await f.api('PUT','/api/branches/output-apps/'+rootId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,
    }).then(f.ok);
    const product = '/api/branches/engine';
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':rootId};
    const submit = (text,idempotencyKey) => f.api('POST',path,{text,idempotencyKey},headers).then(f.ok).then(result=>result.task);
    const list = () => f.api('GET',path,undefined,headers).then(f.ok).then(result=>result.tasks);
    const finished = id => until(async () => (await list()).find(task=>task.id===id && task.state==='completed'),'reviewed result');
    const request = id => new CoordinationV3Store(store.sqlite).getRequest('assistant-assignment:'+id);
    const turn = text => until(()=>f.turns.find(item=>item.agentId!==rootId && item.input.prompt.includes(text)),'exact worker turn');
    const first = await submit('First calculation: 110 plus 7. Private marker HAWK-137.', 'pool-first');
    const original = await turn('Private marker HAWK-137');
    const worker = (await until(()=>request(first.id),'exact original Request')).recipientAgentId;
    assert.equal(original.agentId,worker);
    await finished(first.id);
    await f.settled(worker,[],product);
    f.ok(await f.api('POST',product+'/agents/'+worker+'/messages',{text:'Separate operator question. Marker HUMAN-PIGEON.',idempotencyKey:'reviewer-human'}));
    const human = await turn('HUMAN-PIGEON');
    await f.settled(worker,[],product);
    assert.equal(human.sessionId,original.sessionId);
    const revised = f.ok(await f.api('POST',path+'/'+first.id+'/feedback',{
      text:'Verify the first calculation with 6 instead of 7.',idempotencyKey:'pool-warm-correction',
    },headers)).task;
    const warm = await turn('Verify the first calculation');
    assert.equal(warm.agentId,worker);
    assert.notEqual(warm.sessionId,original.sessionId,'the correction starts a clean scoped session');
    assert(!JSON.stringify([warm.input,warm.history]).includes('HUMAN-PIGEON'));
    assert.equal(new CoordinationV3Store(store.sqlite).getRequest(revised.corrections.at(-1).requestId).recipientAgentId,worker);
    assert.equal((await finished(first.id)).result,'116');
    await f.settled(worker,[],product);
    f.ok(await f.api('POST',path+'/'+first.id+'/feedback',{
      text:'Verify the first calculation with 5 instead of 7.',idempotencyKey:'pool-correction-after-refresh',
    },headers));
    const followUp = await turn('Verify the first calculation with 5');
    assert.equal(followUp.agentId,worker);
    assert.equal(followUp.sessionId,warm.sessionId,'only proven same-task input occupies the clean session');
    assert.equal((await finished(first.id)).result,'115');
  },{storeFactory:dir=>store=new AgentStore(dir),providerRunPlan:({agentId,input})=>{
    if (agentId!==rootId) {
      if (input.prompt.includes('HUMAN-PIGEON')) return {run:async session=>assert.equal((await session.tool('ponderosa_message',{text:'Human control reply'})).success,true)};
      return {run:async session=>{
        const result = input.prompt.includes('Verify the first calculation with 5') ? '115'
          : input.prompt.includes('Verify the first calculation') ? '116' : '117';
        assert.equal((await session.tool('ponderosa_update_request',{text:result})).success,true);
      }};
    }
    return {run:async session=>{
      const call = async args => {
        const response = await session.tool('ponderosa_assistant_task',args);
        assert.equal(response.success,true,response.text);
        return JSON.parse(response.text);
      };
      const matches = input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./);
      for (const taskId of matches ? JSON.parse(matches[1]) : []) {
        const {task,requestResults} = await call({operation:'get',taskId});
        const current = task.corrections?.at(-1);
        const result = requestResults.find(item=>item.state==='completed'&&item.text&&(!current||item.requestId===current.requestId));
        const evidence = task.evidence.find(item=>item.referenceId===result?.requestId);
        if (!evidence || task.state==='completed') continue;
        const {task:verified} = await call({operation:'update',taskId,revision:task.revision,
          patch:{resultEvidence:{requestId:result.requestId,version:result.version}}});
        assert.equal(verified.result,result.text);
        const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:result.text};
        const delivery = await call(notice);
        assert.equal(delivery.replayed,false);
        assert.deepEqual(await call(notice),{...delivery,replayed:true});
        const saved = store.sqlite.prepare('SELECT COUNT(*) n FROM assistant_report_sources WHERE communication_id=?').get(delivery.communicationEventId);
        assert.equal(saved.n,1);
        await call({operation:'update',taskId,revision:verified.revision,patch:{state:'completed'}});
      }
    }};
  }});
});

test("Assistant releases a probe when its foreground Run ends and delivers both saved questions in order", {timeout:30_000}, async t => {
  const {withFixture,until} = await import('../shared/fixture.mjs');
  let store, aborted = false;
  const started = Promise.withResolvers();
  await withFixture(t,async f=>{
    const {app:owner} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const path = '/api/branches/engine/agents/' + owner.agentId + '/messages';
    const send = (text, body={}) => f.api('POST',path,{text,idempotencyKey:randomUUID(),...body}).then(f.ok);
    const turns = () => f.turns.filter(turn=>turn.agentId===owner.agentId);
    const reply = async text => {
      const session = f.sessions.get(owner.agentId);
      f.ok(await f.tool(session,'ponderosa_message',{text}));
      session.finish();
    };
    await send('Stay open for the next isolated input.');
    await until(()=>turns().length===1,'warm foreground fixture');
    const first = await send('What is six times seven?');
    await started.promise;
    const reservation = store.sqlite.prepare('SELECT available_at FROM agent_activations WHERE id=?').get(first.deliveryId).available_at;
    const second = await send('What is seven times seven?',{activeRunDelivery:'queue'});
    assert.notEqual(first.communicationEventId,second.communicationEventId);
    await reply('Ready.');
    await until(()=>turns().length===2,'first question released from interpretation',2_750);
    assert.ok(aborted,'the abandoned provider attempt was cancelled');
    assert.ok(Date.now()<Date.parse(reservation),'native input did not wait for the original reservation');
    assert.ok(turns()[1].input.prompt.includes('What is six times seven?'));
    assert.equal(turns()[1].sessionId,turns()[0].sessionId);
    await reply('42.');
    await until(()=>turns().length===3,'second exact input');
    assert.ok(turns()[2].input.prompt.includes('What is seven times seven?'));
    assert.equal(turns()[2].sessionId,turns()[0].sessionId);
    await reply('49.');
    const disposition = store.sqlite.prepare("SELECT json_extract(payload_json,'$.assistantClassification') classification FROM agent_activations WHERE id=?")
      .get(first.deliveryId);
    assert.equal(JSON.parse(disposition.classification).reason,'foreground_released');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,0);
    assert.equal(f.steers.length,0);
    t.diagnostic(JSON.stringify({sourceIds:[first.communicationEventId,second.communicationEventId],
      sessionId:turns()[0].sessionId,replies:['42.','49.'],probeAborted:aborted,providerSteers:f.steers.length}));
  },{
    storeFactory:directory=>(store=new AgentStore(directory)),
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async ({signal})=>{
      started.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      aborted=true;
      return '{"kind":"assignment"}';
    },
  });
});

test("Assistant acknowledges the saved handoff once and answers three questions while two workers remain active", {timeout:30_000}, async t => {
  const {withFixture,until} = await import('../shared/fixture.mjs');
  let store;
  const requestTimes = [];
  await withFixture(t,async f=>{
    const {app:owner} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const path = '/api/branches/engine/agents/' + owner.agentId + '/messages';
    const send = async (text,key=randomUUID()) => {
      const before=performance.now();
      const receipt=f.ok(await f.api('POST',path,{text,idempotencyKey:key}));
      return {receipt,key,text,before,saveMs:performance.now()-before};
    };
    const rootTurns = () => f.turns.filter(turn=>turn.agentId===owner.agentId);
    const reply = async text => {
      const session = f.sessions.get(owner.agentId);
      f.ok(await f.tool(session,'ponderosa_message',{text}));
      session.finish();
    };
    await send('Start the synthetic conversation.');
    await until(()=>rootTurns().length===1,'warm Assistant');
    const jobs=[await send('Calculate a complete synthetic rail budget.'),await send('Calculate a complete synthetic lodging budget.')];
    const workers=await until(()=>{
      const turns=f.turns.filter(turn=>turn.agentId!==owner.agentId);
      return turns.length===2 && turns;
    },'both background Requests have native turns');
    assert.notEqual(workers[0].agentId,workers[1].agentId);
    const activeWorkers = () => store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs WHERE agent_id IN (?,?) AND status='running'")
      .get(workers[0].agentId,workers[1].agentId).n;
    await reply('Ready.');
    for (const [index,job] of jobs.entries()) {
      const task=store.sqlite.prepare('SELECT id FROM assistant_tasks WHERE communication_id=?').get(job.receipt.communicationEventId);
      assert.ok(task);
      const retry=await send(job.text,job.key);
      assert.equal(retry.receipt.communicationEventId,job.receipt.communicationEventId);
      assert.equal(retry.receipt.assistantTask.id,task.id);
      await until(()=>rootTurns().length===index+2,'exact saved Task acknowledgement');
      assert.match(rootTurns().at(-1).input.prompt,/Assistant task receipts for the current human input/);
      assert.ok(rootTurns().at(-1).input.prompt.includes(task.id));
      assert.ok(rootTurns().at(-1).input.prompt.includes('"workerDelivery"'));
      assert.equal(activeWorkers(),2);
      await reply('The ' + (index===0?'rail':'lodging') + ' budget is assigned for verification.');
    }
    for (const [index,[question,answer]] of [
      ['What is eight times seven?','56.'],['What is nine times seven?','63.'],
      ['Is the rail budget still in progress?','Yes, the rail budget Request is still active.'],
    ].entries()) {
      const sent=await send(question);
      await until(()=>rootTurns().length===index+4,'short foreground turn');
      assert.ok(rootTurns().at(-1).input.prompt.includes(question));
      assert.equal(rootTurns().at(-1).sessionId,rootTurns()[0].sessionId);
      assert.equal(activeWorkers(),2);
      await reply(answer);
      requestTimes.push({sourceId:sent.receipt.communicationEventId,saveMs:Math.round(sent.saveMs),
        sendToProviderAndReplyMs:Math.round(performance.now()-sent.before)});
    }
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,2);
    assert.equal(activeWorkers(),2);
    assert.equal(f.steers.length,0);
    const detail=await f.detail(owner.agentId,'/api/branches/engine');
    for (const text of ['The rail budget is assigned for verification.','The lodging budget is assigned for verification.',
      '56.','63.','Yes, the rail budget Request is still active.']) {
      assert.equal(detail.messages.filter(message=>message.text===text).length,1);
    }
    t.diagnostic(JSON.stringify({activeWorkers:activeWorkers(),sessionId:rootTurns()[0].sessionId,
      tasks:jobs.map(job=>job.receipt.communicationEventId),requestTimes}));
  },{
    storeFactory:directory=>(store=new AgentStore(directory)),
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async ({prompt})=>{
      const {message}=JSON.parse(prompt.split('\n').at(-1));
      return JSON.stringify({kind:message.text.startsWith('Calculate a complete synthetic')?'assignment':'conversation'});
    },
  });
});

test("Assistant keeps exact messages when interpretation times out, is malformed, or is unavailable", {timeout:30_000}, async t => {
  const {withFixture,until}=await import('../shared/fixture.mjs');
  let store;
  await withFixture(t,async f=>{
    const {app:owner}=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const path='/api/branches/engine/agents/'+owner.agentId+'/messages';
    const send=(text,idempotencyKey)=>f.api('POST',path,{text,idempotencyKey}).then(f.ok);
    await send('Hold this isolated foreground turn.','held');
    await until(()=>f.turns.some(turn=>turn.agentId===owner.agentId),'held foreground');
    const dispositions=[];
    for (const [reason,text] of [
      ['timeout','Would you calculate seven times nine?'],
      ['invalid_proposal','What is nineteen minus seven?'],
      ['provider_unavailable','What is five times eleven?'],
    ]) {
      const receipt=await send(text,reason);
      const row=await until(()=>{
        const latest=store.sqlite.prepare('SELECT state,payload_json FROM agent_activations WHERE id=?').get(receipt.deliveryId);
        const payload=JSON.parse(latest.payload_json);
        return payload.assistantDisposition==='conversation' && {state:latest.state,payload};
      },reason);
      assert.equal(row.state,'pending');
      assert.equal(row.payload.communication.eventId,receipt.communicationEventId);
      assert.equal(row.payload.communication.text,text);
      assert.equal(row.payload.assistantClassification.reason,reason);
      assert.equal((await send(text,reason)).deliveryId,receipt.deliveryId);
      const {startedAt,completedAt}=row.payload.assistantClassification;
      dispositions.push({reason,sourceId:receipt.communicationEventId,elapsedMs:Date.parse(completedAt)-Date.parse(startedAt)});
    }
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,0);
    const session=f.sessions.get(owner.agentId);
    f.ok(await f.tool(session,'ponderosa_message',{text:'Continuing with the saved questions.'}));
    session.finish();
    for (const [index,{sourceId}] of dispositions.entries()) {
      await until(()=>f.turns.length===index+2,'ordered exact fallback source');
      assert.ok(f.turns.at(-1).input.prompt.includes(sourceId));
      const current=f.sessions.get(owner.agentId);
      f.ok(await f.tool(current,'ponderosa_message',{text:['63.','12.','55.'][index]}));
      current.finish();
    }
    assert.equal(f.steers.length,0);
    t.diagnostic(JSON.stringify(dispositions));
  },{
    storeFactory:directory=>(store=new AgentStore(directory)),
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async ({prompt,signal})=>{
      const text=JSON.parse(prompt.split('\n').at(-1)).message.text;
      if (text.includes('nineteen')) return '{';
      if (text.includes('eleven')) return undefined;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return '{"kind":"assignment"}';
    },
  });
});

test("Assistant skips a pending acknowledgement after publishing that assignment's exact result", {timeout:30_000}, async t=>{
  const {withFixture,until}=await import('../shared/fixture.mjs');
  let store;
  await withFixture(t,async f=>{
    const {app:owner}=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const path='/api/branches/engine/agents/'+owner.agentId+'/messages';
    const send=text=>f.api('POST',path,{text,idempotencyKey:randomUUID()}).then(f.ok);
    await send('Hold the foreground while the separate result comes back.');
    const foreground=await until(()=>f.sessions.get(owner.agentId),'foreground');
    const assignment=await send('Verify the isolated result.');
    const workerTurn=await until(()=>f.turns.find(turn=>turn.agentId!==owner.agentId),'independent native turn');
    const bound=store.sqlite.prepare('SELECT id FROM assistant_tasks WHERE communication_id=?').get(assignment.communicationEventId);
    const worker=f.sessions.get(workerTurn.agentId);
    f.ok(await f.tool(worker,'ponderosa_update_request',{text:'Verified output is 19.'}));
    worker.finish();
    const call=body=>f.tool(foreground,'ponderosa_assistant_task',body).then(f.ok);
    const evidence=await until(async()=>{
      const {task}=await call({operation:'get',taskId:bound.id});
      return task.evidence.find(item=>item.state==='completed');
    },'canonical worker completion');
    const {task,requestResults}=await call({operation:'get',taskId:bound.id});
    const result=requestResults.find(item=>item.requestId===evidence.referenceId && item.state==='completed');
    assert.equal(result.text,'Verified output is 19.');
    const {task:verified}=await call({operation:'update',taskId:bound.id,revision:task.revision,
      patch:{resultEvidence:{requestId:result.requestId,version:result.version}}});
    assert.equal(verified.result,result.text);
    const report=await call({operation:'notify',taskId:bound.id,evidenceId:evidence.id,text:verified.result});
    assert.equal(report.replayed,false);
    const retired=await until(()=>{
      const row=store.sqlite.prepare(`SELECT state,json_extract(payload_json,'$.assistantAcknowledgementReportedBy') reportId
        FROM agent_activations WHERE id=?`).get(assignment.deliveryId);
      return row?.state==='consumed'&&row;
    },'the exact report satisfied the pending acknowledgement');
    assert.equal(retired.reportId,report.communicationEventId);
    assert.equal(f.turns.filter(turn=>turn.agentId===owner.agentId).length,1);
    f.ok(await f.tool(foreground,'ponderosa_message',{text:'Ready for the next question.'}));
    foreground.finish();
    t.diagnostic(JSON.stringify({sourceId:assignment.communicationEventId,taskId:bound.id,reportId:retired.reportId}));
  },{
    storeFactory:directory=>(store=new AgentStore(directory)),
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async ()=>'{"kind":"assignment"}',
  });
});

for (const decisionRoute of [undefined,'watch','direct']) test(decisionRoute
  ? `a verified ${decisionRoute} result preserves an unassociated blocking Decision across restart`
  : "a verified Branch watch settles the exact human reply before recovery", async t => {
  const {withFixture, until} = await import('../shared/fixture.mjs');
  let assistantId, store, target, unrelated, published, release, recoveredWithWatch, unrelatedPublished;
  let projectionInterrupted = false, decisionRetry, decisionRetried;
  const decisionQuestion = 'Fixture requires operator input before final delivery';
  const decisionAnswer = 'Exact Workflow 19 Decision answer';
  const baseline = process.env.PONDEROSA_BASELINE_WORKFLOW_19 === '1';
  const mount = process.env.PONDEROSA_MOUNT_WORKFLOW_19 === '1';
  const gateResolved = new Promise(resolve => { release = resolve; });
  await withFixture(t, async f => {
    assistantId = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app.agentId;
    const path = '/api/branches/engine/agents/' + assistantId;
    try {
      f.ok(await f.api('POST', path + '/messages', {
        text:'Set up the unrelated sample.', idempotencyKey:'workflow-19-unrelated',
      }));
      await until(() => unrelated, 'unrelated watch set up');
      await f.settled(assistantId, [], '/api/branches/engine');
      const human = f.ok(await f.api('POST', path + '/messages', {
        text:'Run the sample Branch and report the verified outcome.', idempotencyKey:'workflow-19',
      }));
      await until(() => target, 'owned Branch created by Assistant');
      // Align only the unrelated wake's availability with a baseline recovery
      // when one exists. Both activations and their outcomes come from the Engine.
      assert.match(unrelated.taskId,/^[a-f0-9-]+$/u);
      assert.match(human.deliveryId,/^[a-f0-9-]+$/u);
      store.sqlite.exec(`CREATE TEMP TRIGGER coalesce_workflow19_watch AFTER INSERT ON agent_activations
        WHEN NEW.kind='assistant_task_watch'
          AND json_extract(NEW.payload_json,'$.taskId')='${unrelated.taskId}'
        BEGIN
          UPDATE agent_activations SET available_at=COALESCE((
            SELECT a.available_at FROM required_reply_obligations o JOIN agent_activations a ON a.id=o.recovery_activation_id
            WHERE o.source_activation_id='${human.deliveryId}' AND o.state='recovery_pending'
          ),NEW.available_at) WHERE id=NEW.id;
        END`);
      for (const id of [target,unrelated.executionId]) {
        const gate = await until(async () => f.ok(await f.api('GET','/api/branch-executions/'+id))
          .gates.find(candidate => candidate.state === 'waiting'), 'sample gate');
        f.ok(await f.api('POST','/api/branch-gates/'+gate.id+'/resolve',
          {commandKey:'workflow-19-approve-'+id,expectedRevision:gate.revision,decision:'approve'}));
      }
      release();
      await until(() => published, 'verified canonical watch publication');
      const obligation = () => store.sqlite.prepare(`
        SELECT o.* FROM required_reply_obligations o JOIN activation_sources s
          ON s.activation_id=o.source_activation_id AND s.source_kind='communication'
        WHERE s.source_id IN (?,?) AND o.agent_id=? ORDER BY o.created_at DESC,o.rowid DESC LIMIT 1`)
        .get(human.communicationEventId, `dispatch:${human.communicationEventId}:${assistantId}`, assistantId);
      if (decisionRoute) {
        const pending = f.ok(await f.api('GET','/api/branches/engine/decisions?agentId='+assistantId+'&status=pending'))
          .find(d=>d.question===decisionQuestion);
        assert.ok(pending?.blocking);
        assert.equal(obligation().state,'pending');
        assert.equal(obligation().satisfied_communication_id,null);
        assert.equal(obligation().blocking_decision_id,pending.id);
        await until(() => unrelatedPublished, 'unrelated watch independently delivered');
        await f.settled(assistantId, [], '/api/branches/engine');
        await f.reopen();
        assert.equal(obligation().state,'pending');
        assert.equal(obligation().blocking_decision_id,pending.id);
        f.ok(await f.api('POST',`/api/branches/engine/decisions/${pending.id}/respond`,{text:decisionAnswer}));
        await until(() => decisionRetried, 'the Decision answer was accepted and the original publication replayed');
        assert.equal(decisionRetried,published);
      }
      await until(() => obligation() && obligation().state !== 'pending', 'terminal original reply state');
      const original = obligation();
      const recovery = original?.recovery_activation_id && await until(() => {
        const successor = store.sqlite.prepare(`SELECT o.* FROM required_reply_obligations o
          JOIN scheduler_run_activations a ON a.run_id=o.run_id WHERE a.activation_id=?`)
          .get(original.recovery_activation_id);
        return successor?.state === 'satisfied' && successor;
      }, 'explicit missing-required-reply recovery');
      await until(() => unrelatedPublished, 'unrelated watch independently delivered');
      const messages = (await f.settled(assistantId, [], '/api/branches/engine')).messages;
      t.diagnostic(JSON.stringify({original,recovery,published,recoveredWithWatch,unrelatedPublished,
        resultMessages:messages.filter(m=>m.text.includes('Sample outcome verified')).map(m=>m.communicationEventId)}));
      assert.equal(original.state,'satisfied');
      assert.equal(original.satisfied_communication_id,published);
      assert.equal(original.recovery_activation_id,null);
      assert.deepEqual(messages.filter(m=>m.text.includes('Sample outcome verified')).map(m=>m.communicationEventId),[published]);
      assert.equal(recoveredWithWatch,undefined);
      assert.notEqual(unrelatedPublished,published);
      await f.reopen();
      const reopened = await f.detail(assistantId,'/api/branches/engine');
      assert.deepEqual(reopened.messages.filter(m=>m.text.includes('Sample outcome verified')).map(m=>m.communicationEventId),[published]);
      assert.equal(obligation().satisfied_communication_id,published);
      assert(projectionInterrupted);
      if (mount) {
        const {createRequire} = await import('node:module');
        const {chromium} = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
        const origin = await f.listen();
        const browser = await chromium.launch({headless:true,
          executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
        try {
          const context = await browser.newContext({serviceWorkers:'block'});
          await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
          const page = await context.newPage();
          await page.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
          const replies = page.locator('[data-assistant-layout] .chat-message-frame')
            .filter({hasText:'Sample outcome verified'});
          await replies.first().waitFor({timeout:18000});
          assert.equal(await replies.count(),1);
          await page.reload();
          await replies.first().waitFor({timeout:18000});
          assert.equal(await replies.count(),1);
          t.diagnostic('Mounted Assistant showed one Workflow 19 result before and after browser reload.');
        } finally { await browser.close(); }
      }
    } finally { release(); }
  }, {
    ...(mount ? {webDist:new URL('../../apps/web/dist',import.meta.url).pathname} : {}),
    storeFactory:directory=>{
      store = new AgentStore(directory);
      const append = store.appendCommunicationEvent.bind(store);
      store.appendCommunicationEvent = event => {
        if (!baseline && !projectionInterrupted && event.text.startsWith('Sample outcome verified')) {
          projectionInterrupted = true;
          throw Error('Fixture interrupted projection after commit');
        }
        return append(event);
      };
      return store;
    }, providerRunPlan:({agentId,input})=>{
    if(agentId!==assistantId) return;
    return {run:async session=>{
      const call = async (name,args)=>{
        const response = await session.tool(name,args);
        assert(response.success,response.text);
        return JSON.parse(response.text);
      };
      const branch = args=>call('ponderosa_branches',args);
      const taskTool = args=>call('ponderosa_assistant_task',args);
      if (target) {
        if (decisionRetry && input.prompt.includes(decisionAnswer)) {
          const {name,args,taskId,revision} = decisionRetry;
          const receipt = await call(name,args);
          assert.equal(receipt.replayed,true);
          await taskTool({operation:'update',taskId,revision,patch:{state:'completed'}});
          decisionRetried = receipt.communicationEventId ?? receipt.eventId;
        }
        const due = input.prompt.includes('Assistant watch wakes for task IDs:') && input.prompt.includes(unrelated.taskId);
        if (input.prompt.includes('without publishing this source')) {
          recoveredWithWatch = due;
          await call('ponderosa_message',{intent:'direct_to_user',text:'Sample outcome verified in recovery.'});
        }
        if (due) {
          const {task} = await taskTool({operation:'get',taskId:unrelated.taskId});
          const evidence = task.evidence.find(item=>item.referenceId===unrelated.executionId && item.state==='completed');
          const result = 'The unrelated sample passed.';
          const {task:verified} = await taskTool({operation:'update',taskId:task.id,revision:task.revision,patch:{result}});
          const receipt = await taskTool({operation:'notify',taskId:task.id,evidenceId:evidence.id,text:result});
          await taskTool({operation:'update',taskId:task.id,revision:verified.revision,patch:{state:'completed'}});
          unrelatedPublished = receipt.communicationEventId;
        }
        return;
      }
      const [communicationEventId] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
      const prelude = !unrelated;
      const name = prelude ? 'Unrelated sample' : 'Workflow 19';
      const key = operation => `${name}:${operation}`;
      const {task} = await taskTool({operation:'create',assignment:{
        communicationEventId, outcome:name, acceptanceCriteria:['Read the exact completed sample execution'],
      }});
      const {branchId,draftRevision} = await branch({operation:'create',name,idempotencyKey:key('create')});
      const edited = await branch({operation:'save',branchId,versionId:'',draftRevision,idempotencyKey:key('save'),
        definition:{schema:'ponderosa.branch.v1',name,entry:'review',trigger:{kind:'manual'},
          steps:[{id:'review',kind:'human_gate',prompt:'Approve disposable sample',editable:false}],controls:[],edges:[],
          policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{}}});
      const saved = await branch({operation:'publish',branchId,versionId:'',draftRevision:edited.draftRevision,idempotencyKey:key('publish')});
      const {executionId} = await branch({operation:'test',branchId,versionId:saved.versionId,bindingRevisionId:saved.bindingRevisionId,
        input:'Workflow 19 sample',idempotencyKey:key('test'),taskId:task.id});
      if (prelude) {
        await call('ponderosa_message',{text:'I started the unrelated sample.'});
        unrelated = {taskId:task.id,executionId};
        return;
      }
      target = executionId;
      await gateResolved;
      const current = await until(async ()=>{
        const {task:latest} = await taskTool({operation:'get',taskId:task.id});
        return latest.evidence.some(item=>item.referenceId===executionId && item.state==='completed') && latest;
      }, 'completed watch evidence in the original Run');
      const evidence = current.evidence.find(item=>item.referenceId===executionId && item.state==='completed');
      const {execution} = await branch({operation:'execution',branchId,executionId});
      assert.equal(execution.state,'completed');
      const result = 'Sample outcome verified from the exact Branch execution.';
      const {task:verified} = await taskTool({operation:'update',taskId:task.id,revision:current.revision,patch:{result}});
      const notice = {operation:'notify',taskId:task.id,evidenceId:evidence.id,text:result};
      if (!baseline) {
        assert.match(task.id,/^[a-f0-9-]+$/u);
        store.sqlite.exec(`CREATE TEMP TRIGGER fail_workflow19_coverage BEFORE INSERT ON assistant_report_sources
          WHEN NEW.source_key GLOB 'task-result:${task.id}:*'
          BEGIN SELECT RAISE(ABORT,'fixture coverage failure'); END`);
        try {
          const failed = await session.tool('ponderosa_assistant_task',notice);
          assert.equal(failed.success,false);
          assert.match(failed.text,/fixture coverage failure/);
          assert.equal(store.sqlite.prepare("SELECT id FROM runtime_communications WHERE id GLOB ?")
            .get(`assistant-watch-task-result:${task.id}:*`),undefined);
        } finally { store.sqlite.exec('DROP TRIGGER fail_workflow19_coverage'); }
      }
      if (decisionRoute) {
        store.sqlite.exec(`CREATE TEMP TRIGGER drop_exact_decision_association
          BEFORE UPDATE OF blocking_decision_id ON required_reply_obligations WHEN NEW.blocking_decision_id IS NOT NULL
          BEGIN SELECT RAISE(ABORT,'fixture Decision association failure'); END`);
        const direct = {intent:'direct_to_user',text:result,idempotencyKey:'decision-milestone',
          taskResults:[{taskId:task.id,receipt:verified.resultVerification.receiptId}]};
        try {
          const failed = await session.tool('ponderosa_decision',{
            mode:'text',question:decisionQuestion,blocking:true,idempotencyKey:'workflow19-blocking-decision',
          });
          assert.equal(failed.success,false);
          assert.match(failed.text,/fixture Decision association failure/);
          if (decisionRoute==='direct') {
            const premature = await session.tool('ponderosa_message',{...direct,
              taskResultsReplySourceEventId:communicationEventId});
            assert.equal(premature.success,false);
            assert.match(premature.text,/exact current, unblocked human reply obligation/);
          }
        } finally { store.sqlite.exec('DROP TRIGGER drop_exact_decision_association'); }
        const replay = decisionRoute==='direct' ? {name:'ponderosa_message',args:direct}
          : {name:'ponderosa_assistant_task',args:notice};
        const first = await call(replay.name,replay.args);
        const communicationId = first.eventId ?? first.communicationEventId;
        assert.equal(first.recovering,true);
        const repeated = await call(replay.name,replay.args);
        assert.equal(repeated.eventId ?? repeated.communicationEventId,communicationId);
        assert.equal(repeated.replayed,true);
        decisionRetry = {...replay,taskId:task.id,revision:verified.revision};
        published = communicationId;
        return;
      }
      const first = await taskTool(notice);
      if (!baseline) assert.equal(first.recovering,true);
      assert.deepEqual(await taskTool(notice),{communicationEventId:first.communicationEventId,replayed:true});
      if (!baseline) {
        const direct = await call('ponderosa_message',{intent:'direct_to_user',text:'Reviewed the sample.',
          taskResults:[{taskId:task.id,receipt:verified.resultVerification.receiptId}]});
        assert.equal(direct.eventId,first.communicationEventId);
        assert.equal(direct.replayed,true);
      }
      await taskTool({operation:'update',taskId:task.id,revision:verified.revision,patch:{state:'completed'}});
      published = first.communicationEventId;
    }};
  }});
});

test("Task and Chat labels preserve the distinguishing end of a long outcome", () => {
  const prefix = "Reconcile the independently reviewed worksheets for the named project and confirm the exported total for";
  const amber = prefix + " AMBER";
  const indigo = prefix + " INDIGO";
  assert.match(assistantTaskTitle(amber), /^Reconcile .*….*AMBER$/u);
  assert.match(assistantTaskTitle(indigo), /^Reconcile .*….*INDIGO$/u);
  assert.equal(assistantProjectTitle(amber), assistantTaskTitle(amber));
  assert.equal(assistantProjectTitle(indigo), assistantTaskTitle(indigo));
  assert.equal(assistantTaskTitle("# User-specified title\n\nAuthored detail"), "User-specified title");
});

test("Long final identifiers keep their distinguishing prefix and shared suffix", () => {
  const prefix = "Reconcile the independently reviewed worksheets for the named project and confirm the exported total for ";
  const suffix = "x".repeat(40);
  const amber = assistantTaskTitle(prefix + "AMBER" + suffix);
  const indigo = assistantTaskTitle(prefix + "INDIGO" + suffix);
  assert.ok(amber.endsWith("AMBER" + suffix));
  assert.ok(indigo.endsWith("INDIGO" + suffix));
  assert.notEqual(amber, indigo);
});

test("Task labels respect the length boundary, numeric tokens, graphemes, and RTL endings", () => {
  for (const length of [95, 96]) {
    const outcome = "x".repeat(length - 1) + "Z";
    assert.equal(assistantTaskTitle(outcome), outcome);
  }
  assert.equal(assistantTaskTitle("x".repeat(96) + "Z"), "x".repeat(58) + "…" + "x".repeat(34) + "Z");
  assert.match(assistantTaskTitle("x".repeat(100) + " 123456789.10 final"), /123456789\.10 final$/u);
  assert.match(assistantTaskTitle("x".repeat(55) + " 123456789.10 " + "ending ".repeat(9)), /^x{55}…ending/u);

  const emoji = "👩🏽‍💻";
  assert.equal(assistantTaskTitle(emoji.repeat(97)), emoji.repeat(58) + "…" + emoji.repeat(35));
  assert.match(assistantTaskTitle("תיאום התוצאות הסופיות ".repeat(8) + "ירח"), /^תיאום .*….*ירח$/u);
});
