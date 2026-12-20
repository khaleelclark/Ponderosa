import assert from 'node:assert/strict';
import test from 'node:test';
import '../shared/web-typescript-loader.mjs';
import {createHash, randomUUID} from 'node:crypto';
import path from 'node:path';
import {mkdir, readFile, symlink, writeFile} from 'node:fs/promises';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {INLINE_TEXT_MAX_CODE_POINTS} from '@ponderosa/core';
import {until, withFixture} from '../shared/fixture.mjs';
import {normalizeExternalCitations} from '../../apps/server/dist/external-content.js';

async function chatStorage(f, refresh=false) {
  const url='/api/chat-storage';
  const started=await f.api('GET',url+(refresh?'?refresh=1':''));
  assert.equal(started.status,202);
  assert.equal(started.body.measuring,true);
  let storage;
  await until(async()=>{storage=f.ok(await f.api('GET',url));return !storage.measuring;},'Chat Storage measurement');
  return storage;
}

test('human file browsing shows ordinary token-named files and public links use literal address checks', async t=>withFixture(t,async f=>{
  const chat=await f.createChat('File browsing');
  await writeFile(path.join(chat.workingDirectory,'design-tokens.css'), ':root { --space: 8px; }');
  const base=`/api/conversations/${chat.id}/files`;
  assert.ok(f.ok(await f.api('GET',base)).entries.some(file=>file.name==='design-tokens.css'));
  assert.match(f.ok(await f.api('GET',base+'?path=design-tokens.css')).content,/--space/);
  assert.equal(normalizeExternalCitations([{url:'https://fda.gov/',title:'FDA'}])[0].url,'https://fda.gov/');
  assert.throws(()=>normalizeExternalCitations([{url:'http://localhost/',title:'Local machine'}]),/external HTTP/);
}));

test('Chat attachment usage includes staged uploads and clears after scoped removal', async t=>withFixture(t,async f=>{
  const chat=await f.createChat('Attachment usage');
  const base=`/api/conversations/${chat.id}/attachments`, bytes=Buffer.from('A normal attachment');
  const asset=f.ok(await f.api('POST',base,bytes,{'content-type':'application/octet-stream','x-ponderosa-filename':'notes.txt','x-ponderosa-media-type':'text/plain'}));
  const usage=f.ok(await f.api('GET',base+'/usage'));
  assert.equal(usage.committed,bytes.length);
  assert.deepEqual(usage.unsent,[{id:asset.id,name:'notes.txt',size:bytes.length}]);
  assert.equal((await f.api('DELETE',base+'/'+asset.id)).status,204);
  assert.equal(f.ok(await f.api('GET',base+'/usage')).committed,0);
}));

test('recovered abandoned uploads can release space only after exact confirmed selection', async t=>withFixture(t,async f=>{
  const folder=path.join(f.dataDir,'agent-import-operations');
  await writeFile(path.join(folder,`.incoming-${randomUUID()}`),'unclaimed upload');
  await f.reopen();
  const base='/api/lifecycle/agent-imports/orphan-evidence';
  const item=f.ok(await f.api('GET',base)).items.find(row=>row.discardIdentity);
  assert.ok(item);
  const discard=(identity,confirmed)=>f.api('POST',base+'/discard',{name:item.name,identity,confirmed});
  assert.equal((await discard(item.discardIdentity,false)).status,400);
  assert.equal((await discard('stale',true)).status,409);
  assert.equal(f.ok(await discard(item.discardIdentity,true)).releasedBytes,item.byteLength);
  assert.ok(!f.ok(await f.api('GET',base)).items.some(row=>row.name===item.name));
}));

test('shared Chat creation validates folders, replays concurrent retries once and never takes Branch ownership from HTTP payload', {timeout:30000},t=>withFixture(t,async f=>{
 const body={label:'Creation boundary',defaultEngine:'codex'},key=randomUUID();
 const create=(value=body,id=key)=>f.api('POST','/api/chats',value,{'idempotency-key':id});
 assert.equal((await create(body,'invalid')).status,400);
 assert.equal((await create({...body,defaultEngine:''},randomUUID())).status,400);
 assert.equal((await create({...body,hostPath:path.join(f.root,'missing')},randomUUID())).status,400);
 const file=path.join(f.root,'file.txt');await writeFile(file,'fixture');
 const invalid=await create({...body,hostPath:file},randomUUID());assert.equal(invalid.status,400);assert.match(invalid.body.error,/must be a directory/);
 const responses=await Promise.all([create(),create()]),a=f.ok(responses[0]),b=f.ok(responses[1]);assert.equal(a.id,b.id);
 assert.equal((await create({...body,label:'Changed'})).status,409);
 const plain=f.ok(await create({...body,branchId:randomUUID(),executionId:randomUUID()},randomUUID()));
 assert.equal(plain.branchId,undefined);assert.equal(plain.executionId,undefined);
 await f.reopen();assert.equal(f.ok(await create()).id,a.id);
 const deletion=f.ok(await f.api('DELETE',`/api/conversations/${a.id}`,{expectedAgentIds:[]}));assert.equal(deletion.deleted,true);
 const retry=await create();assert.equal(retry.status,409);assert.match(retry.body.error,/no longer belongs to a live Chat/);
}));

