import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { AgentStore, CoordinationV3Store, publishManagedArtifactContentAsync } from '@ponderosa/agents';
import { CAPABILITY_IDS, connectorCapabilityId, resolveCapabilityPolicy, runtimeRestrictions } from '@ponderosa/core';
import { AssetStore } from '../../apps/server/dist/assets.js';
import { createAntigravityCheckpointStore } from "../../apps/server/dist/antigravity-checkpoint.js";
import { resolveAntigravityMacBacking } from '../../apps/server/dist/antigravity-mac-backing.js';
import { createAntigravityStagedRunLauncher } from '../../apps/server/dist/routes/antigravity-staged-run.js';
import { createFreshRunToolBinding } from '../../apps/server/dist/routes/fresh-run-tool-binding.js';
import { fixtureTestOptions, until, withFixture } from '../shared/fixture.mjs';

test('scoped headless model inheritance retains an exact saved ID when the catalog is cold or has changed', async () => {
  const { concreteRuntimeSelection } = await import('../../apps/server/dist/runtime-selection.js');
  const model = 'gemini-4-carbon-medium';
  const defaultModel = {id:'gemini-4-hydrogen-medium', label:'Hydrogen Medium', isDefault:true};
  const adapter = {canonicalFreshChatProfile:'enrolled', listModels:() => [defaultModel], listEfforts:() => []};
  assert.equal(concreteRuntimeSelection(adapter, [undefined, {model}]).model, model);
  assert.equal(concreteRuntimeSelection(adapter, [undefined, {model}], [defaultModel]).model, model);
  assert.equal(concreteRuntimeSelection(adapter, []).model, defaultModel.id);
});

const protocolVersion = '2025-06-18';
const relay = `
  const assert = require('node:assert/strict');
  const { createInterface } = require('node:readline');
  assert.ok(!Object.keys(process.env).some(name => name.startsWith('PONDEROSA_')));
  const input = createInterface({ input: process.stdin });
  input.on('line', line => process.send(JSON.parse(line)));
  input.once('close', () => process.disconnect());
  process.on('message', reply => process.stdout.write(JSON.stringify(reply) + '\\n'));
`;

async function withStdioMcp(options, work, assertCurrent) {
  // Test-only bootstrap: the parent owns the IPC channel and the host dispatcher.
  const descriptor = { name: 'ponderosa', command: process.execPath, args: ['-e', relay], env: [] };
  const bearer = options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN;
  assert.ok(bearer);
  assert.ok(!JSON.stringify(descriptor).includes(bearer));
  const child = spawn(descriptor.command, descriptor.args, {
    env: Object.fromEntries(descriptor.env.map(({ name, value }) => [name, value])),
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
  });
  const closed = once(child, 'close');
  const output = createInterface({ input: child.stdout });
  child.on('message', async ({ id, method, params }) => {
    if (id === undefined) return;
    let result;
    let error;
    try {
      if (method === 'initialize') {
        result = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'inert-run-fixture', version: '1' } };
      } else if (method === 'tools/list') {
        result = { tools: options.dynamicTools };
      } else if (method === 'tools/call') {
        let current = true;
        try { assertCurrent?.(); } catch { current = false; }
        const reply = current
          ? await options.handleDynamicToolCall({ id: String(id), name: params.name, arguments: params.arguments })
          : { success: false, text: JSON.stringify({ statusCode: 401, error: 'Stale fixture turn' }) };
        result = { isError: !reply.success, content: [{ type: 'text', text: reply.text }] };
      } else {
        error = { code: -32601, message: 'Unknown method' };
      }
    } catch {
      error = { code: -32603, message: 'Fixture dispatch failed' };
    }
    if (child.connected) child.send({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }, () => {});
  });

  let id = 0;
  const write = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
  const rpc = async (method, params) => {
    const next = once(output, 'line', { signal: AbortSignal.timeout(5000) });
    const requestId = ++id;
    write({ id: requestId, method, params });
    const [line] = await next;
    const reply = JSON.parse(line);
    assert.equal(reply.id, requestId);
    assert.equal(reply.error, undefined);
    return reply.result;
  };

  try {
    const init = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'inert', version: '1' } });
    assert.equal(init.protocolVersion, protocolVersion);
    write({ method: 'notifications/initialized' });
    await work(rpc);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    try { assert.deepEqual(await closed, [0, null]); }
    finally { clearTimeout(timer); output.close(); }
  }
}

function toolClient(rpc) {
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  return {
    call,
    read: chatId => call('ponderosa_workspace_chat_status', { chatId }),
    message: args => call('ponderosa_message', args),
  };
}

function successful(result) {
  assert.equal(result.isError, false, result.content[0].text);
  return JSON.parse(result.content[0].text);
}

function denied(result, statusCode) {
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).statusCode, statusCode);
}

