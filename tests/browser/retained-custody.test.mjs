import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { chatBrowserOwnerId } from '../../packages/core/dist/index.js';
import { processGroupAlive, terminateProcessGroup } from '../../packages/engines/dist/index.js';
import { createServer } from '../../apps/server/dist/app.js';
import { BrowserLaunchCgroup } from '../../apps/server/dist/browser-launch-cgroup.js';
import { chromeBrowserDriverFactory } from '../../apps/server/dist/chrome-cdp-driver.js';
import { CoordinationV3Scheduler } from '../../apps/server/dist/coordination-v3-scheduler.js';
import { BrowserServiceClient, startBrowserService } from '../../apps/server/dist/browser-service.js';
import { fixture as schedulerFixture, until } from '../shared/fixture.mjs';

const options = { skip: process.platform === 'win32', timeout: 30_000 };

async function fixture(t, beforeClose, contained = true, native = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-custody-'));
  const dataDir = path.join(root, 'data');
  const socket = path.join(root, 'browser.sock');
  const setup = new AgentStore(dataDir);
  const project = setup.createProject({ label: 'Test namespace', hostPath: root, defaultEngine: 'codex' });
  const chat = setup.createConversation(project.id, { title: 'Retained custody fixture' });
  setup.close();

  let app, broker, child;
  let launches = 0;
  const stopChild = async () => {
    if (child) await terminateProcessGroup(child, { label: 'Owned browser fixture', termGraceMs: 750 });
  };
  const startBroker = async () => {
    broker = await startBrowserService(socket, dataDir, native ? chromeBrowserDriverFactory(dataDir, undefined, true) : async (_id, _console, publish) => {
      launches++;
      const owned = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      child = owned;
      await once(owned, 'spawn');
      const driver = {
        isAlive: () => processGroupAlive(owned),
        close: async () => {
          await beforeClose?.();
          await terminateProcessGroup(owned, { label: 'Owned browser fixture', termGraceMs: 750 });
        },
        // This inert script has no code path that starts a descendant.
        verifyContainedTermination: () => contained && (owned.exitCode !== null || owned.signalCode !== null),
        pages: async () => ({ activePageId: 'blank', pages: [{ pageId: 'blank', url: 'about:blank', title: 'Blank', active: true, isNew: false, closable: false }] }),
        cancelPendingFileChooser: async () => {},
      };
      publish(driver, { complete: true, coversReturnedDriver: true });
      return driver;
    });
  };
  const stopBroker = async () => {
    const old = broker;
    broker = undefined;
    await old.close();
  };
  const stopApp = async () => {
    const old = app;
    app = undefined;
    old.prepareForShutdown();
    await old.close();
  };
  t.after(async () => {
    try {
      if (app) await stopApp().catch(error => {
        assert.match(String(error), /shutdown did not complete/);
      });
    } finally {
      try { if (broker) await stopBroker(); }
      finally { await stopChild(); await rm(root, { recursive: true, force: true }); }
    }
  });
  const ownerKey = chatBrowserOwnerId(chat.id);
  const browser = `/api/projects/${ownerKey}/browser`;
  const custodyDir = path.join(dataDir, 'retained-browser-sessions');
  const proofDir = path.join(dataDir, 'retained-browser-terminations');
  return {
    chat, project, browser, ownerKey, custodyDir, proofDir, socket, startBroker, stopBroker, stopApp,
    launchCount: () => launches, alive: () => Boolean(child && processGroupAlive(child)),
    async startApp() {
      app = createServer({ dataDir, browserServiceSocket: socket, logger: false, engines: [], allowedBrowseRoots: [root] });
      await app.ready();
    },
    async api(method, url, status = 200, payload) {
      const result = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
      assert.equal(result.statusCode, status, result.body);
      return result.json();
    },
  };
}

