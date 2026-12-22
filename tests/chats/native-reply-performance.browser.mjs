import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {setTimeout as pause} from 'node:timers/promises';
import {join} from 'node:path';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {AgentStore,CoordinationV3Store} from '../../packages/agents/dist/index.js';
import {ownedChroma} from '../memory/portability-fixture.mjs';
import {fixture,until} from '../shared/fixture.mjs';
import {inertCodex} from '../shared/inert-codex.mjs';
import {localMemoryFor} from '../../apps/server/dist/local-memory.js';

const {chromium}=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const traceFirstPaint=process.env.REPLY_TRACE_FIRST_PAINT==='1';
const nativeText=process.env.REPLY_NATIVE_TEXT==='1';
const baseline=process.env.REPLY_BASELINE==='1';
const width=Number(process.env.REPLY_WIDTH??1328);
const assistant=process.env.REPLY_SURFACE==='assistant';
const warm=process.env.REPLY_WARM==='1';
const throttle=process.env.REPLY_THROTTLE==='1';
const assistantTabs=assistant&&process.env.REPLY_SECOND_TAB==='1';
const assistantCooldown=assistantTabs&&process.env.REPLY_ASSISTANT_COOLDOWN==='1';
const replyTraffic=url=>{
 const pathname=new URL(url).pathname;
 if(pathname.endsWith('/streams/probe'))return 'probe';
 if(pathname.includes('/reply-streams/'))return pathname.endsWith('/live')?'live':'status';
};
const breakReplyFeed=page=>page.evaluate(()=>{window.replyFeed.close();window.replyFeed.dispatchEvent(new Event('error'));});
async function measure(){
let store,browser,secondTab;
const f=await fixture({
 supportsVoiceReplyStream:true,
 ...(nativeText?{localMemoryForRoot:async root=>({
  // No remote chunks are accessed by these turns. The real memory service
  // and its exact per-Run witness are active on disposable policy state.
  chromaUrl:await ownedChroma(),collectionPrefix:'native_text_fixture',
  modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:join(root,'memory-policy'),provision:true,
 })}:{}),
 webDist:process.env.REPLY_WEB_DIST??new URL('../../apps/web/dist',import.meta.url).pathname,
 storeFactory:data=>(store=new AgentStore(data)),
});
const slices=Array.from({length:25},(_,i)=>'X'+String(i).padStart(3,'0')+'Y');
const answer=slices.join('');
const recoveryDelta=' Reconnected fragment.';
const finalAnswer=throttle||assistantTabs?answer+recoveryDelta:answer;
const sampling=Promise.withResolvers(), reconnectSample=Promise.withResolvers(), finish=Promise.withResolvers();

try{
 const app=assistant?f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app:undefined;
 const chat=app?{id:app.conversationId??app.chatId,projectId:app.projectId}:await f.createChat('Native preview performance');
 const agent=app?{id:app.agentId}:await f.createIdleAgent(chat,'Reply worker');
 const apiPrefix=assistant?'/api/branches/engine':'/api';
 const sockets=new Map();
 if(assistantTabs)f.app.server.prependListener('request',(request,response)=>{
  const path=new URL(request.url,'http://fixture.local').pathname;
  if(!/\/(?:workspace\/stream|agents\/[^/]+\/stream|reply-streams\/[^/]+\/[^/]+\/live)$/.test(path))return;
  const source=request.headers['x-fixture-page'];
  sockets.set(response,{source,path});
  response.once('close',()=>sockets.delete(response));
 });
 const hostFrames=[],workspaceFrames=[];
 if(traceFirstPaint)f.app.server.prependListener('request',(request,response)=>{
  const scoped=request.url.includes('/reply-streams/')&&request.url.includes('/live?');
  const workspace=request.url.includes('/workspace/stream');
  if(!scoped&&!workspace)return;
  const write=response.write;
  response.write=function(chunk,...args){
   const body=String(chunk);
   if(scoped&&hostFrames.length<32&&body.includes('event: reply\n')){
    const frame=JSON.parse(body.split('\ndata: ')[1]);
    hostFrames.push({at:Date.now(),runId:frame.runId,streamId:frame.reply?.streamId,
     sequence:frame.reply?.sequence,marker:frame.reply?.text?.match(/X\d{3}Y/)?.[0]});
   }
   if(workspace&&workspaceFrames.length<24&&body.includes('\ndata: ')){
    const envelope=JSON.parse(body.split('\ndata: ')[1]);
    const event=envelope.event??envelope;
    if(event.conversationId===chat.id||event.conversationIds?.includes(chat.id)||event.agentId===agent.id)
     workspaceFrames.push({at:Date.now(),type:event.type,kind:event.eventType??event.action});
   }
   return write.call(this,chunk,...args);
  };
 });
 const origin=await f.listen();
 const coord=new CoordinationV3Store(store.sqlite);
 let previousRuns=[];
 if(warm){
  f.ok(await f.api('POST',apiPrefix+'/agents/'+agent.id+'/messages',{text:'Warm the retained session',idempotencyKey:randomUUID()}));
  previousRuns=(await f.settled(agent.id,[],apiPrefix)).runs.map(run=>run.id);
 }
 const received=[];
 let authorizedAt,streamId;
 f.plans.set(agent.id,[{output:false,...(nativeText?{nativeFinalResult:finalAnswer}:{}),run:async(session,_input,turn)=>{
  if(!nativeText){
   const operation='fixture-authorize';
   session.events.push({type:'tool_call',id:operation,name:'ponderosa_reply_stream',input:{}});
   const reply=await session.tool('ponderosa_reply_stream',{},operation);
   assert.equal(reply.success,true,reply.text);
   streamId=JSON.parse(reply.text).streamId;
   session.events.push({type:'tool_result',id:operation,output:reply.text,isError:false,voiceReplyStreamId:streamId});
  }
  authorizedAt=Date.now();
  if(!nativeText)await sampling.promise;
  const event=(kind,text,phase='final_answer')=>({type:'response_text',kind,text,phase,itemId:'fixture-final',providerTurnId:turn.turnId});
  session.events.push(event('delta','UNAUTHORIZED COMMENTARY','commentary'));
  session.events.push(event('start',''));
  for(const slice of slices){
   received.push(Date.now());
   session.events.push(event('delta',slice));
   await pause(200);
  }
  if(throttle||assistantTabs){
   await reconnectSample.promise;
   session.events.push(event('delta',recoveryDelta));
  }
  await finish.promise;
  session.events.push(event('complete',finalAnswer));
 }}]);
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome'});
 const context=await browser.newContext({viewport:{width,height:900},serviceWorkers:'block',...width===390?{isMobile:true,hasTouch:true}:{}});
 const page=await context.newPage();
 await context.addInitScript(({trace,chatId,agentId})=>{
  const now=()=>performance.timeOrigin+performance.now();
  window.replyClientTrace=[];
  const record=(type,fields={})=>{
   if(window.replyClientTrace.length<36)window.replyClientTrace.push({type,at:now(),...fields});
  };
  if(trace){
   window.addEventListener('ponderosa:reply-hint',event=>record('hint',{kind:event.detail?.eventType}));
   new PerformanceObserver(list=>{
    for(const entry of list.getEntries()){
     const path=new URL(entry.name).pathname;
     if(path==='/api/conversations/'+chatId||path.includes('/reply-streams/')&&!path.endsWith('/live')){
      record(path.includes('/reply-streams/')?'status-resource':'conversation-resource',{
       sentAt:performance.timeOrigin+entry.startTime,receivedAt:performance.timeOrigin+entry.responseEnd,
      });
     }
    }
   }).observe({type:'resource'});
  }
  window.replyPaints={};
  window.replyFeedStates=[];
  const NativeEventSource=window.EventSource;
  window.EventSource=class extends NativeEventSource{
   constructor(url,options){
    super(url,options);
    const pathname=new URL(url,location.origin).pathname;
    if(trace&&pathname.endsWith('/workspace/stream'))this.addEventListener('message',message=>{
     const {event}=JSON.parse(message.data);
     if(event.conversationId===chatId||event.conversationIds?.includes(chatId)||event.agentId===agentId){
      if(['conversation_changed','message_delivery_changed'].includes(event.type))record(event.type,{kind:event.action});
     }
    });
    if(pathname.endsWith('/live')){
     window.replyFeed=this;
     window.replyFeedStates.push('connecting');
     this.addEventListener('open',()=>window.replyFeedStates.push('open'));
     if(trace)this.addEventListener('reply',event=>{
      const frame=JSON.parse(event.data);
      record('frame',{runId:frame.runId,streamId:frame.reply?.streamId,
       sequence:frame.reply?.sequence,marker:frame.reply?.text?.match(/X\d{3}Y/)?.[0]});
     });
     this.addEventListener('error',()=>window.replyFeedStates.push('error'));
    }
   }
  };
  let firstRow,queued=false,sourceSeen=false;
  const observe=()=>{
   if(queued)return;
   queued=true;
   requestAnimationFrame(()=>requestAnimationFrame(()=>{
    queued=false;
    const rows=[...document.querySelectorAll('article')];
    if(trace&&!sourceSeen&&rows.some(row=>row.textContent?.includes('Reply in this Chat'))){
     sourceSeen=true;
     record('human-row');
    }
    const candidate=rows.find(row=>row.textContent?.includes('X000Y'));
    if(!candidate)return;
    firstRow??=candidate;
    window.replyRowPreserved=firstRow===candidate;
    for(const marker of candidate.textContent.matchAll(/X\d{3}Y/g)){
     window.replyPaints[marker[0]]??=performance.timeOrigin+performance.now();
    }
   }));
  };
  new MutationObserver(observe).observe(document,{childList:true,characterData:true,subtree:true});
 },{trace:traceFirstPaint,chatId:chat.id,agentId:agent.id});
 const requests=[], traffic=[],statusResponses=[],discovery=[];
 const conversationRead=url=>new URL(url).pathname==='/api/conversations/'+chat.id;
 if(traceFirstPaint)page.on('response',async response=>{
  if(conversationRead(response.url())&&discovery.length<24){
   discovery.push({kind:'conversation-response',at:Date.now(),code:response.status()});
  }
  if(statusResponses.length>=8||replyTraffic(response.url())!=='status')return;
  const sample={at:Date.now(),code:response.status()};
  statusResponses.push(sample);
  try{
   const status=await response.json();
   Object.assign(sample,{runId:status.runId,phase:status.runStatus,streamId:status.reply?.streamId,
    marker:status.reply?.text?.match(/X\d{3}Y/)?.[0]});
  }catch(error){sample.error=String(error);}
 });
 const track=(tab,name)=>tab.on('request',request=>{
  const kind=replyTraffic(request.url());
  if(traceFirstPaint&&name==='primary'&&discovery.length<24&&conversationRead(request.url()))
   discovery.push({kind:'conversation-request',at:Date.now()});
  if(!kind)return;
  if(name==='primary')requests.push(kind);
  traffic.push({tab:name,kind,at:Date.now()});
 });
 track(page,'primary');
 if(assistantTabs)await page.setExtraHTTPHeaders({'x-fixture-page':'primary'});
 let denyNext=false, deniedAt, probedAt;
 if(throttle){
  await context.route('**/reply-streams/**/live?*',async request=>{
   if(!denyNext)return request.continue();
   denyNext=false;
   deniedAt=Date.now();
   await request.fulfill({status:429,headers:{'Retry-After':'3'},json:{error:'Controlled stream admission limit'}});
  });
  await context.route('**/streams/probe',async request=>{
   if(!deniedAt||probedAt)return request.continue();
   probedAt=Date.now();
   await request.fulfill({status:429,headers:{'Retry-After':'3'},json:{error:'Controlled stream admission limit'}});
  });
 }
 const route=assistant?origin+'/assistant':origin+'/projects/'+chat.projectId+'/chats/'+chat.id;
 await page.goto(route);
 await page.getByLabel('Message',{exact:true}).waitFor();
 let sendClickedAt,acceptedResponseAt;
 if(assistant&&nativeText){
  await page.getByLabel('Message',{exact:true}).fill('Reply in this Chat');
  const accepted=page.waitForResponse(response=>response.url().endsWith('/agents/'+agent.id+'/messages')&&response.request().method()==='POST');
  sendClickedAt=Date.now();
  await page.getByRole('button',{name:'Send Message',exact:true}).click();
  assert.equal((await accepted).status(),202);
  acceptedResponseAt=Date.now();
 }else if(assistant){
  f.ok(await f.api('POST',apiPrefix+'/agents/'+agent.id+'/messages',{
   text:'Reply in this Chat',idempotencyKey:randomUUID(),activeRunDelivery:'steer',
  }));
 }else{
  f.ok(await f.api('POST','/api/conversations/'+chat.id+'/messages',{
   text:'#'+agent.handle+' Reply in this Chat',idempotencyKey:randomUUID(),
   recipientAgentMentions:[{agentId:agent.id,projectId:chat.projectId,handle:agent.handle,currentHandle:agent.handle,currentTitle:agent.title}],
  }));
 }
 const run=await until(()=>authorizedAt&&coord.activeAgentRun(agent.id),'exact armed Run');
 if(!baseline)await until(()=>requests.includes('live'),'mounted scoped subscription');
 else await pause(800);
 const firstReadCount=requests.filter(method=>method==='status').length;
 sampling.resolve();
 await until(()=>received.length===slices.length,'all paced deltas');
 await pause(350);
 const paints=await page.evaluate(()=>window.replyPaints);
 const firstPaintTrace=traceFirstPaint?await page.evaluate(()=>window.replyClientTrace):undefined;
 const beforeFinalRequests=requests.filter(method=>method==='status').length;
 const latencies=slices.filter(marker=>paints[marker]).map(marker=>Math.round(paints[marker]-received[slices.indexOf(marker)]));
 const sorted=[...latencies].sort((a,b)=>a-b);
 assert.equal(await page.getByText('UNAUTHORIZED COMMENTARY',{exact:false}).count(),0);
 const visible=await page.evaluate(()=>window.replyRowPreserved);
 const source=store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE agent_id=? ORDER BY created_at DESC LIMIT 1').get(agent.id);
 const input=JSON.parse(source.payload_json).communication;
 const sourceId=input.eventId;
 const checkpoints=store.readEvents(agent.id).filter(row=>row.event.type==='voice_reply'&&row.event.reply.runId===run.id&&row.event.reply.state==='streaming').length;
 const statusPath=apiPrefix+'/conversations/'+chat.id+'/reply-streams/'+encodeURIComponent(sourceId)+'/'+agent.id;
 const status=f.ok(await f.api('GET',statusPath));
 if(!nativeText)assert.equal(status.reply.streamId,streamId);
 if(nativeText&&!baseline){
  streamId=status.reply.streamId;
  assert.equal(status.memoryExposure.state,'valid');
 }
 if(!baseline){
  assert.equal(latencies.length,25,'all paced deltas rendered before final');
  // Keep the established explicit-stream budget. Native induction adds the
  // first subscription and status round trip, which this case measures.
  if(!assistantTabs&&!nativeText)assert.ok(sorted[Math.ceil(sorted.length*.95)-1]<250,JSON.stringify(latencies));
  assert.ok(visible,'existing row retains its DOM identity');
  assert.ok(checkpoints<10,'durable checkpoints independent of preview cadence');
  assert.ok(beforeFinalRequests-firstReadCount<=1,'the live window avoids repeat status GETs');
  const foreign=await f.api('GET',statusPath+'/live?streamId=foreign');
  assert.equal(foreign.status,404);
  const liveCount=requests.filter(method=>method==='live').length;
  await breakReplyFeed(page);
  await until(()=>requests.filter(method=>method==='live').length>liveCount,'interrupted subscriber reconnects through a fresh status read');
  assert.ok(requests.filter(method=>method==='status').length>beforeFinalRequests);
 }
 if(!assistant&&!baseline||throttle||process.env.REPLY_SECOND_TAB==='1'){
  const reload=await context.newPage();
  track(reload,'second');
  if(assistantTabs)await reload.setExtraHTTPHeaders({'x-fixture-page':'second'});
  await reload.bringToFront();
  const openedAt=Date.now(),deadline=openedAt+7_000;
  if(assistantCooldown)await reload.addInitScript(until=>localStorage.setItem('ponderosa.background-retry-after.v1',String(until)),deadline);
  await reload.goto(route);
  let foregroundMs;
  if(assistantTabs){
   await reload.getByLabel('Message',{exact:true}).waitFor({timeout:assistantCooldown?6_500:8_000});
   foregroundMs=Date.now()-openedAt;
   if(assistantCooldown)assert.ok(Date.now()<deadline,'the Assistant composer mounts during background cooldown');
  }
  const preview=baseline?reload.getByText(/^X000Y/).first():reload.getByText(answer,{exact:true});
  try{await preview.waitFor({timeout:assistantCooldown?13_000:8_000});}
  catch(error){throw new Error('Second tab preview missing: '+JSON.stringify({body:(await reload.locator('body').innerText()).slice(-900),streams:[...sockets.values()]}),{cause:error});}
  if(assistantTabs&&!throttle){
   await until(async()=>(await Promise.all([page,reload].map(tab=>tab.evaluate(()=>window.replyFeed?.readyState===EventSource.OPEN)))).every(Boolean),
    'both tabs open their exact reply streams');
   const idleStreams=[...sockets.values()];
   assert.equal(idleStreams.length,4,'two workspace feeds and two scoped reply feeds leave room for REST');
   for(const source of ['primary','second']){
    assert.equal(idleStreams.filter(stream=>stream.source===source&&stream.path.endsWith('/live')).length,1);
    assert.equal(idleStreams.filter(stream=>stream.source===source&&stream.path==='/api/branches/engine/workspace/stream').length,1);
   }
   const appendAt=Date.now();
   reconnectSample.resolve();
   await Promise.all([page,reload].map(tab=>tab.getByText(finalAnswer,{exact:true}).waitFor({timeout:5000})));
   console.log(JSON.stringify({assistantTabs:{assistantCooldown,foregroundMs,bothTabsAppendedMs:Date.now()-appendAt,streams:idleStreams}}));
   secondTab=reload;
  }
  if(throttle){
   try {
    await until(()=>reload.evaluate(()=>window.replyFeed?.readyState===EventSource.OPEN),'open second reply subscription');
   } catch(error) {
    const second=await reload.evaluate(()=>({states:window.replyFeedStates,visibility:document.visibilityState}));
    throw new Error(JSON.stringify({traffic,second}),{cause:error});
   }
   const mark=traffic.length;
   denyNext=true;
   await breakReplyFeed(page);
   await until(()=>probedAt,'same admission-class probe after reply denial');
   const key='ponderosa.background-retry-after.v1';
   const untilShared=await reload.waitForFunction(({key,probedAt})=>Number(localStorage.getItem(key))>=probedAt+2900&&Number(localStorage.getItem(key)),{key,probedAt});
   const cooldown=await untilShared.jsonValue();
   assert.ok(cooldown>deniedAt+2800);
   await breakReplyFeed(reload);
   reconnectSample.resolve();
   const tabs=['primary','second'];
   await until(()=>tabs.every(tab=>traffic.slice(mark).some(event=>event.tab===tab&&event.kind==='live'&&event.at>=cooldown)),
    'both tabs reconnect after the shared admission deadline');
   for(const tab of tabs){
    const resume=traffic.slice(mark).filter(event=>event.tab===tab&&event.at>=cooldown);
    assert.equal(resume[0]?.kind,'status','each reconnect starts with a fresh scoped read');
    assert.ok(resume.some(event=>event.kind==='live'));
   }
   assert.deepEqual(traffic.slice(mark).filter(event=>event.at>=probedAt+150&&event.at<cooldown),[],
    'neither tab dispatches a status read, stream, or probe during the shared cooldown');
   await Promise.all([page,reload].map(tab=>tab.getByText(finalAnswer,{exact:true}).waitFor()));
   await until(async()=> (await Promise.all([page,reload].map(tab=>tab.evaluate(()=>window.replyFeed?.readyState===EventSource.OPEN)))).every(Boolean),
    'both reply subscriptions open after expiry');
   console.log(JSON.stringify({deniedAt,probedAt,cooldown,reconnectTraffic:traffic.slice(mark)}));
  }
  if(reload!==secondTab)await reload.close();
 }
 const terminalSentAt=Date.now();
 finish.resolve();
 await f.settled(agent.id,previousRuns,apiPrefix);
 const transcript=assistant?await f.detail(agent.id,apiPrefix):f.ok(await f.api('GET',apiPrefix+'/conversations/'+chat.id));
 const canonical=transcript.messages.filter(m=>m.authorAgentId===agent.id&&m.text===finalAnswer);
 if(nativeText){
  const replyRuns=store.sqlite.prepare('SELECT id,status FROM scheduler_runs WHERE agent_id=? ORDER BY created_at').all(agent.id)
   .filter(row=>!previousRuns.includes(row.id));
  const recoveries=store.sqlite.prepare("SELECT COUNT(*) n FROM agent_activations WHERE agent_id=? AND kind='required_reply_recovery'").get(agent.id).n;
  const memory=store.sqlite.prepare('SELECT attempted,pending,uncertain,unverified FROM memory_exposure_runs WHERE run_id=?').get(run.id);
  assert.deepEqual(memory,{attempted:0,pending:0,uncertain:0,unverified:0},'Local Memory is active and no memory tool was used');
  console.log(JSON.stringify({nativeText,sourceId,streamId,replyRuns,recoveries,canonical:canonical.length,memory}));
  assert.equal(replyRuns.length,1);
  assert.equal(recoveries,0);
 }
 assert.equal(canonical.length,1,'one exact canonical reply');
 await page.getByText(finalAnswer,{exact:true}).waitFor();
 if(!baseline){
  await page.waitForFunction(id=>Boolean(document.getElementById('message-'+id)||document.getElementById('master-message-'+id)),canonical[0].id);
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(()=>window.replyRowPreserved),true,'canonical publication retains the provisional DOM row');
  assert.equal(await page.locator('article').filter({hasText:finalAnswer}).count(),1);
  if(secondTab){
   await secondTab.waitForFunction(id=>Boolean(document.getElementById('message-'+id)||document.getElementById('master-message-'+id)),canonical[0].id);
   assert.equal(await secondTab.locator('article').filter({hasText:finalAnswer}).count(),1);
  }
 }
 const finalStatus=f.ok(await f.api('GET',statusPath));
 assert.equal(finalStatus.reply.canonicalReplyEventId,canonical[0].communicationEventId);
 if(secondTab){
  await page.evaluate(()=>{
   history.pushState(null,'','/home');
   dispatchEvent(new PopStateEvent('popstate'));
  });
  await until(()=>[...sockets.values()].some(stream=>stream.source==='primary'&&stream.path==='/api/workspace/stream'),
   'the core workspace feed resumes after leaving Assistant');
 }
 const distinct=[...new Set(Object.values(paints))].sort((a,b)=>a-b);
 const lease=store.sqlite.prepare('SELECT created_at,started_at,terminal_at FROM scheduler_runs WHERE id=?').get(run.id);
 console.log(JSON.stringify({
  width,baseline,warm,surface:assistant?'assistant':'chat',runId:run.id,firstDeltaMs:latencies[0],p95Ms:sorted[Math.ceil(sorted.length*.95)-1],
  deltasPainted:latencies.length,maxPaintGapMs:Math.round(Math.max(0,...distinct.slice(1).map((value,i)=>value-distinct[i]))),
  statusReads:beforeFinalRequests,streamingStatusReads:beforeFinalRequests-firstReadCount,checkpoints,
  replyTraffic:Object.fromEntries(['status','live','probe'].map(kind=>[kind,traffic.filter(item=>item.kind===kind).length])),
  sendClickedAt,acceptedResponseAt,accepted:input.createdAt,runAccepted:lease.created_at,runStarted:lease.started_at,
  firstStatusRequestAt:traffic.find(item=>item.kind==='status')?.at,firstSubscribeRequestAt:traffic.find(item=>item.kind==='live')?.at,
  providerSubmitted:status.reply.submittedAt,firstObservedModelText:status.reply.firstModelTextAt,firstEligibleReceipt:received[0],
  ...(nativeText?{nativeFixtureStartedAt:authorizedAt}:{authorizationAt:authorizedAt}),firstPreview:status.reply.firstTextAt,
  ...(traceFirstPaint?{firstPaintAt:paints.X000Y,firstStatusResponses:statusResponses,discovery,workspaceFrames,
   firstHostFrames:hostFrames.filter(frame=>frame.runId===run.id).slice(0,4),clientTrace:firstPaintTrace}:{}),
  terminalDispatchToCommitMs:Date.parse(canonical[0].createdAt)-terminalSentAt,
  commitAt:canonical[0].createdAt,settledAt:lease.terminal_at,
 }));
}finally{
 sampling.resolve();
 reconnectSample.resolve();
 finish.resolve();
 await browser?.close();
 await f.dispose();
}

}
if (process.env.REPLY_RETAINED_EXPIRY==='1') await test('Retained ordinary Chat streams after the preceding Run’s memory exposure expires', {timeout:45_000}, async t=>{
 let store,native,browser;
 const f=await fixture({
  webDist:process.env.REPLY_WEB_DIST??new URL('../../apps/web/dist',import.meta.url).pathname,
  storeFactory:data=>(store=new AgentStore(data)),
  nativeAdapterForEngine:async root=>(native=await inertCodex(root,{advertiseModels:true})).adapter,
  localMemoryForRoot:async root=>({
   chromaUrl:await ownedChroma(),collectionPrefix:'retained_native_text',
   modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:join(root,'memory-policy'),provision:true,
  }),
 });
 t.after(async()=>{await browser?.close();await f.dispose();});
 const chat=await f.createChat('Retained native reply');
 const agent=await f.createIdleAgent(chat,'Reply worker');
 const coord=new CoordinationV3Store(store.sqlite);
 const origin=await f.listen();
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome'});
 const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block',...width===390?{isMobile:true,hasTouch:true}:{}});
 await page.addInitScript(()=>{
  window.memoryHints=[];
  window.addEventListener('ponderosa:reply-hint',event=>{
   if(event.detail?.eventType==='memory_changed')window.memoryHints.push(event.detail.executionId??null);
  });
 });
 await page.goto(origin+'/projects/'+chat.projectId+'/chats/'+chat.id);
 await page.getByLabel('Message',{exact:true}).waitFor();
 const canonical=async()=>f.ok(await f.api('GET','/api/conversations/'+chat.id)).messages.filter(row=>row.authorAgentId===agent.id);
 let prior;
 for(const [index,label] of ['Fresh','Retained'].entries()){
  const text=label+' native preview.';
  const sourceText=label+' ordinary Chat input.';
  const sent=f.ok(await f.api('POST','/api/conversations/'+chat.id+'/messages',{
   text:'#'+agent.handle+' '+sourceText,
   recipientAgentMentions:[{agentId:agent.id,projectId:chat.projectId,handle:agent.handle,currentHandle:agent.handle,currentTitle:agent.title}],
   idempotencyKey:randomUUID(),
  }));
  const sourceId=sent.communicationEventId;
  const run=await until(()=>{
   const current=coord.activeAgentRun(agent.id);
   return current&&current.id!==prior?.id&&coord.latestAcknowledgedPromptInjection(current.id)&&current;
  },'acknowledged '+label+' input');
  await page.getByText(sourceText,{exact:false}).waitFor();
  if(prior){
   // Exercise the production retirement path after the successor has mounted
   // and has an acknowledged prompt, while it still has no reply to expose.
   await until(async()=>{
    localMemoryFor(f.app).checkSpeechAuthorities();
    return store.readEvents(agent.id).some(row=>row.event.type==='memory_changed'&&row.event.runId===prior.id);
   },'preceding exposure expires',8000);
   await page.waitForFunction(()=>window.memoryHints.length>0);
  }
  await native.replyFragment('start','');
  const statusPath='/api/conversations/'+chat.id+'/reply-streams/'+encodeURIComponent(sourceId)+'/'+agent.id;
  await until(async()=>f.ok(await f.api('GET',statusPath)).reply?.itemId,'native item admitted');
  await native.replyFragment('delta',text);
  const paint=await page.waitForFunction(value=>{
   const box=document.querySelector('.chat-scroll-region')?.getBoundingClientRect();
   const row=[...document.querySelectorAll('article .chat-message-body')].find(node=>node.textContent.includes(value));
   const bounds=row?.getBoundingClientRect();
   return box&&bounds&&bounds.bottom>box.top&&bounds.top<box.bottom&&performance.timeOrigin+performance.now();
  },text,{timeout:4000});
  const paintedAt=await paint.jsonValue();
  if(prior)assert.equal(await page.evaluate(()=>window.memoryHints.at(-1)),prior.id);
  const open=f.ok(await f.api('GET',statusPath));
  assert.equal(open.reply.state,'streaming');
  assert.equal(open.reply.runId,run.id);
  assert.equal((await canonical()).length,index);
  t.diagnostic(JSON.stringify({label,width,hostToVisibleMs:Math.round(paintedAt-Date.parse(open.reply.firstTextAt))}));
  await native.replyFragment('complete',text);
  const reply=await until(async()=>(await canonical()).find(row=>row.replyStream?.sourceId===sourceId),'exact canonical reply');
  assert.equal(reply.replyStream.runId,run.id);
  assert.equal((await canonical()).length,index+1);
  assert.equal(await page.locator('article').filter({hasText:text}).count(),1);
  assert.equal(coord.requiredReplyObligationsForRun(run.id).filter(row=>row.satisfiedCommunicationId===reply.communicationEventId).length,1);
  prior=run;
 }
 const nativeTurns=(await native.requests()).filter(row=>row.method==='turn/start');
 assert.equal(nativeTurns.length,2);
 assert.equal(nativeTurns[0].params.threadId,nativeTurns[1].params.threadId);
 assert.equal(store.sqlite.prepare("SELECT count(*) n FROM agent_activations WHERE agent_id=? AND kind='required_reply_recovery'").get(agent.id).n,0);
});
else if (nativeText) await test('Mounted native text with Local Memory', measure);
else await measure();
