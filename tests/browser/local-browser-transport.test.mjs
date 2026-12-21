import test from 'node:test';
import assert from 'node:assert/strict';
import * as networkObservation from '../../packages/core/dist/browser-network.js';
import { LocalBrowserHub } from '../../apps/server/dist/local-browser-hub.js';

// Exercise the existing host transport independently of launch admission.
test('checks 96, 99: retained local transport rejects reused grants, wrong tokens and other Chat ownership', async () => {
  const hub = new LocalBrowserHub(), code = hub.pairing('chat-a').code;
  const grant = hub.claim(code, { url: 'https://fixture.invalid', title: 'Owned synthetic window' });
  assert.throws(() => hub.claim(code, { url: 'https://fixture.invalid', title: 'Replay' }), error => error.statusCode === 401);
  await assert.rejects(hub.poll(grant.connection.id, 'wrong-token'), error => error.statusCode === 401);
  assert.throws(() => hub.factory('chat-b', grant.connection.id), error => error.statusCode === 409);
  assert.throws(() => new LocalBrowserHub().factory('chat-a', grant.connection.id), error => error.statusCode === 409);
});

test('checks 99, 102: local pause rejects an interrupted command and resume cannot apply its old result', { timeout: 10000 }, async () => {
  const hub = new LocalBrowserHub(), grant = hub.claim(hub.pairing('chat').code, { url: 'https://fixture.invalid', title: 'Owned synthetic window' });
  const id = grant.connection.id, token = grant.token, driver = await hub.factory('chat', id)('session', () => {}, () => {});
  const interrupted = driver.navigate('https://fixture.invalid/first');
  const rejected = assert.rejects(interrupted, error => error.statusCode === 409);
  const first = await hub.poll(id, token); assert.equal(first.action, 'navigate');
  hub.state(id, token, true, 1); await rejected;
  assert.throws(() => hub.result(id, token, first.id, {}, false), error => error.statusCode === 409);
  assert.throws(() => hub.state(id, token, false, 1), error => error.statusCode === 409);
  await assert.rejects(driver.navigate('https://fixture.invalid/blocked'), error => error.statusCode === 409);
  hub.state(id, token, false, 2);
  const next = driver.navigate('https://fixture.invalid/second'), command = await hub.poll(id, token);
  assert.notEqual(command.id, first.id); assert.equal(command.args.url, 'https://fixture.invalid/second');
  hub.result(id, token, command.id, { url: 'https://fixture.invalid/second', title: 'Second', width: 1280, height: 720 }, false);
  const info = await hub.poll(id, token); assert.equal(info.action, 'info');
  hub.result(id, token, info.id, { url: 'https://fixture.invalid/second', title: 'Second', width: 1280, height: 720 }, false);
  await next;
  await driver.close();
  await assert.rejects(hub.poll(id, token), error => error.statusCode === 401);
});

test('a severed poll releases its slot and cannot receive or replay a command', async () => {
  const hub = new LocalBrowserHub();
  const { connection, token } = hub.claim(hub.pairing('chat').code, { url: 'https://fixture.invalid', title: 'Fixture' });
  const driver = await hub.factory('chat', connection.id)('session', () => {}, () => {});
  const abort = new AbortController();
  const lostPoll = hub.poll(connection.id, token, abort.signal);
  abort.abort();
  await driver.close();
  assert.equal(await lostPoll, null);
  await assert.rejects(hub.poll(connection.id, token), error => error.statusCode === 401);
});

test('retirement revokes a delivered command immediately and waits only for its original deadline', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const hub = new LocalBrowserHub();
  const url = 'https://fixture.invalid';
  const { connection: { id }, token } = hub.claim(hub.pairing('chat').code, { url, title: 'Fixture' });
  const active = hub.claim(hub.pairing('other').code, { url, title: 'Unrelated' });
  const driver = await hub.factory('chat', id)('session', () => {}, () => {});
  const commandResult = assert.rejects(driver.navigate(url), /may have taken effect/);
  const command = await hub.poll(id, token);
  let closed = false;
  const closing = driver.close().then(() => { closed = true; });
  await commandResult;
  await assert.rejects(hub.poll(id, token), error => error.statusCode === 401);
  assert.throws(() => hub.result(id, token, command.id, {}, false), error => error.statusCode === 401);
  assert.equal(hub.list('other')[0].id, active.connection.id);
  t.mock.timers.tick(command.expiresAt - Date.now() - 1);
  await Promise.resolve();
  assert.equal(closed, false);
  t.mock.timers.tick(1);
  await closing;
});

test('abandoned unclaimed tokens expire without affecting a live poll', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const hub = new LocalBrowserHub();
  const page = { url: 'https://fixture.invalid', title: 'Fixture', paused: true };
  const stale = hub.claim(hub.pairing('stale').code, page);
  const live = hub.claim(hub.pairing('live').code, page);
  t.mock.timers.tick(59_000);
  const polling = hub.poll(live.connection.id, live.token);
  t.mock.timers.tick(8_000);
  assert.equal(await polling, null);
  assert.deepEqual(hub.list('stale'), []);
  await assert.rejects(hub.poll(stale.connection.id, stale.token), error => error.statusCode === 401);
  assert.equal(hub.list('live')[0].id, live.connection.id);
});

