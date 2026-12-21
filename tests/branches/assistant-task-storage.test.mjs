import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeTriggerSourceConfig } from "../../apps/server/dist/branch-trigger-service.js";
import { createServer } from "../../apps/server/dist/app.js";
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
    let taskId, executionId, branchId;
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
      const start = {operation:'test', branchId, versionId:saved.versionId,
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
      await call(session, 'ponderosa_assistant_task', {operation:'update', taskId, revision:task.revision,
        patch:{state:'completed', result:'Exact sample approved.'}});
      const evidence = task.evidence.find(item => item.referenceId === executionId);
      const notice = {operation:'notify', taskId, evidenceId:evidence.id, text:'Exact sample approved.'};
      const first = await call(session, 'ponderosa_assistant_task', notice);
      const replay = await call(session, 'ponderosa_assistant_task', notice);
      assert.equal(first.replayed, false);
      assert.equal(replay.replayed, true);
      assert.equal(first.communicationEventId, replay.communicationEventId);
    }}]);
    f.ok(await patch('resume', paused.revision));
    const completed = await until(async () => {
      const task = await get();
      return task?.state === 'completed' && task;
    }, 'Assistant completion from persisted evidence');
    assert.equal(completed.result, 'Exact sample approved.');
    const history = await until(async () => {
      const detail = await f.detail(assistant.agentId, '/api/branches/engine');
      return detail.messages.some(message => message.text.startsWith('Exact sample approved.')) && detail;
    }, 'canonical Assistant reply');
    const updates = history.messages.filter(message => message.text.startsWith('Exact sample approved.'));
    assert.equal(updates.length, 1);
    assert.ok(updates[0].text.includes('execution=' + executionId));
  });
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
      assert.ok((await tasks()).some(task => task.id === first.id && task.dispatch === 'working'));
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
        const saved = detail.messages.filter(message=>message.communicationEventId?.startsWith('assistant-watch-update:'));
        assert(!detail.messages.some(message=>message.communicationEventId?.startsWith('request-update-')));
        return saved.some(message=>message.text.includes('Flight evidence collected.')) &&
          saved.some(message=>message.text.includes('Controlled worker result')) && saved;
      }, 'both exact terminal results returned to the Assistant conversation');
      assert.equal(updates.filter(message=>message.text.includes('Flight evidence collected.')).length,1);
      assert.equal(updates.filter(message=>message.text.includes('Controlled worker result')).length,1);
      const dispositions=store.sqlite.prepare(`SELECT source_key,communication_id FROM assistant_report_sources
        WHERE speaker_agent_id=? AND communication_id LIKE 'assistant-watch-update:%'`).all(rootId);
      assert.equal(dispositions.length,2);
      assert(dispositions.every(item=>/^request:assistant-assignment:.*:\d+$/.test(item.source_key)));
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
        await call({operation:'update',taskId,revision:task.revision,patch:{state:'completed',result:saved.text}});
        await call({operation:'notify',taskId,evidenceId:evidence.id,text:saved.text});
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