test('same supervisor adopts the browser, and a later witnessed shutdown retires only the exact checkpoint', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const recorded = JSON.parse(await readFile(checkpoint, 'utf8'));
  assert.equal(recorded.checkpointVersion, 3);
  assert.match(recorded.launchGeneration, /^[a-f0-9-]{36}$/);
  await f.stopApp();
  assert.equal(f.alive(), true);
  await f.startApp();
  assert.equal((await f.api('GET', f.browser)).id, opened.id);
  assert.equal(f.launchCount(), 1);
  await f.stopApp();

  const body = await readFile(checkpoint, 'utf8');
  const before = JSON.parse(body);
  await f.stopBroker();
  assert.equal(f.alive(), false);
  const proofFile = path.join(f.proofDir, `${opened.id}-${before.launchGeneration}.json`);
  const proof = await readFile(proofFile, 'utf8');
  assert.equal(JSON.parse(proof).checkpointSha256, createHash('sha256').update(body).digest('hex'));
  await f.startBroker();
  await f.startApp();
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
  assert.equal(await readFile(proofFile, 'utf8'), proof);
  assert.equal((await f.api('GET', '/api/ready', 503)).deploymentDrain.retainedBrowserCustody, 0);
  assert.equal((await f.api('GET', `/api/conversations/${f.chat.id}`)).conversation.title, f.chat.title);
  await f.api('GET', f.browser, 404);
  assert.equal(f.launchCount(), 1);
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
});

test('receipt drift during observed supervisor close remains held across restart and blocks both resume and reconnect', options, async t => {
  let enterClose, releaseClose;
  const closing = new Promise(resolve => { enterClose = resolve; });
  const released = new Promise(resolve => { releaseClose = resolve; });
  t.after(() => releaseClose());
  const f = await fixture(t, async () => { enterClose(); await released; });
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  await f.stopApp();
  const original = Buffer.concat([
    (await readFile(checkpoint)).subarray(0, -1), Buffer.from(',"ignored":"'), Buffer.from([0x80]), Buffer.from('"}'),
  ]);
  await writeFile(checkpoint, original);
  const stopping = f.stopBroker();
  await closing;
  const changed = Buffer.from(original);
  changed[changed.length - 3] = 0x81;
  assert.equal(changed.toString('utf8'), original.toString('utf8'));
  try { await writeFile(checkpoint, changed); }
  finally { releaseClose(); }
  await stopping;
  assert.equal(f.alive(), false);
  await assert.rejects(readdir(f.proofDir), { code: 'ENOENT' });

  await f.startBroker();
  await f.startApp();
  const ready = await f.api('GET', '/api/ready', 503);
  assert.equal(ready.acceptingDurableIntake, true);
  assert.equal(ready.leasingRuns, false);
  assert.equal(ready.deploymentDrain.readyForRestart, false);
  assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
  assert.equal(ready.checks.retainedBrowserCustody.ok, false);
  assert.ok(ready.deploymentDrain.blockers.some(item => item.kind === 'browser_custody'));
  assert.ok(!JSON.stringify(ready).includes(opened.id), 'public readiness contains no session identity');
  assert.equal((await f.api('GET', '/api/diagnostics/ready', 503)).checks.retainedBrowserCustody.ok, false);
  assert.equal((await f.api('POST', '/api/deployment/resume', 409)).code, 'browser_recovery_required');
  assert.equal((await f.api('POST', `${f.browser}/reconnect`, 409)).code, 'browser_recovery_required');
  assert.equal((await f.api('DELETE', f.browser, 409)).code, 'browser_recovery_required');
  assert.deepEqual(await readFile(checkpoint), changed);
  assert.equal(f.launchCount(), 1);
});

