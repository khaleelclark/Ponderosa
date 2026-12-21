// Compare this fixture against the same built renderer and Engine on each revision.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer,request as forward} from 'node:http';
import {setTimeout as pause} from 'node:timers/promises';
import {fixture,until} from '../shared/fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture({shareWorkspaceActivity:process.env.RATE_REVIEW_ONLY!=="authority",webDist:process.env.RATE_WEB_DIST??new URL('../../apps/web/dist',import.meta.url).pathname});
const activity='/api/workspace/directory/activity';
const stream='/api/workspace/stream';
const extendCooldown=process.env.RATE_REVIEW_ONLY==="staggered-extension";
const staggeredRetry=extendCooldown||process.env.RATE_REVIEW_ONLY==="staggered";
const cooldownKey='ponderosa.background-retry-after.v1';
let browser,gateway;
let inspect=()=>{},inspectResponse=()=>{},limitActivity,holdSnapshot,onActivitySnapshot;
const openStreams=new Map();

async function listen(upstream) {
 gateway=createServer(async (incoming,outgoing)=>{
  const url=new URL(incoming.url,upstream);
  const page=incoming.headers['x-fixture-page']??'shared';
  const row={page,method:incoming.method,path:url.pathname,at:Date.now()};
  let body;
  if(row.path===activity&&row.method==='POST'){
   const chunks=[];
   for await(const chunk of incoming)chunks.push(chunk);
   body=Buffer.concat(chunks);
   row.body=body.toString();
  }
  inspect(row);
  if(row.body&&limitActivity&&JSON.parse(row.body).conversationIds.includes(limitActivity.chatId)){
   const status=limitActivity.responses.shift();
   if(status===429){
    await pause(250);
    if(outgoing.destroyed)return;
    outgoing.writeHead(429,{'content-type':'application/json','Retry-After':'3'});
    return outgoing.end('{"error":"Controlled activity rate limit"}');
   }
   if(status===200){
    limitActivity.dispatched=true;
    await limitActivity.release;
    if(outgoing.destroyed)return;
   }
  }
  const snapshot=row.body&&holdSnapshot?.chatId&&JSON.parse(row.body).conversationIds.includes(holdSnapshot.chatId)
   ? holdSnapshot : undefined;
  if(snapshot){holdSnapshot=undefined;snapshot.page=page;}
  const backend=forward(url,{method:incoming.method,headers:incoming.headers},async response=>{
   inspectResponse(row,response.statusCode);
   if(snapshot||row.body&&onActivitySnapshot&&response.statusCode===200){
    const chunks=[];
    for await(const chunk of response)chunks.push(chunk);
    const bytes=Buffer.concat(chunks);
    if(snapshot){
     snapshot.captured.resolve(JSON.parse(bytes));
     await snapshot.release.promise;
    } else onActivitySnapshot?.(row,JSON.parse(bytes));
    if(!outgoing.destroyed){outgoing.writeHead(response.statusCode,response.headers);outgoing.end(bytes);}
    return;
   }
   outgoing.writeHead(response.statusCode,response.headers);
   response.pipe(outgoing);
   if(row.path===stream&&response.statusCode===200)openStreams.set(page,outgoing);
  });
  outgoing.once('close',()=>{
   if(openStreams.get(page)===outgoing)openStreams.delete(page);
   backend.destroy();
  });
  backend.on('error',()=>outgoing.destroy());
  if(body)backend.end(body);
  else incoming.pipe(backend);
 });
 await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));
 return 'http://127.0.0.1:'+gateway.address().port;
}

// Both queries retry the same 429. Delay the second tab's worker registration
// until the first signals readiness, without issuing a new lifecycle boundary.
async function staggerActivityRetry(page, leader) {
 await page.addInitScript(({isLeader,extend,key})=>{
  const channel=new BroadcastChannel('fixture-staggered-activity');
  const Worker=window.SharedWorker;
  let retried=false, waiting=false;
  const pending=[];
  channel.onmessage=({data})=>{
   if(data!=='first-ready')return;
   setTimeout(()=>{
    waiting=false;
    for(const dispatch of pending.splice(0))dispatch();
   },25);
  };
  window.SharedWorker=class extends Worker {
   constructor(...args){
    super(...args);
    const port=this.port,post=port.postMessage.bind(port);
    port.addEventListener('message',({data})=>{
     if(data?.status===429){retried=true;waiting=!isLeader;}
    });
    port.postMessage=(data,...extra)=>{
     if(retried&&data!=='cancel'&&waiting){
      pending.push(()=>post(data,...extra));
      return;
     }
     post(data,...extra);
     if(isLeader&&retried&&data==='ready'){
      retried=false;
      if(extend){
       window.fixtureExtendedUntil=Date.now()+1000;
       localStorage.setItem(key,String(window.fixtureExtendedUntil));
      }
      channel.postMessage('first-ready');
     }
    };
   }
  };
 },{isLeader:leader,extend:extendCooldown,key:cooldownKey});
}

