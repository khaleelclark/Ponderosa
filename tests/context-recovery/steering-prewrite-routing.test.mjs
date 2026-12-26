import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { SteeringAuthorityChangedError, steeringPreflight } from '../../packages/engines/dist/steering-preflight.js';
import { withFixture, until } from '../shared/fixture.mjs';

test('a proven pre-write refusal uses the existing scheduler queue', {timeout:15000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Prewrite refusal'),agent=await f.createIdleAgent(chat,'Worker');
  await f.hold(agent.id);
  const run=(await f.detail(agent.id)).runs[0].id;
  const message=await f.send(agent.id,'Later user direction',{activeRunDelivery:'steer'});
  const receipt=await until(async()=>{
    const r=(await f.detail(agent.id)).messages.find(m=>m.communicationEventId===message.communicationEventId)?.deliveryReceipts?.[0];
    return r?.steeringWaitReason==='provider_not_ready'&&r;
  },'known refusal waits for provider');
  assert.equal(receipt.providerAcknowledged,undefined);
  assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(receipt.activationId).state,'retry_pending');
  assert.equal(store.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_prompt_injections WHERE run_id=? AND state='outcome_unknown'").get(run).n,0);
  assert.equal(store.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_steering_recoveries WHERE run_id=?").get(run).n,0);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),steeringResponse:async()=>{
   const current=steeringPreflight({assertCurrent(){throw new SteeringAuthorityChangedError('controlled');}});
   return {status:current?'accepted':'not_active'};
 }});
});

for (const status of ['not_active', 'not_steerable', 'turn_ended']) test(`a human Steer refused as ${status} starts once after the old Run completes`, {timeout:15000}, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Refused human Steer');
    const agent = await f.createIdleAgent(chat, 'Worker');
    const oldSession = await f.hold(agent.id);
    const oldRun = (await f.detail(agent.id)).runs[0].id;
    await until(() => store.sqlite.prepare("SELECT 1 FROM scheduler_prompt_injections WHERE run_id=? AND state='acknowledged'").get(oldRun), 'original prompt acknowledged');
    assert.equal((await f.tool(oldSession, 'ponderosa_message', {text:'Original turn finished'})).status, 200);

    const followUp = 'Run this preserved follow-up once';
    const message = await f.send(agent.id, followUp, {activeRunDelivery:'steer'});
    const ref = await until(async () => {
      const receipt = (await f.detail(agent.id)).messages.find(m => m.communicationEventId === message.communicationEventId)?.deliveryReceipts?.[0];
      return (status === 'turn_ended' ? receipt?.queuedForNextRun : receipt?.steeringWaitReason === 'provider_not_ready') && receipt;
    }, 'provider declined the steer');
    assert.equal(ref.providerAcknowledged, undefined);
    if (status === 'not_steerable') {
      const activation = () => store.sqlite.prepare(
        "SELECT state, dispatch_policy, steering_deferrals FROM agent_activations WHERE id=?",
      ).get(ref.activationId);
      for (let attempts = 2; attempts <= 7; attempts++) {
        store.sqlite.prepare("UPDATE agent_activations SET available_at=? WHERE id=?")
          .run(new Date().toISOString(), ref.activationId);
        const deferred = await until(() => {
          const row = activation();
          return row.state === 'retry_pending' && row.steering_deferrals >= attempts && row;
        }, 'active turn declined another attempt');
        assert.equal(deferred.dispatch_policy, 'steer_or_run');
      }
    }
    if (status === 'turn_ended') {
      const refusals = store.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_prompt_injections WHERE run_id=? AND kind='steer' AND state='cancelled'");
      assert.equal(refusals.get(oldRun).n, 1);
      assert.equal(store.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_run_activations WHERE run_id=? AND activation_id=?").get(oldRun, ref.activationId).n, 0);
      assert.equal(f.turns.filter(turn => turn.input.prompt.includes(followUp)).length, 0, 'Retained source Run still owns admission');
    }
    f.plans.set(agent.id, [{hold:true}]);
    oldSession.finish();

    await until(() => f.turns.some(turn => turn.input.prompt.includes(followUp)), 'the exact follow-up starts after the refusal');
    const delivery = () => store.sqlite.prepare("SELECT state FROM agent_activations WHERE id=?").get(ref.activationId)?.state;
    await until(() => delivery() === 'attached', 'existing delivery attaches to the next Run');
    const detail = await f.detail(agent.id);
    assert.equal(detail.runs.find(run => run.id === oldRun).status, 'completed');
    assert.equal(f.turns.filter(turn => turn.input.prompt.includes(followUp)).length, 1);
    assert.equal(detail.messages.filter(m => m.communicationEventId === message.communicationEventId).length, 1);
    f.sessions.get(agent.id).finish();
  }, {
    storeFactory: dataDir => (store = new AgentStore(dataDir)),
    steeringResponse: async () => ({status}),
  });
});