test('unbound legacy custody survives a fresh supervisor and remains blocked', options, async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const record = JSON.stringify({
    checkpointVersion: 2, id, projectId: f.project.id, agentId: f.ownerKey,
    runId: `chat:v1:${f.chat.id}`, owner: { version: 1, kind: 'chat', conversationId: f.chat.id },
    conversationId: f.chat.id, profileMode: 'disposable', openedAt: new Date().toISOString(), controlEpoch: 1,
  });
  await mkdir(f.custodyDir, { recursive: true });
  const checkpoint = path.join(f.custodyDir, `${id}.json`);
  await writeFile(checkpoint, record, { mode: 0o600 });
  await f.startApp();
  const ready = await f.api('GET', '/api/ready', 503);
  assert.equal(ready.acceptingDurableIntake, true);
  assert.equal(ready.leasingRuns, false);
  assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
  await f.api('POST', '/api/deployment/resume', 409);
  assert.equal((await f.api('GET', `/api/conversations/${f.chat.id}`)).conversation.title, f.chat.title);
  await f.api('PATCH', `/api/conversations/${f.chat.id}`, 200, { title: 'Durable intake during custody hold', defaultEngine: null });
  await f.stopApp();
  await f.startBroker();
  await f.startApp();
  assert.equal((await f.api('GET', f.browser)).status, 'failed');
  assert.equal((await f.api('GET', `/api/conversations/${f.chat.id}`)).conversation.title, 'Durable intake during custody hold');
  assert.equal((await f.api('GET', '/api/ready', 503)).deploymentDrain.retainedBrowserCustody, 1);
  await f.api('POST', '/api/deployment/resume', 409);
  assert.equal(await readFile(checkpoint, 'utf8'), record);
  assert.equal(f.launchCount(), 0);
});

test('an equal session ID in the broker cannot adopt or rewrite unbound legacy bytes', options, async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const owner = { version: 1, kind: 'chat', conversationId: f.chat.id };
  const body = JSON.stringify({
    checkpointVersion: 2, id, owner, conversationId: f.chat.id, projectId: f.project.id,
    agentId: f.ownerKey, runId: `chat:v1:${f.chat.id}`, profileMode: 'disposable',
    openedAt: new Date().toISOString(), controlEpoch: 5,
  });
  await mkdir(f.custodyDir, { recursive: true });
  const checkpoint = path.join(f.custodyDir, `${id}.json`);
  await writeFile(checkpoint, body, { mode: 0o600 });
  await f.startBroker();
  const oldClient = new BrowserServiceClient(f.socket);
  await oldClient.claim();
  const unbound = await oldClient.driver(id, undefined, { owner });
  await unbound.suspend();
  await f.startApp();
  assert.equal((await f.api('GET', f.browser)).status, 'failed');
  assert.equal((await f.api('POST', '/api/deployment/resume', 409)).code, 'browser_recovery_required');
  assert.equal(await readFile(checkpoint, 'utf8'), body);
  assert.equal(f.launchCount(), 1);
});

test('a generation-bound driver refuses broker access without the exact generation', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  const client = new BrowserServiceClient(f.socket);
  await client.claim();
  const owner = { version: 1, kind: 'chat', conversationId: f.chat.id };
  const id = randomUUID(), generation = randomUUID();
  const driver = await client.driver(id, undefined, { owner, retainedLaunchGeneration: generation });
  await assert.rejects(client.driver(id, undefined, { owner }, true), /launch generation changed/);
  await assert.rejects(client.driver(id, undefined, { owner, retainedLaunchGeneration: randomUUID() }, true), /launch generation changed/);
  const exact = await client.driver(id, undefined, { owner, retainedLaunchGeneration: generation }, true);
  assert.equal(exact.isAlive(), true);
  await exact.suspend();
  await driver.suspend();
});

