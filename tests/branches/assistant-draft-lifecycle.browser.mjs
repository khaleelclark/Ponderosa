// Disposable localhost browser qualification. Build web and server before running.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {fixture,until} from '../shared/fixture.mjs';

const {chromium,webkit}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const engine=process.env.PONDEROSA_DRAFT_BROWSER==='webkit'?'webkit':'chrome';
const width=Number(process.env.PONDEROSA_DRAFT_WIDTH??1440);
const narrow=width<700;
const f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist',import.meta.url))});
let browser,context;
try{
  const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  const prefix='/api/branches/engine';
  const name='Fixture inactive webhook';
  let draft,task;
  f.plans.set(assistant.agentId,[{run:async(session,input)=>{
    async function tool(name,args){
      const result=await session.tool(name,args);
      assert.equal(result.success,true,result.text);
      return JSON.parse(result.text);
    }
    const [communicationEventId]=JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
    ({task}=await tool('ponderosa_assistant_task',{operation:'create',assignment:{communicationEventId,outcome:'Qualify the fixture workflow',acceptanceCriteria:['Check the test Run']}}));
    draft=await tool('ponderosa_branches',{operation:'create',name,idempotencyKey:'fixture-create'});
    assert.equal(draft.enabled,false);
    const {branchId,draftRevision}=draft;
    const edit={operation:'save',branchId,draftRevision,versionId:'',idempotencyKey:'fixture-edit',
      definition:{schema:'ponderosa.branch.v1',name,entry:'review',trigger:{kind:'webhook',configRef:'incoming'},
        steps:[{kind:'human_gate',id:'review',prompt:'Review the fixture',editable:false}],controls:[],edges:[],
        policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}},
      bindings:{agents:{},directories:{},triggers:{incoming:{enabled:true,sourceConfig:{}}}}};
    const saved=await tool('ponderosa_branches',edit);
    assert.equal(saved.versionId,'');
    assert.equal((await tool('ponderosa_branches',edit)).draftRevision,saved.draftRevision);
    await tool('ponderosa_message',{text:`Fixture saved [Assistant workflow](${saved.href})`});
  }}]);
  f.ok(await f.api('POST',`${prefix}/agents/${assistant.agentId}/messages`,{text:'Qualify an inactive fixture workflow',idempotencyKey:randomUUID()}));
  await f.settled(assistant.agentId,[],prefix);
  assert(draft?.branchId&&task?.id);
  const id=draft.branchId,api=`/api/branches/${id}`,path=`/branches?branch=${id}&tab=workflow`;
  const read=async suffix=>f.ok(await f.api('GET',api+suffix));
  assert.deepEqual(await read('/executions'),[]);
  assert.equal((await f.api('GET',api+'/trigger')).status,404);
  await f.reopen();
  const origin=await f.listen();
  browser=engine==='webkit'?await webkit.launch():await chromium.launch({channel:'chrome',args:['--no-sandbox']});
  context=await browser.newContext({viewport:{width,height:narrow?845:960},hasTouch:narrow,isMobile:narrow,serviceWorkers:'block'});
  const errors=[];
  await context.route('**/*',route=>{
    assert.equal(new URL(route.request().url()).origin,origin,'Only disposable loopback traffic');
    return route.continue();
  });
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(12000);
  await page.goto(origin+path,{waitUntil:'domcontentloaded'});
  await page.getByRole('main').getByText('Draft',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'Workflow Actions',exact:true}).filter({visible:true}).first().click();
  await page.getByRole('menuitem',{name:'Rename…',exact:true}).click();
  await page.getByRole('textbox',{name:'Workflow Name',exact:true}).fill('Edited inactive webhook');
  await page.getByRole('button',{name:'Apply To Draft',exact:true}).click();
  await page.getByRole('button',{name:'Save draft',exact:true}).filter({visible:true}).first().click();
  await until(async()=>(await read('/draft')).definition.name==='Edited inactive webhook','saved draft through UI');
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Edited inactive webhook',exact:true}).waitFor();
  assert.equal((await read('')).versionId,'');
  await page.getByRole('button',{name:'Review and publish',exact:true}).filter({visible:true}).first().click();
  await page.getByRole('button',{name:'Publish workflow',exact:true}).click();
  const published=await until(async()=>{const branch=await read('');return branch.versionId&&branch;},'published through UI');
  assert.equal(published.enabled,false);
  assert.equal((await read('/trigger')).enabled,false);
  const eventPath='/api/trigger-webhooks/'+published.triggerId;
  const event=()=>f.api('POST',eventPath,{fixture:'synthetic local event'},{'x-ponderosa-event-id':'fixture-event'});
  assert.equal((await event()).status,404);
  assert.deepEqual(await read('/executions'),[]);
  const testButton=page.getByRole('button',{name:'Test once',exact:true}).filter({visible:true});
  if(!await testButton.count()){
    await page.getByRole('button',{name:'Workflow Actions',exact:true}).filter({visible:true}).first().click();
    await page.getByRole('menuitem',{name:'Test once',exact:true}).click();
  }else await testButton.first().click();
  await page.getByRole('combobox',{name:'Assistant task'}).click();
  await page.getByRole('option',{name:task.outcome,exact:true}).click();
  await page.getByRole('button',{name:'Test once',exact:true}).last().click();
  const test=await until(async()=>(await read('/executions')).find(run=>run.admissionSource==='manual'),'manual fixture test');
  assert.equal(test.versionId,published.versionId);
  assert.equal(test.bindingRevisionId,published.bindingRevisionId);
  assert.equal((await read('/trigger')).enabled,false);
  assert.equal((await event()).status,404);
  await page.waitForURL(url=>url.searchParams.get('execution')===test.id);
  await page.goto(origin+path,{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'Enable',exact:true}).filter({visible:true}).first().click();
  await page.getByText(/When a webhook arrives · Automatic runs on after Enable/).waitFor();
  await page.getByText(/Allowed actions · Request human approval/).waitFor();
  await page.getByText(/Results · Workflow execution history/).waitFor();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole('button',{name:'Enable',exact:true}).last().click();
  await until(async()=>(await read('/trigger')).enabled,'reviewed Enable');
  const first=await event();
  assert.equal(first.status,202);
  const replay=await event();
  assert.equal(replay.status,200);
  assert.equal(replay.body.occurrenceId,first.body.occurrenceId);
  assert.equal((await read('/executions')).filter(run=>run.admissionSource==='automatic').length,1);
  await context.close(); context=undefined;
  await f.reopen();
  assert.equal((await event()).body.occurrenceId,first.body.occurrenceId);
  assert.equal((await read('/executions')).length,2);
  assert.deepEqual(errors,[]);
  console.log(`PASS ${engine} ${width}: mounted edit, reload, publication, exact Test once, reviewed Enable and one replay-safe webhook admission`);
}finally{
  await context?.close();
  await browser?.close();
  await f.dispose();
}
