import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';

for (const mode of ['native fields', 'custom choices and committed autocomplete', 'read-only response observation']) test(
  `ordinary hosted form verifies ${mode} with the durable click`, {
  skip: process.platform !== 'linux' || process.env.PONDEROSA_TEST_BROWSER_CGROUP !== '1',
  timeout: 65_000,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pine-full-'));
  const custom = mode.startsWith('custom');
  const observing = mode.startsWith('read-only');
  const dataDir = path.join(root, 'data'), socket = path.join(root, 'browser.sock');
  const token = randomBytes(32).toString('base64url');
  const sha = content => createHash('sha256').update(content).digest('hex');
  const artifactName = 'synthetic-resume.txt';
  const artifactBytes = Buffer.from('Synthetic Pine diagnostic attachment\n');
  const artifactSha256 = sha(artifactBytes);
  const value = 'synthetic answer';
  let posts = 0, uploads = 0, accepted = false;
  let fixtureState = '', fixtureStateApplied = '', droppedAck;
  const sentinel = 'unprojected-fixture-sentinel-' + randomUUID();
  let clickMode = 'ok', clicks = 0, releaseEarlier, earlierSeen = false;
  let tls, browserOverride;
  if (observing) {
    const key = path.join(root, 'key.pem'), cert = path.join(root, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    tls = { key: await readFile(key), cert: await readFile(cert) };
    const pin = createHash('sha256').update(new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    browserOverride = path.join(root, 'google-chrome');
    await writeFile(browserOverride, `#!/bin/sh
exec /usr/bin/google-chrome --ignore-certificate-errors-spki-list=${pin} "$@"
`, { mode: 0o700 });
  }
  const customControls = `
    <div id="choice" role="group" aria-label="Eligibility">
      <button type="button" id="yes" aria-pressed="false">Yes</button>
      <button type="button" id="no" aria-pressed="false">No</button>
    </div>
    <input type="checkbox" id="backing" hidden>
    <div id="radios" role="radiogroup">
      <span id="first" role="radio" aria-checked="false">First</span>
      <span id="second" role="radio" aria-checked="true">Second</span>
    </div>
    <div id="picker">
      <input id="location" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="locations" value="Example City" required>
      <div id="locations" role="listbox" hidden>
        <span id="expected" role="option" aria-selected="false">Example City</span>
        <span id="other" role="option" aria-selected="false">Another City</span>
      </div>
    </div>
    <div id="country-picker">
      <input role="combobox" aria-expanded="false" value="Example Country">
      <input id="country-key" type="hidden" name="country" value="country-1">
    </div>
    <div id="region-picker">
      <input role="combobox" aria-expanded="false" value="Example Region">
      <span class="chip" data-value="region-1">Example Region</span>
    </div>`;
  const receive = async (req, res) => {
    if (observing && req.url === '/click') { clicks++; return res.end(clickMode); }
    if (observing && req.method === 'POST' && req.url === '/graphql') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const send = (kind, extra = '') => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
        'X-Private-Fixture': sentinel }).end(JSON.stringify({ data: { outcome: { kind, nullable: null,
          hidden: sentinel + extra }, messages: kind === 'Blocked' ? { candidate: sentinel } : null } }));
      if (body.variables?.earlier) { earlierSeen = true; releaseEarlier = () => send('Earlier'); return; }
      if (body.operationName !== 'SubmitSynthetic') return send('Unrelated');
      posts++;
      if (clickMode === 'dropped') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return res.destroy(); }
      if (clickMode === 'timeout') return;
      if (clickMode === 'delayed') {
        await new Promise(resolve => setTimeout(resolve, 10_500));
        return send('Accepted');
      }
      if (clickMode === 'oversized') return send('Oversized', 'x'.repeat(70_000));
      return send(clickMode === 'blocked' ? 'Blocked' : 'Accepted');
    }
    if (req.url === '/drop-ack' && req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      droppedAck = await callback(JSON.parse(Buffer.concat(chunks).toString()));
      return res.destroy();
    }
    if (req.url === '/state') return res.end(fixtureState);
    if (req.url?.startsWith('/applied/')) {
      fixtureStateApplied = req.url.slice('/applied/'.length);
      return res.end();
    }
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
        ...(custom ? { eligibility: 'false/true', location: 'expected', preference: 'second' } : {}),
      })) return res.writeHead(400).end();
      accepted = true;
      return res.writeHead(201).end('Synthetic application accepted');
    }
    if (req.url === '/form.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`
      const section = document.getElementById('form');
      const file = section.querySelector('input[type=file]');
      const button = section.querySelector('#send');
      ${custom ? `
        const byId = id => document.getElementById(id);
        const apply = state => {
          const yes = byId('yes'), no = byId('no'), location = byId('location');
          yes.setAttribute('aria-pressed', String(['yes','both'].includes(state)));
          no.setAttribute('aria-pressed', String(!['blank','yes'].includes(state)));
          byId('backing').checked = state === 'yes' || state === 'both';
          location.setAttribute('aria-expanded', String(state === 'highlight'));
          location.toggleAttribute('aria-activedescendant', state === 'highlight');
          if (state === 'highlight') location.setAttribute('aria-activedescendant', 'expected');
          byId('locations').hidden = state !== 'highlight';
          byId('expected').setAttribute('aria-selected', String(!['typed','highlight','wrong'].includes(state)));
          byId('other').setAttribute('aria-selected', String(state === 'wrong'));
          byId('first').setAttribute('aria-checked', String(state === 'radio'));
          byId('second').setAttribute('aria-checked', String(state !== 'radio'));
          byId('country-key').value = state === 'wrong-hidden' ? 'country-2' : 'country-1';
          byId('region-picker').querySelector('.chip').hidden = state === 'hidden-chip';
          if (state === 'replace') no.replaceWith(no.cloneNode(true));
          if (state === 'relabel') no.textContent = 'Never';
          if (state === 'extra') {
            const extra = yes.cloneNode(true);
            extra.id = 'extra';
            byId('choice').append(extra);
          }
          if (state.startsWith('ready-') || state === 'restore') {
            no.textContent = 'No';
            byId('extra')?.remove();
          }
        };
        let applied;
        async function readState() {
          const state = await fetch('/state', {cache:'no-store'}).then(r => r.text());
          if (state && state !== applied) {
            apply(state);
            applied = state;
            await fetch('/applied/' + state);
          }
          setTimeout(readState, 50);
        }
        readState();
      ` : ''}
      file.addEventListener('change', async () => {
        if (!file.files.length) return;
        const result = await fetch('/upload', {method:'POST', body:file.files[0]});
        if (result.status !== 201) return;
        section.dataset.fileRef = await result.text();
        section.dataset.ready = 'true';
      });
      ${observing ? `
      const graphql = (operationName, earlier = false) => fetch('/graphql', {
        method: 'POST', headers: {'Content-Type':'application/json', 'X-Private-Fixture': ${JSON.stringify(sentinel)}},
        body: JSON.stringify({operationName, variables: {id: 'synthetic-posting', earlier, unprojected: ${JSON.stringify(sentinel)}}}),
      });
      graphql('SubmitSynthetic', true).catch(() => undefined);
      button.addEventListener('click', async () => {
        const mode = await fetch('/click', {cache:'no-store'}).then(r => r.text());
        void graphql('SomethingElse');
        if (mode === 'unmatched') return;
        if (mode === 'duplicate') void graphql('SubmitSynthetic').catch(() => undefined);
        if (mode === 'navigate') history.pushState(null, '', '/different-document-url');
        const result = await graphql('SubmitSynthetic').catch(() => undefined);
        if (result?.ok) document.getElementById('result').textContent = 'Application processed';
      });
      ` : `
      button.addEventListener('click', async () => {
        const result = await fetch('/send', {method:'POST', body:JSON.stringify({
          answer: document.getElementById('answer').value,
          option: section.querySelector('input[type=radio]:checked').value,
          artifact:section.dataset.fileRef,
          ${custom ? `
          eligibility: ['yes','no'].map(id => byId(id).getAttribute('aria-pressed')).join('/'),
          location: section.querySelector('[role=option][aria-selected=true]').id,
          preference: section.querySelector('[role=radio][aria-checked=true]').id,
          ` : ''}
        })});
        if (result.status === 201) document.getElementById('result').textContent = await result.text();
      });
      `}
    `);
    if (req.url !== '/apply') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <title>Controlled hosted application</title><script src="/form.js" defer></script>
      <div id="form"><label>Answer <input id="answer" value="${value}" required></label>
      <label>On-site <input type="radio" name="location" value="onsite" checked></label>
      <label>Remote <input type="radio" name="location" value="remote"></label>
      <label>Résumé <input type="file" id="resume"></label>
      ${custom ? customControls : ''}
      <span id="ready"></span><button id="send">Submit application</button></div><p id="result"></p>`);
  };
  const receiver = observing ? createHttpsServer(tls, receive) : createServer(receive);
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  const origin = `${observing ? 'https' : 'http'}://127.0.0.1:${receiver.address().port}`;
  const postingUrl = origin + '/apply';
  const engine = 'http://127.0.0.1:18789';
  Object.assign(process.env, {
    PONDEROSA_GUARDED_HOSTED_SUBMIT_TOKEN_SHA256: sha(token), PONDEROSA_BROWSER_CGROUP_CONTAINMENT: '1', PONDEROSA_BROWSER_FILE_UPLOAD: '1',
  });
  await mkdir(dataDir, { mode: 0o700 });
  const broker = spawn(process.execPath, ['apps/server/dist/browser-service-main.js'], { stdio: 'inherit',
    env: { ...process.env, PONDEROSA_DATA_DIR: dataDir, PONDEROSA_BROWSER_SERVICE_SOCKET: socket, ...(browserOverride ? { PONDEROSA_BROWSER_EXECUTABLE: browserOverride } : {}) } });
  const brokerExit = once(broker, 'exit');
  let f, store, native, stage = 'broker readiness';
  async function api(url, method = 'GET', data, headers = {}, signal) {
    const response = await fetch(engine + url, { method, signal, headers: { Origin: engine, ...headers,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { code: response.status, body: await response.json() };
  }
  const pass = result => { assert.ok(result.code >= 200 && result.code < 300, 'HTTP ' + result.code + ' ' + JSON.stringify(result.body)); return result.body; };
  const callback = (body, signal) => api('/internal/guarded-hosted-submit', 'POST', body, { Authorization: 'Bearer ' + token }, signal);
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
      url: postingUrl, container: '#form', submit: '#send', ready: '[data-ready=true] #ready',
      fields: [
        { selector: '#answer', value },
        { selector: '[value=onsite]', value: 'onsite', checked: true },
        { selector: '[value=remote]', value: 'remote', checked: false },
        ...(custom ? [{ selector: '#backing', value: 'on', checked: false }] : []),
      ],
      artifact: { selector: '#resume', id: item.id, sha256: artifactSha256 },
      ...(custom ? { assertions: [
        { kind: 'choice', group: '#choice', state: 'pressed', options: [
          { selector: '#yes', selected: false }, { selector: '#no', selected: true },
        ] },
        { kind: 'choice', group: '#radios', state: 'radio', options: [
          { selector: '#first', selected: false }, { selector: '#second', selected: true },
        ] },
        { kind: 'autocomplete', widget: '#picker', input: '#location', value: 'Example City',
          commitment: { kind: 'option', selector: '#expected', value: 'expected' } },
        { kind: 'autocomplete', widget: '#country-picker', input: '[role=combobox]', value: 'Example Country',
          commitment: { kind: 'hidden-value', selector: '#country-key', value: 'country-1' } },
        { kind: 'autocomplete', widget: '#region-picker', input: '[role=combobox]', value: 'Example Region',
          commitment: { kind: 'chip', selector: '.chip', value: 'region-1' } },
      ] } : {}),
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

    if (custom) {
      stage = 'custom assertions and stale controls refused';
      assert.deepEqual(pass(await callback({ kind: 'capabilities' })), { assertions: 'hosted-submit-controls-v1', observation: 'hosted-response-v1' });
      const setState = async state => {
        fixtureState = state;
        await until(() => fixtureStateApplied === state, `browser applied ${state}`);
      };
      const invalidChoice = { ...plan.assertions[0], options: plan.assertions[0].options.map(option => ({
        ...option, selected: true,
      })) };
      for (const invalid of [invalidChoice, { kind: 'unknown' }]) {
        const badPlan = { ...plan, assertions: [invalid] };
        assert.equal((await callback({ kind: 'bind', ...scope, plan: badPlan })).body.status, 'blocked');
      }
      for (const state of ['blank', 'yes', 'both', 'typed', 'highlight', 'wrong', 'wrong-hidden', 'hidden-chip', 'radio', 'replace', 'relabel', 'extra']) {
        await setState('ready-' + state);
        const bound = await bind(plan);
        await setState(state);
        assert.equal((await callback(submit(bound, plan))).body.status, 'uncertain', state);
        assert.equal(posts, 0, state);
      }
      // Restore the test markup via the fixture so the positive attempt can bind cleanly.
      await setState('restore');
    }
    if (observing) {
      stage = 'scoped JSON projection';
      await until(() => earlierSeen, 'earlier matching exchange is in flight');
      const policy = { url: origin + '/graphql', method: 'POST',
        requestEquals: { operationName: 'SubmitSynthetic' },
        requestPaths: ['operationName', 'variables.id', 'variables.missing'],
        responsePaths: ['data.outcome.kind', 'data.outcome.nullable', 'data.outcome.missing'],
        responsePresencePaths: ['data.messages', 'data.messages.candidate', 'errors'] };
      for (const invalid of [{ ...policy, url: 'https://example.invalid/graphql' },
        { ...policy, responsePaths: ['data.__proto__.sentinel'] }]) {
        const bad = await callback(submit(await bind(plan), plan, { observe: invalid }));
        assert.equal(bad.code, 400);
      }
      assert.equal(clicks, 0);
      for (const [index, outcome] of ['delayed', 'blocked', 'duplicate', 'dropped', 'oversized', 'unmatched', 'timeout', 'ack-lost', 'navigate'].entries()) {
        clickMode = outcome;
        const input = submit(await bind(plan), plan, { observe: policy, expiresAt: Date.now() + (outcome === 'delayed' ? 30_000 : 1800) });
        const controller = new AbortController();
        const started = performance.now();
        const pending = callback(input, controller.signal);
        // The socket can close while the fixture is still checking the click.
        void pending.catch(() => {});
        const claim = path.join(dataDir, 'guarded-browser-attempts', input.attemptId + '.observed.json');
        await until(() => clicks === index + 1, 'one queued synthetic click');
        releaseEarlier?.();
        releaseEarlier = undefined;
        if (outcome === 'ack-lost') {
          const interrupted = assert.rejects(pending, { name: 'AbortError' });
          controller.abort();
          await interrupted;
          const click = JSON.parse(await until(() => readFile(claim, 'utf8').catch(() => false), 'durable click after lost ack'));
          assert.equal(click.status, 'dispatched');
          assert.equal(click.attemptId, input.attemptId);
          assert.equal(click.observation, undefined);
          assert.equal((await callback(input)).body.status, 'uncertain');
          assert.equal(clicks, index + 1);
          continue;
        }
        const { body } = await pending;
        if (outcome === 'delayed') {
          const elapsed = performance.now() - started;
          assert.ok(elapsed > 10_000 && elapsed < 30_000, elapsed);
          assert.equal(posts, 1);
          console.log('Delayed guarded callback completed in %d ms', Math.round(elapsed));
        }
        assert.equal(body.status, 'dispatched', outcome);
        const { observation, ...dispatch } = body;
        const persisted = await readFile(claim, 'utf8');
        assert.deepEqual(JSON.parse(persisted), dispatch);
        assert.ok(!JSON.stringify(body).includes(sentinel));
        if (outcome === 'delayed' || outcome === 'blocked') {
          assert.ok(observation, outcome);
          assert.equal(observation.attemptId, input.attemptId);
          assert.equal(observation.packetSha256, body.packetSha256);
          assert.equal(observation.pageId, input.binding.pageId);
          assert.equal(observation.documentUrl, plan.url);
          assert.equal(observation.url, policy.url);
          assert.equal(observation.status, 200);
          assert.ok(observation.requestId && Number.isFinite(Date.parse(observation.receivedAt)));
          assert.deepEqual(observation.request, { operationName: 'SubmitSynthetic', variables: { id: 'synthetic-posting' } });
          assert.deepEqual(observation.response, { data: { outcome: { kind: outcome === 'delayed' ? 'Accepted' : 'Blocked', nullable: null } } });
          assert.deepEqual(observation.responsePresence, {
            'data.messages': outcome === 'delayed' ? 'null' : 'present',
            'data.messages.candidate': outcome === 'delayed' ? 'missing' : 'present', errors: 'missing',
          });
        } else assert.equal(observation, undefined, outcome);
        assert.equal((await callback(input)).body.status, 'uncertain');
        assert.equal(clicks, index + 1);
      }
      assert.equal(uploads, 1);
      console.log('Scoped HTTPS response projection, ambiguity and refusal verified across nine one-shot attempts');
    } else {
      stage = 'single click and durable dispatch observation';
      const input = submit(await bind(plan), plan);
      let outcome;
      if (custom) {
        await assert.rejects(fetch(origin + '/drop-ack', { method: 'PUT', body: JSON.stringify(input) }), TypeError);
        outcome = droppedAck?.body;
      } else {
        const parallel = await Promise.all([callback(input), callback(input)]);
        outcome = parallel.find(result => result.body.status === 'dispatched')?.body;
        assert.equal(parallel.filter(result => result.body.status === 'uncertain').length, 1);
      }
      assert.equal(outcome?.status, 'dispatched');
      await until(() => accepted, 'controlled receiver accepted the click');
      const claim = path.join(dataDir, 'guarded-browser-attempts', input.attemptId);
      assert.equal(await readFile(claim, 'utf8'), outcome.packetSha256);
      assert.deepEqual(JSON.parse(await readFile(claim + '.observed.json', 'utf8')), outcome);
      assert.equal((await callback(input)).body.status, 'uncertain');
      assert.equal(posts, 1);
      assert.equal(uploads, 1);
      console.log('ordinary hosted JavaScript, managed upload, invalid action refusal, one click, and durable replay hold verified');
    }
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