test('a pre-write refusal arriving after Run recovery stays conservatively held',{timeout:15000},async t=>{
 let store,sourceRun;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Revoked prewrite'),agent=await f.createIdleAgent(chat,'Worker');
  await f.hold(agent.id);
  sourceRun=(await f.detail(agent.id)).runs[0].id;
  const message=await f.send(agent.id,'Later user direction',{activeRunDelivery:'steer'});
  const receipt=await until(async()=>{
    const r=(await f.detail(agent.id)).messages.find(m=>m.communicationEventId===message.communicationEventId)?.deliveryReceipts?.[0];
    return r?.state==='unconfirmed'&&r;
  },'recovered Run remains uncertain');
  assert.notEqual(receipt.canRetry,true);
  assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(sourceRun).status,'outcome_unknown');
  assert.equal(store.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_prompt_injections WHERE run_id=? AND kind='steer' AND state='outcome_unknown'").get(sourceRun).n,1);
 },{storeFactory:dataDir=>(store=new AgentStore(dataDir)),steeringResponse:async({input})=>{
   store.sqlite.prepare("UPDATE scheduler_runs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(sourceRun);
   new CoordinationV3Store(store.sqlite).recoverExpiredRuns(new Date().toISOString());
   const current=steeringPreflight(input);
   assert.equal(current,false);
   return {status:'not_active'};
 }});
});

test('one group send acknowledges active and idle recipients and follows an ended turn once', {timeout: 15000}, t => {
  let endedAgentId, store;
  return withFixture(t, async f => {
    const chat = await f.createChat('Group delivery with an ending turn');
    const active = await f.createIdleAgent(chat, 'Active reader');
    const idle = await f.createIdleAgent(chat, 'Idle reader');
    const ended = await f.createIdleAgent(chat, 'Ending reader');
    endedAgentId = ended.id;
    const open = await f.hold(active.id);
    const ending = await f.hold(ended.id);
    const text = 'Apply this one group correction';
    const url = '/api/conversations/' + chat.id;
    const response = f.ok(await f.api('POST', url + '/direct-messages', {
      text,
      recipients: [active, idle, ended].map(agent => ({agentId: agent.id})),
      activeRunDelivery: 'steer',
      idempotencyKey: 'group-delivery',
    }));
    const deliveries = new Map(response.recipients.map(row => [row.agentId, row.deliveryId]));
    assert.equal(new Set(deliveries.values()).size, 3);

    const receipts = async () => f.ok(await f.api('POST', url + '/message-delivery-receipts', {
      communicationEventIds: [response.message.communicationEventId],
      activationIds: [],
    })).items.flatMap(item => item.deliveryReceipts);
    await until(async () => {
      const rows = await receipts();
      return rows.filter(row => row.providerAcknowledged).length === 2 &&
        rows.some(row => row.targetAgentId === ended.id && row.queuedForNextRun);
    }, 'independent active and idle acknowledgement while ended turn retains admission');
    assert.equal(f.turns.filter(turn => turn.agentId === ended.id && turn.input.prompt.includes(text)).length, 0);
    const failures = store.sqlite.prepare('SELECT delivery_failures FROM agent_activations WHERE id=?');
    assert.equal(failures.get(deliveries.get(ended.id)).delivery_failures, 0);
    ending.finish();
    await until(async () => (await receipts()).filter(row => row.providerAcknowledged).length === 3, 'automatic follow-up acknowledgement');
    for (const agent of [active, idle, ended]) {
      const inputs = (agent.id === active.id ? f.steers : f.turns).filter(call =>
        call.agentId === agent.id && call.input.prompt.includes(text));
      assert.equal(inputs.length, 1, agent.title);
    }
    assert.equal(f.steers.filter(call => call.agentId === ended.id && call.input.prompt.includes(text)).length, 1);
    open.finish();
  }, {
    storeFactory: dataDir => (store = new AgentStore(dataDir)),
    steeringResponse: async ({agentId}) => agentId === endedAgentId ? {status:'turn_ended'} : {status:'accepted'},
  });
});

