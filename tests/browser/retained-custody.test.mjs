import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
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
import { BrowserServiceClient, startBrowserService } from '../../apps/server/dist/browser-service.js';
import { fixture as schedulerFixture, until } from '../shared/fixture.mjs';
import { createBrowserAuthority } from '../../apps/server/dist/browser-authority.js';
import { registerBrowserRoutes } from '../../apps/server/dist/routes/browsers.js';
import { registerComputerUseRoutes } from '../../apps/server/dist/routes/computer-use.js';
import { registerGuardedFixtureRoute } from '../../apps/server/dist/guarded-browser-fixture.js';
import { registerGuardedFormRoute } from '../../apps/server/dist/guarded-browser-form.js';
import { registerGuardedHostedSubmit } from '../../apps/server/dist/guarded-hosted-submit.js';
import { LocalBrowserHub } from '../../apps/server/dist/local-browser-hub.js';

const fastify = createRequire(new URL('../../apps/server/package.json', import.meta.url))('fastify');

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
      await until(async () => {
        const ready = (await app.inject({ method: 'GET', url: '/api/ready' })).json();
        return ready.managedBrowser?.availability !== 'recovering';
      }, 'enabled retained browser recovery');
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

test('receipt drift during observed supervisor close remains held across restart and blocks browser reconnect', options, async t => {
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
  assert.equal(ready.leasingRuns, true);
  assert.equal(ready.deploymentDrain.readyForRestart, false);
  assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
  assert.equal(ready.checks.retainedBrowserCustody.ok, false);
  assert.ok(ready.deploymentDrain.blockers.some(item => item.kind === 'browser_custody'));
  assert.ok(!JSON.stringify(ready).includes(opened.id), 'public readiness contains no session identity');
  assert.equal((await f.api('GET', '/api/diagnostics/ready', 503)).checks.retainedBrowserCustody.ok, false);
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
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
  assert.equal(ready.leasingRuns, true);
  assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
  assert.equal((await f.api('GET', `/api/conversations/${f.chat.id}`)).conversation.title, f.chat.title);
  await f.api('PATCH', `/api/conversations/${f.chat.id}`, 200, { title: 'Durable intake during custody hold', defaultEngine: null });
  await f.stopApp();
  await f.startBroker();
  await f.startApp();
  assert.equal((await f.api('GET', f.browser)).status, 'failed');
  assert.equal((await f.api('GET', `/api/conversations/${f.chat.id}`)).conversation.title, 'Durable intake during custody hold');
  assert.equal((await f.api('GET', '/api/ready', 503)).deploymentDrain.retainedBrowserCustody, 1);
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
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
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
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
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
  assert.equal(await readFile(checkpoint, 'utf8'), retained);
  await assert.rejects(f.stopApp(), /shutdown did not complete/);

  await writeFile(secondProof, JSON.stringify({ ...exact, projectId: randomUUID() }));
  await f.startApp();
  assert.equal((await f.api('GET', '/api/ready', 503)).deploymentDrain.retainedBrowserCustody, 1);
  assert.equal(await readFile(checkpoint, 'utf8'), retained);
  assert.equal(f.launchCount(), 2);
});

