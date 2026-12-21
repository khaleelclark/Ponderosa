import assert from 'node:assert/strict';
import test from 'node:test';
import '../shared/web-typescript-loader.mjs';
const {requestJson}=await import('../../apps/web/src/api/real.ts');
const {shouldRetryQuery}=await import('../../apps/web/src/api/queryRetry.ts');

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
