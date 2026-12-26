import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startBrowserService, BrowserServiceClient } from '../../apps/server/dist/browser-service.js';
import { BrowserSessionError } from '../../apps/server/dist/browser-security.js';
import { BrowserSessionManager } from '../../apps/server/dist/browser-session-manager.js';
import {BrowserObservationBuffer} from '../../apps/server/dist/browser-observation-buffer.js';
import {chatBrowserOwnerId} from '../../packages/core/dist/index.js';
import {createProviderDynamicToolHandler} from '../../apps/server/dist/routes/provider-dynamic-tool-handler.js';

test('managed browser off refuses stale native tool names before route dispatch', async () => {
  const handler = createProviderDynamicToolHandler({ inject() { assert.fail('disabled tool dispatched'); } },
    [], 'fixture-run', undefined, true);
  const result = await handler({ name: 'ponderosa_browser_open', id: 'stale-call', arguments: {} });
  assert.equal(result.success, false);
  assert.deepEqual(JSON.parse(result.text), {
    statusCode: 503, code: 'managed_browser_disabled', error: 'Managed browsing is disabled on this installation.',
  });
});

test('browser screenshot forwards the PNG as an image and keeps the artifact receipt in text', async () => {
  const name='ponderosa_browser_screenshot';
  const png=Buffer.from('89504e470d0a1a0a','hex');
  const receipt=JSON.stringify({artifactId:'fixture'});
  let revoked=false;
  const handler=createProviderDynamicToolHandler({inject:async request=>{
    assert.equal(request.url,'/api/agent-browser');
    assert.equal(request.headers.authorization,'Bearer fixture-run');
    assert.equal(request.headers.accept,'image/png');
    assert.equal(JSON.parse(request.payload).operation,'screenshot');
    return revoked
      ? {statusCode:403,json:()=>({error:'Browser authority ended'})}
      : {statusCode:200,headers:{'content-type':'image/png','x-ponderosa-browser-artifact':receipt},rawPayload:png};
  }},[{name}],'fixture-run');
  const call={name,id:'fixture-call',arguments:{}};
  assert.deepEqual(await handler(call),{success:true,text:receipt,imageUrl:'data:image/png;base64,'+png.toString('base64')});
  revoked=true;
  const refused=await handler(call);
  assert.equal(refused.success,false);
  assert.equal(refused.imageUrl,undefined);
});

test('check 4: native manual conflicts remain typed across the real broker/client and resume in the same session', { skip: process.platform === 'win32' ? 'Unix socket transport; native Windows transport needs qualification' : false }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-'));
  const calls = []; let alive = true, manual = 'automation', revision = 0;
  const driver = {
    isAlive: () => alive, close: async () => { alive = false; },
    manualState: () => manual, controlRevision: () => revision,
    manualSocket: () => path.join(root, 'unused-display.sock'),
    viewport: () => ({ width: 1280, height: 720 }),
    pages: async () => ({ activePageId: 'page', pages: [{ pageId: 'page', url: 'about:blank', title: 'Fixture', active: true, isNew: false, closable: false }] }),
    capture: async () => { calls.push('capture'); return Buffer.from('fixture pixels'); },
    navigate: async () => { calls.push('navigate'); return { pageId: 'page', url: 'https://fixture.invalid', title: 'Fixture' }; },
    cancelPendingFileChooser: async () => {},
    pauseAutomation: async () => { manual = 'manual'; revision++; },
    resumeAutomation: async () => { manual = 'automation'; revision++; },
  };
  const socket = path.join(root, 'broker.sock'), broker = await startBrowserService(socket, root, async () => driver);
  let remote;
  t.after(async () => { if (remote?.isAlive()) await remote.close(); await broker.close(); assert.equal(alive, false); await rm(root, { recursive: true, force: true }); });
  const client = new BrowserServiceClient(socket); await client.claim();
  const sessionId = randomUUID();
  remote = await client.driver(sessionId, () => {}, { owner: { version: 1, kind: 'chat', conversationId: randomUUID() } });
  await remote.capture();
  await remote.pauseAutomation();
  const before = [...calls];
  for (const action of [() => remote.capture(), () => remote.navigate('https://fixture.invalid')]) {
    await assert.rejects(action, error => error instanceof BrowserSessionError && error.statusCode === 409 && error.code === 'browser_manual_control');
  }
  assert.deepEqual(calls, before, 'Paused calls reached the driver');
  await remote.resumeAutomation(); await remote.capture(); await remote.navigate('https://fixture.invalid');
  assert.equal(remote.isAlive(), true); assert.equal(alive, true);
  assert.deepEqual(calls, ['capture', 'capture', 'navigate']);
});

for (const failCleanup of [false, true]) test(`check ${failCleanup ? '39' : '98'}: ${failCleanup ? 'failed browser cleanup blocks replacement until its owned driver exits' : 'old Run cleanup cannot close its successor browser'}`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-browser-regression-'));
  const drivers = []; let refuseClose = failCleanup, passed = false;
  const manager = new BrowserSessionManager(root, async () => {
    const state = { alive: true }; drivers.push(state);
    return {
      isAlive: () => state.alive,
      close: async () => { if (refuseClose) throw new Error('Declared cleanup failure'); state.alive = false; },
      pages: async () => ({ activePageId: 'page', pages: [{ pageId: 'page', url: 'about:blank', title: 'Fixture', active: true, isNew: false, closable: false }] }),
      viewport: () => ({ width: 1280, height: 720 }),
      controlRevision: () => 0, manualState: () => 'automation',
      cancelPendingFileChooser: async () => {},
    };
  }, () => {});
  t.after(async () => {
    refuseClose = false; await manager.closeAll('fixture_shutdown');
    assert.ok(drivers.every(x => !x.alive), 'Owned driver remains alive');
    if (passed) await rm(root, { recursive: true, force: true }); else t.diagnostic(`Failed browser fixture retained: ${root}`);
  });
  const scope = { projectId: randomUUID(), agentId: randomUUID(), runId: randomUUID(), conversationId: randomUUID() };
  const first = await manager.open(scope);
  if (failCleanup) {
    await assert.rejects(manager.closeRun(scope, 'fixture_run_ended'), /cleanup/);
    await assert.rejects(manager.open({ ...scope, runId: randomUUID() }));
    assert.equal(drivers.length, 1); assert.equal(drivers[0].alive, true, 'Refused cleanup was mistaken for exit');
    refuseClose = false;
  }
  await manager.closeRun(scope, 'fixture_run_ended'); assert.equal(drivers[0].alive, false);
  const nextScope = { ...scope, runId: randomUUID() }, second = await manager.open(nextScope);
  assert.notEqual(second.id, first.id); assert.equal(drivers.length, 2);
  await manager.closeRun(scope, 'late_old_cleanup');
  assert.equal(manager.get(scope.agentId).id, second.id); assert.equal(drivers[1].alive, true);
  await manager.closeRun(nextScope, 'fixture_complete'); assert.equal(drivers[1].alive, false); passed = true;
});