test('pending and failed witness closes block safe restart until an exact retry settles custody', options, async t => {
  let enterClose, releaseClose;
  const closing = new Promise(resolve => { enterClose = resolve; });
  const released = new Promise(resolve => { releaseClose = resolve; });
  const f = await fixture(t, async () => { enterClose(); await released; });
  await f.startBroker();
  await f.startApp();
  const opened = await f.api('POST', f.browser, 200, {});
  const checkpoint = path.join(f.custodyDir, `${opened.id}.json`);
  await writeFile(f.proofDir, 'Fixture prevents proof-directory creation.');
  const expectCustodyHeld = async () => {
    const ready = await f.api('GET', '/api/ready', 503);
    assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
    assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
    assert.equal((await f.api('POST', '/api/deployment/drain')).readyForRestart, false);
    assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
  };
  let before;
  try {
    const close = f.api('DELETE', f.browser, 500);
    try {
      await closing;
      await expectCustodyHeld();
    } finally {
      releaseClose();
      await close;
    }
    assert.equal(f.alive(), false);
    await expectCustodyHeld();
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

test('a displaced broker refuses an actual browser operation without pausing ordinary admission', options, async t => {
  const f = await fixture(t);
  await f.startBroker();
  await f.startApp();
  await f.api('POST', f.browser, 200, {});
  const hiddenSocket = `${f.socket}.held`;
  await rename(f.socket, hiddenSocket);
  try {
    await f.api('POST', `${f.browser}/reconnect`, 503, {});
    const ready = await f.api('GET', '/api/ready', 503); // No provider in this fixture.
    assert.equal(ready.acceptingDurableIntake, true);
    assert.equal(ready.leasingRuns, true);
    assert.equal(f.alive(), true);
    assert.equal(f.launchCount(), 1);
  } finally {
    await rename(hiddenSocket, f.socket);
  }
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
    assert.equal(ready.leasingRuns, true);
    assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
    assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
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
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
  await assert.rejects(f.stopApp(), /shutdown did not complete/);
  await f.stopBroker();
  await assert.rejects(readdir(f.proofDir), { code: 'ENOENT' });
  await f.startBroker();
  await f.startApp();
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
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
    assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
    assert.deepEqual(await readFile(checkpoint), before);
    await assert.rejects(f.stopApp(), /shutdown did not complete/);
  } finally {
    await chmod(f.custodyDir, 0o700);
  }
  await f.startApp();
  await assert.rejects(readFile(checkpoint), { code: 'ENOENT' });
  assert.equal((await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
});

test('managed browser off stays offline and preserves the unresolved checkpoint', options, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-off-'));
  const dataDir = path.join(root, 'data'), socket = path.join(root, 'stale.sock');
  const store = new AgentStore(dataDir);
  const traffic = [];
  const broker = createHttpServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const { operation, ownerProtocol } = JSON.parse(raw);
    traffic.push(operation);
    response.end(JSON.stringify({ result: { ownerProtocol, lease: 'inert-stale-lease', sessions: [] } }));
  });
  const authorities = [];
  t.after(async () => {
    try {
      for (const authority of authorities) authority.browserProfiles.close();
      store.close();
      if (broker.listening) await new Promise(resolve => broker.close(resolve));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  const context = {
    dataDir, store, assets: {}, activeRuns: new Map(), publish() {}, logWarn() {},
    managedBrowserPolicy: {mode: "off", source: "environment"},
    assertRecoveredBeforeOpen() {}, async verifyManagedBrowserBroker() {},
  };
  const checkpointDir = path.join(dataDir, 'retained-browser-sessions');
  await mkdir(checkpointDir, { recursive: true });
  const checkpoint = path.join(checkpointDir, `${randomUUID()}.json`);
  const retained = Buffer.from('{"fixture":"ambiguous retained custody"}');
  await writeFile(checkpoint, retained, { mode: 0o600 });

  for (const stale of [true, false]) {
    if (stale) {
      broker.listen(socket);
      await once(broker, 'listening');
    } else await new Promise(resolve => broker.close(resolve));
    const authority = createBrowserAuthority({ ...context, browserServiceSocket: socket });
    authorities.push(authority);
    await authority.restoreSharedBrowsers();
    assert.deepEqual(traffic, [], 'broker traffic while off');
    assert.equal(authority.verifyBrowserBrokerLease, undefined);
    assert.equal(await authority.verifyRetainedBrowserCustody(), false);
    assert.deepEqual(await readFile(checkpoint), retained);
  }
});

test('managed browser off fences exact stale action routes while keeping historical reads and Desktop cleanup', options, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-routes-off-'));
  const dataDir = path.join(root, 'data');
  const store = new AgentStore(dataDir);
  const project = store.createProject({ label: 'Synthetic scope', hostPath: root, defaultEngine: 'codex' });
  const chat = store.createConversation(project.id, { title: 'Synthetic Chat' });
  const owner = { version: 1, kind: 'chat', conversationId: chat.id };
  const ownerKey = chatBrowserOwnerId(chat.id);
  const agentId = 'inert-agent', runId = 'inert-run', sessionId = randomUUID();
  const runScope = { owner, projectId: project.id, conversationId: chat.id, agentId, runId };
  const scope = { ...runScope, agentId: ownerKey, runId: `chat:v1:${chat.id}` };
  const savedScope = { ...scope, owner: { version: 1, kind: 'saved' }, agentId: 'project-browser:saved-browser' };
  const token = 'k'.repeat(43);
  const hash = createHash('sha256').update(token).digest('hex');
  const extensionOrigin = `chrome-extension://${'a'.repeat(32)}`;
  const fixtureEnv = {
    PONDEROSA_GUARDED_FIXTURE_ORIGIN: 'http://127.0.0.1:1',
    PONDEROSA_GUARDED_FORM_ORIGINS: 'http://127.0.0.1:1',
    PONDEROSA_GUARDED_FIXTURE_SCOPE: `${project.id}:${chat.id}:${agentId}`,
    PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256: hash,
    PONDEROSA_GUARDED_HOSTED_SUBMIT_TOKEN_SHA256: hash,
    PONDEROSA_CHROME_SHARING_EXTENSION_ORIGIN: extensionOrigin,
  };
  const savedEnv = Object.fromEntries(Object.keys(fixtureEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixtureEnv);
  const effects = [];
  const attempt = async () => { effects.push('driver'); throw new Error('Synthetic driver refused launch'); };
  const authority = createBrowserAuthority({
    dataDir, store, assets: {}, activeRuns: new Map(), publish() {}, logWarn() {},
    driverFactory: attempt, managedBrowserPolicy: {mode: "off", source: "environment"},
    assertRecoveredBeforeOpen() {}, async verifyManagedBrowserBroker() {},
  });
  const { browserSessions, projectBrowserSessions, browserProfiles } = authority;
  const app = fastify({ logger: false });
  t.after(async () => {
    try { await app.close(); await browserSessions.closeAll('fixture_done'); await projectBrowserSessions.closeAll('fixture_done'); }
    finally {
      browserProfiles.close();
      store.close();
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  const profile = browserProfiles.createProfile(ownerKey, 'Retained fixture profile', project.id);
  browserProfiles.promoteSavedBrowser(ownerKey, profile.id);
  browserProfiles.setSavedBrowserAccess(project.id, agentId, true);
  const hub = new LocalBrowserHub();
  const pairing = hub.pairing(ownerKey, undefined, undefined, true);
  const chrome = hub.claim(pairing.code, { url: 'about:blank', title: 'Fixture', instanceId: randomUUID() },
    () => true);
  registerBrowserRoutes(app, {
    ...authority, localBrowserHub: hub, projectExists: () => true, agentExists: () => true,
    projectDeletionInProgress: () => false, agentDeletionInProgress: () => false,
    operatorBrowserScope: () => runScope,
    browserOwnerForAgent: () => ownerKey,
    projectBrowserScope: key => key === 'saved-browser' ? savedScope : scope,
    liveSseClosures: new Set(), getProjectBrowserGrant: () => ({ agentId, runId, browser: 'chrome_with_pine_fallback' }),
    setProjectBrowserGrant() { effects.push('grant'); }, deleteProjectBrowserGrant() { effects.push('revoke'); },
    activeProjectBrowserController: () => ({ grant: { agentId, runId }, privateScope: () => runScope }),
  });
  assert.equal(app.server.listenerCount('upgrade'), 0, 'no hosted desktop upgrade handler while off');
  const guardedScope = () => ({ ...scope, actorAgentId: agentId, actorRunId: runId });
  registerGuardedFixtureRoute(app, dataDir, projectBrowserSessions, guardedScope);
  registerGuardedFormRoute(app, dataDir, projectBrowserSessions, guardedScope, async () => {
    effects.push('approval');
    return () => true;
  });
  registerGuardedHostedSubmit(app, dataDir, projectBrowserSessions, guardedScope);

  // Exercise the authority route with an inert authenticated Run. Desktop is
  // represented by a controlled session, so neither macOS nor a window opens.
  const run = { runId, messageCapability: token };
  let desktop = { id: sessionId, app: 'browser' };
  registerComputerUseRoutes(app, {
    store: { sqlite: store.sqlite, getAgent: () => ({ id: agentId }) },
    workspace: { getPreferences: () => ({ computerUseEnabled: true }) },
    activeRuns: new Map([[agentId, run]]), capabilities: new Map([[token, { agentId }]]),
    managedBrowserEnabled: false, ownsRun: () => true, browserProfiles,
    available: () => { effects.push('Computer Use availability'); return true; },
    sessions: {
      statuses: () => [desktop], byAgent: () => desktop, byOperator: () => desktop,
      frame: async () => { effects.push(desktop.app); return { png: Buffer.from('inert-frame'), view: {} }; },
      stop: async () => { effects.push('explicit stop'); },
    },
  });

  const chatBrowser = `/api/projects/${ownerKey}/browser`;
  const savedBrowser = '/api/projects/saved-browser/browser';
  const runBrowser = `/api/projects/${project.id}/agents/${agentId}/runs/${runId}/browser`;
  const localBrowser = `/api/projects/${ownerKey}/local-browser`;
  const body = { owner: 'agent', agentId, sessionId, expectedControlEpoch: 1 };
  const headers = { authorization: `Bearer ${token}` };
  const disabled = (status, json, label) => {
    assert.equal(status, 503, label);
    assert.equal(json.code, 'managed_browser_disabled', label);
  };
  for (const [method, url, payload, extraHeaders] of [
    ['POST', chatBrowser, { url: 'https://fixture.invalid/', rememberSignIns: true }],
    ['POST', savedBrowser, {}],
    ['POST', runBrowser, {}],
    ['POST', `${chatBrowser}/reconnect`, {}],
    ['POST', `${chatBrowser}/manual`, { action: 'ticket', ...body }],
    ['PUT', `${chatBrowser}/control`, { ...body, browser: 'chrome_with_pine_fallback', currentOrNext: true }],
    ['PUT', `${savedBrowser}/control`, body],
    ['POST', `${chatBrowser}/promote`, { ...body, confirmInstanceSharing: true }],
    ['POST', `${localBrowser}/pair`, { mode: 'chrome' }],
    ['POST', `${localBrowser}/${chrome.connection.id}/connect`, {}],
    ['POST', '/api/local-browser/claim', { code: hub.pairing(ownerKey, undefined, undefined, true).code, url: 'about:blank',
      title: 'Inert Chrome', protocolVersion: 5, paused: true, instanceId: randomUUID() }, { origin: extensionOrigin }],
    ...['poll', 'result', 'state', 'detached'].map(action => ['POST', `/api/local-browser/connections/${chrome.connection.id}/${action}`,
      { paused: false, epoch: 1, shareAllWindows: true, id: sessionId, failed: false }, { 'x-ponderosa-local-browser-token': chrome.token }]),
    ['POST', `${runBrowser}/input`, { ...body, kind: 'click' }],
    ['POST', `${chatBrowser}/upload`, { ...body, artifactId: 'inert-file' }],
    ['GET', `${chatBrowser}/frame-stream`],
    ['GET', `${runBrowser}/frame`],
    ['POST', `${chatBrowser}/observations/recording/start`, body],
    ['POST', `${runBrowser}/observations/recording/stop`, { ...body, recordingId: sessionId }],
    ['POST', '/api/agent-computer-use', { operation: 'open', app: 'browser', url: 'https://fixture.invalid/' }, headers],
    ['POST', '/api/agent-computer-use', { operation: 'inspect' }, headers],
    ['GET', `/api/computer-use/frame?sessionId=${sessionId}`],
  ]) {
    const response = await app.inject({ method, url, payload, headers: extraHeaders });
    disabled(response.statusCode, response.statusCode === 503 ? response.json() : {}, `${method} ${url}`);
  }
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const guardedPaths = ['/internal/guarded-browser-fixture', '/internal/guarded-hosted-submit'];
  if (process.arch === 'x64' && existsSync('/usr/bin/setpriv')) {
    guardedPaths.push('/internal/guarded-browser-form', '/internal/guarded-browser-form-admission');
  }
  if (process.platform === 'linux') for (const endpoint of guardedPaths) {
    const authorization = endpoint.endsWith('-admission') ? 'j'.repeat(43) : token;
    const response = await fetch(address + endpoint, {
      method: 'POST', headers: { authorization: `Bearer ${authorization}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'capabilities', agentId, runId, conversationId: chat.id }),
    });
    disabled(response.status, response.status === 503 ? await response.json() : {}, endpoint);
  }
  assert.deepEqual(effects, []);
  assert.deepEqual((await app.inject({ method: 'GET', url: `${localBrowser}/pair` })).json(), { enabled: false });
  assert.equal((await app.inject({ method: 'GET', url: '/api/saved-browser' })).json().browser.profileId, profile.id);
  assert.deepEqual((await app.inject({ method: 'GET', url: `/api/projects/${ownerKey}/saved-browser-access` })).json(), { agentIds: [agentId] });
  assert.equal((await app.inject({ method: 'DELETE', url: runBrowser })).statusCode, 404);
  assert.throws(() => browserSessions.open(runScope, undefined, 'agent', attempt), { code: 'managed_browser_disabled' });
  await assert.rejects(projectBrowserSessions.restoreRetained([], attempt), { code: 'managed_browser_disabled' });
  await assert.rejects(projectBrowserSessions.openRuntimeForm(scope, {}, hash), { code: 'managed_browser_disabled' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/computer-use/stop', payload: { sessionId } })).statusCode, 200);
  desktop = { ...desktop, app: 'desktop' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/agent-computer-use', headers, payload: { operation: 'inspect' } })).statusCode, 200);
  assert.deepEqual(effects, ['explicit stop', 'Computer Use availability', 'desktop']);
});
