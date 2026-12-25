import { randomUUID } from 'node:crypto';
import { inertCodex } from '../shared/inert-codex.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {withFixture,until} from '../shared/fixture.mjs';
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
 db.prepare(`INSERT INTO agents
  (id,project_id,conversation_id,title,handle,active_engine,active_session_id,created_at,updated_at,working_copy_json)
  VALUES('agent','project','chat','Agent','agent','codex','current',?,?,'{}')`).run(now,now);
 const insertRun=db.prepare(`INSERT INTO scheduler_runs
  (id,project_id,agent_id,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,provider_session_id,
   heartbeat_at,created_at,updated_at,terminal_at,scope_key)
  VALUES(?,'project','agent',?,'fixture',?,?,?,?,?,?,?,?,'conversation:chat')`);
 insertRun.run('old-source','completed',now,1,'injected','old',now,now,now,now);
 insertRun.run('current-source','failed',now,2,'not_injected','current',now,now,now,now);
 const insertRollover=db.prepare(`INSERT INTO context_rollovers
  (id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,detected_occupancy,threshold,
   low_water_mark,compaction_cutoff_ordinal,compaction_cutoff_event_id,recent_tail_event_ids_json,recent_tail_hashes_json,
   source_run_id,source_activation_ids_json,scope_key,last_error,created_at,updated_at,terminal_at,cycle_number)
  VALUES(?,'project','agent',?,?,?,0,1,0,1,'cut','[]','[]',?,'[]',?,?,?,?,?,?)`);
 const incompatible='context rollover handoff contract is incompatible; original accepted context retained';
 insertRollover.run('stale-session','failed','old','old','old-source','conversation:chat',incompatible,now,now,now,1);
 insertRollover.run('unsubmitted-source','failed','current','current','current-source','conversation:chat',incompatible,now,now,now,1);
 insertRollover.run('unrelated','failed','current','current','current-source','conversation:other',incompatible,now,now,now,2);
 insertRollover.run('competing','requested','current','current','current-source','conversation:chat',null,now,now,null,3);
 db.pragma('query_only = ON');
 const prepare=db.prepare;
 let proofPreparations=0;
 db.prepare=function(sql){
  if(sql.startsWith('SELECT a.id,a.agent_id,r.id AS rollover_id'))proofPreparations++;
  return prepare.call(this,sql);
 };
 reconcileSettingsTransitionReservations({app:{},store,coordinationV3:coordination,
  workspace:{getNotificationByDedupeKey:()=>notice,getPreferences:()=>{fingerprints++;return {};},forEachNotification:visit=>visit(notice)},
  resolveOperationalNotification:(...args)=>resolved.push(args)});
 assert.equal(proofPreparations,0,'stale sessions and failed unsubmitted sources skip the full recovery proof');
 assert.deepEqual(resolved,[[key,true]]);
 assert.equal(fingerprints,0);
 assert.ok(db.prepare(`SELECT 1 FROM activation_sources
  WHERE activation_id='cancelled' AND source_kind='settings_transition_reservation_wait' AND source_id='saved-hold'`).get());
});

test('returned scheduler claims back off across Engine restart without spending delivery attempts', async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Claim return');
  const agent=await f.createIdleAgent(chat,'Claim owner');
  await f.send(agent.id,'Retain this delivery while preparation defers.');
  const at=Date.parse('2030-01-01T00:00:00Z');
  const time=offset=>new Date(at+offset).toISOString();
  const lease=(offset)=>coordination.leaseNextRun({workerId:'fixture',leaseMs:10_000,coalesceLimit:1,now:time(offset)});
  let coordination=new CoordinationV3Store(store.sqlite);
  const first=lease(0);
  assert.equal(first.agentId,agent.id);
  const activationId=first.activations[0].id;
  coordination.deferUninjectedRun(first.runId,first.fencingToken,time(10));
  assert.throws(()=>coordination.deferUninjectedRun(first.runId,first.fencingToken,time(11)),/stale run fencing token/i);
  const second=lease(10);
  assert.equal(second.activations[0].id,activationId);
  coordination.deferUninjectedRun(second.runId,second.fencingToken,time(20));
  assert.equal(lease(519),undefined);
  await f.reopen();
  coordination=new CoordinationV3Store(store.sqlite);
  assert.equal(lease(519),undefined);
  const third=lease(520);
  assert.equal(third.activations[0].id,activationId);
  coordination.deferUninjectedRun(third.runId,third.fencingToken,time(530));
  assert.equal(lease(1529),undefined);
  const fourth=lease(1530);
  assert.equal(fourth.activations[0].id,activationId);
  assert.deepEqual(store.sqlite.prepare('SELECT state,delivery_failures FROM agent_activations WHERE id=?').get(activationId),
   {state:'attached',delivery_failures:0});
  assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM scheduler_runs WHERE agent_id=? AND status='cancelled' AND prompt_injection_state='not_injected'").get(agent.id).n,3);
 },{startDrained:true,storeFactory:dataDir=>(store=new AgentStore(dataDir))});
});

