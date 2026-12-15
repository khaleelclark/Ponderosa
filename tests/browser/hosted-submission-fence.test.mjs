import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';
import { startBrowserService } from '../../apps/server/dist/browser-service.js';
import { ChromeCdpDriver, chromeBrowserDriverFactory, findBrowserExecutable } from '../../apps/server/dist/chrome-cdp-driver.js';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture } from '../shared/fixture.mjs';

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

for (const [brokered, loseAck] of [[false, true], [true, true], [true, false]]) test(
  `approved hosted final click stays consumed after app restart (brokered: ${brokered}, lost acknowledgement: ${loseAck})`, {
  skip: process.platform === 'win32' || !findBrowserExecutable(), timeout: 60_000,
}, async t => {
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
  if (browserServiceSocket) broker = await startBrowserService(browserServiceSocket, dataDir, chromeBrowserDriverFactory(dataDir));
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

  const prepare = async (restarting = false) => {
    const session = f.ok(await f.api('POST', path, { url, rememberSignIns: false }));
    const runtime = await f.hold(agent.id);
    const scope = { owner: 'agent', agentId: agent.id, expectedControlEpoch: session.controlEpoch };
    const hostedSubmission = {
      attemptId, approvalId, packetSha256, sessionId: session.id, pageId: session.activePageId,
      runId: store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(agent.id).id,
      url,
    };
    // A caller cannot put an approval on another page or Run.
    assert.equal((await f.api('PUT', path + '/control', {
      ...scope, hostedSubmission: { ...hostedSubmission, runId: randomUUID() },
    })).status, 409);
    if (restarting) {
      const prior = await f.api('PUT', path + '/control', { ...scope, hostedSubmission });
      assert.equal(prior.body.code, 'submission_attempt_consumed');
      return { runtime, session, runId: hostedSubmission.runId };
    }
    const wrongDestination = await f.api('PUT', path + '/control', {
      ...scope, hostedSubmission: { ...hostedSubmission, url: origin + '/different' },
    });
    assert.equal(wrongDestination.status, 409, JSON.stringify(wrongDestination.body));
    const grant = f.ok(await f.api('PUT', path + '/control', { ...scope, hostedSubmission }));
    assert.equal(grant.hostedSubmissionAttemptId, attemptId);
    assert.equal(grant.controllerRunId, hostedSubmission.runId);
    assert.equal(grant.controlEpoch, session.controlEpoch + 1);
    const action = { action: 'click', selector: '#submit', page_id: grant.activePageId, consequence: 'submission', attempt_id: attemptId };
    const act = args => f.tool(runtime, 'ponderosa_browser_act', { ...action, ...args });
    assert.equal((await act({ attempt_id: randomUUID() })).body.code, 'submission_grant_mismatch');
    assert.equal((await act({ page_id: 'wrong' })).body.code, 'submission_grant_mismatch');
    const alternate = await f.tool(runtime, 'ponderosa_browser_open', { browser: 'temporary' });
    assert.equal(alternate.status, 409);
    const navigate = url => f.tool(runtime, 'ponderosa_browser_navigate', { url });
    f.ok(await navigate(origin + '/different'));
    assert.equal((await act()).body.code, 'submission_grant_mismatch');
    assert.equal(employerPosts, 0);
    f.ok(await navigate(url));
    return { runtime, act, grant };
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
  assert.equal((await first.act({ attempt_id: undefined, consequence: undefined })).body.code, 'submission_attempt_consumed');
  first.runtime.finish();
  await f.settled(agent.id);
  await f.shutdownProduct();
  await f.restartAfterProductShutdown();

  const restarted = await prepare(true);
  if (!brokered) assert.notEqual(restarted.session.id, first.grant.id);
  assert.notEqual(restarted.runId, first.grant.controllerRunId);
  const fallback = f.ok(await f.api('PUT', path + '/control', {
    owner: 'agent', agentId: agent.id, expectedControlEpoch: restarted.session.controlEpoch,
  }));
  const replay = await f.tool(restarted.runtime, 'ponderosa_browser_act', {
    action: 'click', selector: '#submit', page_id: fallback.activePageId, consequence: 'submission', attempt_id: attemptId,
  });
  assert.equal(replay.body.code, 'submission_attempt_consumed');
  assert.equal(employerPosts, 1);
  assert.equal(rows().filter(event => event.action === 'submission_dispatch').length, 1);
  restarted.runtime.finish();
  await f.settled(agent.id);
});