test('archive fences active work, survives restart, and requires explicit release of unfinished queued inputs', { timeout: 30_000 }, t => withFixture(t, async f => {
  const chat = await f.createChat('Reversible archive');
  const agent = await f.createIdleAgent(chat, 'Running Agent');
  const queuedAgent = await f.createIdleAgent(chat, 'Queued Agent');
  const session = await f.hold(agent.id);
  const chatPath = `/api/conversations/${chat.id}`;
  const preview = f.ok(await f.api('GET', `${chatPath}/archive-preview`));
  assert.equal(preview.workingDirectory, chat.workingDirectory);
  assert.equal(preview.pending, false);
  assert.deepEqual(preview.activeRuns.map(run => run.title), ['Running Agent']);
  assert.equal((await f.api('POST', `${chatPath}/archive`, { stopRunIds: [] })).status, 409);
  assert.equal(session.isAlive(), true);
  f.ok(await f.api('POST', '/api/deployment/drain'));
  await f.send(queuedAgent.id, 'Hold this queued message', { activeRunDelivery: 'queue' });

  const stopRunIds = preview.activeRuns.map(run => run.runId);
  assert.deepEqual(f.ok(await f.api('POST', `${chatPath}/archive`, { stopRunIds })), { archived: true });
  assert.equal(session.isAlive(), false);
  assert.equal((await f.api('POST', `/api/agents/${agent.id}/messages`, {
    text: 'Do not run until restored', idempotencyKey: randomUUID(),
  })).status, 409);
  assert.ok(f.ok(await f.api('GET', chatPath)).conversation.archivedAt);

  await f.reopen();
  const archived = f.ok(await f.api('GET', '/api/chat-archives'));
  assert.deepEqual(archived.chats.map(item => item.id), [chat.id]);
  assert.equal(archived.chats[0].workingDirectory, chat.workingDirectory);
  assert.deepEqual(f.ok(await f.api('GET', `/api/projects/${chat.projectId}/conversations`)), []);
  f.ok(await f.api('POST', `${chatPath}/restore`));
  const restored = f.ok(await f.api('GET', '/api/chat-archives'));
  assert.deepEqual(restored.chats, []);
  const queued = restored.heldWork.find(item => item.preview === 'Hold this queued message');
  assert.ok(queued, JSON.stringify(restored.heldWork));

  await f.send(queuedAgent.id, 'New work after restore');
  await until(() => f.turns.some(turn => turn.input.prompt.includes('New work after restore')), 'new work after restore');
  assert.ok(!f.turns.some(turn => turn.input.prompt.includes('Hold this queued message')), 'Restore admitted held work');
  f.ok(await f.api('POST', `${chatPath}/release-archived-work`, { activationId: queued.id }));
  await until(() => f.turns.some(turn => turn.input.prompt.includes('Hold this queued message')), 'explicitly released work');
}));

test('archive retains working-folder custody and only an unreferenced managed folder can be removed', { timeout: 30_000 }, t => withFixture(t, async f => {
  const outside = path.join(f.root, 'external');
  await mkdir(outside);
  const external = f.ok(await f.api('POST', '/api/chats', {
    label: 'Selected working folder', hostPath: outside, defaultEngine: 'codex',
  }, { 'idempotency-key': randomUUID() }));
  assert.equal(external.workingDirectory, outside);

  const chat = await f.createChat('Managed folder');
  const chatPath = `/api/conversations/${chat.id}`;
  const file = path.join(chat.workingDirectory, 'report.txt');
  await writeFile(file, 'keep this');
  const folderPath = `/api/chat-storage/folders/${encodeURIComponent(path.basename(chat.workingDirectory))}`;
  f.ok(await f.api('POST', `${chatPath}/archive`));
  const storage = await chatStorage(f);
  const managed = storage.folders.find(folder => folder.path === chat.workingDirectory);
  assert.deepEqual([managed.bytes, managed.referenced], [9, true]);
  assert.equal(storage.projects.find(project => project.id === chat.projectId).artifactBytes, 0);
  assert.equal((await f.api('DELETE', folderPath, { confirmed: true, identity: managed.identity })).status, 409);
  assert.equal((await readFile(file, 'utf8')), 'keep this');
  f.ok(await f.api('DELETE', chatPath, { expectedAgentIds: [] }));
  assert.equal((await readFile(file, 'utf8')), 'keep this');

  const descendant = path.join(chat.workingDirectory, '..nested');
  await mkdir(descendant);
  const nestedChat = f.ok(await f.api('POST', '/api/chats', {
    label: 'Nested folder', hostPath: descendant, defaultEngine: 'codex',
  }, { 'idempotency-key': randomUUID() }));
  f.ok(await f.api('POST', `/api/conversations/${nestedChat.id}/archive`));
  assert.equal((await chatStorage(f,true)).folders.find(folder => folder.path === chat.workingDirectory).referenced, true);
  assert.equal((await f.api('DELETE', folderPath, { confirmed: true, identity: managed.identity })).status, 409);
  f.ok(await f.api('DELETE', `/api/conversations/${nestedChat.id}`, { expectedAgentIds: [] }));

  assert.equal((await f.api('DELETE', folderPath, { confirmed: false })).status, 400);
  assert.equal((await f.api('DELETE', folderPath, { confirmed: true, identity: '0'.repeat(64) })).status, 409);
  const externalFile = path.join(outside, 'outside.txt');
  await writeFile(externalFile, 'outside');
  if (process.platform === 'linux') await symlink(outside, path.join(chat.workingDirectory, 'external-link'));
  f.ok(await f.api('DELETE', folderPath, { confirmed: true, identity: managed.identity }));
  assert.equal(await readFile(externalFile, 'utf8'), 'outside');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
}));

