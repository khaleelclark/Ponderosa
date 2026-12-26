import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';
import { BrowserServiceClient, startBrowserService } from '../../apps/server/dist/browser-service.js';
import { ChromeCdpDriver, chromeBrowserDriverFactory, findBrowserExecutable } from '../../apps/server/dist/chrome-cdp-driver.js';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';

function enableMultiplePages(t) {
  const previous = process.env.PONDEROSA_BROWSER_MULTI_PAGE;
  process.env.PONDEROSA_BROWSER_MULTI_PAGE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PONDEROSA_BROWSER_MULTI_PAGE;
    else process.env.PONDEROSA_BROWSER_MULTI_PAGE = previous;
  });
}

test('the driver distinguishes unavailable tabs from reaching the tab limit', async () => {
  const driver = {
    eventQueue: Promise.resolve(),
    multiPageEnabled: false,
    pagesById: new Map(),
    connection: { send: () => assert.fail('Refused page creation reached the browser') },
  };
  const newPage = ChromeCdpDriver.prototype.newPage.bind(driver);
  await assert.rejects(newPage(), { message: 'New tabs are unavailable in this browser.' });
  driver.multiPageEnabled = true;
  driver.pagesById = new Map(Array.from({ length: 30 }, (_, index) => [index, {}]));
  await assert.rejects(newPage(), { message: 'Browser tab limit reached (30 tabs).' });
});

test('hosted browser dispatches at most one observed gesture for the same declared attempt', { skip: process.platform === 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hosted-attempt-'));
  const page = { pageId: 'form', title: 'Fixture', url: 'about:blank' };
  let alive = true;
  const calls = [];
  const events = [];
  const manager = new BrowserSessionManager(directory, async () => ({
    isAlive: () => alive,
    pages: async () => ({ activePageId: page.pageId, pages: [{ ...page, active: true, isNew: false, closable: false }] }),
    pageInfo: async () => page,
    cancelPendingFileChooser: async () => {},
    close: async () => { alive = false; },
    click: async selector => { calls.push(selector); return page; },
  }), (_, event) => events.push(event));
  t.after(async () => { await manager.closeAll('fixture_shutdown'); await rm(directory, { recursive: true }); });
  const scope = { agentId: 'browser', runId: 'browser', conversationId: 'chat', projectId: 'project',
    owner: { version: 1, kind: 'chat', conversationId: 'chat' }, actorAgentId: 'agent', actorRunId: 'run' };
  const opened = await manager.open(scope, undefined, 'operator');
  await manager.setControl(scope, 'agent', opened.controlEpoch);
  const input = { action: 'click', selector: '#synthetic-submit', page_id: 'form', consequence: 'submission', attempt_id: 'same-approved-attempt' };
  const results = await Promise.allSettled([manager.act(scope, input), manager.act(scope, input)]);
  assert.deepEqual({ calls: calls.length, accepted: results.filter(result => result.status === 'fulfilled').length,
    reservations: events.filter(event => event.action === 'submission_dispatch').length }, { calls: 1, accepted: 1, reservations: 1 });
});

