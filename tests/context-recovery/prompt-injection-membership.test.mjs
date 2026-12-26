import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {AgentStore,CapabilityPolicyStore} from '../../packages/agents/dist/index.js';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {backfillPromptInjectionMembership} from '../../packages/agents/dist/prompt-injection-membership.js';
import {transitionUnsubmittedActivationSql} from '../../packages/agents/dist/coordination-v3-transition-unsubmitted.js';
import {ContextTransitionWake} from '../../apps/server/dist/context-transition-wake.js';
import {removePromptInjectionMembershipSql, restorePreAttentionSchema} from '../shared/pre-0060-state.mjs';

const now = new Date().toISOString();
const chat = 'conversation:chat';
function activation(db,id,state='retry_pending',agent='worker') {
  db.prepare(`INSERT INTO agent_activations
    (id,project_id,agent_id,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,
     available_at,created_at,updated_at,scope_key,steering_wait_reason)
     VALUES(?,'project',?,'ordinary_message',0,'next_run','ordinary',?,?,'{}',?,?,?,?,'provider_unsupported')`)
    .run(id,agent,state,id,now,now,now,chat);
}
function run(db,id,fence,scope=chat,status='completed') {
  db.prepare(`INSERT INTO scheduler_runs(id,project_id,agent_id,status,lease_owner,lease_expires_at,
    fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,terminal_at,scope_key)
    VALUES(?,'project','worker',?,'inert',?,?,?, ?,?,?,?,?)`)
    .run(id,status,now,fence,status==='failed'?'not_injected':'injected',now,now,now,now,scope);
}
function steer(db,id,runId,seq,member,state='cancelled') {
  db.prepare(`INSERT INTO scheduler_prompt_injections
    (id,run_id,kind,sequence,state,prompt_hash,activation_ids_json,created_at,updated_at,submitted_at,terminal_at)
    VALUES(?,?,'steer',?,?,'inert',?,?,?,?,?)`).run(id,runId,seq,state,JSON.stringify([member]),now,now,now,now);
}

