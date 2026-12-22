import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { AgentStore, CoordinationV3Store } from '@ponderosa/agents';
import { ownedChroma } from '../memory/portability-fixture.mjs';
import { fixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';

const engine = process.env.PONDEROSA_MOUNTED_BROWSER || 'chromium';
const width = Number(process.env.PONDEROSA_SCROLL_WIDTH || 390);
const prefix = '/api/branches/engine';
const webDist = process.env.PONDEROSA_SCROLL_WEB_DIST || new URL('../../apps/web/dist', import.meta.url).pathname;

test('Assistant keeps reading the same row through a native text reply and real cursor prepend', {timeout: 120_000}, async t => {
  let store, native, browser;
  const server = await fixture({
    webDist,
    storeFactory: root => (store = new AgentStore(root)),
    nativeAdapterForEngine: async root => (native = await inertCodex(root, {advertiseModels:true})).adapter,
    localMemoryForRoot: async root => ({
      chromaUrl: await ownedChroma(),
      collectionPrefix: 'assistant_scroll_native',
      modelDir: process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,
      stateDirectory: join(root, 'memory-policy'),
      provision: true,
    }),
  });
  const olderPages = Array.from({length:2}, () => ({
    received: Promise.withResolvers(),
    release: Promise.withResolvers(),
  }));
  t.after(async () => {
    for (const page of olderPages) page.release.resolve();
    await browser?.close();
    await server.dispose();
  });

  const {app:{agentId,chatId,projectId}} = server.ok(await server.api('POST','/api/branches/assistant',{initialize:true}));
  const coordination = new CoordinationV3Store(store.sqlite);
  const grantsPath = `${prefix}/local-memory/grants/${chatId}`;
  const grant = server.ok(await server.api('GET',grantsPath));
  if (!grant.readGlobal) {
    server.ok(await server.api('PUT',grantsPath,{readGlobal:true,expectedRevision:grant.revision}));
  }
  for (let i = 0; i < 118; i++) {
    const role = i % 2 ? 'user' : 'assistant';
    const text = 'History seed '+i+'\n\n'+'Variable height sentence. '.repeat(i % 7 * 5 + 1);
    const eventId = randomUUID();
    const createdAt = new Date(1700000000000 + i * 10).toISOString();
    const sender = role === 'user' ? {kind:'user',userId:'local-operator'} : {kind:'agent',agentId};
    store.appendCommunicationEvent({schemaVersion:2,eventId,projectId,conversationId:chatId,sender,
      intent:'user_dm',audience:{kind:'user_agent',userId:'local-operator',agentId},text,createdAt});
    store.appendEvent(agentId,{type:'communication_projection',communicationEventId:eventId,text,role},createdAt);
    assert(store.appendConversationMessage(chatId,{text,role},role === 'assistant' ? agentId : undefined,'main',undefined,undefined,eventId));
  }

  const origin = await server.listen({host:'127.0.0.1',port:0});
  const browserType = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core')[engine];
  browser = await browserType.launch({executablePath:engine === 'webkit' ? process.env.PONDEROSA_WEBKIT_PATH
    : process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const page = await browser.newPage({viewport:{width,height:800},hasTouch:width < 600,
    isMobile:width < 600 && engine === 'chromium',serviceWorkers:'block'});
  const region = page.locator('.chat-scroll-region');
  const cursors = [];
  await page.route('**/api/**',async route => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get('cursor');
    if (url.pathname !== `${prefix}/agents/${agentId}` || !cursor) return route.continue();
    const gate = olderPages[cursors.length];
    cursors.push(cursor);
    if (!gate) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    gate.received.resolve({status:response.status(),count:body.messages?.length,next:body.history?.cursor});
    await gate.release.promise;
    return route.fulfill({response});
  });

  await page.goto(origin+'/assistant');
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const sample = () => region.evaluate(el => {
    const y = el.getBoundingClientRect().top;
    const rows = el.querySelectorAll('.chat-message-frame[id]');
    const row = Array.from(rows).find(node => node.getBoundingClientRect().bottom > y);
    return {id:row?.id,offset:row?.querySelector('.chat-message-body')?.getBoundingClientRect().top-y,
      top:el.scrollTop,count:rows.length};
  });
  const moveTo = (top, delayed = false) => region.evaluate(async (el,{top,delayed}) => {
    el.dispatchEvent(new WheelEvent('wheel',{deltaY:top-el.scrollTop}));
    if (delayed) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => setTimeout(resolve, 900));
    }
    el.scrollTop = top;
  },{top,delayed});
  const first = 'Native text before reading.';
  const second = ' Native text while the response is held.';
  const third = ' Native text after the older page.';
  const findText = text => page.waitForFunction(value => Array.from(document.querySelectorAll('.chat-scroll-region article'))
    .some(row => row.textContent.includes(value)),text);
  await findText('History seed 117');
  const accepted = page.waitForResponse(response => response.url().endsWith(`${prefix}/agents/${agentId}/messages`)
    && response.request().method() === 'POST');
  await page.getByLabel('Message',{exact:true}).fill('Reply while older history is loading.');
  await page.getByRole('button',{name:'Send Message',exact:true}).click();
  assert.equal((await accepted).status(),202);
  const {communicationEventId:sourceId} = await (await accepted).json();
  const statusPath = `${prefix}/conversations/${chatId}/reply-streams/${encodeURIComponent(sourceId)}/${agentId}`;
  const status = async () => server.ok(await server.api('GET',statusPath));
  await until(async () => (await native.requests()).filter(row => row.method === 'turn/start').length === 1,'inert native turn',20_000);
  const run = await until(() => {
    const active = coordination.activeAgentRun(agentId);
    return active && coordination.latestAcknowledgedPromptInjection(active.id) && active;
  },'acknowledged native input');
  await native.replyFragment('start','');
  try {
    await until(async () => (await status()).reply?.itemId,'host binds native item');
  } catch (error) {
    t.diagnostic(JSON.stringify({status:await status(),events:store.readEvents(agentId)
      .filter(row => row.event.executionId === run.id).map(row => row.event.type)}));
    throw error;
  }
  await native.replyFragment('delta',first);
  await findText(first);
  const {reply,memoryExposure} = await status();
  assert.equal(reply.text,first);
  assert.equal(memoryExposure.state,'valid');
  assert.equal((await server.detail(agentId,prefix)).messages.some(row => row.text === first),false);

  await moveTo(120);
  await until(() => cursors.length === 1,'mounted scroll requested real cursor');
  const older = await olderPages[0].received.promise;
  assert.equal(older.status,200);
  assert(older.count > 0);
  await moveTo(650);
  await frame();
  const before = await sample();
  assert(before.top > 500);
  const checkAnchor = async phase => {
    await frame();
    const after = await sample();
    const drift = after.offset - before.offset;
    t.diagnostic(JSON.stringify({phase,engine,width,before,after,drift,cursors,older}));
    assert.equal(after.id,before.id);
    assert(Math.abs(drift) <= 2);
  };
  await native.replyFragment('delta',second);
  await findText(first+second);
  await checkAnchor('stream-painted-while-page-held');
  assert.equal((await sample()).count,before.count);
  olderPages[0].release.resolve();
  await until(async () => (await sample()).count > before.count,'held real cursor mounted');
  await native.replyFragment('delta',third);
  const final = first+second+third;
  await findText(final);
  await checkAnchor('stream-painted-after-prepend');
  await native.replyFragment('complete',final);
  const detail = await server.settled(agentId,[],prefix);
  const published = detail.messages.filter(row => row.replyStream?.sourceId === sourceId);
  assert.equal(published.length,1);
  assert.equal(published[0].text,final);
  assert.equal(published[0].replyStream.streamId,reply.streamId);
  await page.waitForFunction(({id,final}) => document.getElementById(id)?.textContent.includes(final),
    {id:`message-${published[0].id}`,final});
  await checkAnchor('canonical-handoff');
  assert.equal(await region.getByText(final,{exact:true}).count(),1);
  assert.equal(cursors.length,1);
  assert.equal((await native.requests()).filter(row => row.method === 'turn/start' || row.toolResponse).length,1,
    'the native reply publishes from one provider turn without any tool response');

  await moveTo(120,true);
  try {
    await until(() => cursors.length === 2,'later deliberate scroll requested the next real cursor');
  } catch (error) {
    t.diagnostic(JSON.stringify({phase:'later-real-cursor-timeout',engine,width,at:await sample(),cursors}));
    throw error;
  }
  const next = await olderPages[1].received.promise;
  assert.equal(cursors[1],older.next);
  assert.equal(next.status,200);
  assert(next.count > 0);
  await frame();
  const beforeLater = await sample();
  olderPages[1].release.resolve();
  await until(async () => (await sample()).count > beforeLater.count,'later real cursor mounted');
  await frame();
  const afterLater = await sample();
  const drift = afterLater.offset - beforeLater.offset;
  t.diagnostic(JSON.stringify({phase:'later-real-cursor',engine,width,before:beforeLater,after:afterLater,drift,cursors,next}));
  assert.equal(afterLater.id,beforeLater.id);
  assert(Math.abs(drift) <= 2);
  assert.equal(cursors.length,2);
});
