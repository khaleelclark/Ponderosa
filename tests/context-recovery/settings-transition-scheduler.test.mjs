import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {AgentStore,CoordinationV3Store} from '../../packages/agents/dist/index.js';
import {independentProviderSwitchInput,reconcileSettingsTransitionReservations} from '../../apps/server/dist/context-transition-admission.js';

test('provider-switch reconciliation preserves exact input eligibility and settles cancelled notices',t=>{
 const path=mkdtempSync(join(tmpdir(),'settings-transition-scheduler-'));
 const store=new AgentStore(path),db=store.sqlite,coordination=new CoordinationV3Store(db);
 t.after(()=>{store.close();rmSync(path,{recursive:true,force:true});});
 const agent={id:'agent',projectId:'project',conversationId:'chat',activeEngine:'codex'};
 const now=new Date().toISOString();
 db.prepare(`INSERT INTO runtime_communications
  (id,project_id,sender_json,intent,audience_json,payload_json,payload_hash,actionable,created_at)
  VALUES('input','project','{"kind":"user","userId":"local-operator"}','user_dm','{}','{}','hash',1,?)`).run(now);
 const insert=db.prepare(`INSERT INTO agent_activations
  (id,project_id,agent_id,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at,scope_key)
  VALUES(?,'project','agent','human_message',100,'next_run','human',?,?,'{}',?,?,?,'conversation:chat')`);
 const source=db.prepare(`INSERT INTO activation_sources VALUES(?,'communication','input')`);
 for(const [id,state] of [['attached','attached'],['pending','pending'],['cancelled','cancelled']]){
  insert.run(id,state,id,now,now,now);
  source.run(id);
 }
 assert.equal(independentProviderSwitchInput(store,agent,'attached'),true);
 assert.equal(independentProviderSwitchInput(store,agent,'pending'),true);
 assert.equal(independentProviderSwitchInput(store,agent,'cancelled'),false);
 assert.equal(independentProviderSwitchInput(store,agent,'missing'),false);
 assert.equal(independentProviderSwitchInput(store,agent),true);
 db.prepare(`INSERT INTO activation_sources VALUES('pending','reviewed_steering','inherited')`).run();
 assert.equal(independentProviderSwitchInput(store,agent,'pending'),false);
 assert.equal(independentProviderSwitchInput(store,agent),false,'no-ID lookup does not admit attached work');

 db.prepare(`INSERT INTO activation_sources VALUES('cancelled','settings_transition_reservation_wait','saved-hold')`).run();
 const key='settings-transition:cancelled',resolved=[];
 const notice={dedupeKey:key,status:'open',projectId:agent.projectId,agentId:agent.id,workContext:{activationIds:['cancelled']}};
 let fingerprints=0;
 db.prepare(`INSERT INTO context_rollovers
  (id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,detected_occupancy,threshold,
   low_water_mark,compaction_cutoff_ordinal,recent_tail_event_ids_json,recent_tail_hashes_json,
   source_run_id,source_activation_ids_json,scope_key,last_error,created_at,updated_at,terminal_at)
  VALUES('unrelated','project','agent','failed','old','old',0,1,0,0,'[]','[]','run','[]','conversation:other',
    'context rollover handoff contract is incompatible; original accepted context retained',?,?,?)`).run(now,now,now);
 const transaction=db.transaction;
 let recoveryTransactions=0;
 db.transaction=function(callback){
  recoveryTransactions++;
  return transaction.call(this,callback);
 };
 reconcileSettingsTransitionReservations({app:{},store,coordinationV3:coordination,
  workspace:{getNotificationByDedupeKey:()=>notice,getPreferences:()=>{fingerprints++;return {};},forEachNotification:visit=>visit(notice)},
  resolveOperationalNotification:(...args)=>resolved.push(args)});
 assert.equal(recoveryTransactions,0,'a failure in another scope cannot require the recovery proof transaction');
 assert.deepEqual(resolved,[[key,true]]);
 assert.equal(fingerprints,0);
 assert.ok(db.prepare(`SELECT 1 FROM activation_sources
  WHERE activation_id='cancelled' AND source_kind='settings_transition_reservation_wait' AND source_id='saved-hold'`).get());
});