test('an interrupted archive is visible after restart and only resumes by explicit action', { timeout: 30_000 }, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Interrupted archive');
    const agent = await f.createIdleAgent(chat, 'Idle Agent');
    const chatPath = `/api/conversations/${chat.id}`;
    store.sqlite.prepare('INSERT INTO chat_archives(conversation_id) VALUES (?)').run(chat.id);
    await f.reopen();

    assert.equal(f.ok(await f.api('GET', chatPath)).conversation.archivePending, true);
    assert.deepEqual(f.ok(await f.api('GET', `${chatPath}/archive-preview`)), {
      pending: true, activeRuns: [], workingDirectory: chat.workingDirectory,
    });
    assert.deepEqual(f.ok(await f.api('GET', '/api/chat-archives')).pendingChats.map(item => item.id), [chat.id]);
    assert.equal((await f.api('POST', `${chatPath}/restore`)).status, 409);
    assert.equal((await f.api('POST', `/api/agents/${agent.id}/messages`, {
      text: 'Keep work paused', idempotencyKey: randomUUID(),
    })).status, 409);

    assert.deepEqual(f.ok(await f.api('POST', `${chatPath}/archive`, { stopRunIds: [] })), { archived: true });
    const archive = f.ok(await f.api('GET', '/api/chat-archives'));
    assert.deepEqual(archive.pendingChats, []);
    assert.deepEqual(archive.chats.map(item => item.id), [chat.id]);
    f.ok(await f.api('POST', `${chatPath}/restore`));
    assert.equal(f.ok(await f.api('GET', chatPath)).conversation.archivePending, undefined);
    assert.equal(f.turns.length, 0);
  }, { storeFactory: dir => store = new AgentStore(dir) });
});

test('restore exposes the exact held handoff that blocks new work without dispatching it', { timeout: 30_000 }, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Archived handoff');
    const agent = await f.createIdleAgent(chat, 'Transition Agent');
    const otherAgent = await f.createIdleAgent(chat, 'Independent Agent');
    const chatPath = `/api/conversations/${chat.id}`;
    await f.send(agent.id, 'Complete the prior task');
    const source = await until(() => store.sqlite.prepare(`
      SELECT id, provider_session_id FROM scheduler_runs WHERE agent_id=? AND status='completed'
    `).get(agent.id), 'prior completed Run');
    f.ok(await f.api('POST', '/api/deployment/drain'));
    await f.send(agent.id, 'Earlier held message', { activeRunDelivery: 'queue' });
    const scopeKey = `conversation:${chat.id}`;
    const bound = store.bindContextRolloverBoundary({
      agentId: agent.id, currentConversationId: chat.id, maxUtf8Bytes: 12000,
      submittedCommunicationEventIds: store.acceptedProviderSessionCommunicationEventIds(agent.id),
    });
    const coordination = new CoordinationV3Store(store.sqlite);
    const { rollover } = coordination.requestContextRollover({
      projectId: chat.projectId, agentId: agent.id, oldProviderSessionId: source.provider_session_id,
      providerSessionGeneration: source.provider_session_id, detectedOccupancy: 160000, threshold: 150000, lowWaterMark: 90000,
      sourceRunId: source.id, compactionCutoffOrdinal: bound.canonicalOrdinal,
      compactionCutoffEventId: bound.communicationEventId, recentTail: bound.recentTail,
      sourceActivationIds: coordination.activationIdsAttachedToRun(source.id, agent.id), scopeKey, conversationId: chat.id,
    });
    const handoff = store.sqlite.prepare(`
      SELECT activation_id AS id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?
    `).get(rollover.id);
    f.ok(await f.api('POST', `${chatPath}/archive`));
    f.ok(await f.api('POST', `${chatPath}/restore`));
    const archive = f.ok(await f.api('GET', '/api/chat-archives'));
    assert.deepEqual(archive.heldWork.filter(item => item.blocksNewWork).map(item => item.id), [handoff.id]);
    assert.deepEqual(f.ok(await f.api('GET', chatPath)).conversation.archivedWorkBlockingAgents, [agent.title]);
    f.ok(await f.api('POST', '/api/deployment/resume'));
    await f.send(agent.id, 'New work waiting for the handoff');
    await f.send(otherAgent.id, 'Independent new work');
    await until(() => f.turns.some(turn => turn.input.prompt.includes('Independent new work')), 'independent new work');
    assert.equal(f.turns.filter(turn => turn.agentId === agent.id).length, 1);
    f.ok(await f.api('POST', '/api/deployment/drain'));
    f.ok(await f.api('POST', `${chatPath}/release-archived-work`, { activationId: handoff.id }));
    assert.equal(f.ok(await f.api('GET', chatPath)).conversation.archivedWorkBlockingAgents, undefined);
    const remaining = f.ok(await f.api('GET', '/api/chat-archives')).heldWork;
    assert.ok(remaining.some(item => item.preview === 'Earlier held message'));
  }, { storeFactory: dir => store = new AgentStore(dir) });
});

