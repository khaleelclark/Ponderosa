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
  const unsupported = assert.rejects(pointer, /unavailable with local page controls/);
  const unavailable = await hub.poll(connection.id, token);
  assert.equal(unavailable.action, 'pointer');
  hub.result(connection.id, token, unavailable.id, { pageModeLimited: true }, true, true);
  await unsupported;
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

test('local submission consumes the attempt before transport and keeps click evidence separate from inspection', { timeout: 30000 }, async () => {
  const { fixture } = await import('../shared/fixture.mjs');
  const { AgentStore } = await import('../../packages/agents/dist/index.js');
  const { randomUUID } = await import('node:crypto');
  const origin = 'https://ponderosa.example';
  const key = 'PONDEROSA_LOCAL_BROWSER_SINGLE_TAB', originKey = 'PONDEROSA_LOCAL_BROWSER_ORIGIN';
  const previous = [process.env[key], process.env[originKey]];
  let f, store;
  try {
    process.env[key] = '1';
    process.env[originKey] = origin;
    f = await fixture({ storeFactory: dir => (store = new AgentStore(dir)) });
  } finally {
    for (const [i, name] of [key, originKey].entries()) {
      if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i];
    }
  }
  let client;
  try {
    const chat = await f.createChat('Local submission fixture');
    const agent = await f.createIdleAgent(chat, 'Application fixture agent');
    const root = `/api/projects/chat-browser:v1:${chat.id}`;
    const url = 'https://fixture.invalid/application';
    const offer = f.ok(await f.api('POST', root + '/local-browser/pair', { tabUrl: url }));
    const headers = { origin: 'chrome-extension://' + 'a'.repeat(32) };
    const grant = f.ok(await f.api('POST', '/api/local-browser/claim', {
      protocolVersion: 5, paused: false, singleTab: true, submissionClick: true, url, title: 'Fixture', code: offer.code,
    }, headers));
    headers['x-ponderosa-local-browser-token'] = grant.token;
    const path = '/api/local-browser/connections/' + grant.connection.id;
    const pageId = '5';
    let acknowledged = true, dispatched = 0, pageUrl = url;
    const actions = attemptId => store.readEvents(agent.id).map(row => row.event)
      .filter(event => event.type === 'browser_action' && event.attemptId === attemptId);
    const first = randomUUID(), second = randomUUID();
    client = (async () => {
      for (;;) {
        const poll = await f.api('POST', path + '/poll', {}, headers);
        if (poll.status === 401) break;
        const command = f.ok(poll);
        if (!command) continue;
        let value;
        if (command.action === 'pages') value = { activePageId: pageId, pages: [{ pageId, url: pageUrl, title: 'Fixture' }] };
        else if (command.action === 'info') value = { url: pageUrl, title: 'Fixture', width: 1280, height: 720 };
        else if (command.action === 'inspect') value = 'Synthetic confirmation';
        else {
          assert.equal(command.action, 'submissionClick');
          assert.deepEqual(command.args, { selector: '#submit', pageId });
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
    const provider = await f.hold(agent.id);
    const controlled = f.ok(await f.api('PUT', root + '/browser/control', {
      owner: 'agent', agentId: agent.id, expectedControlEpoch: session.controlEpoch,
    }));
    const click = (attempt_id, page_id = pageId) => f.tool(provider, 'ponderosa_browser_act', {
      action: 'click', selector: '#submit', page_id, consequence: 'submission', attempt_id,
    });
    assert.equal((await click(first, '6')).status, 409);
    assert.equal(actions(first).length, 0);
    f.ok(await click(first));
    assert.deepEqual(actions(first).map(e => [e.action, e.sessionId, e.executionId, e.pageId]), [
      ['submission_dispatch', session.id, controlled.controllerRunId, pageId],
      ['click', session.id, controlled.controllerRunId, pageId],
    ]);
    assert.match(JSON.stringify(f.ok(await f.tool(provider, 'ponderosa_browser_inspect', {}))), /Synthetic confirmation/);
    assert.equal((await click(first)).status, 409);
    acknowledged = false;
    assert.equal((await click(second)).status, 409);
    assert.deepEqual(actions(second).map(e => e.action), ['submission_dispatch']);
    assert.equal((await click(second)).status, 409);
    assert.equal(dispatched, 2);
    f.ok(await f.api('POST', path + '/detached', {}, headers));
  } finally {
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
