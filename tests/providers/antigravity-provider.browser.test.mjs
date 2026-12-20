import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore, BranchStore, CoordinationV3Store, WorkspaceStore } from '@ponderosa/agents';
import { defaultEngineRegistrations } from '@ponderosa/engines';
import { createServer } from '../../apps/server/dist/app.js';
import { fixture, until } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const webDist = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));

async function browserPage(t) {
  const browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7_500);
  return page;
}

test('New Chat, Agent presets and Assistant use discovered Antigravity models', { timeout: 60_000 }, async t => {
  const models = [
    { id: 'catalog-first', label: 'Catalog First', kind: 'alias', source: 'provider-probe', isDefault: true },
    { id: 'catalog-second', label: 'Catalog Second', kind: 'alias', source: 'provider-probe' },
  ];
  const f = await fixture({
    webDist,
    diagnosticProvider: true,
    nativeAdapterForEngine: async () => ({
      id: 'antigravity', displayName: 'Antigravity', trustedSystemPromptChannel: 'system',
      modelSpecificEfforts: true, listModels: () => [], listEfforts: () => [],
      discoverModelCatalog: async cwd => ({
        models: cwd === process.cwd() ? models : models.map(model => model.id === 'catalog-first'
          ? { ...model, label: 'Project Catalog First' } : model),
        cliVersion: 'fixture', configurationKey: 'fixture',
      }),
      async *seed() { yield { type: 'turn_done', terminalStatus: 'completed' }; },
      async *continue() { throw new Error('Unexpected continuation'); },
    }),
  });
  t.after(() => f.dispose());
  const origin = await f.listen();
  const antigravity = f.ok(await f.api('GET', '/api/engines')).find(engine => engine.id === 'antigravity');
  assert.deepEqual(antigravity.models.map(model => model.id), models.map(model => model.id));
  const page = await browserPage(t);
  const newChat = () => origin + '/create/chat?surface=workspace&attempt=' + randomUUID();
  const runtime = page.getByRole('button', { name: /choose engine, model, reasoning, and speed/i });
  await page.goto(newChat());
  await runtime.click();
  await page.getByRole('button', { name: /^Engine:/ }).click();
  await page.getByRole('menuitem', { name: 'Antigravity', exact: true }).click();
  await page.getByRole('button', { name: /^Model:/ }).click();
  const catalog = page.getByRole('menu', { name: 'Model Options' });
  assert.deepEqual(await catalog.getByRole('menuitem').allTextContents(), ['Catalog First', 'Catalog Second']);
  await catalog.getByRole('menuitem', { name: 'Catalog Second' }).click();
  await page.keyboard.press('Escape');
  const [request] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === '/api/chats' && request.method() === 'POST'),
    page.getByRole('tab', { name: 'Files & Results' }).click(),
  ]);
  assert.equal(request.postDataJSON().defaultEngine, 'antigravity');
  assert.equal(request.postDataJSON().defaultModel, 'catalog-second');
  assert.equal(request.postDataJSON().defaultEffort, undefined);
  await page.waitForURL(/\/projects\/[^/]+\/chats\/[^/]+/);
  const [, , projectId, , chatId] = new URL(page.url()).pathname.split('/');
  const preset = f.ok(await f.api('POST', `/api/projects/${projectId}/agent-presets`, {
    name: 'Antigravity preset', description: 'Synthetic provider fixture', guidance: 'Keep this fixture isolated.',
    engine: 'antigravity', model: 'catalog-first', enabled: true,
  }, { 'idempotency-key': randomUUID() }));
  await page.getByRole('tab', { name: 'Chat', exact: true }).click();
  assert.match(await runtime.getAttribute('aria-label'), /Catalog Second/);
  const [capabilityRead] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/engine-capabilities') && url.searchParams.get('refresh') === 'true';
    }),
    page.getByRole('button', { name: 'Add Attachment Or Capability' }).click(),
  ]);
  const scope = new URL(capabilityRead.url()).searchParams;
  assert.equal(scope.get('engineId'), 'antigravity');
  assert.equal(scope.get('model'), 'catalog-second');
  assert.deepEqual((await capabilityRead.json())[0].composerCapabilities, []);
  await page.keyboard.press('Escape');

  const chatUrl = page.url();
  const scopedCatalog = `**/api/projects/${projectId}/engine-models/antigravity*`;
  await page.route(scopedCatalog, async route => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: {
      ...body, models: body.models.filter(model => model.id !== 'catalog-second'),
    } });
  });
  await page.goto(chatUrl);
  const draft = page.getByRole('textbox', { name: 'Message', exact: true });
  await draft.fill('Keep this draft until a model is available');
  const blockedRuntime = page.getByRole('button', { name: /catalog-second \(unavailable\).*choose engine, model, reasoning, and speed/i });
  await blockedRuntime.waitFor();
  const send = page.getByRole('button', { name: 'Send Message', exact: true });
  assert.equal(await send.isDisabled(), true);
  assert.equal(f.ok(await f.api('GET', `/api/conversations/${chatId}`)).conversation.defaultModel, 'catalog-second');
  await blockedRuntime.click();
  await page.getByRole('button', { name: /^Model:/ }).click();
  assert.equal(await page.getByRole('menuitem', { name: /catalog-second \(unavailable\)/i }).isDisabled(), true);
  const [savedModel] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `/api/conversations/${chatId}`
      && response.request().method() === 'PATCH'),
    page.getByRole('menuitem', { name: 'Project Catalog First', exact: true }).click(),
  ]);
  assert.equal(savedModel.ok(), true);
  assert.equal(savedModel.request().postDataJSON().defaultModel, 'catalog-first');
  await page.keyboard.press('Escape');
  await send.locator('xpath=self::*[not(@disabled)]').waitFor();
  assert.match(await draft.textContent(), /Keep this draft/);
  assert.equal(f.turns.length, 0);
  await page.unroute(scopedCatalog);
  await page.getByRole('tab', { name: 'Agents', exact: true }).click();
  await page.getByRole('button', { name: 'Add Agents', exact: true }).click();
  await page.getByRole('button', { name: 'Create New Agent' }).click();
  const agentForm = page.getByRole('dialog');
  await agentForm.getByRole('combobox', { name: /Preset/ }).click();
  await page.getByRole('option', { name: /Antigravity preset/ }).click();
  await agentForm.getByRole('textbox', { name: 'Name', exact: true }).fill('Synthetic preset Agent');
  const [created] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${projectId}/agents`
      && response.request().method() === 'POST'),
    agentForm.getByRole('button', { name: 'Create Agent', exact: true }).click(),
  ]);
  assert.equal(created.ok(), true);
  assert.equal(created.request().postDataJSON().presetId, preset.id);
  const agents = f.ok(await f.api('GET', `/api/conversations/${chatId}/members`));
  const member = agents.find(agent => agent.title === 'Synthetic preset Agent');
  assert.equal(member.activeEngine, 'antigravity');
  assert.equal(member.model, 'catalog-first');

  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${projectId}/engine-models/antigravity`),
    page.goto(`${origin}/create/agent?surface=workspace&project=${projectId}&chat=${chatId}&manager=${member.id}`),
  ]);
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Catalog Worker');
  const workerModel = page.getByRole('combobox', { name: 'Model', exact: true });
  await workerModel.click();
  await page.getByRole('option', { name: 'Project Catalog First', exact: true }).click();
  const [workerResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${projectId}/agents`
      && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Create Agent', exact: true }).click(),
  ]);
  assert.equal(workerResponse.ok(), true);
  const worker = await workerResponse.json();
  assert.equal(worker.activeEngine, 'antigravity');
  assert.equal(worker.model, 'catalog-first');
  assert.equal(worker.managerAgentId, member.id);
  assert.equal(worker.conversationId, chatId);

  await page.goto(origin + '/settings/providers');
  const provider = page.getByText('Antigravity', { exact: true }).locator('xpath=ancestor::div[contains(@class,"MuiPaper-root")][1]');
  const model = provider.getByRole('combobox', { name: 'Saved Model For New Agents' });
  await model.click();
  await page.getByRole('option', { name: 'Catalog Second' }).click();
  await model.getByText('Catalog Second').waitFor();
  assert.equal(await provider.getByRole('combobox', { name: 'Saved Reasoning For New Agents' }).count(), 0);

  const assistant = f.ok(await f.api('POST', '/api/branches/assistant', { initialize: true })).app;
  await page.goto(origin + '/assistant');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Provider' }).click();
  await page.getByRole('option', { name: 'Antigravity', exact: true }).click();
  await dialog.getByRole('region', { name: 'Model', exact: true }).getByRole('combobox').nth(1).click();
  await page.getByRole('option', { name: 'Catalog Second', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save Model', exact: true }).click();
  await dialog.getByRole('status').getByText('Model Saved').waitFor();
  const savedAssistant = f.ok(await f.api('GET', '/api/branches/assistant')).app;
  assert.equal(savedAssistant.agentId, assistant.agentId);
  assert.equal(savedAssistant.engine, 'antigravity');
  assert.equal(savedAssistant.model, 'catalog-second');

  const voiceOptions = page.getByRole('button', { name: 'Voice Options', exact: true });
  const call = page.getByRole('menuitem', { name: /^Voice (Call|Conversation)/ });
  await page.reload();
  await voiceOptions.click();
  assert.equal(await call.isDisabled(), true);

  await page.route('**/engines', async route => {
    const response = await route.fetch();
    const engines = await response.json();
    await route.fulfill({ response, json: engines.map(engine => engine.id === 'antigravity'
      ? { ...engine, installed: false, intakeReady: false, models: [], defaultModel: undefined }
      : engine) });
  });
  await page.goto(newChat());
  await runtime.click();
  await page.getByRole('button', { name: /^Engine:/ }).click();
  assert.equal(await page.getByRole('menuitem', { name: /Antigravity/ }).isDisabled(), true);
  assert.equal(await page.getByRole('menuitem', { name: 'Controlled diagnostic provider' }).isDisabled(), false);

  await page.goto(origin + '/assistant');
  await voiceOptions.click();
  assert.equal(await call.isDisabled(), true);
  await page.getByRole('menuitem', { name: /Dictation/ }).waitFor();
});

test('Antigravity plain-text intake follows the implicit Agent and preserves supported provider controls', {
  timeout: 60_000,
}, async t => {
  let store;
  const f = await fixture({
    webDist, diagnosticProvider: true, startDrained: true,
    storeFactory: dataDir => (store = new AgentStore(dataDir)),
    nativeAdapterForEngine: async () => ({
      id: 'antigravity', displayName: 'Antigravity', trustedSystemPromptChannel: 'system',
      listModels: () => [{ id: 'controlled-model', label: 'Controlled Model' }], listEfforts: () => [],
    }),
  });
  t.after(() => f.dispose());
  const origin = await f.listen();
  const engines = f.ok(await f.api('GET', '/api/engines'));
  assert.equal(engines.find(engine => engine.id === 'antigravity').intakeReady, true);
  const chat = f.ok(await f.api('POST', '/api/chats', { label: 'Mixed input fixture', defaultEngine: 'claude' },
    { 'idempotency-key': randomUUID() }));
  const addAgent = (title, engine) => f.api('POST', `/api/projects/${chat.projectId}/agents`, {
    title, engine, conversationId: chat.id, idempotencyKey: randomUUID(),
  }).then(f.ok);
  const agy = await addAgent('Plain Reader', 'antigravity');
  const claude = await addAgent('File Reader', 'claude');
  const page = await browserPage(t);
  const reply = {
    id: randomUUID(), authorAgentId: agy.id, role: 'assistant', conversationId: chat.id,
    text: 'Synthetic previous reply', createdAt: new Date().toISOString(),
  };
  await page.route(`**/api/conversations/${chat.id}?*`, async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const detail = await response.json();
    await route.fulfill({ response, json: { ...detail, messages: [reply, ...detail.messages] } });
  });
  const chatPath = `/projects/${chat.projectId}/chats/${chat.id}`;
  const agentPath = `/projects/${chat.projectId}/agents`;
  const editor = page.getByRole('textbox', { name: 'Message', exact: true });
  const add = page.getByRole('button', { name: 'Add Attachment Or Capability' });
  const files = page.getByRole('menuitem', { name: 'Files and folders' });
  const voice = page.getByRole('button', { name: 'Voice Options' });
  const call = page.getByRole('menuitem', { name: /^Voice (Call|Conversation)/ });
  const send = page.getByRole('button', { name: 'Send Message', exact: true });
  const assertAttachmentControl = async disabled => {
    await add.click();
    await files.waitFor();
    assert.equal(await files.isDisabled(), disabled);
    await page.keyboard.press('Escape');
  };
  const assertVoiceControls = async ({ callDisabled, recording }) => {
    await voice.click();
    await call.waitFor();
    assert.equal(await call.isDisabled(), callDisabled);
    await page.getByRole('menuitem', { name: 'Dictation' }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: 'Record Voice Message' }).count(), Number(recording));
    await page.keyboard.press('Escape');
  };
  await page.goto(origin + chatPath);
  await page.getByText('Synthetic previous reply', { exact: true }).waitFor();
  await editor.fill('Continue the previous reply');
  await assertAttachmentControl(true);
  await assertVoiceControls({ callDisabled: false, recording: false });

  // Keep a prepared file when switching from an eligible destination.
  await editor.fill(`#${claude.handle} Review this file`);
  await assertAttachmentControl(false);
  const staged = page.waitForResponse(response => response.url().includes('/draft-attachments') &&
    response.request().method() === 'POST');
  await page.locator('input[aria-label="Choose Files"]').setInputFiles({
    name: 'keep-this.txt', mimeType: 'text/plain', buffer: Buffer.from('Controlled attachment'),
  });
  assert.equal((await staged).ok(), true);
  const remove = page.getByRole('button', { name: 'Remove keep-this.txt' });
  await remove.waitFor();
  await editor.fill('Continue the previous reply');
  await page.getByRole('status').filter({ hasText: 'Antigravity accepts plain text only' }).waitFor();
  assert.equal(await send.isDisabled(), true);
  await remove.click();
  await editor.fill('a'.repeat(10_001));
  await page.getByRole('status').filter({ hasText: 'Antigravity accepts up to 10,000 characters' }).waitFor();
  assert.equal(await send.isDisabled(), true);
  await editor.fill('Continue the previous reply');
  assert.doesNotMatch(await editor.textContent(), new RegExp(`#${agy.handle}`));
  const [submitted] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().endsWith(`/api/conversations/${chat.id}/direct-messages`)),
    send.click(),
  ]);
  assert.equal(submitted.ok(), true);
  assert.deepEqual(submitted.request().postDataJSON().recipients, [{ agentId: agy.id, attachmentIds: [] }]);

  await page.goto(`${origin}${agentPath}/${agy.id}?view=chat`);
  await assertAttachmentControl(true);
  await assertVoiceControls({ callDisabled: true, recording: false });
  await editor.fill('a'.repeat(10_001));
  await page.getByRole('status').filter({ hasText: 'Antigravity accepts up to 10,000 characters' }).waitFor();
  assert.equal(await send.isDisabled(), true);

  // A captured message from before the restriction still crosses the submit
  // controller on Retry, even though the live composer's Send is disabled.
  const id = randomUUID();
  const key = 'ponderosa.submission.v1.' + id;
  let directPosts = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith(`/api/agents/${agy.id}/messages`)) directPosts++;
  });
  await page.evaluate(({ id, key, agentId, projectId }) => {
    const scope = 'agent:' + agentId;
    const text = 'a'.repeat(10_001);
    localStorage.setItem(key, JSON.stringify({
      version: 1, scope, storageKey: 'ponderosa.chat.v1.draft.agent.' + agentId,
      ownerId: localStorage.getItem('ponderosa.draft.owner.v1'),
      clientId: id, projectId, createdAt: Date.now(), action: 'send', status: 'failed',
      text, editorText: text, attachmentNames: [], mentionedAgents: [], newAgentRequested: false,
      pending: {
        idempotencyKey: id, fingerprint: '0'.repeat(64), captureRevision: 0, text, editorText: text,
        request: { recipientAgentIds: [agentId], runtime: { engine: 'antigravity', activeRunDelivery: 'steer' } },
      },
    }));
    window.dispatchEvent(new CustomEvent('ponderosa-submission-retry', { detail: id }));
  }, { id, key, agentId: agy.id, projectId: chat.projectId });
  await page.waitForFunction(key => {
    const item = JSON.parse(localStorage.getItem(key));
    return item?.status === 'failed' && item.error?.includes('Antigravity accepts up to 10,000 characters');
  }, key);
  assert.equal(directPosts, 0);

  await page.goto(`${origin}${agentPath}/${claude.id}?view=chat`);
  await assertAttachmentControl(false);
  await assertVoiceControls({ callDisabled: false, recording: true });
  const upload = async agentId => f.ok(await f.api('POST', `/api/agents/${agentId}/attachments`,
    Buffer.from('Controlled attachment'), {
      'content-type': 'application/octet-stream', 'x-ponderosa-filename': 'retained.txt',
      'x-ponderosa-media-type': 'text/plain',
    }));
  const retryAttachment = async (agentId, assetId, action) => {
    const captureId = randomUUID();
    const captureKey = 'ponderosa.submission.v1.' + captureId;
    await page.evaluate(({ captureId, captureKey, agentId, projectId, assetId, action }) => {
      const text = 'Attachment captured while Claude was eligible';
      localStorage.setItem(captureKey, JSON.stringify({
        version: 1, scope: 'agent:' + agentId, storageKey: 'ponderosa.chat.v1.draft.agent.' + agentId,
        ownerId: localStorage.getItem('ponderosa.draft.owner.v1'),
        clientId: captureId, projectId, createdAt: Date.now(), action, status: 'failed',
        text, editorText: text, attachmentNames: ['retained.txt'], mentionedAgents: [], newAgentRequested: false,
        pending: {
          idempotencyKey: captureId, fingerprint: '0'.repeat(64), captureRevision: 0, text, editorText: text,
          uploads: [{ scope: 'direct-agent', recipients: [{ agentId, attachmentIds: [assetId] }] }],
          request: { recipientAgentIds: [agentId], runtime: { engine: 'claude', model: 'fixture', activeRunDelivery: action === 'send' ? 'steer' : 'queue' } },
        },
      }));
      window.dispatchEvent(new CustomEvent('ponderosa-submission-retry', { detail: captureId }));
    }, { captureId, captureKey, agentId, projectId: chat.projectId, assetId, action });
    return captureKey;
  };
  const agyAsset = await upload(agy.id);
  const claudeAsset = await upload(claude.id);
  await page.goto(`${origin}${agentPath}/${agy.id}?view=chat`);
  await assertAttachmentControl(true);
  await page.evaluate(key => localStorage.removeItem(key), key);
  const [override] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().endsWith(`/api/agents/${agy.id}/messages`)),
    retryAttachment(agy.id, agyAsset.id, 'send'),
  ]);
  assert.equal(override.ok(), true, await override.text());
  assert.equal(override.request().postDataJSON().engine, 'claude');
  assert.equal(override.request().postDataJSON().model, 'fixture');
  assert.deepEqual(override.request().postDataJSON().attachmentIds, [agyAsset.id]);
  const now = new Date().toISOString();
  store.sqlite.prepare(`INSERT INTO runs (id, agent_id, title, status, reason, engine, started_at, updated_at)
    VALUES (?, ?, 'Controlled active Run', 'running', 'active_run', 'antigravity', ?, ?)`)
    .run(randomUUID(), claude.id, now, now);
  // A late update to an older completed Run must not become the intake pin.
  store.sqlite.prepare(`INSERT INTO runs (id, agent_id, title, status, reason, engine, started_at, updated_at)
    VALUES (?, ?, 'Prior Run', 'completed', 'turn_completed', 'claude', ?, ?)`)
    .run(randomUUID(), claude.id, new Date(Date.parse(now) - 1000).toISOString(),
      new Date(Date.parse(now) + 1000).toISOString());

  const authoredCount = () => store.sqlite.prepare('SELECT count(*) AS n FROM runtime_communications').get().n;
  const before = authoredCount();
  const direct = `/api/agents/${claude.id}/messages`;
  const chatDirect = `/api/conversations/${chat.id}/direct-messages`;
  for (const [path, body] of [
    [direct, { text: 'Pinned unsupported file', attachmentIds: [claudeAsset.id] }],
    [direct, { text: 'Pinned queued file', attachmentIds: [claudeAsset.id], activeRunDelivery: 'queue' }],
    [direct, { text: 'a'.repeat(10_001) }],
    [chatDirect, { text: 'Pinned voice reply', recipients: [{ agentId: claude.id }], voiceReply: true }],
    [chatDirect, { text: 'Pinned file', recipients: [{ agentId: claude.id, attachmentIds: [claudeAsset.id] }] }],
    [`/api/conversations/${chat.id}/messages`, {
      text: `#${claude.handle} ${'a'.repeat(10_001)}`,
      recipientAgentMentions: [{ projectId: chat.projectId, agentId: claude.id, handle: claude.handle,
        currentHandle: claude.handle, currentTitle: claude.title }],
    }],
  ]) {
    const response = await f.api('POST', path, { ...body, engine: 'claude', idempotencyKey: randomUUID() });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'antigravity_plain_text_required');
  }
  for (const extra of [{ document: { title: 'Document' } }, { artifactIds: ['synthetic-asset'] }]) {
    const response = await f.api('POST', direct, { text: 'Unsupported envelope', ...extra });
    assert.equal(response.status, 400);
  }
  assert.equal(authoredCount(), before, 'Unsupported stale-client input never enters canonical intake.');

  // Load the projected running provider while keeping the saved Claude setting.
  await page.goto(`${origin}${agentPath}/${claude.id}?view=chat`);
  await assertAttachmentControl(true);
  await assertVoiceControls({ callDisabled: true, recording: false });
  let attemptedWrites = 0;
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST' && [direct, `/api/agents/${claude.id}/attachments`].includes(pathname)) attemptedWrites++;
  });
  for (const action of ['send', 'queue']) {
    const captureKey = await retryAttachment(claude.id, claudeAsset.id, action);
    await page.waitForFunction(key => {
      const item = JSON.parse(localStorage.getItem(key));
      return item?.status === 'failed' && item.error?.includes('Antigravity accepts plain text only');
    }, captureKey);
    await page.evaluate(key => localStorage.removeItem(key), captureKey);
  }
  assert.equal(attemptedWrites, 0, 'Queued and immediate retries must stop before upload or message POST.');
  assert.equal(authoredCount(), before);

});