test('a single-tab browser refuses new-tab requests before invoking its driver', async t => {
  const root=await mkdtemp(path.join(tmpdir(),'ponderosa-browser-single-tab-'));
  const previous={mode:process.env.NODE_ENV,multi:process.env.PONDEROSA_BROWSER_MULTI_PAGE};
  process.env.NODE_ENV='production';process.env.PONDEROSA_BROWSER_MULTI_PAGE='0';
  let alive=true,calls=0,passed=false;
  const manager=new BrowserSessionManager(root,async()=>({
    isAlive:()=>alive,close:async()=>{alive=false;},
    pages:async()=>({activePageId:'existing',pages:[{pageId:'existing',url:'about:blank',title:'Existing tab',active:true,isNew:false,closable:false}]}),
    newPage:async()=>{calls++;throw new Error('Disabled driver must not be called');},
  }),()=>{});
  try {
    const scope={projectId:randomUUID(),agentId:randomUUID(),runId:randomUUID(),conversationId:randomUUID()};
    const session=await manager.open(scope,undefined,'operator');assert.equal(session.capabilities.multiPage,false);
    await assert.rejects(manager.newPage(scope,session.controlEpoch),error=>error instanceof BrowserSessionError&&error.statusCode===409&&/New tabs are unavailable/.test(error.message));
    assert.equal(calls,0);assert.equal(manager.get(scope.agentId).id,session.id);assert.equal(alive,true);passed=true;
  }finally{
    await manager.closeAll('qualification_shutdown');assert.equal(alive,false);
    if(previous.mode===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous.mode;
    if(previous.multi===undefined)delete process.env.PONDEROSA_BROWSER_MULTI_PAGE;else process.env.PONDEROSA_BROWSER_MULTI_PAGE=previous.multi;
    if(passed)await rm(root,{recursive:true,force:true});else t.diagnostic(`Failed single-tab fixture retained: ${root}`);
  }
});

// Deferred under the implementation-first instruction; execute with the final browser lane.
test('owned console query bounds history, filters without clearing, and rejects invalid cursors',()=>{
 const buffer=new BrowserObservationBuffer();
 for(let i=0;i<502;i++)buffer.console(i%2?'page-a':'page-b',i%2?'error':'log',`entry-${i}`);
 const first=buffer.query({after:0,limit:2,pageId:'page-a',level:'error'});
 assert.equal(first.truncated,true);assert.equal(first.entries.length,2);
 assert.deepEqual(first.entries.map(e=>e.sequence),[4,6]);assert.equal(first.next,6);
 assert.deepEqual(buffer.query({after:0,limit:2,pageId:'page-a',level:'error'}),first);
 assert.equal(buffer.query({after:502}).entries.length,0);
 for(const query of [{after:-1},{after:503},{limit:101},{limit:0},{level:'fake'},null])assert.throws(()=>buffer.query(query));
});
test('explicit frame recording retains one page, freezes on stop and reports frame/byte limits',()=>{
 const buffer=new BrowserObservationBuffer(),jpeg=Buffer.from([0xff,0xd8,0xff,0xd9]).toString('base64');
 const started=buffer.start('page-a');assert.throws(()=>buffer.start('page-b'));
 buffer.frame('page-b',jpeg);buffer.frame('page-a',jpeg);
 assert.throws(()=>buffer.stop('wrong-id'));
 const stopped=buffer.stop(started.id);assert.equal(stopped.frames.length,1);assert.equal(stopped.reason,'explicit_stop');
 buffer.frame('page-a',jpeg);assert.equal(buffer.stop(started.id).frames.length,1);
 buffer.discard();const capped=buffer.start('page-a');
 for(let i=0;i<121;i++)buffer.frame('page-a',jpeg);
 assert.equal(buffer.stop(capped.id).reason,'frame_limit');assert.equal(buffer.stop(capped.id).frames.length,120);
 buffer.discard();const bytes=buffer.start('page-a');buffer.frame('page-a','a'.repeat(8*1024*1024+1));
 assert.equal(buffer.stop(bytes.id).reason,'byte_limit');assert.equal(buffer.stop(bytes.id).frames.length,0);
});

test('console and recording methods cross the owned broker without bypassing manual control', {skip:process.platform==='win32'},async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'pbr-observe-')),buffer=new BrowserObservationBuffer();let alive=true,manual='automation';
 const driver={isAlive:()=>alive,close:async()=>{alive=false;},manualState:()=>manual,
  viewport:()=>({width:1280,height:720}),pages:async()=>({activePageId:'page',pages:[{pageId:'page',url:'about:blank',title:'Observation',active:true,isNew:false,closable:false}]}),
  cancelPendingFileChooser:async()=>{},pauseAutomation:async()=>{manual='manual';},resumeAutomation:async()=>{manual='automation';},
  consoleQuery:async q=>buffer.query(q),recordingStart:async page=>buffer.start(page),recordingStop:async id=>buffer.stop(id),recordingDiscard:async()=>buffer.discard()};
 const service=await startBrowserService(path.join(root,'broker.sock'),root,async()=>driver);let remote;
 t.after(async()=>{if(remote?.isAlive())await remote.close();await service.close();await rm(root,{recursive:true,force:true});});
 const client=new BrowserServiceClient(path.join(root,'broker.sock'));await client.claim();
 remote=await client.driver(randomUUID(),()=>{},{owner:{version:1,kind:'chat',conversationId:randomUUID()}});
 buffer.console('page','info','Owned observation');assert.equal((await remote.consoleQuery({})).entries[0].text,'Owned observation');
 const recording=await remote.recordingStart('page');buffer.frame('page','/9j/2Q==');
 assert.equal((await remote.recordingStop(recording.id)).frames.length,1);
 await remote.recordingDiscard();await remote.pauseAutomation();
 for(const action of [()=>remote.consoleQuery({}),()=>remote.recordingStart('page'),()=>remote.recordingStop(recording.id)])await assert.rejects(action,e=>e instanceof BrowserSessionError&&e.code==='browser_manual_control');
 await remote.recordingDiscard();
});

