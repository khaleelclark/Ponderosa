// Compare this fixture against the same built renderer and Engine on each revision.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {setTimeout as pause} from 'node:timers/promises';
import {fixture,until} from '../shared/fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture({webDist:new URL('../../apps/web/dist',import.meta.url).pathname});
let browser;
const message=page=>page.getByLabel('Message',{exact:true});
async function visibility(page,visible) {
 await page.evaluate(state=>{
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>state?'visible':'hidden'});
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>!state});
  document.dispatchEvent(new Event('visibilitychange'));
 },visible);
}
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome'});
 const chat=await f.createChat('Rate fixture Chat');
 const agent=await f.createIdleAgent(chat,'Rate fixture worker');
 f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
 const origin=await f.listen();
 const chatPath='/projects/'+chat.projectId+'/chats/'+chat.id;
 for(const width of process.env.RATE_INJECT_ONLY ? [] : [1365,390]){
  const context=await browser.newContext({viewport:{width,height:900},isMobile:width===390,hasTouch:width===390,serviceWorkers:'block'});
  const page=await context.newPage(),tab=await context.newPage();
  const paths={},phases={},errors=[];
  let stage='ordinary';
  context.on('request',request=>{
   const url=new URL(request.url());
   if(url.origin!==origin||!url.pathname.startsWith('/api/'))return;
   const key=request.method()+' '+url.pathname;
   paths[key]=(paths[key]??0)+1;
   (phases[stage]??={})[key]=(phases[stage][key]??0)+1;
  });
  context.on('response',response=>{if(response.status()===429)errors.push(response.url());});
  await page.goto(origin+chatPath);
  await message(page).waitFor();
  if(width===390)await page.getByRole('button',{name:'Open Workspace Navigation',exact:true}).click();
  const activity='/api/workspace/directory/activity';
  await until(()=>paths['POST '+activity], 'Chat sidebar activity');
  if(width===390)await page.getByRole('button',{name:'Close Workspace Navigation',exact:true}).click();
  stage='idle';
  await pause(6_000);
  stage='active';
  const session=await f.hold(agent.id);
  await pause(6_000);
  stage='two-visible';
  await tab.goto(origin+chatPath);
  await message(tab).waitFor();
  await visibility(page,true);
  await visibility(tab,true);
  await pause(6_000);
  stage='hidden';
  await visibility(tab,false);
  session.finish();
  await f.settled(agent.id);
  await pause(6_000);
  stage='return';
  await visibility(tab,true);
  await pause(6_000);
  stage='agent';
  await tab.goto(origin+'/projects/'+chat.projectId+'/agents/'+agent.id);
  await message(tab).waitFor();
  await pause(2_000);
  stage='assistant';
  await page.goto(origin+'/assistant');
  await message(page).waitFor();
  await pause(6_000);
  stage='branches';
  await tab.goto(origin+'/branches');
  await tab.locator('main').first().waitFor();
  await pause(6_000);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({width,total:Object.values(paths).reduce((a,b)=>a+b,0),paths,phases}));
  await context.close();
 }
 if(process.env.RATE_INJECT_ONLY){
  const context=await browser.newContext({viewport:{width:1365,height:900},serviceWorkers:'block'});
  const page=await context.newPage();
  const endpoint='/api/conversations/'+chat.id;
  const detail=()=>f.api('GET',endpoint).then(f.ok);
  const seed='The last confirmed message stays visible.';
  const authoredSeed='#'+agent.handle+' '+seed;
  f.ok(await f.api('POST',endpoint+'/messages',{
   text:authoredSeed,idempotencyKey:'rate-seed',
   recipientAgentMentions:[{agentId:agent.id,projectId:chat.projectId,handle:agent.handle,currentHandle:agent.handle,currentTitle:agent.title}],
  }));
  await f.settled(agent.id);
  assert.ok((await detail()).messages.some(message=>message.text.includes(seed)));
  let failNextRead=true;
  const limitedAt=[],getAt=[];
  const responses=[];
  page.on('response',res=>{if(new URL(res.url()).pathname===endpoint)responses.push(res.status());});
  await page.route(url=>url.pathname===endpoint,async route=>{
   if(route.request().method()!=='GET')return route.continue();
   getAt.push(Date.now());
   if(!failNextRead)return route.continue();
   failNextRead=false;
   limitedAt.push(Date.now());
   await route.fulfill({status:429,headers:{'Retry-After':'2'},json:{error:'Controlled rate limit'}});
  });
  await page.goto(origin+chatPath);
  await page.getByText('Chat loading is temporarily limited. Retrying shortly.',{exact:true}).waitFor();
  await message(page).waitFor();
  assert.ok(getAt[1]-limitedAt[0]>=1_950,'First load honors Retry-After');
  const confirmed=page.getByText(seed,{exact:false}).first();
  await confirmed.waitFor();
  const draft='Keep this draft while a Chat read fails';
  await message(page).fill(draft);
  await page.getByLabel('Choose Files',{exact:true}).setInputFiles({
   name:'rate-draft.txt',mimeType:'text/plain',buffer:Buffer.from('controlled file bytes'),
  });
  const file=page.getByRole('button',{name:'Remove rate-draft.txt',exact:true});
  await file.waitFor();
  const readFailure=page.waitForResponse(res=>new URL(res.url()).pathname===endpoint&&res.status()===429);
  failNextRead=true;
  f.ok(await f.api('PATCH',endpoint,{title:'Rate fixture renamed'}));
  await readFailure;
  assert.equal(await message(page).textContent(),draft);
  assert.equal(await file.isVisible(),true);
  assert.equal(await confirmed.isVisible(),true);
  await page.waitForResponse(res=>new URL(res.url()).pathname===endpoint&&res.status()===200);
  // Target the existing Agent explicitly so the opening-Agent path is irrelevant.
  await file.click();
  await message(page).fill('#'+agent.handle+' '+draft);
  let writes=0;
  const postPaths=[];
  page.on('request',request=>{if(request.method()==='POST')postPaths.push(new URL(request.url()).pathname);});
  await page.route(url=>[endpoint+'/messages',endpoint+'/direct-messages'].includes(url.pathname),async route=>{
   if(route.request().method()!=='POST')return route.continue();
   writes++;
   const accepted=await route.fetch({maxRetries:0});
   assert.equal(accepted.ok(),true);
   await route.abort('failed');
  });
  const lostWrite=page.waitForEvent('requestfailed',{
   predicate:request=>request.method()==='POST'&&[endpoint+'/messages',endpoint+'/direct-messages'].includes(new URL(request.url()).pathname),
  });
  await page.getByRole('button',{name:'Send Message',exact:true}).click();
  try { await lostWrite; }
  catch(error) { throw new Error(`Lost acknowledgement was not observed. POSTs: ${postPaths.join(', ')}. View: ${(await page.locator('body').innerText()).slice(-900)}`,{cause:error}); }
  await page.goto('about:blank');
  const lostRead=page.waitForResponse(res=>new URL(res.url()).pathname===endpoint&&res.status()===429);
  const recoveredRead=page.waitForResponse(res=>new URL(res.url()).pathname===endpoint&&res.status()===200);
  failNextRead=true;
  await page.goto(origin+chatPath,{waitUntil:'domcontentloaded'});
  await lostRead;
  try { await recoveredRead; }
  catch(error) { throw new Error(`Chat read did not recover after reload. Responses: ${responses.join(', ')}. View: ${(await page.locator('body').innerText()).slice(-900)}`,{cause:error}); }
  await message(page).waitFor();
  assert.equal(writes,1,'No automatic repeat after ambiguous Send and limited reconciliation');
  assert.equal((await detail()).messages.filter(message=>message.text.includes(draft)).length,1);
  console.log(JSON.stringify({injected:{firstLoadRetryMs:getAt[1]-limitedAt[0],limitedReads:limitedAt.length,draftPreserved:true,attachmentPreserved:true,writes}}));
  await context.close();
 }
} finally {
 await browser?.close();
 await f.dispose();
}
