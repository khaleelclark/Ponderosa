// Deferred SOURCE. Native owner APIs drive inert source facts; no Script process/provider is invoked.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {AgentStore,BranchStore,CoordinationV3Store,stableJson,validateBranchExecutionTree} from '@ponderosa/agents';
import {createServer} from '../../apps/server/dist/app.js';
const hash=v=>createHash('sha256').update(stableJson(v)).digest('hex');
async function fixture(t,unknown=false){
 const directory=mkdtempSync(path.join(tmpdir(),'branch-execution-tree-')),state=path.join(directory,'state'),sourceState=path.join(directory,'source-state'),childDirectory=path.join(directory,'child');mkdirSync(childDirectory);
 let activeState=sourceState,store=new AgentStore(activeState),app;
 const source=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite)),base={schema:'ponderosa.branch.v1',trigger:{kind:'manual'},controls:[],edges:[],policy:{maxConcurrentExecutions:4,failure:{action:'stop'}}};
 const child=source.deploy({chatId:'',idempotencyKey:'child',definition:{...base,name:'Child Script',entry:'work',steps:[{id:'work',kind:'script',runtime:'node',source:'// controlled source evidence only',cwdRef:'child',timeoutMs:5000}]},bindings:{agents:{},directories:{child:childDirectory,workspace:childDirectory}}});
 source.configure(child.id,{...source.configuration(child.id),checkpointMode:'sync',limits:{...source.configuration(child.id).limits,maxTraversals:33}},0);
 const root=source.deploy({chatId:'',idempotencyKey:'root',definition:{...base,name:'Parent Calls',entry:'first',steps:[{id:'first',kind:'branch_call',branchRef:'child'},{id:'second',kind:'branch_call',branchRef:'child'}],edges:[{id:'next',from:'first',to:'second',on:'success'}]},bindings:{agents:{},directories:{workspace:directory},branches:{child:child.id}}});
 const accepted=source.accept(root.id,'source-tree','original input');let leases=0,held;
 for(let i=0;i<96;i++){
  source.advance();await source.unitSaver.drain();
  const children=store.sqlite.prepare('SELECT id,state FROM branch_executions WHERE parent_execution_id=? ORDER BY created_at,id').all(accepted.id);
  const lease=source.claimScript('inert-source',unknown&&children.length===2?'2099-01-01T00:00:00.000Z':undefined);
  if(lease){leases++;if(unknown&&leases===2){held=lease;break;}source.settleScript(lease,{failed:false,output:'terminal-child-'+leases});await source.unitSaver.drain();}
  if(source.execution(accepted.id).state==='completed')break;
 }
 await source.unitSaver.drain();assert.equal(leases,2);if(unknown)assert.ok(held);else assert.equal(source.execution(accepted.id).state,'completed');
 const children=store.sqlite.prepare('SELECT id FROM branch_executions WHERE parent_execution_id=? ORDER BY created_at,id').all(accepted.id).map(e=>e.id);assert.equal(children.length,2);
 const sourceAgents=[];
 for(const [index,branchId,executionId] of [[0,root.id,undefined],[1,root.id,accepted.id],[2,child.id,children[0]],[3,child.id,children[1]]]){
  const cwd=path.join(directory,'chat-'+index);mkdirSync(cwd);
  const project=store.createProject({label:'Source '+index,hostPath:cwd,defaultEngine:'codex',chatOwned:true,branchId,...(executionId?{executionId}:{})}),chat=store.getConversation(project.lastConversationId),agent=store.createAgent(project.id,{title:'Source Worker '+index,engine:'codex',conversationId:chat.id});sourceAgents.push(agent.id);
 }
 const inert=async function*(){throw Error('No provider execution is authorized by package data')},adapter={id:'codex',displayName:'Inert tree fixture',trustedSystemPromptChannel:'developer',listModels:()=>[{id:'fixture',label:'Fixture'}],listEfforts:()=>[{id:'medium',label:'Medium'}],defaultModel:()=>'fixture',defaultEffort:()=>'medium',seed:inert,continue:inert};
 const open=()=>{app=createServer({dataDir:activeState,store,logger:false,startDrained:true,engines:[{adapter,authStatus:async()=>({authenticated:true})}]});};open();
 const close=async()=>{app.prepareForShutdown();await app.close();store.close();};t.after(async()=>{await close();rmSync(directory,{recursive:true,force:true});});
 const api=async(method,url,payload)=>{const response=await app.inject({method,url,...(payload!==undefined?{payload}:{})});assert.equal(response.statusCode,200,response.body);return response.json();};
 const exportTree=async id=>{
  const url=`/api/branches/${id}/package?mode=full&includeValues=true`;
  let response=await app.inject({method:'GET',url});
  if(activeState===sourceState&&unknown&&response.statusCode===400){
   assert.deepEqual(response.json(),{error:'Definition dependency source changed during export; review again'});
   t.diagnostic('Changed source snapshot rejected; requesting one fresh export after the source settles');
   await source.unitSaver.drain();
   response=await app.inject({method:'GET',url});
  }
  assert.equal(response.statusCode,200,response.body);
  const pkg=response.json();
  if(activeState===sourceState){
   assert.equal(id,root.id);
   // Source lease recovery must never compete with imported held owners in claim scans.
   await close();activeState=state;store=new AgentStore(activeState);open();
   assert.equal(store.sqlite.prepare('SELECT COUNT(*) n FROM branch_executions').get().n,0);
  }
  return pkg;
 };
 const preview=pkg=>api('POST','/api/branches/install-preview',{package:pkg,bindings:{agents:{},directories:{}},treeBindings:Object.fromEntries(pkg.definitionTree.nodes.map(n=>[n.sourceBranchId,{agents:{},directories:n.definition.name==='Child Script'?{child:childDirectory,workspace:childDirectory}:{workspace:directory},engines:{codex:'codex'}}]))});
 const confirm=async(p,pkg)=>{let done=await api('POST',`/api/branches/installations/${p.id}/confirm`,{acknowledgeFullImport:true,acknowledgeDefinitionTreeSha256:p.definitionTreeReview.reviewSha256,acknowledgeRuntimeDataSha256:pkg.executionTree.sha256});for(let i=0;i<12&&done.state==='applying';i++){const status=await api('GET',`/api/branches/installations/${p.id}`);if(status.accessSettingsReview){const r=status.accessSettingsReview;await api('POST',`/api/branches/installations/${p.id}/access-review`,{chatRef:r.chatRef,agentRef:r.agentRef,resolution:{action:'keep_destination',reviewSha256:r.review.reviewSha256}});}else if(status.error)break;done=await api('POST',`/api/branches/installations/${p.id}/confirm`,{});}return done;};
 return {root,child,accepted,children,sourceAgents,api,exportTree,preview,confirm,get store(){return store},get app(){return app},async assertNoDispatch(receipt){for(const id of Object.values(receipt.branchMap))await api('PUT',`/api/branches/${id}/availability`,{enabled:true});app.prepareForShutdown();await app.close();store=new AgentStore(activeState);const held=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));for(const id of [accepted.id,...children])assert.equal(held.execution(id),undefined);held.advance();assert.equal(held.claimScript('inert-held-driver'),undefined);for(const id of Object.values(receipt.executionMap)){const e=store.sqlite.prepare('SELECT admitted_at,admission_json FROM branch_executions WHERE id=?').get(id);assert.equal(e.admitted_at,null);assert.equal(e.admission_json,null);assert.equal(store.sqlite.prepare('SELECT COUNT(*) n FROM branch_attempts a JOIN branch_step_executions s ON s.id=a.step_execution_id WHERE s.execution_id=? AND (a.lease_owner IS NOT NULL OR a.request_id IS NOT NULL)').get(id).n,0);}for(const id of Object.values(receipt.branchMap))held.setEnabled(id,false);await held.unitSaver.drain();open();},async reopen(){await close();store=new AgentStore(activeState);open();}};
}
for(const unknown of [false,true])test('actual runtime tree exporter -> independent review -> composer -> fresh Call FKs -> held receipt/re-export '+unknown,async t=>{
 const f=await fixture(t,unknown),pkg=await f.exportTree(f.root.id),data=validateBranchExecutionTree(pkg.executionTree),all=Object.values(data.branches).flatMap(b=>b.owners);assert.equal(all.length,3);assert.equal(pkg.chats.length,4);
 const preview=await f.preview(pkg),reserved=JSON.parse(f.store.sqlite.prepare('SELECT preview_json FROM branch_installation_plans WHERE id=?').get(preview.id).preview_json).tree.runtime;
 await f.reopen();const done=await f.confirm(preview,pkg);assert.equal(done.state,'completed',done.error);const r=done.runtimeTreeReceipt;
 assert.deepEqual(r.executionMap,reserved.executionMap);assert.deepEqual(r.reservedFrontiers,reserved.reservedFrontiers);assert.equal(r.currentAuthority,false);assert.equal(r.dispatched,false);assert.equal(Object.keys(r.agentMap).length,4);
 for(const child of f.children){const owner=f.store.sqlite.prepare('SELECT * FROM branch_executions WHERE id=?').get(r.executionMap[child]);assert.equal(owner.parent_execution_id,r.executionMap[f.accepted.id]);const original=all.find(o=>o.sourceExecutionId===child),e=JSON.parse(original.facts.find(v=>v.kind==='frontier').json).execution[0];assert.equal(owner.parent_attempt_id,r.frontiers[f.accepted.id].idMap[e.parent_attempt_id]);assert.equal(owner.input_hash,hash({parentAttempt:owner.parent_attempt_id,input:owner.input_text}));assert.notEqual(owner.input_hash,e.input_hash);assert.equal(owner.admitted_at,null);assert.equal(owner.admission_json,null);assert.equal(owner.state,'waiting');}
 assert.equal(r.frontiers[f.accepted.id].disposition,'recreated_held');assert.equal(r.frontiers[f.children[0]].disposition,'recreated_held');if(unknown)assert.equal(r.frontiers[f.children[1]].disposition,'evidence_only');
 const url=`/api/branches/installations/${preview.id}/runtime-data?branchId=${done.branchId}`,saved=await f.api('GET',url);assert.deepEqual(saved.receipt,r);assert.deepEqual(saved.data,pkg.executionTree);
 await f.reopen();for(const [source,id] of Object.entries(r.chatMap)){const native=f.store.sqlite.prepare('SELECT branch_id,branch_execution_id FROM conversations WHERE id=?').get(id),b=Object.values(saved.data.branches).find(b=>Object.hasOwn(b.identities.chats,source)),owner=b.owners.find(o=>o.chatRefs.includes(b.identities.chats[source]));assert.equal(native.branch_id,r.branchMap[b.sourceBranchId]);assert.equal(native.branch_execution_id,owner?r.executionMap[owner.sourceExecutionId]:null);}assert.deepEqual((await f.api('GET',url)).receipt,r);assert.deepEqual((await f.api('POST',`/api/branches/installations/${preview.id}/confirm`,{})).runtimeTreeReceipt,r);
 await f.assertNoDispatch(r);
 const again=await f.exportTree(done.branchId),againOwners=Object.values(again.executionTree.branches).flatMap(b=>b.owners);assert.equal(againOwners.length,3);assert.ok(againOwners.every(o=>o.facts.some(v=>v.kind==='tree-import')));const secondPreview=await f.preview(again),second=await f.confirm(secondPreview,again);assert.equal(second.state,'completed',second.error);
 const secondData=await f.api('GET',`/api/branches/installations/${secondPreview.id}/runtime-data?branchId=${second.branchId}`);assert.ok(Object.values(secondData.data.branches).flatMap(b=>b.owners).every(o=>JSON.parse(o.facts.find(v=>v.kind==='tree-import').json).data.sha256===pkg.executionTree.sha256));
 // Mutating a saved native child edge cannot be reported as intact readback.
 f.store.sqlite.prepare('UPDATE branch_executions SET parent_attempt_id=NULL WHERE id=?').run(r.executionMap[f.children[0]]);const corrupt=await f.app.inject({method:'GET',url});assert.equal(corrupt.statusCode,409);
});
test('unsupported/aliased original Call ancestry refuses before composer resources are created',async t=>{
 const f=await fixture(t),pkg=await f.exportTree(f.root.id),bad=structuredClone(pkg.executionTree),owner=Object.values(bad.branches).flatMap(b=>b.owners).find(o=>o.sourceExecutionId===f.children[0]),frontier=owner.facts.find(v=>v.kind==='frontier'),value=JSON.parse(frontier.json);value.execution[0].parent_execution_id=f.children[0];frontier.json=stableJson(value);frontier.sha256=hash(value);const {sha256,...body}=owner;owner.sha256=hash(body);const branch=bad.branches[owner.sourceBranchId],{sha256:branchHash,...branchBody}=branch;branch.sha256=hash(branchBody);const {sha256:treeHash,...treeBody}=bad;bad.sha256=hash(treeBody);assert.throws(()=>validateBranchExecutionTree(bad),/Call|ancestry|cycle/);
 const historical=structuredClone(pkg);historical.definition.name='Changed parent';historical.definitionTree.nodes.find(n=>n.sourceBranchId===f.root.id).definition.name='Changed parent';const {definitionTree,...payload}=historical;definitionTree.packageSha256=hash(payload);const {sha256:priorHash,...inventory}=definitionTree;definitionTree.sha256=hash(inventory);const before=f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_installation_resources').get().n;const response=await f.app.inject({method:'POST',url:'/api/branches/install-preview',payload:{package:historical,bindings:{agents:{},directories:{}},treeBindings:Object.fromEntries(historical.definitionTree.nodes.map(n=>[n.sourceBranchId,{agents:{},directories:{workspace:process.cwd(),child:process.cwd()},engines:{codex:'codex'}}]))}});assert.equal(response.statusCode,400);assert.match(response.json().error,/Parent Call frontier/);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_installation_resources').get().n,before);
});
test('last execution owner failure rolls back all Branch publications/native frontiers/Chat promotion/receipt',async t=>{
 const f=await fixture(t),pkg=await f.exportTree(f.root.id),p=await f.preview(pkg),privatePlan=JSON.parse(f.store.sqlite.prepare('SELECT preview_json FROM branch_installation_plans WHERE id=?').get(p.id).preview_json).tree,finalOwner=privatePlan.runtime.executionMap[f.children[1]];assert.match(finalOwner,/^[a-f0-9-]+$/);
 f.store.sqlite.exec(`CREATE TEMP TRIGGER runtime_tree_last_failure BEFORE INSERT ON branch_executions WHEN NEW.id='${finalOwner}' BEGIN SELECT RAISE(ABORT,'last-owner-fixture'); END`);
 const done=await f.confirm(p,pkg);assert.notEqual(done.state,'completed');for(const id of Object.values(privatePlan.branchMap)){assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_versions WHERE branch_id=?').get(id).n,0);assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_executions WHERE branch_id=?').get(id).n,0);}for(const id of Object.values(privatePlan.runtime.executionMap))assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_paths WHERE execution_id=?').get(id).n,0);
 const staged=f.store.sqlite.prepare('SELECT branch_id,state FROM branch_installation_resources WHERE staging_plan_id=?').all(p.id);assert.ok(staged.every(r=>r.branch_id===done.branchId&&r.state==='staging'));assert.equal(f.store.sqlite.prepare("SELECT COUNT(*) n FROM branch_commands WHERE command_key LIKE 'portable-runtime-tree-manifest:%' AND execution_id IN (SELECT id FROM branch_executions WHERE branch_id=?)").get(done.branchId).n,0);f.store.sqlite.exec('DROP TRIGGER runtime_tree_last_failure');
});
