import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';
const {fixture}=await import('../shared/fixture.mjs');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');

const browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
try{
 for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
  const mobile=viewport.width<900;
  const f=await fixture();
  const web=await serveFixture(f);
  const context=await browser.newContext({viewport,isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const click=target=>mobile?target.tap():target.click();
  const inspector=page.getByRole(mobile?'dialog':'region',{name:'Workflow inspector',exact:true});
  const button=(name,owner=inspector)=>owner.getByRole('button',{name,exact:true});
  const name=inspector.getByRole('textbox',{name:'Agent Name',exact:true});
  const role=inspector.getByRole('textbox',{name:'Agent Role',exact:true});
  const picker=inspector.getByRole('combobox',{name:'Agent',exact:true});
  const instructions=inspector.getByRole('textbox',{name:'Agent Instructions',exact:true});
  const back=button('Back to step settings');
  const providerGate=Promise.withResolvers(),destinationGate=Promise.withResolvers();
  const chatGate=Promise.withResolvers(),agentGate=Promise.withResolvers();
  const chats=[],agents=[],errors=[];
  const read=async path=>f.ok(await f.api('GET',path));
  const branch=f.ok(await f.api('POST','/api/branches',{name:'Agent setup',idempotencyKey:randomUUID()}));
  const path='/api/branches/'+branch.id;
  page.on('pageerror',error=>errors.push(error.message));
  await context.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
  let failProvider=true;
  await page.route('**/api/branches/engine/engines',async route=>{
   await providerGate.promise;
   if(failProvider)return route.fulfill({status:400,json:{error:'Fixture could not load providers'}});
   await route.continue();
  });
  let failRead=true;
  await page.route('**'+path+'/chats',async route=>{
   if(route.request().method()==='GET'){
    await destinationGate.promise;
    if(failRead)return route.fulfill({status:400,json:{error:'Fixture could not load workflow Chats'}});
    return route.continue();
   }
   chats.push({key:route.request().headers()['idempotency-key'],body:route.request().postDataJSON()});
   if(chats.length!==1)return route.continue();
   await chatGate.promise;
   const response=await route.fetch();
   assert.equal(response.status(),200,await response.text());
   await route.abort('failed');
  });
  await page.route('**/api/branches/engine/projects/*/agents',async route=>{
   if(route.request().method()!=='POST')return route.continue();
   agents.push(route.request().postDataJSON());
   if(agents.length!==1)return route.continue();
   await agentGate.promise;
   const response=await route.fetch();
   assert.equal(response.status(),200,await response.text());
   await route.abort('failed');
  });
  async function open(){
   await click(picker);
   await click(page.getByRole('option',{name:'New Agent…',exact:true}));
   await name.waitFor();
  }
  try{
   await page.goto(web.origin+'/branches?branch='+branch.id,{waitUntil:'domcontentloaded'});
   await click(button('Add your first step',page.getByRole('region',{name:'Workflow Canvas'})));
   await click(page.getByRole('menuitem',{name:'Agent Task',exact:true}));
   await instructions.fill('Keep these step instructions while setting up the Agent.');
   await open();
   await name.fill('Cancel this name');
   await role.fill('This form will be abandoned');
   assert.equal(await button('Create Agent').isDisabled(),true);
   await click(back);
   await picker.waitFor();
   assert.deepEqual(chats,[]);
   assert.deepEqual(agents,[]);
   await open();
   await name.fill('Workflow briefing agent');
   await role.fill('Prepare a short briefing on the inputs.');
   providerGate.resolve();
   destinationGate.resolve();
   await inspector.getByText('Fixture could not load workflow Chats',{exact:true}).waitFor();
   await inspector.getByText('Fixture could not load providers',{exact:true}).waitFor();
   failProvider=false;
   await click(button('Retry providers'));
   failRead=false;
   await click(button('Retry Chat'));
   assert.equal(await name.inputValue(),'Workflow briefing agent');
   assert.equal(await role.inputValue(),'Prepare a short briefing on the inputs.');
   await role.fill('x'.repeat(8001));
   await inspector.getByText('Agent Role must be 8000 characters or fewer',{exact:true}).waitFor();
   assert.equal(await button('Create Agent').isDisabled(),true);
   assert.deepEqual(chats,[]);
   assert.deepEqual(agents,[]);
   await role.fill('Prepare a short briefing on the inputs.');
   await click(button('Create Agent'));
   await inspector.getByText('Preparing workflow Chat…',{exact:true}).waitFor();
   assert.equal(await back.isDisabled(),true);
   assert.equal(agents.length,0);
   chatGate.resolve();
   await button('Retry Create Agent').waitFor();
   assert.equal(await name.inputValue(),'Workflow briefing agent');
   await click(button('Retry Create Agent'));
   await inspector.getByText('Creating Agent…',{exact:true}).waitFor();
   assert.equal(await back.isDisabled(),true);
   agentGate.resolve();
   await button('Retry Create Agent').waitFor();
   await click(back);
   await picker.waitFor();
   await open();
   assert.equal(await name.inputValue(),'Workflow briefing agent');
   assert.equal(await role.inputValue(),'Prepare a short briefing on the inputs.');
   await click(button('Retry Create Agent'));
   await picker.waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute('role')==='combobox');
   assert.equal(await picker.evaluate(node=>node===document.activeElement),true);
   await page.waitForFunction(()=>document.activeElement?.value==='Workflow briefing agent');
   assert.equal(await instructions.inputValue(),'Keep these step instructions while setting up the Agent.');
   assert.equal(chats.length,2);
   assert.deepEqual(chats[0],chats[1]);
   assert.equal(agents.length,2);
   assert.deepEqual(agents[0],agents[1]);
   assert.ok(chats[0].key&&agents[0].idempotencyKey);
   const createdChats=await read(path+'/chats'),createdAgents=await read(path+'/agents');
   assert.equal(createdChats.length,1);
   assert.ok(createdChats[0].workingDirectory);
   assert.equal(createdAgents.length,1);
   assert.equal(createdAgents[0].conversationId,createdChats[0].id);
   assert.equal((await read(path)).versionId||'','');
   assert.equal(f.turns.length,0);

   if(mobile){
    await click(picker);
    await click(page.getByRole('option',{name:'Temporary Agent',exact:true}));
   }
   await open();
   await name.fill('Second Agent in the same Chat');
   await click(button('Create Agent'));
   await picker.waitFor();
   assert.equal((await read(path+'/chats')).length,1);
   assert.equal((await read(path+'/agents')).length,2);
   assert.equal(agents[2].conversationId,createdChats[0].id);
   assert.equal(chats.length,2);
   assert.deepEqual(errors,[]);
   console.log('PASS '+viewport.width+'×'+viewport.height+' immediate form, read retry, zero writes on Back, exact Chat and Agent retries, original draft/focus, and existing Chat reuse');
  }catch(error){
   console.error(JSON.stringify({viewport,errors,chats,agents,visible:(await page.locator('body').innerText()).slice(-1800)}));
   throw error;
  }finally{
   providerGate.resolve();destinationGate.resolve();chatGate.resolve();agentGate.resolve();
   await context.close();await web.close();await f.dispose();
  }
 }
}finally{await browser.close()}