test('observation manager requires exact owner/Run and discards recording on control handoff',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'pbr-owner-'));let alive=true,queries=0,discarded=0;
 const manager=new BrowserSessionManager(root,async()=>({isAlive:()=>alive,close:async()=>{alive=false;},
  pages:async()=>({activePageId:'page',pages:[{pageId:'page',url:'about:blank',title:'Owned',active:true,isNew:false,closable:false}]}),
  cancelPendingFileChooser:async()=>{},consoleQuery:async()=>{queries++;return {entries:[],next:0,truncated:false};},
  recordingStart:async pageId=>({id:'owned-recording',pageId,startedAt:new Date().toISOString()}),recordingDiscard:async()=>{discarded++;}
 }),()=>{});
 t.after(async()=>{await manager.closeAll('fixture_complete');await rm(root,{recursive:true,force:true});});
 const conversationId=randomUUID(),scope={projectId:randomUUID(),agentId:randomUUID(),runId:randomUUID(),conversationId,owner:{version:1,kind:'chat',conversationId}};
 const opened=await manager.open(scope,undefined,'agent');await manager.consoleQuery(scope,{});assert.equal(queries,1);
 for(const other of [{...scope,projectId:randomUUID()},{...scope,runId:randomUUID()},{...scope,owner:{version:1,kind:'chat',conversationId:randomUUID()}}])await assert.rejects(manager.consoleQuery(other,{}));
 assert.equal(queries,1,'cross-owner query reached the driver');
 await manager.startRecording(scope,'page');const before=discarded;
 await manager.setControl(scope,'operator',opened.controlEpoch);assert.ok(discarded>before);
 await assert.rejects(manager.consoleQuery(scope,{}));await assert.rejects(manager.stopRecording(scope,'owned-recording'));assert.equal(queries,1);
});

// Deferred with the combined implementation: no execution performed for this source delivery.
test('operator observations require exact session/epoch/page and retain recoverable recording receipts', async t => {
 const root=await mkdtemp(path.join(tmpdir(),'pbr-operator-'));
 let alive=true,queries=0,active='page',published=0;
 const buffer=new BrowserObservationBuffer();
 const manager=new BrowserSessionManager(root,async()=>({isAlive:()=>alive,close:async()=>{alive=false;},
  pages:async()=>({activePageId:active,pages:[{pageId:'page',url:'about:blank',title:'Owned',active:active==='page',isNew:false,closable:false},{pageId:'sibling',url:'about:blank',title:'Other',active:active==='sibling',isNew:false,closable:true}]}),
  cancelPendingFileChooser:async()=>{},consoleQuery:async q=>{queries++;return buffer.query(q);},
  recordingStart:async page=>buffer.start(page),recordingStop:async id=>buffer.stop(id),recordingDiscard:async()=>buffer.discard()
 }),(_scope,event)=>{if(event.type==='generated_artifact')published++;});
 t.after(async()=>{await manager.closeAll('fixture_complete');await rm(root,{recursive:true,force:true});});
 const conversationId=randomUUID(),scope={projectId:randomUUID(),agentId:randomUUID(),runId:randomUUID(),conversationId,owner:{version:1,kind:'chat',conversationId}};
 const opened=await manager.open(scope,undefined,'operator');
 const context={sessionId:opened.id,expectedControlEpoch:opened.controlEpoch};
 buffer.console('page','info','owned');
 assert.equal((await manager.operatorConsole(scope,context,{pageId:'page'})).entries[0].text,'owned');
 for(const changed of [{...context,sessionId:randomUUID()},{...context,expectedControlEpoch:context.expectedControlEpoch+1}]) {
  await assert.rejects(manager.operatorConsole(scope,changed,{pageId:'page'}));
  await assert.rejects(manager.operatorRecordingStart(scope,changed,'page'));
  await assert.rejects(manager.operatorRecordingStatus(scope,changed));
 }
 await assert.rejects(manager.operatorConsole(scope,context,{pageId:'unadmitted'}));
 await assert.rejects(manager.operatorConsole({...scope,runId:randomUUID()},context,{pageId:'page'}));
 assert.equal(queries,1,'rejected requests reached the driver');
 await assert.rejects(manager.operatorRecordingStart(scope,context,'sibling'));
 active='sibling';await assert.rejects(manager.operatorRecordingStart(scope,context,'page'),'driver active-page race must be checked inside the queue');active='page';
 const recording=await manager.operatorRecordingStart(scope,context,'page');
 assert.deepEqual((await manager.operatorRecordingStatus(scope,context)).recording,recording,'lost start response can be recovered without another start');
 buffer.frame('page','/9j/2Q==');
 await assert.rejects(manager.operatorRecordingStop(scope,context,'wrong-id'));
 const receipt=await manager.operatorRecordingStop(scope,context,recording.id);
 assert.equal(receipt.frames,1);assert.equal(published,1);
 assert.deepEqual((await manager.operatorRecordingStatus(scope,context)).artifact,receipt,'lost stop response recovers its original receipt');
 assert.deepEqual(await manager.operatorRecordingStop(scope,context,recording.id),receipt);assert.equal(published,1,'repeated exact stop published twice');
 await manager.setControl(scope,'agent',context.expectedControlEpoch);
 await assert.rejects(manager.operatorRecordingStatus(scope,context));
 await assert.rejects(manager.operatorRecordingStop(scope,context,recording.id));
});

