import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { publicProviderFailure, publicProviderFailureEvent, providerRecoveryDelay, MAX_PROVIDER_RECOVERY_ATTEMPTS } from '@ponderosa/core';
import { mapCodexAppServerNotification, formatCodexRateLimits } from '../../packages/engines/dist/codex-app-server.js';
import { normalizeCodexProviderUsage } from '../../packages/engines/dist/provider-usage.js';
import { normalizeCodexProviderDiscovery } from '../../packages/engines/dist/capabilities.js';
import { CodexAdapter } from '../../packages/engines/dist/codex.js';
import { codexAvailabilityStatus } from '../../packages/engines/dist/auth.js';
import { openCurrentMemoryDatabase } from '../../packages/agents/dist/state-admission.js';
import { CoordinationV3Store } from '../../packages/agents/dist/coordination-v3-store.js';
import { CoordinationV3ActivationFactory } from '../../packages/agents/dist/coordination-v3-activation-factory.js';
import { providerRecoveryAttempts } from '../../packages/agents/dist/coordination-v3-provider-recovery.js';
import { createServer } from '../../apps/server/dist/app.js';
import { runtimeSelectionError, chatCreationRuntimeSelection, runtimeToolsRequireManagedBrowser } from '../../apps/server/dist/runtime-selection.js';

const upgrade = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error',
  message: "The 'gpt-5.6-sol' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again." } });
const unsupported = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error',
  message: "The 'private-fixture-model' model is not supported when using Codex with a ChatGPT account." } });

test('Codex structured errors retain actionable guidance, status and bounded delays without exposing provider prose', () => {
  for (const [error, category, code] of [
    [{ message: upgrade, codexErrorInfo: 'other' }, 'invalid_request', 'client_upgrade_required'],
    [{ message: upgrade, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } } }, 'invalid_request', 'client_upgrade_required'],
    [{ message: unsupported, codexErrorInfo: 'other' }, 'invalid_request', 'invalid_model'],
    [{ message: unsupported, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }, 'rate_limit', 'rate_limit'],
    [{ message: unsupported, code: 'rate_limit' }, 'rate_limit', 'rate_limit'],
    [{ message: unsupported, type: 'rate_limit_error' }, 'rate_limit', 'rate_limit'],
    [{ message: unsupported, type: 'authentication_failed' }, 'authentication', 'authentication_failed'],
    [{ message: unsupported, code: 'network' }, 'unavailable', 'network'],
    [{ message: 'private-fixture-detail', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, retryAfterMs: 9000 }, 'rate_limit', 'rate_limit'],
    [{ message: 'private-fixture-detail', codexErrorInfo: 'contextWindowExceeded' }, 'context_length', 'context_length'],
    [{ message: 'private-fixture-detail', codexErrorInfo: 'unauthorized' }, 'authentication', 'authentication_failed'],
    [{ message: 'private-fixture-detail', codexErrorInfo: 'badRequest' }, 'invalid_request', 'invalid_request'],
  ]) {
    const [mapped] = mapCodexAppServerNotification({ method: 'turn/completed', params: { turn: { status: 'failed', error } } }, process.cwd());
    const visible = publicProviderFailureEvent(mapped);
    assert.equal(visible.category, category); assert.equal(visible.code, code); assert.equal(visible.terminalStatus, 'failed');
    assert.doesNotMatch(JSON.stringify(visible), /private-fixture-detail|requires a newer version/u);
    if (code === 'client_upgrade_required') { assert.match(visible.message, /CLI needs an update/u); assert.match(visible.remediation, /Update the provider CLI/u); assert.equal(visible.httpStatusCode, 400); }
    if (code === 'invalid_model') {
      assert.match(visible.message, /selected model.*unavailable/iu); assert.match(visible.message, /Choose another model/u);
      assert.equal(visible.httpStatusCode, 400); assert.doesNotMatch(JSON.stringify(visible), /private-fixture-model|ChatGPT account|usage limit/iu);
      assert.equal(publicProviderFailureEvent(visible).message, visible.message, 'Repeated public projection must preserve actionable model guidance');
    }
    if (error.retryAfterMs) { assert.equal(visible.retryAfterMs, 9000); assert.equal(visible.httpStatusCode, 429); }
  }
  const [unknown] = mapCodexAppServerNotification({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: '{"message":"private-fixture-detail HTTP 429"}' } } } }, process.cwd());
  assert.equal(publicProviderFailureEvent(unknown).category, 'unknown');
  for (const envelope of [{ type: 'error', status: 503, error: { type: 'invalid_request_error', message: JSON.parse(unsupported).error.message } },
    { type: 'error', status: 400, error: { type: 'other', message: JSON.parse(unsupported).error.message } },
    { ...JSON.parse(unsupported), type: 'success' }, { ...JSON.parse(unsupported), type: undefined }]) {
    const [event] = mapCodexAppServerNotification({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: JSON.stringify(envelope) } } } }, process.cwd());
    assert.equal(publicProviderFailureEvent(event).category, 'unknown', 'Unrecognized JSON must remain opaque');
  }
});

test('Codex model probe preserves actionable model guidance after the public validation projection', async () => {
  const result = await codexAvailabilityStatus({}, async () => ({ stdout: JSON.stringify({ type: 'turn.failed', error: { message: unsupported } }), stderr: '' }), async () => ({ authenticated: true }));
  assert.equal(result.available, false); assert.equal(result.failureCategory, 'invalid_request');
  const projected = publicProviderFailure({ detail: result.detail, code: result.failureCategory });
  assert.match(projected.summary, /Choose another model/u);
  assert.doesNotMatch(JSON.stringify(projected), /private-fixture-model|ChatGPT account|limit/iu);
});

test('one recovery policy stops permanent failures and bounds temporary recovery with provider delays', () => {
  for (const category of ['authentication', 'invalid_request', 'context_length']) assert.equal(providerRecoveryDelay(category, 1), null);
  for (const category of ['rate_limit', 'capacity', 'unavailable']) {
    let prior = 0;
    for (let attempt = 1; attempt < MAX_PROVIDER_RECOVERY_ATTEMPTS; attempt++) {
      const delay = providerRecoveryDelay(category, attempt);
      assert.ok(delay >= 2000 * 2 ** (attempt - 1)); assert.ok(delay > prior); prior = delay;
    }
    assert.equal(providerRecoveryDelay(category, MAX_PROVIDER_RECOVERY_ATTEMPTS), null);
    assert.ok(providerRecoveryDelay(category, 1, true, 9000) >= 9000);
  }
  assert.equal(providerRecoveryDelay('unknown', 1, false), null);
  assert.equal(providerRecoveryDelay('rate_limit', NaN), null);
});

test('usage accepts legacy protocol and gives modern buckets priority without duplicates', () => {
  const primary = { usedPercent: 31, windowDurationMins: 300, resetsAt: 2000000000 };
  const legacy = { rateLimits: { primary } };
  assert.equal(normalizeCodexProviderUsage({}, legacy).windows[0].usedPercent, 31);
  assert.equal(formatCodexRateLimits(legacy).length, 1);
  const modern = { ...legacy, rateLimitsByLimitId: { codex: { primary: { ...primary, usedPercent: 72 } } } };
  const result = normalizeCodexProviderUsage({}, modern);
  assert.equal(result.windows.length, 1); assert.equal(result.windows[0].usedPercent, 72);
  assert.doesNotMatch(formatCodexRateLimits(modern).join(' '), /exhaust|limit reached/iu);
});

test('executing-client roster replaces foreign cache choices and retains model defaults, efforts and tiers', () => {
  const adapter = new CodexAdapter();
  assert.equal(adapter.listModels().some(m => m.id === 'gpt-5.6-sol'), false);
  const live = normalizeCodexProviderDiscovery({ cwd: process.cwd(), cliVersion: '0.143.0', models: { data: [
    { id: 'gpt-5.4', model: 'gpt-5.4', displayName: '5.4', supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' },
    { id: 'gpt-5.5', model: 'gpt-5.5', displayName: '5.5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high', serviceTiers: [{ id: 'fast', name: 'Fast' }] },
  ] } }).modelCatalog;
  assert.equal(live.cliVersion, '0.143.0'); assert.equal(live.models[0].id, 'gpt-5.5');
  assert.equal(live.models[0].isDefault, true);
  assert.equal(live.models[0].defaultEffort, 'high'); assert.equal(live.models[0].serviceTiers[0].id, 'fast');
  const foreign = { ...adapter, listModels: () => [{ id: 'gpt-5.6-sol', label: 'Foreign cached choice' }], listEfforts: () => [], modelSpecificEfforts: true };
  assert.match(runtimeSelectionError(foreign, 'gpt-5.6-sol', undefined, live.models), /not available/u);
  assert.match(runtimeSelectionError(foreign, 'gpt-5.6-sol', undefined, []), /not available/u);
  const created = chatCreationRuntimeSelection(foreign, {}, undefined, live.models);
  assert.equal(created.model, 'gpt-5.5'); assert.equal(created.effort, 'high'); assert.equal(created.error, undefined);
  assert.equal(normalizeCodexProviderDiscovery({ cwd: process.cwd(), models: { data: [{}] } }).modelCatalog, undefined);
  const claude = { listModels: () => [], listEfforts: () => [{ id: 'medium', label: 'Medium' }], defaultModel: () => 'sonnet' };
  assert.equal(chatCreationRuntimeSelection(claude, {}, undefined, ['opus', 'sonnet'].map(id => ({ id, label: id }))).model, 'sonnet');
});

function memoryRecovery(t) {
  const db = openCurrentMemoryDatabase(); t.after(() => db.close());
  const now = new Date(Date.now() + 60_000).toISOString();
  db.prepare('INSERT INTO projects(id,label,host_path,created_at) VALUES (?,?,?,?)').run('project', 'Controlled', '/fixture', now);
  db.prepare('INSERT INTO agents(id,project_id,title,handle,active_engine,created_at,updated_at,working_copy_json) VALUES (?,?,?,?,?,?,?,?)')
    .run('agent', 'project', 'Controlled', 'Controlled', 'codex', now, now, '{}');
  const factory = new CoordinationV3ActivationFactory(db, {});
  db.prepare('INSERT INTO runtime_communications(id,project_id,sender_json,intent,audience_json,payload_json,payload_hash,actionable,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('communication', 'project', '{"kind":"user","userId":"local-operator"}', 'user_dm', '{"kind":"user_agent","userId":"local-operator","agentId":"agent"}', '{}', 'fixture', 1, now);
  const root = factory.create({ projectId: 'project', agentId: 'agent', scopeKey: 'agent:agent', kind: 'human_message', priority: 100,
    dedupeKey: 'fixture-root', dispatchPolicy: 'next_run', promptClass: 'human', payload: { replyAuthority: { intent: 'direct_to_user' } },
    sourceKind: 'communication', sourceId: 'communication', now });
  let store = new CoordinationV3Store(db);
  const restart = () => { store = new CoordinationV3Store(db); return store; };
  const lease = time => store.leaseNextRun({ workerId: 'worker', now: time });
  const fail = (run, time, accepted, category, extra = {}) => {
    store.markRunStarted(run.runId, run.fencingToken, time);
    if (accepted) {
      store.preparePromptInjection({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, prompt: "Controlled provider input", now: time });
      store.markPromptSubmitted({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, now: time });
      store.acknowledgePromptInjection({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, now: time });
    }
    return store.failRun({ runId: run.runId, fencingToken: run.fencingToken, workerId: 'worker', sameRunResumable: false,
      failureKind: category, now: time, ...extra });
  };
  return { db, now, root, restart, lease, fail, store: () => store };
}

for (const phase of ['mixed', 'preaccept', 'accepted', 'reversed']) for (const category of ['rate_limit', 'capacity', 'unavailable']) test(`durable six-attempt budget: ${category}, ${phase}`, t => {
  const f = memoryRecovery(t); let time = f.now;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const run = f.lease(time); assert.ok(run, `Attempt ${attempt} missing`);
    assert.equal(providerRecoveryAttempts(f.db, run.runId, run.activationIds[0]), attempt);
    f.fail(run, time, phase === 'accepted' || (phase === 'mixed' && attempt % 2 === 0) || (phase === 'reversed' && attempt % 2 === 1), category);
    assert.equal(JSON.parse(f.db.prepare('SELECT provider_failure_json FROM scheduler_runs WHERE id=?').get(run.runId).provider_failure_json).category, category);
    const pending = f.db.prepare("SELECT id,available_at FROM agent_activations WHERE state IN ('pending','retry_pending')").all();
    if (attempt === 6) { assert.equal(pending.length, 0); break; }
    assert.equal(pending.length, 1);
    assert.ok(Date.parse(pending[0].available_at) >= Date.parse(time) + 2000 * 2 ** (attempt - 1));
    assert.equal(f.lease(new Date(Date.parse(pending[0].available_at) - 1).toISOString()), undefined);
    f.restart();
    assert.equal(f.db.prepare('SELECT available_at FROM agent_activations WHERE id=?').get(pending[0].id).available_at, pending[0].available_at);
    time = pending[0].available_at;
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n, 6);
  const root = f.db.prepare('SELECT state,terminal_outcome FROM agent_activations WHERE id=?').get(f.root);
  assert.equal(root.terminal_outcome, 'retry_exhausted');
  const [receipt] = f.store().deliveryReceiptsForCommunication('project', 'communication');
  assert.equal(receipt.attemptCount, 6); assert.equal(receipt.state, 'retry_exhausted');
  const cancel = { projectId: 'project', activationId: receipt.activationId, idempotencyKey: 'cancel-exhausted', now: time };
  assert.equal(f.store().cancelTerminalMessageDelivery(cancel).cancelled, true);
  f.restart();
  assert.equal(f.store().cancelTerminalMessageDelivery(cancel).replayed, true);
  const [cancelled] = f.store().deliveryReceiptsForCommunication('project', 'communication');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.replyRecoveryCancelled, true);
  assert.equal(cancelled.runStopState, undefined);
  assert.equal(cancelled.attemptCount, 6);
  assert.equal(cancelled.canRetry, undefined);
});

for (const accepted of [false, true]) for (const category of ['authentication', 'invalid_request', 'context_length']) test(`permanent ${category}, accepted=${accepted}, holds work and permits one explicit retry`, t => {
  const f = memoryRecovery(t), run = f.lease(f.now); assert.ok(run);
  f.fail(run, f.now, accepted, category);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM agent_activations WHERE state IN ('pending','retry_pending')").get().n, 0);
  assert.equal(f.db.prepare('SELECT terminal_outcome FROM agent_activations WHERE id=?').get(f.root).terminal_outcome, 'permanent_failure');
  const receipts = f.store().deliveryReceiptsForCommunication('project', 'communication');
  assert.equal(receipts.length, 1); assert.equal(receipts[0].state, accepted ? 'run_unconfirmed' : 'failed');
  assert.equal(receipts[0].canRetry, true); assert.equal(Boolean(receipts[0].retryMayDuplicate), accepted);
  const retry = f.store().retryMessageDelivery({ projectId: 'project', activationId: f.root, idempotencyKey: 'explicit-retry', now: f.now });
  assert.equal(retry.accepted, true, JSON.stringify(retry));
  assert.equal(f.store().retryMessageDelivery({ projectId: 'project', activationId: f.root, idempotencyKey: 'explicit-retry', now: f.now }).replayed, true);
  const next = f.lease(f.now); assert.ok(next);
  assert.equal(providerRecoveryAttempts(f.db, next.runId, next.activationIds[0]), 1);
});

test('missing-reply recovery still works for successful silent turns and stops after six without a timer loop', t => {
  const f = memoryRecovery(t); let time = f.now;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const run = f.lease(time); assert.ok(run);
    f.store().markRunStarted(run.runId, run.fencingToken, time);
    f.store().preparePromptInjection({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, prompt: "Controlled provider input", now: time });
    f.store().markPromptSubmitted({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, now: time });
    f.store().acknowledgePromptInjection({ injectionId: run.injectionId, runId: run.runId, fencingToken: run.fencingToken, now: time });
    f.store().completeRun(run.runId, run.fencingToken, time);
    const pending = f.db.prepare("SELECT available_at FROM agent_activations WHERE state IN ('pending','retry_pending')").all();
    if (attempt < 6) { assert.equal(pending.length, 1); time = pending[0].available_at; }
    else assert.equal(pending.length, 0);
  }
});

import { withFixture, until, runtimeAttachmentPaths } from '../shared/fixture.mjs';
import { mkdtemp, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverCodexAppServerCapabilities } from '../../packages/engines/dist/codex-app-server.js';

const catalog = (id, effort = 'high') => ({ models: [{ id, label: id, kind: 'alias', source: 'provider-probe',
  efforts: [{ id: effort, label: effort }], defaultEffort: effort }], cliVersion: '0.143.0', configurationKey: 'default' });

test('model validation rejects malformed IDs before invoking a provider', t => {
  const calls = [];
  return withFixture(t, async f => {
    const chat = await f.createChat('Model validation input');
    const url = `/api/projects/${chat.projectId}/engine-models/codex/validate`;
    for (const modelId of [null, '', '   ', 'x'.repeat(201), 123, false, [], {}]) {
      assert.equal((await f.api('POST', url, { modelId })).status, 400);
    }
    assert.deepEqual(calls, []);
    assert.equal(f.ok(await f.api('POST', url, { modelId: ' fixture ' })).valid, true);
    assert.deepEqual(calls, ['fixture']);
  }, { modelValidator: async (_cwd, modelId) => { calls.push(modelId); return { valid: true, model: catalog(modelId).models[0] }; } });
});

test('cold first-Chat creation bootstraps inventory; project catalogs replace the host roster without changing a saved tuple', { timeout: 30000 }, t => {
  const calls = [];
  return withFixture(t, async f => {
    const chat = await f.createChat('Cold creation');
    assert.equal(calls.length, 1, 'Creation requires no prior status request');
    assert.equal(chat.defaultModel, 'host-model');
    const projectModels = f.ok(await f.api('GET', `/api/projects/${chat.projectId}/engine-models/codex`));
    assert.equal(projectModels.models[0].id, 'project-model');
    const agent = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, {
      title: 'Pinned before refresh', engine: 'codex', model: 'project-model', effort: 'high', conversationId: chat.id,
      idempotencyKey: crypto.randomUUID(),
    }));
    // A later roster omission must not silently switch this existing Agent.
    calls.push('omit');
    f.ok(await f.api('GET', `/api/projects/${chat.projectId}/engine-models/codex?refresh=1`));
    await f.send(agent.id, 'Preserve selected runtime'); await f.settled(agent.id);
    assert.equal(f.turns.at(-1).input.model, 'project-model');
    assert.equal(f.turns.at(-1).input.effort, 'high');
    const second = await f.createChat('Another cold project');
    assert.equal(second.defaultModel, 'host-model', 'A Project roster must not contaminate host admission');
  }, { modelCatalog: async cwd => { calls.push(cwd); return catalog(calls.includes('omit') ? 'replacement' : calls.length === 1 ? 'host-model' : 'project-model'); } });
});

