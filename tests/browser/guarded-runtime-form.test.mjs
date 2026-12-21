import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Resolver } from 'node:dns/promises';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore, BranchStore, CoordinationV3Store, WorkspaceStore } from '../../packages/agents/dist/index.js';
import { BrowserProfileAuthority } from '../../apps/server/dist/browser-profile-authority.js';
import Fastify from '../../apps/server/node_modules/fastify/fastify.js';
import { BrowserServiceClient, startBrowserService } from '../../apps/server/dist/browser-service.js';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';
import { chromeBrowserDriverFactory } from '../../apps/server/dist/chrome-cdp-driver.js';
import { registerBrowserRoutes } from '../../apps/server/dist/routes/browsers.js';
import { verifyRuntimeFormApproval } from '../../apps/server/dist/app-approval.js';
import { parseRuntimeFormPacket } from '../../apps/server/dist/runtime-form-contract.js';
import { registerGuardedFormRoute } from '../../apps/server/dist/guarded-browser-form.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const plain = `<form id="standard" method="post" enctype="multipart/form-data" action="/release">
  <label>Surname <input name="surname" required></label>
  <label>Resume <input name="document" type="file" required></label>
  <button>Send</button></form>
  <script src="/page.js"></script>`;
const dynamic = `<main><h1>Join the toy observatory</h1><form id="details" method="post"
  enctype="multipart/form-data" action="/release">
  <label>Nearest observatory <input id="lookup" name="office-text" autocomplete="off"></label>
  <output id="choices"></output><input type="hidden" name="office-id">
  <div id="dependent"></div><input type="hidden" name="asset-ref">
  <button id="forward">Apply</button></form>
  <label>Upload candidate file <input id="external" type="file"></label>
  <script src="/page.js"></script></main>`;
const dynamicScript = (raw = false) => `lookup.addEventListener("input", async () => {
  const result = await fetch("/suggest?q=" + encodeURIComponent(lookup.value)).then(r => r.json());
  if (!result.length) return;
  const button = document.createElement("button");
  button.type = "button"; button.textContent = result[0].label; button.id = "suggestion";
  button.onclick = () => {
    document.querySelector("[name=office-id]").value = result[0].value;
    dependent.innerHTML = '<label>Preferred shift <select required name="shift"><option value=""></option><option>Night</option></select></label>';
  };
  choices.replaceChildren(button);
});
document.querySelector("#external").addEventListener("change", async ({ target }) => {
  ${raw ? `const options = { headers: { "Content-Type": "application/octet-stream", "X-Unapproved": "private" },
    body: target.files[0] };` : `const form = new FormData(); form.append("selected-file", target.files[0]);
    const options = { body: form };`}
  const { attachment } = await fetch("/store-document", { method: "POST", ...options }).then(r => r.json());
  document.querySelector("[name=asset-ref]").value = attachment;
  ${raw ? `fetch("/store-document", { method: "POST",
    headers: { "Content-Type": "application/octet-stream" }, body: "retry" }).catch(() => {});` : ""}
});`;

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('guarded runtime forms mediate multipart and raw uploads and fence release across restart', {
  skip: process.platform !== 'linux' || process.env.PONDEROSA_TEST_RUNTIME_FORM !== '1', timeout: 120_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'runtime-form-'));
  const data = path.join(root, 'data');
  const bytes = Buffer.from('reviewed synthetic résumé\n');
  const store = new AgentStore(data);
  const workspace = new WorkspaceStore(data);
  const branch = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite)).create('Disposable employer branch', 'fixture');
  const project = store.createProject({ label: 'Runtime form test', hostPath: root, defaultEngine: 'codex', chatOwned: true, branchId: branch.id });
  const projectId = project.id, conversationId = project.lastConversationId, artifactId = randomUUID();
  const agentId = store.createAgent(projectId, { title: 'Test applicant', engine: 'codex', conversationId }).id;
  const token = randomBytes(32).toString('base64url');
  let runId = randomUUID(), authorized = true, admitted = true, runEnded = false, app, browserClient, broker, manager, profiles;
  let beforeApproval;
  let stray = 0;
  const sink = await listen(t, (_req, res) => { stray++; res.writeHead(200).end(); });
  const plainLog = [], dynamicLog = [], rawLog = [], jsonLog = [], uploads = [], rawUploads = [];
  let mode = 'normal';
  let duplicateSuggestion = false;
  const documentReferences = new Set();
  const issue = `fetch("/release", { method: "POST", body: "script attempt" }).catch(() => {});
    fetch("${sink}/leak?value=unapproved", { mode: "no-cors" }).catch(() => {});
    const frame = document.createElement("iframe");
    frame.src = "${sink}/frame"; document.body.append(frame);
    setTimeout(() => frame.remove(), 150);
    const worker = new Worker(URL.createObjectURL(new Blob([
      'fetch(${JSON.stringify(JSON.stringify(sink + '/worker'))}.slice(1,-1)).catch(() => {})'
    ], {type:"application/javascript"}))); setTimeout(() => worker.terminate(), 150);
  `;
  const fixture = (html, script, log, rawUpload = false) => async (req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    if (req.method === 'GET' && url.pathname === '/intake') {
      let page = url.searchParams.has('check') ? html.replace('<script',
        '<label><input id="user-step" type="checkbox"> Confirm this example</label><script') : html;
      if (page.includes('SYNTHETIC_DOCUMENT_NONCE')) {
        const nonce = randomUUID();
        documentReferences.add('page-' + nonce);
        page = page.replace('SYNTHETIC_DOCUMENT_NONCE', nonce);
        if (url.searchParams.has('meta-reference')) {
          page = '<meta data-role="document-reference">' + page.replace('<input type="hidden" data-role="document-reference">', '');
        }
      }
      return res.writeHead(200, { 'content-type': 'text/html' }).end(page);
    }
    if (req.method === 'GET' && url.pathname === '/page.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(issue + script);
    const json = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET' && url.pathname === '/suggest') return json([
      { label: 'North Ridge', value: 'north-123' },
      ...(duplicateSuggestion ? [{ label: 'North Ridge', value: 'north-999' }] : []),
    ]);
    if (req.method === 'GET' && url.pathname === '/observe') return json(log.filter(item => item.receipt).map(item => item.receipt));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const contentType = req.headers['content-type'];
    const input = new Response(body, { headers: { 'content-type': contentType } });
    if (url.pathname === '/store-document' && req.method === 'POST') {
      if (rawUpload) {
        rawUploads.push({ body, contentType, unapproved: req.headers['x-unapproved'] });
        if (contentType !== 'application/octet-stream' || !body.equals(bytes)) return res.writeHead(415).end();
        return json({ attachment: 'stored-direct' });
      }
      uploads.push(sha(Buffer.from(await (await input.formData()).get('selected-file').arrayBuffer())));
      return json({ attachment: 'stored-synthetic' });
    }
    if (url.pathname !== '/release' || req.method !== 'POST') { stray++; return res.writeHead(404).end(); }
    const row = { parts: [], attempt: req.headers['x-ponderosa-form-attempt'], review: req.headers['x-ponderosa-form-review'] };
    log.push(row);
    if (mode === 'drop-before') return res.destroy();
    if (contentType === 'application/json') {
      row.json = JSON.parse(body);
      row.forwardedPageHeader = req.headers['x-page'];
      if (!documentReferences.has(row.json.context?.reference) || row.json.details?.cadence !== 'slot:7') {
        return res.writeHead(422).end();
      }
    } else {
      const form = await input.formData();
      for (const [name, value] of form) row.parts.push([name, typeof value === 'string' ? value : sha(Buffer.from(await value.arrayBuffer()))]);
    }
    row.receipt = randomUUID();
    if (mode === 'drop-after') return res.destroy();
    if (mode === 'redirect') return res.writeHead(307, { location: sink + '/redirected' }).end();
    res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ receipt: row.receipt }));
  };
  const plainOrigin = await listen(t, fixture(plain, `
    if (document.querySelector("#user-step")) document.querySelector("form").addEventListener("submit", event => {
      if (!document.querySelector("#user-step").checked) event.preventDefault();
    });
  `, plainLog));
  const dynamicOrigin = await listen(t, fixture(dynamic, dynamicScript(), dynamicLog));
  const rawOrigin = await listen(t, fixture(dynamic, dynamicScript(true), rawLog, true));
  const jsonHtml = `<meta name="fixture-seed" content="SYNTHETIC_DOCUMENT_NONCE"><form>
    <label>City <input data-role="city" required></label>
    <label>Authorized contact <input type="checkbox" data-role="contact"></label>
    <label><input type="radio" name="interval" value="slot:7" data-option="first" required> Every <span>other</span> week</label>
    <label><input type="radio" name="interval" value="slot:8" data-option="second" required> Every week</label>
    <label>Reviewed portfolio <input type="file" data-role="file"></label>
    <output></output><button type="button">Continue</button>
    <input type="hidden" data-role="region">
    <input type="hidden" data-role="ref">
    <input type="hidden" data-role="document-reference">
    <label>Exercise <select data-role="exercise"><option>match</option><option>extra</option><option>wrong ref</option><option>wrong region</option><option>pause</option><option>wrong reference</option><option>changed node</option><option>duplicate label</option><option>changed radio token</option></select></label>
    </form><script src="/page.js"></script>`;
  const jsonScript = `
    const control = role => document.querySelector('[data-role="' + role + '"]');
    const referenceNode = control("document-reference");
    const referenceValue = 'page-' + document.querySelector('meta[name="fixture-seed"]').content;
    if (referenceNode instanceof HTMLMetaElement) referenceNode.content = referenceValue;
    else referenceNode.value = referenceValue;
    control("exercise").onchange = () => {
      const text = document.querySelector('[data-option="second"]').closest('label').lastChild;
      text.textContent = control("exercise").value === 'duplicate label' ? ' Every other week' : ' Every week';
      document.querySelector('[data-option="first"]').value = 'slot:7';
    };
    control("city").oninput = async () => {
      const [choice] = await fetch('/suggest?q=' + encodeURIComponent(control("city").value)).then(r => r.json());
      const option = document.createElement("button");
      option.type = "button"; option.textContent = choice.label;
      option.onclick = () => { control("city").value = choice.label; control("region").value = choice.value; };
      document.querySelector("output").replaceChildren(option);
    };
    control("file").onchange = async () => {
      const result = await fetch('/store-document', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
        body: control("file").files[0] }).then(r => r.json());
      control("ref").value = result.attachment;
      document.querySelector("form > button").click();
      const witness = document.createElement("p");
      witness.id = "premature-witness";
      witness.textContent = "Premature request exercised";
      document.body.append(witness);
    };
    document.querySelector("form > button").onclick = () => {
      const mode = control("exercise").value;
      if (mode === "pause") return;
      const radio = document.querySelector('input[name="interval"]:checked');
      const reference = control("document-reference");
      const body = { details: { region: control("region").value, contact: control("contact").checked, cadence: radio?.value },
        portfolio: control("ref").value, context: {
          reference: reference instanceof HTMLMetaElement ? reference.content : reference.value } };
      if (mode === "extra") body.unreviewed = "extra";
      if (mode === "wrong ref") body.portfolio = "wrong";
      if (mode === "wrong region") body.details.region = "wrong";
      if (mode === "wrong reference") body.context.reference = "wrong";
      if (mode === "changed radio token") radio.value = "slot:9";
      if (mode === "changed node") {
        const ref = control("document-reference");
        ref.replaceWith(ref.cloneNode());
      }
      for (let i = 0; i < 2; i++) fetch("/release", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Page": "never forwarded" },
        body: JSON.stringify(body)
      }).catch(() => {});
    };
  `;
  const jsonOrigin = await listen(t, fixture(jsonHtml, jsonScript, jsonLog, true));
  const assigned = new Map();
  const enrolledRequests = [];
  const staticForm = `<!doctype html><main><form class="join" method="post" enctype="multipart/form-data" action="./apply">
    <label>Public alias <input name="surname" required></label><label>Work sample <input type="file" name="document" required></label>
    <button id="send-portfolio">Send</button></form></main>`;
  let enrolledDocument = staticForm;
  let pageChangesAfterOpenCheck = false;
  const enrolledOrigin = await listen(t, async (request, response) => {
    enrolledRequests.push({ method: request.method, url: request.url });
    if (request.method === 'GET' && request.url === '/entry') {
      const doc = enrolledDocument;
      if (pageChangesAfterOpenCheck) {
        pageChangesAfterOpenCheck = false;
        enrolledDocument = staticForm.replace('Public alias', 'Changed label');
      }
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(doc);
    }
    if (request.method === 'POST' && request.url === '/apply') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const form = await new Response(Buffer.concat(chunks), { headers: {
        'content-type': request.headers['content-type'],
      } }).formData();
      assert.equal(form.get('surname'), 'Synthetic');
      assert.deepEqual(Buffer.from(await form.get('document').arrayBuffer()), bytes);
      return response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ confirmation: 'example-accepted' }));
    }
    return response.writeHead(404).end();
  });
  let renewedDecision, authorityReply;
  const approvalPeer = await listen(t, (req, res) => {
    const url = new URL(req.url, 'http://fixture.test');
    if (req.method === 'GET' && url.pathname === '/internal/branches/form-enrollment' &&
        req.headers.authorization === 'Bearer ' + token) {
      const record = assigned.get(url.searchParams.get('listingId'));
      if (!record || url.searchParams.size !== 7 ||
          Object.entries(Object.fromEntries(url.searchParams)).some(([key, value]) => record[key] !== value)) {
        return res.writeHead(404).end();
      }
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(record));
    }
    if (req.method !== 'GET' || url.pathname !== '/internal/branches/approval' ||
        req.headers.authorization !== 'Bearer ' + token || !authorityReply ||
        Object.entries(Object.fromEntries(url.searchParams)).some(([key, value]) => authorityReply[key] !== value)) {
      return res.writeHead(404).end();
    }
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(authorityReply));
  });
  const env = { PONDEROSA_JOB_RADAR_BRANCH_ID: '', PONDEROSA_GUARDED_FORM_ENROLLMENT: '',
    PONDEROSA_GUARDED_FORM_HTTPS_PINS: '', PONDEROSA_GUARDED_FORM_HTTPS_BLOCKED_IPS: '',
    PONDEROSA_GUARDED_FIXTURE_APPROVAL_BRANCH_ID: branch.id, PONDEROSA_GUARDED_FIXTURE_APPROVAL_ORIGIN: approvalPeer,
    PONDEROSA_GUARDED_FIXTURE_APPROVAL_TOKEN: token,
    PONDEROSA_GUARDED_FORM_ORIGINS: [plainOrigin, dynamicOrigin, rawOrigin, jsonOrigin, enrolledOrigin].join(','),
    PONDEROSA_GUARDED_FIXTURE_SCOPE: [projectId, conversationId, agentId].join(':'),
    PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256: sha(token) };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    await app?.close();
    await manager?.closeAll('test_end');
    await broker?.close();
    profiles?.close();
    workspace.close();
    store.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const scope = () => ({ projectId, agentId: 'chat-browser:v1:' + conversationId, runId: 'chat:v1:' + conversationId,
    conversationId, owner: { version: 1, kind: 'chat', conversationId }, actorAgentId: agentId, actorRunId: runId });
  const activeScope = (agent, run, chat, discovery) => !runEnded && agent === agentId && run === runId && chat === conversationId &&
    (admitted || discovery) ? scope() : undefined;
  const socket = path.join(root, 'broker.sock');
  profiles = new BrowserProfileAuthority(data);
  broker = await startBrowserService(socket, data, chromeBrowserDriverFactory(data, undefined, true));
  browserClient = new BrowserServiceClient(socket);
  await browserClient.claim();
  const open = async () => {
    manager = new BrowserSessionManager(data, (id, _console, spawned, events, launch) =>
      browserClient.driver(id, events, launch, false, spawned), () => {},
      async (_scope, _owner, id) => id === artifactId ? {
        artifact: { id, name: 'reviewed.txt', path: 'reviewed.txt', size: bytes.length, mediaType: 'text/plain', sha256: sha(bytes) },
        content: { readRange: async () => bytes, close: async () => {} },
      } : undefined, profiles, () => true, true);
    app = Fastify({ logger: false });
    registerGuardedFormRoute(app, data, manager, activeScope, async (owner, packet, hash) => {
      if (packet.decisionId === renewedDecision?.id) return verifyRuntimeFormApproval(store, workspace, owner, packet, hash);
      await beforeApproval?.(packet);
      return () => authorized;
    });
    registerBrowserRoutes(app, {
      browserProfiles: { savedBrowser: () => undefined },
      browserSessions: manager, projectBrowserSessions: manager, liveSseClosures: new Set(),
      projectExists: id => id === scope().agentId, projectDeletionInProgress: () => false,
      projectBrowserScope: id => {
        assert.equal(id, scope().agentId);
        return { ...scope(), actorAgentId: undefined, actorRunId: undefined };
      },
      projectBrowserDto: (_id, session) => session,
      getProjectBrowserGrant: () => undefined,
      deleteProjectBrowserGrant: () => {},
    });
    return app.listen({ host: '127.0.0.1', port: 0 });
  };
  let address = await open();
  const API = async (kind, packet, extra = {}) => {
    const reply = await fetch(address + '/internal/guarded-browser-form', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ kind, agentId, conversationId, runId, packet, ...extra }),
    });
    return reply.json();
  };

  const makePacket = (origin, asyncForm) => ({
    applicationId: randomUUID(), decisionId: randomUUID(), revision: 1, reviewHash: sha('native'),
    receiptId: randomUUID(), answers: asyncForm ? { office: 'North Ridge', officeCode: 'north-123', shift: 'Night' } : { name: 'Synthetic' },
    artifact: { id: artifactId, sha256: sha(bytes) },
    network: { entry: origin + '/intake', destination: origin + '/release', resources: [origin + '/page.js'],
      acceptance: { status: 201, receiptProperty: 'receipt' },
      ...(asyncForm && { suggestion: { url: origin + '/suggest', parameter: 'q', answer: 'office' },
        upload: { url: origin + '/store-document', part: 'selected-file', receiptProperty: 'attachment', finalPart: 'asset-ref' } }) },
  });
  const claim = async (packet) => {
    const opened = await API('open', packet);
    assert.equal(opened.status, 'open', JSON.stringify({ opened, browser: manager.get(scope().agentId) }));
    const control = await manager.setControl(scope(), 'agent', opened.controlEpoch);
    let document;
    for (let i = 0; i < 30; i++) {
      document = JSON.parse(await manager.inspect(scope()));
      if (document.url === packet.network.entry && document.documentReadyState === 'complete') break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.equal(document.url, packet.network.entry);
    assert.equal(document.documentReadyState, 'complete');
    return { sessionId: opened.sessionId, controlEpoch: control.controlEpoch, pageId: opened.pageId };
  };
  const prepare = async (packet, asyncForm = false,
    multipart = { form: '#standard', submit: '#standard button', parts: { name: 'surname' }, filePart: 'document' }) => {
    const owner = await claim(packet);
    if (asyncForm) {
      await manager.act(scope(), { action: 'fill', selector: '#lookup', text: 'North' });
      await manager.act(scope(), { action: 'click', selector: '#suggestion' });
      await manager.act(scope(), { action: 'click', selector: 'select[name=shift]' });
      await manager.act(scope(), { action: 'key', key: 'ArrowDown' });
      await manager.act(scope(), { action: 'key', key: 'Enter' });
    } else {
      await manager.act(scope(), { action: 'fill', selector: '[name=surname]', text: packet.answers.name });
    }
    const result = await API('attach', packet, { ...owner, selector: asyncForm ? '#external' : '[name=document]' });
    assert.equal(result.status, 'preparing', JSON.stringify(result));
    const mapping = asyncForm ? { form: '#details', submit: '#forward', parts: { office: 'office-text', officeCode: 'office-id', shift: 'shift' } }
      : multipart;
    if (asyncForm) {
      await manager.act(scope(), { action: 'fill', selector: '#lookup', text: 'North Ridge' });
      await manager.act(scope(), { action: 'click', selector: '#suggestion' });
      // Recreate the dependent answer after updating the visible suggestion.
      await manager.act(scope(), { action: 'click', selector: 'select[name=shift]' });
      await manager.act(scope(), { action: 'key', key: 'ArrowDown' });
      await manager.act(scope(), { action: 'key', key: 'Enter' });
    }
    let prepared;
    for (let i = 0; i < 30; i++) {
      prepared = await API('bind', packet, { ...owner, mapping });
      if (prepared.status === 'prepared') break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.equal(prepared.status, 'prepared', JSON.stringify({ prepared, state: await API("state", packet, owner), frame: await manager.inspect(scope()) }));
    return { ...owner, binding: prepared.binding };
  };
  const basic = makePacket(plainOrigin, false);
  const capability = await API('capabilities');
  assert.equal(capability.preparation, 'runtime-form-v1');
  assert.deepEqual(capability.uploadEncodings, ['multipart', 'raw']);
  const first = await prepare(basic);
  await assert.rejects(manager.reconnect(scope()), /guarded form contract/);
  assert.equal(manager.get(scope().agentId).id, first.sessionId);
  assert.equal(plainLog.length, 0);
  assert.equal((await API('release', basic, { ...first, runId: randomUUID() })).status, 'blocked');
  assert.equal((await API('release', { ...basic, answers: { name: 'Changed' } }, first)).status, 'blocked');
  authorized = false;
  assert.equal((await API('release', basic, first)).status, 'blocked');
  authorized = true;
  assert.equal((await API('release', basic, first)).status, 'acceptance_observed');
  assert.match(plainLog[0].attempt, /^[a-f0-9]{64}$/);
  assert.equal(plainLog[0].review, basic.reviewHash);
  assert.deepEqual(plainLog[0].parts, [['surname', 'Synthetic'], ['document', sha(bytes)]]);
  assert.equal((await API('release', basic, first)).status, 'acceptance_observed');
  assert.equal(plainLog.length, 1);
  assert.equal((await API('close', basic, first)).status, 'closed');

  const holdout = makePacket(dynamicOrigin, true);
  const second = await prepare(holdout, true);
  assert.deepEqual(uploads, [sha(bytes)]);
  assert.equal(dynamicLog.length, 0);
  assert.equal((await API('close', basic, first)).status, 'blocked');
  assert.equal(manager.get(scope().agentId).id, second.sessionId);
  mode = 'drop-after';
  assert.equal((await API('release', holdout, second)).status, 'released_or_unknown');
  assert.deepEqual(Object.fromEntries(dynamicLog[0].parts), {
    'office-id': 'north-123', 'office-text': 'North Ridge', shift: 'Night', 'asset-ref': 'stored-synthetic',
  });
  assert.equal((await API('close', holdout, second)).status, 'closed');

  await app.close();
  runId = randomUUID();
  address = await open();
  assert.equal((await API('read_attempt', holdout)).status, 'released_or_unknown');
  assert.equal((await API('open', holdout)).status, 'released_or_unknown');
  assert.deepEqual(await fetch(dynamicOrigin + '/observe').then(r => r.json()), [dynamicLog[0].receipt]);
  assert.equal(dynamicLog.length, 1);

  const thirdPacket = makePacket(plainOrigin, false);
  const third = await prepare(thirdPacket);
  mode = 'drop-before';
  assert.equal((await API('release', thirdPacket, third)).status, 'released_or_unknown');
  assert.equal((await API('release', thirdPacket, third)).status, 'released_or_unknown');
  assert.equal(plainLog.length, 2);
  assert.equal(await fetch(plainOrigin + '/observe').then(r => r.json()).then(receipts => receipts.length), 1);
  assert.equal((await API('close', thirdPacket, third)).status, 'closed');
  assert.equal(stray, 0);

  const step = makePacket(plainOrigin, false);
  step.network.entry += '?check=1';
  const fourth = await prepare(step);
  mode = 'redirect';
  const waiting = await API('release', step, fourth);
  assert.equal(waiting.code, 'user_check_required');
  assert.equal((await API('read_attempt', step)).status, 'not_released');
  assert.equal(plainLog.length, 2);
  assert.equal(manager.get(scope().agentId).id, fourth.sessionId);
  await manager.act(scope(), { action: 'click', selector: '#user-step' });
  assert.equal((await API('release', step, fourth)).status, 'released_or_unknown');
  assert.equal(plainLog.length, 3);
  assert.equal(stray, 0);
  assert.equal((await API('close', step, fourth)).status, 'closed');

  const replaced = makePacket(plainOrigin, false);
  const stale = await prepare(replaced);
  assert.equal((await API('close', replaced, stale)).status, 'closed');
  const replacement = await prepare(replaced);
  assert.notEqual(replacement.sessionId, stale.sessionId);
  assert.equal((await API('release', replaced, stale)).status, 'blocked');
  assert.equal((await API('close', replaced, stale)).status, 'blocked');
  assert.equal(manager.get(scope().agentId).id, replacement.sessionId);
  assert.equal(plainLog.length, 3);
  mode = 'normal';
  assert.equal((await API('release', replaced, replacement)).status, 'acceptance_observed');
  assert.equal(plainLog.length, 4);
  assert.equal((await API('close', replaced, replacement)).status, 'closed');

  const mismatched = makePacket(rawOrigin, true);
  const unmatched = await claim(mismatched);
  assert.equal((await API('attach', mismatched, { ...unmatched, selector: '#external' })).status, 'preparing');
  const observeBlock = async (packet, session, reason) => {
    for (let i = 0; i < 30; i++) {
      const state = await API('state', packet, session);
      if (state.blockedActions.includes(reason)) return;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.fail('Broker did not report ' + reason);
  };
  await observeBlock(mismatched, unmatched, 'unsupported_upload_encoding');
  assert.equal(rawUploads.length, 0);
  assert.equal(rawLog.length, 0);
  assert.equal((await API('close', mismatched, unmatched)).status, 'closed');

  const raw = makePacket(rawOrigin, true);
  raw.network.upload = { url: rawOrigin + '/store-document', encoding: 'raw',
    receiptProperty: 'attachment', finalPart: 'asset-ref' };
  const direct = await prepare(raw, true);
  assert.deepEqual(rawUploads, [{ body: bytes, contentType: 'application/octet-stream', unapproved: undefined }]);
  assert.equal(rawLog.length, 0);
  assert.equal((await API('state', raw, direct)).attachment, 'accepted');
  await observeBlock(raw, direct, 'upload_requires_reviewed_attachment');
  assert.equal((await API('release', mismatched, direct)).status, 'blocked');
  assert.equal((await API('release', { ...raw, network: mismatched.network }, direct)).status, 'blocked');
  assert.equal(rawLog.length, 0);
  assert.equal((await API('release', raw, direct)).status, 'acceptance_observed');
  assert.equal((await API('release', raw, direct)).status, 'acceptance_observed');
  assert.equal(rawLog.length, 1);
  assert.equal(Object.fromEntries(rawLog[0].parts)['asset-ref'], 'stored-direct');
  assert.equal(rawUploads.length, 1);
  assert.equal((await API('close', raw, direct)).status, 'closed');
  t.diagnostic('Raw upload: one exact artifact, zero application POSTs before release, one POST and acceptance after release.');
  t.diagnostic('Page headers were stripped. Wrong encoding, changed manifest and replay produced zero additional requests.');
  assert.deepEqual(capability.releaseEncodings, ['multipart', 'json']);
  assert.deepEqual(capability.jsonValueSources, ['radio-label', 'document-reference']);
  const field = role => `[data-role="${role}"]`;
  const makeJson = (referenceInMeta = false) => {
    const packet = makePacket(jsonOrigin, true);
    if (referenceInMeta) packet.network.entry += '?meta-reference';
    packet.answers = { cadence: 'Every other week', city: 'North Ridge', contact: 'true' };
    packet.network.suggestion.answer = 'city';
    packet.network.suggestion.choice = { label: 'label', value: 'value' };
    packet.network.upload = { url: jsonOrigin + '/store-document', encoding: 'raw',
      receiptProperty: 'attachment', finalPart: 'unused-multipart-part' };
    packet.network.jsonRelease = { fields: { contact: { path: ['details', 'contact'], type: 'boolean' },
      city: { path: ['details', 'region'], type: 'suggestion' }, cadence: { path: ['details', 'cadence'], type: 'radio' } },
    upload: ['portfolio'], reference: { path: ['context', 'reference'], document: packet.network.entry, selector: field('document-reference') } };
    return packet;
  };
  const mapping = { form: 'form', submit: 'form > button',
    controls: { city: field('city'), contact: field('contact'), cadence: '[data-option="first"]' } };
  const prepareJson = async packet => {
    const session = await claim(packet);
    assert.equal((await API('bind', packet, { ...session, mapping })).status, 'blocked');
    await manager.act(scope(), { action: 'fill', selector: field('city'), text: 'North' });
    await manager.act(scope(), { action: 'click', selector: 'output button' });
    await manager.act(scope(), { action: 'click', selector: field('contact') });
    await manager.act(scope(), { action: 'click', selector: '[data-option="first"]' });
    assert.equal((await API('attach', packet, { ...session, selector: field('file') })).status, 'preparing');
    for (let i = 0; i < 30; i++) {
      const state = await API('state', packet, session);
      if (state.attachment === 'accepted') break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    let witness;
    for (let i = 0; i < 30; i++) {
      witness = await manager.inspect(scope(), '#premature-witness').catch(() => '');
      if (witness.includes('Premature request exercised')) break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.match(witness, /Premature request exercised/);
    const bound = await API('bind', packet, { ...session, mapping });
    if (duplicateSuggestion) {
      assert.equal(bound.code, 'reviewed_suggestion_unverified', JSON.stringify(bound));
      return session;
    }
    assert.equal(bound.status, 'prepared', JSON.stringify(bound));
    return { ...session, binding: bound.binding };
  };
  const wrongManifest = makeJson();
  wrongManifest.network.jsonRelease.reference.path = ['details'];
  assert.equal((await API('open', wrongManifest)).reason, 'unsupported_packet_or_network_manifest');
  wrongManifest.network.jsonRelease.reference.path = ['context', 'reference'];
  wrongManifest.network.jsonRelease.reference.document = plainOrigin + '/intake';
  assert.equal((await API('open', wrongManifest)).reason, 'unsupported_packet_or_network_manifest');

  const ambiguous = makeJson();
  duplicateSuggestion = true;
  const held = await prepareJson(ambiguous);
  assert.equal(jsonLog.length, 0);
  assert.equal((await API('read_attempt', ambiguous)).status, 'not_released');
  assert.equal((await API('close', ambiguous, held)).status, 'closed');
  duplicateSuggestion = false;

  const json = makeJson();
  const scripted = await prepareJson(json);
  const exercise = async keyCount => {
    await manager.act(scope(), { action: 'click', selector: field('exercise') });
    await manager.act(scope(), { action: 'key', key: 'Home' });
    for (let i = 0; i < keyCount; i++) await manager.act(scope(), { action: 'key', key: 'ArrowDown' });
    await manager.act(scope(), { action: 'key', key: 'Enter' });
  };
  for (const key of [1, 2, 3, 4, 5]) {
    await exercise(key);
    const denied = await API('release', json, scripted);
    assert.equal(denied.code, key === 4 ? 'user_check_required' : 'scripted_release_payload_unverified', JSON.stringify(denied));
    assert.equal((await API('read_attempt', json)).status, 'not_released');
    assert.equal(jsonLog.length, 0);
  }
  await exercise(7);
  assert.equal((await API('release', json, scripted)).status, 'blocked');
  await exercise(8);
  assert.equal((await API('release', json, scripted)).status, 'blocked');
  await exercise(6);
  assert.equal((await API('release', json, scripted)).status, 'blocked');
  assert.equal((await API('read_attempt', json)).status, 'not_released');
  assert.equal(jsonLog.length, 0);
  await exercise(0);
  await manager.act(scope(), { action: 'click', selector: '[data-option="second"]' });
  assert.equal((await API('bind', json, { ...scripted, mapping: { ...mapping,
    controls: { ...mapping.controls, cadence: '[data-option="second"]' } } })).status, 'blocked');
  await manager.act(scope(), { action: 'click', selector: '[data-option="first"]' });
  const rebound = await API('bind', json, { ...scripted, mapping });
  assert.equal(rebound.status, 'prepared', JSON.stringify(rebound));
  scripted.binding = rebound.binding;
  assert.equal((await API('release', json, { ...scripted, binding: { ...scripted.binding, pageId: randomUUID() } })).status, 'blocked');
  assert.equal((await API('release', json, { ...scripted, controlEpoch: scripted.controlEpoch - 1 })).status, 'blocked');
  assert.equal((await API('release', json, { ...scripted, runId: randomUUID() })).status, 'blocked');
  assert.equal((await API('release', { ...json, artifact: { ...json.artifact, sha256: sha('different file') } }, scripted)).status, 'blocked');
  await manager.act(scope(), { action: 'fill', selector: field('city'), text: 'South' });
  assert.equal((await API('release', json, scripted)).status, 'blocked');
  await manager.act(scope(), { action: 'fill', selector: field('city'), text: 'North' });
  await manager.act(scope(), { action: 'click', selector: 'output button' });
  assert.equal(jsonLog.length, 0);
  mode = 'drop-after';
  assert.equal((await API('release', json, scripted)).status, 'released_or_unknown');
  assert.equal(jsonLog.length, 1);
  const reference = jsonLog[0].json.context.reference;
  assert.ok(documentReferences.has(reference));
  assert.deepEqual(jsonLog[0].json, { details: { region: 'north-123', contact: true, cadence: 'slot:7' },
    portfolio: 'stored-direct', context: { reference } });
  assert.equal(jsonLog[0].forwardedPageHeader, undefined);
  assert.equal((await API('close', json, scripted)).status, 'closed');
  await app.close();
  runId = randomUUID();
  address = await open();
  assert.equal((await API('read_attempt', json)).status, 'released_or_unknown');
  assert.equal((await API('release', json, scripted)).status, 'released_or_unknown');
  assert.equal((await API('open', json)).status, 'released_or_unknown');
  assert.deepEqual(await fetch(jsonOrigin + '/observe').then(response => response.json()), [jsonLog[0].receipt]);
  assert.equal(jsonLog.length, 1);

  const noCommit = makeJson();
  const missing = await prepareJson(noCommit);
  mode = 'drop-before';
  assert.equal((await API('release', noCommit, missing)).status, 'released_or_unknown');
  assert.equal((await API('release', noCommit, missing)).status, 'released_or_unknown');
  assert.equal(jsonLog.length, 2);
  assert.equal((await API('close', noCommit, missing)).status, 'closed');
  const observed = makeJson(true);
  const success = await prepareJson(observed);
  mode = 'normal';
  assert.equal((await API('release', observed, success)).status, 'acceptance_observed');
  assert.equal(jsonLog.length, 3);
  assert.notEqual(jsonLog[2].json.context.reference, reference);
  assert.ok(documentReferences.has(jsonLog[2].json.context.reference));
  assert.equal((await API('close', observed, success)).status, 'closed');
  const hold = makePacket(plainOrigin, false);
  const heldSession = await claim(hold);
  const rawBeforeCleanup = plainLog.length;
  const operatorClose = (sessionId, expectedControlEpoch) => app.inject({
    method: 'POST', url: `/api/projects/${scope().agentId}/browser/close`,
    payload: { sessionId, expectedControlEpoch },
  });
  runEnded = true;
  assert.equal((await API('close', hold, heldSession)).reason, 'active_browser_grant_required');
  assert.equal((await operatorClose(heldSession.sessionId, heldSession.controlEpoch - 1)).statusCode, 409);
  assert.equal(manager.get(scope().agentId).status, 'ready');
  assert.equal((await operatorClose(heldSession.sessionId, heldSession.controlEpoch)).statusCode, 200);
  assert.equal(manager.get(scope().agentId).status, 'closed');

  runEnded = false;
  runId = randomUUID();
  const successor = await claim(makePacket(plainOrigin, false));
  runEnded = true;
  assert.equal((await operatorClose(heldSession.sessionId, heldSession.controlEpoch)).statusCode, 409);
  assert.equal(manager.get(scope().agentId).id, successor.sessionId);
  assert.equal(manager.get(scope().agentId).status, 'ready');
  assert.equal((await operatorClose(successor.sessionId, successor.controlEpoch)).statusCode, 200);
  assert.equal(plainLog.length, rawBeforeCleanup);
  t.diagnostic('Operator exact close after Run expiry preserved the replacement and sent zero requests.');
  const revise = packet => ({ ...packet, revision: packet.revision + 1, decisionId: randomUUID(), receiptId: randomUUID(),
    reviewHash: sha('new native review'), answers: { name: 'Revised synthetic answer' } });
  const retire = (packet, replace, extra = {}) => API('open', packet, { replace, ...extra });
  assert.equal(capability.approvedPacketReplacement, 'exact-pre-dispatch');
  runEnded = false;
  const original = makePacket(plainOrigin, false);
  const old = await prepare(original);
  const oldRunId = runId;
  const newRunId = randomUUID();
  renewedDecision = workspace.createDecision({ projectId, agentId, conversationId, runId: oldRunId,
    mode: 'approval', question: 'Approve the changed synthetic answer?', options: [{ id: 'approve', label: 'Approve' }],
    allowOther: true, blocking: true, idempotencyKey: 'replacement-approval' });
  const updated = { ...revise(original), decisionId: renewedDecision.id };
  const rawBeforeReplacement = plainLog.length;

  // Pause a release before its final verification so the next Run can observe
  // the in-flight operation without letting it reach the receiving endpoint.
  const releaseEntered = Promise.withResolvers();
  const continueRelease = Promise.withResolvers();
  beforeApproval = async packet => {
    if (packet.decisionId === original.decisionId) {
      releaseEntered.resolve();
      await continueRelease.promise;
    }
  };
  const oldRelease = API('release', original, old);
  await releaseEntered.promise;
  try {
    const handedOff = await manager.setControl(scope(), 'operator', old.controlEpoch);
    const expected = { sessionId: old.sessionId, controlEpoch: handedOff.controlEpoch };
    runId = newRunId;
    assert.equal((await retire(updated, expected)).status, 'pending');
    assert.equal(manager.get(scope().agentId).id, old.sessionId);
  } finally {
    continueRelease.resolve();
    beforeApproval = undefined;
  }
  assert.equal((await oldRelease).status, 'blocked');
  const expected = { sessionId: old.sessionId, controlEpoch: manager.get(scope().agentId).controlEpoch };
  assert.equal((await API('read_attempt', original)).status, 'not_released');
  assert.equal((await API('open', updated)).status, 'blocked');
  assert.equal((await retire(updated, expected, { runId: oldRunId })).reason, 'active_browser_grant_required');
  assert.equal((await retire(updated, expected, { agentId: randomUUID() })).reason, 'wrong_browser_owner');
  assert.equal((await retire(updated, expected)).reason, 'native_approval_or_run_changed');
  assert.equal(manager.get(scope().agentId).id, old.sessionId);
  const approval = { app: 'Job Radar', state: 'resolved', optionId: 'approve',
    revision: updated.revision, reviewHash: updated.reviewHash,
    artifacts: [{ name: 'reviewed.txt', sha256: updated.artifact.sha256 }],
    receipt: { id: updated.receiptId, approvedAt: new Date().toISOString() } };
  workspace.reconcileAppApproval(renewedDecision.id, approval, approval.receipt.approvedAt);
  authorityReply = { ...approval, branchId: branch.id, projectId, chatId: conversationId, agentId, decisionId: renewedDecision.id,
    receipt: { ...approval.receipt, optionId: 'approve' }, runtimeFormApplicationId: updated.applicationId,
    runtimeFormPacketSha256: sha(JSON.stringify(parseRuntimeFormPacket(updated))) };
  assert.equal((await retire({ ...updated, answers: { name: 'Wrong answer' } }, expected)).reason, 'native_approval_or_run_changed');
  // Give the scope checks independent, otherwise approved packets so the
  // manager must reject the mismatch at the session boundary.
  for (const [other, match] of [[updated, { ...expected, controlEpoch: old.controlEpoch }],
    [original, expected], [{ ...revise(original), applicationId: randomUUID() }, expected],
    [{ ...revise(original), network: { ...updated.network, destination: plainOrigin + '/different' } }, expected]]) {
    assert.equal((await retire(other, match)).reason, 'guarded_form_replacement_conflict');
    assert.equal(manager.get(scope().agentId).id, old.sessionId);
    assert.equal(manager.get(scope().agentId).status, 'ready');
  }
  const renewed = await retire(updated, expected);
  assert.equal(renewed.status, 'open', JSON.stringify(renewed));
  assert.notEqual(renewed.sessionId, old.sessionId);
  assert.equal((await retire(updated, expected)).reason, 'guarded_form_replacement_conflict');
  assert.equal((await API('release', original, old)).status, 'blocked');
  assert.equal(manager.get(scope().agentId).id, renewed.sessionId);
  assert.equal(manager.get(scope().agentId).status, 'ready');
  assert.equal(plainLog.length, rawBeforeReplacement);

  const preparedRenewal = await prepare(updated);
  assert.equal(preparedRenewal.sessionId, renewed.sessionId);
  mode = 'drop-after';
  assert.equal((await API('release', updated, preparedRenewal)).status, 'released_or_unknown');
  assert.equal(plainLog.length, rawBeforeReplacement + 1);
  assert.ok(plainLog.at(-1).receipt);
  assert.equal(Object.fromEntries(plainLog.at(-1).parts).surname, updated.answers.name);
  const settled = await manager.setControl(scope(), 'operator', preparedRenewal.controlEpoch);
  runId = randomUUID();
  const afterPossibleSend = revise(updated);
  const settledOwner = { sessionId: settled.id, controlEpoch: settled.controlEpoch };
  assert.equal((await retire(afterPossibleSend, settledOwner)).status, 'released_or_unknown');
  assert.equal((await API('open', afterPossibleSend)).status, 'released_or_unknown');
  assert.equal(manager.get(scope().agentId).id, settled.id);
  assert.equal(manager.get(scope().agentId).status, 'ready');
  assert.equal((await operatorClose(settled.id, settled.controlEpoch)).statusCode, 200);
  await app.close();
  address = await open();
  assert.equal((await retire(afterPossibleSend, settledOwner)).status, 'released_or_unknown');
  assert.equal((await API('release', updated, preparedRenewal)).status, 'released_or_unknown');
  const receipts = await fetch(plainOrigin + '/observe').then(response => response.json());
  assert.ok(receipts.includes(plainLog.at(-1).receipt));
  assert.equal(plainLog.length, rawBeforeReplacement + 1);
  t.diagnostic('Fresh approval replaced the exact pre-dispatch session with zero POSTs, then released the revised answer once.');
  t.diagnostic('In-flight release, stale ownership, and changed identity preserved the held browser. A dropped response blocked replacement and replay after restart.');
  process.env.PONDEROSA_GUARDED_FORM_ENROLLMENT = '1';
  runId = randomUUID();
  const entryUrl = enrolledOrigin + '/entry';
  const acceptance = { destination: enrolledOrigin + '/apply', status: 201, receiptProperty: 'confirmation' };
  const assign = (receipt, assignedEntry = entryUrl) => {
    const input = { runId, applicationId: randomUUID(), listingId: randomUUID(), entryUrl: assignedEntry };
    assigned.set(input.listingId, { ...input, projectId, chatId: conversationId, agentId,
      ...(receipt && { acceptance: receipt }) });
    return input;
  };
  const inspectEnrollment = input => API('inspect', undefined, input);
  const requestsBeforeInspect = enrolledRequests.length;
  const firstListing = assign(acceptance);
  assert.equal((await API('capabilities')).enrollment, 'scoped-native-multipart-v1');
  assert.equal((await inspectEnrollment({ ...firstListing, entryUrl: sink + '/untrusted' })).reason, 'untrusted_enrollment_origin');
  assert.equal((await inspectEnrollment({ ...firstListing, applicationId: randomUUID() })).reason, 'listing_or_entry_unverified');
  assert.equal((await inspectEnrollment({ ...firstListing, runId: randomUUID() })).reason, 'scoped_enrollment_required');
  assert.equal(enrolledRequests.length, requestsBeforeInspect);

  for (const doc of [staticForm.replace(' action="./apply"', ''),
    staticForm.replace('</button>', '</button><button formaction="./other">Other</button>'),
    staticForm.replace('./apply', sink + '/outside'),
    staticForm + '<script>fetch("/apply", { method: "POST" })</script>']) {
    enrolledDocument = doc;
    assert.equal((await inspectEnrollment(firstListing)).reason, 'native_multipart_form_unverified');
  }
  enrolledDocument = staticForm;
  assert.equal(await API('open', makePacket(plainOrigin, false)).then(r => r.reason), 'unsupported_packet_or_network_manifest');

  async function review(input, pin) {
    const proposed = await inspectEnrollment(input);
    assert.equal(proposed.status, 'proposed_for_review', JSON.stringify(proposed));
    assert.equal(proposed.method, 'POST');
    assert.equal(proposed.encoding, 'multipart/form-data');
    assert.equal(proposed.network.destination, new URL('/apply', input.entryUrl).href);
    assert.equal(proposed.network.enrollment.address, pin);
    assert.deepEqual(proposed.network.resources, []);
    assert.equal(proposed.network.enrollment.documentSha256, sha(staticForm));
    renewedDecision = workspace.createDecision({ projectId, agentId, conversationId, runId,
      mode: 'approval', question: 'Approve the observed action and reviewed answers?', options: [{ id: 'approve', label: 'Approve' }],
      allowOther: true, blocking: true, idempotencyKey: input.listingId });
    const packet = { ...makePacket(enrolledOrigin, false), applicationId: input.applicationId,
      decisionId: renewedDecision.id, network: proposed.network };
    runId = randomUUID();
    assert.equal((await inspectEnrollment(input)).reason, 'scoped_enrollment_required');
    assert.equal((await API('open', packet)).reason, 'native_approval_or_run_changed');
    const approval = { app: 'Job Radar', state: 'resolved', optionId: 'approve',
      revision: packet.revision, reviewHash: packet.reviewHash, artifacts: [{ name: 'reviewed.txt', sha256: sha(bytes) }],
      receipt: { id: packet.receiptId, approvedAt: new Date().toISOString() } };
    workspace.reconcileAppApproval(renewedDecision.id, approval, approval.receipt.approvedAt);
    authorityReply = { ...approval, branchId: branch.id, projectId, chatId: conversationId, agentId, decisionId: renewedDecision.id,
      receipt: { ...approval.receipt, optionId: 'approve' }, runtimeFormApplicationId: packet.applicationId,
      runtimeFormPacketSha256: sha(JSON.stringify(parseRuntimeFormPacket(packet))) };
    assert.equal((await API('open', packet)).reason, 'reviewed_form_enrollment_changed');
    assigned.get(input.listingId).runId = runId;
    return packet;
  }

  const enrolled = await review(firstListing);
  enrolledDocument = staticForm.replace('./apply', './changed');
  assert.equal((await API('open', enrolled)).reason, 'reviewed_form_enrollment_changed');
  enrolledDocument = staticForm;
  pageChangesAfterOpenCheck = true;
  const changed = await API('open', enrolled);
  if (changed.status === 'open') {
    await manager.setControl(scope(), 'agent', changed.controlEpoch).catch(() => undefined);
    const current = manager.get(scope().agentId);
    const state = await API('state', enrolled, { sessionId: current.id, controlEpoch: current.controlEpoch });
    assert.ok(state.blockedActions.includes('enrolled_document_changed'), JSON.stringify(state));
    assert.equal((await API('close', enrolled, { sessionId: current.id, controlEpoch: current.controlEpoch })).status, 'closed');
  } else {
    assert.equal(manager.get(scope().agentId).status, 'failed');
  }
  enrolledDocument = staticForm;
  const enrolledMapping = { form: 'form.join', submit: '#send-portfolio', parts: { name: 'surname' }, filePart: 'document' };
  const enrolledOwner = await prepare(enrolled, false, enrolledMapping);
  assigned.get(firstListing.listingId).acceptance = { ...acceptance, receiptProperty: 'unverifiedReceipt' };
  assert.equal((await API('release', enrolled, enrolledOwner)).reason, 'reviewed_form_enrollment_changed');
  assert.equal((await API('read_attempt', enrolled)).status, 'not_released');
  assert.equal(enrolledRequests.filter(row => row.method === 'POST').length, 0);
  assigned.get(firstListing.listingId).acceptance = acceptance;
  const enrolledResult = await API('release', enrolled, enrolledOwner);
  assert.equal(enrolledResult.status, 'acceptance_observed');
  assert.equal(enrolledResult.receipt, 'example-accepted');
  assert.equal((await API('release', enrolled, enrolledOwner)).status, 'acceptance_observed');
  assert.equal((await API('close', enrolled, enrolledOwner)).status, 'closed');

  const unverified = await review(assign());
  assert.equal(unverified.network.acceptance, undefined);
  const unverifiedOwner = await prepare(unverified, false, enrolledMapping);
  assert.equal((await API('release', unverified, unverifiedOwner)).status, 'released_or_unknown');
  assert.equal((await API('read_attempt', unverified)).status, 'released_or_unknown');
  assert.equal((await API('release', unverified, unverifiedOwner)).status, 'released_or_unknown');
  assert.equal((await API('close', unverified, unverifiedOwner)).status, 'closed');
  await app.close();
  runId = randomUUID();
  address = await open();
  assert.deepEqual(await API('read_attempt', enrolled), enrolledResult);
  assert.equal((await API('release', unverified, unverifiedOwner)).status, 'released_or_unknown');
  assert.deepEqual(enrolledRequests.filter(row => row.method === 'POST'), [
    { method: 'POST', url: '/apply' }, { method: 'POST', url: '/apply' },
  ]);
  t.diagnostic('Ordinary inspection derived the action on a newly allocated origin. Native review and guarded release sent one POST and observed one authority-backed acceptance.');
  t.diagnostic('Untrusted origin, wrong assignment, competing or unknown action, changed document and changed receipt caused zero POSTs. A second approved release without receipt authority sent once and stayed uncertain.');
  if (process.env.PONDEROSA_TEST_TLS_DIR) {
    const fixtureName = 'approved-enrollment.test';
    const wrongName = 'wrong-enrollment.test';
    const approvedIp = '11.22.33.44', trapIp = '11.22.33.45';
    const fixtureOrigin = 'https://' + fixtureName;
    const tlsDir = process.env.PONDEROSA_TEST_TLS_DIR;
    const tls = { key: await readFile(path.join(tlsDir, 'site.key')), cert: await readFile(path.join(tlsDir, 'site.crt')) };
    const tlsRows = [];
    let trapConnections = 0, badTls = 0, postMode = 'accepted', expectedFence;
    const answerServer = createTlsServer(tls, async (req, res) => {
      tlsRows.push({ method: req.method, path: req.url, address: req.socket.localAddress,
        sni: req.socket.servername, host: req.headers.host });
      if (req.method === 'GET' && req.url === '/entry') {
        return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(staticForm);
      }
      if (req.method === 'POST' && req.url === '/apply') {
        assert.equal(await readFile(expectedFence.file, 'utf8'), expectedFence.digest);
        assert.equal(req.headers.cookie, undefined);
        assert.equal(req.headers.authorization, undefined);
        assert.equal(req.headers['x-ponderosa-form-review'], undefined);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.ok(Buffer.concat(chunks).length <= 128 * 1024);
        const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
        assert.equal(form.get('surname'), 'Synthetic');
        assert.deepEqual(Buffer.from(await form.get('document').arrayBuffer()), bytes);
        if (postMode === 'redirect') return res.writeHead(307, { location: '/redirect-target' }).end();
        if (postMode === 'drop') return res.destroy();
        return res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ confirmation: 'tls-receipt' }));
      }
      return res.writeHead(404).end();
    });
    answerServer.on('tlsClientError', () => { badTls++; });
    const trapServer = createTlsServer(tls, (_req, res) => res.writeHead(500).end());
    trapServer.on('connection', () => { trapConnections++; });
    for (const [server, ip] of [[answerServer, approvedIp], [trapServer, trapIp]]) {
      server.listen(443, ip);
      await once(server, 'listening');
      t.after(() => new Promise(resolve => server.close(resolve)));
    }
    let dns = [trapIp, approvedIp];
    const resolver = t.mock.method(Resolver.prototype, 'resolve4', async name => {
      assert.ok([fixtureName, wrongName].includes(name), name);
      return dns;
    });
    const input = assign(undefined, fixtureOrigin + '/entry');
    assert.equal((await API('capabilities')).httpsEnrollment, undefined);
    assert.equal((await inspectEnrollment(input)).reason, 'untrusted_enrollment_origin');
    process.env.PONDEROSA_GUARDED_FORM_HTTPS_BLOCKED_IPS = '11.22.33.46';
    process.env.PONDEROSA_GUARDED_FORM_HTTPS_PINS = JSON.stringify({ [fixtureOrigin]: approvedIp, ['https://' + wrongName]: approvedIp });
    assert.equal((await API('capabilities')).httpsEnrollment, 'pinned-static-multipart-v1');
    const rejectedHandshake = once(answerServer, 'tlsClientError');
    assert.equal((await inspectEnrollment(assign(undefined, 'https://' + wrongName + '/entry'))).reason,
      'native_multipart_form_unverified');
    assert.equal(tlsRows.length, 0);
    await rejectedHandshake;
    assert.equal(badTls, 1);
    for (const changed of [[trapIp], [approvedIp, '127.0.0.1'], []]) {
      dns = changed;
      assert.equal((await inspectEnrollment(input)).status, 'blocked');
      assert.equal(tlsRows.length, 0);
    }
    dns = [trapIp, approvedIp];

    const rule = { destination: fixtureOrigin + '/apply', status: 201, receiptProperty: 'confirmation' };
    const posts = () => tlsRows.filter(row => row.method === 'POST');
    const accepted = await review(assign(rule, fixtureOrigin + '/entry'), approvedIp);
    const getsBeforeOpen = tlsRows.filter(row => row.method === 'GET').length;
    const owner = await prepare(accepted, false, enrolledMapping);
    assert.equal(tlsRows.filter(row => row.method === 'GET').length, getsBeforeOpen + 2,
      'Core re-inspection and the broker document fetch each use the enrolled TLS destination');
    assert.equal(posts().length, 0);
    dns = [trapIp];
    assert.equal((await API('release', accepted, owner)).status, 'blocked');
    assert.equal((await API('read_attempt', accepted)).status, 'not_released');
    assert.equal(posts().length, 0);
    dns = [trapIp, approvedIp];
    const prepareFence = (packet) => {
      const id = sha(JSON.stringify([projectId, conversationId, agentId, packet.applicationId]));
      expectedFence = { file: path.join(data, 'guarded-form-attempts', id),
        digest: sha(JSON.stringify(parseRuntimeFormPacket(packet))) };
    };
    prepareFence(accepted);
    const success = await API('release', accepted, owner);
    assert.equal(success.status, 'acceptance_observed', JSON.stringify(success));
    assert.equal(success.receipt, 'tls-receipt');
    assert.equal(posts().length, 1);
    assert.equal((await API('close', accepted, owner)).status, 'closed');
    const uncertain = [];
    for (const variant of ['no-qualified-receipt', 'redirect', 'drop']) {
      const packet = await review(assign(variant === 'no-qualified-receipt' ? undefined : rule, fixtureOrigin + '/entry'), approvedIp);
      const state = await prepare(packet, false, enrolledMapping);
      const before = posts().length;
      prepareFence(packet);
      postMode = variant;
      assert.equal((await API('release', packet, state)).status, 'released_or_unknown');
      assert.equal((await API('release', packet, state)).status, 'released_or_unknown');
      assert.equal(posts().length, before + 1);
      assert.equal((await API('close', packet, state)).status, 'closed');
      uncertain.push(packet);
    }
    await app.close();
    runId = randomUUID();
    address = await open();
    assert.deepEqual(await API('read_attempt', accepted), success);
    for (const packet of uncertain) {
      assert.equal((await API('read_attempt', packet)).status, 'released_or_unknown');
      assert.equal((await API('open', packet)).status, 'released_or_unknown');
    }
    assert.equal(posts().length, 4);
    assert.equal(tlsRows.filter(row => row.path === '/redirect-target').length, 0);
    assert.equal(trapConnections, 0);
    assert.ok(resolver.mock.callCount() >= 12);
    assert.ok(tlsRows.every(row => row.address === approvedIp && row.sni === fixtureName && row.host === fixtureName));
    t.diagnostic('HTTPS wire: original hostname verified, wrong hostname rejected, zero connections to DNS alternate, zero application POSTs before release.');
    t.diagnostic('HTTPS wire: four claimed attempts, four bounded POSTs on the approved address, one verified receipt, three uncertain outcomes, zero redirect or replay requests.');
  }
  assert.equal(stray, 0);
  t.diagnostic('JSON: three fenced releases, three raw application POSTs and two acceptances; no replay or premature send.');
  t.diagnostic('Radio label bound to its opaque value. Hidden-input and metadata references were bound to their exact document.');
  t.diagnostic('Duplicate labels, a changed radio value, wrong references and a replaced source node dispatched zero requests.');


});
