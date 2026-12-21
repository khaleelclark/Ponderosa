// Mounted Core and Branches on a disposable loopback Engine.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AgentStore, WorkspaceStore } from '@ponderosa/agents';
import { fixture } from '../shared/fixture.mjs';

const { chromium } = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
const webDist=process.env.PONDEROSA_ATTENTION_WEB_DIST ?? fileURLToPath(new URL('../../apps/web/dist',import.meta.url));
let store;
const f=await fixture({webDist,startDrained:true,storeFactory:directory=>(store=new AgentStore(directory))});
let browser;
try {
 const project=store.createProject({label:'Core owner',hostPath:f.root,defaultEngine:'codex'});
 const createBranchChat=async label=>{
  const branch=f.ok(await f.api('POST','/api/branches',{name:label,idempotencyKey:randomUUID()}));
  const chat=f.ok(await f.api('POST',`/api/branches/${branch.id}/chats`,{label,defaultEngine:'codex'},{'idempotency-key':randomUUID()}));
  return {...chat,branchId:branch.id};
 };
 const scopes=[
  {label:'Core',path:'/',api:'/api',create:title=>store.createConversation(project.id,{title})},
  {label:'Branches',path:'/branches',create:createBranchChat},
 ];
 for(const scope of scopes){
  scope.removed=await scope.create(scope.label+' to delete');
  scope.keep=await scope.create(scope.label+' to keep');
 }
 await f.shutdownProduct();
 const workspace=new WorkspaceStore(f.dataDir);
 try{
  for(const scope of scopes){
   for(const key of ['removed','keep']){
    const chat=scope[key];
    scope[key+'Notice']=workspace.createNotification({
     kind:'operational',status:'open',severity:'attention',category:'coordination',
     title:scope.label+' '+key+' source',body:'Disposable notification',
     projectId:chat.projectId,conversationId:chat.id,
    },false);
   }
  }
 }finally{workspace.close();}
 await f.restartAfterProductShutdown();
 const origin=await f.listen();
 browser=await chromium.launch({channel:'chrome',args:['--no-sandbox']});
 for(const scope of scopes){
  const context=await browser.newContext({viewport:{width:1440,height:950},serviceWorkers:'block'});
  const deleting=await context.newPage(), observer=await context.newPage();
  const errors=[], outside=[];
  await context.route('**/*',route=>{
   if(new URL(route.request().url()).origin===origin)return route.continue();
   outside.push(route.request().url());return route.abort();
  });
  observer.on('pageerror',error=>errors.push(error.message));
  await deleting.goto(origin+scope.path);
  await observer.goto(origin+scope.path);
  await observer.bringToFront();
  const branches=scope.label==='Branches';
  const badge=count=>observer.getByRole('button',{name:branches?`Branches notifications, ${count} unread`:`Notifications, ${count} Unread`,exact:true});
  const home=id=>observer.locator(`[data-home-attention="${id}"]`);
  if(branches)await home(scope.removedNotice.id).waitFor();
  await badge(2).click({timeout:10_000});
  const panel=observer.getByRole('dialog',{name:'Notifications'});
  await panel.getByRole('tab',{name:'Needs Action (2)',exact:true}).waitFor();
  const line=panel.getByText(scope.removedNotice.title,{exact:true});
  await line.waitFor();
  const url=branches?`/api/branches/${scope.removed.branchId}`:`${scope.api}/conversations/${scope.removed.id}`;
  const result=await deleting.evaluate(async({url,branches})=>{
   const response=await fetch(url,{method:'DELETE',...(branches?{}:{
    headers:{'content-type':'application/json'},body:JSON.stringify({expectedAgentIds:[]})})});
   return {status:response.status,body:await response.json()};
  },{url,branches});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.deleted,true);
  assert.ok(store.getConversationDeletionReceipt(scope.removed.id)?.canonicalDeletionCompleted);
  // Keep the observing tab and its panel open. An endpoint read or reopening
  // the panel cannot stand in for the deletion's SSE invalidation.
  await panel.getByRole('tab',{name:'Needs Action (1)',exact:true}).waitFor({timeout:8_000});
  assert.equal(await line.count(),0);
  await panel.getByText(scope.keepNotice.title,{exact:true}).waitFor();
  await panel.getByRole('button',{name:'Close Notifications'}).click();
  await badge(1).waitFor();
  if(branches){
   assert.equal(await home(scope.removedNotice.id).count(),0);
   await home(scope.keepNotice.id).waitFor();
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(outside,[]);
  console.log(scope.label+' mounted panel and badge changed 2 → 1'+(branches?' and Branch Home removed the stale row':''));
  await context.close();
 }
}finally{
 await browser?.close();
 await f.dispose();
}