test('archive leaves a Chat available if idle provider cleanup fails and preserves the saved session on retry', { timeout: 30_000 }, async t => {
  let store;
  let refuseClose = false;
  const previous = process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;
  process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;
    else process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS = previous;
  });
  await withFixture(t, async f => {
    const chat = await f.createChat('Retry archive cleanup');
    const agent = await f.createIdleAgent(chat, 'Retained Agent');
    const chatPath = `/api/conversations/${chat.id}`;
    await f.send(agent.id, 'Complete work before archiving');
    await f.settled(agent.id, []);
    const session = f.sessions.get(agent.id);
    const savedSession = store.resumeSessionId(agent.id);
    assert.equal(session.isAlive(), true);
    assert.equal(savedSession, session.engineAgentId);
    try {
      refuseClose = true;
      const blocked = await f.api('POST', `${chatPath}/archive`, { stopRunIds: [] });
      assert.equal(blocked.status, 409);
      assert.match(blocked.body.error, /runtime authority drain/i);
      assert.equal(f.ok(await f.api('GET', chatPath)).conversation.archivePending, undefined);
      assert.equal(f.ok(await f.api('GET', chatPath)).conversation.archivedAt, undefined);
      assert.equal(session.isAlive(), true);
    } finally { refuseClose = false; }
    f.ok(await f.api('POST', `${chatPath}/archive`, { stopRunIds: [] }));
    assert.equal(session.isAlive(), false);
    assert.equal(store.resumeSessionId(agent.id), savedSession);
  }, {
    storeFactory: dir => store = new AgentStore(dir),
    beforeRuntimeClose: () => { if (refuseClose) throw Error('Controlled idle provider close refusal'); },
  });
});