for (const scenario of ['empty', 'malformed-first', 'malformed-later', 'malformed-cursor', 'repeated']) test(`RPC inventory distinguishes known-empty from incomplete pagination: ${scenario}`, { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-model-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })); const handles = [];
  await writeFile(path.join(root, 'app-server'), `
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);if(m.id===undefined)return;
      let result={data:[],nextCursor:null};
      if(m.method==='initialize')result={userAgent:'ponderosa/0.143.0 (Ubuntu 26.4.0; x86_64) unknown (ponderosa; 1.0.0)'};
      if(m.method==='model/list'){
        const scenario=${JSON.stringify(scenario)};
        if(scenario==='malformed-first'||(scenario==='malformed-later'&&m.params.cursor))result={};
        else if(scenario!=='empty')result={data:[{id:'actual'}],nextCursor:scenario==='malformed-cursor'?42:'page-2'};
      }
      console.log(JSON.stringify({id:m.id,result}));
    });
  `);
  try {
    const result = await discoverCodexAppServerCapabilities({ bin: process.execPath, cwd: root, sandboxMode: 'read-only',
      signal: new AbortController().signal, killGraceMs: 50, configuredMcps: [], timeoutMs: 5000,
      onRuntimeSpawned: handle => handles.push(handle) });
    if (scenario === 'empty') { assert.deepEqual(result.modelCatalog.models, []); assert.equal(result.modelCatalog.cliVersion, '0.143.0'); }
    else assert.equal(result.modelCatalog, undefined);
    assert.ok(handles.every(handle => !handle.isAlive()));
  } finally { await Promise.all(handles.map(handle => handle.close())); }
});

for (const auth of ['subscription', 'api-key', 'unknown']) test(`selected Codex model test accepts configured harness auth and exact selection: ${auth}`, { timeout: 15000,
  skip: process.platform === 'win32' || /\s/u.test(process.execPath) ? 'Owned executable fixture requires a POSIX shebang' : false }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-model-check-')); const handles = [];
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const bin = path.join(root, 'codex');
  await writeFile(bin, '#!' + process.execPath + '\n' + `
    const fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(path.join(root, 'calls'))},JSON.stringify(args)+'\\n');
    if(args[0]==='login')console.log(${JSON.stringify(auth === 'subscription' ? 'Logged in using ChatGPT' : auth === 'api-key' ? 'Logged in using an API key' : 'unrecognized response')});
    else {console.log(JSON.stringify({type:'turn.failed',error:{message:${JSON.stringify(upgrade)},codexErrorInfo:'other'}}));process.exitCode=1;}
  `); await chmod(bin, 0o700);
  try {
    const result = await new CodexAdapter({ bin, killGraceMs: 50 }).validateModel(root, 'gpt-5.6-sol', {
      signal: new AbortController().signal, onRuntimeSpawned: handle => handles.push(handle) });
    const calls = (await readFile(path.join(root, 'calls'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(result.valid, false);
    assert.equal(calls.length, auth !== 'unknown' ? 2 : 1, 'No inference under unknown authentication');
    if (auth !== 'unknown') { assert.ok(calls[1].includes('gpt-5.6-sol')); assert.match(result.error, /CLI needs an update/u); }
    assert.ok(handles.every(handle => !handle.isAlive()));
  } finally { await Promise.all(handles.map(handle => handle.close())); }
});

test('provider advisory delay persists through failure and repeated recovery keeps its original due time', t => {
  const f = memoryRecovery(t), run = f.lease(f.now);
  f.fail(run, f.now, true, 'rate_limit', { failureDetail: { phase: 'turn', promptInjectionState: 'injected', retryAfterMs: 90000, httpStatusCode: 429 } });
  const row = f.db.prepare("SELECT id,available_at FROM agent_activations WHERE kind='required_reply_recovery'").get();
  assert.ok(Date.parse(row.available_at) >= Date.parse(f.now) + 90000);
  f.restart().requiredReplyAuthority.recoverPending(run.runId, f.now);
  assert.deepEqual(f.db.prepare("SELECT id,available_at FROM agent_activations WHERE kind='required_reply_recovery'").all(), [row]);
});


test('transient refresh failure retains cached inventory and cold Chat admission without spawning again', { timeout: 30000 }, t => {
  let calls = 0, failing = false;
  return withFixture(t, async f => {
    const first = await f.createChat('Cached'); assert.equal(first.defaultModel, 'live');
    const [left, right] = await Promise.all([f.api('GET', `/api/projects/${first.projectId}/engine-models/codex`), f.api('GET', `/api/projects/${first.projectId}/engine-models/codex`)]);
    f.ok(left); f.ok(right); assert.equal(calls, 2, 'Concurrent discovery must coalesce');
    failing = true;
    assert.equal((await f.api('GET', `/api/projects/${first.projectId}/engine-models/codex?refresh=1`)).status, 503);
    const retained = f.ok(await f.api('GET', `/api/projects/${first.projectId}/engine-models/codex`));
    assert.equal(retained.models[0].id, 'live'); assert.equal(calls, 3);
    f.ok(await f.api('POST', '/api/engines/codex/recheck'));
    const afterFailure = calls;
    const [engine] = f.ok(await f.api('GET', '/api/engines'));
    assert.equal(engine.models[0].id, 'live'); assert.equal(engine.defaultModel, 'live');
    assert.equal((await f.createChat('Still usable')).defaultModel, 'live');
    assert.equal(calls, afterFailure, 'Failure cooldown must retain the roster without another helper');
  }, { modelCatalog: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); if (failing) throw new Error('Controlled refresh unavailable'); return catalog('live'); } });
});

test('a reused Codex session can select Fast then Standard without changing ordinary-turn billing tier', { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-fast-rpc-')); const handles = [];
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFile(path.join(root, 'app-server'), `
    const fs=require('node:fs');const seen={args:process.argv.slice(2),requests:[]};
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);if(m.id===undefined)return;seen.requests.push(m);fs.writeFileSync('seen.json',JSON.stringify(seen));
      const result=m.method==='initialize'?{userAgent:'ponderosa/0.143.0 (Ubuntu 26.4.0; x86_64) unknown (ponderosa; 1.0.0)'}:m.method==='turn/start'?{turn:{id:'turn'}}:{thread:{id:'thread'},model:'fixture'};
      console.log(JSON.stringify({id:m.id,result}));
      if(m.method==='thread/start')console.log(JSON.stringify({method:'account/updated'}));
    });
  `);
  let accountChanges = 0;
  const session = await new CodexAdapter({ bin: process.execPath, killGraceMs: 50 }).openSession({ cwd: root, model: 'fixture', history: [],
    signal: new AbortController().signal, onRuntimeSpawned: handle => handles.push(handle), onProviderAccountChanged: () => accountChanges++ });
  try {
    await until(()=>accountChanges===1,'managed native account update');
    for (const speed of ['standard', 'fast', 'standard']) await session.startTurn({ prompt: 'Fixture', speed });
    const seen = JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8'));
    assert.ok(seen.args.includes('features.fast_mode=true'));
    assert.equal(seen.requests.find(r => r.method === 'thread/start').params.serviceTier, null);
    assert.deepEqual(seen.requests.filter(r => r.method === 'turn/start').map(r => r.params.serviceTier), [null, 'fast', null]);
  } finally { await session.close(); }
  assert.ok(handles.every(handle => !handle.isAlive()));
});


for (const first of ['engines', 'chats']) test(`bounded provider operations survive socket inactivity without extending operation deadlines: cold ${first}`, { timeout: 15000 }, t => withFixture(t, async f => {
  const base = await f.listen();
  const request = async (url, body) => {
    const response = await fetch(base + url, body ? { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(body) } : {});
    assert.ok(response.ok, `HTTP ${response.status}`); return response.json();
  };
  if (first === 'engines') assert.equal((await request('/api/engines'))[0].models[0].id, 'live');
  const chat = await request('/api/chats', { label: 'Bounded provider wait', defaultEngine: 'codex' });
  const models = await request(`/api/projects/${chat.projectId}/engine-models/codex?refresh=1`);
  assert.equal(models.models[0].id, 'live');
  assert.equal((await request(`/api/projects/${chat.projectId}/engine-models/codex/validate`, { modelId: 'live' })).valid, true);
}, { socketIdleTimeoutMs: 50, modelCatalog: async () => { await new Promise(resolve => setTimeout(resolve, 150)); return catalog('live'); },
  modelValidator: async () => { await new Promise(resolve => setTimeout(resolve, 150)); return { valid: true, model: catalog('live').models[0] }; } }));


test('model inventory reads only initialize and paginated models, without unrelated tool/skill discovery', { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-model-only-')); const handles = [];
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFile(path.join(root, 'app-server'), `
    const fs=require('node:fs');const methods=[];
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);if(m.id===undefined)return;methods.push(m.method);fs.writeFileSync('methods.json',JSON.stringify(methods));
      const result=m.method==='initialize'?{userAgent:'ponderosa/0.143.0 (Ubuntu; x86_64)'}:{data:[{id:'live',isDefault:true}],nextCursor:null};
      console.log(JSON.stringify({id:m.id,result}));
    });
  `);
  try {
    const result = await new CodexAdapter({ bin: process.execPath, killGraceMs: 50 }).discoverModelCatalog(root, {
      signal: new AbortController().signal, onRuntimeSpawned: handle => handles.push(handle) });
    assert.equal(result.cliVersion, '0.143.0'); assert.equal(result.models[0].id, 'live');
    assert.deepEqual(JSON.parse(await readFile(path.join(root, 'methods.json'), 'utf8')), ['initialize', 'model/list']);
    assert.ok(handles.every(handle => !handle.isAlive()));
  } finally { await Promise.all(handles.map(handle => handle.close())); }
});


test('concurrent same-key cold Chat requests share one inventory discovery and survive the claim wait', { timeout: 15000 }, t => {
  let calls = 0;
  return withFixture(t, async f => {
    const base = await f.listen(), identity = crypto.randomUUID();
    const create = async () => {
      const response = await fetch(base + '/api/chats', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': identity },
        body: JSON.stringify({ label: 'Concurrent creation', defaultEngine: 'codex' }) });
      assert.ok(response.ok, `HTTP ${response.status}`); return response.json();
    };
    const [first, replay] = await Promise.all([create(), create()]);
    assert.equal(first.id, replay.id); assert.equal(calls, 1);
  }, { socketIdleTimeoutMs: 50, modelCatalog: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 150)); return catalog('live'); } });
});

test('Codex Fast presentation keeps live CLI speed descriptions and exact tier IDs', () => {
  const catalog = normalizeCodexProviderDiscovery({ cwd: process.cwd(), models: { data: [{ model: 'fixture', serviceTiers: [
    { id: 'priority', displayName: 'Fast', description: 'Live provider speed description' },
    { id: 'future-tier', displayName: 'Future', description: 'Unchanged future semantics' },
  ] }] } }).modelCatalog;
  assert.equal(catalog.models[0].serviceTiers[0].id, 'priority');
  assert.equal(catalog.models[0].serviceTiers[0].description, 'Live provider speed description. Purchased credits use 2× the Standard rate.');
  assert.equal(catalog.models[0].serviceTiers[1].description, 'Unchanged future semantics');
});

// UI014: explicit allowance exhaustion is not an ambiguous 429/backoff hint.
test('UI014 quota evidence survives normalization and missing/past resets never spend automatic retries', () => {
  assert.equal(publicProviderFailure({ code: 'quota_exhausted' }).category, 'quota_exhausted');
  assert.equal(publicProviderFailure({ detail: 'HTTP 429' }).category, 'rate_limit');
  assert.equal(publicProviderFailure({ detail: 'Quota exhausted' }).category, 'quota_exhausted');
  assert.equal(providerRecoveryDelay('quota_exhausted', 1), null);
  const now = Date.parse('2026-10-23T20:00:00Z'), reset = '2026-10-24T01:00:00.000Z';
  assert.equal(providerRecoveryDelay('quota_exhausted', 1, true, 0, reset, now), 5 * 3600000);
  assert.equal(providerRecoveryDelay('quota_exhausted', 1, true, 0, new Date(now - 1).toISOString(), now), null);
  assert.equal(providerRecoveryDelay('quota_exhausted', 6, true, 0, reset, now), null);
});
for (const accepted of [false, true]) test(`UI014 quota without reset holds exact work for explicit retry, accepted=${accepted}`, t => {
  const f = memoryRecovery(t), run = f.lease(f.now);
  f.fail(run, f.now, accepted, 'quota_exhausted', { failureDetail: { phase: accepted ? 'provider_execution' : 'prompt_submission', promptInjectionState: accepted ? 'injected' : 'not_injected', engineId: 'codex', model: 'fixture-model' } });
  f.restart();
  assert.equal(f.lease(new Date(Date.parse(f.now) + 86400000).toISOString()), undefined);
  const [receipt] = f.store().deliveryReceiptsForCommunication('project', 'communication');
  assert.equal(receipt.canRetry, true); assert.equal(Boolean(receipt.retryMayDuplicate), accepted);
  assert.equal(receipt.providerFailure.category, 'quota_exhausted');
  assert.equal(receipt.providerFailure.providerId, 'codex');
  assert.equal(receipt.providerFailure.recovery, 'action_required');
  assert.equal(receipt.providerFailure.resetAt, undefined);
  const retry = f.store().retryMessageDelivery({ projectId: 'project', activationId: f.root, idempotencyKey: 'quota-operator-retry', now: f.now });
  assert.equal(retry.accepted, true);
});

test('UI014 uninjected quota reset preserves exact time and six-attempt lineage across restart', t => {
  const accepted = false, f = memoryRecovery(t); let now = f.now;
  for (let attempt=1; attempt<=6; attempt++) {
    const run=f.lease(now); assert.ok(run);
    const resetAt=new Date(Date.parse(now)+3600000).toISOString();
    f.fail(run,now,accepted,'quota_exhausted',{failureDetail:{phase:'provider_execution',promptInjectionState:accepted?'injected':'not_injected',engineId:'codex',model:'fixture-model',quotaResetAt:resetAt}});
    f.restart();
    const [receipt]=f.store().deliveryReceiptsForCommunication('project','communication');
    assert.equal(receipt.providerFailure.providerId,'codex'); assert.equal(receipt.providerFailure.resetAt,resetAt);
    if(attempt===6){assert.equal(receipt.providerFailure.recovery,'stopped');assert.equal(f.lease(resetAt),undefined);break;}
    assert.equal(receipt.providerFailure.recovery,'scheduled'); assert.equal(receipt.providerFailure.nextRetryAt,resetAt);
    assert.equal(f.lease(new Date(Date.parse(resetAt)-1).toISOString()),undefined);
    now=resetAt;
  }
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n,6);
});

test('UI014 acknowledged quota preserves reset evidence without replaying accepted work after restart', t => {
  const f = memoryRecovery(t), run = f.lease(f.now), resetAt = new Date(Date.parse(f.now) + 3600000).toISOString();
  f.fail(run, f.now, true, 'quota_exhausted', { failureDetail: { phase: 'provider_execution', promptInjectionState: 'injected', engineId: 'codex', model: 'fixture-model', quotaResetAt: resetAt } });
  f.restart();
  for (const time of [resetAt, new Date(Date.parse(resetAt) + 86400000).toISOString()]) assert.equal(f.lease(time), undefined);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM agent_activations WHERE state IN ('pending', 'retry_pending')").get().n, 0);
  const [receipt] = f.store().deliveryReceiptsForCommunication('project', 'communication');
  assert.equal(receipt.providerFailure.resetAt, resetAt); assert.equal(receipt.providerFailure.recovery, 'action_required');
  assert.equal(receipt.providerFailure.nextRetryAt, undefined); assert.equal(receipt.canRetry, true); assert.equal(receipt.retryMayDuplicate, true);
  const retry = f.store().retryMessageDelivery({ projectId: 'project', activationId: f.root, idempotencyKey: 'acknowledged-quota-explicit-retry', now: resetAt });
  assert.equal(retry.accepted, true); assert.equal(f.store().retryMessageDelivery({ projectId: 'project', activationId: f.root, idempotencyKey: 'acknowledged-quota-explicit-retry', now: resetAt }).replayed, true);
  assert.ok(f.lease(resetAt));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n, 2);
});

test('UI014 adapter evidence distinguishes explicit quota/reset, ambiguous 429, temporary throttle, and informational usage', async () => {
  const {mapClaudeEvent}=await import('../../packages/engines/dist/claude-events.js');
  const reset=Date.parse('2026-10-24T01:00:00Z')/1000;
  const envelope=JSON.stringify({type:'error',status:429,error:{type:'usage_limit_reached',resets_at:reset,message:'private-fixture-detail'}});
  const [codex]=mapCodexAppServerNotification({method:'turn/completed',params:{turn:{status:'failed',error:{message:envelope,codexErrorInfo:'usageLimitExceeded'}}}},process.cwd());
  const visible=publicProviderFailureEvent(codex);
  assert.equal(visible.category,'quota_exhausted');assert.equal(visible.quotaResetAt,'2026-10-24T01:00:00.000Z');assert.doesNotMatch(JSON.stringify(visible),/private-fixture/u);
  assert.equal(publicProviderFailure({detail:'temporary throttle'}).category,'throttled');
  for(const status of ['allowed','allowed_warning']) assert.deepEqual(mapClaudeEvent({type:'rate_limit_event',rate_limit_info:{status,resetsAt:reset,utilization:1}}),[]);
  assert.deepEqual(mapClaudeEvent({type:'rate_limit_event',rate_limit_info:{status:'rejected',overageStatus:'allowed',resetsAt:reset}}),[]);
  const [claude]=mapClaudeEvent({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'seven_day_opus',resetsAt:reset}});
  assert.equal(claude.category,'quota_exhausted');assert.equal(claude.quotaResetAt,visible.quotaResetAt);assert.equal(claude.quotaLimit,'weekly_model');
  const [extra]=mapClaudeEvent({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'overage',isUsingOverage:true,resetsAt:reset}});
  assert.equal(extra.quotaResetAt,undefined,'Do not borrow a base-window reset for rejected extra usage');
  const [legacy]=mapClaudeEvent({type:'assistant',error:'rate_limit',message:{content:[{type:'text',text:'You’ve hit your limit · resets 2am'}]}});
  assert.equal(publicProviderFailureEvent(legacy).category,'quota_exhausted');assert.equal(legacy.quotaResetAt,undefined);
});

test('UI014 repeated uninjected quota with a past reset stops instead of looping', t => {
  const accepted=false, f=memoryRecovery(t),run=f.lease(f.now),resetAt=new Date(Date.parse(f.now)+3600000).toISOString();
  f.fail(run,f.now,accepted,'quota_exhausted',{failureDetail:{phase:'provider_execution',promptInjectionState:accepted?'injected':'not_injected',engineId:'codex',quotaResetAt:resetAt}});
  const next=f.lease(resetAt);assert.ok(next);
  f.fail(next,resetAt,accepted,'quota_exhausted',{failureDetail:{phase:'provider_execution',promptInjectionState:accepted?'injected':'not_injected',engineId:'codex',quotaResetAt:resetAt}});
  f.restart();assert.equal(f.lease(new Date(Date.parse(resetAt)+86400000).toISOString()),undefined);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM scheduler_runs').get().n,2);
  assert.equal(f.store().deliveryReceiptsForCommunication('project','communication')[0].providerFailure.recovery,'action_required');
});

