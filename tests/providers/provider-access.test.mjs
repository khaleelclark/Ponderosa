import test from 'node:test';
import assert from 'node:assert/strict';
import { holdInertDiagnostic, withFixture, until } from '../shared/fixture.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { AgentStore } from '@ponderosa/agents';
import { inertCodex } from '../shared/inert-codex.mjs';
import { inertClaudeHandoff } from '../shared/inert-claude-handoff.mjs';
import { createServer } from '../../apps/server/dist/app.js';
import { processBirthMarker } from '@ponderosa/engines';

test('check 31: provider status reads do not test access; explicit recheck probes only its selected provider', {
  timeout: 30000
}, t => withFixture(t, async f => {
  for (let i = 0; i < 2; i++) {
    const engines = f.ok(await f.api('GET', '/api/engines'));
    assert.ok(engines.some(x => x.id === 'codex'));
  }
  assert.deepEqual(f.providerProbes, [], 'Merely displaying status made a diagnostic provider request');
  assert.equal((await f.api('POST', '/api/engines/unknown-fixture-provider/recheck')).status, 404);
  assert.deepEqual(f.providerProbes, [], 'An unknown provider triggered another provider\'s probe');
  const checked = f.ok(await f.api('POST', '/api/engines/codex/recheck'));
  assert.equal(checked.id, 'codex');
  assert.deepEqual(f.providerProbes, [{ engineId: 'codex' }]);
  assert.equal(f.turns.length, 0, 'A provider diagnostic created Agent task work');
}));

import { publicProviderFailure, publicProviderFailureEvent, publicProviderFailureSummary, publicProviderFailureRemediation, outcomeCauseExplanation } from '@ponderosa/core';
import { mapClaudeEvent } from '../../packages/engines/dist/claude-events.js';
import { ClaudeModelCatalogProbe } from '../../packages/engines/dist/claude-models.js';
import { mkdtemp, writeFile, chmod, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

for (const input of [
  { detail: 'HTTP 429 Too many requests' },
  { code: 'rate_limit_error', detail: 'temporary throttle' },
  { category: 'rate_limit', detail: 'No allowance information' },
]) test('Q05 ambiguous limit evidence stays request-limited without asserting an account reset: ' + JSON.stringify(input), () => {
  const result = publicProviderFailure(input);
  assert.equal(result.category, 'rate_limit');
  assert.equal(result.summary, 'Provider limited the request.');
  assert.equal(result.remediation, 'Wait before retrying; check provider usage information for any reset time.');
  assert.equal(publicProviderFailureSummary(result.summary), result.summary);
  assert.equal(publicProviderFailureRemediation(result.summary), result.remediation);
});
test('Q05 structured capacity wins over incidental 429 text; unknown and secrets remain bounded', () => {
  const capacity = publicProviderFailure({ code: 'capacity', detail: 'HTTP 429 secret-fixture-token' });
  assert.equal(capacity.category, 'capacity'); assert.equal(capacity.summary, 'Provider is temporarily at capacity.');
  for (const detail of ['arbitrary secret-fixture-token', '{"error":"HTTP 429 secret-fixture-token"}', 'x'.repeat(3000), 'HTTP 429 \u200b secret-fixture-token']) {
    const failure = publicProviderFailure({ detail }); assert.equal(failure.category, 'unknown'); assert.doesNotMatch(JSON.stringify(failure), /secret-fixture-token/u);
  }
});
test('Q05 Claude mapped errors and public events retain throttle/capacity/unknown distinctions without leaking provider detail', () => {
  for (const [code, category] of [['rate_limit', 'rate_limit'], ['quota_exhausted', 'quota_exhausted'], ['overloaded_error', 'capacity'], ['unrecognized_failure', 'unknown']]) {
    const mapped = mapClaudeEvent({ type: 'assistant', error: code, message: { content: [{ type: 'text', text: 'secret-fixture-token' }] } })[0];
    assert.equal(mapped.type, 'error');
    const visible = publicProviderFailureEvent(mapped); assert.equal(visible.category, category); assert.doesNotMatch(JSON.stringify(visible), /secret-fixture-token/u);
    if (category === 'rate_limit') { assert.match(mapped.message, /^Claude limited the request/u); assert.equal(visible.message, 'Provider limited the request.'); }
  }
});
test('Q05 interrupted outcomes do not claim an account quota or completed work and preserve duplicate-work guidance', () => {
  for (const promptSubmissionState of ['not_injected', 'injecting', 'injected']) {
    const explanation = outcomeCauseExplanation({ code: 'provider_outcome_unknown', providerFailureCategory: 'rate_limit', promptSubmissionState });
    assert.match(explanation, /provider limited the request/u); assert.doesNotMatch(explanation, /reached a usage limit|account.*exhaust/u);
    assert.match(explanation, /retry could repeat work/u);
  }
});
test('Q05 real Claude validation boundary uses only a local fake executable and honest limited-request wording', { timeout: 30000, skip: process.platform === 'win32' || /\s/u.test(process.execPath) ? 'Fixture requires a POSIX shebang with a whitespace-free Node executable; normalization checks remain portable' : false }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-q05-validation-')); let passed = false;
  t.after(async () => { if (passed) await rm(root, { recursive: true, force: true }); else t.diagnostic('Retained owned fixture: ' + root); });
  const bin = path.join(root, 'fake-claude');
  await writeFile(bin, '#!' + process.execPath + '\n' + `const model=process.argv.at(-1); const error=model==='capacity'?'overloaded_error':'rate_limit'; console.log(JSON.stringify({type:'assistant',error})); console.log(JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,result:model==='quota'?'quota exhausted':'HTTP 429',errors:[]}));\n`);
  await chmod(bin, 0o700);
  const probe = new ClaudeModelCatalogProbe({ bin, killGraceMs: 100 });
  const handles = []; const context = { signal: new AbortController().signal, onRuntimeSpawned: handle => handles.push(handle) };
  try {
    for (const model of ['throttle', 'quota', 'capacity']) {
      const result = await probe.validate(root, model, context); assert.equal(result.valid, false); assert.equal(handles.at(-1).isAlive(), false, 'Validation returned before owned process exit');
      assert.equal(result.errorCode, model === 'capacity' ? 'capacity' : model === 'quota' ? 'quota_exhausted' : 'rate_limit');
      if (model === 'capacity') assert.match(result.error, /temporarily at capacity/u);
      else if (model === 'quota') assert.match(result.error, /usage limit reached/u);
      else { assert.match(result.error, /limited the request/u); assert.doesNotMatch(result.error, /usage limit was reached|Wait for the limit to reset/u); }
    }
    assert.equal(handles.length, 3);
  } finally { await Promise.all(handles.map(handle => handle.close())); }
  assert.ok(handles.every(handle => !handle.isAlive()), 'Owned validation process remains alive');
  passed = true;
});

test('Claude model test ignores custom MCP workflows without spending extra turns', { skip: process.platform === 'win32' || /\s/u.test(process.execPath) }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-model-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'fake-claude'), handles = [];
  await writeFile(bin, '#!' + process.execPath + '\n' + `
    const args=process.argv.slice(2), prompt=args[args.indexOf('-p')+1];
    const safe=args.includes('--safe-mode') && prompt.includes('PONDEROSA_MODEL_READY') && prompt.includes('Do not use tools');
    if(args[args.indexOf('--model')+1]!=='sonnet' || args[args.indexOf('--tools')+1]!=='')process.exit(1);
    console.log(JSON.stringify({type:'system',subtype:'init',model:'claude-sonnet-fixture'}));
    if(!safe)console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'mcp__chunking__get_recent'}]}}));
    console.log(JSON.stringify(safe?{type:'result',subtype:'success',is_error:false,result:'PONDEROSA_MODEL_READY'}:
      {type:'result',subtype:'error_max_turns',is_error:true,errors:['Reached maximum number of turns (1)']}));
  `);
  await chmod(bin, 0o700);
  const result = await new ClaudeModelCatalogProbe({ bin, killGraceMs: 100 }).validate(root, 'sonnet', {
    signal: new AbortController().signal, onRuntimeSpawned: handle => handles.push(handle),
  });
  assert.equal(result.valid, true);
  assert.equal(result.model.id, 'sonnet');
  assert.ok(handles.length && handles.every(handle => !handle.isAlive()), 'Probe must observe process exit');
});

import { defaultEngineRegistrations } from '@ponderosa/engines';
import { createRequire } from 'node:module';
import { createEngineControlPlane } from '../../apps/server/dist/engine-control-plane.js';
import { runtimeSelectionError, providerRuntimeSessionContractHash, providerSessionContractHash, providerToolContractHash, communicationV3SessionPrompt, providerDynamicTools } from '../../apps/server/dist/runtime-selection.js';
import { registerEngineRoutes } from '../../apps/server/dist/routes/engines.js';
import { EngineAuthStatusCache } from '../../apps/server/dist/engine-auth-cache.js';
import { CoordinationV3Scheduler } from '../../apps/server/dist/coordination-v3-scheduler.js';
const Fastify = createRequire(new URL('../../apps/server/package.json', import.meta.url))('fastify');

test('optional providers: presence checks exact executable paths and PATH, detect install/removal, and never probe an absent CLI', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-provider-presence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = path.join(root, 'not installed');
  const registrations = defaultEngineRegistrations({ PONDEROSA_CODEX_BIN: missing, PONDEROSA_CLAUDE_BIN: missing });
  for (const registration of registrations) {
    assert.equal(registration.isInstalled(), false);
    assert.deepEqual(await registration.authStatus({ onRuntimeSpawned() { assert.fail('Absent CLI spawned an auth helper'); } }), { authenticated: false });
  }
  await writeFile(missing, 'fixture'); await chmod(missing, 0o700);
  assert.ok(registrations.every(r => r.isInstalled()), 'Installing at a configured path must be detected without restart');
  await rm(missing);
  assert.ok(registrations.every(r => !r.isInstalled()));
  // Explicit missing configuration must never fall back to a different host binary.
  const binary = path.join(root, process.platform === 'win32' ? 'claude.EXE' : 'claude');
  await writeFile(binary, 'fixture'); await chmod(binary, 0o700);
  assert.equal(defaultEngineRegistrations({ PATH: root, PONDEROSA_CLAUDE_BIN: '' }).find(r => r.adapter.id === 'claude').isInstalled(), true);
  assert.equal(defaultEngineRegistrations({ PATH: root, PONDEROSA_CLAUDE_BIN: missing }).find(r => r.adapter.id === 'claude').isInstalled(), false);
  if (process.platform !== 'win32') {
    await chmod(binary, 0o600);
    assert.equal(defaultEngineRegistrations({ PATH: root, PONDEROSA_CLAUDE_BIN: '' }).find(r => r.adapter.id === 'claude').isInstalled(), false);
  }
});

test('absent or disabled provider discovery/recheck creates no helpers; reinstall recovers without restarting or rerouting', async () => {
  const app = Fastify({ logger: false });
  let installed = false, enabled = true, discoveries = 0, probes = 0, authReads = 0;
  const project = { id: 'presence-project', hostPath: process.cwd() };
  const registration = defaultEngineRegistrations({ PONDEROSA_CLAUDE_BIN: '/__ponderosa_absent_provider__/claude' }).find(r => r.adapter.id === 'claude');
  registration.isInstalled = () => installed;
  registration.authStatus = async () => { authReads++; return { authenticated: true }; }; // stale profile must not override absence
  registration.availabilityProbe = async () => { probes++; return { available: true }; };
  registration.adapter.discoverModelCatalog = async () => { discoveries++; return { models: [], cliVersion: 'fixture', configurationKey: 'fixture' }; };
  registration.adapter.capabilities = async () => { discoveries++; return { steering: false, persistentSessions: false, commands: [], mcpServers: [], composerCapabilities: [] }; };
  registration.adapter.validateModel = async () => { discoveries++; return { valid: true }; };
  const engines = new Map([['claude', registration]]), auth = new EngineAuthStatusCache();
  const availability = { get: () => undefined, denial: () => undefined, record: x => x, servingBuildRevision: 'fixture', servingInstanceId: 'fixture' };
  const workspace = { cursor: () => 0, getPreferences: () => ({ providerAvailability: { claude: enabled } }),
    updatePreferences(value) { enabled = value.providerAvailability.claude; } };
  const store = { getProject: id => id === project.id ? project : undefined, listAgents: () => [] };
  const plane = createEngineControlPlane({ engines, store, workspace, engineAuthStatuses: auth, engineAvailability: availability, providerUsage: {}, providerEnabled: () => enabled, applyOperatorModelOptions() {}, publishWorkspaceSince() {}, appendWorkspace() {}, activeRuns: new Map(), app, deletingProjectIds: new Set(), isClosed: () => false, providerProcessAuthority: { count:()=>0, register() { assert.fail('Unexpected provider process'); } } });
  const updateWorkspacePreferences = patch => {
    const previous = enabled;
    workspace.updatePreferences(patch);
    if (enabled !== previous) plane.providerAvailabilityChanged('claude', enabled);
    return workspace.getPreferences();
  };
  registerEngineRoutes(app, { engines, store, workspace, engineDto: plane.engineDto, captureProviderAvailability: plane.captureProviderAvailability, updateWorkspacePreferences, authStatuses: auth, availability, discoverModelCatalog: plane.discoverEngineModelCatalog, validateModel: plane.validateEngineModel, discoverCapabilities: plane.discoverEngineCapabilities, readCapabilities: plane.readEngineCapabilities, projectDeletionInProgress: () => false, notifyScheduler() {}, createOperationalNotification() {}, resolveOperationalNotification() {} });
  try {
    for (const scenario of ['absent', 'disabled']) {
      installed = scenario === 'disabled'; enabled = scenario !== 'disabled';
      for (let repeat = 0; repeat < 3; repeat++) {
        const result = await app.inject({ method: 'GET', url: '/api/projects/presence-project/engine-models/claude' });
        assert.equal(result.statusCode, 409); assert.equal(result.json().code, 'PROVIDER_INACTIVE');
        const capabilities = await app.inject({ method: 'GET', url: '/api/projects/presence-project/engine-capabilities?refresh=1' });
        assert.equal(capabilities.statusCode, 200); assert.equal(capabilities.json()[0].discovered, false); // no invented successful discovery
        const validate = await app.inject({ method: 'POST', url: '/api/projects/presence-project/engine-models/claude/validate', payload: { modelId: 'fixture' } });
        assert.equal(validate.statusCode, 409);
        const recheck = await app.inject({ method: 'POST', url: '/api/engines/claude/recheck' }); assert.equal(recheck.statusCode, 200); assert.equal(recheck.json().intakeReady, false);
        if (scenario === 'disabled') {
          const status = await plane.engineDto(registration);
          assert.equal(status.admissionBlocker.reason, 'disabled');
          assert.equal(status.admissionBlocker.component, 'configuration');
          assert.equal(plane.runtimeAdmissionBlocker('claude', registration).reason, 'disabled');
        }
      }
    }
    assert.equal(discoveries, 0); assert.equal(probes, 0); assert.equal(authReads, 0, 'Absent and disabled providers must not start authentication helpers');
    installed = false; enabled = true;
    const absent = await plane.engineDto(registration);
    assert.equal(absent.installed, false); assert.equal(absent.intakeReady, false); assert.equal(absent.reachability, 'unverified');
    assert.equal(plane.runtimeAdmissionBlocker('claude', registration).kind, 'provider_unavailable');
    const reads = authReads;
    await plane.engineDto(registration); assert.equal(authReads, reads, 'Repeated absent-provider status reads must not authenticate');
    installed = true;
    const present = await plane.engineDto(registration); assert.equal(present.installed, true); assert.equal(present.intakeReady, true);
    const toggle = value => app.inject({method:'PATCH',url:'/api/engines/claude',payload:{enabled:value}});
    const afterInstall = authReads;
    assert.equal((await toggle(false)).json().admissionBlocker.reason,'disabled');
    assert.equal(authReads,afterInstall);
    assert.equal((await toggle(true)).json().intakeReady,true);
    assert.equal((await toggle(true)).json().intakeReady,true);
    assert.equal(authReads,afterInstall+1);

    const catalog = await app.inject({ method: 'GET', url: '/api/projects/presence-project/engine-models/claude' }); assert.equal(catalog.statusCode, 200); assert.equal(discoveries, 1);
    await app.inject({ method: 'POST', url: '/api/engines/claude/recheck' }); assert.equal(probes, 1);
    installed = false;
    assert.equal((await plane.engineDto(registration)).intakeReady, false, 'Cached authentication/catalog must not authorize a removed executable');
    assert.equal(plane.engineModelCatalogDiscoveryAuthorities.size, 0); assert.equal(plane.engineCapabilityDiscoveryAuthorities.size, 0);
  } finally { await plane.drainEngineModelCatalogDiscoveries(); await plane.drainEngineCapabilityDiscoveries(); await app.close(); }
});

