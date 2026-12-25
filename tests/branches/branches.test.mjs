import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, renameSync, cpSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgentStore, CoordinationV3Store, BranchStore, CapabilityPolicyStore, exportBranchPackage, importBranchPackage } from '@ponderosa/agents';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {withFixture,until} from '../shared/fixture.mjs';
import {captureBranchHostCut} from '../../packages/agents/dist/branch-host-cut.js';
import {selectBranchUnit} from '../../packages/agents/dist/branch-unit-selection.js';
import {scriptDefinitionSupported} from '../../packages/agents/dist/branch-script-continuation.js';
import {StateReadBudget} from '../../packages/agents/dist/state-read-budget.js';
import {initializePredecessorSchema} from '../../packages/agents/dist/db.js';
import {branchRequestResultText,branchText} from '../../packages/agents/dist/branch-definition.js';

test('saved Agent results use the Request ceiling while Branch inputs and Script text keep their budget',()=>{
 const input='x'.repeat(10000);
 assert.equal(branchText(input),input);
 assert.throws(()=>branchText(input+'x'),/Branch text exceeds inline limit/);
 for(const length of [10000,10001,14999]){
  const result='x'.repeat(length);
  assert.equal(branchRequestResultText(result),result);
 }
 assert.throws(()=>branchRequestResultText('x'.repeat(15000)),/artifact reference required/);
});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'branches-'));
  let store = new AgentStore(dir);
  let coordination = new CoordinationV3Store(store.sqlite);
  let branches = new BranchStore(store.sqlite, coordination);
  const project = store.createProject({label:'Test',hostPath:dir,defaultEngine:'codex'});
  const chat = store.createConversation(project.id, {title:'Chat'});
  const agent = store.createAgent(project.id,{title:'Specialist',engine:'codex',conversationId:chat.id});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const definition = {
    schema:'ponderosa.branch.v1',name:'Summary',trigger:{kind:'manual'},entry:'agent',controls:[],
    steps:[{id:'agent',kind:'agent',target:{kind:'persistent_organization',ref:'reviewer'},instructions:'Summarize input'},
      {id:'script',kind:'script',runtime:'node',source:'console.log("done")',cwdRef:'workspace',timeoutMs:1000}],
    edges:[{id:'next',from:'agent',to:'script',on:'success'}],policy:{maxConcurrentExecutions:2,failure:{action:'stop'}},
  };
  const deployment = {chatId:chat.id,idempotencyKey:'deploy',definition,bindings:{agents:{reviewer:agent.id},directories:{workspace:dir}}};
  const branch = branches.deploy(deployment);
  return {dir,get store(){return store},get coordination(){return coordination},get branches(){return branches}, agent,branch,deployment,
    reopen(){store.close();store=new AgentStore(dir);coordination=new CoordinationV3Store(store.sqlite);branches=new BranchStore(store.sqlite,coordination);}};
}
function complete(f,id,text='result') {
 const requestId=f.branches.detail(id).attempts[0].requestId;
 f.coordination.updateRequest({requestId,updateId:`done:${requestId}`,kind:'completed',actor:{kind:'agent',id:f.agent.id},payload:{text}});
}

