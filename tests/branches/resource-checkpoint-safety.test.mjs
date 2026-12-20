import {CAPABILITY_IDS} from '../../packages/core/dist/index.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {AgentStore,BranchStore,CoordinationV3Store,CapabilityPolicyStore,CHAT_CREATION_MODEL_UNAVAILABLE,managedProjectReceiptPath} from '../../packages/agents/dist/index.js';
import {checkpointPackageCustody} from '../../apps/server/dist/checkpoint-agent-packages.js';
import {BranchResourceService} from '../../apps/server/dist/branch-resource-service.js';
import {ChatCreationModelUnavailableError} from '../../apps/server/dist/runtime-selection.js';
import {BranchScriptService} from '../../apps/server/dist/branch-script-service.js';
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
const edge=(id,from,to,on='success')=>({id,from,to,on});
async function fixture(t,mode='async',{childFailure,workflowDispatchBlocked}={}){
 const dir=mkdtempSync(join(tmpdir(),'resource-checkpoint-')),store=new AgentStore(dir),coordination=new CoordinationV3Store(store.sqlite),branches=new BranchStore(store.sqlite,coordination,undefined,workflowDispatchBlocked),services=[];
 t.after(async()=>{for(const s of services)await s.stop();await branches.unitSaver.drain().catch(()=>{});store.close();rmSync(dir,{recursive:true,force:true});});
 const project=store.createProject({label:'Resource safety',hostPath:dir,defaultEngine:'codex'}),chat=store.createConversation(project.id,{title:'Owner'});
 const base={schema:'ponderosa.branch.v1',trigger:{kind:'manual'},controls:[],edges:[],policy:{maxConcurrentExecutions:8,maxEphemeralAgents:4,failure:{action:'stop'}}};
 const permissions={allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false};
 const template={schema:'ponderosa.agent-package.v1',mode:'template',kind:'organization',exportedAt:new Date().toISOString(),sourceLabel:'Worker',rootRef:'worker',agents:[{ref:'worker',title:'Worker',engine:'codex',managementPermissions:permissions}]};
 const child=branches.deploy({chatId:chat.id,idempotencyKey:'child',definition:{...base,policy:{...base.policy,failure:childFailure??base.policy.failure},name:'Child',entry:'team',templates:{team:template},steps:[{id:'team',kind:'agent',target:{kind:'ephemeral_organization',templateRef:'team'},instructions:'Inert opening'}]},bindings:{agents:{},directories:{workspace:dir},engines:{codex:'codex'}}});
 const delays=Array.from({length:8},(_,i)=>`delay${i}`);
 const parent=branches.deploy({chatId:chat.id,idempotencyKey:'parent',definition:{...base,name:'Parent',entry:'fork',steps:[{id:'call',kind:'branch_call',branchRef:'child'},{id:'gate',kind:'human_gate',prompt:'Approve?',editable:false}],controls:[{id:'fork',kind:'fork',joinId:'join'},...delays.map(id=>({id,kind:'condition',predicate:{source:'input',equals:'input'},otherwise:'gate'})),{id:'join',kind:'join',forkId:'fork',mode:'all',remainder:'finish',inputOrder:['call-arm','gate-arm']}],edges:[edge('call-arm','fork','call','selected'),edge('gate-arm','fork',delays[0],'selected'),...delays.flatMap((id,i)=>[edge(`${id}-yes`,id,delays[i+1]??'gate','selected'),edge(`${id}-no`,id,'gate','failure')]),edge('call-end','call','join'),edge('gate-end','gate','join','approved')]},bindings:{agents:{},directories:{},branches:{child:child.id}}});
 for(const branch of [child,parent])branches.configure(branch.id,{...branches.configuration(branch.id),checkpointMode:mode},0);
 const pe=branches.accept(parent.id,'parent','input');let resource;
 const gateAvailability=value=>branches.unitTransaction(()=>{store.sqlite.prepare("UPDATE branch_attempts SET available_at=? WHERE step_execution_id IN (SELECT id FROM branch_step_executions WHERE execution_id=? AND step_id='gate')").run(value,pe.id);branches.selectedWrite(pe.id);})();
 for(let n=0;n<50;n++){
  await branches.unitSaver.drain();branches.unitTransaction(()=>branches.advance())();
  if(store.sqlite.prepare("SELECT 1 FROM branch_step_executions WHERE execution_id=? AND step_id='gate'").get(pe.id))gateAvailability('2099-01-01T00:00:00.000Z');
  resource=store.sqlite.prepare('SELECT * FROM branch_resources').get();
  if(resource&&store.sqlite.prepare("SELECT 1 FROM branch_step_executions WHERE execution_id=? AND step_id='gate'").get(pe.id))break;
 }
 assert.ok(resource);assert.equal(branches.detail(pe.id).gates.length,0);await branches.unitSaver.drain();
 const create=async(input,key,owner)=>{const p=store.createProject({...input,...owner,hostPath:dir,chatOwned:true},{idempotencyKey:key,payloadHash:'inert Chat boundary'});return store.getConversation(p.lastConversationId);};
 const deleteAgents=async ids=>{if(!ids.length)return;const preview=store.previewAgentDeletion(ids);store.deleteAgentSubtrees(ids,preview.previewHash,id=>coordination.handleAgentDeletion(id));};
 const deleteChat=async id=>{if(!store.getConversation(id,{includeDeleting:true}))return;const receipt=store.commitConversationDeletion(id);store.finishConversationDeletionStorageCleanup(receipt);store.markConversationDeletionServerCleanupComplete(id);};
 // Real private disk custody for synthetic imported fixtures: no provider history/exit claim.
 const custody=checkpointPackageCustody(dir);
 const packages={inspectCheckpoint:source=>custody.inspect(source),readCheckpoint:receipt=>custody.read(receipt),captureCheckpoint:source=>custody.capture(source,'inert-preopening-boundary',async()=>({schema:'ponderosa.agent-package.v1',mode:'full',kind:source.agentIds.length===1?'agent':'organization',exportedAt:'2026-11-02T00:00:00.000Z',sourceLabel:'Inert imported fixture',rootRef:source.agentIds[0],agents:source.agentIds.map(ref=>({ref,title:'Inert worker',engine:'codex',sourceChat:{ref:source.sourceChatId,title:'Source'},managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false},history:[],artifacts:[]}))}))};
 const service=(createChat=create)=>{const r=new BranchResourceService(branches,store,deleteAgents,createChat,deleteChat);r.setPackageEngine(packages);services.push(r);return r;};
 const openGate=async()=>{gateAvailability(null);for(let n=0;n<30&&!branches.detail(pe.id).gates.length;n++){await branches.unitSaver.drain();branches.advance();}assert.equal(branches.detail(pe.id).gates[0].state,'waiting');return branches.execution(pe.id).checkpointInvocation;};
 const approve=()=>{const gate=branches.detail(pe.id).gates[0];branches.resolveGate(gate.id,{commandKey:'approve',expectedRevision:gate.revision,decision:'approve'});};
 const step=async()=>{await branches.unitSaver.drain();branches.advance();};
 const importPlan=async(provision,hooks)=>{
  const operation=store.beginAgentCreationOperation({projectId:provision.projectId,conversationId:provision.chatId,actorScope:'resource-inert',kind:'import',idempotencyKey:provision.creationKey,payloadHash:'inert'}).operation,id=randomUUID();
  store.addAgentCreationOperationMember(operation.id,id,0);await hooks.plan([id],operation.id);return {operation,id};
 };
 const importCommit=(provision,hooks,plan)=>{
  const agent=store.createAgent(provision.projectId,{title:'Inert imported worker',engine:'codex',conversationId:provision.chatId},undefined,plan.id);
  const result={rootAgentId:agent.id,agentIds:[agent.id]};
  const commit=()=>{hooks.commit(result);store.updateAgentCreationOperation(plan.operation.id,{status:'completed',result});};
  if(hooks.transaction)hooks.transaction(commit);else store.sqlite.transaction(commit)();return result;
 };
 return {dir,store,branches,coordination,child,parent,pe,resource,create,service,openGate,approve,step,importPlan,importCommit};
}

