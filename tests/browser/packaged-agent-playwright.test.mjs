import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { createServer } from '../../apps/server/dist/app.js';
import { exposePackagedAgentPlaywright, packagedAgentPlaywrightAvailability } from '../../apps/server/dist/packaged-agent-playwright.js';
import { communicationV3SessionPrompt } from '../../apps/server/dist/runtime-selection.js';
import { until, withFixture } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';

const install = '/opt/ponderosa/Ponderosa';
const bin = install + '/agent-playwright/bin';
const launcher = bin + '/ponderosa-playwright';
const runtime = install + '/agent-playwright/lib/ponderosa-agent-playwright';
const node = install + '/runtime/node';

function simulateDiscovery(t, { writable, link = '../lib/ponderosa-agent-playwright/run.sh', binCount = 1 } = {}) {
  const regular = new Set([node, runtime + '/run.sh']);
  t.mock.method(process, 'getuid', () => 1000);
  t.mock.method(fs, 'lstatSync', file => ({
    uid: 0,
    mode: writable === file ? 0o775 : 0o755,
    isDirectory: () => file !== launcher && !regular.has(file),
    isSymbolicLink: () => file === launcher,
    isFile: () => regular.has(file),
  }));
  t.mock.method(fs, 'readlinkSync', () => link);
  t.mock.method(fs, 'readdirSync', file => file === bin
    ? Array.from({ length: binCount }, (_, index) => String(index))
    : [{ name: 'run.sh', isDirectory: () => false }]);
  t.mock.method(fs, 'accessSync', () => {});
  syncBuiltinESMExports();
  try {
    exposePackagedAgentPlaywright(install + '/app/server/dist');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test('installing launcher discovery preserves an existing off-mode Chat and delivers its next Send once', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
  timeout: 30_000,
}, async t => {
  const previousPolicy = process.env.PONDEROSA_MANAGED_BROWSER;
  const previousPath = process.env.PATH;
  process.env.PONDEROSA_MANAGED_BROWSER = 'off';
  t.after(() => {
    if (previousPolicy === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
    else process.env.PONDEROSA_MANAGED_BROWSER = previousPolicy;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  // CI exercises the same transition with discovery disabled before reopen.
  // Qualification can supply the exact predecessor package's server module.
  const baseModule = process.env.PONDEROSA_UPGRADE_BASE_SERVER;
  const createPreviousServer = baseModule
    ? (await import(pathToFileURL(baseModule))).createServer : createServer;
  const PreviousAgentStore = baseModule
    ? (await import(pathToFileURL(createRequire(baseModule).resolve('@ponderosa/agents')))).AgentStore : AgentStore;
  let createFixtureServer = createPreviousServer;
  let FixtureStore = PreviousAgentStore;
  let store, native;
  await withFixture(t, async f => {
    const chat = await f.createChat('Retained off-mode Chat');
    const agent = await f.createIdleAgent(chat, 'Retained off-mode Agent');
    const turns = async () => (await native.requests()).filter(row => row.method === 'turn/start');
    const receipt = async sent => f.ok(await f.api('POST', `/api/conversations/${chat.id}/message-delivery-receipts`, {
      communicationEventIds: [sent.communicationEventId], activationIds: [],
    })).items[0].deliveryReceipts[0];
    const finish = async (sent, turn, text) => {
      await until(async () => (await receipt(sent)).eligibility?.state === 'acknowledged', 'native acknowledgement');
      await native.sendTool('ponderosa_message', { text }, { threadId: turn.params.threadId });
      await f.settled(agent.id);
      const settled = await receipt(sent);
      assert.equal(settled.state, 'processed');
      return settled;
    };

    const initial = await f.send(agent.id, 'Establish the existing off-mode session.');
    const first = await until(async () => (await turns())[0], 'initial native turn');
    await finish(initial, first, 'Existing context recorded.');
    const saved = store.resumeSessionState(agent.id);
    assert.equal(saved.sessionId, first.params.threadId);
    const original = store.acceptedProviderSessionInput(agent.id);
    assert.doesNotMatch(original.exactSystemPrompt + original.exactPrompt, /ponderosa-playwright/);
    f.ok(await f.api('POST', '/api/deployment/drain'));
    await until(async () => (await f.api('GET', '/api/ready')).body.deploymentDrain.readyForRestart, 'settled deployment drain');

    createFixtureServer = createServer;
    FixtureStore = AgentStore;
    simulateDiscovery(t);
    assert.equal(packagedAgentPlaywrightAvailability(), 'available');
    await f.reopen();
    f.ok(await f.api('POST', '/api/deployment/resume'));

    const text = 'Read back the retained context.';
    const sent = await f.send(agent.id, text);
    const { activationId } = await receipt(sent);
    const next = await until(async () => (await turns())[1], 'native turn after the launcher upgrade', 4_000)
      .catch(async error => {
        const delivery = await receipt(sent);
        t.diagnostic(JSON.stringify({ receiptState: delivery.state, eligibility: delivery.eligibility, nativeTurns: (await turns()).length }));
        throw error;
      });
    assert.equal(next.params.threadId, saved.sessionId);
    const finished = await finish(sent, next, 'Retained context still available.');
    assert.equal(finished.activationId, activationId);
    const attempts = store.sqlite.prepare(`SELECT injection.state, run.id, run.status, run.scope_key
      FROM prompt_injection_members member JOIN scheduler_prompt_injections injection ON injection.id=member.injection_id
      JOIN scheduler_runs run ON run.id=injection.run_id
      WHERE member.activation_id=? AND injection.kind='turn' AND injection.submitted_at IS NOT NULL`).all(activationId);
    assert.equal(attempts.length, 1);
    const [attempt] = attempts;
    assert.equal(attempt.state, 'acknowledged');
    assert.equal(attempt.status, 'completed');
    assert.equal(attempt.scope_key, `conversation:${chat.id}`);
    const accepted = store.getProviderInput(attempt.id, true);
    assert.equal(accepted.exactSystemPrompt, original.exactSystemPrompt);
    assert.equal(saved.toolContractHash, store.resumeSessionState(agent.id).toolContractHash);
    assert.ok(accepted.exactPrompt.includes('use the installed ponderosa-playwright on PATH'), 'current input carries launcher guidance');
    assert.ok(accepted.exactPrompt.includes(text));
    const detail = await f.detail(agent.id);
    assert.equal(detail.messages.filter(message => message.text === 'Retained context still available.').length, 1);
    assert.equal((await turns()).length, 2);
    assert.equal(store.sqlite.prepare('SELECT count(*) AS count FROM context_rollovers WHERE agent_id=?').get(agent.id).count, 0);
    t.diagnostic(JSON.stringify({ packagedPredecessor: Boolean(baseModule), receiptState: finished.state,
      sameSession: true, sameContract: true, submittedTurns: 1, canonicalReplies: 1 }));
  }, {
    serverFactory: options => createFixtureServer(options),
    storeFactory: dir => (store = new FixtureStore(dir)),
    nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
  });
});

test('off-mode harness advertises only a verified installed browser launcher', async t => {
  if (process.platform !== 'linux' || process.arch !== 'x64') return;
  const { packagedAgentPlaywrightTurnGuidance } = await import('../../apps/server/dist/prompts.js');
  const previousPath = process.env.PATH;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const ordinaryPath = '/usr/bin:/bin';
  const retainedPrompt = communicationV3SessionPrompt(true);
  for (const change of ['writable ancestor', 'writable task runtime', 'redirected launcher', 'multiple executables']) {
    process.env.PATH = ordinaryPath;
    simulateDiscovery(t, {
      writable: change === 'writable ancestor' ? install : change === 'writable task runtime' ? runtime + '/run.sh' : undefined,
      link: change === 'redirected launcher' ? '/tmp/replacement.sh' : undefined,
      binCount: change === 'multiple executables' ? 2 : 1,
    });
    assert.equal(process.env.PATH, ordinaryPath, change);
    assert.equal(packagedAgentPlaywrightAvailability(), 'unavailable', change);
    assert.match(packagedAgentPlaywrightTurnGuidance(), /installed browser launcher is unavailable/);
    assert.deepEqual(communicationV3SessionPrompt(true), retainedPrompt);
  }
  simulateDiscovery(t);
  simulateDiscovery(t);
  assert.equal(process.env.PATH, bin + ':' + ordinaryPath);
  assert.equal(packagedAgentPlaywrightAvailability(), 'available');
  assert.match(packagedAgentPlaywrightTurnGuidance(), /use the installed ponderosa-playwright on PATH/);
  assert.deepEqual(communicationV3SessionPrompt(true), retainedPrompt);
  assert.doesNotMatch(communicationV3SessionPrompt(false).join('\n'), /ponderosa-playwright/);
});

test('packaged launcher requires its own Node and standalone launcher uses PATH', { skip: process.platform !== 'linux' }, (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'agent-playwright-node-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'Ponderosa/agent-playwright/lib/ponderosa-agent-playwright');
  const standalone = path.join(root, 'standalone');
  const node = path.join(root, 'Ponderosa/runtime/node');
  const shim = path.join(root, 'shim/node');
  const script = path.join(root, 'task.mjs');
  for (const directory of [installed, standalone, path.dirname(node), path.dirname(shim)]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(script, '');
  fs.writeFileSync(shim, '#!/bin/sh\nprintf "PATH node\\n"\n', { mode: 0o755 });
  for (const runtime of [installed, standalone]) {
    fs.copyFileSync(new URL('../../packaging/agent-playwright/run.sh', import.meta.url), path.join(runtime, 'run.sh'));
    fs.writeFileSync(path.join(runtime, 'supervisor'), '#!/bin/sh\nexec "$2"\n', { mode: 0o755 });
  }
  const launch = runtime => spawnSync('/bin/bash', [path.join(runtime, 'run.sh'), script], {
    env: { PATH: path.dirname(shim) + ':/usr/bin:/bin' }, encoding: 'utf8',
  });
  for (const unavailable of ['missing', 'non-executable']) {
    if (unavailable === 'non-executable') fs.writeFileSync(node, '', { mode: 0o644 });
    const result = launch(installed);
    assert.equal(result.status, 1, unavailable);
    assert.equal(result.stdout, '', unavailable);
    assert.match(result.stderr, /needs the installed package Node executable/, unavailable);
  }
  fs.writeFileSync(node, '#!/bin/sh\nprintf "installed node\\n"\n');
  fs.chmodSync(node, 0o755);
  const packagedResult = launch(installed);
  assert.equal(packagedResult.status, 0);
  assert.equal(packagedResult.stdout, 'installed node\n');
  const standaloneResult = launch(standalone);
  assert.equal(standaloneResult.status, 0);
  assert.equal(standaloneResult.stdout, 'PATH node\n');
});