async function visitRoute(page,path){
 await page.evaluate(path=>{
  history.pushState(null,'',path);
  dispatchEvent(new PopStateEvent('popstate'));
 },path);
}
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
 const origin=await listen(await f.listen());
 const chatPath='/projects/'+chat.projectId+'/chats/'+chat.id;
 for(const width of process.env.RATE_INJECT_ONLY||process.env.RATE_REVIEW_ONLY ? [] : [1365,390]){
  const context=await browser.newContext({viewport:{width,height:900},isMobile:width===390,hasTouch:width===390,serviceWorkers:'block'});
  const page=await context.newPage(),tab=await context.newPage();
  await page.setExtraHTTPHeaders({'x-fixture-page':'main'});
  await tab.setExtraHTTPHeaders({'x-fixture-page':'second'});
  const paths={},phases={},errors=[],timeline=[];
  let stage='ordinary';
  const started=Date.now();
  inspect=({page,method,path,at})=>{
   if(!path.startsWith('/api/'))return;
   const key=method+' '+path;
   paths[key]=(paths[key]??0)+1;
   (phases[stage]??={})[key]=(phases[stage][key]??0)+1;
   timeline.push({page,stage,elapsedMs:at-started,method,path});
  };
  inspectResponse=(row,status)=>{if(status===429)errors.push(row);};
  await page.goto(origin+chatPath);
  await message(page).waitFor();
  if(width===390)await page.getByRole('button',{name:'Open Workspace Navigation',exact:true}).click();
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
  await pause(3_000);
  stage='worker-completion-while-hidden';
  session.finish();
  await f.settled(agent.id);
  await pause(3_000);
  stage='return';
  await visibility(tab,true);
  await pause(6_000);
  stage='sse-disconnect';
  const connection=await until(()=>openStreams.get('second'),'second tab workspace SSE');
  const disconnectedAt=Date.now();
  connection.destroy();
  await until(()=>openStreams.get('second')&&openStreams.get('second')!==connection,'real second tab SSE reconnect');
  const sseReconnectMs=Date.now()-disconnectedAt;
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
  await tab.getByText('Nothing currently needs your attention.',{exact:true}).waitFor();
  await pause(6_000);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({width,total:Object.values(paths).reduce((a,b)=>a+b,0),paths,phases,timeline,sseReconnectMs}));
  await context.close();
 }
 if(["1","activity"].includes(process.env.RATE_REVIEW_ONLY)||staggeredRetry){
  const context=await browser.newContext({viewport:{width:1365,height:900},serviceWorkers:'block'});
  const first=await context.newPage(),second=await context.newPage();
  if(staggeredRetry)await Promise.all([staggerActivityRetry(first,true),staggerActivityRetry(second,false)]);
  await first.setExtraHTTPHeaders({"x-fixture-page":"activity-first"});
  await second.setExtraHTTPHeaders({"x-fixture-page":"activity-second"});
  const activityRequests=[];
  inspect=row=>{if(row.path===activity&&row.body&&JSON.parse(row.body).conversationIds.includes(chat.id))activityRequests.push(row);};
  const release=Promise.withResolvers();
  const badge=(page,name)=>page.getByRole('img',{name}).first();
  try {
   await Promise.all([first.goto(origin+chatPath),second.goto(origin+chatPath)]);
   await Promise.all([visibility(first,true),visibility(second,true)]);
   await Promise.all([badge(first,/1 idle, 0 unknown/).waitFor(),badge(second,/1 idle, 0 unknown/).waitFor()]);
   await pause(750);
   await until(()=>openStreams.has('activity-first')&&openStreams.has('activity-second'),'both activity feeds connected');
   await first.evaluate(key=>localStorage.setItem(key,String(Date.now()+1_500)),cooldownKey);
   activityRequests.length=0;
   limitActivity={chatId:chat.id,responses:[429,200],release:release.promise,dispatched:false};
   const held=await f.hold(agent.id);
   try {
    await until(()=>limitActivity.dispatched,'shared activity retry dispatch');
    assert.ok(activityRequests[1].at-activityRequests[0].at>=2_950,'activity honors Retry-After: '+JSON.stringify(activityRequests));
    assert.equal(activityRequests[0].body,activityRequests[1].body);
    if(extendCooldown){
     const extendedUntil=await first.evaluate(()=>window.fixtureExtendedUntil);
     assert.ok(extendedUntil>activityRequests[0].at&&activityRequests[1].at>=extendedUntil,
      'a newer deadline during collection must still cover the physical retry');
    }
    await pause(800);
    assert.equal(activityRequests.length,2,'one failed dispatch and one retry across both tabs: '+JSON.stringify(activityRequests));
    release.resolve();
    await Promise.all([badge(first,/1 working/).waitFor(),badge(second,/1 working/).waitFor()]);
    console.log(JSON.stringify({activity:{staggeredRetry,extendCooldown,dispatchesDuringChallenge:2,retryMs:activityRequests[1].at-activityRequests[0].at,bothTabsReadBack:true}}));

    const resumed=Promise.withResolvers();
    await pause(800);
    await first.evaluate(key=>localStorage.setItem(key,String(Date.now()+1_500)),cooldownKey);
    const beforeClose=activityRequests.length;
    limitActivity={chatId:chat.id,responses:[200],release:resumed.promise,dispatched:false};
    held.finish();
    await f.settled(agent.id);
    try {
     await until(()=>limitActivity.dispatched,'held workspace activity refresh');
     await first.close();
     resumed.resolve();
     await badge(second,/1 idle, 0 unknown/).waitFor();
     assert.equal(activityRequests.length,beforeClose+1,'a leaving tab does not cancel or duplicate the other subscription');
     console.log(JSON.stringify({activityAfterTabClose:{dispatches:1,remainingTabReadBack:true}}));
    } finally {resumed.resolve();}
   } finally {held.finish();await f.settled(agent.id);}
  } finally{
   release.resolve();
   limitActivity=undefined;
   await context.close();
  }

 }
 if(["1","boundary"].includes(process.env.RATE_REVIEW_ONLY)){
  const context=await browser.newContext({viewport:{width:1365,height:900},serviceWorkers:'block'});
  const first=await context.newPage(),second=await context.newPage();
  await first.setExtraHTTPHeaders({'x-fixture-page':'boundary-first'});
  await second.setExtraHTTPHeaders({'x-fixture-page':'boundary-second'});
  const badge=(page,name)=>page.getByRole('img',{name}).first();
  const freshSnapshots=[];
  onActivitySnapshot=(row,body)=>{
   const status=body.conversations[chat.id];
   if(status?.idleCount===1&&status.lastConfirmedAt)freshSnapshots.push({row,status});
  };
  const snapshot={chatId:chat.id,captured:Promise.withResolvers(),release:Promise.withResolvers()};
  try {
   await Promise.all([first.goto(origin+chatPath),second.goto(origin+chatPath)]);
   await Promise.all([visibility(first,true),visibility(second,true)]);
   await Promise.all([badge(first,/1 idle, 0 unknown/).waitFor(),badge(second,/1 idle, 0 unknown/).waitFor()]);
   const held=await f.hold(agent.id);
   try{
    await Promise.all([badge(first,/1 working/).waitFor(),badge(second,/1 working/).waitFor()]);
    await pause(800);
    await visibility(second,false);
    holdSnapshot=snapshot;
    f.ok(await f.api('PATCH','/api/agents/'+agent.id,{title:'Worker before boundary'}));
    const stale=await Promise.race([snapshot.captured.promise,pause(8_000).then(()=>{throw Error('Old activity snapshot did not dispatch');})]);
    assert.equal(stale.conversations[chat.id].runningCount,1);
    assert.equal(snapshot.page,'shared','the held snapshot used the worker');
    held.finish();
    await f.settled(agent.id);
    const afterMutation=Date.now();
    const oldStream=openStreams.get('boundary-second');
    oldStream?.destroy();
    await visibility(second,true);
    await until(()=>openStreams.get('boundary-second')&&openStreams.get('boundary-second')!==oldStream,'Tab B SSE reconnect');
    const fresh=await until(()=>freshSnapshots.find(({row})=>row.at>=afterMutation),'fresh activity response before releasing the old one',7_000);
    const expectedLabel=page=>page.getByRole('img',{name:new RegExp('1 idle, 0 unknown.*'+fresh.status.lastConfirmedAt.replace(/[.]/g,'\\.'))}).first();
    await expectedLabel(second).waitFor({timeout:5_000});
    console.log(JSON.stringify({heldBoundary:{oldWorking:1,tabBFreshIdle:1,freshResponseRendered:true}}));
   }finally{snapshot.release.resolve();held.finish();await f.settled(agent.id);}
  }finally{
   onActivitySnapshot=undefined;
   holdSnapshot=undefined;
   snapshot.release.resolve();
   await context.close();
  }
 }
 if(["authority","credentialed"].includes(process.env.RATE_REVIEW_ONLY)){
  const context=await browser.newContext({viewport:{width:1365,height:900},serviceWorkers:'block'});
  const first=await context.newPage(),second=await context.newPage();
  const credentialTransition=process.env.RATE_REVIEW_ONLY==='credentialed';
  const callers=new Set();
  await first.setExtraHTTPHeaders({'x-fixture-page':'authority-first'});
  await second.setExtraHTTPHeaders({'x-fixture-page':'authority-second'});
  inspect=row=>{if(row.body&&JSON.parse(row.body).conversationIds.includes(chat.id))callers.add(row.page);};
  try {
   await Promise.all([first.goto(origin+chatPath),second.goto(origin+chatPath)]);
   await Promise.all([visibility(first,true),visibility(second,true)]);
   const idle=page=>page.getByRole('img',{name:/1 idle, 0 unknown/}).first();
   await Promise.all([idle(first).waitFor(),idle(second).waitFor()]);
   if(credentialTransition){
    await until(()=>callers.has('shared'),'opted-in sharing before the session changes');
    const streamA=await until(()=>openStreams.get('authority-first'),'first authority stream');
    const streamB=await until(()=>openStreams.get('authority-second'),'second authority stream');
    await context.addCookies([{name:'fixture_operator',value:'controlled',url:origin}]);
    callers.clear();
    streamA.destroy();
    streamB.destroy();
    await until(()=>callers.has('authority-first')&&callers.has('authority-second'),'credentialed reconnect uses each tab');
   }
   assert.deepEqual(callers,new Set(['authority-first','authority-second']));
   console.log(JSON.stringify({unconfirmedAuthority:{credentialTransition,perTab:true,sharedDispatches:0}}));
  }finally{await context.close();}
 }
 if(["1","agent"].includes(process.env.RATE_REVIEW_ONLY)){
  const direct=await browser.newContext({viewport:{width:1365,height:900},serviceWorkers:'block'});
  const page=await direct.newPage();
  await page.setExtraHTTPHeaders({'x-fixture-page':'agent-direct'});
  const agentPath='/projects/'+chat.projectId+'/agents/'+agent.id;
  const detailPath='/api/agents/'+agent.id;
  const projectPath='/api/projects/'+chat.projectId;
  const observed=new Map();
  const observedAt=new Map();
  const hold=Promise.withResolvers();
  await page.addInitScript(({key})=>{
   localStorage.setItem(key,String(Date.now()+10_000));
  },{key:cooldownKey});
  const match=request=>[detailPath,projectPath].includes(new URL(request.url()).pathname);
  await page.route(url=>url.pathname===detailPath||url.pathname===projectPath,async route=>{
   const request=route.request();
   const url=new URL(request.url());
   const key=url.pathname+url.search;
   observed.set(key,request);
   observedAt.set(key,Date.now());
   if(url.pathname===projectPath)return route.continue();
   await hold.promise;
   await route.continue().catch(()=>{});
  });
  try {
   const started=Date.now();
   await page.goto(origin+agentPath);
   await until(()=>observed.size===3,'project, bounded Agent owner and Agent detail bypass active cooldown',4_000);
   const agentRequests=[...observed.values()].filter(request=>new URL(request.url()).pathname===detailPath);
   const cancelled=[];
   page.on('requestfailed',request=>{if(match(request))cancelled.push(request);});
   await visitRoute(page,'/');
   await until(()=>agentRequests.every(request=>cancelled.includes(request)),'in-place navigation aborts both Agent reads',4_000);
   assert.ok(Date.now()-started<8_000,'reads dispatch and cancel within the ten-second cooldown');
   hold.resolve();
   await visitRoute(page,agentPath);
   await message(page).waitFor();
   assert.equal(new URL(page.url()).pathname,agentPath);
   const renderedMs=Date.now()-started;
   assert.ok(renderedMs<9_000,'route renders before cooldown expires');
   await until(()=>openStreams.get('agent-direct'),'foreground Agent workspace stream connects',15_000);
   const refreshDeadline=Date.now()+2_500;
   await page.evaluate(({key,deadline})=>localStorage.setItem(key,String(deadline)),{key:cooldownKey,deadline:refreshDeadline});
   observedAt.clear();
   f.ok(await f.api('PATCH',detailPath,{title:'Rate fixture refreshed worker'}));
   const refreshedAt=await until(()=>[...observedAt].find(([key])=>key.startsWith(detailPath+'?'))?.[1],'invalidated Agent detail refresh',12_000);
   assert.ok(refreshedAt>=refreshDeadline,'cached Agent refresh observes cooldown');
   await page.getByText('Rate fixture refreshed worker',{exact:true}).first().waitFor();
   console.log(JSON.stringify({agent:{foregroundRoutes:3,cancelledAgentReads:agentRequests.length,renderedMs,refreshRespectedCooldown:true}}));
  }finally{hold.resolve();await direct.close();}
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
 gateway?.closeAllConnections();
 if(gateway)await new Promise(resolve=>gateway.close(resolve));
 await f.dispose();
}
