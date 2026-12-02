import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';

test('ordinary hosted JavaScript form verifies approval, document, fields and attachment before one durable click', {
  skip: process.platform !== 'linux' || process.env.PONDEROSA_TEST_BROWSER_CGROUP !== '1',
  timeout: 65_000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pine-full-'));
  const dataDir = path.join(root, 'data'), socket = path.join(root, 'browser.sock');
  const token = randomBytes(32).toString('base64url');
  const sha = content => createHash('sha256').update(content).digest('hex');
  const artifactName = 'synthetic-resume.txt';
  const artifactBytes = Buffer.from('Synthetic Pine diagnostic attachment\n');
  const artifactSha256 = sha(artifactBytes);
  const value = 'synthetic answer';
  let posts = 0, uploads = 0, accepted = false;
  const receiver = createServer(async (req, res) => {
    if (req.method === 'POST') {
      if (req.url === '/upload') uploads++;
      else posts++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.url === '/upload') {
        if (sha(Buffer.concat(chunks)) !== artifactSha256) return res.writeHead(400).end();
        return res.writeHead(201).end('synthetic-file-reference');
      }
      if (req.url !== '/send' || Buffer.concat(chunks).toString() !== JSON.stringify({
        answer: value, option: 'onsite', artifact: 'synthetic-file-reference',
      })) return res.writeHead(400).end();
      accepted = true;
      return res.writeHead(201).end('Synthetic application accepted');
    }
    if (req.url === '/form.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`
      const section = document.getElementById('form');
      const file = section.querySelector('input[type=file]');
      const button = section.querySelector('button');
      file.addEventListener('change', async () => {
        if (!file.files.length) return;
        const result = await fetch('/upload', {method:'POST', body:file.files[0]});
        if (result.status !== 201) return;
        section.dataset.fileRef = await result.text();
        section.dataset.ready = 'true';
      });
      button.addEventListener('click', async () => {
        const result = await fetch('/send', {method:'POST', body:JSON.stringify({
          answer: document.getElementById('answer').value,
          option: section.querySelector('input[type=radio]:checked').value,
          artifact:section.dataset.fileRef,
        })});
        if (result.status === 201) document.getElementById('result').textContent = await result.text();
      });
    `);
    if (req.url !== '/apply') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <title>Controlled hosted application</title><script src="/form.js" defer></script>
      <div id="form"><label>Answer <input id="answer" value="${value}" required></label>
      <label>On-site <input type="radio" name="location" value="onsite" checked></label>
      <label>Remote <input type="radio" name="location" value="remote"></label>
      <label>Résumé <input type="file" id="resume"></label>
      <span id="ready"></span><button>Submit application</button></div><p id="result"></p>`);
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const origin = `http://127.0.0.1:${receiver.address().port}`;
  const postingUrl = origin + '/apply';
  const engine = 'http://127.0.0.1:18789';
  Object.assign(process.env, {
    PONDEROSA_GUARDED_HOSTED_SUBMIT_TOKEN_SHA256: sha(token), PONDEROSA_BROWSER_CGROUP_CONTAINMENT: '1', PONDEROSA_BROWSER_FILE_UPLOAD: '1',
  });
  await mkdir(dataDir, { mode: 0o700 });
  const broker = spawn(process.execPath, ['apps/server/dist/browser-service-main.js'], { stdio: 'inherit',
    env: { ...process.env, PONDEROSA_DATA_DIR: dataDir, PONDEROSA_BROWSER_SERVICE_SOCKET: socket } });
  const brokerExit = once(broker, 'exit');
  let f, store, native, stage = 'broker readiness';
  async function api(url, method = 'GET', data, headers = {}) {
    const response = await fetch(engine + url, { method, headers: { Origin: engine, ...headers,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { code: response.status, body: await response.json() };
  }
  const pass = result => { assert.ok(result.code >= 200 && result.code < 300, 'HTTP ' + result.code + ' ' + JSON.stringify(result.body)); return result.body; };
  const callback = body => api('/internal/guarded-hosted-submit', 'POST', body, { Authorization: 'Bearer ' + token });
  try {
    await until(async () => access(socket).then(() => true, () => false), 'private broker socket');
    stage = 'Engine startup';
    f = await fixture({ suppliedRoot: root, agentBaseUrl: engine, browserServiceSocket: socket,
      storeFactory: p => (store = new AgentStore(p)),
      nativeAdapterForEngine: async p => (native = await inertCodex(p, {
        advertiseModels: true, holdImportCompletion: true,
      })).adapter });
    await f.listen({ host: '127.0.0.1', port: 18789 });
    const ready = pass(await api('/api/ready'));
    assert.equal(ready.acceptingDurableIntake, true);
    console.log('phase exact-engine-ready');
    stage = 'operator Chat and browser open';
    const chat = pass(await api('/api/chats', 'POST', { label: 'Synthetic receipt diagnostic', defaultEngine: 'codex' }, { 'idempotency-key': randomUUID() }));
    const agent = pass(await api(`/api/projects/${chat.projectId}/agents`, 'POST', {
      title: 'Inert fixture worker', engine: 'codex', conversationId: chat.id, idempotencyKey: randomUUID(),
    }));
    const route = `/api/projects/chat-browser:v1:${chat.id}/browser`;
    const opened = pass(await api(route, 'POST', { url: postingUrl, rememberSignIns: false }));
    assert.equal(opened.owner.conversationId, chat.id);
    assert.equal(opened.controlOwner, 'operator');
    assert.equal(opened.profileMode, 'disposable');
    assert.equal(opened.location, 'hosted');
    console.log('phase operator-headed-browser-opened');
    stage = 'scheduler lease and provider turn';
    await writeFile(path.join(chat.workingDirectory, artifactName), artifactBytes, { mode: 0o600, flag: 'wx' });
    pass(await api(`/api/agents/${agent.id}/messages`, 'POST', { text: 'Import the synthetic fixture attachment.', idempotencyKey: randomUUID() }));
    const lease = () => store.sqlite.prepare(`SELECT id, fencing_token FROM scheduler_runs WHERE agent_id=? AND status='running'
      AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND side_effects_fenced_at IS NULL`).get(agent.id);
    const run = await until(() => lease(), 'live scheduler lease', 20000);
    assert.ok(run.fencing_token >= 1);
    await until(async () => (await native.requests()).some(item => item.method === 'turn/start'), 'local executable accepted native turn', 20000);
    console.log('phase real-scheduler-lease-and-local-provider-turn');
    stage = 'Run-scoped managed import';
    await native.sendTool('ponderosa_import_file', { path: artifactName });
    await until(async () => (await native.requests()).some(item => item.toolResponse?.result?.success === true), 'Run-scoped import accepted', 15000);
    const artifacts = pass(await api(`/api/agents/${agent.id}/artifacts`));
    const item = artifacts.items.find(item => item.executionId === run.id && item.kind === 'generated_file');
    assert.ok(item);
    const download = await fetch(engine + item.downloadUrl, { headers: { Origin: engine } });
    assert.equal(download.status, 200);
    assert.equal(sha(Buffer.from(await download.arrayBuffer())), artifactSha256);
    assert.equal(lease()?.id, run.id);
    console.log('phase real-managed-import-run-and-digest-verified');
    stage = 'ordinary managed browser upload';
    const uploaded = pass(await api(route + '/upload', 'POST', {
      artifactId: item.id, selector: '#resume', expectedControlEpoch: opened.controlEpoch,
    }));
    assert.equal(uploaded.upload.artifactId, item.id);
    await until(() => uploads === 1, 'site initiated side upload');
    assert.equal(posts, 0);
    stage = 'operator exact handoff';
    const grant = pass(await api(route + '/control', 'PUT', { owner: 'agent', agentId: agent.id, expectedControlEpoch: opened.controlEpoch }));
    assert.equal(grant.id, opened.id);
    assert.equal(grant.controlOwner, 'agent');
    assert.equal(grant.controllerRunId, run.id);
    assert.equal(grant.controllerAgentId, agent.id);
    assert.equal(grant.controlEpoch, opened.controlEpoch + 1);
    console.log('phase exact-live-run-handoff');
    const scope = { agentId: agent.id, runId: run.id, conversationId: chat.id, sessionId: opened.id, controlEpoch: grant.controlEpoch };
    stage = 'read-only bind and approval denial';
    const plan = {
      url: postingUrl, container: '#form', submit: 'button', ready: '[data-ready=true] #ready',
      fields: [
        { selector: '#answer', value },
        { selector: '[value=onsite]', value: 'onsite', checked: true },
        { selector: '[value=remote]', value: 'remote', checked: false },
      ],
      artifact: { selector: '#resume', id: item.id, sha256: artifactSha256 },
    };
    const bind = async plan => pass(await callback({ kind: 'bind', ...scope, plan }));
    const submit = (binding, plan, extra = {}) => ({
      kind: 'submit', ...scope, binding, plan, attemptId: sha(randomUUID()),
      approvalSha256: sha('controlled approval'), expiresAt: Date.now() + 20_000, ...extra,
    });
    assert.equal((await api('/internal/guarded-hosted-submit', 'POST', { kind: 'bind', ...scope, plan })).code, 404);
    const binding = await bind(plan);
    assert.equal((await callback(submit(binding, plan, { approvalSha256: undefined }))).code, 400);
    assert.equal((await callback(submit(binding, plan, { expiresAt: Date.now() - 1 }))).code, 400);
    assert.equal((await callback(submit(binding, plan, { controlEpoch: scope.controlEpoch + 1 }))).body.status, 'blocked');

    stage = 'wrong fields and artifact refused';
    const invalidField = { ...plan, fields: [{ selector: '#answer', value: 'changed' }, ...plan.fields.slice(1)] };
    assert.equal((await callback(submit(await bind(invalidField), invalidField))).body.status, 'uncertain');
    const invalidArtifact = { ...plan, artifact: { ...plan.artifact, sha256: sha('different') } };
    assert.equal((await callback(submit(await bind(invalidArtifact), invalidArtifact))).body.status, 'blocked');
    assert.equal(posts, 0);
    assert.equal(accepted, false);

    stage = 'single click and durable dispatch observation';
    const input = submit(await bind(plan), plan);
    const parallel = await Promise.all([callback(input), callback(input)]);
    const outcome = parallel.find(result => result.body.status === 'dispatched')?.body;
    assert.equal(parallel.filter(result => result.body.status === 'uncertain').length, 1);
    assert.ok(outcome, JSON.stringify(parallel));
    await until(() => accepted, 'controlled receiver accepted the click');
    const claim = path.join(dataDir, 'guarded-browser-attempts', input.attemptId);
    assert.equal(await readFile(claim, 'utf8'), outcome.packetSha256);
    assert.deepEqual(JSON.parse(await readFile(claim + '.observed.json', 'utf8')), outcome);
    assert.equal((await callback(input)).body.status, 'uncertain');
    assert.equal(posts, 1);
    assert.equal(uploads, 1);
    console.log('ordinary hosted JavaScript, managed upload, invalid action refusal, one click, and durable replay hold verified');
    stage = 'browser cleanup';
    pass(await api(route + '/control', 'PUT', { owner: 'operator', expectedControlEpoch: grant.controlEpoch }));
    const closed = pass(await api(route, 'DELETE'));
    assert.equal(closed.status, 'closed');
    const browserReceipt = path.join(dataDir, 'retained-browser-sessions', opened.id + '.json');
    assert.equal(await access(browserReceipt).then(() => true, () => false), false);
    console.log('phase exact-browser-closed');
  } catch (error) {
    console.error('failed stage', stage, error);
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([f?.dispose(false)]);
    broker.kill('SIGTERM');
    const [exit] = await brokerExit;

    receiver.closeAllConnections();
    await new Promise(resolve => receiver.close(resolve));
    await rm(root, { recursive: true, force: true });
    assert.equal(exit, 0, 'broker cleanup');
    if (cleanup[0].status === 'rejected') throw cleanup[0].reason;
  }
});
