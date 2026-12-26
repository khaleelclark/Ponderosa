import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { AssetStore } from '../../apps/server/dist/assets.js';
import { AgentStore, WorkspaceStore, beginSourceCapture, commitSourceCapture, releaseSourceCapture, assertSourceCapture, SourceCaptureChangedError, withSourceMutation } from '../../packages/agents/dist/index.js';
import { createServer } from '../../apps/server/dist/app.js';
import { CoordinationV3Scheduler } from '../../apps/server/dist/coordination-v3-scheduler.js';
import { deriveCommunicationBehavior } from '../../packages/core/dist/index.js';
import { withFixture, until, fixtureTestOptions } from '../shared/fixture.mjs';
const require = createRequire(new URL('../../apps/web/package.json', import.meta.url)), ts = require('typescript');
const source = ts.createSourceFile('assets.ts', readFileSync(new URL('../../apps/server/src/assets.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const owner = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'AssetStore');
const method = name => owner.members.find(node => node.name?.getText(source) === name).getText(source);
const id = 'a'.repeat(8) + '-aaaa-4aaa-8aaa-' + 'a'.repeat(12);

// Run unchanged method bodies, controlling only their filesystem and quota boundaries.
function probe(fault, close = async () => {}) {
  const calls = { open: 0, close: 0, reserve: 0, release: 0, stat: 0, audit: 0 }, failure = Error('Owned fault: ' + fault);
  const hit = phase => { if (fault === phase) throw failure; };
  const handle = { fd: 123, async close() { calls.close++; await close(); }, async sync() { hit('sync'); } };
  const info = { isFile: () => true, isDirectory: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 4, mtimeMs: 0 };
  const context = { Buffer, Date, path: path.posix, createHash, withSourceMutation, Error, Set, Map, AssetError: class extends Error { constructor(status, message) { super(message); this.statusCode = status; } },
    fsConstants: { O_RDONLY: 0, O_DIRECTORY: 0, O_NOFOLLOW: 0 }, randomUUID: () => id, STAGED_TTL_MS: 1000, ID: /^[a-f0-9-]{36}$/u,
    lstat: async () => info, mkdir: async () => {},
    realpath: async name => { if (name.startsWith('/proc/')) { hit('realpath'); return fault === 'mismatch' ? '/replaced' : '/owned/projects/project/agents/agent/attachments'; } return name; },
    open: async () => { calls.open++; return handle; },
    readdir: async () => { hit('readdir'); return fault === 'reconcile-rm' ? [id + '.tmp'] : ['reconcile-read', 'runtime-ids'].includes(fault) ? [id + '.json'] : fault.startsWith('stat') ? [id + '.bin'] : []; },
    stat: async () => { calls.stat++; hit('stat' + calls.stat); return fault === 'stat-mismatch' && calls.stat === 2 ? { ...info, ino: 3 } : info; },
    prepareAssetUpload: async () => ({ name: 'owned.txt', mediaType: 'text/plain' }),
    canonicalFiles: () => ({ originalFile: id + '.bin' }), assetUrls: () => ({}), publicDto: asset => asset,
    writeAtomic: async () => { hit('write'); }, unlink: async () => {}, rm: async () => { hit('reconcile-rm'); },
  };
  vm.runInNewContext(ts.transpileModule('class Probe {' + ['safeDirectory', 'syncDirectory', 'stage', 'stageUntracked', 'reconcile', 'reconcileDeletionReceipts', 'withAssetReconciliationLease'].map(method).join('\n') + '} exports.Probe=Probe;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, { ...context, exports: context });
  const value = new context.Probe(); value.dataDir = '/owned'; value.dir = () => '/owned/projects/project/agents/agent/attachments'; value.portableFiles = false;
  value.authority = {
    syncAgent() { hit('quota-sync'); }, reserve() { calls.reserve++; hit('reserve'); return 'owned-reservation'; },
    release() { calls.release++; hit('release'); }, settle() { hit('settle'); },
    recordAudit() { calls.audit++; hit(calls.audit === 1 ? 'audit' : 'staged-audit'); },
    runtimeAssociatedAssetIds() { hit('runtime-ids'); return new Set(); },
    pendingDeletions() { hit('pending'); return fault === 'delete' ? [{ assetId: id }] : []; },
  };
  value.read = async () => { hit('reconcile-read'); return undefined; };
  value.completeDeletion = async () => { hit('delete'); };
  return { value, calls, failure, handle, stage: () => value.stage({ projectId: 'project', agentId: 'agent', body: Buffer.from('owned') }) };
}
for (const fault of ['realpath', 'mismatch']) test('Q07 opened directory is closed when descriptor verification fails: ' + fault, async () => {
  const p = probe(fault); await assert.rejects(p.value.safeDirectory('project', 'agent'), fault === 'mismatch' ? /unavailable/u : /Owned fault/u);
  assert.equal(p.calls.open, 1); assert.equal(p.calls.close, 1);
});
test('Q07 verified directory transfers ownership to its caller without an early close', async () => {
  const p = probe('none'), opened = await p.value.safeDirectory('project', 'agent');
  assert.equal(opened.handle, p.handle); assert.equal(p.calls.close, 0); await opened.handle.close(); assert.equal(p.calls.close, 1);
});
for (const fault of ['readdir', 'stat1', 'stat2', 'stat-mismatch', 'quota-sync', 'reserve', 'audit', 'write', 'sync', 'settle', 'staged-audit', 'release']) test('Q07 staging releases its directory and only acquired quota on ' + fault, async () => {
  const p = probe(fault); await assert.rejects(p.stage(), /Owned fault|filesystem changed/u);
  assert.equal(p.calls.open, 1); assert.equal(p.calls.close, 1);
  assert.equal(p.calls.release, ['readdir', 'stat1', 'stat2', 'stat-mismatch', 'quota-sync', 'reserve'].includes(fault) ? 0 : 1);
});
test('Q07 quota rejection waits for directory close before rejecting the upload', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }), p = probe('reserve', () => gate); let settled = false;
  const result = p.stage().catch(error => { settled = true; return error; }); await new Promise(setImmediate);
  assert.equal(p.calls.close, 1); assert.equal(settled, false); release(); assert.equal(await result, p.failure); assert.equal(settled, true);
});
for (const fault of ['runtime-ids', 'pending', 'delete', 'reconcile-read', 'reconcile-rm']) test('Q07 reconciliation closes its directory on ' + fault, async () => {
  const p = probe(fault); await assert.rejects(p.value.reconcile('project', 'agent', new Set(), 10000), /Owned fault/u);
  assert.equal(p.calls.open, 1); assert.equal(p.calls.close, 1);
});
test('Q07 tolerated reconciliation read failure still closes its directory', async () => {
  const p = probe('readdir'); assert.equal(await p.value.reconcile('project', 'agent', new Set()), 0); assert.equal(p.calls.close, 1);
});
test('Q07 repeated real Linux staging read faults retain no directory descriptors and preserve existing bytes', { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-q07-fd-')), store = new AssetStore(root), handles = []; let passed = false;
  t.after(async () => { await Promise.all(handles.map(handle => handle.close())); store.close(); if (passed) await rm(root, { recursive: true, force: true }); else t.diagnostic('Retained owned resource fixture: ' + root); });
  const project = randomUUID(), agent = randomUUID(), body = Buffer.from('Exact Q07 retained bytes');
  const saved = await store.stage({ projectId: project, agentId: agent, body, name: 'retained.txt' }); await store.associate(project, agent, [saved.id]);
  const original = store.safeDirectory.bind(store), before = (await readdir('/proc/self/fd')).length;
  store.safeDirectory = async (...args) => { const opened = await original(...args); handles.push(opened.handle); return { ...opened, path: path.join(opened.path, 'missing-owned-leaf') }; };
  for (let i = 0; i < 8; i++) await assert.rejects(store.stage({ projectId: project, agentId: agent, body, name: 'fault.txt' }), /ENOENT|not a directory/u);
  const after = (await readdir('/proc/self/fd')).length; t.diagnostic(`Owned Linux descriptor count before=${before} after=${after} retained=${handles.filter(handle => handle.fd !== -1).length}`);
  assert.ok(handles.every(handle => handle.fd === -1)); assert.equal(after, before);
  store.safeDirectory = original; assert.deepEqual((await store.content(project, agent, saved.id, false)).body, body);
  const next = await store.stage({ projectId: project, agentId: agent, body, name: 'after-fault.txt' }); assert.deepEqual((await store.content(project, agent, next.id, false)).body, body);
  passed = true;
});

const browserSource = ts.createSourceFile('browser-session-residue.ts', readFileSync(new URL('../../apps/server/src/browser-session-residue.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
function hosted(fault, close = async () => {}) {
  const calls = { open: 0, close: 0, remove: 0, order: [] }, failure = Error('Owned hosted fault: ' + fault);
  const functions = ['hostedDisplayPaths', 'acquireCleanupClaim', 'reserveHostedDisplay'].map(name => browserSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(browserSource));
  const hit = phase => { if (fault === phase) throw failure; };
  const globals = { path, Date, Error, process: { pid: 123 }, HOSTED_DISPLAY_STALE_MS: 30000, processBirthMarker: () => { hit('birth'); return fault === 'missing-birth' ? undefined : 'owned-birth'; },
    fs: { lstat: async () => { if (fault === 'existing') return {}; throw Error('Absent'); },
      open: async () => { calls.open++; return { async writeFile() { hit('hosted-write'); }, async sync() { hit('hosted-sync'); }, async close() { calls.close++; calls.order.push('close'); await close(); } }; },
      rm: async () => { calls.remove++; calls.order.push('remove'); },
    },
  };
  vm.runInNewContext(ts.transpileModule(functions.join('\n') + '\nexports.claim=acquireCleanupClaim; exports.reserve=reserveHostedDisplay;', { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, { ...globals, exports: globals });
  return { ...globals, calls, failure };
}
for (const [operation, faults] of [['claim', ['hosted-write']], ['reserve', ['birth', 'hosted-write', 'hosted-sync']]]) for (const fault of faults) test('Q07 hosted ' + operation + ' closes its exclusive handle on ' + fault, async () => {
  const p = hosted(fault); await assert.rejects(p[operation](operation === 'claim' ? '/owned-claim' : 123), /Owned hosted fault/u);
  assert.equal(p.calls.open, 1); assert.equal(p.calls.close, 1); assert.equal(p.calls.remove, 0, 'Failure must not broaden partial-claim retirement policy');
});
test('Q07 hosted missing process identity closes before retiring its fresh reservation', async () => {
  const p = hosted('missing-birth'); await assert.rejects(p.reserve(123), /identity is unavailable/u);
  assert.deepEqual(p.calls.order, ['close', 'remove']);
});
test('Q07 hosted existing cleanup ownership prevents another reservation without opening a handle', async () => {
  const p = hosted('existing'); assert.equal(await p.reserve(123), undefined); assert.equal(p.calls.open, 0); assert.equal(p.calls.remove, 0);
});
for (const operation of ['claim', 'reserve']) test('Q07 hosted ' + operation + ' awaits successful close before returning', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; }), p = hosted('none', () => gate); let settled = false;
  const result = p[operation](operation === 'claim' ? '/owned-claim' : 123).then(value => { settled = true; return value; }); await new Promise(setImmediate);
  assert.equal(p.calls.close, 1); assert.equal(settled, false); release(); assert.ok(await result); assert.equal(settled, true);
});

test('Q07 staging cannot acknowledge success when closing its owned directory fails', async () => {
  const failure = Error('Owned close refusal'), p = probe('none', async () => { throw failure; });
  await assert.rejects(p.stage(), error => error === failure); assert.equal(p.calls.close, 1); assert.equal(p.calls.release, 1);
});
for (const operation of ['claim', 'reserve']) test('Q07 hosted ' + operation + ' cannot acknowledge success when close fails', async () => {
  const failure = Error('Owned close refusal'), p = hosted('none', async () => { throw failure; });
  await assert.rejects(p[operation](operation === 'claim' ? '/owned-claim' : 123), error => error === failure); assert.equal(p.calls.close, 1);
});

test('startup serves health during attachment maintenance and keeps historical recovery ordered', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Startup maintenance order');
    await f.createIdleAgent(chat, 'Retained owner');
    const owners = new Set([...store.listAgents(chat.projectId), ...store.listConversations(chat.projectId)].map(owner => owner.id));
    assert.ok(owners.size > 1, 'The project sweep covers the Chat and its Agent');
    await f.shutdownProduct();

    const completedOwners = new Set();
    let sweepStarted = false, prematureVerifications = 0, laterVerifications = 0;
    let releaseSweep;
    const sweepGate = new Promise(resolve => { releaseSweep = resolve; });
    const reconcile = AssetStore.prototype.reconcile;
    const verify = AgentStore.prototype.reconcileCommunicationEventsCooperatively;
    AssetStore.prototype.reconcile = async function (projectId, ownerId, ...args) {
      if (projectId !== chat.projectId || !owners.has(ownerId)) return reconcile.call(this, projectId, ownerId, ...args);
      sweepStarted = true;
      await sweepGate;
      const result = await reconcile.call(this, projectId, ownerId, ...args);
      completedOwners.add(ownerId);
      return result;
    };
    AgentStore.prototype.reconcileCommunicationEventsCooperatively = function (projectId, ...args) {
      if (this === store && projectId === chat.projectId) {
        if (completedOwners.size < owners.size) prematureVerifications++;
        else laterVerifications++;
      }
      return verify.call(this, projectId, ...args);
    };
    try {
      await f.restartAfterProductShutdown();
      await until(() => sweepStarted, 'background attachment sweep');
      assert.equal((await f.api('GET', '/api/health')).status, 200);
      assert.equal(completedOwners.size, 0);
      releaseSweep();
      await until(() => laterVerifications > 0, 'historical recovery after startup asset work');
      assert.deepEqual(completedOwners, owners);
      assert.equal(prematureVerifications, 0, 'Verification began before the first project attachment sweep completed');
    } finally {
      releaseSweep();
      AssetStore.prototype.reconcile = reconcile;
      AgentStore.prototype.reconcileCommunicationEventsCooperatively = verify;
    }
  }, { storeFactory: root => (store = new AgentStore(root)) });
});

test('historical recovery waits for later startup hooks before scanning any project', fixtureTestOptions, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-late-startup-hook-'));
  const store = new AgentStore(root);
  const project = store.createProject({ label: 'Later startup owner', hostPath: root, defaultEngine: 'codex' });
  const sqlite = store.sqlite;
  let app, laterHookCompleted = false;
  let prematureReads = 0, laterReads = 0, prematureVerifications = 0, laterVerifications = 0;
  let prematureSchedulerPasses = 0, laterSchedulerPasses = 0;
  const read = AgentStore.prototype.readCommunicationEvents;
  const reconcile = AgentStore.prototype.reconcileCommunicationEventsCooperatively;
  const drain = CoordinationV3Scheduler.prototype.drainOnce;
  try {
    app = createServer({ dataDir: root, store, engines: [], logger: false, allowedBrowseRoots: [root] });
    app.addHook('onReady', async () => {
      await new Promise(resolve => setTimeout(resolve, 150));
      laterHookCompleted = true;
    });
    AgentStore.prototype.readCommunicationEvents = function (projectId, ...args) {
      if (this === store && projectId === project.id) {
        if (!laterHookCompleted) prematureReads++;
        else laterReads++;
      }
      return read.call(this, projectId, ...args);
    };
    AgentStore.prototype.reconcileCommunicationEventsCooperatively = function (projectId, ...args) {
      if (this === store && projectId === project.id) {
        if (!laterHookCompleted) prematureVerifications++;
        else laterVerifications++;
      }
      return reconcile.call(this, projectId, ...args);
    };
    CoordinationV3Scheduler.prototype.drainOnce = async function (...args) {
      if (this.store.sqlite !== sqlite) return drain.apply(this, args);
      const readyAtStart = laterHookCompleted;
      if (!readyAtStart) prematureSchedulerPasses++;
      const result = await drain.apply(this, args);
      if (readyAtStart) laterSchedulerPasses++;
      return result;
    };
    await app.ready();
    await until(() => laterReads > 0 && laterVerifications > 0, 'historical read and verification after all startup hooks');
    await until(() => laterSchedulerPasses > 0, 'completed scheduler pass after all startup hooks');
    assert.equal(prematureVerifications, 0, 'Project verification crossed the startup barrier');
    assert.equal(prematureReads, 0, 'Historical Communication reads crossed the startup barrier');
    assert.equal(prematureSchedulerPasses, 0, 'Scheduler polling crossed the startup barrier');
  } finally {
    if (app) { app.prepareForShutdown(); await app.close(); } else store.close();
    AgentStore.prototype.readCommunicationEvents = read;
    AgentStore.prototype.reconcileCommunicationEventsCooperatively = reconcile;
    CoordinationV3Scheduler.prototype.drainOnce = drain;
    await rm(root, { recursive: true, force: true });
  }
});

