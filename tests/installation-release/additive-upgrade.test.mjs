import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import test from 'node:test';
import {mkdtempSync,mkdirSync,readFileSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {AgentStore,BranchStore,CoordinationV3Store} from '@ponderosa/agents';
import {initializePredecessorSchema} from '../../packages/agents/dist/db.js';
const require=createRequire(new URL('../../packages/agents/package.json',import.meta.url));
const Database=require('better-sqlite3');
const versions=['0027_schedule_work_lookup.sql','0028_capability_policy_history.sql','0029_assistant_workspace.sql','0030_agent_run_pauses.sql','0031_branch_initial_checkpoints.sql','0032_branch_unit_snapshots.sql','0033_branch_checkpoint_invocations.sql','0042_destination_retained_sources.sql','0043_package_export_cache.sql','0044_memory_scope_provisioning.sql','0045_agent_import_submission_intents.sql','0046_retained_coordination_cut_sources.sql','0047_memory_exposure_receipts.sql','0050_coordination_retry_and_deadlines.sql','0059_assistant_gmail_subscriptions.sql','0061_assistant_intake_inputs.sql','0062_assistant_branch_drafts.sql','0064_chat_deletion_batch_receipt_ownership.sql','0065_project_coordination_attention.sql','0066_coordination_attention_generations.sql','0067_coordination_attention_scope.sql','0068_coordination_attention_changes.sql','0069_assistant_memory_retirements.sql','0070_moderator_followups.sql'];
const quote=name=>'"'+name.replaceAll('"','""')+'"';

const cases=[{version:'0024_asset_browser_metadata.sql',shape:'v0.1.1'},...versions.map(version=>({version,shape:'current-prefix'})),
 ...['ui096','ui096-foreign','ui096-partial'].map(shape=>({version:'0027_schedule_work_lookup.sql',shape}))];
for(const {version,shape} of cases)test(`populated exact additive predecessor ${version} ${shape} admission preserves Agent data`,async t=>{
 const root=mkdtempSync(path.join(tmpdir(),'additive-upgrade-')),data=path.join(root,'data'),work=path.join(root,'work');mkdirSync(work);
 let passed=false;t.after(()=>{if(passed)rmSync(root,{recursive:true,force:true});else t.diagnostic(`Retained: ${root}`);});
 let store=new AgentStore(data);const project=store.createProject({label:'Preserved',hostPath:work,defaultEngine:'codex'}),chat=store.createConversation(project.id,{title:'Preserved Chat'}),agent=store.createAgent(project.id,{title:'Preserved Agent',role:'Keep role',speed:'standard',engine:'codex',conversationId:chat.id});
 store.setImportedHistory(agent.id,'Preserved source',[{role:'user',text:'Exact history 😀'}]);
 const eventId=randomUUID();
 store.appendCommunicationEvent({schemaVersion:2,eventId,projectId:project.id,conversationId:chat.id,sender:{kind:'user',userId:'local'},intent:'broadcast',audience:{kind:'organization',organizationId:project.id},text:'Evergreen audit proof',createdAt:'2026-10-24T00:00:00.000Z'});
 const gmailLease = { agent_id: agent.id, grant_id: 'fixture-grant', binding: 'fixture-mailbox',
   start_cursor: '100', expires_at: 1900000000000, notified_through: '150' };
 if (version.startsWith('0059_')) store.sqlite.prepare(`INSERT INTO assistant_gmail_subscriptions
   (agent_id, grant_id, binding, start_cursor, expires_at, notified_through)
   VALUES (@agent_id, @grant_id, @binding, @start_cursor, @expires_at, @notified_through)`).run(gmailLease);
 const branches=version.startsWith('0061_')?new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite)):undefined;
 const enabled=branches?.create('Existing workflow','fixture-enabled');
 const disabled=branches?.create('Paused workflow','fixture-disabled');
 if(disabled)branches.setEnabled(disabled.id,false);
 const moderatorId=version.startsWith('0070_')?randomUUID():undefined;
 if(moderatorId)store.sqlite.prepare(`INSERT INTO moderator_followups
  (id,project_id,conversation_id,assignment_id,moderator_id,respondent_id,challenges_json,state)
  VALUES (?,?,?,?,?,?,?,'reported')`).run(moderatorId,project.id,chat.id,eventId,agent.id,agent.id,'["historic-challenge"]');
 const migration=Number(version.slice(0,4));
 const priorRequestId=migration>=65?randomUUID():undefined;
 if(priorRequestId){
  const coordination=new CoordinationV3Store(store.sqlite);
  coordination.coordinate({projectId:project.id,conversationId:chat.id,actorScope:'user:local-operator',
   idempotencyKey:randomUUID(),requests:[{requestId:priorRequestId,recipientAgentId:agent.id,
    lifetime:{kind:'indefinite'},payload:{text:'Preserve attention history'}}]});
  if(migration>=66)coordination.updateRequest({requestId:priorRequestId,updateId:randomUUID(),
   kind:'failed',actor:{kind:'agent',id:agent.id},payload:{text:'Preserve existing failed work'}});
 }
 store.close();
 const filename=path.join(data,'ponderosa.db'),marker=readFileSync(path.join(data,'.ponderosa-layout-version'),'utf8'),source=new Database(filename),older=new Database(':memory:');
 try{
  initializePredecessorSchema(older,version);
  // The published 0024 and ui096 0027 schemas predate native_task_stops.
  if(shape==='v0.1.1'||shape.startsWith('ui096'))older.exec('DROP TABLE native_task_stops');
  if(shape==='ui096-partial')older.exec('DROP TABLE coordination_requests');
  older.exec(source.prepare("SELECT sql FROM sqlite_master WHERE name='_state_generation'").get().sql);
  older.pragma('foreign_keys=OFF');
  // The predecessor initializer seeds this bookkeeping row. Replace that
  // fixture-only default with the source's actual generation data.
  older.prepare('DELETE FROM collection_generations').run();
  if(['0061_','0062_','0064_','0065_','0066_','0067_','0068_','0069_','0070_'].some(prefix=>version.startsWith(prefix)))older.prepare('DELETE FROM prompt_injection_backfill').run();
  const tableTypes=new Map(older.pragma('table_list').filter(row=>row.schema==='main').map(row=>[row.name,row.type]));
  older.transaction(()=>{
   const tables=older.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='_schema_version'").all();
   const bookkeeping=new Set(['collection_generations','coordination_attention_changes']);
   tables.sort((a,b)=>Number(bookkeeping.has(a.name))-Number(bookkeeping.has(b.name)));
   for(const {name} of tables){
    const type=tableTypes.get(name);if(type==='shadow')continue;
    // Earlier inserts fire bookkeeping triggers. Replace their fixture-generated rows.
    if(bookkeeping.has(name))older.prepare(`DELETE FROM ${quote(name)}`).run();
    const predecessorColumns=new Set(older.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden=0').all(name).map(column=>column.name));
    const rows=source.prepare(`SELECT ${type==='virtual'||name==='compaction_history_messages'?'rowid AS __fixture_rowid,':''}* FROM ${quote(name)}`).all();
    for(const row of rows){
     const keys=Object.keys(row).filter(key=>key==='__fixture_rowid'||predecessorColumns.has(key)),columns=keys.map(k=>k==='__fixture_rowid'?'rowid':k);
     try{older.prepare(`INSERT INTO ${quote(name)}(${columns.map(quote).join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));}
     catch(error){throw new Error(`Cannot copy predecessor fixture table ${name}: ${error.message}`,{cause:error});}
    }
   }
  })();
  assert.equal(older.prepare("SELECT communication_event_id FROM compaction_history_fts WHERE compaction_history_fts MATCH 'evergreen'").get().communication_event_id,eventId,'The nonempty source index was copied through its virtual table');
  if(shape==='ui096-foreign')older.exec('CREATE TABLE foreign_authority (id TEXT PRIMARY KEY)');
  await older.backup(path.join(root,'predecessor.db'));
 }finally{older.close();source.close();}
 renameSync(path.join(root,'predecessor.db'),filename);
 if(shape==='ui096-foreign'||shape==='ui096-partial'){
  const hash=()=>createHash('sha256').update(readFileSync(filename)).digest('hex'),before=hash();
  assert.throws(()=>new AgentStore(data),/unsupported or incomplete current state/);
  assert.equal(hash(),before,'refused predecessor bytes remain unchanged');
  passed=true;return;
 }
 store=new AgentStore(data);
 try{
  assert.equal(store.getAgent(agent.id).role,'Keep role');assert.equal(store.getAgent(agent.id).speed,'standard');assert.equal(store.getProject(project.id).label,'Preserved');
  assert.equal(store.getImportedHistory(agent.id).messages[0].text,'Exact history 😀');
  const found=store.sqlite.prepare("SELECT communication_event_id,text FROM compaction_history_fts WHERE compaction_history_fts MATCH 'evergreen'").get();
  assert.deepEqual(found,{communication_event_id:eventId,text:'Evergreen audit proof'});
  assert.ok(store.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_context_recovery_requests'").get());
  assert.ok(store.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_exposure_runs'").get());
  if(moderatorId)assert.deepEqual(store.sqlite.prepare(
  "SELECT state,challenges_json,challenge_resolutions_json FROM moderator_followups WHERE id=?",
 ).get(moderatorId),{state:'reported',challenges_json:'["historic-challenge"]',challenge_resolutions_json:'{}'});
 if(version.startsWith("0069_"))assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM moderator_followups").get().n,0);
  assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM memory_exposure_runs").get().n,0);
  assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM chat_archives").get().n,0);
  if (version.startsWith('0059_')) assert.deepEqual(store.sqlite.prepare(
   'SELECT * FROM assistant_gmail_subscriptions WHERE agent_id=? AND grant_id=?',
  ).get(agent.id, gmailLease.grant_id), gmailLease);
  if(version.startsWith('0062_')){
   const columns=store.sqlite.pragma('table_info(chat_deletion_batch_members)').map(row=>row.name);
   assert.ok(columns.includes('receipt_ownership_token'));
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM chat_deletion_batches').get().n,0);
  }
  if(version.startsWith('0064_')) assert.equal(store.sqlite.prepare(
   "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('coordination_requests_attention_scope','coordination_joins_attention_scope')",
  ).get().n,2);
  if(migration>=66){
   const coordination=new CoordinationV3Store(store.sqlite);
   assert.equal(coordination.getRequest(priorRequestId).state,'failed');
   assert.equal(coordination.coordinationAttentionChanges(project.id,0,200)
    .some(change=>change.kind==='request'&&change.targetId===priorRequestId),migration>=68,
    'only a predecessor with the queue retains a Request marker');
   assert.equal([...coordination.coordinationAttentionCandidatePages(project.id,200)].flat()[0].recordId,priorRequestId);
  } else if(priorRequestId){
   const coordination=new CoordinationV3Store(store.sqlite);
   assert.equal(coordination.getRequest(priorRequestId).state,'open');
   coordination.updateRequest({requestId:priorRequestId,updateId:randomUUID(),kind:'failed',
    actor:{kind:'agent',id:agent.id},payload:{text:'Preserved failure'}});
   assert.ok(coordination.coordinationAttentionChanges(project.id,0,200).some(change=>change.kind==='request'&&change.targetId===priorRequestId));
   assert.equal([...coordination.coordinationAttentionCandidatePages(project.id,200)].flat()[0].recordId,priorRequestId);
  }
  if(enabled&&disabled){
   const current=new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
   assert.deepEqual(current.getBranch(enabled.id),enabled);
   assert.equal(current.getBranch(disabled.id).enabled,false);
   assert.equal(current.assistantDraft(enabled.id),undefined);
   assert.equal(current.assistantDraft(disabled.id),undefined);
  }
  assert.equal(readFileSync(path.join(data,'.ponderosa-layout-version'),'utf8'),marker);
 }finally{store.close();}
 passed=true;
});