test('operator shared browser console is available without a grant, but recording cannot fabricate artifact provenance',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'pbr-shared-observation-'));let alive=true,started=0;
 const manager=new BrowserSessionManager(root,async()=>({isAlive:()=>alive,close:async()=>{alive=false;},
  pages:async()=>({activePageId:'page',pages:[{pageId:'page',url:'about:blank',title:'Owned',active:true,isNew:false,closable:false}]}),
  cancelPendingFileChooser:async()=>{},consoleQuery:async()=>({entries:[],next:0,truncated:false}),recordingStart:async()=>{started++;}
 }),()=>{});
 t.after(async()=>{await manager.closeAll('fixture_complete');await rm(root,{recursive:true,force:true});});
 const conversationId=randomUUID(),scope={projectId:randomUUID(),agentId:chatBrowserOwnerId(conversationId),runId:`chat:v1:${conversationId}`,conversationId,owner:{version:1,kind:'chat',conversationId}};
 const opened=await manager.open(scope,undefined,'operator');const context={sessionId:opened.id,expectedControlEpoch:opened.controlEpoch};
 assert.equal((await manager.operatorConsole(scope,context,{pageId:'page'})).next,0);
 await assert.rejects(manager.operatorRecordingStart(scope,context,'page'),e=>e.code==='operator_recording_unavailable');assert.equal(started,0);
});

test('operator observation reports driver unavailability rather than silently opening another browser',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'pbr-no-observation-'));let alive=true,opens=0;
 const manager=new BrowserSessionManager(root,async()=>{opens++;return {isAlive:()=>alive,close:async()=>{alive=false;},
  pages:async()=>({activePageId:'page',pages:[{pageId:'page',url:'about:blank',title:'Owned',active:true,isNew:false,closable:false}]}),cancelPendingFileChooser:async()=>{}};},()=>{});
 t.after(async()=>{await manager.closeAll('fixture_complete');await rm(root,{recursive:true,force:true});});
 const scope={projectId:randomUUID(),agentId:randomUUID(),runId:randomUUID()};const opened=await manager.open(scope,undefined,'operator');
 const context={sessionId:opened.id,expectedControlEpoch:opened.controlEpoch};
 await assert.rejects(manager.operatorConsole(scope,context,{pageId:'page'}),e=>e.statusCode===409&&/unavailable/.test(e.message));
 await assert.rejects(manager.operatorRecordingStart(scope,context,'page'),e=>e.statusCode===409&&/unavailable/.test(e.message));
 assert.equal(opens,1);
});

test('Chrome fallback uses the exact Run and saved profile, preserves the last step and does not replay', async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { registerAgentRuntimeToolRoutes } = await import('../../apps/server/dist/routes/agent-runtime-tools.js');
  const { BrowserProfileAuthority } = await import('../../apps/server/dist/browser-profile-authority.js');
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-pine-fallback-'));
  const chat = { id: randomUUID(), projectId: randomUUID() };
  const chatKey = chatBrowserOwnerId(chat.id);
  const agent = { id: randomUUID(), projectId: chat.projectId, conversationId: chat.id };
  const profileWriter = new BrowserProfileAuthority(root);
  const profile = profileWriter.createProfile(chatKey, 'Synthetic Pine profile', chat.projectId);
  profileWriter.promoteSavedBrowser(chatKey, profile.id);
  profileWriter.setSavedBrowserAccess(chat.projectId, agent.id, true);
  profileWriter.close();
  const profiles = new BrowserProfileAuthority(root);
  assert.equal(profiles.savedBrowser().profileId, profile.id);
  assert.equal(profiles.hasSavedBrowserAccess(chat.projectId, agent.id), true);
  t.after(async () => { profiles.close(); await rm(root, { recursive: true, force: true }); });

  for (const mode of ['offline', 'stopped', 'silent', 'uncertain', 'scheduled', 'sign-in', 'operator-chrome', 'operator-fallback', 'next-fallback']) {
    const app = Fastify();
    const run = { runId: randomUUID(), conversationId: chat.id, messageCapability: 'fixture-capability' };
    const grant = { agentId: agent.id, runId: run.runId };
    if (mode === 'operator-chrome') grant.browser = 'chrome';
    if (mode === 'operator-fallback') grant.browser = 'chrome_with_pine_fallback';
    const grants = new Map(['scheduled', 'next-fallback'].includes(mode) ? [] : [[chatKey, grant]]);
    let chrome = mode === 'scheduled' ? undefined : { id: randomUUID(), status: 'ready', location: 'local', localActionUncertain: false, activePageId: '7', controlEpoch: 2, pages: [] };
    if (mode === 'next-fallback') chrome.nextRunAgentId = agent.id;
    let pine;
    const pineKey = 'project-browser:saved-browser';
    const calls = [];
    const manager = {
      get: id => id === chatKey ? chrome : pine,
      nextRunBrowser: (_scope, id, runId, conversationId) =>
        mode === 'next-fallback' && id === agent.id && runId === run.runId && conversationId === chat.id
          ? 'chrome_with_pine_fallback' : undefined,
      claimNextRun: async scope => {
        if (mode !== 'next-fallback' || scope.agentId !== chatKey || !chrome.nextRunAgentId) return false;
        delete chrome.nextRunAgentId;
        return true;
      },
      open: async scope => {
        if (scope.agentId === chatKey) return chrome;
        assert.equal(profiles.description(scope).profileId, profile.id);
        calls.push('open-pine');
        return pine ??= { id: randomUUID(), status: 'ready', location: 'hosted', profileId: profile.id,
          privateSignIn: mode === 'sign-in', controlOwner: 'operator', controlEpoch: 1, pages: [], activePageId: 'pine-tab' };
      },
      setControl: async (scope, owner) => { assert.equal(scope.agentId, pineKey); pine.controlOwner = owner; return pine; },
      inspect: async scope => { calls.push(`inspect:${scope.agentId}`); return 'synthetic observation'; },
      act: async scope => { calls.push(`act:${scope.agentId}`); return scope.agentId === chatKey ? chrome : pine; },
    };
    const capability = { agentId: agent.id, conversationId: chat.id,
      availableToolNames: ['open','act','inspect'].map(op => 'ponderosa_browser_' + op) };
    const scope = (owner, current) => owner === 'saved-browser' ? {
      projectId: owner, agentId: pineKey, runId: 'project:saved-browser', owner: { kind: 'saved', version: 1 },
      actorRunId: current?.runId,
    } : {
      projectId: chat.projectId, agentId: chatKey, runId: 'chat-scope', owner: { kind: 'chat', conversationId: chat.id, version: 1 },
      actorRunId: current?.runId,
    };
    registerAgentRuntimeToolRoutes(app, {
      assets: { pendingGeneratedArtifactImports: () => [] },
      store: { getAgent: id => id === agent.id ? agent : undefined, getConversation: id => id === chat.id ? chat : undefined },
      agentMessageCapabilities: new Map([['fixture-capability', capability]]), activeRuns: new Map([[agent.id, run]]),
      capabilityOwnsAuthoritativeRun: (provided, active) => provided === capability && active === run,
      browserSessions: { get: () => undefined }, projectBrowserSessions: manager, browserProfiles: profiles,
      projectBrowserGrants: grants, deletingProjectIds: new Set(), deletingAgentIds: new Set(), deletingConversationIds: new Set(),
      projectBrowserScope: scope,
    });
    const invoke = (payload, token = 'fixture-capability') => app.inject({ path: '/api/agent-browser', method: 'POST',
      headers: { authorization: 'Bearer ' + token }, payload });
    try {
      assert.equal((await invoke({ operation: 'open', browser: 'pine' }, 'foreign')).statusCode, 401);
      if (mode === 'operator-chrome') {
        assert.equal((await invoke({ operation: 'open', browser: 'pine' })).json().code, 'browser_selection_conflict');
      }
      const browser = mode === 'scheduled' ? 'pine' : ['operator-fallback', 'next-fallback'].includes(mode) ? undefined : 'chrome_with_pine_fallback';
      const opened = await invoke({ operation: 'open', browser });
      assert.equal(opened.statusCode, 200, opened.body);
      if (mode === 'next-fallback') assert.equal(grants.get(chatKey).browser, 'chrome_with_pine_fallback');
      if (mode === 'scheduled') {
        assert.equal(opened.json().session.profileId, profile.id);
        assert.equal(grants.get('saved-browser').runId, run.runId);
        assert.ok(calls.includes('open-pine'));
        continue;
      }
      if (mode === 'offline') {
        assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button',
          page_id: '7', attempt_id: 'earlier-step', consequence: 'submission' })).statusCode, 200);
      }
      assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button',
        page_id: '7', attempt_id: 'known-step', consequence: 'submission' })).statusCode, 200);
      chrome = { ...chrome, status: 'failed', localDisconnectReason: mode === 'stopped' ? 'stopped' : 'offline',
        localFallbackEligible: ['offline', 'sign-in', 'operator-chrome', 'operator-fallback', 'next-fallback'].includes(mode), localActionUncertain: mode === 'uncertain' };
      const result = await invoke({ operation: 'act', action: 'click', selector: 'button', attempt_id: 'never-replay' });
      assert.equal(result.statusCode, 409, result.body);
      assert.ok(!calls.includes(`act:${pineKey}`));
      if (['offline', 'operator-fallback', 'next-fallback'].includes(mode)) {
        assert.deepEqual(result.json().lastConfirmed, { operation: 'act', pageId: '7', attemptId: 'known-step' });
        assert.equal(grants.get('saved-browser').runId, run.runId);
        assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button' })).statusCode, 409);
        assert.equal((await invoke({ operation: 'inspect' })).statusCode, 200);
        assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button', attempt_id: 'known-step' })).statusCode, 409);
        if (mode === 'offline') {
          assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button',
            page_id: '7', attempt_id: 'earlier-step', consequence: 'submission' })).statusCode, 409);
        }
        assert.equal((await invoke({ operation: 'act', action: 'click', selector: 'button' })).statusCode, 200);
        assert.equal(calls.filter(call => call === `act:${pineKey}`).length, 1);
      } else {
        assert.equal(grants.has('saved-browser'), false);
        if (mode !== 'sign-in') assert.ok(!calls.includes('open-pine'));
      }
    } finally { await app.close(); }
  }
});

