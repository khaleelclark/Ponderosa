import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../../apps/server/dist/app.js';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { inertCodex } from '../shared/inert-codex.mjs';
import { chatBrowserOwnerId } from '../../packages/core/dist/index.js';

test('full Engine returns only the Chrome bootstrap for Core and Branches Chat pairings', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-engine-claim-'));
  const store = new AgentStore(root);
  const project = store.createProject({ label: 'Core fixture', hostPath: root, defaultEngine: 'codex' });
  const core = store.createConversation(project.id, { title: 'Core Chat' });
  const { adapter } = await inertCodex(root, { advertiseModels: true });
  const key = 'PONDEROSA_CHROME_SHARING_EXTENSION_ORIGIN';
  const previous = process.env[key];
  process.env[key] = 'chrome-extension://' + 'a'.repeat(32);
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const app = createServer({ dataDir: root, store, logger: false, startDrained: true, allowedBrowseRoots: [root],
    engines: [{ adapter, authStatus: async () => ({ authenticated: true }) }] });
  t.after(async () => {
    await app.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const operator = (url, payload, headers) => app.inject({ method: payload ? 'POST' : 'GET', url, payload, headers });
  const extension = (url, payload, bearer) => operator(url, payload, {
    origin: 'chrome-extension://' + 'a'.repeat(32),
    ...(bearer && { authorization: 'Bearer ' + bearer }),
  });
  const branch = await operator('/api/branches', { name: 'Branches fixture', idempotencyKey: randomUUID() });
  assert.equal(branch.statusCode, 200, branch.body);
  const branchChat = await operator(`/api/branches/${branch.json().id}/chats`,
    { label: 'Branches Chat', defaultEngine: 'codex', defaultModel: 'fixture' }, { 'idempotency-key': randomUUID() });
  assert.equal(branchChat.statusCode, 200, branchChat.body);

  const owners = [core.id, branchChat.json().id].map(chatBrowserOwnerId);
  for (const [index, namespace] of ['/api', '/api/branches/engine'].entries()) {
    const list = `${namespace}/projects/${owners[index]}/local-browser`;
    const foreignNamespace = index === 0 ? '/api/branches/engine' : '/api';
    const foreignList = `${foreignNamespace}/projects/${owners[index]}/local-browser`;
    assert.equal((await operator(foreignList + '/pair', { mode: 'chrome' })).statusCode, 404);
    const mint = await operator(list + '/pair', { mode: 'chrome' });
    assert.equal(mint.statusCode, 200);
    const instanceId = randomUUID();
    const input = { code: mint.json().code, protocolVersion: 5, instanceId, paused: true,
      url: 'https://fixture.invalid/private', title: 'Synthetic metadata' };
    assert.equal((await operator('/api/local-browser/claim', input, { origin: 'chrome-extension://' + 'b'.repeat(32) })).statusCode, 403);
    const bootstrap = await extension('/api/local-browser/claim', input);
    assert.equal(bootstrap.statusCode, 200);
    assert.equal(bootstrap.headers['cache-control'], 'private, no-store');
    const body = bootstrap.json();
    assert.deepEqual(Object.keys(body).sort(), ['connection', 'token']);
    assert.deepEqual(Object.keys(body.connection), ['id']);
    assert.match(body.connection.id, /^[a-f0-9-]+$/);
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await extension('/api/local-browser/claim', input)).statusCode, 401);

    const transport = '/api/local-browser/connections/' + body.connection.id;
    const state = { paused: false, epoch: 1, shareAllWindows: true };
    const before = (await operator(list)).json();
    assert.equal(before.length, 1);
    assert.equal(before[0].instanceId, instanceId);
    assert.equal(before[0].projectId, owners[index]);
    assert.equal(before[0].shareAllWindows, false);
    assert.equal((await operator(foreignList)).statusCode, 404);
    const otherList = `${foreignNamespace}/projects/${owners[1 - index]}/local-browser`;
    assert.ok(!(await operator(otherList)).json().some(connection => connection.id === body.connection.id));
    assert.equal((await extension(transport + '/poll', {}, body.token)).statusCode, 200);
    assert.equal((await extension(transport + '/state', state, 'wrong-bearer')).statusCode, 401);
    assert.equal((await extension(transport + '/detached', { reason: 'stopped' }, 'wrong-bearer')).statusCode, 401);
    assert.equal((await extension(transport + '/state', state, body.token)).statusCode, 200);
    assert.equal((await operator(list)).json()[0].shareAllWindows, true);
    assert.equal((await extension(transport + '/detached', { reason: 'stopped' }, body.token)).statusCode, 200);
    assert.equal((await operator(list)).json()[0].connected, false);
    assert.equal((await extension(transport + '/poll', {}, body.token)).statusCode, 410);
  }
});
