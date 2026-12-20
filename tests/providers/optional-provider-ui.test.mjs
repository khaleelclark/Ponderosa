import test from 'node:test';
import assert from 'node:assert/strict';
import { engineCanDiscover, engineIsAvailable, engineCanTestAccess, engineStatusPresentation, engineAvailabilityPresentation, soleAvailableEngineId, enginesWithModelCatalog, runtimeControlState, resolveRuntimeSelection, modelSelectionIsCompatible, effortSelectionIsCompatible, antigravityMessageUnavailableReason, voiceEligibleAgents } from '../../apps/web/src/conversationEngine.ts';
import { shouldRetryQuery } from '../../apps/web/src/api/queryRetry.ts';
import { ApiRequestError } from '../../apps/web/src/api/types.ts';

const provider = id => ({ id, displayName: id, installed: true, enabled: true, authentication: 'authenticated', intakeReady: true, reachability: 'reachable' });
for (const ids of [[], ['codex'], ['claude'], ['codex', 'claude']]) test('optional-provider UI: ' + (ids.join('+') || 'neither'), () => {
  const engines = ['codex', 'claude'].map(id => ({ ...provider(id), installed: ids.includes(id) }));
  assert.equal(soleAvailableEngineId(engines), ids.length === 1 ? ids[0] : undefined);
  const summary = engineAvailabilityPresentation(engines);
  assert.equal(summary.label, ids.length ? 'Engine Ready' : 'Inactive');
  for (const engine of engines) {
    assert.equal(engineCanDiscover(engine), engine.installed);
    assert.equal(engineIsAvailable(engine), engine.installed);
    if (!engine.installed) {
      assert.equal(engineCanTestAccess(engine), false);
      assert.equal(engineStatusPresentation(engine).label, 'Inactive', 'Stale authentication/reachability must not override missing CLI');
    }
  }
});
test('disabled/unauthenticated provider has no automatic catalog request; inactive response is not retried, transient 503 still is', () => {
  assert.equal(engineCanDiscover({ ...provider('claude'), enabled: false }), false);
  assert.equal(engineCanDiscover({ ...provider('claude'), authentication: 'unauthenticated' }), false);
  assert.equal(engineCanDiscover(undefined), false);
  assert.equal(shouldRetryQuery(0, new ApiRequestError(409, 'Inactive', { code: 'PROVIDER_INACTIVE' })), false);
  assert.equal(shouldRetryQuery(0, new ApiRequestError(503, 'Transient provider failure')), true);
  assert.match(engineAvailabilityPresentation([{ ...provider('codex'), enabled: false }]).detail, /Enable a provider/);
});


test('plain-text intake uses the canonical Unicode limit and Voice Call keeps ready Codex and Claude Agents', () => {
  assert.equal(antigravityMessageUnavailableReason('𐐀'.repeat(10_000), false), undefined);
  assert.match(antigravityMessageUnavailableReason('𐐀'.repeat(10_001), false), /10,000/);
  assert.equal(antigravityMessageUnavailableReason('e\u0301'.repeat(10_000), false), undefined);
  assert.match(antigravityMessageUnavailableReason('short text', true), /Remove attachments/);
  const engines = ['codex', 'claude', 'antigravity'].map(provider);
  const agents = engines.map(({ id }) => ({ id, activeEngine: id }));
  assert.deepEqual(voiceEligibleAgents(agents, engines).map(agent => agent.id), ['codex', 'claude']);
});

test('Project inventory default replaces a host default even when both models remain advertised', () => {
  const models = [{ id: 'project-default', isDefault: true, label: 'Project', defaultEffort: 'high', efforts: [{ id: 'high', label: 'High' }] }, { id: 'host-default', label: 'Host' }];
  const [engine] = enginesWithModelCatalog([{ ...provider('codex'), models: models.toReversed(), efforts: [], defaultModel: 'host-default' }], { engineId: 'codex', models, cliVersion: '0.143.0', fetchedAt: '2026-10-19T00:00:00Z' });
  assert.equal(engine.defaultModel, 'project-default'); assert.equal(engine.defaultEffort, 'high');
});

test('a catalog without an explicit default retains a compatible Claude default', () => {
  const models = ['opus', 'sonnet'].map(id => ({ id, label: id }));
  const [engine] = enginesWithModelCatalog([{ ...provider('claude'), models, efforts: [], defaultModel: 'sonnet' }], { engineId: 'claude', models, cliVersion: 'fixture', fetchedAt: '2026-10-19T00:00:00Z' });
  assert.equal(engine.defaultModel, 'sonnet');
});

test('a previous CLI catalog cannot replace newly observed executing-client inventory', () => {
  const engine = { ...provider('codex'), cliVersion: '0.159.2', models: [{ id: 'new', label: 'New' }], efforts: [] };
  const [current] = enginesWithModelCatalog([engine], { engineId: 'codex', cliVersion: '0.143.0', models: [{ id: 'old', label: 'Old' }] });
  assert.equal(current, engine);
});