test('idle scheduler skips parked approvals and scans only unpublished checkpoint audit rows after upgrade', async t => {
 const f=fixture(t), executions=[];
 for(let index=0;index<45;index++){
  const input=f.deployment;
  const branch=f.branches.deploy({...input,idempotencyKey:`parked-${index}`, definition:{
   ...input.definition,entry:'review',steps:[{id:'review',kind:'human_gate',prompt:'Approve?',editable:false}],edges:[],
  }});
  executions.push(f.branches.accept(branch.id,`review-${index}`,'prepared'));
 }
 for(let turn=0;turn<8;turn++){
  f.branches.advance();
  await f.branches.unitSaver.drain();
 }
 assert.equal(executions.filter(({id})=>f.branches.detail(id).gates[0]?.state==='waiting').length,45);
 const db=f.store.sqlite;
 db.exec("UPDATE branch_checkpoints SET audit_published=1");
 db.prepare(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<15000)
   INSERT INTO branch_checkpoints(execution_id,transition_key,kind,evidence_json,created_at,audit_published)
   SELECT ?, 'published-history:'||n,'fixture','{}',?,1 FROM history`).run(executions[0].id,new Date().toISOString());
 const predecessor='0051_chat_archives.sql', filename=join(f.dir,'ponderosa.db');
 const rehearsal=mkdtempSync(join(tmpdir(),'branches-upgrade-'));
 t.after(()=>rmSync(rehearsal,{recursive:true,force:true}));
 f.store.close();
 const older=new Database(':memory:');
 const quote=name=>'"'+name.replaceAll('"','""')+'"';
 try{
  initializePredecessorSchema(older,predecessor);
  older.prepare('ATTACH DATABASE ? AS source').run(filename);
  older.exec(older.prepare("SELECT sql FROM source.sqlite_master WHERE name='_state_generation'").get().sql);
  older.pragma('foreign_keys=OFF');
  older.transaction(()=>{
   const tables=older.pragma('main.table_list').filter(({name,type})=>type!=='shadow'&&!name.startsWith('sqlite_')&&name!=='_schema_version');
   tables.sort((a,b)=>Number(a.name==='collection_generations')-Number(b.name==='collection_generations'));
   for(const {name,type} of tables){
    if(name==='collection_generations')older.exec('DELETE FROM main.collection_generations');
    const visible=older.pragma(`main.table_xinfo(${quote(name)})`).filter(({hidden})=>!hidden).map(({name})=>quote(name));
    const columns=(type==='virtual'||name==='compaction_history_messages'?['rowid',...visible]:visible).join(',');
    try{older.exec(`INSERT INTO main.${quote(name)}(${columns}) SELECT ${columns} FROM source.${quote(name)}`);}
    catch(error){throw Error('Cannot populate predecessor table '+name,{cause:error});}
   }
  })();
  assert.deepEqual(older.pragma('main.foreign_key_check'),[]);
  assert.equal(older.pragma('main.integrity_check',{simple:true}),'ok');
  await older.backup(join(rehearsal,'predecessor.db'));
 }finally{older.close();}
 renameSync(join(rehearsal,'predecessor.db'),filename);
 const backup=join(rehearsal,'backup');
 cpSync(f.dir,backup,{recursive:true});
 // An exact ledger name cannot admit a foreign or hybrid schema.
 const incompatible=new Database(filename);
 incompatible.exec('CREATE TABLE unrecognized_upgrade_fixture (id INTEGER PRIMARY KEY)');
 incompatible.close();
 const refusedBytes=readFileSync(filename);
 assert.throws(()=>f.reopen(),/unsupported or incomplete current state/);
 assert.deepEqual(readFileSync(filename),refusedBytes);
 cpSync(join(backup,'ponderosa.db'),filename);

 // Interrupt a later DDL statement after it has run. Its earlier sibling
 // migrations and their ledger receipts must roll back together.
 const interrupted=Error('controlled Branch migration interruption');
 const exec=Database.prototype.exec;
 const ddl=t.mock.method(Database.prototype,'exec',function(sql){
  const result=exec.call(this,sql);
  if(sql.includes('CREATE INDEX branch_paths_execution_state ON'))throw interrupted;
  return result;
 });
 try{assert.throws(()=>f.reopen(),error=>error===interrupted);}
 finally{ddl.mock.restore();}
 assert.deepEqual(readFileSync(filename),readFileSync(join(backup,'ponderosa.db')));

 let admissionBudget;
 const scale=StateReadBudget.prototype.scaleRowsToBytes;
 const budget=t.mock.method(StateReadBudget.prototype,'scaleRowsToBytes',function(bytes){
  admissionBudget=this;
  return scale.call(this,bytes);
 });
 const started=performance.now();
 try{f.reopen();}finally{budget.mock.restore();}
 t.diagnostic(`Predecessor ${predecessor}: ${statSync(join(backup,'ponderosa.db')).size} bytes, startup ${Math.round(performance.now()-started)}ms, RSS ${process.memoryUsage().rss} bytes, admission ${admissionBudget.rows}/${admissionBudget.rowLimit} read units and ${admissionBudget.bytes} accounted bytes`);
 const migrated=f.store.sqlite;
 const plan=migrated.prepare(`EXPLAIN QUERY PLAN SELECT c.*,e.branch_id,b.chat_id FROM branch_checkpoints c
   JOIN branch_executions e ON e.id=c.execution_id JOIN branches b ON b.id=e.branch_id
   WHERE c.audit_published=0 ORDER BY c.id LIMIT 100`).all().map(row=>row.detail).join('\n');
 assert.match(plan,/branch_checkpoints_pending_audit/);
 assert.doesNotMatch(plan,/TEMP B-TREE/);
 const pathPlan=migrated.prepare("EXPLAIN QUERY PLAN SELECT id FROM branch_paths WHERE execution_id=? AND state='canceling'")
   .all(executions[0].id).map(row=>row.detail).join('\n');
 assert.match(pathPlan,/SEARCH .*branch_paths_execution_state/);
 assert.equal(migrated.prepare("SELECT count(*) n FROM branch_checkpoints WHERE transition_key LIKE 'published-history:%'").get().n,15000);
 assert.equal(migrated.pragma('integrity_check',{simple:true}),'ok');
 assert.deepEqual(migrated.pragma('foreign_key_check'),[]);
 assert.equal(f.store.getAgent(f.agent.id).title,'Specialist');
 assert.equal(executions.filter(({id})=>f.branches.detail(id).gates[0]?.state==='waiting').length,45);
 const audit=[];
 const idleStart=process.cpuUsage();
 const append=event=>audit.push(event);
 f.branches.advance();
 const readExecution=t.mock.method(f.branches,'readExecution');
 for(let tick=0;tick<6;tick++){
  f.branches.publishAudit(append);
  f.branches.advance();
  f.branches.publishAudit(append);
 }
 assert.equal(readExecution.mock.callCount(),0,'idle ticks must not enter the reducer for parked workflows');
 assert.deepEqual(audit,[]);
 const idle=process.cpuUsage(idleStart);
 t.diagnostic(`Six idle ticks: ${idle.user+idle.system} us CPU, zero execution reducer reads and audit publications`);
 const pending=migrated.prepare('SELECT id FROM branch_checkpoints ORDER BY id DESC LIMIT 103').all().map(({id})=>id).reverse();
 migrated.prepare('UPDATE branch_checkpoints SET audit_published=0 WHERE id>=?').run(pending[0]);
 f.branches.publishAudit(append);
 assert.deepEqual(audit.map(event=>event.checkpointId),pending.slice(0,100));
 assert.equal(migrated.prepare('SELECT count(*) n FROM branch_checkpoints WHERE audit_published=0').get().n,3);
 f.branches.publishAudit(append);
 assert.deepEqual(audit.map(event=>event.checkpointId),pending);
 assert.equal(migrated.prepare('SELECT count(*) n FROM branch_checkpoints WHERE audit_published=0').get().n,0);
 f.reopen();
 f.branches.publishAudit(()=>assert.fail('published checkpoint replayed after restart'));
 // Restore the entire detached fixture while its database is closed.
 f.store.close();
 renameSync(f.dir,join(rehearsal,'upgraded'));
 cpSync(backup,f.dir,{recursive:true});
 assert.deepEqual(readFileSync(filename),readFileSync(join(backup,'ponderosa.db')));
 const restored=new Database(filename,{readonly:true,fileMustExist:true});
 try{
  assert.equal(restored.prepare('SELECT max(name) name FROM _schema_version').get().name,predecessor);
  assert.equal(restored.pragma('integrity_check',{simple:true}),'ok');
  assert.equal(restored.prepare("SELECT count(*) n FROM branch_checkpoints WHERE transition_key LIKE 'published-history:%'").get().n,15000);
 }finally{restored.close();}
 f.reopen();
 assert.equal(f.store.getAgent(f.agent.id).title,'Specialist');
 f.branches.publishAudit(()=>assert.fail('restored published checkpoint replayed'));
});
test('duplicate intake pins accepted version and restart never creates another Request',t=>{
 const f=fixture(t), e=f.branches.accept(f.branch.id,'event','one');
 assert.equal(f.branches.accept(f.branch.id,'event','one').id,e.id);
 assert.throws(()=>f.branches.accept(f.branch.id,'event','changed'),/idempotency/);
 const v2=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,idempotencyKey:'v2',definition:{...f.deployment.definition,name:'v2'}});
 assert.equal(f.branches.execution(e.id).versionId,f.branch.versionId);
 assert.equal(f.branches.accept(f.branch.id,'next','two').versionId,v2.versionId);
 f.branches.advance(); const request=f.branches.detail(e.id).attempts[0].requestId;
 f.reopen();f.branches.advance();
 assert.equal(f.branches.detail(e.id).attempts[0].requestId,request);
 assert.equal(f.store.sqlite.prepare('SELECT count(*) n FROM coordination_requests WHERE id=?').get(request).n,1);
});
test('a canceled run can start a fresh execution with edited input and the reviewed version',t=>{
 const f=fixture(t),original=f.branches.accept(f.branch.id,'original','original input');
 f.branches.cancel(original.id);
 const published=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,
  idempotencyKey:'new-version',definition:{...f.deployment.definition,name:'New version'}});
 assert.throws(()=>f.branches.accept(f.branch.id,'rerun','edited input',undefined,original.versionId),/version changed/);
 const rerun=f.branches.accept(f.branch.id,'rerun','edited input',undefined,published.versionId);
 assert.notEqual(rerun.id,original.id);
 assert.equal(rerun.versionId,published.versionId);
 assert.equal(rerun.input,'edited input');
 f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:published.versionId,
  idempotencyKey:'another-version',definition:{...f.deployment.definition,name:'Another version'}});
 assert.equal(f.branches.accept(f.branch.id,'rerun','edited input',undefined,published.versionId).id,rerun.id);
 assert.throws(()=>f.branches.accept(f.branch.id,'rerun','edited input',undefined,original.versionId),/idempotency/);
 assert.equal(f.branches.execution(original.id).state,'canceled');
 assert.equal(f.branches.execution(original.id).input,'original input');
});
test('Branch directory status reports availability, automatic intake, and active work',t=>{
 const f=fixture(t);
 const directory=()=>f.branches.listBranches().find(branch=>branch.id===f.branch.id);
 assert.equal(directory().activeExecutions,0);
 const execution=f.branches.accept(f.branch.id,'directory-status','input');
 assert.equal(directory().activeExecutions,1);
 f.branches.cancel(execution.id);assert.equal(directory().activeExecutions,0);
 f.branches.setEnabled(f.branch.id,false);assert.equal(directory().enabled,false);
 f.branches.setEnabled(f.branch.id,true);
 const definition={...f.deployment.definition,trigger:{kind:'schedule',configRef:'schedule'}};
 const sourceConfig={scheduleKind:'interval',everyMs:60000};
 const scheduled=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,idempotencyKey:'scheduled',definition,
  bindings:{...f.deployment.bindings,triggers:{schedule:{enabled:true,sourceConfig}}}},new Date().toISOString(),{sourceConfig});
 assert.equal(directory().triggerEnabled,true);
 f.branches.triggers.updateTriggerDefinition(scheduled.triggerId,{enabled:false});
 assert.equal(directory().triggerEnabled,false);
});
test('deleting a scheduled Branch disables its trigger and fences new intake',t=>{
 const f=fixture(t);
 const scheduled=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,idempotencyKey:'scheduled-deletion',
  definition:{...f.deployment.definition,trigger:{kind:'schedule',configRef:'schedule'}},
  bindings:{...f.deployment.bindings,triggers:{schedule:{enabled:true,sourceConfig:{scheduleKind:'interval',everyMs:60000}}}}},
 new Date().toISOString(),{sourceConfig:{scheduleKind:'interval',everyMs:60000}});
 f.branches.beginDeletion(scheduled.id);
 f.branches.beginDeletion(scheduled.id);
 assert.equal(f.store.sqlite.prepare('SELECT deleting FROM branches WHERE id=?').get(scheduled.id).deleting,1);
 assert.equal(f.branches.triggers.getTriggerDefinition(scheduled.triggerId).enabled,false);
 assert.throws(()=>f.branches.accept(scheduled.id,'after-deletion','input'),/Branch is unavailable/);
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_executions WHERE branch_id=?').get(scheduled.id).n,0);
});
test('only terminal Request advances; terminal checkpoint and script output survive restart',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'event','payload');f.branches.advance();
 f.branches.advance();assert.equal(f.branches.detail(e.id).steps.length,1);
 complete(f,e.id,'hello\r\nworld');f.reopen();f.branches.advance();
 const lease=f.branches.claimScript('worker');assert.equal(lease.input,'hello\nworld');
 f.branches.settleScript(lease,{failed:false,output:'finished'});
 f.reopen();f.branches.advance();assert.equal(f.branches.execution(e.id).state,'completed');
 assert.equal(f.branches.execution(e.id).output,'finished');assert.equal(f.branches.claimScript('worker'),undefined);
});
test('capability policy fails a Script Step explicitly before process admission',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'restricted-script','payload');f.branches.advance();complete(f,e.id);f.branches.advance();
 new CapabilityPolicyStore(f.store.sqlite).put({scopeKind:'branch',scopeId:f.branch.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.scripts]});
 assert.equal(f.branches.claimScript('worker'),undefined);
 assert.equal(f.branches.execution(e.id).state,'failed');
 assert.match(f.branches.detail(e.id).attempts.at(-1).result.output,/restricted by capability policy/);
});
test('a newly restricted notification is fenced before external delivery',t=>{
 const f=fixture(t),definition={schema:'ponderosa.branch.v1',name:'Notify',trigger:{kind:'manual'},entry:'notify',steps:[{id:'notify',kind:'action',action:'notify',configRefs:[]}],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
 const branch=f.branches.deploy({chatId:f.agent.conversationId,idempotencyKey:'notify-capability',definition,bindings:{agents:{},directories:{}}}),execution=f.branches.accept(branch.id,'notify','Result');
 f.branches.advance();
 assert.equal(f.store.sqlite.prepare("SELECT state FROM branch_actions").get().state,'pending');
 new CapabilityPolicyStore(f.store.sqlite).put({scopeKind:'branch',scopeId:branch.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.notifications]});
 assert.equal(f.branches.claimAction('delivery-worker'),undefined);
 assert.equal(f.branches.execution(execution.id).state,'failed');
 assert.match(f.branches.detail(execution.id).attempts[0].result.output,/restricted by capability policy/);
});
test('unknown provider result waits instead of duplicating the obligation',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'event','payload');f.branches.advance();
 const requestId=f.branches.detail(e.id).attempts[0].requestId;
 f.coordination.updateRequest({requestId,updateId:'unknown',kind:'outcome_unknown',actor:{kind:'supervisor'}});
 f.branches.advance();assert.equal(f.branches.execution(e.id).state,'waiting');
 f.reopen();f.branches.advance();assert.equal(f.branches.detail(e.id).attempts.length,1);
});
test('reconciliation links only the preceding sealed input from the same Run',async t=>{
 const f=fixture(t),definition={...f.deployment.definition,entry:'script',edges:[{id:'receipt',from:'script',to:'agent',on:'success'}]};
 const branch=f.branches.deploy({...f.deployment,definition,idempotencyKey:'recovery-evidence'});
 const run=f.branches.accept(branch.id,'exact','original input');
 await f.branches.unitSaver.drain();
 f.branches.advance();await f.branches.unitSaver.drain();
 const lease=f.branches.claimScript('fixture');assert.ok(lease);
 await f.branches.unitSaver.drain();
 f.branches.settleScript(lease,{failed:false,output:'Saved fixture receipt REF-5901'});
 f.branches.advance();await f.branches.unitSaver.drain();
 const detail=f.branches.detail(run.id),source=detail.steps.find(step=>step.stepId==='script'),target=detail.steps.find(step=>step.stepId==='agent');
 const request=detail.attempts.find(attempt=>attempt.stepExecutionId===target.id).requestId;
 f.coordination.updateRequest({requestId:request,updateId:'unknown-with-source',kind:'outcome_unknown',actor:{kind:'supervisor'}});
 const evidence=f.branches.stepEvidence(run.id,target.id);
 assert.equal(evidence.reconciliation.request.state,'outcome_unknown');
 assert.equal(evidence.reconciliation.precedingResult.stepExecutionId,source.id);
 assert.equal(f.branches.stepEvidence(run.id,source.id).sealedResult.result.output,'Saved fixture receipt REF-5901');
 const unrelated=f.branches.accept(branch.id,'unrelated','different input');
 assert.equal(f.branches.stepEvidence(unrelated.id,target.id),undefined);
 f.store.sqlite.prepare('UPDATE branch_step_executions SET input_text=? WHERE id=?').run('unrelated contents',target.id);
 assert.equal(f.branches.stepEvidence(run.id,target.id).reconciliation.precedingResult,undefined);
 await f.branches.unitSaver.drain();
});
test('cancellation fences stale script completion; submitted script recovery never retries effects',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'event','payload');f.branches.advance();complete(f,e.id);f.branches.advance();
 const lease=f.branches.claimScript('old');
 f.branches.authorizeScript(lease,{pid:123,pgid:123,birthMarker:'linux:1'});
 f.reopen();assert.equal(f.branches.scriptRecoveries('new').length,1);
 f.branches.recoverScript(lease.attemptId);
 assert.equal(f.branches.execution(e.id).state,'waiting');assert.equal(f.branches.claimScript('new'),undefined);
 assert.throws(()=>f.branches.settleScript(lease,{failed:false}),/fenced/);
 f.branches.cancel(e.id);assert.equal(f.branches.execution(e.id).state,'canceled');
});
test('unsubmitted script lease can recover and cancel preserves unrelated Agent Requests',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'event','payload');f.branches.advance();
 const other=f.coordination.coordinate({projectId:f.agent.projectId,conversationId:f.agent.conversationId,actorScope:'user:local-operator',idempotencyKey:'other',requests:[{recipientAgentId:f.agent.id,lifetime:{kind:'indefinite'}}]}).requestIds[0];
 complete(f,e.id);f.branches.advance();const lease=f.branches.claimScript('old');
 f.reopen();f.branches.recoverScript(lease.attemptId);const replacement=f.branches.claimScript('new');assert.ok(replacement.fence>lease.fence);
 f.branches.cancel(e.id);assert.throws(()=>f.branches.settleScript(replacement,{failed:false}),/fenced/);
 assert.equal(f.store.sqlite.prepare('SELECT state FROM coordination_requests WHERE id=?').get(other).state,'open');
});
test('invalid graph structures and cross-chat bindings fail before deployment',t=>{
 const f=fixture(t);
 assert.throws(()=>f.branches.deploy({...f.deployment,idempotencyKey:'bad',definition:{...f.deployment.definition,controls:[{id:'fork',kind:'fork',joinId:'join'}]}}),/paired join/);
 const other=f.store.createConversation(f.agent.projectId,{title:'Other'});
 assert.throws(()=>f.branches.deploy({...f.deployment,chatId:other.id,idempotencyKey:'other'}),/unavailable/);
});
test('concurrency admission stays durable while queued versions retain their own bindings',t=>{
 const f=fixture(t);
 const v=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,idempotencyKey:'single',definition:{...f.deployment.definition,policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}}});
 const first=f.branches.accept(f.branch.id,'first','1'),second=f.branches.accept(f.branch.id,'second','2');
 f.branches.advance();assert.equal(f.branches.execution(second.id).state,'queued');
 f.reopen();f.branches.advance();assert.equal(f.branches.execution(second.id).state,'queued');
 f.branches.cancel(first.id);f.branches.advance();assert.equal(f.branches.execution(second.id).state,'running');
 assert.equal(f.branches.execution(second.id).versionId,v.versionId);
 assert.equal(f.branches.execution(second.id).bindingRevisionId,v.bindingRevisionId);
});
test('checkpoint audit retries preserve logical identity without becoming runtime authority',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'audit','input');
 const deliveries=[];
 assert.throws(()=>f.branches.publishAudit(event=>{deliveries.push(event);throw new Error('journal acknowledgement lost');}),/acknowledgement/);
 f.branches.publishAudit(event=>deliveries.push(event));
 assert.equal(deliveries[0].checkpointId,deliveries[1].checkpointId);
 assert.equal(f.branches.execution(e.id).state,'queued');
 f.branches.publishAudit(()=>assert.fail('already acknowledged checkpoint was replayed'));
});

test('bounded reducer visits work beyond a saturated queue',t=>{
 const f=fixture(t);
 for(let i=0;i<101;i++)f.branches.accept(f.branch.id,`backlog-${i}`,'input');
 const other=f.branches.deploy({...f.deployment,idempotencyKey:'other-branch'});
 const e=f.branches.accept(other.id,'independent','input');
 for(let i=0;i<4;i++)f.branches.advance();
 assert.equal(f.branches.execution(e.id).state,'running');
 assert.ok(f.branches.detail(e.id).attempts[0].requestId);
});

test('Request creation and binding roll back together at a failed dispatch commit',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'atomic-request','input');
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_binding BEFORE UPDATE OF request_id ON branch_attempts BEGIN SELECT RAISE(ABORT, 'injected binding failure'); END`);
 assert.throws(()=>f.branches.advance(),/injected binding/);
 assert.equal(f.store.sqlite.prepare('SELECT count(*) n FROM coordination_requests').get().n,0);
 assert.equal(f.branches.execution(e.id).state,'running');
 assert.equal(f.branches.detail(e.id).attempts[0].state,'prepared');
 f.reopen();f.branches.advance();f.branches.advance();
 assert.equal(f.store.sqlite.prepare('SELECT count(*) n FROM coordination_requests').get().n,1);
});

