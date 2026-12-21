import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fixture, until } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist', import.meta.url))});
let browser;
try {
  const kept = await f.createChat('Chat with changed assignments');
  const removed = await f.createChat('Idle reviewed Chat');
  const member = await f.createIdleAgent(kept, 'Current roster member');
  const createBatch = items => {
    const id = randomUUID();
    return f.api('POST','/api/workspace/chat-deletion-batches',{items},
      {'idempotency-key':id}).then(f.ok);
  };
  const last = id => until(async () => f.ok(await f.api('GET','/api/notifications')).items
    .find(item => item.dedupeKey === 'chat-deletion-batch:'+id), 'batch completion');
  const allRefused = await createBatch([{id:kept.id, expectedAgentIds:[]}]);
  assert.equal(allRefused.items[0].state,'refused');
  const firstNotice = await last(allRefused.id);
  assert.equal(firstNotice.kind,'operational');
  assert.match(firstNotice.body,/0 of 1 Chats removed/u);
  f.ok(await f.api('POST','/api/notifications/'+firstNotice.id+'/status',{status:'dismissed'}));

  const mixed = await createBatch([{id:kept.id, expectedAgentIds:[]},{id:removed.id, expectedAgentIds:[]}]);
  const notice = await last(mixed.id);
  assert.equal(notice.kind,'operational');
  assert.equal(notice.conversationId,kept.id);
  assert.deepEqual(notice.action,{kind:'open_conversation',targetId:kept.id});
  assert.match(notice.body,/1 of 2 Chats removed/u);
  const foreign = f.ok(await f.api('GET','/api/branches/engine/notifications'));
  assert.ok(!foreign.items.some(item=>item.id===notice.id));

  const origin = await f.listen();
  browser = await chromium.launch({channel:'chrome',args:['--no-sandbox']});
  const page = await browser.newPage({viewport:{width:1440,height:950},serviceWorkers:'block'});
  let deletionRequests = 0;
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  page.on('request',request=>{
    if(request.method()==='DELETE'||request.method()==='POST'&&new URL(request.url()).pathname.endsWith('/chat-deletion-batches')) deletionRequests++;
  });
  await page.goto(origin);
  const notifications = page.getByRole('button',{name:/^Notifications(?:,|$)/u});
  const panel = page.getByRole('dialog',{name:'Notifications'});
  const openReview = async () => {
    await notifications.click();
    await panel.getByRole("tab",{name:/^Needs Action/u}).click();
    await panel.locator(`[data-notification-id="${notice.id}"]`).getByRole('button',{name:'Review Chat Deletion',exact:true}).click();
  };
  await openReview();
  await page.waitForURL(url=>url.pathname.endsWith('/chats/'+kept.id));
  const review = page.getByRole('dialog').filter({has:page.getByRole('button',{name:'Delete permanently'})});
  await review.getByText(member.title,{exact:false}).waitFor();
  assert.equal(deletionRequests,0);
  const cancel = async () => {
    await review.getByRole('button',{name:'Cancel',exact:true}).click();
    await review.waitFor({state:'hidden'});
    assert.equal(deletionRequests,0);
  };
  await cancel();
  const joined = await f.createIdleAgent(kept, 'Added between reviews');
  const members = page.waitForResponse(response => response.ok() &&
    new URL(response.url()).pathname.endsWith('/conversations/'+kept.id+'/members'));
  await openReview();
  await members;
  await review.getByText(member.title,{exact:false}).waitFor();
  await review.getByText(joined.title,{exact:false}).waitFor();
  await cancel();

  await page.goBack();
  await page.waitForURL(url=>!url.pathname.endsWith('/chats/'+kept.id));
  await page.goForward();
  await page.waitForURL(url=>url.pathname.endsWith('/chats/'+kept.id));
  const chatLoaded = () => page.waitForFunction(title => document.title === title + ' · Ponderosa', kept.title);
  await chatLoaded();
  assert.equal(await review.count(),0);
  await page.reload();
  await chatLoaded();
  assert.equal(await review.count(),0);
  assert.equal(deletionRequests,0);
  assert.equal(f.ok(await f.api('GET','/api/conversations/'+kept.id+'/deletion')).state,'available');
  assert.equal(f.ok(await f.api('GET','/api/conversations/'+removed.id+'/deletion')).deleted,true);
  const beforeArchive = f.ok(await f.api('GET','/api/notifications')).openActionCount;
  await notifications.click();
  await panel.getByRole('tab',{name:`Needs Action (${beforeArchive})`,exact:true}).click();
  const row = panel.locator(`[data-notification-id="${notice.id}"]`);
  await row.getByRole('button',{name:'Review Chat Deletion',exact:true}).waitFor();
  assert.equal(f.ok(await f.api('POST','/api/conversations/'+kept.id+'/archive',{stopRunIds:[]})).archived,true);
  await panel.getByRole('tab',{name:`Needs Action (${beforeArchive - 1})`,exact:true}).waitFor();
  await row.waitFor({state:'hidden'});
  assert.equal(deletionRequests,0);
  console.log('The mixed action opened the exact Chat twice and fetched the changed roster. Cancel sent no deletion. History and reload did not replay the action. Archival cleared the open panel action count.');
} finally {
  await browser?.close();
  await f.dispose();
}
