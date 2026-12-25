import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SteeringAuthorityChangedError } from '../../packages/engines/dist/steering-preflight.js';
import { ClaudeStreamSession } from '../../packages/engines/dist/claude-stream-session.js';
import { CodexAppServerSession } from '../../packages/engines/dist/codex-app-server.js';
import { invokeProviderSteer } from '../../apps/server/dist/provider-session-success.js';
import { providerSessionFacade } from '../../apps/server/dist/provider-session-facade.js';

const input = assertCurrent => ({ prompt:'Follow the later human instruction',kind:'user_message',clientMessageId:'fixture',assertCurrent });
const failAt = n => { let seen=0; return () => { if (++seen===n) throw new SteeringAuthorityChangedError('revoked authority'); }; };

function claude(write) {
  const session=Object.create(ClaudeStreamSession.prototype);
  Object.assign(session,{closed:false,active:true,historyActive:false,fileHistory:{uncertain:false},
    controls:{uncertain:false},opts:{},engineAgentId:'fixture',contextObservations:{submit(){}},
    writeInputFrame:write});
  return session;
}

async function codex() {
  const dir=mkdtempSync(path.join(tmpdir(),'steer-prewrite-'));
  const calls=[];
  const rpc={processIdentity:undefined,request:async(method,params)=>{
    calls.push({method,params});
    return method==='turn/steer' ? {turnId:'turn'} : {turn:{id:'turn'}};
  }};
  const session=new CodexAppServerSession('thread',rpc,dir,false,[],'model',[],undefined,'fixture');
  await session.startTurn({prompt:'Original work',kind:'user_message'});
  calls.length=0;
  return {session,calls,dispose:()=>rmSync(dir,{recursive:true,force:true})};
}

test('Claude rejects each revoked host fence before writing a steering frame',async()=>{
  for(const failedCheck of [1,2]){
    const writes=[];const runtime=claude(async frame=>writes.push(frame));
    const result=await invokeProviderSteer(providerSessionFacade({...runtime,
      engineAgentId:'fixture',isAlive:()=>true,close:async()=>{},startTurn:async()=>({turnId:'turn'}),
      steer:runtime.steer.bind(runtime),interrupt:async()=>{},events:{async *[Symbol.asyncIterator]() {}}}),input(failAt(failedCheck)));
    assert.equal(result.status,'not_active');assert.equal(writes.length,0);
  }
});

test('Codex rejects each revoked host fence before the steering RPC',async()=>{
  for(const failedCheck of [1,2,3]){
    const f=await codex();
    try {
      const result=await f.session.steer(input(failAt(failedCheck)));
      assert.equal(result.status,'not_active');assert.deepEqual(f.calls,[]);
    } finally {f.dispose();}
  }
});

test('a failure after steering transport starts remains ambiguous',async()=>{
  let writes=0;
  const runtime=claude(async()=>{writes++;throw Error('transport outcome unknown');});
  await assert.rejects(runtime.steer(input(()=>{})),/transport outcome unknown/);
  assert.equal(writes,1);
  const f=await codex();
  try {
    f.session.rpc.request=async(method)=>{if(method==='turn/steer'){f.calls.push({method});throw Error('RPC outcome unknown');}return {};};
    await assert.rejects(f.session.steer(input(()=>{})),/RPC outcome unknown/);
    assert.deepEqual(f.calls.map(x=>x.method),['turn/steer']);
  } finally {f.dispose();}
});

test('a custom adapter throwing the host callback after an effect is not treated as a known refusal',async()=>{
  let writes=0;
  const runtime={engineAgentId:'fixture',isAlive:()=>true,close:async()=>{},startTurn:async()=>({turnId:'turn'}),
    steer:async turn=>{writes++;turn.assertCurrent();return {status:'accepted'};},
    interrupt:async()=>{},events:{async *[Symbol.asyncIterator]() {}}};
  await assert.rejects(invokeProviderSteer(providerSessionFacade(runtime),input(()=>{throw new SteeringAuthorityChangedError('revoked');})));
  assert.equal(writes,1);
});