test('known terminal reduction survives a failed successor unit across restart',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'atomic-next','input');f.branches.advance();complete(f,e.id);
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_next BEFORE INSERT ON branch_step_executions WHEN NEW.step_id='script' BEGIN SELECT RAISE(ABORT, 'injected successor failure'); END`);
 assert.throws(()=>f.branches.advance(),/injected successor/);
 assert.equal(f.branches.detail(e.id).steps[0].state,'completed');
 assert.equal(f.store.sqlite.prepare('SELECT COUNT(*) n FROM branch_sealed_results WHERE execution_id=?').get(e.id).n,1);
 assert.equal(f.branches.detail(e.id).steps.length,1);
 f.reopen();f.branches.advance();f.reopen();f.branches.advance();
 assert.equal(f.branches.detail(e.id).steps.length,2);
 assert.equal(f.branches.claimScript('worker').input,'result');
});

test('cancel wins before terminal Request reduction without canceling unrelated obligations',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'cancel-terminal','input');f.branches.advance();complete(f,e.id);
 f.branches.cancel(e.id);f.reopen();f.branches.advance();
 assert.equal(f.branches.execution(e.id).state,'canceled');
 assert.equal(f.branches.detail(e.id).steps.length,1);
 assert.equal(f.branches.claimScript('worker'),undefined);
});

test('queued executions retain old Agent and Script bindings after deployment',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'old-binding','input');
 const replacement=f.store.createAgent(f.agent.projectId,{title:'Replacement',engine:'codex',conversationId:f.agent.conversationId});
 const v=f.branches.deploy({...f.deployment,idempotencyKey:'changed-binding',branchId:f.branch.id,expectedVersionId:f.branch.versionId,
 definition:{...f.deployment.definition,steps:f.deployment.definition.steps.map(s=>s.kind==='script'?{...s,source:'console.log("new")'}:s)},bindings:{...f.deployment.bindings,agents:{reviewer:replacement.id}}});
 f.reopen();f.branches.advance();
 const request=f.branches.detail(e.id).attempts[0].requestId;
 assert.equal(f.coordination.getRequest(request).recipientAgentId,f.agent.id);
 complete(f,e.id);f.branches.advance();assert.equal(f.branches.claimScript('worker').source,'console.log("done")');
 assert.notEqual(f.branches.execution(e.id).bindingRevisionId,v.bindingRevisionId);
 assert.throws(()=>f.store.sqlite.prepare('DELETE FROM branch_versions WHERE id=?').run(f.branch.versionId),/FOREIGN KEY/);
 assert.throws(()=>f.store.sqlite.prepare('DELETE FROM branch_bindings WHERE id=?').run(f.branch.bindingRevisionId),/FOREIGN KEY/);
});

test('ongoing intake cannot postpone settlement of an earlier Request forever',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'first','input');f.branches.advance();complete(f,e.id);
 for(let batch=0;batch<3;batch++){
  for(let i=0;i<101;i++)f.branches.accept(f.branch.id,`continuous-${batch}-${i}`,'input');
  f.branches.advance();
 }
 assert.equal(f.branches.detail(e.id).steps[0].state,'completed');
});

test('provider Run completion is not a Branch handoff',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'run-only','input');f.branches.advance();
 const lease=f.coordination.leaseNextRun({workerId:'provider'});
 assert.ok(lease);
 f.coordination.markRunStarted(lease.runId,lease.fencingToken);
 f.coordination.preparePromptInjection({...lease,prompt:'done'});
 f.coordination.markPromptSubmitted(lease);
 f.coordination.acknowledgePromptInjection(lease);
 f.coordination.completeRun(lease.runId,lease.fencingToken);
 f.branches.advance();
 assert.equal(f.coordination.leaseNextRun({workerId:'provider'}),undefined);
 const detail=f.branches.detail(e.id);
 assert.equal(detail.steps.length,1);
 assert.equal(detail.steps[0].state,'waiting');
 assert.equal(detail.execution.effectiveStatus,'needs_attention');
 assert.equal(detail.sealedResults.length,0);
});

test('intake rollback creates neither a partial execution nor a conflicting duplicate',t=>{
 const f=fixture(t);
 f.store.sqlite.exec(`CREATE TEMP TRIGGER fail_accept BEFORE INSERT ON branch_checkpoints WHEN NEW.kind='trigger_accepted' BEGIN SELECT RAISE(ABORT, 'injected intake failure'); END`);
 assert.throws(()=>f.branches.accept(f.branch.id,'atomic-intake','input'),/injected intake/);
 assert.equal(f.branches.listExecutions(f.branch.id).length,0);
 f.reopen();const e=f.branches.accept(f.branch.id,'atomic-intake','input');f.reopen();
 assert.equal(f.branches.accept(f.branch.id,'atomic-intake','input').id,e.id);
});

for (const active of [false,true]) test(`Branch cancellation settles exact owned work only after cleanup; leased=${active}`,t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'cancel-proof','input');f.branches.advance();
 const requestId=f.branches.detail(e.id).attempts[0].requestId;
 let lease;
 if(active){lease=f.coordination.leaseNextRun({workerId:'provider'});f.coordination.markRunStarted(lease.runId,lease.fencingToken);
  const injection={injectionId:lease.injectionId,runId:lease.runId,fencingToken:lease.fencingToken};f.coordination.preparePromptInjection({...injection,prompt:'Owned work'});f.coordination.markPromptSubmitted(injection);f.coordination.acknowledgePromptInjection(injection);}
 f.branches.cancel(e.id);f.branches.cancel(e.id);
 assert.equal(f.coordination.getRequest(requestId).state,'cancelled');
 if(!active){assert.equal(f.branches.execution(e.id).state,'canceled');assert.equal(f.coordination.leaseNextRun({workerId:'late'}),undefined);return;}
 assert.equal(f.branches.execution(e.id).state,'waiting');assert.equal(f.store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(lease.runId).status,'cancelled');
 let [operation]=f.coordination.claimProviderOperations('cleanup');assert.ok(operation);assert.equal(operation.runId,lease.runId);
 f.coordination.failProviderOperation(operation.id,'cleanup','Controlled cleanup remains pending',true);
 f.reopen();f.branches.advance();assert.equal(f.branches.execution(e.id).state,'waiting');
 const future=new Date(Date.now()+3600000).toISOString();[operation]=f.coordination.claimProviderOperations('cleanup',20,future);assert.ok(operation);
 f.coordination.completeProviderOperation(operation.id,'cleanup',future);f.branches.advance(future);
 assert.equal(f.branches.execution(e.id).state,'canceled');assert.equal(f.coordination.leaseNextRun({workerId:'late',now:future}),undefined);
 assert.throws(()=>f.coordination.completeRun(lease.runId,lease.fencingToken),/fenc|lease|run|author/i);
});

test('canceling a Branch never interrupts a Run with a separate attached Request',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'cancel-shared','input');f.branches.advance();
 f.coordination.coordinate({projectId:f.agent.projectId,conversationId:f.agent.conversationId,actorScope:'user:local-operator',requests:[{recipientAgentId:f.agent.id,lifetime:{kind:'indefinite'},payload:{text:'Unrelated independent assignment'}}],idempotencyKey:'unrelated-shared'});
 const lease=f.coordination.leaseNextRun({workerId:'provider'});assert.ok(lease);
 assert.ok(f.coordination.requestIdsAttachedToRun(lease.runId,f.agent.id).length>1,'Fixture must actually coalesce independent obligations');
 f.branches.cancel(e.id);assert.equal(f.branches.execution(e.id).state,'waiting');
 assert.equal(f.store.sqlite.prepare('SELECT fencing_token FROM scheduler_runs WHERE id=?').get(lease.runId).fencing_token,lease.fencingToken);
 assert.equal(f.coordination.claimProviderOperations('cleanup').length,0);
 f.reopen();f.branches.advance();assert.equal(f.branches.execution(e.id).state,'waiting');
});

test('coalesced canceled Branch obligations share one exact cleanup receipt',t=>{
 const f=fixture(t),first=f.branches.accept(f.branch.id,'first-cancel','one'),second=f.branches.accept(f.branch.id,'second-cancel','two');f.branches.advance();
 const lease=f.coordination.leaseNextRun({workerId:'provider'});assert.equal(f.coordination.requestIdsAttachedToRun(lease.runId,f.agent.id).length,2);
 f.branches.cancel(first.id);assert.equal(f.coordination.claimProviderOperations('cleanup').length,0);
 f.branches.cancel(second.id);const operations=f.coordination.claimProviderOperations('cleanup');assert.equal(operations.length,1);
 f.coordination.completeProviderOperation(operations[0].id,'cleanup');f.reopen();f.branches.advance();
 assert.equal(f.branches.execution(first.id).state,'canceled');assert.equal(f.branches.execution(second.id).state,'canceled');
});

test('standalone Request cancellation is not classified as a newly created Request',t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'classification','input');f.branches.advance();
 const lease=f.coordination.leaseNextRun({workerId:'provider'});assert.equal(f.coordination.runStartsNewRecipientRequest(lease.runId,f.agent.id),true);
 const injection={injectionId:lease.injectionId,runId:lease.runId,fencingToken:lease.fencingToken};f.coordination.markRunStarted(lease.runId,lease.fencingToken);f.coordination.preparePromptInjection({...injection,prompt:'Original Request'});f.coordination.markPromptSubmitted(injection);f.coordination.acknowledgePromptInjection(injection);
 const requestId=f.branches.detail(e.id).attempts[0].requestId;f.coordination.updateRequest({requestId,updateId:'standalone-notice',kind:'cancelled',actor:{kind:'user',id:'local-operator'}});
 f.coordination.completeRun(lease.runId,lease.fencingToken);
 const notice=f.coordination.leaseNextRun({workerId:'provider'});assert.ok(notice);assert.equal(f.coordination.runStartsNewRecipientRequest(notice.runId,f.agent.id),false);
});

for (const recovery of ['defer','restart']) test(`Branch cancellation ignores a proven uninjected historical lease after ${recovery}`,t=>{
 const f=fixture(t),e=f.branches.accept(f.branch.id,'historical-lease','input');f.branches.advance();
 const old=f.coordination.leaseNextRun({workerId:'old-provider'});assert.ok(old);
 if(recovery==='defer')f.coordination.deferUninjectedRun(old.runId,old.fencingToken);
 else {f.reopen();assert.equal(f.coordination.recoverOrphanedRuns('new-provider').retried,1)}
 const lease=f.coordination.leaseNextRun({workerId:'new-provider'});assert.ok(lease);assert.notEqual(lease.runId,old.runId);
 f.coordination.markRunStarted(lease.runId,lease.fencingToken);
 f.branches.cancel(e.id);assert.equal(f.branches.execution(e.id).state,'waiting');
 const operations=f.coordination.claimProviderOperations('cleanup');assert.equal(operations.length,1);assert.equal(operations[0].runId,lease.runId);
 f.coordination.completeProviderOperation(operations[0].id,'cleanup');f.reopen();f.branches.advance();
 assert.equal(f.branches.execution(e.id).state,'canceled');assert.equal(f.coordination.leaseNextRun({workerId:'late'}),undefined);
});

test("queued persistent-Agent jobs stay separate across busy work and produce independent results",t=>{
 const f=fixture(t),base=f.deployment.definition,definition={...base,name:"Queued jobs",steps:[{id:"agent",kind:"agent",target:{kind:"persistent_agent",ref:"reviewer"},instructions:"Process one job",jobHandling:"queue"}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:"queued-deploy",definition});
 const first=f.branches.accept(branch.id,"job-1","First input"),second=f.branches.accept(branch.id,"job-2","Second input");
 for(let i=0;i<6;i++)f.branches.advance();
 const a=f.branches.detail(first.id).attempts[0].requestId,b=f.branches.detail(second.id).attempts[0].requestId;assert.ok(a&&b&&a!==b);
 f.reopen();for(let i=0;i<3;i++)f.branches.advance();
 assert.equal(f.branches.detail(first.id).attempts[0].requestId,a);assert.equal(f.branches.detail(second.id).attempts[0].requestId,b);
 assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id IN (?,?)").get(a,b).n,2);
 const rows=f.store.sqlite.prepare("SELECT dispatch_policy,payload_json FROM agent_activations WHERE id IN (SELECT activation_id FROM activation_sources WHERE source_kind=? AND source_id IN (?,?))").all("request",a,b);
 assert.equal(rows.length,2);for(const row of rows){assert.equal(row.dispatch_policy,"next_run");assert.equal(JSON.parse(row.payload_json).dispatch.activeRunDelivery,"queue");}
 const one=f.coordination.leaseNextRun({workerId:"worker"});assert.ok(one);assert.deepEqual(f.coordination.requestIdsAttachedToRun(one.runId,f.agent.id),[a]);
 f.coordination.markRunStarted(one.runId,one.fencingToken);f.coordination.preparePromptInjection({...one,prompt:"First input"});f.coordination.markPromptSubmitted(one);f.coordination.acknowledgePromptInjection(one);assert.equal(f.coordination.leaseNextRun({workerId:"other"}),undefined);assert.equal(f.coordination.leaseNextSteering({workerId:"other"}),undefined);
 f.coordination.updateRequest({requestId:a,updateId:"complete-first",kind:"completed",actor:{kind:"agent",id:f.agent.id},payload:{text:"First result"}});f.coordination.completeRun(one.runId,one.fencingToken);f.branches.advance();
 const two=f.coordination.leaseNextRun({workerId:"worker"});assert.ok(two);assert.notEqual(two.runId,one.runId);assert.deepEqual(f.coordination.requestIdsAttachedToRun(two.runId,f.agent.id),[b]);
 f.coordination.markRunStarted(two.runId,two.fencingToken);f.coordination.preparePromptInjection({...two,prompt:"Second input"});f.coordination.markPromptSubmitted(two);f.coordination.acknowledgePromptInjection(two);f.coordination.updateRequest({requestId:b,updateId:"complete-second",kind:"completed",actor:{kind:"agent",id:f.agent.id},payload:{text:"Second result"}});f.coordination.completeRun(two.runId,two.fencingToken);for(let i=0;i<4;i++)f.branches.advance();
 assert.equal(f.branches.execution(first.id).output,"First result");assert.equal(f.branches.execution(second.id).output,"Second result");
});

test("legacy persistent-Agent steps keep their original steer-or-run policy",t=>{
 const f=fixture(t),base=f.deployment.definition,definition={...base,name:"Legacy",steps:[{id:"agent",kind:"agent",target:{kind:"persistent_agent",ref:"reviewer"},instructions:"Original work"}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:"legacy-deploy",definition});
 const job=f.branches.accept(branch.id,"legacy-job","input");for(let i=0;i<4;i++)f.branches.advance();
 const request=f.branches.detail(job.id).attempts[0].requestId;
 const activation=f.store.sqlite.prepare("SELECT a.dispatch_policy,a.payload_json FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id WHERE s.source_kind=? AND s.source_id=?").get("request",request);
 assert.equal(activation.dispatch_policy,"steer_or_run");assert.equal(JSON.parse(activation.payload_json).dispatch,undefined);
});

for (const [jobHandling, points] of [[undefined, 10_001], ['queue', 14_999]]) test(`persistent Agent work with ${jobHandling ?? 'implicit handling'} returns its exact ${points}-point Request result through the server`, {timeout:30000}, async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Workflow work'),agent=await f.createIdleAgent(chat,'Specialist');
  let session=await f.hold(agent.id);
  const originalRun=(await f.detail(agent.id)).runs[0].id;
  const coordination=new CoordinationV3Store(store.sqlite),branches=new BranchStore(store.sqlite,coordination);
  const step={id:'work',kind:'agent',target:{kind:'persistent_agent',ref:'expert'},instructions:'Review the supplied document',
   ...(jobHandling ? {jobHandling} : {})};
  const definition={schema:'ponderosa.branch.v1',name:'Document review',trigger:{kind:'manual'},entry:'work',
   steps:[step],controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const branch=branches.deploy({chatId:chat.id,idempotencyKey:'publish',definition,bindings:{agents:{expert:agent.id},directories:{}}});
  const job=branches.accept(branch.id,'review','Document A');
  const requestId=await until(()=>branches.detail(job.id)?.attempts[0]?.requestId,'workflow Request');
  assert.deepEqual(branches.detail(job.id).sealedResults,[]);
  const report='🙂'.repeat(points-1)+'é';
  let runId=originalRun, resultArgs={requestId,text:report};
  if(jobHandling==='queue'){
   assert.equal(coordination.requestDelivery(requestId).deliveryState,'queued_behind_active_run');
   assert.deepEqual(coordination.requestIdsAttachedToRun(originalRun,agent.id),[]);
   assert.notEqual((await f.tool(session,'ponderosa_update_request',resultArgs)).status,200);
   assert.equal(f.steers.length,0);
   assert.equal(f.turns.length,1);
   f.plans.set(agent.id,[{hold:true}]);
   f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Original task completed'}));
   session.finish();
   const next=await until(()=>f.turns[1],'separate provider turn');
   const runs=(await f.detail(agent.id)).runs;
   runId=runs.find(run=>run.id!==originalRun)?.id;
   assert.ok(runId);
   assert.equal(runs.find(run=>run.id===originalRun)?.status,'completed');
   assert.equal(f.steers.length,0);
   session=f.sessions.get(agent.id);
   assert.ok(next.input.prompt.includes(requestId));
   assert.match(next.input.prompt,/Review the supplied document/);
   assert.match(next.input.prompt,/Document A/);
  }else{
   const steer=await until(()=>f.steers[0],'workflow Request steered to the active provider');
   assert.equal(steer.agentId,agent.id);
   assert.ok(steer.input.prompt.includes(requestId));
   assert.match(steer.input.prompt,/Review the supplied document/);
   assert.match(steer.input.prompt,/Document A/);
   assert.equal(f.turns.length,1);
   assert.equal(f.sessions.get(agent.id),session);
   assert.deepEqual((await f.detail(agent.id)).runs.map(run=>run.id),[originalRun]);
   resultArgs={...resultArgs,steeringInjectionId:steer.input.clientMessageId};
  }
  const acknowledged=store.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections injection,json_each(injection.activation_ids_json) member
   JOIN activation_sources source ON source.activation_id=member.value AND source.source_kind='request'
   WHERE injection.run_id=? AND injection.state='acknowledged' AND source.source_id=?`);
  await until(()=>acknowledged.get(runId,requestId),'exact workflow Request acknowledged');
  assert.deepEqual(coordination.requestIdsAttachedToRun(runId,agent.id),[requestId]);
  assert.equal(coordination.getRequest(requestId).state,'open','delivery alone does not complete tracked work');
  f.ok(await f.tool(session,'ponderosa_update_request',resultArgs));
  assert.equal(coordination.getRequest(requestId).state,'completed');
  const update=store.sqlite.prepare("SELECT id, payload_json FROM coordination_request_updates WHERE request_id=? AND kind='completed'").get(requestId);
  assert.equal(JSON.parse(update.payload_json).text,report);
  assert.deepEqual(coordination.runtimeArtifacts('request_update',update.id),[]);
  await until(()=>branches.execution(job.id).state==='completed','workflow consumes its Request result');
  assert.equal(branches.execution(job.id).output,report);
  const [finishedStep]=branches.detail(job.id).steps;
  assert.equal(finishedStep.state,'completed');
  const evidence=f.ok(await f.api('GET',`/api/branch-executions/${job.id}/steps/${finishedStep.id}/evidence`));
  assert.equal(evidence.sealedResult.result.failed,false);
  assert.deepEqual(Buffer.from(evidence.sealedResult.result.output),Buffer.from(report));
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

