import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentStore } from '@ponderosa/agents';
import { withFixture, until, fixtureTestOptions } from '../shared/fixture.mjs';
import { createServerReadModels } from '../../apps/server/dist/server-read-models.js';
import { ResourceAdmission } from '../../apps/server/dist/resource-admission.js';
import { EngineAvailabilityStore } from '../../apps/server/dist/engine-availability-store.js';
import { CoordinationV3Scheduler } from '../../apps/server/dist/coordination-v3-scheduler.js';

test('disk pressure warns by default and can hold admission in strict mode', async () => {
  const sample = async () => ({ availableBytes: 8 * 1024 ** 3, memoryFullPercent: 0, ioFullPercent: 50, source: 'linux_host' });
  const advisory = new ResourceAdmission({}, sample, Date.now, 'linux');
  const strict = new ResourceAdmission({ strictDiskPressure: true }, sample, Date.now, 'linux');
  assert.equal((await advisory.observe()).reason, 'disk_pressure_advisory');
  assert.ok(advisory.capacity() > 0);
  assert.equal((await strict.observe()).state, 'held');
  assert.equal(strict.capacity(), 0);
});

test('a confirmed human-turn final answer fills a missing reply without duplicating a committed reply', fixtureTestOptions, async t => {
  await withFixture(t, async f => {
    const chat = await f.createChat('Final answer fallback'), agent = await f.createIdleAgent(chat, 'Reader');
    f.plans.set(agent.id, [
      { finalAnswer:'Confirmed final answer', nativeFinalResult:'Confirmed final answer', run:async()=>{} },
      { finalAnswer:'Do not duplicate this', nativeFinalResult:'Do not duplicate this', run:async s=>{ assert.equal((await s.tool('ponderosa_message',{text:'Published already'})).success,true); } },
      { finalAnswer:'Unattested final answer', run:async()=>{} },
      { hold:true },
    ]);
    await f.send(agent.id, 'First human message');
    await f.settled(agent.id);
    await f.send(agent.id, 'Second human message');
    await until(async ()=>(await f.detail(agent.id)).messages.some(m=>m.text==='Published already'),'explicit reply');
    await f.settled(agent.id);
    await f.send(agent.id, 'Third human message');
    await until(() => f.turns.length === 4, 'required reply recovery after unattested output');
    const detail = await f.detail(agent.id);
    assert.deepEqual(detail.messages.filter(m=>m.role==='assistant').map(m=>m.text), ['Confirmed final answer','Published already']);
  });
});

test('UI013 receipt projection batches current targets, respects per-message engine and never decorates terminal/steering or cross-Project data', () => {
  const calls = [], rows = [
    { activationId: 'one', targetAgentId: 'a', state: 'queued', runtime: { engine: 'codex' } },
    { activationId: 'two', targetAgentId: 'a', state: 'queued', runtime: { engine: 'claude' } },
    { activationId: 'three', targetAgentId: 'a', state: 'retrying', runtime: { engine: 'codex' } },
    { activationId: 'terminal', targetAgentId: 'a', state: 'processed' },
    { activationId: 'steer', targetAgentId: 'a', state: 'queued', steeringWaitReason: 'context_refresh' },
    { activationId: 'foreign', targetAgentId: 'other', state: 'queued' },
  ];
  const models = createServerReadModels({ store: { uncertainProviderContextRecoveryBoundary: () => undefined, sqlite: { prepare: () => ({ get: () => undefined }) }, getAgent(id) { calls.push('agent:'+id); return { id, projectId: id === 'other' ? 'foreign' : 'p', activeEngine: 'codex' }; } },
    coordinationV3: { contextRecovery: { active: () => undefined }, activation: () => undefined, deliveryReceiptsForCommunications: () => new Map([['message', rows]]), activeAgentRun(id) { calls.push('run:'+id); }, providerBlockedState(id) { calls.push('hold:'+id); } },
    admissionBlocker(agent) { calls.push('admission:'+agent.activeEngine); return { kind: agent.activeEngine === 'codex' ? 'authentication_required' : 'provider_unavailable', providerId: agent.activeEngine }; } });
  const result = models.deliveryReceiptsForCommunications('p', ['message']).get('message');
  assert.deepEqual(result.map(r => r.queueWaitReason), ['authentication_required', 'provider_unavailable', 'authentication_required', undefined, undefined, undefined]);
  for (const call of ['run:a', 'hold:a', 'admission:codex', 'admission:claude']) {
    assert.equal(calls.filter(value => value === call).length, 1, call + ' is batched across matching receipts');
  }
  assert.ok(!calls.includes('run:other') && !calls.includes('hold:other'), 'Foreign targets never borrow current work or provider holds');
  for (const row of rows) assert.equal(row.queueWaitReason, undefined, 'source receipts stay immutable');
});