for(const mode of ['async','sync','exit'])test(`in-flight Chat creation holds ancestor; known completion cannot start import through gate (${mode})`,{timeout:15000},async t=>{
 const f=await fixture(t,mode),entered=deferred(),release=deferred();let imports=0;
 const r=f.service(async(...args)=>{entered.resolve();await release.promise;return f.create(...args);});
 r.setImporter(async(p,h)=>{imports++;const plan=await f.importPlan(p,h);f.importCommit(p,h,plan);});
 const pending=r.tick(true);await entered.promise;
 let closing;
 try{closing=await f.openGate();assert.equal(closing.state,'interrupting','an actual create await is outstanding');}
 finally{release.resolve();await pending;}
 await f.branches.unitSaver.drain();
 assert.equal(imports,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'completed');
 assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupted');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 await r.tick(true);assert.equal(imports,0);
 let parentValidations=0;
 const currentSavedMatches=f.branches.unitSaver.currentSavedMatches.bind(f.branches.unitSaver);
 f.branches.unitSaver.currentSavedMatches=(id,...args)=>{
  if(id===f.pe.id)parentValidations++;
  return currentSavedMatches(id,...args);
 };
 for(let poll=0;poll<3;poll++)f.branches.advance();
 assert.equal(parentValidations,0,'An open gate needs no checkpoint reconstruction on a scheduler poll');
 f.approve();await r.tick(true);assert.equal(imports,0);
 parentValidations=0;
 f.branches.advance();
 assert.ok(parentValidations>0,'A newly eligible saved invocation requires checkpoint validation');
 await r.tick(true);if(mode==='sync')assert.equal(imports,0,'fresh sync invocation coverage still required');
 if(imports)assert.notEqual(f.branches.execution(f.pe.id).checkpointInvocation.id,closing.id);
 for(let n=0;n<30&&!imports;n++){await f.step();await r.tick(true);}
 assert.equal(imports,1);assert.notEqual(f.branches.execution(f.pe.id).checkpointInvocation.id,closing.id);
 for(let n=0;n<15&&!f.store.sqlite.prepare('SELECT 1 FROM coordination_requests').get();n++){await f.step();await r.tick(true);}
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,1,JSON.stringify(f.store.sqlite.prepare('SELECT state,error FROM branch_resources').all()));
});


