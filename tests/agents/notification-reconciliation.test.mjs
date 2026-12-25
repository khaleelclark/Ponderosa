import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as immediate } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { AgentStore, WorkspaceStore, CoordinationV3Store } from '@ponderosa/agents';
import { createOperationalNotifications } from '../../apps/server/dist/operational-notifications.js';
import { WebPushDeliveryManager, pushPayload } from '../../apps/server/dist/web-push-delivery.js';
import { requestSettingsTransition, reconcileSettingsTransitionReservations, transitionFingerprint } from '../../apps/server/dist/context-transition-admission.js';
import { EngineAuthStatusCache } from '../../apps/server/dist/engine-auth-cache.js';
import { createRuntimeEventAuthority } from '../../apps/server/dist/runtime-event-authority.js';
import { CoordinationV3Scheduler } from '../../apps/server/dist/coordination-v3-scheduler.js';
import { createServerReadModels } from '../../apps/server/dist/server-read-models.js';
import { AgentWorkProjection } from '../../apps/server/dist/routes/agent-work.js';
import { withFixture, until, fixtureTestOptions } from '../shared/fixture.mjs';

const at = '2026-10-22T00:00:00.000Z';
function* mockCandidatePages(projectId, limit) {
  let cursor;
  for (;;) {
    const page = this.coordinationAttentionCandidates(projectId, limit, cursor);
    yield page;
    if (page.length < limit) return;
    cursor = page.at(-1);
  }
}

const mockAttention = {
  coordinationAttentionPendingProjects:()=>[],
  coordinationAttentionChanges:(_project,after)=>after?[]:[{sequence:1,kind:'chat',targetId:'fixture'}],
  acknowledgeCoordinationAttentionChange(){},
};
function disableOldAttentionCache(t, operation) {
  const counters = { attempted: 0 };
  for (const method of ['exec', 'prepare']) {
    const original = Database.prototype[method];
    t.mock.method(Database.prototype, method, function(sql, ...args) {
      if (/\bcoordination_attention_cache\b/u.test(sql) && operation(sql)) {
        counters.attempted++;
        throw new Database.SqliteError('Fixture exhausted attention cache storage', 'SQLITE_FULL');
      }
      return original.call(this, sql, ...args);
    });
  }
  return counters;
}
function notifications(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ponderosa-notification-work-'));
  const workspace = new WorkspaceStore(root), requests = new Map(), inspected = [], errors = [];
  const f = { workspace, requests, inspected, errors, onInspect() {}, onResolve() {} };
  const store = {
    getProject: id => ['p', 'q'].includes(id) ? { id } : undefined,
    listProjects: () => [{ id: 'p' }, { id: 'q' }],
    getConversation: id => ({ id, projectId: id[0] }),
    getAgent: id => id.endsWith('-sender') ? undefined : ({ id, title: id, projectId:id[0], conversationId: `${id[0]}-chat` }),
  };
  const coordinationV3 = {
    ...mockAttention,
    coordinationAttentionCandidatePages: mockCandidatePages,
    coordinationAttentionSourceStatus: (_kind, _project, id) => requests.get(id)?.retired ? 'retired' : 'eligible',
    coordinationAttentionCandidates: (projectId, limit, cursor) => [...requests.values()]
      .filter(r => !projectId || r.projectId === projectId)
      .filter(r => ['failed', 'outcome_unknown', 'blocked'].includes(r.state))
      .filter(r => !cursor || r.id < cursor.recordId)
      .sort((a, b) => b.id.localeCompare(a.id)).slice(0, limit)
      .map(r => ({ kind: 'request', recordId: r.id, projectId: r.projectId, agentId: r.recipientAgentId, updatedAt: at })),
    getRequest: id => requests.get(id),
    settingsTransitionRequestHold: ({requestId}) => requests.get(requestId)?.hold,
    requestIsOperatorRecovery: id => requests.get(id)?.operatorInitiated ?? false,
    requestRetryStatus: id => ({ successorRequestId:requests.get(id)?.recoverySuccessorRequestId, recoveryState: requests.get(id)?.recoveryState, successorState: requests.get(id)?.successorState ?? (requests.get(id)?.recovered ? 'completed' : undefined) }),
    requestLifecycleDetails: ({recordId}) => ({ updates: requests.get(recordId)?.cause ? [{kind:'outcome_unknown',outcomeCause:requests.get(recordId).cause,resultingState:'outcome_unknown',createdAt:at}] : [] }),
  };
  const ops = createOperationalNotifications({ store, coordinationV3, workspace,
    publishWorkspaceSince() {}, logError: meta => errors.push(meta) });
  ops.agentWorkProjection.inspect = input => {
    const id = input.focusId.slice('request:'.length), r = requests.get(id);
    inspected.push(id); f.onInspect(id);
    const item = { id: input.focusId, recordId: id, kind: 'request', state: r.state,
      agentIds: [r.recipientAgentId], recipientAgentId: r.recipientAgentId, updatedAt: at };
    const items = [item, ...(r.pendingDecision ? [{ id: 'decision', kind: 'decision', state: 'pending' }] : [])];
    return { items, traces: [{ id: r.traceId ?? `trace:${id}`, itemIds: items.map(x => x.id), agentIds: item.agentIds,
      state: r.recovered ? 'finished' : 'attention' }] };
  };
  const setStatus = workspace.setNotificationStatus.bind(workspace);
  workspace.setNotificationStatus = (id, status) => { f.onResolve(workspace.getNotification(id)); return setStatus(id, status); };
  t.after(async () => { await ops.stopCoordinationAttentionNotifications(); workspace.close(); rmSync(root, { recursive: true, force: true }); });
  return Object.assign(f, { ops, store,
    add(projectId, id) {
      const r = { id, projectId, recipientAgentId: `${projectId}-worker`, requesterAgentId: `${projectId}-sender`,
        conversationId: `${projectId}-chat`, payload: { text: `Assignment ${id}` }, state: 'failed', updatedAt: at };
      requests.set(id, r); return r;
    },
    notice: id => workspace.findNotification(n => n.resolution?.requestId === id),
    stale(projectId, id = 'stale') {
      return workspace.createNotification({ projectId, kind: 'operational', status: 'open',
        dedupeKey: `coordination-attention:${id}:trace`, workContext:{kind:'request',recordId:id,state:'failed',occurredAt:at}, title: 'Old notice', body: 'Old failure' });
    },
  });
}

test('unchanged publications retain one durable snapshot while invalidations coalesce and yield', async t => {
  const f = notifications(t), canonical = [], published = [];
  for (let i = 0; i < 25; i++) f.add('p', `p-${i.toString().padStart(3, '0')}`);
  f.add('q', 'q-untouched');
  let sentinel;
  f.onInspect = () => { if (f.inspected.length === 1) setImmediate(() => { sentinel = f.inspected.length; }); };
  const models = createServerReadModels({ store: { getAgent: () => ({ id: 'p-worker', projectId: 'p' }),
    appendEvent: (id, event) => { canonical.push({ id, event }); return event; } },
    coordinationV3: { agentSnapshot: () => ({}) }, publish() {}, appendWorkspace: event => published.push(event),
    scheduleCoordinationAttentionNotifications: f.ops.scheduleCoordinationAttentionNotifications,
    reconcileCommunicationNotifications() {}, isClosed: () => false });
  for (let i = 0; i < 100; i++) models.publishCoordinationV3Changed('p-worker');
  models.publishMessageDeliveryChanged('p-worker');
  assert.equal(canonical.length, 1, '100 unchanged coordination and one delivery publication need one durable snapshot'); assert.equal(published.length, 101, 'every workspace invalidation is retained');
  assert.equal(f.inspected.length, 0, 'request publication does not perform historical inspection');
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.inspected.length, 25); assert.equal(sentinel, 1, 'another I/O turn runs before the next inspection');
  assert.equal(f.notice('q-untouched'), undefined);
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.inspected.length, 50, 'a later burst gets a fresh pass');
  assert.deepEqual(f.errors, []);
});

test('a mutation after a page was read gets a follow-up and cannot resolve from a stale retained set', async t => {
  const f = notifications(t), old = f.stale('p');
  f.add('p', 'a'); f.add('p', 'b'); f.add('q', 'q');
  let changed = false;
  f.onInspect = () => {
    if (changed) return;
    changed = true;
    setImmediate(() => {
      f.add('p', 'z-new-before-cursor');
      f.requests.get('a').pendingDecision = true;
      void f.ops.scheduleCoordinationAttentionNotifications('p');
    });
  };
  f.onResolve = n => { if (n.id === old.id) assert.ok(f.inspected.includes('z-new-before-cursor'), 'follow-up completed before resolution'); };
  await Promise.all(['p', 'q'].map(f.ops.scheduleCoordinationAttentionNotifications));
  assert.ok(f.inspected.filter(id => id === 'b').length >= 2);
  assert.ok(f.inspected.indexOf('q') < f.inspected.indexOf('z-new-before-cursor'), 'other projects are not starved by a dirty follow-up');
  assert.equal(f.workspace.getNotification(old.id).status, 'resolved');
  assert.equal(f.notice('a')?.status ?? 'resolved', 'resolved', 'pending Decision suppresses the generic failure');
  assert.equal(f.notice('z-new-before-cursor').status, 'open');
});

test('delivery-only publications invalidate an in-flight attention pass', async t => {
  const f = notifications(t), old = f.stale('p'); f.add('p', 'b'); f.add('p', 'a');
  const models = createServerReadModels({ store: { getAgent: () => ({ id: 'p-worker', projectId: 'p' }), appendEvent: () => ({}) },
    coordinationV3: { agentSnapshot: () => ({}) }, publish() {}, appendWorkspace() {},
    scheduleCoordinationAttentionNotifications: f.ops.scheduleCoordinationAttentionNotifications,
    reconcileCommunicationNotifications() {}, isClosed: () => false });
  let changed = false;
  f.onInspect = () => {
    if (!changed) { changed = true; setImmediate(() => { f.add('p', 'z'); models.publishMessageDeliveryChanged('p-worker'); }); }
  };
  f.onResolve = n => { if (n.id === old.id) assert.ok(f.inspected.includes('z')); };
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.notice('z').status, 'open'); assert.equal(f.workspace.getNotification(old.id).status, 'resolved');
});

test('project-scoped repair preserves other projects, dismissals, retries and all candidate pages', async t => {
  const f = notifications(t);
  for (let i = 0; i < 205; i++) f.add('p', `p-${i.toString().padStart(3, '0')}`);
  f.add('q', 'q');
  const unrelated = f.stale('q','q');
  let other;
  f.onInspect = id => {
    if (id === 'p-204') other = f.ops.scheduleCoordinationAttentionNotifications('q');
  };
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  await other;
  assert.equal(f.inspected.filter(id => id.startsWith('p-')).length, 205);
  assert.ok(f.inspected.indexOf('q') < f.inspected.indexOf('p-004'), 'the other Project gets a turn before page two');
  f.onInspect = () => {};
  assert.equal(f.notice('q')?.status, 'open');
  assert.equal(f.workspace.getNotification(unrelated.id).status, 'open');
  const dismissed = f.notice('p-000'); f.workspace.setNotificationStatus(dismissed.id, 'dismissed');
  f.requests.get('p-001').recovered = true;
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.workspace.getNotification(dismissed.id).status, 'dismissed');
  assert.equal(f.notice('p-001').status, 'resolved', 'completed recovery removes the obsolete failure');
  assert.equal(f.workspace.getNotification(unrelated.id).status, 'open');
});

test('failed scans do not resolve old notices or block another project, and can retry on the next update', async t => {
  const f = notifications(t), old = f.stale('p'); f.add('p', 'p'); f.add('q', 'q');
  f.onInspect = id => { if (id === 'p') throw Error('Synthetic inspector failure'); };
  await Promise.all(['p', 'q'].map(f.ops.scheduleCoordinationAttentionNotifications));
  assert.equal(f.errors.length, 1); assert.equal(f.notice('q').status, 'open');
  assert.equal(f.workspace.getNotification(old.id).status, 'open');
  f.onInspect = () => {};
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.notice('p').status, 'open'); assert.equal(f.workspace.getNotification(old.id).status, 'resolved');
});

test('stale-notice cleanup yields and stops resolving when the project changes', async t => {
  const f = notifications(t), first = f.stale('p', 'first'), second = f.stale('p', 'second');
  f.onResolve = n => {
    if (n.id === first.id) setImmediate(() => {
      f.add('p', 'new-failure'); void f.ops.scheduleCoordinationAttentionNotifications('p');
    });
    if (n.id === second.id) assert.ok(f.inspected.includes('new-failure'), 'old resolution waits for the new complete pass');
  };
  await f.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(f.workspace.getNotification(second.id).status, 'resolved');
  assert.equal(f.notice('new-failure').status, 'open');
});

test('stop joins queued or yielded work and prevents any further store reads', async t => {
  const queued = notifications(t); queued.add('p', 'p');
  const work = queued.ops.scheduleCoordinationAttentionNotifications('p');
  const repair = queued.ops.reconcileCoordinationAttentionNotifications();
  await queued.ops.stopCoordinationAttentionNotifications(); await Promise.all([work, repair]);
  assert.equal(queued.inspected.length, 0);
  await queued.ops.scheduleCoordinationAttentionNotifications('p'); assert.equal(queued.inspected.length, 0);
  const running = notifications(t); running.add('p', 'a'); running.add('p', 'b');
  running.onInspect = () => { setImmediate(() => { void running.ops.stopCoordinationAttentionNotifications(); }); };
  await running.ops.scheduleCoordinationAttentionNotifications('p');
  assert.equal(running.inspected.length, 1);
  await immediate(); assert.equal(running.inspected.length, 1);
});

test('startup repairs notices without blocking readiness, including orphaned projects', async t => {
  const f = notifications(t), orphan = f.stale('missing'); f.add('p', 'p');
  await f.ops.reconcileCoordinationAttentionNotifications();
  assert.equal(f.notice('p').status, 'open'); assert.equal(f.workspace.getNotification(orphan.id).status, 'resolved');
});

