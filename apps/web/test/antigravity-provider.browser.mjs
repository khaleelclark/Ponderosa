import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const { chromium } = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

test('New Chat, Agent presets and Assistant use discovered Antigravity models', { timeout: 60_000 }, async t => {
  const models = [
    { id: 'catalog-first', label: 'Catalog First', kind: 'alias', source: 'provider-probe', isDefault: true },
    { id: 'catalog-second', label: 'Catalog Second', kind: 'alias', source: 'provider-probe' },
  ];
  const { fixture } = await import('../../../tests/shared/fixture.mjs');
  const f = await fixture({
    webDist: fileURLToPath(new URL('../dist/', import.meta.url)),
    diagnosticProvider: true,
    nativeAdapterForEngine: async () => ({
      id: 'antigravity', displayName: 'Antigravity', trustedSystemPromptChannel: 'system',
      modelSpecificEfforts: true, listModels: () => [], listEfforts: () => [],
      discoverModelCatalog: async () => ({ models, cliVersion: 'fixture', configurationKey: 'fixture' }),
      async *seed() { yield { type: 'turn_done', terminalStatus: 'completed' }; },
      async *continue() { throw new Error('Unexpected continuation'); },
    }),
  });
  t.after(() => f.dispose());
  const origin = await f.listen();
  const antigravity = f.ok(await f.api('GET', '/api/engines')).find(engine => engine.id === 'antigravity');
  assert.deepEqual(antigravity.models.map(model => model.id), models.map(model => model.id));
  const browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7_500);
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
  assert.equal(await call.isEnabled(), true);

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