/** Use the real web transport and server with an in-memory browser journal. */
function useCreationClient(t, f) {
  const originals = { window: globalThis.window, indexedDB: globalThis.indexedDB, fetch: globalThis.fetch };
  const journal = new Map(), captures = new Map();
  const storage = {
    getItem: key => journal.get(key) ?? null,
    setItem(key, value) { assert.ok(value.length < 24_000, 'the journal must never contain clipboard-sized text'); journal.set(key, value); },
  };
  globalThis.window = { location: new URL("http://localhost/"), sessionStorage: storage, localStorage: storage };
  globalThis.indexedDB = {
    open() {
      const request = { result: {
        close() {},
        transaction() {
          const tx = {};
          const schedule = run => {
            const item = {};
            queueMicrotask(() => { item.result = run(); tx.oncomplete(); });
            return item;
          };
          tx.objectStore = () => ({
            add: (value, key) => schedule(() => captures.set(key, structuredClone(value))),
            get: key => schedule(() => captures.get(key)),
            delete: key => schedule(() => captures.delete(key)),
          });
          return tx;
        },
      } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const requests = [];
  let drop;
  globalThis.fetch = async (url, init = {}) => {
    const request = { url, method: init.method ?? 'GET', body: init.body };
    const payload = request.body instanceof File ? Buffer.from(await request.body.arrayBuffer()) : request.body;
    const response = await f.api(request.method, url, payload, Object.fromEntries(new Headers(init.headers).entries()));
    requests.push({ ...request, response });
    if (drop?.(request, response)) {
      drop = undefined;
      throw new Error('Fixture lost the acknowledgement');
    }
    return new Response(response.status === 204 ? undefined : response.rawBody, { status: response.status });
  };
  t.after(() => {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  return { requests, captures, dropNext: predicate => { drop = predicate; } };
}

test('New Chat replays exact create, attachment and canonical opening after lost acknowledgements', t => withFixture(t, async f => {
  const j = await import('../../apps/web/src/components/chatCreationAttempts.ts');
  const {chatCreationFiles} = await import('../../apps/web/src/components/chatCreationFiles.ts');
  const browser = useCreationClient(t, f);
  const paste = 'BEGIN PASTE 🦊\n' + 'Long plaintext line.\n'.repeat(7000) + 'END PASTE';
  const text = 'Opening caption\n\n' + paste;
  const input = {label:'Recovered opening', defaultEngine:'codex', defaultModel:'alternative', defaultEffort:'high', hostPath:f.root};
  const attemptKey = randomUUID(), fileKey = randomUUID(), ownerId = randomUUID();
  const file = name => new File(['Body of ' + name], name, {type:'text/plain'});
  await chatCreationFiles('write', fileKey, [file('one.txt'), file('two.txt')]);
  const original = await j.prepareCreationAttempt({
    key:attemptKey, input, opening:{text, title:'Exact recipient'},
    draft:{rawText:'Opening caption', ownerId, files:{key:fileKey,count:2}},
  }, paste);
  assert.equal(j.ensureCreationAttemptPersisted(original), true);
  const recover = () => j.readDurableChatAttempts().find(row => row.key === attemptKey);
  browser.dropNext(req => req.url === '/api/chats');
  await assert.rejects(j.submitCreationAttempt(original), /lost the acknowledgement/);
  const first = browser.requests[0].response.body;
  assert.equal(first.defaultModel, 'alternative');
  assert.equal(first.defaultEffort, 'high');
  f.ok(await f.api('PATCH', '/api/conversations/' + first.id, {defaultModel:'fixture'}));
  const chat = await j.submitCreationAttempt(recover());
  assert.deepEqual(browser.requests.slice(0,2).map(entry => entry.response.body.id), [chat.id, chat.id]);
  assert.equal(chat.defaultModel, 'fixture');
  assert.equal(j.saveCreationAttempts([j.withChatCreationReceipt(recover(), chat)]), true);
  browser.dropNext(req => req.url.endsWith('/draft-attachments') && req.body.name === 'two.txt');
  await assert.rejects(j.submitChatOpening(recover(), chat), /lost the acknowledgement/);
  await f.reopen();
  browser.dropNext(req => req.method === 'POST' && req.url.endsWith('/agents'));
  await assert.rejects(j.submitChatOpening(recover(), chat), /lost the acknowledgement/);
  await j.submitChatOpening(recover(), chat);
  const uploads = browser.requests.filter(entry => entry.url.endsWith('/draft-attachments'));
  assert.equal(uploads.length, 4);
  assert.deepEqual(uploads.slice(2).map(entry => entry.response.body.id), uploads.slice(0,2).map(entry => entry.response.body.id));
  const openings = browser.requests.filter(entry => entry.method === 'POST' && entry.url.endsWith('/agents'));
  assert.equal(openings.length, 2);
  assert.equal(openings[0].body, openings[1].body);
  const opening = JSON.parse(openings[0].body);
  assert.equal(opening.initialMessage, text);
  assert.equal(opening.title, 'Exact recipient');
  assert.equal(opening.model, 'alternative');
  assert.equal(opening.effort, 'high');
  await until(() => f.turns.length === 1, 'one opening activation');
  const detail = f.ok(await f.api('GET', '/api/conversations/' + chat.id));
  const opened = detail.messages.filter(message => message.document);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].attachments.length, 2);
  assert.equal(f.ok(await f.api('GET', opened[0].document.previewUrl)).content, text);
  await until(() => browser.captures.size === 0 && !recover().cleanup, 'retired browser staging copies');
  assert.equal(recover().draft, undefined);
  assert.equal(recover().opening, undefined);
}, { modelCatalog: async () => ({
  models: ['fixture', 'alternative'].map(id => ({
    id, label:id, kind:'alias', source:'provider-probe', efforts:[{id:'high',label:'High'}], defaultEffort:'high',
  })),
  cliVersion:'controlled', configurationKey:'controlled',
}) }));

test('New Chat checks the effective provider before committing rich Antigravity openings', async t => {
  let store;
  await withFixture(t, async f => {
    const chat = f.ok(await f.api('POST', '/api/chats', {
      label: 'Plain opening intake', defaultEngine: 'antigravity',
    }, {'idempotency-key': randomUUID()}));
    const openingPath = `/api/projects/${chat.projectId}/agents`;
    const preset = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agent-presets`, {
      name: 'Opening fixture', description: 'Controlled provider selection',
      guidance: 'Keep the opening fixture isolated.', engine: 'claude', enabled: true,
    }, {'idempotency-key': randomUUID()}));
    const open = extra => f.api('POST', openingPath, {
      title: 'Opening Agent', engine: 'antigravity', conversationId: chat.id,
      idempotencyKey: randomUUID(), ...extra,
    });
    const count = table => store.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
    const effects = () => ({
      creationMembers: count('agent_creation_operation_members'),
      communications: count('runtime_communications'),
      activations: count('agent_activations'),
      assets: count('asset_committed'),
      attachments: count('runtime_attachment_associations'),
      artifacts: count('runtime_artifact_authority'),
    });
    const inline = '🦊'.repeat(INLINE_TEXT_MAX_CODE_POINTS);
    const richOpening = {presetId: preset.id, initialMessage: inline + '🦊', idempotencyKey: randomUUID()};
    const claude = f.ok(await open(richOpening));
    assert.equal(claude.activeEngine, 'claude');
    assert.ok(store.getCommunicationEvent(chat.projectId, `agent-opening:${claude.id}`).document);

    f.ok(await f.api('PATCH', `/api/agent-presets/${preset.id}`, {engine: 'antigravity'}));
    const ownerId = randomUUID();
    const staged = f.ok(await f.api('POST', `/api/conversations/${chat.id}/draft-attachments`, Buffer.from('Draft file'), {
      'content-type': 'application/octet-stream', 'x-ponderosa-filename': 'draft.txt',
      'x-ponderosa-media-type': 'text/plain', 'x-ponderosa-draft-owner': ownerId,
    }));
    const before = effects();
    const replay = f.ok(await open(richOpening));
    assert.equal(replay.id, claude.id);
    assert.equal(replay.replayed, true);
    for (const unsupported of [
      {engine: 'claude', presetId: preset.id, draftAttachmentIds: [staged.id], draftOwnerId: ownerId},
      {initialMessage: richOpening.initialMessage},
    ]) {
      const refused = await open(unsupported);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, 'antigravity_plain_text_required');
      assert.deepEqual(effects(), before);
    }
    const members = () => f.api('GET', `/api/conversations/${chat.id}/members`);
    assert.deepEqual(f.ok(await members()).map(agent => agent.id), [claude.id]);
    assert.equal((await f.api('GET', staged.downloadUrl)).rawBody.toString(), 'Draft file');

    const plain = f.ok(await open({initialMessage: inline}));
    assert.equal(plain.activeEngine, 'antigravity');
    const plainEvent = store.getCommunicationEvent(chat.projectId, `agent-opening:${plain.id}`);
    assert.equal(plainEvent.text, inline);
    assert.equal(plainEvent.intent, 'broadcast');
    assert.equal(plainEvent.document, undefined);
    assert.equal(count('agent_activations'), before.activations + 1);
  }, {
    startDrained: true,
    diagnosticProvider: true,
    storeFactory: root => store = new AgentStore(root),
    nativeAdapterForEngine: () => ({
      id: 'antigravity', displayName: 'Controlled Antigravity', canonicalFreshChatProfile: 'opening-fixture',
      listModels: () => [{id: 'fixture', label: 'Fixture'}], defaultModel: () => 'fixture',
      listEfforts: () => [],
    }),
  });
});

test('New Chat opens an expired mixed opening as a split draft and replays draft-save acknowledgement', t => withFixture(t, async f => {
  const j = await import('../../apps/web/src/components/chatCreationAttempts.ts');
  const {chatCreationFiles} = await import('../../apps/web/src/components/chatCreationFiles.ts');
  const browser = useCreationClient(t, f);
  const paste = '#broadcast inside the document\n' + '🦊'.repeat(10_001);
  const text = 'Keep inline';
  const attemptKey = randomUUID(), fileKey = randomUUID(), ownerId = randomUUID();
  await chatCreationFiles('write', fileKey, [
    new File(['Ordinary file with the same name'], 'Pasted Text.txt', {type:'text/plain'}),
    new File([paste], 'Pasted Text.txt', {type:'text/plain'}),
  ]);
  const original = await j.prepareCreationAttempt({
    key:attemptKey, input:{label:'Keep draft',defaultEngine:'codex'},
    opening:{text,title:'Do not open'}, draft:{rawText:text,ownerId,files:{key:fileKey,count:2,pastedTextIndex:1}},
  });
  j.ensureCreationAttemptPersisted(original);
  const chat = await j.submitCreationAttempt(original);
  j.saveCreationAttempts([j.withChatCreationReceipt(original, chat)]);
  const recover = () => j.readDurableChatAttempts().find(row => row.key === attemptKey);
  // Withhold the first request after staging, then expire the orphan from the real server.
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/agents')) {
      const opening = JSON.parse(init.body);
      assert.equal(opening.initialMessage, text);
      assert.equal(opening.draftAttachmentIds.length, 2);
      throw new Error('Fixture interrupted before dispatch');
    }
    return fixtureFetch(url, init);
  };
  await assert.rejects(j.submitChatOpening(recover(), chat), /interrupted before dispatch/);
  globalThis.fetch = fixtureFetch;
  const [unaffected, expired] = recover().draft.files.ids;
  const expiredUrl = `/api/conversations/${chat.id}/draft-attachments/${expired}?ownerId=${ownerId}`;
  assert.equal((await f.api('DELETE', expiredUrl)).status, 204);
  await assert.rejects(j.submitChatOpening(recover(), chat), /A staged attachment is unavailable/);
  assert.equal(recover().opening.attachmentsExpired, true);
  globalThis.fetch = async (url, init) => {
    if (init.method === 'PUT' && url.endsWith('/draft')) {
      const pending = JSON.parse(init.body);
      assert.deepEqual(pending.attachmentIds, [unaffected]);
      const stagedUrl = `/api/conversations/${chat.id}/draft-attachments/${pending.pastedTextAttachmentId}?ownerId=${ownerId}`;
      assert.equal((await f.api('DELETE', stagedUrl)).status, 204);
    }
    return fixtureFetch(url, init);
  };
  await assert.rejects(j.keepChatOpeningAsDraft(recover(), chat), /draft conflict attachment is unavailable/);
  globalThis.fetch = fixtureFetch;
  assert.equal(recover().opening, undefined);
  assert.deepEqual(recover().draft.files.reuploadIds, [expired]);
  assert.equal(recover().draft.pastedTextAttachmentId, undefined);
  browser.dropNext(req => req.method === 'PUT' && req.url.endsWith('/draft'));
  await assert.rejects(j.moveCreationDraft(recover(), chat), /lost the acknowledgement/);
  await f.reopen();
  const restored = await j.moveCreationDraft(recover(), chat);
  assert.equal(restored.draft, undefined);
  const draft = f.ok(await f.api('GET', `/api/conversations/${chat.id}/draft?ownerId=${ownerId}`));
  assert.equal(draft.text, 'Keep inline');
  assert.equal(draft.revision, 1);
  assert.deepEqual(draft.attachmentIds, [unaffected]);
  assert.notEqual(draft.pastedTextAttachmentId, unaffected);
  assert.equal((await f.api('GET', draft.attachments[0].downloadUrl)).rawBody.toString(), 'Ordinary file with the same name');
  assert.equal((await f.api('GET', draft.pastedTextAttachment.downloadUrl)).rawBody.toString(), paste);
  assert.equal(f.turns.length, 0);
  await until(() => browser.captures.size === 0 && !recover().cleanup, 'retired captured draft');
}));

test('New Chat draft initialization cannot overwrite concurrent typing, including attachment-only handoff', t => withFixture(t, async f => {
  const j = await import('../../apps/web/src/components/chatCreationAttempts.ts');
  const {chatCreationFiles} = await import('../../apps/web/src/components/chatCreationFiles.ts');
  useCreationClient(t, f);
  const ownerId = randomUUID(), fileKey = randomUUID();
  await chatCreationFiles('write', fileKey, [new File(['Just a file'], 'draft.txt', {type:'text/plain'})]);
  const original = {
    key:randomUUID(), input:{label:'Competing draft',defaultEngine:'codex'},
    draft:{text:'',ownerId,files:{key:fileKey,count:1}},
  };
  j.ensureCreationAttemptPersisted(original);
  const chat = await j.submitCreationAttempt(original);
  const attempt = j.withChatCreationReceipt(original, chat);
  j.saveCreationAttempts([attempt]);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.method === 'PUT' && url.endsWith('/draft')) {
      assert.equal(new Headers(init.headers).get('if-none-match'), '*');
      f.ok(await f.api('PUT', url, {ownerId, expectedRevision:0, text:'Newer typing', attachmentIds:[], clientId:'another-tab'}));
    }
    return realFetch(url, init);
  };
  await assert.rejects(j.moveCreationDraft(attempt, chat), /already has a draft/);
  const saved = f.ok(await f.api('GET', `/api/conversations/${chat.id}/draft?ownerId=${ownerId}`));
  assert.equal(saved.text, 'Newer typing');
  assert.equal(saved.revision, 1);
  assert.equal(j.readDurableChatAttempts()[0].draft.files.ids.length, 1);
  assert.equal(f.turns.length, 0);
}));

test('New Chat puts exactly 10,000 Unicode code points inline and stores larger unsplit text once', t => withFixture(t, async f => {
  const j = await import('../../apps/web/src/components/chatCreationAttempts.ts');
  const {chatCreationFiles} = await import('../../apps/web/src/components/chatCreationFiles.ts');
  const browser = useCreationClient(t, f);
  const boundary = '🦊'.repeat(10_000);
  const long = boundary + '🦊';
  for (const [inline, paste, input] of [
    [boundary, "", {text: boundary}],
    ["", long, {text: long}],
    ["Typed caption", long, {text: 'Typed caption\n\n' + long, rawText: 'Typed caption', pastedText: long}],
    ["", long, {text: long, document: "🦊".repeat(2 * 1024 * 1024)}],
  ]) {
    const ownerId = randomUUID();
    const {text, rawText, pastedText, document} = input;
    const fileKey = randomUUID();
    if (document) await chatCreationFiles('write', fileKey, [new File([document], "Pasted Text.txt", {type:"text/plain"})]);
    const attempt = await j.prepareCreationAttempt({
      key:randomUUID(), input:{label:'Unicode boundary',defaultEngine:'codex'}, draft:{
        text, rawText, ownerId,
        ...(document ? {files:{key:fileKey,count:1,pastedTextIndex:0}} : {}),
      },
    }, pastedText);
    assert.equal(j.ensureCreationAttemptPersisted(attempt), true);
    const chat = await j.submitCreationAttempt(attempt);
    const complete = j.withChatCreationReceipt(attempt, chat);
    j.saveCreationAttempts(j.readDurableChatAttempts().map(row => row.key === attempt.key ? complete : row));
    await j.moveCreationDraft(complete, chat);
    const draft = f.ok(await f.api('GET', `/api/conversations/${chat.id}/draft?ownerId=${ownerId}`));
    const attached = draft.pastedTextAttachment
      ? (await f.api('GET', draft.pastedTextAttachment.downloadUrl)).rawBody.toString()
      : '';
    assert.equal(draft.text, inline);
    assert.equal(attached, paste);
    if (document) {
      assert.equal(draft.attachmentIds.length, 1);
      const body = (await f.api('GET', draft.attachments[0].downloadUrl)).rawBody;
      assert.equal(body.length, 8 * 1024 * 1024);
      assert.equal(createHash('sha256').update(body).digest('hex'), createHash('sha256').update(document).digest('hex'));
    } else {
      assert.deepEqual(draft.attachmentIds, []);
    }
  }
  assert.equal(f.turns.length, 0);
  await until(() => browser.captures.size === 0, 'released oversized text capture');
}));

test('New Chat attachment-only Broadcast recovers expired staging under its original delivery identity', t => withFixture(t, async f => {
  const j = await import('../../apps/web/src/components/chatCreationAttempts.ts');
  const {chatCreationFiles} = await import('../../apps/web/src/components/chatCreationFiles.ts');
  const browser = useCreationClient(t, f);
  const fileKey = randomUUID();
  await chatCreationFiles('write', fileKey, [new File(['Attachment only'], 'the file.txt', {type:'text/plain'})]);
  const original = {
    key:randomUUID(), input:{label:'File Broadcast',defaultEngine:'codex'}, opening:{text:'#broadcast',title:'Unused'},
    draft:{ownerId:randomUUID(),files:{key:fileKey,count:1}},
  };
  j.ensureCreationAttemptPersisted(original);
  const chat = await j.submitCreationAttempt(original);
  j.saveCreationAttempts([j.withChatCreationReceipt(original, chat)]);
  const recover = () => j.readDurableChatAttempts()[0];
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init.method === 'POST' && url.endsWith('/messages')) throw new Error('Fixture interrupted before dispatch');
    return fixtureFetch(url, init);
  };
  browser.dropNext(req => req.url.endsWith('/attachments'));
  await assert.rejects(j.submitChatOpening(recover(), chat), /lost the acknowledgement/);
  await assert.rejects(j.submitChatOpening(recover(), chat), /interrupted before dispatch/);
  globalThis.fetch = fixtureFetch;
  const uploads = browser.requests.filter(entry => entry.url.endsWith('/attachments'));
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].response.body.id, uploads[1].response.body.id);
  const [first] = recover().draft.files.ids;
  assert.equal((await f.api('DELETE', `/api/conversations/${chat.id}/attachments/${first}`)).status, 204);
  await assert.rejects(j.submitChatOpening(recover(), chat), /asset not found/);
  browser.dropNext(req => req.url.endsWith('/messages'));
  await assert.rejects(j.submitChatOpening(recover(), chat), /lost the acknowledgement/);
  await j.submitChatOpening(recover(), chat);
  const deliveries = browser.requests.filter(entry => entry.url.endsWith('/messages')).map(entry => JSON.parse(entry.body));
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[0].idempotencyKey, deliveries[1].idempotencyKey);
  assert.notEqual(deliveries[0].attachments[0].id, deliveries[1].attachments[0].id);
  assert.deepEqual(deliveries[1], deliveries[2]);
  const messages = f.ok(await f.api('GET', '/api/conversations/' + chat.id)).messages.filter(message => message.attachments.length);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].attachments[0].name, 'the file.txt');
  const usage = f.ok(await f.api('GET', `/api/conversations/${chat.id}/attachments/usage`));
  assert.deepEqual(usage.unsent, []);
  assert.equal(f.turns.length, 0);
  await until(() => browser.captures.size === 0 && !recover().cleanup, 'released Broadcast capture');
}));