test('the manager blocks direct mutating calls before transport on a hosted final grant', {
  skip: process.platform === 'win32',
}, async t => {
  enableMultiplePages(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'hosted-final-only-'));
  const page = { pageId: 'form', title: 'Fixture', url: 'https://fixture.invalid/form' };
  const deniedTransport = () => assert.fail('Ordinary input reached browser transport');
  const calls = [];
  let alive = true;
  const driverFactory = async () => ({
    isAlive: () => alive,
    pages: async () => ({ activePageId: page.pageId, pages: [page] }),
    pageInfo: async () => page,
    inspect: async () => 'Synthetic form',
    navigate: async url => {
      if (url !== page.url) deniedTransport();
      return page;
    },
    click: deniedTransport,
    fill: deniedTransport,
    key: deniedTransport,
    pointer: deniedTransport,
    newPage: deniedTransport,
    submitGuardedHosted: deniedTransport,
    cancelPendingFileChooser: async () => {},
    close: async () => { alive = false; },
    clickBoundSubmission: async selector => { calls.push(selector); return page; },
  });
  const manager = new BrowserSessionManager(dataDir, driverFactory, () => {});
  t.after(async () => { await manager.closeAll('fixture_shutdown'); await rm(dataDir, { recursive: true }); });
  const scope = { agentId: 'browser', runId: 'browser', conversationId: 'chat', projectId: 'project',
    owner: { version: 1, kind: 'chat', conversationId: 'chat' }, actorAgentId: 'agent', actorRunId: 'run' };
  const session = await manager.open(scope, page.url, 'operator');
  const hostedSubmission = {
    location: 'hosted', sessionId: session.id, runId: 'run', pageId: page.pageId, url: page.url,
    attemptId: 'attempt', approvalId: 'approval', packetSha256: 'a'.repeat(64),
  };
  await assert.rejects(manager.setControl(scope, 'agent', session.controlEpoch, undefined,
    { ...hostedSubmission, url: 'https://fixture.invalid/alternate' }), { statusCode: 409 });
  const grant = await manager.setControl(scope, 'agent', session.controlEpoch, undefined, hostedSubmission);
  for (const input of [
    { action: 'click', selector: '#submit' },
    { action: 'key', key: 'Enter' },
    { action: 'pointer', page_id: page.pageId, x: 4, y: 4 },
    { action: 'fill', selector: '#answer', text: 'synthetic' },
  ]) await assert.rejects(manager.act(scope, input), { code: 'hosted_submission_final_only' });
  await assert.rejects(manager.navigate(scope, 'https://fixture.invalid/alternate', 'agent'), { code: 'hosted_submission_final_only' });
  await assert.rejects(manager.newPage(scope, grant.controlEpoch, 'agent'), { code: 'hosted_submission_final_only' });
  assert.deepEqual(await manager.submitGuardedHosted(scope, { sessionId: session.id, controlEpoch: grant.controlEpoch },
    {}, deniedTransport), { status: 'blocked' });
  assert.equal(await manager.inspect(scope), 'Synthetic form');
  const action = { action: 'click', selector: '#submit', page_id: page.pageId, consequence: 'submission', attempt_id: 'attempt' };
  await manager.act(scope, action);
  await assert.rejects(manager.act(scope, action), { code: 'submission_attempt_consumed' });
  assert.deepEqual(calls, ['#submit']);
  assert.equal(await manager.inspect(scope), 'Synthetic form');
  await manager.close(scope);
  alive = true;
  const local = await manager.open(scope, undefined, 'operator', driverFactory);
  await assert.rejects(manager.setControl(scope, 'agent', local.controlEpoch, undefined,
    { ...hostedSubmission, location: 'local', sessionId: local.id }), { code: 'submission_attempt_consumed' });
  assert.deepEqual(calls, ['#submit']);
});