test('attachment maintenance reads scoped, deduplicated IDs without hydrating message history', { timeout: 30000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-attachment-projection-'));
  let store = new AgentStore(root);
  const assets = new AssetStore(root);
  let passed = false;
  try {
    const project = store.createProject({ label: 'Attachment projection', hostPath: root, defaultEngine: 'codex' });
    const chat = store.createConversation(project.id, { title: 'Scoped attachment references' });
    const agents = ['First', 'Second'].map(title => store.createAgent(project.id, { title, engine: 'codex', conversationId: chat.id }));
    const staged = [];
    for (const agent of agents) staged.push(await assets.stage({ projectId: project.id, agentId: agent.id, body: Buffer.from(agent.id), name: 'retained.txt' }));
    for (const [index, agent] of agents.entries()) {
      store.appendEvent(agent.id, { type: 'user_message', text: 'Retained attachment', attachments: [staged[index], staged[index]] });
      store.appendEvent(agent.id, { type: 'user_message', text: 'Plain message without attachments' });
    }
    store.getMessages = () => { throw Error('Attachment maintenance must not hydrate message history'); };
    for (const [index, agent] of agents.entries()) assert.deepEqual([...store.getMessageAttachmentIds(agent.id)], [staged[index].id]);
    assert.deepEqual([...store.getMessageAttachmentIds('missing-agent')], []);
    store.sqlite.exec('SAVEPOINT empty_attachment_projection');
    try {
      for (const value of ['null', '']) {
        store.sqlite.prepare('UPDATE messages SET attachments_json=? WHERE agent_id=? AND attachments_json IS NULL').run(value, agents[0].id);
        assert.deepEqual([...store.getMessageAttachmentIds(agents[0].id)], [staged[0].id]);
        store.sqlite.prepare('UPDATE messages SET attachments_json=NULL WHERE agent_id=? AND attachments_json=?').run(agents[0].id, value);
      }
    } finally { store.sqlite.exec('ROLLBACK TO empty_attachment_projection; RELEASE empty_attachment_projection'); }
    store.close(); store = new AgentStore(root);
    for (const [index, agent] of agents.entries()) assert.deepEqual([...store.getMessageAttachmentIds(agent.id)], [staged[index].id]);
    passed = true;
  } finally {
    assets.close(); store.close();
    if (passed) await rm(root, { recursive: true, force: true });
    else t.diagnostic('Retained attachment projection fixture: ' + root);
  }
});