test('reconnect rotates the launch, and earlier or changed-scope termination evidence cannot retire it', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const first = JSON.parse(await readFile(checkpoint, 'utf8'));
  const next = await f.api('POST', `${f.browser}/reconnect`);
  const second = JSON.parse(await readFile(checkpoint, 'utf8'));
  assert.equal(next.id, opened.id);
  assert.notEqual(second.launchGeneration, first.launchGeneration);
  const firstProof = path.join(f.proofDir, `${opened.id}-${first.launchGeneration}.json`);
  assert.equal(JSON.parse(await readFile(firstProof, 'utf8')).generation, first.launchGeneration);
  await f.stopApp();
  await f.stopBroker();
  await f.startBroker();
  const secondProof = path.join(f.proofDir, `${opened.id}-${second.launchGeneration}.json`);
  const exact = JSON.parse(await readFile(secondProof, 'utf8'));
  const retained = await readFile(checkpoint, 'utf8');

  const oldWitness = await readFile(firstProof, 'utf8');
  await writeFile(secondProof, oldWitness);
  await f.startApp();
  await f.api('POST', '/api/deployment/resume', 409);
  assert.equal(await readFile(checkpoint, 'utf8'), retained);
  await assert.rejects(f.stopApp(), /shutdown did not complete/);

  await writeFile(secondProof, JSON.stringify({ ...exact, projectId: randomUUID() }));
  await f.startApp();
  assert.equal((await f.api('GET', '/api/ready', 503)).deploymentDrain.retainedBrowserCustody, 1);
  assert.equal(await readFile(checkpoint, 'utf8'), retained);
  assert.equal(f.launchCount(), 2);
});

test('pending and failed witness closes block resume until an exact retry settles custody', options, async t => {
  let enterClose, releaseClose;
  const closing = new Promise(resolve => { enterClose = resolve; });
  const released = new Promise(resolve => { releaseClose = resolve; });
  const f = await fixture(t, async () => { enterClose(); await released; });
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  await writeFile(f.proofDir, 'Fixture prevents proof-directory creation.');
  const expectResumeHeld = async () => {
    const ready = await f.api('GET', '/api/ready', 503);
    assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
    assert.equal((await f.api('POST', '/api/deployment/resume', 409)).code, 'browser_recovery_required');
    assert.equal((await f.api('GET', '/api/ready', 503)).leasingRuns, false);
  };
  let before;
  try {
    const close = f.api('DELETE', f.browser, 500);
    try {
      await closing;
      await expectResumeHeld();
    } finally {
      releaseClose();
      await close;
    }
    assert.equal(f.alive(), false);
    await expectResumeHeld();
    before = await readFile(checkpoint, 'utf8');
  } finally {
    await rm(f.proofDir);
  }
  assert.equal((await f.api('DELETE', f.browser)).status, 'closed');
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
  const proof = JSON.parse(await readFile(path.join(f.proofDir, (await readdir(f.proofDir))[0]), 'utf8'));
  assert.equal(proof.checkpointSha256, createHash('sha256').update(before).digest('hex'));
  assert.equal(f.launchCount(), 1);
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
});

test('resume requires a fresh broker check even with a recently live retained driver', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  await f.api('POST', f.browser, 200, {});
  await f.api('POST', '/api/deployment/drain');
  const hiddenSocket = `${f.socket}.held`;
  await rename(f.socket, hiddenSocket);
  try {
    await f.api('POST', '/api/deployment/resume', 409);
    const ready = await f.api('GET', '/api/ready', 503);
    assert.equal(ready.acceptingDurableIntake, true);
    assert.equal(ready.leasingRuns, false);
    assert.equal(ready.deploymentDrain.retainedBrowserCustody, 0);
    assert.ok(ready.deploymentDrain.blockers.some(item => item.kind === 'browser_broker'));
    assert.equal(f.alive(), true);
  } finally {
    await rename(hiddenSocket, f.socket);
  }
});

