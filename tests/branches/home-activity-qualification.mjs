import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {AgentStore,BranchStore,CoordinationV3Store} from '../../packages/agents/dist/index.js';
import {serveFixture} from '../shared/serve-ui-fixture.mjs';

const {fixture,until}=await import('../shared/fixture.mjs');
const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const evidence=process.env.PONDEROSA_HOME_EVIDENCE;
if(evidence)await mkdir(evidence,{recursive:true});
let store, browser, web;
const f=await fixture({schedulerMaxConcurrentRuns:12,storeFactory:dir=>store=new AgentStore(dir)});
try {
 const read=async url=>f.ok(await f.api('GET',url));
 const post=async(url,body)=>f.ok(await f.api('POST',url,body,{'idempotency-key':randomUUID()}));
 const chat=await f.createChat('Home and activity qualification');
 const coordination=new CoordinationV3Store(store.sqlite);
 const branches=new BranchStore(store.sqlite,coordination);
 const workers=[];
 for(let index=0;index<9;index++){
  const agent=await f.createIdleAgent(chat,'Quiet Worker '+index);
  workers.push(agent);
  f.plans.set(agent.id,[{hold:true}]);
  const definition={schema:'ponderosa.branch.v1',name:'Progressing Workflow '+index,trigger:{kind:'manual'},entry:'work',
   steps:[{id:'work',kind:'agent',target:{kind:'persistent_agent',ref:'worker'},instructions:'Hold disposable work'}],
   controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const branch=branches.deploy({chatId:chat.id,idempotencyKey:randomUUID(),definition,bindings:{agents:{worker:agent.id},directories:{}}});
  branches.accept(branch.id,'qualification','Synthetic input');
 }
 await until(()=>f.turns.length===9,'nine assigned provider turns');
 const approval=await post('/api/branches',{example:'approval',idempotencyKey:randomUUID()});
 for(let index=0;index<45;index++)branches.accept(approval.id,'approval-'+index,'Disposable proposal '+index);
 const broad=await until(async()=>{
  const home=await read('/api/branches/home');
  return home.openActionCount===45&&home;
 },'45 human approvals',30000);
 assert.equal(broad.activeExecutions.items.length,8);
 assert.ok(broad.activeExecutions.items.every(row=>row.operational.state==='waiting_human'));
 assert.ok(broad.activeExecutions.nextCursor);

 const scoped='/api/branches/home?activeScope=working';
 const first=await read(scoped);
 assert.equal(first.activeExecutions.items.length,8);
 const last=await read(scoped+'&activeCursor='+encodeURIComponent(first.activeExecutions.nextCursor));
 assert.equal(last.activeExecutions.items.length,1);
 const progressRows=[...first.activeExecutions.items,...last.activeExecutions.items];
 assert.equal(new Set(progressRows.map(row=>row.id)).size,9);

 const healthUrl='/api/projects/'+chat.projectId+'/agent-health';
 const running=await until(async()=>{
  const health=(await read(healthUrl)).agents.find(row=>row.agentId===workers[0].id);
  return health.runtimeActivity?.lastActivityAt&&health;
 },'exact recorded provider activity');
 assert.equal(running.runtimeOwnership,'running');
 assert.equal(running.providerSessionLive,true);
 assert.ok(Date.parse(running.leaseExpiresAt)>Date.now());

 web=await serveFixture(f);
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN??'/usr/bin/google-chrome',args:['--no-sandbox']});
 for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
  const phone=viewport.width<400;
  const context=await browser.newContext({viewport,isMobile:phone,hasTouch:phone,serviceWorkers:'block',
   timezoneId:'America/Los_Angeles',locale:'en-US'});
  try {
   const page=await context.newPage();
   page.setDefaultTimeout(20000);
   let failPage=true,failRefresh=false,initialResponse;
   let releaseInitial,releaseNext;
   const initialWait=new Promise(resolve=>{releaseInitial=resolve});
   const nextWait=new Promise(resolve=>{releaseNext=resolve});
   await page.route('**/api/branches/home?**',async route=>{
    const url=new URL(route.request().url());
    if(url.searchParams.has('outcomeCursor')) return route.continue();
    if(url.searchParams.has('activeCursor')){
     if(failPage){
      await nextWait;
      return route.fulfill({status:503,json:{error:'Controlled next-page outage'}});
     }
     const response=await route.fetch(), data=await response.json();
     // Replay the overlap possible when a boundary moves before the next read.
     data.activeExecutions.items.unshift(first.activeExecutions.items.at(-1));
     return route.fulfill({response,json:data});
    }
    if(!initialResponse){initialResponse=true;await initialWait;}
    if(failRefresh) return route.fulfill({status:503,json:{error:'Controlled refresh outage'}});
    return route.continue();
   });
   await page.goto(web.origin+'/branches',{waitUntil:'domcontentloaded'});
   const working=page.locator('section').filter({has:page.getByRole('heading',{name:'Working Now'})});
   const needs=page.locator('section').filter({has:page.getByRole('heading',{name:'Needs Attention'})});
   const cards=working.getByText(/^Progressing Workflow /);
   await working.getByText('Loading active executions…').waitFor();
   assert.equal(await working.getByText(/No runs are progressing/).count(),0);
   releaseInitial();
   await cards.first().waitFor();
   assert.equal(await cards.count(),8);
   await needs.getByText('45',{exact:true}).waitFor();
   await working.getByRole('button',{name:'Load More Active Executions'}).click();
   const loadingMore=working.getByRole('button',{name:'Loading…'});
   await loadingMore.waitFor();
   assert.equal(await loadingMore.isDisabled(),true);
   releaseNext();
   await working.getByText('Next page unavailable · current results retained').waitFor();
   assert.equal(await cards.count(),8);
   failPage=false;
   await working.getByRole('button',{name:'Retry Next Page'}).click();
   await working.getByText(last.activeExecutions.items[0].branchName,{exact:true}).waitFor();
   assert.equal(await cards.count(),9);
   assert.equal(await working.getByRole('button',{name:/Load More|Retry Next Page/}).count(),0);
   failRefresh=true;
   const stale=working.getByText('Showing last loaded results.');
   await stale.waitFor();
   assert.equal(await cards.count(),9);
   failRefresh=false;
   await working.getByRole('button',{name:'Retry Refresh'}).click();
   await stale.waitFor({state:'hidden'});
   assert.equal(await cards.count(),9);
   if(evidence){
    await working.scrollIntoViewIfNeeded();
    await page.screenshot({path:join(evidence,`working-${viewport.width}.png`)});
   }

   await needs.locator('[data-home-attention]').first().click();
   await page.getByRole('heading',{name:'Why you’re here',exact:true}).waitFor();
   await page.getByText('Supporting evidence',{exact:true}).filter({visible:true}).first().click();
   await page.getByText(/Disposable proposal /).filter({visible:true}).first().waitFor();

   await page.goto(web.origin+'/projects/'+chat.projectId+'/agents/'+workers[0].id+'?view=chat');
   const expected=await page.evaluate(date=>'Last progress '+new Date(date).toLocaleString(),running.runtimeActivity.lastActivityAt);
   const indicator=page.getByLabel(/Agent Status: Working.*Provider connected/).first();
   await indicator.waitFor();
   if(phone){
    await indicator.click();
    await page.getByRole('status').filter({hasText:expected}).waitFor();
   }else await page.getByText(expected,{exact:true}).waitFor();
   if(evidence)await page.screenshot({path:join(evidence,`agent-status-${viewport.width}.png`)});
   const treePage=await context.newPage();
   await treePage.goto(web.origin+'/projects/'+chat.projectId+'/chats/'+chat.id+'?view=agents');
   const organization=treePage.getByRole('tree',{name:'Agent Organization'});
   const teamProgress=organization.getByText(expected,{exact:true}).first();
   await teamProgress.waitFor();
   assert.ok(await teamProgress.evaluate(element=>element.scrollWidth<=element.clientWidth));
   if(evidence)await treePage.screenshot({path:join(evidence,`agent-tree-${viewport.width}.png`)});
   console.log(`${viewport.width}×${viewport.height}: actual incident page, 45 approvals, exact approval presentation, load error and retry, overlapping page, stale refresh and retry, quiet provider evidence, team status and local time`);
  } finally {await context.close();}
 }

 for(const worker of workers){
  const result=await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',{text:'Controlled workflow complete'});
  assert.equal(result.status,200,JSON.stringify(result.body));
  f.sessions.get(worker.id).finish();
 }
 await until(async()=>!(await read(scoped)).activeExecutions.items.length,'no progressing runs after settlement');
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 await page.goto(web.origin+'/branches');
 await page.getByText('No runs are progressing right now.').waitFor();
 assert.equal(await page.getByRole('button',{name:'Load More Active Executions'}).count(),0);
 assert.equal((await read(scoped)).openActionCount,45);
 await until(async()=>{
  const health=(await read(healthUrl)).agents.find(row=>row.agentId===workers[0].id);
  return health.status==='idle'&&health.latestRun?.status==='completed';
 },'completed worker health');
 await page.goto(web.origin+'/projects/'+chat.projectId+'/agents/'+workers[0].id+'?view=chat');
 await page.getByLabel(/Agent Status: Idle.*Latest Run: Completed/).first().waitFor();
 console.log('390×844: completed work is absent from Working Now, approvals retained, completed Agent is Idle');

 const waiting=await f.createIdleAgent(chat,'Waiting Worker');
 const {requestIds:[requestId]}=coordination.coordinate({
  projectId:chat.projectId,conversationId:chat.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
  requests:[{recipientAgentId:waiting.id,lifetime:{kind:'indefinite'},payload:{text:'Controlled dependency'}}],
 });
 coordination.updateRequest({requestId,updateId:randomUUID(),kind:'waiting_dependency',
  actor:{kind:'agent',id:waiting.id},payload:{text:'Awaiting the dependent task'}});
 const activation=store.sqlite.prepare("SELECT activation_id FROM activation_sources WHERE source_kind='request' AND source_id=?").get(requestId);
 coordination.cancelPendingActivation({activationId:activation.activation_id,projectId:chat.projectId,idempotencyKey:randomUUID()});
 const waitHealth=(await read(healthUrl)).agents.find(row=>row.agentId===waiting.id);
 assert.equal(waitHealth.status,'waiting');assert.equal(waitHealth.phase.requestId,requestId);
 await page.goto(web.origin+'/projects/'+chat.projectId+'/agents/'+waiting.id+'?view=chat');
 const waitStatus=page.getByLabel(/Agent Status: Waiting on request/).first();
 await waitStatus.waitFor();
 await waitStatus.click();
 await page.getByRole('status').filter({hasText:'1 unresolved request'}).waitFor();
 console.log('390×844: canonical dependency wait explains the blocker');
} finally {
 await browser?.close();
 await web?.close();
 await f.dispose();
}