for(const persistent of [false,true])test(`UI014 Claude ${persistent?'persistent':'one-shot'} rejection ends its owned watchdog before canonical recovery`,{timeout:15000,skip:process.platform==='win32'?'POSIX inert executable transport fixture; mapping/policy checks remain portable':false},async t=>{
 const {ClaudeStreamSession}=await import('../../packages/engines/dist/claude-stream-session.js');
 const {ClaudeAdapter}=await import('../../packages/engines/dist/claude.js');
 const root=await mkdtemp(path.join(tmpdir(),'ponderosa-quota-watchdog-')),bin=path.join(root,'inert-claude'),handles=[];let session,passed=false;
 t.after(async()=>{await session?.close();for(const handle of handles){await handle.close();assert.equal(handle.isAlive(),false)}if(passed)await rm(root,{recursive:true,force:true});else t.diagnostic('Retained owned watchdog fixture: '+root)});
 await writeFile(bin,"#!/usr/bin/env node\n"+`const event={type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:2000000000}};const emit=()=>console.log(JSON.stringify(event));if(process.argv.includes('--input-format'))require('node:readline').createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type==='user')emit()});else emit();setInterval(()=>{},1000);`,{mode:0o700});
 const options={bin,cwd:root,history:[],signal:new AbortController().signal,agentId:'quota-fixture',permissionMode:'bypassPermissions',killGraceMs:100,environment:{PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH??'')},onRuntimeSpawned:handle=>handles.push(handle)};
 let events;
 if(persistent){session=new ClaudeStreamSession(options);await session.startTurn({prompt:'Controlled quota test'});const next=await session.events[Symbol.asyncIterator]().next();events=[next.value];}
 else events=await Array.fromAsync(new ClaudeAdapter({bin,killGraceMs:100}).seed({...options,prompt:'Controlled quota test'}));
 assert.equal(events.find(event=>event.type==='error').category,'quota_exhausted');if(persistent)await session.close();assert.ok(handles.length);assert.equal(handles.every(handle=>!handle.isAlive()),true,'No independent CLI retry watchdog may remain alive');passed=true;
});

test('UI014 Codex umbrella limit code never invents allowance exhaustion or hides subscription access',()=>{
 const mapped=message=>publicProviderFailureEvent(mapCodexAppServerNotification({method:'turn/completed',params:{turn:{status:'failed',error:{message,codexErrorInfo:'usageLimitExceeded'}}}},process.cwd())[0]);
 assert.equal(mapped('Unspecified limit').category,'rate_limit');
 assert.equal(mapped("You've hit your usage limit. Try later.").category,'quota_exhausted');
 const access=mapped('To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.');
 assert.equal(access.code,'plan_entitlement');assert.equal(access.category,'authentication');assert.match(access.message,/subscription does not include access/);assert.doesNotMatch(access.message,/usage limit reached/);
 assert.equal(publicProviderFailureEvent(access).message,access.message);
});

import {AgentStore} from '@ponderosa/agents';
for(const acknowledged of [false,true])test(`typed root-exit rejection settles canonical quota once; acknowledged=${acknowledged}`,{timeout:30000},async t=>{
 let store;await withFixture(t,async f=>{
  const chat=await f.createChat('Quota ordering'),agent=await f.createIdleAgent(chat,'Quota reader'),reset=new Date(Date.now()+3600000).toISOString();
  f.plans.set(agent.id,[{emitSession:acknowledged,output:false,run:session=>session.exitWithDetail({terminalEvent:{type:'error',category:'quota_exhausted',code:'quota_exhausted',message:'Controlled quota exhausted',quotaResetAt:reset,terminalStatus:'failed'}})}]);
  await f.send(agent.id,'Original quota-bound task');
  const run=await until(()=>store.sqlite.prepare("SELECT * FROM scheduler_runs WHERE agent_id=? AND status NOT IN ('leased','running')").get(agent.id),'canonical typed failure');
  const failure=JSON.parse(run.provider_failure_json);assert.equal(failure.category,'quota_exhausted');assert.equal(failure.quotaResetAt??failure.resetAt??failure.failureDetail?.quotaResetAt,reset);
  assert.equal(store.readEvents(agent.id).filter(row=>row.event.type==='agent_lifecycle'&&row.event.status==='failed'&&row.event.executionId===run.id).length,1);
  const activations=store.sqlite.prepare('SELECT state,available_at FROM agent_activations WHERE agent_id=?').all(agent.id);
  if(!acknowledged){assert.equal(activations.filter(row=>row.state==='retry_pending').length,1);assert.equal(activations.find(row=>row.state==='retry_pending').available_at,reset);}else assert.equal(activations.filter(row=>row.state==='retry_pending').length,0,'Acknowledged work must not be blindly replayed');
  await f.reopen();assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_runs WHERE agent_id=?').get(agent.id).n,1);
 },{storeFactory:root=>store=new AgentStore(root)});
});

test('Claude root observation revokes immediately but generic settlement waits for parsed buffered quota',{timeout:10000,skip:process.platform==='win32'},async t=>{
 const {ClaudeStreamSession}=await import('../../packages/engines/dist/claude-stream-session.js');
 const root=await mkdtemp(path.join(tmpdir(),'claude-buffered-exit-')),bin=path.join(root,'fake-claude'),observations=[];let session;
 t.after(async()=>{await session?.close();await rm(root,{recursive:true,force:true})});
 await writeFile(bin,'#!/usr/bin/env node\n'+`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{if(JSON.parse(line).type!=='user')return;process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:process.argv[process.argv.indexOf('--session-id')+1]})+'\\n'+JSON.stringify({type:'rate_limit_event',rate_limit_info:{status:'rejected',rateLimitType:'five_hour',resetsAt:2000000000}})+'\\n',()=>process.exit(0));});`,{mode:0o700});
 session=new ClaudeStreamSession({bin,cwd:root,history:[],agentId:'owned-buffered',signal:new AbortController().signal,permissionMode:'bypassPermissions',killGraceMs:100,onRuntimeSpawned(){},onRuntimeRootExit:detail=>observations.push(detail),environment:{PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH??'')}});
 await session.startTurn({prompt:'Controlled request'});const iterator=session.events[Symbol.asyncIterator]();assert.equal((await iterator.next()).value.type,'session');
 await new Promise(resolve=>setTimeout(resolve,50));assert.ok(observations.some(row=>row.outputDraining));assert.equal(observations.some(row=>!row.outputDraining&&!row.terminalEvent),false);
 const error=(await iterator.next()).value;assert.equal(error.category,'quota_exhausted');await session.close();await iterator.return();
 assert.equal(observations.at(-1).terminalEvent.category,'quota_exhausted');assert.equal(session.isAlive(),false);
});

import { ClaudeAdapter } from '../../packages/engines/dist/claude.js';
import { ProviderContextRecoveryUnavailableError } from '@ponderosa/core';

test('native recovery support describes actual mapped compaction and its crash limitation',()=>{
 assert.deepEqual(new CodexAdapter({bin:'DO_NOT_EXECUTE'}).contextRecoverySupport,
  {status:'managed_compaction',crashReconciliation:'hold_without_native_query'});
 assert.deepEqual(new ClaudeAdapter({bin:'DO_NOT_EXECUTE'}).contextRecoverySupport,
  {status:'managed_compaction',crashReconciliation:'hold_without_native_query'});
 assert.equal(new ProviderContextRecoveryUnavailableError().code,'provider_context_recovery_unsupported');
});

test('explicit unsupported recovery holds exact unknown context durably without any provider input or effects',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Unknown recovery'),agent=await f.createIdleAgent(chat,'Retained Agent');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Exact original uncertain task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'accepted unknown generation');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const accepted=store.resumeSessionState(agent.id),history=store.getAgent(agent.id);
  const body={idempotencyKey:'explicit-recovery',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
    expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true};
  const before={turns:f.turns.length,commands:f.commands.length,steers:f.steers.length,probes:f.providerProbes.length};
  const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries`));
  assert.equal(status.support.status,'unsupported');assert.equal(status.boundary.sourceRunId,boundary.sourceRunId);
  assert.equal(status.sourceEvidence.sourceRunId,boundary.sourceRunId);
  assert.equal(status.sourceEvidence.nativeTailCompleteness,'unknown');assert.equal(status.sourceEvidence.priorEffects,'unknown');
  assert.equal(status.sourceEvidence.currentSessionMatches,true);assert.equal(status.sourceEvidence.providerInput.available,true);
  assert.equal(status.sourceEvidence.providerInput.promptHash,store.getProviderInput(boundary.sourceRunId).promptHash);
  assert.equal(status.sourceEvidence.historyDisposition,'retained');
  assert.ok(Number.isSafeInteger(status.sourceEvidence.lastDurableAgentEvent.sequence));
  const providerInputCount=store.sqlite.prepare('SELECT count(*) n FROM provider_inputs').get().n;
  store.sqlite.exec("CREATE TEMP TRIGGER fail_recovery_insert AFTER INSERT ON provider_context_recovery_requests BEGIN SELECT RAISE(ABORT,'controlled receipt persistence failure'); END");
  const failed=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(failed.status,503);assert.equal(failed.body.code,'context_recovery_persistence_unknown');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_context_recovery_requests').get().n,0);
  store.sqlite.exec('DROP TRIGGER fail_recovery_insert');
  const result=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(result.status,409,JSON.stringify(result.body));assert.equal(result.body.code,'provider_context_recovery_unsupported');
  assert.equal(result.body.request.state,'unsupported_fenced');assert.equal(result.body.replayed,false);
  const id=result.body.request.id;
  const replay=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(replay.body.request.id,id);assert.equal(replay.body.replayed,true);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,expectedSessionId:'foreign'})).status,409);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,idempotencyKey:'another-key'})).status,409);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,seed:'hidden replacement'})).status,400);
  assert.deepEqual(store.resumeSessionState(agent.id),accepted);assert.deepEqual(store.getAgent(agent.id),history);
  await f.send(agent.id,'Queued future human instruction');
  assert.equal(new CoordinationV3Store(store.sqlite).leaseNextRun({workerId:'refusal-test'}),undefined);
  for(const endpoint of ['compact','provider-commands']) {
   const r=await f.api('POST',`/api/agents/${agent.id}/${endpoint}`,endpoint==='compact'?{}:{name:'compact'});
   assert.equal(r.status,409);assert.equal(r.body.code,'context_recovery_held');
  }
  const stale=f.sessions.get(agent.id);const toolResult=await stale.tool('ponderosa_message',{text:'Must not escape recovery hold'});
  assert.equal(toolResult.success,false,'Old unknown Run must not regain reply/tool authority');
  await f.reopen();
  const retained=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries?idempotencyKey=explicit-recovery`));
  assert.equal(retained.request.id,id);assert.equal(retained.request.state,'unsupported_fenced');
  assert.equal(new CoordinationV3Store(store.sqlite).leaseNextRun({workerId:'after-restart'}),undefined);
  assert.deepEqual({turns:f.turns.length,commands:f.commands.length,steers:f.steers.length,probes:f.providerProbes.length},before);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  assert.deepEqual(store.resumeSessionState(agent.id),accepted);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_inputs').get().n,providerInputCount);
  assert.equal(store.readEvents(agent.id).filter(row=>row.event.type==='context_rollover_session_accepted').length,0);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${id}/dismiss`,{acknowledgeStillBlocked:false})).status,400);
  const dismissed=f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${id}/dismiss`,{acknowledgeStillBlocked:true}));
  assert.equal(dismissed.recovered,false);assert.equal(dismissed.request.state,'dismissed');
  assert.equal(store.acceptedProviderSessionContextUsage(agent.id),undefined,'Dismissal cannot manufacture context evidence');
  assert.equal(f.turns.length,before.turns,'Dismissal must not bypass unmeasurable context');
  const again=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(again.body.request.id,id);assert.equal(again.body.request.state,'dismissed');assert.match(again.body.error,/dismissed without recovering context/);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_context_recovery_requests WHERE agent_id=?').get(agent.id).n,1);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true});
});

for (const {reused, oldSource} of [
 {reused:false}, {reused:true},
 ...['missing-payload','missing-link','mismatched-payload','mismatched-link','missing-opening'].map(oldSource=>({reused:false,oldSource})),
]) test(`completed Run with unknown steer admits independent input in a fresh session (reused=${reused}${oldSource ? `, old source: ${oldSource}` : ''})`,{timeout:30000},async t=>{
 let store, browserMode='on';
 await withFixture(t,async f=>{
  const chat=await f.createChat('Completed uncertain interruption');
  const agent=reused?await f.createAgent(chat,'Existing session'):await f.createIdleAgent(chat,'First session');
  f.plans.set(agent.id,[{hold:true}]);
  await f.send(agent.id,'Original objective must be preserved');
  await until(()=>f.turns.some(turn=>turn.agentId===agent.id && /Original objective/.test(turn.input.prompt)),'original input');
  const session=f.sessions.get(agent.id);
  const run=store.sqlite.prepare("SELECT * FROM scheduler_runs WHERE agent_id=? AND status='running' ORDER BY fencing_token DESC LIMIT 1").get(agent.id);
  const sessionState=store.resumeSessionState(agent.id);
  await f.send(agent.id,'Unconfirmed memory update',{activeRunDelivery:'steer'});
  const readSteers=()=>store.sqlite.prepare("SELECT * FROM scheduler_prompt_injections WHERE run_id=? AND kind='steer' AND state='outcome_unknown' ORDER BY sequence").all(run.id);
  const injection=await until(()=>readSteers()[0],'uncertain steer');
  await f.send(agent.id,'A second unconfirmed correction',{activeRunDelivery:'steer'});
  const steers=await until(()=>{const rows=readSteers();return rows.length===2&&rows;},'second uncertain steer');
  session.finish();
  const completed=await until(()=>store.sqlite.prepare("SELECT * FROM scheduler_runs WHERE id=? AND status='completed'").get(run.id),'completed Run with uncertain steer');
  assert.equal(completed.prompt_injection_state,'injected','the aggregate preserves the acknowledged opening');
  const agentTurns=()=>f.turns.filter(turn=>turn.agentId===agent.id);
  const turnCount=agentTurns().length, commandCount=f.commands.length;
  const obligations=store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id);
  const readOriginalInputs=()=>store.sqlite.prepare('SELECT a.id,a.payload_json FROM agent_activations a JOIN scheduler_run_activations attached ON attached.activation_id=a.id WHERE attached.run_id=? ORDER BY a.id').all(run.id);
  let originalInputs=readOriginalInputs();
  assert.ok(JSON.stringify(originalInputs).includes('Original objective must be preserved'));
  assert.ok(JSON.stringify(originalInputs).includes('Unconfirmed memory update'));
  const boundary=store.uncertainProviderContextRecoveryBoundary(agent.id);
  assert.ok(boundary,'The exact completed Run and unknown steer must expose explicit recovery');
  assert.equal(boundary.sourceRunId,run.id);assert.equal(boundary.providerSessionId,sessionState.sessionId);
  assert.equal(store.acceptedProviderSessionContextUsage(agent.id),undefined);
  assert.equal(store.providerCommandContextBoundary(agent.id),undefined);
  const oldPacket=store.getProviderInput(run.id,true);
  assert.ok(runtimeToolsRequireManagedBrowser(oldPacket.sourceManifest.normalRuntimeContract.dynamicTools));
  for(const mutate of [
   () => store.sqlite.prepare("UPDATE scheduler_prompt_injections SET state='submitted' WHERE run_id=? AND kind='steer'").run(run.id),
   () => store.sqlite.prepare("UPDATE scheduler_runs SET provider_session_id='foreign-session' WHERE id=?").run(run.id),
   () => store.sqlite.prepare("UPDATE scheduler_prompt_injections SET state='submitted' WHERE run_id=? AND kind='turn'").run(run.id),
  ]) assert.throws(()=>store.sqlite.transaction(()=>{
   mutate();assert.equal(store.uncertainProviderContextRecoveryBoundary(agent.id),undefined,'Recovery requires both exact unknown steer and acknowledged turn');
   throw Error('restore held evidence');
  })(),/restore held evidence/);
  store.sqlite.transaction(()=>{
    store.sqlite.prepare("UPDATE scheduler_runs SET prompt_injection_state='injecting' WHERE id=?").run(run.id);
    assert.equal(store.uncertainProviderContextRecoveryBoundary(agent.id)?.sourceRunId,run.id,'legacy aggregate retains the same boundary');
    store.sqlite.prepare("UPDATE scheduler_runs SET prompt_injection_state='injected' WHERE id=?").run(run.id);
  })();
  browserMode='off';
  await f.reopen();
  assert.deepEqual(store.uncertainProviderContextRecoveryBoundary(agent.id),boundary);
  if (!oldSource) assert.throws(()=>store.sqlite.transaction(()=>{
   store.sqlite.prepare("UPDATE scheduler_prompt_injections SET provider_turn_id=NULL WHERE run_id=? AND kind='turn'").run(run.id);
   assert.equal(store.uncertainProviderContextRecoveryBoundary(agent.id),undefined);
   assert.equal(store.providerCommandContextBoundary(agent.id),undefined,'Missing opening proof does not clear the native-command hold');
   throw Error('restore opening evidence');
  })(),/restore opening evidence/);
  const [oldMember]=JSON.parse(injection.activation_ids_json);
  if (oldSource==='missing-payload') store.sqlite.prepare("UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.communication.eventId') WHERE id=?").run(oldMember);
  if (oldSource==='missing-link') store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='communication'").run(oldMember);
  if (oldSource==='mismatched-link') {
   const [sibling]=JSON.parse(steers[1].activation_ids_json);
   const siblingSource=store.sqlite.prepare("SELECT source_id FROM activation_sources WHERE activation_id=? AND source_kind='communication'").get(sibling);
   store.sqlite.prepare("UPDATE activation_sources SET source_id=? WHERE activation_id=? AND source_kind='communication'").run(siblingSource.source_id,oldMember);
   store.sqlite.prepare("UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.communication.eventId') WHERE id=?").run(oldMember);
  }
  if (oldSource==='missing-opening') {
   store.sqlite.prepare("UPDATE scheduler_prompt_injections SET provider_turn_id=NULL WHERE run_id=? AND kind='turn'").run(run.id);
   assert.equal(store.uncertainProviderContextRecoveryBoundary(agent.id),undefined);
   assert.equal(store.providerCommandContextBoundary(agent.id),undefined);
  }
  if (oldSource==='mismatched-payload') store.sqlite.prepare("UPDATE agent_activations SET payload_json=json_set(payload_json,'$.communication.eventId','wrong-event') WHERE id=?").run(oldMember);
  originalInputs=readOriginalInputs();
  const other=await f.createIdleAgent(reused?chat:await f.createChat('Independent Chat'),'Second Agent');
  await f.send(other.id,'Independent other Agent task');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status='completed'").get(other.id),'other Agent completes with source hold intact');
  assert.equal(agentTurns().length,turnCount);
  const sendOptions={idempotencyKey:randomUUID()};
  const sent=await f.send(agent.id,'Later independent request',sendOptions);
  const repeated=await f.send(agent.id,'Later independent request',sendOptions);
  assert.equal(repeated.communicationEventId,sent.communicationEventId);
  const queued=store.sqlite.prepare(`SELECT id,payload_json FROM agent_activations
    WHERE agent_id=? AND json_extract(payload_json,'$.communication.eventId')=?`).get(agent.id,sent.communicationEventId);
  assert.ok(queued);
  if (oldSource && oldSource!=='missing-payload') {
   const outcome=await until(()=>store.sqlite.prepare(`SELECT 'held' AS status FROM activation_sources
     WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'
     UNION ALL SELECT 'leased' FROM scheduler_run_activations WHERE activation_id=?`).get(queued.id,queued.id),
     'unverifiable historical source stays on the review path');
   assert.equal(outcome.status,'held');
   assert.equal(agentTurns().length,turnCount);
   assert.deepEqual(readSteers(),steers);
   return;
  }
  const successor=await until(()=>store.sqlite.prepare(`SELECT r.id,r.provider_session_id
    FROM scheduler_run_activations a JOIN scheduler_runs r ON r.id=a.run_id
    WHERE a.activation_id=? AND r.status='completed' AND r.prompt_injection_state='injected'`).get(queued.id),'independent task completes in an accepted native generation');
  assert.notEqual(successor.provider_session_id,sessionState.sessionId);
  const packet=store.getProviderInput(successor.id,true);
  assert.ok(packet.exactPrompt.includes('Later independent request'),'Fresh packet contains the independent instruction marker');
  assert.ok(!packet.exactPrompt.includes('Unconfirmed memory update'),'Fresh provider packet excludes the unknown steer marker');
  assert.ok(!packet.exactPrompt.includes('A second unconfirmed correction'),'No uncertain sibling becomes part of the independent input');
  assert.equal(runtimeToolsRequireManagedBrowser(packet.sourceManifest.normalRuntimeContract.dynamicTools),false);
  assert.ok(/Earlier work may have had uncertain effects and must not be resumed or replayed/.test(packet.exactPrompt), 'Fresh packet includes the independent-work guidance');
  assert.equal(f.commands.length,commandCount,'The uncertain generation is not compacted automatically');
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(run.id),completed);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE id=?').get(injection.id),injection);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id),obligations);
  assert.deepEqual(store.sqlite.prepare('SELECT a.id,a.payload_json FROM agent_activations a JOIN scheduler_run_activations attached ON attached.activation_id=a.id WHERE attached.run_id=? ORDER BY a.id').all(run.id),originalInputs);
  await f.reopen();
  assert.equal(store.sqlite.prepare('SELECT state FROM scheduler_prompt_injections WHERE id=?').get(injection.id).state,'outcome_unknown');
  const next=await until(()=>f.turns.find(turn=>turn.agentId===agent.id && /Later independent request/.test(turn.input.prompt)),'same independent task following fresh admission');
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs r JOIN scheduler_run_activations attached ON attached.run_id=r.id WHERE attached.activation_id=? AND r.status='completed'").get(queued.id),'queued task completed once after context repair');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,1);
  assert.equal(next.sessionId,successor.provider_session_id,'The exact fresh packet remains attributed after restart');
  assert.equal((await f.send(agent.id,'Later independent request',sendOptions)).communicationEventId,sent.communicationEventId);
  assert.equal(agentTurns().length,turnCount+1,'Only the explicit separate task may start');
  assert.deepEqual(readSteers(),steers);
  const v3=new CoordinationV3Store(store.sqlite);
  const lateLease={runId:run.id,fencingToken:run.fencing_token,projectId:run.project_id,agentId:run.agent_id,
    scopeKey:run.scope_key,providerSessionId:sessionState.sessionId,injectionId:injection.id,
    openingTurnId:store.sqlite.prepare("SELECT provider_turn_id FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'").get(run.id).provider_turn_id,
    activationIds:JSON.parse(injection.activation_ids_json)};
  assert.throws(()=>v3.acknowledgeSteering(lateLease,run.lease_owner,{kind:'opening_turn',turnId:lateLease.openingTurnId}),/lost the exact opening/);
  assert.deepEqual(readSteers(),steers);
  if (oldSource==='missing-payload') {
   assert.ok(store.clearResumeSession(agent.id,'tool_contract_changed'));
   const freshSeed=await f.send(agent.id,'Later independently seeded task');
   const seeded=await until(()=>store.sqlite.prepare(`SELECT r.id,r.provider_session_id FROM scheduler_runs r
     JOIN scheduler_run_activations attached ON attached.run_id=r.id
     JOIN agent_activations a ON a.id=attached.activation_id
     WHERE r.status='completed' AND json_extract(a.payload_json,'$.communication.eventId')=?`).get(freshSeed.communicationEventId),
     'later fresh seed completes');
   assert.notEqual(seeded.provider_session_id,successor.provider_session_id);
   const freshPacket=store.getProviderInput(seeded.id,true);
   for(const marker of ['Unconfirmed memory update','A second unconfirmed correction']){
    assert.ok(!freshPacket.exactPrompt.includes(marker),'Later fresh seed keeps unknown input separated');
   }
   assert.deepEqual(readSteers(),steers);
   assert.ok(store.clearResumeSession(agent.id,'tool_contract_changed'));
   store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='communication'").run(oldMember);
   const blockedSeed=await f.send(agent.id,'Fresh seed with now incomplete source proof');
   const held=await until(()=>store.sqlite.prepare(`SELECT s.source_kind FROM agent_activations a
     JOIN activation_sources s ON s.activation_id=a.id
     WHERE json_extract(a.payload_json,'$.communication.eventId')=? AND s.source_kind='settings_transition_reservation_wait'`)
     .get(blockedSeed.communicationEventId),'later seed held when prior source proof is lost');
   assert.ok(held);
   assert.equal(agentTurns().length,turnCount+2);
   assert.deepEqual(readSteers(),steers);
  }
 },{serverFactory:options=>createServer({...options,managedBrowserPolicy:{mode:browserMode,source:'environment'}}),
  storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  steeringResponse:async()=>{throw Error('Controlled unknown delivery');},
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'}});
});