test('Queue promotion starts one priority follow-up and leaves ordinary Queue order intact', {timeout: 15000}, t =>
  withFixture(t, async f => {
    const chat = await f.createChat('Priority follow-up');
    const agent = await f.createIdleAgent(chat, 'Worker');
    const prior = await f.hold(agent.id);
    assert.equal((await f.tool(prior, 'ponderosa_message', {text:'Original turn finished'})).status, 200);
    const normal = ['Ordinary first', 'Ordinary second'];
    const correction = 'Priority correction';
    const messages = [];
    for (const text of [...normal, correction]) {
      messages.push(await f.send(agent.id, text, {activeRunDelivery:'queue'}));
    }
    const queue = f.ok(await f.api('GET', '/api/agents/' + agent.id + '/queued-messages'));
    const deliveryId = queue.find(row => row.text === correction).deliveryId;
    const url = '/api/agents/' + agent.id + '/queued-messages/' + deliveryId + '/steer';
    const body = {idempotencyKey:'promote-priority'};
    assert.equal(f.ok(await f.api('POST', url, body)).status, 'prioritized');
    assert.equal(f.ok(await f.api('POST', url, body)).replayed, true);
    await until(async () => (await f.detail(agent.id)).messages
      .some(message => message.deliveryReceipts?.some(receipt =>
        receipt.activationId === deliveryId && receipt.queuedForNextRun)), 'one known ended-turn attempt');
    prior.finish();
    await until(() => f.turns.filter(turn => [...normal, correction].some(text => turn.input.prompt.includes(text))).length >= 3,
      'priority and ordinary follow-ups run');
    const observed = f.turns.map(turn => [...normal, correction].find(text => turn.input.prompt.includes(text))).filter(Boolean);
    assert.deepEqual(observed, [correction, ...normal]);
    assert.equal(f.steers.filter(call => call.input.prompt.includes(correction)).length, 1);
    assert.equal(new Set(messages.map(message => message.communicationEventId)).size, 3);
  }, {steeringResponse: async () => ({status:'turn_ended'})}));

for (const boundary of ['pending', 'submitted with late acknowledgment', 'submitted with lost acknowledgment']) {
  const submitted = boundary !== 'pending';
  test(`terminal provider event settles ${boundary} steering with the opening intact`, { timeout: 15000 }, t => {
    let store, injectionId;
    const late = Promise.withResolvers();
    let returned = false;
    const correction = 'Correct the original plan in the next eligible turn';
    return withFixture(t, async f => {
      try {
        const chat = await f.createChat('Completion with steering in flight');
        const agent = await f.createIdleAgent(chat, 'Worker');
        const opening = await f.hold(agent.id);
        assert.equal((await f.tool(opening, 'ponderosa_message', { text: 'Original response' })).status, 200);
        const runId = (await f.detail(agent.id)).runs[0].id;
        const message = await f.send(agent.id, correction, { activeRunDelivery: 'steer' });
        await until(() => injectionId, 'fixture enters steering transport');
        const readAttempt = id => store.sqlite.prepare(
          'SELECT state FROM scheduler_prompt_injections WHERE id=?'
        ).pluck().get(id);
        assert.equal(readAttempt(injectionId), submitted ? 'submitted' : 'pending');

        opening.finish();
        await until(() => store.sqlite.prepare(
          'SELECT status FROM scheduler_runs WHERE id=?'
        ).pluck().get(runId) === 'completed', 'the executor settles the original Run');
        assert.equal(store.sqlite.prepare(`SELECT state FROM scheduler_prompt_injections
          WHERE run_id=? AND kind='turn'`).pluck().get(runId), 'acknowledged');
        assert.equal(readAttempt(injectionId), submitted ? 'outcome_unknown' : 'cancelled');

        late.resolve();
        await until(() => returned, 'late provider callback releases');
        if (!submitted) {
          await until(() => f.turns.some(turn => turn.input.prompt.includes(correction)), 'proven-unsent correction starts a new turn');
          assert.equal(f.turns.filter(turn => turn.input.prompt.includes(correction)).length, 1);
        } else {
          const receipt = await until(async () => {
            const row = (await f.detail(agent.id)).messages.find(m =>
              m.communicationEventId === message.communicationEventId)?.deliveryReceipts?.[0];
            return row?.state === 'unconfirmed' && row;
          }, 'possible write keeps its original receipt held');
          assert.notEqual(receipt.canRetry, true);
          assert.equal(f.turns.filter(turn => turn.input.prompt.includes(correction)).length, 0);
        }
        assert.equal(readAttempt(injectionId), submitted ? 'outcome_unknown' : 'cancelled');
      } finally { late.resolve(); }
    }, {
      storeFactory: dataDir => (store = new AgentStore(dataDir)),
      onProviderSession(session) {
        session.steer = async input => {
          const turnId = session.activeSteeringTurn();
          if (submitted) input.beforeSubmit();
          injectionId = input.clientMessageId;
          await late.promise;
          try {
            if (!submitted) {
              assert.equal(steeringPreflight(input), false);
              return { status: 'not_active', deliveryEvidence: 'not_written' };
            }
            if (boundary === 'submitted with lost acknowledgment') throw new Error('controlled transport loss');
            return { status: 'accepted', turnId };
          } finally { returned = true; }
        };
      },
    });
  });
}
