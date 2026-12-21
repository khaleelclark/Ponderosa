import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {fixture,until} from '../shared/fixture.mjs';

const {chromium} = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const f = await fixture({webDist: fileURLToPath(new URL('../../apps/web/dist', import.meta.url))});
let browser;
try {
  const chat=await f.createChat('Reply Review Fixture'), agent=await f.createIdleAgent(chat,'Silent Reviewer');
  const marker='Unanswered fixture '+randomUUID();
  f.plans.set(agent.id,Array.from({length:8},()=>({run:async()=>{}})));
  const message=await f.send(agent.id,marker);
  const receipts=async()=>f.ok(await f.api('POST','/api/conversations/'+chat.id+'/message-delivery-receipts',{
    communicationEventIds:[message.communicationEventId],activationIds:[],
  })).items.flatMap(item=>item.deliveryReceipts);
  const exhausted=await until(async()=> (await receipts()).find(row=>row.state==='retry_exhausted'),'required reply exhaustion',15000);
  const origin=await f.listen();
  browser=await chromium.launch({executablePath:process.env.PONDEROSA_CHROME_PATH ?? '/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
  const page=await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'});
  await page.route('**/*', route=>{assert.equal(new URL(route.request().url()).origin,origin);return route.continue();});
  await page.goto(origin+'/projects/'+chat.projectId+'/agents/'+agent.id+'?view=chat');
  const bell=page.getByRole('button',{name:/^Notifications(?:,|$)/});
  await bell.click();
  const dialog=page.getByRole('dialog',{name:'Notifications'});
  const row=dialog.locator('[data-notification-id]').filter({hasText:'Reply needs review'});
  await row.getByText('No reply was published.',{exact:true}).waitFor();
  await row.getByRole('button',{name:'Retry',exact:true}).waitFor();
  await row.getByRole('button',{name:'Open Activity',exact:true}).waitFor();
  const screenshot = process.env.PONDEROSA_REPLY_REVIEW_SCREENSHOT;
  if (screenshot) await page.screenshot({path:screenshot});
  await row.getByRole('button',{name:'Cancel reply',exact:true}).click();
  await row.waitFor({state:'hidden'});
  const [cancelled]=await receipts();
  assert.equal(cancelled.activationId,exhausted.activationId);
  assert.equal(cancelled.state,'cancelled');
  assert.equal(cancelled.replyRecoveryCancelled,true);
  await dialog.getByRole('button',{name:'Close Notifications'}).click();
  await page.reload();
  await page.getByText('Reply cancelled',{exact:true}).waitFor();
  await bell.click();
  await dialog.getByRole('tab',{name:'Needs Action (0)'}).waitFor();
  assert.equal(f.turns.filter(turn=>turn.agentId===agent.id).length,6);
  console.log('PASS exact reply review, scoped Retry and Cancel reply, Activity, cancellation after reload, Needs Action cleared, no extra turns', screenshot);
} finally {
  try { await browser?.close(); } finally { await f.dispose(); }
}
