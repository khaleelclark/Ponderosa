import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { AgentStore, CoordinationV3Store, WorkspaceStore } from '@ponderosa/agents';
import { fixture, until } from '../shared/fixture.mjs';
import { transitionFingerprint } from '../../apps/server/dist/context-transition-admission.js';

const { chromium }=createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
let store,browser;
const f=await fixture({webDist:fileURLToPath(new URL('../../apps/web/dist',import.meta.url)),storeFactory:dir=>(store=new AgentStore(dir))});
const reason='Preparation repeatedly found that the saved context no longer matched current settings. The original work remains queued and will be checked again when its context or settings change.';
try {
 const origin=await f.listen();
 browser=await chromium.launch({channel:'chrome',args:['--no-sandbox']});
 for(const branches of [false,true]){
  const api=branches?'/api/branches/engine':'/api';
  const product=branches?'Branches':'Core';
  const branch=branches?f.ok(await f.api('POST','/api/branches',{name:'Held context',idempotencyKey:randomUUID()})):undefined;
  const chat=branches?f.ok(await f.api('POST',`/api/branches/${branch.id}/chats`,
   {label:'Held context',defaultEngine:'codex'},{'idempotency-key':randomUUID()})):await f.createChat('Held context');
  const create=title=>f.api('POST',`${api}/projects/${chat.projectId}/agents`,
   {title,engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID()}).then(f.ok);
  const manager=await create('Manager'),worker=await create('Held worker');
  f.plans.set(worker.id,[{hold:true}]);
  f.ok(await f.api('POST',`${api}/agents/${worker.id}/messages`,{text:'Prior active work',idempotencyKey:randomUUID()}));
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status='running' AND prompt_injection_state='injected'").get(worker.id),'original input acknowledged');
  const coordination=new CoordinationV3Store(store.sqlite);
  const requests=[randomUUID(),randomUUID()];
  const activations=new Map();
  const workspace=new WorkspaceStore(f.dataDir);
  try{
   coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,requesterAgentId:manager.id,
    actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:requests.map(requestId=>({
     requestId,recipientAgentId:worker.id,lifetime:{kind:'indefinite'},payload:{text:'Exact queued work in '+product},
    }))});
   for(const requestId of requests){
    const activation=store.sqlite.prepare("SELECT activation_id FROM activation_sources WHERE source_kind='request' AND source_id=?").get(requestId).activation_id;
    activations.set(requestId,activation);
    const fingerprint=transitionFingerprint({app:f.app,store,workspace},chat.projectId,worker.id,activation);
    assert.ok(coordination.holdSettingsTransitionReservation({projectId:chat.projectId,agentId:worker.id,activationId:activation,fingerprint}));
    store.sqlite.prepare('UPDATE agent_activations SET last_delivery_error=? WHERE id=?').run(reason,activation);
   }
  } finally { workspace.close(); }
  const notices=async()=>f.ok(await f.api('GET',api+'/notifications')).items;
  const group=await until(async()=>(await notices()).find(n=>n.heldContextRequestId&&
   [...activations.values()].every(id=>n.workContext?.activationIds?.includes(id))),product+' grouped retry notice',16000);
  const first=group.heldContextRequestId;
  const requestId=requests.find(id=>id!==first);
  assert.equal(coordination.retryHeldSettingsTransitionRequest({projectId:chat.projectId,requestId:first,idempotencyKey:randomUUID()}).accepted,true);
  store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(activations.get(first));
  const active=(expected)=>f.api('POST',api+'/notifications/active',{notificationIds:[group.id],
   displayedRequestIds:{[group.id]:expected}}).then(f.ok);
  assert.deepEqual((await active(first)).activeNotificationIds,[],'the old displayed push has an exact stale target');
  assert.deepEqual((await active(requestId)).activeNotificationIds,[group.id]);
  const otherApi=branches?'/api':'/api/branches/engine';
  assert.deepEqual(f.ok(await f.api('POST',otherApi+'/notifications/active',{notificationIds:[group.id],
   displayedRequestIds:{[group.id]:requestId}})).activeNotificationIds,[]);
  const notice=await until(async()=>(await notices()).find(n=>n.id===group.id&&n.heldContextRequestId===requestId),
   product+' rotated retry notice',16000);
  const page=await browser.newPage({viewport:{width:branches?390:1440,height:900},serviceWorkers:'block'});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin+(branches?'/branches':'/'));
  await page.getByRole('button',{name:branches?'View All':/^Notifications/,exact:branches}).first().click({timeout:12_000});
  await page.getByRole('tab',{name:/^Needs Action/}).click({timeout:10_000});
  try {
   await page.locator(`[data-notification-id="${notice.id}"]`).getByRole('button',{name:'Review Assignment Retry',exact:true}).click({timeout:10_000});
  } catch(error) {
   console.error(product, await page.getByRole('dialog').first().innerText().catch(()=>''), JSON.stringify((await notices()).map(n=>({id:n.id,kind:n.kind,held:n.heldContextRequestId,status:n.status}))));
   throw error;
  }
  await page.getByRole('button',{name:'Retry Context Handoff…',exact:true}).click({timeout:12_000});
  const submitted=page.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname===api+'/requests/'+requestId+'/retry');
  await page.getByRole('button',{name:'Retry Handoff',exact:true}).click();
  const response=await submitted;
  assert.ok(response.ok());
  assert.equal(response.request().postDataJSON().retryHeldContext,true);
  assert.deepEqual((await response.json()).requestIds,[requestId]);
  assert.equal(coordination.requestRetryStatus(requestId).successorRequestId,undefined);
  assert.deepEqual(f.ok(await f.api('POST',api+'/notifications/active',{notificationIds:[notice.id]})).activeNotificationIds,[]);
  console.log(product+' withdrew the first displayed target, opened the remaining exact Request, and retried its original context.');
  await page.close();
 }
}finally{
 await browser?.close();
 await f.dispose();
}
