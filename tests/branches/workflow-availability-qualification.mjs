// Run against the built web and server bundles. PONDEROSA_AVAILABILITY_WIDTH selects the viewport.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';
const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const {fixture,until}=await import('../shared/fixture.mjs');
const f=await fixture();
let web,browser;
try {
 const owner=f.ok(await f.api('POST','/api/branches',{name:'Mobile actions review',idempotencyKey:randomUUID()}));
 const path='/api/branches/'+owner.id;
 const definition={schema:'ponderosa.branch.v1',name:owner.name,entry:'review',trigger:{kind:'manual'},controls:[],edges:[],
  steps:[{kind:'human_gate',id:'review',prompt:'Review the result',editable:false}],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
 const branch=f.ok(await f.api('POST','/api/branches/deploy',{branchId:owner.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
   definition,bindings:{agents:{},directories:{}}}));
 const run=f.ok(await f.api('POST',path+'/executions',{input:'Proposal',occurrenceKey:randomUUID(),expectedVersionId:branch.versionId}));
 const readRun=()=>f.api('GET','/api/branch-executions/'+run.id).then(f.ok);
 const gate=await until(async()=>(await readRun()).gates.find(g=>g.state==='waiting'),'waiting gate');
 web=await serveFixture(f);
 browser=process.env.PONDEROSA_MOUNTED_BROWSER==='webkit'
  ?await webkit.launch({executablePath:process.env.PONDEROSA_WEBKIT_PATH})
  :await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']});
 const width=Number(process.env.PONDEROSA_AVAILABILITY_WIDTH??390), phone=width<600;
 const context=await browser.newContext({viewport:{width,height:844},isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
 const page=await context.newPage();
 page.setDefaultTimeout(12000);
 page.on('pageerror',error=>console.log(JSON.stringify({pageError:error.message,stack:error.stack,url:page.url()})));
 page.on('requestfailed',request=>{if(request.url().includes('/api/'))console.log(JSON.stringify({requestFailed:request.url(),reason:request.failure()?.errorText}));});
 const writes=[];
 const refusal=Promise.withResolvers();
 const readBranch=()=>f.api('GET',path).then(f.ok);
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin!==web.origin)return route.abort();
  if(request.method()==='PUT'&&url.pathname===path+'/availability'){
   writes.push(request.postDataJSON().enabled);
   if(writes.length===1){
    await refusal.promise;
    return route.fulfill({status:409,json:{error:'Controlled disable refusal'}});
   }
  }
  return route.continue();
 });
 await page.goto(web.origin+'/branches?branch='+owner.id);
 const overflow=page.getByRole('button',{name:'Workflow Actions',exact:true});
 const menu=page.getByRole('menu',{name:'Workflow Actions',exact:true});
 const activate=locator=>phone?locator.tap():locator.click();
 const openMenu=async()=>{if(!await menu.isVisible()){await activate(overflow);await menu.waitFor();}};
 const available=phone?menu.getByRole('menuitemcheckbox',{name:'Workflow enabled',exact:true}):page.getByRole('switch',{name:'Workflow availability',exact:true});
 const inspector=page.getByRole(phone?'dialog':'region',{name:'Workflow inspector',exact:true});
 const beginDisable=async()=>{if(phone)await openMenu();await activate(available);await inspector.getByText(/Disabling blocks new manual and automatic runs/).waitFor();};
 await openMenu();
 const items=await menu.getByRole('menuitem').allTextContents();
 assert.ok(items.includes('Provider Usage')||!phone,'Compact menu keeps Provider Usage');
 console.log(JSON.stringify({width,items}));
 if(phone){
  await activate(menu.getByRole('menuitem',{name:'Provider Usage',exact:true}));
  const closeUsage=page.getByRole('button',{name:'Close Provider Usage',exact:true});
  await closeUsage.waitFor();await activate(closeUsage);await closeUsage.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Workflow Actions');
 }else{await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});}
 const header=page.locator('[data-workspace-header]');
 const headerHeight=(await header.boundingBox()).height;
 const confirm=inspector.getByRole('button',{name:'Disable workflow',exact:true});
 const back=inspector.getByRole('button',{name:'Back to workflow',exact:true});
 await beginDisable();
 await activate(back);
 await inspector.waitFor({state:'hidden'});
 assert.deepEqual(writes,[],'Cancel sends no write');
 await beginDisable();
 const response=page.waitForResponse(result=>result.url().endsWith(path+'/availability')&&result.request().method()==='PUT');
 await activate(confirm);
 const saving=(phone?inspector:header).getByText('Saving availability…',{exact:true});
 await saving.waitFor();
 assert.equal(await menu.isVisible(),false);
 if(phone){
  assert.equal(await back.isDisabled(),true);
  await saving.dispatchEvent('click');
  await page.keyboard.press('Escape');
  assert.equal(await inspector.isVisible(),true,'Escape cannot dismiss the pending confirmation');
 }else assert.equal(await inspector.isVisible(),false);
 assert.deepEqual(writes,[false]);
 assert.equal((await readBranch()).enabled,true);
 refusal.resolve();
 assert.equal((await response).status(),409);
 const error=(phone?inspector:header).getByRole('alert').filter({hasText:'Controlled disable refusal'});
 await error.waitFor();
 assert.equal(await menu.isVisible(),false);
 assert.equal((await readBranch()).enabled,true);
 assert.equal(await page.getByRole('alert').filter({hasText:'Controlled disable refusal'}).count(),1);
 if(phone)assert.equal((await header.boundingBox()).height,headerHeight);
 if(!phone){
  assert.equal(await available.isChecked(),true);
  await beginDisable();
 }
 await confirm.press('Enter');
 await inspector.waitFor({state:'hidden'});
 assert.deepEqual(writes,[false,false]);
 if(phone)await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Workflow Actions');
 console.log(JSON.stringify({width,case:phone?'visible pending, 409, same-surface retry, and focus return':'visible desktop feedback and retry',writes,headerHeight}));
 await until(async()=>f.ok(await f.api('GET',path)).enabled===false,'disabled workflow');
 const blocked=await f.api('POST',path+'/executions',{input:'Blocked',occurrenceKey:randomUUID(),expectedVersionId:branch.versionId});
 assert.equal(blocked.status,400);
 assert.equal((await readRun()).execution.state,'waiting');
 f.ok(await f.api('POST','/api/branch-gates/'+gate.id+'/resolve',{commandKey:randomUUID(),expectedRevision:gate.revision,decision:'approve'}));
 const terminal=await until(async()=>{const r=await readRun();return r.execution.state==='completed'||r.execution.state==='succeeded'?r.execution.state:undefined},'run completed while disabled');
 assert.equal(f.ok(await f.api('GET',path)).enabled,false);
 console.log(JSON.stringify({width,case:'running work completed while disabled',terminal,rejectedNew:blocked.status,writes}));
 if(phone){
  const target=f.ok(await f.api('POST','/api/branches',{name:'Second availability workflow',idempotencyKey:randomUUID()}));
  f.ok(await f.api('POST','/api/branches/deploy',{branchId:target.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
   definition:{...definition,name:target.name},bindings:{agents:{},directories:{}}}));
  const sourceUrl=web.origin+'/branches?branch='+owner.id;
  const targetUrl=web.origin+'/branches?branch='+target.id;
  const settingsUrl=sourceUrl+'&settings=general';
  for(const scenario of ['settings and Forward','declined navigation and dismissal','late success with newer confirmation']){
   const view=await context.newPage();
   view.setDefaultTimeout(12000);
   const inspector=view.getByRole('dialog',{name:'Workflow inspector',exact:true});
   const button=(name,surface=view)=>surface.getByRole('button',{name,exact:true});
   const menu=view.getByRole('menu',{name:'Workflow Actions',exact:true});
   const row=menu.getByRole('menuitemcheckbox',{name:'Workflow enabled',exact:true});
   const confirm=button('Disable workflow',inspector),back=button('Back to workflow',inspector);
   const error='Late source refusal';
   const saving=inspector.getByText('Saving availability…',{exact:true});
   const release=Promise.withResolvers();
   const written=[],prompts=[];
   const newer=scenario==='late success with newer confirmation';
   const decline=scenario==='declined navigation and dismissal';
   await f.api('PUT',path+'/availability',{enabled:true}).then(f.ok);
   view.on('dialog',dialog=>{
    prompts.push(dialog.type());
    return decline?dialog.dismiss():dialog.accept();
   });
   await view.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==web.origin)return route.abort();
    if(request.method()==='PUT'&&url.pathname.endsWith('/availability')){
     written.push([url.pathname,request.postDataJSON()]);
     await release.promise;
     if(!newer)return route.fulfill({status:409,json:{error}});
    }
    return route.continue();
   });
   const openMenu=async()=>{await button('Workflow Actions').tap();await menu.waitFor();};
   const openConfirmation=async()=>{await openMenu();await row.tap();await confirm.waitFor();};
   try{
    await view.goto(newer?targetUrl:settingsUrl);
    if(newer){
     await button('Open Workspace Navigation').tap();
     await view.getByRole('link',{name:'Open Workflow '+owner.name,exact:true}).first().tap();
    }else await button('Back to Workflows').tap();
    await view.waitForURL(sourceUrl);
    await openConfirmation();
    const response=view.waitForResponse(result=>result.url().endsWith(path+'/availability')&&result.request().method()==='PUT');
    await confirm.tap();
    await saving.waitFor();
    await view.evaluate(()=>history.back());
    await until(()=>prompts.length===1,'navigation prompt on original workflow');
    if(decline){
     await view.waitForURL(sourceUrl);
     await saving.waitFor();
    }else{
     await view.waitForURL(newer?targetUrl:settingsUrl);
     if(newer)await view.getByRole('heading',{name:target.name,exact:true}).waitFor();
     else await button('Back to Workflows').waitFor();
     await inspector.waitFor({state:'hidden'});
     if(newer){
      await openConfirmation();
      assert.equal(await confirm.isEnabled(),true,'Only the source workflow is blocked by its pending write');
      await back.focus();
     }
    }
    release.resolve();
    assert.equal((await response).status(),newer?200:409);
    if(decline){
     await inspector.getByRole('alert').getByText(error,{exact:true}).waitFor();
     await back.tap();
     await inspector.waitFor({state:'hidden'});
     await view.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Workflow Actions');
    }else if(newer){
     await until(async()=>!(await readBranch()).enabled,'original workflow disabled');
     assert.equal(await confirm.isVisible(),true,'Old success leaves the newer confirmation open');
     assert.equal(await back.evaluate(node=>node===document.activeElement),true);
     assert.equal((await f.api('GET','/api/branches/'+target.id).then(f.ok)).enabled,true);
     await back.tap();
     await inspector.waitFor({state:'hidden'});
    }else{
     await view.evaluate(()=>history.forward());
     await view.waitForURL(sourceUrl);
     await button('Workflow Actions').waitFor();
     assert.equal(await inspector.isVisible(),false,'Forward leaves the old confirmation closed');
     assert.equal(await button('Workflow Actions').evaluate(node=>node===document.activeElement),false);
    }
    await openMenu();
    assert.equal(await row.getAttribute('aria-checked'),'true');
    assert.equal(await menu.getByText(error,{exact:true}).isVisible(),false);
    assert.equal(await view.getByText(error,{exact:true}).isVisible(),false);
    await row.tap();
    await confirm.waitFor();
    assert.equal(await inspector.getByText(error,{exact:true}).isVisible(),false,'Fresh confirmation has no refusal');
    await back.tap();
    assert.deepEqual(written,[[path+'/availability',{enabled:false}]]);
    assert.equal((await readBranch()).enabled,!newer);
    console.log(JSON.stringify({width,scenario,prompts,writes:written}));
   }finally{
    release.resolve();
    await view.close();
   }
  }
 }
 await context.close();
}finally{await browser?.close();await web?.close();await f.dispose();}