test('bounded membership backfill preserves legacy proof during restart and tracks later writes', t => {
  const dir=mkdtempSync(join(tmpdir(),'injection-membership-'));
  let store=new AgentStore(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  let db=store.sqlite;
  restorePreAttentionSchema(db);
  db.exec(removePromptInjectionMembershipSql);
  for (const id of ['unsubmitted','pending','detached','attached','acknowledged','unknown','other-chat','mixed','only-new']) {
    activation(db,id,id==='pending'?'pending':'retry_pending');
  }
  run(db,'previous',1);
  run(db,'cross-scope',2,'conversation:other');
  run(db,'never-started',3,chat,'failed');
  const attach=db.prepare('INSERT INTO scheduler_run_activations(run_id,activation_id,attached_at) VALUES (?,?,?)');
  attach.run('never-started','unsubmitted',now);
  attach.run('previous','attached',now);
  steer(db,'detached-packet','previous',1,'detached');
  steer(db,'attached-packet','previous',2,'attached');
  steer(db,'ack','previous',3,'acknowledged','acknowledged');
  steer(db,'unknown','previous',4,'unknown','outcome_unknown');
  steer(db,'wrong-scope','cross-scope',1,'other-chat');
  steer(db,'mixed-refusal','previous',5,'mixed');
  steer(db,'mixed-unknown','previous',6,'mixed','outcome_unknown');
  // A cancelled packet with a submission marker needs exact refusal evidence.
  const refuse = (member, packet) => db.prepare(`INSERT INTO activation_sources(activation_id,source_kind,source_id)
    VALUES (?,'steering_definitively_refused',?)`).run(member,packet);
  refuse('detached','detached-packet');
  refuse('attached','attached-packet');
  refuse('mixed','mixed-refusal');
  for(let seq=10;seq<150;seq++) steer(db,`historical-${seq}`,'previous',seq,'unrelated');

  assert.equal(db.prepare("SELECT name FROM _schema_version ORDER BY name DESC LIMIT 1").pluck().get(),
    '0059_assistant_gmail_subscriptions.sql');
  store.close();
  store=new AgentStore(dir);
  db=store.sqlite;
  assert.equal(db.prepare('SELECT count(*) FROM prompt_injection_members').pluck().get(),0);
  const eligibility=()=>db.prepare(`SELECT id FROM agent_activations a WHERE ${transitionUnsubmittedActivationSql('a')} ORDER BY id`).pluck().all();
  const expected=['attached','detached','pending','unsubmitted'];
  assert.deepEqual(eligibility(),expected);
  assert.equal(backfillPromptInjectionMembership(db),128);
  assert.equal(db.prepare('SELECT complete FROM prompt_injection_backfill').pluck().get(),0);
  assert.deepEqual(eligibility(),expected);

  store.close();
  store=new AgentStore(dir);
  db=store.sqlite;
  steer(db,'post-upgrade','previous',200,'only-new');
  refuse('only-new','post-upgrade');
  assert.deepEqual(eligibility(),['attached','detached','only-new','pending','unsubmitted']);
  assert.ok(backfillPromptInjectionMembership(db)>0);
  assert.equal(db.prepare('SELECT complete FROM prompt_injection_backfill').pluck().get(),1);
  assert.deepEqual(eligibility(),['attached','detached','only-new','pending','unsubmitted']);
  db.prepare("UPDATE scheduler_prompt_injections SET state='outcome_unknown' WHERE id='post-upgrade'").run();
  db.prepare("UPDATE scheduler_prompt_injections SET activation_ids_json='[\"only-new\"]' WHERE id='detached-packet'").run();
  assert.deepEqual(eligibility(),['attached','pending','unsubmitted'],'late contradictory evidence uses the same proof');
  db.prepare("DELETE FROM scheduler_prompt_injections WHERE id='post-upgrade'").run();
  assert.deepEqual(eligibility(),['attached','pending','unsubmitted'],'the previous member’s refusal cannot cover new membership');
  refuse('only-new','detached-packet');
  assert.deepEqual(eligibility(),['attached','only-new','pending','unsubmitted']);
});

test('transition wake coalesces relevant writes, ignores unrelated activity and bounds periodic work',t=>{
  const dir=mkdtempSync(join(tmpdir(),'transition-wake-')), store=new AgentStore(dir), db=store.sqlite;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  activation(db,'first');
  activation(db,'second','retry_pending','other');
  run(db,'source',1);
  const wake=new ContextTransitionWake(db);
  const held=[{id:'first',project_id:'project',agent_id:'worker',chat_id:'chat',branch_id:null},
    {id:'second',project_id:'project',agent_id:'other',chat_id:'chat',branch_id:null}];
  assert.deepEqual(wake.take({},0).select(held),held);
  db.prepare("INSERT INTO collection_generations(name,generation) VALUES('unrelated-test',1)").run();
  assert.equal(wake.take({},1),undefined);
  db.transaction(()=>{
    db.prepare("UPDATE scheduler_runs SET status='failed' WHERE id='source'").run();
    db.prepare("UPDATE agent_activations SET payload_json='{\"edited\":true}' WHERE id='first'").run();
  })();
  assert.deepEqual(wake.take({},2).select(held),[held[0]]);
  assert.equal(wake.take({},3),undefined);
  const many=Array.from({length:20},(_,i)=>({...held[0],id:String(i)}));
  assert.deepEqual(wake.take({},2_000).select(many),many.slice(8,16));
  assert.deepEqual(wake.take({globalInstructions:'changed'},2_001).select(many),many);
});

test('pending transition wakes are idempotent across policy upserts and rollback',t=>{
  const dir=mkdtempSync(join(tmpdir(),'policy-transition-wake-')), store=new AgentStore(dir), db=store.sqlite;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  activation(db,'first');
  run(db,'source',1);
  steer(db,'packet','source',1,'first');
  const wake=new ContextTransitionWake(db), policies=new CapabilityPolicyStore(db);
  const held=[
    {id:'first',project_id:'project',agent_id:'worker',chat_id:'chat',branch_id:null},
    {id:'other',project_id:'elsewhere',agent_id:'other',chat_id:'other',branch_id:null},
  ];
  wake.take({},0);
  const put=(expectedRevision,restricted)=>policies.put({
    scopeKind:'agent',scopeId:'worker',expectedRevision,
    restrictedCapabilityIds:restricted?[CAPABILITY_IDS.memoryRead]:[],
  });
  assert.equal(put(0,true).revision,1);
  assert.equal(put(1,false).revision,2);
  assert.equal(put(2,true).revision,3);
  const dirty=db.prepare('SELECT scope,id FROM transition_dirty ORDER BY scope,id');
  assert.deepEqual(dirty.all(),[{scope:'policy',id:'worker'}]);
  assert.deepEqual(wake.take({},1).select(held),[held[0]]);
  assert.deepEqual(policies.get('agent','worker').restrictedCapabilityIds,[CAPABILITY_IDS.memoryRead]);
  assert.equal(wake.take({},2),undefined);

  const rollback=Error('controlled transaction rollback');
  assert.throws(db.transaction(()=>{
    put(3,false);
    throw rollback;
  }),error=>error===rollback);
  assert.equal(policies.get('agent','worker').revision,3);
  assert.equal(policies.history('agent','worker').changes.length,3);
  assert.deepEqual(dirty.all(),[]);
  assert.equal(wake.take({},3),undefined);

  db.transaction(()=>{
    db.exec("UPDATE OR REPLACE agent_activations SET steering_wait_reason='provider_unsupported' WHERE id='first'");
    db.exec("UPDATE OR REPLACE agent_activations SET payload_json='{}' WHERE id='first'");
    db.exec("UPDATE OR REPLACE scheduler_runs SET status='completed' WHERE id='source'");
    db.exec("UPDATE OR REPLACE scheduler_prompt_injections SET state='cancelled' WHERE id='packet'");
    db.exec("UPDATE OR REPLACE scheduler_prompt_injections SET acknowledged_at=NULL WHERE id='packet'");
  })();
  assert.deepEqual(dirty.all(),[{scope:'activation',id:'first'},{scope:'agent',id:'worker'}]);
  assert.deepEqual(wake.take({},4).select(held),[held[0]]);
  assert.equal(wake.take({},5),undefined);
});