test('operator Chrome mode follows only the exact current or next Run grant', async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { registerBrowserRoutes } = await import('../../apps/server/dist/routes/browsers.js');
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-chrome-mode-'));
  const app = Fastify(), grants = new Map();
  const conversationId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
  const ownerId = chatBrowserOwnerId(conversationId);
  const scope = { projectId: randomUUID(), agentId: ownerId, conversationId, runId: 'chat-scope',
    owner: { kind: 'chat', conversationId, version: 1 } };
  let controller;
  const driver = {
    isAlive: () => true, close: async () => {}, cancelPendingFileChooser: async () => {},
    pages: async () => ({ activePageId: '', pages: [] }),
    pageInfo: async () => ({ url: 'about:blank', title: '' }),
  };
  const manager = new BrowserSessionManager(root, async () => driver, () => {});
  t.after(async () => {
    await app.close();
    await manager.closeAll('fixture_shutdown');
    await rm(root, { recursive: true, force: true });
  });
  registerBrowserRoutes(app, {
    browserProfiles: { savedBrowser: () => undefined },
    projectBrowserSessions: manager, browserSessions: manager, liveSseClosures: new Set(),
    projectExists: id => id === ownerId, agentExists: (id, agent) => id === ownerId && agent === agentId,
    projectDeletionInProgress: () => false, agentDeletionInProgress: () => false,
    projectBrowserScope: id => {
      if (id === 'saved-browser') return { agentId: 'saved-browser' };
      assert.equal(id, ownerId);
      return scope;
    },
    projectBrowserDto: (_id, session) => session,
    getProjectBrowserGrant: id => grants.get(id),
    setProjectBrowserGrant: (id, grant) => grants.set(id, grant),
    deleteProjectBrowserGrant: id => grants.delete(id),
    activeProjectBrowserController: () => controller,
  });
  const open = await manager.open(scope, undefined, 'operator', async () => driver);
  const control = (epoch, browser) => app.inject({ method: 'PUT', url: `/api/projects/${ownerId}/browser/control`,
    payload: { owner: 'agent', expectedControlEpoch: epoch, agentId, currentOrNext: true, browser } });
  assert.equal((await control(open.controlEpoch, 'pine')).statusCode, 400);
  const queued = await control(open.controlEpoch, 'chrome_with_pine_fallback');
  assert.equal(queued.statusCode, 200, queued.body);
  assert.equal(queued.json().nextRunAgentId, agentId);
  assert.equal(manager.nextRunBrowser(scope, agentId, runId, conversationId), undefined, 'unbound mode is not a Run grant');
  manager.bindNextRun(scope, agentId, runId, conversationId);
  assert.equal(manager.nextRunBrowser(scope, agentId, runId, conversationId), 'chrome_with_pine_fallback');
  assert.equal(manager.nextRunBrowser(scope, agentId, randomUUID(), conversationId), undefined);
  assert.equal(manager.nextRunBrowser(scope, agentId, runId, randomUUID()), undefined);
  manager.expireNextRun(scope, agentId, runId);
  assert.equal(manager.nextRunBrowser(scope), undefined);
  controller = { grant: { agentId, runId }, privateScope: () => undefined };
  const active = await control(queued.json().controlEpoch, 'chrome');
  assert.equal(active.statusCode, 200, active.body);
  assert.deepEqual(grants.get(ownerId), { agentId, runId, browser: 'chrome' });
  assert.equal((await control(queued.json().controlEpoch, 'chrome_with_pine_fallback')).statusCode, 409);
  assert.deepEqual(grants.get(ownerId), { agentId, runId, browser: 'chrome' });
});

