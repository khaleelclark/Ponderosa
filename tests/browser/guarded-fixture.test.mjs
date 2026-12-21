import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from '../../apps/server/node_modules/fastify/fastify.js';
import { createOfflineDataDirectoryBackup, restoreOfflineDataDirectoryBackup } from '../../packages/agents/dist/data-directory-backup.js';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { BrowserServiceClient, startBrowserService } from '../../apps/server/dist/browser-service.js';
import { BrowserProfileAuthority } from '../../apps/server/dist/browser-profile-authority.js';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';
import { chromeBrowserDriverFactory } from '../../apps/server/dist/chrome-cdp-driver.js';
import { guardedAttemptConsumer, registerGuardedFixtureRoute } from '../../apps/server/dist/guarded-browser-fixture.js';

import { nativeFixturePolicy, submitNativeGuardedFixture } from "../../apps/server/dist/native-guarded-fixture.js";

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

for (const scenario of ['host', 'native', 'preparation']) test(`guarded ${scenario} fixture fences employer dispatch`, {
  skip: process.platform !== 'linux' || process.env.PONDEROSA_TEST_BROWSER_CGROUP !== '1',
  timeout: 90_000,
}, async t => {
  const native = scenario !== 'host';
  const root = await mkdtemp(path.join(tmpdir(), 'guarded-fixture-'));
  const socket = path.join(root, 'broker.sock');
  const dataDir = path.join(root, "data");
  const value = `synthetic-${randomUUID()}`;
  const bytes = Buffer.from(`synthetic artifact ${randomUUID()}`);
  const artifactSha256 = sha(bytes);
  const fields = { answer: value, ...(scenario === 'preparation' && { location: 'Austin, TX', 'selected-location': '{"name":"Austin, TX"}' }) };
  const agentId = randomUUID(), runId = randomUUID(), conversationId = randomUUID();
  const owner = { version: 1, kind: 'chat', conversationId };
  const scope = { projectId: randomUUID(), agentId: `chat-browser:v1:${conversationId}`, runId: `chat:v1:${conversationId}`,
    owner, conversationId, actorAgentId: agentId, actorRunId: runId };
  const token = randomBytes(32).toString('base64url');
  const artifactId = randomUUID();
  const actions = [];
  let rawPosts = 0;

  let lastMultipart;
  let denied = 0;
  const sink = createServer((_req, res) => { denied++; res.writeHead(204).end(); });
  sink.listen(0, '127.0.0.1');
  await once(sink, 'listening');
  t.after(() => new Promise(resolve => sink.close(resolve)));
  const sinkUrl = `http://127.0.0.1:${sink.address().port}/deny`;
  let redirect = false;
  let cancelOnRead = false;
  let drop = false, dropBeforeCommit = false, wrongDestination = false, alteredBytes = false, admit = true, app, store, manager, broker, profiles, brokerDriver;
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') rawPosts++;
    const lookup = req.method === 'GET' && /^\/receipts\/([a-f0-9]{64})$/u.exec(req.url);
    if (lookup) {
      const found = actions.filter(action => action.attemptId === lookup[1]);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(found.map(
        ({ receipt, packetSha256 }) => ({ receipt, packetSha256 }),
      )));
      return;
    }
    const posting = /^\/postings\/([ab])(?:\/submit)?$/u.exec(req.url)?.[1];
    if (!posting) { if (req.method !== "GET") actions.push({ unauthorizedDestination: true }); res.writeHead(404).end(); return; }
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      let body;
      if (native) {
        const type = req.headers['content-type'];
        const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
        const uploaded = Buffer.from(await form.get('artifact').arrayBuffer());
        body = { attemptId: form.get('attemptId'), packetSha256: form.get('packetSha256'), postingId: form.get('postingId'),
          fields: { answer: form.get('answer'), ...(scenario === 'preparation' && { location: form.get('location'), 'selected-location': form.get('selected-location') }) },
          artifact: { base64: uploaded.toString('base64') } };
        if (body.fields.answer !== value || body.fields.location !== fields.location || body.fields['selected-location'] !== fields['selected-location'] || sha(uploaded) !== artifactSha256 || body.postingId !== posting ||
            !/^[a-f0-9]{64}$/u.test(body.attemptId) || !/^[a-f0-9]{64}$/u.test(body.packetSha256)) {
          res.writeHead(400).end(); return;
        }
        lastMultipart = { raw, type };
      } else body = JSON.parse(raw);
      if (!/^[a-f0-9]{64}$/u.test(body.attemptId) || !/^[a-f0-9]{64}$/u.test(body.packetSha256)) {
        res.writeHead(400).end(); return;
      }
      if (dropBeforeCommit) { res.destroy(); return; }
      if (scenario === 'preparation') {
        // Record every accepted POST in this scenario. A replay creates another application.
        const record = { ...body, receipt: randomUUID() };
        actions.push(record);
        if (redirect) { res.writeHead(307, { location: sinkUrl }).end(); return; }
        if (drop) { res.destroy(); return; }
        res.writeHead(201, {
          'x-ponderosa-fixture-observation': 'application-created-v1',
          'x-ponderosa-fixture-posting': posting,
          'x-ponderosa-fixture-attempt': body.attemptId,
          'x-ponderosa-fixture-packet': body.packetSha256,
          'x-ponderosa-fixture-receipt': record.receipt,
        }).end();
        return;
      }
      const application = path.join(root, `application-${body.attemptId}.json`);
      if (!existsSync(application)) {
        const record = { ...body, receipt: randomUUID() };
        writeFileSync(application, JSON.stringify(record), { flag: 'wx', flush: true, mode: 0o600 });
        actions.push(record);
      }
      const recorded = JSON.parse(readFileSync(application, 'utf8'));
      if (recorded.packetSha256 !== body.packetSha256) { res.writeHead(409).end(); return; }
      const receipt = recorded.receipt;
      if (redirect) { res.writeHead(307, { location: sinkUrl }).end(); return; }
      if (drop) { res.destroy(); return; }
      res.writeHead(201, {
        'x-ponderosa-fixture-observation': 'application-created-v1',
        'x-ponderosa-fixture-posting': posting,
        'x-ponderosa-fixture-attempt': body.attemptId,
        'x-ponderosa-fixture-packet': body.packetSha256,
        'x-ponderosa-fixture-receipt': receipt,
      }).end();
      return;
    }
    const destination = `${origin}/postings/${posting}/submit`;
    res.writeHead(200, { 'content-type': 'text/html' }).end(native
      ? `<!doctype html><head><meta http-equiv="Content-Security-Policy" content="${nativeFixturePolicy(destination)}"></head>
        <form enctype="multipart/form-data" method="post" data-ponderosa-fixture="${posting}" action="${wrongDestination ? sinkUrl : destination}">
        <input name="answer" required oninput="this.form.requestSubmit()">
        ${scenario === 'preparation' ? '<input name="location" list="locations" required><datalist id="locations"><option value="Boston, MA"><option value="Austin, TX"></datalist><input type="hidden" name="selected-location">' : ''}
        <input name="artifact" type="file" required onchange="this.form.requestSubmit()">
        <button type="submit">Send</button></form>`
      : `<form method="post" data-ponderosa-fixture="${posting}" action="${wrongDestination ? sinkUrl : destination}">
        <input name="answer" value="${value}"></form>
        <button id="replace" onclick="document.forms[0].replaceWith(document.forms[0].cloneNode(true))">Replace form</button>
        <button id="retarget" onclick="document.forms[0].action='${sinkUrl}'">Change destination</button>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const oldTransport = process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT;
  if (native) process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT = "native";
  else delete process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT;
  const oldOrigin = process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN;
  const oldContainment = process.env.PONDEROSA_BROWSER_CGROUP_CONTAINMENT;
  process.env.PONDEROSA_BROWSER_CGROUP_CONTAINMENT = '1';
  const oldHeaded = process.env.PONDEROSA_BROWSER_HOSTED_HEADED;
  process.env.PONDEROSA_BROWSER_HOSTED_HEADED = '0';
  const oldHash = process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
  const oldScope = process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE;
  process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN = origin;
  process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256 = sha(token);
  process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = [scope.projectId, conversationId, agentId].join(":");
  t.after(async () => {
    try {
      await app?.close();
      store?.close();
      await manager?.closeAll('fixture_done');
      await broker?.close();
      profiles?.close();
    } finally {
      if (oldHeaded === undefined) delete process.env.PONDEROSA_BROWSER_HOSTED_HEADED;
      else process.env.PONDEROSA_BROWSER_HOSTED_HEADED = oldHeaded;
      if (oldContainment === undefined) delete process.env.PONDEROSA_BROWSER_CGROUP_CONTAINMENT;
      else process.env.PONDEROSA_BROWSER_CGROUP_CONTAINMENT = oldContainment;
      if (oldTransport === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT;
      else process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT = oldTransport;
      if (oldOrigin === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN;
      else process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN = oldOrigin;
      if (oldHash === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
      else process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256 = oldHash;
      if (oldScope === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE;
      else process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = oldScope;
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  });
  new AgentStore(dataDir).close();
  const startBrowser = async () => {
    profiles = new BrowserProfileAuthority(dataDir);
    broker = await startBrowserService(socket, dataDir, chromeBrowserDriverFactory(dataDir, undefined, true));
    const client = new BrowserServiceClient(socket);
    await client.claim();
    const factory = async (id, _console, spawned, events, launch) => {
      brokerDriver = await client.driver(id, events, launch, false, spawned);
      return brokerDriver;
    };
    manager = new BrowserSessionManager(dataDir, factory, () => {}, async (_scope, actor, requested) => {
      if (actor !== 'agent' || requested !== artifactId) return undefined;
      return {
        artifact: { name: 'synthetic.txt', sha256: artifactSha256, size: bytes.length, mediaType: 'text/plain' },
        content: { readRange: async () => {
        if (cancelOnRead) admit = false;
        return alteredBytes ? Buffer.from('different artifact') : bytes;
      }, close: async () => {} },
      };
    }, profiles, () => admit, true);
  };
  await startBrowser();
  const startApp = async (rootDir = dataDir) => {
    store = new AgentStore(rootDir);
    app = Fastify({ logger: false });
    registerGuardedFixtureRoute(app, rootDir, manager, (actor, run, chat) =>
      admit && actor === agentId && run === runId && chat === conversationId ? scope : undefined);
    await app.listen({ port: 0, host: '127.0.0.1' });
  };
  await startApp();
  const postingUrl = `${origin}/postings/a`;
  let session = await manager.open(scope, postingUrl);
  let controlEpoch = session.controlEpoch;
  const request = async (body, authorization = `Bearer ${token}`) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/internal/guarded-browser-fixture`, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId, runId, conversationId, sessionId: session.id, controlEpoch, postingId: 'a', ...body }),
    });
    return response.json();
  };
  const bind = () => request({ kind: 'bind' });
  const packet = (binding, overrides = {}) => {
    const attemptId = overrides.attemptId ?? sha(randomUUID());
    const revision = 1;
    const attemptFields = overrides.fields ?? fields;
    const artifactHash = overrides.artifactSha256 ?? artifactSha256;
    const transport = overrides.transport ?? (native ? 'native' : 'host');
    const canonical = { attemptId, projectId: scope.projectId, agentId, runId, conversationId, sessionId: session.id, controlEpoch,
      bindingId: binding.id, pageId: binding.pageId, postingId: 'a', postingUrl, destination: postingUrl + '/submit',
      ...(transport === 'native' ? { transport } : {}), revision, fields: attemptFields, artifactId, artifactSha256: artifactHash };
    return { kind: 'submit', binding, attemptId, fields: attemptFields, artifactId, artifactSha256: artifactHash, revision,
      packetSha256: sha(JSON.stringify(canonical)) };
  };
  assert.deepEqual(await request({ kind: 'bind' }, ''), { status: 'blocked' });
  assert.deepEqual(await request({ kind: 'bind', conversationId: randomUUID() }), { status: 'blocked' });
  assert.deepEqual(await request({ kind: 'bind', sessionId: randomUUID() }), { status: 'blocked' });
  assert.deepEqual(await request({ kind: 'bind', postingId: 'b' }), { status: 'blocked' });

  let binding = await bind();
  assert.match(binding.id, /^[a-f0-9-]{36}$/u);
  if (scenario === 'preparation') {
    assert.deepEqual(await request({ kind: 'capabilities',sessionId:undefined,controlEpoch:undefined,postingId:undefined }), {
      preparation: 'guarded-loopback-preparation-v1', scope: 'disposable-loopback-static-multipart',
      liveEmployerForms: false, attemptEvidence: 'guarded-fixture-attempt-v1',
    });
    const wrongBacking = packet(binding, { fields: { ...fields, 'selected-location': '{"name":"Boston, MA"}' } });
    assert.deepEqual(await request({ ...wrongBacking, kind: 'prepare' }), { status: 'blocked' });
    assert.deepEqual(await request({ ...wrongBacking, kind: 'read_attempt' }), { status: 'unfenced' });
    assert.equal(rawPosts, 0);
    assert.deepEqual(await request({ kind: 'close', sessionId: randomUUID() }), { status: 'blocked' });
    assert.deepEqual(await request({ kind: 'close' }), { status: 'closed' });
    session = await manager.open(scope, postingUrl);
    controlEpoch = session.controlEpoch;
    binding = await bind();
    const draft = packet(binding);
    const prepare = { ...draft, kind: 'prepare' };
    assert.deepEqual(await request({ ...prepare, packetSha256: '0'.repeat(64) }), { status: 'blocked' });
    assert.deepEqual(await request({ ...prepare, runId: randomUUID() }), { status: 'blocked' });
    assert.deepEqual(await request(prepare), { status: 'prepared' });
    assert.equal(rawPosts, 0);
    assert.deepEqual(await request({ ...draft, kind: 'read_attempt' }), { status: 'unfenced' });
    assert.equal(denied, 0);
    assert.match(await manager.inspect(scope), /Send/);
    await assert.rejects(readFile(path.join(dataDir, 'guarded-browser-attempts', draft.attemptId)), { code: 'ENOENT' });
    for (const action of [
      { action: 'click', selector: 'button' },
      { action: 'key', key: 'Enter' },
      { action: 'fill', selector: '[name=answer]', text: 'changed' },
    ]) await assert.rejects(manager.act(scope, action), { code: 'browser_preparation_pending' });
    await assert.rejects(brokerDriver.click('button'), /prepared fixture before other browser input/);
    await assert.rejects(brokerDriver.navigate(postingUrl), /prepared fixture before other browser input/);
    await assert.rejects(manager.navigate(scope, postingUrl, 'agent', controlEpoch), { code: 'browser_preparation_pending' });
    await assert.rejects(manager.setControl(scope, 'operator', controlEpoch), { code: 'browser_preparation_pending' });
    assert.deepEqual(await request(packet(binding, { attemptId: draft.attemptId, fields: { answer: 'changed approval' } })), { status: 'blocked' });
    await assert.rejects(readFile(path.join(dataDir, 'guarded-browser-attempts', draft.attemptId)), { code: 'ENOENT' });
    assert.equal(rawPosts, 0);
    const results = await Promise.all([request(draft), request(draft)]);
    assert.deepEqual(results.map(result => result.status).sort(), ['observed', 'uncertain']);
    assert.equal(rawPosts, 1);
    assert.deepEqual(actions[0].fields, fields);
    assert.equal(sha(Buffer.from(actions[0].artifact.base64, 'base64')), artifactSha256);
    const observed = results.find(result => result.status === 'observed');
    assert.deepEqual(await request({ ...draft, kind: 'read_attempt' }), { status: 'fenced', observation: observed });
    assert.deepEqual(await request(draft), { status: 'uncertain' });
    assert.equal(rawPosts, 1);

    await assert.rejects(brokerDriver.navigate(postingUrl), /prepared fixture before other browser input/);
    await assert.rejects(manager.navigate(scope, postingUrl, 'agent', controlEpoch), { code: 'browser_preparation_pending' });
    await manager.close(scope);
    session = await manager.open(scope, postingUrl);
    controlEpoch = session.controlEpoch;
    const abandoned = packet(await bind());
    assert.deepEqual(await request({ ...abandoned, kind: 'prepare' }), { status: 'prepared' });
    assert.equal((await manager.revokeAgentControl(scope)).status, 'closed');
    assert.deepEqual(await request(abandoned), { status: 'blocked' });
    assert.equal(rawPosts, 1);
    await assert.rejects(readFile(path.join(dataDir, 'guarded-browser-attempts', abandoned.attemptId)), { code: 'ENOENT' });

    session = await manager.open(scope, postingUrl);
    controlEpoch = session.controlEpoch;
    const recovered = packet(await bind(), { attemptId: abandoned.attemptId });
    assert.deepEqual(await request({ ...recovered, kind: 'prepare' }), { status: 'prepared' });
    assert.equal(rawPosts, 1);
    assert.equal((await request(recovered)).status, 'observed');
    assert.equal(rawPosts, 2);

    const replace = async () => {
      await manager.close(scope);
      session = await manager.open(scope, postingUrl);
      controlEpoch = session.controlEpoch;
    };
    await replace();
    const closedBeforeDispatch = packet(await bind());
    assert.deepEqual(await request({ ...closedBeforeDispatch, kind: 'prepare' }), { status: 'prepared' });
    await manager.close(scope);
    assert.deepEqual(await request(closedBeforeDispatch), { status: 'blocked' });
    await assert.rejects(readFile(path.join(dataDir, 'guarded-browser-attempts', closedBeforeDispatch.attemptId)), { code: 'ENOENT' });
    assert.equal(rawPosts, 2);

    for (const failure of ['after_commit', 'before_commit', 'redirect']) {
      await replace();
      const before = rawPosts, acceptedBefore = actions.length;
      const attempt = packet(await bind());
      assert.deepEqual(await request({ ...attempt, kind: 'prepare' }), { status: 'prepared' });
      assert.equal(rawPosts, before);
      drop = failure === 'after_commit';
      dropBeforeCommit = failure === 'before_commit';
      redirect = failure === 'redirect';
      assert.deepEqual(await request(attempt), { status: 'uncertain' });
      assert.equal(rawPosts, before + 1);
      const receipts = await fetch(`${origin}/receipts/${attempt.attemptId}`).then(response => response.json());
      assert.equal(receipts.length, failure === 'before_commit' ? 0 : 1);
      assert.equal(actions.length, acceptedBefore + receipts.length);
      if (receipts.length) assert.equal(receipts[0].packetSha256, attempt.packetSha256);
      drop = dropBeforeCommit = redirect = false;
      assert.deepEqual(await request(attempt), { status: 'uncertain' });
      await app.close();
      store.close();
      await startApp();
      assert.deepEqual(await request({ ...attempt, kind: 'read_attempt' }), { status: 'fenced' });
      assert.deepEqual(await request({ ...attempt, kind: 'read_attempt', runId: randomUUID() }), { status: 'blocked' });
      assert.deepEqual(await request(attempt), { status: 'uncertain' });
      await replace();
      const retry = packet(await bind(), { attemptId: attempt.attemptId });
      assert.deepEqual(await request({ ...retry, kind: 'prepare' }), { status: 'blocked' });
      assert.deepEqual(await request(retry), { status: 'blocked' });
      assert.equal(rawPosts, before + 1);
      assert.equal(denied, 0);
    }
    const fences = await readdir(path.join(dataDir, 'guarded-browser-attempts'));
    const finalActions = fences.filter(name => /^[a-f0-9]{64}$/u.test(name)).length;
    assert.equal(finalActions, 5);
    assert.equal(rawPosts, 5);
    assert.equal(actions.length, 4);
    t.diagnostic(JSON.stringify({ finalActions, rawPosts, accepted: actions.length, redirectRequests: denied, deduplication: false }));
    return;
  }
  assert.deepEqual(await request({ ...packet(binding), packetSha256: '0'.repeat(64) }), { status: 'blocked' });
  cancelOnRead = true;
  const canceled = packet(binding);
  assert.deepEqual(await request(canceled), { status: 'blocked' });
  admit = true;
  cancelOnRead = false;
  await assert.rejects(readFile(path.join(dataDir, 'guarded-browser-attempts', canceled.attemptId)), { code: 'ENOENT' });
  alteredBytes = true;
  assert.deepEqual(await request(packet(binding)), { status: 'blocked' });
  alteredBytes = false;
  assert.deepEqual(await request(packet(binding, { artifactSha256: '0'.repeat(64) })), { status: 'blocked' });
  const wrongFields = packet(binding, { fields: native ? { wrongName: value } : { answer: 'unapproved fixture value' } });
  assert.deepEqual(await request(wrongFields), { status: 'uncertain' });
  assert.deepEqual(await request({ ...wrongFields, kind: 'read_attempt' }), { status: 'fenced' });

  if (!native) {
    binding = await bind();
    await manager.act(scope, { action: 'click', selector: '#replace' });
    const replaced = packet(binding);
    assert.deepEqual(await request(replaced), { status: 'uncertain' });
    assert.deepEqual(await request({ ...replaced, kind: 'read_attempt' }), { status: 'fenced' });
  }

  for (const nextUrl of [postingUrl, `${origin}/postings/b`]) {
    binding = await bind();
    await manager.navigate(scope, nextUrl, 'agent', controlEpoch);
    assert.ok(['blocked', 'uncertain'].includes((await request(packet(binding))).status));
    await manager.navigate(scope, postingUrl, 'agent', controlEpoch);
  }
  if (!native) {
    binding = await bind();
    await manager.act(scope, { action: 'click', selector: '#retarget' });
    const retargeted = packet(binding);
    assert.deepEqual(await request(retargeted), { status: 'uncertain' });
    assert.deepEqual(await request({ ...retargeted, kind: 'read_attempt' }), { status: 'fenced' });
  }
  wrongDestination = true;
  await manager.navigate(scope, postingUrl, 'agent', controlEpoch);
  assert.deepEqual(await bind(), { status: 'blocked' });
  wrongDestination = false;
  await manager.navigate(scope, postingUrl, 'agent', controlEpoch);
  binding = await bind();
  const held = await manager.setControl(scope, 'operator', controlEpoch);
  assert.deepEqual(await request(packet(binding)), { status: 'blocked' });
  controlEpoch = (await manager.setControl(scope, 'agent', held.controlEpoch)).controlEpoch;
  assert.deepEqual(await request(packet(binding)), { status: 'blocked' });
  assert.equal(rawPosts, 0);
  assert.equal(actions.length, 0);

  binding = await bind();
  const approved = packet(binding);
  const results = await Promise.all([request(approved), request(approved)]);
  const observed = results.filter(result => result.status === 'observed');
  assert.equal(observed.length, 1);
  assert.equal(results.filter(result => result.status === 'uncertain').length, 1);
  assert.equal(rawPosts, 1);
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].fields, fields);
  assert.equal(sha(Buffer.from(actions[0].artifact.base64, 'base64')), artifactSha256);
  assert.equal(observed[0].fixtureReceiptId, actions[0].receipt);
  assert.equal(observed[0].attemptId, approved.attemptId);
  assert.equal(observed[0].packetSha256, approved.packetSha256);
  assert.notEqual(observed[0].evidenceId, observed[0].fixtureReceiptId);
  assert.equal(JSON.stringify(observed).includes(value), false);
  assert.equal(JSON.stringify(observed).includes(bytes.toString('base64')), false);

  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'guarded-browser-attempts', approved.attemptId + '.observed.json'), 'utf8')), observed[0]);
  if (native) {
    const repeated = await fetch(postingUrl + '/submit', {
      method: 'POST', headers: { 'content-type': lastMultipart.type }, body: lastMultipart.raw,
    });
    assert.equal(repeated.headers.get('x-ponderosa-fixture-receipt'), observed[0].fixtureReceiptId);
    await manager.navigate(scope, postingUrl, 'agent', controlEpoch);
  }
  assert.equal(rawPosts, native ? 2 : 1);
  const changed = packet(await bind(), { attemptId: approved.attemptId });
  assert.deepEqual(await request(changed), { status: 'blocked' });
  assert.equal(rawPosts, native ? 2 : 1);
  assert.equal(actions.length, 1);
  redirect = true;
  assert.deepEqual(await request(packet(await bind())), { status: 'uncertain' });
  redirect = false;
  assert.equal(actions.length, 2);
  assert.equal(denied, 0);
  if (native) await manager.navigate(scope, postingUrl, 'agent', controlEpoch);
  drop = true;
  const lost = packet(await bind());
  const beforeLost = rawPosts;
  assert.deepEqual(await request(lost), { status: 'uncertain' });
  const lostPosts = rawPosts - beforeLost;
  if (native) assert.ok(lostPosts >= 1);
  else assert.equal(lostPosts, 1);
  t.diagnostic(`Dropped response: ${lostPosts} raw POST(s), one committed application`);
  const afterLost = rawPosts;
  assert.equal(actions.length, 3);
  assert.equal(await readFile(path.join(dataDir, 'guarded-browser-attempts', lost.attemptId), 'utf8'), lost.packetSha256);
  await app.close();
  store.close();
  await startApp();
  assert.deepEqual(await request(lost), { status: 'uncertain' });
  assert.equal(actions.length, 3);
  assert.equal(rawPosts, afterLost);
  if (process.env.PONDEROSA_TEST_JOB_RADAR_SOURCE) {
    const {verifyJobRadarBridge} = await import('./job-radar-bridge-fixture.mjs');
    await verifyJobRadarBridge(process.env.PONDEROSA_TEST_JOB_RADAR_SOURCE, {
      root, request, projectId: scope.projectId,
      actor: {agentId, runId, conversationId, sessionId: session.id, controlEpoch},
      postingUrl, value, artifactId, artifactSha256, actions,
      native, openPosting: () => manager.navigate(scope, postingUrl, 'agent', controlEpoch),
      rawPostCount: () => rawPosts,
      setDrop: enabled => { drop = enabled; },
      restartEngine: async () => {
        await app.close();
        store.close();
        await manager.closeAll('fixture_restart');
        await broker.close();
        profiles.close();
        await startBrowser();
        await startApp();
      },
    });
    t.diagnostic('Job Radar bridge verified: accepted 1, uncertain 1, Tracker writes 1, replay transmissions 0');
  }
  const finalActionCount = process.env.PONDEROSA_TEST_JOB_RADAR_SOURCE ? 5 : 3;
  const finalRawPostCount = rawPosts;
  assert.equal(actions.length, finalActionCount);
  await app.close(); app = undefined;
  store.close(); store = undefined;
  await manager.closeAll('fixture_backup'); manager = undefined;
  await broker.close(); broker = undefined;
  profiles.close(); profiles = undefined;
  const backup = path.join(root, 'cold-backup'), restored = path.join(root, 'restored');
  createOfflineDataDirectoryBackup(dataDir, backup, { externalProjects: 'exclude' });
  restoreOfflineDataDirectoryBackup(backup, restored);
  const oppositeTransport = native ? 'host' : 'native';
  const oppositePacket = packet(lost.binding, { attemptId: lost.attemptId, transport: oppositeTransport });
  const freshOppositePacket = packet(lost.binding, { transport: oppositeTransport });
  assert.notEqual(oppositePacket.packetSha256, lost.packetSha256);
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import Fastify from ${JSON.stringify(new URL('../../apps/server/node_modules/fastify/fastify.js', import.meta.url).href)};
    import { registerGuardedFixtureRoute } from ${JSON.stringify(new URL('../../apps/server/dist/guarded-browser-fixture.js', import.meta.url).href)};
    const [root, serializedScope, serializedRequests] = process.argv.slice(1);
    const app = Fastify({ logger: false });
    const dispatchAttempts = [];
    registerGuardedFixtureRoute(app, root, { submitGuardedFixture: (_scope, _owner, packet) => {
      dispatchAttempts.push(packet.attemptId);
      return { status: 'blocked' };
    } }, () => JSON.parse(serializedScope));
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const responses = [];
      for (const { packet: body, transport } of JSON.parse(serializedRequests)) {
        if (transport === 'native') process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT = 'native';
        else delete process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT;
        const response = await fetch(origin + '/internal/guarded-browser-fixture', {
          method: 'POST', headers: { authorization: 'Bearer ' + process.env.FIXTURE_TEST_TOKEN, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        responses.push(await response.json());
      }
      console.log(JSON.stringify({ responses, dispatchAttempts }));
    } finally { await app.close(); }
  `, restored, JSON.stringify(scope), JSON.stringify([
    { packet: lost, transport: native ? 'native' : 'host' },
    { packet: changed, transport: native ? 'native' : 'host' },
    { packet: oppositePacket, transport: oppositeTransport },
    { packet: freshOppositePacket, transport: oppositeTransport },
  ].map(({ packet, transport }) => ({ transport, packet: {
    agentId, runId, conversationId, sessionId: session.id, controlEpoch, postingId: 'a', ...packet,
  } })))], { timeout: 10000, env: { ...process.env, FIXTURE_TEST_TOKEN: token } });
  assert.deepEqual(JSON.parse(stdout), {
    responses: [{ status: 'uncertain' }, { status: 'blocked' }, { status: 'blocked' }, { status: 'blocked' }],
    dispatchAttempts: [freshOppositePacket.attemptId],
  });
  assert.equal(rawPosts, finalRawPostCount);
  assert.equal(actions.length, finalActionCount);
  assert.equal(denied, 0);
  assert.deepEqual(JSON.parse(await readFile(path.join(restored, 'guarded-browser-attempts', approved.attemptId + '.observed.json'), 'utf8')), observed[0]);
});

test('native fixture interception denies transmission during fill and attachment', async () => {
  const bytes = Buffer.from('inert test artifact');
  const destination = 'http://127.0.0.1:9900/postings/fixture/submit';
  for (const [operation, requestMethod] of [['Input.insertText', 'POST'], ['DOM.setFileInputFiles', 'GET']]) {
    const calls = [];
    let listener;
    const connection = {
      onEvent(callback) { listener = callback; return () => {}; },
      async send(method, params) {
        calls.push([method, params]);
        if (method === operation) listener({
          method: 'Fetch.requestPaused', sessionId: 'fixture-session',
          params: { requestId: 'paused', frameId: 'fixture-frame', resourceType: 'Document',
            request: { url: destination, method: requestMethod } },
        });
        if (method === 'Runtime.evaluate') return { result: { objectId: 'inert-control', value: true } };
        if (method === 'Target.getTargets') return { targetInfos: [] };
        if (method === 'Page.navigate') return { loaderId: 'blank-loader' };
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: 'about:blank', loaderId: 'blank-loader' } } };
        if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ url: 'about:blank' }] };
        return {};
      },
    };
    const result = await submitNativeGuardedFixture(connection, 'fixture-session', 'fixture-frame', 1, {
      transport: 'native', prepareOnly: true, binding: { id: randomUUID(), pageId: randomUUID() }, postingId: 'fixture',
      postingUrl: destination.replace('/submit', ''), destination, attemptId: sha('attempt'), packetSha256: sha('packet'),
      fields: { answer: 'inert value' }, artifact: { sha256: sha(bytes), base64: bytes.toString('base64') },
    }, () => {});
    assert.deepEqual(result, { status: 'blocked' });
    assert.ok(calls.some(([method, params]) => method === 'Fetch.failRequest' && params.requestId === 'paused'));
    assert.ok(!calls.some(([method]) => method === 'Fetch.continueRequest'));
  }
});

test('native preparation retains the deny rule when retiring the populated document is unproved', async () => {
  const calls = [];
  let disposed = false;
  const connection = {
    onEvent() { return () => { disposed = true; }; },
    async send(method, params) {
      calls.push(method);
      if (method === 'Runtime.evaluate') {
        assert.doesNotMatch(params.expression, /requestSubmit/);
        return { result: { objectId: 'inert-control', value: true } };
      }
      if (method === 'Target.getTargets') return { targetInfos: [] };
      if (method === 'Page.navigate') return { loaderId: 'new-loader' };
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { url: 'about:blank', loaderId: 'stale-loader' } } };
      }
      return {};
    },
  };
  const bytes = Buffer.from('fixture file');
  const postingUrl = 'http://127.0.0.1:9900/postings/fixture';
  const result = await submitNativeGuardedFixture(connection, 'fixture-session', 'fixture-frame', 1, {
    transport: 'native', prepareOnly: true, binding: { id: randomUUID(), pageId: randomUUID() }, postingId: 'fixture',
    postingUrl, destination: postingUrl + '/submit', attemptId: sha('attempt'), packetSha256: sha('packet'),
    fields: { answer: 'fixture value' }, artifact: { sha256: sha(bytes), base64: bytes.toString('base64') },
  }, () => {});
  assert.deepEqual(result, { status: 'blocked' });
  assert.ok(calls.includes('DOM.setFileInputFiles'));
  assert.ok(!calls.includes('Fetch.continueRequest'));
  assert.ok(!calls.includes('Fetch.disable'));
  assert.equal(disposed, false);
});

test('fixture route preserves uncertainty after a local or competing claim', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'guarded-route-'));
  const app = Fastify({ logger: false });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const token = randomBytes(32).toString('base64url');
  const fixtureOrigin = 'http://127.0.0.1:9900';
  const agentId = randomUUID(), runId = randomUUID(), conversationId = randomUUID(), projectId = randomUUID();
  const sessionId = randomUUID(), controlEpoch = 1, postingId = 'fixture';
  const binding = { id: randomUUID(), pageId: randomUUID() };
  const artifactId = randomUUID(), artifactSha256 = sha('fixture artifact');
  const fields = { answer: 'synthetic' }, revision = 1;
  let scope = { actorAgentId: agentId, actorRunId: runId, conversationId, projectId };
  let deny = 'unclaimed', calls = 0;
  let hasBrowserGrant = false;
  const previousOrigin = process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN;
  const previousHash = process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
  const previousScope = process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE;
  process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN = fixtureOrigin;
  process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256 = sha(token);
  process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = [projectId, conversationId, agentId].join(":");
  try {
    registerGuardedFixtureRoute(app, root, {
      submitGuardedFixture(_scope, _owner, packet, consume) {
        calls++;
        if (deny === 'local') assert.equal(consume(), true);
        if (deny === 'competing') assert.equal(guardedAttemptConsumer(root)(packet.attemptId, packet.packetSha256), true);
        return { status: 'blocked' };
      },
    }, (_agent, _run, _chat, discovery) => discovery || hasBrowserGrant ? scope : undefined);
  } finally {
    if (previousOrigin === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN;
    else process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN = previousOrigin;
    if (previousHash === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
    else process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256 = previousHash;
    if (previousScope === undefined) delete process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE;
    else process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE = previousScope;
  }
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const request = async (kind, body) => {
    const response = await fetch(origin + '/internal/guarded-browser-fixture', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ kind, ...body }),
    });
    return response.json();
  };
  const postingUrl = fixtureOrigin + '/postings/' + postingId;
  const makePacket = () => {
    const attemptId = sha(randomUUID());
    const transport = process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT === 'native' ? { transport: 'native' } : {};
    const packetSha256 = sha(JSON.stringify({ attemptId, projectId, agentId, runId, conversationId, sessionId, controlEpoch,
      bindingId: binding.id, pageId: binding.pageId, postingId, postingUrl, destination: postingUrl + '/submit',
      ...transport, revision, fields, artifactId, artifactSha256 }));
    return { attemptId, agentId, runId, conversationId, sessionId, controlEpoch, postingId, binding, revision, fields,
      artifactId, artifactSha256, packetSha256 };
  };
  const unclaimed = makePacket();
  assert.deepEqual(await request('capabilities', { ...unclaimed, conversationId: randomUUID() }), { status: 'blocked' });
  assert.deepEqual(await request('submit', { ...unclaimed, agentId: randomUUID() }), { status: 'blocked' });
  scope = { ...scope, projectId: randomUUID() };
  assert.deepEqual(await request('capabilities', unclaimed), { status: 'blocked' });
  scope = { ...scope, projectId };
  assert.equal((await request('capabilities', unclaimed)).liveEmployerForms, false);
  assert.deepEqual(await request('submit', unclaimed), { status: 'blocked' });
  assert.equal(calls, 0);
  hasBrowserGrant = true;
  assert.deepEqual(await request('submit', unclaimed), { status: 'blocked' });
  assert.deepEqual(await request('read_attempt', unclaimed), { status: 'unfenced' });
  for (deny of ['local', 'competing']) {
    const claimed = makePacket();
    assert.deepEqual(await request('submit', claimed), { status: 'uncertain' });
    assert.deepEqual(await request('read_attempt', claimed), { status: 'fenced' });
    assert.deepEqual(await request('submit', claimed), { status: 'uncertain' });
    scope = undefined;
    assert.deepEqual(await request('read_attempt', claimed), { status: 'blocked' });
    scope = { actorAgentId: agentId, actorRunId: runId, conversationId, projectId };
  }
  assert.equal(calls, 3);
});