test('Branch templates use host inventory and disable an unavailable runtime', { timeout: 60_000 }, async t => {
  const f = await fixture({
    webDist,
    nativeAdapterForEngine: async () => ({
      id: 'antigravity', displayName: 'Antigravity', modelSpecificEfforts: true, trustedSystemPromptChannel: 'system',
      listModels: () => [], listEfforts: () => [],
      discoverModelCatalog: async cwd => ({
        models: [{ id: 'catalog-model', label: cwd === process.cwd() ? 'Host Model' : 'Branch Project Model',
          kind: 'alias', source: 'provider-probe', isDefault: true, efforts: [] }],
        cliVersion: 'fixture', configurationKey: 'fixture',
      }),
    }),
  });
  t.after(() => f.dispose());
  const origin = await f.listen();
  assert.equal(f.ok(await f.api('GET', '/api/engines'))[0].defaultModel, 'catalog-model');
  const branch = f.ok(await f.api('POST', '/api/branches', { name: 'Scoped model fixture', idempotencyKey: randomUUID() }));
  const definition = {
    schema: 'ponderosa.branch.v1', name: branch.name, trigger: { kind: 'manual' }, entry: 'work',
    steps: [{ id: 'work', kind: 'agent', label: 'Model fixture step', instructions: 'Review the synthetic input.',
      target: { kind: 'ephemeral_agent', templateRef: 'temp' } }], controls: [], edges: [],
    policy: { maxConcurrentExecutions: 1, failure: { action: 'stop' } },
    templates: { temp: { schema: 'ponderosa.agent-package.v1', mode: 'template', kind: 'agent', exportedAt: new Date().toISOString(),
      sourceLabel: 'Fixture', rootRef: 'root', agents: [{ ref: 'root', title: 'Fixture Agent', engine: 'default', model: 'catalog-model',
        managementPermissions: { allowAutomaticDescendantDeletion: false, allowAutomaticDescendantReorganization: false } }] } },
  };
  f.ok(await f.api('POST', '/api/branches/deploy', {
    branchId: branch.id, chatId: '', expectedVersionId: '', idempotencyKey: randomUUID(), definition,
    bindings: { agents: {}, directories: {}, engines: { default: 'antigravity' } },
  }));
  const page = await browserPage(t);
  const openSettings = async () => {
    await page.goto(`${origin}/branches?branch=${branch.id}&tab=workflow`);
    await page.getByText('Model fixture step', { exact: true }).click();
    await page.getByRole('button', { name: 'AI Settings' }).click();
  };
  await openSettings();
  const model = page.locator('[data-branch-field="model"]').getByRole('combobox');
  await model.waitFor();
  assert.match(await model.textContent(), /Host Model/);
  assert.equal(await model.isEnabled(), true);
  assert.equal(await page.locator('[data-branch-field="effort"]').count(), 0);
  f.ok(await f.api('PATCH', '/api/engines/antigravity', { enabled: false }));
  await openSettings();
  assert.equal(await model.getAttribute('aria-disabled'), 'true');
  assert.equal(f.turns.length, 0);
});