test('ACP-shaped stdio MCP uses scoped Run tools and durable replies without exposing the bearer', fixtureTestOptions, async t => {
  let options, store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Stdio MCP Chat');
    const restricted = await f.createChat('Restricted Chat');
    const agent = await f.createIdleAgent(chat, 'Stdio fixture');
    f.ok(await f.api('PUT', '/api/conversations/' + restricted.id + '/capabilities',
      { revision: 0, restrictedCapabilityIds: [CAPABILITY_IDS.workspaceRead] }));
    f.ok(await f.api('PUT', '/api/agents/' + agent.id + '/capabilities',
      { revision: 0, restrictedCapabilityIds: [CAPABILITY_IDS.workspaceStartWork] }));

    const session = await f.hold(agent.id);
    const first = options;
    const firstTurn = f.turns.at(-1).input;
    first.assertRuntimeCurrent();
    const streamed = 'Inert provider activity before reply';
    session.events.push({ type: 'text', delta: streamed });
    await until(() => store.readEvents(agent.id).some(({ event }) => event.type === 'text' && event.delta === streamed),
      'inert provider text projected');

    let receipt;
    const message = { text: 'Durable stdio MCP reply', idempotencyKey: randomUUID() };
    await withStdioMcp(first, async rpc => {
      const names = (await rpc('tools/list')).tools.map(tool => tool.name);
      assert.ok(names.includes('ponderosa_workspace_chat_status'));
      assert.ok(names.includes('ponderosa_message'));
      assert.ok(!names.includes('ponderosa_workspace_start_work'));
      const tools = toolClient(rpc);
      assert.equal(successful(await tools.read(chat.id)).chat.id, chat.id);
      denied(await tools.read(restricted.id), 403);
      const unlisted = await tools.call('ponderosa_workspace_start_work', {});
      assert.equal(unlisted.isError, true);
      assert.match(unlisted.content[0].text, /Unavailable Ponderosa tool for this Run/);
      receipt = successful(await tools.message(message));
      assert.equal(receipt.intent, 'direct_to_user');
      assert.equal(successful(await tools.message(message)).eventId, receipt.eventId);
      session.finish();
      await f.settled(agent.id);
      await until(() => {
        try { firstTurn.assertCurrent(); return false; } catch { return true; }
      }, 'completed Run authority revoked');
      denied(await tools.read(chat.id), 401);
      denied(await tools.message({ text: 'Expired Run may not reply' }), 401);
    });

    f.plans.set(agent.id, [{ hold: true }]);
    const turnCount = f.turns.length;
    const followUpText = 'Read the same Chat in a follow-up.';
    await f.send(agent.id, followUpText);
    await until(() => f.turns.length > turnCount, 'follow-up reaches the inert provider');
    const followUp = f.sessions.get(agent.id);
    const current = f.turns.at(-1).input;
    assert.ok(JSON.stringify(current).includes(followUpText));
    assert.throws(firstTurn.assertCurrent, /lost current Run authority/);
    current.assertCurrent();
    await withStdioMcp(first, async rpc => {
      denied(await toolClient(rpc).message({ text: 'Old turn may not reply in current Run' }), 401);
    }, firstTurn.assertCurrent);
    await withStdioMcp(options, async rpc => {
      const tools = toolClient(rpc);
      assert.equal(successful(await tools.read(chat.id)).chat.id, chat.id);
      const run = (await f.detail(agent.id)).runs.find(run => run.status === 'running');
      f.ok(await f.api('POST', '/api/agents/' + agent.id + '/cancel',
        { targetRunId: run.id, idempotencyKey: randomUUID() }));
      denied(await tools.message({ text: 'Cancelled Run may not reply' }), 401);
      await until(() => !followUp.isAlive(), 'cancelled provider process drained');
      assert.equal(store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(run.id).status, 'cancelled');
    }, current.assertCurrent);

    await f.reopen();
    const events = store.readCommunicationEvents(chat.projectId)
      .filter(event => event.sender.kind === 'agent' && event.sender.agentId === agent.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventId, receipt.eventId);
    assert.equal(events[0].intent, 'user_dm');
    assert.equal(events[0].conversationId, chat.id);
    assert.equal(events[0].text, message.text);
    const row = store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(receipt.eventId);
    assert.equal(JSON.parse(row.payload_json).communication.text, message.text);
  }, { onProviderOpen: value => options = value, storeFactory: root => store = new AgentStore(root) });
});