if (process.env.PONDEROSA_EXTENSION_BASELINE_REF) {
// Execute the real extension worker/popup with controlled Chrome await points;
// no browser profile, pairing grant or provider account is used by these races.
const { readFileSync } = await import('node:fs');
const { createRequire } = await import('node:module');
const { execFileSync } = await import('node:child_process');
const vm = await import('node:vm');
const ts = createRequire(new URL('../../apps/browser-extension/package.json', import.meta.url))('typescript');
function extension(relative, mocks = {}, globals = {}, footer = '') {
  const file = `apps/browser-extension/src/${relative}.ts`;
  const source = process.env.PONDEROSA_EXTENSION_BASELINE_REF
    ? execFileSync('git', ['show', `${process.env.PONDEROSA_EXTENSION_BASELINE_REF}:${file}`], { encoding: 'utf8' })
    : readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const context = vm.createContext({ exports: {}, console, Error, URL, AbortSignal, setTimeout, clearTimeout,
    ...globals, require(name) { assert.ok(name in mocks, name); return mocks[name]; } });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText + '\n' + footer, context);
  return context;
}
const policy = extension('policy').exports;
function workerFixture() {
  const listeners = {}, calls = [], tab = { id: 1, windowId: 2, url: 'https://fixture.invalid/', active: true };
  let gate, time = 1000, detachFails = false, blockedHeldResponse = false, originalTabClosed = false;
  const event = name => ({ addListener(fn) { listeners[name] = fn; } });
  const wait = async name => { if (gate?.name === name) { const held = gate; gate = undefined; held.enter(); await held.promise; return true; } };
  const chrome = { runtime: { id: 'owned', onMessage: event('message') },
    storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    action: { setBadgeText: async () => {} }, windows: { onRemoved: event('windowRemoved') },
    tabs: { query: async () => { await wait('query'); return [...(originalTabClosed ? [] : [tab]), { ...tab, id: 2, active: originalTabClosed }]; },
      get: async id => { await wait('get'); if (originalTabClosed && id === tab.id) throw new Error('Original tab closed'); return { ...tab, id }; },
      create: async () => { calls.push(['create']); return { ...tab, id: 3 }; },
      update: async id => { calls.push(['activate', id]); return { ...tab, id }; },
      remove: async id => { calls.push(['remove', id]); },
      onUpdated: event('updated'), onRemoved: event('removed'), onDetached: event('detached') },
    debugger: { onEvent: event('debuggerEvent'), onDetach: event('debuggerDetach'), attach: async () => { await wait('attach'); },
      detach: async () => { await wait('detach'); listeners.debuggerDetach({ tabId: 2 }); if (detachFails) throw new Error('Owned detach failure'); },
      sendCommand: async (target, method, params) => { calls.push([method, target.tabId, params?.url]); const held = await wait('cdp'); return { result: { value: { blocked: Boolean(held && blockedHeldResponse) } } }; } } };
  const context = extension('worker', { '@ponderosa/core/browser-network': networkObservation, './policy.js': policy, './uploads.js': { upload() { throw Error('Unexpected upload'); }, clearUploads() {} } },
    { chrome, Date: { now: () => time }, fetch: async () => ({ ok: true, json: async () => ({}) }) },
    'globalThis.probe={setConnection:c=>connection=c,execute,pause,resume,stop,initialized};');
  const connection = { server: 'https://fixture.invalid', token: 'owned-fake-token', id: 'owned', tabId: 1, windowId: 2,
    attached: [], paused: false, epoch: 1, deadline: 2000 };
  context.probe.setConnection(connection);
  return { ...context.probe, connection, calls, listeners,
    hold(name) { let enter, release; const entered = new Promise(r => enter = r), promise = new Promise(r => release = r); gate = { name, enter, promise }; return { entered, release }; },
    closeOriginalTab() { originalTabClosed = true; },
    expire() { time = 3000; }, blockHeldResponse() { blockedHeldResponse = true; }, failDetach(value) { detachFails = value; },
    command(action, args = {}) { return { id: 'owned-command', action, args, connectionEpoch: connection.epoch, expiresAt: time + 1000 }; } };
}
for (const [action, hold] of [['navigate', 'get'], ['newPage', 'query'], ['activatePage', 'get'], ['closePage', 'get'], ['pointer', 'cdp'], ['fill', 'cdp'], ['scroll', 'cdp'], ['key', 'cdp'], ['capture', 'cdp']]) {
  test(`F08: ${action} cannot cross Pause/Resume while waiting for ${hold}`, { timeout: 5000 }, async () => {
    const f = workerFixture(); await f.initialized;
    const gate = f.hold(hold);
    const operation = f.execute(f.connection, f.command(action, { url: 'https://fixture.invalid/old', pageId: '2', x: 10, y: 10, text: 'owned', deltaX: 0, deltaY: 10, key: 'Enter' }));
    const rejected = assert.rejects(operation, /expired|paused/);
    await gate.entered; await f.pause(f.connection); await f.resume(f.connection); gate.release(); await rejected;
    assert.ok(!f.calls.some(([method]) => ['Page.navigate', 'create', 'activate', 'remove', 'Input.insertText', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Page.captureScreenshot'].includes(method)));
    await f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/new', pageId: '2' }));
    assert.deepEqual(f.calls.find(([method]) => method === 'Page.navigate'), ['Page.navigate', 2, 'https://fixture.invalid/new']);
    await f.stop();
  });
}
test('a shared tab ignores other tabs and permits same-site preparation after navigation', async () => {
  const f = workerFixture(); await f.initialized;
  f.connection.tabOrigin = 'https://fixture.invalid';
  const pages = await f.execute(f.connection, f.command('pages'));
  assert.deepEqual(Array.from(pages.pages, page => page.pageId), ['1']);
  await assert.rejects(f.execute(f.connection, f.command('inspect', { pageId: '2' })), /Only the approved/);
  await assert.rejects(f.execute(f.connection, f.command('newPage')), /Only the approved/);
  await assert.rejects(f.execute(f.connection, f.command('navigate', { url: 'https://different.invalid/' })), /Only approved/);
  assert.ok(f.calls.every(([method, tab]) => method === "Runtime.evaluate" && tab === 1));
  await f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/next' }));
  assert.ok(f.calls.some(([method, tab]) => method === 'Page.navigate' && tab === 1));
  assert.equal(f.connection.epoch, 1);
  f.listeners.updated(2, { url: 'https://unrelated.invalid' });
  assert.equal(f.connection.paused, false);
  f.listeners.updated(1, { url: 'https://unrelated.invalid' });
  assert.equal(f.connection.paused, true);
});

test('a known stale control keeps single-tab preparation connected', async () => {
  const hub = new LocalBrowserHub();
  const url = 'https://fixture.invalid/apply';
  const ticket = hub.pairing('chat', undefined, url);
  assert.throws(() => hub.claim(ticket.code, { url, title: 'Wrong mode' }), error => error.statusCode === 403);
  assert.throws(() => hub.claim(ticket.code, { url: 'https://other.invalid/', title: 'Wrong origin' }, undefined, undefined, true), error => error.statusCode === 403);
  const { connection, token } = hub.claim(ticket.code, { url, title: 'Fixture' }, undefined, undefined, true);
  assert.deepEqual(hub.list('chat'), []);
  assert.throws(() => hub.factory('chat', connection.id), error => error.statusCode === 409);
  hub.state(connection.id, token, false, 1);
  assert.equal(hub.list('chat')[0].id, connection.id);
  const driver = await hub.factory('chat', connection.id)('session', () => {}, () => {});
  const requested = driver.inspect();
  const failure = assert.rejects(requested, /Inspect the approved tab/);
  const command = await hub.poll(connection.id, token);
  hub.result(connection.id, token, command.id, null, true, true);
  await failure;
  const next = driver.inspect();
  const fresh = await hub.poll(connection.id, token);
  assert.notEqual(fresh.id, command.id);
  hub.result(connection.id, token, fresh.id, 'changed form', false);
  assert.equal(await next, 'changed form');
  const pointer = driver.pointer(10, 10);
  const unsupported = assert.rejects(pointer, { code: 'local_page_control_unsupported' });
  const unavailable = await hub.poll(connection.id, token);
  assert.equal(unavailable.action, 'pointer');
  hub.result(connection.id, token, unavailable.id, { pageModeLimited: true }, true, true);
  await unsupported;
  const dropdown = driver.click('#start-date');
  const limitation = assert.rejects(dropdown, error => error.statusCode === 409 &&
    error.code === 'local_page_control_unsupported' && /selector click.*Use the tab manually/.test(error.message));
  const click = await hub.poll(connection.id, token);
  assert.equal(click.action, 'click');
  assert.equal(click.args.selector, '#start-date');
  hub.result(connection.id, token, click.id, { pageModeLimited: true }, true, true);
  await limitation;
  const continued = driver.inspect();
  const accepted = await hub.poll(connection.id, token);
  hub.result(connection.id, token, accepted.id, 'still connected', false);
  assert.equal(await continued, 'still connected');
});

test('local resume refuses to give control to another tab when the original closed', async () => {
  const f = workerFixture(); await f.initialized;
  await f.pause(f.connection);
  f.closeOriginalTab();
  await assert.rejects(f.resume(f.connection), /Original tab closed/);
  assert.equal(f.connection.tabId, 1);
  assert.equal(f.connection.paused, true);
});

test('an action cannot move to another tab when the selected tab disappeared', async () => {
  const f = workerFixture(); await f.initialized;
  f.closeOriginalTab();
  await assert.rejects(f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/new' })), /selected application tab is unavailable/);
  assert.equal(f.connection.tabId, 1);
  assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
});

test('F08: a replaced connection and an expired command cannot mutate a tab', async () => {
  for (const reason of ['replacement', 'expiry']) {
    const f = workerFixture(); await f.initialized; const gate = f.hold('get');
    const operation = f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/stale' }));
    const rejected = assert.rejects(operation, /expired|Disconnected/);
    await gate.entered;
    if (reason === 'replacement') f.setConnection({ ...f.connection }); else f.expire();
    gate.release(); await rejected;
    assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
    f.setConnection(f.connection); await f.stop();
  }
});
test('F09: failed debugger detach retains revoked ownership and permits a disconnect retry', async () => {
  const f = workerFixture(); await f.initialized; f.connection.attached = [1]; f.failDetach(true);
  await assert.rejects(f.stop(), /Could not confirm disconnection/);
  assert.equal(f.connection.revoked, true); assert.deepEqual([...f.connection.attached], [1]);
  const status = () => new Promise(resolve => f.listeners.message({ action: 'status' }, { id: 'owned', url: 'chrome-extension://owned/popup.html' }, resolve));
  const retained = await status(); assert.equal(retained.connected, true); assert.equal(retained.revoked, true);
  assert.match(retained.error, /Close the connected window|retry disconnect/);
  f.failDetach(false); await f.stop(); assert.equal((await status()).connected, false);
  assert.equal(f.listeners.message({ action: 'resume' }, { id: 'foreign' }, () => { throw Error('Untrusted sender'); }), false);
});
test('F09: popup discloses failed disconnect and keeps a usable retry', async () => {
  const elements = new Map(['status', 'connect', 'disconnect', 'pause', 'resume'].map(id => [id, { disabled: false, hidden: false, textContent: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } }]));
  let revoked = false, connected = true, failure = true;
  const error = 'Could not confirm disconnection. Close the connected window to stop access.';
  extension('popup', { './policy.js': policy }, { document: { querySelector: selector => elements.get(selector.slice(1)) },
    chrome: { runtime: { sendMessage: async ({ action }) => {
      if (action === 'disconnect') { if (failure) { revoked = true; return { error }; } connected = false; }
      return { connected, revoked, site: 'window 2' };
    } } } });
  await new Promise(resolve => setImmediate(resolve));
  await elements.get('disconnect').listeners.click();
  assert.match(elements.get('status').textContent, /Could not confirm disconnection/);
  assert.equal(elements.get('connect').disabled, true); assert.equal(elements.get('disconnect').disabled, false);
  assert.equal(elements.get('disconnect').textContent, 'Retry disconnect'); assert.equal(elements.get('resume').hidden, true);
  failure = false; await elements.get('disconnect').listeners.click();
  assert.equal(elements.get('disconnect').hidden, true); assert.equal(elements.get('connect').disabled, false);
});

test('F08: a pending debugger attach is detached by Pause before Resume', async () => {
  const f = workerFixture(); await f.initialized; const gate = f.hold('attach');
  const operation = f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/stale' }));
  const rejected = assert.rejects(operation, /paused|expired/);
  await gate.entered;
  const pausing = f.pause(f.connection); gate.release(); await pausing; await f.resume(f.connection); await rejected;
  assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
  await f.stop(); assert.deepEqual([...f.connection.attached], []);
});
test('F08: a stale authentication response cannot pause the resumed epoch', async () => {
  const f = workerFixture(); await f.initialized; const gate = f.hold('cdp'); f.blockHeldResponse();
  const operation = f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/stale' }));
  const rejected = assert.rejects(operation, /expired/);
  await gate.entered; await f.pause(f.connection); await f.resume(f.connection); gate.release(); await rejected;
  assert.equal(f.connection.paused, false); await f.stop();
});

for (const transition of ['pause', 'stop']) for (const failure of [false, true]) {
  test(`F09: ${transition} observes an in-flight detach: failure=${failure}`, { timeout: 5000 }, async () => {
    const f = workerFixture(); await f.initialized; f.connection.attached = [2]; f.failDetach(failure);
    const gate = f.hold('detach');
    const closing = f.execute(f.connection, f.command('closePage', { pageId: '2' }));
    const closed = assert.rejects(closing, /Owned detach failure|paused|expired/);
    await gate.entered;
    let settled = false;
    const operation = f[transition](f.connection).finally(() => { settled = true; });
    const result = failure ? assert.rejects(operation, /Owned detach failure|Could not confirm disconnection/) : operation;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'Teardown confirmed before pending detach settled');
    const pending = await new Promise(resolve => f.listeners.message({ action: 'status' }, { id: 'owned', url: 'chrome-extension://owned/popup.html' }, resolve));
    assert.equal(pending.connected, true);
    assert.match(pending.error, transition === 'pause' ? /Pausing browser access.*Wait/ : /Could not confirm disconnection/);
    assert.deepEqual([...f.connection.attached], [2]);
    gate.release(); await result; await closed;
    assert.deepEqual([...f.connection.attached], failure ? [2] : []);
    if (failure && transition === 'pause') await f.stop().catch(() => {});
    f.failDetach(false); await f.stop();
    assert.deepEqual([...f.connection.attached], []);
  });
}

} else {
// Execute the real extension worker/popup with controlled Chrome await points;
// no browser profile, pairing grant or provider account is used by these races.
const { readFileSync } = await import('node:fs');
const { createRequire } = await import('node:module');
const vm = await import('node:vm');
const ts = createRequire(new URL('../../apps/browser-extension/package.json', import.meta.url))('typescript');
function extension(relative, mocks = {}, globals = {}, footer = '') {
  const file = `apps/browser-extension/src/${relative}.ts`;
  const source = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  const context = vm.createContext({ exports: {}, console, Error, URL, AbortSignal, setTimeout, clearTimeout,
    ...globals, require(name) { assert.ok(name in mocks, name); return mocks[name]; } });
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText + '\n' + footer, context);
  return context;
}
const policy = extension('policy').exports;
function workerFixture() {
  const listeners = {}, calls = [], states = [], results = [];
  const tab = { id: 1, windowId: 2, url: 'https://fixture.invalid/', active: true, incognito: false };
  let gate, time = 1000, detachFails = false, blockedHeldResponse = false;
  let poll, queued;
  const event = name => ({ addListener(fn) { listeners[name] = fn; } });
  const wait = async name => { if (gate?.name === name) { const held = gate; gate = undefined; held.enter(); await held.promise; return true; } };
  const storage = { get: async () => ({}), set: async () => {}, remove: async () => {} };
  const normalWindow = { id: 2, type: 'normal', incognito: false };
  const chrome = { runtime: { id: 'owned', onMessage: event('message'), onStartup: event('startup') },
    storage: { local: storage, session: storage },
    action: { setBadgeText: async () => {} },
    windows: { get: async () => normalWindow, getLastFocused: async () => { await wait('window'); return normalWindow; },
      onFocusChanged: event('windowFocus') },
    tabs: { query: async () => [tab, { ...tab, id: 2, active: false }],
      get: async id => { await wait('get'); return { ...tab, id }; },
      create: async () => { calls.push(['create']); return { ...tab, id: 3 }; },
      remove: async id => { calls.push(['remove', id]); },
      onUpdated: event('updated'), onRemoved: event('removed'), onActivated: event('activated') },
    debugger: { onDetach: event('debuggerDetach'), onEvent: event('debuggerEvent'),
      attach: async ({ tabId }) => { calls.push(['attach', tabId]); await wait('attach'); },
      detach: async ({ tabId }) => {
        calls.push(['detach', tabId]);
        await wait('detach');
        listeners.debuggerDetach({ tabId }, 'canceled_by_user');
        if (detachFails) throw new Error('Owned detach failure');
      },
      sendCommand: async (target, method, params) => {
        calls.push([method, target.tabId, params?.url]);
        if (method === 'Runtime.enable') {
          listeners.debuggerEvent(target, 'Runtime.executionContextCreated', {
            context: { uniqueId: 'owned-context', auxData: { isDefault: true, frameId: 'owned-frame' } },
          });
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'owned-frame', loaderId: 'owned-document', url: tab.url } } };
        if (method === 'Page.createIsolatedWorld') {
          listeners.debuggerEvent(target, 'Runtime.executionContextCreated', {
            context: { id: 2, name: params.worldName, uniqueId: 'submission-context', auxData: { frameId: 'owned-frame' } },
          });
          return { executionContextId: 2 };
        }
        if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
        if (method === 'Runtime.evaluate') {
          const held = await wait('cdp');
          const expression = params?.expression ?? '';
          if (expression.includes(')("submissionPoint",')) return { result: { value: { x: 10, y: 10 } } };
          if (params?.uniqueContextId === 'submission-context') {
            await wait('submission target');
            return { result: { objectId: 'owned-control' } };
          }
          if (expression.includes(')("info",')) return { result: { value: { width: 1280, height: 720 } } };
          return { result: { value: { blocked: Boolean(held && blockedHeldResponse) } } };
        }
        return {};
      } } };
  const fetch = async (url, options) => {
    let value = {};
    if (url.endsWith('/state')) states.push(JSON.parse(options.body));
    if (url.endsWith('/result')) results.push(JSON.parse(options.body));
    if (url.endsWith('/poll')) {
      if (queued) { value = queued; queued = undefined; }
      else value = await new Promise(resolve => { poll = resolve; });
    }
    return { ok: true, json: async () => value };
  };
  const context = extension('worker', { './policy.js': policy, './uploads.js': { upload() { throw Error('Unexpected upload'); }, clearUploads() {} } },
    { chrome, Date: { now: () => time }, fetch },
    'globalThis.probe={setConnection:c=>connection=c,execute,setSharing,startLoop,initialized};');
  const connection = { server: 'https://fixture.invalid', token: 'owned-fake-token', id: 'owned', instanceId: 'owned-chrome',
    tabId: 1, attached: [], sharing: true, paused: false, offline: false, epoch: 1 };
  context.probe.setConnection(connection);
  return { ...context.probe, connection, calls, listeners, states, results,
    pause: () => context.probe.setSharing(connection, true, true),
    resume: () => context.probe.setSharing(connection, true, false),
    stop: () => context.probe.setSharing(connection, false),
    send: (message) => new Promise(resolve => listeners.message(message, { id: 'owned', url: 'chrome-extension://owned/popup.html' }, resolve)),
    deliver(command) { if (poll) { const wake = poll; poll = undefined; wake(command); } else queued = command; },
    hold(name) { let enter, release; const entered = new Promise(r => enter = r), promise = new Promise(r => release = r); gate = { name, enter, promise }; return { entered, release }; },
    changeUrl(url) { tab.url = url; },
    expire() { time = 3000; }, moveTab(windowId) { tab.windowId = windowId; }, blockHeldResponse() { blockedHeldResponse = true; }, failDetach(value) { detachFails = value; },
    command(action, args = {}) { return { id: 'owned-command', action, args: { pageId: '2', windowId: '2', ...args }, connectionEpoch: connection.epoch, expiresAt: time + 1000 }; } };
}
test('bound local submission blocks a same-tab URL change before CDP input', async () => {
  const f = workerFixture(); await f.initialized;
  const input = f.command('submissionClick', { pageId: '1', expectedUrl: 'https://fixture.invalid/', selector: '#submit' });
  const hold = f.hold('submission target');
  const rejected = assert.rejects(f.execute(f.connection, input), /approved application/);
  await hold.entered;
  f.changeUrl('https://fixture.invalid/changed');
  hold.release();
  await rejected;
  assert.equal(f.calls.filter(([method]) => method === 'Runtime.callFunctionOn').length, 0);
  f.changeUrl('https://fixture.invalid/');
  assert.equal(await f.execute(f.connection, input), true);
  assert.equal(f.calls.filter(([method]) => method === 'Runtime.callFunctionOn').length, 1);
  assert.equal(f.calls.filter(([method]) => method === 'Input.dispatchMouseEvent').length, 0);
  await f.stop();
});
for (const [action, hold] of [['navigate', 'get'], ['newPage', 'window'], ['activatePage', 'get'], ['closePage', 'get'], ['pointer', 'cdp'], ['fill', 'cdp'], ['scroll', 'cdp'], ['key', 'cdp'], ['capture', 'cdp']]) {
  test(`F08: ${action} cannot cross Pause/Resume while waiting for ${hold}`, { timeout: 5000 }, async () => {
    const f = workerFixture(); await f.initialized;
    const gate = f.hold(hold);
    const operation = f.execute(f.connection, f.command(action, { url: 'https://fixture.invalid/old', pageId: '2', x: 10, y: 10, text: 'owned', deltaX: 0, deltaY: 10, key: 'Enter' }));
    const rejected = assert.rejects(operation, /expired|paused/);
    await gate.entered; await f.pause(); await f.resume(); gate.release(); await rejected;
    assert.ok(!f.calls.some(([method]) => ['Page.navigate', 'create', 'activate', 'remove', 'Input.insertText', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Page.captureScreenshot'].includes(method)));
    await f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/new', pageId: '2' }));
    assert.deepEqual(f.calls.find(([method]) => method === 'Page.navigate'), ['Page.navigate', 2, 'https://fixture.invalid/new']);
    await f.stop();
  });
}
test('F08: a replaced connection and an expired command cannot mutate a tab', async () => {
  for (const reason of ['replacement', 'expiry']) {
    const f = workerFixture(); await f.initialized; const gate = f.hold('get');
    const operation = f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/stale' }));
    const rejected = assert.rejects(operation, /expired|Disconnected/);
    await gate.entered;
    if (reason === 'replacement') f.setConnection({ ...f.connection }); else f.expire();
    gate.release(); await rejected;
    assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
    f.setConnection(f.connection); await f.stop();
  }
});
test('F09: failed debugger detach retains ownership, stops dispatch and permits Stop retry', async () => {
  const f = workerFixture(); await f.initialized; f.connection.attached = [1]; f.failDetach(true);
  await assert.rejects(f.stop(), /Could not detach/);
  assert.equal(f.connection.sharing, false); assert.deepEqual([...f.connection.attached], [1]);
  await assert.rejects(f.execute(f.connection, f.command('click', { selector: '#target' })), /expired or sharing changed/);
  assert.deepEqual(f.states, []);
  const retained = await f.send({ action: 'status' });
  assert.equal(retained.site, f.connection.server); assert.equal(retained.retryStop, true);
  assert.match(retained.error, /retry stopping/);
  f.failDetach(false);
  const stopped = await f.send({ action: 'share', enabled: false });
  assert.equal(stopped.site, f.connection.server);
  assert.equal(stopped.sharing, false); assert.equal(stopped.retryStop, false);
  assert.deepEqual(f.states, [{ paused: true, epoch: 3, shareAllWindows: false }]);
  assert.equal(f.listeners.message({ action: 'resume' }, { id: 'foreign' }, () => { throw Error('Untrusted sender'); }), false);
  assert.equal(f.listeners.message({ action: 'share', enabled: true }, { id: 'owned', url: 'chrome-extension://owned/popup.html', tab: { incognito: true } }, () => { throw Error('Incognito sender'); }), false);
});
test('F09: popup discloses failed Stop and keeps a retry without enabling sharing', async () => {
  const elements = new Map(['status', 'instance', 'pair', 'controls', 'server', 'code', 'connect', 'share', 'pause', 'resume', 'retry-stop', 'forget']
    .map(id => [id, { disabled: false, hidden: false, textContent: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } }]));
  let failure = true;
  const requests = [];
  const error = 'Could not detach from every shared tab. Close those tabs or retry stopping.';
  extension('popup', { './policy.js': policy }, { document: { querySelector: selector => elements.get(selector.slice(1)) },
    chrome: { runtime: { sendMessage: async message => {
      requests.push({ ...message });
      return { site: 'https://fixture.invalid', sharing: false, retryStop: failure, ...(failure && { error }) };
    } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(elements.get('status').textContent, /Could not detach/);
  assert.equal(elements.get('pair').hidden, true);
  assert.equal(elements.get('share').disabled, true);
  assert.equal(elements.get('retry-stop').disabled, false);
  assert.equal(elements.get('retry-stop').hidden, false);
  assert.equal(elements.get('resume').hidden, true);
  failure = false;
  elements.get('retry-stop').listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.at(-1), { action: 'share', enabled: false });
  assert.equal(elements.get('retry-stop').hidden, true);
  assert.equal(elements.get('share').disabled, false);
});

test('F08: a pending debugger attach is detached by Pause before Resume', async () => {
  const f = workerFixture(); await f.initialized; const gate = f.hold('attach');
  const operation = f.execute(f.connection, f.command('navigate', { url: 'https://fixture.invalid/stale' }));
  const rejected = assert.rejects(operation, /paused|expired/);
  await gate.entered;
  const pausing = f.pause(); gate.release(); await pausing; await f.resume(); await rejected;
  assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
  await f.stop(); assert.deepEqual([...f.connection.attached], []);
});
test('F08: a stale authentication response cannot pause the resumed epoch', async () => {
  const f = workerFixture(); await f.initialized; const gate = f.hold('cdp'); f.blockHeldResponse();
  f.startLoop(f.connection);
  f.deliver(f.command('navigate', { url: 'https://fixture.invalid/stale' }));
  await gate.entered; await f.pause(); await f.resume(); gate.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.connection.paused, false);
  assert.deepEqual(f.states.map(entry => entry.paused), [true, false]);
  assert.deepEqual(f.results, []);
  assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
  await f.stop();
});

test('v5: a tab move during command execution cannot certify a safe retry', { timeout: 5000 }, async () => {
  const f = workerFixture(); await f.initialized;
  const gate = f.hold('cdp');
  f.startLoop(f.connection);
  f.deliver(f.command('navigate', { url: 'https://fixture.invalid/stale' }));
  await gate.entered;
  f.moveTab(3);
  gate.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.results, [{ id: 'owned-command', failed: true }]);
  assert.deepEqual(f.states.map(entry => entry.shareAllWindows), [false]);
  assert.ok(!f.calls.some(([method]) => method === 'Page.navigate'));
});

for (const transition of ['pause', 'stop']) for (const failure of [false, true]) {
  test(`F09: ${transition} observes an in-flight detach: failure=${failure}`, { timeout: 5000 }, async () => {
    const f = workerFixture(); await f.initialized; f.connection.attached = [2]; f.failDetach(failure);
    const gate = f.hold('detach');
    const closing = f.execute(f.connection, f.command('closePage', { pageId: '2' }));
    const closed = assert.rejects(closing, /Owned detach failure|paused|expired/);
    await gate.entered;
    let settled = false;
    const operation = f[transition]().finally(() => { settled = true; });
    const result = failure ? assert.rejects(operation, /Could not detach/) : operation;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'Teardown confirmed before pending detach settled');
    const pending = await f.send({ action: 'status' });
    assert.equal(pending.site, f.connection.server);
    assert.equal(pending.sharing, false);
    assert.equal(pending.changing, true);
    assert.equal(pending.retryStop, false);
    assert.deepEqual(f.states, []);
    assert.deepEqual([...f.connection.attached], [2]);
    gate.release(); await result; await closed;
    assert.deepEqual([...f.connection.attached], failure ? [2] : []);
    assert.equal(f.calls.filter(([method]) => method === 'detach').length, 1);
    assert.ok(!f.calls.some(([method]) => method === 'remove'));
    assert.equal(f.states.length, failure ? 0 : 1);
    f.failDetach(false); await f.stop();
    assert.deepEqual([...f.connection.attached], []);
  });
}

}

test('new local pairing requires a verified single-use launch for the configured origin and Chat', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { fixture } = await import('../shared/fixture.mjs');
  const origin = 'https://ponderosa.example';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const env = {
    PONDEROSA_LOCAL_BROWSER_ORIGIN: origin,
    PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  };
  const before = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  let configured;
  try {
    Object.assign(process.env, env);
    configured = await fixture();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  const { api, ok } = configured;
  try {
    const chat = await configured.createChat('Verified local Chrome fixture');
    const otherChat = await configured.createChat('Unpaired Chat fixture');
    const browser = named => `/api/projects/chat-browser:v1:${named.id}`;
    const pairing = named => browser(named) + '/local-browser';
    assert.deepEqual(ok(await api('GET', pairing(chat) + '/pair')), { enabled: true });
    const newCode = async () => ok(await api('POST', pairing(chat) + '/pair')).code;
    const claim = payload => api('POST', '/api/local-browser/claim', payload);
    const proof = (code, target = origin) => sign(null,
      Buffer.from(JSON.stringify(['ponderosa-local-browser-v1', target, code])), privateKey).toString('base64url');
    const code = await newCode();
    const payload = { code, protocolVersion: 5, paused: true, url: 'about:blank', title: 'Fixture' };
    assert.equal((await claim(payload)).status, 403);
    assert.equal((await claim({ ...payload, protocolVersion: 4 })).status, 409);
    assert.equal((await claim({ ...payload, proof: proof(code, 'https://other.example') })).status, 403);
    const signed = { ...payload, proof: proof(code) };
    const grant = ok(await claim(signed));
    assert.equal(ok(await api('GET', pairing(chat)))[0].id, grant.connection.id);
    assert.deepEqual(ok(await api('GET', pairing(otherChat))), []);
    const connect = named => api('POST', pairing(named) + '/' + grant.connection.id + '/connect');
    assert.equal((await connect(otherChat)).status, 409);
    ok(await connect(chat));
    const browserRoute = browser(chat) + '/browser';
    const session = ok(await api('GET', browserRoute));
    assert.equal(session.location, 'local');
    assert.equal(session.localPaused, true);
    const transport = '/api/local-browser/connections/' + grant.connection.id;
    const auth = { authorization: 'Bearer ' + grant.token };
    assert.equal(ok(await api('DELETE', browserRoute)).status, 'closed');
    assert.equal((await api('POST', transport + '/poll', undefined, auth)).status, 401);
    assert.equal((await claim(signed)).status, 401);
    const stale = await newCode();
    ok(await api('DELETE', '/api/conversations/' + chat.id, { expectedAgentIds: [] }));
    assert.equal((await claim({ ...payload, code: stale, proof: proof(stale) })).status, 401);
  } finally {
    await configured.dispose();
  }
});

test('managed desktop tickets bind the signed helper proof and attachment to the exact Chat', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { fixture } = await import('../shared/fixture.mjs');
  const origin = 'https://ponderosa.example';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const env = {
    PONDEROSA_LOCAL_BROWSER_MACOS: '1',
    PONDEROSA_LOCAL_BROWSER_ORIGIN: origin,
    PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  let f;
  try {
    Object.assign(process.env, env);
    f = await fixture();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  try {
    const a = await f.createChat('Desktop pairing'), b = await f.createChat('Other Chat');
    const route = chat => `/api/projects/chat-browser:v1:${chat.id}/local-browser`;
    assert.deepEqual(f.ok(await f.api('GET', route(a) + '/pair')), { enabled: true, desktop: 'macos' });
    const pairing = f.ok(await f.api('POST', route(a) + '/pair'));
    const link = new URL(pairing.launchUrl);
    const chat = link.searchParams.get('chat');
    assert.equal(link.protocol, 'ponderosa-local:');
    assert.equal(link.searchParams.get('origin'), origin);
    assert.equal(link.searchParams.get('code'), pairing.code);
    const other = new URL(f.ok(await f.api('POST', route(b) + '/pair')).launchUrl).searchParams.get('chat');
    const proof = owner => sign(null, Buffer.from(JSON.stringify(['ponderosa-local-browser-desktop-v1', origin, owner, pairing.code])), privateKey).toString('base64url');
    const claim = (desktopChat, signed) => f.api('POST','/api/local-browser/claim', {
      code: pairing.code, proof: signed, desktopChat, protocolVersion: 5, paused: true, url: 'about:blank', title: 'Private desktop',
    }, { origin: 'chrome-extension://' + 'a'.repeat(32) });
    assert.equal((await claim(other, proof(other))).status, 403);
    assert.equal((await claim(chat, proof(other))).status, 403);
    const grant = f.ok(await claim(chat, proof(chat)));
    const [connection] = f.ok(await f.api('GET', route(a)));
    assert.equal(connection.id, grant.connection.id);
    assert.equal(connection.launchId, pairing.launchId);
    assert.deepEqual(grant.connection, { id: connection.id });
    const transportHeaders = { origin: 'chrome-extension://' + 'a'.repeat(32),
      'x-ponderosa-local-browser-token': grant.token };
    assert.equal((await f.api('POST', `/api/local-browser/connections/${connection.id}/state`,
      { paused: false, epoch: 1 }, transportHeaders)).status, 200);
    assert.equal((await f.api('POST', `/api/local-browser/connections/${connection.id}/state`,
      { paused: true, epoch: 2 }, { ...transportHeaders, 'x-ponderosa-local-browser-token': 'wrong' })).status, 401);
    assert.deepEqual(f.ok(await f.api('GET', route(b))), []);
    assert.equal((await claim(chat, proof(chat))).status, 401);
  } finally { await f.dispose(); }
});

test('Branches can consent to one expected tab without a desktop device key', async () => {
  const { randomUUID } = await import('node:crypto');
  const { fixture } = await import('../shared/fixture.mjs');
  const names = ['PONDEROSA_LOCAL_BROWSER_ORIGIN', 'PONDEROSA_LOCAL_BROWSER_SINGLE_TAB', 'PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY'];
  const previous = new Map(names.map(key => [key, process.env[key]]));
  let f;
  try {
    process.env.PONDEROSA_LOCAL_BROWSER_ORIGIN = 'https://ponderosa.example';
    process.env.PONDEROSA_LOCAL_BROWSER_SINGLE_TAB = '1';
    delete process.env.PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY;
    f = await fixture();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  try {
    const branch = f.ok(await f.api('POST', '/api/branches', { name: 'Single tab', idempotencyKey: randomUUID() }));
    const chat = f.ok(await f.api('POST', `/api/branches/${branch.id}/chats`,
      { label: 'Synthetic application', defaultEngine: 'codex' }, { 'idempotency-key': randomUUID() }));
    const route = `/api/branches/engine/projects/chat-browser:v1:${chat.id}/local-browser`;
    assert.deepEqual(f.ok(await f.api('GET', route + '/pair')), { enabled: true, singleTab: true });
    const url = 'https://employer.example/jobs/test';
    const offer = f.ok(await f.api('POST', route + '/pair', { tabUrl: url }));
    const claim = { protocolVersion: 5, paused: true, singleTab: true, url, title: 'Application', code: offer.code };
    const origin = 'chrome-extension://' + 'a'.repeat(32);
    assert.equal((await f.api('POST','/api/local-browser/claim', { ...claim, url: 'https://elsewhere.example/' }, { origin })).status, 403);
    const grant = f.ok(await f.api('POST','/api/local-browser/claim', claim, { origin }));
    assert.match(grant.connection.id, /^[a-f0-9-]{36}$/);
    assert.ok(grant.token);
    assert.equal((await f.api('POST', `/api/local-browser/connections/${grant.connection.id}/state`,
      { paused: false, epoch: 1 }, { origin, 'x-ponderosa-local-browser-token': grant.token })).status, 200);
    assert.equal((await f.api('POST','/api/local-browser/claim', claim, { origin })).status, 401);
  } finally { await f.dispose(); }
});

for (const [wholeChrome, final] of [[false, false], [true, false], [true, true]]) test(`local submission consumes the attempt before transport and keeps click evidence separate from inspection (whole Chrome: ${wholeChrome}, final: ${final})`, { timeout: 30_000, skip: final && process.platform === 'win32' }, async t => {
  const { fixture } = await import('../shared/fixture.mjs');
  const { BrowserSessionManager } = await import('../../apps/server/dist/browser-session-manager.js');
  const { AgentStore } = await import('../../packages/agents/dist/index.js');
  const { randomUUID } = await import('node:crypto');
  const origin = 'https://ponderosa.example';
  const key = 'PONDEROSA_LOCAL_BROWSER_SINGLE_TAB', originKey = 'PONDEROSA_LOCAL_BROWSER_ORIGIN';
  const sharingKey = 'PONDEROSA_CHROME_SHARING_EXTENSION_ORIGIN';
  const names = [key, originKey, sharingKey];
  const previous = names.map(name => process.env[name]);
  const extensionOrigin = 'chrome-extension://' + 'a'.repeat(32);
  let f, store;
  try {
    process.env[key] = '1';
    process.env[originKey] = origin;
    process.env[sharingKey] = extensionOrigin;
    f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  } finally {
    for (const [i, name] of names.entries()) {
      if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i];
    }
  }
  let client;
  const inspecting = Promise.withResolvers(), releaseInspection = Promise.withResolvers();
  let holdInspection = true;
  try {
    const chat = await f.createChat('Local submission fixture');
    const agent = await f.createIdleAgent(chat, 'Application fixture agent');
    const root = `/api/projects/chat-browser:v1:${chat.id}`;
    const url = 'https://fixture.invalid/application';
    const offer = f.ok(await f.api('POST', root + '/local-browser/pair', wholeChrome ? { mode: 'chrome' } : { tabUrl: url }));
    const headers = { origin: extensionOrigin };
    const grant = f.ok(await f.api('POST', '/api/local-browser/claim', {
      protocolVersion: 5, paused: wholeChrome, submissionClick: true, ...(wholeChrome && { boundSubmissionClick: true }), ...(final && { exactSubmissionTarget: true }), url, title: 'Fixture', code: offer.code,
      ...(wholeChrome ? { instanceId: randomUUID() } : { singleTab: true }),
    }, headers));
    headers['x-ponderosa-local-browser-token'] = grant.token;
    const path = '/api/local-browser/connections/' + grant.connection.id;
    if (wholeChrome) f.ok(await f.api('POST', path + '/state', { paused: false, epoch: 1, shareAllWindows: true }, headers));
    const pageId = '5', target = wholeChrome ? { pageId, windowId: '6' } : { pageId };
    let acknowledged = true, dispatched = 0, pageUrl = url;
    const actions = attemptId => store.readEvents(agent.id).map(row => row.event)
      .filter(event => event.type === 'browser_action' && event.attemptId === attemptId);
    const first = randomUUID(), second = randomUUID();
    client = (async () => {
      for (;;) {
        const poll = await f.api('POST', path + '/poll', {}, headers);
        if ([401, 410].includes(poll.status)) break;
        const command = f.ok(poll);
        if (!command) continue;
        let value;
        if (command.action === 'pages') value = { activePageId: pageId, pages: [{ ...target, url: pageUrl, title: 'Fixture' }] };
        else if (command.action === 'info') value = { url: pageUrl, title: 'Fixture', width: 1280, height: 720 };
        else if (command.action === 'inspect') {
          if (holdInspection) {
            holdInspection = false;
            inspecting.resolve();
            await releaseInspection.promise;
          }
          value = 'Synthetic confirmation';
        }
        else {
          assert.equal(command.action, 'submissionClick');
          assert.deepEqual(command.args, { selector: '#submit', ...target, ...(final && { expectedUrl: url }) });
          assert.deepEqual(actions(acknowledged ? first : second).map(e => e.action), ['submission_dispatch']);
          dispatched++;
          value = acknowledged;
          pageUrl = 'https://fixture.invalid/confirmation';
        }
        f.ok(await f.api('POST', path + '/result', { id: command.id, value, failed: false }, headers));
      }
    })();
    // Failures in the client are asserted at cleanup without an unhandled rejection.
    void client.catch(() => {});
    f.ok(await f.api('POST', root + '/local-browser/' + grant.connection.id + '/connect', {}));
    const session = f.ok(await f.api('GET', root + '/browser'));
    assert.equal(session.capabilities.submissionClick, true);
    assert.equal(session.capabilities.boundSubmissionClick === true, final);
    const preparation = await f.hold(agent.id);
    const firstGrant = f.ok(await f.api('PUT', root + '/browser/control', {
      owner: 'agent', agentId: agent.id, expectedControlEpoch: session.controlEpoch,
    }));
    assert.equal(firstGrant.activePageId, pageId);
    const inspection = f.tool(preparation, 'ponderosa_browser_inspect', {});
    await inspecting.promise;
    const fenceQueued = Promise.withResolvers(), takeoverQueued = Promise.withResolvers();
    const setControl = BrowserSessionManager.prototype.setControl;
    const control = t.mock.method(BrowserSessionManager.prototype, 'setControl', function (scope, owner, epoch, preflight) {
      const queued = setControl.call(this, scope, owner, epoch, preflight);
      if (preflight) fenceQueued.resolve();
      if (owner === 'agent') takeoverQueued.resolve();
      return queued;
    });
    const pendingFence = f.api('PUT', root + '/browser/control', {
      owner: 'operator', expectedControlEpoch: firstGrant.controlEpoch,
      preflight: { sessionId: session.id, pageId, agentId: agent.id, runId: firstGrant.controllerRunId },
    });
    await fenceQueued.promise;
    const takeover = f.tool(preparation, 'ponderosa_browser_take_control', {});
    await Promise.race([takeover, takeoverQueued.promise]);
    releaseInspection.resolve();
    const fence = f.ok(await pendingFence);
    assert.match(JSON.stringify(f.ok(await inspection)), /Synthetic confirmation/);
    control.mock.restore();
    const rejected = await takeover;
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'shared_browser_operator_handoff_required');
    const afterFence = f.ok(await f.api('GET', root + '/browser'));
    assert.equal(afterFence.controlOwner, 'operator');
    assert.equal(afterFence.controlEpoch, firstGrant.controlEpoch + 1);
    assert.equal(fence.preflightNonDispatch, true);
    assert.equal(fence.controlOwner, 'operator');
    preparation.finish();
    await f.settled(agent.id);
    const returned = f.ok(await f.api('GET', root + '/browser'));
    assert.equal(returned.id, session.id);
    assert.equal(returned.activePageId, pageId);
    assert.equal(returned.controlOwner, 'operator');
    assert.ok(returned.controlEpoch > firstGrant.controlEpoch);
    const provider = await f.hold(agent.id);
    assert.equal((await f.tool(provider, 'ponderosa_browser_inspect', {})).status, 404);
    const controlled = f.ok(await f.api('PUT', root + '/browser/control', {
      owner: 'agent', agentId: agent.id, expectedControlEpoch: returned.controlEpoch,
      ...(final && { finalSubmission: { location: 'local', sessionId: session.id, pageId, url,
        runId: store.sqlite.prepare("SELECT id FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(agent.id).id,
        attemptId: first, approvalId: randomUUID(), packetSha256: 'a'.repeat(64),
      } }),
    }));
    if (final) assert.equal(controlled.finalSubmissionAttemptId, first);
    assert.equal(controlled.id, session.id);
    assert.equal(controlled.activePageId, pageId);
    assert.notEqual(controlled.controllerRunId, firstGrant.controllerRunId);
    assert.match(JSON.stringify(f.ok(await f.tool(provider, 'ponderosa_browser_inspect', {}))), /Synthetic confirmation/);
    const click = (attempt_id, page_id = pageId) => f.tool(provider, 'ponderosa_browser_act', {
      action: 'click', selector: '#submit', page_id, consequence: 'submission', attempt_id,
    });
    assert.equal((await click(first, '6')).status, 409);
    const pointer = await f.tool(provider, 'ponderosa_browser_act', {
      action: 'pointer', page_id: pageId, x: 10, y: 10, consequence: 'submission', attempt_id: first,
    });
    assert.equal(pointer.status, 409);
    if (final) {
      assert.equal(pointer.body.code, 'hosted_submission_final_only');
      for (const legacy of [{ action: 'pointer', x: 10, y: 10, page_id: pageId },
        { action: 'key', key: 'Enter' }, { action: 'click', selector: '#submit' },
        { action: 'fill', selector: '#answer', text: 'synthetic' }]) {
        assert.equal((await f.tool(provider, 'ponderosa_browser_act', legacy)).body.code, 'hosted_submission_final_only');
      }
      assert.equal((await f.tool(provider, 'ponderosa_browser_navigate', { url })).body.code, 'hosted_submission_final_only');
    } else assert.match(JSON.stringify(pointer.body), /verified selector/);
    const oversized = await f.tool(provider, 'ponderosa_browser_act', {
      action: 'click', selector: '#' + 'a'.repeat(500), page_id: pageId,
      consequence: 'submission', attempt_id: first,
    });
    assert.equal(oversized.status, 409);
    assert.equal(oversized.body.code, 'submission_selector_required');
    assert.equal(actions(first).length, 0);
    assert.equal(dispatched, 0);
    f.ok(await click(first));
    assert.deepEqual(actions(first).map(e => [e.action, e.sessionId, e.executionId, e.pageId]), [
      ['submission_dispatch', session.id, controlled.controllerRunId, pageId],
      ['click', session.id, controlled.controllerRunId, pageId],
    ]);
    assert.match(JSON.stringify(f.ok(await f.tool(provider, 'ponderosa_browser_inspect', {}))), /Synthetic confirmation/);
    assert.equal((await click(first)).status, 409);
    if (final) {
      assert.equal((await click(second)).body.code, 'hosted_submission_final_only');
      f.ok(await f.tool(provider, 'ponderosa_browser_close', {}));
      const released = f.ok(await f.api('GET', root + '/browser'));
      assert.equal(released.id, session.id);
      assert.equal(released.activePageId, pageId);
      assert.equal(released.controlOwner, 'operator');
      assert.equal(dispatched, 1);
    } else {
      acknowledged = false;
      assert.equal((await click(second)).status, 409);
      assert.deepEqual(actions(second).map(e => e.action), wholeChrome ? ['submission_dispatch', 'click'] : ['submission_dispatch']);
      if (wholeChrome) assert.equal(actions(second).at(-1).outcome, 'uncertain');
      assert.equal((await click(second)).status, 409);
      assert.equal(dispatched, 2);
    }
    provider.finish();
    await f.settled(agent.id);
    f.ok(await f.api('POST', path + '/detached', {}, headers));
    await client;
  } finally {
    releaseInspection.resolve();
    await f.dispose();
    await client;
  }
});

test('a timed out local network read does not fence ordinary browser preparation', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:1000});
  const url='https://fixture.invalid';
  const hub=new LocalBrowserHub(), grant=hub.claim(hub.pairing('chat').code,{url,title:'Fixture'},undefined,undefined,false,false,true);
  const {id}=grant.connection, {token}=grant;
  const driver=await hub.factory('chat',id)('session',()=>{},()=>{});
  const observation=driver.networkQuery({pageId:'1'});
  const command=await hub.poll(id,token);
  assert.equal(command.action,'network');
  t.mock.timers.tick(15000);
  assert.equal((await observation).coverage,'unavailable');
  hub.result(id,token,command.id,{},false);
  const inspected=driver.inspect();
  const next=await hub.poll(id,token);
  assert.equal(next.action,'inspect');
  hub.result(id,token,next.id,'fixture snapshot',false);
  assert.equal(await inspected,'fixture snapshot');
  await driver.close();
});