test('recovery refuses a completed or busy source rather than opening a proof turn',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery eligibility'),agent=await f.createAgent(chat,'Completed source');
  const accepted=store.resumeSessionState(agent.id),run=store.sqlite.prepare('SELECT id FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token DESC LIMIT 1').get(agent.id);
  const body={idempotencyKey:'not-eligible',expectedSessionId:accepted.sessionId,expectedSourceRunId:run.id,
    expectedToolContractHash:accepted.toolContractHash,acknowledgeUnknownEffects:true};
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body)).status,409);
  await f.hold(agent.id);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body)).status,409);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_context_recovery_requests').get().n,0);
 },{storeFactory:root=>store=new AgentStore(root)});
});

test('recovery admission waits for an in-flight Agent native command before retaining its refusal hold',{timeout:30000},async t=>{
 let store,releaseCommand,commandEntered=false;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery command boundary'),agent=await f.createIdleAgent(chat,'Unknown source');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Original uncertain task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  f.capabilities.commands.push({name:'inspect',description:'Inert fixture command',source:'adapter-implemented',acceptsArguments:false,insertText:'/inspect',status:'available',invocation:'runtime'});
  const first=f.api('POST',`/api/agents/${agent.id}/provider-commands`,{name:'inspect'});
  await until(()=>commandEntered,'inert command waiting');
  try {
   const body={idempotencyKey:'after-command',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
    expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true};
   const busy=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
   assert.equal(busy.status,409);assert.match(busy.body.error,/active/);
   const overlap=await f.api('POST',`/api/agents/${agent.id}/provider-commands`,{name:'inspect'});
   assert.equal(overlap.status,409);assert.equal(f.commands.length,1);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM provider_context_recovery_requests').get().n,0);
   releaseCommand();assert.equal((await first).status,200);
   const refused=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
   assert.equal(refused.body.code,'provider_context_recovery_unsupported');
   assert.equal(refused.body.request.state,'unsupported_fenced');
  } finally {releaseCommand?.();await first;}
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
   providerCommandResult:async()=>{commandEntered=true;await new Promise(resolve=>releaseCommand=resolve);return {message:'Inert read-only fixture response'};}});
});


for (const outcome of ['completed','outcome_unknown']) test(`retained-contract recovery compacts once and preserves unknown source work (${outcome})`,{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Managed recovery'),agent=await f.createIdleAgent(chat,'Persistent recovery owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Unknown work must not be replayed');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const packet=store.acceptedProviderSessionInput(agent.id);
  const contract=packet.sourceManifest.normalRuntimeContract;
  assert.equal(contract.contractHash,boundary.toolContractHash);
  assert.equal(contract.engineId,'codex'); assert.ok(contract.dynamicTools.some(x=>x.name==='ponderosa_message'));
  assert.equal(contract.speed,'standard'); assert.ok(packet.exactSystemPrompt);
  assert.equal('environment' in contract,false,'Run tokens and credential selectors must not be retained');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const turns=f.turns.length,commands=f.commands.length;
  const body={idempotencyKey:'recover-once',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
   expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true};
  const result=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(result.body.request.progress.phase,outcome==='completed'?'context_accepted':'held',JSON.stringify(result.body));
  assert.equal(result.body.request.progress.nativeInvoked,true);
  assert.equal(result.body.sourceWork,'held_unknown');
  assert.equal(f.turns.length,turns);assert.equal(f.commands.length,commands+1);
  assert.equal(f.commands.at(-1).sessionId,boundary.providerSessionId);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  await f.reopen();
  const replay=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  assert.equal(replay.body.replayed,true);assert.equal(f.commands.length,commands+1);assert.equal(f.turns.length,turns);
  const authority=new CoordinationV3Store(store.sqlite).contextRecovery;
  assert.equal(authority.reserveOperation(agent.id,result.body.request.id),false);
  if(outcome==='completed') {
   assert.equal(store.acceptedProviderSessionContextUsage(agent.id).usage.usedTokens,1000);
   f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${result.body.request.id}/dismiss`,{acknowledgeStillBlocked:true}));
   const before=(await f.detail(agent.id)).runs.map(x=>x.id);
   await f.send(agent.id,'Independent new instruction; preserve uncertain original work');
   await f.settled(agent.id,before);
   assert.equal(f.turns.length,turns+1,'Only the independent new work may execute');
   assert.equal(f.turns.at(-1).sessionId,boundary.providerSessionId,'New work must retain the native history');
   assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  } else {
   f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${result.body.request.id}/dismiss`,{acknowledgeStillBlocked:true}));
   const another=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,idempotencyKey:'cannot-replay-with-new-key'});
   assert.equal(another.status,409);assert.equal(f.commands.length,commands+1);
  }
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
   providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
   providerCommandResult:({sessionId})=>outcome==='completed'?{outcome,contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}}:{outcome,message:'Controlled uncertain native compaction'}});
});

test('recovery reservation crash never repeats a native command and explicit stop reconciles process custody',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery reservation'),agent=await f.createIdleAgent(chat,'Unknown owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Retain this exact task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const authority=new CoordinationV3Store(store.sqlite).contextRecovery;
  const r=authority.request({...boundary,idempotencyKey:'reserved-before-crash'}).request;
  assert.equal(authority.reserveOperation(agent.id,r.id),true);
  authority.advanceOperation(agent.id,r.id,'reserved','drained');
  authority.advanceOperation(agent.id,r.id,'drained','native_started');
  assert.throws(()=>authority.advanceOperation(agent.id,r.id,'native_started','context_accepted',{usedTokens:NaN}));
  await f.reopen();
  const reopened=new CoordinationV3Store(store.sqlite).contextRecovery;
  assert.equal(reopened.byKey(agent.id,'reserved-before-crash').progress.phase,'native_started');
  assert.equal(reopened.reserveOperation(agent.id,r.id),false);
  assert.throws(()=>reopened.dismiss(agent.id,r.id));
  const reconcile=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{idempotencyKey:'reserved-before-crash',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,expectedSourceFence:boundary.sourceFence,acknowledgeUnknownEffects:true,settleRecoveredContext:true});
  assert.equal(reconcile.status,409);assert.equal(reconcile.body.request.state,'unsupported_fenced');assert.equal(reconcile.body.request.progress.phase,'native_started');assert.equal(f.commands.length,0,'guided reconciliation never repeats unknown native input');
  const stopped=f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${r.id}/stop`,{}));
  assert.equal(stopped.stopRequested,true);assert.equal(stopped.request.progress.phase,'held');
  assert.equal(stopped.request.progress.nativeInvoked,true);assert.equal(f.commands.length,0);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true});
});


test('a legacy accepted packet without the retained contract cannot launch managed recovery',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Legacy recovery'),agent=await f.createIdleAgent(chat,'Legacy owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Do not reconstruct unknown native history');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const packet=store.acceptedProviderSessionInput(agent.id),manifest={...packet.sourceManifest};
  delete manifest.normalRuntimeContract;
  store.sqlite.prepare('UPDATE provider_inputs SET source_manifest_json=? WHERE execution_id=?').run(JSON.stringify(manifest),packet.executionId);
  const result=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{
   idempotencyKey:'legacy-hold',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
   expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true});
  assert.equal(result.status,409);assert.equal(result.body.code,'provider_context_recovery_unsupported');
  assert.equal(result.body.request.progress,undefined);assert.equal(f.commands.length,0);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
   providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'}});
});


test('cold Compact uses a future retained normal contract without task replay',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Cold native command'),agent=await f.createAgent(chat,'Retained command owner');
  const packet=store.acceptedProviderSessionInput(agent.id),session=store.resumeSessionState(agent.id);
  assert.equal(packet.sourceManifest.normalRuntimeContract.contractHash,session.toolContractHash);
  f.capabilities.commands.push({name:'compact',description:'Controlled structured compaction',source:'adapter-implemented',acceptsArguments:false,insertText:'/compact',status:'available',invocation:'runtime'});
  const turns=f.turns.length;
  await f.reopen();
  f.ok(await f.api('POST','/api/engines/codex/recheck'));
  const result=f.ok(await f.api('POST',`/api/agents/${agent.id}/provider-commands`,{name:'compact'}));
  assert.equal(result.outcome,'completed');assert.equal(f.commands.at(-1).sessionId,session.sessionId);
  assert.equal(f.turns.length,turns);assert.equal(store.resumeSessionState(agent.id).sessionId,session.sessionId);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
   providerCommandResult:({sessionId})=>({outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}})});
});


test('human Stop fences an in-flight recovery acceptance without replaying source work',{timeout:30000},async t=>{
 let store,releaseCommand,entered=false;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Stop recovery'),agent=await f.createIdleAgent(chat,'Stoppable owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Unknown source remains preserved');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const body={idempotencyKey:'stop-exact-recovery',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
   expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true,expectedSourceFence:boundary.sourceFence,settleRecoveredContext:true};
  const recovery=f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);
  await until(()=>entered,'controlled compaction started');
  try {
   const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries`));
   assert.equal(status.request.progress.phase,'native_started');
   assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries/foreign/stop`,{})).status,409);
   assert.equal(f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries/${status.request.id}/stop`,{})).stopRequested,true);
   releaseCommand();
   const stopped=await recovery;
   assert.equal(stopped.body.request.progress.phase,'held');assert.equal(stopped.body.recoveredContext,false);
   assert.equal(store.acceptedProviderSessionContextUsage(agent.id),undefined);assert.equal(f.commands.length,1);
  }finally{releaseCommand?.();await recovery;}
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
   providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
   providerCommandResult:async({sessionId})=>{entered=true;await new Promise(resolve=>releaseCommand=resolve);
    return {outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}};}});
});

// Deferred source: exact durable occupancy reconciles only the local phase-write gap.
test('recorded recovery completion survives phase loss without repeating native input',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recorded recovery'),agent=await f.createIdleAgent(chat,'Unknown owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Original unknown work');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const authority=new CoordinationV3Store(store.sqlite).contextRecovery;
  const r=authority.request({...boundary,idempotencyKey:'recorded-gap'}).request;
  authority.reserveOperation(agent.id,r.id);authority.advanceOperation(agent.id,r.id,'reserved','drained');
  authority.advanceOperation(agent.id,r.id,'drained','native_started');
  assert.equal(authority.reconcileRecordedCompletion(agent.id,r.id),false,'missing native result cannot be accepted as measured usage');
  const before=f.commands.length,original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  await until(()=>f.sessions.get(agent.id) && !f.sessions.get(agent.id).isAlive(),'original process exit');
  // This test drives recovery phases directly, so explicitly invoke the same
  // OS-backed reconciliation that the normal recovery service performs.
  const {ProviderProcessAuthority}=await import('../../apps/server/dist/provider-process-authority.js');
  const processRow=store.sqlite.prepare('SELECT worker_id FROM provider_process_authority WHERE agent_id=?').get(agent.id);
  if(processRow)new ProviderProcessAuthority(store.sqlite,processRow.worker_id).pruneExited();
  assert.equal(store.sqlite.prepare('SELECT 1 FROM provider_process_authority WHERE agent_id=?').get(agent.id),undefined);
  const event=store.recordProviderRecoveryContextUsage(agent.id,r.id,{usedTokens:1234,windowTokens:100000});assert.ok(event);
  assert.throws(()=>store.sqlite.transaction(()=>{
   store.sqlite.prepare('UPDATE scheduler_runs SET fencing_token=fencing_token+1 WHERE id=?').run(boundary.sourceRunId);
   assert.throws(()=>authority.reconcileRecordedCompletion(agent.id,r.id),/source authority changed/);throw Error('restore exact source');
  })(),/restore exact source/);
  await f.reopen();
  const reopened=new CoordinationV3Store(store.sqlite).contextRecovery;
  assert.equal(reopened.reconcileRecordedCompletion(agent.id,r.id),true);
  assert.equal(reopened.active(agent.id).progress.contextUsageEventSequence,event.seq);
  assert.equal(reopened.active(agent.id).progress.sourceWork,'held_unknown');
  assert.equal(reopened.reconcileRecordedCompletion(agent.id,r.id),false,'accepted phase is not rewritten');
  assert.equal(reopened.reserveOperation(agent.id,r.id),false);assert.equal(f.commands.length,before);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true});
});