test('Chat attachment lookup preserves both surfaces and checks room ownership once', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-chat-attachment-reachability-'));
  const store = new AgentStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const project = store.createProject({ label: 'Chat upload ownership', hostPath: root, defaultEngine: 'codex' });
  const chat = store.createConversation(project.id, { title: 'Shared uploads' });
  const agent = store.createAgent(project.id, { title: 'Recipient', engine: 'codex', conversationId: chat.id });
  const createdAt = new Date().toISOString();
  const recipient = store.createAgent(project.id, { title: 'Teammate', engine: 'codex', conversationId: chat.id });
  const mainId = randomUUID(), teamId = randomUUID(), foreignId = randomUUID();
  const base = { schemaVersion: 2, projectId: project.id, conversationId: chat.id,
    text: 'Retained attachment reference', createdAt };
  const sender = { kind: 'user', userId: 'local-operator' };
  const main = { ...base, eventId: randomUUID(), sender, intent: 'broadcast', audience: { kind: 'organization', organizationId: project.id } };
  const team = { ...base, eventId: randomUUID(), sender: { kind: 'agent', agentId: agent.id },
    intent: 'collaboration', audience: { kind: 'agents', agentIds: [recipient.id] } };
  for (const [event, surface, assetId] of [[main, 'conversation', mainId], [team, 'collaboration_view', teamId]]) {
    store.appendCommunicationEvent(event);
    assert.ok(deriveCommunicationBehavior(event).projectionTargets.some(target => target.surface === surface));
    const attachment = (id, owner) => ({ id, agentId: owner, name: 'retained.txt', mediaType: 'text/plain', size: 1 });
    store.appendCommunicationProjection(project.id, { eventId: event.eventId, surface, projectionKey: chat.id,
      projectedAt: createdAt, message: { messageId: event.eventId, role: surface === 'conversation' ? 'user' : 'assistant',
        createdAt, attachments: [attachment(assetId, chat.id), attachment(foreignId, agent.id)] } });
  }
  let roomReads = 0;
  const getConversation = store.getConversation.bind(store);
  store.getConversation = (...args) => { roomReads++; return getConversation(...args); };
  store.readProjectedCommunicationMessages = () => { throw Error('Full histories are unnecessary'); };
  assert.deepEqual(store.getConversationAttachmentIds(chat.id), new Set([mainId, teamId]));
  assert.equal(roomReads, 1);
  store.markConversationDeletionPending(chat.id);
  assert.deepEqual(store.getConversationAttachmentIds(chat.id), new Set());
});