test('one fresh global pending-agent snapshot preserves quarantine, decisions and deleted history', t => {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE agent_creation_operations(id,project_id,status);
    CREATE TABLE agent_creation_operation_members(operation_id,agent_id);
    INSERT INTO agent_creation_operations VALUES('op','foreign-project','preparing');
    INSERT INTO agent_creation_operation_members VALUES('op','pending');`);
  let batches = 0, individual = 0;
  const context = { client: db };
  const store = { listAgents: () => [{ id: 'live', title: 'Live' }],
    pendingAgentCreationIds: () => { batches++; return AgentStore.prototype.pendingAgentCreationIds.call(context); },
    agentCreationPending: id => { individual++; return AgentStore.prototype.agentCreationPending.call(context, id); } };
  const decision = { id: 'question', agentId: 'pending', projectId: 'p', status: 'pending', runId: 'r', question: 'Private question', createdAt: at, updatedAt: at };
  const items = ['live', 'pending', 'deleted'].flatMap(agentId => Array.from({ length: 100 }, (_, i) => ({
    id: `activation:${agentId}-${i}`, recordId: `${agentId}-${i}`, kind: 'activation', state: 'pending',
    agentIds: [agentId, ...(agentId === 'live' && i === 0 ? ['pending'] : [])], relatedItemIds: [], referenceIds: [], createdAt: at, updatedAt: at,
  })));
  const projection = new AgentWorkProjection(store, { agentWorkItems: () => ({ items: structuredClone(items), truncated: false }) },
    { listDecisionPage: () => ({ decisions: [decision], hasMore: false }), getDecision: () => decision, decisionsForRuns: () => [] });
  for (const status of ['preparing', 'canonical_committed', 'rolling_back', 'completed', 'rolled_back']) {
    db.prepare('UPDATE agent_creation_operations SET status=?').run(status);
    const result = projection.inspect({ projectId: 'p', limit: 500 });
    const pending = ['preparing', 'canonical_committed', 'rolling_back'].includes(status);
    assert.equal(result.items.some(x => x.agentIds.includes('pending')), !pending, status);
    assert.equal(result.items.some(x => x.kind === 'decision'), !pending, status);
    assert.ok(result.items.some(x => x.agentIds.includes('deleted')), 'non-pending deleted history remains visible');
  }
  assert.equal(batches, 5); assert.equal(individual, 0, 'quarantine checks do not query per work item');
});

test('pending Decisions stay visible and Skip does not promote internal assignment failure', fixtureTestOptions, t =>
  withFixture(t, async f => {
    const chat = await f.createChat('Decision invalidation');
    const manager = await f.createIdleAgent(chat, 'Manager'), worker = await f.createIdleAgent(chat, 'Worker');
    const session = await f.hold(manager.id);
    let decision;
    f.plans.set(worker.id, [{ output: false, run: async s => {
      decision = f.ok(await f.tool(s, 'ponderosa_decision', { idempotencyKey: randomUUID(),
        mode: 'text', question: 'Which recovery should I use?', blocking: false }));
      f.ok(await f.tool(s, 'ponderosa_update_request', { kind: 'failed', text: 'Controlled failed assignment' }));
    } }]);
    const result = f.ok(await f.tool(session, 'ponderosa_coordinate', { idempotencyKey: randomUUID(), requests: [
      { recipientAgentId: worker.id, text: 'Exercise Decision invalidation', lifetime: { kind: 'indefinite' } },
    ] }));
    await until(async () => (await f.detail(worker.id)).coordinationV3.requests.some(r => r.id === result.requestIds[0] && r.state === 'failed'), 'failed assignment');
    const notices = async () => f.ok(await f.api('GET', '/api/notifications')).items;
    assert.ok((await notices()).some(n => n.decision?.id === decision.id));
    assert.equal((await notices()).some(n => n.resolution?.requestId === result.requestIds[0]), false);
    f.ok(await f.api('POST', `/api/decisions/${decision.id}/respond`, { skip: true }));
    await f.reopen();
    assert.equal((await notices()).some(n => n.resolution?.requestId === result.requestIds[0]),false);
    const request = (await f.detail(worker.id)).coordinationV3.requests.find(r => r.id === result.requestIds[0]);
    assert.equal(request.state, 'failed', 'notification repair does not rewrite the canonical result');
  }));

for (const engine of ['codex', 'claude']) test(`${engine}: internal failure stays in canonical activity across reopen`, fixtureTestOptions, t =>
  withFixture(t, async f => {
    const chat = await f.createChat(`Notification ${engine}`);
    const create = title => f.api('POST', `/api/projects/${chat.projectId}/agents`, {
      title, engine, conversationId: chat.id, idempotencyKey: randomUUID(),
    }).then(f.ok);
    const manager = await create('Manager'), worker = await create('Worker');
    const session = await f.hold(manager.id);
    f.plans.set(worker.id, [{ output: false, run: async s => {
      f.ok(await f.tool(s, 'ponderosa_update_request', { kind: 'failed', text: 'Controlled failed assignment' }));
    } }]);
    const result = f.ok(await f.tool(session, 'ponderosa_coordinate', { idempotencyKey: randomUUID(), requests: [
      { recipientAgentId: worker.id, text: 'Exercise failure notification', lifetime: { kind: 'indefinite' } },
    ] }));
    const notices = async () => f.ok(await f.api('GET', '/api/notifications')).items.filter(n => n.resolution?.requestId === result.requestIds[0]);
    await until(async()=> (await f.detail(worker.id)).coordinationV3.requests.some(r=>r.id===result.requestIds[0]&&r.state==='failed'),'canonical failed Request');
    assert.equal((await notices()).length,0);
    assert.equal(f.ok(await f.api('GET', '/api/health')).status, 'ok');
    await f.reopen();
    assert.equal((await notices()).length, 0);
    const request = (await f.detail(worker.id)).coordinationV3.requests.find(r => r.id === result.requestIds[0]);
    assert.equal(request.state, 'failed');
  }, { diagnosticProvider: true }));


test('duplicate snapshots do not grow durable history; changes, failed writes, scopes and reopen remain exact', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ponderosa-coordination-storage-'));
  let store = new AgentStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = store.createProject({ label: 'Storage fixture', hostPath: root, defaultEngine: 'codex' });
  const chat = store.createConversation(project.id, { title: 'Snapshot scope' });
  const a = store.createAgent(project.id, { title: 'Sender', engine: 'codex', conversationId: chat.id });
  const b = store.createAgent(project.id, { title: 'Receiver', engine: 'claude', conversationId: chat.id });
  let coordinationV3 = new CoordinationV3Store(store.sqlite), published = [], workspace = [];
  const models = () => createServerReadModels({ store, coordinationV3, publish: (id, event) => published.push({ id, event }),
    appendWorkspace: event => workspace.push(event), scheduleCoordinationAttentionNotifications() {},
    reconcileCommunicationNotifications() {}, isClosed: () => false });
  let owner = models();
  const snapshots = id => store.readEvents(id).filter(x => x.event.type === 'coordination_v3_changed');
  for (let i = 0; i < 100; i++) owner.publishCoordinationV3Changed(a.id);
  assert.equal(snapshots(a.id).length, 1); assert.equal(workspace.length, 100);
  owner.publishCoordinationV3Changed(b.id); assert.equal(snapshots(b.id).length, 1);
  const requestId = randomUUID(), text = 'Exact authored request 😀 is not disposable snapshot data';
  coordinationV3.coordinate({ projectId: project.id, conversationId: chat.id, requesterAgentId: a.id,
    actorScope: 'user:local-operator', idempotencyKey: randomUUID(), requests: [
      { requestId, recipientAgentId: b.id, lifetime: { kind: 'indefinite' }, payload: { text } },
    ] });
  const append = store.appendEvent.bind(store);
  store.appendEvent = () => { throw Error('Controlled write failure'); };
  assert.throws(() => owner.publishCoordinationV3Changed(a.id), /Controlled write failure/);
  store.appendEvent = append;
  owner.publishCoordinationV3Changed(a.id); owner.publishCoordinationV3Changed(a.id);
  owner.publishMessageDeliveryChanged(b.id);
  assert.equal(snapshots(a.id).length, 2, 'failed append did not suppress the retry');
  assert.equal(snapshots(b.id).length, 2, 'one Agent cannot suppress another Agent change');
  for (const id of [a.id, b.id]) assert.deepEqual(snapshots(id).at(-1).event, { type: "coordination_v3_changed" });
  for (const id of [a.id, b.id]) assert.deepEqual(published.filter(x => x.id === id).map(x => x.event.seq), snapshots(id).map(x => x.seq), 'live and replay use the same ordered durable sequence');
  store.close(); store = new AgentStore(root); coordinationV3 = new CoordinationV3Store(store.sqlite); owner = models();
  assert.equal(coordinationV3.getRequest(requestId).payload.text, text, 'SQLite request authority survives reopen');
  for (let i = 0; i < 100; i++) owner.publishCoordinationV3Changed(a.id);
  assert.equal(snapshots(a.id).length, 3, 'a restart permits one fresh mirror, not another burst');
  assert.deepEqual(snapshots(a.id).at(-1).event, { type: "coordination_v3_changed" });
});


test('missing final handoff stays internal audit evidence, not an operator action', async t => {
 const f=notifications(t),request=f.add('p','missing-handoff');request.state='outcome_unknown';request.requesterAgentId='p-owner';request.cause={code:'run_completed_without_request_update'};
 await f.ops.scheduleCoordinationAttentionNotifications('p');
 assert.equal(f.notice(request.id),undefined);assert.equal(request.state,'outcome_unknown','Related finished work never proves the parent complete');
});
test('diagnostic outcomes become Updates without a push while exact retries remain actions', async t => {
  const f = recoveryFixture(t);
  f.w.putPushSubscription({ deviceId: 'fixture', endpoint: 'https://invalid.example/push',
    expirationTime: null, keys: { p256dh: 'sample', auth: 'sample' } });
  const legacy = f.w.createNotification({ kind: 'operational', severity: 'attention',
    dedupeKey: 'fixture:old-diagnostic', title: 'Automatic recovery failed', body: 'See Activity.' }, true);
  f.ops.reconcileOperationalActionClassification();
  await f.ops.reconcileCoordinationAttentionNotifications();
  assert.equal(f.w.getNotification(legacy.id).kind, 'information');
  assert.equal(f.w.listNotificationPage({ limit: 10 }).openActionCount, 0);
  assert.equal(f.w.listNotificationPage({ limit: 10 }).unreadUpdateCount, 2);
  assert.equal(f.w.duePushDeliveries().length, 0);
  f.owner(true);
  f.r.operator = true;
  await f.ops.reconcileCoordinationAttentionNotifications();
  const page = f.w.listNotificationPage({ limit: 10 });
  assert.equal(page.openActionCount, 1);
  assert.equal(page.items.find(item => item.resolution?.requestId === f.r.id)?.resolution.retryAvailable, true);
  f.r.retry = { successorRequestId: 'replacement', recoveryState: 'in_progress' };
  await f.ops.reconcileCoordinationAttentionNotifications();
  assert.equal(f.w.listNotificationPage({ limit: 10 }).openActionCount, 0);
  assert.equal(f.w.duePushDeliveries().length, 0);
});

test('an active canonical recovery successor is not an operator obligation',async t=>{
 const f=notifications(t),request=f.add('p','recovering');request.recoverySuccessorRequestId='successor';request.successorState='in_progress';request.operatorInitiated=true;
 await f.ops.scheduleCoordinationAttentionNotifications('p');assert.equal(f.notice(request.id),undefined);
 request.successorState='failed';const failed=f.add('p','successor');failed.requesterAgentId='p-owner';failed.operatorInitiated=true;await f.ops.scheduleCoordinationAttentionNotifications('p');assert.equal(f.notice(failed.id)?.status,'open','Failed operator recovery remains available to review');
});
test('dismissal belongs to the exact work record across restart and trace regrouping',t=>{
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-notice-identity-'));let workspace=new WorkspaceStore(root);
 t.after(()=>{workspace.close();rmSync(root,{recursive:true,force:true});});
 const notice=trace=>({kind:'operational',category:'coordination',severity:'attention',status:'open',dedupeKey:`coordination-attention:${trace}:request-a`,projectId:'p',workContext:{kind:'request',recordId:'request-a',traceId:trace,state:'failed',occurredAt:at},title:'Assignment needs review',body:'Review recovery'});
 const original=workspace.createNotification(notice('first'));workspace.setNotificationStatus(original.id,'dismissed');workspace.close();workspace=new WorkspaceStore(root);
 const regrouped=workspace.createNotification(notice('regrouped'),true);assert.equal(regrouped.id,original.id);assert.equal(regrouped.status,'dismissed');
});

// Historical persisted records exercise the actual replay indexes, not only new writes.
const historicalNotice = (id, state='failed') => ({ id, createdAt:at, projectId:'p', kind:'operational', category:'coordination', status:'open', severity:'attention', dedupeKey:`coordination-attention:trace:${id}:r`, workContext:{kind:'request', recordId:'r', state, occurredAt:at},title:'Review assignment',body:'Review recovery' });
test('legacy duplicate dismissal suppresses older sibling after reopen in feed, badge, projection and push', t => {
 const dir=mkdtempSync(path.join(tmpdir(),'ui021-review-')); let w=new WorkspaceStore(dir); t.after(()=>{w.close();rmSync(dir,{recursive:true,force:true});});
 w.putPushSubscription({deviceId:'d',endpoint:'https://invalid.example/push',expirationTime:null,keys:{p256dh:'sample',auth:'sample'}});
 const sub=w.listPushSubscriptions()[0];
 for(const id of ['old-open','regrouped-dismissed']) w.append({type:'notification_changed',notificationId:id,action:'created'},{kind:'notification',notification:historicalNotice(id),pushTargets:[{deviceId:'d',subscriptionUpdatedAt:sub.updatedAt}]});
 w.setNotificationStatus('regrouped-dismissed','dismissed');w.close();w=new WorkspaceStore(dir);
 const {id:_,createdAt:__,...input}=historicalNotice('fresh');const adopted=w.createNotification({...input,dedupeKey:'coordination-attention:request:r'},true);
 assert.equal(adopted.id,'regrouped-dismissed');assert.equal(adopted.status,'dismissed');assert.equal(w.listNotificationPage({limit:100}).openActionCount,0);assert.deepEqual(w.activeNotificationIds(['old-open','regrouped-dismissed']),[]);assert.equal(w.notificationProjection({projectIds:['p'],conversationIds:[]}).workspace.importantCount,0);assert.equal(w.duePushDeliveries().length,0);
});
function recoveryFixture(t){const dir=mkdtempSync(path.join(tmpdir(),'ui021-review-'));const w=new WorkspaceStore(dir),requests=new Map(),joins=new Map();let ownerLive=false, ownerChat='chat', inspections=0;const c={...mockAttention,coordinationAttentionCandidatePages:mockCandidatePages,settingsTransitionRequestHold:()=>undefined,coordinationAttentionSourceStatus:()=> 'eligible',getRequest:id=>requests.get(id),getJoin:id=>joins.get(id),requestRetryStatus:id=>requests.get(id)?.retry??{},requestIsOperatorRecovery:id=>requests.get(id)?.operator===true,requestLifecycleDetails:()=>({updates:[]}),coordinationAttentionCandidates:()=>[...requests.values()].filter(x=>['failed','blocked','outcome_unknown'].includes(x.state)).map(r=>({kind:'request',recordId:r.id,projectId:'p',agentId:'worker'}))};const ops=createOperationalNotifications({workspace:w,coordinationV3:c,store:{listProjects:()=>[{id:'p'}],getProject:()=>({id:'p'}),getConversation:id=>({id,projectId:'p'}),getAgent:id=>id==='owner'&&!ownerLive?undefined:{id,title:id,projectId:'p',conversationId:ownerChat}},publishWorkspaceSince(){},logError(m){throw m;}});ops.agentWorkProjection.inspect=input=>{inspections++;const r=requests.get(input.focusId.slice(8));return{items:[{id:input.focusId,recordId:r.id,kind:'request',state:r.state,agentIds:['worker'],recipientAgentId:'worker',updatedAt:at}],traces:[{id:'trace:r',state:'finished',itemIds:[input.focusId],agentIds:['worker']}]};};const r={id:'r',projectId:'p',conversationId:'chat',requesterAgentId:'owner',recipientAgentId:'worker',payload:{text:'assignment'},state:'failed'};requests.set('r',r);t.after(async()=>{await ops.stopCoordinationAttentionNotifications();w.close();rmSync(dir,{recursive:true,force:true});});return{w,r,requests,joins,c,ops,owner:live=>ownerLive=live,ownerChat:chat=>ownerChat=chat,inspections:()=>inspections};}
test('demoted internal notice resolves only on canonical completion, not completed trace',async t=>{const f=recoveryFixture(t);await f.ops.reconcileCoordinationAttentionNotifications();const n=f.w.listNotificationPage({limit:100}).items[0];assert.equal(n.status,'open');f.owner(true);await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.getNotification(n.id).kind,'information');assert.equal(f.w.getNotification(n.id).status,'open');assert.equal(f.r.state,'failed');f.r.state='completed';await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.getNotification(n.id).status,'resolved');});
test('failed Agent recovery is internal while failed exact operator recovery is actionable',async t=>{const f=recoveryFixture(t);f.owner(true);await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.listNotificationPage({limit:100}).openActionCount,0);f.r.operator=true;await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.listNotificationPage({limit:100}).openActionCount,1);});
test('pending descendant hides predecessor, completed descendant resolves existing predecessor notice',async t=>{const f=recoveryFixture(t);await f.ops.reconcileCoordinationAttentionNotifications();const n=f.w.listNotificationPage({limit:100}).items[0];f.r.retry={successorRequestId:'b',successorState:'failed',recoveryState:'in_progress'};await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.listNotificationPage({limit:100}).openActionCount,0);assert.equal(f.w.getNotification(n.id).status,'open');f.r.retry.recoveryState='completed';await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.getNotification(n.id).status,'resolved');});
test('legacy Join cleanup uses exact canonical read without graph traversal and checks Chat scope',async t=>{const f=recoveryFixture(t);f.requests.clear();f.owner(true);f.ownerChat('different-chat');f.joins.set('j',{projectId:'p',conversationId:'chat',ownerAgentId:'owner',state:'impossible'});const n=f.w.createNotification({...historicalNotice('join'),workContext:{kind:'join',recordId:'j',state:'impossible',occurredAt:at}});await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.inspections(),0);assert.equal(f.w.getNotification(n.id).kind,'information');assert.equal(f.w.listNotificationPage({limit:100}).unreadUpdateCount,1);f.ownerChat('chat');await f.ops.reconcileCoordinationAttentionNotifications();assert.equal(f.w.getNotification(n.id).kind,'information');assert.equal(f.w.listNotificationPage({limit:100}).unreadUpdateCount,0);});
test('actual canonical multi-step lineage retains direct successor and reports descendant completion',t=>{const dir=mkdtempSync(path.join(tmpdir(),'ui021-lineage-review-'));const store=new AgentStore(dir);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});const p=store.createProject({label:'Disposable',hostPath:dir,defaultEngine:'codex'});const chat=store.createConversation(p.id,{title:'Disposable'});const a=store.createAgent(p.id,{title:'Owner',engine:'codex',conversationId:chat.id});const b=store.createAgent(p.id,{title:'Worker',engine:'codex',conversationId:chat.id});const v=new CoordinationV3Store(store.sqlite);const create=predecessor=>v.coordinate({projectId:p.id,conversationId:chat.id,requesterAgentId:a.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{recipientAgentId:b.id,lifetime:{kind:'indefinite'},payload:{text:'Report actual outcome'},...(predecessor?{recoveryOfRequestId:predecessor}:{})}]}).requestIds[0];const finish=(id,kind)=>v.updateRequest({requestId:id,updateId:randomUUID(),kind,actor:{kind:'agent',id:b.id},payload:{text:'Exact canonical result'}});const aId=create();finish(aId,'failed');const bId=create(aId);finish(bId,'failed');const cId=create(bId);assert.equal(v.requestIsOperatorRecovery(aId),false);assert.equal(v.requestIsOperatorRecovery(bId),true);assert.equal(v.requestRetryStatus(aId).successorRequestId,bId);assert.equal(v.requestRetryStatus(aId).successorState,'failed');assert.equal(v.requestRetryStatus(aId).recoveryState,'open');finish(cId,'completed');assert.equal(v.requestRetryStatus(aId).recoveryState,'completed');assert.equal(v.requestRetryStatus(bId).recoveryState,'completed');});

test('reordered affected Agents do not rewrite a notice, while real changes persist across reopen', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'notification-membership-'));
  let workspace = new WorkspaceStore(root);
  t.after(() => { workspace.close(); rmSync(root, { recursive: true, force: true }); });
  const input = { projectId: 'p', kind: 'operational', status: 'open',
    dedupeKey: 'coordination-attention:membership', title: 'Assignment needs review',
    body: 'The outcome is uncertain.', agentId: 'worker', agentIds: ['worker', 'reviewer', 'manager'] };
  const notice = workspace.createNotification(input);
  const journal = path.join(root, 'workspace-events.jsonl');
  const before = readFileSync(journal), cursor = workspace.cursor();
  for (const agentIds of [['manager', 'worker', 'reviewer'], ['reviewer', 'manager', 'worker']]) {
    const retained = workspace.createNotification({ ...input, agentIds });
    assert.deepEqual(retained.agentIds, notice.agentIds, 'retain the saved presentation order');
  }
  assert.equal(workspace.cursor(), cursor);
  assert.deepEqual(readFileSync(journal), before, 'reconciliation must not append duplicate updates');
  workspace.close(); workspace = new WorkspaceStore(root);
  workspace.createNotification({ ...input, agentIds: [...input.agentIds].reverse() });
  assert.equal(workspace.cursor(), cursor, 'reopen must not recreate ordering churn');
  assert.deepEqual(readFileSync(journal), before);

  let changedAt = workspace.cursor();
  const changed = workspace.createNotification({ ...input, agentIds: ['worker', 'new-reviewer'] });
  assert.equal(workspace.readSince(changedAt).length, 1, 'new membership remains a real update');
  assert.deepEqual(changed.agentIds, ['worker', 'new-reviewer']);
  changedAt = workspace.cursor();
  const detail = workspace.createNotification({ ...input, body: 'A human choice is required.', agentIds: ['new-reviewer', 'worker'] });
  assert.equal(workspace.readSince(changedAt).length, 1, 'changed content remains visible');
  assert.equal(detail.body, 'A human choice is required.');
  assert.deepEqual(detail.agentIds, changed.agentIds);
  workspace.setNotificationStatus(notice.id, 'dismissed');
  changedAt = workspace.cursor();
  workspace.createNotification(input);
  assert.equal(workspace.cursor(), changedAt, 'dismissed notices stay dismissed');
  workspace.close(); workspace = new WorkspaceStore(root);
  assert.equal(workspace.getNotification(notice.id).status, 'dismissed');
});


test('short provider cause is retained in scoped diagnostics and redacted before Copy Logs', fixtureTestOptions, t => {
 let fixtureStore;
 return withFixture(t, async f => {
  const chat = await f.createChat('Short diagnostic'), agent = await f.createIdleAgent(chat, 'Failing worker');
  const cause = 'Controlled harmless upstream handshake refused';
  const secret = 'diagnostic-secret-that-must-not-escape';
  f.plans.set(agent.id, [{ output: false, run: async session => session.events.push({ type: 'error', terminalStatus: 'failed', message: `${cause} Authorization: Bearer ${secret}` }) }]);
  await f.send(agent.id, 'Controlled failure');
  const read = async (projectId, agentId) => f.ok(await f.api('GET', `/api/projects/${projectId}/agent-work?agentId=${agentId}`));
  const result = await until(async () => {
   const value = await read(chat.projectId, agent.id);
   return value.items.some(item => item.details?.some(detail => detail.value.includes(cause))) && value;
  }, 'precise scoped diagnostic');
  assert.ok(!JSON.stringify(result).includes(secret));
  const run = result.items.find(item => item.kind === 'run' && item.details?.some(detail => detail.label === 'Provider failure detail'));
  const details = f.ok(await f.api('GET', `/api/projects/${chat.projectId}/agent-work/items/run/${run.recordId}`));
  assert.ok(JSON.stringify(details).includes(cause)); assert.ok(!JSON.stringify(details).includes(secret));
  const workspace = new WorkspaceStore(f.dataDir);
  try {
   const projection = new AgentWorkProjection(fixtureStore,new CoordinationV3Store(fixtureStore.sqlite),workspace);
   const scope = {projectId:chat.projectId,agentId:agent.id};
   const visible = projection.inspect(scope);
   const originalPrepare = fixtureStore.sqlite.prepare.bind(fixtureStore.sqlite);
   const queries = t.mock.method(fixtureStore.sqlite,'prepare',(sql,...args)=>{
    assert.doesNotMatch(sql,/SELECT event\.payload_json FROM scheduler_runs scheduler/);
    return originalPrepare(sql,...args);
   });
   try {
    const internal = projection.inspect({...scope,omitRunFailureDetails:true});
    assert.deepEqual(internal.traces,visible.traces);
    assert.deepEqual(internal.items.map(({details,...item})=>item),visible.items.map(({details,...item})=>item));
   } finally { queries.mock.restore(); }
  } finally { workspace.close(); }
  const other = await f.createChat('Foreign Chat'), otherAgent = await f.createIdleAgent(other, 'Other worker');
  assert.ok(!JSON.stringify(await read(other.projectId, otherAgent.id)).includes(cause));
  assert.equal((await f.api('GET', `/api/projects/${other.projectId}/agent-work/items/run/${run.recordId}`)).status, 404);
 }, {storeFactory:dir=>fixtureStore=new AgentStore(dir)});
});

test('runtime event-consumer stall surfaces at 30 seconds and clears only after actual persistence',async t=>{
 const now=Date.parse('2030-01-01T00:00:00Z');t.mock.timers.enable({apis:['Date'],now});
 const agent={id:'owned',projectId:'project',conversationId:'chat',updatedAt:new Date(now).toISOString()};
 const run={startedAt:agent.updatedAt,executionId:'execution',v3SchedulerRunId:'scheduler',ownershipState:'running',leaseExpiresAt:new Date(now+3600000).toISOString()};
 const activeRuns=new Map([[agent.id,run]]),persisted=[],published=[];
 const authority=createRuntimeEventAuthority({opts:{},activeRuns,store:{appendEvent:(id,event)=>{persisted.push({id,event});return {...event,ts:new Date().toISOString()}}},
  resolveOperationalNotification:()=>{},
  ownsActiveRunForAuditDrain:(id,current)=>activeRuns.get(id)===current,publish:(id,event)=>published.push({id,event})});
 const models=createServerReadModels({activeRuns,scheduledSessionRollovers:new Map(),runtimeStallAfterMs:30000,
  workspace:{listDecisions:()=>[]},store:{latestHealthObservation:()=>undefined,getRunHealthSummaries:()=>[],activeExecutionPhase:()=>undefined,uncertainProviderContextRecoveryBoundary:()=>undefined},
  coordinationV3:{contextRecovery:{active:()=>undefined},activeContextRollovers:()=>[],getAgentAvailability:()=> 'running',providerBlockedState:()=>undefined,activationDeliveryEligibility:()=>[]},
  transitionRun:authority.transitionRun,reusableRuntime:()=>undefined});
 const health=()=>models.agentHealth({type:'project',id:'project'},[agent]).agents[0];
 assert.equal(authority.receiveRuntimeEvent(agent.id,run),true);
 t.mock.timers.setTime(now+29999);assert.equal(health().status,'running');
 t.mock.timers.setTime(now+30000);
 const observedAt=Date.now();
 run.runtimeSession={backgroundTasksObservedAt:()=>observedAt};
 assert.equal(health().status,'waiting');
 assert.equal(health().reason,'waiting_on_background_tasks');
 assert.equal(health().runtimeActivity,undefined);
 assert.equal(run.ownershipState,'running');
 t.mock.timers.setTime(now+45000);const stalled=health();
 assert.equal(stalled.status,'stalled');assert.equal(stalled.reason,'runtime_event_consumer_stalled');
 assert.equal(stalled.attention.reason,'runtime_event_consumer_stalled');assert.equal(stalled.executionId,'execution');
 assert.equal(run.ownershipState,'stalled');assert.equal(persisted.length,0,'health cannot invent provider output or finish the task');
 await authority.persistRuntimeEvent(agent.id,run,{type:'text',text:'Controlled input',executionId:'execution'});
 assert.equal(persisted.length,1);assert.equal(published.length,1);assert.equal(health().status,'running');
 assert.equal(run.ownershipState,'running');assert.equal(run.lastEventPersistedAt,new Date(now+45000).toISOString());
 // Quiet native commands are not proof of a blocked event consumer.
 t.mock.timers.setTime(now+360000);assert.equal(health().status,'running');assert.equal(persisted.length,1);
 run.ownershipState='cancelling';assert.equal(authority.receiveRuntimeEvent(agent.id,run),false);
 assert.equal(await authority.persistRuntimeEvent(agent.id,run,{type:'text',text:'late',executionId:'execution'}),undefined);
 assert.equal(persisted.length,1);
});

test('provider liveness distinguishes pending approvals and confirmed background tasks from silence', t => {
 const startedAt = Date.parse('2030-01-01T00:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:startedAt+360000});
 let observedAt=Date.now(), heartbeat, silenceNotices=0;
 const run={startedAt:new Date(startedAt).toISOString(),executionId:'execution',ownershipState:'running',
  runtimeSession:{isAlive:()=>true,backgroundTasksObservedAt:()=>observedAt}};
 const authority=createRuntimeEventAuthority({
  activeRuns:new Map([['agent',run]]),store:{getAgent:()=>undefined},
  ownsActiveRunForAuditDrain:()=>true,isClosed:()=>false,executionLeaseNow:Date.now,
  executionHeartbeatMs:20000,executionLeaseMs:360000,leaseExpiry:()=>new Date(Date.now()+360000).toISOString(),
  setExecutionLeaseTimer:(callback,delay)=>{if(delay===20000)heartbeat=callback;return {};},
  clearExecutionLeaseTimer:()=>{},createOperationalNotification:()=>{silenceNotices++;},
  resolveOperationalNotification:()=>{silenceNotices--;}
 });
 authority.scheduleRuntimeLivenessHeartbeat('agent',run);
 heartbeat();
 assert.equal(run.ownershipState,'running');
 assert.equal(silenceNotices,0);
 t.mock.timers.setTime(observedAt+20000);
 run.pendingRuntimeApprovals=new Set(['owned-tool-approval']);
 heartbeat();
 assert.equal(run.ownershipState,'running');
 assert.equal(silenceNotices,0);
 run.pendingRuntimeApprovals.clear();
 heartbeat();
 assert.equal(run.ownershipState,'stalled');
 assert.equal(silenceNotices,1);
 observedAt=Date.now();
 heartbeat();
 assert.equal(run.ownershipState,'running');
 assert.equal(silenceNotices,0);
});

// Offline canonical stores and a fake sender; no provider or push service.
function quietRecoveryFixture(t) {
 const root=mkdtempSync(path.join(tmpdir(),'ui002-notices-'));
 let store=new AgentStore(root),workspace=new WorkspaceStore(root),coordinationV3;
 const project=store.createProject({label:'Recovery project',hostPath:root,defaultEngine:'codex'});
 const chat=store.createConversation(project.id,{title:'Affected Chat'}),agent=store.createAgent(project.id,{title:'Affected Agent',engine:'codex',conversationId:chat.id});
 const failures=new Map(),receipts=new Map();let source,boundary,owner,ops,ctx;
 function bind() {
  coordinationV3=new CoordinationV3Store(store.sqlite);
  coordinationV3.communicationAttentionActivations=()=>[...failures.values()];
  coordinationV3.deliveryReceiptsForCommunication=(_project,event)=>receipts.has(event)?[receipts.get(event)]:[];
  store.getCommunicationEvent=()=>({text:'Canonical blocked instruction'});
  store.resumeSessionState=()=>({sessionId:'retained-session',toolContractHash:'a'.repeat(64)});
  store.providerCommandContextBoundary=()=>boundary??(source&&({executionId:source.runId,fencingToken:source.fencingToken,providerSessionId:'retained-session'}));
  coordinationV3.activeContextRollover=()=>owner;
  ops=createOperationalNotifications({store,workspace,coordinationV3,publishWorkspaceSince(){},logError(meta){throw meta;}});
  ctx={app:{},store,workspace,coordinationV3,...ops};
 }
 bind();
 const create=(text='Canonical blocked instruction')=>coordinationV3.createActivation({projectId:project.id,agentId:agent.id,kind:'human_message',priority:1,promptClass:'human',dedupeKey:randomUUID(),scopeKey:'conversation:'+chat.id,payload:{text},sourceKind:'fixture',sourceId:randomUUID(),now:new Date().toISOString()});
 const initial=create();source=coordinationV3.leaseNextRun({workerId:'offline-source'});assert.ok(source);assert.ok(source.activationIds.includes(initial));
 store.sqlite.prepare("UPDATE scheduler_runs SET status='completed',prompt_injection_state='injected',provider_session_id='retained-session',started_at=?,terminal_at=? WHERE id=?").run(at,at,source.runId);
 store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(initial);
 workspace.putPushSubscription({deviceId:'device',endpoint:'https://invalid.example/push',expirationTime:null,keys:{p256dh:'synthetic',auth:'synthetic'}});
 const hold=async id=>requestSettingsTransition({...ctx,opts:{},engines:new Map(),engineAuthStatuses:new EngineAuthStatusCache(),cachedModelOptions:()=>undefined,excludedAgentIds:[],candidate:{activationId:id,agentId:agent.id,projectId:project.id,scopeKey:'conversation:'+chat.id}});
 const failure=(id,state='outcome_unknown',terminalOutcome=state==='outcome_unknown'?null:state)=>{
  store.sqlite.prepare('UPDATE agent_activations SET state=?,terminal_outcome=?,updated_at=? WHERE id=?').run(state,terminalOutcome,new Date().toISOString(),id);
  failures.set(id,{id,projectId:project.id,agentId:agent.id,kind:'human_message',state,terminalOutcome,scopeKey:'conversation:'+chat.id,communicationEventId:id,communicationIntent:'user_dm',deliveryFailures:1,updatedAt:new Date().toISOString()});
  receipts.set(id,{activationId:id,targetAgentId:agent.id,state:state==='outcome_unknown'?'run_unconfirmed':'failed',canRetry:true,attemptCount:1,updatedAt:at});
 };
 t.after(()=>{workspace.close();store.close();rmSync(root,{recursive:true,force:true});});
 return {project,chat,agent,create,hold,failure,failures,receipts,source,
  get store(){return store;},get workspace(){return workspace;},get c(){return coordinationV3;},get ops(){return ops;},
  reconcile(){reconcileSettingsTransitionReservations(ctx);},
  owner(value){owner=value;},
  boundary(value){boundary=value;},
  reopen({workspaceOnly=false}={}){
   workspace.close();
   if(!workspaceOnly){store.close();store=new AgentStore(root);}
   workspace=new WorkspaceStore(root);bind();
  },
  notices(){return workspace.listNotificationPage({limit:100}).items;}};
}

test('UI002 one context boundary survives fingerprints, queued work, dismissal and restart until verified recovery',async t=>{
 const f=quietRecoveryFixture(t),ids=[f.create('First blocked instruction'),f.create('Second blocked instruction'),f.create('Third blocked instruction')];
 for(const id of ids)assert.equal(await f.hold(id),false);
 let notice=f.notices()[0];assert.equal(f.notices().length,1);assert.equal(f.workspace.listPushDeliveries().length,0);
 assert.deepEqual(new Set(notice.workContext.activationIds),new Set(ids));assert.match(notice.title,/Affected Agent.*Affected Chat/);assert.match(notice.workContext.assignment,/blocked instruction/);
 const identity=notice.id;
 f.workspace.updatePreferences({globalInstructions:'Changed guidance'});f.reconcile();
 assert.equal(f.workspace.getNotification(identity).status,'open','a fingerprint only schedules admission recheck');
 for(const id of ids)await f.hold(id);
 assert.equal(f.notices()[0].id,identity);assert.equal(f.workspace.listPushDeliveries().length,0);
 f.workspace.setNotificationStatus(identity,'dismissed');const fourth=f.create('Fourth blocked instruction');await f.hold(fourth);ids.push(fourth);
 f.boundary({executionId:randomUUID(),fencingToken:f.source.fencingToken+1,providerSessionId:'replacement-session'});
 await f.hold(ids[0]);assert.equal(f.workspace.listPushDeliveries().length,0,'boundary advancement cannot renew dismissed work before verified admission');
 f.reopen();f.reconcile();assert.equal(f.workspace.getNotification(identity).status,'dismissed');assert.equal(f.workspace.listPushDeliveries().length,0,'dismissal removes its pending push without renewing the incident');
 for(const id of ids.slice(0,-1))f.store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(id);
 f.reconcile();assert.equal(f.workspace.getNotification(identity).recoveredAt,undefined,'one still-blocked member prevents recovery');
 f.store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(fourth);f.reconcile();
 assert.equal(f.workspace.getNotification(identity).status,'dismissed');assert.ok(f.workspace.getNotification(identity).recoveredAt);
 assert.equal(f.workspace.duePushDeliveries().length,0);assert.equal(f.workspace.nextPushDeliveryAt(),undefined);
 const next=f.create('New incident after verified recovery');await f.hold(next);
 assert.notEqual(f.notices()[0].id,identity);assert.equal(f.workspace.duePushDeliveries().length,0);
});

test('UI002 owned context recovery stays quiet while rechecks and revoked holds cannot masquerade as recovery',async t=>{
 const f=quietRecoveryFixture(t),id=f.create();await f.hold(id);const notice=f.notices()[0];
 f.store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").run(id);
 f.owner({id:'owned-rollover',state:'requested',scopeKey:'conversation:'+f.chat.id,oldProviderSessionId:'retained-session',sourceRunId:f.source.runId});
 f.reconcile();assert.equal(f.workspace.listNotificationPage({limit:100}).openActionCount,0);assert.equal(f.workspace.activeNotificationIds([notice.id]).length,0);assert.equal(f.workspace.duePushDeliveries().length,0);
 const cursor=f.workspace.cursor();f.reconcile();assert.equal(f.workspace.cursor(),cursor,'unchanged owned recovery creates no notification churn');
 const active=f.c.contextRecovery.active;
 f.c.contextRecovery.active=()=>({state:'unsupported_fenced',progress:{phase:'held',sourceWork:'held_unknown'}});
 f.reconcile();assert.equal(f.workspace.listNotificationPage({limit:100}).openActionCount,0,'an uncertain context hold is diagnostic');
 f.c.contextRecovery.active=active;
 f.owner(undefined);f.c.holdSettingsTransitionReservation({projectId:f.project.id,agentId:f.agent.id,activationId:id,fingerprint:'b'.repeat(64)});
 await f.hold(id);assert.equal(f.workspace.getNotification(notice.id).id,notice.id);assert.equal(f.workspace.getNotification(notice.id).kind,'information');assert.equal(f.workspace.listPushDeliveries().length,0,'diagnostic context does not enqueue a push');
 f.owner({id:'owned-rollover',state:'requested',scopeKey:'conversation:'+f.chat.id,oldProviderSessionId:'retained-session',sourceRunId:f.source.runId});
 f.reconcile();await f.hold(id);assert.equal(f.workspace.listNotificationPage({limit:100}).openActionCount,0,'context holds have no direct operator action');
});

test('UI002 communication recovery is quiet; outcome changes and restart retain one incident and push',async t=>{
 const f=quietRecoveryFixture(t),id=f.create();f.failure(id,'failed','permanent_failure');
 f.receipts.set(id,{activationId:id,targetAgentId:f.agent.id,state:'retrying',attemptCount:1,updatedAt:at,providerFailure:{recovery:'scheduled'}});
 f.ops.reconcileCommunicationFailureNotifications();assert.equal(f.notices().length,0);assert.equal(f.workspace.duePushDeliveries().length,0);
 f.failure(id);f.ops.reconcileCommunicationFailureNotifications();const notice=f.notices()[0];
 assert.match(notice.title,/Affected Agent.*Affected Chat/);assert.equal(notice.action.kind,'open_agent');assert.match(notice.body,/cannot confirm/);
 f.failure(id,'failed','permanent_failure');f.ops.reconcileCommunicationFailureNotifications();assert.equal(f.notices().length,1);assert.equal(f.notices()[0].id,notice.id);assert.equal(f.workspace.listPushDeliveries().length,1);
 f.reopen();f.ops.reconcileCommunicationFailureNotifications();assert.equal(f.notices()[0].id,notice.id);
 f.receipts.set(id,{activationId:id,targetAgentId:f.agent.id,state:'recovered',attemptCount:1,updatedAt:at});f.ops.reconcileCommunicationFailureNotifications();
 assert.equal(f.workspace.getNotification(notice.id).status,'resolved');assert.equal(f.workspace.nextPushDeliveryAt(),undefined);
 const sent=[];const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){sent.push(JSON.parse(payload));}},onWorkspaceEvents(){}});t.after(()=>manager.stop());await manager.drain();assert.deepEqual(sent,[]);
 f.failure(id);f.ops.reconcileCommunicationFailureNotifications();await manager.drain();assert.equal(sent.length,1);assert.notEqual(sent[0].notificationId,notice.id);assert.match(sent[0].url,/\/agents\/.*view=technical&focus=activation/);
 assert.equal(f.store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(id).state,'outcome_unknown','notification reconciliation never rewrites uncertain work');
});

test('UI002 Web Push rechecks stale snapshot eligibility immediately before each fake send',async t=>{
 const f=quietRecoveryFixture(t);
 const one=f.workspace.createNotification({kind:'decision',dedupeKey:'one',title:'One',body:'Answer one'},true);
 const two=f.workspace.createNotification({kind:'decision',dedupeKey:'two',title:'Two',body:'Answer two'},true);
 const sent=[];const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){sent.push(JSON.parse(payload));f.workspace.setNotificationStatus(two.id,'resolved',true);}},onWorkspaceEvents(){}});t.after(()=>manager.stop());
 await manager.drain();assert.deepEqual(sent.map(x=>x.notificationId),[one.id]);assert.equal(f.workspace.duePushDeliveries().length,0);assert.equal(f.workspace.nextPushDeliveryAt(),undefined);
});

test('UI002 retained outcome and retry-lineage aliases converge without a third push, including dismissal',async t=>{
 const f=quietRecoveryFixture(t),root=f.create(),successor=f.create();f.failure(root);f.failure(successor,'failed','permanent_failure');
 f.failures.get(root).supersededByRetry=true;f.failures.get(root).communicationEventId='same-message';f.failures.get(successor).communicationEventId='same-message';
 f.store.sqlite.prepare('INSERT INTO activation_delivery_retry_lineage VALUES(?,?,?,?,?)').run(root,successor,root,1,at);
 f.receipts.set('same-message',{activationId:successor,targetAgentId:f.agent.id,state:'failed',canRetry:true,attemptCount:2,updatedAt:at});
 for(const [id,state] of [[root,'outcome_unknown'],[successor,'permanent_failure']])f.workspace.createNotification({kind:'operational',category:'communication',severity:'urgent',dedupeKey:`communication-delivery:${id}:${state}`,projectId:f.project.id,agentId:f.agent.id,conversationId:f.chat.id,communicationEventId:'same-message',workContext:{kind:'activation',recordId:id,state,occurredAt:at},title:'Previous failure',body:'Earlier uncertain work retained'},true);
 assert.equal(f.workspace.listPushDeliveries().length,2);
 f.reopen();f.ops.reconcileCommunicationFailureNotifications();
 const notice=f.notices()[0];assert.equal(f.notices().length,1);assert.equal(notice.workContext.recordId,root);assert.equal(f.workspace.listPushDeliveries().length,2,'adoption cannot queue a third delivery');assert.equal(f.workspace.duePushDeliveries().length,1);
 f.workspace.setNotificationStatus(notice.id,'dismissed');f.reopen();f.ops.reconcileCommunicationFailureNotifications();assert.equal(f.notices().length,0);assert.equal(f.workspace.duePushDeliveries().length,0);
 f.receipts.set('same-message',{activationId:successor,targetAgentId:f.agent.id,state:'recovered',attemptCount:2,updatedAt:at});f.ops.reconcileCommunicationFailureNotifications();assert.ok(f.workspace.getNotification(notice.id).recoveredAt);
 assert.equal(f.store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(root).state,'outcome_unknown');
});

test('UI002 fake sender delivers one incident across unknown-to-permanent and restart',async t=>{
 const f=quietRecoveryFixture(t),id=f.create(),sent=[];
 const sender={async send(_subscription,payload){sent.push(JSON.parse(payload));}};
 let manager=new WebPushDeliveryManager({store:f.workspace,sender,onWorkspaceEvents(){}});t.after(()=>manager.stop());
 f.failure(id);f.ops.reconcileCommunicationFailureNotifications();await manager.drain();assert.equal(sent.length,1);
 f.failure(id,'failed','permanent_failure');f.ops.reconcileCommunicationFailureNotifications();await manager.drain();assert.equal(sent.length,1);
 await manager.stop();f.reopen();f.ops.reconcileCommunicationFailureNotifications();manager=new WebPushDeliveryManager({store:f.workspace,sender,onWorkspaceEvents(){}});
 await manager.drain();assert.equal(sent.length,1);assert.equal(f.notices()[0].id,sent[0].notificationId);
});

test('UI002 push reconciles canonical recovery before its first drain without recursive sends',async t=>{
 const f=quietRecoveryFixture(t),id=f.create(),sent=[];
 f.failure(id);f.ops.reconcileCommunicationFailureNotifications();const notice=f.notices()[0];
 f.receipts.set(id,{activationId:id,targetAgentId:f.agent.id,state:'recovered',attemptCount:1,updatedAt:at});
 let reconciliations=0;
 const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){sent.push(JSON.parse(payload));}},
  reconcileNotifications(){reconciliations++;f.ops.reconcileCommunicationFailureNotifications();manager.notify();},onWorkspaceEvents(){}});
 t.after(()=>manager.stop());await manager.drain();
 assert.equal(reconciliations,1);assert.deepEqual(sent,[]);assert.equal(f.workspace.getNotification(notice.id).status,'resolved');
 assert.equal(f.workspace.nextPushDeliveryAt(),undefined);assert.equal(f.store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(id).state,'outcome_unknown');
});

test('UI002 stopping a deferred push drain prevents dispatch',async t=>{
 const f=quietRecoveryFixture(t),id=f.create(),sent=[];f.failure(id);f.ops.reconcileCommunicationFailureNotifications();
 let reconciliations=0;
 const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){sent.push(payload);}},
  reconcileNotifications(){reconciliations++;},onWorkspaceEvents(){}});
 const draining=manager.drain();await manager.stop();await draining;
 assert.equal(reconciliations,0);assert.deepEqual(sent,[]);assert.equal(f.workspace.duePushDeliveries().length,1);
});

test('UI002 failed canonical reconciliation keeps push pending and reports its error',async t=>{
 const f=quietRecoveryFixture(t),id=f.create(),sent=[],errors=[];f.failure(id);f.ops.reconcileCommunicationFailureNotifications();
 const failure=new Error('Synthetic canonical read failure');
 const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){sent.push(payload);}},
  reconcileNotifications(){throw failure;},onReconciliationError(error){errors.push(error);},onWorkspaceEvents(){}});
 t.after(()=>manager.stop());await manager.drain();
 assert.deepEqual(sent,[]);assert.deepEqual(errors,[failure]);assert.equal(f.workspace.duePushDeliveries().length,1);
});

// The active projection is a read, not a cross-product mutation batch. Old
// browser notifications must not poison valid IDs or disclose foreign records.
test('active notification batches ignore stale and foreign IDs while preserving product authority',async t=>{
 const {createRequire}=await import('node:module');
 const require=createRequire(new URL('../../apps/server/package.json',import.meta.url));
 const {default:Fastify}=await import(require.resolve('fastify'));
 const {registerProductScope,rewriteProductUrl}=await import('../../apps/server/dist/product-scope.js');
 const {registerNotificationListRoute}=await import('../../apps/server/dist/routes/notifications.js');
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-active-notices-'));
 const store=new AgentStore(root),workspace=new WorkspaceStore(root),app=Fastify({rewriteUrl:rewriteProductUrl});
 t.after(async()=>{await app.close();workspace.close();store.close();rmSync(root,{recursive:true,force:true});});
 registerProductScope(app,store,workspace,()=>undefined);
 registerNotificationListRoute(app,{store,workspace,publishWorkspaceSince(){}});
 const create=(id,extra={})=>workspace.createNotification({kind:'operational',status:'open',dedupeKey:id,title:id,body:'fixture',...extra});
 const active=create('active'),resolved=create('resolved'),foreign=create('foreign',{branchId:'other-product'});
 workspace.setNotificationStatus(resolved.id,'resolved');
 const ids=[active.id,'missing',resolved.id,foreign.id,active.id];
 const request=async(url,notificationIds)=>app.inject({method:'POST',url,payload:{notificationIds}});
 const dev=await request('/api/notifications/active',ids);assert.equal(dev.statusCode,200,dev.body);
 assert.deepEqual(dev.json(),{activeNotificationIds:[active.id]});
 const branch=await request('/api/branches/engine/notifications/active',ids);assert.equal(branch.statusCode,200,branch.body);
 assert.deepEqual(branch.json(),{activeNotificationIds:[foreign.id]});
 assert.equal(workspace.getNotification(foreign.id).status,'open');
 assert.equal((await request('/api/notifications/active',Array(101).fill('missing'))).statusCode,400);
 assert.equal((await request('/api/notifications/active',[null])).statusCode,400);
 assert.deepEqual((await request('/api/notifications/active',[])).json(),{activeNotificationIds:[]});
});

test('workspace pulse compaction preserves notification authority and the exact replay cursor', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'ponderosa-workspace-pulses-'));
  let workspace = new WorkspaceStore(root);
  t.after(() => { workspace.close(); rmSync(root, {recursive:true, force:true}); });
  const notice = workspace.createNotification({dedupeKey:'compaction-test',kind:'operational',
    category:'system',status:'open',severity:'attention',title:'Evidence retained',body:'Synthetic fixture'},false);
  const start = workspace.cursor();
  workspace.close();
  const file = path.join(root, 'workspace-events.jsonl');
  appendFileSync(file, Array.from({length:12_000}, (_,i) => JSON.stringify({
    id:start+i+1,ts:at,event:{type:'provider_status_changed',engineId:'codex'},
  })+'\n').join(''));
  workspace = new WorkspaceStore(root);
  const cursor = start+12_000;
  assert.equal(workspace.cursor(), cursor);
  assert.equal(workspace.getNotification(notice.id)?.title, 'Evidence retained');
  const replay = workspace.readSince(cursor-5000);
  assert.equal(replay.length, 5000);
  assert.equal(replay[0].id, cursor-4999);
  assert.equal(replay.at(-1).id, cursor);
  assert.equal(readFileSync(file,'utf8').split('provider_status_changed').length-1, 5000);
  assert.equal(workspace.append({type:'provider_status_changed'}).id, cursor+1);
});

test('repeated scheduler admission faults log and notify once before recovery', async t => {
  let failing=true;
  const health=[], errors=[];
  const store={
    pruneSettledOutboxes(){}, maintainCommunicationV4NextRunDeliveries(){},
    expireDue(){if(failing)throw Error('Controlled scheduler fault');},
    recoverExpiredRuns(){}, claimOutbox:()=>[], activeRunCount:()=>0,
  };
  const scheduler=new CoordinationV3Scheduler(store,async()=>{throw Error('Unexpected dispatch');},{
    workerId:'fault-fixture',maxConcurrentRuns:0,pollMs:10,
    onPassError:error=>errors.push(error.message),
    onPassHealthChanged:healthy=>health.push(healthy),
  });
  t.after(()=>scheduler.stop());
  scheduler.start();
  await until(()=>health.includes(false),'scheduler failure notice');
  assert.deepEqual(health,[false]);
  assert.deepEqual(errors,['Controlled scheduler fault','Controlled scheduler fault']);
  failing=false;
  await until(()=>health.includes(true),'scheduler recovery notice');
  assert.deepEqual(health,[false,true]);
});

test('a deletion between candidate paging and publication closes the old notice without recreation', async t => {
 const f = notifications(t), source = f.add('p','retiring'), live = f.add('p','surviving');
 const old = f.stale('p',source.id);
 const run = f.ops.scheduleCoordinationAttentionNotifications('p');
 // The project scan has taken the first page and yielded before inspection.
 await immediate();
 source.retired = true;
 await Promise.all([run,f.ops.scheduleCoordinationAttentionNotifications('p')]);
 assert.equal(f.workspace.getNotification(old.id).status,'resolved');
 assert.equal(f.notice(source.id),undefined);
 assert.equal(f.notice(live.id)?.status,'open');
 assert.deepEqual(f.workspace.activeNotificationIds([old.id,f.notice(live.id).id]),[f.notice(live.id).id]);
});

test('deleted Chat attention history reconciles at startup while live Core and Branches actions keep their counts', fixtureTestOptions, async t => {
 let store;
 await withFixture(t,async f => {
  const project=store.createProject({label:'Mixed legacy project',hostPath:f.root,defaultEngine:'codex'});
  const removed=store.createConversation(project.id,{title:'Retired notification source'});
  const owner=await f.createIdleAgent(removed,'Retired owner');
  const surviving=store.createConversation(removed.projectId,{title:'Surviving Chat'});
  const liveWorker=await f.createIdleAgent(surviving,'Live worker');
  const branch=f.ok(await f.api('POST','/api/branches',{name:'Live workflow',idempotencyKey:randomUUID()}));
  const workflow=f.ok(await f.api('POST',`/api/branches/${branch.id}/chats`,{label:'Workflow Chat',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
  const retiredJoin=randomUUID(), retiredRequest=randomUUID(), liveRequest=randomUUID();
  const populate=store.sqlite.transaction(()=>{
   store.sqlite.prepare(`INSERT INTO coordination_joins
    (id,project_id,conversation_id,owner_agent_id,mode,quorum,satisfying_outcomes_json,state,created_at,updated_at,terminal_at)
    VALUES(?,?,?,?,'all',1,'["completed"]','impossible',?,?,?)`).run(retiredJoin,removed.projectId,removed.id,owner.id,at,at,at);
   const insert=store.sqlite.prepare(`INSERT INTO coordination_requests
    (id,project_id,conversation_id,requester_agent_id,recipient_agent_id,payload_json,state,lifetime_kind,created_at,updated_at,terminal_at)
    VALUES(?,?,?,?,?,'{"text":"Review synthetic work"}','failed','indefinite',?,?,?)`);
   insert.run(retiredRequest,removed.projectId,removed.id,owner.id,owner.id,at,at,at);
   insert.run(liveRequest,surviving.projectId,surviving.id,owner.id,liveWorker.id,at,at,at);
  });
  populate();
  const coordination=()=>new CoordinationV3Store(store.sqlite);
  assert.equal(coordination().coordinationAttentionSourceStatus('join',removed.projectId,retiredJoin),'eligible');
  const markAgentCleanup=store.markAgentDeletionServerCleanupComplete;
  let intermediate;
  store.markAgentDeletionServerCleanupComplete=function(id){
   intermediate=coordination().coordinationAttentionSourceStatus('join',removed.projectId,retiredJoin);
   return markAgentCleanup.call(this,id);
  };
  const removal=f.ok(await f.api('DELETE',`/api/conversations/${removed.id}`,{expectedAgentIds:[owner.id]}));
  assert.equal(intermediate,'deleting','Agent cleanup happens while the Chat receipt is still pending');
  assert.equal(removal.deleted,true);
  assert.ok(store.getConversationDeletionReceipt(removed.id).canonicalDeletionCompleted);
  assert.equal(coordination().getJoin(retiredJoin).state,'impossible');
  assert.equal(coordination().getRequest(retiredRequest).state,'failed');
  assert.equal(coordination().coordinationAttentionSourceStatus('join',removed.projectId,retiredJoin),'retired');
  assert.equal(coordination().coordinationAttentionSourceStatus('request',removed.projectId,retiredRequest),'retired');
  assert.equal(coordination().coordinationAttentionSourceStatus('request',surviving.projectId,liveRequest),'eligible');
  const local = [...coordination().coordinationAttentionCandidatePages(removed.projectId,10)].flat();
  assert.deepEqual(local.map(x=>x.recordId),[liveRequest]);

  const storeReceiptId=store.sqlite.prepare("SELECT id FROM agent_deletion_receipts WHERE project_id=? AND server_cleanup_completed=1").get(removed.projectId).id;
  const receipt=store.sqlite.prepare(`INSERT INTO conversation_deletion_receipts
   (conversation_id,project_id,removal_started,canonical_deletion_completed,storage_cleanup_completed,server_cleanup_completed,created_at,updated_at,completed_at)
   VALUES(?,?,1,1,1,1,?,?,?)`);
  const historical=store.sqlite.prepare(`INSERT INTO coordination_requests
   (id,project_id,conversation_id,requester_agent_id,recipient_agent_id,payload_json,state,lifetime_kind,created_at,updated_at,terminal_at)
   VALUES(?,?,?,?,?,'{}','failed','indefinite',?,?,?)`);
  store.sqlite.transaction(()=>{
   for(let i=0;i<20_000;i++){
    const id='startup-history-'+i;
    receipt.run(id,project.id,at,at,at);
    historical.run(id,project.id,id,owner.id,liveWorker.id,at,at,at);
   }
   store.sqlite.prepare("DELETE FROM coordination_attention_changes WHERE target_id GLOB 'startup-history-*'").run();
  })();
  await f.shutdownProduct();
  const ws=new WorkspaceStore(f.dataDir);
  const note=(key,details)=>ws.createNotification({kind:'operational',status:'open',category:'coordination',
   severity:'attention',dedupeKey:key,title:'Retained attention',body:'Synthetic historical action',...details});
  const obsolete=[['join',retiredJoin,'impossible'],['request',retiredRequest,'failed']].map(([kind,id,state])=>
   note(`coordination-attention:legacy:${id}`,{projectId:removed.projectId,
    workContext:{kind,recordId:id,state,occurredAt:at}}));
  const branchAction=note('workflow-fixture',{projectId:workflow.projectId,conversationId:workflow.id,branchId:branch.id});
  const decision=ws.createDecision({projectId:surviving.projectId,conversationId:surviving.id,agentId:liveWorker.id,
   runId:'pending-fixture',mode:'text',question:'What should happen next?',options:[],allowOther:true,blocking:true,idempotencyKey:randomUUID()});
  const decisionNotice=note(`decision:${decision.id}`,{projectId:surviving.projectId,conversationId:surviving.id,agentId:liveWorker.id,
   decision:{id:decision.id,status:'pending',mode:'text',options:[],allowOther:true}});
  const pendingCleanup=note('agent-deletion:pending-fixture:cleanup-pending',{category:'system',projectId:surviving.projectId});
  const completedAgentReceipt=storeReceiptId;
  const completedCleanup=note(`agent-deletion:${completedAgentReceipt}:cleanup-pending`,{category:'system',projectId:surviving.projectId});
  ws.close();
  const storage = disableOldAttentionCache(t, () => true);
  let scopesProbed=0, ended=false;
  const candidatePages=CoordinationV3Store.prototype.coordinationAttentionCandidatePages;
  t.mock.method(CoordinationV3Store.prototype,'coordinationAttentionCandidatePages',function*(...args){
   for(const page of candidatePages.apply(this,args)){
    if(args[0]===project.id && args[2]===undefined)scopesProbed++;
    yield page;
   }
   if(args[0]===project.id && args[2]===undefined)ended=true;
  });
  const startup=performance.now();
  await f.restartAfterProductShutdown();
  const first=f.ok(await f.api('GET','/api/notifications'));
  assert.ok(Array.isArray(first.items));
  assert.equal(ended,false,'the mounted Engine serves before the historical sweep completes');
  assert.ok(scopesProbed<200);
  t.diagnostic(JSON.stringify({mountedFirstReadMs:Math.round(performance.now()-startup),scopesProbed,ended}));
  const check=async()=>{
   await until(async()=>{
    const page=f.ok(await f.api('GET','/api/notifications'));
    return !page.items.some(item=>obsolete.some(stale=>stale.id===item.id)) &&
      page.items.some(item=>item.workContext?.recordId===liveRequest);
   },'independent retained closure and live action');
   const paths=['/api/notifications','/api/branches/engine/notifications'];
   for(const [index,url] of paths.entries()){
    const page=f.ok(await f.api('GET',url));
    assert.ok(page.items.every(item=>!obsolete.some(stale=>stale.id===item.id)));
    assert.ok(page.items.every(item=>![retiredJoin,retiredRequest].includes(item.workContext?.recordId)));
    assert.equal(page.openActionCount,page.items.filter(item=>item.kind==='operational'&&item.status==='open').length);
    assert.equal(page.unacknowledgedActionCount,page.openActionCount);
    const projection=f.ok(await f.api('POST',url+'/projection',{projectIds:[],conversationIds:[]}));
    assert.equal(projection.workspace.importantCount,page.unacknowledgedActionCount);
    if(index===0){
     assert.ok(page.items.some(item=>item.workContext?.recordId===liveRequest));
     assert.ok(page.items.some(item=>item.id===decisionNotice.id));
     assert.ok(page.items.some(item=>item.id===pendingCleanup.id && item.kind==='information'));
    }else assert.ok(page.items.some(item=>item.id===branchAction.id && item.kind==='information'));
   }
  };
  await check();
  await f.reopen();
  await check();
  await f.shutdownProduct();
  const retained=new WorkspaceStore(f.dataDir);
  try {
   for(const stale of [...obsolete,completedCleanup])assert.equal(retained.getNotification(stale.id).status,'resolved');
   assert.equal(retained.getDecision(decision.id).status,'pending');
   assert.equal(storage.attempted,0,'startup never allocates or accesses candidate cache storage');
  } finally { retained.close(); }
 },{startDrained:true,storeFactory:path=>(store=new AgentStore(path))});
});

test('attention pages seek within one Project across foreign history and timestamp ties', t => {
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-attention-query-plan-'));
 const store=new AgentStore(root);
 t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
 const createProject=label=>store.createProject({label,hostPath:root,defaultEngine:'codex'});
 const local=createProject('Requested Project'), foreign=createProject('Other Project');
 const insertRequest=store.sqlite.prepare(`INSERT INTO coordination_requests
  (id,project_id,requester_agent_id,recipient_agent_id,payload_json,state,lifetime_kind,created_at,updated_at,terminal_at)
  VALUES(?,?,'owner','worker','{}','failed','indefinite',?,?,?)`);
 const insertJoin=store.sqlite.prepare(`INSERT INTO coordination_joins
  (id,project_id,owner_agent_id,mode,quorum,satisfying_outcomes_json,state,created_at,updated_at,terminal_at)
  VALUES(?,?,'owner','all',1,'["completed"]','impossible',?,?,?)`);
 const newer='2026-10-23T00:00:00.000Z';
 store.sqlite.transaction(()=>{
  for(let i=0;i<6000;i++){
   const stamp=i%2?newer:at;
   insertRequest.run('foreign-r-'+i,foreign.id,stamp,stamp,stamp);
   insertJoin.run('foreign-j-'+i,foreign.id,stamp,stamp,stamp);
  }
  for(let i=0;i<250;i++){
   const suffix=String(i).padStart(3,'0');
   insertRequest.run('r-'+suffix,local.id,at,at,at);
   insertJoin.run('j-'+suffix,local.id,at,at,at);
  }
 })();
 const db=store.sqlite, prepare=db.prepare, plans=new Map();
 db.prepare=function(sql){
  const statement=prepare.call(this,sql);
  if(!sql.includes('_attention_scope'))return statement;
  const method=sql.startsWith('SELECT json_array')?'get':'all';
  return {[method](params){
   if(!plans.has(sql))plans.set(sql,prepare.call(db,'EXPLAIN QUERY PLAN '+sql).all(params).map(row=>row.detail));
   return statement[method](params);
  }};
 };
 try{
  const coordination=new CoordinationV3Store(db);
  const pages=[...coordination.coordinationAttentionCandidatePages(local.id,200)];
  const sizes=pages.map(page=>page.length), records=pages.flat();
  assert.ok(records.every(item=>item.projectId===local.id));
  assert.deepEqual(sizes,[200,50,200,50]);
  assert.deepEqual(records.map(record=>record.recordId),['r','j'].flatMap(kind=>
   Array.from({length:250},(_,i)=>kind+'-'+String(249-i).padStart(3,'0'))));
  const details=[...plans.values()].flat();
  for(const kind of ['requests','joins']){
   const seek='SEARCH work USING INDEX coordination_'+kind+'_attention_scope (project_id=? AND <expr>';
   assert.ok(details.some(row=>row.includes(seek+'>?)')),details.join('\n'));
   assert.ok(details.some(row=>row.includes(seek+'=?)')),details.join('\n'));
  }
  assert.ok(!details.some(row=>/^SCAN work|^USE TEMP B-TREE/u.test(row)),details.join('\n'));
  t.diagnostic(JSON.stringify({foreignCandidates:12000,inScopeCandidates:500,pageSizes:sizes,plans:[...new Set(details)]}));

  // Historical project-level Agents predate the current required Chat.
  const retiredOwner=randomUUID();
  db.prepare(`INSERT INTO agent_deletion_tombstones(agent_id,project_id,tombstone_name,created_at)
    VALUES(?,?,?,?)`).run(retiredOwner,local.id,'historical-fixture',at);
  const chat=store.createConversation(local.id,{title:'Surviving recipient Chat'});
  const liveRecipient=store.createAgent(local.id,{title:'Live recipient',engine:'codex',conversationId:chat.id});
  const insertChatless=db.prepare(`INSERT INTO coordination_requests
    (id,project_id,requester_agent_id,recipient_agent_id,payload_json,state,lifetime_kind,created_at,updated_at,terminal_at)
    VALUES(?,?,?,?,'{}','failed','indefinite',?,?,?)`);
  insertChatless.run('retired-chatless',local.id,retiredOwner,'absent',at,at,at);
  insertChatless.run('surviving-chatless',local.id,retiredOwner,liveRecipient.id,at,at,at);
  assert.equal(coordination.coordinationAttentionSourceStatus('request',local.id,'retired-chatless'),'retired');
  assert.equal(coordination.coordinationAttentionSourceStatus('request',local.id,'surviving-chatless'),'eligible');
  const remaining=[...coordination.coordinationAttentionCandidatePages(local.id,200)].flat();
  assert.ok(remaining.some(record=>record.recordId==='surviving-chatless'));
  assert.ok(!remaining.some(record=>record.recordId==='retired-chatless'));
 } finally { db.prepare=prepare; }
});

test('retired notice pages rotate Projects and publish only an ownerless refresh for the closed items', async t => {
 const f=notifications(t), retired=[];
 for(let i=0;i<205;i++){
  const source=f.add('p','p-retired-'+i);
  source.retired=true;
  retired.push(f.stale('p',source.id));
 }
 const foreign=f.stale('q','q-retired');
 f.add('q','q-retired').retired=true;
 f.ops.reconcileOperationalActionClassification();
 assert.equal(f.ops.reconcileNotificationPushEligibility(foreign),'suppress');
 assert.equal(f.workspace.getNotification(foreign.id).kind,'operational','receipt reconciliation owns the retirement');
 const cursor=f.workspace.cursor(), closed=[];
 let other;
 f.onResolve=notice=>{
  closed.push(notice.id);
  if(notice.id===retired[0].id){
   other=f.ops.scheduleCoordinationAttentionNotifications('q');
   // Acknowledge the item already selected by the iterator before its read.
   setImmediate(()=>f.workspace.acknowledgeNotifications([retired[1].id]));
  }
 };
 await f.ops.scheduleCoordinationAttentionNotifications('p');
 await other;
 assert.equal(closed.length,206);
 assert.ok(closed.indexOf(foreign.id)<closed.indexOf(retired[200].id));
 assert.ok([...retired,foreign].every(notice=>f.workspace.getNotification(notice.id).status==='resolved'));
 assert.ok(f.workspace.getNotification(retired[1].id).acknowledgedAt);
 const refreshes=f.workspace.readSince(cursor).map(e=>e.event).filter(e=>!e.notificationId&&e.action==='resolved');
 assert.equal(refreshes.length,3,'one payload-free invalidation for each Project page with changes');
 assert.ok(refreshes.every(event=>JSON.stringify(event)===JSON.stringify({type:'notification_changed',action:'resolved'})));
});

for(const shape of ['shared Chat','distinct Chats','Chatless recipients']){
 test('exact routine attention bypasses 20,000 retired records in '+shape,async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'ponderosa-attention-changes-'));
  let store=new AgentStore(root), workspace=new WorkspaceStore(root);
  const project=store.createProject({label:'Current Project',hostPath:root,defaultEngine:'codex'});
  const chat=store.createConversation(project.id,{title:'Current Chat'});
  const owner=store.createAgent(project.id,{title:'Recovery owner',engine:'codex',conversationId:chat.id});
  const worker=store.createAgent(project.id,{title:'Worker',engine:'codex',conversationId:chat.id});
  const historicOwner=randomUUID(), db=store.sqlite;
  const add=db.prepare(`INSERT INTO coordination_requests
   (id,project_id,conversation_id,requester_agent_id,recipient_agent_id,payload_json,state,lifetime_kind,created_at,updated_at,terminal_at)
   VALUES(?,?,?,?,?,'{"text":"Disposable failure"}','failed','indefinite',?,?,?)`);
  const receipt=db.prepare(`INSERT INTO conversation_deletion_receipts
   (conversation_id,project_id,removal_started,canonical_deletion_completed,storage_cleanup_completed,server_cleanup_completed,created_at,updated_at,completed_at)
   VALUES(?,?,1,1,1,1,?,?,?)`);
  db.transaction(()=>{
   if(shape==='shared Chat')receipt.run('removed',project.id,at,at,at);
   if(shape==='Chatless recipients')db.prepare(`INSERT INTO agent_deletion_tombstones(agent_id,project_id,tombstone_name,created_at)
    VALUES(?,?,?,?)`).run(historicOwner,project.id,'historical-fixture',at);
   for(let i=0;i<20_000;i++){
    const id='retired-'+String(i).padStart(5,'0');
    if(shape==='distinct Chats')receipt.run(id,project.id,at,at,at);
    add.run(id,project.id,shape==='Chatless recipients'?null:shape==='shared Chat'?'removed':id,
     historicOwner,shape==='Chatless recipients'?'recipient-'+id:worker.id,at,at,at);
   }
   for(let i=0;i<201;i++)add.run('internal-'+i,project.id,chat.id,owner.id,worker.id,at,at,at);
   // Model pre-upgrade history. 0068 does not seed its queue from history.
   db.exec('DELETE FROM coordination_attention_changes');
  })();

  let coordination, ops, scopeSeeks=0, exactReads=0, ownerQueries=0, retiredReads=0, scansDuringRepair=0;
  const errors=[];
  const bind=()=>{
   coordination=new CoordinationV3Store(store.sqlite);
   const prepare=store.sqlite.prepare;
   store.sqlite.prepare=function(sql){
    const statement=prepare.call(this,sql);
    if(sql.startsWith('SELECT json_array')&&sql.includes('_attention_scope')){
     return {get(params){scopeSeeks++;return statement.get(params);}};
    }
    if(sql.includes('INDEXED BY coordination_')&&/(_attention_requester|_attention_chatless_recipient|_attention_owner)/u.test(sql)){
     return {all(...params){ownerQueries++;return statement.all(...params);}};
    }
    return statement;
   };
   const exact=coordination.coordinationAttentionCandidate.bind(coordination);
   coordination.coordinationAttentionCandidate=(...args)=>{exactReads++;return exact(...args);};
   const status=coordination.coordinationAttentionSourceStatus.bind(coordination);
   coordination.coordinationAttentionSourceStatus=(...args)=>{if(args[2].startsWith('retired-'))retiredReads++;return status(...args);};
   ops=createOperationalNotifications({store,workspace,coordinationV3:coordination,publishWorkspaceSince(){},logError(meta){errors.push(meta.err);}});
   // Only synthetic ownerless controls need a trace. Internally handled
   // candidates should never reach the Work graph.
   ops.agentWorkProjection.inspect=({focusId})=>{
    const id=focusId.slice(8);
    scansDuringRepair++;
    return {items:[{id:focusId,recordId:id,kind:'request',state:'failed',
     agentIds:[worker.id],recipientAgentId:worker.id,updatedAt:at}],
    traces:[{id:'trace:'+id,itemIds:[focusId],agentIds:[worker.id]}]};
   };
  };
  t.after(async()=>{await ops?.stopCoordinationAttentionNotifications();workspace.close();store.close();rmSync(root,{recursive:true,force:true});});
  bind();
  const note=id=>workspace.getNotificationByDedupeKey('coordination-attention:request:'+id);
  const old=workspace.createNotification({kind:'operational',status:'open',category:'coordination',severity:'attention',
   title:'Retained attention',body:'Historical failure',projectId:project.id,dedupeKey:'coordination-attention:legacy:fixture',
   workContext:{kind:'request',recordId:'retired-00000',state:'failed',occurredAt:at}});
  const reset=()=>{scopeSeeks=0;exactReads=0;ownerQueries=0;retiredReads=0;};
  const counts=()=>({scopeSeeks,exactReads,ownerQueries,retiredReads});
  const wake=async(label,want)=>{
   reset();
   const before=workspace.cursor(), start=performance.now();
   await ops.scheduleCoordinationAttentionNotifications(project.id);
   t.diagnostic(JSON.stringify({shape,label,...counts(),writes:workspace.cursor()-before,ms:Math.round(performance.now()-start)}));
   assert.deepEqual(counts(),want);
   assert.equal(workspace.cursor(),before);
  };
  const retireClosure=performance.now();
  await ops.scheduleCoordinationAttentionNotifications(project.id);
  assert.equal(workspace.getNotification(old.id)?.status,'resolved');
  assert.deepEqual(counts(),{scopeSeeks:0,exactReads:0,ownerQueries:0,retiredReads:1});
  t.diagnostic(JSON.stringify({shape,closureBeforeRepairMs:Math.round(performance.now()-retireClosure),...counts()}));

  const open=(requestId,requesterAgentId)=>coordination.coordinate({
   projectId:project.id,conversationId:chat.id,...(requesterAgentId?{requesterAgentId}:{}),
   actorScope:requesterAgentId?'agent:'+requesterAgentId:'user:local-operator',idempotencyKey:randomUUID(),
   requests:[{requestId,recipientAgentId:worker.id,lifetime:{kind:'indefinite'},payload:{text:'Fixture work'}}],
  },at);
  const fail=id=>coordination.updateRequest({requestId:id,updateId:randomUUID(),kind:'failed',
   actor:{kind:'agent',id:worker.id},payload:{text:'Fixture failure'},now:at});
  for(const n of [1,2]){
   await wake('unchanged '+n,{scopeSeeks:0,exactReads:0,ownerQueries:0,retiredReads:0});
   const room=store.createConversation(project.id,{title:'Unrelated Chat '+n});
   store.createAgent(project.id,{title:'Unrelated Agent '+n,engine:'codex',conversationId:room.id});
   await wake('unrelated creation '+n,{scopeSeeks:0,exactReads:0,ownerQueries:3,retiredReads:0});
   const id='ordinary-failure-'+n;
   open(id,owner.id);
   assert.equal(fail(id).state,'failed');
   await wake('terminal transition '+n,{scopeSeeks:0,exactReads:1,ownerQueries:0,retiredReads:0});
  }
  assert.equal(scansDuringRepair,0);

  open('rolled-back-failure',owner.id);
  assert.throws(db.transaction(()=>{fail('rolled-back-failure');throw Error('rollback');}),/rollback/u);
  assert.equal(coordination.getRequest('rolled-back-failure')?.state,'open');
  assert.deepEqual(coordination.coordinationAttentionChanges(project.id,0,200),[]);
  open('coalesced-failure',owner.id);fail('coalesced-failure');
  const prior=coordination.coordinationAttentionChanges(project.id,0,200)[0];
  db.prepare("UPDATE coordination_requests SET updated_at=updated_at WHERE id=?").run('coalesced-failure');
  coordination.acknowledgeCoordinationAttentionChange(project.id,prior.sequence);
  const [latest]=coordination.coordinationAttentionChanges(project.id,0,200);
  assert.equal(latest.targetId,'coalesced-failure');
  assert.ok(latest.sequence>prior.sequence);
  await ops.scheduleCoordinationAttentionNotifications(project.id);

  const changingOwner=store.createAgent(project.id,{title:'Changing owner',engine:'codex',conversationId:chat.id});
  open('becomes-actionable',changingOwner.id);
  fail('becomes-actionable');
  await ops.scheduleCoordinationAttentionNotifications(project.id);
  assert.equal(note('becomes-actionable'),undefined);
  reset();
  assert.ok(store.deleteAgent(changingOwner.id));
  await ops.scheduleCoordinationAttentionNotifications(project.id);
  assert.equal(note('becomes-actionable')?.status,'open');
  assert.deepEqual(counts(),{scopeSeeks:0,exactReads:0,ownerQueries:3,retiredReads:0});

  // Write two native terminal outcomes at the same timestamp during delivery.
  open('during-drain-1');open('during-drain-2');fail('during-drain-1');
  const inspect=ops.agentWorkProjection.inspect.bind(ops.agentWorkProjection);
  let injected=false;
  ops.agentWorkProjection.inspect=input=>{
   if(input.focusId==='request:during-drain-1'&&!injected){injected=true;fail('during-drain-2');}
   return inspect(input);
  };
  await ops.scheduleCoordinationAttentionNotifications(project.id);
  assert.equal(note('during-drain-2')?.status,'open');

  // Stop the yielding repair and retain changes that never got a wake.
  reset();
  const interrupted=ops.reconcileCoordinationAttentionNotifications();
  await until(()=>scopeSeeks>0,'repair has started');
  if(shape!=='shared Chat')assert.ok(scopeSeeks<20_000);
  open('before-restart');fail('before-restart');
  assert.ok(coordination.coordinationAttentionChanges(project.id,0,100).some(c=>c.targetId==='before-restart'));
  open('missed-change');fail('missed-change');
  const missing=coordination.coordinationAttentionChanges(project.id,0,100).find(c=>c.targetId==='missed-change');
  coordination.acknowledgeCoordinationAttentionChange(project.id,missing.sequence);
  await ops.stopCoordinationAttentionNotifications();
  await interrupted;
  workspace.close();store.close();
  store=new AgentStore(root);workspace=new WorkspaceStore(root);bind();reset();
  const inspectAfterRestart=ops.agentWorkProjection.inspect.bind(ops.agentWorkProjection);
  ops.agentWorkProjection.inspect=input=>{
   if(input.focusId==='request:missed-change')assert.equal(note('before-restart')?.status,'open');
   return inspectAfterRestart(input);
  };
  let finished=false;
  const start=performance.now();
  const repair=ops.reconcileCoordinationAttentionNotifications().then(()=>{finished=true;});
  await ops.scheduleCoordinationAttentionNotifications(project.id);
  assert.equal(note('before-restart')?.status,'open');
  assert.equal(finished,false);
  const routineWakeComplete={...counts(),ms:Math.round(performance.now()-start)};
  assert.ok(routineWakeComplete.scopeSeeks<20);
  await repair;
  assert.equal(note('missed-change')?.status,'open');
  t.diagnostic(JSON.stringify({shape,routineWakeComplete,finishedRepair:{...counts(),ms:Math.round(performance.now()-start)}}));
  assert.equal(retiredReads,0);
  assert.ok(scopeSeeks>=(shape==='shared Chat'?1:20_000));
  assert.deepEqual(errors,[]);
 });
}

test('historical repair progresses while another Project keeps producing exact changes', async t => {
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-attention-repair-liveness-'));
 const store=new AgentStore(root), workspace=new WorkspaceStore(root);
 const coordination=new CoordinationV3Store(store.sqlite);
 const errors=[];
 const ops=createOperationalNotifications({store,workspace,coordinationV3:coordination,
  publishWorkspaceSince(){},logError(meta){errors.push(meta.err);}});
 t.after(async()=>{
  await ops.stopCoordinationAttentionNotifications();
  workspace.close();store.close();rmSync(root,{recursive:true,force:true});
 });
 const setup=title=>{
  const project=store.createProject({label:title,hostPath:root,defaultEngine:'codex'});
  const chat=store.createConversation(project.id,{title});
  const owner=store.createAgent(project.id,{title:'Owner',engine:'codex',conversationId:chat.id});
  const worker=store.createAgent(project.id,{title:'Worker',engine:'codex',conversationId:chat.id});
  return {project,chat,owner,worker};
 };
 const quiet=setup('Quiet Project'), busy=setup('Busy Project');
 const fail=({project,chat,worker},id,owner)=>{
  coordination.coordinate({projectId:project.id,conversationId:chat.id,
   ...(owner?{requesterAgentId:owner.id}:{}),actorScope:owner?'agent:'+owner.id:'user:local-operator',
   idempotencyKey:randomUUID(),requests:[{requestId:id,recipientAgentId:worker.id,
    lifetime:{kind:'indefinite'},payload:{text:'Fixture work'}}]},at);
  assert.equal(coordination.updateRequest({requestId:id,updateId:randomUUID(),kind:'failed',
   actor:{kind:'agent',id:worker.id},payload:{text:'Fixture failure'},now:at}).state,'failed');
 };
 const note=id=>workspace.getNotificationByDedupeKey('coordination-attention:request:'+id);
 const ack=coordination.acknowledgeCoordinationAttentionChange.bind(coordination);
 const clearMarkers=projectId=>{
  for(const change of coordination.coordinationAttentionChanges(projectId,0,200))ack(projectId,change.sequence);
 };
 clearMarkers(quiet.project.id);
 clearMarkers(busy.project.id);
 fail(quiet,'missing-marker');
 clearMarkers(quiet.project.id);
 fail(busy,'busy-0',busy.owner);

 const arrivals=257;
 let acknowledged=0, whenRepaired;
 const create=workspace.createNotification.bind(workspace);
 workspace.createNotification=(input,...args)=>{
  if(input.workContext?.recordId==='missing-marker'&&whenRepaired===undefined){
   whenRepaired={acknowledged,pending:coordination.coordinationAttentionPendingProjects().includes(busy.project.id)};
  }
  return create(input,...args);
 };
 coordination.acknowledgeCoordinationAttentionChange=(projectId,sequence)=>{
  ack(projectId,sequence);
  if(projectId!==busy.project.id)return;
  acknowledged++;
  if(acknowledged<arrivals)fail(busy,'busy-'+acknowledged,busy.owner);
 };
 const repair=ops.reconcileCoordinationAttentionNotifications();
 await repair;
 await ops.scheduleCoordinationAttentionNotifications(busy.project.id);
 assert.equal(note('missing-marker')?.status,'open');
 t.diagnostic(JSON.stringify({whenRepaired,acknowledged}));
 assert.ok(whenRepaired?.pending&&whenRepaired.acknowledged<arrivals,
  'the quiet action is repaired before the busy producer stops');
 assert.equal(acknowledged,arrivals);
 assert.deepEqual(coordination.coordinationAttentionPendingProjects(),[]);

 ops.startCoordinationAttentionNotifications();
 await ops.reconcileCoordinationAttentionNotifications();
 fail(quiet,'missed-wake');
 const waitStarted=performance.now();
 await until(()=>note('missed-wake')?.status==='open'&&coordination.coordinationAttentionPendingProjects().length===0,
  'durable marker recovers without an explicit wake',4000);
 t.diagnostic(JSON.stringify({missedWakeRecoveredMs:Math.round(performance.now()-waitStarted)}));
 const page=workspace.listNotificationPage({limit:10});
 assert.equal(page.openActionCount,0);
 assert.equal(page.unreadUpdateCount,2);
 assert.deepEqual(errors,[]);
});

test('a held Request push rechecks the exact action before dispatch and after acknowledgement', async t => {
 const f=notifications(t),request=f.add('p','held-request');
 request.requesterAgentId='p-owner';
 request.state='open';
 request.hold={activationId:'exact-held-activation',retryable:true,recoveryKey:'hold'};
 f.workspace.putPushSubscription({deviceId:'fixture',endpoint:'https://invalid.example/push',
  expirationTime:null,keys:{p256dh:'sample',auth:'sample'}});
 const create=()=>f.ops.createOperationalNotification({
  dedupeKey:'held-fixture',title:'Exact peer handoff',body:'Review the original Request',
  category:'coordination',severity:'attention',projectId:'p',conversationId:'p-chat',agentId:'p-worker',
  workContext:{kind:'request',recordId:request.id,state:request.state,occurredAt:at},
 });
 const initial=create();
 assert.equal(initial.kind,'operational');
 assert.equal(initial.heldContextRequestId,request.id);
 const sent=[];
 let finishDuringSend=false;
 const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_sub,payload){
  sent.push(JSON.parse(payload).notificationId);
  if(finishDuringSend) request.recoverySuccessorRequestId='during-send';
 }},notificationPushEligibility:f.ops.isNotificationPushCurrent,onWorkspaceEvents(){}});
 t.after(()=>manager.stop());
 request.recoverySuccessorRequestId='a newer Request';
 assert.equal(f.ops.isNotificationPushCurrent(initial),false);
 await manager.drain();
 assert.deepEqual(sent,[]);
 assert.deepEqual(f.workspace.activeNotificationIds([initial.id]),[]);
 assert.equal(f.workspace.listNotificationPage({limit:10}).unreadUpdateCount,1);
 assert.equal(f.workspace.duePushDeliveries().length,0);
 request.recoverySuccessorRequestId=undefined;
 assert.equal(create().id,initial.id);
 assert.equal(f.workspace.duePushDeliveries().length,1);
 finishDuringSend=true;
 await manager.drain();
 assert.deepEqual(sent,[initial.id]);
 assert.equal(f.workspace.getNotification(initial.id).kind,'information');
 assert.deepEqual(f.workspace.activeNotificationIds([initial.id]),[]);
 request.recoverySuccessorRequestId=undefined;
 assert.equal(create().id,initial.id);
 await manager.drain();
 assert.deepEqual(sent,[initial.id],'a prior accepted push is not repeated');
 request.hold.retryable=false;
 assert.equal(create().kind,'information','review-only hold has no retry');
 assert.equal(f.workspace.getNotification(initial.id).heldContextRequestId,undefined);
});

test('only recognizable legacy unkeyed diagnostics are demoted and withdrawn', t => {
 const f=notifications(t);
 f.workspace.putPushSubscription({deviceId:'fixture',endpoint:'https://invalid.example/push',
  expirationTime:null,keys:{p256dh:'sample',auth:'sample'}});
 const legacy=Array.from({length:201},(_,index)=>f.workspace.createNotification({kind:'operational',category:'provider',severity:'attention',
  title:'Provider diagnostic '+index,body:'Review activity.'},true));
 const diagnostic=legacy.at(-1);
 const unknown=f.workspace.createNotification({kind:'operational',category:'system',severity:'attention',
  title:'Other work',body:'Existing operator action.'},true);
 f.ops.reconcileOperationalActionClassification();
 assert.equal(f.workspace.getNotification(diagnostic.id).kind,'operational','migration is capped per pass');
 f.ops.reconcileLegacyOperationalActions();
 assert.equal(f.workspace.getNotification(diagnostic.id).kind,'information');
 assert.equal(f.workspace.listNotificationPage({limit:10}).unreadUpdateCount,201);
 assert.deepEqual(f.workspace.activeNotificationIds([diagnostic.id,unknown.id]),[unknown.id]);
 assert.deepEqual(f.workspace.duePushDeliveries().map(d=>d.notification.id),[unknown.id]);
});

test('a superseded Branch gate revision cannot send a stale push', async t => {
 const f=notifications(t);
 const gate={state:'waiting',revision:3,response_json:null,step_id:'review',step_execution_id:'step',execution_id:'execution'};
 f.store.sqlite={prepare:sql=>({get(){
  if(sql.includes('FROM branch_gates'))return gate;
  if(sql.includes('FROM branch_executions'))return {id:'execution',branch_id:'branch',name:'Workflow'};
  throw Error('Unexpected gate lookup');
 }})};
 f.workspace.putPushSubscription({deviceId:'fixture',endpoint:'https://invalid.example/push',
  expirationTime:null,keys:{p256dh:'sample',auth:'sample'}});
 const notice=f.ops.createOperationalNotification({dedupeKey:'branch-gate:gate:3',category:'decision',
  branchId:'branch',branchExecutionId:'execution',title:'Workflow gate',body:'Waiting for review',severity:'attention'});
 assert.equal(notice.kind,'operational');
 gate.revision=4;
 assert.equal(f.ops.isNotificationPushCurrent(notice),false);
 let sent=0;
 const manager=new WebPushDeliveryManager({store:f.workspace,sender:{async send(){sent++;}},
  notificationPushEligibility:f.ops.reconcileNotificationPushEligibility,onWorkspaceEvents(){}});
 t.after(()=>manager.stop());
 await manager.drain();
 assert.equal(sent,0);
 assert.equal(f.workspace.getNotification(notice.id).status,'resolved');
 assert.deepEqual(f.workspace.activeNotificationIds([notice.id]),[]);
});

test('grouped retry advances to the remaining exact Request across settlement, push and reopen', async t => {
  const f = quietRecoveryFixture(t);
  const projectId = f.project.id, agentId = f.agent.id, conversationId = f.chat.id;
  const manager = f.store.createAgent(projectId, {title:'Requester',engine:'codex',conversationId});
  const holdOne = () => {
    const requestId = randomUUID();
    f.c.coordinate({projectId,conversationId,requesterAgentId:manager.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
      requests:[{requestId,recipientAgentId:agentId,lifetime:{kind:'indefinite'},payload:{text:'Synthetic peer task'}}]});
    const activationId = f.store.sqlite.prepare("SELECT activation_id FROM activation_sources WHERE source_kind='request' AND source_id=?").get(requestId).activation_id;
    const fingerprint = transitionFingerprint({app:{},store:f.store,workspace:f.workspace},projectId,agentId,activationId);
    assert.ok(f.c.holdSettingsTransitionReservation({projectId,agentId,activationId,fingerprint}));
    assert.equal(f.c.settingsTransitionRequestHold({projectId,requestId})?.retryable,true);
    return {requestId,activationId};
  };
  const first = holdOne(), reviewOnly = holdOne(), second = holdOne();
  f.store.sqlite.prepare(`INSERT INTO activation_sources(activation_id,source_kind,source_id)
    VALUES(?,'task_reply_repair_wait','review-fixture')`).run(reviewOnly.activationId);
  assert.equal(f.c.settingsTransitionRequestHold({projectId,requestId:reviewOnly.requestId})?.retryable,false);
  const notice = f.ops.createOperationalNotification({
    dedupeKey:'settings-transition:grouped-probe',category:'coordination',severity:'attention',projectId,agentId,conversationId,
    title:'Grouped held inputs',body:'Review the held work.',action:{kind:'open_agent',targetId:agentId},
    workContext:{kind:'activation',recordId:first.activationId,activationIds:[first.activationId,reviewOnly.activationId,second.activationId],traceId:'settings-transition:grouped-probe',state:'blocked',occurredAt:at},
  });
  assert.equal(notice.heldContextRequestId,first.requestId);
  assert.equal(f.c.retryHeldSettingsTransitionRequest({projectId,requestId:first.requestId,idempotencyKey:randomUUID()}).accepted,true);
  f.reconcile();
  // Advance the already retried input to the settled state, leaving its group member held.
  f.store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(first.activationId);
  f.reconcile();
  f.reopen();
  f.reconcile();
  const feed = f.workspace.listNotificationPage({limit:30});
  const retained = f.workspace.getNotification(notice.id);
  assert.equal(retained.kind,'operational');
  assert.equal(retained.heldContextRequestId,second.requestId);
  assert.equal(retained.workContext.recordId,first.activationId,'the incident anchor remains stable');
  assert.deepEqual(retained.workContext.activationIds,[first.activationId,reviewOnly.activationId,second.activationId]);
  assert.equal(feed.openActionCount,1);
  assert.equal(f.workspace.duePushDeliveries().length,1);
  assert.equal(f.c.retryHeldSettingsTransitionRequest({projectId,requestId:first.requestId,idempotencyKey:randomUUID()}).accepted,false);
  assert.equal(f.c.retryHeldSettingsTransitionRequest({projectId,requestId:reviewOnly.requestId,idempotencyKey:randomUUID()}).accepted,false);
  const sent=[];
  const pushes=new WebPushDeliveryManager({store:f.workspace,sender:{async send(_subscription,payload){sent.push(JSON.parse(payload));}},
    notificationPushEligibility:f.ops.reconcileNotificationPushEligibility,onWorkspaceEvents(){}});
  t.after(()=>pushes.stop());
  await pushes.drain();
  assert.equal(sent.length,1);
  assert.equal(new URL(sent[0].url,'https://fixture.invalid').searchParams.get('focus'),'request:'+second.requestId);
  assert.equal(f.c.retryHeldSettingsTransitionRequest({projectId,requestId:second.requestId,idempotencyKey:randomUUID()}).accepted,true);
  f.reconcile();
  const review = f.workspace.getNotification(notice.id);
  assert.equal(review.kind,'information');
  assert.equal(review.heldContextRequestId,undefined);
  assert.deepEqual(f.workspace.activeNotificationIds([notice.id]),[]);
  assert.equal(f.workspace.listNotificationPage({limit:30}).unreadUpdateCount,1);
  assert.equal(f.workspace.listPushDeliveries().length,1);
});

test('push suppression preserves a pending deletion notice until its receipt commits', async t => {
  const f = quietRecoveryFixture(t);
  const projectId = f.project.id;
  const createAssignment = (conversationId, recipientAgentId) => {
    const owner = f.store.createAgent(projectId, {title:'Requester', engine:'codex', conversationId});
    const requestId = randomUUID();
    const request = {
      projectId, conversationId, requesterAgentId:owner.id, actorScope:'user:local-operator',
      requests:[{requestId, recipientAgentId, lifetime:{kind:'indefinite'}, payload:{text:'Fixture assignment'}}],
    };
    f.c.coordinate({...request, idempotencyKey:randomUUID()});
    f.c.updateRequest({requestId, updateId:randomUUID(), kind:'failed',
      actor:{kind:'agent', id:recipientAgentId}, payload:{text:'Fixture failure'}});
    const notice = f.workspace.createNotification({
      kind:'operational', dedupeKey:'coordination-attention:request:'+requestId, category:'coordination',
      severity:'attention', projectId, conversationId, agentId:recipientAgentId,
      title:'Assignment needs attention', body:'Review the assignment.',
      workContext:{kind:'request', recordId:requestId, state:'failed', occurredAt:at},
      resolution:{requestId, recipientAgentId, retryAvailable:true},
    }, true);
    return {requestId, notice, request};
  };
  const retired = createAssignment(f.chat.id, f.agent.id);
  const survivingChat = f.store.createConversation(projectId, {title:'Surviving Chat'});
  const survivingWorker = f.store.createAgent(projectId, {
    title:'Worker', engine:'codex', conversationId:survivingChat.id,
  });
  const stale = createAssignment(survivingChat.id, survivingWorker.id);
  f.c.coordinate({...stale.request, idempotencyKey:randomUUID(),
    requests:[{...stale.request.requests[0], requestId:randomUUID(), recoveryOfRequestId:stale.requestId}]});

  const receipt = f.store.markConversationDeletionPending(f.chat.id);
  assert.equal(receipt.canonicalDeletionCompleted, false);
  assert.equal(f.c.coordinationAttentionSourceStatus('request', projectId, retired.requestId), 'deleting');
  assert.equal(f.workspace.duePushDeliveries().length, 2);
  let sent = 0;
  const drain = async () => {
    const push = new WebPushDeliveryManager({store:f.workspace, sender:{async send(){sent++;}},
      notificationPushEligibility:f.ops.reconcileNotificationPushEligibility, onWorkspaceEvents(){}});
    try { await push.drain(); }
    finally { await push.stop(); }
  };
  await drain();
  f.reopen({workspaceOnly:true});
  const retained = () => f.workspace.getNotification(retired.notice.id);
  const superseded = f.workspace.getNotification(stale.notice.id);
  assert.equal(sent, 0);
  assert.equal(superseded.kind, 'information', 'normal stale actions still become Updates');
  assert.equal(superseded.resolution.retryAvailable, false);
  assert.equal(retained().kind, 'operational', 'push suppression leaves retirement to the receipt');
  assert.equal(retained().status, 'open');
  assert.equal(retained().resolution.retryAvailable, true);
  assert.equal(f.workspace.listNotificationPage({limit:10}).unreadUpdateCount, 1);
  assert.equal(f.workspace.duePushDeliveries().length, 0);
  assert.equal(f.workspace.listPushDeliveries().find(delivery=>delivery.notificationId===retired.notice.id).status, 'abandoned');
  await drain();

  assert.equal(f.store.getConversationDeletionReceipt(f.chat.id)?.canonicalDeletionCompleted, false);
  for (const agent of f.store.listAgents(projectId).filter(agent=>agent.conversationId===f.chat.id)) {
    assert.ok(f.store.deleteAgent(agent.id));
  }
  assert.equal(f.store.commitConversationDeletion(f.chat.id)?.canonicalDeletionCompleted, true);
  assert.equal(f.c.coordinationAttentionSourceStatus('request', projectId, retired.requestId), 'retired');
  assert.equal(f.ops.reconcileNotificationPushEligibility(retained()), 'suppress');
  assert.equal(retained().status, 'open');
  await f.ops.scheduleCoordinationAttentionNotifications(projectId);
  assert.equal(retained().status, 'resolved');
  assert.equal(retained().kind, 'operational');
  f.reopen();
  assert.equal(retained().status, 'resolved');
  await drain();
  assert.equal(sent, 0);
});

test('unavailable Project defers retained notice and push until projection recovery', async t => {
 const f = quietRecoveryFixture(t), affected = [f.create(), f.create()];
 for (const id of affected) f.failure(id, 'failed', 'permanent_failure');
 const [first, second] = affected;
 const healthy = f.store.createProject({ label: 'Healthy neighbor', hostPath: f.project.hostPath, defaultEngine: 'codex' });
 const healthyAgent = f.store.createAgent(healthy.id, {
  title: 'Healthy owner', conversationId: healthy.lastConversationId, engine: 'codex',
 });
 const healthyId = f.create();
 f.failure(healthyId, 'failed', 'permanent_failure');
 Object.assign(f.failures.get(healthyId), {
  projectId: healthy.id, agentId: healthyAgent.id, scopeKey: 'conversation:' + healthy.lastConversationId,
 });
 f.receipts.get(healthyId).targetAgentId = healthyAgent.id;

 const available = f.store.getProject.bind(f.store);
 let unavailable = false;
 f.store.getProject = id => unavailable && id === f.project.id ? undefined : available(id);
 const notices = [], sent = [];
 const ops = createOperationalNotifications({
  store: f.store, coordinationV3: f.c, workspace: f.workspace, publishWorkspaceSince() {},
  logError(meta, message) { notices.push([meta.projectId, message]); },
 });
 const current = id => f.workspace.getNotificationByDedupeKey('communication-delivery:' + id);
 // Retain one existing actionable notice and its pending push in the outage.
 const secondFailure = f.failures.get(second), healthyFailure = f.failures.get(healthyId);
 f.failures.delete(second);
 f.failures.delete(healthyId);
 ops.reconcileCommunicationFailureNotifications();
 const retained = current(first);
 const pushBefore = f.workspace.listPushDeliveries();
 assert.equal(pushBefore.length, 1);
 f.failures.set(second, secondFailure);
 f.failures.set(healthyId, healthyFailure);

 const originalReceipt = f.c.deliveryReceiptsForCommunication;
 const originalEvent = f.store.getCommunicationEvent;
 f.c.deliveryReceiptsForCommunication = (project, ...args) => {
  assert.ok(!unavailable || project !== f.project.id, 'unavailable receipt must be skipped');
  return originalReceipt(project, ...args);
 };
 f.store.getCommunicationEvent = (project, ...args) => {
  assert.ok(!unavailable || project !== f.project.id, 'unavailable event must be skipped');
  return originalEvent(project, ...args);
 };
 const authority = () => f.store.sqlite.prepare('SELECT * FROM agent_activations ORDER BY id').all();
 const before = authority();
 unavailable = true;
 ops.reconcileCommunicationFailureNotifications();
 ops.reconcileCommunicationFailureNotifications();
 ops.reconcileOperationalActionClassification();
 assert.ok(current(healthyId));
 assert.equal(current(second), undefined);
 assert.deepEqual(current(first), retained);
 assert.deepEqual(notices, [[f.project.id, 'Delivery notification deferred: Project projection unavailable']]);

 const delivery = new WebPushDeliveryManager({
  store: f.workspace, onWorkspaceEvents() {},
  notificationPushEligibility: ops.reconcileNotificationPushEligibility,
  sender: { async send(_subscription, payload) { sent.push(JSON.parse(payload).notificationId); } },
 });
 try {
  await delivery.drain();
  assert.deepEqual(sent, [current(healthyId).id]);
  assert.deepEqual(f.workspace.listPushDeliveries().filter(item => item.notificationId === retained.id), pushBefore);
  unavailable = false;
  ops.reconcileCommunicationFailureNotifications();
  ops.reconcileCommunicationFailureNotifications();
  assert.equal(f.notices().length, 3);
  assert.equal(current(first).id, retained.id);
  assert.deepEqual(authority(), before);
  await delivery.drain();
  assert.deepEqual(sent.slice(1).sort(), [retained.id, current(second).id].sort());

  // A healthy projection with a recovering delivery uses the existing
  // recovery policy, while a confirmed deletion never starts an outage warning.
  f.receipts.get(first).state = 'recovering';
  f.receipts.get(first).canRetry = false;
  ops.reconcileCommunicationFailureNotifications();
  assert.equal(current(first).kind, 'information');
  assert.equal(notices.length, 1);
  const deleted = f.store.createProject({ label: 'Deleted fixture', hostPath: f.project.hostPath, defaultEngine: 'codex' });
  assert.ok(f.store.commitProjectDeletion(deleted.id));
  f.failures.set('deleted', { ...healthyFailure, id: 'deleted', projectId: deleted.id });
  ops.reconcileCommunicationFailureNotifications();
  assert.equal(current('deleted'), undefined);
  assert.equal(notices.length, 1);
  unavailable = true;
  ops.reconcileCommunicationFailureNotifications();
  assert.equal(notices.length, 2, 'projection recovery ends the previous warning episode');
  unavailable = false;
  const unexpected = new Error('unexpected storage error');
  f.store.getCommunicationEvent = () => { throw unexpected; };
  assert.throws(() => ops.reconcileCommunicationFailureNotifications(), error => error === unexpected);
 } finally { await delivery.stop(); }
});
