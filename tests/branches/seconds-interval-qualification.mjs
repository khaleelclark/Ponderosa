import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fixture} from '../shared/fixture.mjs';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture();
let web,browser,passed=false;
try{
 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
 for(const mobile of [false,true]){
  const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1440,height:900},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const page=await context.newPage();
  const pageErrors=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
  try{
   const name=mobile?'Phone seconds':'Desktop seconds';
   const {id}=f.ok(await f.api('POST','/api/branches',{name,idempotencyKey:randomUUID()}));
   const path='/api/branches/'+id;
   const startsAt=new Date(Math.floor(Date.now()/60000)*60000+3_637_000).toISOString();
   const schedule={scheduleKind:'interval',everyMs:60000,startsAt,whenRunning:'run_latest'};
   const initial=f.ok(await f.api('POST','/api/branches/deploy',{branchId:id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
    definition:{schema:'ponderosa.branch.v1',name,trigger:{kind:'schedule',configRef:'timer'},entry:'review',
     steps:[{id:'review',kind:'human_gate',prompt:'Approve the check?',editable:false}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},
    bindings:{agents:{},directories:{},triggers:{timer:{enabled:true,sourceConfig:schedule}}}}));
   const trigger=async()=>f.ok(await f.api('GET',path+'/trigger'));
   assert.equal(f.ok(await f.api('PUT',path+'/availability',{enabled:true})).enabled,true);
   const url=web.origin+'/branches?branch='+id;
   const inspector=page.getByRole(mobile?'dialog':'region',{name:'Workflow inspector',exact:true});
   const live=inspector.getByRole('region',{name:'Published trigger',exact:true});
   const interval=inspector.getByRole('spinbutton',{name:'Every',exact:true});
   const unit=inspector.getByRole('combobox',{name:'Unit',exact:true});
   const back=inspector.getByRole('button',{name:'Back to workflow',exact:true});
   const review=page.getByRole('button',{name:'Review changes',exact:true});
   const activate=control=>mobile?control.tap():control.click();
   await page.goto(url);
   await activate(page.getByRole('button',{name:'Every 1 minute',exact:true}));
   await activate(unit);
   await activate(page.getByRole('option',{name:'Seconds',exact:true}));
   await interval.fill('1.5');
   await inspector.getByText('Enter a positive whole number of seconds.',{exact:true}).waitFor();
   await inspector.getByText('Correct the trigger fields before reviewing publication.',{exact:true}).waitFor();
   assert.equal((await trigger()).sourceConfig.everyMs,60000);
   await interval.fill('1');
   await inspector.getByText('Draft · Every 1 second',{exact:true}).waitFor();
   await interval.fill('2');
   await inspector.getByText('Draft · Every 2 seconds',{exact:true}).waitFor();
   await activate(back);
   await activate(review);
   await inspector.getByText('After publishing · Every 2 seconds · Automatic runs on',{exact:true}).waitFor();
   await activate(inspector.getByRole('button',{name:'Publish workflow',exact:true}));
   await inspector.waitFor({state:'hidden'});
   assert.notEqual(f.ok(await f.api('GET',path)).versionId,initial.versionId);
   const saved=await trigger();
   assert.deepEqual(saved.sourceConfig,{...schedule,everyMs:2000});
   assert.equal(saved.nextFireAt,startsAt);
   await page.reload();
   await activate(page.getByRole('button',{name:'Every 2 seconds',exact:true}));
   await live.getByText('Published · Every 2 seconds',{exact:true}).waitFor();
   const formatted=await page.evaluate(value=>new Date(value).toLocaleString(),saved.nextFireAt);
   await live.getByText('Next run '+formatted,{exact:true}).waitFor();
   assert.match(formatted,/:37\b/);
   assert.equal(await interval.inputValue(),'2');
   assert.equal(await unit.textContent(),'Seconds');
   assert.deepEqual(pageErrors,[]);
   console.log(`Seconds validation, publication, reload, and next-run timestamp passed at ${mobile?'390×844 touch':'1440×900 desktop'}`);
  }finally{await context.close()}
 }
 passed=true;
}finally{await browser?.close();await web?.close();await f.dispose(passed)}
