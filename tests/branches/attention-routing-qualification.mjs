import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {AgentStore,WorkspaceStore} from '../../packages/agents/dist/index.js';
const {fixture,until}=await import('../shared/fixture.mjs');
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
let activeStore;
const f=await fixture({storeFactory:dir=>activeStore=new AgentStore(dir)});
let browser,web;
try{
 const post=async(url,body)=>f.ok(await f.api('POST',url,body,{'idempotency-key':randomUUID()}));
 const get=async(url)=>f.ok(await f.api('GET',url));
 const inboxApi='/api/branches/engine/notifications';
 const attentionApi=id=>'/api/branches/attention/'+id;
 const workflow=await post('/api/branches',{name:'Original workflow',idempotencyKey:randomUUID()});
 const other=await post('/api/branches',{name:'Current workflow',idempotencyKey:randomUUID()});
 const gateBranch=await post('/api/branches',{example:'approval',idempotencyKey:randomUUID()});
 const chat=await post(`/api/branches/${workflow.id}/chats`,{label:'Operations review Chat',defaultEngine:'codex'});
 const agent=await post(`/api/branches/engine/projects/${chat.projectId}/agents`,{
  title:'Operations review Agent',conversationId:chat.id,engine:'codex',idempotencyKey:randomUUID(),
 });
 const unrelatedAgent=await post(`/api/branches/engine/projects/${chat.projectId}/agents`,{
  title:'Unrelated Agent',conversationId:chat.id,engine:'codex',idempotencyKey:randomUUID(),
 });
 // Seed retired and older evidence offline. No provider runs are needed to
 // exercise these read and navigation paths.
 await f.shutdownProduct();
 const store=new AgentStore(f.dataDir),workspace=new WorkspaceStore(f.dataDir);
 const scope={branchId:workflow.id,projectId:chat.projectId,conversationId:chat.id,agentId:agent.id};
 function activation(label,old=false){
  const now=old?'2022-01-01T00:00:00.000Z':new Date().toISOString();
  const id=randomUUID();
  store.sqlite.prepare(`INSERT INTO agent_activations(id,project_id,agent_id,kind,priority,dispatch_policy,prompt_class,state,
    dedupe_key,payload_json,available_at,created_at,updated_at,scope_key,last_delivery_error)
    VALUES(?,?,?,'human_message',60,'steer_or_run','human','outcome_unknown',?,?,?,?,?,?,?)`)
   .run(id,chat.projectId,agent.id,label,'{}',now,now,now,'conversation:'+chat.id,label);
  return id;
 }
 function operational(category,recordId,reason,owner=scope){
  return workspace.createNotification({...owner,kind:'operational',severity:'attention',category,title:'Review Operations',
   body:reason,dedupeKey:randomUUID(),action:{kind:'open_agent',targetId:agent.id},
   workContext:{kind:'activation',recordId,state:'outcome_unknown',occurredAt:new Date().toISOString()},
  });
 }
 const olderId=activation('Older delivery',true);
 const older=operational('communication',olderId,'The older delivery still needs a review.');
 for(let i=0;i<205;i++)activation('Newer retained activation '+i);
 for(let i=0;i<192;i++)workspace.createNotification({
  branchId:workflow.id,kind:'operational',severity:'attention',title:'Retained review '+i,body:'Waiting for the operator.',
 });
 const missing=operational('communication',randomUUID(),'Removed record still needs review.');
 const deliveryId=activation('First delivery');
 const delivery=operational('communication',deliveryId,'The original delivery reason explains the missing required reply.');
 const contextId=activation('Context review');
 const context=operational('coordination',contextId,'This Chat changed models before the queued work could resume.');
 const secondId=activation('Second delivery');
 const second=operational('communication',secondId,'The second delivery reached a different uncertain attempt.',{...scope,projectId:'obsolete-project'});
 const noticeForDecision=decision=>workspace.createNotification({...scope,kind:'decision',category:'decision',severity:'attention',
  title:'Choose deployment window',body:decision.question,dedupeKey:'decision:'+decision.id,decision,
  action:{kind:'open_decision',targetId:decision.id},
 });
 const decision=workspace.createDecision({...scope,conversationId:undefined,runId:'retained-provider-run',mode:'choice',
  question:'Choose the exact deployment window',options:[{id:'window',label:'Use the reviewed window'}],blocking:true,allowOther:false,idempotencyKey:randomUUID()});
 const decisionNotice=noticeForDecision(decision);
 const closed=workspace.createDecision({...scope,runId:'retained-provider-run',mode:'choice',
  question:'Read the recorded deployment window',options:[{id:'window',label:'Review window A'}],blocking:true,allowOther:false,idempotencyKey:randomUUID()});
 const closedNotice=noticeForDecision(closed);
 workspace.resolveDecision(closed.id,{optionId:'window',respondedAt:new Date().toISOString()});
 // The current Chat owner differs from the branch saved on all the notices.
 workspace.close();
 store.close();
 await f.restartAfterProductShutdown();
 assert.equal(activeStore.sqlite.prepare('UPDATE conversations SET branch_id=? WHERE id=?').run(other.id,chat.id).changes,1);
 assert.equal((await get('/api/branches/contexts/'+chat.id)).branchId,other.id);
 const execution=await post(`/api/branches/${gateBranch.id}/executions`,{input:'Sample proposal',occurrenceKey:randomUUID()});
 const gate=await until(async()=>(await get('/api/branch-executions/'+execution.id)).gates.find(gate=>gate.state==='waiting'),'gate opened');
 const gateNotice=await until(async()=>(await get('/api/branches/home')).attention.items.find(item=>item.branchExecutionId===execution.id),'gate notification');
 for(const [item,id] of [[delivery,deliveryId],[context,contextId],[second,secondId],[older,olderId]]){
  const read=await get(attentionApi(item.id));
  assert.equal(read.target.focusId,'activation:'+id);
  assert.equal(read.target.branchId,other.id);
  assert.equal(read.reason,item.body);
 }
 assert.equal((await get(attentionApi(missing.id))).fallback.chatId,chat.id);
 assert.equal((await get(attentionApi(closedNotice.id))).state,'resolved');
 assert.equal((await get(attentionApi(gateNotice.id))).target.gateId,gate.id);
 assert.deepEqual(await get('/api/branches/engine/decisions?'+new URLSearchParams({
  id:decision.id,conversationId:chat.id,projectId:chat.projectId,
 })).then(items=>items.map(item=>item.id)),[decision.id]);
 const inboxPage=await get(inboxApi);
 assert.equal(inboxPage.items.find(item=>item.id===second.id)?.projectId,chat.projectId,'Current Project keeps the stale notice in the authorized inbox page');
 const before=inboxPage.openActionCount;
 assert.equal(before,199);
 const secondPage=await get(inboxApi+'?cursor='+encodeURIComponent(inboxPage.nextCursor));
 const fresh=[
  ...Array.from({length:2},(_,i)=>({...inboxPage.items.find(item=>item.title.startsWith('Retained review')),
   id:randomUUID(),title:'New unrelated notice '+i,createdAt:new Date().toISOString()})),
  ...inboxPage.items,...secondPage.items,
 ];
 assert.ok(secondPage.items.some(item=>item.id===older.id),'The target starts on page two');
 assert.ok(fresh.slice(200).some(item=>item.id===older.id),'Two newer alerts move the target to page three');
 const cursorFor=item=>Buffer.from(JSON.stringify({createdAt:item.createdAt,id:item.id,product:'branches'})).toString('base64url');
 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
 const viewports=[{width:1440,height:900},{width:390,height:844},{width:320,height:640}];
 const requestedWidth=process.env.PONDEROSA_ATTENTION_WIDTH;
 const selectedViewports=requestedWidth?viewports.filter(viewport=>String(viewport.width)===requestedWidth):viewports;
 assert.ok(selectedViewports.length,'Choose an attention fixture width of 1440, 390, or 320');
 for(const viewport of selectedViewports){
  const phone=viewport.width<400;
  const session=await browser.newContext({viewport,isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
  try{
   const page=await session.newPage();
   page.setDefaultTimeout(15_000);
   const writes=[];
   page.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if(!['GET','HEAD','OPTIONS'].includes(request.method())&&!['/notifications/active','/notifications/projection','/workspace/recent-resources/use'].some(suffix=>path.endsWith(suffix)))writes.push(path);
   });
   let fail,shifted=false,failSpill=false,roster='healthy',destinationFailure;
   let rosterReads=0,agentReads=0;
   const agentPath=`/api/branches/engine/agents/${agent.id}`;
   const rosterPath=`/api/branches/engine/projects/${chat.projectId}/agents`;
   const ownerPath=`/api/branches/contexts/${chat.id}`;
   const shiftedCursors=[];
   page.on('response',response=>{
    const pathname=new URL(response.url()).pathname;
    if(pathname===agentPath)console.log(`Exact Agent GET · ${response.status()} · ${roster}`);
   });
   await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==web.origin)return route.abort();
    if(url.pathname===rosterPath){
     rosterReads++;
     if(roster!=='healthy')return route.fulfill({json:roster==='empty'?[]:[unrelatedAgent]});
    }
    if(url.pathname===agentPath){
     agentReads++;
     if(destinationFailure==='retry')return route.fulfill({status:503,json:{error:'Controlled Agent read failure'}});
     if(destinationFailure==='missing')return route.fulfill({status:404,json:{error:'Agent removed'}});
     if(destinationFailure==='revoked')return route.fulfill({status:403,json:{error:'Agent access revoked'}});
     if(['agent','project','chat'].includes(destinationFailure)){
      const response=await route.fetch();
      const detail=await response.json();
      const field={agent:'id',project:'projectId',chat:'conversationId'}[destinationFailure];
      return route.fulfill({response,json:{...detail,agent:{...detail.agent,[field]:'foreign-fixture-owner'}}});
     }
    }
    if(url.pathname===ownerPath&&destinationFailure==='execution'){
     const response=await route.fetch();
     return route.fulfill({response,json:{...await response.json(),executionId:'other-execution'}});
    }
    if(shifted&&url.pathname===inboxApi){
     const cursor=url.searchParams.get('cursor');
     const offset=cursor?fresh.findIndex(item=>cursorFor(item)===cursor)+1:0;
     if(cursor){
      assert.ok(offset>0,'Restore used a cursor from the current inbox');
      shiftedCursors.push(cursor);
     }
     if(offset===200&&failSpill){
      failSpill=false;
      return route.fulfill({status:503,json:{error:'Controlled spill read failure'}});
     }
     const items=fresh.slice(offset,offset+100);
     return route.fulfill({json:{...inboxPage,items,openActionCount:before+2,
      nextCursor:offset+100<fresh.length?cursorFor(items.at(-1)):undefined}});
    }
    if(fail===url.pathname){fail=undefined;return route.fulfill({status:503,body:'Temporary fixture error'});}
    return route.continue();
   });
   const open=locator=>phone?locator.tap():locator.click();
   const card=id=>page.locator(`[data-home-attention="${id}"]`);
   const inbox=page.getByRole('dialog',{name:'Notifications',exact:true});
   const row=id=>inbox.locator(`[data-notification-id="${id}"]`);
   const home=async()=>{
    await page.goto(web.origin+'/branches',{waitUntil:'domcontentloaded'});
    const heading=page.getByRole('heading',{name:'Needs Attention',exact:true});
    await heading.or(inbox).first().waitFor();
    if(await inbox.isVisible())await open(inbox.getByRole('button',{name:'Close Notifications'}));
    await heading.waitFor();
   };
   const reason=page.getByRole('alert').filter({has:page.getByRole('heading',{name:'Why you’re here',exact:true})});
   const activity=id=>page.locator(`[id="agent-work-focus-activation:${id}"]`);
   const localPath=()=>new URL(page.url()).searchParams;
   async function check(item,locator){
    await locator.waitFor();
    const focusId=await locator.getAttribute('id');
    if(focusId?.startsWith('agent-work-focus-'))await page.waitForFunction(id=>document.activeElement?.id===id,focusId);
    assert.equal(localPath().get('attention'),item.id);
    assert.equal(localPath().get('branch'),item.id===gateNotice.id?gateBranch.id:other.id);
    if(item.body)await reason.getByText(item.body,{exact:true}).waitFor();
    assert.equal(await page.getByText('This resource is unavailable in this Project.',{exact:true}).count(),0);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   }
   // A fresh document per case prevents one roster projection from masking another.
   async function openDelivery(surface){
    await home();
    if(surface==='home')await open(card(delivery.id));
    else{
     await open(page.getByRole('button',{name:'View All',exact:true}));
     await open(row(delivery.id).getByRole('button',{name:'Open Activity',exact:true}));
    }
   }
   const deliveryFocus=activity(deliveryId);
   const unavailable=page.getByText(/This item is no longer available/);
   async function checkHidden(){
    assert.equal(await deliveryFocus.count(),0);
    assert.equal(await reason.getByText(delivery.body,{exact:true}).count(),0);
    assert.equal(await reason.getByRole('button',{name:/^Open (Chat|Workflow)$/}).count(),0);
   }
   for(const projection of ['healthy','empty','omits target']){
    roster=projection;
    for(const surface of ['home','notifications']){
     const beforeRoster=rosterReads,beforeAgent=agentReads;
     await openDelivery(surface);
     try{await check(delivery,deliveryFocus);}
     catch(error){throw Error(`Exact delivery failed · ${viewport.width} · ${projection} · ${surface}: ${await page.getByRole('alert').allTextContents()}`,{cause:error});}
     await page.reload({waitUntil:'domcontentloaded'});
     await check(delivery,deliveryFocus);
     assert.ok(rosterReads>beforeRoster&&agentReads>beforeAgent);
     await page.goBack();
     const selector=surface==='home'?'[data-home-attention]':'[data-notification-id]';
     await page.waitForFunction(({selector,id})=>document.activeElement?.closest(selector)?.getAttribute(selector.slice(1,-1))===id,{selector,id:delivery.id});
     console.log(`Exact delivery and Back · ${viewport.width} · ${projection} · ${surface}`);
    }
   }
   destinationFailure='retry';
   await openDelivery('home');
   const retryAgent=reason.getByRole('button',{name:'Try again',exact:true});
   await retryAgent.waitFor();
   await checkHidden();
   const retryUrl=page.url();
   destinationFailure=undefined;
   await open(retryAgent);
   await check(delivery,deliveryFocus);
   assert.equal(page.url(),retryUrl);
   destinationFailure='revoked';
   await unavailable.waitFor();
   await checkHidden();
   for(const failure of ['missing','agent','project','chat','execution']){
    destinationFailure=failure;
    await openDelivery('notifications');
    await unavailable.waitFor();
    await checkHidden();
   }
   destinationFailure=undefined;
   const direct=new URLSearchParams({branch:other.id,tab:'chats',chat:chat.id,
    workspace:`/projects/${chat.projectId}/agents/${agent.id}?view=technical&focus=${encodeURIComponent('activation:'+deliveryId)}`});
   await page.goto(web.origin+'/branches?'+direct);
   await deliveryFocus.waitFor();
   assert.equal(await reason.count(),0);
   console.log(`Agent read retry, access loss, owner mismatch, and direct link · ${viewport.width}`);
   roster='healthy';

   const items=[
    [decisionNotice,page.locator(`[id="decision:${decision.id}"]`)],
    [delivery,activity(deliveryId)],
    [context,activity(contextId)],
    [gateNotice,page.locator(`#branch-gate-${gate.id}`)],
    [second,activity(secondId)],
   ];
   for(const [item,destination] of items){
    await home();
    const article=card(item.id);
    if(item.id===delivery.id)await article.getByText('Operations review Agent · Operations review Chat',{exact:true}).waitFor();
    if(item.id===gateNotice.id)await article.getByText(/Review sample request/).waitFor();
    const homeScroll=page.locator('[data-branch-home-scroll]');
    const checkPhoneScroll=phone&&item.id===delivery.id;
    if(checkPhoneScroll){
     // Exercise a nonzero return position even when the compact Home fits on a taller phone.
     await page.setViewportSize({width:viewport.width,height:400});
     await homeScroll.evaluate(element=>element.scrollTop=80);
    }
    await card(item.id).scrollIntoViewIfNeeded();
    const homeTop=await homeScroll.evaluate(element=>element.scrollTop);
    if(!phone&&item.id===decisionNotice.id)await card(item.id).press('Enter');
    else await open(card(item.id));
    await check(item,destination);
    await page.reload({waitUntil:'domcontentloaded'});
    await check(item,destination);
    if(item.id===delivery.id){
     if(phone)assert.ok(homeTop>0,'Home scroll position is exercised on phones');
     await page.goBack();
     await page.waitForFunction(id=>document.activeElement?.dataset.homeAttention===id,item.id);
     assert.ok(Math.abs(await homeScroll.evaluate(element=>element.scrollTop)-homeTop)<=2,'Home scroll survives reload and Back');
     await page.goForward();
     await check(item,destination);
     if(checkPhoneScroll)await page.setViewportSize(viewport);
    }

    await home();
    if(item.id===context.id){
     if(phone)await open(page.getByRole('button',{name:'Open Workspace Navigation',exact:true}));
     await open(page.getByRole('button',{name:/^Branches notifications/}));
    }else await open(page.getByRole('button',{name:'View All',exact:true}));
    await open(row(item.id).getByRole('button',{name:'Open Activity',exact:true}));
    await check(item,destination);
    await page.goBack();
    await inbox.waitFor();
    await page.waitForFunction(id=>document.activeElement?.closest('[data-notification-id]')?.dataset.notificationId===id,item.id);
    if(item.id===delivery.id){
     await page.goForward();
     await inbox.waitFor({state:'hidden'});
     await check(item,destination);
     if(process.env.PONDEROSA_UI_EVIDENCE)await page.screenshot({path:`${process.env.PONDEROSA_UI_EVIDENCE}/attention-${viewport.width}.png`});
    }
    console.log(`Both entry points and return focus · ${viewport.width} · ${item.id}`);
   }

   if(viewport.width===1440){
    await home();
    fail=attentionApi(delivery.id);
    await open(card(delivery.id));
    await inbox.getByText('This item could not be loaded. Try again.',{exact:true}).waitFor();
    assert.equal(localPath().get('attention'),null);
    await open(inbox.getByRole('button',{name:'Try again'}));
    await check(delivery,activity(deliveryId));
    await home();
    await open(page.getByRole('button',{name:'View All',exact:true}));
    await open(row(missing.id).locator('[role="button"]').first());
    await inbox.getByText(/record may have been removed/).waitFor();
    await row(missing.id).waitFor();
    await open(inbox.getByRole('button',{name:'Open Chat',exact:true}));
    await page.waitForURL(url=>url.searchParams.get('chat')===chat.id);
    assert.equal(localPath().get('attention'),null);

    // The canonical redirect must also retain focus for an already-bookmarked
    // workspace path without an attention query.
    const stale=new URLSearchParams({branch:workflow.id,tab:'chats',chat:chat.id,
     workspace:`/projects/wrong-project/agents/${agent.id}?view=technical&focus=activation%3A${secondId}`});
    await page.goto(web.origin+'/branches?'+stale);
    await activity(secondId).waitFor();
    assert.equal(localPath().get('branch'),other.id);
    assert.match(localPath().get('workspace'),new RegExp(chat.projectId));

    await page.goto(web.origin+'/branches?'+new URLSearchParams({attention:closedNotice.id}));
    await page.getByText('Read the recorded deployment window',{exact:true}).last().waitFor();
    await page.getByText('Decision recorded',{exact:true}).waitFor();
    await page.getByText('Review window A',{exact:true}).waitFor();
   }
   for(const scenario of phone?['stable','shifted']:['stable','shifted','spill error']){
    shifted=false;
    shiftedCursors.length=0;
    await home();
    await open(page.getByRole('button',{name:'View All',exact:true}));
    assert.equal(await row(older.id).count(),0);
    await open(inbox.getByRole('button',{name:/^Load Older/}));
    const olderActivity=row(older.id).getByRole('button',{name:'Open Activity',exact:true});
    await olderActivity.scrollIntoViewIfNeeded();
    const inboxScroll=inbox.locator('.MuiDialogContent-root');
    const inboxTop=await inboxScroll.evaluate(element=>element.scrollTop);
    assert.ok(inboxTop>0);
    await open(olderActivity);
    await check(older,activity(olderId));
    shifted=scenario!=='stable';
    failSpill=scenario==='spill error';
    await page.reload({waitUntil:'domcontentloaded'});
    await check(older,activity(olderId));
    await page.goBack();
    if(scenario==='spill error'){
     await inbox.getByRole('alert').getByText('Controlled spill read failure',{exact:true}).waitFor();
     await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Close Notifications');
     assert.equal(await row(older.id).count(),0);
     assert.equal(shiftedCursors.length,2,'The failed spill is not retried automatically');
     await open(inbox.getByRole('button',{name:/^Load Older/}));
     await row(older.id).waitFor();
     assert.equal(shiftedCursors[2],shiftedCursors[1],'Manual loading can recover the failed page');
    }else{
     await row(older.id).waitFor();
     await page.waitForFunction(id=>document.activeElement?.closest('[data-notification-id]')?.dataset.notificationId===id,older.id);
     if(scenario==='stable'){
      assert.ok(Math.abs(await inboxScroll.evaluate(element=>element.scrollTop)-inboxTop)<=2,'Inbox scroll survives reload and Back');
     }else{
      assert.deepEqual(shiftedCursors,[cursorFor(fresh[99]),cursorFor(fresh[199])],'Restore loads each needed older page once');
      assert.ok(await row(older.id).evaluate(element=>{
       const row=element.getBoundingClientRect(),viewport=element.closest('.MuiDialogContent-root').getBoundingClientRect();
       return row.bottom>viewport.top&&row.top<viewport.bottom;
      }),'The shifted row is in view after focus');
     }
    }
    await page.goForward();
    await inbox.waitFor({state:'hidden'});
    await check(older,activity(olderId));
    console.log(`Inbox return · ${viewport.width} · ${scenario}`);
   }
   assert.deepEqual(writes,[]);
   console.log(`Attention Home and Notifications, exact follow-through, retries and history passed at ${viewport.width} × ${viewport.height}`);
  }finally{await session.close();}
 }
 await post('/api/branch-gates/'+gate.id+'/resolve',{commandKey:randomUUID(),expectedRevision:gate.revision,decision:'approve',choice:gate.choices[0]});
 await until(async()=> (await get(inboxApi)).openActionCount===before-1,'resolved gate removed from live actions');
 const receipt=await get(attentionApi(gateNotice.id));
 assert.equal(receipt.state,'resolved');
 assert.equal(receipt.receiptResult,'Approved');
 assert.equal(receipt.target.stepExecutionId,gate.stepExecutionId);

 assert.equal(activeStore.sqlite.prepare('UPDATE conversations SET branch_id=?,branch_execution_id=? WHERE id=?')
  .run(gateBranch.id,execution.id,chat.id).changes,1);
 assert.equal((await get(attentionApi(delivery.id))).target.executionId,execution.id);
 for(const viewport of selectedViewports){
  const session=await browser.newContext({viewport,hasTouch:viewport.width<400,serviceWorkers:'block'});
  try{
   const page=await session.newPage(),mutations=[];
   await page.route('**/*',route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==web.origin)return route.abort();
    if(!['GET','HEAD','OPTIONS'].includes(request.method())&&
      !['/notifications/active','/notifications/projection','/workspace/recent-resources/use'].some(suffix=>url.pathname.endsWith(suffix)))mutations.push(url.pathname);
    if(url.pathname===`/api/branches/engine/projects/${chat.projectId}/agents`)return route.fulfill({json:[]});
    return route.continue();
   });
   await page.goto(web.origin+'/branches?'+new URLSearchParams({attention:delivery.id}));
   await page.locator(`[id="agent-work-focus-activation:${deliveryId}"]`).waitFor();
   assert.equal(new URL(page.url()).searchParams.get('execution'),execution.id);
   await page.getByText('Read-only Agent history',{exact:true}).waitFor();
   assert.deepEqual(mutations,[]);
   console.log(`Exact execution-owned Agent history stays read-only · ${viewport.width}`);
  }finally{await session.close();}
 }
 assert.equal(activeStore.sqlite.prepare('UPDATE conversations SET branch_id=NULL,branch_execution_id=NULL WHERE id=?').run(chat.id).changes,1);
 const unavailable=await get(attentionApi(delivery.id));
 assert.equal(unavailable.state,'unavailable');
 assert.equal(unavailable.reason,undefined);
 assert.equal(unavailable.target,undefined);
 assert.equal(unavailable.fallback?.kind,'workflow');
 assert.equal((await get(inboxApi)).items.some(item=>item.id===delivery.id),false);
 const zoomEquivalent=await browser.newContext({viewport:{width:720,height:450},deviceScaleFactor:2,serviceWorkers:'block'});
 try{
  const page=await zoomEquivalent.newPage();
  await page.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
  await page.goto(web.origin+'/branches?'+new URLSearchParams({attention:gateNotice.id}),{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Why you’re here',exact:true}).locator('..').getByText(/^Review sample request · Approved/).waitFor();
  assert.equal(await page.getByRole('button',{name:'Approve',exact:true}).count(),0);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(process.env.PONDEROSA_UI_EVIDENCE)await page.screenshot({path:`${process.env.PONDEROSA_UI_EVIDENCE}/attention-200-percent-equivalent.png`});
  await page.goto(web.origin+'/branches?'+new URLSearchParams({attention:delivery.id}),{waitUntil:'domcontentloaded'});
  await page.getByText(/record may have been removed/).waitFor();
  assert.equal(await page.getByText(delivery.body,{exact:true}).count(),0,'Unavailable copy cannot reveal prior private reason');
  await page.getByRole('button',{name:'Open Workflow',exact:true}).click();
  await page.waitForURL(url=>url.searchParams.get('branch')===workflow.id);
 }finally{await zoomEquivalent.close();}
 console.log('Resolved gate receipt and count, unavailable fallback and 200%-equivalent layout passed');

}finally{
 await browser?.close();
 await web?.close();
 await f.dispose();
}