test('workflow package import preserves implicit and explicit persistent Agent job handling',t=>{
 const f=fixture(t),base=f.deployment.definition;
 const original={...base.steps[0],target:{kind:'persistent_agent',ref:'reviewer'}};
 for(const jobHandling of [undefined,'queue','steer','copy']){
  const step=jobHandling ? {...original,jobHandling} : original;
  const portable=exportBranchPackage({...base,steps:[step],edges:[]});
  const restored=importBranchPackage(JSON.parse(JSON.stringify(portable))).definition;
  assert.deepEqual(restored.steps,[step]);
 }
});

test("job handling validates persistent-Agent scope",t=>{
 const f=fixture(t),base=f.deployment.definition,step={id:"agent",kind:"agent",target:{kind:"persistent_agent",ref:"reviewer"},instructions:"Work"};
 for(const [target,jobHandling] of [[{kind:"persistent_agent",ref:"reviewer"},"wrong"],[{kind:"persistent_agent",ref:"reviewer"},["queue"]],[{kind:"persistent_agent",ref:"reviewer"},{}],[{kind:"persistent_organization",ref:"reviewer"},"queue"]]){
  assert.throws(()=>f.branches.deploy({...f.deployment,idempotencyKey:"bad-validation",definition:{...base,steps:[{...step,target,jobHandling}],edges:[]}}),/Job handling requires a persistent Agent and a valid choice/);
 }
});