test('project inventory retains exact effort labels and cannot replace a blocked provider diagnostic', () => {
  const engine = { ...provider('antigravity'), modelDiscovery: true, models: [], efforts: [] };
  const efforts = [{ id: 'high', label: 'Provider High' }];
  const catalog = { engineId: 'antigravity', cliVersion: 'fixture', models: [
    { id: 'discovered', label: 'Discovered Model', supportedEffortLevels: ['high'], efforts },
    { id: 'without-effort', label: 'Without Effort', efforts: [] },
  ] };
  const [project] = enginesWithModelCatalog([engine], catalog);
  assert.deepEqual(runtimeControlState(project, { model: 'discovered', effort: '' }).efforts, efforts);
  assert.deepEqual(runtimeControlState(project, { model: 'without-effort', effort: '' }).efforts, []);
  const blocked = { ...engine, enabled: false, managedRuntimeBlocked: true, modelDiscovery: false };
  assert.equal(enginesWithModelCatalog([blocked], catalog)[0], blocked);
});

test('Antigravity preserves an explicit withdrawn ID, keeps the provider default separate and distinguishes discovery uncertainty', () => {
  const hydrogen = 'gemini-4-hydrogen-medium', carbon = 'gemini-4-carbon-medium';
  const model = id => ({ id, label: id, efforts: [] });
  const engine = { ...provider('antigravity'), defaultModel: hydrogen, modelDiscovery: true, models: [model(hydrogen)], efforts: [] };
  const [pending] = enginesWithModelCatalog([engine], [], true);
  const project = { engineId: engine.id, cliVersion: 'fixture', models: [model(hydrogen), model(carbon)] };
  const [offered] = enginesWithModelCatalog([engine], project, true);
  const [withdrawn] = enginesWithModelCatalog([engine], { ...project, models: [model(hydrogen)] }, true);
  const explicit = current => runtimeControlState(current, resolveRuntimeSelection(current, undefined, undefined, { model: carbon }));
  assert.equal(resolveRuntimeSelection(withdrawn, undefined).model, hydrogen);
  assert.equal(explicit(offered).model, carbon);
  assert.equal(explicit(offered).modelUnavailableReason, undefined);
  assert.equal(explicit(pending).model, carbon);
  assert.match(explicit(pending).modelUnavailableReason, /has not been verified/);
  const state = explicit(withdrawn);
  assert.equal(state.model, carbon);
  assert.match(state.modelUnavailableReason, /is unavailable/);
  assert.equal(state.models.find(option => option.id === carbon).disabled, true);
  assert.equal(resolveRuntimeSelection({ ...withdrawn, id: 'codex' }, undefined, undefined, { model: carbon }).model, hydrogen);
  assert.equal(resolveRuntimeSelection({ ...withdrawn, id: 'claude' }, undefined, undefined, { model: carbon }).model, hydrogen);
});

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const ts = require('typescript');

