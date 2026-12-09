import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {fixture,until}=await import('../shared/fixture.mjs');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const f=await fixture();
let browser,web;
try{
 const post=async(url,data)=>f.ok(await f.api('POST',url,data));
 const get=async url=>f.ok(await f.api('GET',url));
 const branch=await post('/api/branches',{name:'Editable approval',idempotencyKey:randomUUID()});
 await post('/api/branches/deploy',{branchId:branch.id,chatId:'',expectedVersionId:'',idempotencyKey:randomUUID(),
  bindings:{agents:{},directories:{}},definition:{schema:'ponderosa.branch.v1',name:branch.name,trigger:{kind:'manual'},
   entry:'review',steps:[{id:'review',label:'Review proposal',kind:'human_gate',prompt:'Review before approving.',editable:true}],
   controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}}});
 const run=await post('/api/branches/'+branch.id+'/executions',{input:'Original fixture proposal',occurrenceKey:randomUUID()});
 const runPath='/api/branch-executions/'+run.id;
 const gate=await until(async()=>(await get(runPath)).gates.find(item=>item.state==='waiting'),'editable gate');
 const notice=await until(async()=>(await get('/api/branches/home')).attention.items.find(item=>item.branchExecutionId===run.id),'gate notice');
 const attentionPath='/api/branches/attention/'+notice.id;
 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});

 for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
  const page=await browser.newPage({viewport,isMobile:viewport.width===390,hasTouch:viewport.width===390,serviceWorkers:'block'});
  try{
   let failure,gateWrites=0;
   page.on('request',request=>{if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/branch-gates/'+gate.id+'/resolve')gateWrites++;});
   await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==web.origin)return route.abort();
    if(failure&&url.pathname===attentionPath){
     const status=failure;
     if(status===503)failure=undefined;
     return route.fulfill({status,json:{error:'Controlled attention read failure'}});
    }
    return route.continue();
   });
   await page.goto(web.origin+'/branches');
   await page.locator('[data-home-attention="'+notice.id+'"]').press('Enter');
   const review=page.locator('#branch-gate-'+gate.id);
   await review.getByRole('button',{name:'Edit result',exact:true}).click();
   const proposal=review.getByRole('textbox',{name:'Proposed Result',exact:true});
   const draft='Keep this unsubmitted edit through a read retry.';
   await proposal.fill(draft);
   failure=503;
   const retry=page.getByRole('button',{name:'Try again',exact:true});
   await retry.waitFor();
   const approve=review.getByRole('button',{name:'Approve Edited Text',exact:true});
   assert.equal(await proposal.inputValue(),draft);
   assert.ok(await approve.isDisabled());
   assert.ok(await review.getByRole('button',{name:'Reject',exact:true}).isDisabled());
   await retry.click();
   await retry.waitFor({state:'hidden'});
   assert.equal(await proposal.inputValue(),draft);
   assert.ok(await approve.isEnabled());
   failure=403;
   await page.getByText(/This item is no longer available/).waitFor();
   assert.equal(await retry.count(),0);
   await review.waitFor({state:'detached'});
   assert.equal(await page.getByText(draft,{exact:true}).count(),0);
   assert.equal(await page.getByText('Original fixture proposal',{exact:true}).count(),0);
   assert.equal(gateWrites,0);
   assert.equal((await get(runPath)).gates.find(item=>item.id===gate.id).state,'waiting');
   console.log('Gate draft, re-verification and denied evidence',viewport.width,gate.id,notice.id);
  }finally{await page.close();}
 }
}finally{
 await browser?.close();
 await web?.close();
 await f.dispose();
}