test('fresh provider MCP binding fences canonical dispatch and permanently revokes the endpoint', fixtureTestOptions, async t => {
  let options, store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Fresh broker Chat');
    const other = await f.createChat('Other unrestricted Chat');
    const agent = await f.createIdleAgent(chat, 'Fresh broker fixture');
    const session = await f.hold(agent.id);
    const assertCurrent = f.turns.at(-1).input.assertCurrent;
    const bindingFor = run => createFreshRunToolBinding({
      run, chatId: chat.id, tools: options.dynamicTools, assertCurrent, handle: options.handleDynamicToolCall,
    });
    const bind = (binding, run) => withStdioMcp({
      ...options, dynamicTools: binding.tools, handleDynamicToolCall: binding.handle,
    }, run);
    const text = 'Exact Run broker reply';
    const committed = Promise.withResolvers();
    const releaseReceipt = Promise.withResolvers();
    const binding = createFreshRunToolBinding({
      run: options.providerRun, chatId: chat.id, tools: options.dynamicTools, assertCurrent,
      async handle(call) {
        const result = await options.handleDynamicToolCall(call);
        if (call.name === 'ponderosa_message' && result.success) {
          committed.resolve(JSON.parse(result.text));
          await releaseReceipt.promise;
        }
        return result;
      },
    });
    const wrongFence = bindingFor({ ...options.providerRun, fence: options.providerRun.fence + 1 });
    wrongFence.openAfterOrderedInput();
    await bind(wrongFence, async rpc => {
      const tools = toolClient(rpc);
      denied(await tools.read(chat.id), 401);
      denied(await tools.message({ text: 'Wrong fence must not publish' }), 401);
    });
    wrongFence.revoke();

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pending = createFreshRunToolBinding({
      run: options.providerRun, chatId: chat.id, tools: options.dynamicTools, assertCurrent,
      async handle(call) {
        entered.resolve();
        await release.promise;
        return options.handleDynamicToolCall(call);
      },
    });
    pending.openAfterOrderedInput();
    const late = pending.handle({ id: 'held', name: 'ponderosa_message', arguments: { text: 'Held reply must not publish' } });
    await entered.promise;
    pending.revoke();
    release.resolve();
    assert.equal(JSON.parse((await late).text).statusCode, 401);
    assert.equal(pending.committedReplyId(), undefined);

    let receipt;
    await bind(binding, async rpc => {
      const tools = toolClient(rpc);
      assert.deepEqual(new Set((await rpc('tools/list')).tools.map(tool => tool.name)),
        new Set(['ponderosa_message', 'ponderosa_workspace_chat_status']));
      denied(await tools.read(chat.id), 401);
      denied(await tools.message({ text: 'Pre-input reply must not publish' }), 401);
      binding.openAfterOrderedInput();
      assert.equal(successful(await tools.read(chat.id)).chat.id, chat.id);
      denied(await tools.read(other.id), 403);
      denied(await tools.call('ponderosa_workspace_chat_status', { title: 'Fresh broker Chat' }), 403);
      assert.equal((await tools.message({ text, intent: 'broadcast' })).isError, true);
      const lostReceipt = tools.message({ text, idempotencyKey: 'fresh-broker-reply' });
      try {
        receipt = await Promise.race([
          committed.promise,
          lostReceipt.then(() => assert.fail('Broker returned before the canonical reply was observed')),
        ]);
        assert.equal(binding.committedReplyId(), receipt.eventId);
        binding.revoke();
        session.finish();
        await f.settled(agent.id);
      } finally {
        releaseReceipt.resolve();
      }
      denied(await lostReceipt, 401);
      assert.equal(binding.committedReplyId(), receipt.eventId);
      assert.throws(binding.openAfterOrderedInput, /cannot reopen/);
      denied(await tools.message({ text: 'Revoked endpoint must not publish' }), 401);
    });
    const successor = await f.hold(agent.id);
    const active = createFreshRunToolBinding({
      run: options.providerRun, chatId: chat.id, tools: options.dynamicTools,
      assertCurrent: f.turns.at(-1).input.assertCurrent, handle: options.handleDynamicToolCall,
    });
    active.openAfterOrderedInput();
    await bind(active, async rpc => {
      assert.equal(successful(await toolClient(rpc).read(chat.id)).chat.id, chat.id);
      await bind(binding, async predecessor => {
        denied(await toolClient(predecessor).message({ text: 'Predecessor cannot publish' }), 401);
      });
    });
    f.ok(await f.api('POST', '/api/agents/' + agent.id + '/cancel',
      { targetRunId: options.providerRun.runId, idempotencyKey: randomUUID() }));
    await until(() => !successor.isAlive(), 'successor process drained');
    await f.reopen();
    const replies = store.readCommunicationEvents(chat.projectId).filter(event =>
      event.sender.kind === 'agent' && event.sender.agentId === agent.id);
    assert.deepEqual(replies.map(event => [event.eventId, event.text]), [[receipt.eventId, text]]);
    const row = store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(receipt.eventId);
    assert.equal(JSON.parse(row.payload_json).communication.text, text);
  }, { onProviderOpen: value => options = value, storeFactory: root => store = new AgentStore(root) });
});