const {BrowserNetworkBuffer, readLocalNetworkResult}=networkObservation;
const networkOrigin='https://fixture.invalid';
const send=(buffer, event, data)=>buffer.cdp('Network.'+event,data,'main',networkOrigin);
const request=(id, overrides={})=>({
  requestId:id, frameId:'main', type:'Fetch', documentURL:networkOrigin+'/form',
  request:{url:networkOrigin+'/sensitive-path?token=private',method:'POST',headers:{Authorization:'private'},postData:'private'},
  ...overrides,
});

test('HTTP lifecycle is incremental, scoped and contains only projected metadata', t=>{
  t.mock.timers.enable({apis:['Date'],now:100_000});
  const buffer=new BrowserNetworkBuffer('cdp');
  const initial=buffer.read();
  assert.equal(initial.coverage,'lifecycle');
  assert.deepEqual(initial.entries,[]);
  send(buffer,'requestWillBeSent',request('other-frame',{frameId:'embedded'}));
  send(buffer,'requestWillBeSent',request('other-origin',{request:{url:'https://other.invalid/private',method:'POST'}}));
  send(buffer,'requestWillBeSent',request('observed'));
  const first=buffer.read(initial.cursor,1);
  assert.deepEqual(first.entries.map(e=>[e.phase,e.method]),[['started','POST']]);
  t.mock.timers.tick(178_000);
  send(buffer,'responseReceived',{requestId:'observed',response:{status:202,headers:{cookie:'private'}}});
  send(buffer,'loadingFinished',{requestId:'observed',encodedDataLength:123});
  const second=buffer.read(first.cursor,1);
  assert.equal(second.more,true);
  assert.equal(second.entries[0].status,202);
  const third=buffer.read(second.cursor);
  assert.deepEqual(third.entries.map(e=>e.phase),['finished']);
  assert.doesNotMatch(JSON.stringify([first,second,third]),/private|sensitive-path|fixture.invalid|observed/);
  assert.equal(new BrowserNetworkBuffer('cdp').read(first.cursor).state,'cursor_lost');
  t.mock.timers.tick(35_000);
  assert.equal(buffer.read(third.cursor).state,'expired');
  assert.deepEqual(buffer.read(initial.cursor).entries.length,3);
  t.mock.timers.tick(31_000);
  assert.equal(buffer.read(third.cursor).coverage,'unavailable');
});