for (const providers of [[], ['codex'], ['claude'], ['codex', 'claude']]) {
  test('fresh server supports installed provider set: ' + (providers.join('+') || 'neither'), { timeout: 30000 }, t => withFixture(t, async f => {
    const roster = f.ok(await f.api('GET', '/api/engines'));
    assert.deepEqual(roster.filter(x => x.intakeReady).map(x => x.id).sort(), [...providers].sort());
    for (const engine of roster) assert.equal(engine.installed, providers.includes(engine.id));
    const response = await f.api('GET', '/api/diagnostics/ready');
    assert.equal(response.status, providers.length ? 200 : 503);
    const ready = response.body;
    assert.equal(ready.checks.runtimes.ok, providers.length > 0);
    assert.match(ready.checks.runtimes.detail, new RegExp(`${providers.length} of ${providers.length} installed`));
    assert.deepEqual(f.providerProbes, []);
    assert.equal(f.turns.length, 0);
    if (providers.length) {
      const engine = providers[0];
      const chat = f.ok(await f.api('POST', '/api/chats', { label: 'Single-provider install', defaultEngine: engine }, { 'idempotency-key': crypto.randomUUID() }));
      const agent = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, { title: 'Installed provider', engine, conversationId: chat.id, initialMessage: 'Controlled task', idempotencyKey: crypto.randomUUID(), awaitResult: true }));
      await f.settled(agent.id);
      assert.equal((await f.detail(agent.id)).agent.activeEngine, engine, 'Existing stable provider selection must not be rerouted');
      assert.ok(f.turns.length > 0, 'Installed provider must execute controlled work');
    }
  }, { diagnosticProvider: true, providerInstalled: id => providers.includes(id) }));
}


test('retained session inventory cannot replace a newly installed CLI catalog or its admission choices', async () => {
  const app = Fastify({ logger: false });
  let version = '0.143.0', discoveries = 0;
  const model = id => ({ id, label: id, kind: 'alias', source: 'provider-probe', efforts: [{ id: 'high', label: 'High' }] });
  const old = { models: [model('old-model')], cliVersion: version, configurationKey: version };
  const project = { id: 'upgrade-project', hostPath: process.cwd() };
  const registration = defaultEngineRegistrations().find(r => r.adapter.id === 'codex');
  registration.isInstalled = () => true;
  registration.authStatus = async () => ({ authenticated: true });
  registration.adapter.modelCatalogConfigurationKey = () => version;
  registration.adapter.discoverModelCatalog = async () => { discoveries++; return { models: [model(version === old.cliVersion ? 'old-model' : 'new-model')], cliVersion: version, configurationKey: version }; };
  const plane = createEngineControlPlane({ engines: new Map([['codex', registration]]), store: { getProject: () => project, listAgents: () => [{ id: 'pinned-agent', activeEngine: 'codex', model: 'old-model' }] }, workspace: {},
    engineAuthStatuses: new EngineAuthStatusCache(), engineAvailability: { get() {}, denial() {}, servingBuildRevision: 'fixture', servingInstanceId: 'fixture' }, providerUsage: {}, providerEnabled: () => true,
    applyOperatorModelOptions() {}, publishWorkspaceSince() {}, appendWorkspace() {}, activeRuns: new Map([['pinned-agent', { runtimeSession: { capabilities: async () => ({ steering: false, persistentSessions: true, commands: [], mcpServers: [], composerCapabilities: [], modelCatalog: old }) } }]]), app, deletingProjectIds: new Set(), isClosed: () => false, providerProcessAuthority: { count:()=>0, register() { assert.fail('Controlled inventory must not spawn a process'); } } });
  try {
    assert.equal((await plane.engineDto(registration)).models[0].id, 'old-model');
    version = '0.159.2';
    assert.equal((await plane.engineDto(registration, true)).models[0].id, 'new-model');
    const current = await plane.discoverEngineModelCatalog(project, registration.adapter, false);
    assert.equal(current.cliVersion, version);
    assert.equal(current.models[0].id, 'new-model');
    assert.equal(plane.cachedModelOptions(registration.adapter, project.id)[0].id, 'new-model');
    assert.equal(runtimeSelectionError(registration.adapter, 'new-model', 'high', plane.cachedModelOptions(registration.adapter, project.id)), undefined);
    assert.equal(discoveries, 3, 'Host refresh and project discovery must use the current adapter inventory');
    assert.equal(old.models[0].id, 'old-model', 'Refreshing choices must not mutate the retained session');
  } finally { await plane.drainEngineModelCatalogDiscoveries(); await app.close(); }
});

test('deferred sign-in checks stay checking during host pressure and recover without authorizing stale credentials', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
  const app=Fastify({logger:false}),auth=new EngineAuthStatusCache();
  let reads=0,answer={authenticated:true},resources={state:'held',protected:true,reason:'host_resource_pressure'};
  const registration=defaultEngineRegistrations().find(r=>r.adapter.id==='claude');
  registration.isInstalled=()=>true;registration.authStatus=async()=>{reads++;return answer;};
  const plane=createEngineControlPlane({engines:new Map([['claude',registration]]),store:{listAgents:()=>[]},workspace:{getPreferences:()=>({})},engineAuthStatuses:auth,engineAvailability:{get(){},denial(){},servingBuildRevision:'test',servingInstanceId:'test'},providerUsage:{},providerEnabled:()=>true,applyOperatorModelOptions(){},publishWorkspaceSince(){},appendWorkspace(){},activeRuns:new Map(),app,deletingProjectIds:new Set(),isClosed:()=>false,providerProcessAuthority:{count:()=>0,register(){assert.fail('Unexpected provider process')}},resourceAdmission:{snapshot:()=>resources}});
  try {
    await auth.get('claude',registration.authStatus);t.mock.timers.tick(31000);
    const held=await plane.runtimeStatus('claude',registration);
    assert.equal(reads,1);assert.equal(held.authentication,'checking');assert.equal(held.intakeReady,false);
    assert.equal(held.authLastKnown.authenticated,true);assert.equal(held.resourceAdmission.state,'held');
    assert.match(held.authDetail,/deferred.*host resources/i);assert.match(held.availabilityDetail,/host resources/i);
    assert.equal(plane.runtimeAdmissionBlocker('claude',registration).kind,'host_resource_pressure');
    assert.equal(held.admissionBlocker.reason,'host_pressure');
    resources={state:'ready',protected:true,reason:'within_budget'};
    const recovered=await plane.runtimeStatus('claude',registration);
    assert.equal(reads,2);assert.equal(recovered.authentication,'authenticated');assert.equal(recovered.intakeReady,true);
    auth.invalidate('claude');answer={authenticated:false};
    const signedOut=await plane.runtimeStatus('claude',registration);
    assert.equal(signedOut.authentication,'unauthenticated');assert.equal(signedOut.intakeReady,false);assert.match(signedOut.authDetail,/required/);
    auth.invalidate('claude');answer={authenticated:false,status:'unknown',reason:'probe_pending'};
    const checking=await plane.runtimeStatus('claude',registration);
    assert.equal(checking.authentication,'checking');assert.match(checking.authDetail,/pending/);assert.equal(checking.intakeReady,false);
    auth.invalidate('claude');answer={authenticated:false,status:'unknown',reason:'timeout'};
    const inconclusive=await plane.runtimeStatus('claude',registration);
    assert.equal(inconclusive.authentication,'error');
    assert.equal(inconclusive.admissionBlocker.reason,'probe_inconclusive');
    assert.equal(plane.runtimeAdmissionBlocker('claude',registration).reason,'probe_inconclusive');
    auth.invalidate('claude');resources={state:'ready',protected:true,reason:'within_budget'};
    let release,entered;const waiting=new Promise(resolve=>release=resolve),started=new Promise(resolve=>entered=resolve);
    registration.authStatus=async()=>{entered();await waiting;return {authenticated:true}};
    const pending=plane.runtimeStatus('claude',registration);await started;
    resources={state:'held',protected:true,reason:'host_resource_pressure'};release();
    const changed=await pending;assert.equal(changed.authentication,'authenticated');assert.equal(changed.intakeReady,false);
    assert.equal(changed.resourceAdmission.state,'held');assert.match(changed.availabilityDetail,/host resources/i);

  } finally {await app.close();}
});

test('Claude probe start failures remain operation errors when process registration also refuses the helper', {timeout:15000,skip:process.platform==='win32'?'Covers POSIX asynchronous spawn failure; Windows launches behind the existing Job gate':false},async t=>{
 const {spawnSync}=await import('node:child_process');
 const root=await mkdtemp(path.join(tmpdir(),'ponderosa-probe-start-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const moduleUrl=new URL('../../packages/engines/dist/claude-models.js',import.meta.url).href;
 for(const method of ['discover','validate'])for(const refusesRegistration of [false,true]){
  const source=`
   import assert from 'node:assert/strict';
   import {ClaudeModelCatalogProbe} from ${JSON.stringify(moduleUrl)};
   const probe=new ClaudeModelCatalogProbe({bin:process.execPath,killGraceMs:50});
   const handles=[],context={signal:new AbortController().signal,onRuntimeSpawned(handle){handles.push(handle);if(${refusesRegistration})throw new Error('fixture registration refused missing identity');}};
   const operation=${JSON.stringify(method)}==='discover'?()=>probe.discover(${JSON.stringify(path.join(root,'missing-directory'))},context):()=>probe.validate(${JSON.stringify(path.join(root,'missing-directory'))},'fixture',context);
   await assert.rejects(operation);
   await Promise.all(handles.map(handle=>handle.close()));
   assert.ok(handles.every(handle=>!handle.isAlive()),'Failed helper left process authority alive');
   await new Promise(resolve=>setTimeout(resolve,30));
   console.log('failure reported; host survived');
  `;
  const result=spawnSync(process.execPath,['--unhandled-rejections=strict','--input-type=module','-e',source],{cwd:root,env:{...process.env,PONDEROSA_AGENT_SCOPE_MODE:''},encoding:'utf8',timeout:3000});
  assert.equal(result.status,0,`${method}, registration refuses=${refusesRegistration}: ${result.error?.message??result.stderr.slice(-1800)}`);
  assert.match(result.stdout,/failure reported; host survived/u);
 }
});


for (const engine of ['codex', 'claude']) test(`${engine}: reusable Agent Role creates idle once and updates only future session snapshots`, { timeout: 90000 }, async t => {
 let store,native,port;
 if(engine==='claude'){
  const reservation=net.createServer();await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve);});port=reservation.address().port;
  await new Promise((resolve,reject)=>reservation.close(error=>error?reject(error):resolve()));
 }
 const origin=port?`http://127.0.0.1:${port}`:undefined;
 await withFixture(t, async f => {
  if(port)await f.listen({host:'127.0.0.1',port});
  const inputs=async()=>engine==='codex'?(await native.requests()).filter(row=>row.method==='turn/start').map(row=>({session:row.params.threadId,input:row.params.input})):(await native.frames()).filter(row=>row.kind==='input'&&row.frame.type==='user').map(row=>({session:row.session,input:row.frame.message}));
  const answer=text=>engine==='codex'?native.sendAnswer(text):native.answer(text);
  const publish=async text=>{
   if(engine==='codex'){
    const checkpoint='Native role-task checkpoint: '+text;await native.sendWorkResult(checkpoint);
    const work=await until(()=>store.readEvents(agent.id).find(row=>row.event.type==='tool_result'&&row.event.output===checkpoint),'native role checkpoint consumed',20000),generation=(await inputs()).at(-1).session;
    await until(()=>store.readEvents(agent.id).some(row=>row.seq>work.seq&&row.event.type==='context_usage'&&row.event.providerSessionGeneration===generation),'normal Codex usage after role-task work',20000);
    const count=(await native.requests()).filter(row=>row.toolResponse).length;await native.sendTool('ponderosa_message',{text});
    const receipt=await until(async()=>{const rows=(await native.requests()).filter(row=>row.toolResponse);return rows.length>count?rows[count].toolResponse:undefined;},'native role reply receipt',20000);assert.equal(receipt.result.success,true,JSON.stringify(receipt.result));
   }else{
    const count=(await native.frames()).filter(row=>row.kind==='publication').length;await native.publishAnswer(text);
    const receipt=await until(async()=>{const rows=(await native.frames()).filter(row=>row.kind==='publication');return rows.length>count?rows[count]:undefined;},'native Claude role publication',20000);assert.equal(receipt.status,200);
   }
  };
  const chat=f.ok(await f.api('POST','/api/chats',{label:'Standing role fixture',defaultEngine:engine},{'idempotency-key':crypto.randomUUID()}));
  const url = `/api/projects/${chat.projectId}/agents`;
  const body = { title: 'Reusable Reviewer', engine, conversationId: chat.id, role: 'Review Cafe\u0301\r\nCarefully', idempotencyKey: crypto.randomUUID() };
  const agent = f.ok(await f.api('POST', url, body));
  assert.equal(agent.role, 'Review Café\nCarefully');
  assert.equal(f.ok(await f.api('POST', url, body)).id, agent.id);
  assert.equal((await f.api('POST', url, { ...body, role: 'A different role' })).status, 409);
  const exported = f.ok(await f.api('GET', `/api/agents/${agent.id}/export?mode=template`));
  assert.equal(exported.agents[0].initialInstructions, agent.role, 'Export lost the explicit standing role');
  assert.equal((await inputs()).length, 0, 'Standing setup dispatched task work');
  assert.equal((await f.detail(agent.id)).runs.length, 0);
  for (const role of [{ bad: true }, 'x'.repeat(8001)]) assert.equal((await f.api('PATCH', `/api/agents/${agent.id}`, { role })).status, 400);
  await f.send(agent.id, 'Perform first controlled task');
  await until(async()=>(await inputs()).length===1,'first native role input',20000);
  const finding='Earlier role-fixture evidence remains verified.';
  if(engine==='codex')await native.sendWorkResult(finding);else await native.workResult(finding);
  await until(()=>store.readEvents(agent.id).some(row=>row.event.type==='tool_result'&&row.event.output===finding),'retained native role finding');
  await publish('First controlled task completed.');
  const first = await f.settled(agent.id), before = first.runs.map(run => run.id);
  const firstInput = f.ok(await f.api('GET', `/api/runs/${first.runs[0].id}/provider-input?exact=1`));
  assert.match(firstInput.exactSystemPrompt, /Review Café\nCarefully/u);
  await f.send(agent.id,'Controlled held task');await until(async()=>(await inputs()).length===2,'active native role task',20000);
  const active = (await f.detail(agent.id)).runs.find(run => !before.includes(run.id));
  const activeInput = f.ok(await f.api('GET', `/api/runs/${active.id}/provider-input?exact=1`));
  const changed = f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, { role: 'Check Only Verified Evidence' }));
  assert.equal(changed.role, 'Check Only Verified Evidence');
  assert.deepEqual(f.ok(await f.api('GET', `/api/runs/${active.id}/provider-input?exact=1`)), activeInput, 'Role save rewrote accepted Run instructions');
  await publish('Finished the owned task');
  const completed = await f.settled(agent.id, before);
  const handoff=async(task,summary)=>{
   const prior=(await inputs()),count=prior.length,old=prior.at(-1).session;
   await f.send(agent.id,task);
   const queued=await until(()=>store.sqlite.prepare('SELECT id FROM agent_activations WHERE agent_id=? AND instr(payload_json,?)>0').get(agent.id,task),'exact queued role task');
   const source=await until(async()=>{const rows=await inputs();return rows.length===count+1?rows:undefined;},'old native role handoff',20000);
   assert.equal(source[count].session,old);assert.ok(!JSON.stringify(source[count].input).includes(task),'Queued work is not replayed in the old context');
   await answer(summary);
   const replacement=await until(async()=>{const rows=await inputs();return rows.length===count+2?rows:undefined;},'verified native role replacement',20000);
   assert.notEqual(replacement[count+1].session,old);assert.ok(JSON.stringify(replacement[count+1].input).includes(summary),'Replacement preserves the completed evidence and remaining objective');
   await answer('Continuity context received.');
   const final=await until(async()=>{const rows=await inputs();return rows.length===count+3?rows:undefined;},'same queued role task after handoff',20000);
   assert.equal(final[count+2].session,replacement[count+1].session);assert.ok(JSON.stringify(final[count+2].input).includes(task));
   assert.equal(final.filter(row=>JSON.stringify(row.input).includes(task)).length,1);
   assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,1);
   const run=store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').get(queued.id);
   return {runId:run.run_id,input:f.ok(await f.api('GET',`/api/runs/${run.run_id}/provider-input?exact=1`))};
  };
  const next=await handoff('Perform next controlled task',finding+' The first controlled task and owned held task are complete. Complete only the next queued objective under the current standing role.');
  const nextInput=next.input;
  assert.match(nextInput.exactSystemPrompt, /Check Only Verified Evidence/u);
  assert.notEqual(nextInput.systemPromptHash, activeInput.systemPromptHash);
  await publish('Next controlled task completed.');await f.settled(agent.id,completed.runs.map(run=>run.id));
  assert.deepEqual(f.ok(await f.api('GET',`/api/runs/${active.id}/provider-input?exact=1`)),activeInput,'The verified handoff cannot rewrite the earlier role snapshot');
  f.ok(await f.api('PATCH', `/api/agents/${agent.id}`, { role: null }));
  const previous=(await f.detail(agent.id)).runs.map(run=>run.id);
  const cleared=await handoff('Perform task after clearing explicit role',finding+' Earlier tasks are complete. Preserve their verified results without repeating effects; finish the next queued objective under current instructions.');
  const clearedInput=cleared.input;
  assert.doesNotMatch(clearedInput.exactSystemPrompt, /Agent standing role|Check Only Verified Evidence/u);
  await publish('Task after clearing explicit role completed.');await f.settled(agent.id,previous);
  assert.deepEqual(f.ok(await f.api('GET',`/api/runs/${next.runId}/provider-input?exact=1`)),nextInput,'Removing the role cannot rewrite a previously accepted snapshot');
  assert.equal((await inputs()).length,8);assert.equal(store.sqlite.prepare('SELECT count(*) n FROM context_rollovers WHERE agent_id=?').get(agent.id).n,2);
  assert.equal(store.readEvents(agent.id).filter(row=>row.event.type==='session_reset').length,0);
  await f.reopen();
  assert.equal((await f.detail(agent.id)).agent.role, undefined);
 },{...(origin?{agentBaseUrl:origin}:{}),storeFactory:root=>store=new AgentStore(root),nativeAdapterForEngine:async root=>(native=engine==='codex'?await inertCodex(root,{advertiseModels:true,uniqueThreads:true}):await inertClaudeHandoff(root,{expectedOrigin:origin})).adapter});
});


