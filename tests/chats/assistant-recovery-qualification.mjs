// Built standalone Assistant, disposable canonical data and inert native provider only.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createSecureServer} from 'node:http2';
import {request as httpRequest} from 'node:http';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const {AgentStore}=await import('../../packages/agents/dist/store.js');
const {fixture,until}=await import('../shared/fixture.mjs');
const {chromium,webkit,devices}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const root=fileURLToPath(new URL('../../',import.meta.url));
const out=process.env.PONDEROSA_RECOVERY_EVIDENCE??await mkdtemp(path.join(tmpdir(),'ponderosa-assistant-recovery-'));
await mkdir(out,{recursive:true,mode:0o700});const rows=[];let browser,context,f,proxy;
// Match DEV's verified HTTP/2 transport; direct HTTP/1 fixture SSE streams can
// exhaust the browser's per-origin six connections across two tabs.
const certificate=path.join(out,'loopback.crt'),privateKey=path.join(out,'loopback.key');
assert.equal(spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',privateKey,'-out',certificate,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'}).status,0,'Owned loopback TLS certificate');
async function http2Fixture(upstream){
 const target=new URL(upstream),sessions=new Set(),requests=new Set(),protocols=new Set();
 const hop=new Set(['connection','keep-alive','proxy-connection','transfer-encoding','upgrade']);
 const filter=headers=>Object.fromEntries(Object.entries(headers).filter(([name])=>!name.startsWith(':')&&!hop.has(name)));
 const server=createSecureServer({key:await readFile(privateKey),cert:await readFile(certificate),allowHTTP1:true},(incoming,outgoing)=>{
  protocols.add(incoming.httpVersion);const headers=filter(incoming.headers);headers.host=target.host;
  // Only transport origin/port normalization; no API body or authority changes.
  if(headers.origin)headers.origin=upstream;
  const request=httpRequest({hostname:'127.0.0.1',port:target.port,path:incoming.url,method:incoming.method,headers,agent:false},response=>{outgoing.writeHead(response.statusCode,filter(response.headers));response.pipe(outgoing);});
  requests.add(request);request.on('close',()=>requests.delete(request));request.on('error',()=>{if(outgoing.destroyed)return;if(!outgoing.headersSent)outgoing.writeHead(502);outgoing.end();});
  incoming.on('aborted',()=>request.destroy());outgoing.on('close',()=>request.destroy());incoming.pipe(request);
 });
 server.on('session',session=>{sessions.add(session);session.on('close',()=>sessions.delete(session));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return {origin:'https://127.0.0.1:'+server.address().port,protocols,async close(){for(const request of requests)request.destroy();for(const session of sessions)session.destroy();await new Promise(resolve=>server.close(resolve));}};
}
const save=()=>writeFile(path.join(out,'results.json'),JSON.stringify({rows,liveDataChanged:false,realDevice:false},null,2)+'\n');
try{
 for(const engine of (process.env.PONDEROSA_RECOVERY_BROWSERS??'chromium,webkit').split(',')){
  browser=await(engine==='webkit'?webkit:chromium).launch({headless:true,...(engine==='webkit'?{executablePath:process.env.PONDEROSA_WEBKIT_PATH}:{executablePath:'/usr/bin/google-chrome',args:['--no-sandbox']})});
  for(const width of (process.env.PONDEROSA_RECOVERY_SIZES??'1440,390').split(',').map(Number))for(const mode of (process.env.PONDEROSA_RECOVERY_MODES??'light,dark').split(',')){
   const row={name:`${engine}-${width}-${mode}`,passed:false,errors:[],posts:[]};rows.push(row);let store;
   f=await fixture({webDist:process.env.PONDEROSA_RECOVERY_WEB_DIST??path.join(root,'apps/web/dist'),storeFactory:directory=>store=new AgentStore(directory),providerValidatesResumeBeforeTurn:true,
    providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'}});
   try{
    const descriptor=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));assert(descriptor.app?.agentId,'actual designated Assistant');const agentId=descriptor.app.agentId;
    f.plans.set(agentId,[{output:false,run:session=>session.exitWithDetail({exitCode:9})},{}]);
    f.ok(await f.api('POST',`/api/branches/engine/agents/${agentId}/messages`,{text:'Fixture interrupted original task',idempotencyKey:'original-interrupted'}));
    const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agentId),'exact interrupted Assistant session');
    const upstream=await f.listen();
    // The portable WPE build can exercise the same UI over loopback HTTP.
    if(engine==='chromium')proxy=await http2Fixture(upstream);
    const origin=proxy?.origin??upstream;
    assert.equal(new URL(origin).hostname,'127.0.0.1');
    row.recoveryReads=[];
    context=await browser.newContext({...(engine==='webkit'&&width===390?{...devices['iPhone 13'],viewport:{width,height:844}}:{viewport:{width,height:width===390?844:962},isMobile:width===390,hasTouch:width===390}),serviceWorkers:'block',ignoreHTTPSErrors:true});
    await context.addInitScript(mode=>localStorage.setItem('ponderosa-color-mode',mode),mode);await context.addInitScript(()=>{window.__qaRecoveryReads=[];const get=Storage.prototype.getItem;Storage.prototype.getItem=function(key){const value=get.call(this,key);if(key.startsWith('ponderosa.context-recovery:'))window.__qaRecoveryReads.push({key,hasValue:Boolean(value),at:Date.now()});return value;};});
    row.externalRequests=[];context.on('request',request=>{
     const url=new URL(request.url());if(url.origin!==origin)row.externalRequests.push(request.url());
     if(url.pathname.endsWith('/context-recoveries')){
      if(request.method()==='POST')row.posts.push(request.postDataJSON());
      if(request.method()==='GET')row.recoveryReads.push(url.pathname);
     }
    });
    row.networkFailures=[];context.on('requestfailed',request=>row.networkFailures.push({at:Date.now(),url:request.url(),method:request.method(),failure:request.failure()}));
    row.browserErrors=[];const errorObserver=(label,error)=>{row.errors.push(error.message);row.browserErrors.push({label,at:Date.now(),name:error.name,message:error.message,stack:error.stack});};
    const page=await context.newPage();page.setDefaultTimeout(20000);page.on('pageerror',error=>errorObserver('first',error));
    const readRun=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?');
    const original=readRun.get(boundary.sourceRunId);
    assert.equal(original.status,'outcome_unknown');
    const input='Fixture saved later instruction';
    await page.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
    await page.getByRole('textbox',{name:'Message',exact:true}).fill(input);
    await page.getByRole('button',{name:'Send Message',exact:true}).click();
    // An independent activation can complete before the test first reads it.
    const held=await until(()=>store.sqlite.prepare(`
     SELECT * FROM agent_activations
     WHERE agent_id=? AND kind='human_message' AND instr(payload_json,?)>0
       AND id NOT IN (SELECT activation_id FROM scheduler_run_activations WHERE run_id=?)
    `).get(agentId,input,original.id),'saved independent input');
    const runsForInput=store.sqlite.prepare(`
     SELECT r.id,r.status,r.started_at FROM scheduler_run_activations a
     JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=?
    `);
    await until(()=>runsForInput.all(held.id).some(run=>run.status==='completed'),'independent input completes');
    const quiet=async target=>{
     for(const name of ['Recover Assistant','Context Recovery','Try Delivery Again','Finish Cleanup'])assert.equal(await target.getByRole('button',{name,exact:true}).count(),0,name+' is absent from ordinary Chat');
     for(const text of ['Message Saved','Assistant Needs Recovery','Context Handoff Held'])assert.equal(await target.getByText(text,{exact:true}).count(),0,text+' is absent');
    };
    const checkReply=async target=>{
     const reply=target.getByText('Explicit fixture reply',{exact:true});
     await reply.waitFor();
     assert.equal(await reply.count(),1,'Exactly one visible reply to the independent message');
     await quiet(target);
    };
    await checkReply(page);
    await page.reload({waitUntil:'domcontentloaded'});
    await checkReply(page);
    const second=await context.newPage();
    second.setDefaultTimeout(20000);second.on('pageerror',error=>errorObserver('second',error));
    await second.goto(origin+'/assistant',{waitUntil:'domcontentloaded'});
    await checkReply(second);

    assert.deepEqual(readRun.get(original.id),original,'Original Run remains unchanged and unconfirmed');
    const later=runsForInput.all(held.id);
    assert.equal(later.length,1,'Independent input attaches to exactly one Run');
    assert.notEqual(later[0].id,original.id);
    assert.equal(later[0].status,'completed');
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(held.id).payload_json,held.payload_json);
    assert.deepEqual(f.commands.filter(c=>c.agentId===agentId),[],'Independent Send does not invoke native recovery');
    assert.deepEqual(row.posts,[],'No browser recovery mutation');
    assert.deepEqual(row.recoveryReads,[],'No browser recovery polling');
    assert.deepEqual(row.externalRequests,[],'owned loopback only');
    row.originalStatus=original.status;
    row.laterStatus=later[0].status;
    assert.deepEqual(row.errors,[],'Uncaught browser errors invalidate qualification');
    assert((await page.locator('body').evaluate(()=>document.documentElement.scrollWidth))<=width+1);
    await page.screenshot({animations:'disabled',path:path.join(out,row.name+'-independent-reply.png')});row.protocols=proxy?[...proxy.protocols]:['1.1'];
    if(engine==='chromium')assert(row.protocols.includes('2.0'),'Chromium qualification used HTTP/2');
    row.passed=true;console.log('PASS '+row.name);
   }catch(error){row.error=error.stack??String(error);row.fixtureRoot=f?.root;row.dom=[];for(const [index,page]of(context?.pages()??[]).entries()){row.dom.push((await page.locator('body').innerText()).slice(-4000));await page.screenshot({animations:'disabled',path:path.join(out,row.name+'-FAIL-'+index+'.png')}).catch(()=>{});}throw error;}
   finally{await context?.close();context=undefined;await proxy?.close();proxy=undefined;await save();await f?.dispose(false);f=undefined;}
  }
  await browser.close();browser=undefined;
 }
}finally{await context?.close();await proxy?.close();await browser?.close();await f?.dispose(false);await save();console.log(out);}