test('attachment maintenance rechecks retention after acquiring the mutation lease', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-attachment-gc-lease-'));
  const assets = new AssetStore(root);
  t.after(async () => { assets.close(); await rm(root, { recursive: true, force: true }); });
  const projectId = randomUUID(), agentId = randomUUID(), body = Buffer.from('Referenced during maintenance');
  const staged = await assets.stage({ projectId, agentId, body, name: 'retained.txt' });
  let protectedByDraft = false, leases = 0;
  const guard = {
    shouldContinue: () => true,
    acquire: () => {
      leases++;
      protectedByDraft = true;
      return () => { leases--; };
    },
    protectedNow: id => leases === 1 && protectedByDraft && id === staged.id,
  };
  const expiredAt = Date.now() + 600_000;
  assert.equal(await assets.reconcile(projectId, agentId, new Set(), expiredAt, new Set(), guard), 0);
  assert.deepEqual((await assets.content(projectId, agentId, staged.id, false)).body, body);
  assert.equal(leases, 0);
  assert.equal(await assets.reconcile(projectId, agentId, new Set(), expiredAt), 1);
  assert.equal(await assets.reconcile(projectId, agentId, new Set(), expiredAt), 0);
  assert.equal(await assets.content(projectId, agentId, staged.id, false), undefined);
});