test('adding standing roles preserves existing creation fingerprints when no role was requested', { timeout: 30000 }, async t => {
  const { AgentStore } = await import('@ponderosa/agents');
  const { createHash } = await import('node:crypto');
  const { stableJson } = await import('../../packages/agents/dist/coordination-v3-canonical-json.js');
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Existing creation identity');
    const idempotencyKey = crypto.randomUUID(), body = { title: 'Legacy Intent', engine: 'codex', conversationId: chat.id, idempotencyKey };
    const agent = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, body));
    const oldPayload = { projectId: chat.projectId, title: body.title, engine: body.engine, conversationId: chat.id, model: null, effort: null, speed: null, initialMessage: null, draftAttachmentIds: [], draftOwnerId: null, presetId: null, managerAgentId: null, awaitResult: null, managementPermissions: null };
    const expected = createHash('sha256').update(stableJson(oldPayload)).digest('hex');
    assert.equal(store.sqlite.prepare('SELECT payload_hash FROM agent_creation_operations WHERE idempotency_key = ?').get(idempotencyKey).payload_hash, expected);
    assert.equal(f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, body)).id, agent.id);
  }, { storeFactory: dataDir => (store = new AgentStore(dataDir)) });
});

import {EngineAvailabilityStore} from '../../apps/server/dist/engine-availability-store.js';
import {ProviderProcessAuthority} from '../../apps/server/dist/provider-process-authority.js';
import {openCurrentMemoryDatabase} from '../../packages/agents/dist/state-admission.js';
test('transient provider denials expire for owned revalidation but older success never overwrites newer denial',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'availability-revalidation-'));t.after(()=>rm(root,{recursive:true,force:true}));
 let evidence=new EngineAvailabilityStore(root),started=new Date(Date.now()-120000).toISOString(),observed=new Date(Date.now()-70000).toISOString();
 evidence.record({engineId:'codex',available:false,failureCategory:'unavailable',source:'operator_probe',observedAt:observed});
 evidence=new EngineAvailabilityStore(root);assert.equal(evidence.denial('codex'),undefined);
 const stale=evidence.record({engineId:'codex',available:true,source:'provider_run',operationStartedAt:started});assert.equal(stale.available,false);assert.equal(evidence.get('codex').observedAt,observed);
 evidence.record({engineId:'codex',available:true,source:'operator_probe',operationStartedAt:new Date().toISOString()});assert.equal(evidence.get('codex').available,true);
 for(const failureCategory of ['authentication','quota_exhausted','invalid_request']){evidence.record({engineId:'codex',available:false,failureCategory,source:'operator_probe',observedAt:observed});assert.ok(evidence.denial('codex'));}
});
test('native diagnostic handles remain owned blockers after failed cleanup and clear only on observed exit',async t=>{
 const db=openCurrentMemoryDatabase();t.after(()=>db.close());const owner=new ProviderProcessAuthority(db,'owned-native-test'),platform=Object.getOwnPropertyDescriptor(process,'platform');
 let alive=true,fail=true,closes=0;const handle={isAlive:()=>alive,close:async()=>{closes++;if(fail)throw Error('Controlled native cleanup failure');alive=false}};
 try{Object.defineProperty(process,'platform',{...platform,value:'win32'});owner.register(handle,{purpose:'codex availability diagnostic'});}finally{Object.defineProperty(process,'platform',platform)}
 assert.equal(owner.count({purpose:'codex availability diagnostic'}),1);await assert.rejects(owner.terminatePurpose('codex availability diagnostic'),/pending/);assert.equal(owner.count(),1);
 owner.pruneExited();assert.equal(owner.count(),1);fail=false;await owner.terminateDiagnostics();assert.equal(owner.count(),0);assert.equal(closes,2);
 const evidence=db.prepare("SELECT COUNT(*) AS count FROM host_lifecycle_commits WHERE kind IN ('provider-process-registration','provider-process-exit')").get();
 assert.equal(evidence.count,0,'Unscoped diagnostics retain live cleanup authority without writing permanent receipts');
});

import {providerSessionFacade,projectProviderRootExitDetail,ProviderRuntimeBoundaryError} from '../../apps/server/dist/provider-session-facade.js';
test('provider exit evidence and resume validation cross only closed data boundaries',()=>{
 const raw={engineAgentId:'session',events:{async *[Symbol.asyncIterator](){}},isAlive:()=>true,close:async()=>{},startTurn:async()=>({turnId:'t'}),steer:async()=>({status:'not_active'}),interrupt:async()=>{},validatesResumeBeforeTurn:true};
 assert.equal(providerSessionFacade(raw).validatesResumeBeforeTurn,true);
 let getterCalls=0;const invalid=Object.defineProperty({},'terminalEvent',{get(){getterCalls++;return {type:'error',message:'forged'}}});
 assert.throws(()=>projectProviderRootExitDetail(invalid));assert.equal(getterCalls,0);
 const detail=projectProviderRootExitDetail({outputDraining:false,exitCode:0,terminalEvent:{type:'error',category:'quota_exhausted',message:'Exact harmless root detail; api_key=SYNTHETIC_ROOT_SECRET',quotaResetAt:'2030-01-01T00:00:00.000Z'}});
 assert.equal(detail.terminalEvent.category,'quota_exhausted');assert.equal(detail.terminalEvent.quotaResetAt,'2030-01-01T00:00:00.000Z');assert.match(detail.terminalEvent.message,/Exact harmless root detail/);assert.doesNotMatch(detail.terminalEvent.message,/SYNTHETIC_ROOT_SECRET/);
});

test('native persistent runtime aliases retain one root and cancellation never targets its previous Run',async t=>{
 const db=openCurrentMemoryDatabase();t.after(()=>db.close());const owner=new ProviderProcessAuthority(db,'native-alias'),platform=Object.getOwnPropertyDescriptor(process,'platform'),lifetime={};
 let closed=0;const first={isAlive:()=>closed===0,close:async()=>{closed++}},alias={isAlive:()=>true,close:async()=>{throw Error('Must retain the actual spawn-time owner')}};
 try{Object.defineProperty(process,'platform',{...platform,value:'win32'});owner.register(first,{purpose:'persistent provider runtime',runId:'old'},lifetime);owner.register(alias,{purpose:'persistent provider runtime',runId:'new'},lifetime);}finally{Object.defineProperty(process,'platform',platform)}
 assert.equal(owner.count(),1);assert.equal(owner.count({runId:'old'}),0);assert.equal(owner.count({runId:'new'}),1);await owner.terminateRun('old');assert.equal(closed,0);await owner.terminateRun('new');assert.equal(closed,1);assert.equal(owner.count(),0);
});

import {createRuntimeAuthority} from '../../apps/server/dist/runtime-authority.js';
test('two-phase root exit preserves the first causal observation instead of attributing cleanup as a crash cause',async()=>{
 for(const hostOperation of [undefined,'failed resume replacement','Run cancellation']){
  const identity={},audit=[],failures=[],cleared=[],run={runId:'run',executionId:'run',v3SchedulerRunId:'run',v3FencingToken:1,generation:1,persistentRuntimeIdentity:identity,messageCapability:'capability',controller:new AbortController()};
  const runtime={identity,session:{engineAgentId:'unverified-transcript-fork',validatesResumeBeforeTurn:false,isAlive:()=>false,close:async()=>{}}},authority={oneShots:new Map(),retryAttempt:0,...(hostOperation?{closing:{runtime,reason:hostOperation}}:{reusable:runtime})};
  const activeRuns=new Map([['agent',run]]),agentMessageCapabilities=new Map([['capability',{}]]);
  const owner=createRuntimeAuthority({runtimeAuthorities:new Map([['agent',authority]]),activeRuns,agentMessageCapabilities,organizationEnvelopeStates:new Map(),scheduledSessionRollovers:new Map(),
   store:{getAgent:()=>({projectId:'project'}),appendEvent:(_id,event)=>{audit.push(event);return {event}}},coordinationV3:{ownsRunForCleanup:()=>true,agentSnapshot:()=>({activeRun:{promptInjectionState:'injected'}}),failRun:value=>failures.push(value)},coordinationV3WorkerId:'owned',
   runtimeAuthority:()=>authority,reusableRuntime:()=>authority.reusable,openingRuntime:()=>authority.opening,closingRuntime:()=>authority.closing,pruneRuntimeAuthority(){},clearAgentResumeSession(...args){cleared.push(args);},closeRunBrowser:async()=>{},closeLinkPreviewsForAgent(){},publish(){},publishMessageDeliveryChanged(){},resolveOperationalNotification(){},notifyScheduler(){},logError(){},transitionRun:()=>true,clearRunLeaseTimer(){},clearRunLivenessTimer(){},isClosed:()=>false});
  owner.persistentRootExited('agent',identity,{exitCode:1,outputDraining:true});assert.equal(failures.length,0);
  owner.persistentRootExited('agent',identity,{exitCode:1,stderr:'SYNTHETIC_OBSERVED_STDERR'});
  if(hostOperation==='failed resume replacement'){assert.equal(failures.length,0);assert.equal(run.controller.signal.aborted,false)}
  else {assert.equal(failures.length,1);assert.equal(audit.at(-1).runtimeObservation.origin,hostOperation?'host_operation_observed':'not_established');assert.equal(audit.at(-1).runtimeObservation.hostOperation,hostOperation);assert.equal(run.controller.signal.aborted,true)}
  assert.equal(audit.filter(event=>event.type==='error'&&event.message.includes('SYNTHETIC_OBSERVED_STDERR')).length,hostOperation?0:1);
  if(hostOperation)assert.deepEqual(cleared,[]);
  else{
   assert.ok(cleared.length>0,'unexpected exit cannot retain an unverified fork for cold resume');
   for(const args of cleared)assert.deepEqual(args,['agent','provider_root_exit']);
  }
  await authority.closing?.operation;
 }
});

test('a successful sign-in observation survives a separate diagnostic cleanup failure without authorizing intake',{timeout:15000,skip:process.platform==='win32'||/\s/.test(process.execPath)?'POSIX inert executable fixture; status projection remains portable':false},async t=>{
 const {codexAuthStatus}=await import('../../packages/engines/dist/auth.js');
 const root=await mkdtemp(path.join(tmpdir(),'auth-cleanup-observation-')),bin=path.join(root,'fake-codex');let handle;
 t.after(async()=>{await rm(root,{recursive:true,force:true})});
 await writeFile(bin,'#!'+process.execPath+'\nconsole.log("Logged in using ChatGPT");\n',{mode:0o700});
 const result=await codexAuthStatus({PONDEROSA_CODEX_BIN:bin,PATH:process.env.PATH},{onRuntimeSpawned:spawned=>{handle=spawned;const close=handle.close.bind(handle);handle.close=async()=>{await close();throw Error('Controlled cleanup receipt failure')}}});
 assert.equal(handle.isAlive(),false);assert.equal(result.authenticated,true);assert.equal(result.diagnosticFailure,'cleanup_failed');
 const cache=new EngineAuthStatusCache();await cache.get('codex',async()=>result);assert.equal(cache.snapshot('codex').authenticated,true);assert.equal(cache.snapshot('codex').diagnosticFailure,'cleanup_failed');
});



