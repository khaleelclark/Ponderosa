// Run after the web build: QUALIFICATION_DIRECTORY=/tmp/... node --import ./tests/shared/workspace-resolution.mjs tests/workspace-navigation/settings-feedback-qualification.mjs
// Uses the existing disposable real-API fixture with controlled providers; no inference.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {mkdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../../',import.meta.url)),require=createRequire(new URL('../../apps/server/package.json',import.meta.url));
const {chromium}=require('playwright-core'),output=process.env.QUALIFICATION_DIRECTORY;
assert.ok(output,'Set QUALIFICATION_DIRECTORY');await mkdir(output,{recursive:true});
const fixture=spawn(process.execPath,['--import','./tests/shared/workspace-resolution.mjs','tests/branches/ui-qualification.mjs'],{cwd:root,stdio:['ignore','pipe','inherit']});
const exited=once(fixture,'exit'),results=[];let browser;
try{
 let setup;for await(const line of createInterface({input:fixture.stdout}))if(line.startsWith('{"origin":')){setup=JSON.parse(line);break;}
 assert.ok(setup);browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
 for(const product of ['core','branches'])for(const mobile of [false,true]){
  const viewport=mobile?{width:390,height:844}:{width:1280,height:900},context=await browser.newContext({viewport,isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const row={product,mobile,viewport,checks:[],errors:[],blocked:[]};results.push(row);
  try{
   await context.route('**/*',route=>{if(new URL(route.request().url()).origin!==setup.origin){row.blocked.push(route.request().url());return route.abort();}return route.continue();});
   const page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',e=>row.errors.push(String(e)));
   const prefs=setup.origin+(product==='core'?'/api/workspace/preferences':'/api/branches/engine/workspace/preferences');
   await page.goto(setup.origin+(product==='core'?'/settings/general':'/branches?settings=general'));
   const input=page.getByRole('textbox',{name:'Global Agent Instructions',exact:true}),save=page.getByRole('button',{name:'Save Agent Defaults',exact:true}),rollover=page.getByRole('button',{name:'Save Rollover Limits',exact:true});
   const saved=page.locator('.MuiSnackbar-root').filter({hasText:'Settings Saved'});
   const dismissSaved=async()=>{
    await saved.waitFor();
    assert.equal(await page.getByText('Settings Saved',{exact:true}).count(),1);
    assert.equal(await page.locator('[role=status]').filter({hasText:'Settings Saved'}).count(),0);
    await saved.getByRole('button',{name:'Close',exact:true}).click();
    await saved.waitFor({state:'hidden'});
   };
   await input.fill(product+' '+(mobile?'phone':'desktop')+' saved instructions');
   let response=page.waitForResponse(r=>r.url()===prefs&&r.request().method()==='PATCH');await save.click();assert.equal((await response).status(),200);
   await saved.waitFor();await page.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-defaults-saved.png')});
   await dismissSaved();
   await page.getByRole('button',{name:'Provider Session Rollover',exact:true}).click();
   await rollover.click({trial:true});
   row.checks.push('Confirmed defaults save publishes one shared snackbar and no inline copy');
   await input.fill('pending late-edit source');await saved.waitFor({state:'hidden'});
   let release,start;const gate=new Promise(resolve=>release=resolve),started=new Promise(resolve=>start=resolve);
   const delay=async route=>{if(route.request().method()==='PATCH'&&route.request().postDataJSON()?.globalInstructions){start();await gate;}await route.continue();};
   await page.route(prefs,delay);response=page.waitForResponse(r=>r.url()===prefs&&r.request().method()==='PATCH');await save.click();await started;
   assert.equal(await saved.count(),0);await input.fill('newer unsaved draft');
   assert.equal(await page.getByRole('button',{name:'Saving…',exact:true}).isDisabled(),true);
   release();assert.equal((await response).status(),200);await save.waitFor({state:'visible'});await page.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).some(b=>b.textContent==='Saving…'));
   assert.equal(await input.inputValue(),'newer unsaved draft');await dismissSaved();await page.unroute(prefs,delay);
   row.checks.push('Pending save blocks another click and its eventual receipt preserves newer draft');
   const reject=async route=>route.request().method()==='PATCH'?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Qualification settings outage'})}):route.continue();
   await page.route(prefs,reject);response=page.waitForResponse(r=>r.url()===prefs&&r.request().method()==='PATCH');await save.click();assert.equal((await response).status(),503);const failure=page.locator('.MuiSnackbar-root').filter({hasText:'Agent Defaults Not Saved'});await failure.waitFor();assert.equal(await page.getByRole('alert').count(),1,'One shared failure announcement');await failure.getByRole('button',{name:'Close',exact:true}).click();await failure.waitFor({state:'hidden'});assert.equal(await page.getByRole('alert').count(),0,'Close removes feedback without losing recovery state');await page.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-failure-dismissed.png')});
   assert.equal(await saved.count(),0);assert.equal(await input.inputValue(),'newer unsaved draft');await page.unroute(prefs,reject);
   response=page.waitForResponse(r=>r.url()===prefs&&r.request().method()==='PATCH');await save.click();assert.equal((await response).status(),200);await dismissSaved();row.checks.push('Failed save keeps the draft and error; a successful retry displays confirmation');
   const tokens=page.getByRole('spinbutton',{name:'Roll Over Above (Context Tokens)',exact:true});await tokens.fill('160000');
   response=page.waitForResponse(r=>r.url()===prefs&&r.request().method()==='PATCH');await rollover.click();assert.equal((await response).status(),200);await saved.waitFor();
   await page.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-rollover-saved.png')});
   await dismissSaved();await tokens.fill('170000');row.checks.push('Rollover publishes one shared confirmation after the successful Save');
   await page.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-settings.png')});
   // Discard this intentionally dirty disposable form only; no provider work exists.
   page.once('dialog',dialog=>dialog.accept());
   await page.goto(product==='core'?setup.normalUrl:setup.url);
   const views=page.getByRole('button',{name:/^Chat Views:/});
   if(await views.isVisible()){await views.click();await page.getByRole('menuitem',{name:'Agents',exact:true}).click();}
   else await page.getByRole('tab',{name:'Agents',exact:true}).click();await page.getByText(product==='core'?'Normal compatibility Agent':'Branch roster 001',{exact:true}).first().click();
   const heading=page.getByRole('heading',{name:product==='core'?'Normal compatibility Agent':'Branch roster 001',exact:true});await heading.waitFor();
   const header=page.locator('[data-workspace-header]').filter({has:heading});
   const actions=header.getByRole('button',{name:'Agent Chat Actions',exact:true});
   if (!mobile) {
    await actions.hover();
    await page.getByRole('tooltip').filter({hasText:'Agent Chat Actions'}).waitFor();
   }
   assert.equal(await actions.evaluate(el=>{const b=el.getBoundingClientRect();return el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));}),true,'Hover label must not intercept the Agent action');
   await actions.press('Enter');await page.getByRole('menu').waitFor();await page.keyboard.press('Escape');
   assert.equal(await actions.evaluate(el=>el===document.activeElement),true);
   row.checks.push('Header action remains clickable and restores keyboard focus after Escape');
   await page.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-header.png')});
   assert.deepEqual(row.errors,[]);assert.deepEqual(row.blocked,[]);row.status='pass';console.log('PASS '+product+' '+(mobile?'phone':'desktop')+': '+row.checks.length+' checks');
  }catch(error){row.status='failed';row.error=error.stack;await context.pages()[0]?.screenshot({path:path.join(output,product+'-'+(mobile?'phone':'desktop')+'-failure.png')}).catch(()=>{});throw error;}
  finally{await context.close();await writeFile(path.join(output,'results.json'),JSON.stringify(results,null,2));}
 }
}finally{await browser?.close();fixture.kill('SIGTERM');await exited;}