test('broker loss pauses admission and recovery starts queued work once', options, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-scheduler-'));
  const socket = path.join(root, 'browser.sock');
  const hiddenSocket = `${socket}.held`;
  t.after(() => rm(root, { recursive: true, force: true }));
  const broker = await startBrowserService(socket, root, async () => assert.fail('Scheduler fixture should never open a browser'));
  let store;
  let f;
  try {
    f = await schedulerFixture({ browserServiceSocket: socket, storeFactory: dir => (store = new AgentStore(dir)) });
    const chat = await f.createChat('Broker outage admission');
    const agent = await f.createIdleAgent(chat, 'Controlled scheduler worker');
    const runs = () => store.sqlite.prepare('SELECT id, status FROM scheduler_runs WHERE agent_id = ?').all(agent.id);
    const injections = () => store.sqlite.prepare(`
      SELECT injection.id, injection.state FROM scheduler_prompt_injections injection
      JOIN scheduler_runs run ON run.id = injection.run_id WHERE run.agent_id = ?
    `).all(agent.id);
    const paused = async () => !(await f.api('GET', '/api/launcher/status').then(f.ok)).leasingRuns;
    const assertUndelivered = () => {
      assert.deepEqual(runs(), []);
      assert.deepEqual(injections(), []);
      assert.equal(f.turns.length, 0);
    };

    assert.equal((await f.api('POST', '/api/deployment/resume').then(f.ok)).leasingRuns, true);
    await rename(socket, hiddenSocket);
    try {
      await f.send(agent.id, 'Complete this queued synthetic activation exactly once.');
      assert.ok(store.sqlite.prepare('SELECT 1 FROM agent_activations WHERE agent_id = ?').get(agent.id));
      await until(paused, 'broker outage to pause leasing', 4_000);
      assert.equal((await f.api('GET', '/api/ready')).status, 503);
      assertUndelivered();
    } finally {
      await rename(hiddenSocket, socket);
    }
    const detail = await f.settled(agent.id);
    assert.deepEqual(runs().map(run => run.status), ['completed']);
    assert.deepEqual(injections().map(injection => injection.state), ['acknowledged']);
    assert.equal(f.turns.length, 1);
    assert.equal(detail.messages.filter(message => message.role === 'assistant' && message.text === 'Explicit fixture reply').length, 1);
  } finally {
    try { await f?.dispose(); }
    finally { await broker.close(); }
  }
});

