import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AgentStore, BranchStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { independentWorkflowRefreshProof } from '../../apps/server/dist/independent-workflow-refresh.js';
import { LocalMemoryService, localMemoryFor } from '../../apps/server/dist/local-memory.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { ProviderProcessAuthority } from '../../apps/server/dist/provider-process-authority.js';
import { CodexAppServerSession } from '../../packages/engines/dist/index.js';
import { inertCodex } from '../shared/inert-codex.mjs';
import { ownedChroma } from '../memory/portability-fixture.mjs';

for (const position of ['origin', 'middle']) test(`an independently recovered native thread can receive another instruction after a canceled ${position} turn`, { timeout: 60000 }, async t => {
  let store, native;
  const prepareProof = LocalMemoryService.prototype.prepareRetainedInputProof;
  const proofs = [];
  t.mock.method(LocalMemoryService.prototype, 'prepareRetainedInputProof', async function (input) {
    const proof = await prepareProof.call(this, input);
    proofs.push({ input, status: proof.status, current: proof.isCurrent() });
    return proof;
  });

  await withFixture(t, async f => {
    const chat = await f.createChat('Interrupted retained thread');
    const agent = await f.createIdleAgent(chat, 'Synthetic Worker');
    const earlierTurns = position === 'middle' ? 1 : 0;
    const turns = async () => (await native.requests()).filter(x => x.method === 'turn/start').slice(earlierTurns);
    const allRows = () => store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token').all(agent.id);
    const rows = () => allRows().slice(earlierTurns);
    const usageSequence = () => store.sqlite.prepare("SELECT coalesce(max(seq),0) FROM events WHERE agent_id=? AND type='context_usage'").pluck().get(agent.id);
    const finishMeasuredTurn = async text => {
      const before = usageSequence();
      await native.sendWorkResult('Synthetic context occupancy.');
      await until(() => usageSequence() > before, 'current provider context usage');
      await native.sendTool('ponderosa_message', { text });
    };
    if (earlierTurns) {
      await f.send(agent.id, 'Earlier completed instruction.');
      await until(() => allRows()[0]?.prompt_injection_state === 'injected', 'earlier injected turn');
      await finishMeasuredTurn('Earlier instruction completed.');
      await until(() => allRows()[0]?.status === 'completed', 'earlier turn completion');
    }

    await f.send(agent.id, 'Original synthetic instruction.');
    await until(async () => (await turns()).length === 1 && rows()[0]?.prompt_injection_state === 'injected', 'original injected turn');
    const origin = rows()[0];
    f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: origin.id, idempotencyKey: randomUUID() }));
    await until(() => rows()[0]?.status === 'cancelled', 'original cancellation');
    f.ok(await f.api('POST', `/api/conversations/${chat.id}/direct-messages`, {
      text: 'Independent synthetic follow-up.', idempotencyKey: randomUUID(), recipients: [{ agentId: agent.id }], activeRunDelivery: 'queue',
    }));
    await until(async () => (await turns()).length === 2, 'independent follow-up');
    await finishMeasuredTurn('Independent follow-up completed.');
    await until(() => rows()[1]?.status === 'completed', 'follow-up completion');
    const source = rows()[1];
    assert.equal(source.provider_session_id, origin.provider_session_id);
    assert.ok(store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations x JOIN activation_sources a ON a.activation_id=x.activation_id
      WHERE x.run_id=? AND a.source_kind='interrupted_provider_switch' AND a.source_id=?`).get(source.id, origin.id));
    await f.reopen();

    f.ok(await f.api('POST', `/api/conversations/${chat.id}/direct-messages`, {
      text: 'Second independent synthetic follow-up.', idempotencyKey: randomUUID(), recipients: [{ agentId: agent.id }], activeRunDelivery: 'queue',
    }));
    await until(async () => (await turns()).length === 3 || rows()[2]?.status === 'failed', 'second follow-up admission or failure');
    assert.equal((await turns()).length, 3, JSON.stringify({ proofs, row: rows()[2]?.status }));
    await finishMeasuredTurn('Second follow-up completed.');
    await until(() => rows()[2]?.status === 'completed', 'second follow-up completion');
    assert.equal(rows()[2].provider_session_id, origin.provider_session_id);
    assert.equal(rows()[0].status, 'cancelled');
    if (earlierTurns) assert.equal(proofs.at(-1)?.input.originRunId, allRows()[0].id);
    assert.equal(proofs.at(-1)?.status, 'valid');
    assert.equal(proofs.at(-1)?.current, true);

    const memory = localMemoryFor(f.app);
    const input = { ...proofs.at(-1).input, sourceRunId: rows()[2].id, currentRunId: randomUUID() };
    const proof = await memory.prepareRetainedInputProof(input);
    assert.equal(proof.isCurrent(), true);
    const transitionArgs = [input.agentId, input.chatId, input.sessionId, input.originRunId, input.sourceRunId];
    const authorization = memory.transitionAuthorization(...transitionArgs);
    assert.ok(authorization, 'settings preflight accepts the same proven canceled turn after restart');
    const validateArgs = [input.agentId, input.chatId, input.originRunId, input.sourceRunId, input.sourceRunId, authorization.signature];
    assert.equal(await memory.validateTransitionReads(...validateArgs), true);

    store.sqlite.exec('SAVEPOINT interrupted_origin');
    try {
      store.sqlite.prepare('UPDATE memory_exposure_runs SET attempted=1 WHERE run_id=?').run(origin.id);
      assert.equal(proof.isCurrent(), false, 'a memory attempt invalidates the recovered origin');
      assert.equal((await memory.prepareRetainedInputProof(input)).status, 'unavailable');
      assert.equal(memory.transitionAuthorization(...transitionArgs), undefined);
      assert.equal(memory.transitionAuthorizationStillValid(...validateArgs), false);
    } finally {
      store.sqlite.exec('ROLLBACK TO interrupted_origin; RELEASE interrupted_origin');
    }

    store.sqlite.exec('SAVEPOINT interrupted_recovery');
    try {
      store.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='interrupted_provider_switch' AND source_id=?").run(origin.id);
      assert.equal(proof.isCurrent(), false, 'a missing exact recovery link fences the session');
      assert.equal((await memory.prepareRetainedInputProof(input)).status, 'unavailable');
      assert.equal(memory.transitionAuthorization(...transitionArgs), undefined);
      assert.equal(memory.transitionAuthorizationStillValid(...validateArgs), false);
    } finally {
      store.sqlite.exec('ROLLBACK TO interrupted_recovery; RELEASE interrupted_recovery');
    }
    if (earlierTurns) {
      store.sqlite.exec('SAVEPOINT mixed_legacy_lineage');
      try {
        store.sqlite.prepare('DELETE FROM memory_exposure_runs WHERE run_id=?').run(allRows()[0].id);
        const legacy = await memory.prepareRetainedInputProof(input);
        assert.equal(legacy.status, 'unknown');
        assert.equal(legacy.isCurrent(), true);
        const receipt = store.sqlite.prepare('SELECT authorization_hash FROM memory_exposure_runs WHERE run_id=?').get(origin.id);
        store.sqlite.prepare('UPDATE memory_exposure_runs SET authorization_hash=? WHERE run_id=?').run('invalid',origin.id);
        assert.equal(legacy.isCurrent(), false, 'a malformed canceled-turn receipt invalidates legacy fallback');
        assert.equal((await memory.prepareRetainedInputProof(input)).status, 'unavailable');
        store.sqlite.prepare('UPDATE memory_exposure_runs SET authorization_hash=? WHERE run_id=?').run(receipt.authorization_hash,origin.id);
        store.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='interrupted_provider_switch' AND source_id=?").run(origin.id);
        assert.equal(legacy.isCurrent(), false, 'legacy fallback must recheck the later canceled turn');
        const invalid = await memory.prepareRetainedInputProof(input);
        assert.equal(invalid.status, 'unavailable');
        assert.equal(invalid.isCurrent(), false);
      } finally {
        store.sqlite.exec('ROLLBACK TO mixed_legacy_lineage; RELEASE mixed_legacy_lineage');
      }

      f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, { model: 'fixture-next' }));
      const coordination = new CoordinationV3Store(store.sqlite);
      const branches = new BranchStore(store.sqlite, coordination);
      const instruction = 'Return the original held Profile result.';
      const branch = branches.deploy({
        chatId: chat.id, idempotencyKey: 'retained-profile',
        definition: { schema: 'ponderosa.branch.v1', name: 'Retained Profile', trigger: { kind: 'manual' }, entry: 'profile',
          steps: [{ id: 'profile', kind: 'agent', target: { kind: 'persistent_organization', ref: 'profile' }, instructions: instruction }],
          controls: [], edges: [], policy: { maxConcurrentExecutions: 1, maxPathInstances: 1, maxStepInvocations: 1, failure: { action: 'stop' } } },
        bindings: { agents: { profile: agent.id }, directories: {} },
      });
      const execution = branches.accept(branch.id, 'original-profile', '');
      branches.advance();
      const { requestId } = branches.detail(execution.id).attempts[0];
      const { activation_id: activationId } = store.sqlite.prepare(
        "SELECT activation_id FROM activation_sources WHERE source_kind='request' AND source_id=?").get(requestId);
      const oldFingerprint = 'a'.repeat(64);
      const hold = () => coordination.holdSettingsTransitionReservation({
        projectId: chat.projectId, agentId: agent.id, activationId, fingerprint: oldFingerprint,
      });
      assert.equal(hold(), true);
      const retry = { projectId: chat.projectId, requestId, expectedActivationId: activationId,
        expectedHold: oldFingerprint, idempotencyKey: 'accepted-profile-retry' };
      assert.deepEqual(coordination.retryHeldSettingsTransitionRequest(retry), {
        accepted: true, replayed: false, activationId, targetAgentId: agent.id,
      });
      // Persist the shape left by the old preflight after the retry receipt.
      assert.equal(hold(), true);
      const attached = () => store.sqlite.prepare(
        'SELECT run_id,consumed_at FROM scheduler_run_activations WHERE activation_id=?').all(activationId);
      assert.deepEqual(attached(), []);
      assert.ok(store.acceptedProviderSessionContextUsage(agent.id), 'settings handoff has a current measured context boundary');
      await f.reopen();
      const handoff = await until(async () => (await turns())[3], 'retained settings handoff', 7000).catch(async error => {
        const notices = f.ok(await f.api('GET', '/api/notifications')).items.filter(item => item.agentId === agent.id);
        const sources = store.sqlite.prepare('SELECT source_kind FROM activation_sources WHERE activation_id=?').pluck().all(activationId);
        const transfers = store.sqlite.prepare('SELECT state,last_error FROM context_rollovers WHERE agent_id=?').all(agent.id);
        throw new Error(JSON.stringify({ sources, attached: attached(), transfers, notices: notices.map(item => item.body) }), { cause: error });
      });
      assert.equal(handoff.params.threadId, source.provider_session_id);
      assert.ok(!JSON.stringify(handoff).includes(instruction));
      await native.sendAnswer('Synthetic prior work is retained.');
      const replacement = await until(async () => (await turns())[4], 'verified replacement context', 15000);
      assert.equal(replacement.params.model, 'fixture-next');
      await native.sendAnswer('Synthetic replacement context received.');
      const profile = await until(async () => (await turns())[5], 'original held Profile Request', 15000);
      assert.ok(JSON.stringify(profile).includes(instruction));
      await native.sendTool('ponderosa_update_request', { text: 'Original Profile result delivered.' });
      await until(() => attached().length === 1 && attached()[0].consumed_at, 'original activation consumed');
      const reopened = new CoordinationV3Store(store.sqlite);
      assert.equal(reopened.retryHeldSettingsTransitionRequest(retry).replayed, true);
      assert.equal(reopened.getRequest(requestId).state, 'completed');
      assert.equal(attached().length, 1);
      assert.equal(rows()[0].status, 'cancelled');
    }
  }, {
    storeFactory: root => (store = new AgentStore(root)),
    nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    localMemoryForRoot: async root => ({
      chromaUrl: await ownedChroma(),
      collectionPrefix: 'interrupted_' + randomUUID().replaceAll('-', ''),
      modelDir: process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,
      stateDirectory: path.join(root, 'memory-policy'),
      provision: true,
    }),
  });
});

async function exerciseMeasuredRefresh(t, race) {
  let store, native, refuseNextOrdinaryRun = false, changePolicy;
  let refusal, oldRuntimeExit, pauseTurn = false;
  let exitReached = false, turnReached = false;
  const releaseExit = Promise.withResolvers();
  const releaseTurn = Promise.withResolvers();
  const terminateRun = ProviderProcessAuthority.prototype.terminateRun;
  if (race.endsWith('during exit')) t.mock.method(ProviderProcessAuthority.prototype, 'terminateRun', async function (runId) {
    if (oldRuntimeExit === runId) {
      exitReached = true;
      await releaseExit.promise;
    }
    return terminateRun.call(this, runId);
  });
  const validateBilling = CodexAppServerSession.prototype.validateBillingMode;
  if (race.endsWith('after lease')) t.mock.method(CodexAppServerSession.prototype, 'validateBillingMode', async function () {
    if (pauseTurn) {
      turnReached = true;
      await releaseTurn.promise;
    }
    return validateBilling.call(this);
  });
  const requestRollover = CoordinationV3Store.prototype.requestContextRollover;
  t.mock.method(CoordinationV3Store.prototype, 'requestContextRollover', function (input) {
    try { return requestRollover.call(this, input); }
    catch (error) {
      if (input.canonicalOnlyRefresh?.afterFailedHandoff) refusal = error.message;
      throw error;
    }
  });
  const prepareProof = LocalMemoryService.prototype.prepareRetainedInputProof;
  t.mock.method(LocalMemoryService.prototype, 'prepareRetainedInputProof', async function (input) {
    if (refuseNextOrdinaryRun && input.currentRunId !== input.sourceRunId) {
      refuseNextOrdinaryRun = false;
      return { status: 'unavailable', isCurrent: () => false };
    }
    const proof = await prepareProof.call(this, input);
    if (input.currentRunId === input.sourceRunId && changePolicy) await changePolicy();
    return proof;
  });

  await withFixture(t, async f => {
    const chat = await f.createChat('Guarded historical recovery');
    const agent = await f.createIdleAgent(chat, 'Original synthetic owner');
    const turns = async () => (await native.requests()).filter(x => x.method === 'turn/start');
    const rows = () => store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token').all(agent.id);
    const delivery = id => store.sqlite.prepare('SELECT * FROM agent_activations WHERE id=?').get(id);
    const attachments = id => store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(id);
    const queue = async (text, activeRunDelivery = 'queue') => {
      f.ok(await f.api('POST', `/api/conversations/${chat.id}/direct-messages`, {
        text, idempotencyKey: randomUUID(), recipients: [{ agentId: agent.id }], activeRunDelivery,
      }));
      return store.sqlite.prepare(`SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message'
        AND json_extract(payload_json, '$.communication.text')=?`).get(agent.id, text).id;
    };

    await f.send(agent.id, 'Initial synthetic preparation.');
    await until(async () => (await turns()).length === 1 && rows()[0]?.prompt_injection_state === 'injected', 'initial turn injected');
    const origin = rows()[0];
    f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: origin.id, idempotencyKey: randomUUID() }));
    await until(() => rows()[0]?.status === 'cancelled', 'origin cancelled');
    await queue('Independently authorized prior follow-up.');
    await until(async () => (await turns()).length === 2 || rows()[1]?.status === 'failed', 'same-thread recovery turn');
    assert.equal((await turns()).length, 2, JSON.stringify(rows()[1]));
    await native.sendWorkResult('Synthetic measured context.');
    await until(() => store.sqlite.prepare("SELECT 1 FROM events WHERE agent_id=? AND type='context_usage'").get(agent.id), 'context measurement');
    await native.sendTool('ponderosa_message', { text: 'Canonical prior follow-up reply.' });
    await until(() => rows()[1]?.status === 'completed', 'completed recovered source');
    const source = rows()[1];
    assert.equal(source.provider_session_id, origin.provider_session_id);
    assert.ok(store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations x JOIN activation_sources a ON a.activation_id=x.activation_id
      WHERE x.run_id=? AND a.source_kind='interrupted_provider_switch' AND a.source_id=?`).get(source.id, origin.id));
    assert.ok(store.acceptedProviderSessionContextUsage(agent.id) || store.acceptedProviderSessionInputEstimate(agent.id));

    refuseNextOrdinaryRun = true;
    const older = await queue('Older historical delivery to settle.');
    await until(() => delivery(older).state === 'retry_pending' && attachments(older).length === 1, 'older failed uninjected delivery');
    assert.equal(rows().find(row => row.id === attachments(older)[0].run_id).prompt_injection_state, 'not_injected');
    const policyUrl = `/api/agents/${agent.id}/capabilities`;
    f.ok(await f.api('PUT', policyUrl, { revision: 0, restrictedCapabilityIds: ['browser.interact'] }));
    const freshText = 'EXACT_NEW_GUARDED_CONTINUATION';
    const newer = await queue(freshText);
    await until(() => store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'").get(newer), 'newer delivery held');
    assert.deepEqual(attachments(newer), []);

    const compactUrl = `/api/agents/${agent.id}/compact`;
    const failed = f.ok(await f.api('POST', compactUrl, {}));
    assert.equal(failed.mode, 'durable_rollover');
    const readRollover = id => store.sqlite.prepare('SELECT * FROM context_rollovers WHERE id=?').get(id);
    await until(() => readRollover(failed.rolloverId)?.state === 'failed', 'incompatible old handoff failed');
    assert.equal((await turns()).length, 2, 'old handoff reached no native turn');
    assert.equal(readRollover(failed.rolloverId).handoff_event_id, null);
    const priorResumes = (await native.requests()).filter(x => x.method === 'thread/resume').length;

    const review = async () => {
      const queued = f.ok(await f.api('GET', `/api/agents/${agent.id}/queued-messages`)).find(item => item.deliveryId === newer);
      assert.match(queued.canonicalRefreshDeliverySha256, /^[a-f0-9]{64}$/);
      assert.match(queued.canonicalRefreshPolicySha256, /^[a-f0-9]{64}$/);
      return { expectedDeliverySha256: queued.canonicalRefreshDeliverySha256, expectedPolicySha256: queued.canonicalRefreshPolicySha256 };
    };
    const refresh = {
      mode: 'canonical_refresh', expectedSessionId: source.provider_session_id, expectedSourceRunId: source.id,
      expectedSourceFence: source.fencing_token, failedRolloverId: failed.rolloverId, continuationActivationId: newer,
      ...await review(),
    };
    assert.equal((await f.api('POST', compactUrl, refresh)).status, 409, 'older attached delivery blocks retirement');
    assert.equal(store.resumeSessionState(agent.id).sessionId, source.provider_session_id);
    const olderAttempt = attachments(older)[0].run_id;
    const olderObligation = () => store.sqlite.prepare('SELECT state FROM required_reply_obligations WHERE run_id=? AND source_activation_id=?')
      .get(olderAttempt, older).state;
    const cancellation = { idempotencyKey: randomUUID() };
    const cancelUrl = `/api/agents/${agent.id}/queued-messages/${older}/cancel`;
    // Contrary submission evidence must keep the obligation open even when
    // the operator cancels the queued retry.
    const submission = store.sqlite.prepare('UPDATE scheduler_prompt_injections SET submitted_at=? WHERE run_id=?');
    submission.run(new Date().toISOString(), olderAttempt);
    f.ok(await f.api('POST', cancelUrl, cancellation));
    assert.equal(olderObligation(), 'retried');
    assert.equal((await f.api('POST', compactUrl, refresh)).status, 409);
    submission.run(null, olderAttempt);
    f.ok(await f.api('POST', cancelUrl, cancellation));
    assert.equal(olderObligation(), 'cancelled');
    assert.equal(delivery(older).state, 'cancelled');
    assert.equal(attachments(older).length, 1, 'old attempt remains in the audit');
    const preserved = delivery(newer);
    const authoredEvents = [older, newer].map(id => {
      const eventId = JSON.parse(delivery(id).payload_json).communication.eventId;
      return store.getCommunicationEvent(chat.projectId, eventId);
    });

    assert.equal((await f.api('POST', compactUrl, { ...refresh, expectedSourceFence: source.fencing_token + 1 })).status, 409);
    assert.equal((await f.api('POST', compactUrl, { ...refresh, continuationActivationId: older })).status, 409);
    const handoffRun = store.sqlite.prepare(`SELECT attached.run_id FROM activation_sources source
      JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
      WHERE source.source_kind='context_rollover' AND source.source_id=?`).get(failed.rolloverId).run_id;
    submission.run(new Date().toISOString(), handoffRun);
    assert.equal((await f.api('POST', compactUrl, refresh)).status, 409, 'unsettled handoff evidence fences canonical retirement');
    submission.run(null, handoffRun);
    store.sqlite.prepare('UPDATE memory_exposure_runs SET attempted=1 WHERE run_id=?').run(origin.id);
    assert.equal((await f.api('POST', compactUrl, refresh)).status, 409, 'invalidated memory proof blocks retirement');
    store.sqlite.prepare('UPDATE memory_exposure_runs SET attempted=0 WHERE run_id=?').run(origin.id);
    if (race === 'no concurrent change') {
      changePolicy = async () => {
        changePolicy = undefined;
        f.ok(await f.api('PUT', policyUrl, { revision: 1, restrictedCapabilityIds: ['browser.interact', 'files.import_host'] }));
      };
      assert.equal((await f.api('POST', compactUrl, refresh)).status, 409, 'policy drift blocks retirement');
      f.ok(await f.api('PUT', policyUrl, { revision: 2, restrictedCapabilityIds: ['browser.interact'] }));
      assert.equal((await f.api('POST', compactUrl, refresh)).status, 409, 'policy change then revert invalidates the review');
      Object.assign(refresh, await review());
    }

    const duringExit = race.endsWith('during exit');
    if (duringExit) oldRuntimeExit = source.id;
    if (race.endsWith('after lease')) pauseTurn = true;
    refusal = undefined;
    const inFlight = f.api('POST', compactUrl, refresh);
    if (duringExit) {
      try {
        await until(() => exitReached, 'guarded old runtime exit');
        assert.equal(store.resumeSessionState(agent.id), undefined, 'old accepted session is already cleared');
        assert.deepEqual(attachments(newer), []);
        if (race === 'edit during exit') {
          f.ok(await f.api('PATCH', `/api/agents/${agent.id}/queued-messages/${newer}`, {
            text: 'EDITED_UNREVIEWED_CONTINUATION', idempotencyKey: randomUUID(),
          }));
          assert.notEqual(delivery(newer).payload_json, preserved.payload_json);
        } else if (race === 'policy during exit') {
          f.ok(await f.api('PUT', policyUrl, { revision: 1, restrictedCapabilityIds: [] }));
        } else {
          store.sqlite.prepare("UPDATE context_rollovers SET state='session_retiring' WHERE id=?").run(failed.rolloverId);
        }
      } finally {
        releaseExit.resolve();
      }
    }
    const response = await inFlight;
    if (duringExit) {
      assert.equal(response.status, 409);
      assert.deepEqual(attachments(newer), []);
      assert.equal((await turns()).length, 2);
      return;
    }
    assert.equal(response.status, 200, refusal ?? JSON.stringify(response.body));
    const result = response.body;
    assert.equal(result.mode, 'canonical_refresh');
    assert.equal(readRollover(result.rolloverId).completion_reason, 'no_continuation_required');
    assert.equal(readRollover(failed.rolloverId).state, 'failed');
    if (race.endsWith('after lease')) {
      let targetRun;
      try {
        await until(() => attachments(newer).length === 1 && turnReached, 'asynchronous native turn admission');
        targetRun = attachments(newer)[0].run_id;
        assert.equal((await turns()).length, 2);
        if (race === 'attachment after lease') {
          const revised = JSON.parse(delivery(newer).payload_json);
          revised.dispatch.recipients[0].attachments = [{ id: 'unreviewed-synthetic-attachment' }];
          // A queued-edit API would refuse a leased delivery. Simulate a
          // concurrent attachment revision at the durable intake boundary.
          store.sqlite.prepare('UPDATE agent_activations SET payload_json=? WHERE id=?').run(JSON.stringify(revised), newer);
          assert.equal(revised.communication.text, freshText);
        } else if (race === 'competing activation after lease') {
          const competing = await queue('Competing synthetic activation', 'steer');
          assert.deepEqual(attachments(competing), []);
        } else {
          store.sqlite.prepare('DELETE FROM agent_conversation_memberships WHERE agent_id=? AND conversation_id=?').run(agent.id, chat.id);
        }
      } finally {
        releaseTurn.resolve();
      }
      await until(() => rows().find(row => row.id === targetRun)?.status === 'failed', 'guarded admission refusal');
      assert.equal(store.sqlite.prepare("SELECT submitted_at FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'").get(targetRun).submitted_at, null);
      assert.equal((await turns()).length, 2);
      assert.equal(attachments(newer).length, 1);
      assert.equal(new CoordinationV3Store(store.sqlite).peekNextRunnable(), undefined);
      return;
    }
    await until(async () => (await turns()).length === 3, 'preserved continuation dispatches in fresh native thread');
    const [first, recovered, next] = await turns();
    assert.equal(first.params.threadId, recovered.params.threadId);
    assert.notEqual(next.params.threadId, first.params.threadId);
    assert.equal(JSON.stringify(next.params.input).split(freshText).length - 1, 1);
    assert.match(JSON.stringify(next.params.input), /Canonical prior follow-up reply/);
    const currentInstruction = next.params.input[0].text.split('[CURRENT REQUEST | USER CONTENT]').at(-1).trim();
    assert.equal(currentInstruction, freshText, 'only the new delivery is an active instruction');
    assert.equal((await native.requests()).filter(x => x.method === 'thread/resume').length, priorResumes);
    const run = attachments(newer);
    assert.equal(run.length, 1);
    const packet = store.getProviderInput(run[0].run_id, true);
    const contract = packet.sourceManifest.normalRuntimeContract;
    assert.ok(contract.capabilityRestrictions.restrictedCapabilityIds.includes('browser.interact'));
    assert.ok(contract.dynamicTools.some(tool => tool.name === 'ponderosa_browser_inspect'));
    assert.ok(!contract.dynamicTools.some(tool => /^ponderosa_browser_(act|navigate|upload)$/.test(tool.name)));
    assert.equal(delivery(newer).payload_json, preserved.payload_json);
    assert.equal(store.getAgent(agent.id).conversationId, chat.id);
    for (const event of authoredEvents) assert.deepEqual(store.getCommunicationEvent(chat.projectId, event.eventId), event);
    await native.sendWorkResult('Synthetic fresh context occupancy.');
    await native.sendTool('ponderosa_message', { text: 'Canonical guarded continuation reply.' });
    await until(() => rows().find(row => row.id === run[0].run_id)?.status === 'completed', 'fresh continuation completed');
    assert.equal((await turns()).length, 3);
    assert.equal(attachments(newer).length, 1);
    const followUp = await queue('Independent synthetic work after acknowledgement.');
    await until(async () => (await turns()).length === 4, 'next independent work after the guarded receipt');
    assert.equal((await turns())[3].params.threadId, next.params.threadId);
    await native.sendTool('ponderosa_message', { text: 'Independent work completed.' });
    await until(() => rows().find(row => row.id === attachments(followUp)[0]?.run_id)?.status === 'completed',
      'independent work completed');
  }, {
    storeFactory: root => (store = new AgentStore(root)),
    nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    localMemoryForRoot: async root => ({
      chromaUrl: await ownedChroma(),
      collectionPrefix: 'canonical_refresh_' + randomUUID().replaceAll('-', ''),
      modelDir: process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,
      stateDirectory: path.join(root, 'memory-policy'),
      provision: true,
    }),
  });
}