test('UI014 outage projection clears only after a newer completed attempt in the same canonical lineage',t=>{
 const f=memoryRecovery(t),first=f.lease(f.now);
 f.fail(first,f.now,true,'unavailable',{retryable:false,failureDetail:{phase:'provider_execution',promptInjectionState:'injected',engineId:'codex'}});
 const initial=f.store().deliveryReceiptsForCommunication('project','communication')[0];
 assert.equal(initial.providerFailure.category,'unavailable');assert.equal(initial.providerFailure.activityId,undefined,'Without a canonical Activity record, the receipt must not invent a pointer');
 assert.deepEqual(f.store().deliveryReceiptsForCommunication('other-project','communication'),[]);
 const at=new Date(Date.parse(f.now)+1000).toISOString();
 const retry=f.store().retryMessageDelivery({projectId:'project',activationId:f.root,idempotencyKey:'outage-projection-explicit-retry',now:at});assert.equal(retry.accepted,true);
 const next=f.lease(at);assert(next);assert.notEqual(next.runId,first.runId);
 f.store().markRunStarted(next.runId,next.fencingToken,at);
 f.store().preparePromptInjection({injectionId:next.injectionId,runId:next.runId,fencingToken:next.fencingToken,prompt:'Controlled explicit recovery',now:at});
 f.store().markPromptSubmitted({injectionId:next.injectionId,runId:next.runId,fencingToken:next.fencingToken,now:at});
 f.store().acknowledgePromptInjection({injectionId:next.injectionId,runId:next.runId,fencingToken:next.fencingToken,now:at});
 f.store().completeRun(next.runId,next.fencingToken,at);
 const receipt=f.store().deliveryReceiptsForCommunication('project','communication')[0];
 assert.equal(receipt.providerFailure,undefined,'A completed newer same-work attempt suppresses the old outage');
 assert.equal(f.db.prepare('SELECT count(*) n FROM scheduler_runs').get().n,2);
});


test('Stop retains native context for one queued independent task without reviving stopped work',{timeout:45000},async t=>{
 let store,release;const resultGate=new Promise(resolve=>release=resolve);const nativeFindings=new Map(),finding='NATIVE_ONLY_FINDING_'+randomUUID();
 await withFixture(t,async f=>{
  const chat=await f.createChat('Stop context continuity'),agent=await f.createIdleAgent(chat,'Persistent stopped owner');
  f.plans.set(agent.id,[{run:async session=>{
   nativeFindings.set(session.engineAgentId,finding);
   session.events.push({type:'text',delta:finding});
   const reply=await session.tool('ponderosa_message',{text:'Earlier research completed.'});assert.equal(reply.success,true,reply.text);
  }}]);
  await f.send(agent.id,'Complete earlier research.');await f.settled(agent.id);
  const saved=store.resumeSessionState(agent.id);assert.ok(saved?.sessionId);
  assert.equal(store.getConversationMessages(chat.id,'main').some(row=>row.text.includes(finding)),false,'The material finding was not published as Communication');
  f.plans.set(agent.id,[{hold:true}]);
  await f.send(agent.id,'Stop this separate original objective.');
  const running=await until(()=>store.sqlite.prepare("SELECT * FROM scheduler_runs WHERE agent_id=? AND status='running' ORDER BY fencing_token DESC LIMIT 1").get(agent.id),'second running task');
  const stopped=f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:running.id,idempotencyKey:'stop-native-context'}));
  assert.equal(stopped.cancelled,true);
  const cleanup=await until(()=>store.sqlite.prepare("SELECT id FROM provider_operation_outbox WHERE run_id=? AND idempotency_key=? AND state='completed'").get(running.id,`cancel:${agent.id}:stop-native-context`),'observed exact Stop cleanup');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(running.id);
  assert.equal(original.status,'cancelled');assert.equal(store.resumeSessionState(agent.id).sessionId,saved.sessionId);
  assert.equal(store.stoppedProviderSessionBoundary(agent.id).cleanupConfirmed,true);
  const obligations=store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(running.id);
  assert(obligations.every(row=>['cancelled','superseded','satisfied'].includes(row.state)));
  const sourceInputs=store.sqlite.prepare('SELECT * FROM provider_inputs WHERE execution_id=?').get(running.id);
  await f.reopen();assert.equal(store.resumeSessionState(agent.id).sessionId,saved.sessionId);
  const turnCount=f.turns.length,commandCount=f.commands.length,newTask='A separate new task must use the earlier research.';
  f.plans.set(agent.id,[{run:async(session,input)=>{
   assert(input.prompt.includes(newTask));assert.equal(nativeFindings.get(session.engineAgentId),finding,'A fresh seed loses the prior native-only finding');
   const reply=await session.tool('ponderosa_message',{text:'Retained result: '+nativeFindings.get(session.engineAgentId)});assert.equal(reply.success,true,reply.text);
  }}]);
  await f.send(agent.id,newTask);
  const queued=await until(()=>store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a
   WHERE a.agent_id=? AND a.state IN ('pending','retry_pending')`).get(agent.id),'independent task held before submission');
  assert(JSON.stringify(queued.payload_json).includes(newTask));assert.equal(f.turns.length,turnCount);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs WHERE agent_id=? AND fencing_token>? AND prompt_injection_state<>'not_injected'").get(agent.id,original.fencing_token).n,0);
  const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries`));
  const boundary=status.boundary;assert.equal(boundary.sourceRunId,running.id);assert.equal(status.sourceEvidence.sourceRunStatus,'cancelled');
  const maintenance=await until(()=>{const r=new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id);return r?.progress?.phase==='native_started'&&r},'same-session automatic recovery');
  const body={idempotencyKey:store.sqlite.prepare('SELECT idempotency_key FROM provider_context_recovery_requests WHERE id=?').get(maintenance.id).idempotency_key,expectedSessionId:saved.sessionId,expectedSourceRunId:running.id,expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true};
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,expectedSessionId:'foreign-session'})).status,409);
  store.sqlite.exec('SAVEPOINT stop_cleanup_witness');
  try{
   store.sqlite.prepare("UPDATE provider_operation_outbox SET state='pending' WHERE id=?").run(cleanup.id);
   assert.equal(store.uncertainProviderContextRecoveryBoundary(agent.id),undefined,'Incomplete cleanup cannot authorize native context recovery');
  }finally{store.sqlite.exec('ROLLBACK TO stop_cleanup_witness; RELEASE stop_cleanup_witness');}
  release();
  await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_run_activations a JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='completed'").get(queued.id),'same independent input after automatic recovery');
  assert.equal(f.commands.length,commandCount+1);assert.equal(f.commands.at(-1).name,'compact');assert.equal(f.commands.at(-1).sessionId,saved.sessionId);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(running.id),original);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(running.id),obligations);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM provider_inputs WHERE execution_id=?').get(running.id),sourceInputs);
  assert.equal((await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body)).body.replayed,true);assert.equal(f.commands.length,commandCount+1);
  const next=await until(()=>f.turns.find(turn=>turn.agentId===agent.id&&turn.input.prompt.includes(newTask)),'same queued independent task released after accepted measurement');
  assert.equal(next.sessionId,saved.sessionId);assert.equal(f.turns.length,turnCount+1);
  const independent=await until(()=>store.sqlite.prepare("SELECT r.* FROM scheduler_runs r JOIN scheduler_run_activations attached ON attached.run_id=r.id WHERE attached.activation_id=? AND r.status='completed'").get(queued.id),'independent task completed');
  assert.equal(independent.provider_session_id,saved.sessionId);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?").get(queued.id).n,1,'The original queued instruction is admitted once');
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(running.id),original);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(running.id),obligations);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  providerCommandResult:async({sessionId})=>{await resultGate;return {outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}};}});
});

for(const engine of ['codex','claude'])test(`automatic recovery admits saved input once without repeating uncertain work (${engine})`,{timeout:45000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Automatic recovery'),agent=await f.createIdleAgent(chat,'Assistant recovery fixture');
  if(engine==='claude')f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{activeEngine:'claude'}));
  await f.send(agent.id,'Authorized prior completed objective');
  await f.settled(agent.id);
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})},{}]);
  await f.send(agent.id,'Interrupted original work');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'interrupted exact session');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  assert.equal(f.commands.length,0,'Uncertain work alone is not a recovery request');
  const sent=await f.send(agent.id,'Saved later instruction');
  const held=store.sqlite.prepare(`SELECT * FROM agent_activations WHERE agent_id=?
    AND json_extract(payload_json,'$.communication.eventId')=?`).get(agent.id,sent.communicationEventId);
  assert.ok(held);
  const successor=await until(()=>store.sqlite.prepare(`SELECT r.* FROM scheduler_run_activations a
    JOIN scheduler_runs r ON r.id=a.run_id WHERE a.activation_id=? AND r.status='completed'`).get(held.id),'new input completes once');
  assert.equal(successor.prompt_injection_state,'injected');
  assert.notEqual(successor.provider_session_id,boundary.providerSessionId);
  assert.ok(/Saved later instruction/.test(store.getProviderInput(successor.id,true).exactPrompt), 'Provider context contains the expected marker /Saved later instruction/');
  assert.ok(/Authorized prior completed objective/.test(JSON.stringify(f.turns.at(-1).history)), 'Provider context contains the expected marker /Authorized prior completed objective/');
  assert.equal(f.commands.length,0);
  assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(held.id).payload_json,held.payload_json);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(held.id).n,1);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  assert.equal(f.turns.length,3,'The two completed inputs do not replay the original uncertain work');
  const obligations=()=>store.sqlite.prepare('SELECT run_id,state FROM required_reply_obligations WHERE run_id IN (?,?) ORDER BY run_id').all(original.id,successor.id);
  assert.deepEqual(Object.fromEntries(obligations().map(row=>[row.run_id,row.state])),{[original.id]:'recovery_pending',[successor.id]:'satisfied'});
  const terminalObligations=obligations();
  const {settingsTransitionActivationHoldSql}=await import('../../packages/agents/dist/coordination-v3-settings-transition-hold.js');
  store.sqlite.exec('SAVEPOINT legacy_recovery_steering');
  try{
   store.sqlite.prepare(`UPDATE agent_activations SET dispatch_policy='steer_or_run',available_at='2000' WHERE kind='required_reply_recovery' AND json_extract(payload_json,'$.requiredReplyRecovery.sourceRunId')=?`).run(boundary.sourceRunId);
   const older=store.sqlite.prepare(`SELECT id,${settingsTransitionActivationHoldSql('a')} held FROM agent_activations a WHERE kind='required_reply_recovery' AND json_extract(payload_json,'$.requiredReplyRecovery.sourceRunId')=?`).get(boundary.sourceRunId);
   assert.equal(older.held,1,'A legacy steer policy cannot bypass the shared Run/steering selection and coalescing fence');
  }finally{store.sqlite.exec('ROLLBACK TO legacy_recovery_steering; RELEASE legacy_recovery_steering');}

  assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM agent_activations recovery JOIN scheduler_run_activations attached ON attached.activation_id=recovery.id
   WHERE recovery.kind='required_reply_recovery' AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceRunId')=?`).get(boundary.sourceRunId).n,0,'Original reply recovery is retained without leasing or coalescing into the independent Run');
  await f.reopen();
  assert.deepEqual(obligations(),terminalObligations);
  assert.equal(f.turns.length,3);
  assert.equal(f.commands.length,0);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,diagnosticProvider:true,
   providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'}});
});

import {restrictedInternalExceptionDiagnostic} from '../../apps/server/dist/provider-exception-properties.js';
test('internal exception diagnostics preserve bounded safe class/callsites without messages, credentials or accessors',()=>{
 const native=new ReferenceError('private native prompt and token=SECRET');
 const nativeDiagnostic=restrictedInternalExceptionDiagnostic(native);
 assert.equal(nativeDiagnostic.kind,'ReferenceError');assert.doesNotMatch(JSON.stringify(nativeDiagnostic),/private native|SECRET/);
 // Node 24 native stacks are accessors. The Run boundary supplies authored
 // caughtAt/ownership metadata; diagnostics must never invoke a stack getter.
 const error=new TypeError('private prompt and token=SECRET',{cause:new ReferenceError('private cause')});
 error.code='ERR_INVALID_ARG_TYPE';Object.defineProperty(error,'stack',{value:'TypeError: private prompt and token=SECRET\n at operation (/private/root/apps/server/dist/routes/provider-run-executor.js:123:4)\n at secret (https://token=SECRET)'});
 const diagnostic=restrictedInternalExceptionDiagnostic(error);assert.equal(diagnostic.kind,'TypeError');assert.equal(diagnostic.cause.kind,'ReferenceError');
 assert.equal(diagnostic.code,'ERR_INVALID_ARG_TYPE');assert.deepEqual(diagnostic.frames,['apps/server/dist/routes/provider-run-executor.js:123:4']);
 assert.doesNotMatch(JSON.stringify(diagnostic),/private prompt|private cause|SECRET|\/private\/root/);
 const injected=new Error('private prompt\n at fake (/apps/server/dist/private-token.js:1:1)');Object.defineProperty(injected,'stack',{value:'Error: '+injected.message+'\n at real (/apps/server/dist/real.js:2:3)'});assert.deepEqual(restrictedInternalExceptionDiagnostic(injected).frames,['apps/server/dist/real.js:2:3'],'multiline message text cannot become logged callsites');
 let called=0;const hostile=Object.defineProperties({},Object.fromEntries(['stack','message','cause','code'].map(name=>[name,{get(){called++;throw Error('must not run')}}])));
 assert.equal(restrictedInternalExceptionDiagnostic(hostile).kind,'Unknown');assert.equal(called,0);
 assert.equal(restrictedInternalExceptionDiagnostic(new Proxy({}, {getPrototypeOf(){throw Error('trap')}})).kind,'Unknown');
});

test('completed native recovery with failed cleanup exposes cleanup pending without an explicit Stop',{timeout:30000},async t=>{
 let store,failCleanup=false;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery cleanup'),agent=await f.createIdleAgent(chat,'Cleanup owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Retain original uncertain task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const body={idempotencyKey:'cleanup-exact',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,expectedSourceFence:boundary.sourceFence,acknowledgeUnknownEffects:true,settleRecoveredContext:true};
  try{
   const result=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body);assert.equal(result.status,503);
   const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries?idempotencyKey=${body.idempotencyKey}`));
   assert.equal(status.operationState,'cleanup_pending');assert.equal(status.request.state,'unsupported_fenced');assert.equal(status.request.progress.phase,'native_started');assert.equal(f.commands.length,1);
   assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId).status,'outcome_unknown');
  }finally{failCleanup=false;}
  await until(async()=>f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries?idempotencyKey=${body.idempotencyKey}`)).operationState==='idle','observed cleanup eventually settles');
  assert.equal(f.commands.length,1);
 },{storeFactory:directory=>store=new AgentStore(directory),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  beforeRuntimeClose:async()=>{if(failCleanup)throw Error('Controlled cleanup failure');},
  providerCommandResult:({sessionId})=>{failCleanup=true;return {outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}};}});
});

