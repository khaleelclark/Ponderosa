import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';
const {fixture,until}=await import('../shared/fixture.mjs');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');

const browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
try{
 for(const viewport of [{width:1440,height:900},{width:390,height:844},{width:320,height:640}]){
  const mobile=viewport.width<900;
  const f=await fixture({providerInstalled:()=>false,providerAuthStatus:()=>({authenticated:false})});
  const web=await serveFixture(f);
  const context=await browser.newContext({viewport,isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  const errors=[],requests=[],sampleCommands=[],namedCommands=[],dialogs=[];
  let firstSampleId,firstNamedId;
  page.on('dialog',dialog=>{dialogs.push(dialog.message());void dialog.dismiss()});
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.method()==='POST')requests.push(new URL(request.url()).pathname)});
  await context.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
  await page.route('**/api/branches',async route=>{
   const request=route.request();
   if(request.method()!=='POST')return route.continue();
   const command=request.postDataJSON();
   if(command.name==='Quarterly report approval'){
    namedCommands.push(command);
    if(mobile||namedCommands.length!==1)return route.continue();
    const committed=await route.fetch();
    assert.equal(committed.status(),200);
    firstNamedId=(await committed.json()).id;
    return route.abort('failed');
   }
   if(command.example!=='approval')return route.continue();
   sampleCommands.push(request.postDataJSON().idempotencyKey);
   if(mobile||sampleCommands.length!==1)return route.continue();
   const committed=await route.fetch();
   assert.equal(committed.status(),200);
   firstSampleId=(await committed.json()).id;
   await route.abort('failed');
  });
  const click=handle=>mobile?handle.tap():handle.click();
  const navButton=page.getByRole('button',{name:'Open Workspace Navigation',exact:true});
  const button=(name,owner=page)=>owner.getByRole('button',{name,exact:true});
  const inspector=page.getByRole(mobile?'dialog':'region',{name:'Workflow inspector',exact:true});
  const back=button('Back to workflow',inspector);
  const publish=button('Publish workflow',inspector);
  const viewPicker=page.getByRole('button',{name:/^Workflow Views:/});
  const workflowMenu=button('Workflow Actions');
  const settingsTab=page.getByRole('tab',{name:'Settings',exact:true}).or(viewPicker);
  const selectWorkflow=async()=>{
   if(await viewPicker.isVisible()){
    await click(viewPicker);
    await click(page.getByRole('menuitem',{name:'Workflow',exact:true}));
   }else await click(page.getByRole('tab',{name:'Workflow',exact:true}));
  };
  const headerAction=name=>button(name,page.locator('[data-workspace-header-actions]'));
  const clickHeaderAction=async name=>{
   if(await headerAction(name).isVisible())await click(headerAction(name));
   else {
    await click(workflowMenu);
    await click(page.getByRole('menuitem',{name,exact:true}));
   }
  };
  async function publishWithDelayedReadback(path,{previousVersion,moveFocus=false,ready}){
   const versionReadback=new RegExp(path+'/versions/'+(previousVersion?'(?!'+previousVersion+'$)':'')+'[^/]+$');
   const readbackGate=Promise.withResolvers();
   await page.route(versionReadback,async route=>{
    await readbackGate.promise;
    await route.continue();
   });
   try{
    const reading=page.waitForRequest(versionReadback);
    await click(publish);
    await reading;
    await inspector.waitFor({state:'hidden'});
    if(moveFocus){
     await settingsTab.focus();
     assert.equal(await settingsTab.evaluate(node=>node===document.activeElement),true);
    }
    readbackGate.resolve();
    await ready();
    if(moveFocus){
     await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
     assert.equal(await settingsTab.evaluate(node=>node===document.activeElement),true);
    }
   }finally{
    readbackGate.resolve();
    await page.unroute(versionReadback);
   }
  }
  const branchId=()=>new URL(page.url()).searchParams.get('branch');
  const runId=()=>new URL(page.url()).searchParams.get('execution');
  const steps=[];
  try{
   await page.goto(web.origin+'/');
   await page.getByRole('heading',{name:'Home',exact:true}).waitFor();
   if(mobile)await click(navButton);
   const sidebar=page.getByRole('navigation',{name:'Workspace Sections',exact:true});
   await sidebar.getByRole('button',{name:'Chats',exact:true}).waitFor();
   assert.equal(await sidebar.getByRole('link',{name:'Workflows',exact:true}).count(),0);
   await page.goto(web.origin+'/branches');
   await page.getByRole('heading',{name:'Workflows',exact:true}).last().waitFor();
   const homeCreate=button('New Workflow',page.getByRole('main'));
   const creation=page.getByRole('dialog',{name:'New Workflow',exact:true});
   const name=creation.getByRole('textbox',{name:'Workflow Name'});
   await click(homeCreate);
   await name.waitFor();
   assert.equal(await name.inputValue(),'Untitled Workflow');
   assert.equal(await name.evaluate(node=>node===document.activeElement),true);
   await name.fill('   ');
   assert.equal(await button('Create',creation).isDisabled(),true);
   await name.fill('x'.repeat(241));
   assert.equal(await button('Create',creation).isDisabled(),true);
   await click(button('Cancel',creation));
   await creation.waitFor({state:'hidden'});
   await page.waitForFunction(()=>document.activeElement?.textContent==='New Workflow');
   assert.equal(await homeCreate.evaluate(node=>node===document.activeElement),true);
   assert.equal(requests.filter(path=>path==='/api/branches').length,0);
   const example=button('Try an example');
   await example.waitFor();
   assert.ok((await example.getAttribute('class')).includes('MuiButton-contained'));
   await click(example);
   if(!mobile){
    await button('Retry creation').waitFor();
    await click(button('Retry creation'));
    assert.equal(sampleCommands.length,2);
    assert.equal(sampleCommands[0],sampleCommands[1]);
   }
   await page.getByRole('heading',{name:'Approve a sample request',exact:true}).waitFor();
   const sampleId=branchId(),samplePath=`/api/branches/${sampleId}`;
   if(!mobile)assert.equal(sampleId,firstSampleId);
   const branch=f.ok(await f.api('GET',samplePath));
   assert.ok(branch.enabled&&branch.versionId);
   assert.equal(branch.chatId,'');
   assert.deepEqual(f.ok(await f.api('GET',samplePath+'/configuration')),{agents:{},directories:{}});
   assert.deepEqual(f.ok(await f.api('GET',samplePath+'/executions')),[]);
   const versions=f.ok(await f.api('GET',samplePath+'/versions'));
   assert.equal(versions.length,1);
   assert.equal(f.ok(await f.api('GET',samplePath+'/versions/'+branch.versionId)).definition.trigger.kind,'manual');
   assert.equal(requests.filter(path=>path.endsWith('/executions')).length,0);
   steps.push('Ponderosa sidebar has no Workflows link; /branches → Try an example');

   await clickHeaderAction('Run once');
   await button('Run once',inspector).waitFor();
   await inspector.getByText('Optional. For example, enter Review the quarterly report.',{exact:true}).waitFor();
   assert.equal(await inspector.getByRole('textbox',{name:'Run Input'}).evaluate(node=>node===document.activeElement),false);
   await click(button('Run once',inspector));
   await page.waitForURL(url=>url.searchParams.has('execution'));
   const executionId=runId(),details=page.getByRole('region',{name:'Selected Run'});
   const approve=button('Approve',details);
   await approve.waitFor();
   assert.equal(await approve.isEnabled(),true);
   if(mobile)await approve.tap({trial:true});else await approve.click({trial:true});
   await click(approve);
   const completed=await until(async()=>{
    const detail=f.ok(await f.api('GET',`/api/branch-executions/${executionId}`));
    return detail.execution.state==='completed'&&detail;
   },'sample completion');
   assert.equal(completed.execution.state,'completed');
   assert.equal(completed.steps[0].result.output,'Sample request approved');
   await approve.waitFor({state:'hidden'});
   await details.getByText('Sample request approved',{exact:true}).waitFor();
   assert.equal(f.turns.length,0);
   steps.push('Run once → Approve on arrival → Result');
   assert.equal(requests.filter(path=>path===samplePath+'/executions').length,1);
   assert.equal(requests.filter(path=>path.endsWith('/resolve')).length,1);

   const navigation=page.getByRole('complementary',{name:'Workflows Navigation'});
   const directoryCreate=button('New Workflow',navigation);
   const returnTarget=mobile?navButton:directoryCreate;
   for(const cancel of mobile?['immediate','after drawer exit','keyboard']:['immediate']){
    if(mobile)await click(navButton);
    await click(directoryCreate);
    await name.waitFor();
    assert.equal(await name.evaluate(node=>node===document.activeElement),true);
    if(cancel!=='immediate')await page.locator('.MuiDrawer-root').waitFor({state:'hidden'});
    if(cancel==='keyboard')await page.keyboard.press('Escape');
    else await click(button('Cancel',creation));
    await creation.waitFor({state:'hidden'});
    await page.waitForFunction(label=>document.activeElement?.textContent===label||document.activeElement?.getAttribute('aria-label')===label,mobile?'Open Workspace Navigation':'New Workflow');
    assert.equal(await returnTarget.evaluate(node=>node===document.activeElement),true);
    assert.equal(runId(),executionId);
    if(mobile){
     assert.equal(await navButton.evaluate(node=>getComputedStyle(node).outlineStyle),cancel==='keyboard'?'solid':'none');
     await page.keyboard.press('Tab');
     assert.ok(await page.evaluate(()=>document.activeElement?.closest('main')));
    }
   }
   assert.equal(requests.filter(path=>path==='/api/branches').length,mobile?1:2);
   steps.push('Cancel New Workflow from a selected run restores focus without creating a workflow');
   if(mobile)await click(navButton);
   await click(directoryCreate);
   await name.fill('  Quarterly report approval  ');
   if(mobile)await click(button('Create',creation));
   else {
    await name.press('Enter');
    await button('Retry creation').waitFor();
    await click(directoryCreate);
    await name.waitFor();
    assert.equal(await name.inputValue(),'Quarterly report approval');
    await name.fill('Different workflow name');
    assert.equal(await button('Create',creation).isDisabled(),true);
    await click(button('Cancel',creation));
    await click(button('Retry creation'));
   }
   await page.getByRole('heading',{name:'Quarterly report approval',exact:true}).waitFor();
   await page.waitForFunction(()=>['branch-workflow-tab','branch-view-picker'].includes(document.activeElement?.id));
   const blankId=branchId();
   if(!mobile){
    assert.equal(blankId,firstNamedId);
    assert.equal(namedCommands.length,2);
    assert.deepEqual(namedCommands[0],namedCommands[1]);
   }
   assert.notEqual(blankId,sampleId);
   assert.equal(await button('Run once').count(),0);
   assert.equal(await page.getByRole('switch',{name:'Workflow availability'}).count(),0);
   await click(button('Add your first step'));
   await page.getByRole('menu').getByText('First Step',{exact:true}).waitFor();
   await click(page.getByRole('menuitem',{name:'Agent Task',exact:true}));
   const instructions=inspector.getByRole('textbox',{name:'Agent Instructions'});
   await instructions.fill('Keep this draft when I check providers.');
   await inspector.getByText(/Agent steps require/).waitFor();
   assert.equal(await inspector.getByRole('link',{name:'Provider settings',exact:true}).getAttribute('href'),`/branches?branch=${blankId}&settings=providers`);
   const providerSettings=inspector.getByRole('link',{name:'Provider settings',exact:true});
   await providerSettings.scrollIntoViewIfNeeded();
   const panelScroll=inspector.locator('[data-inspector-scroll]');
   const scrollBefore=await panelScroll.evaluate(element=>element.scrollTop);
   await click(providerSettings);
   await page.waitForURL(url=>url.searchParams.get('settings')==='providers');
   const backToStep=button('Back to step settings');
   const [backBox,settingsBox]=await Promise.all([backToStep.boundingBox(),page.locator('#main-content h1').boundingBox()]);
   assert.ok(backBox.x<settingsBox.x||backBox.y<settingsBox.y,'Back appears on the left or on the leading phone row');
   await click(backToStep);
   await instructions.waitFor();
   await page.waitForFunction(()=>document.activeElement?.textContent==='Provider settings');
   assert.equal(await panelScroll.evaluate(element=>element.scrollTop),scrollBefore);
   assert.equal(await button('Advanced',inspector).count(),0,'A terminal Agent step has no empty Advanced section');
   assert.equal(branchId(),blankId);
   assert.equal(await instructions.inputValue(),'Keep this draft when I check providers.');
   await inspector.getByText('On failure · Stop This Path (workflow default)',{exact:true}).waitFor();
   await click(inspector.getByRole('button',{name:'Change failure handling',exact:true}));
   await inspector.getByRole('combobox',{name:/Failure Handling/}).waitFor();
   await click(back);
   const canvas=page.getByRole('region',{name:'Workflow Canvas'});
   await click(button('Undo',canvas));
   await click(button('Undo',canvas));
   await click(button('Add your first step',canvas));
   await click(page.getByRole('menuitem',{name:'Approval',exact:true}));
   const trigger=button('Start manually',canvas);
   await inspector.getByRole('textbox',{name:'Review Prompt',exact:true}).fill('Choose what the manual workflow returns.');
   await inspector.getByRole('textbox',{name:'Choices (One Per Line, Optional)',exact:true}).fill('Keep draft\nPublish sample');
   await click(back);
   await click(trigger);
   assert.equal(await inspector.getByRole('radio',{name:'Manually with Run once',exact:true}).isChecked(),true);
   assert.equal(await inspector.getByRole('radiogroup',{name:'When already running'}).count(),0);
   assert.equal(await inspector.getByRole('switch',{name:'Allow automatic runs in this draft'}).count(),0);
   await click(back);
   await click(button('Publish to run'));
   await inspector.getByText('Publishing makes this workflow ready to run. It starts only when you choose Run once.',{exact:true}).waitFor();
   const manualPath=`/api/branches/${blankId}`;
   await click(publish);
   await inspector.waitFor({state:'hidden'});
   await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Run once'||['branch-workflow-tab','branch-view-picker'].includes(document.activeElement?.id));
   if(await headerAction('Run once').isVisible())assert.equal(await headerAction('Run once').isEnabled(),true);
   const firstVersion=f.ok(await f.api('GET',manualPath)).versionId;
   assert.deepEqual(f.ok(await f.api('GET',manualPath+'/executions')),[]);
   await clickHeaderAction('Run once');
   await inspector.getByRole('textbox',{name:'Run Input'}).fill('Review the quarterly report.');
   await click(button('Run once',inspector));
   await page.waitForURL(url=>url.searchParams.has('execution')&&url.searchParams.get('branch')===blankId);
   const manualDetails=page.getByRole('region',{name:'Selected Run'});
   await manualDetails.getByText('Choose what the manual workflow returns.',{exact:true}).waitFor();
   const resultChoice=manualDetails.getByRole('radio',{name:'Publish sample',exact:true});
   await click(resultChoice);
   assert.equal(await resultChoice.isChecked(),true);
   await click(button('Approve',manualDetails));
   await manualDetails.getByRole('region',{name:'Results'}).getByText('Publish sample',{exact:true}).first().waitFor();
   const manualRun=f.ok(await f.api('GET',`/api/branch-executions/${runId()}`));
   assert.equal(manualRun.execution.admissionSource,'manual');
   assert.equal(manualRun.execution.input,'Review the quarterly report.');
   assert.equal(manualRun.execution.versionId,firstVersion);
   assert.equal(manualRun.steps[0].result.output,'Publish sample');
   steps.push('Create manual workflow → publish → Run once → choose an inline approval result → Results');

   await selectWorkflow();
   const approval=page.getByLabel('Select Review Result',{exact:true});
   await click(approval);
   const draftPrompt='Review the revised quarterly report.';
   const prompt=inspector.getByRole('textbox',{name:'Review Prompt',exact:true});
   await prompt.fill(draftPrompt);
   await click(back);
   const reviewPublish=headerAction('Review and publish changes');
   const actionRow=page.locator('[data-workspace-header-actions]').filter({has:workflowMenu});
   const rowBox=await actionRow.boundingBox();
   assert.ok(rowBox&&rowBox.x>=0&&rowBox.x+rowBox.width<=viewport.width+1);
   await clickHeaderAction('Run published version');
   await inspector.getByText('This run uses the last published version. Your edits are still a draft.',{exact:true}).waitFor();
   const versionText=inspector.getByText('Published version: '+firstVersion,{exact:true});
   assert.equal(await versionText.isVisible(),false);
   await click(inspector.getByText('Technical Details',{exact:true}));
   await versionText.waitFor();
   await click(button('Run Published Workflow',inspector));
   await page.waitForURL(url=>url.searchParams.get('execution')!==manualRun.execution.id&&url.searchParams.get('tab')==='executions');
   await manualDetails.getByText('Choose what the manual workflow returns.',{exact:true}).waitFor();
   const pinnedRun=f.ok(await f.api('GET',`/api/branch-executions/${runId()}`));
   assert.equal(pinnedRun.execution.versionId,firstVersion);
   await selectWorkflow();
   await click(approval);
   assert.equal(await prompt.inputValue(),draftPrompt);
   await click(back);
   await clickHeaderAction('Review and publish changes');
   await page.route('**/api/branches/deploy',route=>route.fulfill({status:409,json:{error:'Fixture refused publication'}}),{times:1});
   await click(publish);
   await inspector.getByRole('alert').getByText('Fixture refused publication',{exact:true}).waitFor();
   assert.equal(f.ok(await f.api('GET',manualPath)).versionId,firstVersion);
   await publishWithDelayedReadback(manualPath,{previousVersion:firstVersion,ready:async()=>{
    await reviewPublish.waitFor({state:'hidden'});
    await page.waitForFunction(()=>['branch-workflow-tab','branch-view-picker'].includes(document.activeElement?.id));
   }});
   const secondVersion=f.ok(await f.api('GET',manualPath)).versionId;
   assert.notEqual(secondVersion,firstVersion);
   await clickHeaderAction('Run once');
   await click(button('Run once',inspector));
   await page.waitForURL(url=>url.searchParams.get('execution')!==pinnedRun.execution.id&&url.searchParams.get('tab')==='executions');
   await manualDetails.getByText(draftPrompt,{exact:true}).waitFor();
   assert.equal(f.ok(await f.api('GET',`/api/branch-executions/${runId()}`)).execution.versionId,secondVersion);
   steps.push('Dirty draft stays editable while Run uses published prompt, then successful publication restores focus and uses the edited prompt');

   await selectWorkflow();
   await click(approval);
   await prompt.fill('Publish while focus moves elsewhere.');
   await click(back);
   await clickHeaderAction('Review and publish changes');
   await publishWithDelayedReadback(manualPath,{previousVersion:secondVersion,moveFocus:true,ready:()=>reviewPublish.waitFor({state:'hidden'})});
   steps.push('Republication readback preserves focus moved to Settings');

   const file=(name,content)=>({name,mimeType:'application/json',buffer:Buffer.from(content)});
   const choose=async(control,value)=>{
    const picking=page.waitForEvent('filechooser');
    await click(control);
    await (await picking).setFiles(value);
   };
   if(mobile)await click(navButton);
   await choose(button('Import Workflow',navigation),file('broken.json','{"unfinished"'));
   const error=page.getByRole('alert').filter({hasText:'broken.json'});
   await error.getByText(/Could not parse the workflow JSON/).waitFor();
   assert.equal(await page.getByRole('dialog',{name:'Import Workflow',exact:true}).count(),0);
   const script=(id,cwdRef)=>({id,kind:'script',runtime:'node',source:'process.stdout.write("fixture")',cwdRef,timeoutMs:1000});
   const pkg={schema:'ponderosa.branch-installation.v1',packageId:'onboarding-fixture',mode:'template',exportedAt:new Date().toISOString(),chats:[],agentBindings:{},definition:{
    schema:'ponderosa.branch.v1',name:'Check import folders',trigger:{kind:'manual'},entry:'first',controls:[],
    steps:[script('first','source'),script('second','target')],edges:[{id:'next',from:'first',to:'second',on:'success'}],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}},
   }};
   await choose(button('Choose another file',error),file('workflow.json',JSON.stringify(pkg)));
   const dialog=page.getByRole('dialog',{name:'Import Workflow',exact:true});
   const review=button('Review Changes',dialog);
   const first=dialog.getByRole('textbox',{name:'Working Folder: source'}),second=dialog.getByRole('textbox',{name:'Working Folder: target'});
   await first.waitFor();
   assert.equal(await review.isDisabled(),true);
   await first.fill(f.root);
   assert.equal(await review.isDisabled(),true);
   assert.equal(requests.filter(path=>path.endsWith('/install-preview')).length,0);
   const missing=join(f.root,'missing-folder');
   await second.fill(missing);
   await click(review);
   await dialog.getByText('Choose an existing, accessible working folder on this host. Check the path and permissions.').waitFor();
   assert.equal(await first.inputValue(),f.root);
   assert.equal(await second.inputValue(),missing);
   assert.equal(await second.getAttribute('aria-invalid'),'true');
   assert.equal(await button('Confirm Import',dialog).count(),0);
   await second.fill(f.root);
   await click(review);
   await button('Confirm Import',dialog).waitFor();
   assert.equal(requests.filter(path=>path.endsWith('/install-preview')).length,2);
   await click(button('Back',dialog));
   assert.equal(await first.inputValue(),f.root);
   assert.equal(await second.inputValue(),f.root);
   steps.push('Invalid file blocks import; missing paths block review; invalid path has field feedback; Back retains both paths');
   await click(review);
   await click(button('Confirm Import',dialog));
   const importedHeading=page.getByRole('main').getByRole('heading',{name:'Check import folders',exact:true});
   await importedHeading.waitFor();
   assert.notEqual(branchId(),blankId);
   const importPath=`/api/branches/${branchId()}`;
   const imported=f.ok(await f.api('GET',importPath));
   assert.deepEqual(f.ok(await f.api('GET',importPath+'/executions')),[]);
   await clickHeaderAction('Run once');
   await inspector.getByRole('textbox',{name:'Run Input'}).fill('First imported run');
   await click(button('Run once',inspector));
   await page.waitForURL(url=>url.searchParams.has('execution'));
   const importedRun=f.ok(await f.api('GET',`/api/branch-executions/${runId()}`));
   assert.equal(importedRun.execution.versionId,imported.versionId);
   assert.equal(importedRun.execution.input,'First imported run');
   steps.push('First run after import uses the imported published version and input');

   await page.goto(web.origin+'/branches');
   await click(homeCreate);
   await name.waitFor();
   assert.equal(await name.inputValue(),'Untitled Workflow');
   await click(button('Create',creation));
   await page.getByRole('heading',{name:'Untitled Workflow',exact:true}).waitFor();
   steps.push('Home form creates the default name');
   await click(button('Add your first step'));
   await click(page.getByRole('menuitem',{name:'Approval',exact:true}));
   await prompt.fill('Keep focus in Settings on first publish.');
   await click(back);
   await click(button('Publish to run'));
   await publishWithDelayedReadback(`/api/branches/${branchId()}`,{moveFocus:true,ready:()=>headerAction('Run once').or(workflowMenu).first().waitFor()});
   steps.push('First publication readback preserves focus moved to Settings');


   assert.deepEqual(dialogs,[]);
   assert.deepEqual(errors,[]);
   console.log(JSON.stringify({viewport,passed:true,steps}));
  }catch(error){
   console.error(JSON.stringify({url:page.url(),dialogs,errors,focused:await page.evaluate(()=>document.activeElement?.outerHTML.slice(0,700)),visible:(await page.locator('body').innerText()).slice(-2200)}));
   throw error;
  }finally{
   await context.close();
   await web.close();
   await f.dispose();
  }
 }
}finally{await browser.close()}