test('Chat-ready Antigravity cannot dispatch persistent or temporary workflow steps', { timeout: 60_000 }, async t => {
  let store, providerOpens = 0;
  const f = await fixture({
    webDist,
    diagnosticProvider: true,
    storeFactory: dir => (store = new AgentStore(dir)),
    nativeAdapterForEngine: async () => ({
      id: 'antigravity', displayName: 'Antigravity', trustedSystemPromptChannel: 'system',
      canonicalFreshChatProfile: 'fixture-profile',
      listModels: () => [{ id: 'fixture', label: 'Fixture', isDefault: true }], listEfforts: () => [],
      async openSession() { providerOpens++; throw new Error('A workflow must not open a Chat-only provider'); },
    }),
  });
  t.after(() => f.dispose());
  const origin = await f.listen();
  const engines = await until(async () => {
    const result = f.ok(await f.api('GET', '/api/engines'));
    return result.every(engine => engine.intakeReady) && result;
  }, 'both providers ready');
  assert.equal(engines.find(engine => engine.id === 'antigravity').workflowDispatchBlocked, true);
  assert.equal(engines.find(engine => engine.id === 'claude').workflowDispatchBlocked, undefined);
  const page = await browserPage(t);
  const branch = f.ok(await f.api('POST', '/api/branches', { name: 'Provider eligibility', idempotencyKey: randomUUID() }));
  const chat = f.ok(await f.api('POST', `/api/branches/${branch.id}/chats`,
    { label: 'Workflow target Chat', defaultEngine: 'claude' }, { 'idempotency-key': randomUUID() }));
  const agent = store.createAgent(chat.projectId, { title: 'Chat-only Agent', engine: 'antigravity', conversationId: chat.id });
  store.createAgent(chat.projectId, { title: 'Workflow-capable Agent', engine: 'claude', conversationId: chat.id });
  const existing = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
  const definition = {
    schema: 'ponderosa.branch.v1', name: branch.name, trigger: { kind: 'manual' }, entry: 'work',
    controls: [], edges: [], policy: { maxConcurrentExecutions: 1, failure: { action: 'stop' } },
  };
  let expectedVersionId = '';
  for (const target of [{ kind: 'persistent_agent', ref: 'worker' }, { kind: 'ephemeral_agent', templateRef: 'temp' }]) {
    const temporary = target.kind === 'ephemeral_agent';
    const input = {
      branchId: branch.id, chatId: '', expectedVersionId, idempotencyKey: randomUUID(),
      definition: {
        ...definition, steps: [{ id: 'work', kind: 'agent', label: 'Eligibility fixture step', instructions: 'Review the input.', target }],
        ...(temporary ? { templates: { temp: {
          schema: 'ponderosa.agent-package.v1', mode: 'template', kind: 'agent', exportedAt: new Date().toISOString(),
          sourceLabel: 'Fixture', rootRef: 'root', agents: [{ ref: 'root', title: 'Fixture Agent', engine: 'default',
            managementPermissions: { allowAutomaticDescendantDeletion: false, allowAutomaticDescendantReorganization: false } }],
        } } } : {}),
      },
      bindings: { agents: temporary ? {} : { worker: agent.id }, directories: {},
        ...(temporary ? { engines: { default: 'antigravity' } } : {}) },
    };
    for (const action of ['preview', 'deploy']) {
      const refused = await f.api('POST', '/api/branches/' + action, input);
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, /Chat only/);
      assert.equal(refused.body.issues[0].field, temporary ? 'engine' : 'target');
    }
    // Seed an older saved definition through the storage boundary, then exercise normal Run admission.
    expectedVersionId = existing.deploy(input).versionId;
    await page.goto(`${origin}/branches?branch=${branch.id}&tab=workflow`);
    await page.getByText('Eligibility fixture step', { exact: true }).click();
    if (temporary) {
      const engine = page.locator('[data-branch-field="engine"]').getByRole('combobox');
      await engine.click();
      assert.equal(await page.getByRole('option', { name: 'Antigravity — Chat only', exact: true }).isDisabled(), true);
      assert.equal(await page.getByRole('option', { name: 'Controlled diagnostic provider', exact: true }).isEnabled(), true);
    } else {
      await page.getByRole('combobox', { name: /^Agent(?: \*|$)/ }).click();
      assert.equal(await page.getByRole('option', { name: /Chat-only Agent — Chat only/ }).isDisabled(), true);
      assert.equal(await page.getByRole('option', { name: /Workflow-capable Agent/ }).isEnabled(), true);
    }
    const run = f.ok(await f.api('POST', `/api/branches/${branch.id}/executions`, { input: 'Synthetic input', occurrenceKey: randomUUID() }));
    const result = await until(async () => {
      const detail = f.ok(await f.api('GET', `/api/branch-executions/${run.id}/full-detail`));
      return detail.execution.state === 'failed' && detail;
    }, `refused ${target.kind}`);
    assert.match(result.steps[0].result.output, /Chat only/);
    assert.deepEqual(result.resources, []);
    assert.equal(result.attempts[0].requestId, undefined);
  }
  assert.equal(providerOpens, 0);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs').get().n, 0);
});