for (const race of [
  'no concurrent change', 'edit during exit', 'policy during exit', 'unrelated cleanup during exit',
  'attachment after lease', 'competing activation after lease', 'stale scope after lease',
]) {
  test(`measured canonical refresh with ${race}`, { timeout: 60000 }, t => exerciseMeasuredRefresh(t, race));
}

for (const loseConsumption of [false, true]) test(
  loseConsumption ? 'independent native Branch Request holds when consumption proof changes before write'
    : 'an independent native Branch Request starts fresh across a historical unknown turn',
  { timeout: 60000 }, async t => {
  let store, native;
  await withFixture(t, async f => {
    const chat = await f.createChat('Independent Branch work');
    const agent = await f.createIdleAgent(chat, 'Native Branch worker');
    const instruction = 'Independent current workflow instruction.';
    const priorInput = 'UNRESOLVED-OLD-WORKFLOW-INPUT';
    const privateHistory = 'PRIVATE-HISTORY-FROM-OLD-GENERATION';
    const roomHistory = 'ROOM-HISTORY-FROM-OLD-GENERATION';
    const oldOutput = 'UNVERIFIED-OLD-PROVIDER-OUTPUT';
    const graph = {
      schema: 'ponderosa.branch.v1', name: 'Independent Branch', trigger: { kind: 'manual' }, entry: 'work',
      steps: [{ id: 'work', kind: 'agent', target: { kind: 'persistent_organization', ref: 'worker' }, instructions: instruction }],
      controls: [], edges: [], policy: { maxConcurrentExecutions: 1, maxPathInstances: 1, maxStepInvocations: 1, failure: { action: 'stop' } },
    };
    const branchStore = () => new BranchStore(store.sqlite, new CoordinationV3Store(store.sqlite));
    const newRequest = (branchId, key, input) => {
      const branches = branchStore();
      const execution = branches.accept(branchId, key, input);
      branches.advance();
      return { execution, requestId: branches.detail(execution.id).attempts[0].requestId };
    };
    const runs = () => store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token').all(agent.id);
    const turns = async () => (await native.requests()).filter(request => request.method === 'turn/start');
    const branch = branchStore().deploy({ chatId: chat.id, idempotencyKey: 'independent-workflow', definition: graph,
      bindings: { agents: { worker: agent.id }, directories: {} } });
    const prior = newRequest(branch.id, 'prior', priorInput);
    const original = await until(() => runs().find(run => run.prompt_injection_state === 'injected'), 'acknowledged original Branch turn');
    const root = store.sqlite.prepare('SELECT pid FROM provider_process_authority WHERE run_id=?').get(original.id);
    assert.ok(root, 'fixture native process is registered');
    await native.sendPartialAnswer(oldOutput);
    await until(() => store.sqlite.prepare(`SELECT 1 FROM events WHERE agent_id=? AND type IN ('text','command','work_start','tool_result')
      AND json_extract(payload_json,'$.executionId')=? AND instr(payload_json,?)>0`).get(agent.id,original.id,oldOutput), 'old output in Work log');
    process.kill(root.pid, 'SIGKILL');
    await until(() => runs()[0]?.status === 'outcome_unknown', 'uncertain original turn');
    await f.reopen();
    await until(() => !store.sqlite.prepare('SELECT 1 FROM provider_process_authority WHERE run_id=?').get(original.id), 'old provider exit');
    branchStore().cancel(prior.execution.id);
    await until(() => branchStore().detail(prior.execution.id).execution.state === 'canceled', 'earlier Branch cancellation');

    await f.send(agent.id, privateHistory);
    await until(() => runs()[1]?.prompt_injection_state === 'injected', 'independent same-session turn');
    await native.sendWorkResult('Independent turn has a measured boundary.');
    await native.sendTool('ponderosa_message', { text: 'Independent turn completed.' });
    await until(() => runs()[1]?.status === 'completed', 'completed follow-up in old generation');
    assert.equal(runs()[1].provider_session_id, original.provider_session_id);
    assert.ok(store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id
      WHERE attached.run_id=? AND source.source_kind='interrupted_provider_switch' AND source.source_id=?`).get(runs()[1].id, original.id));
    f.ok(await f.api('POST', `/api/conversations/${chat.id}/messages`, { text: roomHistory, idempotencyKey: randomUUID() }));
    f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, { model: 'fixture-next' }));
    await f.reopen();
    const before = (await turns()).length;
    const next = newRequest(branch.id, 'next', 'VERIFIED-CURRENT-INPUT');
    const activation = store.sqlite.prepare("SELECT activation_id AS id FROM activation_sources WHERE source_kind='request' AND source_id=?").get(next.requestId);
    const attachment = () => store.sqlite.prepare('SELECT run_id,consumed_at FROM scheduler_run_activations WHERE activation_id=?').all(activation.id);
    const coordination = new CoordinationV3Store(store.sqlite);
    const oldFingerprint = 'a'.repeat(64);
    assert.equal(coordination.holdSettingsTransitionReservation({
      projectId:chat.projectId,agentId:agent.id,activationId:activation.id,fingerprint:oldFingerprint,
    }), true);
    const proof = () => independentWorkflowRefreshProof(store,coordination,activation.id,original.provider_session_id);
    assert.ok(proof());
    const rejects = (sql, args, label) => {
      store.sqlite.exec('SAVEPOINT corrupt_evidence');
      try {
        store.sqlite.prepare(sql).run(...args);
        assert.equal(proof(), undefined, label);
      } finally { store.sqlite.exec('ROLLBACK TO corrupt_evidence; RELEASE corrupt_evidence'); }
    };
    rejects("UPDATE branch_executions SET state='waiting' WHERE id=?", [prior.execution.id], 'older execution still active');
    rejects("INSERT INTO activation_sources VALUES(?,'request_update',?)", [activation.id,prior.requestId], 'inherited callback');
    rejects("UPDATE coordination_requests SET payload_json=json_set(payload_json,'$.input','unproven input') WHERE id=?", [next.requestId], 'unproven input');
    rejects("UPDATE coordination_requests SET origin_run_id=? WHERE id=?", [original.id,next.requestId], 'request depends on old run');
    rejects(`INSERT INTO provider_process_authority(id,worker_id,purpose,project_id,agent_id,run_id,pid,pgid,birth_marker,created_at)
      VALUES ('held-old-process','fixture','provider',?,?,?,123,123,'fixture',?)`,
    [chat.projectId,agent.id,original.id,new Date().toISOString()], 'old process still has authority');
    rejects("INSERT INTO prompt_injection_members SELECT ?,id FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'", [activation.id,original.id], 'prior injection already contains this activation');
    let refusedRunId;
    if (loseConsumption) {
      const startTurn = CodexAppServerSession.prototype.startTurn;
      t.mock.method(CodexAppServerSession.prototype, 'startTurn', function (input) {
        assert.equal(typeof input.beforeSubmit, 'function', 'the executor forwarded the native write guard');
        return startTurn.call(this, { ...input, beforeSubmit: () => {
          const changed = store.sqlite.prepare(`UPDATE scheduler_run_activations SET consumed_at=NULL
            WHERE run_id=? AND activation_id IN (SELECT activation_id FROM activation_sources
              WHERE source_kind='interrupted_provider_switch' AND source_id=?)`).run(runs()[1].id, original.id);
          assert.equal(changed.changes, 1);
          refusedRunId = attachment()[0].run_id;
          try { input.beforeSubmit(); } catch (error) {
            assert.match(error.message, /independent workflow evidence changed/i);
            assert.equal(store.sqlite.prepare("SELECT state FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'")
              .pluck().get(refusedRunId), 'pending');
            throw error;
          }
        } });
      });
    }
    assert.deepEqual(attachment(), []);
    await f.reopen();
    if (loseConsumption) {
      await until(() => refusedRunId && store.sqlite.prepare(`SELECT 1 FROM agent_activations a JOIN activation_sources source
        ON source.activation_id=a.id AND source.source_kind='settings_transition_reservation_wait'
        WHERE a.id=? AND a.state='retry_pending'`).get(activation.id) &&
        store.sqlite.prepare("SELECT status FROM scheduler_runs WHERE id=?").pluck().get(refusedRunId)==='failed',
      'uninjected claim returned to the held activation');
      const attempt = store.sqlite.prepare("SELECT submitted_at,acknowledged_at,provider_turn_id FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'").get(refusedRunId);
      assert.deepEqual(attempt, { submitted_at: null, acknowledged_at: null, provider_turn_id: null });
      assert.ok(store.getProviderInput(refusedRunId), 'the prepared packet remains available for audit');
      assert.equal(store.sqlite.prepare('SELECT prompt_injection_state FROM scheduler_runs WHERE id=?').pluck().get(refusedRunId), 'not_injected');
      assert.deepEqual(attachment(), [{ run_id: refusedRunId, consumed_at: null }]);
      assert.equal((await turns()).length, before);
      assert.equal(new CoordinationV3Store(store.sqlite).getRequest(next.requestId).state, 'open');
      assert.equal(new CoordinationV3Store(store.sqlite).getRequest(prior.requestId).state, 'outcome_unknown');
      return;
    }
    const turn = await until(async () => (await turns())[before], 'fresh provider turn for the original pending Branch Request', 5000).catch(async cause => {
      const notices = f.ok(await f.api('GET', '/api/notifications')).items.filter(item => item.agentId === agent.id);
      throw new Error(JSON.stringify({ attached: attachment(), notices: notices.map(item => item.body) }), { cause });
    });
    assert.notEqual(turn.params.threadId, original.provider_session_id);
    const submitted = JSON.stringify(turn);
    assert.ok(submitted.includes(instruction));
    assert.ok(submitted.includes('VERIFIED-CURRENT-INPUT'));
    for (const sentinel of [priorInput, privateHistory, roomHistory, oldOutput]) assert.ok(!submitted.includes(sentinel), sentinel);
    await native.sendTool('ponderosa_update_request', { text: 'Independent current workflow result.' });
    await until(() => attachment().length === 1 && attachment()[0].consumed_at, 'exact current activation consumed');
    const packet = store.getProviderInput(attachment()[0].run_id, true);
    assert.equal(packet.sourceManifest.historyMessageCount, 0);
    for (const sentinel of [priorInput, privateHistory, roomHistory, oldOutput]) assert.ok(!packet.exactPrompt.includes(sentinel), sentinel);
    await f.reopen();
    assert.equal(branchStore().accept(branch.id, 'next', 'VERIFIED-CURRENT-INPUT').id, next.execution.id);
    assert.equal(new CoordinationV3Store(store.sqlite).getRequest(next.requestId).state, 'completed');
    assert.equal(new CoordinationV3Store(store.sqlite).getRequest(prior.requestId).state, 'outcome_unknown');
    assert.equal(runs()[0].status, 'outcome_unknown');
    assert.equal(runs()[0].side_effects_fenced_at, null);
    assert.equal(attachment().length, 1);
    assert.equal((await turns()).length, before + 1);
  }, {
    storeFactory: root => (store = new AgentStore(root)),
    nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    localMemoryForRoot: async root => ({
      chromaUrl: await ownedChroma(), collectionPrefix: 'independent_' + randomUUID().replaceAll('-', ''),
      modelDir: process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR, stateDirectory: path.join(root, 'memory-policy'), provision: true,
    }),
  });
});
