import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const {fixture,until}=await import('../shared/fixture.mjs');
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture();
let browser,web;
const post=async(path,body)=>f.ok(await f.api('POST',path,body));
const read=id=>f.api('GET',`/api/branch-executions/${id}`).then(f.ok);
const wait=(id,match,label)=>until(async()=>match(await read(id)),label,20000);
async function workflow(name,step,edges=[]){
 const owner=await post('/api/branches',{name,idempotencyKey:randomUUID()});
 return post('/api/branches/deploy',{branchId:owner.id,chatId:owner.chatId,expectedVersionId:owner.versionId,idempotencyKey:randomUUID(),
  definition:{schema:'ponderosa.branch.v1',name,entry:step.id,trigger:{kind:'manual'},steps:[step],controls:[],edges,
   policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},bindings:{agents:{},directories:{workspace:f.root}}});
}
const run=(branch,input)=>post(`/api/branches/${branch.id}/executions`,{input,occurrenceKey:randomUUID()});
const review={id:'report-step',label:'Review report',kind:'human_gate',prompt:'Check the report before approving.',editable:true};
const longReport='# Original report\n\n'+Array.from({length:24},(_,i)=>`Finding ${i+1} from the saved proposal.\n\n`).join('')+'Last proposal finding.';
try{
 const editable=await workflow('Editable proposal',review);
 const loop=await workflow('Successive approvals',review,[{id:'repeat',from:review.id,to:review.id,on:'approved',loop:true}]);
 const failed=await workflow('Verify the run manifest',{id:'script-step',label:'Verify manifest',kind:'script',
  runtime:'node',source:"process.stderr.write('Fixture manifest is missing'); process.exitCode=7;",cwdRef:'workspace',timeoutMs:5000});
 const loopRun=await run(loop,'First proposed report.');
 for(const output of ['First accepted report','Second accepted report']){
  const gate=await wait(loopRun.id,detail=>detail.gates.find(item=>item.state==='waiting'),'next canonical approval');
  await post(`/api/branch-gates/${gate.id}/resolve`,{commandKey:randomUUID(),expectedRevision:gate.revision,decision:'approve',output});
 }
 const loopDetail=await wait(loopRun.id,detail=>detail.steps.length===3&&detail.gates.some(gate=>gate.state==='waiting')&&detail,'third approval visit');
 const loopVisits=loopDetail.steps.filter(step=>step.invocation<3);
 assert.deepEqual(loopDetail.steps.map(step=>step.invocation),[1,2,3]);
 assert.deepEqual(loopVisits.map(step=>step.result.output),['First accepted report','Second accepted report']);

 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
 for(const viewport of [{width:1440,height:900},{width:390,height:844},{width:320,height:640}]){
  const phone=viewport.width<400,context=await browser.newContext({viewport,isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
  try{
   const page=await context.newPage();
   page.setDefaultTimeout(12000);
   await page.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
   const select=page.getByRole('region',{name:'Selected Run',exact:true});
   const tray=select.getByRole('complementary',{name:'Step details',exact:true});
   const button=(name,owner=select)=>owner.getByRole('button',{name,exact:true});
   const activate=control=>phone?control.tap():control.click();
   const open=(branch,id)=>page.goto(web.origin+'/branches?'+new URLSearchParams({branch:branch.id,tab:'executions',execution:id}));

   const approvalRun=await run(editable,longReport);
   await wait(approvalRun.id,detail=>detail.gates.some(gate=>gate.state==='waiting'),'editable approval waiting');
   await open(editable,approvalRun.id);
   const card=select.getByRole('region',{name:review.label,exact:true});
   const preview=card.getByRole('region',{name:'Proposed result',exact:true});
   await preview.getByRole('heading',{name:'Original report',exact:true}).waitFor();
   assert.equal(await card.getByRole('textbox').count(),0);
   await activate(button('Show full result',preview));
   const tail=preview.getByText('Last proposal finding.',{exact:true});
   await tail.scrollIntoViewIfNeeded();
   assert.ok(await tail.evaluate(node=>{const rect=node.getBoundingClientRect();return rect.top>=0&&rect.bottom<=innerHeight;}));
   await activate(button('Show less',preview));
   await activate(button('Edit result',card));
   const editor=card.getByRole('textbox',{name:'Proposed Result'});
   assert.equal(await editor.inputValue(),longReport);
   await editor.fill('# Edited report\n\nExact approved decision Ω.');
   await activate(button('Done editing',card));
   await preview.getByRole('heading',{name:'Edited report',exact:true}).waitFor();
   await activate(button('Approve Edited Text',card));
   await wait(approvalRun.id,detail=>detail.execution.state==='completed','edited approval settled');
   const approved=f.ok(await f.api('GET',`/api/branch-executions/${approvalRun.id}/result`));
   assert.equal(approved.output,'# Edited report\n\nExact approved decision Ω.');

   await open(loop,loopRun.id);
   await button('Approve · Visit 3').waitFor();
   await button('Reject · Visit 3').waitFor();
   for(const step of loopVisits){
    await activate(button('View result for Review report · Visit '+step.invocation));
    const result=select.locator('#branch-result-'+step.id);
    await result.and(page.locator(':focus')).waitFor();
    await result.getByText(step.result.output,{exact:true}).waitFor();
   }

   const failure=await run(failed,'Verify the manifest');
   const first=await wait(failure.id,detail=>detail.execution.state==='failed'&&detail,'first failed visit');
   await open(failed,failure.id);
   await activate(button('Retry Step'));
   const confirmation=page.getByRole('dialog',{name:'Retry This Step'});
   await confirmation.getByRole('textbox',{name:'Reason For This Decision'}).fill('Repeat the fixture check.');
   const retry=page.waitForResponse(response=>response.request().method()==='POST'&&response.url().endsWith(`/api/branch-executions/${failure.id}/intervene`));
   await activate(button('Apply Decision',confirmation));
   const retried=await retry;
   assert.ok(retried.ok(),await retried.text());
   assert.equal(retried.request().postDataJSON().attemptId,first.attempts[0].id);
   const afterRetry=await wait(failure.id,detail=>detail.execution.state==='failed'&&detail.steps.length===2&&detail,'separate retry visit');
   assert.deepEqual(afterRetry.steps.map(step=>step.invocation),[1,2]);
   for(const step of afterRetry.steps){
    const name='Verify manifest · Visit '+step.invocation;
    const details=button('Details for '+name);
    const evidence=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/branch-executions/${failure.id}/steps/${step.id}/evidence`);
    await activate(details);
    assert.ok((await evidence).ok());
    await tray.getByText(name,{exact:true}).waitFor();
    await activate(button(/^(Back to Steps|Close)$/,tray));
    await details.and(page.locator(':focus')).waitFor();
   }
   console.log(`Editable output, exact result links, and exact retried visit evidence passed at ${viewport.width} × ${viewport.height}`);
  }finally{await context.close();}
 }
}finally{await browser?.close();await web?.close();await f.dispose();}