async function attachChat(f){
 const stepId=f.resource.step_execution_id,token=f.branches.beginResourceOperation(stepId,f.resource.creation_key,'chat');assert.ok(token);
 await f.branches.waitResourceCheckpoint(stepId);assert.equal(f.branches.releaseResourceChat(stepId,f.resource.creation_key,token),true);
 const chat=await f.create({label:'Known setup Chat',defaultEngine:'codex'},'known-setup',{branchId:f.child.id,executionId:f.resource.execution_id});
 f.branches.completeResourceOperation(stepId,'chat',token,{chatId:chat.id});await f.branches.unitSaver.drain();return chat;
}
test('a Chat-only provider refuses a prepared retry and retires the active imported resource', {timeout:15000}, async t => {
  let blocked = false;
  const f = await fixture(t, 'async', {
    childFailure: {action:'retry',maxAttempts:2,delayMs:0},
    workflowDispatchBlocked: engine => engine === 'codex' && blocked,
  });
  const {step_execution_id:stepId, execution_id:executionId} = f.resource;
  const chat = await attachChat(f);
  const createChat = t.mock.fn(f.create);
  const importAgent = t.mock.fn(async (provision, hooks) => {
    const plan = await f.importPlan(provision, hooks);
    f.importCommit(provision, hooks, plan);
  });
  const resources = f.service(createChat);
  resources.setImporter(importAgent);

  const detail = () => f.branches.detail(executionId);
  for (let poll=0; poll<15 && !detail().attempts[0].requestId; poll++) {
    await f.step();
    await resources.tick(true);
  }
  const first = detail().attempts[0];
  assert.ok(first.requestId);
  assert.equal(detail().resources[0].state, 'active');
  const imported = f.branches.resourceOperation(stepId, 'import');
  assert.equal(imported.state, 'completed');

  blocked = true;
  f.coordination.updateRequest({
    requestId:first.requestId,updateId:'initial-failure',kind:'failed',
    actor:{kind:'agent',id:imported.result.rootAgentId},payload:{text:'Controlled first failure'},
  });
  for (let poll=0; poll<15 && detail().attempts[1]?.state!=='failed'; poll++) await f.step();

  const refused = detail();
  assert.equal(refused.attempts.length, 2);
  assert.equal(refused.attempts[1].state, 'failed');
  assert.equal(refused.attempts[1].requestId, undefined);
  assert.match(refused.steps[0].result.output, /Chat only/);
  assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n, 1);

  // The fixture settled the first Request without running a provider.
  const opening = f.store.sqlite.prepare(`SELECT a.id, a.project_id FROM agent_activations a
    JOIN activation_sources s ON s.activation_id=a.id WHERE s.source_kind='request' AND s.source_id=?`).get(first.requestId);
  f.coordination.cancelPendingActivation({activationId:opening.id,projectId:opening.project_id,idempotencyKey:'drain-first-opening'});

  await resources.tick(true);
  assert.equal(detail().resources[0].state, 'retired');
  assert.equal(detail().execution.state, 'failed');
  assert.equal(f.store.getConversation(chat.id), undefined);
  assert.deepEqual(f.branches.resourceOperation(stepId, 'import'), imported);
  assert.equal(createChat.mock.callCount(), 0);
  assert.equal(importAgent.mock.callCount(), 1);
});

for(const mode of ['async','sync','exit'])test(`in-flight import records known result but holds opening Request until fresh ancestor release (${mode})`,{timeout:15000},async t=>{
 const f=await fixture(t,mode);await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();let calls=0;
 r.setImporter(async(p,h)=>{calls++;const plan=await f.importPlan(p,h);entered.resolve();await release.promise;f.importCommit(p,h,plan);});
 const pending=r.tick(true);await entered.promise;
 const closing=await f.openGate();assert.equal(closing.state,'interrupting');
 release.resolve();await pending;await f.branches.unitSaver.drain();
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'completed');
 assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupted');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM agents').get().n,1);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 for(let n=0;n<3;n++){await f.step();await r.tick(true);}assert.equal(calls,1);
 f.approve();await r.tick(true);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 for(let n=0;n<25&&!f.store.sqlite.prepare('SELECT 1 FROM coordination_requests').get();n++){await f.step();await r.tick(true);}
 assert.equal(calls,1);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,1,JSON.stringify(f.store.sqlite.prepare('SELECT state,error FROM branch_resources').all()));
 assert.notEqual(f.branches.execution(f.pe.id).checkpointInvocation.id,closing.id);
});

for(const mode of ['async','sync','exit'])test(`uncertain import throw stays durable, visible and unreplayed (${mode})`,{timeout:15000},async t=>{
 const f=await fixture(t,mode);await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();let calls=0;
 r.setImporter(async(p,h)=>{calls++;await f.importPlan(p,h);entered.resolve();await release.promise;throw Error('controlled uncertain import');});
 const pending=r.tick(true);await entered.promise;await f.openGate();release.resolve();await pending;
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'unknown');
 assert.match(r.errors()[0].message,/uncertain import/);assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupting');
 f.approve();for(let n=0;n<4;n++){await f.step();await r.tick(true);}assert.equal(calls,1);
 const fresh=new BranchStore(f.store.sqlite,new CoordinationV3Store(f.store.sqlite));
 assert.equal(fresh.resourceOperation(f.resource.step_execution_id,'import').state,'unknown');assert.deepEqual(fresh.resourceProvisions(),[]);
 assert.equal(f.branches.resourceCanRetire(f.resource.step_execution_id,[]),false);f.branches.cancel(f.pe.id);
 assert.equal(f.store.sqlite.prepare('SELECT cancel_requested FROM branch_executions WHERE id=?').get(f.pe.id).cancel_requested,1);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
});