test('Page Controls timing is partial and the local boundary strips unrecognized fields',()=>{
  const buffer=new BrowserNetworkBuffer('resource_timing');
  const start=buffer.read();
  buffer.timing(Date.now(),422);
  const page=buffer.read(start.cursor);
  assert.equal(page.coverage,'partial');
  assert.deepEqual(page.entries.map(x=>[x.phase,x.method,x.status]),[['resource_timing',undefined,422]]);
  const transmitted=readLocalNetworkResult({...page, secret:'private', entries:page.entries.map(e=>({...e,url:'private'}))});
  assert.deepEqual(transmitted,page);
  buffer.interrupt();
  assert.equal(buffer.read(page.cursor).state,'interrupted');
});

test('bounded history reports lost entries and captures redirects and failures',()=>{
  const buffer=new BrowserNetworkBuffer('cdp');
  const cursor=buffer.read().cursor;
  send(buffer,'requestWillBeSent',request('redirect'));
  send(buffer,'requestWillBeSent',request('redirect',{
    request:{url:'https://other.invalid/private',method:'POST'},redirectResponse:{status:303},
  }));
  send(buffer,'responseReceived',{requestId:'redirect',response:{status:200}});
  assert.deepEqual(buffer.read(cursor).entries.map(x=>x.phase),['started','redirected']);
  for(let i=0;i<400;i++){
    send(buffer,'requestWillBeSent',request(String(i)));
    send(buffer,'loadingFailed',{requestId:String(i),errorText:'private'});
  }
  const result=buffer.read(cursor);
  assert.equal(result.truncated,true);
  assert.equal(result.more,true);
  assert.equal(result.entries[0].phase,'started');
  assert.equal(result.entries[1].phase,'failed');
});