for(const persistent of [false,true])test(persistent?'repeated contract returns persist one visible hold and wake after a settings change':'one transient contract return retries under the same settings', {timeout:45_000}, async t=>{
 const {PromptContractAdmissionChanged}=await import('../../apps/server/dist/routes/agent-run-preparation.js');
 let store, rejectPreparation=true, ownerId;
 class ControlledStore extends AgentStore {
  resumeSessionState(agentId){
   if(rejectPreparation&&agentId===ownerId&&new Error().stack.includes('at prepareAgentRun ')){
    if(!persistent)rejectPreparation=false;
    throw new PromptContractAdmissionChanged('Controlled saved context mismatch');
   }
   return super.resumeSessionState(agentId);
  }
 }
 await withFixture(t,async f=>{
  const chat=await f.createChat('Repeated contract refusal');
  const agent=await f.createIdleAgent(chat,'Claim owner');
  ownerId=agent.id;
  await f.send(agent.id,'Retain this exact queued contract task.');
  const returned=()=>store.sqlite.prepare("SELECT count(*) AS n FROM scheduler_runs WHERE agent_id=? AND status='cancelled' AND prompt_injection_state='not_injected' AND started_at IS NULL").get(agent.id).n;
  const held=()=>store.sqlite.prepare(`SELECT a.id,a.delivery_failures,a.last_delivery_error FROM agent_activations a
   JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.state IN ('pending','retry_pending')`).get(agent.id);
  if(!persistent){
   await until(()=>f.turns.length===1,'transient mismatch retries',12_000);
   await f.settled(agent.id);
   assert.equal(returned(),1);
   assert.equal(held(),undefined);
   return;
  }
  const before=await until(held,'one persistent hold',12_000);
  assert.equal(returned(),3);
  assert.equal(before.delivery_failures,0);
  assert.match(before.last_delivery_error,/original work remains queued/);
  const notices=async()=>f.ok(await f.api('GET','/api/notifications')).items.filter(item=>item.agentId===agent.id&&item.status==='open'&&item.severity==='info'&&
      item.workContext?.state==='blocked'&&item.workContext.activationIds?.includes(before.id));
  const notice = await until(async()=>{const items=await notices();return items.length===1?items[0]:undefined;},'plain-language notification',12_000);
  await f.reopen();
  assert.deepEqual(held(),before);
  assert.equal(returned(),3);
  assert.equal(f.turns.length,0);
  assert.deepEqual((await notices()).map(item=>item.id),[notice.id]);
  rejectPreparation=false;
  assert.ok(held(),'the unchanged fingerprint retains the hold');
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{role:'Updated standing settings resolve the mismatch.'}));
  await until(()=>store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND state='consumed'").get(before.id),'original source consumed',12_000);
  await f.settled(agent.id);
  assert.equal(held(),undefined);
  assert.equal(returned(),3);
  assert.equal(f.turns.length,1);
  assert.ok(store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND state='consumed'").get(before.id));
 },{storeFactory:dataDir=>(store=new ControlledStore(dataDir))});
});

