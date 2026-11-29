import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const {fixture,until}=await import('../shared/fixture.mjs');
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture();
const write=async(path,body)=>f.ok(await f.api('POST',path,body));
const read=async id=>f.ok(await f.api('GET','/api/branch-executions/'+id));
const fullResult=async id=>f.ok(await f.api('GET','/api/branch-executions/'+id+'/result'));
let browser,web;
try{
 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
 for(const viewport of [{width:320,height:640},{width:390,height:844}]){
  const phone=viewport.width<400;
  const context=await browser.newContext({viewport,isMobile:phone,hasTouch:phone,serviceWorkers:'block'});
  try{
   const page=await context.newPage();
   page.setDefaultTimeout(15_000);
   const activate=control=>phone?control.tap():control.click();
   await page.route('**/*',route=>new URL(route.request().url()).origin===web.origin?route.continue():route.abort());
   const selected=page.getByRole('region',{name:'Selected Run'});
   const approve=selected.getByRole('button',{name:'Approve',exact:true});
   const reject=selected.getByRole('button',{name:'Reject',exact:true});
   async function arrival(){
    await page.waitForFunction(()=>[...document.querySelectorAll('[aria-label="Selected Run"] button')].some(button=>button.textContent==='Approve'&&!button.disabled));
    const frame=await selected.boundingBox();
    assert.equal(await selected.evaluate(node=>node.scrollTop),0);
    for(const button of [approve,reject]){
     const bounds=await button.boundingBox();
     assert.ok(bounds&&bounds.y>=frame.y&&bounds.y+bounds.height<=Math.min(frame.y+frame.height,viewport.height),JSON.stringify({viewport,bounds,frame}));
    }
   }
   const wait=async(id,state)=>until(async()=>{const detail=await read(id);return detail.execution.state===state&&detail;},state,20_000);
   async function launch(branch,input=''){
    const run=await write('/api/branches/'+branch.id+'/executions',{input,occurrenceKey:randomUUID()});
    await wait(run.id,'waiting');
    await page.goto(web.origin+'/branches?'+new URLSearchParams({branch:branch.id,tab:'executions',execution:run.id}));
    await arrival();
    return run;
   }
   await page.goto(web.origin+'/branches');
   await page.getByRole('heading',{name:'Workflows',exact:true}).waitFor();
   const sample=await write('/api/branches',{example:'approval',idempotencyKey:randomUUID()});
   for(const decision of ['approve','reject']){
    const run=await launch(sample);
    assert.doesNotMatch(await selected.innerText(),/Waiting on a person|waiting for review/i);
    const resolved=page.waitForResponse(res=>res.url().includes('/api/branch-gates/')&&res.request().method()==='POST');
    await activate(decision==='approve'?approve:reject);
    const response=await resolved;
    assert.ok(response.ok(),await response.text());
    const completed=await until(async()=>{const detail=await read(run.id);return detail.gates[0]?.state==='resolved'&&detail;},decision,20_000);
    assert.equal(completed.gates[0].resolution.decision,decision);
    const expected=decision==='approve'?'Sample request approved':'Approval rejected at Review sample request.';
    assert.equal(completed.execution.output,expected);
    await selected.getByRole('region',{name:'Results',exact:true}).getByText(expected,{exact:true}).waitFor();
    await selected.getByText(decision==='approve'?'Review sample request · Approved · Sample request approved':'Review sample request · Rejected',{exact:true}).waitFor();
    assert.equal(await approve.count(),0);
   }

   const scorecard='# Blind scorecard\n\n| Candidate | Hard checks |\n|---|---|\n| A | Passed |\n| B | Failed |\n\nChoose A or **No winner**.\n\n'+
    'Supporting detail for the pinned trial.\n\n'.repeat(55)+'End of scorecard evidence.';
   const prompt='Read the scorecard and choose A or No winner. '+
    'Compare the eligibility criteria before selecting a result. '.repeat(14);
   const promptEnding=' End of review prompt.';
   const longPrompt=prompt.slice(0,800-promptEnding.length)+promptEnding;
   const gateLabel='Record a blind verdict';
   async function deploy(description,prompt,choices,previous,label=gateLabel){
    const name=description+' '+viewport.width;
    const owner=previous??await write('/api/branches',{name,idempotencyKey:randomUUID()});
    return write('/api/branches/deploy',{branchId:owner.id,chatId:previous?.chatId??'',expectedVersionId:previous?.versionId??'',idempotencyKey:randomUUID(),
     bindings:{agents:{},directories:{}},definition:{schema:'ponderosa.branch.v1',name,entry:'verdict',trigger:{kind:'manual'},controls:[],edges:[],
      steps:[{id:'verdict',...(label===null?{}:{label}),kind:'human_gate',prompt,choices,editable:false}],
      policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}}});
   }
   const unlabeled=await deploy('Unlabeled approval','Approve this document?',undefined,undefined,null);
   const authored='Approval rejected at verdict.';
   const authoredRun=await launch(unlabeled,authored);
   await activate(approve);
   const results=selected.getByRole('region',{name:'Results',exact:true});
   await results.getByText(authored,{exact:true}).waitFor();
   assert.equal((await fullResult(authoredRun.id)).output,authored);
   const rejectedRun=await launch(unlabeled,'Review the document.');
   await deploy('Unlabeled approval','Approve this document?',undefined,unlabeled,'Current approval title');
   await activate(reject);
   await results.getByText('Approval rejected.',{exact:true}).waitFor();
   assert.doesNotMatch(await results.innerText(),/verdict|Current approval title/);
   assert.equal((await fullResult(rejectedRun.id)).output,authored);
   await activate(selected.locator('summary').filter({hasText:/^Technical Details/}));
   await activate(selected.locator('summary').filter({hasText:/^Step IDs$/}));
   await selected.locator('code').getByText('verdict',{exact:true}).waitFor();
   if(phone)await activate(page.getByRole('button',{name:'Back to Run History',exact:true}));
   const history=page.getByRole('region',{name:'Run History',exact:true});
   await history.getByText('Approval rejected.',{exact:true}).waitFor();
   await history.getByText(authored,{exact:true}).waitFor();
   assert.equal(await history.getByText(authored,{exact:true}).count(),1,'Only the authored run shows the literal text');
   console.log('Unlabeled rejection in Results and Run History, authored result, and technical ID passed at '+viewport.width+' × '+viewport.height);

   const benchmark=await deploy('Disposable blind verdict',longPrompt,['A','No winner']);
   const run=await launch(benchmark,scorecard);
   const gate=selected.getByRole('region',{name:gateLabel});
   assert.deepEqual(await gate.getByRole('radio').evaluateAll(radios=>radios.map(radio=>radio.value)),['A','No winner']);
   await arrival();
   await activate(gate.getByText('Supporting evidence',{exact:true}));
   await gate.getByRole('table').getByRole('cell',{name:'Failed',exact:true}).waitFor();
   await gate.getByText('End of scorecard evidence.',{exact:true}).waitFor();
   await activate(gate.getByRole('radio',{name:'No winner',exact:true}));
   await activate(approve);
   const completed=await wait(run.id,'completed');
   assert.equal(completed.gates[0].resolution.choice,'No winner');
   assert.equal(completed.execution.output,'No winner');
   await selected.getByRole('region',{name:'Results',exact:true}).getByText('No winner',{exact:true}).waitFor();
   const reviewPrompt='Compare the eligibility criteria before selecting a result. '.repeat(14);
   const longChoices=[
    'Approve the proposed change and apply the supplied rollout plan with the standard review. Confirm ownership of reporting and verify the handoff requirements.',
    'Approve the proposed change but request a staged rollout after the additional validation. Add the follow-up check to the acceptance record.',
    'Request a revised proposal with additional acceptance criteria before the rollout begins. Include the known limitations in the updated report.',
   ];
   const longChoiceBranch=await deploy('Three long options',reviewPrompt,longChoices);
   const region=gate.getByRole('region',{name:'Review prompt and choices'});
   const lastChoice=longChoices.at(-1);
   for(const input of ['keyboard','touch']){
    const next=await launch(longChoiceBranch);
    assert.equal(await region.getByText(reviewPrompt,{exact:true}).textContent(),reviewPrompt);
    assert.deepEqual(await region.getByRole('radio').evaluateAll(radios=>radios.map(radio=>radio.value)),longChoices);
    const geometry=await region.evaluate(node=>({top:node.scrollTop,max:node.scrollHeight-node.clientHeight,width:node.clientWidth,contentWidth:node.scrollWidth}));
    assert.equal(geometry.top,0);
    assert.ok(geometry.max>0&&geometry.contentWidth<=geometry.width,JSON.stringify(geometry));
    assert.ok(await gate.getByText('Review prompt · 3 choices',{exact:true}).isVisible());
    const radios=region.getByRole('radio');
    if(input==='keyboard'){
     await region.press('End');
     await page.waitForFunction(max=>Math.abs(document.querySelector('[aria-label="Review prompt and choices"]').scrollTop-max)<=1,geometry.max);
     await radios.first().press('ArrowDown');
     await page.keyboard.press('ArrowDown');
    }else{
     await activate(radios.last());
    }
    assert.equal(await radios.last().isChecked(),true);
    await arrival();
    await activate(approve);
    const settled=await wait(next.id,'completed');
    assert.equal(settled.gates[0].resolution.choice,lastChoice);
    assert.equal((await fullResult(next.id)).output,lastChoice);
    await selected.getByRole('region',{name:'Results',exact:true}).getByText(lastChoice,{exact:true}).waitFor();
    console.log('Three long choices via '+input+' passed at '+viewport.width+' × '+viewport.height);
   }

   const maxLabel=('Read the complete decision and record the selected alternative. '.repeat(170)).slice(0,9_990)+' Final end';
   const maxChoices=[...Array.from({length:29},(_,index)=>'Option '+(index+1)),maxLabel];
   const maximum=await deploy('Maximum option count and label',longPrompt,maxChoices);
   const maxRun=await launch(maximum);
   const picker=region.getByRole('combobox',{name:'If approved'});
   await activate(picker);
   const menu=page.getByRole('listbox',{name:'If approved'});
   assert.equal(await menu.getByRole('option').count(),30);
   const maxOption=menu.getByRole('option').last();
   assert.equal(await maxOption.textContent(),maxLabel);
   await page.keyboard.press('End');
   await page.keyboard.press('Enter');
   await menu.waitFor({state:'hidden'});
   assert.equal(await picker.textContent(),maxLabel);
   await arrival();
   await activate(approve);
   const maxResult=await wait(maxRun.id,'completed');
   assert.equal(maxResult.gates[0].resolution.choice,maxLabel);
   assert.equal((await fullResult(maxRun.id)).output,maxLabel);
   console.log('30 choices and a 10,000-character label passed at '+viewport.width+' × '+viewport.height);
   const oldTitle='Review the saved report',newTitle='Review the renamed report';
   const readonly=await deploy('Read-only report',longPrompt,undefined,undefined,oldTitle);
   const readonlyRun=await write('/api/branches/'+readonly.id+'/executions',{input:scorecard,occurrenceKey:randomUUID()});
   await wait(readonlyRun.id,'waiting');
   const renamed=await deploy('Read-only report',longPrompt,undefined,readonly,newTitle);
   assert.notEqual(renamed.versionId,readonly.versionId);
   const versionPath=web.origin+`/api/branches/${readonly.id}/versions/${readonly.versionId}`;
   let requests=0,releaseVersion;
   const heldVersion=new Promise(resolve=>{releaseVersion=resolve;});
   await page.route(versionPath,async route=>{requests++;await heldVersion;await route.continue();});
   try{
    await page.goto(web.origin+'/branches?'+new URLSearchParams({branch:readonly.id,tab:'executions',execution:readonlyRun.id}));
    const fallback=selected.getByRole('region',{name:'Approval required',exact:true});
    await fallback.getByRole('heading',{name:'Approval required',exact:true}).waitFor();
    assert.equal(requests,1);
    assert.equal(await fallback.getByText('verdict',{exact:true}).count(),0);
    assert.equal(await selected.getByRole('heading',{name:newTitle,exact:true}).count(),0);
    const preview=fallback.getByRole('region',{name:'Proposed result',exact:true});
    await preview.getByRole('heading',{name:'Blind scorecard',exact:true}).waitFor();
    const prompt=fallback.getByRole('region',{name:'Review prompt',exact:true});
    assert.equal(await prompt.getByText(longPrompt,{exact:true}).textContent(),longPrompt);
    assert.equal(await fallback.getByRole('button',{name:'Edit result',exact:true}).count(),0);
    assert.equal(await fallback.getByRole('textbox',{name:'Proposed Result'}).count(),0);
    const preceding=await preview.evaluate(node=>{
     const controls=[...node.parentElement.querySelectorAll('button')].filter(button=>['Approve','Reject'].includes(button.textContent));
     return controls.length===2&&controls.every(button=>Boolean(node.compareDocumentPosition(button)&Node.DOCUMENT_POSITION_FOLLOWING));
    });
    assert.equal(preceding,true);
    const scrollable=preview.getByRole('region',{name:'Scrollable proposed result'});
    assert.ok(await scrollable.evaluate(node=>node.scrollHeight>node.clientHeight&&node.scrollWidth===node.clientWidth));
    releaseVersion();
    const historical=selected.getByRole('region',{name:oldTitle,exact:true});
    await historical.getByRole('heading',{name:oldTitle,exact:true}).waitFor();
    assert.equal(await selected.getByRole('heading',{name:newTitle,exact:true}).count(),0);
    await activate(historical.getByRole('button',{name:'Show full result',exact:true}));
    await historical.getByRole('table').getByRole('cell',{name:'Failed',exact:true}).waitFor();
    const tail=historical.getByText('End of scorecard evidence.',{exact:true});
    await tail.scrollIntoViewIfNeeded();
    assert.ok(await tail.evaluate(node=>{const rect=node.getBoundingClientRect();return rect.top>=0&&rect.bottom<=innerHeight;}));
    await activate(historical.getByRole('button',{name:'Show less',exact:true}));
    await activate(historical.getByRole('button',{name:'Approve',exact:true}));
    assert.equal((await wait(readonlyRun.id,'completed')).gates[0].resolution.decision,'approve');
    assert.equal((await fullResult(readonlyRun.id)).output,scorecard);
    const technical=selected.locator('summary').filter({hasText:/^Technical Details/});
    await activate(technical);
    const ids=selected.locator('summary').filter({hasText:/^Step IDs$/});
    await activate(ids);
    await selected.locator('code').getByText('verdict',{exact:true}).waitFor();
   }finally{releaseVersion();await page.unroute(versionPath);}
   console.log('Long read-only proposal, pinned step title, and exact approved result passed at '+viewport.width+' × '+viewport.height);
   console.log('Short and long approval prompts, both decisions, and Markdown scorecard passed at '+viewport.width+' × '+viewport.height);
  }finally{await context.close()}
 }
}finally{
 await browser?.close();await web?.close();await f.dispose();
}