test('managed-runtime blocker permits a sign-in diagnostic and the saved provider can be turned off', {
  skip: process.platform === 'win32',
  timeout: 60_000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-blocked-provider-browser-'));
  const dataDir = path.join(root, 'data');
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const trace = path.join(root, 'acp.jsonl');
  const bin = fileURLToPath(new URL('../../packages/engines/test/inert-agy.mjs', import.meta.url));
  const registration = defaultEngineRegistrations({
    HOME: root, PATH: process.env.PATH, PONDEROSA_ANTIGRAVITY_BIN: bin,
    ACP_TEST_MODE: 'auth-ok', ACP_TEST_LOG: trace,
  }).find(engine => engine.adapter.id === 'antigravity');
  const workspace = new WorkspaceStore(dataDir);
  try {
    workspace.updatePreferences({ providerAvailability: { antigravity: true } });
  } finally { workspace.close(); }
  app = createServer({
    dataDir, webDist, logger: false, engines: [registration],
    resourceAdmissionObservation: { sample: async () => ({ availableBytes: 8 * 1024 ** 3, memoryFullPercent: 0, ioFullPercent: 0, source: 'linux_host' }) },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const page = await browserPage(t);
  await page.goto(origin + '/settings/providers');
  const provider = page.getByText('Antigravity', { exact: true }).locator('xpath=ancestor::div[contains(@class,"MuiPaper-root")][1]');
  const toggle = provider.getByRole('checkbox');
  const recheck = provider.getByRole('button', { name: 'Recheck Sign-In' });
  await provider.getByText(registration.managedRuntimeUnavailableReason, { exact: true }).waitFor();
  await recheck.waitFor();
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await toggle.isEnabled(), true);
  await assert.rejects(readFile(trace), { code: 'ENOENT' });
  await recheck.click();
  const detail = provider.getByText('Native sign-in and authenticated ACP setup were verified.', { exact: true });
  await detail.waitFor();
  await provider.getByText(registration.managedRuntimeUnavailableReason, { exact: true }).waitFor();
  const observed = await readFile(trace, 'utf8');
  assert.deepEqual(observed.trim().split('\n').map(line => JSON.parse(line).method),
    ['login --status', 'initialize', 'session/new', 'session/close']);
  const [disabled] = await Promise.all([
    page.waitForResponse(response => response.url() === origin + '/api/engines/antigravity' && response.request().method() === 'PATCH'),
    toggle.click(),
  ]);
  assert.equal(disabled.ok(), true);
  assert.deepEqual((await disabled.json()).managedRuntimeSettings, { operatorEnabled: false, canRecheckSignIn: false });
  await recheck.waitFor({ state: 'detached' });
  await detail.waitFor({ state: 'detached' });
  await page.reload();
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await recheck.count(), 0);
  const refused = await app.inject({ method: 'POST', url: '/api/engines/antigravity/recheck' });
  assert.equal(refused.json().intakeReady, false);
  assert.equal(await readFile(trace, 'utf8'), observed);
});