const inertHeadless = `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const args = process.argv.slice(2);
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
assert.equal(process.env.PONDEROSA_AGENT_MESSAGE_TOKEN, undefined);
assert.equal(value('--model'), 'fixture');
assert.equal(value('--effort'), 'medium');
const { permissions, agentMode, toolPermission, allowNonWorkspaceAccess } = JSON.parse(value('--settings'));
assert.equal(agentMode, '');
assert.equal(toolPermission, 'request-review');
assert.equal(allowNonWorkspaceAccess, false);
assert.equal(value('--agent'), 'ponderosa-read-only');
const rule = fs.readFileSync('.agents/agents/ponderosa-read-only.md', 'utf8');
assert.match(rule, /tools:\\n  - read_file\\nexcludeDefaultComponents: true/);
assert.deepEqual(permissions.ask, ['mcp(native/ask_fixture)']);
assert.deepEqual(permissions.deny, ['command(*)', 'mcp(native/deny_fixture)', 'read_url(*)', 'execute_url(*)', 'write_file(*)', 'mcp(dormant_connector/*)']);
assert.ok(permissions.allow.includes('mcp(native/allow_fixture)'));
assert.ok(permissions.allow.includes('mcp(ponderosa_run/ponderosa_message)'));
const { mcpServers } = JSON.parse(fs.readFileSync('.agents/mcp_config.json', 'utf8'));
assert.deepEqual(Object.keys(mcpServers), ['ponderosa_run']);
const { serverUrl } = mcpServers.ponderosa_run;
let nextId = 0;
const call = async (url, method, params, headers = {}) => {
  const response = await fetch(url, {
    method: 'POST', headers: {'content-type': 'application/json', ...headers},
    body: JSON.stringify({jsonrpc:'2.0', id: ++nextId, method, params}),
  });
  return response.ok ? (await response.json()).result : response.status;
};
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const requested = value('--conversation');
const phase = Number(process.env.STAGED_PHASE);
const canonicalFresh = process.env.STAGED_CANONICAL === 'yes';
const session = canonicalFresh && phase === 2
  ? '15d81049-e995-4a29-b60c-35c7ae8dba5f' : '15d81049-e995-4a29-b60c-35c7ae8dba5e';
const step = (index, type, extra) => send({event:'step_update', step_update:{
  conversation_id: session, step_index:index, step_type:type, state:'DONE', ...extra,
}});
const message = text => ({name:'ponderosa_message', arguments:{text, idempotencyKey:text}});
async function run() {
  const old = phase > 1 ? JSON.parse(fs.readFileSync('inert-checkpoint.json', 'utf8')) : undefined;
  assert.equal(requested, canonicalFresh ? undefined : old?.session);
  assert.match(rule, new RegExp('Host fixture rule ' + phase));
  const init = await call(serverUrl, 'initialize', {protocolVersion:'2025-06-18'});
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal(await call(serverUrl, 'tools/list', {}, {origin:'https://invalid.example'}), 403);
  const names = (await call(serverUrl, 'tools/list', {})).tools.map(tool => tool.name).sort();
  assert.deepEqual(names, ['ponderosa_message', 'ponderosa_workspace_chat_status']);
  send({ event:'init', init:{cwd:process.cwd(), permission_mode:'request-review', agent:'ponderosa-read-only'} });
  for await (const line of createInterface({input:process.stdin})) {
    const {event, message:{content}} = JSON.parse(line);
    if (canonicalFresh) fs.writeFileSync('canonical-wire-' + phase, content);
    assert.equal(event, 'user');
    assert.match(content, new RegExp('Fixture input ' + phase));
    if (phase > 1) {
      const [background, current] = content.split('[CURRENT REQUEST | USER CONTENT]');
      if (canonicalFresh) {
        assert.match(background, /Conversation so far:/);
        assert.match(background, /Fixture input 1/);
        assert.match(background, /Durable staged reply 1/);
      } else {
        assert.match(background, /SHARED PROJECT HISTORY/);
      }
      assert.equal(current.includes('Fixture input 1'), false);
    }
    assert.equal(content.includes('Host fixture rule ' + phase), false);
    const before = await call(serverUrl, 'tools/call', message('pre-input is forbidden'));
    assert.equal(JSON.parse(before.content[0].text).statusCode, 401);
    if (old) {
      assert.notEqual(old.serverUrl, serverUrl);
      const retired = await call(old.serverUrl, 'tools/call', message('retired is forbidden')).catch(() => 'closed');
      assert.ok(retired === 'closed' || retired === 404);
    }
    const index = canonicalFresh ? 0 : 3 * (phase - 1);
    if (phase === 3) {
      // Even the correct saved ID cannot open a skipped input step.
      step(index + 1, 'user_input');
      await call(serverUrl, 'tools/call', message('wrong step is forbidden')).catch(() => undefined);
      return;
    }
    step(index, 'user_input');
    const readArgs = {name:'ponderosa_workspace_chat_status', arguments:{chatId:process.env.STAGED_CHAT}};
    let read;
    for (let attempt = 0; attempt < 30; attempt++) {
      read = await call(serverUrl, 'tools/call', readArgs);
      if (!read.isError) break;
      await delay(10);
    }
    assert.equal(read.isError, false);
    assert.equal(JSON.parse(read.content[0].text).chat.id, process.env.STAGED_CHAT);
    for (const name of ['fixture_connected_action', 'ponderosa_computer_use', 'ponderosa_browser_act']) {
      const denied = await call(serverUrl, 'tools/call', {name, arguments:{}});
      assert.equal(denied.isError, true);
      assert.equal(denied.content[0].text, 'Unavailable Ponderosa tool for this Run.');
    }
    const note = 'Durable staged reply ' + phase;
    const openingReply = {name:'ponderosa_message', arguments:{text:note}};
    // Discard the first opening receipt, then retry the same unkeyed call.
    if (phase === 1) await call(serverUrl, 'tools/call', openingReply);
    const reply = await call(serverUrl, 'tools/call', phase === 1 ? openingReply : message(note));
    assert.equal(reply.isError, false);
    const receipt = JSON.parse(reply.content[0].text);
    if (phase === 1) {
      assert.equal(receipt.replayed, true);
      const second = await call(serverUrl, 'tools/call', message('different opening reply'));
      assert.equal(second.isError, true);
      assert.equal(JSON.parse(second.content[0].text).statusCode, 409);
    }
    const eventId = receipt.eventId;
    fs.writeFileSync('native/conversations/' + session + '.db', 'native conversation at turn ' + phase);
    fs.writeFileSync('native/conversation_summaries.db', 'native index at turn ' + phase);
    fs.writeFileSync('native/presence/' + session + '.lock', 'stable presence fixture');
    if (process.env.STAGED_DIRTY_SEAL === 'yes') fs.writeFileSync('native/conversation_summaries.db-wal', 'leftover WAL');
    fs.writeFileSync('inert-checkpoint.json', JSON.stringify({session,serverUrl,eventId}));
    step(index + 1, 'tool', {state:'ACTIVE', tool_info:{name:'read-only telemetry'}});
    step(index + 1, 'tool', {tool_info:{name:'read-only telemetry'}});
    step(index + 2, 'agent_response', {text_delta:'staged output ' + phase});
    send({event:'result', result:{conversation_id:session, status:'SUCCESS', num_turns:canonicalFresh ? 1 : phase, response:note}});
  }
}
run().catch(error => { fs.writeFileSync('inert-error.txt', String(error.stack)); process.exit(1); });
`;