for (const phase of ['before-probe', 'before-spawn']) test(`shutdown fences and drains diagnostic operations delayed ${phase}`, { timeout: 10000, skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'diagnostic-shutdown-'));
  let release, entered = false, calls = 0, child, exited, app;
  const gate = new Promise(resolve => { release = resolve; });
  const original = ProviderProcessAuthority.prototype.terminatePurpose;
  ProviderProcessAuthority.prototype.terminatePurpose = async function(purpose) {
    if (phase === 'before-probe' && !entered && purpose === 'codex authentication diagnostic') { entered = true; await gate; }
    return original.call(this, purpose);
  };
  try {
    app = createServer({ dataDir: root, logger: false, engines: [{
      adapter: { id: 'codex', displayName: 'Owned diagnostic', listModels: () => [], listEfforts: () => [], defaultModel: () => '', defaultEffort: () => '' },
      isInstalled: () => true,
      authStatus: async options => {
        calls++; entered = true; await gate;
        child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
        exited = once(child, 'exit'); await once(child, 'spawn');
        const identity = { pid: child.pid, pgid: child.pid, birthMarker: processBirthMarker(child.pid) };
        const handle = { processIdentity: identity, isAlive: () => child.exitCode === null && child.signalCode === null,
          close: async () => { if (handle.isAlive()) process.kill(-child.pid, 'SIGTERM'); await exited; } };
        options.onRuntimeSpawned(handle);
        return { authenticated: true };
      },
    }] });
    await app.ready();
    const request = app.inject({ url: '/api/engines' });
    await until(() => entered, 'owned diagnostic entered'); await request;
    app.prepareForShutdown(); let finished = false;
    const closing = app.close().then(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(finished, false, 'Storage must remain owned while diagnostic admission or spawning is pending');
    release(); await closing;
    assert.equal(calls, phase === 'before-probe' ? 0 : 1);
    if (child) assert.ok(child.exitCode !== null || child.signalCode !== null, 'Late registered diagnostic survived shutdown');
  } finally {
    release(); ProviderProcessAuthority.prototype.terminatePurpose = original;
    if (child && child.exitCode === null && child.signalCode === null) { process.kill(-child.pid, 'SIGTERM'); await exited; }
    await app?.close(); await rm(root, { recursive: true, force: true });
  }
});

import { canonicalProviderFailureEvent, redactKnownProviderValues } from '../../apps/server/dist/provider-failure-event.js';
import { redactPortableDiagnostic } from '../../apps/server/dist/portable-secrets.js';

const marker = 'HARMLESS_CAUSE_14_19_BROKEN_WIDGET_731';
const secret = 'SYNTHETIC_CREDENTIAL_731';
const cause = `${marker} transport rejected widget 731; 日本語 café 🦄; api_key=${secret}`;

test('canonical diagnostics retain Unicode/cause, redact shared known fields and refuse uninspectable text explicitly', () => {
  for (const text of [cause, `${marker} Authorization: Bearer ${secret}`, `${marker} OPENAI_API_KEY="${secret}"`,
    `${marker} credentials={"nested": ["${secret}"]}`, JSON.stringify({ marker, env: JSON.stringify({ ANTHROPIC_API_KEY: secret }) }),
    `${marker} env=${JSON.stringify(JSON.stringify({ api_key: secret }))}`, `${marker} https://example.invalid/?api_key=${secret}`]) {
    const event = canonicalProviderFailureEvent({ type: 'error', message: text, code: 'provider_error' });
    assert.equal(event.category, 'unknown'); assert.ok(event.message.startsWith('Provider execution failed.\n'));
    assert.ok(event.message.includes(marker)); assert.ok(!event.message.includes(secret), event.message);
    assert.equal(canonicalProviderFailureEvent(event).message, event.message);
  }
  assert.match(canonicalProviderFailureEvent({ type:'error', message:cause }).message, /日本語 café 🦄/);
  assert.match(redactPortableDiagnostic('a'.repeat(4*1024*1024+1)), /omitted.*limit/);
  assert.match(redactPortableDiagnostic(JSON.stringify(JSON.stringify('['.repeat(100)+'0'+']'.repeat(100)))), /omitted.*limit/);
  const thrown = new ProviderRuntimeBoundaryError('controlled provider operation', new Error(cause));
  assert.ok(thrown.restrictedDetail.includes(marker)); assert.ok(!thrown.restrictedDetail.includes(secret));
  const root = projectProviderRootExitDetail({ stderr: cause, terminalEvent:{type:'error',message:cause} });
  assert.ok(root.terminalEvent.message.includes(marker)); assert.ok(!JSON.stringify(root).includes(secret));
});

test('unknown streamed cause survives canonical storage, bounded API and server reopen with no named credential on disk', {timeout:30000}, async t => {
  await withFixture(t, async f => {
    const chat=await f.createChat('Exact provider cause'),agent=await f.createIdleAgent(chat,'Controlled failure');
    const diagnostic=cause+'\n'+'長'.repeat(20000)+' END_OF_COMPLETE_DIAGNOSTIC';
    f.plans.set(agent.id,[{run:s=>s.events.push({type:'error',code:'provider_error',message:diagnostic})}]);
    await f.send(agent.id,'One controlled failure');
    await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))?d:false},'failed Run');
    const inspect = async () => {
      const detail=await f.detail(agent.id);
      const error=detail.activity.find(a=>a.event.type==='error');
      assert.equal(detail.runs[0].status,'failed'); assert.ok(error.event.message.includes(marker));
      assert.ok(error.event.message.includes('日本語 café 🦄'));
      assert.equal(error.event.message,canonicalProviderFailureEvent({type:'error',code:'provider_error',message:diagnostic}).message,'Complete validated diagnostic, including its tail, remains available');
      const page=f.ok(await f.api('GET',`/api/agents/${agent.id}/history/activity?limit=1`));
      assert.ok(JSON.stringify(page).includes(marker));
      for(const suffix of ['', '/history/runOutput','/history/activity','/history/runs','/runs','/history/workItems']) {
        const response=await f.api('GET','/api/agents/'+agent.id+suffix);assert.equal(response.status,200);
        assert.ok(!JSON.stringify(response).includes(secret));
      }
      assert.ok(!JSON.stringify(await f.api('GET','/api/conversations/'+chat.id)).includes(secret));
      return error;
    };
    const before=await inspect();
    let durable=false;
    const scan=async dir=>{for(const item of await readdir(dir,{withFileTypes:true})){
      const name=path.join(dir,item.name);if(item.isDirectory())await scan(name);else{
        const bytes=await readFile(name);assert.ok(!bytes.includes(Buffer.from(secret)),name);
        if(item.name==='events.jsonl'&&bytes.includes(Buffer.from(marker)))durable=true;
      }
    }};
    await scan(f.dataDir);assert.equal(durable,true,'canonical event journal must retain the cause');
    const count=f.turns.length;await f.reopen();const after=await inspect();assert.equal(after.event.message,before.event.message);
    assert.equal(f.turns.length,count,'inspection/reopen does not replay provider work');await scan(f.dataDir);
  });
});


test('embedded encoded credential spans share one recursive budget and preserve surrounding prose', () => {
  const prefix='HARMLESS_REVIEW_942 日本語 café 🦄 ',tail=' HARMLESS_EXACT_TAIL';
  const value='SYNTHETIC_SECRET_INDEPENDENT_942';
  for (const field of ['OPENAI_API_KEY','api_key']) {
    const encode=JSON.stringify;
    for (const body of [encode({[field]:value, safe:'雪'}),encode(encode({[field]:value,safe:'雪'})),
      encode(encode(encode({[field]:value,safe:'雪'}))),
      encode({message:'nested prose '+encode(encode({[field]:value})),safe:'雪'}),
      encode(encode(field+'='+value))]) {
      const input=prefix+body+tail,output=canonicalProviderFailureEvent({type:'error',code:'provider_error',message:input}).message;
      assert.ok(!output.includes(value),output);assert.ok(output.includes(prefix));assert.ok(output.endsWith(tail));
      assert.equal(canonicalProviderFailureEvent({type:'error',code:'provider_error',message:output}).message,output);
    }
    assert.equal(redactPortableDiagnostic(prefix+encode(encode({[field]:value,safe:'雪'}))+tail),prefix+encode(encode({safe:'雪'}))+tail);
  }
  const safe=prefix+JSON.stringify(JSON.stringify({safe:'雪'}))+tail;
  assert.equal(redactPortableDiagnostic(safe),safe,'Unchanged encoded span/prose retains exact bytes');
  const span=JSON.stringify(JSON.stringify(JSON.stringify({safe:'x'.repeat(500000)})));
  assert.equal(redactPortableDiagnostic(prefix+span+tail),prefix+span+tail,'One span is below the inspection budget');
  assert.match(redactPortableDiagnostic(prefix+Array(6).fill(span).join(' ')+tail),/omitted.*inspection limit/,'Separate spans cannot reset the shared budget');
  assert.match(redactPortableDiagnostic(prefix+'['.repeat(66)+'0'+']'.repeat(66)+tail),/omitted.*inspection limit/);
});

test('encoded known provider fields after prose stay absent from canonical storage/API after reopen', {timeout:30000}, async t => {
  await withFixture(t, async f => {
    const marker='HARMLESS_REVIEW_942',value='SYNTHETIC_SECRET_INDEPENDENT_942';
    const chat=await f.createChat('Embedded encoded provider cause'),agents=[];
    for(const field of ['OPENAI_API_KEY','api_key']) {
      const agent=await f.createIdleAgent(chat,'Controlled '+field),message=marker+' '+JSON.stringify(JSON.stringify({[field]:value}));
      f.plans.set(agent.id,[{run:s=>s.events.push({type:'error',code:'provider_error',message})}]);
      await f.send(agent.id,'Controlled error');
      await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))},'encoded terminal');
      agents.push(agent);
    }
    const inspect=async()=>{
      for(const agent of agents){
        const d=await f.detail(agent.id);const event=d.activity.find(row=>row.event.type==='error').event;
        assert.ok(event.message.includes(marker));assert.equal(event.message,'Provider execution failed.\n'+marker+' '+JSON.stringify(JSON.stringify({})));
        for(const suffix of ['', '/history/activity?limit=1','/history/runOutput','/history/runs','/runs','/history/workItems']){
          const response=await f.api('GET','/api/agents/'+agent.id+suffix);assert.equal(response.status,200);assert.ok(!JSON.stringify(response).includes(value));
        }
      }
      const response=await f.api('GET','/api/conversations/'+chat.id);assert.equal(response.status,200);assert.ok(!JSON.stringify(response).includes(value));
      let canonical=0,database=0;
      const scan=async dir=>{for(const item of await readdir(dir,{withFileTypes:true})){
        const filename=path.join(dir,item.name);if(item.isDirectory())await scan(filename);else{
          const bytes=await readFile(filename);assert.ok(!bytes.includes(Buffer.from(value)),filename);
          if(item.name==='events.jsonl'&&bytes.includes(Buffer.from(marker)))canonical++;
          if(/\.(?:db|sqlite)(?:-wal)?$/.test(item.name))database++;
        }
      }};
      await scan(f.dataDir);assert.equal(canonical,2);assert.ok(database>0,'Scan includes real SQLite/WAL files');
    };
    await inspect();const turns=f.turns.length;await f.reopen();await inspect();assert.equal(f.turns.length,turns,'No provider replay');
  });
});


test('malformed encoded known assignments redact finite truncation/escape/nesting matrix without losing safe prose', () => {
  const prefix='HARMLESS_MALFORMED_CAUSE 日本語 café 🦄 ',tail=' HARMLESS_EXACT_TAIL';
  const value='SYNTHETIC_MALFORMED_942';
  let cases=0;
  for(const field of ['OPENAI_API_KEY','api_key']) for(let layers=1;layers<=5;layers++) {
    let body=JSON.stringify({[field]:value,safe:'雪'});
    for(let i=1;i<layers;i++)body=JSON.stringify(body);
    const variants=[body.slice(0,-1),body.slice(0,-2),"'"+body.slice(1,-1)+"'",'{bad,'+body,'['+body];
    for(const malformed of variants) {
      const input=prefix+malformed+tail,output=redactPortableDiagnostic(input);
      assert.ok(!output.includes(value),JSON.stringify({layers,malformed,output}));
      assert.ok(output.startsWith(prefix));assert.ok(output.endsWith(tail));
      assert.equal(redactPortableDiagnostic(output),output);cases++;
    }
    const safe=prefix+JSON.stringify(JSON.stringify({safe:'雪'})).slice(0,-1)+tail;
    assert.equal(redactPortableDiagnostic(safe),safe,'Harmless malformed text is unchanged');
  }
  assert.equal(cases,50);
  for(const field of ['OPENAI_API_KEY','api_key']) {
    const broken='cause \\"'+field+'\\": \\"'+value;
    const output=redactPortableDiagnostic(broken);
    assert.ok(!output.includes(value));assert.match(output,/omitted: unterminated credential value/);
  }
});

test('malformed encoded known provider fields after prose stay absent from canonical storage/API after reopen', {timeout:30000}, async t => {
  await withFixture(t, async f => {
    const marker='HARMLESS_REVIEW_942',value='SYNTHETIC_SECRET_INDEPENDENT_942';
    const chat=await f.createChat('Embedded encoded provider cause'),agents=[];
    for(const field of ['OPENAI_API_KEY','api_key']) {
      const agent=await f.createIdleAgent(chat,'Controlled '+field),message=marker+' '+JSON.stringify(JSON.stringify({[field]:value})).slice(0,-1)+' 日本語 🦄 HARMLESS_EXACT_TAIL';
      f.plans.set(agent.id,[{run:s=>s.events.push({type:'error',code:'provider_error',message})}]);
      await f.send(agent.id,'Controlled error');
      await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))},'encoded terminal');
      agents.push(agent);
    }
    const inspect=async()=>{
      for(const agent of agents){
        const d=await f.detail(agent.id);const event=d.activity.find(row=>row.event.type==='error').event;
        assert.ok(event.message.includes(marker));assert.ok(event.message.endsWith(' 日本語 🦄 HARMLESS_EXACT_TAIL'));assert.ok(!event.message.includes(value));
        for(const suffix of ['', '/history/activity?limit=1','/history/runOutput','/history/runs','/runs','/history/workItems']){
          const response=await f.api('GET','/api/agents/'+agent.id+suffix);assert.equal(response.status,200);assert.ok(!JSON.stringify(response).includes(value));
        }
      }
      const response=await f.api('GET','/api/conversations/'+chat.id);assert.equal(response.status,200);assert.ok(!JSON.stringify(response).includes(value));
      let canonical=0,database=0;
      const scan=async dir=>{for(const item of await readdir(dir,{withFileTypes:true})){
        const filename=path.join(dir,item.name);if(item.isDirectory())await scan(filename);else{
          const bytes=await readFile(filename);assert.ok(!bytes.includes(Buffer.from(value)),filename);
          if(item.name==='events.jsonl'&&bytes.includes(Buffer.from(marker)))canonical++;
          if(/\.(?:db|sqlite)(?:-wal)?$/.test(item.name))database++;
        }
      }};
      await scan(f.dataDir);assert.equal(canonical,2);assert.ok(database>0,'Scan includes real SQLite/WAL files');
    };
    await inspect();const turns=f.turns.length;await f.reopen();await inspect();assert.equal(f.turns.length,turns,'No provider replay');
  });
});

import { parseCodexLoginStatus, claudeAuthStatus } from '../../packages/engines/dist/auth.js';
import { projectProviderAuthStatus } from '../../apps/server/dist/provider-success-projection.js';

