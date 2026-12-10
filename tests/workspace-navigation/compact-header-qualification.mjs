import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { serveFixture } from '../shared/serve-ui-fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const { fixture } = await import("../shared/fixture.mjs");
const f = await fixture();
let web, browser;
try {
  const chat = await f.createChat('Field notes and the very long name of our upcoming publication');
  const agent = await f.createIdleAgent(chat, 'Editorial reviewer for the next publication and accessibility pass');
  const branch = f.ok(await f.api('POST', '/api/branches', { example: 'approval', idempotencyKey: randomUUID() }));
  const screens = [
    { label: 'Chat Views', path: `/projects/${chat.projectId}/chats/${chat.id}`, title: chat.title, next: 'Team Chat' },
    { label: 'Agent Details', path: `/projects/${chat.projectId}/agents/${agent.id}`, title: agent.title, next: 'Files & Results' },
    { label: 'Workflow Views', path: `/branches?branch=${branch.id}&tab=workflow`, title: branch.name, next: 'Executions' },
  ];
  web = await serveFixture(f);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  for (const [width, colorScheme, fontScale] of [[1440,'dark',1], [1280,'light',1], [1024,'dark',1], [430,'dark',1], [390,'dark',1], [320,'light',1.25]]) {
    const phone = width <= 430;
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: phone, hasTouch: phone, colorScheme, serviceWorkers: 'block',
    });
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === web.origin ? route.continue() : route.abort());
      await context.addInitScript(scale => {
        localStorage.removeItem("ponderosa.workspace-header.collapsed.v1");
        if (scale !== 1) document.addEventListener('DOMContentLoaded', () => {
          document.documentElement.style.fontSize = `${scale * 100}%`;
        });
      }, fontScale);
      const page = await context.newPage();
      page.setDefaultTimeout(9000);
      for (const screen of screens) {
        await page.goto(web.origin + screen.path);
        const header = page.locator('[data-workspace-header]').filter({ has: page.getByRole('heading', { name: screen.title, exact: true }) });
        const toggle = expanded => header.getByRole('button', { name: `${expanded ? 'Collapse' : 'Expand'} Workspace Header`, exact: true });
        if (phone) {
          const picker = header.getByRole('button', { name: new RegExp(`^${screen.label}:`) });
          const tabs = header.getByRole('tablist', { name: screen.label });
          await picker.or(tabs).waitFor();
          if (await picker.isVisible()) {
            await picker.click();
            await page.getByRole('menuitem', { name: screen.next, exact: true }).click();
          } else {
            await tabs.getByRole('tab', { name: screen.next, exact: true }).click();
          }
          if (screen.label === 'Workflow Views') {
            await header.getByRole('button', { name: 'Workflow Actions', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Run once', exact: true }).waitFor();
            await page.keyboard.press('Escape');
          }
          await toggle(false).focus();
          await page.keyboard.press('Enter');
          assert.equal(await toggle(true).evaluate(element => document.activeElement === element), true);
        }
        const tabList = header.getByRole('tablist', { name: screen.label, exact: true });
        const tab = tabList.getByRole('tab', { name: screen.next, exact: true });
        await tab.waitFor();
        const titleRect = await header.getByRole('heading', { name: screen.title, exact: true }).boundingBox();
        const tabRect = await tab.boundingBox();
        const toggleRect = await toggle(true).boundingBox();
        assert.ok(titleRect.width >= 32, 'Title retains visible width');
        if (phone) {
          assert.ok(tabRect.y >= toggleRect.y + toggleRect.height - 1, 'Touch tabs occupy a second row');
          assert.ok(tabRect.width >= 44 && tabRect.height >= 44, 'Touch tabs retain 44px targets');
          assert.equal(await tab.getAttribute('aria-selected'), 'true');
          assert.equal(await header.locator('[data-workspace-tabs-divider]').count(),0);
          const navigation = header.getByRole('button', { name: 'Open Workspace Navigation', exact: true });
          await navigation.tap();
          await page.getByRole('button', { name: 'Close Workspace Navigation', exact: true }).tap();
          await navigation.waitFor();
        } else {
          assert.ok(Math.abs(tabRect.y - titleRect.y) < 26, 'Desktop tabs are beside the title');
          assert.ok((await header.boundingBox()).height <= 55, 'Expanded desktop header is one compact row');
          const tabsRect = await tabList.boundingBox();
          const actionsRect = await toggle(true).locator('..').boundingBox();
          assert.ok(Math.abs(actionsRect.x - tabsRect.x - tabsRect.width)<24, 'Tabs sit directly before the trailing actions');
          await tab.focus();
          await page.keyboard.press('Enter');
          assert.equal(await tab.getAttribute('aria-selected'), 'true');
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Document does not overflow horizontally');
        assert.ok(toggleRect.x + toggleRect.width <= width, 'Toggle remains inside viewport');
        if (width===1440) {
          const divider=header.locator('[data-workspace-tabs-divider]');
          const box=await divider.boundingBox();
          assert.ok(box&&box.width===1&&box.height===20,'The desktop tab rule stays compact');
        }
        if (screen.label === 'Workflow Views') {
          const play = header.getByRole('button', { name: 'Run once', exact: true });
          await play.locator('svg').waitFor();
          const playBox = await play.boundingBox();
          assert.equal(playBox.width,phone?44:32);
          assert.equal(playBox.height,phone?44:32);
        }
        if (width === 1024 && screen.label === 'Workflow Views') {
          const density = header.locator('[data-tab-density]');
          const run = header.getByRole('button', { name: 'Run once', exact: true });
          const title = header.getByRole('heading', { level: 1 });
          await page.waitForFunction(() => document.querySelector('[data-tab-density]')?.dataset.tabDensity === 'short');
          assert.equal((await tab.textContent()).trim(), 'Runs');
          const handle = page.getByRole('separator', { name: 'Resize Sidebar' });
          await handle.focus();
          for (let step = 0; step < 11; step++) {
            await handle.press('ArrowRight');
            const titleBox = await title.boundingBox(), runBox = await run.boundingBox();
            assert.ok(titleBox.width >= 32 && titleBox.x + titleBox.width <= runBox.x + 1);
            assert.ok(runBox.x + runBox.width <= width + 1);
          }
          await page.waitForFunction(() => document.querySelector('[data-tab-density]')?.dataset.tabDensity === 'icon');
          assert.equal(await density.getAttribute('data-tab-density'), 'icon');
          assert.equal(await header.locator('[data-workspace-tabs-divider]').count(),0);
        }
        if (process.env.PONDEROSA_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.PONDEROSA_SCREENSHOTS}/${width}-${screen.label.replaceAll(' ', '-').toLowerCase()}.png` });
        }
        await toggle(true).focus();
        await page.keyboard.press('Enter');
        assert.equal(await toggle(false).evaluate(element => document.activeElement === element), true);
        const selected = header.getByRole('button', { name: `${screen.label}: ${screen.next}`, exact: true })
          .or(header.getByRole('tab', { name: screen.next, selected: true, exact: true }));
        await selected.waitFor();
        console.log(`PASS ${width}px ${colorScheme} ${fontScale}× · ${screen.label}`);
      }
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await web?.close();
  await f.dispose();
}