function guidanceFixture(t){
 const f=fixture(t),base=f.deployment.definition,step={id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Prioritize this detail',jobHandling:'steer'};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'guidance-deploy',definition:{...base,name:'Guidance',steps:[step],edges:[]}});
 const job=f.branches.accept(branch.id,'guidance-job','Guidance input');for(let i=0;i<4;i++)f.branches.advance();
 const attempt=f.branches.detail(job.id).attempts[0],activation=f.store.sqlite.prepare("SELECT a.* FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id WHERE s.source_kind='branch_guidance' AND s.source_id=?").get(attempt.id);
 assert.ok(activation);assert.equal(attempt.requestId,undefined);return {f,job,attempt,activation};
}
function busyRun(f){
 f.coordination.enqueueMessageActivation({projectId:f.agent.projectId,agentId:f.agent.id,scopeKey:`conversation:${f.agent.conversationId}`,messageId:'busy-original',kind:'ordinary',payload:{text:'Existing task'}});
 const run=f.coordination.leaseNextRun({workerId:'steer'});assert.ok(run);f.coordination.markRunStarted(run.runId,run.fencingToken);
 f.coordination.preparePromptInjection({...run,prompt:'Existing task'});f.coordination.markPromptSubmitted(run);f.coordination.acknowledgePromptInjection(run);return run;
}
test('workflow guidance steers a busy Run and records delivery without inventing a result',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Busy guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Change priority',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'busy-guidance',definition});const job=f.branches.accept(branch.id,'event','detail');for(let i=0;i<4;i++)f.branches.advance();
 const attempt=f.branches.detail(job.id).attempts[0];assert.equal(attempt.requestId,undefined);
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(lease);f.coordination.preparePromptInjection({...lease,prompt:'Change priority: detail'});
 f.branches.advance();assert.equal(f.branches.execution(job.id).state,'waiting');
 f.coordination.markPromptSubmitted(lease);
 f.branches.advance();assert.equal(f.branches.execution(job.id).state,'waiting','submission alone does not confirm delivery');
 f.coordination.acknowledgePromptInjection(lease);for(let i=0;i<3;i++)f.branches.advance();
 const result=f.branches.execution(job.id);assert.equal(result.state,'completed');assert.equal(result.output,undefined);
 assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM branch_checkpoints WHERE execution_id=? AND kind='guidance_delivered'").get(job.id).n,1);
 assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id=?").get(`branch:${attempt.id}`).n,0);
});
test('idle workflow guidance starts an ordinary Run and records only acknowledged delivery',t=>{
 const {f,job,activation}=guidanceFixture(t),lease=f.coordination.leaseNextRun({workerId:'idle'});assert.ok(lease);
 assert.deepEqual(lease.activations.map(a=>a.id),[activation.id]);f.coordination.markRunStarted(lease.runId,lease.fencingToken);
 f.coordination.preparePromptInjection({...lease,prompt:'Guidance input'});f.coordination.markPromptSubmitted(lease);f.coordination.acknowledgePromptInjection(lease);
 for(let i=0;i<3;i++)f.branches.advance();assert.equal(f.branches.execution(job.id).state,'completed');assert.equal(f.branches.execution(job.id).output,undefined);
});
test('uncertain workflow guidance stays held across restart and cancellation',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Uncertain guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Change priority',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'uncertain-guidance',definition});const job=f.branches.accept(branch.id,'event','detail');for(let i=0;i<4;i++)f.branches.advance();
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(lease);f.coordination.preparePromptInjection({...lease,prompt:'Guidance'});f.coordination.markPromptSubmitted(lease);f.coordination.markSteeringOutcomeUnknown(lease);
 f.branches.advance();assert.equal(f.branches.execution(job.id).state,'waiting');assert.match(f.branches.detail(job.id).attempts[0].error,/unconfirmed/);
 f.reopen();f.branches.advance();assert.equal(f.branches.execution(job.id).state,'waiting');f.branches.cancel(job.id);assert.equal(f.branches.execution(job.id).state,'waiting');
 assert.equal(f.store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(lease.injectionId).state,'outcome_unknown');
});
test('workflow cancellation prevents queued or leased guidance from later submission',t=>{
 const {f,job,activation}=guidanceFixture(t);f.branches.cancel(job.id);assert.equal(f.branches.execution(job.id).state,'canceled');
 assert.equal(f.store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(activation.id).state,'cancelled');assert.equal(f.coordination.leaseNextRun({workerId:'late'}),undefined);
});
test('workflow cancellation fences leased guidance at the provider submission boundary',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Cancel guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Change priority',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'cancel-guidance',definition});const job=f.branches.accept(branch.id,'event','detail');for(let i=0;i<4;i++)f.branches.advance();
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(lease);f.coordination.preparePromptInjection({...lease,prompt:'Guidance'});f.branches.cancel(job.id);
 assert.throws(()=>f.coordination.markPromptSubmitted(lease),/no longer authorized/);assert.equal(f.branches.execution(job.id).state,'waiting');
});