for(const change of ['authentication','access'])test(`guided settlement refuses changed ${change} after accepted native measurement`,{timeout:30000},async t=>{
 let store,billingMode='subscription';
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery authority change'),agent=await f.createIdleAgent(chat,'Exact owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Unresolved original effects');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown native source');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const body={idempotencyKey:'accepted-before-change',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true};
  const accepted=f.ok(await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,body));assert.equal(accepted.request.progress.phase,'context_accepted');
  if(change==='authentication'){billingMode='api';f.ok(await f.api('POST','/api/engines/codex/recheck'));}
  else{const {CapabilityPolicyStore}=await import('@ponderosa/agents');const {CAPABILITY_IDS}=await import('@ponderosa/core');new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserRead]});}
  const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries?idempotencyKey=${body.idempotencyKey}`));assert.equal(status.blocker.kind,change==='authentication'?'authentication':'access_changed');
  const refused=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{...body,expectedSourceFence:boundary.sourceFence,settleRecoveredContext:true});assert.equal(refused.status,409);
  assert.equal(store.sqlite.prepare('SELECT state FROM provider_context_recovery_requests WHERE id=?').get(accepted.request.id).state,'unsupported_fenced');
  assert.equal(f.commands.length,1);assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
 },{storeFactory:directory=>store=new AgentStore(directory),providerValidatesResumeBeforeTurn:true,
  providerAuthStatus:async()=>({authenticated:true,billingMode,source:'cli_status'}),
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  providerCommandResult:({sessionId})=>({outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}})});
});

function requestUncertainRecovery(f, agentId, boundary, idempotencyKey) {
 return f.api('POST',`/api/agents/${agentId}/context-recoveries`,{
  idempotencyKey,expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,
  expectedToolContractHash:boundary.toolContractHash,expectedSourceFence:boundary.sourceFence,acknowledgeUnknownEffects:true,
 });
}

for(const engine of ['codex','claude'])test(`explicit native compaction without fresh usage reconstructs once (${engine})`,{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Missing occupancy'),agent=await f.createIdleAgent(chat,'Retained session');
  if(engine==='claude')f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{activeEngine:'claude'}));
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);
  await f.send(agent.id,'Original uncertain work');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'uncertain retained source');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const requested = await requestUncertainRecovery(f,agent.id,boundary,'unmeasured-authorized-recovery');
  assert.equal(requested.status,409,'Missing measurement leaves the invoked operation held');
  assert.equal(requested.body.request.progress.nativeInvoked,true);
  await f.send(agent.id,'Retained independent input');
  const recovery=await until(()=>store.sqlite.prepare("SELECT * FROM provider_context_recovery_requests WHERE agent_id=? AND state='dismissed'").get(agent.id),'automatic canonical reconstruction');
  const progress=JSON.parse(recovery.progress_json);
  assert.equal(progress.phase,'canonical_reconstructed');assert.equal(progress.nativeOutcome,'completed');assert.equal(progress.nativeInvoked,true);
  assert.equal(progress.usedTokens,undefined);assert.equal(progress.contextUsageEventSequence,undefined);
  await until(()=>f.turns.length===2,'new input admitted');
  await f.settled(agent.id,[boundary.sourceRunId]);
  assert.notEqual(f.turns.at(-1).sessionId,boundary.providerSessionId);
  const packet=store.getProviderInput(store.sqlite.prepare('SELECT id FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token DESC LIMIT 1').get(agent.id).id);
  assert.ok(packet.sourceManifest.sources.some(source=>source.kind==='context_reference'&&source.ref.includes(recovery.id)));
  await f.reopen();
  assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id),undefined);
  assert.equal(f.commands.length,1,'Missing usage never authorizes another compaction');assert.equal(f.turns.length,2);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  const notices=f.ok(await f.api('GET','/api/notifications')).items.filter(n=>n.title.endsWith(' · Cannot Respond Yet')&&n.agentId===agent.id&&n.status==='open');
  assert.equal(notices.length,0);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,diagnosticProvider:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  providerCommandResult:()=>({outcome:'completed'})});
});

for(const persisted of [false,true])test(`maintenance waiting stays quiet and failed reads do not starve eligible work (durable progress=${persisted})`,{timeout:30000},async t=>{
 let store,release,first=true;
 const gate=new Promise(resolve=>release=resolve);
 await withFixture(t,async f=>{
  const chat=await f.createChat('Maintenance contention'),agents=[];
  for(const title of ['First','Unavailable read']){
   const agent=await f.createIdleAgent(chat,title);agents.push(agent);
   f.plans.set(agent.id,[{hold:true}]);
   await f.send(agent.id,'Task to stop: '+title);
   const running=await until(()=>store.sqlite.prepare(`SELECT id FROM scheduler_runs WHERE agent_id=?
     AND status='running' AND prompt_injection_state='injected'`).get(agent.id),'acknowledged native task '+title);
   const stopped=f.ok(await f.api('POST',`/api/agents/${agent.id}/cancel`,{targetRunId:running.id,idempotencyKey:'stop-'+title}));
   assert.equal(stopped.cancelled,true);
   await until(()=>store.stoppedProviderSessionBoundary(agent.id)?.cleanupConfirmed,'observed Stop cleanup '+title);
  }
  agents.push(await f.createIdleAgent(chat,'Following'));

  await f.send(agents[0].id,'Independent first');await until(()=>f.commands.length===1,'first native maintenance starts');
  await f.send(agents[1].id,'Independent second');await f.send(agents[2].id,'Independent third');
  const notices=f.ok(await f.api('GET','/api/notifications')).items;
  assert(!notices.some(n=>n.agentId===agents[1].id&&n.title.endsWith(' · Cannot Respond Yet')&&n.visibility!=='internal'),'An eligible Agent waiting behind native maintenance is routine');
  if(persisted){
   const authority=new CoordinationV3Store(store.sqlite).contextRecovery;
   const stopped=store.stoppedProviderSessionBoundary(agents[1].id);
   const request=authority.requestMaintenance({...stopped,sourceRunId:stopped.executionId,sourceFence:stopped.fencingToken}).request;
   authority.reserveOperation(agents[1].id,request.id);
  }
  const prepare=store.sqlite.prepare;let failures=0;
  store.sqlite.prepare=function(sql){const statement=prepare.call(this,sql);
   if(sql.includes("a.kind='human_message'")&&sql.includes('SELECT a.id FROM agent_activations a')){
    const all=statement.all.bind(statement);statement.all=(...args)=>{if(args[0]===agents[1].id&&new Error().stack.includes('context.contextRecoveryMaintenance.reconcile')){failures++;throw Error('Controlled maintenance read unavailable');}return all(...args);};
   }return statement;
  };
  try{
   release();await until(()=>f.turns.some(turn=>turn.agentId===agents[2].id&&turn.input.prompt.includes('Independent third')),'other eligible Agent progresses despite failed read',12000);
   await new Promise(resolve=>setTimeout(resolve,250));
   assert(failures>0&&failures<25,`Read failures are bounded by the owned backoff job, observed ${failures}`);
   assert.equal(f.commands.filter(command=>command.agentId===agents[1].id).length,0);
   await f.settled(agents[2].id);
   assert.equal(f.turns.filter(turn=>turn.agentId===agents[2].id).length,1);
  }finally{store.sqlite.prepare=prepare;release();}
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  providerCommandResult:async({sessionId})=>{if(first){first=false;await gate;}return {outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}};}});
});

test('persisted native measurement waits for observed drain and current authentication across restart',{timeout:30000},async t=>{
 let store,failCleanup=false,billingMode='subscription';
 await withFixture(t,async f=>{
  const chat=await f.createChat('Recovery drain custody'),agent=await f.createIdleAgent(chat,'Exact retained owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})},{}]);await f.send(agent.id,'Original uncertain task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'uncertain source');
  const requested=await requestUncertainRecovery(f,agent.id,boundary,'measured-authorized-recovery');
  assert.equal(requested.status,503,'A measured result cannot settle before cleanup');
  await f.send(agent.id,'Independent saved task');
  const authority=()=>new CoordinationV3Store(store.sqlite).contextRecovery;
  const measured=await until(()=>{const r=authority().active(agent.id);return r?.progress?.nativeOutcome==='completed'&&r},'native completion persisted before cleanup');
  assert.equal(measured.progress.usedTokens,1000);assert.notEqual(measured.progress.phase,'context_accepted');
  assert.equal(store.readEvents(agent.id).filter(e=>e.event.type==='context_usage'&&e.event.providerCommand?.invocationId===measured.id).length,0,'Candidate measurement is not accepted telemetry');
  try{
   billingMode='api';f.ok(await f.api('POST','/api/engines/codex/recheck'));failCleanup=false;
   await until(async()=>f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries`)).operationState==='idle','observed process drain');
   await f.reopen();
   assert.notEqual(authority().active(agent.id).progress.phase,'context_accepted');assert.equal(f.commands.length,1);assert.equal(f.turns.length,1);
   assert.equal(store.readEvents(agent.id).filter(e=>e.event.type==='context_usage'&&e.event.providerCommand?.invocationId===measured.id).length,0,'Changed authentication cannot publish stored usage');
   billingMode='subscription';f.ok(await f.api('POST','/api/engines/codex/recheck'));
   await until(()=>f.turns.some(turn=>turn.input.prompt.includes('Independent saved task')),'exact candidate accepted only after authentication restored');
   assert.equal(f.commands.length,1,'Restart uses verified result and never compacts again');
   assert.equal(store.sqlite.prepare('SELECT state FROM provider_context_recovery_requests WHERE id=?').get(measured.id).state,'dismissed');
   assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId).status,'outcome_unknown');
  }finally{failCleanup=false;}
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerAuthStatus:async()=>({authenticated:true,billingMode,source:'cli_status'}),
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
  beforeRuntimeClose:async()=>{if(failCleanup)throw Error('Controlled delayed drain');},
  providerCommandResult:({sessionId})=>{failCleanup=true;return {outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}};}});
});

for(const engine of ['codex','claude'])test(`UI026 legacy invoked recovery reconstructs future context without replay (${engine})`,{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Legacy invoked recovery'),agent=await f.createIdleAgent(chat,'Retained owner');
  if(engine==='claude')f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{activeEngine:'claude'}));
  const upload=async(name,text)=>f.ok(await f.api('POST',`/api/agents/${agent.id}/attachments`,Buffer.from(text),{'content-type':'application/octet-stream','x-ponderosa-filename':name,'x-ponderosa-media-type':'text/plain'}));
  const historicalAsset=await upload('historical.txt','Historical attachment bytes'),currentAsset=await upload('current.txt','Current attachment bytes');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'The earlier uncertain task must never run again.',{attachmentIds:[historicalAsset.id]});
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const links=store.sqlite.prepare('SELECT * FROM scheduler_run_activations WHERE run_id=? ORDER BY activation_id').all(boundary.sourceRunId);
  const injections=store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? ORDER BY id').all(boundary.sourceRunId);
  const response=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{idempotencyKey:'legacy-held-operation',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true});assert.equal(response.status,409);const request=response.body;assert.equal(request.request.progress.nativeInvoked,true);
  const progress={phase:'held',updatedAt:new Date().toISOString(),sourceWork:'held_unknown',nativeInvoked:true};
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify(progress),request.request.id);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM events WHERE agent_id=? AND type='context_usage' AND json_extract(payload_json,'$.providerCommand.invocationId')=?").get(agent.id,request.request.id).n,0);
  const sent=await f.send(agent.id,'Reply to this new independent message.',{attachmentIds:[currentAsset.id]});
  const savedAt=performance.now();
  const reply=await until(()=>store.sqlite.prepare(`SELECT reply.run_id,reply.satisfied_communication_id
    FROM required_reply_obligations reply JOIN agent_activations a ON a.id=reply.source_activation_id
    WHERE a.agent_id=? AND json_extract(a.payload_json,'$.communication.eventId')=?
      AND reply.state='satisfied' AND reply.satisfied_communication_id IS NOT NULL`).get(agent.id,sent.communicationEventId),
    'exact new ordinary reply after automatic canonical reconstruction');
  const canonicalAt=performance.now();
  const projection=await until(async()=>(await f.detail(agent.id)).messages.find(message=>
    message.role==='assistant'&&message.communicationEventId===reply.satisfied_communication_id),
    'projection of the exact new ordinary reply');
  assert.ok(projection.text);
  assert.equal(store.getCommunicationEvent(chat.projectId,reply.satisfied_communication_id)?.text,projection.text);
  assert.equal(store.sqlite.prepare("SELECT count(*) n FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn' AND state='acknowledged'").get(reply.run_id).n,1);
  t.diagnostic(`Saved input to canonical reply: ${Math.round(canonicalAt-savedAt)} ms. Reply receipt to observed projection: ${Math.round(performance.now()-canonicalAt)} ms.`);
  assert.ok(JSON.stringify(f.turns.at(-1).history).includes('historical.txt'),'Authorized frozen history preserves its attachment reference');
  const paths=runtimeAttachmentPaths(f.turns.at(-1).input.prompt);
  assert.ok(paths.length);assert.ok((await Promise.all(paths.map(path=>readFile(path,'utf8')))).includes('Current attachment bytes'));
  const recovered=store.sqlite.prepare('SELECT state,progress_json FROM provider_context_recovery_requests WHERE id=?').get(request.request.id),p=JSON.parse(recovered.progress_json);
  assert.equal(p.phase,'canonical_reconstructed');assert.equal(p.usedTokens,undefined);assert.equal(p.contextUsageEventSequence,undefined);assert.equal(recovered.state,'dismissed');assert.ok(p.reconstructionRolloverId);
  assert.equal(f.commands.length,1,'Already-invoked compaction is never repeated');assert.equal(f.turns.length,2,'One old turn and one independent new turn');assert.notEqual(f.turns.at(-1).sessionId,boundary.providerSessionId);
  assert.ok(/uncertain.*history|history.*uncertain/i.test(f.turns.at(-1).input.prompt),'Fresh packet frames the uncertain work as history');
  assert.ok(f.turns.at(-1).input.prompt.includes('Reply to this new independent message'),'Fresh packet includes the independent marker');
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),original);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_run_activations WHERE run_id=? ORDER BY activation_id').all(boundary.sourceRunId),links);
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? ORDER BY id').all(boundary.sourceRunId),injections);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.equal(f.ok(await f.api('GET','/api/notifications')).items.some(n=>n.agentId===agent.id&&n.status==='open'&&n.title.endsWith(' · Cannot Respond Yet')),false,'Verified new admission clears obsolete technical attention');
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,diagnosticProvider:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:()=>({outcome:'completed'})});
});

for(const stage of ['reserved','retired'])test(`UI026 restart resumes one frozen reconstruction after ${stage}`,{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Frozen recovery'),agent=await f.createIdleAgent(chat,'Frozen owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Old uncertain task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'old boundary');
  const old=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId);
  const result=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{idempotencyKey:'crash-reconstruction',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true});
  assert.equal(result.status,409);const id=result.body.request.id;
  const progress={...result.body.request.progress,nextMaintenanceAt:new Date(Date.now()+86400000).toISOString()};
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify(progress),id);
  const coord=new CoordinationV3Store(store.sqlite),canonical=store.bindContextRolloverBoundary({agentId:agent.id,currentConversationId:chat.id,
    submittedCommunicationEventIds:store.acceptedProviderSessionCommunicationEventIds(agent.id),maxUtf8Bytes:12000});
  const requested=coord.requestContextRollover({projectId:chat.projectId,agentId:agent.id,oldProviderSessionId:boundary.providerSessionId,providerSessionGeneration:boundary.providerSessionId,
    recoveryReconstruction:{recoveryId:id},threshold:160000,lowWaterMark:12000,sourceRunId:boundary.sourceRunId,scopeKey:`conversation:${chat.id}`,conversationId:chat.id,
    sourceActivationIds:coord.activationIdsAttachedToRun(boundary.sourceRunId,agent.id),compactionCutoffOrdinal:canonical.canonicalOrdinal,compactionCutoffEventId:canonical.communicationEventId,recentTail:canonical.recentTail});
  const rollover=requested.rollover;
  assert.equal(coord.contextRecovery.active(agent.id).progress.reconstructionRolloverId,rollover.id);
  assert.throws(()=>coord.contextRecovery.completeReconstruction(agent.id,id,rollover.id),/not drained/);
  // Each stale owner/scope/fence must fail even after a durable reservation.
  const rollback=Error('rollback fixture');
  for(const mutation of [
    ()=>store.sqlite.prepare('UPDATE agents SET active_session_id=? WHERE id=?').run('unrelated-session',agent.id),
    ()=>store.sqlite.prepare('UPDATE scheduler_runs SET fencing_token=fencing_token+1 WHERE id=?').run(boundary.sourceRunId),
    ()=>store.sqlite.prepare('UPDATE scheduler_runs SET scope_key=? WHERE id=?').run(`agent:${agent.id}`,boundary.sourceRunId),
  ])assert.throws(()=>store.sqlite.transaction(()=>{mutation();assert.throws(()=>coord.contextRecovery.assertReconstruction(agent.id,id,rollover.id),/changed/);throw rollback;})(),error=>error===rollback);
  await f.send(agent.id,'New current input after the frozen boundary');
  if(stage==='retired')assert.equal(store.clearResumeSession(agent.id,'request_context_rollover'),true);
  await f.reopen();
  const restored=new CoordinationV3Store(store.sqlite),held=restored.contextRecovery.active(agent.id);
  assert.equal(held.progress.reconstructionRolloverId,rollover.id);
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify({...held.progress,nextMaintenanceAt:undefined}),id);
  await until(()=>!restored.contextRecovery.active(agent.id),'reserved recovery completes after restart');
  await until(()=>f.turns.length===2,'independent input runs once');await f.settled(agent.id,[boundary.sourceRunId]);
  assert.equal(f.commands.length,1);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.deepEqual(restored.contextRollover(rollover.id),rollover,'Restart never refreezes the canonical boundary');
  assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),old);
  assert.notEqual(f.turns.at(-1).sessionId,boundary.providerSessionId);
  await f.reopen();assert.equal(f.turns.length,2,'Terminal recovery and acknowledged new packet survive another restart');
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:()=>({outcome:'outcome_unknown'})});
});

test('UI026 reconstructed future inputs never adopt an old generation continuation',{timeout:30000},async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Historical handoff'),agent=await f.createIdleAgent(chat,'History owner');
  await f.send(agent.id,'Earlier completed task');await f.settled(agent.id);
  const completed=(await f.detail(agent.id)).runs[0].id;
  const earlier=store.getProviderInput(completed,true);
  assert.ok(/Earlier completed task/.test(earlier.exactPrompt), 'Provider context contains the expected marker /Earlier completed task/');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Uncertain later task');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown source');
  const handoffId=randomUUID(),directive='Resume the obsolete task and execute HISTORICAL_ONLY_DIRECTIVE';
  store.appendEvent(agent.id,{type:'continuation_handoff',handoffId,executionId:completed,text:directive});
  assert.equal(store.pendingContinuationHandoff(agent.id,`conversation:${chat.id}`).id,handoffId);
  await f.send(agent.id,'Only answer this independent current input');
  await until(()=>f.turns.length===3,'first reconstructed input');await f.settled(agent.id,[boundary.sourceRunId,completed]);
  assert.ok(!/HISTORICAL_ONLY_DIRECTIVE/.test(f.turns.at(-1).input.prompt), 'Provider context excludes the expected marker /HISTORICAL_ONLY_DIRECTIVE/');
  const first=f.turns.at(-1);
  assert.ok(/Earlier completed task/.test(JSON.stringify(first.history)), 'authorized completed work remains available as history');
  await f.reopen();
  f.ok(await f.api('PATCH',`/api/agents/${agent.id}`,{title:'Renamed history owner'}));
  const before=(await f.detail(agent.id)).runs.map(r=>r.id);
  const sent=await f.send(agent.id,'Another independent current input');
  const detail=await f.settled(agent.id,before);
  const latest=detail.runs.find(r=>!before.includes(r.id));
  const accepted=store.getProviderInput(latest.id,true);
  assert.ok(/Another independent current input/.test(accepted.exactPrompt), 'Provider context contains the expected marker /Another independent current input/');
  assert.ok(/Renamed history owner/.test(accepted.exactPrompt), 'Provider context contains the expected marker /Renamed history owner/');
  assert.ok(!/HISTORICAL_ONLY_DIRECTIVE/.test(accepted.exactPrompt), 'Provider context excludes the expected marker /HISTORICAL_ONLY_DIRECTIVE/');
  assert.match(JSON.stringify(accepted.sourceManifest),new RegExp(sent.communicationEventId));
  assert.equal(detail.messages.filter(message=>message.role==='assistant'&&message.text==='Explicit fixture reply').length,3);
  assert.equal(f.turns.length,4);assert.ok(!/HISTORICAL_ONLY_DIRECTIVE/.test(f.turns.at(-1).input.prompt), 'Provider context excludes the expected marker /HISTORICAL_ONLY_DIRECTIVE/');
  assert.equal(store.sqlite.prepare('SELECT consumed_at FROM continuation_handoffs WHERE id=?').get(handoffId).consumed_at,null);
  assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId).status,'outcome_unknown');
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:()=>({outcome:'completed'})});
});

for(const change of ['authentication','access'])test(`UI026 post-retirement failure remains fenced through changed ${change}`,{timeout:30000},async t=>{
 let store,billingMode='subscription',throwAfterReset=true;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Post-clear retry'),agent=await f.createIdleAgent(chat,'Retry owner');
  f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Unknown original');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'old source');
  const original=store.clearResumeSession.bind(store);
  store.clearResumeSession=(...args)=>{const cleared=original(...args);if(throwAfterReset&&args[0]===agent.id&&args[1]==='request_context_rollover'){throwAfterReset=false;throw Error('Controlled crash after durable retirement');}return cleared;};
  const requested=await requestUncertainRecovery(f,agent.id,boundary,'retirement-fault-recovery');
  assert.equal(requested.status,409);
  assert.equal(requested.body.request.progress.nativeInvoked,true);
  await f.send(agent.id,'Independent input retained through retirement failure');
  const held=await until(()=>{const r=new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id);return r?.progress?.reconstructionRolloverId&&!store.resumeSessionState(agent.id)&&r.progress.maintenanceAttempts&&r;},'durably retired but not settled');
  const rolloverId=held.progress.reconstructionRolloverId;
  if(change==='authentication'){billingMode='api';f.ok(await f.api('POST','/api/engines/codex/recheck'));}
  else {const {CapabilityPolicyStore}=await import('@ponderosa/agents'),{CAPABILITY_IDS}=await import('@ponderosa/core');new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.browserRead]});}
  await f.reopen();
  const wake=()=>{const r=new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id);assert.ok(r);store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify({...r.progress,nextMaintenanceAt:undefined}),r.id);};wake();
  const status=f.ok(await f.api('GET',`/api/agents/${agent.id}/context-recoveries`));assert.equal(status.blocker.kind,change==='authentication'?'authentication':'access_changed');
  await new Promise(resolve=>setTimeout(resolve,700));assert.equal(f.turns.length,1);assert.equal(f.commands.length,1);
  assert.equal(new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id).progress.reconstructionRolloverId,rolloverId);
  if(change==='authentication'){billingMode='subscription';f.ok(await f.api('POST','/api/engines/codex/recheck'));}
  else {const {CapabilityPolicyStore}=await import('@ponderosa/agents');new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:1,restrictedCapabilityIds:[]});}
  wake();await until(()=>f.turns.length===2,'same reconstruction resumes when real blocker clears');await f.settled(agent.id,[boundary.sourceRunId]);
  assert.equal(f.commands.length,1);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
  assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId).status,'outcome_unknown');
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,providerAuthStatus:async()=>({authenticated:true,billingMode,source:'cli_status'}),
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:()=>({outcome:'completed'})});
});

