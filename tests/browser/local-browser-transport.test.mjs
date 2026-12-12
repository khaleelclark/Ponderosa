import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalBrowserHub } from '../../apps/server/dist/local-browser-hub.js';

// Exercise retained host transport, not the currently disabled new-pairing HTTP route.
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
  const closing = driver.close(), disconnect = await hub.poll(id, token);
  assert.equal(disconnect.action, 'disconnect'); hub.result(id, token, disconnect.id, null, false); await closing;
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
        if (method === 'Runtime.evaluate') {
          const held = await wait('cdp');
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
    expire() { time = 3000; }, moveTab(windowId) { tab.windowId = windowId; }, blockHeldResponse() { blockedHeldResponse = true; }, failDetach(value) { detachFails = value; },
    command(action, args = {}) { return { id: 'owned-command', action, args: { pageId: '2', windowId: '2', ...args }, connectionEpoch: connection.epoch, expiresAt: time + 1000 }; } };
}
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

const v5Instance = '57cf5320-ff8e-4935-8add-9a412cd69f83';
function chromeSharing(now) {
  const hub = new LocalBrowserHub(now);
  const code = hub.pairing('chat', true).code;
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

test('Chrome pairing HTTP requires explicit mode, exact Chat, instance and bearer', async t => {
  const { default: Fastify } = await import('../../apps/server/node_modules/fastify/fastify.js');
  const { registerLocalBrowserRoutes } = await import('../../apps/server/dist/routes/local-browsers.js');
  const app = Fastify();
  t.after(() => app.close());
  const hub = new LocalBrowserHub();
  registerLocalBrowserRoutes(app, {
    localBrowserHub: hub, projectExists: id => ['chat','other'].includes(id), projectDeletionInProgress: () => false,
    projectBrowserScope: id => ({ owner: { kind: 'chat', conversationId: id } }),
  });
  const post = (path, payload, token) => app.inject({ method: 'POST', path, payload,
    ...(token ? { headers: { authorization: 'Bearer ' + token } } : {}) });
  const pair = '/api/projects/chat/local-browser/pair';
  assert.equal((await post(pair, {})).statusCode, 409);
  const pairing = (await post(pair, { mode: 'chrome' })).json();
  assert.equal(pairing.code.length, 32);
  const body = { code: pairing.code, protocolVersion: 5, instanceId: v5Instance, paused: true, url: 'about:blank', title: 'Chrome' };
  assert.equal((await post('/api/local-browser/claim', { ...body, protocolVersion: 4 })).statusCode, 409);
  const claimed = (await post('/api/local-browser/claim', body)).json();
  assert.deepEqual(Object.keys(claimed).sort(), ['connection', 'token']);
  assert.deepEqual(Object.keys(claimed.connection), ['id']);
  assert.equal((await app.inject('/api/projects/chat/local-browser')).json()[0].instanceId, v5Instance);
  assert.equal((await post('/api/local-browser/claim', body)).statusCode, 401);
  const state = `/api/local-browser/connections/${claimed.connection.id}/state`;
  assert.equal((await post(state, { paused: false, shareAllWindows: true, epoch: 1 }, 'wrong')).statusCode, 401);
  assert.equal((await post(state, { paused: false, shareAllWindows: true, epoch: 1 }, claimed.token)).statusCode, 200);
  assert.deepEqual((await app.inject('/api/projects/other/local-browser')).json(), []);

  const legacyCode = hub.pairing('chat').code;
  const legacy = await post('/api/local-browser/claim', { ...body, code: legacyCode, protocolVersion: 4 });
  assert.equal(legacy.statusCode, 200);
  const { token: legacyToken, connection: legacyConnection } = legacy.json();
  assert.equal(typeof legacyToken, 'string');
  assert.deepEqual(legacyConnection, {
    id: legacyConnection.id, projectId: 'chat', url: 'about:blank', title: 'Chrome',
    connected: true, claimed: false, paused: true,
  });
});
