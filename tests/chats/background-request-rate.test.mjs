import assert from 'node:assert/strict';
import test from 'node:test';
import '../shared/web-typescript-loader.mjs';
const {requestJson,realApi}=await import('../../apps/web/src/api/real.ts');
const {shouldRetryQuery}=await import('../../apps/web/src/api/queryRetry.ts');

test('scoped reply reads bypass the local grace period and retain shared Retry-After',async t=>{
 const now=Date.now();
 t.mock.timers.enable({apis:['Date','setTimeout'],now});
 const currentStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let sharedDeadline=0;
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
  getItem:()=>sharedDeadline?String(sharedDeadline):null,
 }});
 t.after(()=>{
  if(currentStorage)Object.defineProperty(globalThis,'localStorage',currentStorage);
  else delete globalThis.localStorage;
 });
 t.mock.method(globalThis,'fetch',async path=>Response.json({path}));
 const seen=()=>globalThis.fetch.mock.calls.map(call=>call.arguments[0]);
 const {prioritizeForegroundWork}=await import('../../apps/web/src/api/backgroundCooldown.ts');
 prioritizeForegroundWork();
 const backgroundController=new AbortController();
 const background=requestJson('/api/conversations/chat',{signal:backgroundController.signal});
 const immediate=realApi.getTextReplyStatus('chat','source','agent');
 await Promise.resolve();
 assert.deepEqual(seen(),['/api/conversations/chat/reply-streams/source/agent']);
 await immediate;
 backgroundController.abort();
 await assert.rejects(background,{name:'AbortError'});

 sharedDeadline=now+2_000;
 const controller=new AbortController();
 const cancelled=realApi.getTextReplyStatus('chat','old-source','agent',controller.signal);
 const fresh=realApi.getTextReplyStatus('chat','new-source','agent');
 controller.abort();
 await assert.rejects(cancelled,{name:'AbortError'});
 t.mock.timers.tick(1_999);
 await Promise.resolve();
 assert.equal(seen().length,1);
 t.mock.timers.tick(701);
 await fresh;
 assert.deepEqual(seen().slice(1),['/api/conversations/chat/reply-streams/new-source/agent']);
});

test('activity reads share the Retry-After window across products and cancel before dispatch', async t=>{
 const storage=new Map();
 const location={pathname:'/'};
 t.mock.method(globalThis,'fetch',async (path)=>{
  if(path==='/api/seed-rate-limit')return Response.json({error:'limited'},{status:429,headers:{'Retry-After':'2'}});
  return Response.json({path});
 });
 const fetch=globalThis.fetch;
 const previousWindow=Object.getOwnPropertyDescriptor(globalThis,'window');
 const previousStorage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 Object.defineProperty(globalThis,'window',{configurable:true,value:{location}});
 Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
  getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),
 }});
 t.after(()=>{
  if(previousWindow)Object.defineProperty(globalThis,'window',previousWindow);else delete globalThis.window;
  if(previousStorage)Object.defineProperty(globalThis,'localStorage',previousStorage);else delete globalThis.localStorage;
 });
 const activity='/api/workspace/directory/activity';
 await assert.rejects(requestJson('/api/seed-rate-limit',{foreground:true}),error=>{
  assert.equal(error.status,429);
  assert.equal(error.retryAfterMs,2_000);
  assert.equal(shouldRetryQuery(0,error),true);
  assert.equal(shouldRetryQuery(1,error),false);
  return true;
 });
 const chat=new AbortController(),branches=new AbortController();
 const coreRead=requestJson(activity,{method:'POST',body:'{}',signal:chat.signal});
 location.pathname='/branches';
 const branchRead=requestJson(activity,{method:'POST',body:'{}',signal:branches.signal});
 const nav=await requestJson('/api/conversations/next',{foreground:true});
 assert.equal(nav.path,'/api/branches/engine/conversations/next');
 assert.equal(fetch.mock.callCount(),2);
 chat.abort();
 branches.abort();
 await Promise.all([assert.rejects(coreRead,{name:'AbortError'}),assert.rejects(branchRead,{name:'AbortError'})]);
 assert.equal(fetch.mock.callCount(),2);
});