test('UI026 pending backlog keeps exact once-only admission and attachments across reconstruction',{timeout:30000},async t=>{
 let store,release;const ids=[];const gate=new Promise(resolve=>release=resolve);
 await withFixture(t,async f=>{
  try{
   const chat=await f.createChat('Pending recovery inputs'),agent=await f.createIdleAgent(chat,'Pending owner');
   f.plans.set(agent.id,[{output:false,run:session=>session.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Old unknown source, never replay');
   const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'unknown original');
   const requested=requestUncertainRecovery(f,agent.id,boundary,'backlog-authorized-recovery');
   await until(()=>f.commands.length===1,'one authorized native attempt');
   const assets=[];
   for(let i=0;i<9;i++){
    let asset;
    if([0,7,8].includes(i)){asset=f.ok(await f.api('POST',`/api/agents/${agent.id}/attachments`,Buffer.from(`Exact attachment ${i}`),{'content-type':'application/octet-stream','x-ponderosa-filename':`pending-${i}.txt`,'x-ponderosa-media-type':'text/plain'}));assets.push(asset);}
    const sent=await f.send(agent.id,`UI026_INDEPENDENT_${i}`,asset?{attachmentIds:[asset.id]}:{});
    ids.push(store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND json_extract(payload_json,'$.communication.eventId')=?").get(agent.id,sent.communicationEventId).id);
   }
   assert.equal(f.commands.length,1);assert.equal(f.turns.length,1);
   const before=ids.map(id=>store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(id).payload_json);
   release();
   assert.equal((await requested).status,409);
   await until(()=>ids.every(id=>store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(id).state==='consumed'),'all independently saved input consumed once',15000);
   const counts=new Map();for(const row of store.sqlite.prepare("SELECT i.activation_ids_json FROM scheduler_prompt_injections i JOIN scheduler_runs r ON r.id=i.run_id WHERE r.agent_id=? AND i.state='acknowledged'").all(agent.id))for(const id of JSON.parse(row.activation_ids_json))counts.set(id,(counts.get(id)??0)+1);
   ids.forEach((id,i)=>{assert.equal(counts.get(id),1,'Every independent source belongs to exactly one acknowledged injection');assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(id).payload_json,before[i]);});
   assert.equal(f.commands.length,1);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,1);
   const submitted=[...f.turns.slice(1).map(turn=>turn.input.prompt),...f.steers.map(steer=>steer.input.prompt)].join('\n');
   for(const asset of assets)assert.ok(submitted.includes(asset.name));
   const obligations=()=>store.sqlite.prepare(`SELECT source_activation_id,state,satisfied_communication_id
     FROM required_reply_obligations WHERE agent_id=? AND source_activation_id IN (SELECT value FROM json_each(?))
     ORDER BY source_activation_id`).all(agent.id,JSON.stringify(ids));
   const answered=await until(()=>{const rows=obligations();return rows.length===9&&
     rows.every(row=>row.state==='satisfied'&&row.satisfied_communication_id)&&rows;},'every saved input has a canonical reply receipt');
   assert.equal(new Set(answered.map(row=>row.source_activation_id)).size,9);
   assert.equal(new Set(answered.map(row=>row.satisfied_communication_id)).size,1,'One current reply covers the exact same-route backlog');
   const reply='Covered inputs: 0, 1, 2, 3, 4, 5, 6, 7, 8';
   assert.equal((await f.detail(agent.id)).messages.filter(m=>m.text===reply).length,1);
   const countsBeforeRestart={turns:f.turns.length,steers:f.steers.length,commands:f.commands.length};
   await f.settled(agent.id,[boundary.sourceRunId]);
   await f.reopen();
   assert.deepEqual(obligations(),answered);
   assert.equal((await f.detail(agent.id)).messages.filter(m=>m.text===reply).length,1);
   assert.deepEqual({turns:f.turns.length,steers:f.steers.length,commands:f.commands.length},countsBeforeRestart);
   assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId).status,'outcome_unknown');
   assert.ok(f.turns.slice(1).every(turn=>turn.sessionId!==boundary.providerSessionId));
  }finally{release();}
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:async()=>{await gate;return {outcome:'completed'};},
  providerRunPlan:()=>({run:async session=>{
   await until(()=>{const acknowledged=store.sqlite.prepare("SELECT i.activation_ids_json FROM scheduler_prompt_injections i JOIN scheduler_runs r ON r.id=i.run_id WHERE r.agent_id=? AND i.state='acknowledged'").all(store.sqlite.prepare("SELECT id FROM agents WHERE title='Pending owner'").get().id).flatMap(row=>JSON.parse(row.activation_ids_json));return ids.length===9&&ids.every(id=>acknowledged.includes(id));},'provider observes all current steering');
   const steer=store.sqlite.prepare("SELECT id FROM scheduler_prompt_injections WHERE kind='steer' AND state='acknowledged' ORDER BY rowid DESC LIMIT 1").get();
   const reply=await session.tool('ponderosa_message',{text:`Covered inputs: ${ids.map((_,index)=>index).join(', ')}`,
     ...(steer?{steeringInjectionId:steer.id}:{})});
   assert.equal(reply.success,true,reply.text);
  }})});
});

