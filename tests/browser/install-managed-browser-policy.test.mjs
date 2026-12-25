import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore, BranchStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { chatBrowserOwnerId } from '../../packages/core/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';

const options = { skip: process.platform === 'win32', timeout: 35_000 };

function stageScheduledRun(f, currentStore) {
  const branchStore = () => new BranchStore(currentStore().sqlite, new CoordinationV3Store(currentStore().sqlite));
  const branches = branchStore();
  const owner = branches.create('Scheduled fixture', 'scheduled-fixture');
  const at = new Date(Date.now() - 1_000).toISOString();
  const sourceConfig = { scheduleKind: 'once', at };
  const branch = branches.deploy({
    chatId: '', branchId: owner.id, expectedVersionId: '', idempotencyKey: randomUUID(),
    definition: {
      schema: 'ponderosa.branch.v1', name: owner.name, trigger: { kind: 'schedule', configRef: 'source' },
      entry: 'script', steps: [{ id: 'script', kind: 'script', runtime: 'node', cwdRef: 'workspace', timeoutMs: 5000,
        source: "process.stdout.write('scheduled result');" }], controls: [], edges: [],
      policy: { maxConcurrentExecutions: 1, failure: { action: 'stop' } },
    },
    bindings: { agents: {}, directories: { workspace: f.root }, triggers: { source: { sourceConfig, enabled: true } } },
  }, new Date().toISOString(), { sourceConfig, nextFireAt: at });
  return () => {
    const current = branchStore();
    return current.triggers.listTriggerOccurrences(branch.triggerId).map(item => current.execution(item.branchExecutionId));
  };
}