for (const [code, manual] of [['timeout', false], ['timeout', true], ['lease_rejected', false], ['unknown', false], ['unresolved_custody', true]]) {
  test(`a broker ${code} holds until custody is known${manual ? ' and the operator resumes' : ''}`, options, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pbr-timeout-'));
    const socket = path.join(root, 'browser.sock');
    let failNextLease = false, custodyFailed = false, custodyFailures = 0;
    let permitCustody;
    const custodyGate = new Promise(resolve => { permitCustody = resolve; });
    const broker = createHttpServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      const message = JSON.parse(body);
      if (message.operation === 'verify_application_lease' && failNextLease) {
        failNextLease = false;
        if (code === 'timeout') return;
        res.end(JSON.stringify({ error: code === 'lease_rejected' ? 'Browser application lease expired.' : 'Synthetic verification error' }));
        return;
      }
      if (message.operation === 'check_custody') await custodyGate;
      const result = message.operation === 'negotiate_owner' ? { ownerProtocol: message.ownerProtocol }
        : message.operation === 'claim' ? { ownerProtocol: message.ownerProtocol, lease: 'synthetic-lease', sessions: [] }
        : message.operation === 'check_custody' ? [] : true;
      if (message.operation === 'check_custody' && custodyFailed) custodyFailures++;
      res.end(JSON.stringify(message.operation === 'check_custody' && custodyFailed
        ? { error: 'Browser service has unresolved custody.' } : { result }));
    });
    broker.listen(socket);
    await once(broker, 'listening');
    let f;
    try {
      f = await schedulerFixture({ browserServiceSocket: socket });
      const chat = await f.createChat('Timeout recovery');
      const agent = await f.createIdleAgent(chat, 'Queued worker');
      custodyFailed = true;
      const custodyFirst = code === 'unresolved_custody';
      if (custodyFirst) {
        await f.api('POST', '/api/deployment/drain').then(f.ok);
        permitCustody();
        assert.equal((await f.api('POST', '/api/deployment/resume')).status, 409);
      } else {
        failNextLease = true;
      }
      const first = await until(async () => {
        const { body } = await f.api('GET', '/api/ready');
        const hold = body.deploymentDrain.browserBrokerHold;
        return hold?.code === code && hold;
      }, 'first broker failure recorded');
      assert.equal(first.phase, custodyFirst ? 'custody' : 'lease');
      assert.ok(Date.parse(first.failedAt));
      permitCustody();
      await f.send(agent.id, 'Only one synthetic turn');
      if (custodyFirst) {
        failNextLease = true;
        assert.equal((await f.api('POST', '/api/deployment/resume')).status, 409);
      }
      const held = await until(async () => {
        const { body } = await f.api('GET', '/api/ready');
        return custodyFailures >= (custodyFirst ? 1 : 2) && body;
      }, 'recovery held by custody');
      assert.deepEqual(held.deploymentDrain.browserBrokerHold, first);
      assert.equal(held.deploymentDrain.retainedBrowserCustody, 0);
      assert.equal(held.leasingRuns, false);
      assert.equal(f.turns.length, 0);
      if (manual && !custodyFirst) await f.api('POST', '/api/deployment/drain').then(f.ok);
      custodyFailed = false;
      if (custodyFirst) await f.api('POST', '/api/deployment/resume').then(f.ok);
      const recovered = await until(async () => {
        const { body } = await f.api('GET', '/api/ready');
        const hold = body.deploymentDrain.browserBrokerHold;
        return hold?.recoveredAt && hold;
      }, 'custody recovered');
      const { recoveredAt, ...cause } = recovered;
      assert.deepEqual(cause, first);
      assert.ok(Date.parse(recoveredAt) >= Date.parse(first.failedAt));
      if (manual && !custodyFirst) {
        const { body } = await f.api('GET', '/api/ready');
        assert.equal(body.leasingRuns, false);
        assert.equal(body.deploymentDrain.state, 'draining');
        assert.equal(f.turns.length, 0);
        await f.api('POST', '/api/deployment/resume').then(f.ok);
      }
      await f.settled(agent.id);
      assert.equal(f.turns.length, 1);
    } finally {
      permitCustody();
      try { await f?.dispose(); } finally {
        broker.closeAllConnections();
        await new Promise(resolve => broker.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    }
  });
}

test('broker failure during candidate preflight cannot reach the Run lease transaction', async t => {
  let brokerAlive = true;
  const scheduler = new CoordinationV3Scheduler({
    expireDue: () => {},
    recoverExpiredRuns: () => {},
    claimOutbox: () => [],
    activeRunCount: () => 0,
    leaseNextRun: () => assert.fail('an unavailable broker reached the lease transaction'),
  }, async () => assert.fail('an unavailable broker reached provider dispatch'), {
    workerId: 'inert-worker',
    checkAdmission: async () => brokerAlive,
    prepareRunAdmission: async () => { brokerAlive = false; return 'queued-activation'; },
  });
  t.after(() => scheduler.requestStop());
  assert.equal(await scheduler.drainOnce(), 0);
  assert.equal(scheduler.isLeasingRuns(), false);
});

