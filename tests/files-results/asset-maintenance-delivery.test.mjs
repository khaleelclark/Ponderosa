import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { AssetStore } from '../../apps/server/dist/assets.js';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
import { openCurrentMemoryDatabase } from '../../packages/agents/dist/state-admission.js';
import { fixture, fixtureTestOptions, until } from '../shared/fixture.mjs';

for (const action of ['release', 'cancel', 'delete', 'restart', 'possible-write']) {
  test('real attachment maintenance route: ' + action, fixtureTestOptions, async t => {
    let store;
    const f = await fixture({ startDrained: true, storeFactory: root => (store = new AgentStore(root)) });
    const active = Promise.withResolvers(), release = Promise.withResolvers(), allowSweep = Promise.withResolvers();
    const settledSweep = Promise.withResolvers();
    const reconcile = AssetStore.prototype.reconcile, remove = AssetStore.prototype.remove;
    const releaseWaits = CoordinationV3Store.prototype.releaseAssetMaintenanceWaits;
    t.after(async () => {
      allowSweep.resolve(); release.resolve();
      await f.dispose();
      AssetStore.prototype.reconcile = reconcile;
      AssetStore.prototype.remove = remove;
      CoordinationV3Store.prototype.releaseAssetMaintenanceWaits = releaseWaits;
    });
    const chat = await f.createChat('Asset maintenance contention');
    const owner = await f.createIdleAgent(chat, 'Cleanup owner');
    const other = await f.createIdleAgent(chat, 'Unrelated owner');
    const attached = new AssetStore(f.dataDir);
    const asset = await attached.stage({ projectId: chat.projectId, agentId: owner.id, body: Buffer.from('expired fixture'), name: 'expiry.txt' });
    attached.close();
    await f.send(owner.id, 'Retain the exact scheduled message', { activeRunDelivery: 'queue' });
    if (action === 'restart') await f.send(owner.id, 'A later input for the same owner', { activeRunDelivery:'queue' });
    await f.send(other.id, 'Independent progress', { activeRunDelivery: 'queue' });
    const find = agentId => store.sqlite.prepare("SELECT id,state,delivery_failures,available_at,updated_at FROM agent_activations WHERE agent_id=? AND kind='human_message' ORDER BY rowid LIMIT 1").get(agentId);
    const source = find(owner.id);
    assert.ok(source);
    AssetStore.prototype.reconcile = async function (projectId, ownerId, reachability, now, ...rest) {
      if (ownerId !== owner.id) return reconcile.call(this, projectId, ownerId, reachability, now, ...rest);
      await allowSweep.promise;
      try {
        return await reconcile.call(this, projectId, ownerId, reachability, now + 900_000, ...rest);
      } finally { settledSweep.resolve(); }
    };
    AssetStore.prototype.remove = async function (projectId, ownerId, assetId, ...rest) {
      if (ownerId === owner.id && assetId === asset.id) {
        active.resolve();
        await release.promise;
      }
      return remove.call(this, projectId, ownerId, assetId, ...rest);
    };
    await f.reopen();
    const inject = f.app.inject.bind(f.app);
    const refusals = [];
    f.app.inject = async options => {
      const target = options.url === '/api/agents/' + owner.id + '/messages' && options.payload?.v3SchedulerRunId;
      if (target && !refusals.length) {
        allowSweep.resolve();
        await active.promise;
        if (action === 'possible-write') {
          const { v3SchedulerRunId:runId, v3FencingToken:fencingToken, v3InjectionId:injectionId } = options.payload;
          const coordination = new CoordinationV3Store(store.sqlite);
          coordination.markRunStarted(runId, fencingToken);
          coordination.markPromptSubmitted({runId, fencingToken, injectionId});
        }
      }
      const response = await inject(options);
      if (target && response.statusCode === 409) refusals.push(response.json());
      return response;
    };
    f.ok(await f.api('POST', '/api/deployment/resume'));
    await until(() => refusals.length > 0, 'maintenance route refusal');
    const publicResult = await f.api('POST', '/api/agents/' + owner.id + '/messages', { text: 'Public guard control', idempotencyKey: randomUUID() });
    assert.equal(publicResult.status, 409);
    assert.match(publicResult.body.error, /asset maintenance/);
    await until(() => f.turns.some(turn => turn.agentId === other.id), 'unrelated owner progress');
    if (process.env.SECTION19_C_BASELINE === '1') {
      const exhausted = await until(() => find(owner.id).delivery_failures === 6 && find(owner.id), 'six enforcing-route retry charges');
      assert.equal(refusals.length, 6);
      assert.equal(exhausted.id, source.id);
      assert.equal(f.turns.some(turn => turn.agentId === owner.id), false);
      t.diagnostic(JSON.stringify({ refusals, exhausted }));
      return;
    }
    if (action === 'possible-write') {
      assert.deepEqual(refusals[0], {error:'Agent asset maintenance is in progress; retry safely'});
      await until(() => find(owner.id).state === 'outcome_unknown', 'possible provider write retained for review');
      assert.equal(f.turns.some(turn => turn.agentId === owner.id), false);
      return;
    }
    assert.deepEqual(refusals[0], {code:'asset_maintenance_wait', disposition:'returned'});
    assert.equal(find(owner.id).delivery_failures, 0);
    const lookup = f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/message-delivery-receipts', { activationIds:[source.id], communicationEventIds:[] }));
    assert.equal(lookup.items[0].deliveryReceipts[0].queueWaitReason, 'asset_maintenance');
    if (action === 'cancel') {
      const result = f.ok(await f.api('POST', '/api/agents/' + owner.id + '/queued-messages/' + source.id + '/cancel', {idempotencyKey:randomUUID()}));
      assert.equal(result.cancelled, true);
    }
    if (action === 'delete') {
      const coordination = new CoordinationV3Store(store.sqlite);
      assert.equal(store.deleteAgent(owner.id, id => coordination.handleAgentDeletion(id)), true);
    }
    if (action === 'restart') {
      CoordinationV3Store.prototype.releaseAssetMaintenanceWaits = () => {};
      f.ok(await f.api('POST', '/api/deployment/drain'));
      const coordination = new CoordinationV3Store(store.sqlite);
      const returnedAt = find(owner.id).updated_at;
      assert.equal(coordination.peekNextRunnable({now:returnedAt, excludedAgentIds:[other.id]}), undefined,
        'later input cannot overtake the persisted maintenance wait');
    }
    release.resolve();
    await settledSweep.promise;
    if (action === 'cancel' || action === 'delete') {
      if (action === 'cancel') assert.equal(find(owner.id)?.state, 'cancelled');
      else {
        assert.equal(store.getAgent(owner.id), undefined);
        assert.ok(!find(owner.id) || !['pending','retry_pending','attached'].includes(find(owner.id).state));
      }
      assert.equal(f.turns.some(turn => turn.agentId === owner.id), false);
      return;
    }
    if (action === 'restart') {
      const unchanged = find(owner.id);
      AssetStore.prototype.reconcile = reconcile;
      await f.reopen();
      assert.equal(find(owner.id).available_at, unchanged.available_at);
      f.ok(await f.api('POST', '/api/deployment/resume'));
    }
    await until(() => find(owner.id).state === 'consumed', 'exact source after cleanup release');
    assert.equal(find(owner.id).id, source.id);
    assert.equal(find(owner.id).delivery_failures, 0);
    if (action === 'restart') {
      await until(() => f.turns.filter(turn => turn.agentId === owner.id).length === 2, 'the later source also progresses');
      const order = store.sqlite.prepare(`
        SELECT a.id FROM agent_activations a
        JOIN scheduler_run_activations link ON link.activation_id=a.id
        JOIN scheduler_runs run ON link.run_id=run.id AND run.status='completed'
        WHERE a.agent_id=? AND a.kind='human_message' ORDER BY run.created_at, run.rowid
      `).all(owner.id);
      await until(() => store.sqlite.prepare("SELECT count(*) AS n FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='consumed'").get(owner.id).n === 2, 'both sources settled');
      assert.equal(order[0].id, source.id);
    } else assert.equal(f.turns.filter(turn => turn.agentId === owner.id).length, 1);
  });
}

