import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createRequire} from 'node:module';
import {fixture,until} from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const suppliedRoot=await mkdtemp(join(dirname(process.cwd()),'q2-runtime-'));
console.log(JSON.stringify({suppliedRoot}));
const f = await fixture({suppliedRoot,webDist:process.env.Q2_WEB_DIST ?? new URL('../../apps/web/dist',import.meta.url).pathname});
let browser;
try {
 const chatA=await f.createChat('Q2 Alpha'), chatB=await f.createChat('Q2 Beta');
 assert.notEqual(chatA.projectId,chatB.projectId);
 const agentA=await f.createIdleAgent(chatA,'Q2 Reader'), agentB=await f.createIdleAgent(chatB,'Q2 Reader');
 const blocked=await f.createIdleAgent(chatB,'Q2 Held'), failed=await f.createIdleAgent(chatB,'Q2 Failed');
 const decision=await f.createIdleAgent(chatB,'Q2 Decision');
 const sessionA=await f.hold(agentA.id);
 const sessionB=await f.hold(agentB.id);
 const decisionSession=await f.hold(decision.id);
 f.ok(await f.tool(decisionSession,'ponderosa_decision',{question:'Which fixture item should proceed?',mode:'text',blocking:true}));
 const healthPath=chat=>`/api/projects/${chat.projectId}/agent-health`;
 const health=async chat=>f.ok(await f.api('GET',healthPath(chat)));
 await until(async()=> (await health(chatA)).agents.find(row=>row.agentId===agentA.id)?.providerSessionLive, 'canonical Alpha ownership');
 await until(async()=> (await health(chatB)).agents.find(row=>row.agentId===agentB.id)?.providerSessionLive, 'canonical Beta ownership');
 const origin=await f.listen();
 browser=await chromium.launch({executablePath:process.env.CHROME_BIN ?? '/usr/bin/google-chrome',headless:true,args:['--no-sandbox']});
 for (const width of process.env.Q2_COMPACT_ONLY === "1" ? [390] : [1440,390]) {
  const context=await browser.newContext({viewport:{width,height:width===390?844:962},isMobile:width===390,hasTouch:width===390,serviceWorkers:'block'});
  let releaseDirectory,releaseAlpha;
  const directoryGate=new Promise(resolve=>{releaseDirectory=resolve;});
  const alphaGate=new Promise(resolve=>{releaseAlpha=resolve;});
  try {
   const baseline=process.env.Q2_BASELINE==='1';
   const now=Date.now(), stamp=offset=>new Date(now+offset).toISOString();
   const alpha=await health(chatA), beta=await health(chatB);
   const a=alpha.agents.find(row=>row.agentId===agentA.id), b=beta.agents.find(row=>row.agentId===agentB.id);
   const deliveryQueue={ready:0,timed:1,nextAt:stamp(60000),held:2,attached:0,
     holds:[{reason:'scheduler_hold',count:2,since:stamp(-60000)}]};
   const projections=new Map([
     [chatA.projectId,{...alpha,generatedAt:stamp(0),agents:[{...a,leaseExpiresAt:stamp(15000)}]}],
     [chatB.projectId,{...beta,generatedAt:stamp(0),agents:beta.agents.map(row=>({
       ...row,
       ...(row.agentId===agentB.id?{leaseExpiresAt:stamp(120000)}:
         row.agentId===blocked.id?{status:'blocked',reason:'provider_admission_blocked'}:
         row.agentId===failed.id?{status:'failed'}:{}),
     }))}],
   ]);
   let holdDirectory=false,holdAlpha=false,terminal=false,late=false,awaitingDirectory=false,awaitingAlpha=false;
   let betaReads=0, alphaReads=0;
   const errors=[];
   const directoryPath='/api/workspace/directory/agent';
   await context.route('**/api/**',async route=>{
    const url=new URL(route.request().url());
    assert.equal(url.origin,origin);
    if(route.request().method()!=='GET') return route.continue();
    if(url.pathname===directoryPath){
     const response=await route.fetch();
     const body=await response.json();
     if(holdDirectory){
      awaitingDirectory=true;
      await directoryGate;
     }
     for(const row of [...body.items??[],...body.starredItems??[]]){
      const exact=projections.get(row.project.id)?.agents.find(item=>item.agentId===row.agent.id);
      if(exact){row.health=exact;row.healthConfirmedAt=stamp(0);}
     }
     return route.fulfill({response,json:body});
    }
    const isAlpha=url.pathname===healthPath(chatA);
    if(isAlpha || url.pathname===healthPath(chatB)){
     if(isAlpha) alphaReads++; else betaReads++;
     const snapshot=projections.get(isAlpha?chatA.projectId:chatB.projectId);
     if(isAlpha && holdAlpha){
      awaitingAlpha=true;
      await alphaGate;
     }
     if(isAlpha && terminal && !late) return route.fulfill({json:{...snapshot,generatedAt:stamp(20000),
       agents:snapshot.agents.map(row=>({...row,status:'failed',reason:'last_run_failed'}))}});
     return route.fulfill({json:snapshot});
    }
    return route.continue();
   });
   await context.addInitScript(() => {
    Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'visible'});
    Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});
   });
   const page=await context.newPage(), detailsA=await context.newPage(), detailsB=await context.newPage();
   const refresh=session=>{
    const id=crypto.randomUUID();
    session.events.push({type:'tool_call',id,name:'read_fixture',input:{}});
    session.events.push({type:'tool_result',id,output:'Controlled health refresh'});
   };
   for(const view of [page,detailsA,detailsB]) view.setDefaultTimeout(10000);
   for(const view of [page,detailsA,detailsB]) view.on('pageerror',error=>errors.push(error.message));
   const direct=(chat,agent)=>origin+`/projects/${chat.projectId}/agents/${agent.id}?view=chat`;
   await Promise.all([page.goto(origin+'/manage/agents'),detailsA.goto(direct(chatA,agentA)),detailsB.goto(direct(chatB,agentB))]);
   console.log(JSON.stringify({width,step:'mounted paths',paths:[page.url(),detailsA.url(),detailsB.url()]}));
   const aStatus=()=>detailsA.getByLabel(/Agent Status:/).first();
   const bStatus=()=>detailsB.getByLabel(/Agent Status:/).first();
   await page.getByRole('treeitem').filter({hasText:'Q2 Reader'}).first().waitFor();
   await detailsB.getByLabel(/Agent Status: Working/).first().waitFor();
   await detailsA.getByLabel(/Agent Status: Working/).first().waitFor();
   console.log(JSON.stringify({width,step:'initial Working'}));
   const initial={a:await aStatus().getAttribute('aria-label'),b:await bStatus().getAttribute('aria-label')};
   await page.getByRole('treeitem').filter({hasText:'Q2 Held'}).getByLabel(/Agent Status: Waiting for admission/).waitFor();
   await page.getByRole('treeitem').filter({hasText:'Q2 Failed'}).getByLabel(/Agent Status: Error/).waitFor();
   await page.getByRole('treeitem').filter({hasText:'Q2 Decision'}).getByLabel(/Agent Status: Needs your review/).waitFor();
   holdDirectory=true;
   const filter=page.getByRole('textbox',{name:/Search/}).first();
   await filter.fill('Q2');
   await until(()=>awaitingDirectory,'directory response held');
   console.log(JSON.stringify({width,step:'held directory'}));
   const directoryB=await bStatus().getAttribute('aria-label');
   if(!baseline) assert.match(directoryB,/Working/);
   holdDirectory=false;
   releaseDirectory();
   // Fresh events run through the ordinary workspace stream and invalidate the exact health key.
   holdAlpha=true;
   const before=betaReads;
   refresh(sessionA); refresh(sessionB);
   await until(()=>awaitingAlpha && betaReads>before,'Alpha health held and Beta health refreshed',12000);
   const heldB=await bStatus().getAttribute('aria-label');
   if(!baseline) assert.match(heldB,/Working/);
   if(baseline){
    const heldA=await aStatus().getAttribute('aria-label');
    await detailsA.getByLabel(/Agent Status: Run status unverified/).first().waitFor();
    const oldLabel=await aStatus().getAttribute('aria-label');
    console.log(JSON.stringify({width,baseline,initial,heldA,heldB,oldLabel,alphaReads,betaReads,errors}));
    assert.deepEqual(errors,[]);
    continue;
   }
   await detailsA.getByLabel(/Agent Status: Last seen working/).first().waitFor({timeout:20000});
   const readerRows=page.getByRole('treeitem').filter({hasText:'Q2 Reader'});
   await readerRows.getByLabel(/Agent Status: Last seen working/).first().waitFor();
   await readerRows.getByLabel(/Agent Status: Working/).first().waitFor();
   const expired=await aStatus().getAttribute('aria-label');
   assert.match(expired,/Runtime ownership expired/);
   const confirmation = await detailsA.evaluate(value => new Date(value).toLocaleString(), stamp(0));
   let keyboardDisclosure = false;
   if (width === 390) {
    const compact = detailsA.getByRole('button', {name: /^Agent Status: Last seen working/});
    const name = await compact.getAttribute('aria-label');
    assert.equal((name.match(/Agent Status:/g) ?? []).length, 1, name);
    assert.equal((name.match(/Last progress/g) ?? []).length, 1, name);
    assert.ok(name.includes('Last confirmed ' + confirmation), name);
    assert.match(await compact.innerText(), /^Last seen working/);
    const namedButton = detailsA.getByRole('button', {name, exact: true});
    await detailsA.bringToFront();
    for (let step = 0; step < 80 && !await namedButton.evaluate(node => node === document.activeElement); step++) {
     await detailsA.keyboard.press('Tab');
    }
    assert.ok(await namedButton.evaluate(node => node === document.activeElement), 'reachable by Tab');
    await detailsA.keyboard.press('Enter');
    const disclosed = detailsA.getByRole('status').filter({hasText: name});
    await disclosed.waitFor();
    assert.ok((await disclosed.innerText()).includes('Last confirmed ' + confirmation));
    await detailsA.keyboard.press('Escape');
    await disclosed.waitFor({state:'hidden'});
    assert.ok(await namedButton.evaluate(node => node === document.activeElement), 'focus returns after Escape');
    keyboardDisclosure = true;
   } else {
    const detail = await aStatus().getAttribute('title');
    assert.equal((detail.match(/Agent Status:/g) ?? []).length, 1, detail);
    assert.ok(detail.includes('Last confirmed ' + confirmation), detail);
   }
   assert.match(await bStatus().getAttribute('aria-label'),/Working/);
   terminal=true;holdAlpha=false;releaseAlpha();
   await detailsA.getByLabel(/Agent Status: Error/).first().waitFor();
   const beforeLate=alphaReads;
   late=true;
   const lateRead=detailsA.waitForResponse(response=>response.url().endsWith(healthPath(chatA)),{timeout:20000});
   refresh(sessionA);
   const lateResponse=await lateRead;
   assert.equal((await lateResponse.json()).agents[0].executionId,a.executionId);
   assert.ok(alphaReads>beforeLate);
   await detailsA.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.match(await aStatus().getAttribute('aria-label'),/Error/);
   assert.deepEqual(errors,[]);
   const phases = [];
   const betaProjection=projections.get(chatB.projectId);
   for (const [label, phaseHealth, identity, evidence] of [
    ['Waiting on Agent', {status:'waiting',phase:{kind:'waiting_on_request',requestId:'request-current',
      dependencyCount:1,additionalDependencyCount:0,counterpartyAgentIds:[agentA.id]}},
      /Request request-current; 1 unresolved request/,'Request request-current'],
    ['Stopping', {status:'running',runtimeOwnership:'cancelling',
      phase:{kind:'stopping',executionId:b.executionId,schedulerRunId:'run-current'}},
      /Execution .*; Run run-current/,'Run run-current'],
   ]) {
    projections.set(chatB.projectId,{...betaProjection,generatedAt:new Date().toISOString(),
      agents:betaProjection.agents.map(row=>row.agentId===agentB.id?{...row,...phaseHealth,deliveryQueue}:row)});
    await detailsB.reload();
    const status=bStatus();
    try {
     await detailsB.waitForFunction((text) => [...document.querySelectorAll('[aria-label^="Agent Status:"]')]
       .some(node => [node.getAttribute('title'),node.getAttribute('aria-label')].some(value => value?.includes(text))),
       evidence,{timeout:10000});
    } catch(error) {
     console.error(JSON.stringify({width,label,statuses:await detailsB.locator('[aria-label^="Agent Status:"]').evaluateAll(nodes=>
       nodes.map(node=>[node.getAttribute('aria-label'),node.getAttribute('title')]))}));
     throw error;
    }
    const name=await status.getAttribute(width===390?'aria-label':'title');
    const single=name.startsWith('Agent Status: ' + label) &&
      name.split('Agent Status:').length===2 && name.split(label).length===2;
    assert.match(name,identity);
    assert.match(name,/1 timed · next at .*2 held.*Scheduler hold.*message delivery/);
    phases.push({label,name,single});
   }
   console.log(JSON.stringify({width,phases}));
   if (process.env.Q2_PHASE_RED === '1') assert.ok(phases.every(phase=>!phase.single),JSON.stringify(phases));
   else assert.ok(phases.every(phase=>phase.single),JSON.stringify(phases));
   console.log(JSON.stringify({width,initial,directoryB,heldB,expired,keyboardDisclosure,lateWon:false,alphaReads,betaReads,errors}));
  } catch(error) { console.error(error); throw error; } finally {
   releaseDirectory?.();releaseAlpha?.();
   await context.close();
  }
 }
 // Close the actual held provider spans before ending the disposable fixture.
 sessionA.finish();
} finally {
 await browser?.close();
 await f.dispose();
}
