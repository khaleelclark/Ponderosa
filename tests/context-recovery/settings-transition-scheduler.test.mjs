import { randomUUID } from 'node:crypto';
import { inertCodex } from '../shared/inert-codex.mjs';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {withFixture,until} from '../shared/fixture.mjs';
import {AgentStore,CoordinationV3Store,WorkspaceStore} from '../../packages/agents/dist/index.js';
import {independentProviderSwitchInput,reconcileSettingsTransitionReservations,transitionFingerprint} from '../../apps/server/dist/context-transition-admission.js';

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

test('health and delivery report retained settings holds across restart and a fresh turn', { timeout: 45000 }, async t => {
 let store;
 await withFixture(t, async f => {
   const chat = await f.createChat('Retained delivery');
   const phoenix = await f.createIdleAgent(chat, 'Phoenix');
   const george = await f.createIdleAgent(chat, 'St. George');
   const sender = await f.createIdleAgent(chat, 'Peer author');
   const v3 = () => new CoordinationV3Store(store.sqlite);
   const scopeKey = 'conversation:' + chat.id;
   const sent = await f.send(george.id, 'Retained operator correction.');
   const held = [];
   const retain = (communicationEventId, agent) => {
     const receipt = v3().deliveryReceiptsForCommunication(chat.projectId, communicationEventId)[0];
     assert.equal(receipt?.targetAgentId, agent.id);
     const rejected = v3().leaseNextRun({ workerId: 'synthetic-rejected', expectedActivationId: receipt.activationId });
     assert.equal(rejected?.agentId, agent.id);
     v3().deferUninjectedRun(rejected.runId, rejected.fencingToken);
     store.sqlite.prepare("UPDATE agent_activations SET state='retry_pending' WHERE id=?").run(receipt.activationId);
     const workspace = new WorkspaceStore(f.dataDir);
     try {
       const fingerprint = transitionFingerprint({ app: f.app, store, workspace, coordinationV3: v3() },
         chat.projectId, agent.id, receipt.activationId);
       assert.ok(v3().holdSettingsTransitionReservation({
         projectId: chat.projectId, agentId: agent.id, activationId: receipt.activationId, fingerprint,
       }));
     } finally { workspace.close(); }
     held.push({ communicationEventId, activationId: receipt.activationId, agentId: agent.id });
   };
   retain(sent.communicationEventId, george);
   await f.send(sender.id, 'Synthetic peer authoring source.');
   const source = v3().leaseNextRun({ workerId: 'synthetic-peer' });
   assert.equal(source.agentId, sender.id);
   for (const agent of [phoenix, phoenix, george, george]) {
     const identity = { kind: 'agent', agentId: sender.id };
     const audience = { kind: 'agents', agentIds: [agent.id] };
     const communication = { schemaVersion: 2, eventId: randomUUID(), projectId: chat.projectId,
       conversationId: chat.id, sender: identity, intent: 'collaboration', audience,
       text: 'Synthetic retained peer delivery.', createdAt: new Date().toISOString() };
     v3().recordRuntimeCommunication({ id: communication.eventId, projectId: chat.projectId, scopeKey,
       sender: identity, intent: 'collaboration', audience, payload: { communication },
       activation: { agentId: agent.id, kind: 'ordinary_message', priority: 40, promptClass: 'coordination' },
       runAuthorization: { runId: source.runId, agentId: sender.id, fencingToken: source.fencingToken },
     });
     store.appendCommunicationEvent(communication);
     retain(communication.eventId, agent);
   }
   assert.equal(v3().cancelAgentRun({ agentId: sender.id, expectedRunId: source.runId, idempotencyKey: 'close-peer-seed' }).cancelled, true);
   const retainedRows = () => held.map(row => store.sqlite.prepare(`
     SELECT state, payload_json, delivery_failures,
       (SELECT COUNT(*) FROM activation_sources WHERE activation_id=a.id
         AND source_kind='settings_transition_reservation_wait') AS held
     FROM agent_activations a WHERE id=?
   `).get(row.activationId));
   const before = retainedRows();
   const recipientRuns = () => store.sqlite.prepare(
     'SELECT COUNT(*) AS n FROM scheduler_runs WHERE agent_id IN (?,?)',
   ).get(phoenix.id, george.id).n;
   const runsBefore = recipientRuns();
   const health = async agent => f.ok(await f.api('GET', '/api/conversations/' + chat.id + '/agent-health'))
     .agents.find(row => row.agentId === agent.id);
   const receipts = async ids => f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/message-delivery-receipts', {
     communicationEventIds: ids, activationIds: [],
   })).items.flatMap(row => row.deliveryReceipts);
   const assertHeld = async () => {
     for (const [agent, count] of [[phoenix, 2], [george, 3]]) {
       const snapshot = await health(agent);
       assert.notEqual(snapshot.reason, 'queued_delivery');
       assert.equal(snapshot.deliveryQueue?.ready, 0);
       assert.equal(snapshot.deliveryQueue?.held, count);
       assert.deepEqual(snapshot.deliveryQueue.holds.map(({ reason, count }) => ({ reason, count })),
         [{ reason: 'settings_transition', count }]);
     }
     const delivery = await receipts(held.map(row => row.communicationEventId));
     assert.equal(delivery.length, 5);
     assert.ok(delivery.every(row => row.state === 'unconfirmed' &&
       row.eligibility?.state === 'held' && row.eligibility.reason === 'settings_transition'));
     assert.equal(delivery.filter(row => row.canRetry).length, 1, 'Only exact operator work exposes the existing retry action');
     assert.deepEqual(retainedRows(), before);
   };
   await f.reopen();
   await assertHeld();
   assert.equal(v3().peekNextRunnable(), undefined);
   assert.equal(recipientRuns(), runsBefore);
   assert.equal(f.turns.length, 0);
   assert.deepEqual(f.ok(await f.api('GET', '/api/conversations/' + chat.id + '/queued-messages')), []);

   const future = await f.send(george.id, 'Later eligible synthetic delivery.');
   const futureId = (await receipts([future.communicationEventId]))[0].activationId;
   const opensAt = new Date(Date.now() + 600_000).toISOString();
   store.sqlite.prepare("UPDATE agent_activations SET available_at=? WHERE id=?").run(opensAt, futureId);
   assert.equal((await health(george)).deliveryQueue.timed, 1);
   assert.equal((await receipts([future.communicationEventId]))[0].eligibility.nextAt, opensAt);

   const fresh = await f.send(phoenix.id, 'Independent fresh work.');
   f.ok(await f.api('POST', '/api/engines/codex/recheck'));
   const queued = (await receipts([fresh.communicationEventId]))[0];
   assert.equal(queued.eligibility.reason, 'deployment_drain');
   f.plans.set(phoenix.id, [{ hold: true }]);
   f.ok(await f.api('POST', '/api/deployment/resume'));
   await until(() => f.turns.some(turn => turn.agentId === phoenix.id), 'fresh input starts');
   const current = await health(phoenix);
   assert.equal(current.deliveryQueue.held, 2);
   assert.equal(current.status, 'running');
   await until(async () => (await receipts([fresh.communicationEventId]))[0]?.eligibility?.state === 'acknowledged',
     'provider acknowledgment for fresh input');
   const session = f.sessions.get(phoenix.id);
   assert.ok(session);
   assert.equal((await f.tool(session, 'ponderosa_message', { text: 'Fresh work completed.' })).status, 200);
   session.finish();
   await until(async () => (await receipts([fresh.communicationEventId]))[0]?.eligibility?.state === 'finished',
     'fresh input finishes');
   const afterFreshWorkspace = new WorkspaceStore(f.dataDir);
   try {
     reconcileSettingsTransitionReservations({ app: f.app, store, workspace: afterFreshWorkspace, coordinationV3: v3() });
   } finally { afterFreshWorkspace.close(); }
   await assertHeld();
   assert.equal(f.turns.filter(turn => turn.agentId === phoenix.id).length, 1);

   // Legacy clients send only the existing idempotency key. The authorization
   // endpoint, rather than a queue badge, decides whether a retry is safe.
   f.ok(await f.api('POST', '/api/deployment/drain'));
   const retry = (row, key) => f.api('POST',
     `/api/projects/${chat.projectId}/message-deliveries/${row.activationId}/retry`, { idempotencyKey: key });
   assert.equal((await retry(held[1], 'refuse-peer-retry')).status, 409);
   const key = 'old-client-retry';
   const [firstClick, duplicateClick] = await Promise.all([retry(held[0], key), retry(held[0], key)]);
   const responses = [firstClick, duplicateClick].map(f.ok);
   assert.ok(responses.every(row => row.accepted && row.activationId === held[0].activationId));
   assert.equal(responses.filter(row => row.replayed).length, 1);
   const unsubmitted = v3().leaseNextRun({ workerId: 'interrupted-recovery', expectedActivationId: held[0].activationId });
   assert.equal(unsubmitted?.agentId, george.id);
   assert.equal(v3().canRetryUninjectedRun(unsubmitted.runId), true);
   await f.reopen();
   assert.equal(f.ok(await retry(held[0], key)).replayed, true);
   f.ok(await f.api('POST', '/api/deployment/resume'));
   await until(async () => (await receipts([held[0].communicationEventId]))[0]?.eligibility?.state === 'finished',
     'one recovered delivery completes');
   assert.equal(f.ok(await retry(held[0], key)).replayed, true);
   assert.equal((await retry(held[0], 'new-key-after-receipt')).status, 409);
   assert.deepEqual(retainedRows().slice(1), before.slice(1));
   assert.equal(f.turns.filter(turn => turn.agentId === george.id).length, 1);
 }, { startDrained: true, storeFactory: path => (store = new AgentStore(path)) });
});