test('an unrelated host validation failure is not classified as a known refusal',async()=>{
  const runtime=claude(async()=>assert.fail('must not submit'));
  await assert.rejects(runtime.steer(input(()=>{throw Error('attachment is missing');})),/attachment is missing/);
  const f=await codex();
  try {
    await assert.rejects(f.session.steer(input(()=>{throw Error('database unavailable');})),/database unavailable/);
    assert.deepEqual(f.calls,[]);
  } finally {f.dispose();}
});

test('Codex rejects late opening changes even with an otherwise valid lease', async () => {
  const f = await codex();
  try {
    f.session.isAlive = () => true;
    assert.equal(f.session.activeSteeringTurn(), 'turn');
    f.session.validateBillingMode = async () => { f.session.activeTurnId = 'successor'; };
    const result = await f.session.steer({ ...input(() => {}), expectedOpeningTurnId: 'turn' });
    assert.equal(result.status, 'not_active');
    assert.deepEqual(f.calls, []);
    assert.equal(f.session.activeSteeringTurn(), undefined);
  } finally { f.dispose(); }
});

test('Claude steering requires the matching opening echo on the active stream', async () => {
  const writes = [];
  const runtime = claude(async frame => writes.push(frame));
  runtime.isAlive = () => true;
  runtime.activeInputId = 'opening';
  runtime.attestedInputId = 'previous';
  const steering = { ...input(() => {}), expectedOpeningTurnId: 'opening' };
  assert.equal((await runtime.steer(steering)).status, 'not_active');
  assert.equal(writes.length, 0);
  runtime.attestedInputId = 'opening';
  assert.equal(runtime.activeSteeringTurn(), 'opening');
  assert.equal(writes.length, 0);
});