test('unstarted reservations close safely and a delayed plan revalidates the current ancestor gate',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');await attachChat(f);const waiting=await f.openGate();
 assert.equal(waiting.state,'interrupted');await f.branches.unitSaver.drain();
 assert.throws(()=>f.branches.planResource(f.resource.step_execution_id,[randomUUID()]),/release is held/);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_resource_members').get().n,0);
 const r=f.service();let calls=0;r.setImporter(async()=>{calls++;});await r.tick(true);assert.equal(calls,0);
});

test('known full rollback closes an in-flight import without treating an uncertain effect as retryable',{timeout:15000},async t=>{
 const f=await fixture(t);await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();
 r.setImporter(async(p,h)=>{const plan=await f.importPlan(p,h);entered.resolve();await release.promise;f.store.updateAgentCreationOperation(plan.operation.id,{status:'rolled_back'});throw Error('known rolled-back import');});
 const pending=r.tick(true);await entered.promise;await f.openGate();release.resolve();await pending;
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'rolled_back');
 assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupted');assert.match(r.errors()[0].message,/rolled-back/);
});

test('cancellation cannot retire an in-flight import; known completion permits mandatory exact cleanup',{timeout:15000},async t=>{
 const f=await fixture(t);const chat=await attachChat(f),entered=deferred(),release=deferred(),r=f.service();
 r.setImporter(async(p,h)=>{const plan=await f.importPlan(p,h);entered.resolve();await release.promise;f.importCommit(p,h,plan);});
 const pending=r.tick(true);await entered.promise;f.branches.cancel(f.pe.id);
 assert.equal(f.branches.resourceCanRetire(f.resource.step_execution_id,[]),false);
 const maintenance=r.tick(false);release.resolve();await Promise.all([pending,maintenance]);
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'completed');
 assert.equal(f.store.sqlite.prepare('SELECT state FROM branch_resources').get().state,'retired');
 assert.equal(f.store.getConversation(chat.id),undefined);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 for(let n=0;n<15&&f.branches.execution(f.pe.id).state!=='canceled';n++)await f.step();
 assert.equal(f.branches.execution(f.pe.id).state,'canceled');
});

test('a pending resource await does not hold unrelated dispatch; errors surface outside effect catches',{timeout:15000},async t=>{
 const f=await fixture(t);await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();
 r.setImporter(async(p,h)=>{await f.importPlan(p,h);entered.resolve();await release.promise;throw Error('visible importer failure');});
 const pending=r.tick(true);await entered.promise;
 const x=f.branches.deploy({chatId:'',idempotencyKey:'X',definition:{schema:'ponderosa.branch.v1',name:'X',trigger:{kind:'manual'},entry:'work',steps:[{id:'work',kind:'script',runtime:'node',source:'// inert override',cwdRef:'root',timeoutMs:5000}],controls:[],edges:[],policy:{maxConcurrentExecutions:8,failure:{action:'stop'}}},bindings:{agents:{},directories:{root:f.dir}}});
 const execution=f.branches.accept(x.id,'X','input'),scripts=new BranchScriptService(f.branches,f.store,'inert',{resources:r});
 let launches=0;scripts.launch=async lease=>{launches++;f.branches.settleScript(lease,{failed:false,output:'X known'});};
 for(let n=0;n<15&&f.branches.execution(execution.id).state!=='completed';n++)await scripts.tick(true);
 assert.equal(launches,1);assert.equal(f.branches.execution(execution.id).state,'completed');
 release.resolve();await pending;
 const operation=f.branches.resourceOperation(f.resource.step_execution_id,'import');
 assert.throws(()=>f.branches.planResource(f.resource.step_execution_id,[randomUUID()],operation.token),/fenced/);
 assert.throws(()=>f.branches.bindResource(f.resource.step_execution_id,{rootAgentId:'unknown',agentIds:['unknown']}),/retained private checkpoint capture/);
 await assert.rejects(scripts.tick(false),/checkpoint durability failed/);
 assert.equal(f.branches.detail(execution.id).sealedResults.length,1);assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_attempts WHERE state='outcome_unknown'").get().n,0);
});


test('a gate opened before delayed planning prevents fresh Agent identities and permits proven rollback closure',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();
 r.setImporter(async(p,h)=>{
  const operation=f.store.beginAgentCreationOperation({projectId:p.projectId,conversationId:p.chatId,actorScope:'delayed-plan',kind:'import',idempotencyKey:p.creationKey,payloadHash:'inert'}).operation,id=randomUUID();
  f.store.addAgentCreationOperationMember(operation.id,id,0);entered.resolve();await release.promise;
  try{await h.plan([id],operation.id);assert.fail('held plan must refuse');}catch(error){f.store.updateAgentCreationOperation(operation.id,{status:'rolled_back'});throw error;}
 });
 const pending=r.tick(true);await entered.promise;await f.openGate();release.resolve();await pending;
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_resource_members').get().n,0);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM agents').get().n,0);
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'rolled_back');
 assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupted');assert.match(r.errors()[0].message,/release is held/);
});