for (const scenario of ['alone', 'with peer traffic', 'after an abandoned lease', 'cancelled before transfer', 'changed policy', 'lost accepted replacement']) {
  test(`settings transition handles an unanswered reply ${scenario}`, { timeout: 45_000 }, async t => {
    let store, native;
    await withFixture(t, async f => {
      const chat = await f.createChat('Reply transfer');
      const agent = await f.createIdleAgent(chat, 'Reply owner');
      const objective = 'Report the synthetic inventory.';
      const reply = 'The synthetic inventory is ready.';
      const peer = scenario === 'with peer traffic' ? await f.createIdleAgent(chat, 'Peer') : undefined;
      let peerThread;
      const turns = async () => (await native.requests())
        .filter(row => row.method === 'turn/start' && row.params.threadId !== peerThread);
      if (peer) {
        await f.send(peer.id, 'Send one status update to the reply owner.');
        peerThread = (await until(async () => (await turns())[0], 'peer provider turn')).params.threadId;
      }
      f.ok(await f.api('PATCH', '/api/workspace/preferences', { contextRolloverEnabled: false }));
      const accepted = f.ok(await f.api('POST', `/api/conversations/${chat.id}/messages`, {
        text: `#${agent.handle} ${objective}`,
        idempotencyKey: randomUUID(),
        recipientAgentMentions: [{ agentId: agent.id, projectId: chat.projectId, handle: agent.handle, currentHandle: agent.handle, currentTitle: agent.title }],
      }));
      const initial = await until(async () => (await turns())[0], 'initial provider turn');
      const original = await until(() => store.sqlite.prepare(
        "SELECT id,fencing_token FROM scheduler_runs WHERE agent_id=? AND prompt_injection_state='injected'",
      ).get(agent.id), 'acknowledged original input');
      f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, { instructions: 'Use the new synthetic operating instructions.' }));
      // Finish the turn without publishing a reply or giving the fallback a final answer.
      await native.sendTool('ponderosa_history', { action: 'search', query: 'synthetic inventory' }, { threadId: initial.params.threadId });
      const handoff = await until(async () => (await turns())[1], 'settings handoff in the original session');
      assert.equal(handoff.params.threadId, initial.params.threadId);
      const rollover = store.sqlite.prepare('SELECT id,source_run_id FROM context_rollovers WHERE agent_id=?').get(agent.id);
      assert.equal(rollover.source_run_id, original.id);
      const predecessor = store.sqlite.prepare(
        'SELECT source_activation_id,attempt_count,recovery_activation_id FROM required_reply_obligations WHERE run_id=?',
      ).get(original.id);
      assert.ok(predecessor.recovery_activation_id);
      let peerActivation;
      if (peer) {
        const text = 'One peer status for the reply owner.';
        await native.sendTool('ponderosa_message', {
          intent: 'collaboration', recipientAgentIds: [agent.id], idempotencyKey: randomUUID(), text,
        }, { threadId: peerThread, keepTurnOpen: true });
        peerActivation = await until(() => store.sqlite.prepare(
          "SELECT id,state FROM agent_activations WHERE kind='ordinary_message' AND agent_id=? AND instr(payload_json,?)>0",
        ).get(agent.id, text), 'peer communication queued independently');
        assert.equal(peerActivation.state, 'pending');
        await native.sendTool('ponderosa_message', { text: 'Peer update sent.' }, { threadId: peerThread });
        await f.settled(peer.id);
      }
      if (scenario === 'changed policy') {
        f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, { instructions: 'A later policy invalidates the handoff.' }));
      }

      let abandoned;
      if (scenario === 'after an abandoned lease' || scenario === 'cancelled before transfer') {
        const leaseNextRun = CoordinationV3Store.prototype.leaseNextRun;
        let cancelled = false;
        CoordinationV3Store.prototype.leaseNextRun = function (input) {
          if (scenario === 'cancelled before transfer' && !cancelled && store.sqlite.prepare(
            "SELECT 1 FROM context_rollovers WHERE id=? AND state='continuation_ready'",
          ).get(rollover.id)) {
            cancelled = this.cancelPendingActivation({
              activationId: predecessor.recovery_activation_id, projectId: chat.projectId, idempotencyKey: randomUUID(),
            }).cancelled;
            assert.equal(cancelled, true);
          }
          const lease = leaseNextRun.call(this, input);
          if (scenario !== 'after an abandoned lease' || lease?.agentId !== agent.id ||
              !lease.activations.some(a => a.kind === 'context_rollover_continuation')) return lease;
          abandoned = lease.runId;
          // The lease and reply move committed, but the old process never dispatched.
        };
        try {
          await native.sendAnswer('The inventory is the outstanding objective.', handoff.params.threadId);
          if (scenario === 'cancelled before transfer') {
            await until(() => cancelled, 'genuine cancellation before the successor lease');
          } else {
            await until(() => abandoned, 'durable abandoned continuation lease');
            assert.equal(store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE run_id=?').get(abandoned).state, 'pending');
            assert.equal((await turns()).length, 2);
          }
        } finally {
          CoordinationV3Store.prototype.leaseNextRun = leaseNextRun;
        }
        if (abandoned) await f.reopen();
      } else {
        await native.sendAnswer('The inventory is the outstanding objective.', handoff.params.threadId);
      }

      if (scenario === 'cancelled before transfer' || scenario === 'changed policy') {
        const expected = scenario === 'cancelled before transfer' ? 'failed' : 'outcome_unknown';
        const held = () => store.sqlite.prepare('SELECT 1 FROM context_rollovers WHERE id=? AND state=?').get(rollover.id, expected);
        await until(held, 'exact rollover held');
        assert.equal((await turns()).length, 2, 'neither stale policy nor genuine cancellation authorizes replacement input');
        assert.equal(store.resumeSessionId(agent.id), initial.params.threadId);
        await f.reopen();
        assert.ok(held());
        assert.equal((await turns()).length, 2);
        return;
      }

      const replacement = await until(async () => {
        const turn = (await turns())[2];
        if (turn) return turn;
        const row = store.sqlite.prepare('SELECT state,last_error FROM context_rollovers WHERE id=?').get(rollover.id);
        assert.ok(!['failed', 'outcome_unknown'].includes(row.state), `Replacement stopped: ${row.state}: ${row.last_error}`);
      }, 'replacement provider turn');
      assert.notEqual(replacement.params.threadId, initial.params.threadId);
      if (abandoned) assert.equal(store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE run_id=?').get(abandoned).state, 'superseded');
      const current = store.sqlite.prepare("SELECT run_id,attempt_count FROM required_reply_obligations WHERE source_activation_id=? AND state='pending'").all(predecessor.source_activation_id);
      assert.equal(current.length, 1);
      assert.equal(current[0].attempt_count, predecessor.attempt_count);
      assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(predecessor.recovery_activation_id).state, 'cancelled');
      assert.equal(store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE run_id=?').get(original.id).state, 'superseded');
      assert.ok(JSON.stringify(replacement.params.input).includes(objective), 'fresh packet preserves the canonical objective');

      await until(() => store.sqlite.prepare(`
        SELECT 1 FROM context_rollovers rollover JOIN scheduler_runs run ON run.id=rollover.replacement_run_id
        WHERE rollover.id=? AND run.id=? AND rollover.replacement_session_id=? AND run.prompt_injection_state='injected'
      `).get(rollover.id, current[0].run_id, replacement.params.threadId), 'bound replacement injection acknowledged');
      assert.throws(() => new CoordinationV3Store(store.sqlite).recordRuntimeCommunication({
        id: randomUUID(), projectId: chat.projectId, scopeKey: `conversation:${chat.id}`,
        sender: { kind: 'agent', agentId: agent.id }, intent: 'broadcast',
        audience: { kind: 'organization', organizationId: chat.projectId },
        payload: { text: 'Late output from the former owner.' },
        runAuthorization: { runId: original.id, agentId: agent.id, fencingToken: original.fencing_token },
      }), /run is no longer authoritative/, 'late output from the predecessor cannot publish');
      if (scenario === 'lost accepted replacement') {
        assert.equal(new CoordinationV3Store(store.sqlite).recoverOrphanedRuns('replacement-worker').outcomeUnknown, 1);
        await f.reopen();
        assert.equal(store.sqlite.prepare('SELECT state FROM context_rollovers WHERE id=?').get(rollover.id).state, 'outcome_unknown');
        assert.equal(store.resumeSessionId(agent.id), initial.params.threadId);
        assert.equal(store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE run_id=?').get(current[0].run_id).state, 'pending');
        assert.equal((await turns()).length, 3, 'unknown replacement is not replayed');
        return;
      }

      await native.sendWorkResult('Verification used the synthetic inventory.', replacement.params.threadId);
      await until(() => store.sqlite.prepare(
        "SELECT 1 FROM context_rollovers WHERE id=? AND state='completed' AND completion_reason='replacement_verified'",
      ).get(rollover.id), 'replacement accepted before publication');
      await native.sendTool('ponderosa_message', { text: reply }, { threadId: replacement.params.threadId });
      const satisfied = await until(() => store.sqlite.prepare(
        "SELECT satisfied_communication_id FROM required_reply_obligations WHERE run_id=? AND state='satisfied' AND satisfied_communication_id IS NOT NULL",
      ).get(current[0].run_id), 'exact reply satisfied');
      await until(() => store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND status='completed'").get(current[0].run_id), 'successor settled');
      const timeline = f.ok(await f.api('GET', `/api/conversations/${chat.id}?limit=100`));
      assert.deepEqual(timeline.messages.filter(message => message.text === reply).map(message => message.communicationEventId), [satisfied.satisfied_communication_id]);
      const delivery = f.ok(await f.api('POST', `/api/conversations/${chat.id}/message-delivery-receipts`, {
        communicationEventIds: [accepted.communicationEventId], activationIds: [],
      }));
      assert.deepEqual(delivery.items.map(item => item.communicationEventId), [accepted.communicationEventId]);
      const receipt = delivery.items[0].deliveryReceipts.find(row => row.targetAgentId === agent.id);
      assert.equal(receipt.activationId, predecessor.source_activation_id);
      assert.equal(receipt.state, 'processed');
      if (peerActivation) {
        await until(async () => (await turns())[3], 'separate peer turn');
        await native.sendTool('ponderosa_history', { action: 'search', query: 'synthetic inventory' }, { threadId: replacement.params.threadId });
        await until(() => store.sqlite.prepare("SELECT 1 FROM agent_activations WHERE id=? AND state='consumed'").get(peerActivation.id), 'peer communication consumed');
        assert.equal(store.sqlite.prepare('SELECT count(*) AS n FROM scheduler_run_activations WHERE activation_id=?').get(peerActivation.id).n, 1);
      }
      assert.equal((await turns()).length, peer ? 4 : 3);
      await f.reopen();
      assert.equal((await turns()).length, peer ? 4 : 3);
    }, {
      storeFactory: root => (store = new AgentStore(root)),
      nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    });
  });
}