test('UI013 provider retry reasons bind exact activation IDs and do not borrow another queued hold', () => {
  const models = createServerReadModels({ store: { uncertainProviderContextRecoveryBoundary: () => undefined, sqlite: { prepare: () => ({ get: () => undefined }) }, getAgent: () => ({ id: 'a', projectId: 'p', activeEngine: 'codex' }) },
    coordinationV3: { contextRecovery: { active: () => undefined }, activation: () => undefined, deliveryReceiptsForCommunications: () => new Map([['message', [{ activationId: 'held', targetAgentId: 'a', state: 'queued' }, { activationId: 'other', targetAgentId: 'a', state: 'queued' }]]]),
      activeAgentRun() {}, providerBlockedState: () => ({ activationIds: ['held'], classification: 'rate_limit' }) }, admissionBlocker: () => undefined });
  assert.deepEqual(models.deliveryReceiptsForCommunications('p', ['message']).get('message').map(r => r.queueWaitReason), ['provider_retry', undefined]);
});

async function receiptViews(f, chat, agent, eventId) {
  const from = messages => messages.find(m => m.communicationEventId === eventId)?.deliveryReceipts?.[0];
  const conversation = f.ok(await f.api('GET', `/api/conversations/${chat.id}?limit=100`));
  const detail = await f.detail(agent.id);
  const all = f.ok(await f.api('GET', '/api/inbox?limit=100'));
  const refresh = f.ok(await f.api('POST', `/api/conversations/${chat.id}/message-delivery-receipts`, { communicationEventIds: [eventId], activationIds: [] }));
  return [from(conversation.messages), from(detail.messages), from(all.items), refresh.items[0]?.deliveryReceipts[0]];
}

test('UI013 a current host-resource hold explains the exact queued receipt on every read and clears without duplicate delivery', fixtureTestOptions, async t => {
  let pressure = false;
  await withFixture(t, async f => {
    const chat = await f.createChat('Queue hold projection'), agent = await f.createIdleAgent(chat, 'Held reader');
    pressure = true;
    await until(async () => f.ok(await f.api('POST', '/api/engines/codex/recheck')).resourceAdmission?.state === 'held', 'observed resource hold');
    const accepted = await f.send(agent.id, 'Exact held message');
    const eventId = accepted.communicationEventId;
    const rows = await receiptViews(f, chat, agent, eventId);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.ok(row);
      assert.equal(row.state, 'queued');
      assert.equal(row.queueWaitReason, 'host_resource_pressure');
      assert.equal(row.eligibility?.state, 'held');
      assert.equal(row.eligibility?.reason, 'host_resource_pressure');
      assert.equal(row.providerAcknowledged, undefined);
    }
    const health=f.ok(await f.api('GET', `/api/conversations/${chat.id}/agent-health`)).agents.find(row=>row.agentId===agent.id);
    assert.equal(health.deliveryQueue?.ready,0);
    assert.ok(health.deliveryQueue.holds.some(hold=>hold.reason==='host_resource_pressure'));
    assert.equal(f.turns.length, 0);
    pressure = false;
    await until(async () => f.ok(await f.api('POST', '/api/engines/codex/recheck')).resourceAdmission?.state !== 'held', 'two healthy resource samples');
    await f.settled(agent.id);
    for (const row of await receiptViews(f, chat, agent, eventId)) assert.equal(row.queueWaitReason, undefined);
    assert.equal(f.turns.length, 1, 'one preserved activation produces one provider turn');
  }, { resourceAdmissionObservation: { platform: 'linux', sample: async () => ({ availableBytes: 8 * 1024 ** 3, memoryFullPercent: pressure ? 50 : 0, ioFullPercent: 0, source: 'linux_host' }) } });
});

test('UI013 a later queued message names its current Run barrier without claiming the earlier turn was its acknowledgement', fixtureTestOptions, async t => {
  await withFixture(t, async f => {
    const chat = await f.createChat('Current Run wait'), agent = await f.createIdleAgent(chat, 'Busy reader');
    await f.hold(agent.id);
    const accepted = await f.send(agent.id, 'Later queued message', { activeRunDelivery: 'queue' });
    for (const row of await receiptViews(f, chat, agent, accepted.communicationEventId)) {
      assert.ok(row); assert.equal(row.state, 'queued'); assert.equal(row.queueWaitReason, 'current_run'); assert.equal(row.providerAcknowledged, undefined); assert.equal(row.executionId, undefined);
    }
    assert.equal(f.turns.length, 1);
  });
});

