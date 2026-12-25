import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { CAPABILITY_IDS, PONDEROSA_BROWSER_TOOLS, PONDEROSA_COMPUTER_USE_TOOL, computerUseWithoutManagedBrowser } from '../../packages/core/dist/index.js';
import { encodeSessionTools } from '../../packages/engines/dist/ponderosa-mcp-contract.js';
import { until, withFixture } from '../shared/fixture.mjs';
import { inertClaudeHandoff } from '../shared/inert-claude-handoff.mjs';
import { inertCodex } from '../shared/inert-codex.mjs';

const oldToolNames = PONDEROSA_BROWSER_TOOLS.map(tool => tool.name);

test('nested Branch catalogs keep the boot-time managed browser policy', { timeout: 30000 }, async t => {
  const previous = process.env.PONDEROSA_MANAGED_BROWSER;
  t.after(() => {
    if (previous === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
    else process.env.PONDEROSA_MANAGED_BROWSER = previous;
  });
  process.env.PONDEROSA_MANAGED_BROWSER = 'off';
  await withFixture(t, async f => {
    process.env.PONDEROSA_MANAGED_BROWSER = 'on';
    const branch = f.ok(await f.api('POST', '/api/branches', { name: 'Policy fixture', idempotencyKey: randomUUID() }));
    const chat = f.ok(await f.api('POST', `/api/branches/${branch.id}/chats`, { label: 'Worker Chat', defaultEngine: 'codex' },
      { 'idempotency-key': randomUUID() }));
    const agent = f.ok(await f.api('POST', `/api/branches/engine/projects/${chat.projectId}/agents`,
      { title: 'Worker', engine: 'codex', conversationId: chat.id, idempotencyKey: randomUUID() }));
    for (const scope of ['/api/workspace', '/api/branches/engine/workspace', `/api/branches/${branch.id}`,
      `/api/branches/${branch.id}/chats/${chat.id}`, `/api/branches/${branch.id}/agents/${agent.id}`]) {
      const { catalog } = f.ok(await f.api('GET', scope + '/capabilities'));
      assert.doesNotMatch(JSON.stringify(catalog), /ponderosa_browser_|supported browser upload/);
      for (const id of [CAPABILITY_IDS.browserRead, CAPABILITY_IDS.browserInteract]) {
        const browser = catalog.find(item => item.id === id);
        assert.equal(browser?.available, false);
        assert.match(browser.unavailableReason, /disabled on this installation/);
      }
    }
  });
});

function checkOffTools(tools, systemPrompt) {
  assert.deepEqual(tools.filter(tool => tool.name.startsWith('ponderosa_browser_')).map(tool => tool.name), []);
  assert.ok(tools.some(tool => tool.name === 'ponderosa_message'));
  assert.ok(tools.some(tool => tool.name === 'ponderosa_import_file'));
  assert.ok(tools.some(tool => tool.name === 'ponderosa_history'));
  assert.equal(/browser upload|Browser panel|ponderosa_browser_upload/i.test(tools.map(tool => tool.description).join('\n')), false);
  assert.equal(/Browser panel|ponderosa_browser_upload/i.test(systemPrompt ?? ''), false);
  assert.equal(/Playwright/.test(systemPrompt ?? ''), true);
}

test('off-mode Computer Use describes only platform-appropriate URL authority', () => {
  const editor = computerUseWithoutManagedBrowser('editor');
  const desktop = computerUseWithoutManagedBrowser('desktop');
  assert.deepEqual(editor.inputSchema.properties.app.enum, ['editor']);
  assert.equal(Object.hasOwn(editor.inputSchema.properties, 'url'), false);
  assert.deepEqual(desktop.inputSchema.properties.app.enum, ['desktop']);
  const urlGuidance = desktop.inputSchema.properties.url.description;
  assert.match(urlGuidance, /authorized.*Safari.*Chrome/i);
  assert.match(urlGuidance, /windowId/);
  assert.doesNotMatch(urlGuidance, /Required when opening Browser|saved browser/i);
  for (const tool of [editor, desktop]) {
    assert.doesNotMatch(tool.description, /prefer the Browser tools|saved browser/i);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  assert.deepEqual(PONDEROSA_COMPUTER_USE_TOOL.inputSchema.properties.app.enum, ['editor', 'browser', 'desktop']);
  assert.equal(PONDEROSA_COMPUTER_USE_TOOL.inputSchema.properties.url.description, 'Required when opening Browser.');
  assert.match(PONDEROSA_COMPUTER_USE_TOOL.description, /approved saved browser and URL/);
});

async function checkMcpDiscovery(tools) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../packages/engines/dist/ponderosa-mcp.js', import.meta.url))], {
    env: {
      PATH: process.env.PATH, PONDEROSA_AGENT_TOOL_DEFINITIONS: encodeSessionTools(tools),
      PONDEROSA_AGENT_TOOL_NAMES: JSON.stringify([...tools.map(tool => tool.name), ...oldToolNames]),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const response = once(lines, 'line', { signal: AbortSignal.timeout(5_000) });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    const [line] = await response;
    const names = JSON.parse(line).result.tools.map(tool => tool.name);
    assert.deepEqual(names, tools.map(tool => tool.name.replace(/^ponderosa_/, '')));
  } finally {
    lines.close();
    child.stdin.end();
    await exited;
  }
}

for (const { engine, changedSettings, lostAck } of [{ engine: 'codex' }, { engine: 'claude' }, { engine: 'codex', changedSettings: true }, { engine: 'codex', lostAck: true }]) {
  test(changedSettings ? 'installation off keeps a mixed settings change queued and blocks a stale native command'
    : lostAck ? 'installation off retains the exact activation when replacement input acknowledgement is lost'
    : `installation off refreshes the retained ${engine} contract without an old-session turn`, { timeout: 45_000 }, async t => {
    const given = process.env.PONDEROSA_MANAGED_BROWSER;
    t.after(() => {
      if (given === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
      else process.env.PONDEROSA_MANAGED_BROWSER = given;
    });
    process.env.PONDEROSA_MANAGED_BROWSER = 'on';
    let store, native;
    const codex = engine === 'codex';
    let port;
    if (!codex) {
      const listener = createServer().listen(0, '127.0.0.1');
      await once(listener, 'listening');
      port = listener.address().port;
      await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }
    const agentBaseUrl = port ? `http://127.0.0.1:${port}` : undefined;
    const turns = async () => codex
      ? (await native.requests()).filter(row => row.method === 'turn/start')
      : (await native.frames()).filter(row => row.kind === 'input' && row.frame.type === 'user');
    const turnSession = row => codex ? row.params.threadId : row.session;
    const answer = (text, session) => codex
      ? native.sendTool('ponderosa_message', { text }, { threadId: session }) : native.publishAnswer(text);
    await withFixture(t, async f => {
      if (port) await f.listen({ host: '127.0.0.1', port });
      const chat = f.ok(await f.api('POST', '/api/chats', { label: 'Contract continuity', defaultEngine: engine },
        { 'idempotency-key': randomUUID() }));
      const agent = f.ok(await f.api('POST', `/api/projects/${chat.projectId}/agents`, {
        title: 'Worker', engine, conversationId: chat.id, idempotencyKey: randomUUID(),
      }));
      f.ok(await f.api('PATCH', '/api/workspace/preferences', { contextRolloverEnabled: false }));
      await f.send(agent.id, 'Remember the synthetic inventory.');
      const initial = await until(async () => (await turns())[0], 'initial native turn');
      await answer('The test inventory has two entries.', turnSession(initial));
      await f.settled(agent.id);
      const old = store.resumeSessionState(agent.id);
      const oldPacket = store.acceptedProviderSessionInput(agent.id);
      assert.equal(old?.sessionId, turnSession(initial));
      assert.deepEqual(oldPacket.sourceManifest.normalRuntimeContract.dynamicTools
        .filter(tool => tool.name.startsWith('ponderosa_browser_')).map(tool => tool.name), oldToolNames);
      f.ok(await f.api('POST', '/api/deployment/drain'));
      const queuedText = 'Please finish the exact queued inventory follow-up.';
      await f.send(agent.id, queuedText);
      const queued = store.sqlite.prepare(`SELECT id,scope_key,state FROM agent_activations WHERE agent_id=?
        AND json_extract(payload_json,'$.communication.text')=?`).get(agent.id, queuedText);
      assert.equal(queued?.state, 'pending');
      assert.equal(queued.scope_key, `conversation:${chat.id}`);
      if (changedSettings) f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, { instructions: 'Apply different inventory instructions.' }));
      process.env.PONDEROSA_MANAGED_BROWSER = 'off';
      await f.reopen();
      if (port) await f.listen({ host: '127.0.0.1', port });
      if (lostAck) await native.loseNextTurnAcknowledgement();
      f.ok(await f.api('POST', '/api/deployment/resume'));
      if (changedSettings) {
        await until(() => store.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
          AND source_kind='settings_transition_reservation_wait'`).get(queued.id), 'exact pre-lease hold');
        assert.equal((await turns()).length, 1);
        assert.equal(store.resumeSessionId(agent.id), old.sessionId);
        const result = await f.api('POST', `/api/agents/${agent.id}/provider-commands`, { name: 'compact' });
        assert.equal(result.status, 503);
        assert.equal(result.body.code, 'managed_browser_disabled');
        assert.equal((await native.requests()).filter(row => ['thread/start','thread/resume'].includes(row.method)).length, 1);
        return;
      }
      const fresh = await until(async () => (await turns())[1], 'off mode native turn');
      const generation = turnSession(fresh);
      assert.notEqual(generation, old.sessionId, 'the old generation must never receive another provider turn');
      if (lostAck) {
        assert.ok(JSON.stringify(fresh.params.input).includes(queuedText));
        const readCustody = () => store.sqlite.prepare(`SELECT a.id,a.state activationState,a.scope_key,
          i.state injectionState,i.submitted_at,i.acknowledged_at,r.id runId,r.status
          FROM agent_activations a JOIN prompt_injection_members member ON member.activation_id=a.id
          JOIN scheduler_prompt_injections i ON i.id=member.injection_id
          JOIN scheduler_runs r ON r.id=i.run_id
          WHERE a.id=? AND i.kind='turn' AND i.submitted_at IS NOT NULL`).all(queued.id);
        const held = await until(() => {
          const rows = readCustody();
          return rows.length === 1 && rows[0].status === 'outcome_unknown' ? rows[0] : undefined;
        }, 'uncertain custody of the original submitted activation');
        assert.equal(held.id, queued.id);
        assert.equal(held.scope_key, queued.scope_key);
        assert.equal(held.activationState, 'outcome_unknown');
        assert.equal(held.injectionState, 'outcome_unknown');
        assert.equal(held.acknowledged_at, null);
        assert.equal(store.resumeSessionId(agent.id), old.sessionId);
        await f.reopen();
        f.ok(await f.api('POST', '/api/deployment/resume'));
        assert.deepEqual(readCustody(), [held]);
        assert.equal(store.resumeSessionId(agent.id), old.sessionId);
        assert.equal((await turns()).length, 2);
        assert.equal(store.sqlite.prepare('SELECT COUNT(*) AS count FROM context_rollovers WHERE agent_id=?').get(agent.id).count, 0);
        return;
      }
      const execution = await until(() => store.sqlite.prepare(`SELECT i.run_id FROM scheduler_prompt_injections i
        JOIN prompt_injection_members member ON member.injection_id=i.id
        WHERE member.activation_id=? AND i.kind='turn' AND i.state='acknowledged'`).get(queued.id)?.run_id,
        'acknowledgement for the exact queued activation');
      const packet = store.getProviderInput(execution, true);
      const tools = packet.sourceManifest.normalRuntimeContract.dynamicTools;
      checkOffTools(tools, packet.exactSystemPrompt);
      assert.ok(packet.exactPrompt.includes(queuedText));
      const opens = codex ? (await native.requests()).filter(row => ['thread/start','thread/resume'].includes(row.method))
        : (await native.frames()).filter(row => row.kind === 'open');
      assert.equal(opens.length, 2, 'one cold launch and one off-mode replacement');
      if (codex) {
        assert.deepEqual(opens.map(row => row.method), ['thread/start','thread/start']);
        checkOffTools(opens[1].params.dynamicTools, packet.exactSystemPrompt);
      } else {
        assert.equal(opens[1].resume, false);
        await checkMcpDiscovery(tools);
      }
      const reply = 'The queued inventory follow-up is complete.';
      await answer(reply, generation);
      const completed = await f.settled(agent.id);
      assert.equal(completed.messages.filter(message => message.text === reply).length, 1);
      assert.equal(store.resumeSessionId(agent.id), generation);
      assert.equal((await turns()).length, 2);
      const custody = store.sqlite.prepare(`SELECT i.state,i.activation_ids_json,r.scope_key,r.status
        FROM scheduler_prompt_injections i JOIN prompt_injection_members member ON member.injection_id=i.id
        JOIN scheduler_runs r ON r.id=i.run_id WHERE member.activation_id=? AND i.kind='turn' AND i.submitted_at IS NOT NULL`).all(queued.id);
      assert.deepEqual(custody, [{ state:'acknowledged', activation_ids_json:JSON.stringify([queued.id]), scope_key:queued.scope_key, status:'completed' }]);
      assert.equal(store.sqlite.prepare('SELECT COUNT(*) AS count FROM context_rollovers WHERE agent_id=?').get(agent.id).count, 0);
      const followUp = 'Check the inventory once more.';
      await f.send(agent.id, followUp);
      const cached = await until(async () => (await turns())[2], 'off-mode cached continuation');
      assert.equal(turnSession(cached), generation);
      await answer('The inventory is unchanged.', generation);
      await f.settled(agent.id);
      checkOffTools(store.acceptedProviderSessionInput(agent.id).sourceManifest.normalRuntimeContract.dynamicTools,
        store.acceptedProviderSessionInput(agent.id).exactSystemPrompt);
    }, {
      agentBaseUrl,
      storeFactory: dir => (store = new AgentStore(dir)),
      nativeAdapterForEngine: async root => (native = codex
        ? await inertCodex(root, { advertiseModels: true, uniqueThreads: true }) : await inertClaudeHandoff(root, { expectedOrigin: agentBaseUrl })).adapter,
    });
  });
}

test('cold-off Assistant, Workspace worker and managed teammate share the browser-free contract', { timeout: 45_000 }, async t => {
  const given = process.env.PONDEROSA_MANAGED_BROWSER;
  t.after(() => {
    if (given === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
    else process.env.PONDEROSA_MANAGED_BROWSER = given;
  });
  process.env.PONDEROSA_MANAGED_BROWSER = 'on';
  const launches = new Map();
  await withFixture(t, async f => {
    const archived = await f.createChat('Historical files');
    const publisher = await f.createIdleAgent(archived, 'Publisher');
    const source = path.join(archived.workingDirectory, 'historical.txt');
    const bytes = Buffer.from('Synthetic artifact stored while managed browsing was enabled.');
    await writeFile(source, bytes);
    const session = await f.hold(publisher.id);
    const { artifact } = f.ok(await f.tool(session, 'ponderosa_import_file', { path: 'historical.txt' }));
    await rm(source);
    f.ok(await f.tool(session, 'ponderosa_message', { text: 'The file is ready.', artifactIds: [artifact.id] }));
    session.finish();
    await f.settled(publisher.id);
    process.env.PONDEROSA_MANAGED_BROWSER = 'off';
    await f.reopen();
    const historical = await f.api('GET', artifact.downloadUrl);
    f.ok(historical);
    assert.deepEqual(historical.rawBody, bytes);

    const assistant = f.ok(await f.api('POST', '/api/branches/assistant', { initialize: true })).app;
    const team = await f.createChat('Managed team');
    const manager = await f.createIdleAgent(team, 'Manager');
    const teammate = await f.createIdleAgent(team, 'Teammate', manager.id);
    let worker, failure;
    f.plans.set(assistant.agentId, [{ output: false, run: async session => {
      try {
        const { chat } = f.ok(await f.tool(session, 'ponderosa_workspace_create_chat', {
          label: 'New task destination', engine: 'codex', idempotencyKey: randomUUID(),
        }));
        worker = f.ok(await f.tool(session, 'ponderosa_workspace_start_work', {
          chatId: chat.id, title: 'Worker', engine: 'codex', text: 'Complete this synthetic task.', idempotencyKey: randomUUID(),
        }));
      } catch (error) { failure = error; }
    } }]);
    f.ok(await f.api('POST', `/api/branches/engine/agents/${assistant.agentId}/messages`, {
      text: 'Start work in a new Chat.', idempotencyKey: randomUUID(),
    }));
    await f.send(teammate.id, 'Check the shared task.');
    await until(() => worker || failure, 'Workspace worker provisioned');
    if (failure) throw failure;
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    await f.settled(worker.agentId);
    await f.settled(teammate.id);
    for (const id of [assistant.agentId, worker.agentId, teammate.id]) {
      const launch = launches.get(id);
      checkOffTools(launch.dynamicTools, launch.systemPrompt);
      assert.equal(Object.hasOwn(launch.environment, 'PONDEROSA_AGENT_BROWSER_URL'), false);
    }
    assert.ok(launches.get(assistant.agentId).dynamicTools.some(tool => tool.name === 'ponderosa_assistant_task'));
    const catalog = f.ok(await f.api('GET', `/api/conversations/${team.id}/capabilities`)).catalog;
    const browser = catalog.find(capability => capability.id === 'browser.interact');
    assert.equal(browser.available, false);
    assert.deepEqual(browser.includedTools, []);
  }, { onProviderOpen: options => launches.set(options.agentId, options) });
});