test('Codex refuses an account update after read and before steering writes', async () => {
  const f = await codex();
  try {
    f.session.isAlive = () => true;
    f.session.expectedBillingMode = 'subscription';
    f.session.rpc.request = async (method) => {
      f.calls.push(method);
      return { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' } };
    };
    let checks = 0;
    let submitted = false;
    const result = await f.session.steer({
      ...input(() => {
        if (++checks === 3) f.session.observeNotification({ method: 'account/updated' });
      }),
      expectedOpeningTurnId: 'turn',
      beforeSubmit: () => { submitted = true; },
    });
    assert.equal(result.status, 'not_active');
    assert.equal(result.deliveryEvidence, 'not_written');
    assert.equal(submitted, false);
    assert.deepEqual(f.calls, ['account/read']);
  } finally { f.dispose(); }
});

for (const transition of ['host fence revoked', 'native opening replaced']) {
  test(`Claude blocks a post-marker steering write: ${transition}`, async () => {
    const writes = [];
    const runtime = claude(ClaudeStreamSession.prototype.writeInputFrame);
    runtime.child = { stdin: { write: (line, done) => { writes.push(JSON.parse(line)); done(); } } };
    runtime.isAlive = () => true;
    runtime.activeInputId = runtime.attestedInputId = 'opening';
    let markers = 0;
    let revoked = false;
    const result = runtime.steer({
      ...input(() => {
        if (revoked) throw new SteeringAuthorityChangedError('revoked after marker');
      }),
      expectedOpeningTurnId: 'opening',
      beforeSubmit: () => {
        markers++;
        if (transition === 'host fence revoked') revoked = true;
        else runtime.activeInputId = runtime.attestedInputId = 'successor';
      },
      onVerifiedInput: () => assert.fail('No input receipt may commit'),
    });
    const observed = result.catch(error => error);
    // Let a refused write settle. Expire any unexpected write without waiting for a real echo.
    await new Promise(resolve => setImmediate(resolve));
    runtime.steeringInput?.expire();
    const outcome = await observed;
    assert.equal(markers, 1);
    assert.equal(writes.length, 0);
    assert.match(outcome.message, /revoked after marker|acknowledged opening ended/);
  });
}

for (const echo of ['matching', 'wrong input', 'wrong session', 'missing']) {
  test(`Claude steering requires the exact provider echo, including ${echo}`, async () => {
    const frames = [];
    const runtime = claude(ClaudeStreamSession.prototype.writeInputFrame);
    runtime.child = { stdin: { write: (line, done) => { frames.push(JSON.parse(line)); done(); } } };
    runtime.isAlive = () => true;
    runtime.activeInputId = runtime.attestedInputId = 'opening';
    let commits = 0;
    let markers = 0;
    const result = runtime.steer({
      ...input(() => assert.equal(runtime.activeSteeringTurn(), 'opening')),
      expectedOpeningTurnId: 'opening',
      beforeSubmit: () => { markers++; },
      onVerifiedInput: () => { commits++; },
    });
    const settled = result.then(row => row.status, () => 'unconfirmed');
    assert.equal(markers, 1);
    assert.equal(frames.length, 1);
    assert.equal(commits, 0, 'A local stdin callback is insufficient');
    if (echo !== 'missing') {
      const observed = { ...frames[0], isReplay: true, parent_tool_use_id: null };
      if (echo === 'wrong input') observed.uuid = 'another-injection';
      if (echo === 'wrong session') observed.session_id = 'previous-stream';
      async function* stream() { yield JSON.stringify(observed) + '\n'; }
      for await (const _frame of runtime.mediaReplayFraming().parse(stream())) {}
    }
    if (echo === 'matching') {
      assert.equal(await settled, 'accepted');
      assert.equal(commits, 1);
    } else {
      assert.equal(commits, 0);
      runtime.steeringInput.expire();
      assert.equal(await settled, 'unconfirmed');
    }
  });
}

test('Codex preserves uncertainty when an RPC error only mentions the expected turn', async () => {
  const f = await codex();
  try {
    f.session.rpc.request = async () => {
      throw Object.assign(Error('could not confirm expectedTurnId'), {
        rpcError: { message: 'could not confirm expectedTurnId after submission' },
      });
    };
    await assert.rejects(f.session.steer(input(() => {})), /could not confirm/);
    assert.equal(f.session.activeTurnId, 'turn');

    f.session.rpc.request = async () => {
      throw Object.assign(Error('review is active'), {
        rpcError: { code: -32600, message: 'cannot steer a review turn',
          data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } } },
      });
    };
    assert.equal((await f.session.steer(input(() => {}))).deliveryEvidence, 'rejected');
  } finally { f.dispose(); }
});

for (const revocation of ['account recheck', 'turn replacement']) {
  test(`Codex holds the durable marker with zero writes after ${revocation}`, async () => {
    const f = await codex();
    try {
      let generation = 0;
      const request = f.session.rpc.request;
      f.session.isAlive = () => true;
      f.session.rpc.request = async (method, params) => method === 'account/read'
        ? (f.calls.push({ method }), { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'plus' } })
        : request(method, params);
      let marked = false;
      await assert.rejects(f.session.steer({
        ...input(() => {}),
        expectedOpeningTurnId: 'turn',
        codexAccountBoundary: { prepared: generation, current: () => generation },
        beforeSubmit: () => {
          marked = true;
          if (revocation === 'account recheck') generation++;
          else f.session.activeTurnId = 'successor';
        },
      }), revocation === 'account recheck' ? /account changed/ : /opening ended/);
      assert.equal(marked, true);
      assert.deepEqual(f.calls.map(call => call.method), ['account/read']);
    } finally { f.dispose(); }
  });
}

for (const refusal of [
  { message: 'no active turn to steer', status: 'turn_ended' },
  { message: 'cannot steer a review turn', status: 'not_steerable',
    data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'review' } } } },
]) {
  test(`Codex requires the no-submission protocol code for ${refusal.status}`, async () => {
    const f = await codex();
    try {
      const { status, ...payload } = refusal;
      let writes = 0;
      let code = -32603;
      f.session.rpc.request = async method => {
        assert.equal(method, 'turn/steer');
        writes++;
        throw Object.assign(Error(payload.message), { rpcError: { ...payload, code } });
      };
      await assert.rejects(f.session.steer(input(() => {})), { message: payload.message });
      assert.equal(f.session.activeTurnId, 'turn');
      assert.equal(writes, 1);
      code = -32600;
      assert.equal((await f.session.steer(input(() => {}))).deliveryEvidence, 'rejected');
      assert.equal(writes, 2);
    } finally { f.dispose(); }
  });
}