test('uncertain Chat creation is visible and never automatically released again',{timeout:15000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred();let calls=0;
 const r=f.service(async()=>{calls++;entered.resolve();await release.promise;throw Error('unknown Chat creation effect');});r.setImporter(async()=>assert.fail('no import'));
 const pending=r.tick(true);await entered.promise;await f.openGate();release.resolve();await pending;
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'unknown');
 assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.state,'interrupting');
 for(let n=0;n<3;n++)await r.tick(true);assert.equal(calls,1);assert.match(r.errors()[0].message,/unknown Chat/);
});

test('independent unstarted resource cleanup runs while another import is awaiting',{timeout:15000},async t=>{
 const f=await fixture(t);await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();
 r.setImporter(async(p,h)=>{const plan=await f.importPlan(p,h);entered.resolve();await release.promise;f.importCommit(p,h,plan);});
 const pending=r.tick(true);await entered.promise;
 const x=f.branches.accept(f.child.id,'cleanup-X','input');let resource;
 for(let n=0;n<20&&!resource;n++){await f.step();resource=f.store.sqlite.prepare('SELECT * FROM branch_resources WHERE execution_id=?').get(x.id);}
 assert.ok(resource);const chat=await f.create({label:'Cleanup X',defaultEngine:'codex'},'cleanup-X',{branchId:f.child.id,executionId:x.id});f.branches.bindResourceChat(resource.step_execution_id,chat.id);f.branches.cancel(x.id);
 const maintenance=r.tick(false);
 for(let n=0;n<30&&f.store.sqlite.prepare('SELECT state FROM branch_resources WHERE step_execution_id=?').get(resource.step_execution_id).state!=='retired';n++)await Promise.resolve();
 assert.equal(f.store.sqlite.prepare('SELECT state FROM branch_resources WHERE step_execution_id=?').get(resource.step_execution_id).state,'retired');
 const retained=f.branches.stepEvidence(x.id,resource.step_execution_id).retiredResource;
 assert.equal(retained.templateRef,resource.template_ref);
 assert.ok(Number.isFinite(Date.parse(retained.retiredAt)));
 assert.equal(f.branches.stepEvidence(f.pe.id,resource.step_execution_id),undefined,'The retired receipt remains scoped to its owning run');
 assert.equal(f.store.getConversation(chat.id),undefined);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'running');
 release.resolve();await Promise.all([pending,maintenance]);
});

test('ancestor saver failure preserves known import, forbids opening/replay and leaves cancellation cleanup usable',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');await attachChat(f);const entered=deferred(),release=deferred(),r=f.service();let calls=0;
 r.setImporter(async(p,h)=>{calls++;const plan=await f.importPlan(p,h);entered.resolve();await release.promise;f.importCommit(p,h,plan);});
 const pending=r.tick(true);await entered.promise;await f.openGate();await f.branches.unitSaver.drain();
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_resource_close BEFORE INSERT ON branch_unit_snapshots WHEN NEW.execution_id='${f.pe.id}' BEGIN SELECT RAISE(ABORT,'resource ancestor save failure'); END`);
 release.resolve();await pending;await assert.rejects(f.branches.unitSaver.drain(),/checkpoint|save|failure/i);
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'completed');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM agents').get().n,1);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 await r.tick(true);assert.equal(calls,1);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').error,undefined,'checkpoint failure is not an importer failure');assert.match(f.branches.resourceCaptureJournal(f.resource.step_execution_id).error,/checkpoint|durability|save/i);
 f.branches.cancel(f.pe.id);await r.tick(false);assert.equal(f.store.sqlite.prepare('SELECT state FROM branch_resources').get().state,'retired');
 assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_attempts WHERE state='outcome_unknown'").get().n,0);
});

test('an unrelated failed saver cannot abort a valid owner import plan',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');await attachChat(f);const r=f.service();
 const xbranch=f.branches.deploy({chatId:'',idempotencyKey:'failed-X',definition:{schema:'ponderosa.branch.v1',name:'Failed X',trigger:{kind:'manual'},entry:'work',steps:[{id:'work',kind:'script',runtime:'node',source:'// inert',cwdRef:'root',timeoutMs:5000}],controls:[],edges:[],policy:{maxConcurrentExecutions:8,failure:{action:'stop'}}},bindings:{agents:{},directories:{root:f.dir}}});
 const x=f.branches.accept(xbranch.id,'failed-X','input');
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_unrelated BEFORE INSERT ON branch_unit_snapshots WHEN NEW.execution_id='${x.id}' BEGIN SELECT RAISE(ABORT,'unrelated X saver'); END`);
 await assert.rejects(f.branches.unitSaver.waitFor([x.id]));
 r.setImporter(async(p,h)=>{const plan=await f.importPlan(p,h);f.importCommit(p,h,plan);});
 await r.tick(true);
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'completed');assert.equal(r.errors().length,0);
 await f.branches.unitSaver.waitFor([f.pe.id,f.resource.execution_id]);await r.tick(true);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,1,JSON.stringify(f.store.sqlite.prepare('SELECT state,error FROM branch_resources').all()));
});