for (const mode of ['on', 'off', 'off-missing-socket']) {
  test(`ordinary work and scheduled admission survive browser outage (${mode})`, options, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'managed-browser-policy-'));
    const socket = path.join(root, 'inert-browser.sock');
    const calls = [];
    const broker = createHttpServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      const { operation, ownerProtocol } = JSON.parse(body);
      calls.push(operation);
      if (operation === 'verify_application_lease') return; // Exercise the real two-second deadline.
      const result = operation === 'negotiate_owner' ? { ownerProtocol }
        : operation === 'claim' ? { ownerProtocol, lease: 'inert-fixture', sessions: [] }
        : undefined;
      res.end(JSON.stringify(result ? { result } : { error: 'Unexpected browser effect in scheduler fixture' }));
    });
    if (mode !== 'off-missing-socket') {
      broker.listen(socket);
      await once(broker, 'listening');
    }
    const previous = process.env.PONDEROSA_MANAGED_BROWSER;
    process.env.PONDEROSA_MANAGED_BROWSER = mode === 'on' ? 'on' : 'off';
    let f, store;
    try {
      f = await fixture({ suppliedRoot: root, browserServiceSocket: socket, startDrained: true,
        storeFactory: dir => (store = new AgentStore(dir)) });
      const chat = await f.createChat('Advocates'), other = await f.createChat('Unrelated'),
        browserChat = await f.createChat('Browser only');
      const agents = [];
      for (const [index, home] of [chat, chat, chat, other].entries()) {
        agents.push(await f.createIdleAgent(home, `Controlled worker ${index + 1}`));
      }
      const scheduled = stageScheduledRun(f, () => store);
      await f.shutdownProduct();
      const id = randomUUID(), custodyDir = path.join(f.dataDir, 'retained-browser-sessions');
      const checkpoint = path.join(custodyDir, id + '.json');
      const checkpointBody = JSON.stringify({
        checkpointVersion: 2, id, projectId: 'saved-browser', agentId: 'project-browser:saved-browser',
        owner: { version: 1, kind: 'saved' }, runId: 'project:saved-browser', status: 'failed', profileMode: 'disposable',
        openedAt: new Date().toISOString(), controlEpoch: 1,
      });
      await mkdir(custodyDir, { recursive: true });
      await writeFile(checkpoint, checkpointBody, { mode: 0o600 });
      await f.restartAfterProductShutdown();
      for (const agent of agents.slice(0, 4)) await f.send(agent.id, 'Complete this independent fixture once.');
      assert.equal(f.turns.length, 0);
      assert.equal(scheduled().length, 0);
      assert.equal((await f.api('GET', '/api/ready')).body.deploymentDrain.readyForRestart, false);

      if (mode === 'on') {
        await until(async () => (await f.api('GET', '/api/ready')).body.managedBrowser?.availability !== 'recovering',
          'enabled broker startup attempt completes');
      }
      const resume = await f.api('POST', '/api/deployment/resume');
      assert.equal(resume.status, 200, JSON.stringify(resume.body));
      let browserSettled = false;
      const browserStarted = performance.now();
      const browser = f.api('POST', `/api/projects/${chatBrowserOwnerId(browserChat.id)}/browser`, {})
        .finally(() => { browserSettled = true; });
      if (mode === 'on') {
        await until(() => calls.includes('verify_application_lease') && f.turns.length > 0, 'ordinary turn while browser verification is pending');
        assert.equal(browserSettled, false);
      }
      const result = await browser;
      const browserElapsedMs = Math.round(performance.now() - browserStarted);
      assert.equal(result.status, 503, JSON.stringify(result.body));
      assert.equal(result.body.code, mode === 'on' ? 'browser_recovery_required' : 'managed_browser_disabled');
      for (const agent of agents) await f.settled(agent.id);
      const ready = f.ok(await f.api('GET', '/api/ready'));
      assert.equal(ready.canAcceptWork, true);
      assert.equal(ready.managedBrowser.mode, mode === 'on' ? 'on' : 'off');
      assert.equal(ready.managedBrowser.source, 'environment');
      assert.equal(ready.managedBrowser.availability, mode === 'on' ? 'unavailable' : 'disabled');
      assert.equal(ready.deploymentDrain.retainedBrowserCustody, 1);
      assert.equal(ready.deploymentDrain.readyForRestart, false);
      if (mode === 'on') {
        const hold = ready.deploymentDrain.browserBrokerHold;
        // Startup already found failed retained custody. The exact timeout is
        // also observed on the independently attempted browser operation.
        assert.ok(hold);
        assert.match(result.body.error, /verification timed out/);
        assert.equal(calls.filter(operation => operation === 'verify_application_lease').length, 1);
        assert.ok(!calls.includes('open') && !calls.includes('adopt'));
      } else {
        assert.deepEqual(calls, []);
      }
      await until(() => scheduled()[0]?.state === 'completed', 'scheduled Script completion');
      assert.equal(scheduled().length, 1);
      assert.equal(f.turns.length, 4);

      const drained = f.ok(await f.api('POST', '/api/deployment/drain'));
      assert.equal(drained.readyForRestart, false);
      const queued = await f.send(agents[3].id, 'This waits for the explicit operator resume.');
      assert.equal((await f.api('GET', '/api/ready')).body.leasingRuns, false);
      assert.equal(f.turns.length, 4);
      const known = (await f.detail(agents[3].id)).runs.map(run => run.id);
      if (mode !== 'on') await f.reopen();
      assert.equal(f.turns.length, 4);
      await f.api('POST', '/api/deployment/resume').then(f.ok);
      const detail = await f.settled(agents[3].id, known);
      assert.ok(detail.messages.some(message => message.communicationEventId === queued.communicationEventId));
      assert.equal(f.turns.length, 5);
      assert.equal((await readFile(checkpoint, 'utf8')), checkpointBody);
      if (mode !== 'on') assert.deepEqual(calls, []);
      t.diagnostic(JSON.stringify({
        mode, browserRefusal: result.body.code, browserElapsedMs, brokerOperations: calls,
        providerTurns: f.turns.length, scheduledExecutions: scheduled().length,
        canAcceptWork: ready.canAcceptWork, retainedBrowserCustody: drained.retainedBrowserCustody,
        readyForRestart: drained.readyForRestart,
      }));
    } finally {
      if (previous === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
      else process.env.PONDEROSA_MANAGED_BROWSER = previous;
      try { await f?.dispose(false); }
      catch (error) {
        // The synthetic unresolved historical owner can deliberately refuse
        // shutdown in the legacy enabled application. No browser was launched.
        assert.match(String(error), /server shutdown did not complete/);
      }
      finally {
        if (broker.listening) {
          broker.closeAllConnections();
          await new Promise(resolve => broker.close(resolve));
        }
        await rm(root, { recursive: true, force: true });
      }
    }
  });
}