test('pre-lease context reservations survive an independent acknowledged turn and a queued correction', { timeout: 45000 }, async t => {
 let store, native, refusePreflight = false, deferRecheck = false, ownerId;
 const unsubmitted = CoordinationV3Store.prototype.settingsTransitionUnsubmittedActivation;
 t.mock.method(CoordinationV3Store.prototype, 'settingsTransitionUnsubmittedActivation', function (input) {
   if (refusePreflight && input.agentId === ownerId) return false;
   return unsubmitted.call(this, input);
 });
 const reservationHeld = CoordinationV3Store.prototype.settingsTransitionReservationHeld;
 t.mock.method(CoordinationV3Store.prototype, 'settingsTransitionReservationHeld', function (input) {
   if (deferRecheck && input.agentId === ownerId) return true;
   return reservationHeld.call(this, input);
 });
 await withFixture(t, async f => {
   const chat = await f.createChat('First admission reservation');
   const agent = await f.createIdleAgent(chat, 'Reservation owner');
   ownerId = agent.id;
   const v3 = () => new CoordinationV3Store(store.sqlite);
   const turns = async () => (await native.requests()).filter(row => row.method === 'turn/start');
   const receipt = async sent => f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/message-delivery-receipts',
     { communicationEventIds: [sent.communicationEventId], activationIds: [] })).items[0].deliveryReceipts[0];
   const finish = async (sent, count, answer) => {
     const turn = await until(async () => (await turns())[count - 1], 'exact native turn starts');
     await until(async () => (await receipt(sent)).eligibility?.state === 'acknowledged', 'exact turn acknowledged');
     await native.sendTool('ponderosa_message', { text: answer }, { threadId: turn.params.threadId });
     await until(async () => (await receipt(sent)).state === 'processed', 'exact turn finishes');
   };
   const marker = id => store.sqlite.prepare("SELECT source_id FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(id);
   const attempts = id => store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(id);
   const reconcile = () => {
     const workspace = new WorkspaceStore(f.dataDir);
     try {
       reconcileSettingsTransitionReservations({ app: f.app, store, workspace, coordinationV3: v3(),
         createOperationalNotification: () => undefined, resolveOperationalNotification: () => undefined });
     } finally { workspace.close(); }
   };

   await finish(await f.send(agent.id, 'Establish accepted context.'), 1, 'Initial answer.');
   assert.ok(store.resumeSessionState(agent.id), 'accepted native session remains reusable');
   await until(() => store.providerCommandContextBoundary(agent.id), 'first Run has released its settled native boundary');
   refusePreflight = true;
   const old = await f.send(agent.id, 'Original instructions awaiting safe context.', { activeRunDelivery: 'queue' });
   const oldId = (await receipt(old)).activationId;
   const hold = await until(() => marker(oldId), 'real pre-lease reservation');
   assert.deepEqual(attempts(oldId), []);
   refusePreflight = false;
   const acceptedHash = store.acceptedProviderSessionInput(agent.id).promptHash;
   const freshGeneration = async (text, count) => {
     // Control the maintenance ordering around a separately opened generation.
     // Recheck only after the normal fresh Send commits its provider receipt.
     deferRecheck = true;
     await f.reopen();
     assert.equal(store.clearResumeSession(agent.id, 'explicit_compaction'), true);
     f.ok(await f.api('POST', '/api/deployment/resume'));
     const fresh = await f.send(agent.id, text);
     await finish(fresh, count, 'Independent answer.');
     deferRecheck = false;
   };
   await freshGeneration('Independent question for the current context.', 2);
   assert.notEqual(store.acceptedProviderSessionInput(agent.id).promptHash, acceptedHash);
   reconcile();
   assert.deepEqual(marker(oldId), hold, 'fresh acknowledged packet does not clear the older reservation');
   assert.deepEqual(attempts(oldId), []);
   await f.reopen();
   assert.deepEqual(marker(oldId), hold);
   assert.equal((await receipt(old)).canRetry, true);

   f.ok(await f.api('POST', '/api/deployment/drain'));
   const correction = 'Corrected instructions for the same queued message.';
   f.ok(await f.api('PATCH', `/api/agents/${agent.id}/queued-messages/${oldId}`,
     { text: correction, idempotencyKey: randomUUID() }));
   reconcile();
   assert.deepEqual(marker(oldId), hold, 'editing queued text preserves the exact old hold');
   assert.equal(v3().peekNextRunnable(), undefined);
   assert.equal((await receipt(old)).eligibility.reason, 'settings_transition');

   const retryUrl = `/api/projects/${chat.projectId}/message-deliveries/${oldId}/retry`;
   const key = 'existing-client-retry';
   assert.equal(f.ok(await f.api('POST', retryUrl, { idempotencyKey: key })).activationId, oldId);
   assert.equal(f.ok(await f.api('POST', retryUrl, { idempotencyKey: key })).replayed, true);
   assert.equal(marker(oldId), undefined);
   f.ok(await f.api('POST', '/api/deployment/resume'));
   await finish(old, 3, 'Corrected instructions answered.');
   assert.match(JSON.stringify((await turns())[2].params.input), new RegExp(correction));
   assert.equal(attempts(oldId).length, 1);

   refusePreflight = true;
   const pending = await f.send(agent.id, 'A second pre-lease settings reservation.');
   const pendingId = (await receipt(pending)).activationId;
   await until(() => marker(pendingId), 'second real pre-lease reservation');
   refusePreflight = false;
   await freshGeneration('Another independent question.', 4);
   f.ok(await f.api('POST', '/api/deployment/drain'));
   reconcile();
   assert.ok(marker(pendingId));
   f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, { role: 'Updated standing role.' }));
   reconcile();
   assert.equal(marker(pendingId), undefined, 'the relevant settings change permits preflight');
   assert.ok(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'").get(pendingId));
   assert.deepEqual(attempts(pendingId), [], 'a recheck grants no lease or steering');
 }, { storeFactory: path => (store = new AgentStore(path)),
   nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter });
});