test('guidance cannot supply imagined Agent output or state to downstream work',t=>{
 const f=fixture(t),base=f.deployment.definition,step={id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Guide',jobHandling:'steer'};
 const script={id:'next',kind:'script',runtime:'node',source:'console.log("ok")',cwdRef:'workspace',timeoutMs:1000};
 for(const input of [undefined,{kind:'output'}]){
  const definition={...base,steps:[step,script],edges:[{id:'next-edge',from:'agent',to:'next',on:'success',...(input?{input}:{})}]};
  assert.throws(()=>f.branches.deploy({...f.deployment,idempotencyKey:'bad-guidance-edge',definition}),/Guidance has no Agent result/);
 }
 const literal={...base,name:'Literal guidance',steps:[step,script],edges:[{id:'next-edge',from:'agent',to:'next',on:'success',input:{kind:'literal',text:'Independent input'}}]};
 assert.ok(f.branches.deploy({...f.deployment,idempotencyKey:'literal-guidance',definition:literal}));
 assert.throws(()=>f.branches.deploy({...f.deployment,idempotencyKey:'bad-guidance-communication',definition:{...base,steps:[{...step,requireUserCommunication:true}],edges:[]}}),/cannot supply/);
 const state={notes:{initial:[],reducer:'append'}};
 assert.throws(()=>f.branches.deploy({...f.deployment,idempotencyKey:'bad-guidance-writes',
  definition:{...base,state,steps:[{...step,stateWrites:['notes']}],edges:[]}}),/cannot supply a separate Agent result or state update/);
});

test('guidance cancellation after submission marking is fenced at final provider write',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Fenced guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Change priority',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'final-fence-guidance',definition});const job=f.branches.accept(branch.id,'event','detail');for(let i=0;i<4;i++)f.branches.advance();
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(lease);f.coordination.preparePromptInjection({...lease,prompt:'Guidance'});f.coordination.markPromptSubmitted(lease);
 f.branches.cancel(job.id);assert.throws(()=>f.coordination.assertBranchGuidanceSubmission(lease.injectionId,lease.runId),/no longer authorized/);
 assert.equal(f.store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(lease.injectionId).state,'submitted');
 assert.equal(f.branches.execution(job.id).state,'waiting');
});