test('an unlocked Chat call falls back to the ready provider while Agent Detail keeps its exact target', {
  timeout: 60_000,
}, async t => {
  const f = await fixture({ webDist, diagnosticProvider: true });
  t.after(() => f.dispose());
  const chat = await f.createChat('Mixed provider call');
  const preferred = await f.createIdleAgent(chat, 'Preferred Codex');
  const ready = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, {
    title: 'Ready Claude', engine: 'claude', conversationId: chat.id, idempotencyKey: randomUUID(),
  }));
  f.ok(await f.api('PATCH', '/api/engines/codex', { enabled: false }));
  const origin = await f.listen();
  const page = await browserPage(t);
  await page.addInitScript(() => {
    window.SpeechRecognition = undefined;
    window.webkitSpeechRecognition = undefined;
  });
  const voiceOptions = page.getByRole('button', { name: 'Voice Options', exact: true });
  const call = page.getByRole('menuitem', { name: /^Voice (Call|Conversation)/ });
  await page.goto(`${origin}/projects/${chat.projectId}/chats/${chat.id}`);
  await Promise.all([
    page.waitForRequest(request => new URL(request.url()).searchParams.get('agentId') === preferred.id &&
      new URL(request.url()).pathname.endsWith('/engine-capabilities')),
    page.getByRole('textbox', { name: 'Message', exact: true }).fill(`#${preferred.handle} Keep this draft`),
  ]);
  await voiceOptions.click();
  assert.equal(await call.isEnabled(), true);
  await call.click();
  await page.getByRole('dialog', { name: ready.title }).waitFor();
  await page.goto(`${origin}/projects/${chat.projectId}/agents/${preferred.id}`);
  await voiceOptions.click();
  assert.equal(await call.isDisabled(), true);
  assert.equal(f.turns.length, 0);
});
