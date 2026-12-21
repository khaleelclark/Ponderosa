import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

test('Agent chat contains browser redirects, expanded tool activity and code', {timeout: 90_000}, async t => {
  const {fixture} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist: fileURLToPath(new URL('../dist', import.meta.url))});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.dispose();
  });
  const chat = await server.createChat('Viewport fixture');
  const agent = await server.createIdleAgent(chat, 'Viewport Agent');
  const token = 'x'.repeat(1800);
  const tool = `mcp__Fixture${'x'.repeat(160)}__inspect`;
  server.plans.set(agent.id, [{run: async session => {
    session.events.push({type: 'tool_call', id: 'inspect', name: tool, input: {value: 'input-' + token}});
    session.events.push({type: 'tool_result', id: 'inspect', output: 'output-' + token});
    const reply = await session.tool('ponderosa_message', {text: 'Fixture response\n\n```text\ncode-' + token + '\n```'});
    assert.equal(reply.success, true, reply.text);
  }}]);
  await server.send(agent.id, 'Check the synthetic viewport.');
  const {runs: [run]} = await server.settled(agent.id);
  const stamp = new Date().toISOString();
  const url = 'https://redirect.example.test/sign-in?next=' + encodeURIComponent('https://target.example.test/?state=' + token);
  const session = {
    id: 'fixture-browser', projectId: chat.projectId, conversationId: chat.id, agentId: agent.id, runId: run.id,
    status: 'ready', profileMode: 'disposable', controlOwner: 'agent', controlEpoch: 1,
    capabilities: {multiPage: false, fileUpload: false, hostedHeaded: false, persistentProfiles: false},
    url, title: url, activePageId: 'page', pages: [{id: 'page', active: true, isNew: false, closable: false, url, title: url}],
    pageRevision: 1, frameRevision: 1, openedAt: stamp, updatedAt: stamp,
  };
  const origin = await server.listen();
  browser = await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});

  for (const mode of ['mobile', 'desktop-sidebar', 'desktop']) {
    await t.test(mode, async () => {
      const mobile = mode === 'mobile';
      const width = mobile ? 320 : 1280;
      const page = await browser.newPage({viewport: {width, height: 800}, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block'});
      try {
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => {
          const {origin: target, pathname} = new URL(route.request().url());
          if (target !== origin) return route.abort();
          if (pathname === `/api/projects/${chat.projectId}/browser-sessions`) return route.fulfill({json: [session]});
          if (pathname.endsWith(`/agents/${agent.id}/browser-location`)) {
            return route.fulfill({json: {kind: 'run', runId: run.id, status: 'ready'}});
          }
          const browserPath = `/api/projects/${chat.projectId}/agents/${agent.id}/runs/${run.id}/browser`;
          if (pathname === browserPath) return route.fulfill({json: session});
          if (pathname.startsWith(browserPath + '/')) return route.fulfill({status: 204});
          return route.continue();
        });
        await page.goto(`${origin}/projects/${chat.projectId}/agents/${agent.id}?view=chat`);
        const sidebar = page.getByRole('button', {name: 'Collapse Sidebar', exact: true});
        if (!mobile) await sidebar.waitFor();
        if (mode === 'desktop') {
          await sidebar.click();
          await sidebar.waitFor({state: 'hidden'});
        }

        const status = page.getByRole('region', {name: 'Agent Browser Status'});
        const openBrowser = status.getByRole('button', {name: 'View Browser'});
        const editor = page.getByRole('textbox', {name: 'Message', exact: true});
        const composer = page.locator('.ponderosa-composer');
        const contained = async (locator, label) => {
          const box = await locator.boundingBox();
          assert(box && box.x >= -1 && box.x + box.width <= width + 1, `${label}: ${JSON.stringify(box)}`);
        };
        await contained(status, 'browser status');
        await contained(openBrowser, 'View Browser');
        assert((await status.boundingBox()).height < 80, 'The redirect does not make the status row tall');
        assert.match(await status.innerText(), /redirect\.example\.test/);
        assert(!((await status.innerText()).includes('?next=')), 'The chat status omits the redirect URL');
        await openBrowser.click();
        const address = page.getByRole('textbox', {name: 'Website Address'});
        await address.waitFor();
        await page.waitForFunction(url => document.querySelector('input[aria-label="Website Address"]')?.value === url, url);
        await page.getByRole('button', {name: /close browser/i}).first().click();

        const work = page.getByRole('article', {name: 'Viewport Agent Work Details'});
        await work.getByRole('button', {name: /worked|activities|activity/i}).first().click();
        const toolRow = work.getByRole('button', {name: /Inspect/i}).first();
        await toolRow.click();
        assert(await toolRow.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'The long tool name fits its control');
        await work.getByRole('button', {name: 'Show More', exact: true}).click();
        await work.getByRole('button', {name: /Show More ·/}).click();
        for (const text of ['input-', 'output-']) {
          const block = work.locator('pre').filter({hasText: text + token});
          await block.waitFor();
          assert(await block.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${text} stays within its block`);
        }
        const codeScroll = page.locator('.chat-code-block pre').filter({hasText: 'code-' + token}).locator('..');
        await codeScroll.waitFor();
        await contained(codeScroll, 'code viewport');
        assert(await codeScroll.evaluate(el => el.scrollWidth > el.clientWidth), 'Long code scrolls inside its own viewport');
        assert(await page.locator('.chat-scroll-region').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Chat scrolls vertically without horizontal overflow');

        await editor.fill('The composer stays reachable.');
        const send = composer.getByRole('button', {name: 'Send Message', exact: true});
        await contained(editor, 'composer editor');
        await contained(send, 'send action');
        await send.click({trial: true});
        const actions = page.getByRole('button', {name: 'Agent Chat Actions'});
        await contained(actions, 'Agent Chat Actions');
        await actions.click();
        await page.getByRole('menuitem', {name: 'Technical Details', exact: true}).waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});
