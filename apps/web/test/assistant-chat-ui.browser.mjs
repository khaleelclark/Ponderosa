import assert from 'node:assert/strict';
import '../../../tests/shared/workspace-resolution.mjs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
const prefix = '/api/branches/engine';
const settleLayout = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

for (const width of [1280,390]) test(`Assistant preserves reading intent through reply updates, Activity and Browser at ${width}px`, {timeout:90_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const server = await fixture({webDist:fileURLToPath(new URL('../dist', import.meta.url))});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.dispose();
  });
  const assistant = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true})).app;
  const {agent} = await server.detail(assistant.agentId,prefix);
  server.plans.set(agent.id, [{hold:true,onStart:session => {
    session.events.push({type:'tool_call',id:'read',name:'Read fixture',input:{path:'sample.md'}});
    session.events.push({type:'tool_result',id:'read',output:'Fixture file verified'});
  }}]);
  server.ok(await server.api('POST',`${prefix}/agents/${agent.id}/messages`,{text:'Live preview source',idempotencyKey:randomUUID(),activeRunDelivery:"steer"}));
  const source = await until(async () => {
    const message = (await server.detail(agent.id,prefix)).messages.find(message => message.text === 'Live preview source');
    return message?.deliveryReceipts?.some(receipt => receipt.executionId) && message;
  }, 'exact live preview source');
  const sourceId = source.communicationEventId;
  const runId = source.deliveryReceipts[0].executionId;
  const origin = await server.listen();
  browser = await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});

  const mobile = width === 390;
  const page = await browser.newPage({viewport:{width,height:800},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  try {
    page.setDefaultTimeout(9_000);
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    const pages = Array.from({length:6}, (_,index) => ({
      id:`page-${index}`, title:`Tab ${index} ${'long title '.repeat(20)}`,
      url:'https://browser-fixture.example/', active:index===0, isNew:false, closable:true,
    }));
    let session = {
      id:'assistant-ui-browser',projectId:agent.projectId,conversationId:agent.conversationId,agentId:agent.id,runId,status:'ready',
      controlOwner:'agent',controlEpoch:1,profileMode:'disposable',activePageId:'page-0',pages,
      capabilities:{multiPage:true,fileUpload:false},pageRevision:1,frameRevision:1,openedAt:source.createdAt,updatedAt:source.createdAt,
    };
    let sequence = 1;
    let previewText = 'Live preview content.';
    let cancelled = false;
    function markDelivered(value) {
      if (!value || typeof value !== 'object') return;
      if (value.activationId === source.deliveryReceipts[0].activationId) {
        Object.assign(value,{state:'delivered',providerAcknowledged:true,executionId:runId});
      }
      for (const child of Object.values(value)) markDelivered(child);
    }
    await page.route('**/api/**',async route => {
      const {pathname} = new URL(route.request().url());
      if (pathname.endsWith(`/reply-streams/${sourceId}/${agent.id}`)) {
        return route.fulfill({json:{messageId:sourceId,runId,runStatus:cancelled?'cancelled':'running',
          memoryExposure:{state:'disabled',runId},reply:cancelled ? undefined : {
            presentation:'text',purpose:'answer',projectId:agent.projectId,conversationId:agent.conversationId,
            agentId:agent.id,messageId:sourceId,runId,fence:1,steeringInjectionId:source.deliveryReceipts[0].injectionKind==='steer'?source.deliveryReceipts[0].injectionId:undefined,streamId:'stable-preview',acceptedAt:source.createdAt,
            firstTextAt:source.createdAt,sequence,state:'streaming',text:previewText,replyIntent:'direct_to_user',
          }}});
      }
      if (pathname.endsWith(`/agents/${agent.id}`) && route.request().method() === 'GET') {
        const response = await route.fetch();
        const detail = await response.json();
        if (Array.isArray(detail.messages)) {
          const history = Array.from({length:12}, (_,index) => ({
            ...source, id:'history-'+index, communicationEventId:'history-'+index, deliveryReceipts:[],
            role:'assistant', authorAgentId:agent.id, createdAt:new Date(Date.parse(source.createdAt)-60_000*(12-index)).toISOString(),
            text:`History paragraph ${index}\n\n`+'A paragraph of existing transcript. '.repeat(28),
          }));
          detail.messages = [...history, ...detail.messages];
        }
        markDelivered(detail);
        return route.fulfill({response,json:detail});
      }
      if (pathname.endsWith('/message-delivery-receipts')) {
        const response = await route.fetch(), receipts = await response.json();
        markDelivered(receipts);
        return route.fulfill({response,json:receipts});
      }
      if (pathname.endsWith('/browser-sessions')) return route.fulfill({json:[session]});
      const browserPath = `/agents/${agent.id}/runs/${runId}/browser`;
      if (pathname.endsWith(browserPath)) return route.fulfill({json:session});
      if (pathname.endsWith(browserPath+'/control')) {
        const {owner} = route.request().postDataJSON();
        session = {...session,controlOwner:owner,controlEpoch:session.controlEpoch+1};
        return route.fulfill({json:session});
      }
      if (pathname.includes(browserPath+'/')) return route.fulfill({status:204});
      return route.continue();
    });
    await page.goto(origin+'/assistant');
    const region = page.locator('.chat-scroll-region');
    const editor = page.getByRole('textbox',{name:'Message',exact:true});
    const preview = region.locator('article').filter({hasText:'Live preview content.'});
    await editor.waitFor();
    try { await preview.waitFor(); }
    catch (error) {
      throw new Error(`Preview did not load. ${(await region.innerText()).slice(-600)} ${errors.join(' ')}`, {cause:error});
    }
    const distance = () => region.evaluate(element => element.scrollHeight-element.clientHeight-element.scrollTop);
    const latest = page.getByRole('button',{name:'Scroll to latest'});
    const readOffset = (id) => region.evaluate((element,id) => {
      const row = document.getElementById(id);
      return row?.querySelector('.chat-message-body').getBoundingClientRect().top - element.getBoundingClientRect().top;
    }, id);
    const readAnchor = () => region.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return [...element.querySelectorAll('article.chat-message-frame')].find(row => {
        const rect = row.querySelector('.chat-message-body').getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      }).id;
    });
    const assertOffset = async (id, offset) => {
      await settleLayout(page);
      const next = await readOffset(id);
      assert(Math.abs(next-offset) <= 2, `Reading anchor moved by ${next-offset}px`);
    };

    await until(async () => await distance() <= 1, 'initial follow');
    await region.hover();
    await page.mouse.wheel(0,-24);
    await latest.waitFor();
    let anchor = await readAnchor();
    let offset = await readOffset(anchor);
    await editor.fill('A full-width multiline draft\nwith a second line\nand a third line.');
    await assertOffset(anchor,offset);
    const editorBox = await editor.boundingBox();
    const shellBox = await page.locator('[data-composer-input-shell]').boundingBox();
    assert(editorBox.width >= shellBox.width - 32);
    const sendBox = await page.getByRole('button',{name:'Send Message',exact:true}).boundingBox();
    assert(sendBox.y >= editorBox.y+editorBox.height-1);
    await region.hover();
    await page.mouse.wheel(0,-await region.evaluate(element => element.clientHeight));
    await settleLayout(page);
    anchor = await readAnchor();
    offset = await readOffset(anchor);

    await preview.evaluate(node => {window.fixtureReplyNode = node;});
    previewText += '\n\n'+ 'Streaming increments. '.repeat(100);
    sequence++;
    await page.evaluate(() => window.dispatchEvent(new Event('ponderosa:reply-hint')));
    await preview.getByText(/Streaming increments/).waitFor();
    assert(await preview.evaluate(node => node === window.fixtureReplyNode));
    await assertOffset(anchor,offset);

    const activityTrigger = page.getByRole('button',{name:/Open .* Activity/});
    await activityTrigger.focus();
    await page.keyboard.press('Enter');
    const activity = page.getByRole('dialog',{name:'Activity'});
    await activity.getByText(/^Run ·/).first().waitFor();
    await activity.getByRole('button',{name:'Close Activity'}).click();
    await assertOffset(anchor,offset);

    await page.getByRole('button',{name:'Open Browser',exact:true}).click();
    const back = page.getByRole('button',{name:'Back to Assistant chat',exact:true});
    await back.waitFor();
    assert.equal(await back.count(),1);
    assert.equal(await page.getByRole('button',{name:/Back To (Chat|Agent)$/i}).count(),0);
    await page.getByRole('button',{name:'Stop following',exact:true}).click();
    await page.getByRole('button',{name:'Follow agent',exact:true}).click();
    assert.equal(await page.getByRole('tab').count(),6);
    await page.getByRole('button',{name:'Take Control',exact:true}).click();
    await page.getByRole('button',{name:'Return control',exact:true}).waitFor();
    await page.getByRole('button',{name:'Browser Options',exact:true}).click();
    await page.getByRole('menuitem',{name:'Console & Recording'}).click();
    const consoleDialog = page.getByRole('dialog',{name:'Console & Recording'});
    await consoleDialog.getByRole('button',{name:'Close',exact:true}).click();
    await back.click();
    assert.match(await editor.innerText(),/full-width multiline draft/);
    await assertOffset(anchor,offset);

    cancelled = true;
    await page.evaluate(() => window.dispatchEvent(new Event('ponderosa:reply-hint')));
    await preview.waitFor({state:'detached'});
    await assertOffset(anchor,offset);
    await latest.click();
    await until(async () => await distance() <= 1, 'explicit follow');
    await editor.fill('Long paste. '.repeat(420));
    if (mobile) await page.setViewportSize({width,height:500});
    await until(async () => await distance() <= 1, 'follow with grown composer and reduced viewport');
    assert((await editor.boundingBox()).height < 150);
    assert.equal(await page.getByText(/Instructions Delivered To/).count(),0);
    assert.deepEqual(errors,[]);
  } finally {
    await page.unrouteAll({behavior:"ignoreErrors"});
    await page.close();
  }
});
