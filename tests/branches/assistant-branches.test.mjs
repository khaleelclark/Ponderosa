import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentStore, AssistantTaskStore, BranchStore, CapabilityPolicyStore, CoordinationV3Store } from '@ponderosa/agents';
import { CAPABILITY_IDS, PONDEROSA_BRANCHES_TOOL } from '@ponderosa/core';
import { registerAgentBranchesActions } from '../../apps/server/dist/routes/agent-branches.js';

const Fastify = createRequire(new URL('../../apps/server/package.json', import.meta.url))('fastify');

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'assistant-branches-'));
  let store, branches, coordination, tasks, taskId, app, cap, storeAgent, speaker, permissionFailure = false;
  const changed = [], repaired = [];
  const reopen = async () => {
    await app?.close();
    store?.close();
    store = new AgentStore(dir);
    coordination = new CoordinationV3Store(store.sqlite);
    branches = new BranchStore(store.sqlite, coordination);
    tasks = new AssistantTaskStore(store,coordination,{getDecision:()=>undefined},{
      isAssistant: owner => owner.agentId===speaker?.agentId, canReadExecution:()=>true,
    });
    if (!storeAgent) {
      const carrier = branches.create('Assistant carrier','carrier');
      const project = store.createProject({ label: 'Assistant test', hostPath: dir, defaultEngine: 'codex', chatOwned:true, branchId:carrier.id });
      const chatId = project.lastConversationId;
      storeAgent = store.createAgent(project.id, { conversationId: chatId, engine: 'codex', title: 'Assistant' });
      speaker = { agentId:storeAgent.id, branchId:carrier.id, projectId:project.id, chatId };
      const communication = {eventId:randomUUID(),schemaVersion:2,projectId:project.id,conversationId:chatId,
        sender:{kind:'user',userId:'local-operator'},intent:'user_dm',
        audience:{kind:'user_agent',userId:'local-operator',agentId:storeAgent.id},text:'Test',createdAt:new Date().toISOString()};
      store.appendCommunicationEvent(communication);
      coordination.recordRuntimeCommunication({id:communication.eventId,projectId:project.id,scopeKey:'conversation:'+chatId,
        sender:communication.sender,intent:communication.intent,audience:communication.audience,payload:{communication},
        activation:{agentId:storeAgent.id,kind:'human_message',promptClass:'human',dispatchPolicy:'next_run',priority:100}});
      taskId = tasks.create({projectId:project.id,conversationId:chatId,agentId:storeAgent.id},
        {communicationEventId:communication.eventId,outcome:'Branch test',acceptanceCriteria:['Verify the sample']}).id;
      const lease = coordination.leaseNextRun({ workerId: 'fixture' });
      coordination.markRunStarted(lease.runId, lease.fencingToken);
      cap = { agentId: storeAgent.id, runId: 'provider-run', v3SchedulerRunId: lease.runId,
        v3FencingToken: lease.fencingToken, availableToolNames: [PONDEROSA_BRANCHES_TOOL.name] };
    }
    app = Fastify();
    registerAgentBranchesActions(app, {
      store, branches, tasks, coordinationV3: coordination, outputApps: { status: () => ({ app: speaker }) },
      capabilities: new Map([['fixture', cap]]), activeRuns: new Map([[storeAgent.id, { messageCapability: 'fixture' }]]),
      ownsRun: (capability, run) => Boolean(capability === cap && run?.messageCapability === 'fixture'),
      engineAvailable: id => id === 'codex', notify: () => {},
      sources: {
        applyDefinitionChange: async (_previous, next) => {
          changed.push(next);
          if (permissionFailure) throw new Error('Synthetic source failure');
        },
        reconcileBranch: async id => { repaired.push(id); },
      },
    });
  };
  await reopen();
  t.after(async () => {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function invoke(body, token = 'fixture') {
    return app.inject({ method: 'POST', url: '/api/agent-branches',
      headers: { authorization: 'Bearer ' + token }, payload: body });
  }
  async function ok(body) {
    const response = await invoke(body);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }
  const definition = { schema: 'ponderosa.branch.v1', name: 'Render sample', trigger: { kind: 'manual' },
    entry: 'render', steps: [{ id: 'render', kind: 'script', runtime: 'node', source: 'console.log("ok")',
      cwdRef: 'root', timeoutMs: 1000 }], controls: [], edges: [],
    policy: { maxConcurrentExecutions: 1, failure: { action: 'stop' } } };
  return {
    ok, invoke, reopen, definition, speaker, changed, repaired, cap, taskId, failTriggerSync() { permissionFailure = true; },
    bindings: { agents: {}, directories: { root: dir } },
    get branches() { return branches; },
    get task() { return tasks.get({agentId:speaker.agentId,projectId:speaker.projectId,conversationId:speaker.chatId},taskId); },
    get store() { return store; },
    get coordination() { return coordination; },
  };
}

test('Assistant authors, validates and starts only an exact revision, with durable receipts and scoped history', async t => {
  const f = await fixture(t);
  const create = { operation: 'create', name: f.definition.name, idempotencyKey: 'draft' };
  const [draft, second] = await Promise.all([f.ok(create), f.ok(create)]);
  assert.equal(second.branchId, draft.branchId);
  assert.equal(draft.versionId, '');
  const input = { branchId: draft.branchId, versionId: '', definition: f.definition, bindings: f.bindings };
  assert.equal((await f.ok({ ...input, operation: 'validate' })).valid, true);
  const invalid = await f.invoke({ ...input, operation: 'validate', bindings: { ...f.bindings, directories: { root: '/__missing__/work' } } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().issues[0].field, 'cwdRef');
  const save = { ...input, operation: 'save', idempotencyKey: 'publish-1' };
  const v1 = await f.ok(save);
  assert.equal((await f.ok({ operation: 'inspect', branchId: draft.branchId })).version.id, v1.versionId);
  assert.equal((await f.ok({ operation: 'list', search: 'render' })).items[0].id, draft.branchId);

  const start = { operation: 'start', branchId: v1.branchId, versionId: v1.versionId,
    bindingRevisionId: v1.bindingRevisionId, input: 'sample', idempotencyKey: 'sample-1', taskId:f.taskId };
  assert.equal((await f.invoke({ ...start, bindingRevisionId: 'wrong' })).statusCode, 409);
  f.store.sqlite.exec("CREATE TEMP TRIGGER lose_receipt BEFORE INSERT ON workspace_agent_actions WHEN NEW.operation='branches.start' BEGIN SELECT RAISE(ABORT, 'Test rollback'); END");
  assert.equal((await f.invoke(start)).statusCode, 400);
  assert.equal(f.branches.listExecutions(v1.branchId).length, 0);
  assert.equal(f.task.watches.length, 0);
  f.store.sqlite.exec('DROP TRIGGER lose_receipt');
  const run = await f.ok(start);
  assert.ok(run.executionId);
  assert.ok(run.watchId);
  assert.equal(f.task.watches[0].id,run.watchId);
  assert.equal(f.branches.execution(run.executionId).bindingRevisionId, v1.bindingRevisionId);
  assert.deepEqual(JSON.parse(f.store.sqlite.prepare('SELECT provenance_json FROM branch_executions WHERE id=?')
    .pluck().get(run.executionId)).assistant, { agentId: f.cap.agentId, runId: f.cap.runId });
  f.branches.advance();
  const lease = f.branches.claimScript('fixture');
  assert.ok(lease, JSON.stringify(f.branches.detail(run.executionId)));
  const restricted = '/api/projects/another-project/artifacts/private-file/download';
  f.branches.settleScript(lease, { failed: false, output: 'Sample finished [secret](' + restricted + ')' });
  f.branches.advance();

  const v2 = await f.ok({ ...save, versionId: v1.versionId, definition: { ...f.definition, name: 'Render revision' }, idempotencyKey: 'publish-2' });
  assert.notEqual(v2.versionId, v1.versionId);
  await f.reopen();
  assert.equal((await f.ok(create)).branchId, draft.branchId);
  assert.equal((await f.ok(save)).versionId, v1.versionId);
  const replay = await f.ok(start);
  assert.equal(replay.replayed, true);
  assert.equal(replay.executionId, run.executionId);
  assert.equal((await f.invoke({ ...start, input: 'different' })).statusCode, 409);
  assert.equal((await f.invoke({ ...start, idempotencyKey: 'fresh-obsolete-run' })).statusCode, 409);
  const history = await f.ok({ operation: 'execution', branchId: v1.branchId, executionId: run.executionId });
  assert.equal(history.execution.state, 'completed');
  assert.equal(history.execution.versionId, v1.versionId);
  assert.equal(history.execution.output.includes(restricted), false);
  assert.deepEqual(history.steps[0].artifacts, []);
  assert.equal(f.branches.listExecutions(v1.branchId).length, 1);
  const revised = await f.ok({ ...start, versionId: v2.versionId, bindingRevisionId: v2.bindingRevisionId,
    idempotencyKey: 'revised-sample' });
  f.branches.advance();
  const failedLease = f.branches.claimScript('fixture');
  assert.equal(failedLease.executionId, revised.executionId);
  f.branches.settleScript(failedLease, { failed: true, output: 'Synthetic render defect' });
  f.branches.advance();
  const failed = await f.ok({ operation: 'execution', branchId: v2.branchId, executionId: revised.executionId });
  assert.equal(failed.execution.state, 'failed');
  assert.equal(failed.steps[0].output, 'Synthetic render defect');
  assert.equal((await f.invoke({ operation: 'execution', branchId: f.speaker.branchId, executionId: run.executionId })).statusCode, 404);
});

test('Assistant route revalidates role, live Run fence and destination policy', async t => {
  const f = await fixture(t);
  const list = { operation: 'list' };
  assert.equal((await f.invoke(list, 'unknown')).statusCode, 401);
  assert.equal((await f.invoke({ ...list, steeringInjectionId: 'made-up' })).statusCode, 400);
  const draft = await f.ok({ operation: 'create', name: f.definition.name, idempotencyKey: 'draft' });
  assert.equal((await f.invoke({ operation: 'save', branchId: f.speaker.branchId, versionId: '',
    definition: f.definition, bindings: f.bindings, idempotencyKey: 'self' })).statusCode, 403);
  const policies = new CapabilityPolicyStore(f.store.sqlite);
  policies.put({ scopeKind: 'branch', scopeId: draft.branchId, expectedRevision: 0, restrictedCapabilityIds: [CAPABILITY_IDS.workspaceRead] });
  assert.equal((await f.ok(list)).items.some(branch => branch.id === draft.branchId), false);
  assert.equal((await f.invoke({ operation: 'inspect', branchId: draft.branchId })).statusCode, 404);
  assert.equal((await f.invoke({ operation: 'create', name: f.definition.name, idempotencyKey: 'draft' })).statusCode, 404);
  const agentId = f.speaker.agentId;
  f.speaker.agentId = 'new-speaker';
  assert.equal((await f.invoke(list)).statusCode, 403);
  f.speaker.agentId = agentId;
  f.cap.v3FencingToken++;
  assert.equal((await f.invoke(list)).statusCode, 400);
});

test('trigger changes require explicit input, and a post-commit source failure reconciles without a new revision', async t => {
  const f = await fixture(t);
  const draft = await f.ok({ operation: 'create', name: f.definition.name, idempotencyKey: 'draft' });
  const save = { operation: 'save', branchId: draft.branchId, versionId: '', idempotencyKey: 'schedule',
    definition: { ...f.definition, trigger: { kind: 'schedule', configRef: 'timer' } },
    bindings: { ...f.bindings, triggers: { timer: {
      enabled: true,
      sourceConfig: { scheduleKind: 'interval', everyMs: 600000, startsAt: '2030-01-01T00:00:00.000Z' },
    } } },
  };
  assert.equal((await f.invoke(save)).statusCode, 409);
  assert.equal(f.branches.trigger(draft.branchId), undefined);
  f.failTriggerSync();
  const saved = await f.ok({ ...save, configureTrigger: true });
  assert.equal(saved.triggerSync, 'pending');
  assert.equal(f.branches.trigger(draft.branchId).enabled, true);
  await f.reopen();
  const replay = await f.ok({ ...save, configureTrigger: true });
  assert.equal(replay.versionId, saved.versionId);
  assert.equal(replay.triggerSync, undefined);
  assert.deepEqual(f.repaired, [draft.branchId]);
  assert.equal(f.branches.versions(draft.branchId).length, 1);
});
