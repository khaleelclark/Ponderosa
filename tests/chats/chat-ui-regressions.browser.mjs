// Run against the built web and server with --import ./tests/shared/workspace-resolution.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';
import { seedQualificationHistory } from '../shared/ui-load-fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const webDist = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
const chatPath = chat => '/projects/' + chat.projectId + '/chats/' + chat.id;
const endpoint = chat => '/api/conversations/' + chat.id;
const longTitle = 'A long project and Chat title that leaves limited space between mobile actions';
let store, browser;
const f = await fixture({ webDist, storeFactory: dir => (store = new AgentStore(dir)) });
try {
  const origin = await f.listen();
  const live = await f.createChat('Working Agents fixture');
  const lead = await f.createIdleAgent(live, 'Lead');
  const worker = await f.createIdleAgent(live, 'Reviewer');
  const longWorker = await f.createIdleAgent(live, 'A Reviewer With A Longer Display Name');
  const history = await f.createChat(longTitle);
  const seed = seedQualificationHistory(store, history, 225);
  browser = await chromium.launch({
    executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
    headless: true,
  });
  const desktop = await browser.newPage({ viewport: { width: 1328, height: 900 }, serviceWorkers: 'block' });
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  const errors = [];
  for (const page of [desktop, phone]) {
    page.setDefaultTimeout(12_000);
    page.on('pageerror', error => errors.push(error.message));
  }
  const go = (page, path) => page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  const submit = async (text, mode) => f.ok(await f.api('POST', endpoint(live) + '/messages', {
    text: '#' + lead.handle + ' ' + text,
    idempotencyKey: randomUUID(),
    ...(mode ? { activeRunDelivery: mode } : {}),
    recipientAgentMentions: [{
      agentId: lead.id, projectId: live.projectId, handle: lead.handle,
      currentHandle: lead.handle, currentTitle: lead.title,
    }],
  }));
  const detail = async () => f.ok(await f.api('GET', endpoint(live)));

  await go(desktop, chatPath(live));
  f.plans.set(lead.id, [{ hold: true }]);
  await submit('Hold a direct turn');
  await until(async () => (await detail()).messages.some(message =>
    message.deliveryReceipts?.some(receipt => receipt.providerAcknowledged)), 'direct turn acknowledgement');
  const working = desktop.getByRole('button', { name: 'Lead is working', exact: true });
  await working.waitFor();
  await submit('Hold this follow-up in the queue', 'queue');
  await desktop.getByText(/Hold this follow-up in the queue/).first().waitFor();
  await working.waitFor();

  f.plans.set(worker.id, [{ hold: true }]);
  await f.tool(f.sessions.get(lead.id), 'ponderosa_coordinate', { recipientAgentId: worker.id, text: 'Review the fixture' });
  await desktop.getByRole('button', { name: /^(?:Lead, Reviewer|Reviewer, Lead) are working$/ }).waitFor();
  f.plans.set(longWorker.id, [{ hold: true }]);
  await f.tool(f.sessions.get(lead.id), 'ponderosa_coordinate', { recipientAgentId: longWorker.id, text: 'Review the fixture too' });
  const allNames = desktop.getByRole('button', { name: /^(?=.*Lead)(?=.*Reviewer)(?=.*Longer Display Name).* are working$/ });
  await allNames.waitFor();
  const transcript = await desktop.getByRole('region', { name: 'Chat Messages' }).boundingBox();
  const pill = await allNames.boundingBox();
  assert.ok(pill.y + pill.height <= transcript.y + transcript.height, 'The pill overlays the transcript instead of reserving a row');

  const sample = (await detail()).messages.find(message => message.deliveryReceipts?.length);
  await phone.route(url => url.pathname === endpoint(live), async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const json = await response.json();
    json.providerFailureMessages = [{
      ...sample,
      deliveryReceipts: [{
        ...sample.deliveryReceipts[0], activationId: 'fixture-warning', state: 'failed',
        providerFailure: { category: 'unavailable', providerId: 'codex', runId: 'earlier-run', recovery: 'action_required' },
      }],
    }];
    await route.fulfill({ response, json });
  });
  await go(phone, chatPath(live));
  await phone.getByRole('button', { name: 'Codex is temporarily unavailable. Details' }).waitFor();
  const phoneWorking = phone.getByRole('button', { name: /^(?:Lead, Reviewer|Reviewer, Lead) \+1 are working$/ });
  await phoneWorking.waitFor();
  assert.ok(await phoneWorking.locator(':scope > span').first().evaluate(label => label.scrollWidth <= label.clientWidth));
  await phoneWorking.tap();
  const tooltip = phone.getByRole('tooltip');
  await tooltip.getByText(/Reviewer — Working/).waitFor();
  await tooltip.getByText(/Lead — Working/).waitFor();
  await tooltip.getByText(/Longer Display Name — Working/).waitFor();
  await desktop.setViewportSize({ width: 390, height: 900 });
  await desktop.getByRole('button', { name: /\+1 are working$/ }).waitFor();
  await desktop.setViewportSize({ width: 1328, height: 900 });
  await allNames.waitFor();

  const old = seed.messageIds[44];
  const oldLink = chatPath(history) + '?message=' + encodeURIComponent(old);
  await go(desktop, oldLink);
  const latest = desktop.locator('#master-message-' + seed.lastId);
  const historyWindowButton = desktop.getByRole('button', { name: 'Return to Latest', exact: true });
  await historyWindowButton.waitFor();
  assert.equal(await allNames.count(), 0);
  assert.equal(await latest.count(), 0);
  assert.equal(await desktop.getByRole('button', { name: 'Jump To Latest Message', exact: true }).count(), 0);
  await historyWindowButton.click();
  await latest.waitFor();
  assert.equal(new URL(desktop.url()).searchParams.has('message'), false);
  await desktop.reload();
  await latest.waitFor();
  assert.equal(await historyWindowButton.count(), 0);

  const reading = desktop.getByRole('region', { name: 'Chat Messages' });
  const read = () => reading.evaluate(element=>{
    const top=element.getBoundingClientRect().top;
    const rows=[...element.querySelectorAll('.chat-message-frame[id]')];
    const first=rows.find(row=>row.getBoundingClientRect().bottom>top);
    return {id:first?.id,offset:first?.getBoundingClientRect().top-top,top:element.scrollTop,rows:rows.length};
  });
  const releasePage=Promise.withResolvers(), cursorLoads=[];
  const historyRequests=origin+endpoint(history)+'*';
  await desktop.route(historyRequests, async route=>{
    const cursor=new URL(route.request().url()).searchParams.get('cursor');
    if(cursor){
      cursorLoads.push(cursor);
      await releasePage.promise;
    }
    return route.continue();
  });
  try {
    await until(async()=>(await read()).rows===100,'recent ordinary Chat transcript mounted');
    await reading.hover();
    await desktop.mouse.wheel(0,125-(await read()).top);
    await until(()=>cursorLoads.length===1,'ordinary Chat cursor requested');
    await desktop.mouse.wheel(0,510);
    await until(async()=>(await read()).top>500,'ordinary Chat reader moved during fetch');
    const before=await read();
    releasePage.resolve();
    await until(async()=>(await read()).rows===200,'actual server cursor applied in ordinary Chat');
    const after=await read();
    console.log(JSON.stringify({case:'ordinary-chat-cursor',before,after,requests:cursorLoads.length}));
    assert.equal(after.id,before.id);
    assert(Math.abs(after.offset-before.offset)<=2);
    assert.equal(cursorLoads.length,1);
  } finally {
    releasePage.resolve();
    await desktop.unroute(historyRequests);
  }

  await go(phone, '/manage/chats');
  const title = phone.getByRole('link', { name: longTitle, exact: true });
  await title.waitFor();
  const subtitle = title.locator('xpath=following-sibling::*[1]');
  assert.equal(await subtitle.evaluate(node => getComputedStyle(node).textOverflow), 'ellipsis');
  const archive = title.locator('xpath=../..').getByRole('button', { name: 'Archive', exact: true });
  const subtitleRect = await subtitle.boundingBox(), archiveRect = await archive.boundingBox();
  assert.ok(subtitleRect.x + subtitleRect.width <= archiveRect.x, 'Project subtitle stays outside the Archive button');
  await title.click();
  await phone.waitForURL(origin + chatPath(history));

  f.ok(await f.api('POST', endpoint(history) + '/archive', { stopRunIds: [] }));
  await go(desktop, oldLink);
  const archivedNotice = 'Archived Chat · read-only. Restore it from Manage Chats to send messages.';
  await desktop.getByText(archivedNotice, { exact: true }).waitFor();
  await desktop.locator('#master-message-' + old).waitFor();
  assert.equal(await desktop.getByRole('textbox', { name: 'Message', exact: true }).count(), 0);
  assert.equal(await desktop.getByRole('tab', { name: 'Agents', exact: true }).count(), 0);

  await go(phone, '/manage/chats');
  await phone.getByRole('button', { name: 'Archived Chats', exact: true }).click();
  await phone.getByRole('dialog', { name: 'Archived Chats' }).getByRole('button', { name: 'Open read-only' }).click();
  await phone.waitForURL(origin + chatPath(history));
  await phone.getByText(archivedNotice, { exact: true }).waitFor();
  await phone.locator('#master-message-' + seed.lastId).waitFor();
  assert.ok(f.ok(await f.api('GET', endpoint(history))).conversation.archivedAt, 'Opening preserves archive state');
  assert.deepEqual(errors, []);
  console.log('Passed working Agents, historical jump, read-only archive links, and mobile Manage Chats checks.');
} finally {
  await browser?.close();
  await f.dispose();
}