test('real server delivers workflow guidance to a busy Agent without a Request result', {timeout:30000}, async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Workflow guidance'),agent=await f.createIdleAgent(chat,'Specialist'),session=await f.hold(agent.id);
  const coordination=new CoordinationV3Store(store.sqlite),branches=new BranchStore(store.sqlite,coordination);
  const definition={schema:'ponderosa.branch.v1',name:'Guidance',trigger:{kind:'manual'},entry:'agent',controls:[],steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'expert'},instructions:'Prioritize this document',jobHandling:'steer'}],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const branch=branches.deploy({chatId:chat.id,idempotencyKey:'guidance-test',definition,bindings:{agents:{expert:agent.id},directories:{}}});
  const job=branches.accept(branch.id,'job','Document A');for(let i=0;i<4;i++)branches.advance();
  const attempt=branches.detail(job.id).attempts[0];assert.equal(attempt.requestId,undefined);
  const sent=await until(()=>f.steers.find(item=>item.agentId===agent.id&&JSON.stringify(item.input).includes('Prioritize this document')),'actual provider guidance');
  assert.ok(JSON.stringify(sent.input).includes('Document A'));
  await until(()=>{branches.advance();return branches.execution(job.id).state==='completed'},'acknowledged workflow guidance');
  assert.equal(branches.execution(job.id).output,undefined);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id=?").get(`branch:${attempt.id}`).n,0);
  assert.equal(f.sessions.get(agent.id),session,'the existing Agent Run remains active');
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});


test('workflow guidance is not coalesced with another busy-Agent steer',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Isolated guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Guide one job',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'isolated-guidance',definition});const job=f.branches.accept(branch.id,'event','detail');for(let i=0;i<4;i++)f.branches.advance();
 const attempt=f.branches.detail(job.id).attempts[0],guidance=f.store.sqlite.prepare("SELECT activation_id FROM activation_sources WHERE source_kind='branch_guidance' AND source_id=?").get(attempt.id).activation_id;
 const other=f.coordination.enqueueMessageActivation({projectId:f.agent.projectId,agentId:f.agent.id,scopeKey:`conversation:${f.agent.conversationId}`,messageId:'separate-peer-steer',kind:'ordinary',dispatchPolicy:'steer_or_run',payload:{text:'A separate instruction'}});
 const first=f.coordination.leaseNextSteering({workerId:'steer'});assert.equal(first.activations.length,1);
 const id=first.activations[0].id;assert.ok([other,guidance].includes(id));f.coordination.preparePromptInjection({...first,prompt:'Separate input'});f.coordination.markPromptSubmitted(first);f.coordination.acknowledgePromptInjection(first);
 const next=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(next);assert.equal(next.activations.length,1);assert.notEqual(next.activations[0].id,id);assert.ok([other,guidance].includes(next.activations[0].id));
});


test('guidance checkpoint records incomplete authority and cannot claim executable continuation',t=>{
 const {f,job,attempt}=guidanceFixture(t);
 const selected=selectBranchUnit(f.store.sqlite,job.id);
 const host=f.store.sqlite.transaction(()=>captureBranchHostCut(f.store.sqlite,job.id,selected))();
 assert.ok(host);assert.equal(host.coverage.complete,false);
 assert.deepEqual(host.coverage.missingReferences.filter(m=>m.kind==='branch_guidance'),[{kind:'branch_guidance',id:attempt.id}]);
 const version=f.branches.version(f.branches.execution(job.id).branchId,f.branches.execution(job.id).versionId);
 assert.equal(scriptDefinitionSupported(version.definition),false);
});

