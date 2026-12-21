// Run with --import ./tests/shared/workspace-resolution.mjs against built web and server.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fixture, runtimeAttachmentPaths, until } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({
  webDist: fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)),
  modelCatalog: async () => ({
    models: ['fixture', 'alternative'].map(id => ({
      id, label: id === 'fixture' ? 'Fixture model' : 'Alternative model',
      kind: 'alias', source: 'provider-probe',
      efforts: [{ id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }],
      defaultEffort: 'medium',
    })),
    cliVersion: 'controlled', configurationKey: 'controlled',
  }),
});
let browser;
try {
  const origin = await f.listen();
  browser = await chromium.launch({
    executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
    headless: true,
  });
  const desktop = await browser.newPage({ viewport: { width: 1328, height: 900 }, serviceWorkers: 'block' });
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  const editor = page => page.getByRole('textbox', { name: 'Message', exact: true });
  const send = page => page.getByRole('button', { name: 'Send Message', exact: true });
  const paste = (page, value) => editor(page).evaluate((element, body) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', body);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, value);
  const attach = (page, name) => page.locator('.ponderosa-composer input[type=file]').first()
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('Ordinary fixture attachment') });
  const largePaste = `First line\n${'Long 🏕 document.\n'.repeat(1000)}Last line`;
  const openDraft = async page => {
    const url = origin + '/create/chat?surface=workspace&attempt=' + randomUUID();
    await page.goto(url);
    await editor(page).waitFor();
    return url;
  };
  const expectReady = page => page.waitForFunction(() =>
    document.querySelector('button[aria-label="Send Message"]')?.disabled === false);
  const viewPaste = async page => {
    await page.getByRole('button', { name: 'View Or Edit' }).click();
    return page.getByRole('dialog').getByRole('textbox');
  };
  const folder = path.join(f.root, 'draft-working-folder');
  await mkdir(folder);
  const folderButton = page => page.getByRole('button', { name: /^Choose working folder:/u });
  const runtimeButton = page => page.getByRole('button', { name: /Choose engine, model, reasoning, and speed/iu });
  const openingRequests = [];
  const creationRequests = [];
  let lastChatUrl;
  for (const page of [desktop, phone]) {
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/chats') creationRequests.push(request);
    });
    await page.route(url => /\/api\/projects\/[^/]+\/agents$/u.test(url.pathname), route => {
      if (route.request().method() === 'POST') openingRequests.push(route.request().postDataJSON());
      return route.continue();
    });
  }

  for (const [page, text, extracted, file] of [
    [phone, '', true, false],
    [desktop, '', false, true],
    [desktop, '', true, true],
    [desktop, 'Typed text with extracted paste', true, false],
    [phone, 'Typed text with both attachments', true, true],
  ]) {
    const attemptUrl = await openDraft(page);
    const openingCount = openingRequests.length;
    const creationCount = creationRequests.length;
    const turnCount = f.turns.length;
    if (text) await editor(page).fill(text);
    const customSettings = page === desktop && Boolean(text && extracted);
    if (customSettings) {
      await folderButton(page).click();
      await page.getByRole('button', { name: 'draft-working-folder', exact: true }).click();
      await page.getByRole('button', { name: 'Use this folder', exact: true }).click();
      await runtimeButton(page).click();
      await page.getByRole('button', { name: /^Model:/u }).click();
      await page.getByRole('menuitem', { name: /Alternative model/u }).click();
      await page.getByRole('slider', { name: 'Reasoning Effort' }).press('End');
      await page.keyboard.press('Escape');
    }
    if (extracted) {
      await editor(page).press('End');
      await paste(page, largePaste);
      const preview = await viewPaste(page);
      assert.equal(await preview.inputValue(), largePaste);
      await preview.fill(largePaste + '\nEdited before reload.');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
    }
    if (file) await attach(page, 'ordinary.txt');
    await expectReady(page);
    assert.equal(openingRequests.length, openingCount);
    assert.equal(creationRequests.length, creationCount);
    if (file && extracted) {
      // Navigate away and revisit the same attempt, exercising route-keyed recovery.
      await page.goto(origin);
      await page.goto(attemptUrl);
    } else await page.reload();
    await editor(page).waitFor();
    assert.equal((await editor(page).textContent()).trim(), text);
    if (customSettings) {
      assert.equal(await folderButton(page).getAttribute('title'), folder);
      await page.getByRole('button', { name: /Alternative model.+High.*Choose engine/iu }).waitFor();
    }
    if (file) await page.getByRole('button', { name: 'Remove ordinary.txt' }).waitFor();
    if (extracted) {
      assert.equal(await (await viewPaste(page)).inputValue(), largePaste + '\nEdited before reload.');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    await expectReady(page);
    if (page === phone) await send(page).tap();
    else await editor(page).press('Enter');
    await page.waitForURL(/\/projects\/[^/]+\/chats\/[^/]+/u);
    lastChatUrl = page.url();
    assert.equal(openingRequests.length, openingCount + 1);
    assert.equal(creationRequests.length, creationCount + 1);
    const sent = openingRequests.at(-1);
    assert.equal(sent.initialMessage ?? '', text);
    if (customSettings) {
      assert.equal(sent.model, 'alternative');
      assert.equal(sent.effort, 'high');
      assert.equal(f.ok(await f.api('GET', '/api/conversations/' + sent.conversationId)).conversation.workingDirectory, folder);
    }
    assert.equal(sent.draftAttachmentIds.length, Number(extracted) + Number(file));
    const turn = await until(() => f.turns.length > turnCount && f.turns[turnCount], 'one opening turn');
    const bytes = await Promise.all(runtimeAttachmentPaths(turn).map(path => readFile(path, 'utf8')));
    assert.deepEqual(bytes.sort(), [
      ...(file ? ['Ordinary fixture attachment'] : []),
      ...(extracted ? [largePaste + '\nEdited before reload.'] : []),
    ].sort());

    await page.goto(attemptUrl);
    await page.waitForURL(/\/projects\/[^/]+\/chats\/[^/]+/u);
    assert.equal(openingRequests.length, openingCount + 1, 'settled attempt only reopens its Chat');
  }

  await openDraft(desktop);
  await editor(desktop).fill('Editable text survives a failed byte save');
  await expectReady(desktop);
  await desktop.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (store, mode, ...rest) {
      if (this.name === 'ponderosa-new-chat-drafts' && mode === 'readwrite') {
        IDBDatabase.prototype.transaction = transaction;
        throw new DOMException('Fixture quota failure', 'QuotaExceededError');
      }
      return transaction.call(this, store, mode, ...rest);
    };
  });
  await paste(desktop, largePaste);
  await desktop.getByText(/The New Chat draft could not be saved/u).waitFor();
  assert.ok(await send(desktop).isDisabled());
  await desktop.getByRole('button', { name: 'Retry Saving Draft' }).click();
  await attach(desktop, 'ordinary.txt');
  await expectReady(desktop);
  await desktop.reload();
  await desktop.getByRole('button', { name: 'Remove ordinary.txt' }).click();
  await desktop.getByRole('button', { name: 'Remove Pasted Text' }).click();
  await expectReady(desktop);
  await desktop.reload();
  await editor(desktop).waitFor();
  assert.equal(await desktop.getByRole('button', { name: 'Remove ordinary.txt' }).count(), 0);
  assert.equal(await desktop.getByRole('button', { name: 'View Or Edit' }).count(), 0);
  await desktop.getByRole('button', { name: 'Discard Draft' }).click();
  await desktop.getByRole('dialog').getByRole('button', { name: 'Discard Draft' }).click();
  await desktop.getByRole('dialog').waitFor({ state: 'hidden' });
  await desktop.reload();
  await editor(desktop).waitFor();
  assert.equal((await editor(desktop).textContent()).trim(), '');
  assert.ok(await send(desktop).isDisabled());
  const editing = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const tabA = await editing.newPage();
    const tabB = await editing.newPage();
    const url = await openDraft(tabA);
    await editor(tabA).fill('Original draft');
    await expectReady(tabA);
    await tabB.goto(url);
    await editor(tabB).waitFor();
    assert.equal(await editor(tabB).textContent(), 'Original draft');
    await editor(tabA).fill('Newer text from tab A');
    await expectReady(tabA);
    await tabB.getByRole('button', { name: 'Discard Draft' }).click();
    await tabB.getByRole('dialog').getByRole('button', { name: 'Discard Draft' }).click();
    const reloadDraft = tabB.getByRole('button', { name: 'Reload Draft', exact: true });
    await reloadDraft.waitFor();
    assert.equal(await editor(tabB).textContent(), 'Original draft', 'A stale discard keeps the editor intact');
    await attach(tabB, 'tab-b.txt');
    assert.ok(await send(tabB).isDisabled(), 'The stale editor must reload before sending');
    await reloadDraft.click();
    await tabB.getByRole('button', { name: 'Remove tab-b.txt', exact: true }).waitFor();
    assert.equal(await editor(tabB).textContent(), 'Newer text from tab A');
    await expectReady(tabB);
  } finally {
    await editing.close();
  }

  // Tabs share local draft stores and retain independent creation journals.
  for (const loseReply of [false, true]) {
    const shared = await browser.newContext({ serviceWorkers: 'block' });
    const tabA = await shared.newPage();
    const tabB = await shared.newPage();
    tabA.setDefaultTimeout(10_000);
    tabB.setDefaultTimeout(10_000);
    const url = await openDraft(tabA);
    const openingText = 'Send only this opening';
    const newerText = loseReply ? openingText : 'Newer draft from the other tab';
    const newerPaste = largePaste + '\nNewer paste from tab B';
    await editor(tabA).fill(openingText);
    await editor(tabA).press('End');
    await paste(tabA, largePaste);
    await attach(tabA, 'original.txt');
    await expectReady(tabA);
    const turnCount = f.turns.length;
    const bodies = [];
    let accepted = false;
    const release = Promise.withResolvers();
    await tabA.route(url => /\/api\/projects\/[^/]+\/agents$/u.test(url.pathname), async route => {
      if (route.request().method() !== 'POST') return route.continue();
      bodies.push(route.request().postDataJSON());
      const response = await route.fetch();
      assert.ok(response.ok());
      if (bodies.length === 1) {
        accepted = true;
        await release.promise;
        if (loseReply) return route.abort('connectionreset');
      }
      return route.fulfill({ response });
    });
    try {
      await send(tabA).click();
      await until(() => accepted, "server acceptance with the reply held");
      await tabB.goto(url);
      if (loseReply) {
        await editor(tabB).fill('Edit before saving the final draft');
        await editor(tabB).fill(newerText);
      }
      const preview = await viewPaste(tabB);
      await preview.fill(newerPaste);
      await tabB.getByRole('button', { name: 'Save', exact: true }).click();
      await tabB.getByRole('button', { name: 'Remove original.txt' }).click();
      await attach(tabB, 'newer.txt');
      await folderButton(tabB).click();
      await tabB.getByRole('button', { name: 'draft-working-folder', exact: true }).click();
      await tabB.getByRole('button', { name: 'Use this folder', exact: true }).click();
      await expectReady(tabB);
      release.resolve();
      if (loseReply) {
        await tabA.getByText(/Retry the same opening message/u).waitFor();
        await tabA.reload();
      }
      await tabA.waitForURL(/\/projects\/[^/]+\/chats\/[^/]+/u);
      assert.equal(bodies.length, loseReply ? 2 : 1);
      if (loseReply) assert.deepEqual(bodies[1], bodies[0]);
      const turn = await until(() => f.turns.length > turnCount && f.turns[turnCount], 'one opening from tab A');
      assert.equal(f.turns.length, turnCount + 1);
      assert.equal(bodies[0].initialMessage, openingText);
      const bytes = await Promise.all(runtimeAttachmentPaths(turn).map(path => readFile(path, 'utf8')));
      assert.deepEqual(bytes.sort(), [largePaste, 'Ordinary fixture attachment'].sort());

      await tabB.reload();
      await tabB.getByRole('button', { name: 'Remove newer.txt' }).waitFor();
      assert.equal(await tabB.getByRole('button', { name: 'Remove original.txt' }).count(), 0);
      assert.equal((await editor(tabB).textContent()).trim(), loseReply ? newerText : openingText);
      assert.equal(await folderButton(tabB).getAttribute('title'), folder);
      assert.equal(await (await viewPaste(tabB)).inputValue(), newerPaste);
    } finally {
      release.resolve();
      await shared.close();
    }
  }

  // A reloaded, definitively rejected text-only attempt owns an immutable capture.
  const retiredUrl = await openDraft(desktop);
  const longTyped = '𐍈'.repeat(15_000);
  await editor(desktop).fill(longTyped);
  await expectReady(desktop);
  const creationEndpoint = url => url.pathname === '/api/chats';
  const attemptKey = new URL(retiredUrl).searchParams.get('attempt');
  const captureKey = page => page.evaluate(key => {
    const attempts = JSON.parse(sessionStorage.getItem('ponderosa.new-chat-attempts.v2') ?? '[]');
    return attempts.find(attempt => attempt.key === key)?.draft?.textCaptureKey;
  }, attemptKey);
  const readCapture = (page, capture) => page.evaluate(key => new Promise((resolve, reject) => {
    const request = indexedDB.open('ponderosa-chat-creation-files', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction('files').objectStore('files').get('text:' + key);
      read.onerror = () => { db.close(); reject(read.error); };
      read.onsuccess = () => { db.close(); resolve(read.result?.openingText); };
    };
  }), capture);
  await desktop.route(creationEndpoint, route => route.abort('connectionreset'));
  await send(desktop).click();
  await desktop.getByText(/Creation is unconfirmed/u).waitFor();
  const captured = await captureKey(desktop);
  assert.ok(captured);
  assert.equal(await readCapture(desktop, captured), longTyped);
  await desktop.unroute(creationEndpoint);
  await desktop.route(creationEndpoint, route => route.fulfill({ status: 400, json: { error: 'Fixture rejected the folder' } }));
  await desktop.reload();
  await desktop.getByText(/Fixture rejected the folder.+Correct the settings/u).waitFor();
  assert.equal(await captureKey(desktop), undefined);
  assert.equal(await readCapture(desktop, captured), undefined);
  assert.equal(await editor(desktop).textContent(), longTyped);
  await desktop.unroute(creationEndpoint);

  await desktop.goto(lastChatUrl);
  await editor(desktop).waitFor();
  await paste(desktop, largePaste);
  const existingOwnerId = await desktop.evaluate(() => localStorage.getItem('ponderosa.draft.owner.v1'));
  const existingChatId = new URL(lastChatUrl).pathname.split('/').at(-1);
  const existingDraft = await until(async () => {
    const value = f.ok(await f.api('GET', `/api/conversations/${existingChatId}/draft?ownerId=${existingOwnerId}`));
    return value.pastedTextAttachmentId && value;
  }, 'existing Chat uploaded pasted draft');
  assert.equal(existingDraft.attachmentIds.length, 0);
  await desktop.reload();
  assert.equal(await (await viewPaste(desktop)).inputValue(), largePaste);
  console.log('New Chat draft recovery, attachment-only and mixed Send, exact bytes, write retry, removal, discard, two-tab autosave and settlement, and existing Chat paste recovery passed.');
} finally {
  await browser?.close();
  await f.dispose();
}
