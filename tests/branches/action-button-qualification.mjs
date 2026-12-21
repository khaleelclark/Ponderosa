import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const {fixture}=await import('../shared/fixture.mjs');
const {BUTTON_FIXTURE_URL, BUTTON_ANDROID_CDP, BUTTON_DISPLAY_MODE='browser'}=process.env;
let f,browser;
let url=BUTTON_FIXTURE_URL;
try{
 if(!url){
  f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist',import.meta.url))});
  const post=async(path,body,headers)=>f.ok(await f.api('POST',path,body,headers));
  const branch=await post('/api/branches',{name:'Button qualification',idempotencyKey:randomUUID()});
  const chat=await post('/api/branches/'+branch.id+'/chats',{label:'Button fixture',defaultEngine:'codex'},{'idempotency-key':randomUUID()});
  const agent=await post('/api/branches/engine/projects/'+chat.projectId+'/agents',{
   title:'Button fixture lead',engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID()
  });
  await post('/api/branches/deploy',{branchId:branch.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
   definition:{schema:'ponderosa.branch.v1',name:branch.name,trigger:{kind:'manual'},entry:'team',
    steps:[{id:'team',kind:'agent',label:'Review as a team',target:{kind:'persistent_organization',ref:'lead'},instructions:'Review the draft'},
     {id:'done',kind:'human_gate',label:'Review result',prompt:'Approve the draft?',editable:true}],
    edges:[{id:'review',from:'team',to:'done',on:'success'}],controls:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},
   bindings:{agents:{lead:agent.id},directories:{}},triggerConfig:{enabled:true}});
  url=(await f.listen({host:'127.0.0.1',port:Number(process.env.BUTTON_FIXTURE_PORT??0)}))+'/branches?branch='+branch.id;
 }
 if(process.argv.includes('--serve')){
  console.log(url);
  await new Promise(resolve=>process.once('SIGTERM',resolve));
 }else{
  browser=BUTTON_ANDROID_CDP?await chromium.connectOverCDP(BUTTON_ANDROID_CDP)
   :await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
  for(const viewport of BUTTON_ANDROID_CDP?[null]:[{width:1440,height:900},{width:320,height:640}]){
   const mobile=!viewport||viewport.width<600;
   const context=viewport?await browser.newContext({viewport,isMobile:mobile,hasTouch:mobile}):browser.contexts()[0];
   const matchesDisplayMode=page=>page.evaluate(mode=>matchMedia('(display-mode: '+mode+')').matches,BUTTON_DISPLAY_MODE);
   let page=viewport?await context.newPage():undefined;
   if(!page)for(const candidate of context.pages()){
    if(new URL(candidate.url()).origin===new URL(url).origin&&await matchesDisplayMode(candidate)){
     page=candidate;
     break;
    }
   }
   assert.ok(page,'Open the fixture in Android Chrome or the installed app first');
   page.setDefaultTimeout(12000);
   const button=(name,owner=page)=>owner.getByRole('button',{name,exact:true});
   const color=control=>control.evaluate(element=>getComputedStyle(element).backgroundColor);
   const rgb=value=>value.match(/\d+/g).slice(0,3).map(Number);
   const luminance=value=>rgb(value).map(c=>c/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4)
    .reduce((sum,c,i)=>sum+c*[.2126,.7152,.0722][i],0);
   async function checkFill(control){
    await control.waitFor();
    const {backgroundColor,foreground}=await control.evaluate(element=>{
     const {backgroundColor,color:foreground}=getComputedStyle(element);
     return {backgroundColor,foreground};
    });
    assert.notEqual(backgroundColor,'rgba(0, 0, 0, 0)',await control.innerText());
    const values=[luminance(backgroundColor),luminance(foreground)].sort((a,b)=>b-a);
    assert.ok((values[0]+.05)/(values[1]+.05)>=4.5,await control.innerText());
    return backgroundColor;
   }
   for(const mode of ['light','dark']){
    await page.goto(url);
    await page.evaluate(mode=>localStorage.setItem('ponderosa-color-mode',mode),mode);
    await page.reload();
    assert.equal(await matchesDisplayMode(page),true);
    const outlineToggle=button('Outline');
    await outlineToggle.click();
    const run=await checkFill(button('Run once'));
    const outline=page.getByRole('region',{name:'Workflow Outline'});
    await outline.getByRole('button',{name:/^Review as a team/}).click();
    const inspector=page.getByRole(mobile?'dialog':'region',{name:'Workflow inspector',exact:true});
    const provider=inspector.getByRole('link',{name:'Provider settings',exact:true});
    const team=button('Team Setup…',inspector);
    const muted=await checkFill(provider);
    assert.equal(await checkFill(button('Edit Agent',inspector)),muted);
    assert.equal(await checkFill(team),muted);
    assert.equal(await checkFill(button('Change failure handling',inspector)),muted);
    assert.notEqual(run,muted);
    const red=await checkFill(button('Remove Step',inspector));
    assert.ok(rgb(red)[0]>rgb(red)[1]);
    assert.notEqual(red,muted);
    if(!mobile){
     await team.focus();
     await page.keyboard.press('Shift+Tab');
     await page.keyboard.press('Tab');
     assert.ok(await team.evaluate(element=>element.matches(':focus-visible')&&getComputedStyle(element).outlineStyle==='solid'));
     await team.hover();
     await page.waitForFunction(([element,original])=>getComputedStyle(element).backgroundColor!==original,[await team.elementHandle(),muted]);
     await team.evaluate(element=>Promise.all(element.getAnimations().map(animation=>animation.finished)));
     const hover=await color(team);
     await page.mouse.down();
     await team.evaluate(element=>Promise.all(element.getAnimations().map(animation=>animation.finished)));
     assert.notEqual(await color(team),hover);
     await page.mouse.move(0,0);
     await page.mouse.up();
    }
    await button('Back to workflow',inspector).click();
    await page.getByRole('tab',{name:'Settings',exact:true}).click();
    assert.equal(await checkFill(button('Delete Workflow…')),red);
    await button('Delete Workflow…').click();
    const dialog=page.getByRole('dialog',{name:'Delete “Button qualification”?'});
    assert.equal(await checkFill(button('Cancel',dialog)),muted);
    const confirm=button('Delete workflow',dialog);
    assert.equal(await confirm.isDisabled(),true);
    const disabled=await color(confirm);
    await dialog.getByRole('checkbox',{name:/I understand/}).check();
    await confirm.evaluate(element=>Promise.all(element.getAnimations().map(animation=>animation.finished)));
    const strongRed=await checkFill(confirm);
    assert.ok(rgb(strongRed)[0]>rgb(strongRed)[1]);
    assert.notEqual(strongRed,red);
    assert.notEqual(strongRed,disabled);
    const deletePath=new URL(url).searchParams.get('branch');
    let allowResponse;
    const held=new Promise(resolve=>{allowResponse=resolve});
    await page.route('**/api/branches/'+deletePath,async route=>{
     if(route.request().method()!=='DELETE') return route.continue();
     await held;
     return route.fulfill({status:409,json:{error:'Fixture refused deletion'}});
    });
    try{
     await confirm.click();
     await dialog.getByRole('progressbar').waitFor();
     assert.equal(await button('Cancel',dialog).isDisabled(),true);
    }finally{allowResponse()}
    await dialog.getByText('Fixture refused deletion',{exact:true}).waitFor();
    await page.unroute('**/api/branches/'+deletePath);
    await button('Cancel',dialog).click();
    console.log(`PASS ${viewport?.width??'Android'} ${BUTTON_DISPLAY_MODE} ${mode} button hierarchy and states`);
   }
   if(viewport)await context.close();
  }
 }
}finally{await browser?.close();await f?.dispose(true)}
