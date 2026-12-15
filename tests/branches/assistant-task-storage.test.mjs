import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "../../apps/server/dist/app.js";
import { AgentStore, AssistantTaskStore, BranchStore, CoordinationV3Store, WorkspaceStore } from "@ponderosa/agents";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),"assistant-task-storage-"));
  let store, coordination, workspace, branches, tasks, owner;
  let allowExecution = true;
  const open = () => {
    store = new AgentStore(root);
    coordination = new CoordinationV3Store(store.sqlite);
    workspace = new WorkspaceStore(root);
    branches = new BranchStore(store.sqlite,coordination);
    tasks = new AssistantTaskStore(store,coordination,workspace,{
      isAssistant: candidate => candidate.agentId === owner?.agentId,
      canReadBranch: () => allowExecution,
      canReadExecution: () => allowExecution,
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
});

test("Exact 0054 predecessor upgrades without discarding existing ownership, and accepts a new task",t=>{
  const f=fixture(t);
  const input=f.draft();
  f.store.sqlite.exec(`DROP TABLE assistant_host_actions; DROP TABLE assistant_task_watch_evidence; DROP TABLE assistant_task_watches; DROP TABLE assistant_tasks;
    DELETE FROM _schema_version WHERE name IN ('0055_assistant_tasks.sql','0056_assistant_host_actions.sql')`);
  f.reopen();
  const task = f.tasks.create(f.owner,input);
  assert.equal(task.communicationEventId,input.communicationEventId);
  f.store.sqlite.exec(`DROP TABLE assistant_host_actions; DELETE FROM _schema_version WHERE name='0056_assistant_host_actions.sql'`);
  f.reopen();
  assert.deepEqual(f.tasks.get(f.owner,task.id),task);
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
      const saved = await call(session, 'ponderosa_branches', {operation:'save', branchId, versionId:'',
        idempotencyKey:'save-sample', definition:{schema:'ponderosa.branch.v1', name:'Task sample', entry:'review',
          trigger:{kind:'manual'}, steps:[{id:'review', kind:'human_gate', prompt:'Approve the sample', editable:false}],
          edges:[], controls:[], policy:{maxConcurrentExecutions:1, failure:{action:'stop'}}},
        bindings:{agents:{}, directories:{}}});
      const result = await call(session, 'ponderosa_branches', {operation:'start', branchId, versionId:saved.versionId,
        bindingRevisionId:saved.bindingRevisionId, input:'review sample', idempotencyKey:'run-sample'});
      executionId = result.executionId;
      const {watch} = await call(session, 'ponderosa_assistant_task', {operation:'watch', taskId,
        watch:{target:{kind:'execution', id:executionId, branchId, versionId:saved.versionId},
          event:'terminal', commitment:'follow_through'}});
      assert.ok(watch.id);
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