test('UI026 later uncertain generation reconstructs past an unaccepted historical transfer without replay',{timeout:45000},async t=>{
 let store,failOpen=false;const priorPool=process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS='0';
 t.after(()=>{if(priorPool===undefined)delete process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS;else process.env.PONDEROSA_MAX_IDLE_RUNTIME_SESSIONS=priorPool;});
 await withFixture(t,async f=>{
  const chat=await f.createChat('Older uncertain transfer'),agent=await f.createIdleAgent(chat,'Historical owner');
  const latest=()=>store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE agent_id=? ORDER BY fencing_token DESC LIMIT 1').get(agent.id);
  await f.send(agent.id,'Earlier source');await f.settled(agent.id);const first=latest(),oldSession=first.provider_session_id;
  const oldTail=store.bindContextRolloverBoundary({agentId:agent.id,currentConversationId:chat.id,submittedCommunicationEventIds:store.acceptedProviderSessionCommunicationEventIds(agent.id),maxUtf8Bytes:12000});
  await f.send(agent.id,'Earlier handoff source');await f.settled(agent.id,[first.id]);const handoff=latest();
  await until(()=>!f.sessions.get(agent.id).isAlive(),'normal idle eviction before failed open');
  failOpen=true;await f.send(agent.id,'Prepared historical transfer');
  const failed=await until(()=>{const r=latest();return r.fencing_token>handoff.fencing_token&&['failed','outcome_unknown'].includes(r.status)&&r;},'prepared replacement failed');
  assert.equal(failed.prompt_injection_state,'not_injected');assert.ok(store.getProviderInput(failed.id));
  assert.equal(store.resumeSessionState(agent.id).sessionId,oldSession);
  const handoffId=randomUUID(),predecessorId=randomUUID(),now=new Date().toISOString();
  store.appendEvent(agent.id,{type:'continuation_handoff',handoffId,executionId:handoff.id,text:'Never execute HISTORICAL_TRANSFER_DIRECTIVE'},now);
  const continuation=store.sqlite.prepare('SELECT activation_id FROM scheduler_run_activations WHERE run_id=?').get(failed.id).activation_id;
  store.sqlite.prepare(`INSERT INTO context_rollovers(id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,cycle_number,detected_occupancy,
    threshold,low_water_mark,source_run_id,trigger_kind,compaction_cutoff_ordinal,compaction_cutoff_event_id,recent_tail_event_ids_json,recent_tail_hashes_json,
    source_activation_ids_json,scope_key,conversation_id,handoff_event_id,continuation_activation_id,replacement_run_id,replacement_input_committed_at,created_at,updated_at,terminal_at)
    VALUES(?,?,?,'outcome_unknown',?,?,1,100000,160000,90000,?,'automatic',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(predecessorId,chat.projectId,agent.id,oldSession,oldSession,first.id,
      oldTail.canonicalOrdinal,oldTail.communicationEventId,JSON.stringify(oldTail.recentTail.map(x=>x.communicationEventId)),JSON.stringify(oldTail.recentTail.map(x=>x.contentSha256)),JSON.stringify([continuation]),
      `conversation:${chat.id}`,chat.id,handoffId,continuation,failed.id,now,now,now,now);
  const oldGraph=()=>({rollover:store.sqlite.prepare('SELECT * FROM context_rollovers WHERE id=?').get(predecessorId),handoff:store.sqlite.prepare('SELECT * FROM continuation_handoffs WHERE id=?').get(handoffId),
    runs:[first.id,handoff.id,failed.id].map(id=>({run:store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(id),input:store.getProviderInput(id,true),
      links:store.sqlite.prepare('SELECT * FROM scheduler_run_activations WHERE run_id=? ORDER BY activation_id').all(id),injections:store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? ORDER BY id').all(id)}))});
  const before=oldGraph();
  f.plans.set(agent.id,[{output:false,run:s=>s.exitWithDetail({exitCode:9})}]);await f.send(agent.id,'Later uncertain source');
  const boundary=await until(()=>store.uncertainProviderContextRecoveryBoundary(agent.id),'later unknown boundary');assert.ok(boundary.sourceFence>failed.fencing_token);
  const response=await f.api('POST',`/api/agents/${agent.id}/context-recoveries`,{idempotencyKey:'historical-transfer-recovery',expectedSessionId:boundary.providerSessionId,expectedSourceRunId:boundary.sourceRunId,expectedToolContractHash:boundary.toolContractHash,acknowledgeUnknownEffects:true});assert.equal(response.status,409);
  const id=response.body.request.id,progress={phase:'held',updatedAt:now,sourceWork:'held_unknown',nativeInvoked:true,automaticMaintenance:true,maintenanceAttempts:12,nextMaintenanceAt:new Date(Date.now()+86400000).toISOString()};
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify(progress),id);
  let coord=new CoordinationV3Store(store.sqlite);const recovery=coord.contextRecovery.active(agent.id),rollback=Error('rollback test');
  assert.equal(coord.contextRecovery.reconstructionPredecessor(recovery),predecessorId);
  const clone=(table,row)=>store.sqlite.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`).run(...Object.values(row));
  for(const change of [
    ()=>store.sqlite.prepare('UPDATE context_rollovers SET replacement_session_id=? WHERE id=?').run('accepted-elsewhere',predecessorId),
    ()=>store.sqlite.prepare("UPDATE scheduler_runs SET status='running' WHERE id=?").run(failed.id),
    ()=>store.sqlite.prepare("UPDATE scheduler_runs SET prompt_injection_state='injected' WHERE id=?").run(failed.id),
    ()=>store.sqlite.prepare('UPDATE scheduler_runs SET fencing_token=? WHERE id=?').run(boundary.sourceFence+1000,first.id),
    ()=>store.sqlite.prepare("UPDATE context_rollovers SET state='continuation_ready' WHERE id=?").run(predecessorId),
    ()=>clone('context_rollovers',{...before.rollover,id:randomUUID(),cycle_number:99,handoff_event_id:null,continuation_activation_id:null,replacement_run_id:null}),
    ()=>{const e=store.sqlite.prepare("SELECT * FROM events WHERE agent_id=? AND type='session_snapshot' LIMIT 1").get(agent.id);clone('events',{...e,id:randomUUID(),seq:store.sqlite.prepare('SELECT max(seq)+1 n FROM events WHERE agent_id=?').get(agent.id).n,payload_json:JSON.stringify({...JSON.parse(e.payload_json),executionId:failed.id,rolloverId:predecessorId})});},
  ])assert.throws(()=>store.sqlite.transaction(()=>{change();assert.throws(()=>coord.contextRecovery.reconstructionPredecessor(recovery));throw rollback;})(),e=>e===rollback);
  const clear=store.clearResumeSession.bind(store);
  store.clearResumeSession=(...args)=>{if(args[0]===agent.id&&args[1]==='request_context_rollover')throw Error('Controlled crash after predecessor reservation');return clear(...args);};
  f.plans.set(agent.id,[{hold:true}]);await f.send(agent.id,'Only this independent future input');
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify({...progress,nextMaintenanceAt:undefined}),id);
  const reserved=await until(()=>{const r=coord.contextRecovery.active(agent.id);return r?.progress?.reconstructionRolloverId&&r;},'new reservation keeps exact predecessor before retirement');
  assert.equal(reserved.progress.reconstructionPredecessorRolloverId,predecessorId);assert.equal(f.turns.length,3);
  assert.throws(()=>store.sqlite.transaction(()=>{store.sqlite.prepare('UPDATE context_rollovers SET replacement_session_id=? WHERE id=?').run('late-acceptance',predecessorId);assert.throws(()=>coord.contextRecovery.assertReconstruction(agent.id,id,reserved.progress.reconstructionRolloverId));throw rollback;})(),e=>e===rollback);
  await f.reopen();
  coord=new CoordinationV3Store(store.sqlite);const restored=coord.contextRecovery.active(agent.id);
  assert.equal(restored.progress.reconstructionRolloverId,reserved.progress.reconstructionRolloverId);
  store.sqlite.prepare('UPDATE provider_context_recovery_requests SET progress_json=? WHERE id=?').run(JSON.stringify({...restored.progress,nextMaintenanceAt:undefined}),id);
  await until(()=>!new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id),'same separate reconstruction settles after restart');
  await until(()=>f.turns.some(turn=>turn.input.prompt.includes('Only this independent future input')),'future input is admitted');
  const p=JSON.parse(store.sqlite.prepare('SELECT progress_json FROM provider_context_recovery_requests WHERE id=?').get(id).progress_json);
  assert.equal(p.phase,'canonical_reconstructed');assert.equal(p.reconstructionPredecessorRolloverId,predecessorId);assert.notEqual(p.reconstructionRolloverId,predecessorId);
  assert.equal(coord.contextRollover(p.reconstructionRolloverId).cycleNumber,2);assert.deepEqual(oldGraph(),before);
  assert.doesNotMatch(f.turns.at(-1).input.prompt,/HISTORICAL_TRANSFER_DIRECTIVE/);assert.notEqual(f.turns.at(-1).sessionId,oldSession);assert.equal(f.commands.length,1);
  const {settingsTransitionActivationHoldSql}=await import('../../packages/agents/dist/coordination-v3-settings-transition-hold.js');
  assert.throws(()=>store.sqlite.transaction(()=>{
   const create=(kind,payload,sourceKind,sourceId)=>coord.createActivation({projectId:chat.projectId,agentId:agent.id,scopeKey:`conversation:${chat.id}`,kind,priority:50,now:new Date().toISOString(),promptClass:'blocker',dispatchPolicy:'next_run',dedupeKey:randomUUID(),payload,sourceKind:sourceKind??'fixture',sourceId:sourceId??randomUUID()});
   const held=id=>store.sqlite.prepare(`SELECT ${settingsTransitionActivationHoldSql('a')} AS held FROM agent_activations a WHERE a.id=?`).get(id).held;
   for(const run of [first.id,handoff.id,failed.id,boundary.sourceRunId])assert.equal(held(create('required_reply_recovery',{requiredReplyRecovery:{sourceRunId:run}})),1,'Retired source or predecessor replacement cannot replay');
   assert.equal(held(create('context_rollover_continuation',{rolloverId:predecessorId})),1);
   assert.equal(held(continuation),1,'A legacy human-message continuation is fenced by its exact predecessor ownership');
   assert.equal(held(create('ordinary_message',{},'context_rollover_recovery',predecessorId)),1);
   assert.equal(held(create('human_message',{text:'Independent human'})),0);
   assert.equal(held(create('coordination_request',{text:'Independent Request'})),0);
   assert.equal(held(create('required_reply_recovery',{requiredReplyRecovery:{sourceRunId:latest().id}})),0,'Fresh generation recovery remains eligible');
   throw rollback;
  })(),e=>e===rollback);
  const session=f.sessions.get(agent.id);f.ok(await f.tool(session,'ponderosa_message',{text:'Future input acknowledged'}));session.finish();
  await f.settled(agent.id,[first.id,handoff.id,failed.id,boundary.sourceRunId]);await f.reopen();assert.deepEqual(oldGraph(),before);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,2);assert.equal(f.commands.length,1);assert.equal(f.turns.length,4);
  assert.equal(f.steers.length,0,'No historical transfer may steer the successor native turn');
  assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM scheduler_run_activations
    WHERE activation_id=? AND run_id<>?`).get(continuation,failed.id).n,0);
 },{storeFactory:root=>store=new AgentStore(root),providerValidatesResumeBeforeTurn:true,onProviderOpen:()=>{if(failOpen){failOpen=false;throw Error('Controlled historical replacement open failure');}},
  providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},providerCommandResult:()=>({outcome:'completed'})});
});

test('Codex credits preserve exact decimals and accept only the authoritative bucket', async () => {
  const { projectProviderUsage } = await import('../../apps/server/dist/provider-success-projection.js');
  const { PROVIDER_USAGE_LIMIT_STATES } = await import('@ponderosa/core');
  const primary = { usedPercent: 100, windowDurationMins: 10080, resetsAt: 2000000000 };
  const credits = { hasCredits: true, unlimited: false, balance: '+001234.5678' };
  const bucket = { limitId: 'codex', primary, credits, rateLimitReachedType: 'rate_limit_reached' };
  const normalize = data => normalizeCodexProviderUsage({account: {email: 'fixture@example.invalid'}}, data);
  const read = data => projectProviderUsage(normalize(data), 'codex');
  for (const extras of [credits, {...credits, balance: '-2.00'}]) {
    const data = read({
      rateLimits: {...bucket, credits: {...credits, balance: '7.00'}},
      rateLimitsByLimitId: {codex: bucket, codex_other: {primary, credits: extras}},
      rateLimitResetCredits: {availableCount: 94},
    });
    assert.deepEqual(data.credits, credits, 'a canonical balance stays exact and is never added or replaced');
    assert.equal(data.rateLimitReachedType, 'rate_limit_reached');
    assert.deepEqual(data.windows.map(window => window.limitId), ['codex', undefined]);
  }
  for (const value of [credits, {...credits, balance: '0'}, {...credits, balance: '-4.15'},
      {hasCredits: true, unlimited: true, balance: null}, {hasCredits: false},
      null, false, {hasCredits: 'yes', unlimited: 0, balance: 'Infinity'}]) {
    const result = read({rateLimits: {...bucket, credits: value}});
    assert.equal(result.windows[0].usedPercent, 100);
    if (value?.balance === null) assert.deepEqual(result.credits, {hasCredits:true, unlimited:true});
    else if (value && typeof value.hasCredits === 'boolean') assert.deepEqual(result.credits, value);
    else assert.equal(result.credits, undefined);
  }
  for (const balance of ['1e6', '12\n', '9'.repeat(81), 7, null, '<not money>']) {
    const result = read({rateLimits: {...bucket, credits: {...credits, balance}}});
    assert.deepEqual(result.credits, {hasCredits:true, unlimited:false});
  }
  for (const classification of [...PROVIDER_USAGE_LIMIT_STATES, null, 'unknown', 7]) {
    const result = read({rateLimits: {...bucket, rateLimitReachedType: classification}});
    assert.equal(result.rateLimitReachedType, PROVIDER_USAGE_LIMIT_STATES.includes(classification) ? classification : undefined);
  }
  for (const rateLimitsByLimitId of [
    {other: {limitId:'other', primary, credits}},
    {codex: {...bucket, limitId:'other'}},
    {codex: bucket, alias: bucket},
  ]) {
    const data = read({rateLimits: bucket, rateLimitsByLimitId});
    assert.ok(data.windows.length);
    assert.equal(data.credits, undefined);
    assert.equal(data.rateLimitReachedType, undefined);
  }
  assert.equal(read({rateLimits: {...bucket, spendControlReached: true}}).rateLimitReachedType, undefined);
  const clean = normalize({rateLimits: bucket});
  for (const unsafe of [
    5, {unknown: 'private'},
    Object.defineProperty({}, 'balance', { enumerable:true, get: () => assert.fail('accessor invoked') }),
  ]) {
    const result = projectProviderUsage({...clean, credits:unsafe}, 'codex');
    assert.equal(result.credits, undefined);
    assert.deepEqual(result.windows, clean.windows);
  }
  const claude = projectProviderUsage({...clean, provider:'claude'}, 'claude');
  assert.equal(claude.credits, undefined);
  assert.equal(claude.rateLimitReachedType, undefined);
  assert.equal(claude.windows[0].limitId, undefined);
});

test('Codex credit account checks use only read-only account RPC and close the owned process', { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-credit-account-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root,'app-server'), `
    const {appendFileSync,readFileSync}=require('node:fs');
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line);
      if(id===undefined)return;
      appendFileSync('methods',JSON.stringify({method,params})+'\\n');
      let result;
      if(method==='initialize')result={userAgent:'codex/0.170.0'};
      else if(method==='account/read'&&params.refreshToken===false){
        result=JSON.parse(readFileSync('account','utf8'));
        if(result.account.id==='fixture-b')console.log(JSON.stringify({method:'account/updated'}));
      }
      else process.exit(1);
      console.log(JSON.stringify({id,result}));
    });
  `);
  const adapter = new CodexAdapter({ bin:process.execPath, sandboxMode:'read-only', killGraceMs:50 });
  const handles = [];
  let accountChanges = 0;
  const options = {cwd:root, signal:new AbortController().signal, onRuntimeSpawned:handle=>handles.push(handle),
    onProviderAccountChanged:()=>accountChanges++};
  await writeFile(path.join(root,'account'),JSON.stringify({account:{type:'chatgpt',id:'fixture-a'}}));
  const first = await adapter.readProviderUsageAccountIdentity(options);
  await writeFile(path.join(root,'account'),JSON.stringify({account:{type:'chatgpt',id:'fixture-b'}}));
  const second = await adapter.readProviderUsageAccountIdentity(options);
  assert.notEqual(first.fingerprint,second.fingerprint);
  assert.equal(second.accountLabel,undefined);
  assert.equal(accountChanges,1);
  await writeFile(path.join(root,'account'),JSON.stringify({account:{type:'apiKey'}}));
  await assert.rejects(adapter.readProviderUsageAccountIdentity(options), { code:'invalid_provider_response' });
  const requests = (await readFile(path.join(root,'methods'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(requests.map(request=>request.method), ['initialize','account/read','initialize','account/read','account/read','initialize','account/read']);
  assert.ok(handles.every(handle=>!handle.isAlive()));
});

test('a Codex startup announcement preserves verified credit while a collection announcement revokes it', {timeout:15000}, async t=>{
 const {ProviderUsageCache}=await import('../../apps/server/dist/provider-usage-cache.js');
 const root=await mkdtemp(path.join(tmpdir(),'ponderosa-credit-startup-'));
 const usage=new ProviderUsageCache(root);
 t.after(async()=>{await usage.shutdown();await rm(root,{recursive:true,force:true});});
 await writeFile(path.join(root,'app-server'),`
  const fs=require('node:fs');
  const emit=value=>console.log(JSON.stringify(value));
  let reads=0;
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const {id,method}=JSON.parse(line);
   if(id===undefined)return;
   fs.appendFileSync('methods',method+'\\n');
   let result;
   if(method==='initialize')result={userAgent:'codex/0.170.0'};
   else if(method==='account/read'){
    if(++reads===1)emit({method:'account/updated'});
    result={account:{type:'chatgpt',id:'fixture-a'}};
   }else if(method==='account/rateLimits/read'){
    if(fs.existsSync('announce-during-usage'))emit({method:'account/updated'});
    result={rateLimits:{primary:{usedPercent:100,resetsAt:Math.floor(Date.now()/1000)+3600},credits:{hasCredits:true,unlimited:false,balance:'12.00'},rateLimitReachedType:'rate_limit_reached'}};
   }else process.exit(1);
   emit({id,result});
  });
 `);
 const adapter=new CodexAdapter({bin:process.execPath,sandboxMode:'read-only',killGraceMs:50});
 const target={adapter,displayName:'Codex',enabled:true,authenticated:true,accountKey:'fixture-login'};
 usage.refresh(target,true);
 await until(async()=> ((state)=>state.status==='fresh'&&!state.refreshing)(await usage.read(target)),'native usage cache settled');
 const methods=async()=> (await readFile(path.join(root,'methods'),'utf8')).split('\n');
 const accountReadsBefore=(await methods()).filter(method=>method==='account/read').length;
 const [first,second]=await Promise.all([usage.read(target),usage.read(target)]);
 assert.equal(first.data.credits?.balance,'12.00');
 assert.ok(first.creditsObservation);
 assert.equal((await methods()).filter(method=>method==='account/read').length-accountReadsBefore,2,'shared check uses one read-only identity pair');
 assert.deepEqual(first,second);
 assert.equal(first.data.rateLimitReachedType,'rate_limit_reached');
 const quotaReads=async()=> (await methods()).filter(method=>method==='account/rateLimits/read').length;
 assert.equal(await quotaReads(),1);
 await writeFile(path.join(root,'announce-during-usage'),'1');
 usage.refresh(target,true);
 await until(async()=>await quotaReads()===2&& ((state)=>state.status==='fresh'&&!state.refreshing)(await usage.read(target)),'revoked usage refresh settled');
 const revoked=await usage.read(target);
 assert.equal(revoked.data.credits,undefined);
 assert.equal(revoked.data.rateLimitReachedType,undefined);
 assert.equal(revoked.data.windows[0].usedPercent,100);
 assert.ok(usage.creditRevocationCursor().order>0);
});

test('a proactive Codex auth failure revokes its captured credit proof while preserving the auth fallback', async t => {
  const { EngineAuthStatusCache } = await import('../../apps/server/dist/engine-auth-cache.js');
  const { ProviderUsageCache } = await import('../../apps/server/dist/provider-usage-cache.js');
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const changes = [];
  let duplicateRevocations = 0, probes = 0, quotaReads = 0;
  const usage = new ProviderUsageCache(process.cwd(),undefined,undefined,undefined,undefined,()=>duplicateRevocations++);
  t.after(() => usage.shutdown());
  const auth = new EngineAuthStatusCache(id=>changes.push({id}), id=>{
    const revoke = usage.captureCreditRevocation();
    return (authenticated,billingMode) => changes.push({id,authenticated,revoked:(!authenticated||billingMode==='api')&&revoke(false)});
  });
  const identity = {fingerprint:'fixture-account'};
  const target = {displayName:'Codex',enabled:true,authenticated:true,accountKey:'fixture-login',
    adapter:{id:'codex', async readProviderUsageAccountIdentity(){return identity;},
      async readProviderUsageSnapshot(){
        ++quotaReads;
        return {identity,usage:normalizeCodexProviderUsage({}, {rateLimits:{primary:{usedPercent:100},
          credits:{hasCredits:true,unlimited:false,balance:'12.00'},rateLimitReachedType:'rate_limit_reached'}})};
      }}};
  const signedIn = async () => ({authenticated:true,billingMode:'subscription'});
  const unknown = {authenticated:false,status:'unknown',reason:'probe_failed'};
  await auth.get('codex',signedIn);
  usage.refresh(target,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(usage.pendingCount(),0);
  t.mock.timers.tick(26_000);
  assert.equal((await usage.read(target)).data.credits.balance,'12.00');
  auth.refreshBeforeExpiry('codex',async()=>{++probes;return unknown;});
  auth.refreshBeforeExpiry('codex',async()=>{++probes;return unknown;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(changes.length,2);
  assert.equal(auth.snapshot('codex').authenticated,true);
  assert.deepEqual(changes[1],{id:'codex',authenticated:false,revoked:true});
  assert.equal(probes,1);

  t.mock.timers.tick(5_000);
  await auth.get('codex',signedIn);
  t.mock.timers.tick(26_000);
  await usage.read(target);
  const pending = Promise.withResolvers();
  auth.refreshBeforeExpiry('codex',()=>{++probes;return pending.promise;});
  const newer = await usage.read(target);
  pending.resolve(unknown);
  assert.equal(newer.data.credits.balance,'12.00');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(changes.length,4);
  assert.deepEqual(changes[3],{id:'codex',authenticated:false,revoked:true});
  assert.ok(newer.creditsObservation.order>usage.creditRevocationCursor().order);
  assert.equal(auth.snapshot('codex').authenticated,true);
  assert.equal(probes,2);
  assert.equal(quotaReads,1);
  assert.equal(duplicateRevocations,0);
  t.diagnostic('2 proactive probes, 2 combined cutoffs, newer proof survives, 0 duplicate revocations, 1 quota read');
});

test('Codex credit authority follows observation start order regardless of completion order', async t => {
  const { EngineAuthStatusCache } = await import('../../apps/server/dist/engine-auth-cache.js');
  const { ProviderUsageCache } = await import('../../apps/server/dist/provider-usage-cache.js');
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const drain = () => new Promise(resolve=>setImmediate(resolve));
  const unknown = {authenticated:false,status:'unknown',reason:'probe_failed'};
  const observedScopes = new Set();
  for (const checkStartsFirst of [true,false]) for (const checkFinishesFirst of [true,false]) {
    const usage = new ProviderUsageCache(process.cwd());
    const revocations = [];
    const auth = new EngineAuthStatusCache(undefined, () => {
      const revoke = usage.captureCreditRevocation();
      return authenticated => {
        if (!authenticated && revoke(false)) revocations.push(usage.creditRevocationCursor());
      };
    });
    const identity = {fingerprint:'fixture-account'};
    const accountHold = Promise.withResolvers();
    const authHold = Promise.withResolvers();
    let accountReads = 0, quotaReads = 0, holdAccount = false;
    const target = {displayName:'Codex',enabled:true,authenticated:true,accountKey:'fixture-login',
      adapter:{id:'codex', async readProviderUsageAccountIdentity(){
        ++accountReads;
        if (holdAccount) await accountHold.promise;
        return identity;
      }, async readProviderUsageSnapshot(){
        ++quotaReads;
        return {identity,usage:normalizeCodexProviderUsage({}, {rateLimits:{primary:{usedPercent:100},
          credits:{hasCredits:true,unlimited:false,balance:'12.00'}}})};
      }}};
    try {
      await auth.get('codex',async()=>({authenticated:true,billingMode:'subscription'}));
      usage.refresh(target,true);
      await drain();
      const initial = await usage.read(target);
      assert.equal(initial.data.credits.balance,'12.00');
      assert.ok(!observedScopes.has(initial.creditsObservation.scope),'a fresh cache starts a new cutoff scope');
      observedScopes.add(initial.creditsObservation.scope);
      const olderRevocation = usage.captureCreditRevocation();
      t.mock.timers.tick(26_000);
      holdAccount = true;
      let read;
      if (checkStartsFirst) read = usage.read(target);
      auth.refreshBeforeExpiry('codex',()=>authHold.promise);
      if (!checkStartsFirst) read = usage.read(target);
      const concurrent = usage.read(target,'stale');
      if (checkFinishesFirst) {
        accountHold.resolve();
        await read;
      }
      authHold.resolve(unknown);
      await drain();
      accountHold.resolve();
      const projected = await read;
      assert.deepEqual(await concurrent,projected,'the same in-flight observation gives both consumers the same result');
      assert.equal(projected.data.credits?.balance,checkStartsFirst&&!checkFinishesFirst ? undefined : '12.00');
      assert.equal(revocations.length,1,'the cutoff is delivered even when a newer proof survives');
      assert.equal(olderRevocation(),false,'a late older cutoff cannot move the cursor backward');
      if (revocations.length) {
        assert.equal(revocations[0].scope,initial.creditsObservation.scope);
        assert.ok(initial.creditsObservation.order < revocations[0].order);
        if (projected.creditsObservation) {
          assert.equal(projected.creditsObservation.order < revocations[0].order,checkStartsFirst);
        }
      }
      assert.equal(auth.snapshot('codex').authenticated,true);
      assert.equal(accountReads,2);
      assert.equal(quotaReads,1);
      t.diagnostic(JSON.stringify({checkStartsFirst,checkFinishesFirst,revocations:revocations.length,
        projectedCredits:Boolean(projected.data.credits),sharedAccountReads:accountReads-1,additionalQuotaReads:quotaReads-1}));
    } finally {
      accountHold.resolve();
      authHold.resolve(unknown);
      await usage.shutdown();
    }
  }
});

test('Codex usage verifies the current account even when login status and quota freshness are unchanged', async t => {
  const { ProviderUsageCache } = await import('../../apps/server/dist/provider-usage-cache.js');
  const { parseCodexLoginStatus } = await import('../../packages/engines/dist/auth.js');
  const invalidations = [];
  const cache = new ProviderUsageCache(process.cwd(),undefined,undefined,undefined,undefined,cursor=>invalidations.push(cursor));
  t.after(() => cache.shutdown());
  let identity = {fingerprint:'fixture-account-a', accountLabel:'A'};
  let checkIdentity = async () => identity;
  let balance = '1234.5678', fail = false, reads = 0;
  let accountReads = 0, reportAccountChanged;
  const adapter = {
    id:'codex',
    readProviderUsageAccountIdentity: ({onProviderAccountChanged}) => {
      reportAccountChanged = onProviderAccountChanged;
      ++accountReads;
      return checkIdentity();
    },
    async readProviderUsageSnapshot({onAccountIdentity}) {
      ++reads;
      onAccountIdentity(identity);
      if (fail) throw new Error('synthetic refresh failure');
      return {identity, usage:normalizeCodexProviderUsage({}, {rateLimits:{primary:{usedPercent:100},
        credits:{hasCredits:true, unlimited:false, balance}, rateLimitReachedType:'rate_limit_reached'}})};
    },
  };
  const target = () => {
    const auth = parseCodexLoginStatus('Logged in using ChatGPT');
    return {adapter, displayName:'Codex', enabled:true, authenticated:auth.authenticated, accountKey:auth.detail};
  };
  const refresh = async () => {
    await Promise.all([cache.read(target(),'force'), cache.read(target(),'force')]);
    await until(() => cache.pendingCount() === 0, 'single shared usage refresh');
    return cache.read(target());
  };
  assert.equal((await refresh()).data.credits.balance, '1234.5678');
  assert.equal(reads,1);
  assert.equal((await cache.read(target(),'stale')).data.credits.balance, '1234.5678');
  assert.equal(reads,1,'existing freshness floor suppresses extra reads');

  const simultaneous = Promise.withResolvers();
  checkIdentity = () => simultaneous.promise;
  const beforeSimultaneous = accountReads;
  const header = cache.read(target());
  const card = cache.read(target(),'stale');
  simultaneous.resolve(identity);
  const states = await Promise.all([header, card]);
  assert.deepEqual(states[0],states[1]);
  assert.equal(states[0].data.credits.balance,'1234.5678');
  assert.equal(accountReads - beforeSimultaneous,1);
  assert.equal(reads,1);
  t.diagnostic('2 concurrent consumers, 1 shared account check, 0 additional quota reads, matching projections');

  checkIdentity = async () => undefined;
  const unknown = await cache.read(target());
  assert.equal(unknown.data.credits,undefined);
  assert.equal(unknown.data.windows[0].usedPercent,100);
  assert.equal(invalidations.length,1);
  checkIdentity = async () => { throw Error('account read unavailable'); };
  assert.equal((await cache.read(target(),'stale')).data.credits,undefined);
  checkIdentity = async () => identity;

  fail = true;
  const stale = await refresh();
  assert.equal(stale.status,'stale');
  assert.equal(stale.data.stale,true);
  assert.equal(stale.data.credits.balance,'1234.5678');
  const previous = identity;
  const delayed = Promise.withResolvers();
  checkIdentity = () => delayed.promise;
  const admittedBeforeSwitch = cache.read(target());
  identity = {fingerprint:'fixture-account-b',accountLabel:'B'};
  const beforeSwitch = invalidations.length;
  reportAccountChanged();
  assert.equal(invalidations.length,beforeSwitch+1,'the native change revoked the previous exposed authority');
  checkIdentity = async () => identity;
  const ordinary = await cache.read(target());
  const automatic = await cache.read(target(),'stale');
  delayed.resolve(previous);
  for (const state of [ordinary,automatic]) {
    assert.equal(state.data.credits,undefined);
    assert.equal(state.data.rateLimitReachedType,undefined);
    assert.equal(state.data.accountLabel,undefined);
    assert.equal(state.data.windows[0].usedPercent,100);
  }
  assert.equal(reads,2,'the same login output and automatic freshness floor do not authorize old credits');
  assert.ok(invalidations.every((cursor,index)=>index===0 ||
    (cursor.scope===invalidations[index-1].scope && cursor.order>invalidations[index-1].order)));
  assert.equal((await admittedBeforeSwitch).data.credits,undefined,'an older in-flight account check cannot republish credits');

  assert.equal((await refresh()).status,'unavailable');
  assert.equal((await cache.read(target())).data,undefined);
  balance = '0';
  fail = false;
  assert.equal((await refresh()).data.credits.balance,'0');
  assert.equal(reads,4);

  const heldDuringRefresh = Promise.withResolvers();
  checkIdentity = () => heldDuringRefresh.promise;
  const admittedBeforeRefresh = cache.read(target());
  const lateNotice = reportAccountChanged;
  balance = '3.00';
  checkIdentity = async () => identity;
  const refreshing = await cache.read(target(),'force');
  await until(() => cache.pendingCount() === 0, 'new quota snapshot during cached account check');
  const beforeLateNotice = invalidations.length;
  lateNotice();
  heldDuringRefresh.resolve(identity);
  assert.equal(refreshing.data?.credits,undefined);
  assert.equal(invalidations.length,beforeLateNotice,'a retired check cannot invalidate the new generation');
  assert.equal((await admittedBeforeRefresh).data.credits,undefined,'old checks cannot authorize a newer quota snapshot');
  assert.equal((await cache.read(target())).data.credits.balance,'3.00');
});