test('Agent hydration keeps saved reasoning until its model is initialized, then still rejects incompatible reasoning', () => {
  const source = ts.createSourceFile('AgentDetail.tsx', readFileSync(new URL('../../apps/web/src/components/AgentDetail.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const effects = [];
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' &&
        /hydratedRuntimeAgent.current =|if \(!engine\)/u.test(node.arguments[0]?.getText(source) ?? '')) effects.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source); assert.equal(effects.length, 2);
  let engine = { ...provider('codex'), models: [{ id: 'saved', label: 'Saved', efforts: [{ id: 'medium', label: 'Medium' }] }], efforts: [], modelCatalogKnown: true };
  let persistedModel = 'saved', persistedEffort = 'medium';
  const state = { model: '', effort: '', speed: '' };
  const render = codes => {
    const context = { engine, model: state.model, effort: state.effort, agentId: 'agent', persistedModel, persistedEffort, detail: { agent: { activeEngine: engine.id, model: persistedModel, effort: persistedEffort, speed: 'standard' } }, engines: [engine], preferencesQuery: { data: {} }, projectsQuery: { data: [] }, project: undefined, runtimeSaving: false, hydratedRuntimeAgent: {}, pendingRuntimeSelection: () => ({}), queryClient: {}, resolveRuntimeSelection, setRuntimeEngine() {},
      setModel: value => { state.model = typeof value === 'function' ? value(state.model) : value; },
      setEffort: value => { state.effort = typeof value === 'function' ? value(state.effort) : value; },
      setSpeed: value => { state.speed = typeof value === 'function' ? value(state.speed) : value; },
      useEffect: callback => callback(), runtimeControlState, readChatState: () => undefined, chatStateKey: () => '',
      modelSelectionIsCompatible, effortSelectionIsCompatible };
    vm.runInNewContext(ts.transpileModule(codes.join(';'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  };
  render(effects); assert.equal(state.model, 'saved'); assert.equal(state.effort, 'medium', 'Do not clear saved effort against the previous empty model');
  render(effects); assert.equal(state.effort, 'medium');
  engine = { ...engine, models: [...engine.models, { id: 'inherited', label: 'Inherited', efforts: [{ id: 'high', label: 'High' }] }] };
  persistedModel = 'inherited'; persistedEffort = 'high';
  render(effects); assert.equal(state.model, 'inherited'); assert.equal(state.effort, 'high', 'A refreshed default must be checked against its own model, not the previous nonempty model');
  render(effects); assert.equal(state.effort, 'high');
  state.effort = 'incompatible'; render(effects.slice(1)); assert.equal(state.effort, '', 'Compatibility checks must still apply once the model is initialized');
});

test('model hook refreshes late old-client data once, scopes queries, and ignores unrelated status samples after a failed refresh', async () => {
  const invalidations = [], requests = [], cache = new Map();
  const key = (project, engine) => ['engine-models', project, engine];
  const client = { getQueryData: queryKey => cache.get(JSON.stringify(queryKey)), invalidateQueries: input => { invalidations.push(input.queryKey); return Promise.resolve(); } };
  let dependencies, query, priorData, result, effect;
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../../apps/web/src/hooks/useEngineModelCatalogs.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: name => ({
    react: { useEffect(fn, next) { if (!dependencies || next.some((value, i) => !Object.is(value, dependencies[i]))) { dependencies = next; effect = fn; } } },
    '@tanstack/react-query': { useQueryClient: () => client, useQueries(options) {
      query = options.queries[0]; const data = client.getQueryData(query.queryKey);
      if (!result || data !== priorData) { priorData = data; result = options.combine([{ data, isLoading: false }]); }
      return result;
    } },
    '../api': { api: { getEngineModels: async (...args) => { requests.push(args); return {}; } } },
    '../conversationEngine': { engineCanDiscover }, '../queryKeys': { queryKeys: { engines: { models: key } } },
  })[name] });
  const current = { ...provider('codex'), modelDiscovery: true, cliVersion: 'new', modelCatalogFetchedAt: '2026-10-19T01:00:00Z' };
  const render = (project = 'project', engine = current) => { effect = undefined; exports.useEngineModelCatalogs(project, [engine]); effect?.(); };
  render(); assert.equal(invalidations.length, 0); // Initial inventory is still in flight.
  cache.set(JSON.stringify(key('project', 'codex')), { cliVersion: 'old', fetchedAt: '2026-10-19T00:00:00Z' });
  render(); assert.equal(invalidations.length, 1, 'Late old-client response must trigger a new read');
  await query.queryFn(); assert.deepEqual(requests[0], ['project', 'codex', true]);
  render('project', { ...current, authDetail: 'Unrelated new status sample' });
  assert.equal(invalidations.length, 1, 'Retained data after failure must not cause a force-refresh loop');
  render('other-project'); assert.equal(query.queryKey[1], 'other-project');
  render('project', { ...current, installed: false }); assert.equal(query.enabled, false);
  assert.equal(invalidations.length, 1, 'Absent providers must not be refreshed');
});

test('native multi-select renders each choice explanation in the shared human form',()=>{
  const action={mode:'form',message:'Choose sections',nativeApproval:{kind:'question'},
    requestedSchema:{type:'object',properties:{
      answer0_0:{type:'boolean',title:'Sections: Intro',description:'Explain the context before the findings'},
      answer0_1:{type:'boolean',title:'Sections: Conclusion',description:'Summarize the resulting decision'},
    }}};
  const exports={};
  const jsx=(type,props)=>({type,props});
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../../apps/web/src/components/decisions/RuntimeElicitationActions.tsx',import.meta.url),'utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
  }).outputText,{exports,require:name=>{
    if(name==='react/jsx-runtime')return {jsx,jsxs:jsx};
    if(name==='react')return {useState:value=>[value,()=>{}],useMemo:callback=>callback()};
    if(name==='@mui/material')return new Proxy({},{get:(_target,key)=>String(key)});
    if(name==='@tanstack/react-query')return {useQuery:()=>({data:action,isPending:false,isError:false})};
    if(name==='@ponderosa/core')return {safeProviderConnectionUrl:value=>value};
    if(name==='../../api')return {api:{}};
    return {default:'Icon'};
  }});
  const tree=exports.RuntimeElicitationActions({decision:{id:'decision',options:[]},pending:false,onRespond:async()=>{}});
  const rendered=[];
  const visit=node=>{
    if(typeof node==='string')rendered.push(node);
    else if(Array.isArray(node))node.forEach(visit);
    else if(node&&typeof node==='object')visit(node.props?.children);
  };
  visit(tree);
  assert.ok(rendered.includes('Explain the context before the findings'));
  assert.ok(rendered.includes('Summarize the resulting decision'));
  assert.ok(rendered.includes('Send Answers'));
});
