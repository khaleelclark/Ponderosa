import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fixture } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const authToken = randomUUID();
process.env.PONDEROSA_MANAGED_BROWSER = 'off';
const f = await fixture({ authToken, webDist: new URL('../../apps/web/dist', import.meta.url).pathname });
let browser;
try {
  const origin = await f.listen();
  for (const prefix of ['/api', '/api/branches/engine']) {
    assert.equal(f.ok(await f.api('GET', prefix + '/workspace/preferences')).managedBrowserEnabled, false);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const width of [1440, 390]) {
    const context = await browser.newContext({
      extraHTTPHeaders: { authorization: 'Bearer ' + authToken },
      viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390, serviceWorkers: 'block',
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const creations = [], launchWrites = [], errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => {
        if (request.method() !== 'POST') return;
        const path = new URL(request.url()).pathname;
        if (path === '/api/chats') creations.push({
          key: request.headers()['idempotency-key'], body: request.postDataJSON(),
        });
        if (/browser|computer-use/.test(path)) launchWrites.push(path);
      });
      await page.goto(origin + '/create/chat?attempt=browser-only');
      const journalKey = 'ponderosa.new-chat-attempts.v2';
      const readJournal = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), journalKey);
      const editor = page.getByRole('textbox', { name: 'Message', exact: true });
      const send = () => page.getByRole('button', { name: 'Send Message', exact: true }).click();
      const exactSend = text => page.waitForResponse(response => {
        const request = response.request();
        if (request.method() !== 'POST' || !/\/(agents|messages|broadcast)$/.test(new URL(request.url()).pathname)) return false;
        const body = request.postDataJSON();
        return (body?.initialMessage ?? body?.text) === text;
      });
      for (const known of [true, false]) {
        const key = `retained-${known}-${width}`;
        const input = { label: 'New Chat', defaultEngine: 'codex' };
        const chat = f.ok(await f.api('POST', '/api/chats', input, { 'idempotency-key': key }));
        const destination = { id: chat.id, projectId: chat.projectId };
        const retained = { key, input, continuation: { initialAction: 'browser' }, ...(known ? { chat: destination } : {}) };
        await page.evaluate(({ journalKey, retained }) => sessionStorage.setItem(journalKey, JSON.stringify([retained])), { journalKey, retained });
        await page.goto(origin + '/create/chat?attempt=' + key);
        const recover = page.getByRole('button', { name: known ? 'Open Saved Chat' : 'Recover Chat Without Browser', exact: true });
        await recover.waitFor();
        assert.deepEqual(await readJournal(), [retained]);
        assert.deepEqual(creations, [], 'loading a retained Browser attempt issues no create');
        assert.deepEqual(launchWrites, []);
        const text = `Retained ordinary text ${known} ${width}`;
        await editor.fill(text);
        await recover.waitFor();
        if (!known) {
          await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).find(
            button => button.textContent === 'Recover Chat Without Browser')?.disabled);
          await page.reload();
          await page.waitForFunction(value => Array.from(document.querySelectorAll('[role="textbox"]')).some(
            node => node.textContent?.includes(value)), text);
          assert.deepEqual(await readJournal(), [retained]);
          assert.deepEqual(creations, []);
        }
        await recover.click();
        await page.waitForURL(url => url.pathname !== '/create/chat' && url.pathname.includes(chat.id));
        assert.equal((await readJournal())[0].continuation, undefined);
        assert.deepEqual((await readJournal())[0].chat, destination);
        assert.deepEqual(creations.splice(0), known ? [] : [{ key, body: input }]);
        await page.waitForFunction(value => [...document.querySelectorAll('[role="textbox"]')].some(node => node.textContent?.includes(value)), text);
        const accepted = exactSend(text);
        await send();
        const response = await accepted;
        assert.ok(response.ok(), await response.text());
        assert.equal(creations.length, 0);
        assert.deepEqual(launchWrites, []);
        console.log(JSON.stringify({ width, known, originalChat: chat.id, sendStatus: response.status(), browserWrites: 0 }));
      }
      const freshKey = `fresh-${width}`;
      await page.goto(origin + '/create/chat?attempt=' + freshKey);
      assert.equal(await page.getByRole('button', { name: 'Open Browser', exact: true }).count(), 0);
      const text = `Fresh ordinary text ${width}`;
      await editor.fill(text);
      const accepted = exactSend(text);
      await send();
      const response = await accepted;
      assert.ok(response.ok(), await response.text());
      assert.equal(creations.length, 1);
      assert.equal(creations[0].key, freshKey);
      assert.deepEqual(launchWrites, []);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, freshCreate: 1, sendStatus: response.status(), browserWrites: 0 }));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