const delegated = process.platform === 'linux' && process.env.PONDEROSA_TEST_BROWSER_CGROUP === '1';
test('sealed Linux containment kills descendants outside the original process group', {
  ...options, skip: !delegated,
}, async t => {
  const cgroup = new BrowserLaunchCgroup();
  t.after(() => cgroup.close());
  const parent = cgroup.spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
    console.log(child.pid);
    child.unref();
  `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(parent, 'exit');
  let data = '';
  for await (const chunk of parent.stdout) data += chunk.toString();
  assert.deepEqual(await exited, [0, null]);
  const escaped = Number(data.trim());
  assert.ok(Number.isSafeInteger(escaped) && escaped > 1 && escaped !== parent.pid);
  const joined = await readFile(`/proc/${escaped}/cgroup`, 'utf8');
  assert.match(joined, /\/browser-[a-f0-9-]{36}\n$/u);
  assert.equal(cgroup.verifyContainedTermination(), false);
  await cgroup.close();
  assert.equal(cgroup.verifyContainedTermination(), true);
  const late = cgroup.spawn('/bin/sh', ['-c', 'exit 0'], { stdio: 'ignore' });
  assert.deepEqual(await once(late, 'exit'), [125, null], 'late launch crossed the sealed cgroup');
});

test('the shipped Linux Chrome launcher retires its exact contained checkpoint', {
  ...options, skip: !delegated,
}, async t => {
  const f = await fixture(t, undefined, true, true);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  assert.equal(opened.capabilities.nativeDisplay, true);
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const body = await readFile(checkpoint);
  const generation = JSON.parse(body).launchGeneration;
  assert.equal((await f.api('DELETE', f.browser)).status, 'closed');
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
  const proof = JSON.parse(await readFile(path.join(f.proofDir, `${opened.id}-${generation}.json`), 'utf8'));
  assert.equal(proof.checkpointSha256, createHash('sha256').update(body).digest('hex'));
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
});

test('restart holds the exact receipt when witness persistence failed', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const before = await readFile(checkpoint);
  await writeFile(f.proofDir, 'Fixture prevents proof-directory creation.');
  try {
    await f.api('DELETE', f.browser, 500);
    assert.equal(f.alive(), false);
    await assert.rejects(f.stopApp(), /shutdown did not complete/);
    await f.startApp();
    const ready = await f.api('GET', '/api/ready', 503);
    assert.equal(ready.acceptingDurableIntake, true);
    assert.equal(ready.leasingRuns, false);
    assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
    await f.api('POST', '/api/deployment/resume', 409);
    assert.deepEqual(await readFile(checkpoint), before);
    assert.equal(f.launchCount(), 1);
  } finally {
    await rm(f.proofDir);
  }
});

test('observed process-group exit without containment proof preserves custody across restart', options, async t => {
  const f = await fixture(t, undefined, false);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const before = await readFile(checkpoint);
  await f.api('DELETE', f.browser, 500);
  assert.equal(f.alive(), false);
  await f.api('POST', '/api/deployment/resume', 409);
  await assert.rejects(f.stopApp(), /shutdown did not complete/);
  await f.stopBroker();
  await assert.rejects(readdir(f.proofDir), { code: 'ENOENT' });
  await f.startBroker();
  await f.startApp();
  await f.api('POST', '/api/deployment/resume', 409);
  assert.deepEqual(await readFile(checkpoint), before);
  assert.equal(f.launchCount(), 1);
});

test('receipt retirement requires exclusive supported writer custody', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  const nativeHost = new URL('../../packages/native-host/dist/index.js', import.meta.url).href;
  const attempt = `
    import { DataDirectoryAuthority } from ${JSON.stringify(nativeHost)};
    try { new DataDirectoryAuthority(process.argv[1]).close(); }
    catch (error) { console.log(error.code); }
  `;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', attempt, path.dirname(f.custodyDir)], { encoding: 'utf8' }).trim(), 'DATA_DIRECTORY_OWNED');
  await f.stopApp();
  await f.stopBroker();
  const before = await readFile(checkpoint);
  await chmod(f.custodyDir, 0o770);
  try {
    await f.startBroker();
    await f.startApp();
    await f.api('POST', '/api/deployment/resume', 409);
    assert.deepEqual(await readFile(checkpoint), before);
    await assert.rejects(f.stopApp(), /shutdown did not complete/);
  } finally {
    await chmod(f.custodyDir, 0o700);
  }
  await f.startApp();
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
});