test('an ambiguous acknowledged attempt is held in the same receipt and health after reopen', { timeout: 45000 }, async t => {
 let store;
 await withFixture(t, async f => {
   const chat = await f.createChat('Ambiguous acknowledged delivery');
   const agent = await f.createIdleAgent(chat, 'Delivery owner');
   const v3 = () => new CoordinationV3Store(store.sqlite);
   const body = { communicationEventIds: [], activationIds: [] };
   const receipt = async () => f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/message-delivery-receipts', body))
     .items[0]?.deliveryReceipts[0];
   f.plans.set(agent.id, [{ hold: true }]);
   const sent = await f.send(agent.id, 'Do not replay an uncertain attempt.');
   body.communicationEventIds.push(sent.communicationEventId);
   const admitted = await until(async () => {
     const item = await receipt();
     return item?.eligibility?.state === 'acknowledged' && item;
   }, 'acknowledged active attempt');
   assert.equal(v3().recoverOrphanedRuns('replacement-worker').outcomeUnknown, 1);
   await f.reopen();
   const latest = await receipt();
   assert.equal(latest.activationId, admitted.activationId);
   assert.equal(latest.state, 'run_unconfirmed');
   assert.equal(latest.eligibility?.reason, 'recovery_required');
   const health = f.ok(await f.api('GET', '/api/conversations/' + chat.id + '/agent-health')).agents.find(item => item.agentId === agent.id);
   assert.equal(health.deliveryQueue?.ready, 0);
   assert.equal(health.deliveryQueue?.held, 1);
   assert.ok(health.deliveryQueue.holds.some(hold => hold.reason === latest.eligibility.reason && hold.since === latest.eligibility.since));
   const [row] = v3().activationDeliveryEligibility({ projectId: chat.projectId, activationIds: [admitted.activationId] });
   assert.deepEqual(row?.eligibility, latest.eligibility);
   assert.equal(v3().peekNextRunnable(), undefined);
   assert.equal(v3().leaseNextRun({ workerId: 'must-stay-held', expectedActivationId: admitted.activationId }), undefined);
   assert.equal(f.turns.length, 1);
 }, { storeFactory: path => (store = new AgentStore(path)) });
});