for (const [stage, cause] of [
  ['interpretation', 'host_pressure'],
  ['interpretation', 'provider_cli_unavailable'],
  ['interpretation', 'provider_refusal'],
  ['interpretation', 'provider_refusal_at_spawn'],
  ['final_admission', 'host_pressure'],
  ['final_admission', 'provider_refusal'],
]) {
  test(`exact activation hold evidence at ${stage} for ${cause}`, fixtureTestOptions, async t => {
    const prefix = '/api/branches/engine';
    const scope = new AsyncLocalStorage();
    const originalDrain = CoordinationV3Scheduler.prototype.drainOnce;
    const originalSnapshot = ResourceAdmission.prototype.snapshot;
    const originalObserve = ResourceAdmission.prototype.observe;
    const originalCapacity = ResourceAdmission.prototype.capacity;
    const originalDenial = EngineAvailabilityStore.prototype.denial;
    const traced = new WeakSet();
    const transitions = [];
    const samples = [];
    let activationId, agentId, store, availability, resources;
    let installed = true, pressured = false, armed = false, injected = false;
    let pendingSample, oracleCalls = 0, nativeOpens = 0, injectedRefusal;
    const refusalAtSpawn = cause === 'provider_refusal_at_spawn';
    let clock = Date.now() - 20_000;
    const record = (boundary, decision, details = {}) => {
      const previous = transitions.findLast(entry => entry.boundary === boundary);
      if ((boundary === 'intake_readiness' || boundary === 'interpretation') &&
          previous?.decision === decision && previous?.reason === details.reason) return;
      const entry = { activationId, boundary, decision, ...details, decidedAt: new Date().toISOString(), monotonicMs: performance.now() };
      transitions.push(entry);
      t.diagnostic(JSON.stringify(entry));
    };
    const sample = () => ({ availableBytes: 8 * 1024 ** 3, memoryFullPercent: pressured ? 50 : 0, ioFullPercent: 0, source: 'linux_host' });
    const denial = available => availability.record({
      engineId: 'codex', available, source: 'operator_probe',
      ...(!available ? { failureCategory: 'unavailable', detail: 'Inert fixture provider outage' } : {}),
    });
    const controls = boundary => ({ boundary, capacities: [] });

    t.mock.method(ResourceAdmission.prototype, 'snapshot', function (...args) {
      const snapshot = originalSnapshot.apply(this, args);
      resources = this;
      const trace = scope.getStore();
      if (trace) trace.resource = snapshot;
      return snapshot;
    });
    t.mock.method(ResourceAdmission.prototype, 'capacity', function (...args) {
      const capacity = originalCapacity.apply(this, args);
      const trace = scope.getStore();
      if (trace?.boundary === 'intake_readiness') trace.capacities.push(capacity);
      return capacity;
    });
    t.mock.method(ResourceAdmission.prototype, 'observe', async function () {
      const observation = await originalObserve.call(this);
      const trace = scope.getStore();
      if (trace?.boundary === 'interpretation' && observation.state === 'held') {
        record('interpretation', 'held', { reason: 'host_pressure', observationAt: observation.observedAt });
      }
      return observation;
    });
    t.mock.method(EngineAvailabilityStore.prototype, 'denial', function (id) {
      availability = this;
      const evidence = originalDenial.call(this, id);
      const trace = scope.getStore();
      if (trace && id === 'codex') {
        trace.refusal = evidence;
        if (trace.boundary === 'interpretation' && evidence) {
          record('interpretation', 'held', { reason: 'provider_refusal', observationAt: evidence.observedAt });
        }
      }
      return evidence;
    });
    t.mock.method(CoordinationV3Scheduler.prototype, 'drainOnce', function () {
      if (!traced.has(this)) {
        traced.add(this);
        const options = this.options;
        const { blockedAgentIds, prepareRunAdmission, revalidateRunAdmission, beginAssistantIntake, onRunLeased } = options;
        options.blockedAgentIds = async () => {
          const trace = controls('intake_readiness');
          const result = await scope.run(trace, blockedAgentIds);
          if (armed && !transitions.some(entry => entry.boundary === 'claim')) {
            if (result === null && trace.capacities.at(-1) === 0) {
              record('intake_readiness', 'held', { reason: 'host_capacity', observationAt: trace.resource?.observedAt });
            } else if ((result === null || result?.includes(agentId)) && trace.cliUnavailable) {
              record('intake_readiness', 'held', { reason: 'cli_missing', observationAt: null });
            } else if ((result === null || result?.includes(agentId)) && trace.refusal) {
              record('intake_readiness', 'held', { reason: 'provider_refusal', observationAt: trace.refusal.observedAt });
            } else if (result !== null && !result?.includes(agentId)) {
              record('intake_readiness', 'allowed');
            }
          }
          return result;
        };
        options.prepareRunAdmission = async excluded => {
          const candidate = await prepareRunAdmission(excluded);
          if (armed && stage === 'final_admission' && candidate === activationId && !injected) {
            injected = true;
            if (cause === 'provider_refusal') denial(false);
            else {
              // The bounded intake wait returned the old sample. Settle that same observation before the final check.
              assert.ok(pendingSample && resources.pending, 'the normal intake observation is still in flight');
              pressured = true;
              pendingSample.resolve(sample());
              await resources.pending;
            }
          }
          return candidate;
        };
        options.revalidateRunAdmission = candidate => {
          const trace = controls('final_admission');
          const allowed = scope.run(trace, () => revalidateRunAdmission(candidate));
          if (armed && candidate === activationId) {
            if (allowed) record('final_admission', 'allowed');
            else if (trace.resource?.state === 'held') {
              record('final_admission', 'held', { reason: 'host_pressure', observationAt: trace.resource.observedAt });
            } else if (trace.refusal) {
              record('final_admission', 'held', { reason: 'provider_refusal', observationAt: trace.refusal.observedAt });
            }
          }
          return allowed;
        };
        options.beginAssistantIntake = (signal, candidate) => {
          if (!armed || stage !== 'interpretation' || candidate !== activationId || injected) {
            return beginAssistantIntake(signal, candidate);
          }
          injected = true;
          if (cause === 'provider_cli_unavailable') installed = false;
          else if (cause === 'provider_refusal') injectedRefusal = denial(false);
          else if (cause === 'host_pressure') {
            pressured = true;
            clock += 2_100;
          }
          const work = scope.run(controls('interpretation'), () => beginAssistantIntake(signal, candidate));
          assert.ok(work, 'the exact selected activation reserved interpretation');
          return work.then(() => {
            const classification = store.sqlite.prepare(`
              SELECT json_extract(payload_json,'$.assistantClassification') evidence
              FROM agent_activations WHERE id=?`).get(activationId).evidence;
            const evidence = JSON.parse(classification);
            assert.equal(evidence.reason, 'provider_unavailable');
            record('interpretation', 'reservation_released', { classification: evidence });
          });
        };
        options.onRunLeased = lease => {
          if (armed && lease.activationIds.includes(activationId)) record('claim', 'claimed', { runId: lease.runId });
          onRunLeased?.(lease);
        };
      }
      return originalDrain.call(this);
    });

    const heldAt = (boundary, reason) => transitions.find(event => event.boundary === boundary && event.decision === 'held' && event.reason === reason);
    const interpreterAdmissions = () => store.sqlite.prepare(`
      SELECT count(*) n FROM host_lifecycle_commits WHERE kind='provider-start-admission'
        AND json_extract(receipt_json,'$.agentId')=? AND json_extract(receipt_json,'$.operation')='assistant-intake'
    `).get(agentId).n;
    const assertHeld = f => {
      assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(activationId).state, 'pending');
      assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(activationId).n, 0);
      assert.equal(f.turns.length, 0);
      assert.equal(nativeOpens, 0);
      assert.equal(oracleCalls, 0, 'a refused interpreter must not start');
      assert.equal(interpreterAdmissions(), 0, 'a refused interpreter must not claim a provider start');
    };

    await withFixture(t, async f => {
      const assistant = stage === 'interpretation';
      const agent = assistant
        ? f.ok(await f.api('POST', '/api/branches/assistant', { initialize: true })).app
        : await f.createIdleAgent(await f.createChat('Exact activation admission'), 'Reader');
      agentId = assistant ? agent.agentId : agent.id;
      f.ok(await f.api('POST', '/api/deployment/drain'));
      assert.ok(availability, 'the Server read its availability store during startup');
      const base = assistant ? prefix : '/api';
      const send = (text, key) => f.api('POST', `${base}/agents/${agentId}/messages`, { text, idempotencyKey: key }).then(f.ok);
      const accepted = await send('Calculate the synthetic rail budget.', 'combined-activation');
      activationId = accepted.deliveryId;
      assert.ok(activationId);
      if (assistant) await send('What is two plus two?', 'combined-later-question');
      if (!assistant && cause === 'host_pressure') denial(false);
      armed = true;
      f.ok(await f.api('POST', '/api/deployment/resume'));
      try {
        if (!assistant && cause === 'host_pressure') {
          await until(() => heldAt('intake_readiness', 'provider_refusal'), 'natural intake sample and provider hold');
          assertHeld(f);
          pendingSample = Promise.withResolvers();
          clock += 2_100;
          denial(true);
        }
        const holdReason = cause === 'provider_cli_unavailable' ? 'cli_missing'
          : cause === 'host_pressure' ? 'host_pressure' : 'provider_refusal';
        const blocked = await until(() => heldAt(stage, holdReason) || oracleCalls > 0, 'exact transition hold');
        assertHeld(f);
        assert.ok(blocked.observationAt || holdReason === 'cli_missing');
        if (injectedRefusal) assert.equal(blocked.observationAt, injectedRefusal.observedAt);
        if (!assistant) {
          const priorIntake = transitions.findLast(entry => entry.boundary === 'intake_readiness' && entry.monotonicMs < blocked.monotonicMs);
          assert.equal(priorIntake?.decision, 'allowed', 'intake passed before readiness changed at the final check');
        }
        if (assistant) {
          await until(() => transitions.some(event => event.boundary === 'interpretation' && event.decision === 'reservation_released'), 'classification reservation released');
          assertHeld(f);
        }
        if (cause === 'host_pressure') {
          await until(() => heldAt('intake_readiness', 'host_capacity'), 'next pass recognizes pressure');
          pressured = false;
          const before = samples.length;
          clock += 2_100;
          await until(() => samples.length === before + 1, 'first healthy sample');
          assertHeld(f);
          clock += 2_100;
        } else if (cause === 'provider_cli_unavailable') {
          await until(() => heldAt('intake_readiness', 'cli_missing'), 'next pass recognizes unavailable CLI');
          installed = true;
        } else {
          await until(() => heldAt('intake_readiness', 'provider_refusal'), 'next pass recognizes provider refusal');
          denial(true);
        }
        await until(() => f.turns.length === 1, 'first native provider turn after release');
        const ids = store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(activationId);
        assert.equal(ids.length, 1);
        const claim = transitions.find(event => event.boundary === 'claim');
        assert.equal(claim.runId, ids[0].run_id);
        const lastAdmission = transitions.findLast(event => event.boundary === 'final_admission');
        const providerStart = transitions.find(event => event.boundary === 'provider_start');
        assert.equal(lastAdmission.decision, 'allowed');
        assert.equal(providerStart.runId, claim.runId);
        assert.ok(blocked.monotonicMs <= lastAdmission.monotonicMs && lastAdmission.monotonicMs <= claim.monotonicMs);
        assert.ok(claim.monotonicMs <= providerStart.monotonicMs);
        assert.equal(nativeOpens, 1);
        assert.equal(f.turns[0].agentId, agentId);
        assert.match(f.turns[0].input.prompt, /Calculate the synthetic rail budget/);
        assert.equal(f.providerProbes.length, 0);
        assert.equal(oracleCalls, 0);
        assert.equal(interpreterAdmissions(), 0);
        const replay = await send('Calculate the synthetic rail budget.', 'combined-activation');
        assert.equal(replay.deliveryId, activationId);
        assert.equal(replay.communicationEventId, accepted.communicationEventId);
      } finally {
        pendingSample?.resolve(sample());
      }
    }, {
      storeFactory: directory => (store = new AgentStore(directory)),
      schedulerMaxConcurrentRuns: 1,
      providerInstalled: () => {
        const trace = scope.getStore();
        if (!installed && trace) {
          trace.cliUnavailable = true;
          if (trace.boundary === 'interpretation') record('interpretation', 'held', { reason: 'cli_missing', observationAt: null });
        }
        return installed;
      },
      onProviderOpen: ({ agentId: openedAgent }) => { if (armed && openedAgent === agentId) nativeOpens++; },
      providerRunPlan: ({ agentId: startedAgent }) => {
        if (armed && startedAgent === agentId) record('provider_start', 'started', {
          runId: transitions.find(event => event.boundary === 'claim')?.runId,
        });
        return { hold: true, output: false };
      },
      assistantIntakeOracle: async ({ beforeRuntimeSpawn }) => {
        if (refusalAtSpawn) {
          await Promise.resolve();
          injectedRefusal = denial(false);
          beforeRuntimeSpawn();
        }
        oracleCalls++;
        record('interpretation', 'oracle_started', { observationAt: injectedRefusal?.observedAt });
        return '{"kind":"conversation"}';
      },
      resourceAdmissionObservation: {
        platform: 'linux',
        now: () => clock,
        sample: async () => {
          samples.push(clock);
          if (pendingSample && !injected) return pendingSample.promise;
          return sample();
        },
      },
    });
  });
}
