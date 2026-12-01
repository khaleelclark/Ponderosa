import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { LocalMemoryService, localMemoryFor } from '../../apps/server/dist/local-memory.js';
import { withFixture, until } from '../shared/fixture.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';
import { ownedChroma } from '../memory/portability-fixture.mjs';

test('an independently recovered native thread can receive another instruction', { timeout: 60000 }, async t => {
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
    const turns = async () => (await native.requests()).filter(x => x.method === 'turn/start');
    const rows = () => store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token').all(agent.id);

    await f.send(agent.id, 'Original synthetic instruction.');
    await until(async () => (await turns()).length === 1 && rows()[0]?.prompt_injection_state === 'injected', 'original injected turn');
    const origin = rows()[0];
    f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: origin.id, idempotencyKey: randomUUID() }));
    await until(() => rows()[0]?.status === 'cancelled', 'original cancellation');
    f.ok(await f.api('POST', `/api/conversations/${chat.id}/direct-messages`, {
      text: 'Independent synthetic follow-up.', idempotencyKey: randomUUID(), recipients: [{ agentId: agent.id }], activeRunDelivery: 'queue',
    }));
    await until(async () => (await turns()).length === 2, 'independent follow-up');
    await native.sendWorkResult('Synthetic context occupancy.');
    await until(() => store.sqlite.prepare("SELECT 1 FROM events WHERE agent_id=? AND type='context_usage'").get(agent.id), 'provider context usage');
    await native.sendTool('ponderosa_message', { text: 'Independent follow-up completed.' });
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
    await native.sendTool('ponderosa_message', { text: 'Second follow-up completed.' });
    await until(() => rows()[2]?.status === 'completed', 'second follow-up completion');
    assert.equal(rows()[2].provider_session_id, origin.provider_session_id);
    assert.equal(proofs.at(-1)?.status, 'valid');
    assert.equal(proofs.at(-1)?.current, true);

    const memory = localMemoryFor(f.app);
    const input = { ...proofs.at(-1).input, sourceRunId: rows()[2].id, currentRunId: randomUUID() };
    const proof = await memory.prepareRetainedInputProof(input);
    assert.equal(proof.isCurrent(), true);

    store.sqlite.exec('SAVEPOINT interrupted_origin');
    try {
      store.sqlite.prepare('UPDATE memory_exposure_runs SET attempted=1 WHERE run_id=?').run(origin.id);
      assert.equal(proof.isCurrent(), false, 'a memory attempt invalidates the recovered origin');
      assert.equal((await memory.prepareRetainedInputProof(input)).status, 'unavailable');
    } finally {
      store.sqlite.exec('ROLLBACK TO interrupted_origin; RELEASE interrupted_origin');
    }

    store.sqlite.exec('SAVEPOINT interrupted_recovery');
    try {
      store.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='interrupted_provider_switch' AND source_id=?").run(origin.id);
      assert.equal(proof.isCurrent(), false, 'a missing exact recovery link fences the session');
      assert.equal((await memory.prepareRetainedInputProof(input)).status, 'unavailable');
    } finally {
      store.sqlite.exec('ROLLBACK TO interrupted_recovery; RELEASE interrupted_recovery');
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