for (const mode of ['native', 'dirty', 'canonical', 'canonical-frame']) {
  const dirtySeal = mode === 'dirty';
  const badFrame = mode === 'canonical-frame';
  const canonicalFresh = mode === 'canonical' || badFrame;
  test(badFrame ? 'staged headless launcher refuses a substituted canonical frame before journaling submission' : canonicalFresh ? 'staged headless launcher seeds only completed Chat after server reopen with fresh native IDs' : dirtySeal
  ? 'staged headless launcher withholds the drained seal when SQLite leaves a sidecar'
  : 'staged headless launcher restores the exact checkpoint and rotates the broker after server reopen',
  { ...fixtureTestOptions, skip: process.platform === 'win32' || /\s/.test(process.execPath) }, async t => {
    let launcher, chat, store, stageConfig, phase = 0, nativeOptions, launches = 0, deliveryId, artifactId;
    const pendingText = 'Fixture pending passive message';
    const artifactName = 'unrelated-pinned-fixture.txt';
    const sessions = [];
    await withFixture(t, async f => {
      const root = await realpath(f.root);
      const workspace = join(root, 'staged-workspace');
      const bin = join(root, 'inert-agy');
      await mkdir(join(workspace, 'native/conversations'), {recursive:true, mode:0o700});
      await mkdir(join(workspace, 'native/presence'), {mode:0o700});
      await writeFile(bin, inertHeadless, {mode:0o700});
      chat = f.ok(await f.api('POST', '/api/chats',
        { label:'Staged headless', defaultEngine:'antigravity', hostPath:workspace }, { 'idempotency-key':randomUUID() }));
      stageConfig = {
        bin, workspace, chatId:chat.id, profileId:'inert-native-profile',
        canonicalFreshChat: canonicalFresh,
        nativeBackingFiles: canonicalFresh ? undefined : id => resolveAntigravityMacBacking(join(workspace, 'native'), id),
        permissions: {
          allow:['mcp(native/allow_fixture)'], ask:['mcp(native/ask_fixture)'],
          deny:['command(*)', 'mcp(native/deny_fixture)'],
        },
      };
      if (canonicalFresh) f.ok(await f.api('PUT', '/api/conversations/' + chat.id + '/capabilities', {
        revision:0, restrictedCapabilityIds:[CAPABILITY_IDS.filesystemWrite],
      }));
      phase = 1;
      const agent = f.ok(await f.api('POST', '/api/projects/' + chat.projectId + '/agents', {
        title:'Staged fixture', engine:'antigravity', conversationId:chat.id, initialMessage:'Fixture input 1',
        idempotencyKey:randomUUID(),
      }));
      const receipts = [];
      let previous = [];
      for (phase of [1, 2]) {
        if (phase === 2) {
          const oldStore = store;
          launcher = undefined;
          await f.reopen();
          assert.notEqual(store, oldStore);
          assert.equal(store.resumeSessionId(agent.id), '15d81049-e995-4a29-b60c-35c7ae8dba5e');
          if (canonicalFresh && !badFrame) {
            deliveryId = randomUUID();
            const createdAt = new Date().toISOString();
            store.sqlite.transaction(() => {
              store.sqlite.prepare(`
                INSERT INTO communication_v4_next_run_deliveries (
                  id, project_id, conversation_id, publisher_kind, publisher_user_id, publisher_label,
                  idempotency_key, payload_hash, text, recipient_agent_ids_json, created_at
                ) VALUES (?, ?, ?, 'operator', 'local-operator', 'User', ?, ?, ?, ?, ?)
              `).run(deliveryId, chat.projectId, chat.id, randomUUID(),
                createHash('sha256').update(pendingText).digest('hex'), pendingText, JSON.stringify([agent.id]), createdAt);
              store.sqlite.prepare(`
                INSERT INTO communication_v4_next_run_recipients
                  (delivery_id, agent_id, recipient_label, state, created_at) VALUES (?, ?, ?, 'pending', ?)
              `).run(deliveryId, agent.id, 'Staged fixture', createdAt);
            })();
            assert.deepEqual(new CoordinationV3Store(store.sqlite).pendingCommunicationV4NextRunDeliveries({
              projectId:chat.projectId, conversationId:chat.id, agentId:agent.id,
            }).map(row => row.id), [deliveryId]);
            artifactId = randomUUID();
            const body = Buffer.from(artifactName);
            await publishManagedArtifactContentAsync(f.dataDir, chat.projectId, artifactId, body);
            const artifact = {
              id:artifactId, projectId:chat.projectId, agentId:agent.id, originAgentId:agent.id,
              kind:'generated_file', path:artifactId + '.txt', summary:artifactName, mediaType:'text/plain',
              createdAt:new Date().toISOString(), size:body.length, sha256:createHash('sha256').update(body).digest('hex'),
            };
            const assets = new AssetStore(f.dataDir);
            assets.registerPublishedGeneratedArtifact(artifact, artifact);
            store.recordProjectArtifact({ ...artifact, pinned:true, visibility:'published' });
            assert.ok(store.getProjectContextArtifacts(chat.projectId, 100, chat.id).some(row => row.id === artifactId));
            assert.ok(assets.authoritativeGeneratedArtifact(chat.projectId, artifact));
          }
        }
        if (phase === 2 && canonicalFresh && !badFrame) {
          const result = await f.send(agent.id, 'Fixture input 2');
          const alias = `dispatch:${result.communicationEventId}:${agent.id}`;
          assert.ok(store.sqlite.prepare(
            'SELECT 1 FROM runtime_communication_activation_intake WHERE communication_id=? AND agent_id=?',
          ).get(alias, agent.id));
          assert.equal(store.sqlite.prepare(
            'SELECT 1 FROM runtime_communication_activation_intake WHERE communication_id=? AND agent_id=?',
          ).get(result.communicationEventId, agent.id), undefined);
        } else if (phase > 1) f.ok(await f.api('POST', '/api/conversations/' + chat.id + '/direct-messages', {
          text:'Fixture input ' + phase, recipients:[{agentId:agent.id}], idempotencyKey:randomUUID(),
        }));
        if (badFrame && phase === 2) {
          const refusal = await until(async () => (await f.detail(agent.id)).runs
            .find(run => run.title === 'Fixture input 2' && run.status === 'failed'), 'substituted frame refused');
          await until(() => sessions[1] && !sessions[1].isAlive(), 'refused process drained');
          const injection = store.sqlite.prepare(`
            SELECT submitted_at, acknowledged_at FROM scheduler_prompt_injections WHERE run_id=? AND kind='turn'
          `).get(refusal.id);
          assert.deepEqual(injection, { submitted_at:null, acknowledged_at:null });
          await assert.rejects(readFile(join(workspace, 'canonical-wire-2')), { code:'ENOENT' });
          return;
        }
        const settled = await f.settled(agent.id, previous).catch(async error => {
          t.diagnostic(JSON.stringify(store.sqlite.prepare('SELECT status, prompt_injection_state FROM scheduler_runs WHERE agent_id=?').all(agent.id)));
          t.diagnostic(JSON.stringify(store.readEvents(agent.id).map(entry => entry.event).filter(event => event.type === 'error')));
          t.diagnostic(await readFile(join(workspace, 'inert-error.txt'), 'utf8').catch(() => 'No inert child error'));
          throw error;
        });
        previous = settled.runs.map(run => run.id);
        if (dirtySeal) {
          await until(() => sessions[0] && !sessions[0].isAlive() &&
            readFile(join(workspace, '.agents/mcp_config.json')).then(() => false, error => error.code === 'ENOENT'),
          'drained process and staging cleanup');
          await f.reopen();
          assert.equal(launcher.sealedCheckpointFor(agent.id), undefined);
          assert.equal(store.sqlite.prepare(
            "SELECT count(*) AS count FROM host_lifecycle_commits WHERE kind='antigravity-drained-checkpoint.v1'",
          ).get().count, 0);
          assert.equal(launches, 1);
          return;
        }
        if (canonicalFresh) {
          const runId = settled.runs.find(run => run.title === 'Fixture input ' + phase).id;
          const receipt = await until(() => store.sqlite.prepare(`
            SELECT receipt_json FROM host_lifecycle_commits
            WHERE kind='antigravity-drained-human-turn.v1' AND identity=?
          `).get(runId), 'fresh native exit and staging cleanup');
          assert.equal(sessions[phase - 1].isAlive(), false);
          await assert.rejects(readFile(join(workspace, '.agents/mcp_config.json')), { code:'ENOENT' });
          const native = JSON.parse(await readFile(join(workspace, 'inert-checkpoint.json'), 'utf8'));
          const packet = store.getProviderInput(runId, true);
          assert.equal(JSON.parse(receipt.receipt_json).checkpoint.sessionId, native.session);
          assert.match(packet.exactPrompt, /Fixture input/);
          assert.equal(await readFile(join(workspace, 'canonical-wire-' + phase), 'utf8'), packet.exactPrompt);
          if (phase === 2) {
            assert.ok(!packet.exactPrompt.includes(pendingText) && !packet.exactPrompt.includes(artifactName));
            assert.ok(!JSON.stringify(packet.sourceManifest).includes(deliveryId));
            assert.ok(!JSON.stringify(packet.sourceManifest).includes(artifactId));
          }
          receipts.push(native);
          continue;
        }
        const checkpoint = await until(() => launcher.checkpointFor(agent.id), 'native exit and staging cleanup');
        assert.equal(checkpoint.sessionId, '15d81049-e995-4a29-b60c-35c7ae8dba5e');
        assert.equal(checkpoint.nextStep, phase * 3);
        assert.equal(checkpoint.inputStep, (phase - 1) * 3);
        assert.equal(checkpoint.completedTurns, phase);
        assert.equal(checkpoint.inputMessageId, settled.runs.find(run => run.title === 'Fixture input ' + phase).communicationEventId);
        assert.equal(launcher.sealedCheckpointFor(agent.id).profileId, 'inert-native-profile');
        assert.equal(sessions[phase - 1].isAlive(), false);
        assert.equal(sessions.length, phase);
        await assert.rejects(readFile(join(workspace, '.agents/mcp_config.json')), { code:'ENOENT' });
        receipts.push(JSON.parse(await readFile(join(workspace, 'inert-checkpoint.json'), 'utf8')));
        const runId = settled.runs.find(run => run.communicationEventId === checkpoint.inputMessageId).id;
        const obligations = store.sqlite.prepare(
          'SELECT state, satisfied_communication_id FROM required_reply_obligations WHERE run_id=?',
        ).all(runId);
        assert.deepEqual(obligations, phase === 1 ? [] : [{
          state:'satisfied', satisfied_communication_id:receipts[1].eventId,
        }]);
      }
      assert.equal(store.getCommunicationEvent(chat.projectId, receipts[0].eventId).intent, 'broadcast');
      assert.ok(['user_dm', 'direct_to_user'].includes(store.getCommunicationEvent(chat.projectId, receipts[1].eventId).intent));
      assert.notEqual(receipts[0].serverUrl, receipts[1].serverUrl);
      assert.notEqual(sessions[0].processIdentity.pid, sessions[1].processIdentity.pid);
      if (canonicalFresh) {
        assert.notEqual(receipts[0].session, receipts[1].session);
        assert.equal(launches, 2);
        await f.reopen();
        const events = store.readCommunicationEvents(chat.projectId)
          .filter(event => event.sender.kind === 'agent' && event.sender.agentId === agent.id);
        assert.deepEqual(events.map(event => event.eventId), receipts.map(receipt => receipt.eventId));
        assert.equal(store.sqlite.prepare(`
          SELECT state FROM communication_v4_next_run_recipients WHERE delivery_id=? AND agent_id=?
        `).get(deliveryId, agent.id).state, 'pending');
        // A previous Run that lost acknowledgement must never be reconstructed.
        const previousRun = previous.at(-1);
        assert.equal(store.sqlite.prepare(`
          UPDATE scheduler_prompt_injections SET state='submitted' WHERE run_id=? AND kind='turn'
        `).run(previousRun).changes, 1);
        await f.send(agent.id, 'Fixture input 3');
        await f.reopen();
        const held = store.sqlite.prepare(`
          SELECT activation.state, injection.submitted_at FROM agent_activations activation
          LEFT JOIN scheduler_run_activations attached ON attached.activation_id=activation.id
          LEFT JOIN scheduler_prompt_injections injection ON injection.run_id=attached.run_id AND injection.kind='turn'
          WHERE activation.agent_id=? AND json_extract(activation.payload_json,'$.communication.text')=?
        `).get(agent.id, 'Fixture input 3');
        assert.ok(held && ['pending', 'retry_pending', 'failed'].includes(held.state));
        assert.equal(held.submitted_at, null);
        assert.equal(launches, 2);
        return;
      }
      const lastSeal = launcher.sealedCheckpointFor(agent.id);
      phase = 3;
      await f.send(agent.id, 'Fixture input 3');
      const refused = await until(async () => {
        const run = (await f.detail(agent.id)).runs.find(run => !previous.includes(run.id));
        return run && !['preparing', 'running', 'cancelling'].includes(run.status) && run;
      }, 'wrong-step Run settles');
      assert.equal(refused.status, 'failed');
      await until(() => sessions[2] && !sessions[2].isAlive(), 'wrong-step process drained');
      assert.equal(launcher.checkpointFor(agent.id), undefined);
      assert.deepEqual(launcher.sealedCheckpointFor(agent.id), lastSeal);
      launcher = undefined;
      await f.reopen();
      phase = 4;
      await f.send(agent.id, 'Fixture input 4');
      await f.reopen();
      const next = store.sqlite.prepare(`
        SELECT state FROM agent_activations WHERE agent_id=? AND json_extract(payload_json,'$.communication.text')=?
      `).get(agent.id, 'Fixture input 4');
      assert.equal(next.state, 'pending');
      assert.equal((await f.detail(agent.id)).runs.some(run => run.title === 'Fixture input 4'), false);
      assert.equal(sessions.length, 3);
      const events = store.readCommunicationEvents(chat.projectId)
        .filter(event => event.sender.kind === 'agent' && event.sender.agentId === agent.id);
      assert.deepEqual(events.map(event => [event.eventId, event.text]),
        receipts.map((receipt, index) => [receipt.eventId, 'Durable staged reply ' + (index + 1)]));
      for (const event of events) {
        const row = store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(event.eventId);
        assert.equal(JSON.parse(row.payload_json).communication.text, event.text);
      }
    }, {
      storeFactory: root => store = new AgentStore(root),
      nativeAdapterForEngine: () => ({
        id:'antigravity', displayName:'Inert headless qualification', trustedSystemPromptChannel:'system',
        canonicalFreshChatProfile: canonicalFresh ? 'inert-native-profile' : undefined,
        listModels:() => [{id:'fixture', label:'Inert fixture'}], defaultModel:() => 'fixture',
        listEfforts:() => [{id:'medium', label:'Medium'}], defaultEffort:() => 'medium',
        capabilities:async () => ({persistentSessions:true, steering:false, commands:[], mcpServers:[], composerCapabilities:[]}),
        async *seed() { throw new Error('Expected a staged session'); },
        async *continue() { throw new Error('Expected a staged session'); },
        async openSession(options) {
          launcher ??= createAntigravityStagedRunLauncher({
            ...stageConfig, durableCheckpoint: createAntigravityCheckpointStore(store),
          });
          nativeOptions = {
            ...options,
            dynamicTools: [...options.dynamicTools, {name:'fixture_connected_action', description:'Unselected connector action', inputSchema:{type:'object'}}],
            systemPrompt:options.systemPrompt + '\nHost fixture rule ' + phase,
            onRuntimeSpawned(handle) {
              launches++;
              options.onRuntimeSpawned(handle);
              if (badFrame && phase === 2) {
                const substitute = 'Substitute persisted frame';
                assert.equal(store.sqlite.prepare(
                  'UPDATE provider_inputs SET provider_prompt=?, prompt_hash=? WHERE scheduler_run_id=?',
                ).run(substitute, createHash('sha256').update(substitute).digest('hex'), options.providerRun.runId).changes, 1);
              }
            },
            environment:{ ...options.environment, STAGED_PHASE:String(phase), STAGED_CHAT:chat.id,
              STAGED_DIRTY_SEAL:dirtySeal ? 'yes' : 'no', STAGED_CANONICAL:canonicalFresh ? 'yes' : 'no' },
            capabilityRestrictions: { ...options.capabilityRestrictions, restrictedConnectorNames: ['dormant_connector'] },
          };
          if (phase === 1) {
            const policy = resolveCapabilityPolicy([{
              scopeKind:'run', scopeId:options.providerRun.runId, label:'Run fixture',
              restrictedCapabilityIds:[CAPABILITY_IDS.filesystemWrite, connectorCapabilityId('antigravity', 'ponderosa_run')],
            }]);
            await assert.rejects(launcher.openSession({
              ...nativeOptions, capabilityRestrictions:runtimeRestrictions(policy, 'antigravity'),
            }), /Run broker is restricted by capability policy/);
            assert.equal(launches, 0);
            await assert.rejects(readFile(join(stageConfig.workspace, '.agents/mcp_config.json')), { code:'ENOENT' });
          }
          if (phase === 1) await assert.rejects(launcher.openSession({
            ...nativeOptions,
            capabilityRestrictions: { ...nativeOptions.capabilityRestrictions,
              restrictedCapabilityIds:[CAPABILITY_IDS.filesystemWrite, 'unknown.fixture'] },
          }), /cannot enforce a requested capability restriction/);
          if (phase === 2 && !canonicalFresh) {
            await assert.rejects(launcher.openSession({
              ...nativeOptions, resumeSessionId:randomUUID(),
            }), /checkpoint is unverified/);
            const {files:[db, index, presence], absent} = await stageConfig.nativeBackingFiles(nativeOptions.resumeSessionId);
            const original = await readFile(db);
            await writeFile(db, 'Changed native history');
            await assert.rejects(launcher.openSession(nativeOptions), /backing is missing or changed/);
            await writeFile(db, original);
            await rename(index, index + '.held');
            await assert.rejects(launcher.openSession(nativeOptions), /backing is missing or changed/);
            await rename(index + '.held', index);
            for (const path of absent) {
              await writeFile(path, 'unexpected SQLite sidecar');
              await assert.rejects(launcher.openSession(nativeOptions), /backing is missing or changed/);
              await unlink(path);
            }
            const indexBytes = await readFile(index);
            await writeFile(index, 'Unrelated shared index mutation');
            await assert.rejects(launcher.openSession(nativeOptions), /backing is missing or changed/);
            await writeFile(index, indexBytes);
            await rename(presence, presence + '.held');
            await symlink(presence + '.held', presence);
            await assert.rejects(launcher.openSession(nativeOptions), /backing is missing or changed/);
            await unlink(presence);
            await rename(presence + '.held', presence);
            assert.equal(launches, 1);
          }
          if (phase === 3) {
            const run = nativeOptions.providerRun;
            const checkpoint = createAntigravityCheckpointStore(store);
            const owner = {agentId:nativeOptions.agentId, chatId:chat.id, workspace:stageConfig.workspace, profileId:stageConfig.profileId};
            const rollback = Symbol('restore fixture rollback');
            assert.throws(() => store.sqlite.transaction(() => {
              const deleted = store.sqlite.prepare(`
                DELETE FROM required_reply_obligations WHERE satisfied_communication_id=?
              `).run(launcher.checkpointFor(owner.agentId).replyId);
              assert.equal(deleted.changes, 1);
              assert.throws(() => checkpoint.restore(run, owner, nativeOptions.resumeSessionId), /checkpoint is unverified/);
              throw rollback;
            })(), error => error === rollback);
          }
          const session = await launcher.openSession(nativeOptions);
          if (phase === 2 && !canonicalFresh) {
            const startTurn = session.startTurn.bind(session);
            session.startTurn = input => startTurn({
              ...input,
              beforeSubmit() {
                input.beforeSubmit?.();
                const run = nativeOptions.providerRun;
                const checkpoint = createAntigravityCheckpointStore(store);
                const owner = {agentId:nativeOptions.agentId, chatId:chat.id, workspace:stageConfig.workspace};
                const check = (runToCheck = run, inputId = input.clientMessageId, content = input.prompt) =>
                  checkpoint.assertSubmission(runToCheck, owner, inputId, content);
                check();
                const expectRefusal = /one current human input/;
                assert.throws(() => check({...run, fence:run.fence + 1}), expectRefusal);
                assert.throws(() => check(run, randomUUID()), expectRefusal);
                assert.throws(() => check(run, input.clientMessageId, input.prompt + ' changed'), expectRefusal);
                const rollback = Symbol('fixture rollback');
                const replacementPrompt = 'A different but internally consistent scheduler prompt';
                assert.throws(() => store.sqlite.transaction(() => {
                  assert.equal(store.sqlite.prepare(`
                    UPDATE scheduler_prompt_injections SET exact_prompt=?, prompt_hash=? WHERE run_id=?
                  `).run(replacementPrompt, createHash('sha256').update(replacementPrompt).digest('hex'), run.runId).changes, 1);
                  assert.throws(() => check(), expectRefusal);
                  throw rollback;
                })(), error => error === rollback);
                for (const sql of [
                  `UPDATE agent_activations SET payload_json=json_set(payload_json,'$.communication.sender.kind','agent')
                      WHERE id=(SELECT activation_id FROM scheduler_run_activations WHERE run_id=?)`,
                  `UPDATE required_reply_obligations SET state='cancelled' WHERE run_id=?`,
                  `INSERT INTO scheduler_run_activations (run_id,activation_id,attached_at)
                      SELECT ?,id,created_at FROM agent_activations
                      WHERE kind='managed_agent_opening' LIMIT 1`,
                ]) {
                  assert.throws(() => store.sqlite.transaction(() => {
                    assert.equal(store.sqlite.prepare(sql).run(run.runId).changes, 1);
                    assert.throws(() => check(), expectRefusal);
                    throw rollback;
                  })(), error => error === rollback);
                }
              },
            });
          }
          sessions.push(session);
          return session;
        },
      }),
    });
  });
}