const v5Instance = '57cf5320-ff8e-4935-8add-9a412cd69f83';
function chromeSharing(now) {
  const hub = new LocalBrowserHub(now);
  const code = hub.pairing('chat', undefined, undefined, true).code;
  assert.throws(() => hub.claim(code, { url: 'https://fixture.invalid', title: 'Legacy' }), /protocol/);
  const grant = hub.claim(code, { url: 'https://fixture.invalid', title: 'Private title', instanceId: v5Instance });
  return { hub, grant, id: grant.connection.id, token: grant.token };
}
const sharedPage = (windowId, pageId = '1') => ({ pageId, windowId, url: 'https://fixture.invalid', title: 'Synthetic' });

test('v5 sharing defaults off, fences stale commands and keeps tab identity after a move', async () => {
  const { hub, grant, id, token } = chromeSharing();
  assert.equal(grant.connection.shareAllWindows, false);
  assert.equal(grant.connection.url, '');
  assert.throws(() => hub.factory('chat', id), /sharing is not active/);
  assert.throws(() => hub.state(id, 'wrong', false, 1, true), /authorization expired/);
  hub.state(id, token, false, 1, true);
  assert.throws(() => hub.factory('another-chat', id), /not available/);
  const driver = await hub.factory('chat', id)('session', () => {});
  const finish = async (action, value, args) => {
    const command = await hub.poll(id, token);
    assert.equal(command.action, action);
    if (args) assert.deepEqual(command.args, args);
    hub.result(id, token, command.id, value, false);
    return command;
  };
  const initial = driver.pages();
  await finish('pages', { activePageId: '1', pages: [sharedPage('2'), sharedPage('3', '8')] });
  assert.deepEqual((await initial).pages.map(page => [page.pageId,page.windowId]), [['1','2'],['8','3']]);
  const moved = driver.pages();
  await finish('pages', { activePageId: '1', pages: [sharedPage('4')] });
  assert.equal((await moved).pages[0].windowId, '4');
  await assert.rejects(driver.activatePage('8'), /Refresh Chrome tabs/);
  driver.setActionActor("agent");
  const pointer = driver.pointer(12, 34);
  await finish('pointer', { activity: { pageId: '1', x: 12, y: 34, text: 'untrusted value' } },
    { pageId: '1', windowId: '4', x: 12, y: 34, actor: 'agent' });
  await finish('info', { ...sharedPage('4'), width: 1280, height: 720 }, { pageId: '1', windowId: '4' });
  await pointer;
  assert.deepEqual(Object.keys(driver.activity()).sort(), ['at','height','kind','pageId','width','x','y']);
  const capture = driver.capture('1');
  const hidden = assert.rejects(capture, error => error.code === 'chrome_capture_unavailable' && /Bring this tab to the front/.test(error.message));
  await finish('pages', { activePageId: '1', pages: [sharedPage('4')] });
  await finish('info', { ...sharedPage('4'), width: 1280, height: 720 }, { pageId: '1', windowId: '4' });
  const screenshot = await hub.poll(id, token);
  assert.equal(screenshot.action, 'capture');
  hub.result(id, token, screenshot.id, { captureUnavailable: true }, true);
  await hidden;
  assert.equal(driver.isAlive(), true);
  assert.equal(driver.localActionUncertain(), false);
  const pending = driver.click('button'), rejected = assert.rejects(pending, /disconnected/);
  const old = await hub.poll(id, token);
  hub.state(id, token, false, 2, false);
  await rejected;
  assert.equal(driver.localDisconnectReason(), 'stopped');
  assert.equal(driver.localActionUncertain(), true);
  assert.equal(driver.localFallbackEligible(), false);
  assert.equal(driver.activity(), undefined);
  assert.throws(() => hub.result(id, token, old.id, {}, false), /Stale/);
  assert.equal(await hub.poll(id, token), null);
  assert.deepEqual(hub.list('chat').map(item => [item.connected,item.shareAllWindows,item.url]), [[true,false,'']]);
  hub.state(id, token, false, 3, true);
  const fresh = await hub.factory('chat', id)('new-session', () => {});
  assert.equal(fresh.isAlive(), true);
  assert.equal(driver.isAlive(), false);
  await driver.close();
  assert.equal(fresh.isAlive(), true);
  const inventory = fresh.pages();
  await finish('pages', { activePageId: '', pages: [] });
  assert.deepEqual(await inventory, { activePageId: '', pages: [] });
  const release = fresh.close();
  assert.equal((await hub.poll(id, token)).action, 'disconnect');
  hub.state(id, token, true, 4, false);
  await release;
  assert.deepEqual(hub.list('chat').map(item => [item.connected, item.claimed, item.shareAllWindows]), [[true, false, false]]);
});

test('v5 distinguishes an explicit offline signal, silence and a pending mutation', async () => {
  for (const mode of ['offline','silence','uncertain','stopped']) {
    let now = 0;
    const { hub, id, token } = chromeSharing(() => now);
    hub.state(id, token, false, 1, true);
    const driver = await hub.factory('chat', id)('session', () => {});
    if (mode === 'uncertain') {
      const pages = driver.pages(), lease = await hub.poll(id, token);
      hub.result(id, token, lease.id, { activePageId: '1', pages: [sharedPage('2')] }, false);
      await pages;
      const pending = assert.rejects(driver.navigate('https://fixture.invalid/next'), /disconnected/);
      await hub.poll(id, token);
      hub.detached(id, token, 'offline');
      await pending;
      assert.equal(driver.localActionUncertain(), true);
    } else if (mode === 'silence') now = 36_000;
    else hub.detached(id, token, mode);
    assert.equal(driver.localDisconnectReason(), mode === 'stopped' ? 'stopped' : 'offline');
    assert.equal(driver.localFallbackEligible(), mode === 'offline');
    assert.equal(driver.isAlive(), false);
    assert.throws(() => hub.state(id, token, false, 2, true), /Stale browser state/);
  }
});
