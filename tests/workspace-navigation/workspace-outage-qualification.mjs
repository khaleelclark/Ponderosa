// Built product, disposable canonical data, and intercepted reads/SSE only.
// No DEV service interruption, external provider, action replay, or reload recovery.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
const {fixture,until}=await import('../shared/fixture.mjs');
const {chromium,webkit,devices}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const root=fileURLToPath(new URL('../../',import.meta.url));
const out=process.env.PONDEROSA_OUTAGE_EVIDENCE??await mkdtemp(path.join(tmpdir(),'ponderosa-workspace-outage-'));
await mkdir(out,{recursive:true});const rows=[];let browser,context,f;
const colorScheme=process.env.PONDEROSA_OUTAGE_THEME==='dark'?'dark':'light';
const connectionFeedback = /^(?:Reconnecting|Offline|.* Delayed|Workspace Update Details)$/i;
const quiet = async page => {
 assert.equal(await page.getByRole('button',{name:connectionFeedback}).count(),0,'No routine connection controls');
 assert.equal(await page.getByRole('dialog',{name:connectionFeedback}).count(),0,'No routine connection dialog');
 assert.equal(await page.locator('[aria-live], [role="status"], [role="alert"], .MuiSnackbar-root').filter({hasText:connectionFeedback}).count(),0,'No routine live announcement or toast');
};
const shellGeometry = page => page.evaluate(() => {
 const scope=window.__outageRoot??document;
 const header=scope.querySelector('[data-assistant-layout] > header')??scope.querySelector('[data-workspace-header]');
 const rect=node=>node.getBoundingClientRect().toJSON();
 const name=node=>{
  const label=node.getAttribute('aria-label')??node.textContent;
  // Run elapsed time legitimately changes while checking otherwise exact tab order.
  return label?.startsWith('Agent Status:') ? label.split(' · ').filter(part=>!/^\d+(?::\d{2}){1,2}$/u.test(part)).join(' · ') : label;
 };
 return header&&{header:rect(header),controls:[...header.querySelectorAll('button, a[href], [tabindex="0"]')]
  .filter(node=>node.getBoundingClientRect().height>0)
  .map(node=>({name:name(node),rect:rect(node)}))};
});
const save=()=>writeFile(path.join(out,'results.json'),JSON.stringify({rows,colorScheme,liveServiceInterrupted:false,realDevice:false},null,2)+'\n');
try{
 f=await fixture({webDist:process.env.PONDEROSA_OUTAGE_WEB_DIST??path.join(root,'apps/web/dist')});
 const chat=await f.createChat('Outage history'),agent=await f.createIdleAgent(chat,'Outage Agent');
 f.plans.set(agent.id,[{hold:true}]);await f.send(agent.id,'Canonical outage history');
 const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
 const branch=f.ok(await f.api('POST','/api/branches',{name:'Outage workflow',idempotencyKey:randomUUID()}));
 const branchChat=f.ok(await f.api('POST',`/api/branches/${branch.id}/chats`,{label:'Workflow Chat',defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
 f.ok(await f.api('POST','/api/branches/deploy',{chatId:'',branchId:branch.id,expectedVersionId:'',idempotencyKey:randomUUID(),definition:{schema:'ponderosa.branch.v1',name:branch.name,trigger:{kind:'manual'},entry:'script',steps:[{id:'script',kind:'script',runtime:'node',cwdRef:'workspace',timeoutMs:5000,source:"process.stdout.write('owned');"}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{workspace:f.root}}}));
 const origin=await f.listen();assert.equal(new URL(origin).hostname,'127.0.0.1');
 const views={chat:`/projects/${chat.projectId}/chats/${chat.id}`,agent:`/projects/${chat.projectId}/agents/${agent.id}`,assistant:'/assistant',workflow:`/branches?branch=${branch.id}`,executions:`/branches?branch=${branch.id}&tab=executions`,chats:`/branches?branch=${branch.id}&tab=chats&chat=${branchChat.id}`,settings:`/branches?branch=${branch.id}&tab=settings`};
 for(const engine of (process.env.PONDEROSA_OUTAGE_BROWSERS??'chromium').split(',')){
  browser=await(engine==='webkit'?webkit:chromium).launch({headless:true,...(engine==='webkit'?{executablePath:process.env.PONDEROSA_WEBKIT_PATH}:{executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']})});
  for(const size of (process.env.PONDEROSA_OUTAGE_SIZES??'1440,390').split(',').map(Number))for(const name of (process.env.PONDEROSA_OUTAGE_VIEWS??Object.keys(views).join(',')).split(',')){
   const row={engine,size,name,passed:false,errors:[],browserDiagnostics:[],consoleErrors:[],checks:[]};rows.push(row);let outage=false,gets=0,rejectSettings=false,settingWrites=0;const posts=[], affected=new Set();
   context=await browser.newContext({...(size===390&&engine==='webkit'?devices['iPhone 13']:{viewport:{width:size,height:size===390?844:962},isMobile:size===390,hasTouch:size===390}),serviceWorkers:'block',colorScheme});
   await context.addInitScript(()=>{const Original=EventSource;window.__outageSources=[];window.EventSource=class extends Original{constructor(...args){super(...args);window.__outageSources.push(this)}};});
   await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());assert.equal(url.origin,origin,'Only owned loopback traffic');
    if(rejectSettings&&request.method()!=='GET'&&/\/agents\/[^/]+$/.test(url.pathname)){settingWrites++;return route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:'Controlled settings rejection'})});}
    if(request.method()==='GET'&&url.pathname.startsWith('/api/')&&outage){gets++;affected.add(url.pathname);return route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:'Controlled proxy outage'})});}
    if(request.method()==='POST'&&url.pathname===`/api/branches/${branch.id}/executions`){posts.push(request.postDataJSON());return route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:'Controlled lost Run acknowledgement'})});}
    return route.continue();
   });
   const page=await context.newPage();page.setDefaultTimeout(20000);page.on('pageerror',error=>{
    // This exact native canvas diagnostic reproduces on clean C356 in healthy
    // and mocked-outage views. Retain it separately; never ignore app errors.
    if(engine==='webkit'&&name==='workflow'&&error.message==='ResizeObserver loop completed with undelivered notifications.')row.browserDiagnostics.push(error.message);else row.errors.push(error.message);
   });page.on('console',message=>{if(message.type()==='error')row.consoleErrors.push(message.text());});
   try{
    await page.goto(origin+views[name],{waitUntil:'domcontentloaded'});
    const editor=page.getByRole('textbox',{name:'Message',exact:true}).last();
    if(['chat','agent','assistant','chats'].includes(name)){
     await editor.waitFor();await editor.fill('Retained outage draft');
     await page.getByLabel('Choose Files',{exact:true}).last().setInputFiles({name:'retained-outage.txt',mimeType:'text/plain',buffer:Buffer.from('Owned synthetic attachment')});
     await page.getByRole('button',{name:'Remove retained-outage.txt',exact:true}).waitFor();
     await page.waitForTimeout(1500);
    }
    else await page.getByRole('heading',{name:branch.name,exact:true}).or(page.getByText(branch.name,{exact:true})).first().waitFor();
    await page.waitForTimeout(1500);
    if(await editor.count())await editor.evaluate(el=>{window.__outageEditor=el;window.__outageRoot=el.getRootNode();el.focus({preventScroll:true});});
    row.headerBefore=await shellGeometry(page);assert(row.headerBefore,'Real route header is mounted');
    row.before=await page.evaluate(()=>{const scope=window.__outageRoot??document;window.__outageTranscript=scope.querySelector('.chat-scroll-region');if(window.__outageTranscript)window.__outageTranscript.scrollTop=0;return {height:window.__outageTranscript?.clientHeight,scroll:window.__outageTranscript?.scrollTop,editor:Boolean(window.__outageEditor)};});
    outage=true;await page.evaluate(()=>{for(const source of window.__outageSources)if(source.readyState!==2)source.dispatchEvent(new Event('error'));document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('online'));});
    await until(()=>gets>0,'At least one affected read starts',10000);
    await page.waitForTimeout(8500);
    row.headerAfter=await shellGeometry(page);
    assert.deepEqual(row.headerAfter,row.headerBefore,'Routine outage leaves ordered header controls and geometry unchanged');
    await quiet(page);
    row.after=await page.evaluate(()=>({height:(window.__outageRoot??document).querySelector('.chat-scroll-region')?.clientHeight,scroll:(window.__outageRoot??document).querySelector('.chat-scroll-region')?.scrollTop,editor:window.__outageEditor===(window.__outageRoot??document).querySelector('[aria-label="Message"]'),transcript:window.__outageTranscript===(window.__outageRoot??document).querySelector('.chat-scroll-region'),alerts:[...document.querySelectorAll('[role="alert"]'),...(window.__outageRoot&&window.__outageRoot!==document?window.__outageRoot.querySelectorAll('[role="alert"]'):[])].filter(el=>el.getBoundingClientRect().height>0).map(el=>el.textContent),overflow:document.documentElement.scrollWidth>innerWidth}));
    assert.deepEqual(row.after.alerts,[],'no stacked derivative read alerts');assert(!row.after.overflow,'phone/desktop no horizontal clipping');
    if(row.before.editor){assert(row.after.editor&&row.after.transcript,'cached editor/transcript stay mounted');assert.equal(row.after.height,row.before.height,'outage does not squeeze transcript');assert.equal(row.after.scroll,row.before.scroll,'outage retains scroll');assert((await editor.innerText()).includes('Retained outage draft'));}
    if(row.before.editor) {
     assert(await editor.evaluate(el=>el.getRootNode().activeElement===el),'Outage leaves the composer focused');
     assert(await page.getByRole('button',{name:'Remove retained-outage.txt',exact:true}).isVisible(),'Outage retains the staged attachment');
    }
    await page.screenshot({path:path.join(out,`${engine}-${size}-${name}-outage.png`)});
    const recovered=page.waitForResponse(response=>affected.has(new URL(response.url()).pathname)&&response.request().method()==='GET'&&response.ok(),{timeout:25000});
    outage=false;await recovered;await quiet(page);row.checks.push('mocked outage and automatic successful read without reload, with stable cache/draft/header');
    if(name==='workflow'&&size===1440){
     await page.getByRole('button',{name:/^(?:Run Workflow|Run once)$/i}).first().click();let dialog=page.getByRole('region',{name:'Workflow inspector',exact:true});await dialog.getByLabel('Run Input',{exact:true}).fill('Protected run input');await dialog.getByRole('button',{name:/^(?:Run Workflow|Run once)$/i}).click();await dialog.getByRole('button',{name:'Retry Run Submission',exact:true}).waitFor();await dialog.getByRole('button',{name:'Back to workflow',exact:true}).click();
     await page.getByRole('button',{name:/^(?:Run Workflow|Run once)$/i}).first().click();
     dialog=page.getByRole('region',{name:'Workflow inspector',exact:true});
     assert.equal(await dialog.getByLabel('Run Input',{exact:true}).inputValue(),'Protected run input');
     assert(await dialog.getByLabel('Run Input',{exact:true}).isDisabled());
     await dialog.getByText(/Submission unconfirmed/).waitFor();
     await dialog.getByRole('button',{name:'Retry Run Submission',exact:true}).click();
     await until(()=>posts.length===2,'explicit exact Run retry');await page.waitForTimeout(200);
     assert.deepEqual(posts[0],posts[1]);await dialog.getByRole('button',{name:'Back to workflow',exact:true}).click();
     await page.waitForTimeout(350);const snack=page.locator('.MuiSnackbar-root').getByRole('button',{name:'Close'});if(await snack.count())await snack.click();row.checks.push('Run Close preserves unconfirmed input/key and retry guard');
    }
    if(name==='assistant'){
     const assistantRoot=page.locator('[data-assistant-layout]');assert(await assistantRoot.count(),'Assistant remains mounted after verified recovery');await assistantRoot.getByRole('button',{name:'Settings',exact:true}).click();const settings=page.getByRole('dialog').filter({has:page.locator('#output-app-settings-title')});await settings.getByLabel('Check Every (Minutes)',{exact:true}).fill('11');const model=settings.getByRole('combobox',{name:/^Model/}),previousModel=await model.innerText();await model.click();await page.getByRole('option',{name:previousModel.includes('Fixture')?'Provider Default':'Fixture',exact:true}).click();rejectSettings=true;await settings.getByRole('button',{name:'Save Model',exact:true}).click();
     await settings.locator('summary',{hasText:'Settings Action Needs Attention'}).waitFor();assert.equal(await settings.locator('[role="alert"]:not(.MuiSnackbar-root [role="alert"])').count(),0,'mutation recovery is compact, without a duplicate dialog banner');const snack=page.locator('.MuiSnackbar-root').filter({hasText:'Assistant Settings Not Saved'});await snack.waitFor();await page.keyboard.press('Escape');await snack.waitFor({state:'hidden'});assert.equal(await settings.getByLabel('Check Every (Minutes)',{exact:true}).inputValue(),'11','keyboard dismissal retains unsaved settings');assert(await settings.isVisible(),'closing feedback retains the settings draft');
     const isAssistantRead=response=>new URL(response.url()).pathname==='/api/branches/assistant'&&response.request().method()==='GET';
     rejectSettings=false;outage=true;
     const refusedRead=page.waitForResponse(response=>isAssistantRead(response)&&response.status()===502,{timeout:25000});
     await page.evaluate(()=>{
      for(const source of window.__outageSources)if(source.readyState!==2)source.dispatchEvent(new Event('error'));
      window.dispatchEvent(new Event('online'));
     });
     await refusedRead;await quiet(page);
     assert.equal(await settings.locator('[role="alert"]:not(.MuiSnackbar-root [role="alert"])').count(),0,'Automatic readback failure does not become a second action banner');
     assert.equal(await settings.getByLabel('Check Every (Minutes)',{exact:true}).inputValue(),'11','Failed readback retains the settings edit');
     const freshRead=page.waitForResponse(response=>isAssistantRead(response)&&response.ok(),{timeout:25000});
     outage=false;await freshRead;await quiet(page);
     assert.equal(settingWrites,1,'Read-only recovery never repeats the failed settings write');
     await settings.getByRole('button',{name:'Done',exact:true}).click();await settings.waitFor({state:'hidden'});
     row.checks.push('settings action uses shared snackbar and retains draft; automatic recovery never repeats mutation');

    }
    assert(gets<150,'bounded background and coordinated retry requests');assert.deepEqual(row.errors,[]);assert(!row.consoleErrors.some(message=>message.includes('Workspace surface failed')),'outage/recovery never substitutes the error boundary');assert(row.browserDiagnostics.length<=30,'native canvas diagnostics remain bounded');row.gets=gets;row.passed=true;
   }catch(error){row.error=error.stack??String(error);row.failureDom=await page.evaluate(()=>({reportTrace:window.__reportTrace,readTrace:window.__readTrace,path:location.pathname,assistant:document.querySelectorAll('[data-assistant-layout]').length,buttons:[...document.querySelectorAll('button[aria-label="Settings"]')].map(el=>{const parents=[];for(let p=el;p;p=p.parentElement)if(p.hasAttribute('aria-hidden'))parents.push({tag:p.tagName,id:p.id,hidden:p.getAttribute('aria-hidden')});return {text:el.textContent,rect:el.getBoundingClientRect().toJSON(),parents};}),dialogs:[...document.querySelectorAll('[role="dialog"]')].map(el=>({label:el.getAttribute('aria-label'),text:el.textContent?.slice(0,500)})),text:document.body.innerText.slice(0,2000)}));await page.screenshot({path:path.join(out,`${engine}-${size}-${name}-failure.png`),fullPage:true});}
   finally{await context.close();context=undefined;await save();console.log(`${row.passed?'PASS':'FAIL'} ${engine} ${size} ${name}${row.error?' '+row.error.split('\n')[0]:''}`);}
  }
  if(process.env.PONDEROSA_OUTAGE_INITIAL==='1')for(const name of ['chat','assistant','workflow','settings']){
   const row={engine,size:390,name:`${name}-initial`,passed:false,checks:[]};rows.push(row);let down=true;
   context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block',colorScheme});
   await context.route('**/*',route=>{const url=new URL(route.request().url());assert.equal(url.origin,origin);return down&&route.request().method()==='GET'&&url.pathname.startsWith('/api/')?route.fulfill({status:502,contentType:'application/json',body:JSON.stringify({error:'Controlled initial outage'})}):route.continue();});
   const page=await context.newPage();page.setDefaultTimeout(25000);
   try{
    await page.goto(origin+views[name],{waitUntil:'domcontentloaded'});await page.getByText(/Could Not Be Loaded/).first().waitFor();
    assert.equal(await page.getByText(/Could Not Be Loaded/).count(),1,'one contained no-cache unavailable view');assert.equal(await page.getByRole('alert').filter({hasText:'Controlled initial outage'}).count(),0,'no dependent initial error cascade');
    await quiet(page);await page.screenshot({path:path.join(out,`${engine}-390-${name}-initial.png`)});
    down=false;await page.getByText(/Could Not Be Loaded/).first().locator('..').getByRole('button',{name:/Retry/}).click();await page.getByText(/Could Not Be Loaded/).first().waitFor({state:'hidden'});row.passed=true;row.checks.push('fresh browser has one contained unavailable state, then recovers without reload');
   }catch(error){row.error=error.stack??String(error);await page.screenshot({path:path.join(out,`${engine}-390-${name}-initial-failure.png`),fullPage:true});}
   finally{await context.close();context=undefined;await save();console.log(`${row.passed?'PASS':'FAIL'} ${engine} initial ${name}`);}
  }
  if(process.env.PONDEROSA_OUTAGE_RESTART==='1'){
   context=await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block',colorScheme});const loaded=[];
   await context.route('**/*',route=>{assert.equal(new URL(route.request().url()).origin,origin);return route.continue();});
   for(const name of ['workflow','executions','chats','settings']){
    const page=await context.newPage();page.setDefaultTimeout(25000);await page.goto(origin+views[name],{waitUntil:'domcontentloaded'});await page.getByRole('button',{name:/^(?:Run Workflow|Run once)$/i}).first().waitFor();
    if(name==='chats'){await page.getByRole('textbox',{name:'Message',exact:true}).last().fill('Retained across owned restart');await page.waitForTimeout(1000);}
    await page.waitForTimeout(500);await page.evaluate(()=>{window.__retainedMain=document.querySelector('#main-content');window.__retainedEditor=document.querySelector('[aria-label="Message"]');});
    loaded.push({name,page,reconnected:page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/workspace/stream')&&response.status()===200,{timeout:35000})});
   }
   // Restart only this disposable fixture at the same loopback address.
   await f.reopen();assert.equal(await f.listen({host:'127.0.0.1',port:Number(new URL(origin).port)}),origin);
   for(const {name,page,reconnected} of loaded){
    const row={engine,size:390,name:`${name}-owned-restart`,passed:false,checks:[]};rows.push(row);
    try{await page.bringToFront();await reconnected;await page.waitForTimeout(1500);assert(await page.evaluate(()=>window.__retainedMain===document.querySelector('#main-content')),'same loaded client survives new server instance');assert.equal(await page.getByText(/Could Not Be Loaded/).count(),0);
     if(name==='chats'){assert(await page.evaluate(()=>window.__retainedEditor===document.querySelector('[aria-label="Message"]')));assert((await page.getByRole('textbox',{name:'Message',exact:true}).last().innerText()).includes('Retained across owned restart'));}
     await quiet(page);row.passed=true;row.checks.push('previously loaded owner/cache survives fixture restart and new SSE instance without reload');
    }catch(error){row.error=error.stack??String(error);await page.screenshot({path:path.join(out,`${engine}-390-${name}-restart-failure.png`),fullPage:true});}
    console.log(`${row.passed?'PASS':'FAIL'} ${engine} owned restart ${name}`);await save();
   }
   await context.close();context=undefined;
  }
  await browser.close();browser=undefined;
 }
 assert(rows.every(row=>row.passed),'Outage qualification failed; inspect results.json');
}finally{if(context)await context.close();if(browser)await browser.close();if(f)await f.dispose(false);await save();console.log(`Evidence: ${out}`);}