test('known import survives a later importer throw without losing the visible durable error or replaying',{timeout:15000},async t=>{
 const f=await fixture(t);await attachChat(f);const r=f.service();let calls=0;
 r.setImporter(async(p,h)=>{calls++;const plan=await f.importPlan(p,h);f.importCommit(p,h,plan);throw Error('failure after known import commit');});
 await r.tick(true);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').state,'completed');
 await f.branches.unitSaver.waitFor([f.pe.id,f.resource.execution_id]);await r.tick(true);
 assert.equal(calls,1);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,1,JSON.stringify(f.store.sqlite.prepare('SELECT state,error FROM branch_resources').all()));
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'import').error,undefined,'completed import receipt stays byte exact');
 assert.match(f.branches.detail(f.resource.execution_id).resources[0].error,/after known import commit/);
 assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM branch_commands WHERE command_key LIKE 'resource-completion-error:%'").get().n,1);
 assert.match(r.errors()[0].message,/after known import commit/);
 const fresh=new BranchStore(f.store.sqlite,new CoordinationV3Store(f.store.sqlite));assert.match(fresh.resourceErrors()[0].message,/after known import commit/);
 assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_attempts WHERE state='outcome_unknown'").get().n,0);
});

test('current resource policy is checked again after Chat creation yields',{timeout:15000},async t=>{
 const f=await fixture(t),entered=deferred(),release=deferred();let imports=0;
 const r=f.service(async(...args)=>{entered.resolve();await release.promise;return f.create(...args);});r.setImporter(async()=>{imports++;});
 const pending=r.tick(true);await entered.promise;
 new CapabilityPolicyStore(f.store.sqlite).put({scopeKind:'branch',scopeId:f.child.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.managedAgentCreate]});
 release.resolve();await pending;
 assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'completed');assert.equal(imports,0);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
});

test('sync Chat effect must await latest operation-intent checkpoint coverage',async t=>{
 const f=await fixture(t,'sync');let observed,calls=0;
 const r=f.service(async(...args)=>{
   calls++;
   observed={release:f.branches.resourceRelease(f.resource.step_execution_id),invocation:f.branches.execution(f.resource.execution_id).checkpointInvocation,operation:f.branches.resourceOperation(f.resource.step_execution_id,'chat'),inTransaction:f.store.sqlite.inTransaction};
   return f.create(...args);
 });
 r.setImporter(async()=>{throw Error('not expected before next saved checkpoint');});
 await r.tick(true);await f.branches.unitSaver.waitFor([f.resource.execution_id]);
 console.log(JSON.stringify({calls,observed}));
 assert.equal(calls,1);
 assert.equal(observed.inTransaction,false,'primary running intent committed');
 assert.equal(observed.release,'ready','fresh Chat effect released while newest sync operation-intent coverage is pending');
});