test('repeated source-preserving returns, a lost release wake, and one ordinary 409', {
  ...fixtureTestOptions,
  ...(process.env.SECTION19_C_PRESSURE === '1' ? { timeout:150_000 } : {}),
}, async t => {
  const setupStarted = Date.now();
  const pressure = process.env.SECTION19_C_PRESSURE === '1';
  const baseline = process.env.SECTION19_C_BASELINE === '1';
  const count = process.env.SECTION19_C_EXTENDED === '1' ? 60 : 6;
  let store;
  const f = await fixture({ startDrained: true, storeFactory: root => (store = new AgentStore(root)) });
  const original = AssetStore.prototype.reconcile;
  const remove = AssetStore.prototype.remove;
  const releaseWaits = CoordinationV3Store.prototype.releaseAssetMaintenanceWaits;
  let current, capture;
  t.after(async () => {
    current?.released.resolve();
    await f.dispose();
    AssetStore.prototype.reconcile = original;
    AssetStore.prototype.remove = remove;
    CoordinationV3Store.prototype.releaseAssetMaintenanceWaits = releaseWaits;
  });
  const chat = await f.createChat('Repeated cleanup collisions');
  const owner = await f.createIdleAgent(chat, 'Same durable owner');
  const other = await f.createIdleAgent(chat, 'Separate durable owner');
  const staged = new AssetStore(f.dataDir);
  const assets = [];
  for (let i=0; i<count; i++) {
    assets.push(await staged.stage({ projectId:chat.projectId, agentId:owner.id,
      name:'expired-' + i + '.txt', body:Buffer.from('fixture') }));
  }
  if (pressure) {
    for (let i=0; i<486; i++) {
      const agent = store.createAgent(chat.projectId, {title:'Pressure owner ' + i, engine:'codex', conversationId:chat.id});
      await staged.stage({projectId:chat.projectId, agentId:agent.id, name:'current.txt', body:Buffer.from('fixture')});
    }
  }
  staged.close();
  const row = () => store.sqlite.prepare(`
    SELECT id,state,delivery_failures,available_at,
      json_extract(payload_json,'$.assetMaintenanceWait') AS wait
    FROM agent_activations WHERE agent_id=? AND kind='human_message'
  `).get(owner.id);
  await f.send(owner.id, 'Preserve one source across file cleanup', { activeRunDelivery:'queue' });
  await f.send(other.id, 'Preserve unrelated scheduling', { activeRunDelivery:'queue' });
  const source = row().id;
  if (pressure) {
    for (let i=0; i<74; i++) await f.send(other.id, 'Postponed pending population ' + i, {activeRunDelivery:'queue'});
    store.sqlite.prepare(`
      UPDATE agent_activations SET available_at=? WHERE id IN (
        SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' ORDER BY rowid LIMIT -1 OFFSET 1
      )
    `).run(new Date(Date.now()+120_000).toISOString(), other.id);
  }
  AssetStore.prototype.reconcile = async function (projectId, agentId, reachability, now, retained, guard) {
    if (agentId !== owner.id) return original.call(this, projectId, agentId, reachability, now, retained, guard);
    capture = assetId => original.call(this, projectId, agentId, reachability, now + 900_000, retained, {
      ...guard, protectedNow: id => id !== assetId || guard.protectedNow(id),
    });
    return 0;
  };
  AssetStore.prototype.remove = async function (projectId, agentId, id, ...rest) {
    if (agentId === owner.id && id === current?.assetId) {
      current.acquired.resolve();
      await current.released.promise;
    }
    return remove.call(this, projectId, agentId, id, ...rest);
  };
  // Drop exactly one release signal without changing the durable delay.
  let dropped = false;
  CoordinationV3Store.prototype.releaseAssetMaintenanceWaits = function (...args) {
    if (args[1] === owner.id && !dropped) { dropped = true; return; }
    return releaseWaits.apply(this, args);
  };
  await f.reopen();
  await until(() => capture, 'real lifecycle owner guard');
  const inject = f.app.inject.bind(f.app);
  const receipts = [];
  let ordinaryConflict = false;
  let unrelatedStartMs;
  const claimWaits = [];
  let releasedAt;
  let previousSweep = Promise.resolve();
  f.app.inject = async options => {
    if (options.url !== '/api/agents/' + owner.id + '/messages' || !options.payload?.v3SchedulerRunId)
      return inject(options);
    const asset = assets[receipts.length];
    if (!asset && !ordinaryConflict && !baseline) {
      ordinaryConflict = true;
      return { statusCode:409, headers:{'content-type':'application/json'},
        body:JSON.stringify({ error:'unrelated conflict' }), json:() => ({error:'unrelated conflict'}) };
    }
    if (releasedAt !== undefined) claimWaits.push(Date.now() - releasedAt);
    if (!asset) return inject(options);
    await previousSweep;
    const attempt = { assetId:asset.id, acquired:Promise.withResolvers(), released:Promise.withResolvers() };
    current = attempt;
    const sweep = capture(asset.id);
    previousSweep = sweep.catch(() => {});
    try {
      await Promise.race([
        attempt.acquired.promise,
        sweep.then(() => { throw new Error("fixture sweep ended without acquiring the owner"); }),
      ]);
      const response = await inject(options);
      if (baseline) assert.match(response.json().error, /asset maintenance/);
      else assert.equal(response.json().disposition, 'returned');
      const retained = row();
      assert.equal(retained.id, source);
      if (!baseline) {
        assert.equal(retained.delivery_failures, 0);
        assert.equal(retained.state, 'pending');
        const { nextCheck } = JSON.parse(retained.wait);
        assert.equal(nextCheck, retained.available_at);
      }
      if (!receipts.length) {
        await until(() => f.turns.some(turn => turn.agentId === other.id), 'unrelated progress while cleanup owns the first claim');
        unrelatedStartMs = Date.now() - started;
      }
      receipts.push(retained);
      return response;
    } catch (error) {
      t.diagnostic(String(error));
      throw error;
    } finally {
      attempt.released.resolve();
      assert.equal(await sweep, 1);
      releasedAt = Date.now();
    }
  };
  const loop = monitorEventLoopDelay({resolution:5});
  const cpu = process.cpuUsage(), started = Date.now();
  t.diagnostic(JSON.stringify({setupMs:started-setupStarted}));
  loop.enable();
  t.after(() => loop.disable());
  f.ok(await f.api('POST', '/api/deployment/resume'));
  try {
    await until(() => row().state === (baseline ? 'failed' : 'consumed'), 'one exact input completed after repeated cleanup returns', pressure ? (count === 60 ? 105_000 : 22_000) : undefined);
  } catch (error) {
    t.diagnostic(JSON.stringify({count:receipts.length, dropped, ordinaryConflict, row:row()}));
    throw error;
  }
  assert.equal(receipts.length, count);
  assert.equal(row().id, source);
  assert.equal(row().delivery_failures, baseline ? 6 : 1);
  assert.equal(f.turns.filter(turn => turn.agentId === owner.id).length, baseline ? 0 : 1);
  if (!baseline) {
    assert.equal(dropped, true);
    assert.equal(JSON.parse(receipts[1].wait).attempt, 2);
  }
  const processCpu = process.cpuUsage(cpu);
  t.diagnostic(JSON.stringify({ claims:receipts.map(x => JSON.parse(x.wait)), deliveryFailures:row().delivery_failures, unrelatedStartMs, claimWaits,
    owners:pressure ? 488 : 2, pendingAtStart:pressure ? 76 : 2,
    elapsedMs:Date.now()-started, loopP95Ms:loop.percentile(95)/1e6, loopMaxMs:loop.max/1e6,
    loopSamples:loop.count, cpuMs:(processCpu.user + processCpu.system)/1000 }));

});