test('Bible25 configured API and subscription status is truthful and never returns key/token output', async () => {
  for (const [text, mode] of [
    ['Logged in using ChatGPT', 'subscription'],
    ['Logged in using an API key - SYNTHETIC_PRIVATE_KEY', 'api'],
    ['Authenticated with access token: SYNTHETIC_PRIVATE_KEY', 'api'],
  ]) {
    const status = projectProviderAuthStatus(parseCodexLoginStatus(text));
    assert.equal(status.authenticated, true); assert.equal(status.billingMode, mode);
    assert.doesNotMatch(JSON.stringify(status), /SYNTHETIC_PRIVATE_KEY/);
  }
  for (const text of ['not authenticated with API key', 'API key rejected', 'No access token', 'Error: logged in using an API key', 'Error: logged in using ChatGPT', 'ChatGPT authenticated but access rejected', 'Logged in using ChatGPT\nAuthentication failed', '']) {
    const status = parseCodexLoginStatus(text);
    assert.equal(status.authenticated, false); assert.equal(status.status, 'unknown');
  }
  // The native CLI owns precedence. A configured environment key alone is
  // neither authenticated-mode evidence nor a reason to bypass its status.
  const dir = await mkdtemp(path.join(tmpdir(), 'ponderosa-native-auth-'));
  const bin = path.join(dir, 'claude');
  try {
    await writeFile(bin, '#!' + process.execPath + '\n' +
      'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["auth", "status"])) process.exit(9);\n' +
      'process.stdout.write(JSON.stringify({loggedIn:true,authMethod:"oauth_token",email:"SYNTHETIC_PRIVATE_ID"}));\n');
    await chmod(bin, 0o700);
    const status = await claudeAuthStatus({ PONDEROSA_CLAUDE_BIN: bin,
      ANTHROPIC_API_KEY: 'SYNTHETIC_PRIVATE_KEY', CLAUDE_CODE_OAUTH_TOKEN: 'SYNTHETIC_OTHER_TOKEN' });
    assert.equal(status.authenticated, true); assert.equal(status.billingMode, 'subscription');
    assert.equal(status.source, 'cli_status');
    assert.doesNotMatch(JSON.stringify(projectProviderAuthStatus(status)), /SYNTHETIC_PRIVATE/);
    assert.throws(() => projectProviderAuthStatus({ authenticated: true, billingMode: 'SYNTHETIC_PRIVATE_KEY' }));
    await writeFile(bin, '#!' + process.execPath + '\nprocess.stdout.write(JSON.stringify({loggedIn:false,authMethod:"none"})); process.exitCode=1;\n');
    const signedOut = await claudeAuthStatus({ PONDEROSA_CLAUDE_BIN: bin, ANTHROPIC_API_KEY: 'SYNTHETIC_PRIVATE_KEY' });
    assert.equal(signedOut.authenticated, false); assert.equal(signedOut.status, undefined);
    assert.equal(signedOut.billingMode, undefined); assert.match(signedOut.detail, /sign in/);
  } finally { await rm(dir, { recursive: true, force: true }); }

});

test('Bible25 native authentication needs no billing selection and preserves Agent identity/history/settings', { timeout: 30000 }, t => {
  let mode = 'subscription';
  let validations = 0;
  return withFixture(t, async f => {
    const chat = await f.createChat('Native authentication preservation');
    const agent = await f.createAgent(chat, 'Persistent native-auth Agent');
    const before = await f.detail(agent.id);
    const beforeHistory = before.messages;
    assert.ok(beforeHistory.length > 0, 'Preservation requires populated history');
    const preferences = f.ok(await f.api('GET', '/api/workspace/preferences'));
    for (const selection of [{ codex: 'api' }, { codex: 'subscription' }, {}, null]) {
      assert.equal((await f.api('PATCH', '/api/workspace/preferences', { providerBillingModes: selection })).status, 400);
    }
    for (const nativeMode of ['api', 'subscription']) {
      const beforeObservation = await f.detail(agent.id);
      const turnsBeforeObservation = f.turns.length;
      mode = nativeMode;
      await f.reopen();
      const [ready] = f.ok(await f.api('GET', '/api/engines'));
      assert.equal(ready.billingMode, nativeMode);
      assert.equal(ready.authentication, 'authenticated');
      assert.equal(ready.intakeReady, true);
      assert.equal(Object.hasOwn(ready, 'selectedBillingMode'), false);
      assert.equal(Object.hasOwn(ready, 'billingModeMatches'), false);
      assert.equal(f.ok(await f.api('GET', '/api/workspace/preferences')).providerBillingModes, undefined);
      f.ok(await f.api('POST', '/api/engines/codex/recheck'));
      const validation = f.ok(await f.api('POST', '/api/projects/' + chat.projectId + '/engine-models/codex/validate', { modelId: 'fixture' }));
      assert.equal(validation.valid, true);
      assert.deepEqual((await f.detail(agent.id)).agent, beforeObservation.agent);
      assert.deepEqual(f.ok(await f.api('GET', '/api/workspace/preferences')), preferences);
      assert.equal(f.turns.length, turnsBeforeObservation, 'Authentication observation must not execute or replay work');
      const previous = await f.detail(agent.id);
      const previousSession = f.turns.at(-1).sessionId;
      await f.send(agent.id, 'Controlled native ' + nativeMode + ' successor');
      const done = await f.settled(agent.id, previous.runs.map(run => run.id));
      assert.equal(done.agent.id, before.agent.id);
      assert.equal(done.agent.title, before.agent.title);
      assert.equal(done.agent.model, before.agent.model);
      assert.equal(done.agent.activeEngine, before.agent.activeEngine);
      assert.notEqual(f.turns.at(-1).sessionId, previousSession, 'Observed mode change must retire the previous native session');
      for (const message of beforeHistory) assert.deepEqual(done.messages.find(item => item.id === message.id), message);
      assert.match(JSON.stringify(done.messages), new RegExp('Controlled native ' + nativeMode + ' successor'));
    }
    assert.equal(validations, 2);
    assert.equal(f.providerProbes.length, 2);
  }, {
    modelValidator: async () => { validations++; return { valid: true, model: { id: 'fixture', label: 'Fixture', kind: 'alias', source: 'provider-probe' } }; },
    providerAuthStatus: () => ({ authenticated: true, billingMode: mode, source: 'cli_status' }),
  });
});

test('Bible25 selector-removal compatibility accepts only the exact unchanged native contract', async () => {
  const { createHash } = await import('node:crypto');
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const input = { runtimeSessionContractHash: 'provider-model-tools', speed: 'standard', billingMode: 'api',
    systemPromptHash: 'instructions', scopeKey: 'scope' };
  const old = digest({ runtimeSessionContractHash: input.runtimeSessionContractHash, speed: input.speed,
    expectedBillingMode: 'api', billingMode: 'api', systemPromptHash: input.systemPromptHash, scopeKey: input.scopeKey });
  assert.equal(providerRuntimeSessionContractHash(input, old), old);
  assert.notEqual(providerRuntimeSessionContractHash(input), old, 'New sessions must omit the obsolete selector');
  for (const change of [
    { billingMode: 'subscription' }, { billingMode: undefined }, { speed: 'fast' },
    { runtimeSessionContractHash: 'changed-provider-model-tools-or-permissions' },
    { systemPromptHash: 'changed-instructions' }, { scopeKey: 'other-scope' },
  ]) {
    assert.notEqual(providerRuntimeSessionContractHash({ ...input, ...change }, old), old);
  }
  const mismatchedSelection = digest({ runtimeSessionContractHash: input.runtimeSessionContractHash, speed: input.speed,
    expectedBillingMode: 'subscription', billingMode: 'api', systemPromptHash: input.systemPromptHash, scopeKey: input.scopeKey });
  assert.notEqual(providerRuntimeSessionContractHash(input, mismatchedSelection), mismatchedSelection);
  assert.equal(providerRuntimeSessionContractHash(input, 'unknown-old-hash'), providerRuntimeSessionContractHash(input));
});

for (const mode of ['api', 'subscription']) test('Bible25 removing the selector resumes the existing ' + mode + ' native generation without reseeding', { timeout: 30000 }, async t => {
  const { AgentStore } = await import('@ponderosa/agents');
  const { createHash } = await import('node:crypto');
  const { PONDEROSA_HISTORY_TOOL } = await import('@ponderosa/core');
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Selector removal continuity');
    const agent = await f.createAgent(chat, 'Retained native generation');
    const before = await f.detail(agent.id);
    const retained = store.resumeSessionState(agent.id);
    const packet = store.acceptedProviderSessionInput(agent.id);
    const contract = packet.sourceManifest.normalRuntimeContract;
    // Stored JSON canonicalizes key order; hash the original runtime definitions.
    const originalTools = [...providerDynamicTools(), PONDEROSA_HISTORY_TOOL];
    assert.deepEqual(contract.dynamicTools, originalTools);
    const tools = providerToolContractHash(originalTools, communicationV3SessionPrompt());
    assert.equal(contract.capabilityRestrictions?.restrictedCapabilityIds.length ?? 0, 0);
    const input = {
      runtimeSessionContractHash: providerSessionContractHash(contract.engineId, contract.workingCopyId, contract.model, contract.effort, tools),
      speed: contract.speed, billingMode: mode, systemPromptHash: packet.systemPromptHash,
      scopeKey: store.sqlite.prepare('SELECT scope_key FROM scheduler_runs WHERE id=? AND agent_id=?').get(packet.schedulerRunId, agent.id).scope_key,
    };
    assert.equal(providerRuntimeSessionContractHash(input), retained.toolContractHash, 'Fixture must reconstruct the exact complete current contract');
    const old = createHash('sha256').update(JSON.stringify({
      runtimeSessionContractHash: input.runtimeSessionContractHash, speed: input.speed,
      expectedBillingMode: mode, billingMode: mode, systemPromptHash: input.systemPromptHash, scopeKey: input.scopeKey,
    })).digest('hex');
    // Model the persisted pre-removal compatibility representation, preserving
    // its exact session, accepted Run, context and artifacts.
    store.appendEvent(agent.id, { type: 'session_snapshot', sessionId: retained.sessionId,
      executionId: packet.executionId, toolContractHash: old, artifactIds: retained.artifactIds });
    await f.reopen();
    await f.send(agent.id, 'Continue the retained native context');
    const after = await f.settled(agent.id, before.runs.map(run => run.id));
    const turn = f.turns.at(-1);
    assert.equal(turn.sessionId, retained.sessionId, 'Selector removal must resume the same native generation');
    assert.deepEqual(turn.history, [], 'A retained generation must receive no replacement seed');
    assert.equal(store.resumeSessionState(agent.id).toolContractHash, old);
    assert.equal(after.agent.id, before.agent.id);
    for (const message of before.messages) assert.deepEqual(after.messages.find(item => item.id === message.id), message);
  }, { storeFactory: dataDir => (store = new AgentStore(dataDir)),
    providerAuthStatus: () => ({ authenticated: true, billingMode: mode, source: 'cli_status' }) });
});

test('Bible25 both native harness probe launches preserve configured modes without putting credentials in argv or results', async () => {
  const { codexAvailabilityStatus, claudeAvailabilityStatus } = await import('../../packages/engines/dist/auth.js');
  for (const mode of ['api', 'subscription']) {
    for (const provider of ['codex', 'claude']) {
      const env = provider === 'claude' && mode === 'api' ? { ANTHROPIC_API_KEY: 'SYNTHETIC_NATIVE_KEY' } : {};
      const probe = provider === 'codex' ? codexAvailabilityStatus : claudeAvailabilityStatus;
      let calls = 0;
      const result = await probe(env, async (_bin, args, options) => {
        calls++;
        assert.doesNotMatch(JSON.stringify(args), /SYNTHETIC_NATIVE_KEY/);
        if (provider === 'claude' && mode === 'api') assert.equal(options.env.ANTHROPIC_API_KEY, 'SYNTHETIC_NATIVE_KEY');
        assert.equal(options.env.PONDEROSA_LAUNCHER_CONTROL_TOKEN, undefined);
        return { stderr: '', stdout: provider === 'claude'
          ? JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'PONDEROSA_RUNTIME_READY' })
          : JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'PONDEROSA_RUNTIME_READY' } }) + '\n' + JSON.stringify({ type: 'turn.completed' }) };
      }, async () => ({ authenticated: true, billingMode: mode, source: 'cli_status' }));
      assert.equal(calls, 1); assert.equal(result.available, true);
      assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_NATIVE_KEY|subscription-backed/);
    }
  }
});


