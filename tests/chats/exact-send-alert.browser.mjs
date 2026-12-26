// Run against built Web and Server with --import ./tests/shared/workspace-resolution.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fixture } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({ webDist: process.env.SEND_ALERT_WEB_DIST ?? fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)) });
const expectStale = process.env.SEND_ALERT_EXPECT_STALE === '1';
let browser;
try {
  const origin = await f.listen();
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  for (const width of [1440, 390]) {
    const primary = await f.createChat('Primary alert ' + width);
    const neighbor = await f.createChat('Neighbor alert ' + width);
    const primaryAgent = await f.createIdleAgent(primary, 'Primary receiver');
    const neighborAgent = await f.createIdleAgent(neighbor, 'Neighbor receiver');
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 962 },
      isMobile: width === 390, hasTouch: width === 390, serviceWorkers: 'block' });
    try {
      await context.addInitScript(() => {
        window.sendAlertEvents = [];
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
          constructor(url, options) {
            super(url, options);
            if (new URL(url, location.href).pathname !== '/api/workspace/stream') return;
            this.addEventListener('message', event => {
              const envelope = JSON.parse(event.data);
              if (!envelope.replayed) window.sendAlertEvents.push(envelope.event);
            });
          }
        };
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const path = chat => `/projects/${chat.projectId}/chats/${chat.id}`;
      const primaryPath = path(primary);
      const editor = page.getByRole('textbox', { name: 'Message', exact: true });
      const alert = page.getByRole('alert').filter({ hasText: 'Delivery Not Confirmed' });
      const row = page.locator('[id^="captured-message-"]').filter({ hasText: 'Exact primary message' });
      const attempts = new Map();
      await page.route(url => [primary.id, neighbor.id].some(id =>
        [`/api/conversations/${id}/messages`, `/api/conversations/${id}/direct-messages`].includes(url.pathname)), async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const endpoint = new URL(route.request().url()).pathname;
        const kind = endpoint.includes(primary.id) ? 'Primary' : 'Neighbor';
        const body = route.request().postDataJSON();
        attempts.set(kind, [...(attempts.get(kind) ?? []), { endpoint, body }]);
        await route.fulfill({ status: 503, json: { error: kind + ' response withheld' } });
      });
      await page.goto(origin + primaryPath);
      async function send(agent, text) {
        await editor.waitFor();
        await editor.fill('#' + agent.handle + ' ' + text);
        await page.getByRole('button', { name: 'Send Message', exact: true }).press('Enter');
      }
      async function readAlert() {
        await alert.waitFor();
        const details = alert.locator('details');
        if (!await details.evaluate(node => node.open)) await details.locator('summary').click();
        const text = await alert.innerText();
        await details.locator('summary').click();
        return text;
      }
      await send(primaryAgent, 'Exact primary message');
      await row.getByText('Delivery Not Confirmed', { exact: true }).waitFor();
      await row.getByRole('button', { name: 'Retry', exact: true }).waitFor();
      assert.match(await readAlert(), /Primary response withheld/);
      const navigate = async destination => {
        await page.evaluate(url => {
          history.pushState(null, '', url);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, destination);
        await editor.waitFor();
      };
      await navigate(path(neighbor));
      await page.getByText('Neighbor alert ' + width, { exact: true }).first().waitFor();
      await send(neighborAgent, 'Exact neighbor message');
      await page.locator('[id^="captured-message-"]').filter({ hasText: 'Exact neighbor message' })
        .getByText('Delivery Not Confirmed', { exact: true }).waitFor();
      await navigate(primaryPath);
      await row.getByText('Delivery Not Confirmed', { exact: true }).waitFor();
      const anchor = await row.getAttribute('id');
      await row.evaluate(node => { window.originalSendAnchor = node; });
      const [captured] = attempts.get('Primary');
      assert.ok(captured.body.idempotencyKey);
      // The real loopback API commits the original request once. The mounted
      // route learns it from the workspace stream with no successful Send HTTP response.
      await page.evaluate(() => { window.sendAlertEvents.length = 0; });
      const stored = f.ok(await f.api('POST', captured.endpoint, captured.body));
      await page.waitForFunction(chatId => window.sendAlertEvents.some(event =>
        event.type === 'coordination_changed' && event.conversationIds?.includes(chatId)
        || event.type === 'conversation_changed' && event.conversationId === chatId && event.action === 'message'), primary.id);
      const canonicalId = 'master-message-' + stored.messageId;
      await row.locator(`[id="${canonicalId}"]`).waitFor();
      assert.ok(await row.evaluate(node => node === window.originalSendAnchor));
      assert.equal(await row.getAttribute('id'), anchor);
      await row.getByRole('button', { name: 'Retry', exact: true }).waitFor({ state: 'hidden' });
      const primaryAlert = alert.filter({ hasText: 'Primary response withheld' });
      if (expectStale) {
        assert.match(await readAlert(), /Primary response withheld/);
        await primaryAlert.getByRole('button', { name: 'Close', exact: true }).click();
      } else {
        await primaryAlert.waitFor({ state: 'hidden' });
      }
      assert.match(await readAlert(), /Neighbor response withheld/);
      assert.equal(attempts.get('Primary').length, 1);
      assert.equal(attempts.get('Neighbor').length, 1);
      await navigate(path(neighbor));
      const neighborRow = page.locator('[id^="captured-message-"]').filter({ hasText: 'Exact neighbor message' });
      await neighborRow.getByText('Delivery Not Confirmed', { exact: true }).waitFor();
      await neighborRow.getByRole('button', { name: 'Retry', exact: true }).waitFor();
      assert.match(await readAlert(), /Neighbor response withheld/);
      console.log(JSON.stringify({ width, expectStale, anchor, canonicalId, retainedAnchor: true,
        liveWorkspaceEvent: true, primaryAlertClearedAutomatically: !expectStale, neighborAlertPreserved: true,
        primarySends: attempts.get('Primary').length, neighborSends: attempts.get('Neighbor').length }));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
