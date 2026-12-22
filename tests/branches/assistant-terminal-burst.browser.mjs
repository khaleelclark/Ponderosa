// Build the server and web, then run with --import ./tests/shared/workspace-resolution.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { fixture,until } from '../shared/fixture.mjs';
let rootId, releaseRoot, releaseWorkers;
const rootHold = new Promise(r=>{releaseRoot=r});
const holdWorkers = new Promise(r=>{releaseWorkers=r});
let active=0,peak=0, workerStarts=0, rootReceipts=0;
const starts=new Map();
let store, interrupted = false;
const workerResults=new Map();
const f=await fixture({webDist:fileURLToPath(new URL("../../apps/web/dist",import.meta.url)),storeFactory:dir=>{
  store=new AgentStore(dir);
  const append=store.appendCommunicationEvent.bind(store);
  store.appendCommunicationEvent=event=>{
    if(!interrupted && event.text==='Verified JOSH-BURST-ITEM-02'){
      interrupted=true;
      throw Error('Fixture interrupted the journal after SQLite acknowledged');
    }
    return append(event);
  };
  return store;
},schedulerMaxConcurrentRuns:4,providerRunPlan:({agentId,input})=>{
  if(agentId===rootId&&input.prompt.includes('JOSH-BURST-HOLD'))return {run:async session=>{
    await rootHold;
    const reply=await session.tool('ponderosa_message',{intent:'direct_to_user',text:'JOSH-BURST-HOLD completed'});
    assert(reply.success,reply.text);
  }};
  if(agentId!==rootId){
    const marker=input.prompt.match(/JOSH-BURST-ITEM-[0-9]{2}/)?.[0];
    if(!marker)return undefined;
    return {run:async session=>{
      workerStarts++;active++;peak=Math.max(peak,active);
      starts.set(marker,(starts.get(marker)??0)+1);
      try{
        await holdWorkers;
        const text='Verified '+marker;
        const updateId=randomUUID();
        const args={text,updateId};
        if(marker.endsWith('-01')){
          // Model a terminal row committed by a pre-upgrade writer before its
          // passive journal handoff. Let the watch win that same version.
          const run=store.sqlite.prepare(`SELECT r.id,r.fencing_token fencingToken,p.execution_id executionId
            FROM scheduler_runs r JOIN provider_inputs p ON p.scheduler_run_id=r.id
            WHERE r.agent_id=? AND r.status='running'`).get(agentId);
          const c=new CoordinationV3Store(store.sqlite);
          const [requestId]=c.requestIdsAttachedToRun(run.id,agentId);
          args.requestId=requestId;
          const updated=c.updateRequest({requestId,updateId,kind:'completed',actor:{kind:'agent',id:agentId},
            runAuthorization:{runId:run.id,agentId,fencingToken:run.fencingToken},
            payload:{text,executionId:run.executionId,canonicalHandoff:true}});
          await until(()=>store.sqlite.prepare(`SELECT 1 FROM assistant_report_sources s
            JOIN runtime_communications c ON c.id=s.communication_id
            WHERE s.speaker_agent_id=? AND json_extract(c.payload_json,'$.assistantWatch.sourceKey')=?`)
            .get(rootId,`request:${requestId}:${updated.version}`),'watch wins delayed native delivery',20000);
        }
        const reply=await session.tool('ponderosa_update_request',args);
        assert(reply.success,reply.text);
        if(marker.endsWith('-02')){
          assert.equal(JSON.parse(reply.text).recovering,true);
          const retry=await session.tool('ponderosa_update_request',args);
          assert(retry.success,retry.text);
          assert.equal(JSON.parse(retry.text).replayed,true);
        }
        workerResults.set(marker,(workerResults.get(marker)??0)+1);
      }finally{active--}
    }};
  }
  const wakes=input.prompt.match(/Assistant watch wakes for task IDs: (\[[^\n]+?\])\./);
  if(!wakes)return {run:async()=>{}};
  return {run:async session=>{
    for(const taskId of JSON.parse(wakes[1])){
      const call=async args=>{
        const response=await session.tool('ponderosa_assistant_task',args);
        assert(response.success,response.text);return JSON.parse(response.text);
      };
      const {task,requestResults}=await call({operation:'get',taskId});
      const result=requestResults.find(item=>item.state==='completed'&&item.text);
      const evidence=task.evidence.find(item=>item.referenceId===result?.requestId);
      if(!evidence||task.state==='completed')continue;
      await call({operation:'update',taskId,revision:task.revision,patch:{result:result.text}});
      const args={operation:'notify',taskId,evidenceId:evidence.id,text:result.text};
      const first=await call(args);
      // Discard the first receipt and replay the exact handoff.
      assert.deepEqual(await call(args),{...first,replayed:true});
      assert(first.communicationEventId.startsWith('assistant-watch-task-result:'));
      const {task:published} = await call({operation:'get',taskId});
      await call({operation:'update',taskId,revision:published.revision,patch:{state:'completed'}});
      rootReceipts++;
    }
  }};
}});
try{
  const app=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
  rootId=app.agentId;
  f.ok(await f.api('PUT','/api/branches/output-apps/'+rootId+'/schedule',{expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,everyMs:600000}));
  f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:4}));
  f.ok(await f.api('POST','/api/branches/engine/agents/'+rootId+'/messages',{text:'JOSH-BURST-HOLD',idempotencyKey:'hold-root',activeRunDelivery:'queue'}));
  await until(()=>f.turns.some(t=>t.agentId===rootId),'root busy');
  const list='/api/branches/assistant/tasks', headers={'x-ponderosa-assistant':rootId};
  const items=Array.from({length:24},(_,j)=>'JOSH-BURST-ITEM-'+String(j+1).padStart(2,'0'));
  const api=(marker,text=marker)=>f.api('POST',`/api/branches/engine/agents/${rootId}/messages`,{text,idempotencyKey:marker,assistantTask:true});
  const pushes=await Promise.all(items.map(async marker=>({marker,body:f.ok(await api(marker))})));
  assert.equal(new Set(pushes.map(row=>row.body.assistantTask.id)).size,24);
  for(const {marker,body} of pushes.slice(0,8))assert.equal(f.ok(await api(marker)).assistantTask.id,body.assistantTask.id);
  assert.equal((await api(items[0],'Conflicting bytes')).status,409);
  await until(()=>workerStarts===3,'three occupied worker slots',20000);
  assert.equal(f.turns.filter(t=>t.agentId===rootId).length,1);
  assert.equal(f.steers.length,0);
  console.log('Burst admitted 24 tasks, resolved eight replays, rejected changed text and filled three worker slots.');
  releaseWorkers();
  releaseRoot();
  await until(()=>rootReceipts===24,'all terminal watch replays',180000);
  const verify = async () => {
    const own=f.ok(await f.api('GET',list,undefined,headers)).tasks.filter(x=>items.includes(x.outcome));
    assert.equal(own.length,24);
    assert(own.every(task=>task.state==='completed'));
    const messages=(await f.detail(rootId,'/api/branches/engine')).messages;
    for (const marker of items) {
      const result=messages.filter(m=>m.role==='assistant'&&m.text.includes('Verified '+marker));
      assert.equal(result.length,1,marker);
      assert(result[0].communicationEventId.startsWith('assistant-watch-task-result:'));
    }
  };
  await verify();
  assert(interrupted);
  assert.equal(workerStarts,24);
  assert.equal(starts.size,24);
  assert.equal(workerResults.size,24);
  assert([...starts.values(),...workerResults.values()].every(n=>n===1));
  const receipts = () => store.sqlite.prepare("SELECT source_key, communication_id FROM assistant_report_sources WHERE speaker_agent_id=? ORDER BY source_key").all(rootId);
  const initial = receipts();
  assert.equal(initial.length,24);
  await f.reopen();
  await verify();
  assert.deepEqual(receipts(),initial);
  console.log("All 24 notices and their ledger entries survived reopen. Both arrival orders and interrupted acknowledgement passed.");

  const origin=await f.listen();
  const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
  const browser=await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',headless:true});
  try{
    const context=await browser.newContext({serviceWorkers:'block'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const page=await context.newPage();
    await page.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
    const frames=page.locator('[data-assistant-layout] .chat-message-frame');
    await frames.first().waitFor({timeout:18000});
    // The ordinary Assistant opens at a bounded recent window. Load retained
    // history through its existing pagination before counting older notices.
    const scroll=page.locator('[data-assistant-layout] .chat-scroll-region');
    await until(async()=>{
      if(await frames.filter({hasText:/Verified JOSH-BURST-ITEM-/}).count()>=24)return true;
      const more=page.getByRole('button',{name:/Load Older History/i});
      if(await more.count())await more.first().click();
      else await scroll.evaluate(element=>{element.scrollTop=0;});
      return false;
    },'all Assistant result pages mounted',20000);
    for(const marker of items){
      const cell=frames.filter({hasText:'Verified '+marker});
      await cell.first().waitFor({timeout:18000});
      assert.equal(await cell.count(),1,marker);
    }
    await page.reload();
    const newest=frames.filter({hasText:/Verified JOSH-BURST-ITEM-/});
    await newest.last().waitFor({timeout:18000});
    const resultText=(await newest.last().textContent()).match(/Verified JOSH-BURST-ITEM-[0-9]{2}/)[0];
    assert.equal(await frames.filter({hasText:resultText}).count(),1);
  }finally{await browser.close();}
  console.log(JSON.stringify({completed:24,workerPeak:peak,workerResults:workerResults.size,
    watchReceipts:rootReceipts,operatorNotices:initial.length,mountedCases:24,restartPreserved:true}));
}finally{releaseWorkers();releaseRoot();await f.dispose();}