test("explicitly queued Assistant sends preserve separate Branch watches", async t => {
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
      const replies=await until(async()=>{
        const detail=await f.detail(assistantId,'/api/branches/engine');
        const updates=detail.messages.filter(message=>message.communicationEventId?.startsWith('assistant-watch-update:'));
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
        const result=replies.find(message=>message.text.startsWith('Verified: '+text));
        assert(result);
        t.diagnostic(JSON.stringify({settlementToEnqueueMs:latency,
          enqueueToLeaseMs:Date.parse(lease.created_at)-Date.parse(wake.created_at),
          leaseToReplyMs:Date.parse(result.createdAt)-Date.parse(lease.created_at)}));
        assert.equal(replies.filter(message=>message.text===text).length,1);
        assert.equal(replies.filter(message=>message.text.startsWith('Saved: '+text)).length,1);
        assert.equal(replies.filter(message=>message.text.startsWith('Verified: '+text)).length,1);
        const wakes=f.turns.filter(turn=>turn.agentId===assistantId &&
          (turn.input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./)?.[1] ?? '').includes(entry.taskId));
        assert.equal(wakes.length,1);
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
      if(wakes){
        for(const taskId of JSON.parse(wakes[1])){
          const {task}=await taskTool({operation:'get',taskId});
          const {target}=task.watches.find(watch=>watch.target.kind==='execution');
          const {execution}=await branch({operation:'execution',branchId:target.branchId,executionId:target.id});
          assert.equal(execution.state,'completed');
          const evidence=task.evidence.find(item=>item.referenceId===execution.id);
          assert(evidence);
          const result='Verified: '+task.outcome;
          await taskTool({operation:'update',taskId,revision:task.revision,patch:{state:'completed',result}});
          await taskTool({operation:'notify',taskId,evidenceId:evidence.id,text:result});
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
      if (!supported) await until(()=>f.turns.some(turn=>turn.agentId===worker.recipientAgentId &&
        turn.input.prompt.includes(input.text)),'next Run gets the refused live steer');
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
  const complete = (requestId,actorId,text) => f.coordination.updateRequest({requestId,updateId:randomUUID(),
    actor:{kind:'agent',id:actorId},kind:'completed',payload:{text}});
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

test("STRESS716-STEER ordinary Send only applies the uniquely named correction", {timeout:30_000}, async t => {
  const {withFixture,until} = await import('../shared/fixture.mjs');
  let store;
  await withFixture(t,async f=>{
    const root = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    f.ok(await f.api('PUT','/api/branches/output-apps/'+root.agentId+'/schedule',{
      expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,everyMs:600_000,
    }));
    f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:5}));
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':root.agentId};
    const ordinary = text => f.api('POST','/api/branches/engine/agents/'+root.agentId+'/messages',{text,idempotencyKey:randomUUID()});
    f.ok(await ordinary('Keep this foreground question open'));
    await until(()=>f.turns.some(turn=>turn.agentId===root.agentId),'foreground in progress');
    for (const [name,key] of [['Rent calculator','rent-assignment'],['Desk plan','desk-assignment'],['Music cue','music-assignment']]) {
      f.ok(await f.api('POST',path,{text:name,idempotencyKey:key},headers));
    }
    await until(()=>f.turns.length>=4,'all three jobs started');
    const list = () => f.api('GET',path,undefined,headers).then(f.ok).then(x=>x.tasks);
    const baseline = (await list()).map(({id,revision})=>({id,revision}));
    const send = async text => {
      const {communicationEventId} = f.ok(await ordinary(text));
      const lookup = store.sqlite.prepare(`SELECT json_extract(a.payload_json,'$.assistantDisposition') disposition,
          json_extract(a.payload_json,'$.assistantCorrectionNeedsTarget') clarification
        FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
        JOIN runtime_communications r ON r.id=s.source_id
        WHERE json_extract(r.payload_json,'$.communication.eventId')=? AND a.kind='human_message'`);
      return until(()=>{const row=lookup.get(communicationEventId);return row?.disposition && row;},'one-Send intake disposition');
    };
    assert.deepEqual(await send('Use 716 for that one'),{disposition:'conversation',clarification:1});
    assert.deepEqual((await list()).map(({id,revision})=>({id,revision})),baseline);
    assert.equal((await send('Rent calculator should use 716')).disposition,'follow_up');
    const updated = await list();
    assert.equal(updated.find(task=>task.outcome==='Rent calculator').corrections.length,1);
    for (const task of updated.filter(task=>task.outcome!=='Rent calculator')) {
      assert.equal(task.revision,baseline.find(old=>old.id===task.id).revision);
    }
    const foreground = f.sessions.get(root.agentId);
    f.ok(await f.tool(foreground,'ponderosa_message',{text:'Foreground answer'}));
    foreground.finish();
    await until(()=>f.turns.find(turn=>turn.agentId===root.agentId &&
      JSON.stringify(turn.input).includes('Ask which task they mean')),'ambiguity asks before a mutation');

  },{
    storeFactory:dataDir=>(store=new AgentStore(dataDir)), providerRunPlan:()=>({hold:true}),
    assistantIntakeOracle:async ({prompt})=>{
      const body = JSON.parse(prompt.split('\n').at(-1));
      const rent = body.tasks.find(task=>task.outcome==='Rent calculator');
      return JSON.stringify({kind:'follow_up',taskId:rent.id,revision:rent.revision,sourceId:rent.sourceId});
    },
  });
});