test('an enabled broker still claiming its existing sessions does not gate ordinary listener readiness', options, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-browser-startup-'));
  const socket = path.join(root, 'inert-browser.sock');
  let claiming = false;
  const release = Promise.withResolvers();
  const broker = createHttpServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const { operation, ownerProtocol } = JSON.parse(body);
    if (operation === 'negotiate_owner') {
      res.end(JSON.stringify({ result: { ownerProtocol } }));
    } else if (operation === 'claim') {
      claiming = true;
      await release.promise;
      res.end(JSON.stringify({ result: { ownerProtocol, lease: 'inert-recovery', sessions: [] } }));
    } else {
      res.end(JSON.stringify({ error: 'Unexpected application broker traffic' }));
    }
  });
  broker.listen(socket);
  await once(broker, 'listening');
  const opening = fixture({ suppliedRoot: root, browserServiceSocket: socket, startDrained: true });
  let f, startError;
  void opening.then(value => { f = value; }, error => { startError = error; });
  try {
    await until(() => {
      if (startError) throw startError;
      return claiming && f;
    }, 'application ready while broker claim is still outstanding');
    const chat = await f.createChat('Ordinary work during broker claim');
    const agent = await f.createIdleAgent(chat, 'Inert worker');
    const browser = await f.api('POST', `/api/projects/${chatBrowserOwnerId(chat.id)}/browser`, {});
    assert.equal(browser.status, 503);
    assert.equal(browser.body.code, 'browser_recovery_required');
    assert.equal((await f.api('GET', '/api/ready')).body.managedBrowser.availability, 'recovering');
    assert.equal(f.ok(await f.api('POST', '/api/deployment/resume')).leasingRuns, true);
    await f.send(agent.id, 'Complete this before broker recovery finishes.');
    await f.settled(agent.id);
    assert.equal(f.turns.length, 1);
    assert.equal(f.ok(await f.api('GET', '/api/ready')).managedBrowser.availability, 'recovering');
    assert.equal(f.ok(await f.api('POST', '/api/deployment/drain')).readyForRestart, false);
    release.resolve();
    await until(async () => (await f.api('GET', '/api/ready')).body.deploymentDrain.readyForRestart, 'safe restart after browser claim settled');
  } finally {
    release.resolve();
    try { await (f ?? await opening).dispose(false); }
    finally {
      broker.closeAllConnections();
      await new Promise(resolve => broker.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('invalid explicit managed-browser policy fails before opening application storage', async () => {
  const { createServer } = await import('../../apps/server/dist/app.js');
  const { readInstallationManagedBrowserPolicy } = await import('../../apps/server/dist/managed-browser-policy.js');
  assert.deepEqual(readInstallationManagedBrowserPolicy('off'), { mode: 'off', source: 'environment' });
  assert.deepEqual(readInstallationManagedBrowserPolicy('on'), { mode: 'on', source: 'environment' });
  assert.throws(() => readInstallationManagedBrowserPolicy(''), /must be on or off/);
  const root = await mkdtemp(path.join(tmpdir(), 'managed-browser-invalid-'));
  const missing = path.join(root, 'not-admitted');
  const previous = process.env.PONDEROSA_MANAGED_BROWSER;
  try {
    process.env.PONDEROSA_MANAGED_BROWSER = 'invalid';
    assert.throws(() => createServer({ dataDir: missing, engines: [] }), /must be on or off/);
    await assert.rejects(readFile(path.join(missing, 'ponderosa.db')), { code: 'ENOENT' });
    delete process.env.PONDEROSA_MANAGED_BROWSER;
    assert.deepEqual(readInstallationManagedBrowserPolicy(), { mode: 'on', source: 'default' });
  } finally {
    if (previous !== undefined) process.env.PONDEROSA_MANAGED_BROWSER = previous;
    else delete process.env.PONDEROSA_MANAGED_BROWSER;
    await rm(root, { recursive: true, force: true });
  }
});

test('drained enabled broker rechecks a lease hold without releasing queued work or unresolved custody', options, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'managed-browser-drain-'));
  const socket = path.join(root, 'inert-browser.sock');
  const operations = [];
  let healthy = false, custodyChecks = 0, firstCustodyClosed = false;
  let finishCustody;
  const broker = createHttpServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const { operation, ownerProtocol } = JSON.parse(body);
    operations.push(operation);
    if (operation === 'verify_application_lease' && !healthy) return;
    if (operation === 'check_custody') {
      custodyChecks++;
      if (custodyChecks === 1) {
        // A partial response must not keep the maintenance pass alive.
        res.write(' ');
        const trickle = setInterval(() => res.write(' '), 100);
        res.once('close', () => { clearInterval(trickle); firstCustodyClosed = true; });
        return;
      }
      finishCustody = () => res.end(JSON.stringify({ result: [] }));
      return;
    }
    const results = {
      negotiate_owner: { ownerProtocol },
      claim: { ownerProtocol, lease: 'inert-fixture', sessions: [] },
      verify_application_lease: true,
    };
    res.end(JSON.stringify(Object.hasOwn(results, operation)
      ? { result: results[operation] } : { error: 'Unexpected browser effect in drain fixture' }));
  });
  broker.listen(socket);
  await once(broker, 'listening');
  const previous = process.env.PONDEROSA_MANAGED_BROWSER;
  process.env.PONDEROSA_MANAGED_BROWSER = 'on';
  let f, checkpoint;
  try {
    f = await fixture({ suppliedRoot: root, browserServiceSocket: socket });
    const chat = await f.createChat('Enabled broker maintenance');
    const agent = await f.createIdleAgent(chat, 'Inert worker');
    const status = async () => (await f.api('GET', '/api/ready')).body;
    await until(async () => (await status()).managedBrowser?.availability === 'configured', 'broker claim');
    const denied = await f.api('POST', `/api/projects/${chatBrowserOwnerId(chat.id)}/browser`, {});
    assert.equal(denied.status, 503);
    assert.match(denied.body.error, /verification timed out/);
    const originalHold = (await status()).deploymentDrain.browserBrokerHold;
    assert.equal(originalHold.phase, 'lease');
    assert.equal(originalHold.code, 'timeout');

    healthy = true;
    assert.equal(f.ok(await f.api('POST', '/api/deployment/drain')).readyForRestart, false);
    await f.send(agent.id, 'Stay queued until the explicit resume.');
    await until(() => firstCustodyClosed && finishCustody, 'bounded custody check and maintenance retry', 6_000);
    assert.deepEqual((await status()).deploymentDrain.browserBrokerHold, originalHold);
    finishCustody();
    const recovered = await until(async () => {
      const snapshot = await status();
      return snapshot.deploymentDrain.readyForRestart && snapshot;
    }, 'restart readiness after proving lease and custody');
    assert.equal(recovered.leasingRuns, false);
    assert.equal(recovered.deploymentDrain.browserBrokerHold.failedAt, originalHold.failedAt);
    assert.ok(recovered.deploymentDrain.browserBrokerHold.recoveredAt);
    assert.equal(f.turns.length, 0);
    assert.ok(operations.every(op => ['negotiate_owner', 'claim', 'verify_application_lease', 'check_custody'].includes(op)));
    f.ok(await f.api('POST', '/api/deployment/resume'));
    await f.settled(agent.id);
    assert.equal(f.turns.length, 1);

    healthy = false;
    finishCustody = undefined;
    assert.equal((await f.api('POST', `/api/projects/${chatBrowserOwnerId(chat.id)}/browser`, {})).status, 503);
    const secondHold = (await status()).deploymentDrain.browserBrokerHold;
    assert.equal(secondHold.recoveredAt, undefined);
    healthy = true;
    f.ok(await f.api('POST', '/api/deployment/drain'));
    await until(() => finishCustody, 'second outage reaches drain custody verification');
    const custodyDir = path.join(f.dataDir, 'retained-browser-sessions');
    checkpoint = path.join(custodyDir, randomUUID() + '.json');
    const checkpointBody = '{}';
    await mkdir(custodyDir, { recursive: true });
    await writeFile(checkpoint, checkpointBody, { mode: 0o600 });
    const verifiesBefore = operations.filter(op => op === 'verify_application_lease').length;
    finishCustody();
    await until(() => operations.filter(op => op === 'verify_application_lease').length > verifiesBefore,
      'maintenance kept the unresolved lease hold');
    const unresolved = await status();
    assert.equal(unresolved.deploymentDrain.readyForRestart, false);
    assert.equal(unresolved.deploymentDrain.retainedBrowserCustody, 1);
    assert.deepEqual(unresolved.deploymentDrain.browserBrokerHold, secondHold);
    assert.equal(await readFile(checkpoint, 'utf8'), checkpointBody);
    assert.equal(f.turns.length, 1);
    t.diagnostic(JSON.stringify({ operations, custodyChecks, pausedAtRecovery: !recovered.leasingRuns, resumedTurns: f.turns.length }));
  } finally {
    if (previous === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
    else process.env.PONDEROSA_MANAGED_BROWSER = previous;
    if (checkpoint) await rm(checkpoint, { force: true });
    try { await f?.dispose(false); }
    catch (error) {
      // Fixture teardown retains the recorded unknown custody.
      if (!checkpoint) throw error;
      assert.match(String(error), /server shutdown did not complete/);
    }
    finally {
      broker.closeAllConnections();
      await new Promise(resolve => broker.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  }
});
