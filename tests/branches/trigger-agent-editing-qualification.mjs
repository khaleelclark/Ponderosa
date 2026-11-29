import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';
const {fixture}=await import('../shared/fixture.mjs');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');

const f=await fixture();
let web,browser,passed=false;
try{
 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
 for(const viewport of [{width:1440,height:900},{width:390,height:844},{width:320,height:640}]){
  const mobile=viewport.width<600;
  const context=await browser.newContext({viewport,isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  await page.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
  const act=locator=>mobile?locator.tap():locator.click();
  const inspector=page.getByRole(mobile?'dialog':'region',{name:'Workflow inspector',exact:true});
  const button=(name,owner=page)=>owner.getByRole('button',{name,exact:true});
  const radio=name=>inspector.getByRole('radio',{name,exact:true});
  const back=button('Back to workflow',inspector);
  const modified=inspector.getByRole('status').filter({hasText:'Modified · Publish to save'});
  const every=inspector.getByRole('spinbutton',{name:'Every',exact:true});
  const review=button('Review changes');
  const publish=button('Publish workflow',inspector);
  const post=async(url,input,headers)=>f.ok(await f.api('POST',url,input,headers));
  const get=async url=>f.ok(await f.api('GET',url));
  try{
   const branch=await post('/api/branches',{name:'Trigger and Agent '+viewport.width,idempotencyKey:randomUUID()});
   const path='/api/branches/'+branch.id;
   const chat=await post(path+'/chats',{label:'Editing fixture',defaultEngine:'codex'},{'idempotency-key':randomUUID()});
   const agent=await post('/api/branches/engine/projects/'+chat.projectId+'/agents',{
    title:'Editing fixture Agent',conversationId:chat.id,engine:'codex',idempotencyKey:randomUUID()
   });
   const url=web.origin+'/branches?branch='+branch.id;
   await page.goto(url);
   await act(button('Start manually'));
   await act(radio('On a schedule'));
   await every.fill('3');
   await act(radio('Queue every run'));
   await modified.waitFor();
   const scroll=inspector.locator('[data-inspector-scroll]');
   assert.equal(await modified.evaluate((status,scroll)=>!scroll.contains(status),await scroll.elementHandle()),true);
   await act(back);
   await button('Every 3 hours · Modified').waitFor();
   await act(button('Outline'));
   await act(button('Every 3 hours · Modified'));
   assert.equal(await every.inputValue(),'3');
   assert.equal(await radio('Queue every run').isChecked(),true);
   assert.equal((await get(path)).versionId||'','');
   await act(back);
   await act(review);
   await page.getByText('Add your first step before publishing',{exact:true}).waitFor();
   await act(page.getByRole('menuitem',{name:'Agent Task',exact:true}));
   const picker=inspector.getByRole('combobox',{name:/^Agent(?: \*|$)/});
   await act(picker);
   await act(page.getByRole('option',{name:/Editing fixture Agent/}));
   const modes=inspector.getByRole('radiogroup',{name:'How this step runs'});
   const task=radio('Give the Agent a task'),queue=radio('Wait for a separate run');
   const steer=radio('Send instructions and continue'),copy=radio('Use a temporary Agent copy');
   await task.waitFor();
   assert.equal(await task.isChecked(),true);
   assert.equal(await button('Advanced',inspector).count(),0);
   const radios=await modes.getByRole('radio').all();
   const positions=await Promise.all(radios.map(r=>r.boundingBox()));
   assert.equal(positions.length,4);
   assert.ok(positions.every((box,i)=>!i||box.y>=positions[i-1].y+positions[i-1].height));
   const instructions=inspector.getByRole('textbox',{name:'Agent Instructions',exact:true});
   await instructions.fill('Keep the original task.');
   await act(back);
   await act(review);
   await act(publish);
   await button('Every 3 hours').waitFor();
   const trigger=await get(path+'/trigger');
   assert.equal(trigger.sourceConfig.everyMs,10_800_000);
   assert.equal(trigger.sourceConfig.whenRunning,'queue_all');
   for(const [choice,savedMode] of [[queue,'queue'],[steer,'steer'],[copy,'copy'],[task,undefined]]){
    const step=page.getByRole('region',{name:'Workflow Outline'}).getByRole('button',{name:/^Agent Work/});
    await act(step);
    await act(choice);
    await instructions.fill('Unrelated instruction edit '+(savedMode??'task'));
    await act(back);
    await act(review);
    await act(publish);
    await inspector.waitFor({state:'hidden'});
    const {versionId}=await get(path);
    assert.equal((await get(path+'/versions/'+versionId)).definition.steps[0].jobHandling,savedMode);
    await act(step);
    assert.equal(await choice.isChecked(),true);
    await act(back);
   }

   await act(button('Every 3 hours'));
   await every.fill('0');
   const invalidStatus=inspector.getByText('Modified · Correct the highlighted fields before publishing',{exact:true});
   await invalidStatus.waitFor();
   await act(back);
   await act(button('Every 3 hours · Modified'));
   assert.equal(await every.inputValue(),'0');
   await invalidStatus.waitFor();
   await every.fill('3');
   await invalidStatus.waitFor({state:'hidden'});
   await every.fill('4');
   await modified.waitFor();
   await act(back);
   await act(button('Undo',page.getByRole('region',{name:'Workflow Outline'})));
   await act(button('Every 3 hours'));
   assert.equal(await modified.count(),0);
   assert.equal(await every.inputValue(),'3');
   await every.fill('4');
   await modified.waitFor();
   await act(back);
   await act(review);
   await page.route('**/api/branches/deploy',route=>route.fulfill({status:409,json:{error:'Fixture refused publication'}}),{times:1});
   await act(publish);
   await inspector.getByText('Fixture refused publication',{exact:true}).waitFor();
   await act(back);
   await act(button('Every 4 hours · Modified'));
   await modified.waitFor();
   const live=await get(path+'/trigger');
   assert.deepEqual(live.sourceConfig,trigger.sourceConfig);
   assert.equal(live.enabled,trigger.enabled);
   await act(back);
   await act(button('Workflow Actions'));
   await act(page.getByRole('menuitem',{name:'Discard Changes',exact:true}));
   await act(button('Discard Changes',inspector));
   await act(button('Every 3 hours'));
   assert.equal(await modified.count(),0);
   assert.equal(await every.inputValue(),'3');
   await act(back);
   await act(button('Actions for Agent Work',page.getByRole('region',{name:'Workflow Outline'})));
   await act(page.getByRole('menuitem',{name:'Add after this step',exact:true}));
   await act(page.getByRole('menuitem',{name:'Notification',exact:true}));
   await act(back);
   await act(page.getByRole('region',{name:'Workflow Outline'}).getByRole('button',{name:/^Agent Work/}));
   assert.equal(await steer.isDisabled(),true);
   await inspector.getByText(/A following step uses this step’s result/).waitFor();
   await act(inspector.locator('summary').filter({hasText:'Connection options'}));
   const nextInput=inspector.getByRole('combobox',{name:/^Text passed to the next step/});
   await act(nextInput);
   await act(page.getByRole('option',{name:'Explicit Text',exact:true}));
   await inspector.getByRole('textbox',{name:'Explicit Input',exact:true}).fill('Independent input');
   await inspector.getByRole('checkbox',{name:'Loop back',exact:true}).waitFor();
   assert.equal(await steer.isEnabled(),true);
   await act(steer);
   assert.equal(await inspector.getByRole('textbox',{name:'Explicit Input',exact:true}).inputValue(),'Independent input');
   await act(inspector.locator('summary').filter({hasText:'Connection options'}));
   await act(back);
   await page.route('**/api/branches/preview',route=>{
    const {definition}=route.request().postDataJSON();
    const {id,from}=definition.edges.find(edge=>edge.input?.kind==='literal');
    return route.fulfill({status:400,json:{
     error:'Fixture connection needs review',
     issues:[{nodeId:from,edgeId:id,section:'advanced',field:'input',message:'Fixture connection needs review'}]
    }});
   },{times:1});
   await act(review);
   const explicit=inspector.getByRole('textbox',{name:'Explicit Input',exact:true});
   await explicit.waitFor();
   await page.waitForFunction(()=>document.activeElement?.tagName==='TEXTAREA'&&document.activeElement.value==='Independent input');
   console.log(`PASS ${viewport.width}×${viewport.height} trigger draft, publication, undo, failed publish, discard, four saved Agent modes and radio layout`);
  }catch(error){
   console.error({viewport,url:page.url(),visible:(await page.locator('body').innerText()).slice(-2200)});
   throw error;
  }finally{await context.close()}
 }
 passed=true;
}finally{await browser?.close();await web?.close();await f.dispose(passed)}