test('sync intent saver failure must prevent a fresh Chat effect',async t=>{
 const f=await fixture(t,'sync');let calls=0;
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>assert.fail('no import'));
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_new_intent BEFORE INSERT ON branch_unit_snapshots WHEN NEW.execution_id='${f.resource.execution_id}' BEGIN SELECT RAISE(ABORT,'sync intent save failed'); END`);
 await r.tick(true);
 let saveError;try{await f.branches.unitSaver.waitFor([f.resource.execution_id]);}catch(e){saveError=e.message;}
 const operation=f.branches.resourceOperation(f.resource.step_execution_id,'chat');
 console.log(JSON.stringify({calls,saveError,operation,temporaryChats:f.store.sqlite.prepare('SELECT COUNT(*) n FROM conversations WHERE branch_execution_id=?').get(f.resource.execution_id).n}));
 assert.ok(saveError);assert.equal(calls,0,'Chat effect ran although latest sync intent snapshot never committed');
 assert.equal(operation.state,'rolled_back','provably never invoked is not unknown');
 assert.equal(f.branches.resourceErrors()[0].message,'Branch checkpoint durability failed');
 const fresh=new BranchStore(f.store.sqlite,new CoordinationV3Store(f.store.sqlite));
 assert.equal(fresh.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
 assert.ok(fresh.unitSaver.failed(f.resource.execution_id));
 await r.tick(true);assert.equal(calls,0);
});

// Hold only the service's post-intent wait; real owner/ancestor saver work still runs.
function holdChatRelease(f){
 const entered=deferred(),release=deferred(),wait=f.branches.waitResourceCheckpoint.bind(f.branches);
 let held=false;
 f.branches.waitResourceCheckpoint=async id=>{await wait(id);if(!held){held=true;entered.resolve();await release.promise;}};
 return {entered,release};
}
for(const mode of ['async','sync','exit'])test(`unreleased Chat intent permits finite gate close and requires fresh continuation (${mode})`,{timeout:15000},async t=>{
 const f=await fixture(t,mode),hold=holdChatRelease(f);let calls=0,imports=0;
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>{imports++;});
 const pending=r.tick(true);await hold.entered.promise;
 try{
  assert.equal(calls,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'running');
  const closing=await f.openGate();assert.equal(closing.state,'interrupted','unreleased work cannot hold ancestor interruption');
  await f.branches.unitSaver.drain();assert.equal(f.branches.execution(f.pe.id).checkpointInvocation.durability,'saved');
 }finally{hold.release.resolve();await pending;}
 assert.equal(calls,0);assert.equal(imports,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM conversations WHERE branch_execution_id=?').get(f.resource.execution_id).n,0);
 const closed=f.branches.execution(f.pe.id).checkpointInvocation.id;
 await r.tick(true);assert.equal(calls,0);f.approve();await r.tick(true);assert.equal(calls,0);
 for(let n=0;n<30&&!calls;n++){await f.step();await r.tick(true);}
 assert.equal(calls,1);assert.notEqual(f.branches.execution(f.pe.id).checkpointInvocation.id,closed);
});

test('cancel during Chat intent coverage wait retires provably uninvoked work without uncertainty',{timeout:15000},async t=>{
 const f=await fixture(t,'sync'),hold=holdChatRelease(f);let calls=0;
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>assert.fail('no import'));
 const pending=r.tick(true);await hold.entered.promise;
 try{f.branches.cancel(f.pe.id);assert.equal(f.branches.resourceCanRetire(f.resource.step_execution_id,[]),true);}
 finally{hold.release.resolve();await pending;}
 assert.equal(calls,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
 await r.tick(false);assert.equal(f.store.sqlite.prepare('SELECT state FROM branch_resources').get().state,'retired');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM coordination_requests').get().n,0);
 const fresh=new BranchStore(f.store.sqlite,new CoordinationV3Store(f.store.sqlite));
 assert.equal(fresh.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
});

for(const change of ['policy','owner Chat deletion','generation','creation key'])test(`Chat release revalidates ${change} after intent coverage wait`,{timeout:15000},async t=>{
 const f=await fixture(t,'sync'),hold=holdChatRelease(f);let calls=0;
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>assert.fail('no import'));
 const pending=r.tick(true);await hold.entered.promise;
 try{
  if(change==='policy')new CapabilityPolicyStore(f.store.sqlite).put({scopeKind:'branch',scopeId:f.child.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.managedAgentCreate]});
  if(change==='owner Chat deletion')f.store.markConversationDeletionPending(f.store.sqlite.prepare('SELECT chat_id FROM branches WHERE id=?').get(f.child.id).chat_id);
  if(change==='generation'||change==='creation key')f.branches.unitTransaction(()=>{f.store.sqlite.prepare(change==='generation'?"UPDATE branch_resources SET generation=generation+1 WHERE step_execution_id=?":"UPDATE branch_resources SET creation_key=creation_key||':new' WHERE step_execution_id=?").run(f.resource.step_execution_id);f.branches.selectedWrite(f.resource.execution_id);})();
 }finally{hold.release.resolve();await pending;}
 assert.equal(calls,0);assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_commands WHERE command_key LIKE 'resource-release:%'").get().n,0);
});

test('an unrelated failed saver cannot poison fresh sync Chat intent coverage',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');let calls=0;
 const x=f.branches.accept(f.child.id,'failed-chat-X','input');
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_chat_unrelated BEFORE INSERT ON branch_unit_snapshots WHEN NEW.execution_id='${x.id}' BEGIN SELECT RAISE(ABORT,'unrelated Chat X saver'); END`);
 await assert.rejects(f.branches.unitSaver.waitFor([x.id]));
 const r=f.service(async(...args)=>{calls++;assert.equal(f.branches.resourceRelease(f.resource.step_execution_id),'ready');return f.create(...args);});
 r.setImporter(async(p,h)=>{const plan=await f.importPlan(p,h);f.importCommit(p,h,plan);});
 await r.tick(true);assert.equal(calls,1);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'completed');
 assert.equal(r.errors().length,0);assert.ok(f.branches.unitSaver.failed(x.id));
});

test('Chat release marker commits once after coverage and is outside selected frontier authority',{timeout:15000},async t=>{
 const f=await fixture(t,'sync'),id=f.resource.step_execution_id,key=f.resource.creation_key;
 const token=f.branches.beginResourceOperation(id,key,'chat');assert.ok(token);
 assert.equal(f.branches.releaseResourceChat(id,key,token),false,'new intent is not yet covered');
 assert.equal(f.branches.releaseResourceChat(id,key,'wrong-token'),false);
 await f.branches.waitResourceCheckpoint(id);
 const before=f.branches.unitSaver.status(f.resource.execution_id),snapshots=f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_unit_snapshots').get().n;
 assert.throws(()=>f.store.sqlite.transaction(()=>f.branches.releaseResourceChat(id,key,token))(),/root COMMIT/);
 assert.equal(f.branches.releaseResourceChat(id,key,token),true);assert.equal(f.store.sqlite.inTransaction,false);
 assert.equal(f.branches.unitSaver.status(f.resource.execution_id),before,'operational release does not generate an uncovered selected write');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_unit_snapshots').get().n,snapshots);
 assert.equal(f.branches.releaseResourceChat(id,key,token),false,'token cannot release twice');
 const fresh=new BranchStore(f.store.sqlite,new CoordinationV3Store(f.store.sqlite));
 assert.equal(fresh.releaseResourceChat(id,key,token),false);fresh.finishResourceOperation(id,'chat',token,Error('lost after release'));
 assert.equal(fresh.resourceOperation(id,'chat').state,'unknown','durable release marker survives store reopen');
 assert.equal(fresh.resourceCanRetire(id,[]),false);
});

for(const owner of ['owner','ancestor'])test(`Chat release refuses a newer ${owner} sync ticket at the final synchronous boundary`,{timeout:15000},async t=>{
 const f=await fixture(t,'sync');let calls=0;
 const release=f.branches.releaseResourceChat.bind(f.branches);
 f.branches.releaseResourceChat=(...args)=>{
  f.branches.unitTransaction(()=>f.branches.selectedWrite(owner==='owner'?f.resource.execution_id:f.pe.id))();
  return release(...args);
 };
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>assert.fail('no import'));
 await r.tick(true);assert.equal(calls,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
 assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_commands WHERE command_key LIKE 'resource-release:%'").get().n,0);
});