test('concurrent read-only POSTs coalesce by exact request and never coalesce Send', async t=>{
 t.mock.method(globalThis,'fetch',async ()=>Response.json({ok:true}));
 const fetch=globalThis.fetch;
 const route='/api/workspace/directory/activity';
 const a=requestJson(route,{method:'POST',body:'{"conversationIds":["a"]}'});
 const b=requestJson(route,{method:'POST',body:'{"conversationIds":["a"]}'});
 const c=requestJson(route,{method:'POST',body:'{"conversationIds":["b"]}'});
 const send=()=>requestJson('/api/conversations/next/messages',{method:'POST',body:'{}'});
 const responses=Promise.all([a,b,c,send(),send()]);
 assert.equal(a,b);
 assert.notEqual(a,c);
 await responses;
 assert.equal(fetch.mock.callCount(),4);
});

test('worker shares only subscribers registered before dispatch and retains no completed snapshot', async t=>{
 const calls=[],ports=[];
 const previous=globalThis.onconnect;
 t.after(async()=>{
  for(const port of ports)await port.send('cancel');
  for(const call of calls)call.response.resolve(Response.json(null));
  if(previous===undefined)delete globalThis.onconnect;else globalThis.onconnect=previous;
 });
 t.mock.method(globalThis,'fetch',(_path,options)=>{
  const response=Promise.withResolvers();
  calls.push({response,options});
  return response.promise;
 });
 await import('../../apps/web/src/api/workspaceActivityWorker.ts');
 const subscribe=async()=>{
  const replies=[];
  const port={addEventListener(){},close(){},postMessage:reply=>replies.push(reply)};
  const send=data=>port.onmessage({data});
  globalThis.onconnect({ports:[port]});
  ports.push({send});
  await send({path:'/api/workspace/directory/activity',body:'{}',scope:'fixture-instance'});
  return {send,replies};
 };
 const first=await subscribe(),paired=await subscribe();
 const inFlight=first.send('ready');
 await paired.send('ready');
 await first.send('cancel');
 assert.equal(calls.length,1);
 assert.equal(calls[0].options.signal.aborted,false);
 assert.equal(calls[0].options.credentials,'omit');

 const late=await subscribe();
 const fresh=late.send('ready');
 assert.equal(calls.length,2);
 calls[0].response.resolve(Response.json({snapshot:'old'}));
 await inFlight;
 assert.equal(first.replies.length,0);
 assert.equal(late.replies.length,0);
 assert.equal(JSON.parse(paired.replies[0].body).snapshot,'old');

 calls[1].response.resolve(Response.json({snapshot:'fresh'}));
 await fresh;
 assert.equal(JSON.parse(late.replies[0].body).snapshot,'fresh');
 const next=await subscribe();
 const nextFetch=next.send('ready');
 assert.equal(calls.length,3);
 calls[2].response.resolve(Response.json({snapshot:'new'}));
 await nextFetch;
 assert.equal(JSON.parse(next.replies[0].body).snapshot,'new');
});

test('Chat batch readback has a retry limit and an unverified confirmation resumes with a read', async t => {
  const { realApi } = await import('../../apps/web/src/api/real.ts');
  const id = 'frozen-delete-review';
  const path = '/api/workspace/chat-deletion-batches';
  const body = { items: [{ id: 'reviewed-chat', expectedAgentIds: [] }] };
  const receipt = { id, items: [{ id: 'reviewed-chat', title: 'Reviewed Chat', state: 'pending' }] };
  const methods = [];
  let phase = 'limited';
  let limitedAt = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const method = init.method ?? 'GET';
    methods.push(method);
    assert.equal(url, method === 'GET' ? path + '/' + id : path);
    if (method === 'GET') assert.ok(Date.now() - limitedAt >= 1000);
    if (phase === 'found') return Response.json(receipt);
    if (phase === 'other-404' && method === 'GET') {
      return Response.json({ error: 'Route unavailable' }, { status: 404 });
    }
    limitedAt = Date.now();
    return Response.json({ error: 'Shared request limit' }, { status: 429, headers: { 'Retry-After': '1' } });
  });

  await assert.rejects(realApi.admitChatDeletionBatch(id, body), /could not verify the deletion outcome/);
  assert.deepEqual(methods.splice(0), ['POST', 'GET', 'GET', 'GET']);
  phase = 'found';
  assert.deepEqual(await realApi.admitChatDeletionBatch(id, body, true), receipt);
  assert.deepEqual(methods.splice(0), ['GET']);

  phase = 'other-404';
  await assert.rejects(realApi.admitChatDeletionBatch(id, body), /could not verify the deletion outcome/);
  assert.deepEqual(methods, ['POST', 'GET']);
});