test('routine status and attachment maintenance preserve an in-flight source cut', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-attachment-capture-'));
  const store = new AgentStore(root);
  const workspace = new WorkspaceStore(root);
  const sqlite = store.sqlite;
  const assetStores = [new AssetStore(root), new AssetStore(root, { portableFiles: true })];
  try {
    const project = store.createProject({ label: 'Captured history', hostPath: root, defaultEngine: 'codex' });
    const chat = store.createConversation(project.id, { title: 'Original title' });
    const status = { type: 'provider_status_changed', engineId: 'codex' };
    const retained = new Set();
    for (const assets of assetStores) {
      const staged = await assets.stage({ projectId: project.id, agentId: chat.id, body: Buffer.from('Retained'), name: 'retained.txt' });
      retained.add(staged.id);
    }
    const expiredAt = Date.now() + 600_000;
    const cut = beginSourceCapture(store.sqlite);
    try {
      for (let sweep = 0; sweep < 3; sweep++) {
        const event = workspace.append(status);
        assert.equal(workspace.readSince(event.id - 1).at(-1).event.type, status.type);
        for (const assets of assetStores) {
          assert.equal(await assets.reconcile(project.id, chat.id, new Set(), expiredAt, retained), 0);
          assert.equal(await assets.reconcileDeletionReceipts(project.id, chat.id, () => false), 0);
        }
      }
      commitSourceCapture(cut, () => assert.equal(store.getConversation(chat.id).title, 'Original title'));
      const reopened = new WorkspaceStore(root);
      try { assert.equal(reopened.readSince(0).filter(record => record.event.type === status.type).length, 3); }
      finally { reopened.close(); }
    } finally { releaseSourceCapture(cut); }

    for (const mutate of [
      () => workspace.append({ type: 'conversation_changed', projectId: project.id, conversationId: chat.id, action: 'updated' }),
      () => workspace.append({ ...status, usageCreditsInvalidated: true }),
      () => store.sqlite.prepare('UPDATE conversations SET title=? WHERE id=?').run('Changed title', chat.id),
    ]) {
      const stale = beginSourceCapture(store.sqlite);
      try {
        mutate();
        assert.throws(() => commitSourceCapture(stale, () => assert.fail('stale metadata was certified')), SourceCaptureChangedError);
      } finally { releaseSourceCapture(stale); }
    }

    const assets = assetStores[0];
    const staged = await assets.stage({ projectId: project.id, agentId: chat.id, body: Buffer.from('Expired'), name: 'expired.txt' });
    const deleting = beginSourceCapture(store.sqlite);
    try {
      assert.equal(await assets.reconcile(project.id, chat.id, new Set(), expiredAt, retained), 1);
      assert.throws(() => assertSourceCapture(deleting), SourceCaptureChangedError);
      assert.equal(await assets.content(project.id, chat.id, staged.id, false), undefined);
    } finally { releaseSourceCapture(deleting); }
  } finally {
    for (const assets of assetStores) assets.close();
    workspace.close();
    store.close();
    assert.equal(sqlite.open, false);
    await rm(root, { recursive: true, force: true });
  }
});

