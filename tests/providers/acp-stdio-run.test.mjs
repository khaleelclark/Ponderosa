import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { AgentStore } from '@ponderosa/agents';
import { CAPABILITY_IDS } from '@ponderosa/core';
import { createFreshRunToolBinding } from '../../apps/server/dist/routes/fresh-run-tool-binding.js';
import { fixtureTestOptions, until, withFixture } from '../shared/fixture.mjs';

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
    const agent = await f.createIdleAgent(chat, 'Fresh broker fixture');
    const session = await f.hold(agent.id);
    const assertCurrent = f.turns.at(-1).input.assertCurrent;
    const bindingFor = run => createFreshRunToolBinding({
      run, tools: options.dynamicTools, assertCurrent, handle: options.handleDynamicToolCall,
    });
    const bind = (binding, run) => withStdioMcp({
      ...options, dynamicTools: binding.tools, handleDynamicToolCall: binding.handle,
    }, run);
    const text = 'Exact Run broker reply';
    const committed = Promise.withResolvers();
    const releaseReceipt = Promise.withResolvers();
    const binding = createFreshRunToolBinding({
      run: options.providerRun, tools: options.dynamicTools, assertCurrent,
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
      run: options.providerRun, tools: options.dynamicTools, assertCurrent,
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

    let receipt;
    await bind(binding, async rpc => {
      const tools = toolClient(rpc);
      assert.deepEqual(new Set((await rpc('tools/list')).tools.map(tool => tool.name)),
        new Set(['ponderosa_message', 'ponderosa_workspace_chat_status']));
      denied(await tools.read(chat.id), 401);
      denied(await tools.message({ text: 'Pre-input reply must not publish' }), 401);
      binding.openAfterOrderedInput();
      assert.equal(successful(await tools.read(chat.id)).chat.id, chat.id);
      assert.equal((await tools.message({ text, intent: 'broadcast' })).isError, true);
      const lostReceipt = tools.message({ text, idempotencyKey: 'fresh-broker-reply' });
      try {
        receipt = await Promise.race([
          committed.promise,
          lostReceipt.then(() => assert.fail('Broker returned before the canonical reply was observed')),
        ]);
        binding.revoke();
        f.ok(await f.api('POST', '/api/agents/' + agent.id + '/cancel',
          { targetRunId: options.providerRun.runId, idempotencyKey: randomUUID() }));
      } finally {
        releaseReceipt.resolve();
      }
      denied(await lostReceipt, 401);
      assert.throws(binding.openAfterOrderedInput, /cannot reopen/);
      denied(await tools.message({ text: 'Revoked endpoint must not publish' }), 401);
      await until(() => !session.isAlive(), 'fresh provider process drained');
    });
    await f.reopen();
    const replies = store.readCommunicationEvents(chat.projectId).filter(event =>
      event.sender.kind === 'agent' && event.sender.agentId === agent.id);
    assert.deepEqual(replies.map(event => [event.eventId, event.text]), [[receipt.eventId, text]]);
    const row = store.sqlite.prepare('SELECT payload_json FROM runtime_communications WHERE id=?').get(receipt.eventId);
    assert.equal(JSON.parse(row.payload_json).communication.text, text);
  }, { onProviderOpen: value => options = value, storeFactory: root => store = new AgentStore(root) });
});