test('a stale canonical refresh working copy is held in receipt, health and scheduler after reopen', { timeout: 45000 }, async t => {
 const { canonicalRefreshDeliverySha256, canonicalRefreshPolicySha256, pinCanonicalRefresh } =
   await import('../../packages/agents/dist/coordination-v3-canonical-refresh.js');
 let store;
 await withFixture(t, async f => {
   const chat = await f.createChat('Reviewed canonical refresh');
   const agent = await f.createIdleAgent(chat, 'Refresh owner');
   const scopeKey = 'conversation:' + chat.id, v3 = () => new CoordinationV3Store(store.sqlite);
   f.ok(await f.api('POST', '/api/deployment/resume'));
   await f.send(agent.id, 'Complete the original accepted context.');
   await f.settled(agent.id);
   await f.reopen();
   f.ok(await f.api('PUT', `/api/agents/${agent.id}/capabilities`,
     { revision: 0, restrictedCapabilityIds: ['browser.interact'] }));
   const sent = await f.send(agent.id, 'Queued exact continuation of the reviewed context.', { activeRunDelivery: 'queue' });
   const receipt = async () => f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/message-delivery-receipts',
     { communicationEventIds: [sent.communicationEventId], activationIds: [] })).items[0].deliveryReceipts[0];
   const { activationId } = await receipt();
   const source = store.sqlite.prepare(`SELECT id, fencing_token, provider_session_id FROM scheduler_runs
     WHERE agent_id=? AND status='completed' AND prompt_injection_state='injected'`).get(agent.id);
   assert.ok(source?.provider_session_id);
   const now = new Date().toISOString(), rolloverId = randomUUID();
   // Install the exact durable boundary a successful canonical retirement
   // leaves. Keep the normal receipt, health, restart and scheduler paths.
   assert.equal(store.clearResumeSession(agent.id, 'explicit_compaction'), true);
   store.sqlite.transaction(() => {
     store.sqlite.prepare(`INSERT INTO context_rollovers
       (id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,detected_occupancy,threshold,
        low_water_mark,compaction_cutoff_ordinal,compaction_cutoff_event_id,recent_tail_event_ids_json,recent_tail_hashes_json,
        source_run_id,source_activation_ids_json,scope_key,created_at,updated_at,terminal_at,cycle_number,
        completion_reason,continuation_ready_at,conversation_id)
       VALUES (?,?,?,'completed',?,?,0,1,0,1,'cut','[]','[]',?,'[]',?,?,?,?,1,'no_continuation_required',?,?)`)
       .run(rolloverId, chat.projectId, agent.id, source.provider_session_id, source.provider_session_id,
         source.id, scopeKey, now, now, now, now, chat.id);
     const deliverySha256 = canonicalRefreshDeliverySha256(store.sqlite, activationId);
     const policySha256 = canonicalRefreshPolicySha256(store.sqlite, agent.id, 'codex');
     assert.ok(deliverySha256 && policySha256);
     pinCanonicalRefresh(store.sqlite, { rolloverId, activationId, agentId: agent.id, sourceFence: source.fencing_token,
       engineId: 'codex', deliverySha256, policySha256 });
   })();
   assert.equal(v3().assertCanonicalRefreshDispatch({ projectId: chat.projectId, agentId: agent.id, scopeKey, activationIds: [activationId] }), true);
   assert.equal(v3().peekNextRunnable()?.activationId, activationId);
   const workingCopy = store.getAgent(agent.id).workingCopy;
   const staleCopyId = 'copy:' + randomUUID();
   const changedCopy = { id: staleCopyId, mode: 'separate_git', state: 'unavailable',
     rootPath: join(f.dataDir, 'fixture-working-copy'), branch: 'fixture-copy',
     failure: 'Controlled working-copy identity change.', updatedAt: now };
   assert.equal(store.updateAgentWorkingCopy(agent.id, changedCopy).workingCopy.id, staleCopyId);
   await f.reopen();
   assert.equal(store.getAgent(agent.id).workingCopy.id, staleCopyId);
   assert.equal(v3().peekNextRunnable(), undefined);
   assert.equal(v3().leaseNextRun({ workerId: 'stale-refresh', expectedActivationId: activationId }), undefined);
   const [scoped] = v3().activationDeliveryEligibility({ projectId: chat.projectId, scopeKey, activationIds: [activationId] });
   assert.equal(scoped.eligibility.state, 'held');
   const delivery = await receipt();
   assert.equal(delivery.activationId, activationId);
   assert.equal(delivery.state, 'queued');
   assert.deepEqual({ state: delivery.eligibility.state, reason: delivery.eligibility.reason },
     { state: 'held', reason: 'scheduler_hold' });
   assert.equal(delivery.canRetry, undefined);
   const health = f.ok(await f.api('GET', '/api/conversations/' + chat.id + '/agent-health')).agents.find(item => item.agentId === agent.id);
   assert.equal(health.deliveryQueue.ready, 0);
   assert.deepEqual(health.deliveryQueue.holds, [{ reason: 'scheduler_hold', count: 1, since: delivery.eligibility.since }]);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(activationId).n, 0);
   assert.equal(store.updateAgentWorkingCopy(agent.id, workingCopy).workingCopy.id, workingCopy.id);
   assert.equal(v3().peekNextRunnable()?.activationId, activationId);
 }, { startDrained: true, storeFactory: path => (store = new AgentStore(path)) });
});
