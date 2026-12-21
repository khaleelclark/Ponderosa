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
  await f.createIdleAgent(chat, 'Subagent fixture', agent.id);
  const transcript = 'Field notes already in the conversation';
  f.ok(await f.api('POST', `/api/conversations/${chat.id}/messages`, { text: transcript, idempotencyKey: randomUUID() }));
  const sample = f.ok(await f.api('POST', '/api/branches', { example: 'approval', idempotencyKey: randomUUID() }));
  const { definition } = f.ok(await f.api('GET', `/api/branches/${sample.id}/versions/${sample.versionId}`));
  const branchTitle = 'Publish the operational review and confirm all attendees for the upcoming event';
  const branch = f.ok(await f.api('POST', '/api/branches/deploy', {
    branchId: sample.id, chatId: '', expectedVersionId: sample.versionId, idempotencyKey: randomUUID(),
    definition: { ...definition, name: branchTitle }, bindings: { agents: {}, directories: {} },
  }));
  const screens = [
    { label: 'Chat Views', path: `/projects/${chat.projectId}/chats/${chat.id}`, title: chat.title,
      views: ['Team Chat', 'Files & Results', 'Agents', 'Chat'], menu: 'Chat Settings And Actions', action: 'Open Browser' },
    { label: 'Agent Details', path: `/projects/${chat.projectId}/agents/${agent.id}`, title: agent.title,
      views: ['Subagents', 'Files & Results', 'Settings', 'Chat'], menu: 'Agent Chat Actions', action: 'Technical Details' },
    { label: 'Workflow Views', path: `/branches?branch=${branch.id}&tab=workflow`, title: branchTitle,
      views: ['Executions', 'Chats', 'Settings', 'Workflow'], menu: 'Workflow Actions', action: 'Run once' },
  ];
  web = await serveFixture(f);
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  for (const [width, colorScheme, fontScale] of [[1440,'dark',1], [1024,'light',1], [430,'dark',1], [390,'dark',1], [320,'light',1.25]]) {
    const phone = width <= 430;
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      isMobile: phone, hasTouch: phone, colorScheme, serviceWorkers: 'block',
    });
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === web.origin ? route.continue() : route.abort());
      await context.addInitScript(scale => {
        localStorage.setItem("ponderosa.workspace-header.collapsed.v1", "false");
        if (scale !== 1) document.addEventListener('DOMContentLoaded', () => {
          document.documentElement.style.fontSize = `${scale * 100}%`;
        });
      }, fontScale);
      const page = await context.newPage();
      page.setDefaultTimeout(9000);
      for (const screen of screens) {
        await page.goto(web.origin + screen.path);
        const heading = page.getByRole('heading', { name: screen.title, exact: true });
        const header = page.locator('[data-workspace-header]').filter({ has: heading });
        const picker = header.getByRole('button', { name: new RegExp(`^${screen.label}:`) });
        const tabs = header.getByRole('tablist', { name: screen.label, exact: true });
        for (const view of screen.views) {
          await picker.or(tabs).waitFor();
          if (await picker.isVisible()) {
            assert.equal((await picker.innerText()).trim(), 'Views');
            await picker.click();
            await page.getByRole('menuitem', { name: view, exact: true }).click();
          } else {
            await tabs.getByRole('tab', { name: view, exact: true }).click();
          }
          await header.getByRole('button', { name: `${screen.label}: ${view}`, exact: true })
            .or(tabs.getByRole('tab', { name: view, selected: true, exact: true })).waitFor();
        }

        const actions = header.locator('[data-workspace-header-actions]');
        const actionMenu = actions.getByRole('button', { name: screen.menu, exact: true });
        await actionMenu.waitFor();
        assert.equal(await header.getByRole('button', { name: /(?:Expand|Collapse) Workspace Header/ }).count(), 0);
        const [headerBox, titleBox, viewsBox, actionsBox] = await Promise.all([
          header.boundingBox(), heading.boundingBox(), picker.or(tabs).boundingBox(), actions.boundingBox(),
        ]);
        assert.ok(headerBox.height <= 55, 'The header stays in one compact row');
        assert.ok(titleBox.width >= 45 && titleBox.x + titleBox.width <= viewsBox.x + 1, 'Title retains room');
        for (const box of [viewsBox, actionsBox]) {
          assert.ok(box.y >= headerBox.y && box.y + box.height <= headerBox.y + headerBox.height + 1);
          assert.ok(box.x + box.width <= width + 1);
        }
        assert.ok(Math.abs(actionsBox.x - viewsBox.x - viewsBox.width) < 35, 'Views sit directly before the trailing actions');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Document does not overflow horizontally');
        if (phone) {
          const controls = await picker.or(tabs.getByRole('tab')).or(actionMenu).all();
          for (const control of controls) {
            const box = await control.boundingBox();
            assert.ok(box.width >= 44 && box.height >= 44, 'Header targets are at least 44 × 44');
          }
        }
        if (width === 1440) {
          assert.equal(await tabs.isVisible(), true);
          assert.ok((await tabs.innerText()).includes(screen.views.at(-1)), 'Desktop shows text labels');
          const divider = await header.locator('[data-workspace-tabs-divider]').boundingBox();
          assert.ok(divider?.width === 1 && divider.height === 20, 'Desktop shows the divider');
        }
        if (width === 320) {
          assert.equal(await picker.isVisible(), true, 'Tight headers use the Views menu');
        }

        if (process.env.PONDEROSA_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.PONDEROSA_SCREENSHOTS}/${width}-${screen.label.replaceAll(' ', '-').toLowerCase()}.png` });
        }
        const direct = actions.getByRole('button', { name: screen.action, exact: true });
        if (await direct.isVisible()) {
          await direct.click();
        } else {
          await actionMenu.click();
          const item = page.getByRole('menuitem', { name: screen.action, exact: true });
          await item.waitFor();
          if (phone) assert.ok(await item.evaluate(node => node.offsetHeight >= 44), 'Menu actions retain their touch target');
          await item.click();
        }
        if (screen.label === 'Chat Views') {
          await page.getByRole('button', { name: 'Close Browser Panel', exact: true }).click();
          if (phone) {
            const before = await header.boundingBox();
            const composer = page.getByRole('textbox', { name: 'Message', exact: true });
            await composer.focus();
            await composer.pressSequentially('A draft while the keyboard is open');
            await page.setViewportSize({ width, height: 460 });
            await page.waitForFunction(() => document.querySelector('[aria-label="Message"]')?.getBoundingClientRect().bottom <= innerHeight);
            const after = await header.boundingBox();
            assert.equal(after.height, before.height);
            assert.ok(await page.getByText(transcript, { exact: true }).first().isVisible());
            assert.match(await composer.innerText(), /A draft while the keyboard is open/);
            if (process.env.PONDEROSA_SCREENSHOTS) {
              await page.screenshot({ path: `${process.env.PONDEROSA_SCREENSHOTS}/${width}-chat-short-viewport.png` });
            }
          }
        } else if (screen.label === 'Agent Details') {
          await header.getByRole('button', { name: 'Agent Details: Technical Details', exact: true }).waitFor();
        } else {
          await page.getByRole(phone ? 'dialog' : 'region', { name: 'Workflow inspector' }).getByRole('button', { name: 'Run once', exact: true }).waitFor();
        }
        await page.setViewportSize({ width, height: 900 });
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