test('Chrome effects are never repeated when acknowledgement or a post-dispatch read fails', { timeout: 20000 }, async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { LocalBrowserHub } = await import('../../apps/server/dist/local-browser-hub.js');
  const { registerAgentRuntimeToolRoutes } = await import('../../apps/server/dist/routes/agent-runtime-tools.js');

  for (const failure of ['ack', 'info', 'fence', 'stop', 'inspect', 'frame', 'preflight', 'trailing-move', 'malformed-marker']) await t.test(failure, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'pbr-reconcile-'));
    const app = Fastify(), hub = new LocalBrowserHub();
    const chat = { id: randomUUID(), projectId: randomUUID() };
    const agent = { id: randomUUID(), projectId: chat.projectId, conversationId: chat.id };
    const run = { runId: randomUUID(), conversationId: chat.id, messageCapability: 'fixture' };
    const ownerId = chatBrowserOwnerId(chat.id);
    const scope = { projectId: chat.projectId, agentId: ownerId, runId: 'chat-scope', conversationId: chat.id,
      owner: { kind: 'chat', conversationId: chat.id, version: 1 } };
    const grant = { agentId: agent.id, runId: run.runId, browser: 'chrome_with_pine_fallback' };
    const grants = new Map([[ownerId, grant]]);
    const transport = hub.claim(hub.pairing(ownerId, undefined, undefined, true).code, {
      instanceId: randomUUID(), url: 'about:blank', title: 'Chrome', paused: true,
    });
    const { id } = transport.connection, token = transport.token;
    hub.state(id, token, false, 1, true);
    const audit = [];
    let effects = 0, pineChecks = 0;
    const manager = new BrowserSessionManager(root, async () => { throw new Error('Unexpected Pine launch'); }, (_scope, event) => audit.push(event));
    t.after(async () => {
      const connection = hub.list(ownerId).find(connection => connection.id === id);
      if (connection?.connected && connection.shareAllWindows) hub.detached(id, token, 'stopped');
      await app.close();
      await manager.closeAll('fixture_shutdown');
      await rm(root, { recursive: true, force: true });
    });
    const capability = { agentId: agent.id, conversationId: chat.id, availableToolNames: ['open', 'act', 'inspect'].map(name => 'ponderosa_browser_' + name) };
    registerAgentRuntimeToolRoutes(app, {
      assets: { pendingGeneratedArtifactImports: () => [] },
      store: { getAgent: () => agent, getConversation: () => chat },
      agentMessageCapabilities: new Map([['fixture', capability]]), activeRuns: new Map([[agent.id, run]]),
      capabilityOwnsAuthoritativeRun: (provided, active) => provided === capability && active === run,
      browserSessions: manager, projectBrowserSessions: manager,
      browserProfiles: { hasSavedBrowserAccess: () => { pineChecks++; return false; } },
      projectBrowserGrants: grants, deletingProjectIds: new Set(), deletingAgentIds: new Set(), deletingConversationIds: new Set(),
      projectBrowserScope: id => id === ownerId ? scope : { agentId: 'saved-browser' },
    });
    const invoke = payload => app.inject({ method: 'POST', path: '/api/agent-browser', headers: { authorization: 'Bearer fixture' }, payload });
    let windowId = '9';
    const command = async action => {
      const pending = await hub.poll(id, token);
      assert.equal(pending?.action, action);
      if (['click', 'inspect', 'info', 'capture'].includes(action)) {
        assert.equal(pending.args.pageId, '7');
        assert.equal(pending.args.windowId, windowId);
      }
      return pending.id;
    };
    const send = async (action, value, failed = false) => hub.result(id, token, await command(action), value, failed);
    const page = { pageId: '7', windowId: '9', url: 'https://fixture.invalid', title: 'Synthetic' };
    const pages = { activePageId: '7', pages: [page] };
    const info = { ...page, width: 1280, height: 720 };
    const opening = manager.open(scope, undefined, 'agent', hub.factory(ownerId, id));
    await send('pages', pages);
    await opening;
    const open = invoke({ operation: 'open' });
    await send('inspect', 'Synthetic');
    await send('info', info);
    assert.equal((await open).statusCode, 200);

    const attempt = { operation: 'act', action: 'click', selector: 'button', attempt_id: 'applied-once', consequence: 'other' };
    let act = invoke(attempt);
    let clickId = await command('click');
    const moved = { targetMovedBeforeDispatch: true };
    if (failure === 'preflight') {
      hub.result(id, token, clickId, moved, true);
      const refused = await act;
      assert.equal(refused.statusCode, 409);
      assert.equal(refused.json().code, 'chrome_target_moved');
      assert.equal(manager.get(ownerId).localActionUncertain, false);
      assert.equal(audit.some(event => event.attemptId === attempt.attempt_id), false);
      windowId = '10';
      const refresh = manager.refreshLocalPages(scope);
      await send('pages', { activePageId: '7', pages: [{ ...page, windowId }] });
      const refreshed = await refresh;
      assert.equal(refreshed.activePageId, '7');
      assert.equal(refreshed.pages[0].windowId, '10');
      act = invoke(attempt);
      clickId = await command('click');
    }
    effects++;
    if (failure === 'malformed-marker') hub.result(id, token, clickId, { ...moved, extra: true }, true);
    else if (failure !== 'ack') hub.result(id, token, clickId, {}, false);
    if (failure === 'info' || failure === 'fence' || failure === 'stop') {
      const infoId = await command('info');
      if (failure === 'fence') hub.result(id, token, infoId, info, false);
    }
    if (failure === 'stop') hub.state(id, token, true, 2, false);
    else if (['inspect', 'frame', 'preflight'].includes(failure)) {
      await send('info', { ...info, windowId });
      await send('inspect', 'Synthetic', failure === 'inspect');
      if (failure !== 'inspect') await send('info', { ...info, windowId });
    } else if (failure === 'trailing-move') await send('info', moved, true);
    else if (failure !== 'malformed-marker') hub.detached(id, token, 'offline');

    const response = await act;
    const confirmed = ['inspect', 'frame', 'preflight'].includes(failure);
    assert.equal(response.statusCode, confirmed ? 200 : 409, response.body);
    if (failure === 'inspect') assert.equal(response.json().outcome, 'confirmed');
    if (!confirmed) {
      assert.match(response.json().nextAction, /verify the action outcome/i);
      assert.equal(response.json().uncertainAttemptId, attempt.attempt_id);
      assert.equal(manager.get(ownerId).localActionUncertain, true);
      assert.notEqual(manager.get(ownerId).localFallbackEligible, true);
    }
    if (failure === 'frame') {
      const frame = manager.captureFrame(scope, '7');
      const rejected = assert.rejects(frame, error => error.code === 'chrome_capture_unavailable');
      await send('pages', pages);
      await send('info', info);
      await send('capture', { captureUnavailable: true }, true);
      await rejected;
      assert.equal(manager.get(ownerId).localActionUncertain, false);
    }
    const replay = await invoke(attempt);
    assert.equal(replay.statusCode, 409, replay.body);
    assert.match(replay.json().error, /already issued/);
    if (!confirmed) {
      const next = await invoke({ ...attempt, attempt_id: 'unreconciled-next' });
      assert.equal(next.statusCode, 409, next.body);
      assert.match(next.json().nextAction, /verify the action outcome/i);
    }
    const attemptEvents = audit.filter(event => event.type === 'browser_action' && event.attemptId === attempt.attempt_id);
    assert.equal(attemptEvents.length, 1);
    assert.equal(attemptEvents[0].outcome, confirmed ? undefined : 'uncertain');
    assert.equal(pineChecks, 0);
    assert.equal(effects, 1);
    assert.equal(grants.get(ownerId), grant);
  });
});