for (const portableFiles of [false, true]) {
  test(`protected attachment reconciliation preserves source capture (portable=${portableFiles})`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-protected-attachment-'));
    const store = new AgentStore(root);
    const assets = new AssetStore(root, { portableFiles });
    t.after(async () => {
      assets.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    });
    const project = store.createProject({ label: 'Attachment capture', hostPath: root, defaultEngine: 'codex' });
    const chat = store.createConversation(project.id, { title: 'Source' });
    const body = Buffer.from('Retained attachment bytes');
    const stage = name => assets.stage({ projectId: project.id, agentId: chat.id, body, name });
    const pending = await stage('pending.txt');
    const orphan = await stage('orphan.txt');
    const staged = await stage('staged.txt');
    const directory = path.join(root, 'projects', project.id, 'agents', chat.id, 'attachments');
    await rm(path.join(directory, orphan.id + '.json'));
    assert.equal(await assets.enqueueRemoval(project.id, chat.id, pending.id), true);
    const changes = () => store.sqlite.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();
    const expiredAt = Date.now() + 600_000;
    const checked = new Set();
    let leases = 0;
    const guard = {
      acquire() {
        assert.equal(leases++, 0);
        return () => { leases--; };
      },
      protectedNow(id) {
        assert.equal(leases, 1);
        checked.add(id);
        return true;
      },
      shouldContinue: () => true,
    };
    const sweep = () => assets.reconcile(project.id, chat.id, new Set(), expiredAt, new Set(), guard);
    const cut = beginSourceCapture(store.sqlite);
    try {
      for (let pass = 0; pass < 3; pass++) {
        assert.equal(await sweep(), 0);
        assert.equal(leases, 0);
        assert.equal(changes(), before);
        assert.equal(assets.pendingDeletionOwners().length, 1);
        assertSourceCapture(cut);
      }
      assert.deepEqual(checked, new Set([pending.id, orphan.id, staged.id]));
      for (const asset of [pending, orphan, staged]) {
        assert.deepEqual(await readFile(path.join(directory, asset.id + '.bin')), body);
      }
      commitSourceCapture(cut, () => {});
    } finally { releaseSourceCapture(cut); }

    const auditMethod = portableFiles ? 'recordSecureAudit' : 'recordAudit';
    const recordAudit = assets.authority[auditMethod].bind(assets.authority);
    const retrying = beginSourceCapture(store.sqlite);
    assets.authority[auditMethod] = (...args) => {
      assert.equal(leases, 1);
      assert.throws(() => beginSourceCapture(store.sqlite), SourceCaptureChangedError);
      recordAudit(...args);
      throw Error('synthetic interruption before deletion receipt completion');
    };
    try {
      await assert.rejects(assets.reconcileDeletionReceipts(project.id, chat.id, () => false, guard),
        /synthetic interruption/);
      assert.equal(leases, 0);
      assert.equal(assets.pendingDeletionOwners().length, 1);
      assert.throws(() => commitSourceCapture(retrying, () => assert.fail('stale bytes certified')), SourceCaptureChangedError);
    } finally {
      assets.authority[auditMethod] = recordAudit;
      releaseSourceCapture(retrying);
    }

    const deleting = beginSourceCapture(store.sqlite);
    try {
      assert.equal(await assets.reconcileDeletionReceipts(project.id, chat.id, () => false, guard), 1);
      assert.equal(assets.pendingDeletionOwners().length, 0);
      assert.throws(() => assertSourceCapture(deleting), SourceCaptureChangedError);
    } finally { releaseSourceCapture(deleting); }
    guard.protectedNow = () => false;
    const beginDelete = assets.authority.beginDelete.bind(assets.authority);
    assets.authority.beginDelete = (...args) => {
      assert.equal(leases, 1);
      assert.throws(() => beginSourceCapture(store.sqlite), SourceCaptureChangedError);
      return beginDelete(...args);
    };
    const removing = beginSourceCapture(store.sqlite);
    try {
      assert.equal(await sweep(), 2);
      for (const asset of [pending, orphan, staged]) {
        await assert.rejects(readFile(path.join(directory, asset.id + '.bin')), { code: 'ENOENT' });
      }
      assert.throws(() => assertSourceCapture(removing), SourceCaptureChangedError);
    } finally { releaseSourceCapture(removing); }
  });
}
