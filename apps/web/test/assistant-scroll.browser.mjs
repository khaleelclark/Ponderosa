import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const {chromium, webkit} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const engine = process.env.PONDEROSA_MOUNTED_BROWSER || 'chromium';
const prefix = '/api/branches/engine';

test(`Assistant follows the bottom through resize and elastic scroll in ${engine}`, {timeout:60_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist:fileURLToPath(new URL('../dist', import.meta.url))});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.dispose();
  });
  const {app:{agentId}} = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true}));
  server.plans.set(agentId, [{hold:true}]);
  server.ok(await server.api('POST',`${prefix}/agents/${agentId}/messages`,{
    text:'Latest message',idempotencyKey:randomUUID(),activeRunDelivery:'steer',
  }));
  const endpoint = process.env.PONDEROSA_SCROLL_BROWSER_WS;
  const browserType = engine === 'webkit' ? webkit : chromium;
  browser = endpoint ? await browserType.connect(endpoint) : await browserType.launch({
    executablePath: engine === 'webkit' ? process.env.PONDEROSA_WEBKIT_PATH : process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
  });
  const page = await browser.newPage({viewport:{width:1280,height:800},serviceWorkers:'block'});
  await page.route('**/api/**', async route => {
    const {pathname} = new URL(route.request().url());
    if (pathname.includes('/reply-streams/')) return route.abort();
    if (!pathname.endsWith(`/agents/${agentId}`) || route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const detail = await response.json();
    const source = detail.messages?.find(message => message.text === 'Latest message');
    if (!source) return route.fulfill({response});
    const history = Array.from({length:12}, (_,index) => ({
      ...source, id:`history-${index}`, communicationEventId:`history-${index}`, deliveryReceipts:[],
      role:'assistant', authorAgentId:agentId, createdAt:new Date(Date.parse(source.createdAt)-60_000*(12-index)).toISOString(),
      text:`History paragraph ${index}\n\n`+'An existing line of transcript. '.repeat(28),
    }));
    return route.fulfill({response,json:{...detail,messages:[...history,...detail.messages]}});
  });
  const origin = await server.listen({host:'127.0.0.1',port:Number(process.env.PONDEROSA_SCROLL_FIXTURE_PORT || 0)});
  await page.goto(origin+'/assistant');
  const region = page.locator('.chat-scroll-region');
  const latest = page.getByRole('button',{name:'Scroll to latest'});
  const lastMessage = region.getByText('Latest message',{exact:true});
  await lastMessage.waitFor();
  const distance = () => region.evaluate(el => el.scrollHeight-el.clientHeight-el.scrollTop);
  const wheelUp = async pixels => {
    await region.hover();
    await page.mouse.wheel(0,-pixels);
  };

  for (const input of ['wheel','End']) {
    await until(async () => await distance() <= 1, 'initial bottom');
    await region.focus();
    await wheelUp(440);
    await latest.waitFor();
    await region.evaluate(el => {
      const row = el.querySelector('.chat-message-frame:last-of-type');
      const content = el.firstElementChild;
      // Simulate a row expanding before React processes the scroll at the old end.
      const grow = () => {
        if (el.scrollHeight-el.clientHeight-el.scrollTop > 1) return;
        el.removeEventListener('scroll',grow,true);
        content.style.paddingBottom = `${(parseInt(content.style.paddingBottom,10) || 0) + 96}px`;
        row.dataset.resizedDuringScroll = 'true';
      };
      el.addEventListener('scroll',grow,true);
    });
    if (input === 'wheel') {
      await region.hover();
      await page.mouse.wheel(0,600);
    } else {
      await page.keyboard.press('End');
    }
    await region.locator('[data-resized-during-scroll]').waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await distance() <= 1, `${input} returned to a ${await distance()}px gap`);
    assert(await latest.isHidden());
    assert(await lastMessage.evaluate(node => {
      const viewport = node.closest('.chat-scroll-region').getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    }));
    await wheelUp(440);
    await latest.waitFor();
    const anchor = await region.evaluate(el => {
      el.querySelector('[data-resized-during-scroll]').removeAttribute('data-resized-during-scroll');
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll('.chat-message-frame')].find(row => row.getBoundingClientRect().bottom > top);
      const body = row.querySelector('.chat-message-body');
      const offset = body.getBoundingClientRect().top - top;
      // Grow an earlier row so staying on the same message requires an actual correction.
      el.querySelector('.chat-message-frame').style.paddingBottom = '96px';
      return {id:row.id,offset};
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const offset = await region.evaluate((el,id) => document.getElementById(id).querySelector('.chat-message-body')
      .getBoundingClientRect().top - el.getBoundingClientRect().top, anchor.id);
    assert(Math.abs(offset-anchor.offset) <= 1, `${input} moved the reading anchor by ${offset-anchor.offset}px`);
    assert(await latest.isVisible());
    await latest.click();
  }

  // Replay Safari's out-of-range scrollTop samples independently of the OS gesture driver.
  const elasticFrame = offset => region.evaluate(async (el,offset) => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
    Object.defineProperty(el,'scrollTop',{
      configurable:true,
      get:() => el.scrollHeight-el.clientHeight+offset,
      set:value => native.set.call(el,value),
    });
    try {
      el.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    } finally {
      delete el.scrollTop;
    }
  },offset);

  for (const input of ['wheel','shortcut']) {
    await wheelUp(440);
    await latest.waitFor();
    if (input === 'wheel') {
      await region.hover();
      await page.mouse.wheel(0,600);
    } else {
      await latest.click();
    }
    await latest.waitFor({state:'hidden'});
    for (const offset of [22,19,0]) {
      await elasticFrame(offset);
      assert(await latest.isHidden(), `${input} lost follow mode during the elastic return at +${offset}px`);
    }
    assert(await distance() <= 1);

    // Replay the in-bounds move observed in the idle Safari Assistant.
    await region.evaluate(el => { el.scrollTop -= 218; });
    await until(async () => await distance() <= 1, 'unrequested browser scroll is corrected');
    assert(await latest.isHidden());

    await wheelUp(12);
    await latest.waitFor();
    const readingDistance = await distance();
    await page.waitForTimeout(800);
    await region.evaluate(el => { el.scrollTop -= 218; });
    await until(async () => Math.abs(await distance()-readingDistance) <= 1, 'late browser scroll preserves the reading anchor');
    assert(await latest.isVisible());
    await latest.click();
  }

});