test('operator exact close cleans only the matching disposable Chat browser without a Run', async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { registerBrowserRoutes } = await import('../../apps/server/dist/routes/browsers.js');
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-exact-close-'));
  const app = Fastify(), grants = new Map(), scopes = new Map(), drivers = [];
  const manager = new BrowserSessionManager(root, async () => {
    const driver = {
      closed: false,
      isAlive: () => !driver.closed,
      close: async () => { driver.closed = true; },
      cancelPendingFileChooser: async () => {},
      pages: async () => ({ activePageId: '', pages: [] }),
      pageInfo: async () => ({ url: 'about:blank', title: '' }),
    };
    drivers.push(driver);
    return driver;
  }, () => {});
  t.after(async () => {
    await app.close();
    await manager.closeAll('fixture_shutdown');
    await rm(root, { recursive: true, force: true });
  });
  const chat = () => {
    const conversationId = randomUUID();
    const agentId = chatBrowserOwnerId(conversationId);
    const scope = { projectId: randomUUID(), agentId, conversationId, runId: 'chat-scope',
      owner: { kind: 'chat', conversationId, version: 1 } };
    scopes.set(agentId, scope);
    return scope;
  };
  const target = chat(), sibling = chat(), unopened = chat();
  registerBrowserRoutes(app, {
    browserProfiles: { savedBrowser: () => undefined },
    browserSessions: manager, projectBrowserSessions: manager, liveSseClosures: new Set(),
    projectExists: id => scopes.has(id), projectDeletionInProgress: () => false,
    projectBrowserScope: id => scopes.get(id),
    projectBrowserDto: (_id, session) => session,
    getProjectBrowserGrant: id => grants.get(id),
    deleteProjectBrowserGrant: id => grants.delete(id),
  });
  const close = (scope, sessionId, expectedControlEpoch) => app.inject({
    method: 'POST', url: `/api/projects/${scope.agentId}/browser/close`,
    payload: { sessionId, expectedControlEpoch },
  });
  assert.equal((await close(unopened, randomUUID(), 1)).statusCode, 404);
  assert.equal(drivers.length, 0);
  const first = await manager.open(target, undefined, 'operator');
  const other = await manager.open(sibling, undefined, 'operator');
  assert.equal((await close(target, first.id)).statusCode, 400);
  assert.equal((await close(sibling, first.id, first.controlEpoch)).statusCode, 409);
  const grant = { agentId: randomUUID(), runId: randomUUID() };
  grants.set(target.agentId, grant);
  const staleEpoch = await close(target, first.id, first.controlEpoch + 1);
  assert.equal(staleEpoch.statusCode, 409);
  assert.equal(staleEpoch.json().code, 'browser_close_conflict');
  assert.equal(grants.get(target.agentId), grant);
  assert.equal(manager.get(target.agentId).controlEpoch, first.controlEpoch);
  assert.equal(drivers[0].closed, false);

  const matched = await close(target, first.id, first.controlEpoch);
  assert.equal(matched.statusCode, 200, matched.body);
  assert.equal(matched.json().status, 'closed');
  assert.equal(drivers[0].closed, true);
  assert.equal(grants.has(target.agentId), false);
  assert.equal(drivers[1].closed, false);
  assert.equal(manager.get(sibling.agentId).id, other.id);

  const replacement = await manager.open(target, undefined, 'operator');
  assert.notEqual(replacement.id, first.id);
  assert.equal((await close(target, first.id, replacement.controlEpoch)).statusCode, 409);
  assert.equal(manager.get(target.agentId).id, replacement.id);
  assert.equal(manager.get(target.agentId).status, 'ready');
  assert.equal(drivers[2].closed, false);
  assert.equal(grants.has(target.agentId), false);
  assert.equal(drivers.length, 3);
});