function maintenanceClaimFixture(t) {
  const sqlite = openCurrentMemoryDatabase();
  t.after(() => sqlite.close());
  const store = new CoordinationV3Store(sqlite);
  const projectId = randomUUID(), agentId = randomUUID(), chatId = randomUUID(), movedId = randomUUID();
  const at = offset => new Date(1_800_000_000_000 + offset).toISOString();
  sqlite.prepare('INSERT INTO projects(id,label,host_path,created_at) VALUES(?,?,?,?)').run(projectId,'Fixture','/unused',at(0));
  for (const id of [chatId,movedId]) sqlite.prepare(
    'INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)'
  ).run(id,projectId,id,at(0),at(0));
  sqlite.prepare(
    'INSERT INTO agents(id,project_id,conversation_id,title,handle,active_engine,created_at,updated_at,working_copy_json) VALUES(?,?,?,?,?,?,?,?,?)'
  ).run(agentId,projectId,chatId,'Fixture','fixture','codex',at(0),at(0),'{}');
  for (const id of [chatId,movedId]) sqlite.prepare(
    'INSERT INTO agent_conversation_memberships(agent_id,conversation_id,position) VALUES(?,?,?)'
  ).run(agentId,id,0);
  const scopeKey = 'conversation:' + chatId;
  const enqueue = offset => store.enqueueMessageActivation({
    projectId, agentId, scopeKey, messageId:randomUUID(), kind:'human', dispatchPolicy:'steer_or_run',
    payload:{text:'Ordinary coalescible input'}, now:at(offset),
  });
  const lease = offset => store.leaseNextRun({workerId:'fixture',now:at(offset),coalesceLimit:8});
  return {sqlite, store, at, enqueue, lease, movedId, agentId, projectId};
}