for(const outcome of ['unsupported','unknown'])test(`real server keeps ${outcome} guidance visible without replaying an uncertain steer`,{timeout:30000},async t=>{
 let store,calls=0;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Workflow guidance recovery'),agent=await f.createIdleAgent(chat,'Specialist'),session=await f.hold(agent.id);
  const coordination=new CoordinationV3Store(store.sqlite),branches=new BranchStore(store.sqlite,coordination);
  const definition={schema:'ponderosa.branch.v1',name:'Guidance',trigger:{kind:'manual'},entry:'agent',controls:[],steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'expert'},instructions:'Handle the unusual case',jobHandling:'steer'}],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
  const branch=branches.deploy({chatId:chat.id,idempotencyKey:'guidance-recovery',definition,bindings:{agents:{expert:agent.id},directories:{}}});
  const job=branches.accept(branch.id,'job','Specific guidance');for(let i=0;i<4;i++)branches.advance();
  const attempt=branches.detail(job.id).attempts[0],activation=store.sqlite.prepare("SELECT activation_id FROM activation_sources WHERE source_kind='branch_guidance' AND source_id=?").get(attempt.id).activation_id;
  if(outcome==='unknown'){
   await until(()=>store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(activation).state==='outcome_unknown','unknown guidance delivery');
   branches.advance();assert.equal(branches.execution(job.id).state,'waiting');assert.match(branches.detail(job.id).attempts[0].error,/unconfirmed/);
   assert.equal(calls,1);assert.equal(store.sqlite.prepare("SELECT count(*) n FROM scheduler_prompt_injections i,json_each(i.activation_ids_json) m WHERE m.value=? AND i.state='outcome_unknown'").get(activation).n,1);
   const actions=f.ok(await f.api('GET',`/api/branch-executions/${job.id}/actions`)),review=actions.items.find(item=>item.kind==='guidance_review');assert.ok(review);
   const decision={commandKey:'http-guidance-review',expectedRevision:actions.revision,action:'resolve_guidance',attemptId:review.attemptId,injectionId:review.injectionId,externalEffectsReconciled:true,updateApplied:true,reason:'Reviewed the original provider work and effects'};
   const saved=f.ok(await f.api('POST',`/api/branch-executions/${job.id}/intervene`,decision));
   assert.deepEqual(f.ok(await f.api('POST',`/api/branch-executions/${job.id}/intervene`,decision)),saved);
   assert.equal(branches.execution(job.id).state,'completed');assert.equal(branches.execution(job.id).output,undefined);
   assert.equal(store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(review.injectionId).state,'outcome_unknown');
  }else{
   await until(()=>store.sqlite.prepare("SELECT steering_wait_reason FROM agent_activations WHERE id=?").get(activation)?.steering_wait_reason==='provider_unsupported','unsupported guidance refusal');
   assert.equal(branches.execution(job.id).state,'waiting');assert.equal(calls,1);
   const reply=await f.tool(session,'ponderosa_message',{text:'Original task complete.'});assert.equal(reply.status,200);
   f.plans.set(agent.id,[{hold:true}]);session.finish();
   await until(()=>f.turns.some(turn=>turn.agentId===agent.id&&JSON.stringify(turn.input).includes('Handle the unusual case')),'queued guidance Run');
   await until(()=>{branches.advance();return branches.execution(job.id).state==='completed'},'guidance delivery receipt');
   assert.equal(branches.execution(job.id).output,undefined);assert.equal(calls,1);
  }
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),steeringResponse:async()=>{calls++;if(outcome==='unknown')throw new Error('Controlled lost acknowledgement');return {status:'unsupported'};}});
});


for(const applied of [true,false])test(`review of uncertain guidance preserves evidence and ${applied?'records delivery':'does not resend'}`,t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Reviewed guidance',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Original guidance',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'review-guidance',definition});const job=f.branches.accept(branch.id,'event','original input');for(let i=0;i<4;i++)f.branches.advance();
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});assert.ok(lease);f.coordination.preparePromptInjection({...lease,prompt:'Original guidance'});f.coordination.markPromptSubmitted(lease);f.coordination.markSteeringOutcomeUnknown(lease);f.branches.advance();
 f.reopen();f.branches.advance();
 const actions=f.branches.currentActions(job.id),review=actions.items.find(item=>item.kind==='guidance_review');assert.ok(review);assert.equal(review.injectionId,lease.injectionId);
 const before=f.store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(lease.activations[0].id).payload_json;
 const command={commandKey:'guidance-review',expectedRevision:actions.revision,action:'resolve_guidance',attemptId:review.attemptId,injectionId:review.injectionId,externalEffectsReconciled:true,updateApplied:applied,reason:'Reviewed original provider work and effects'};
 assert.throws(()=>f.branches.intervene(job.id,{...command,injectionId:'other'}),/exact review/);
 assert.throws(()=>f.branches.intervene(job.id,{...command,externalEffectsReconciled:false}),/Review the guidance/);
 const result=f.branches.intervene(job.id,command);assert.deepEqual(f.branches.intervene(job.id,command),result);
 assert.equal(f.store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(lease.injectionId).state,'outcome_unknown');
 assert.equal(f.store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(lease.activations[0].id).payload_json,before);
 assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM activation_sources WHERE source_kind='branch_guidance' AND source_id=?").get(review.attemptId).n,1);
 if(applied){assert.equal(f.branches.execution(job.id).state,'completed');assert.equal(f.branches.execution(job.id).output,undefined);assert.equal(f.branches.currentActions(job.id).items.some(item=>item.kind==='guidance_review'),false);}
 else {assert.equal(f.branches.execution(job.id).state,'waiting');assert.equal(f.branches.currentActions(job.id).items.some(item=>item.kind==='guidance_review'),true);assert.equal(f.store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(lease.activations[0].id).state,'outcome_unknown');}
});

test('review of uncertain guidance can settle a pending workflow cancellation without replay',t=>{
 const f=fixture(t);busyRun(f);
 const base=f.deployment.definition,definition={...base,name:'Cancelled guidance review',steps:[{id:'agent',kind:'agent',target:{kind:'persistent_agent',ref:'reviewer'},instructions:'Original guidance',jobHandling:'steer'}],edges:[]};
 const branch=f.branches.deploy({...f.deployment,idempotencyKey:'cancelled-review-guidance',definition});const job=f.branches.accept(branch.id,'event','original input');for(let i=0;i<4;i++)f.branches.advance();
 const lease=f.coordination.leaseNextSteering({workerId:'steer'});f.coordination.preparePromptInjection({...lease,prompt:'Original guidance'});f.coordination.markPromptSubmitted(lease);f.coordination.markSteeringOutcomeUnknown(lease);f.branches.cancel(job.id);
 const actions=f.branches.currentActions(job.id),review=actions.items.find(item=>item.kind==='guidance_review');assert.ok(review);
 f.branches.intervene(job.id,{commandKey:'review-cancel',expectedRevision:actions.revision,action:'resolve_guidance',attemptId:review.attemptId,injectionId:review.injectionId,externalEffectsReconciled:true,updateApplied:true,reason:'Reviewed original effects'});
 assert.equal(f.branches.execution(job.id).state,'canceled');assert.equal(f.store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(lease.injectionId).state,'outcome_unknown');
});

test('terminal Agent result is sealed once during drain and its Script successor waits through restart', async t => {
 const f=fixture(t),execution=f.branches.accept(f.branch.id,'drained-agent-result','input');
 f.branches.advance();
 await f.branches.unitSaver.drain();
 complete(f,execution.id,'sealed while drained');
 const {BranchScriptService}=await import('../../apps/server/dist/branch-script-service.js');
 let service=new BranchScriptService(f.branches,f.store,'drained');
 for(let i=0;i<3;i++)await service.tick(false);
 await f.branches.unitSaver.drain();
 const sealed=f.branches.detail(execution.id).sealedResults;
 assert.equal(sealed.length,1);
 assert.equal(sealed[0].result.output,'sealed while drained');
 assert.deepEqual(f.branches.detail(execution.id).steps.map(step=>step.state),['completed']);
 await service.stop();
 f.reopen();
 service=new BranchScriptService(f.branches,f.store,'drained');
 for(let i=0;i<3;i++)await service.tick(false);
 assert.deepEqual(f.branches.detail(execution.id).sealedResults,sealed);
 assert.equal(f.branches.detail(execution.id).steps.length,1);
 try {
  await until(async()=>{await service.tick(true);return f.branches.execution(execution.id).state==='completed'},'Script successor after resume');
 } finally {await service.stop()}
 assert.equal(f.branches.execution(execution.id).output,'done\n');
 assert.equal(f.branches.detail(execution.id).steps.filter(step=>step.stepId==='script').length,1);
 assert.equal(f.branches.detail(execution.id).attempts.filter(attempt=>attempt.stepExecutionId!==sealed[0].stepExecutionId).length,1);
});

test('a terminal failure is recorded during drain before any retry is scheduled',async t=>{
 const f=fixture(t);
 const branch=f.branches.deploy({...f.deployment,branchId:f.branch.id,expectedVersionId:f.branch.versionId,idempotencyKey:'retry-version',
  definition:{...f.deployment.definition,policy:{maxConcurrentExecutions:2,failure:{action:'retry',delayMs:1000,maxAttempts:2}}}});
 const execution=f.branches.accept(branch.id,'deferred-failure','input');
 f.branches.advance();await f.branches.unitSaver.drain();
 const requestId=f.branches.detail(execution.id).attempts[0].requestId;
 f.coordination.updateRequest({requestId,updateId:'failed-during-drain',kind:'failed',actor:{kind:'agent',id:f.agent.id},payload:{text:'Controlled failure'}});
 f.branches.advance(undefined,false);
 f.branches.advance(undefined,false);
 await f.branches.unitSaver.drain();
 assert.deepEqual(f.branches.detail(execution.id).attempts.map(a=>a.state),['failed']);
 f.reopen();
 f.branches.advance(undefined,false);
 assert.deepEqual(f.branches.detail(execution.id).attempts.map(a=>a.state),['failed']);
 f.branches.advance();
 f.branches.advance();
 assert.deepEqual(f.branches.detail(execution.id).attempts.map(a=>a.state),['failed','prepared']);
 await f.branches.unitSaver.drain();
});