test('retained Agent browser bearer is fenced before a Decision, grant or transport call when managed browsing is off', { timeout: 30_000 }, async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { AgentStore, WorkspaceStore } = await import('../../packages/agents/dist/index.js');
  const { createBrowserAuthority } = await import('../../apps/server/dist/browser-authority.js');
  const { readInstallationManagedBrowserPolicy } = await import('../../apps/server/dist/managed-browser-policy.js');
  const { registerAgentRuntimeToolRoutes } = await import('../../apps/server/dist/routes/agent-runtime-tools.js');
  const root = await mkdtemp(path.join(tmpdir(), 'pbr-agent-bearer-'));
  const store = new AgentStore(root);
  const workspace = new WorkspaceStore(root);
  const apps = [], authorities = [];
  t.after(async () => {
    try {
      for (const app of apps) await app.close();
      for (const authority of authorities) authority.browserProfiles.close();
      workspace.close();
      store.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  const project = store.createProject({ label: 'Inert bearer fixture', hostPath: root, defaultEngine: 'codex' });
  const chat = store.createConversation(project.id, { title: 'Inert Chat' });
  const agent = store.createAgent(project.id, { title: 'Fixture Agent', engine: 'codex', conversationId: chat.id });
  const chatKey = chatBrowserOwnerId(chat.id);
  const token = 'retained-fixture-bearer';
  const run = { runId: randomUUID(), conversationId: chat.id, messageCapability: token };
  const capability = { agentId: agent.id, conversationId: chat.id, runId: run.runId,
    availableToolNames: ['ponderosa_browser_open', 'ponderosa_browser_inspect', 'ponderosa_browser_close'] };
  const chrome = { id: randomUUID(), location: 'local', status: 'ready', nextRunAgentId: agent.id, localActionUncertain: false };
  const grants = new Map([['unrelated-chat', { agentId: 'unrelated-agent', runId: 'unrelated-run' }]]);
  const calls = [];
  function mount(mode) {
    const managedBrowserPolicy = readInstallationManagedBrowserPolicy(mode);
    const app = Fastify();
    const authority = createBrowserAuthority({ dataDir: root, store, assets: {}, activeRuns: new Map(),
      publish() {}, logWarn() {}, managedBrowserPolicy, assertRecoveredBeforeOpen() {}, async verifyManagedBrowserBroker() {},
      driverFactory: async () => { calls.push('launch'); throw new Error('Inert launch refused'); } });
    apps.push(app);
    authorities.push(authority);
    const { browserProfiles } = authority;
    registerAgentRuntimeToolRoutes(app, {
      assets: { pendingGeneratedArtifactImports: () => [] },
      ...authority, store, workspace, publishWorkspaceSince: () => calls.push('publish Decision'),
      agentMessageCapabilities: new Map([[token, capability]]), activeRuns: new Map([[agent.id, run]]),
      capabilityOwnsAuthoritativeRun: (provided, active) => provided === capability && active === run,
      projectBrowserGrants: grants, deletingProjectIds: new Set(), deletingAgentIds: new Set(), deletingConversationIds: new Set(),
      projectBrowserScope: owner => {
        calls.push('browser scope');
        return { agentId: owner, projectId: project.id };
      },
      projectBrowserSessions: {
        get: id => { calls.push('browser read'); return id === chatKey ? chrome : undefined; },
        nextRunBrowser: () => undefined,
        claimNextRun: async () => { calls.push('Chrome claim'); return true; },
        open: async () => { calls.push('broker open'); throw new Error('Inert broker refused'); },
      },
    });
    const invoke = (payload, bearer = token) => app.inject({
      method: 'POST', url: '/api/agent-browser', headers: { authorization: `Bearer ${bearer}` }, payload,
    });
    return { invoke, browserProfiles };
  }

  const off = mount('off');
  const profile = off.browserProfiles.createProfile(chatKey, 'Synthetic saved profile', project.id);
  off.browserProfiles.promoteSavedBrowser(chatKey, profile.id);
  const snapshot = () => ({
    cursor: workspace.cursor(),
    decisions: workspace.listDecisions(),
    grants: [...grants],
    savedAccess: off.browserProfiles.savedBrowserAccess(project.id),
    approvalIntents: store.sqlite.prepare('SELECT * FROM saved_browser_approval_intents').all(),
    chrome,
  });
  const before = structuredClone(snapshot());
  assert.equal((await off.invoke({ operation: 'open', browser: 'saved' }, 'invalid')).statusCode, 401);
  assert.equal((await off.invoke({ operation: 'screenshot' })).statusCode, 403);
  capability.conversationId = 'different-chat';
  assert.equal((await off.invoke({ operation: 'open', browser: 'saved' })).statusCode, 403);
  capability.conversationId = chat.id;

  for (const payload of [
    { operation: 'open', browser: 'saved' }, { operation: 'open', browser: 'temporary' },
    { operation: 'open', browser: 'chrome' }, { operation: 'open', browser: 'chrome_with_pine_fallback' },
    { operation: 'open', browser: 'pine' }, { operation: 'inspect' }, { operation: 'close' },
  ]) {
    const response = await off.invoke(payload);
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.json().code, 'managed_browser_disabled');
  }
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(calls, []);

  const enabled = mount('on');
  const response = await enabled.invoke({ operation: 'open', browser: 'saved' });
  assert.equal(response.statusCode, 202, response.body);
  assert.equal(response.json().code, 'saved_browser_permission_pending');
  const [decision] = workspace.listDecisions();
  assert.equal(decision.id, response.json().decisionId);
  assert.equal(decision.approvalScope.profileId, profile.id);
  assert.deepEqual([...grants], before.grants);
  assert.deepEqual(off.browserProfiles.savedBrowserAccess(project.id), []);
  assert.ok(calls.includes('publish Decision'));
  assert.ok(!calls.includes('Chrome claim') && !calls.includes('broker open') && !calls.includes('launch'));
});
