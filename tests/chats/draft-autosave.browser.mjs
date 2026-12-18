// Run against built web and server with --import ./tests/shared/workspace-resolution.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fixture, until } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const webDist = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
const f = await fixture({ webDist });
let browser;
try {
  const origin = await f.listen();
  const chat = await f.createChat('Autosave fixture');
  const agent = await f.createIdleAgent(chat, 'Receiver');
  const other = await f.createChat('Other Chat');
  const path = item => `/projects/${item.projectId}/chats/${item.id}`;
  const draftPath = `/api/conversations/${chat.id}/draft`;
  const editor = page => page.getByRole('textbox', { name: 'Message', exact: true });
  const expectDraft = (page, value) => until(async () => (await editor(page).textContent()) === value, `editor contains "${value}"`);
  const go = async (page, item = chat) => {
    await page.goto(origin + path(item));
    await editor(page).waitFor();
    await page.locator('.ponderosa-composer:not([aria-busy=true])').waitFor();
  };
  browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome', headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  context.setDefaultTimeout(12_000);
  const page = await context.newPage();
  await go(page);
  const ownerId = await page.evaluate(() => localStorage.getItem('ponderosa.draft.owner.v1'));
  assert.ok(ownerId);
  const read = () => f.api('GET', `${draftPath}?ownerId=${ownerId}`).then(f.ok);
  const conflicts = () => f.api('GET', `${draftPath}-conflicts?ownerId=${ownerId}`).then(f.ok).then(result => result.conflicts);
  const saved = value => until(async () => {
    const draft = await read();
    return draft.text === value ? draft : false;
  }, `saved "${value}"`);
  const fill = async (page, value) => {
    await page.bringToFront();
    if (await editor(page).textContent()) {
      await editor(page).click();
      await editor(page).press('Control+a');
      await editor(page).press('Backspace');
      await expectDraft(page, '');
    }
    await editor(page).fill(value);
    await expectDraft(page, value);
  };
  const target = `#${agent.handle}`;
  await fill(page, `${target} original draft`);
  await page.getByLabel('Choose Files', { exact: true }).setInputFiles({
    name: 'synthetic-draft.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture bytes'),
  });
  await until(async () => (await read()).attachmentIds.length === 1, 'attached draft autosave');
  const baseline = await saved(`${target} original draft`);
  assert.deepEqual(baseline.mentionBindings.map(binding => binding.agentId), [agent.id]);
  await go(page);
  await expectDraft(page, baseline.text);
  await page.getByRole('button', { name: 'Remove synthetic-draft.txt', exact: true }).waitFor();

  const unavailable = url => url.pathname === new URL(baseline.attachments[0].downloadUrl, origin).pathname;
  await page.route(unavailable, route => route.fulfill({ status: 404 }));
  await go(page);
  await page.getByText('synthetic-draft.txt Needs Restoration', { exact: true }).click();
  await page.unroute(unavailable);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.getByRole('button', { name: 'Remove synthetic-draft.txt', exact: true }).waitFor();
  console.log('Ordinary save, reload and attachment recovery passed.');
  const second = await context.newPage();
  await go(second);
  await expectDraft(second, baseline.text);
  // Both editors started at the same revision. Keep their PUTs concurrent.
  const saves = [page, second].map(tab => tab.waitForResponse(response =>
    new URL(response.url()).pathname === draftPath && response.request().method() === 'PUT'));
  await fill(page, `${target} identical`);
  await fill(second, `${target} identical`);
  const replies = await Promise.all(saves);
  assert.deepEqual(replies.map(response => response.status()), [200, 200]);
  await saved(`${target} identical`);
  assert.deepEqual(await conflicts(), []);
  await go(page);
  await go(second);

  console.log('Two-tab identical save passed.');
  let release;
  let intercepted;
  const held = new Promise(resolve => { release = resolve; });
  let delayed = false;
  intercepted = () => { delayed = true; };
  await second.route(url => url.pathname === draftPath, async route => {
    const request = route.request();
    if (request.method() !== 'PUT' || !request.postDataJSON().text.endsWith('alternate first')) return route.continue();
    intercepted();
    await held;
    await route.continue();
  });
  await fill(second, `${target} alternate first`);
  await until(() => delayed, 'first alternate PUT intercepted');
  await fill(page, `${target} canonical`);
  await saved(`${target} canonical`);
  await fill(second, `${target} alternate latest`);
  release();
  await until(async () => (await conflicts()).some(item => item.displaced.text === `${target} alternate latest`), 'latest alternate retained');
  await expectDraft(second, `${target} canonical`);
  assert.equal(await second.getByText(/Your version is preserved|alternate latest/).count(), 0, 'No conflict banner or preview');
  await go(second);
  await second.getByRole('button', { name: 'Add Attachment Or Capability' }).click();
  await second.getByRole('menuitem', { name: 'Recover Alternate Draft' }).click();
  await expectDraft(second, `${target} alternate latest`);
  await saved(`${target} alternate latest`);
  await second.getByRole('button', { name: 'Remove synthetic-draft.txt', exact: true }).waitFor();
  assert.equal((await read()).mentionBindings[0].agentId, agent.id);

  await fill(second, `${target} saved across navigation`);
  await go(second, other);
  await go(second);
  await expectDraft(second, `${target} saved across navigation`);
  await saved(`${target} saved across navigation`);

  let releaseSend;
  const heldSend = new Promise(resolve => { releaseSend = resolve; });
  let sendCount = 0;
  const messagePath = `/api/conversations/${chat.id}/direct-messages`;
  await second.route(url => url.pathname === messagePath, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    sendCount++;
    await heldSend;
    await route.abort('connectionreset');
  });
  await second.getByRole('button', { name: 'Send Message', exact: true }).click();
  await until(() => sendCount === 1, 'outbound send intercepted');
  await fill(second, `${target} newer typing during send`);
  releaseSend();
  const newer = await saved(`${target} newer typing during send`);
  const captured = newer.pendingSubmissions.find(item => item.editorText === `${target} saved across navigation`);
  assert.deepEqual(captured.draftAttachmentIds, baseline.attachmentIds, 'The captured send still owns its original file');
  await second.getByText('Delivery Not Confirmed', { exact: true }).first().waitFor();
  await go(second, other);
  await go(second);
  await expectDraft(second, `${target} newer typing during send`);
  assert.equal(sendCount, 1);
  assert.equal((await read()).attachmentIds.length, 0, 'Sent files remain captured separately from newer editable work');
  console.log('Passed draft reload, staged files and bindings, two-tab convergence and recovery, delayed divergent saves, navigation, and newer typing during unconfirmed send.');
} finally {
  await browser?.close();
  await f.dispose();
}