test('failed durable Chat release marker cannot invoke an effect or turn unreleased work unknown',{timeout:15000},async t=>{
 const f=await fixture(t,'sync');let calls=0;
 f.store.sqlite.exec("CREATE TEMP TRIGGER fail_release_marker BEFORE INSERT ON branch_commands WHEN NEW.command_key LIKE 'resource-release:%' BEGIN SELECT RAISE(ABORT,'Chat release marker failed'); END");
 const r=f.service(async(...args)=>{calls++;return f.create(...args);});r.setImporter(async()=>assert.fail('no import'));
 await r.tick(true);assert.equal(calls,0);assert.equal(f.branches.resourceOperation(f.resource.step_execution_id,'chat').state,'rolled_back');
 assert.match(r.errors()[0].message,/release marker failed/);
 assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_commands WHERE command_key LIKE 'resource-release:%'").get().n,0);
});

test('a typed Chat model rejection releases shutdown and retries only after the cooldown', {timeout:15000}, async t => {
  const f = await fixture(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const stepId = f.resource.step_execution_id;
  const beforeRequests = f.store.sqlite.prepare('SELECT COUNT(*) AS n FROM coordination_requests').get().n;
  let opens = 0;
  let imports = 0;
  const r = f.service(async (...args) => {
    if (++opens === 1) throw new ChatCreationModelUnavailableError();
    return f.create(...args);
  });
  r.setImporter(async (provision, hooks) => {
    imports++;
    const plan = await f.importPlan(provision, hooks);
    f.importCommit(provision, hooks, plan);
  });

  await r.tick(true);
  const rejection = f.branches.resourceOperation(stepId, 'chat');
  assert.equal(rejection.state, 'rolled_back');
  assert.equal(rejection.modelRejection, CHAT_CREATION_MODEL_UNAVAILABLE);
  assert.deepEqual(await r.shutdownErrors(), []);
  await r.tick(true);
  assert.equal(opens, 1);
  assert.equal(imports, 0);
  assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) AS n FROM coordination_requests').get().n, beforeRequests);

  t.mock.timers.tick(30_001);
  for (let n = 0; n < 10 && imports === 0; n++) {
    await f.step();
    await r.tick(true);
  }
  assert.equal(opens, 2);
  assert.equal(imports, 1);
  assert.equal(f.branches.resourceOperation(stepId, 'chat').state, 'completed');
});

for (const footprint of ['none', 'project', 'managed receipt']) {
  test(`legacy model rejection reconciliation with ${footprint} footprint`, {timeout:15000}, async t => {
    const f = await fixture(t);
    const {step_execution_id:stepId, creation_key:creationKey, execution_id:executionId} = f.resource;
    const token = f.branches.beginResourceOperation(stepId, creationKey, 'chat');
    await f.branches.waitResourceCheckpoint(stepId);
    assert.equal(f.branches.releaseResourceChat(stepId, creationKey, token), true);
    f.branches.finishResourceOperation(stepId, 'chat', token, Error(CHAT_CREATION_MODEL_UNAVAILABLE));
    await f.branches.unitSaver.drain();
    const creationId = `branch-resource-${createHash('sha256').update(creationKey).digest('hex')}`;
    if (footprint === 'project') {
      await f.create({label:'Existing temporary Chat',defaultEngine:'codex'}, creationId,
        {branchId:f.child.id,executionId});
    } else if (footprint === 'managed receipt') {
      const workspaces = join(f.dir,'workspaces');
      mkdirSync(workspaces,{recursive:true});
      writeFileSync(managedProjectReceiptPath(workspaces,creationId),'staging evidence');
    }
    f.store.close();
    const store = new AgentStore(f.dir);
    const branches = new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
    const r = new BranchResourceService(branches,store,
      async () => assert.fail('reconciliation must not delete Agents'),
      async () => assert.fail('drained reconciliation must not create Chat'),
      async () => assert.fail('reconciliation must not delete Chat'));
    const scripts = new BranchScriptService(branches,store,'inert-reconciliation',{resources:r});
    const audit = () => store.sqlite.prepare(`
      SELECT evidence_json FROM branch_checkpoints WHERE execution_id=? AND kind='resource_operation' ORDER BY id
    `).all(executionId);
    const prior = audit();

    try {
      assert.equal(branches.resourceOperation(stepId,'chat').state,'unknown');
      assert.deepEqual((await r.shutdownErrors()).map(error=>error.message), [CHAT_CREATION_MODEL_UNAVAILABLE]);
      if (footprint !== 'none') {
        await assert.rejects(scripts.tick(false), /checkpoint durability failed/);
        assert.equal(branches.resourceOperation(stepId,'chat').state,'unknown');
        assert.deepEqual(audit(), prior);
        return;
      }
      await scripts.tick(false);
      await branches.unitSaver.drain();
      assert.equal(branches.resourceOperation(stepId,'chat').state,'rolled_back');
      assert.equal(branches.resourceOperation(stepId,'chat').token,token);
      assert.deepEqual(audit().slice(0,-1), prior);
      await scripts.tick(false);
      assert.equal(audit().length,prior.length+1);
      await scripts.stop();
    } finally {
      await r.stop();
      store.close();
    }
  });
}