import { StderrTail } from '../../packages/engines/dist/stderr-tail.js';
import { PROVIDER_STDERR_DETAIL_LIMIT } from '@ponderosa/core';
for (const size of [8193, 20000]) test(`formatted stderr ${size} survives actual server root-exit projection`, () => {
 const tail = new StderrTail();
 const cause = ' final cause api_key=SYNTHETIC_TAIL_SECRET';
 tail.append('x'.repeat(size - cause.length) + cause);
 const detail = projectProviderRootExitDetail({stderr:tail.text(),exitCode:7,signal:'SIGTERM',outputDraining:true});
 assert.equal(detail.exitCode,7); assert.equal(detail.signal,'SIGTERM'); assert.equal(detail.outputDraining,true);
 assert.match(detail.stderr,new RegExp(`^\\[stderr truncated: ${size - 8192} UTF-16 code units omitted; retained tail follows\\]\\n`));
 assert.match(detail.stderr,/final cause/); assert.doesNotMatch(detail.stderr,/SYNTHETIC_TAIL_SECRET/);
 assert.ok(tail.text().length <= PROVIDER_STDERR_DETAIL_LIMIT);
});
test('Unicode cut and cumulative omission survive actual server root-exit projection', () => {
 const tail = new StderrTail();
 tail.append('ab😀' + 'x'.repeat(8191));
 let detail = projectProviderRootExitDetail({stderr:tail.text(),exitCode:2,signal:null});
 assert.match(detail.stderr,/^\[stderr truncated: 4 UTF-16 code units omitted; retained tail follows\]\nx/u);
 assert.doesNotMatch(detail.stderr,/[\uD800-\uDFFF]/u);
 tail.append('last cause');
 detail = projectProviderRootExitDetail({stderr:tail.text(),exitCode:2,signal:null});
 assert.match(detail.stderr,/^\[stderr truncated: 13 UTF-16 code units omitted;/u);
 assert.ok(detail.stderr.endsWith('last cause')); assert.equal(detail.exitCode,2); assert.equal(detail.signal,null);
});
test('root-exit diagnostic bound still rejects invalid provider data', () => {
 assert.doesNotThrow(()=>projectProviderRootExitDetail({stderr:'x'.repeat(PROVIDER_STDERR_DETAIL_LIMIT)}));
 for(const stderr of ['x'.repeat(PROVIDER_STDERR_DETAIL_LIMIT+1),42,null,{}]) {
  assert.throws(()=>projectProviderRootExitDetail({stderr,exitCode:7}));
 }
 assert.throws(()=>projectProviderRootExitDetail({stderr:'valid',exitCode:1.5}));
});

test('native availability holds unresolved auth cleanup and cancellation before any model request', async () => {
  const { codexAvailabilityStatus, claudeAvailabilityStatus } = await import('../../packages/engines/dist/auth.js');
  for (const probe of [codexAvailabilityStatus, claudeAvailabilityStatus]) {
    let calls = 0;
    const run = async () => { calls++; throw Error('No provider request should be started'); };
    const held = await probe({}, run, async () => ({ authenticated: true, diagnosticFailure: 'cleanup_failed' }));
    assert.equal(held.available, false); assert.equal(held.failureCategory, 'unavailable');
    assert.match(held.detail, /cleanup.*unconfirmed/);
    const controller = new AbortController();
    await assert.rejects(() => probe({}, run, async () => {
      controller.abort(); return { authenticated: true };
    }, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(calls, 0);
  }
});

test('direct Codex availability passes cancellation and exact spawned-process ownership to native auth', async () => {
  const { codexAvailabilityStatus } = await import('../../packages/engines/dist/auth.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'ponderosa-native-auth-cancel-'));
  const bin = path.join(dir, 'codex');
  const controller = new AbortController();
  let spawned = 0, modelRequests = 0;
  try {
    await writeFile(bin, '#!' + process.execPath + '\nsetInterval(() => {}, 1000);\n');
    await chmod(bin, 0o700);
    await assert.rejects(() => codexAvailabilityStatus({ PONDEROSA_CODEX_BIN: bin },
      async () => { modelRequests++; throw Error('Unexpected model request'); }, undefined, {
        signal: controller.signal,
        onRuntimeSpawned: () => { spawned++; controller.abort(); },
      }), { name: 'AbortError' });
    assert.equal(spawned, 1); assert.equal(modelRequests, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('runtime question guidance permits the native bridge without duplicating questions or granting permissions',async()=>{
  const { communicationV3SessionPrompt }=await import('../../apps/server/dist/runtime-selection.js');
  const prompt=communicationV3SessionPrompt().join('\n');
  assert.match(prompt,/Supported provider-native AskUserQuestion\/request_user_input callbacks also reach the human/);
  assert.match(prompt,/(?:do not ask the same question twice|never ask twice)/i);
  assert.match(prompt,/Questions (?:never grant|grant no) permissions/i);
  assert.doesNotMatch(prompt,/only user-question path|never call a provider-native AskUserQuestion/);
});


test('current-run known values are redacted while provider cause remains available after restart', {timeout:30000}, async t => {
  const configured = 'SYNTHETIC_CONFIGURED_VALUE_8F231';
  const marker = 'UNRELATED_TRANSPORT_CAUSE_8F231';
  process.env.ANTHROPIC_API_KEY = configured;
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  let capability;
  await withFixture(t, async f => {
    const chat=await f.createChat('Controlled known values'),agent=await f.createIdleAgent(chat,'Controlled provider');
    f.plans.set(agent.id,[{run:s=>s.events.push({type:'error',code:'provider_error',message:marker+' '+capability+' '+configured})}]);
    await f.send(agent.id,'Run controlled failure');
    await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))?d:false},'failed Run');
    assert.ok(capability);
    const check = async () => {
      const detail=await f.detail(agent.id);
      const failure=detail.activity.find(item=>item.event.type==='error');
      assert.ok(failure.event.message.includes(marker));
      for(const value of [capability,configured]) assert.ok(!JSON.stringify(detail).includes(value));
      const activity=f.ok(await f.api('GET',`/api/agents/${agent.id}/history/activity`));
      assert.ok(JSON.stringify(activity).includes(marker));
      for(const value of [capability,configured]) assert.ok(!JSON.stringify(activity).includes(value));
    };
    await check();await f.reopen();await check();
  }, {onProviderOpen: options => { capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN; }});
});

test('known value filter handles overlap, short values, and keeps benign cause',()=>{
  const value=redactKnownProviderValues('network failed token-SYNTHETIC123 and SYNTHETIC', ['SYNTHETIC','SYNTHETIC123','']);
  assert.ok(value.includes('network failed'));assert.ok(!value.includes('SYNTHETIC'));
  assert.ok(!redactKnownProviderValues('error x middle y', ['x','y']).includes('x'));
  assert.equal(redactKnownProviderValues('unchanged cause', ['not-present']), 'unchanged cause');
  assert.equal(redactKnownProviderValues('Reply: SYNTHETIC12', ['SYNTHETIC123'],true),'Reply: ');
  assert.equal(redactKnownProviderValues('Reply: ABCDE', ['ABCDE','DEFG'],true),'Reply: [REDACTED]');
  const markerCollision=redactKnownProviderValues('bad X', ['X','[REDACTED]']);
  assert.ok(!markerCollision.includes('X') && !markerCollision.includes('[REDACTED]'));
});

test('provider open exception redacts current-run capability before activity and run storage', {timeout:30000}, async t => {
  let capability;
  const marker='SYNTHETIC_OPEN_FAILURE_2B87';
  await withFixture(t, async f => {
    const chat=await f.createChat('Controlled open failure'),agent=await f.createIdleAgent(chat,'Open failure');
    await f.send(agent.id,'Open controlled provider');
    await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))?d:false},'failed open');
    assert.ok(capability);
    const detail=await f.detail(agent.id);
    assert.ok(JSON.stringify(detail).includes(marker));
    assert.ok(!JSON.stringify(detail).includes(capability));
  }, {onProviderOpen: options => { capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN; },
      nativeAdapterForOpen: options => ({openSession:async()=>{throw Error(marker+' '+options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN);}})});
});

test('provider root exit redacts current-run capability from terminal observation', {timeout:30000}, async t => {
  let capability;
  const marker='SYNTHETIC_ROOT_FAILURE_9B32';
  await withFixture(t, async f => {
    const chat=await f.createChat('Controlled root failure'),agent=await f.createIdleAgent(chat,'Root failure');
    f.plans.set(agent.id,[{output:false,run:s=>s.exitWithDetail({stderr:marker+' '+capability,terminalEvent:{type:'error',message:marker+' '+capability}})}]);
    await f.send(agent.id,'Exit controlled provider');
    await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))?d:false},'root-exit failure');
    assert.ok(capability);
    const detail=await f.detail(agent.id);
    assert.ok(JSON.stringify(detail).includes(marker));
    assert.ok(!JSON.stringify(detail).includes(capability));
  }, {onProviderOpen: options => { capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN; }});
});