test('coalescing cannot cross a deferred middle input in the same scope', t => {
  const {sqlite, at, enqueue, lease} = maintenanceClaimFixture(t);
  const first = enqueue(1), middle = enqueue(2), last = enqueue(3);
  sqlite.prepare(`UPDATE agent_activations SET available_at=?,
    payload_json=json_set(payload_json,'$.assetMaintenanceWait.nextCheck',?) WHERE id=?`).run(at(500),at(500),middle);
  const claimed = lease(10);
  assert.deepEqual(claimed?.activations.map(({id}) => id), [first]);
  assert.deepEqual(sqlite.prepare('SELECT id,state FROM agent_activations WHERE id IN (?,?) ORDER BY created_at').all(middle,last)
    .map(({state}) => state), ['pending','pending']);
});

for (const invalid of ['duplicate injection member', 'moved Chat with retained membership']) {
  test('maintenance return refuses ' + invalid, t => {
    const {sqlite, store, at, enqueue, lease, movedId, agentId, projectId} = maintenanceClaimFixture(t);
    const source = enqueue(1);
    const {runId, injectionId, fencingToken} = lease(10);
    if (invalid === 'duplicate injection member') {
      sqlite.prepare('UPDATE scheduler_prompt_injections SET activation_ids_json=? WHERE id=?')
        .run(JSON.stringify([source,source]),injectionId);
    } else {
      sqlite.prepare('UPDATE agents SET conversation_id=? WHERE id=?').run(movedId,agentId);
    }
    const result = store.deferAssetMaintenanceRun({runId,injectionId,fencingToken,projectId,agentId,workerId:'fixture',now:at(11)});
    assert.equal(result.disposition, invalid === 'duplicate injection member' ? 'unsafe' : 'ownership_changed');
    assert.equal(sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').pluck().get(source), 'attached');
    assert.equal(sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').pluck().get(runId), 'leased');
    assert.equal(sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').pluck().get(injectionId), 'pending');
  });
}