for (const [brokered, loseAck] of [[false, true], [true, true], [true, false], [false, false]]) test(
  `approved hosted final click stays consumed after app restart (brokered: ${brokered}, lost acknowledgement: ${loseAck})`, {
  skip: process.platform === 'win32' || !findBrowserExecutable(), timeout: 60_000,
}, async t => {
  enableMultiplePages(t);
  let employerPosts = 0;
  const clicked = Promise.withResolvers();
  const site = createServer((req, res) => {
    if (req.method === 'POST') {
      employerPosts++;
      res.end('Synthetic receipt');
      clicked.resolve();
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><form action="/accepted" method="post"><button id="submit">Submit</button></form>');
    }
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const url = origin + '/application';
  let f, store, broker;
  const root = await mkdtemp(join(tmpdir(), 'approved-browser-'));
  const dataDir = join(root, 'data');
  const browserServiceSocket = brokered ? join(root, 'browser.sock') : undefined;
  const headed = process.env.PONDEROSA_BROWSER_HOSTED_HEADED;
  process.env.PONDEROSA_BROWSER_HOSTED_HEADED = '0';
  t.after(async () => {
    try { await f?.dispose(false); }
    finally {
      await broker?.close();
      await rm(root, { recursive: true, force: true });
      if (headed === undefined) delete process.env.PONDEROSA_BROWSER_HOSTED_HEADED;
      else process.env.PONDEROSA_BROWSER_HOSTED_HEADED = headed;
      await new Promise(resolve => site.close(resolve));
    }
  });
  const contained = process.platform === 'linux' && process.env.PONDEROSA_TEST_BROWSER_CGROUP === '1';
  if (browserServiceSocket) {
    broker = await startBrowserService(browserServiceSocket, dataDir, chromeBrowserDriverFactory(dataDir, undefined, contained));
  }
  f = await fixture({ suppliedRoot: root, browserServiceSocket, storeFactory: dir => (store = new AgentStore(dir)) });
  const chat = await f.createChat('Hosted submission fixture');
  const agent = await f.createIdleAgent(chat, 'Synthetic application agent');
  const path = '/api/projects/chat-browser:v1:' + chat.id + '/browser';
  const attemptId = randomUUID();
  const approvalId = randomUUID();
  const packetSha256 = 'a'.repeat(64);
  const rows = () => store.readEvents(agent.id).map(row => row.event).filter(event =>
    event.type === 'browser_action' && event.attemptId === attemptId);

  const original = ChromeCdpDriver.prototype.clickBoundSubmission;
  t.mock.method(ChromeCdpDriver.prototype, 'clickBoundSubmission', async function (...args) {
    assert.deepEqual(rows().map(event => event.action), ['submission_dispatch']);
    const info = await original.apply(this, args);
    await clicked.promise;
    if (loseAck) throw new Error('Synthetic acknowledgement timeout');
    return info;
  });

  const finishRun = async ({ runtime, runId, activationId }) => {
    f.ok(await f.tool(runtime, 'ponderosa_message', { text: 'The synthetic browser check is complete.' }));
    assert.equal(store.sqlite.prepare(
      'SELECT state FROM required_reply_obligations WHERE run_id=? AND source_activation_id=?',
    ).get(runId, activationId)?.state, 'satisfied');
    runtime.finish();
    await until(() => {
      const { status } = store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(runId);
      if (status === 'leased' || status === 'running') return false;
      assert.equal(status, 'completed');
      return true;
    }, 'exact fixture Run completion');
  };

  const prepare = async (restarting = false) => {
    const open = async () => {
      const session = f.ok(await f.api('POST', path, { url, rememberSignIns: false }));
      assert.equal(session.capabilities.multiPage, true);
      return session;
    };
    let session = await open();
    let runtime, runId, activationId;
    const startRun = async () => {
      const turnCount = f.turns.length;
      f.plans.set(agent.id, [{ hold: true }]);
      ({ deliveryId: activationId } = await f.send(agent.id, 'Controlled held task'));
      assert.ok(activationId);
      const lease = await until(() => {
        if (f.turns.length === turnCount) return false;
        assert.equal(f.turns.length, turnCount + 1);
        return store.sqlite.prepare(
          `SELECT r.id, r.status, r.prompt_injection_state FROM scheduler_runs r
           JOIN scheduler_run_activations a ON a.run_id=r.id
           WHERE r.agent_id=? AND a.activation_id=? AND r.status IN ('leased','running')`,
        ).get(agent.id, activationId);
      }, 'held provider input for the exact fixture activation');
      runId = lease.id;
      runtime = f.sessions.get(agent.id);
      if (restarting) t.diagnostic(JSON.stringify({ stage: 'restart admission', activationId, ...lease }));
    };
    const runtimeAct = (pageId, args) => f.tool(runtime, 'ponderosa_browser_act', {
      action: 'click', selector: '#submit', page_id: pageId, consequence: 'submission', attempt_id: attemptId, ...args,
    });
    await startRun();
    const scope = () => ({ owner: 'agent', agentId: agent.id, expectedControlEpoch: session.controlEpoch });
    const hostedSubmission = () => ({
      attemptId, approvalId, packetSha256, sessionId: session.id, pageId: session.activePageId, runId, url,
    });
    const grantControl = async () => f.ok(await f.api('PUT', path + '/control', {
      ...scope(), hostedSubmission: hostedSubmission(),
    }));
    // A caller cannot put an approval on another page or Run.
    assert.equal((await f.api('PUT', path + '/control', {
      ...scope(), hostedSubmission: { ...hostedSubmission(), runId: randomUUID() },
    })).status, 409);
    if (restarting) {
      const prior = await f.api('PUT', path + '/control', { ...scope(), hostedSubmission: hostedSubmission() });
      assert.equal(prior.body.code, 'submission_attempt_consumed');
      assert.equal((await f.api('PUT', path + '/control', scope())).status, 409);
      return { runtime, session, runId, activationId };
    }
    if (!loseAck) {
      const assertNoDispatch = async (stage, status, code, pageId) => {
        const response = await runtimeAct(pageId);
        assert.equal(response.status, status, stage + ': ' + JSON.stringify(response.body));
        assert.equal(response.body.code, code, stage);
        assert.equal(employerPosts, 0, stage);
        assert.deepEqual(rows(), [], stage);
        t.diagnostic(JSON.stringify({ stage, status, code, posts: employerPosts, dispatches: rows().length }));
      };
      assert.equal(session.controlOwner, 'operator');
      await assertNoDispatch('before approval', 404, undefined, session.activePageId);

      const revocable = await grantControl();
      session = f.ok(await f.api('PUT', path + '/control', {
        owner: 'operator', expectedControlEpoch: revocable.controlEpoch,
      }));
      assert.equal(session.id, revocable.id);
      assert.equal(session.controlOwner, 'operator');
      await assertNoDispatch('after revocation', 409, 'hosted_submission_final_only', revocable.activePageId);
      await finishRun({ runtime, runId, activationId });
      await startRun();

      if (!brokered || contained) {
        const closable = await grantControl();
        const closed = f.ok(await f.api('POST', path + '/close', {
          sessionId: closable.id, expectedControlEpoch: closable.controlEpoch,
        }));
        assert.equal(closed.id, closable.id);
        assert.equal(closed.status, 'closed');
        await assertNoDispatch('after closure', 409, 'hosted_submission_final_only', closable.activePageId);
        await finishRun({ runtime, runId, activationId });
        session = await open();
        assert.notEqual(session.id, closed.id);
        await startRun();
      } else {
        t.diagnostic('Brokered closure requires delegated browser containment.');
      }
    }
    const grant = await grantControl();
    assert.equal(grant.hostedSubmissionAttemptId, attemptId);
    assert.equal(grant.controllerRunId, runId);
    assert.equal(grant.controlEpoch, session.controlEpoch + 1);
    const act = args => runtimeAct(grant.activePageId, args);
    assert.equal((await act({ attempt_id: randomUUID() })).body.code, 'hosted_submission_final_only');
    assert.equal((await act({ page_id: 'wrong' })).body.code, 'submission_grant_mismatch');
    const blocked = [
      ['act', { action: 'click', selector: '#submit' }],
      ['act', { action: 'pointer', page_id: grant.activePageId, x: 20, y: 20 }],
      ['act', { action: 'key', key: 'Enter' }],
      ['act', { action: 'fill', selector: '#anything', text: 'synthetic' }],
      ['navigate', { url: origin + '/different' }],
      ['open', { url: origin + '/different' }],
      ['open', { browser: 'temporary' }],
      ['open', { browser: 'saved' }],
      ['upload', { artifact_id: randomUUID() }],
      ['new_page', {}],
      ['switch_page', { page_id: grant.activePageId }],
      ['close_page', { page_id: grant.activePageId }],
      ['take_control', {}],
    ];
    for (const [operation, input] of blocked) {
      const result = await f.tool(runtime, 'ponderosa_browser_' + operation, input);
      assert.equal(result.body.code, 'hosted_submission_final_only', operation + ': ' + JSON.stringify(result.body));
    }
    assert.match(f.ok(await f.tool(runtime, 'ponderosa_browser_inspect', {})).snapshot, /Submit/);
    assert.equal(employerPosts, 0);
    return { runtime, act, grant, runId, activationId };
  };

  const first = await prepare();
  assert.equal(employerPosts, 0);
  const responses = await Promise.all([first.act(), first.act()]);
  assert.equal(responses.filter(result => result.body.code === 'submission_attempt_consumed').length, 1);
  if (loseAck) {
    assert.equal(responses.filter(result => result.body.code === 'submission_outcome_unknown').length, 1);
    assert.equal(rows().filter(event => event.outcome === 'uncertain').length, 1);
  } else {
    const acknowledged = responses.find(result => result.status === 200);
    assert.match(acknowledged.body.note, /Click acknowledged/);
    const [click] = rows().filter(event => event.action === 'click');
    assert.equal(click.pageId, first.grant.activePageId);
    assert.equal(click.executionId, first.grant.controllerRunId);
  }
  assert.equal(employerPosts, 1);
  assert.equal((await first.act({ attempt_id: undefined, consequence: undefined })).body.code, 'hosted_submission_final_only');
  f.ok(await f.tool(first.runtime, 'ponderosa_browser_inspect', {}));
  f.ok(await f.tool(first.runtime, 'ponderosa_browser_close', {}));
  const released = f.ok(await f.api('GET', path));
  assert.equal(released.id, first.grant.id);
  assert.equal(released.controlOwner, 'operator');
  assert.equal((await f.api('PUT', path + '/control', {
    owner: 'agent', agentId: agent.id, expectedControlEpoch: released.controlEpoch,
  })).status, 409);
  assert.equal((await f.tool(first.runtime, 'ponderosa_browser_open', { browser: 'temporary' })).body.code,
    'hosted_submission_final_only');
  await finishRun(first);
  let reconnected;
  if (released.manualControl) {
    const paused = f.ok(await f.api('POST', path + '/manual', {
      action: 'pause', sessionId: released.id, expectedControlEpoch: released.controlEpoch,
    }));
    assert.equal(paused.manualControl, 'manual');
    reconnected = f.ok(await f.api('POST', path + '/manual', {
      action: 'resume', sessionId: paused.id, expectedControlEpoch: paused.controlEpoch,
    }));
    assert.equal(reconnected.manualControl, 'automation');
  } else {
    reconnected = f.ok(await f.api('POST', path + '/reconnect'));
  }
  assert.equal(reconnected.id, released.id);
  assert.equal(reconnected.status, 'ready');
  assert.ok(reconnected.controlEpoch > released.controlEpoch);
  assert.equal(employerPosts, 1);
  t.diagnostic(JSON.stringify({ stage: 'after reconnect', posts: employerPosts }));
  await f.shutdownProduct();
  await f.restartAfterProductShutdown();

  if (brokered) {
    const readBrowserStatus = async () => (await f.api('GET', '/api/ready')).body.managedBrowser;
    const firstAvailability = (await readBrowserStatus()).availability;
    await until(async () => {
      const { availability } = await readBrowserStatus();
      assert.ok(availability === 'recovering' || availability === 'configured', availability);
      return availability === 'configured';
    }, 'broker recovery');
    const recovered = f.ok(await f.api('GET', path));
    assert.equal(recovered.id, reconnected.id);
    assert.equal(recovered.status, 'ready');
    assert.equal(employerPosts, 1);
    t.diagnostic(JSON.stringify({ stage: 'broker recovery', firstAvailability, status: recovered.status, posts: employerPosts }));
  }
  const restarted = await prepare(true);
  if (brokered) assert.equal(restarted.session.id, reconnected.id);
  else assert.notEqual(restarted.session.id, first.grant.id);
  assert.notEqual(restarted.runId, first.grant.controllerRunId);
  assert.equal((await f.tool(restarted.runtime, 'ponderosa_browser_open', {})).body.code,
    'hosted_submission_final_only');
  assert.equal(employerPosts, 1);
  const dispatches = rows().filter(event => event.action === 'submission_dispatch').length;
  assert.equal(dispatches, 1);
  t.diagnostic(JSON.stringify({ stage: 'after restart', posts: employerPosts, dispatches }));
  await finishRun(restarted);
  assert.equal(store.sqlite.prepare(
    "SELECT COUNT(*) AS count FROM agent_activations WHERE agent_id=? AND kind='required_reply_recovery'",
  ).get(agent.id).count, 0);
});

test('the broker releases a native launch rejected before spawning for missing display packages', {
  skip: process.platform !== 'linux', timeout: 10_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-prereq-'));
  const socket = join(root, 'broker.sock');
  const broker = await startBrowserService(socket, root, chromeBrowserDriverFactory(root, '/usr/bin/google-chrome'));
  t.after(async () => {
    await broker.close();
    await assert.rejects(lstat(socket), { code: 'ENOENT' });
    await rm(root, { recursive: true });
  });
  const exists = fs.existsSync;
  const mask = t.mock.method(fs, 'existsSync', path => path === '/usr/bin/Xvfb' ? false : exists(path));
  syncBuiltinESMExports();
  try {
    const client = new BrowserServiceClient(socket);
    await client.claim();
    const id = randomUUID();
    const owner = { version: 1, kind: 'chat', conversationId: randomUUID() };
    let cleanupReceipts = 0;
    await assert.rejects(client.driver(id, undefined, {
      owner, nativeManual: true, retainedLaunchGeneration: randomUUID(),
    }, false, handle => {
      assert.equal(handle.isAlive(), false);
      cleanupReceipts++;
    }), { message: 'Manual hosted browsing requires Xvfb and x11vnc on this host.' });
    assert.equal(cleanupReceipts, 1);
    assert.equal((await client.checkCustody()).size, 0);
    assert.deepEqual(await client.claim(), []);
  } finally {
    mask.mock.restore();
    syncBuiltinESMExports();
  }
});