test('provider stderr-only root exit redacts current-run capability and preserves its cause', {timeout:30000}, async t => {
  let capability,store;
  const {AgentStore}=await import('@ponderosa/agents');
  const marker='SYNTHETIC_ROOT_STDERR_842C';
  await withFixture(t, async f => {
    const chat=await f.createChat('Controlled stderr failure'),agent=await f.createIdleAgent(chat,'Stderr failure');
    f.plans.set(agent.id,[{output:false,run:s=>s.exitWithDetail({stderr:marker+' '+capability})}]);
    await f.send(agent.id,'Exit controlled provider');
    await until(async()=>{const d=await f.detail(agent.id);return d.runs.length&&d.runs.every(r=>!['running','preparing'].includes(r.status))?d:false},'stderr root-exit failure');
    assert.ok(capability);
    const check=async()=>{
      const detail=await f.detail(agent.id);
      assert.ok(!JSON.stringify(detail).includes(capability));
      const row=store.sqlite.prepare('SELECT provider_failure_json FROM scheduler_runs WHERE agent_id=? AND provider_failure_json IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(agent.id);
      assert.ok(row?.provider_failure_json);
      const failure=JSON.parse(row.provider_failure_json);
      assert.ok(failure.stderr.includes(marker));assert.ok(!failure.stderr.includes(capability));
      const work=f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work?agentId=${agent.id}`));
      assert.ok(JSON.stringify(work).includes(marker),'Operator work view retains observed stderr');
      assert.ok(!JSON.stringify(work).includes(capability));
    };
    await check();await f.reopen();await check();
  }, {storeFactory: dataDir => (store=new AgentStore(dataDir)), onProviderOpen: options => { capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN; }});
});

test('provider secondary iterator cleanup log redacts current-run capability and preserves its cause', {timeout:30000}, async t => {
  let capability;const logs=[],marker='SYNTHETIC_CLEANUP_FAILURE_C31F';
  await withFixture(t, async f => {
    const original=f.app.log.error;
    f.app.log.error=(fields,message)=>{logs.push({fields,message});};
    try {
      const chat=await f.createChat('Controlled cleanup failure'),agent=await f.createIdleAgent(chat,'Cleanup failure');
      await f.send(agent.id,'Run controlled provider');
      await until(()=>logs.find(item=>item.message==='provider event stream cleanup failed after primary provider failure'),'secondary cleanup log');
      const log=logs.find(item=>item.message==='provider event stream cleanup failed after primary provider failure');
      assert.ok(capability);assert.ok(JSON.stringify(log).includes(marker));
      assert.ok(!JSON.stringify(log).includes(capability));
    } finally {f.app.log.error=original;}
  }, {onProviderOpen: options => {capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN;},
      onProviderSession: session => {session.events={ [Symbol.asyncIterator]() {return {
        async next(){throw Error('synthetic primary provider failure');},
        async return(){throw Error(marker+' '+capability);},
      };}};}});
});


test('admitted Run authentication fence ignores diagnostic expiry but retains observed changes',async()=>{
 const cache=new EngineAuthStatusCache(),signedIn={authenticated:true,billingMode:'subscription'};
 await cache.get('codex',async()=>signedIn);
 const current=cache.captureAuthentication('codex');assert.equal(current(),true);
 const expire=()=>{cache.entries.get('codex').expiresAt=Date.now()-1;};
 expire();assert.equal(cache.snapshot('codex').state,'unknown');assert.equal(current(),true);
 let release;const refresh=cache.get('codex',()=>new Promise(resolve=>{release=resolve;}));
 await Promise.resolve();assert.equal(cache.snapshot('codex').state,'unknown');assert.equal(current(),true);
 release(signedIn);await refresh;assert.equal(current(),true,'same successful observation keeps the Run');
 expire();await cache.get('codex',async()=>({authenticated:false,status:'unknown',reason:'probe_pending'}));
 assert.equal(current(),true,'unknown diagnostics are not evidence of sign-out');
 expire();await assert.rejects(cache.get('codex',async()=>{throw Error('controlled probe failure')}));assert.equal(current(),true);
 expire();await cache.get('codex',async()=>({authenticated:false}));assert.equal(current(),false,'observed sign-out fences the Run');
 expire();await cache.get('codex',async()=>signedIn);assert.equal(current(),false,'changing back never revives an old fence');
 const billing=cache.captureAuthentication('codex');expire();await cache.get('codex',async()=>({...signedIn,billingMode:'api'}));
 assert.equal(billing(),false,'observed billing mode changes remain fenced');
 const invalidated=cache.captureAuthentication('codex');cache.invalidate('codex');assert.equal(invalidated(),false);
 await cache.get('codex',async()=>signedIn);const pendingInvalidated=cache.captureAuthentication('codex');expire();
 const pending=cache.get('codex',()=>new Promise(resolve=>{release=resolve;}));await Promise.resolve();
 cache.invalidate('codex');assert.equal(pendingInvalidated(),false,'explicit invalidation fences authority while diagnostic cleanup remains owned');
 assert.equal(cache.get('codex',async()=>{throw Error('must retain existing pending slot')}),pending);
 release(signedIn);await pending;assert.equal(pendingInvalidated(),false,'the same refreshed credentials cannot revive invalidated work');
});

test('Codex Recheck returns fresh evidence while retaining only unexpired sign-in proof', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const cache = new EngineAuthStatusCache();
  const signedIn = { authenticated: true, billingMode: 'subscription' };
  const inconclusive = { authenticated: false, status: 'unknown', reason: 'timeout' };
  await cache.get('codex', async () => signedIn);
  const original = cache.snapshot('codex').observedAt;
  const captured = cache.captureAuthentication('codex');
  const probe = Promise.withResolvers();
  const recheck = cache.recheck('codex', () => probe.promise);
  assert.equal(cache.snapshot('codex').observedAt, original);
  assert.equal(captured(), true);
  assert.equal(cache.recheck('codex', () => assert.fail('Recheck must share active probe')), recheck);
  probe.resolve(inconclusive);
  assert.equal((await recheck).status, 'unknown');
  assert.equal(cache.snapshot('codex').observedAt, original);
  assert.equal(cache.snapshot('codex').authenticated, true);
  t.mock.timers.tick(30_001);
  const expired = Promise.withResolvers();
  const next = cache.recheck('codex', () => expired.promise);
  assert.equal(cache.snapshot('codex').state, 'unknown');
  assert.equal(cache.snapshot('codex').reason, 'probe_pending');
  expired.resolve({ authenticated: false });
  await next;
  assert.equal(cache.snapshot('codex').authenticated, false);
  assert.equal(captured(), false);
  await cache.recheck('codex', async () => signedIn);
  const freshCapture = cache.captureAuthentication('codex');
  await cache.recheck('codex', async () => ({ authenticated: false }));
  assert.equal(cache.snapshot('codex').authenticated, false);
  assert.equal(freshCapture(), false);
});

test('provider resource admission distinguishes expired measurements from confirmed pressure',async()=>{
 const {ResourceAdmission}=await import('../../apps/server/dist/resource-admission.js');
 let now=Date.parse('2026-01-01T00:00:00Z'),memoryFullPercent=0;
 const admission=new ResourceAdmission({},async()=>({
  source:'linux_host',availableBytes:8*1024**3,memoryFullPercent,ioFullPercent:0,
 }),()=>now,'linux');
 assert.equal((await admission.observe()).state,'ready');
 assert.equal(admission.capacity(),24);
 now+=10_001;
 assert.equal(admission.snapshot().reason,'measurement_stale');
 assert.equal(admission.capacity(),Infinity);
 assert.equal((await admission.observe()).state,'ready');
 assert.equal(admission.capacity(),24);
 now+=2000;memoryFullPercent=6;
 assert.equal((await admission.observe()).reason,'host_resource_pressure');
 assert.equal(admission.capacity(),0);
 now+=2000;memoryFullPercent=0;
 assert.equal((await admission.observe()).state,'held');
 now+=2000;
 assert.equal((await admission.observe()).state,'ready');
 assert.equal(admission.capacity(),24);
});

test('provider auth readiness shares the native check across the 250 ms diagnostic boundary', async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date']});
 for(const elapsed of [249,251]){
  let release,reads=0;
  const cache=new EngineAuthStatusCache();
  const load=()=>{reads++;return new Promise(resolve=>{release=resolve;});};
  const first=cache.read('codex',load);
  await Promise.resolve();
  t.mock.timers.tick(elapsed);
  if(elapsed===249){
   release({authenticated:true});
   assert.equal((await first).authenticated,true);
  }else{
   assert.equal((await first).reason,'probe_pending');
   assert.equal(cache.snapshot('codex').state,'unknown');
   const pending=cache.get('codex',load);
   release({authenticated:true});
   assert.equal((await pending).authenticated,true);
  }
  assert.equal(reads,1);
  assert.equal(cache.snapshot('codex').authenticated,true);
 }
});

test('provider enable retains historical sign-in and fences a pending pre-enable probe', async ()=>{
 let release;
 const cache=new EngineAuthStatusCache();
 await cache.get('codex',async()=>({authenticated:true}));
 const pending=cache.refresh('codex',()=>new Promise(resolve=>{release=resolve;}));
 await Promise.resolve();
 cache.resetObservation('codex');
 assert.equal(cache.snapshot('codex').state,'unknown');
 assert.equal(cache.snapshot('codex').lastKnown.authenticated,true);
 const held=cache.get('codex',()=>assert.fail('owned diagnostic was replaced'));
 release({authenticated:true});
 await pending;
 assert.equal((await held).status,'unknown');
 assert.equal(cache.snapshot('codex').state,'unknown');
 assert.equal((await cache.get('codex',async()=>({authenticated:false}))).authenticated,false);
 assert.equal(cache.snapshot('codex').authenticated,false);
});

for (const path of ['/api/engines/codex', '/api/workspace/preferences']) {
  test(`Recheck followed by disable and re-enable via ${path} holds the activation until fresh sign-in`, { timeout: 30_000 }, async t => {
    const old = Promise.withResolvers();
    const fresh = Promise.withResolvers();
    let rechecking = false;
    const originalRecheck = EngineAuthStatusCache.prototype.recheck;
    t.mock.method(EngineAuthStatusCache.prototype, 'recheck', function (id, load) {
      if (id === 'codex') rechecking = true;
      return originalRecheck.call(this, id, load);
    });
    const healthy = { authenticated: true, billingMode: 'subscription', source: 'cli_status' };
    let store, held = false, starts = 0;
    const pending = [old, fresh];
    await withFixture(t, async f => {
      const agent = await f.createIdleAgent(await f.createChat('Provider toggle race'), 'Worker');
      const status = async () => f.ok(await f.api('GET', '/api/engines')).find(engine => engine.id === 'codex');
      const toggle = async enabled => {
        const body = path === '/api/engines/codex' ? { enabled } : { providerAvailability: enabled === undefined ? {} : { codex: enabled } };
        f.ok(await f.api('PATCH', path, body));
        return status();
      };
      const queued = () => store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND state='pending'").get(agent.id);
      const queueDelivery = async () => {
        await f.send(agent.id, 'One queued delivery.');
        return until(queued, 'queued activation');
      };
      const recheckProvider = () => f.api('POST', '/api/engines/codex/recheck');
      let activation, enabling, recheck;
      try {
        if (path === '/api/engines/codex') {
          await toggle(false);
          activation = await queueDelivery();
          held = true;
          enabling = toggle(true);
          await until(() => starts === 1, 'pre-disable auth probe');
          recheck = recheckProvider();
        } else {
          held = true;
          recheck = recheckProvider();
          await until(() => starts === 1, 'pre-disable auth probe');
        }
        await until(() => rechecking, 'Recheck joined existing auth');
        assert.equal((await toggle(false)).admissionBlocker.reason, 'disabled');
        activation ??= await queueDelivery();
        // An omitted entry is effectively enabled in the full preference map.
        const enable = path === '/api/engines/codex' ? true : undefined;
        assert.equal((await toggle(enable)).admissionBlocker.reason, 'probe_pending');
        assert.equal(starts, 1, 'old diagnostic retains ownership while pending');
        old.resolve(healthy);
        await enabling;
        f.ok(await recheck);
        assert.deepEqual(f.providerProbes, [], 'Recheck cannot use the fenced auth result');
        await until(() => starts === 2, 'fresh auth probe');
        const notify = t.mock.method(CoordinationV3Scheduler.prototype, 'notify');
        f.ok(await f.api('PATCH', '/api/workspace/preferences', { providerAvailability: { codex: true } }));
        f.ok(await f.api('PATCH', '/api/workspace/preferences', { sidebarCollapsed: true }));
        assert.equal(notify.mock.callCount(), 0, 'ordinary preferences do not wake the scheduler');
        assert.deepEqual(f.providerProbes, [], 'ordinary preferences do not run availability diagnostics');
        assert.equal(queued()?.id, activation.id);
        assert.equal(f.turns.length, 0);
        fresh.resolve(healthy);
        await f.settled(agent.id);
        assert.deepEqual(store.sqlite.prepare("SELECT status FROM scheduler_runs WHERE agent_id=?").all(agent.id)
          .map(row => row.status), ['completed']);
        assert.equal(f.turns.length, 1);
      } finally {
        held = false;
        old.resolve(healthy);
        fresh.resolve(healthy);
      }
    }, {
      storeFactory: directory => (store = new AgentStore(directory)),
      providerAuthStatus: () => held && starts < pending.length ? pending[starts++].promise : healthy,
    });
  });
}

test('UI035: provider status changes wake once per settled probe and never grant admission from an unknown snapshot', async () => {
  const changed = [];
  const auth = new EngineAuthStatusCache(id => changed.push(id));
  let release, probes = 0;
  const load = () => { probes++; return new Promise(resolve => { release = resolve; }); };
  const reading = auth.read('codex', load);
  assert.deepEqual((await reading).status, 'unknown', 'A slow refresh reads as pending, not authenticated');
  assert.equal(auth.snapshot('codex').state, 'unknown', 'Admission snapshot stays unknown while the probe runs');
  assert.deepEqual(changed, [], 'No wake before the probe settles');
  release({ authenticated: true, source: 'cli_status' });
  await auth.get('codex', load);
  assert.deepEqual(changed, ['codex'], 'Settled probe wakes exactly once');
  assert.equal(auth.snapshot('codex').state, 'known');
  for (let index = 0; index < 5; index++) await auth.get('codex', load);
  assert.equal(probes, 1, 'Woken scheduler passes reuse the fresh result instead of probing again');
  assert.deepEqual(changed, ['codex'], 'Cached reads cannot re-trigger the wake (no scheduler loop)');
});

test('Codex proactive refresh shares one probe and distinguishes active from retained receipts',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')});
 const app=Fastify({logger:false}),auth=new EngineAuthStatusCache();
 const registration=defaultEngineRegistrations().find(r=>r.adapter.id==='codex');
 const receipts=new Set(), activeCodexDiagnosticIds=new Set();
 let enabled=true,deny=false,reads=0,complete;
 registration.isInstalled=()=>true;
 registration.authStatus=async options=>{
  reads++;
  if(!options?.proactiveAuthRefresh)return {authenticated:true};
  receipts.add('current-probe');
  activeCodexDiagnosticIds.add('current-probe');
  return new Promise(resolve=>{complete=value=>{receipts.delete('current-probe');activeCodexDiagnosticIds.clear();resolve(value)}});
 };
 const plane=createEngineControlPlane({engines:new Map([['codex',registration]]),store:{listAgents:()=>[]},workspace:{getPreferences:()=>({})},
  engineAuthStatuses:auth,engineAvailability:{get(){},denial(){return deny?{detail:'Credentials expired',failureCategory:'authentication'}:undefined}},providerUsage:{},
  providerEnabled:()=>enabled,applyOperatorModelOptions(){},publishWorkspaceSince(){},appendWorkspace(){},activeRuns:new Map(),app,
  deletingProjectIds:new Set(),isClosed:()=>false,
  activeCodexDiagnosticIds, providerProcessAuthority:{count({purpose}, excluded){
    return purpose.includes('authentication') ? [...receipts].filter(id => !excluded?.has(id)).length : 0;
  }}});
 try{
  assert.equal((await plane.runtimeStatus('codex',registration)).intakeReady,true);
  const original=auth.snapshot('codex').observedAt;
  t.mock.timers.tick(25_000);
  const fresh=await Promise.all([plane.runtimeStatus('codex',registration),plane.runtimeStatus('codex',registration)]);
  assert.ok(fresh.every(status=>status.intakeReady));assert.equal(reads,2);
  assert.equal(auth.snapshot('codex').observedAt,original);
  assert.equal(plane.runtimeAdmissionBlocker('codex',registration),undefined);
  receipts.add('retained-cleanup');
  assert.equal(plane.runtimeAdmissionBlocker('codex',registration).kind,'provider_unavailable');
  receipts.delete('retained-cleanup');
  deny=true;
  const refusal = await plane.runtimeStatus('codex', registration);
  assert.equal(refusal.intakeReady, false);
  assert.equal(refusal.admissionBlocker.reason, 'provider_refusal');
  deny=false;
  enabled=false;assert.equal(plane.runtimeAdmissionBlocker('codex',registration).kind,'provider_disabled');enabled=true;
  t.mock.timers.tick(5000);
  receipts.add('retained-cleanup');
  assert.equal(plane.runtimeAdmissionBlocker('codex',registration).reason,'diagnostic_cleanup');
  receipts.delete('retained-cleanup');
  assert.equal(plane.runtimeAdmissionBlocker('codex',registration).kind,'authentication_unknown');
  const pending=plane.runtimeStatus('codex',registration);
  complete({authenticated:false});
  assert.equal((await pending).intakeReady,false);
  assert.equal(plane.runtimeAdmissionBlocker('codex',registration).kind,'authentication_required');
  assert.equal(reads,2);
 }finally{await app.close()}
});

for (const diagnosticFailure of [undefined, 'cleanup_failed']) {
 test(`retained diagnostic exit automatically wakes queued Codex work (${diagnosticFailure ?? 'clean sign-in'})`, {timeout:20000,skip:process.platform!=='linux'}, async t=>{
 let store;
 let authChecks = 0;
 const root=await mkdtemp(path.join(tmpdir(),'diagnostic-scope-retry-'));
 const previousPath=process.env.PATH;
 const unit='ponderosa-agent-'+crypto.randomUUID()+'.scope';
 const authorityId=crypto.randomUUID();
 const marker=path.join(root,'lookups');
 const evidence=[];
 const warn=console.warn;
 process.env.PATH=root+':'+previousPath;
 console.warn=line=>{
  if(typeof line==='string'&&line.startsWith('{"event":"provider scope observation"'))evidence.push(JSON.parse(line));
  else warn(line);
 };
 t.after(async()=>{
  process.env.PATH=previousPath;
  console.warn=warn;
  await rm(root,{recursive:true,force:true});
 });
 await writeFile(path.join(root,'systemctl'),`#!/bin/sh
[ "$3" = "${unit}" ] || exec /usr/bin/systemctl "$@"
if [ -s "${marker}" ]; then
  printf 'LoadState=not-found\\nActiveState=inactive\\nSubState=dead\\nControlGroup=\\n'
else
  printf 'LoadState=not-found\\nActiveState=inactive\\nSubState=dead\\n'
fi
echo lookup >> "${marker}"
`,{mode:0o700});
 await withFixture(t,async f=>{
   const agent=await f.createIdleAgent(await f.createChat('Diagnostic recovery'), 'Disposable diagnostic canary');
   assert.equal((await f.api('GET','/api/ready')).status,diagnosticFailure ? 503 : 200);
   const initialAuthChecks = authChecks;
   const children=[];
   try {
     for(const kind of ['authentication','availability']){
       const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
       const exited=once(child,'exit');
       children.push({child,exited});
       await once(child,'spawn');
       const birth=processBirthMarker(child.pid);
       assert.match(birth,/^linux:/);
       const scope=kind==='authentication' ? JSON.stringify({unit,authorityId}) : null;
       store.sqlite.prepare('INSERT INTO provider_process_authority (id,worker_id,purpose,pid,pgid,birth_marker,scope_json,created_at) VALUES (?,?,?,?,?,?,?,?)')
         .run(crypto.randomUUID(),'fixture',`codex ${kind} diagnostic`,child.pid,child.pid,birth,scope,new Date().toISOString());
     }
     await f.send(agent.id,'Queued while diagnostic cleanup is pending');
     assert.equal((await f.api('GET','/api/ready')).status,503);
     assert.equal(f.turns.length,0);
     const queued=store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND state='pending'").get(agent.id);
     assert.ok(queued,'The original delivery must already be queued');
     assert.ok(!(await readdir(root)).includes('lookups'),'A live launcher must prevent an exit observation');
     for(const {child,exited} of children){child.kill();await exited;}
     const settled=await f.settled(agent.id);
     assert.equal(settled.runs.filter(run=>run.status==='completed').length,1);
     assert.equal(f.turns.length,1);
     assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,1);
     assert.equal(await readFile(marker,'utf8'),'lookup\nlookup\n');
     assert.deepEqual(evidence.map(entry=>entry.lookups.map(lookup=>lookup.controlGroup)),[['missing','empty']]);
     assert.equal(evidence[0].confirmed,true);
     assert.equal((await f.api('GET','/api/ready')).status,200);
     assert.equal(store.sqlite.prepare("SELECT count(*) AS n FROM provider_process_authority WHERE purpose LIKE 'codex % diagnostic'").get().n,0);
     assert.equal(authChecks, initialAuthChecks, 'Cleanup should reuse a valid sign-in result');
   } finally {
     for(const {child,exited} of children){child.kill();await exited;}
   }
 },{
   storeFactory:dataDir=>store=new AgentStore(dataDir),
   providerAuthStatus: async () => {
     authChecks++;
     return { authenticated: true, billingMode: 'subscription', diagnosticFailure };
   },
 });
});
}

test('Pine systemd fixture observes quick sign-in and tears down a timed-out descendant', {
 timeout:20000,skip:process.platform!=='linux'||process.env.PONDEROSA_TEST_SYSTEMD!=='1',
},async t=>{
 const {execFileSync}=await import('node:child_process');
 const {randomUUID}=await import('node:crypto');
 const {lstat}=await import('node:fs/promises');
 const uid=process.getuid();
 const runtimeDir=process.env.PONDEROSA_TEST_SYSTEMD_RUNTIME_DIR;
 assert.equal(runtimeDir,`/run/user/${uid}`,
   'Set PONDEROSA_TEST_SYSTEMD_RUNTIME_DIR to this user’s /run/user/<uid> directory');
 const socket=path.join(runtimeDir,'bus');
 const [directory,bus]=await Promise.all([lstat(runtimeDir),lstat(socket)]);
 assert.ok(directory.isDirectory()&&directory.uid===uid&&bus.isSocket()&&bus.uid===uid,
   'The systemd fixture requires this user’s real session bus');
 const fixtureId='ponderosatest'+randomUUID().replaceAll('-','');
 const slice=fixtureId+'.slice';
 const configuration={
   XDG_RUNTIME_DIR:runtimeDir,
   DBUS_SESSION_BUS_ADDRESS:'unix:path='+socket,
   PONDEROSA_AGENT_SCOPE_MODE:'systemd',
   PONDEROSA_AGENT_PARENT_UNIT:fixtureId+'.service',
   PONDEROSA_AGENT_WORKLOAD_SLICE:slice,
   PONDEROSA_AGENT_MEMORY_MAX_MIB:'8192',
 };
 const previous=Object.fromEntries(Object.keys(configuration).map(key=>[key,process.env[key]]));
 const systemctl=(...args)=>execFileSync('systemctl',['--user',...args],{
   env:{...process.env,...configuration},encoding:'utf8',timeout:3000,
 }).trim();
 assert.ok(systemctl('show','--property=Version','--value'),'The user systemd manager must respond');
 t.after(()=>{
   try {
     const active=systemctl('show',slice,'--property=ActiveState','--value');
     if(active!=='inactive'){
       const tasks=systemctl('show',slice,'--property=TasksCurrent','--value');
       systemctl('stop',slice);
       assert.equal(tasks,'0','All owned processes must exit before stopping the disposable slice');
     }
     assert.equal(systemctl('show',slice,'--property=ActiveState','--value'),'inactive');
     t.diagnostic(`Disposable systemd slice ${slice} is inactive after owned scope cleanup`);
   } finally {
     for(const [key,value] of Object.entries(previous)){
       if(value===undefined) delete process.env[key];
       else process.env[key]=value;
     }
   }
 });
 // Containment reads process.env. Scope configuration belongs to this case alone.
 Object.assign(process.env,configuration);
 const {codexAuthStatus}=await import('../../packages/engines/dist/auth.js');
 const {observeRetainedDiagnosticExit,runtimeProcessHandle}=await import('../../packages/engines/dist/process-termination.js');
 const {spawnContainedCli}=await import('../../packages/engines/dist/contained-spawn.js');
 const root=await mkdtemp(path.join(tmpdir(),'ponderosa-sign-in-scope-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const bin=path.join(root,'fake-codex');
 let handle,liveAtTimeout;
 const options={onRuntimeSpawned:spawned=>{handle=spawned;},onRuntimeTeardown:()=>{liveAtTimeout=handle.isAlive();}};
 await writeFile(bin,'#!'+process.execPath+'\nconsole.log("Logged in using ChatGPT");\n',{mode:0o700});
 const env={...process.env,PONDEROSA_CODEX_BIN:bin};
 const signedIn=await codexAuthStatus(env,options);
 assert.equal(signedIn.authenticated,true);
 assert.equal(signedIn.diagnosticFailure,undefined);
 assert.ok(handle.processIdentity.scope,'Test requires real systemd containment');
 assert.equal(await observeRetainedDiagnosticExit(handle.processIdentity),true);

 const {child:launcher}=spawnContainedCli({
   bin: process.execPath,
   args: ['-e', 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], {detached:true,stdio:"ignore"}).unref()'],
   cwd: root, env, stdin: 'ignore',
 });
 const retained=runtimeProcessHandle(launcher,{label:'disposable descendant',termGraceMs:100});
 assert.ok(retained.processIdentity?.scope);
 try {
   const [code]=await once(launcher,'exit');
   assert.equal(code,0);
   assert.equal(await observeRetainedDiagnosticExit(retained.processIdentity),false,
     'The worker must detect the remaining setsid descendant after launcher and process group exit');
 } finally { await retained.close(); }
 assert.equal(await observeRetainedDiagnosticExit(retained.processIdentity),true);

 const marker=path.join(root,'descendant');
 await writeFile(bin,'#!'+process.execPath+'\n'+
   'const {spawn}=require("node:child_process");const {writeFileSync}=require("node:fs");\n'+
   'const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"});\n'+
   'writeFileSync('+JSON.stringify(marker)+',String(child.pid));console.log("Logged in using ChatGPT");setInterval(()=>{},1000);\n',{mode:0o700});
 const timedOut=await codexAuthStatus(env,options);
 assert.equal(timedOut.reason,'timeout');
 assert.equal(liveAtTimeout,true);
 assert.ok(Number(await readFile(marker,'utf8'))>1);
 assert.equal(await observeRetainedDiagnosticExit(handle.processIdentity),true);
});

test('Claude Assistant interpretation uses an isolated tool-free invocation and rejects tool events', {
  skip:process.platform === 'win32' || /\s/u.test(process.execPath),
}, async t => {
  const {ClaudeAdapter} = await import('@ponderosa/engines');
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-intake-provider-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const bin = path.join(root, 'fake-claude');
  await writeFile(bin, '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    const args = process.argv.slice(2), arg = name => args[args.indexOf(name)+1];
    if (!['--safe-mode','--strict-mcp-config','--no-session-persistence'].every(flag=>args.includes(flag)) ||
        arg('--tools') !== '' || arg('--setting-sources') !== '' || arg('--max-turns') !== '1' ||
        arg('--model') !== 'sonnet' || arg('--effort') !== 'medium' || fs.readdirSync(process.cwd()).length ||
        args.some(value => value === 'synthetic assignment' || value === 'simulated tool attempt')) process.exit(2);
    const prompt = fs.readFileSync(0, 'utf8');
    if (!['synthetic assignment','simulated tool attempt'].includes(prompt)) process.exit(3);
    console.log(JSON.stringify({type:'system',subtype:'init',model:'claude-sonnet-fixture'}));
    const content = prompt === 'simulated tool attempt'
      ? [{type:'tool_use',name:'Bash',id:'fake',input:{command:'inert marker'}}]
      : [{type:'text',text:'{"kind":"assignment"}'}];
    console.log(JSON.stringify({type:'assistant',message:{model:'claude-sonnet-fixture',content}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false}));
  `);
  await chmod(bin,0o700);
  const handles = [];
  const adapter = new ClaudeAdapter({bin,killGraceMs:100});
  const input = {agentId:'synthetic',prompt:'synthetic assignment',systemPrompt:'Classify isolated fixture',
    model:'sonnet',effort:'medium',signal:AbortSignal.timeout(5000),assertCurrent(){},
    onRuntimeSpawned:handle=>handles.push(handle)};
  assert.equal(await adapter.interpretAssistantIntake(input),'{"kind":"assignment"}');
  await assert.rejects(adapter.interpretAssistantIntake({...input,prompt:'simulated tool attempt'}), /without tools/);
  assert.equal(handles.length,2);
  assert(handles.every(handle => !handle.isAlive()));

  const {ProviderStartAuthority} = await import('../../apps/server/dist/provider-start-authority.js');
  const {ProviderProcessAuthority} = await import('../../apps/server/dist/provider-process-authority.js');
  const {requireProviderStartsDrained} = await import('@ponderosa/agents');
  const store = new AgentStore(path.join(root,'state'));
  t.after(() => store.close());
  const project = store.createProject({label:'Intake start fixture', hostPath:root, defaultEngine:'claude'});
  const chat = store.createConversation(project.id,{title:'Intake start'});
  const agent = store.createAgent(project.id,{title:'Fixture Assistant',engine:'claude',conversationId:chat.id});
  const worker = 'intake-fixture-worker';
  const processes = new ProviderProcessAuthority(store.sqlite,worker);
  const authority = new ProviderStartAuthority(store.sqlite,worker,processes);
  const wrapped = authority.wrap(adapter);
  const scoped = {...input,agentId:agent.id};
  await assert.rejects(wrapped.interpretAssistantIntake({...scoped,
    assertCurrent(){throw Error('Intake source revoked');},
  }), /source revoked/);
  await assert.rejects(wrapped.interpretAssistantIntake({...scoped,signal:AbortSignal.abort(Error('Intake expired'))}), /expired/);
  const missing = authority.wrap(new ClaudeAdapter({bin:path.join(root,'missing-claude')}));
  await assert.rejects(missing.interpretAssistantIntake(scoped), {code:'ENOENT'});
  const claimCount = () => store.sqlite.prepare("SELECT count(*) n FROM host_lifecycle_commits WHERE kind='provider-start-admission'").get().n;
  assert.equal(claimCount(),0);
  assert.doesNotThrow(() => requireProviderStartsDrained(store.sqlite,agent.id));
  assert.equal(await wrapped.interpretAssistantIntake(scoped),'{"kind":"assignment"}');
  await authority.drain([agent.id]);
  assert.equal(claimCount(),1);
  assert.doesNotThrow(() => requireProviderStartsDrained(store.sqlite,agent.id));

  const uncertain = authority.wrap({async interpretAssistantIntake(options){
    options.beforeRuntimeSpawn();
    throw Error('Unknown launch result');
  }});
  await assert.rejects(uncertain.interpretAssistantIntake(scoped), /Unknown launch result/);
  assert.equal(claimCount(),2);
  assert.throws(() => requireProviderStartsDrained(store.sqlite,agent.id), /unsettled or unknown/);
});

for (const phase of ['Recheck auth', 'Recheck availability', 'proactive', 'final claim']) {
  test(`healthy Codex ${phase} does not hold the exact eligible input`, {
    timeout: 18_000, skip: process.platform !== 'linux',
  }, async t => {
    const healthy = { authenticated: true, billingMode: 'subscription' };
    const release = Promise.withResolvers();
    let store, armed = false, recheck, owned, probeStarts = 0, finalDecision;
    let agentId;
    const dormant = 'Wait for one eligible input during the healthy diagnostic.';
    const diagnostic = options => holdInertDiagnostic(options, handle => {
      owned = handle;
      probeStarts++;
    }, release.promise);
    const originalDrain = CoordinationV3Scheduler.prototype.drainOnce;
    const traced = new WeakSet();
    if (phase === 'final claim') {
      t.mock.method(CoordinationV3Scheduler.prototype, 'drainOnce', function () {
        if (!traced.has(this)) {
          traced.add(this);
          const options = this.options;
          const { prepareRunAdmission, revalidateRunAdmission } = options;
          options.prepareRunAdmission = async excluded => {
            const candidate = await prepareRunAdmission(excluded);
            const owner = candidate && store.sqlite.prepare('SELECT agent_id FROM agent_activations WHERE id=?').get(candidate);
            if (armed && owner?.agent_id === agentId && !recheck) {
              recheck = startRecheck();
              await until(() => owned, 'owned healthy diagnostic', 3_000);
            }
            return candidate;
          };
          options.revalidateRunAdmission = candidate => {
            const allowed = revalidateRunAdmission(candidate);
            if (owned?.isAlive()) {
              finalDecision = { candidate, allowed };
            }
            return allowed;
          };
        }
        return originalDrain.call(this);
      });
    }
    let startRecheck;
    await withFixture(t, async f => {
      const agent = await f.createIdleAgent(await f.createChat('Healthy diagnostic overlap'), 'Idle worker');
      agentId = agent.id;
      const status = async () => f.ok(await f.api('GET', '/api/engines')).find(engine => engine.id === 'codex');
      startRecheck = () => f.api('POST', '/api/engines/codex/recheck');
      assert.equal((await status()).intakeReady, true);
      armed = true;
      let concurrentRecheck;
      try {
        if (phase === 'proactive') {
          await status();
          t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
          t.mock.timers.tick(26_000);
          await status();
        } else if (phase !== 'final claim') {
          recheck = startRecheck();
        }
        if (phase !== 'final claim') {
          await until(() => owned, 'owned healthy diagnostic', 3_000);
          const during = await status();
          if (phase === 'Recheck auth') concurrentRecheck = startRecheck();
          t.diagnostic(JSON.stringify({ phase, authentication: during.authentication,
            reason: during.admissionBlocker?.reason, intakeReady: during.intakeReady }));
          assert.equal(during.authentication, 'authenticated');
          assert.equal(during.intakeReady, true);
        }
        const accepted = await f.send(agent.id, dormant);
        // Use a failing final decision as a readiness signal so the baseline
        // receipt identifies this gate instead of timing out in the fixture.
        const observation = await until(() => finalDecision?.allowed === false ? finalDecision
          : f.turns.find(turn => turn.agentId === agent.id && turn.input.prompt.includes(dormant)), 'one native turn during the diagnostic', 3_000);
        if (phase === 'final claim') assert.equal(finalDecision?.allowed, true,
          'the original final admission callback must allow the exact queued activation');
        assert.ok(observation.input);
        assert.ok(owned?.isAlive(), 'the eligible input started before probe settlement');
        const pending = store.sqlite.prepare("SELECT purpose FROM provider_process_authority WHERE purpose LIKE 'codex % diagnostic'").all();
        assert.equal(pending.length, 1);
        assert.equal(probeStarts, 1);
        release.resolve();
        if (recheck) assert.equal(f.ok(await recheck).intakeReady, true);
        if (concurrentRecheck) assert.equal(f.ok(await concurrentRecheck).intakeReady, true);
        assert.equal(f.providerProbes.length, phase === 'proactive' ? 0 : 1);
        const detail = await f.settled(agent.id);
        assert.equal(detail.runs.filter(run => run.status === 'completed').length, 1);
        assert.equal(f.turns.filter(turn => turn.agentId === agent.id && turn.input.prompt.includes(dormant)).length, 1);
        const attachments = store.sqlite.prepare(`
          SELECT a.id FROM agent_activations a
          JOIN scheduler_run_activations link ON link.activation_id=a.id WHERE a.agent_id=?
        `).all(agent.id);
        assert.deepEqual(attachments, [{ id: accepted.deliveryId }]);
        if (phase === 'final claim') assert.equal(finalDecision.candidate, attachments[0].id);
        t.diagnostic(JSON.stringify({ phase, activationId: attachments[0].id, claims: 1, turns: 1, finalDecision }));
      } finally {
        release.resolve();
        await Promise.all([recheck, concurrentRecheck]);
      }
    }, {
      schedulerMaxConcurrentRuns: 1,
      storeFactory: dataDir => store = new AgentStore(dataDir),
      providerAuthStatus: async (_id, options) => {
        if (armed && (phase === 'Recheck auth' || (phase === 'proactive' && options?.proactiveAuthRefresh))) {
          await diagnostic(options);
        }
        return healthy;
      },
      codexAvailabilityProbe: async options => {
        if (phase === 'Recheck availability' || phase === 'final claim') await diagnostic(options);
        return { available: true };
      },
    });
  });
}

for (const outcome of ['same', 'changed', 'unknown', 'unbound']) {
  test(`prepared native Codex input checks account continuity through actual Recheck: ${outcome}`, {
    timeout: 25_000, skip: process.platform !== 'linux',
  }, async t => {
    let native, store;
    const availabilityEntered = Promise.withResolvers();
    const availabilityExit = Promise.withResolvers();
    await withFixture(t, async f => {
      const chat = await f.createChat('Synthetic account continuity');
      const agent = await f.createIdleAgent(chat, 'Native account continuity fixture');
      await native.setAccountEvidence({ type: 'chatgpt', id: crypto.randomUUID() });
      if (outcome === 'unbound') await native.holdAccountRead(1);
      else await native.holdNextThreadStart();
      const turnCount = async () => (await native.requests()).filter(entry => entry.method === 'turn/start').length;
      let recheck;
      try {
        const accepted = await f.send(agent.id, 'One exact input prepared for the native provider.');
        await until(async () => (await native.requests()).some(entry =>
          entry.method === (outcome === 'unbound' ? 'account/read' : 'thread/start')), 'prepared native input paused');
        if (outcome === 'changed') await native.setAccountEvidence({ type: 'chatgpt', id: crypto.randomUUID() });
        if (outcome === 'unknown') await native.setAccountEvidence({ type: 'chatgpt' });
        recheck = f.api('POST', '/api/engines/codex/recheck');
        if (outcome === 'same') {
          await availabilityEntered.promise;
          const status = f.ok(await f.api('GET', '/api/engines')).find(engine => engine.id === 'codex');
          assert.equal(status.intakeReady, true, 'healthy account and active diagnostics preserve intake');
        } else {
          assert.equal(f.ok(await recheck).intakeReady, true);
        }
        assert.equal(await turnCount(), 0);
        await native.releaseThread();
        if (outcome === 'same') {
          await until(async () => await turnCount() === 1, 'one native turn after same-account recheck');
          await native.sendTool('ponderosa_message', { text: 'Synthetic same-account result.' });
        } else {
          await until(async () => await turnCount() > 0 ||
            (await f.detail(agent.id)).runs.some(run => run.status === 'failed'), 'native rejection or unintended start');
          assert.equal(await turnCount(), 0, 'unverified continuity must stop the native request');
        }
        availabilityExit.resolve();
        assert.equal(f.ok(await recheck).intakeReady, true);
        assert.equal(f.providerProbes.length, 1);
        const detail = outcome === 'same' ? await f.settled(agent.id) : await f.detail(agent.id);
        assert.equal(await turnCount(), outcome === 'same' ? 1 : 0);
        const claims = store.sqlite.prepare('SELECT count(*) AS n FROM scheduler_run_activations WHERE activation_id=?')
          .get(accepted.deliveryId).n;
        assert.equal(claims, 1);
        assert.equal(detail.runs.filter(run => run.status === 'completed').length, outcome === 'same' ? 1 : 0);
        if (outcome !== 'same') {
          assert.equal(detail.runs.filter(run => run.status === 'failed').length, 1);
          assert.equal(store.sqlite.prepare(`
            SELECT count(*) n FROM scheduler_prompt_injections i JOIN scheduler_runs r ON r.id=i.run_id
            WHERE r.agent_id=? AND i.submitted_at IS NOT NULL
          `).get(agent.id).n, 0);
        }
        t.diagnostic(JSON.stringify({ outcome, claims, nativeStarts: await turnCount() }));
      } finally {
        availabilityExit.resolve();
        await native.releaseThread();
        await recheck;
      }
    }, {
      storeFactory: dataDir => store = new AgentStore(dataDir),
      nativeAdapterForEngine: async root => {
        native = await inertCodex(root, { advertiseModels: true });
        const adapter = native.adapter;
        if (outcome === 'unbound') {
          const open = adapter.openSession.bind(adapter);
          adapter.openSession = options => open({ ...options, expectedBillingMode: 'subscription' });
        }
        return adapter;
      },
      codexAvailabilityProbe: async options => {
        if (outcome === 'same') {
          await holdInertDiagnostic(options, availabilityEntered.resolve, availabilityExit.promise);
        }
        return { available: true };
      },
    });
  });
}