const followUpFrames = [
  { type: 'control_request', request: { subtype: 'can_use_tool' } },
  { type: 'system', subtype: 'task_started', session_id: 'fixture', task_id: 'native-task', description: 'fixture task' },
  { type: 'user', session_id: 'fixture', message: { role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'fixture-tool', content: 'fixture result' }] } },
];
for (const echo of ['committed', 'host refused', 'wrong input']) for (const followUp of followUpFrames) {
  test(`Claude same-chunk ${followUp.subtype ?? followUp.type} requires a committed steering echo: ${echo}`, async () => {
    const frames = [];
    const observed = [];
    let callbacks = 0;
    let observedWork = 0;
    let retired = false;
    const runtime = claude(ClaudeStreamSession.prototype.writeInputFrame);
    Object.assign(runtime, {
      child: {
        stdin: { write: (line, done) => { frames.push(JSON.parse(line)); done(); } },
        stdout: { async *[Symbol.asyncIterator]() { yield Buffer.from(observed.map(frame => JSON.stringify(frame)).join('\n') + '\n'); } },
      },
      isAlive: () => true,
      activeInputId: 'opening',
      attestedInputId: 'opening',
      taskStop: { observe: () => false, close() {} },
      controls: { observe: () => false },
      fileHistory: { observe: () => false },
      taskLifetime: {
        stopHook: () => undefined,
        observe: frame => {
          if (frame.type === 'system' || (frame.type === 'user' && !frame.isReplay)) observedWork++;
          return [];
        },
        project: event => [event],
      },
      modelGuard: () => undefined,
      contextObservations: { submit() {}, observe() {} },
      handleNativeRequest: frame => {
        if (frame.type !== 'control_request') return false;
        callbacks++;
        return true;
      },
      close: async () => { retired = runtime.closed = true; runtime.steeringInput?.expire(); },
      stderrTail: { text: () => '' },
    });
    const result = runtime.steer({
      ...input(() => {}),
      expectedOpeningTurnId: 'opening',
      onVerifiedInput: () => {
        assert.equal(runtime.activeSteeringTurn(), 'opening');
        if (echo === 'host refused') throw Error('fenced host receipt');
      },
    }).then(row => row.status, () => 'unconfirmed');
    assert.equal(runtime.activeSteeringTurn(), undefined);
    observed.push({ ...frames[0], uuid: echo === 'wrong input' ? 'foreign-input' : frames[0].uuid,
      isReplay: true, parent_tool_use_id: null });
    observed.push(followUp);
    const events = [];
    for await (const event of runtime.eventStream()) events.push(event);
    assert.equal(await result, echo === 'committed' ? 'accepted' : 'unconfirmed');
    assert.equal(callbacks, echo === 'committed' && followUp.type === 'control_request' ? 1 : 0);
    assert.equal(observedWork, echo === 'committed' && followUp.type !== 'control_request' ? 1 : 0);
    assert.equal(events.some(event => event.type === 'tool_result'), echo === 'committed' && followUp.type === 'user');
    assert.equal(retired, echo !== 'committed');
  });
}

test('Codex holds a no-active lookalike with unexpected error data', async () => {
  const f = await codex();
  try {
    f.session.rpc.request = async () => {
      const message = 'no active turn to steer';
      throw Object.assign(Error(message), { rpcError: { code: -32600, message, data: { unrelated: true } } });
    };
    await assert.rejects(f.session.steer(input(() => {})), /no active turn/);
    assert.equal(f.session.activeTurnId, 'turn');
  } finally { f.dispose(); }
});
