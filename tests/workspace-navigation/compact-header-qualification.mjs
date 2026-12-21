import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { serveFixture } from '../shared/serve-ui-fixture.mjs';

const { chromium, webkit } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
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
  browser = process.env.PONDEROSA_MOUNTED_BROWSER === 'webkit'
    ? await webkit.launch({ executablePath: process.env.PONDEROSA_WEBKIT_PATH })
    : await chromium.launch({ executablePath: process.env.CHROME_BIN ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  const mobileCases = [320, 390, 430].flatMap(width =>
    ['light', 'dark'].flatMap(scheme => [1, 1.25].map(scale => [width, scheme, scale])));
  const baseline = process.env.PONDEROSA_BASELINE_MENU === '1';
  for (const [width, colorScheme, fontScale] of [[1440,'dark',1], [1024,'light',1], ...mobileCases]) {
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
        if (baseline && (screen.label !== 'Workflow Views' || !phone)) continue;
        if (phone && screen.label !== 'Workflow Views' && ![[430,'dark',1], [390,'dark',1], [320,'light',1.25]]
          .some(([w, scheme, scale]) => width === w && colorScheme === scheme && fontScale === scale)) continue;
        await page.goto(web.origin + screen.path);
        const heading = page.getByRole('heading', { name: screen.title, exact: true, includeHidden: true });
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
        if (phone && screen.label === 'Workflow Views') {
          await actionMenu.tap();
          const menu = page.getByRole('menu', { name: screen.menu, exact: true });
          const toggle = baseline
            ? menu.getByRole('menuitem', { name: 'Workflow availability', exact: true })
            : menu.getByRole('menuitemcheckbox', { name: 'Workflow enabled', checked: true, exact: true });
          await toggle.waitFor();
          const menuBox = await menu.boundingBox();
          assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= width + 1, 'Actions fit the viewport');
          assert.ok(await toggle.evaluate(node => node.offsetHeight >= 44 && node.offsetWidth >= 44), 'Availability has a 44px touch target');
          assert.ok(await toggle.evaluate(node => node.parentElement.firstElementChild === node), 'Availability is first');
          assert.ok(await toggle.evaluate(node => node.scrollWidth <= node.clientWidth), 'Availability does not clip');
          assert.equal((await header.boundingBox()).height, headerBox.height, 'Opening actions preserves the header height');
          if (baseline) {
            await toggle.tap();
            await page.getByRole('switch', { name: 'Workflow availability' }).waitFor();
          } else {
            assert.equal(await menu.getByRole('menuitem', { name: 'Workflow availability', exact: true }).count(), 0);
            assert.equal(await toggle.getByText(/Schedule/).count(), 0, 'The manual workflow has no schedule label');
            assert.equal(await toggle.locator('input:not([disabled]), button, [role="switch"]').count(), 0, 'Only the row is interactive');
            assert.ok(await toggle.evaluate(node => document.activeElement === node), 'Keyboard starts on the first action');
            await page.keyboard.press('ArrowDown');
            assert.notEqual(await menu.evaluate(node => document.activeElement?.textContent), 'Workflow enabled');
            await page.keyboard.press('ArrowUp');
            assert.ok(await toggle.evaluate(node => document.activeElement === node));
          }
          await page.keyboard.press('Escape');
          await menu.waitFor({state:'hidden'});
          if (!baseline) {
            await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Workflow Actions');
            await actionMenu.tap();
            await menu.waitFor();
            await page.touchscreen.tap(1, 1);
            await menu.waitFor({state:'hidden'});
          }
          const after = f.ok(await f.api('GET', `/api/branches/${branch.id}`));
          assert.equal(after.enabled, true, 'Opening and dismissing the menu leaves the workflow enabled');
          assert.equal(after.versionId, branch.versionId, 'Opening actions does not publish');
          console.log(`PASS ${width}px ${colorScheme} ${fontScale}× · ${baseline ? 'baseline nested availability' : 'direct availability'} · header ${headerBox.height}px`);
          if (baseline) continue;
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
