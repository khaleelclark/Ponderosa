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
import { CoordinationV3ContextRecoveryAuthority } from '../../packages/agents/dist/coordination-v3-context-recovery-authority.js';
import { AgentStore, CoordinationV3Store } from '../../packages/agents/dist/index.js';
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

for (const recovery of ['explicit', 'later seed', 'later seed missing source', 'automatic', 'changed instructions', 'replacement lost acknowledgment', 'cancel after reconstruction', 'cancel after reconstruction missing source', 'missing steering proof', 'revoked steering proof', 'late steering proof']) {
  test(`installation off handles an uncertain Codex generation with ${recovery} recovery`, { timeout: 45_000 }, async t => {
    const previous = process.env.PONDEROSA_MANAGED_BROWSER;
    t.after(() => {
      if (previous === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
      else process.env.PONDEROSA_MANAGED_BROWSER = previous;
    });
    process.env.PONDEROSA_MANAGED_BROWSER = 'on';
    let store, native;
    const turns = async () => (await native.requests()).filter(row => row.method === 'turn/start');
    await withFixture(t, async f => {
      const chat = await f.createChat('Retired contract with a held outcome');
      const agent = await f.createIdleAgent(chat, 'Codex');
      f.ok(await f.api('PATCH', '/api/workspace/preferences', { contextRolloverEnabled: false }));
      await f.send(agent.id, 'Record the accepted synthetic inventory.');
      const opening = await until(async () => (await turns())[0], 'accepted old-generation opening');
      const sessionId = opening.params.threadId;
      const checkSteeringProof = recovery.endsWith('steering proof');
      await native.sendTool('ponderosa_message', { text: 'The synthetic inventory is ready.' }, { threadId: sessionId, keepTurnOpen: checkSteeringProof });
      if (checkSteeringProof) {
        await until(async () => (await f.detail(agent.id)).messages.some(message => message.text === 'The synthetic inventory is ready.'), 'exact opening reply');
      } else {
        await f.settled(agent.id);
        await native.loseNextTurnAcknowledgement();
      }
      const unknown = await f.send(agent.id, 'Unknown write marker requiring reconciliation.', checkSteeringProof ? { activeRunDelivery: 'steer' } : {});
      if (checkSteeringProof) {
        await until(() => store.sqlite.prepare("SELECT 1 FROM scheduler_prompt_injections WHERE kind='steer' AND state='outcome_unknown'").get(), 'uncertain steer');
        await native.sendTool('ponderosa_team_directory', {}, { threadId: sessionId });
        await f.settled(agent.id);
      }
      const boundary = await until(() => store.uncertainProviderContextRecoveryBoundary(agent.id), 'retained uncertain generation');
      assert.equal(boundary.providerSessionId, sessionId);
      const snapshot = () => ({
        attempts: store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? ORDER BY id').all(boundary.sourceRunId),
        replies: store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(boundary.sourceRunId),
        owner: store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),
      });
      const heldSource = snapshot();
      assert.equal(heldSource.owner.status, checkSteeringProof ? 'completed' : 'outcome_unknown');
      const nativeOpens = async () => (await native.requests()).filter(frame =>
        ['thread/start','thread/resume','thread/compact/start'].includes(frame.method));
      const opensBeforeRetirement = (await nativeOpens()).length;
      process.env.PONDEROSA_MANAGED_BROWSER = 'off';
      await f.reopen();
      if (recovery !== 'automatic') {
        const response = await f.api('POST', `/api/agents/${agent.id}/context-recoveries`, {
          idempotencyKey: randomUUID(), expectedSessionId: sessionId, expectedSourceRunId: boundary.sourceRunId,
          expectedToolContractHash: boundary.toolContractHash, acknowledgeUnknownEffects: true,
        });
        assert.equal(response.status, 409);
        assert.equal(response.body.request.sourceRunId, boundary.sourceRunId);
      }
      if (checkSteeringProof) {
        const corruptSteer = () => assert.equal(store.sqlite.prepare(`UPDATE agent_activations
          SET payload_json=json_set(payload_json,'$.communication.eventId','contradictory-fixture-event')
          WHERE id=?`).run(unknown.deliveryId).changes, 1);
        const authority = CoordinationV3ContextRecoveryAuthority.prototype;
        const pendingInputs = authority.pendingMaintenanceInputIds;
        let sawMaintenanceInput = false;
        t.mock.method(authority, 'pendingMaintenanceInputIds', function(input, firstOnly) {
          const ids = pendingInputs.call(this, input, firstOnly);
          if (input.agentId === agent.id && ids.length) sawMaintenanceInput = true;
          return ids;
        });
        let reserved = false;
        let rolloverId;
        if (recovery === 'missing steering proof') {
          corruptSteer();
        } else if (recovery === 'late steering proof') {
          const requestRollover = CoordinationV3Store.prototype.requestContextRollover;
          t.mock.method(CoordinationV3Store.prototype, 'requestContextRollover', function(input) {
            const result = requestRollover.call(this, input);
            if (input.agentId === agent.id && input.recoveryReconstruction) {
              corruptSteer();
              reserved = true;
              rolloverId = result.rollover.id;
            }
            return result;
          });
        } else {
          const reserve = authority.reserveRetiredBrowserReconstruction;
          t.mock.method(authority, 'reserveRetiredBrowserReconstruction', function(agentId, id, proof) {
            reserve.call(this, agentId, id, proof);
            if (agentId === agent.id) {
              corruptSteer();
              reserved = true;
            }
          });
        }
        const later = await f.send(agent.id, 'Independent work while steering proof is unavailable.');
        await until(() => sawMaintenanceInput && (recovery === 'missing steering proof' || reserved), 'explicit hold evaluated by canonical maintenance');
        const otherChat = await f.createChat('Unrelated recovery control');
        const other = await f.createIdleAgent(otherChat, 'Control Codex');
        await f.send(other.id, 'Reply in an independent Chat.');
        const control = await until(async () => (await turns()).find(frame =>
          JSON.stringify(frame.params.input).includes('Reply in an independent Chat.')), 'other Chat proceeds');
        await native.sendTool('ponderosa_message', { text: 'Control completed.' }, { threadId: control.params.threadId });
        await f.settled(other.id);
        await f.reopen();
        const held = new CoordinationV3Store(store.sqlite).contextRecovery.active(agent.id);
        assert.ok(held, 'explicit recovery remains held');
        assert.equal(Boolean(held.progress?.retiredBrowserReconstruction), reserved);
        assert.equal(held.progress?.reconstructionRolloverId, rolloverId);
        assert.equal(store.resumeSessionId(agent.id), sessionId);
        assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(later.deliveryId).state, 'pending');
        assert.deepEqual(snapshot(), heldSource);
        assert.deepEqual((await nativeOpens()).slice(opensBeforeRetirement).map(frame => frame.method), ['thread/start']);
        assert.equal((await turns()).length, 2, 'only the old opening and the unrelated control produced turns');
        return;
      }
      if (recovery === 'explicit') await f.reopen();
      if (recovery === 'replacement lost acknowledgment') await native.loseNextTurnAcknowledgement();
      if (recovery === 'changed instructions')
        f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, { instructions: 'Use revised instructions.' }));
      const input = 'Answer the separate question about synthetic inventory categories.';
      let cancelledTarget;
      if (recovery.startsWith('cancel after reconstruction')) {
        const lease = CoordinationV3Store.prototype.leaseNextRun;
        const leaseGate = t.mock.method(CoordinationV3Store.prototype, 'leaseNextRun', function(options) {
          if (options.expectedActivationId && store.sqlite.prepare(
            "SELECT 1 FROM provider_context_recovery_requests WHERE state='dismissed' AND json_extract(progress_json,'$.retiredBrowserReconstruction.activationId')=?"
          ).get(options.expectedActivationId)) return undefined;
          return lease.call(this, options);
        });
        const held = await f.send(agent.id, 'Cancelled synthetic inventory instruction.', { activeRunDelivery: 'queue' });
        cancelledTarget = held;
        await until(()=>store.sqlite.prepare(
          "SELECT 1 FROM provider_context_recovery_requests WHERE agent_id=? AND state='dismissed' AND json_extract(progress_json,'$.retiredBrowserReconstruction.activationId')=?"
        ).get(agent.id,held.deliveryId),'retirement completed before the new Send acquires a lease');
        const cancelPath = `/api/agents/${agent.id}/queued-messages/${held.deliveryId}/cancel`;
        const cancelKey = randomUUID();
        const cancelResult = f.ok(await f.api('POST', cancelPath, { idempotencyKey: cancelKey }));
        assert.equal(cancelResult.message.communicationEventId, held.communicationEventId);
        assert.equal(cancelResult.cancelled, true);
        assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(held.deliveryId).state, 'cancelled');
        leaseGate.mock.restore();
        t.diagnostic('Exact cancellation returned HTTP 200 before any Run lease.');
        await f.reopen();
        assert.equal(f.ok(await f.api('POST', cancelPath, { idempotencyKey: cancelKey })).replayed, true);
        assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(held.deliveryId).state, 'cancelled');
        assert.equal(store.sqlite.prepare('SELECT COUNT(*) AS count FROM scheduler_run_activations WHERE activation_id=?').get(held.deliveryId).count, 0);
        assert.equal((await turns()).length, 2);
        assert.deepEqual(snapshot(), heldSource);
      }
      const deliveryKey = randomUUID();
      const first = await f.send(agent.id, input, { idempotencyKey: deliveryKey });
      const duplicate = await f.send(agent.id, input, { idempotencyKey: deliveryKey });
      assert.equal(duplicate.communicationEventId, first.communicationEventId);
      assert.equal(duplicate.deliveryId, first.deliveryId);
      if (recovery === 'changed instructions') {
        const otherChat = await f.createChat('Independent control');
        const other = await f.createIdleAgent(otherChat, 'Other Codex');
        await f.send(other.id, 'Reply in the unrelated Chat.');
        const otherStart = await until(async () => (await turns())[2], 'ordinary input proceeds in the unrelated Chat');
        assert.match(JSON.stringify(otherStart.params.input), /Reply in the unrelated Chat/);
        await native.sendTool('ponderosa_message', {text:'The other Chat completed.'}, {threadId:otherStart.params.threadId});
        await f.settled(other.id);
        assert.equal((await turns()).length, 3);
        assert.equal(store.resumeSessionId(agent.id), sessionId);
        assert.deepEqual(snapshot(), heldSource);
        assert.equal(store.sqlite.prepare("SELECT state FROM provider_context_recovery_requests WHERE agent_id=?").get(agent.id).state, 'unsupported_fenced');
        return;
      }
      const fresh = await until(async () => (await turns())[2], 'exact independent input in a fresh browser-off provider session');
      assert.notEqual(fresh.params.threadId, sessionId);
      if (cancelledTarget) {
        assert.doesNotMatch(JSON.stringify(fresh.params.input), /Cancelled synthetic inventory instruction/);
        assert.ok(!JSON.stringify(fresh.params.input).includes(cancelledTarget.communicationEventId));
      }
      assert.ok(JSON.stringify(fresh.params.input).includes(input));
      assert.doesNotMatch(JSON.stringify(fresh.params.input), /Unknown write marker requiring reconciliation/);
      assert.ok(!JSON.stringify(fresh.params.input).includes(unknown.communicationEventId));
      const opens = (await nativeOpens()).slice(opensBeforeRetirement);
      assert.deepEqual(opens.map(frame => frame.method), ['thread/start']);
      checkOffTools(opens[0].params.dynamicTools, opens[0].params.developerInstructions);
      const reconstructed = store.sqlite.prepare('SELECT state,progress_json FROM provider_context_recovery_requests WHERE agent_id=?').get(agent.id);
      assert.equal(reconstructed.state, 'dismissed');
      const progress = JSON.parse(reconstructed.progress_json);
      assert.equal(progress.phase, 'canonical_reconstructed');
      assert.equal(progress.nativeInvoked, undefined);
      assert.equal(progress.sourceWork, 'held_unknown');
      assert.equal(progress.retiredBrowserReconstruction.activationId, cancelledTarget?.deliveryId ?? first.deliveryId);
      const attempts = () => store.sqlite.prepare(`SELECT a.state,i.state AS injectionState,i.submitted_at,i.acknowledged_at
        FROM agent_activations a JOIN scheduler_run_activations attached ON attached.activation_id=a.id
        JOIN scheduler_prompt_injections i ON i.run_id=attached.run_id AND i.kind='turn'
        AND EXISTS(SELECT 1 FROM json_each(i.activation_ids_json) WHERE value=a.id)
        WHERE a.id=? AND i.submitted_at IS NOT NULL`).all(first.deliveryId);
      if (recovery === 'replacement lost acknowledgment') {
        const uncertain = await until(() => {
          const rows = attempts();
          return rows.length === 1 && rows[0].state === 'outcome_unknown' && rows;
        }, 'exact ambiguous fresh input');
        assert.equal(uncertain[0].injectionState, 'outcome_unknown');
        assert.equal(uncertain[0].acknowledged_at, null);
        await f.reopen();
        assert.deepEqual(attempts(), uncertain);
        assert.deepEqual(snapshot(), heldSource);
        assert.equal((await turns()).length, 3);
        return;
      }
      const reply = 'The unrelated classification has one result.';
      await native.sendTool('ponderosa_message', { text: reply }, { threadId: fresh.params.threadId });
      await f.settled(agent.id, [boundary.sourceRunId]);
      await f.reopen();
      assert.equal((await turns()).length, 3);
      assert.deepEqual(snapshot(), heldSource);
      const admitted = attempts();
      assert.equal(admitted.length, 1);
      assert.equal(admitted[0].state, 'consumed');
      assert.equal(admitted[0].injectionState, 'acknowledged');
      assert.ok(admitted[0].acknowledged_at);
      assert.notEqual(first.communicationEventId, unknown.communicationEventId);
      assert.equal((await f.detail(agent.id)).messages.filter(message => message.text === reply).length, 1);
      if (recovery.startsWith('later seed') || cancelledTarget) {
        assert.equal(store.resumeSessionId(agent.id), fresh.params.threadId);
        assert.ok(store.clearResumeSession(agent.id, 'tool_contract_changed'));
        const missingSource = recovery.endsWith('missing source');
        if (missingSource) {
          assert.equal(store.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='communication'")
            .run(cancelledTarget?.deliveryId ?? unknown.deliveryId).changes, 1);
          await f.reopen();
        }
        const originalState = () => store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(unknown.deliveryId);
        const heldState = originalState();
        const laterAttempts = id => store.sqlite.prepare('SELECT run_id FROM scheduler_run_activations WHERE activation_id=?').all(id);
        const laterText = 'One more independently seeded classification.';
        const laterInput = await f.send(agent.id, laterText);
        assert.notEqual(laterInput.deliveryId, unknown.deliveryId);
        assert.notEqual(laterInput.communicationEventId, unknown.communicationEventId);
        const outcome = await until(async () => (await turns())[3] || store.sqlite.prepare(`SELECT 1 FROM activation_sources
          WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'`).get(laterInput.deliveryId),
          'later exact provider input or durable source proof hold');
        if (missingSource) {
          assert.equal(outcome.method, undefined, 'missing opening source must hold before any later wire turn');
          assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(laterInput.deliveryId).state, 'pending');
          await f.reopen();
          assert.equal((await turns()).length, 3);
          assert.deepEqual(laterAttempts(laterInput.deliveryId), []);
          assert.deepEqual((await nativeOpens()).slice(opensBeforeRetirement).map(frame => frame.method), ['thread/start']);
        } else {
          assert.equal(outcome.method, 'turn/start');
          assert.notEqual(outcome.params.threadId, fresh.params.threadId);
          assert.notEqual(outcome.params.threadId, sessionId);
          const packet = JSON.stringify(outcome.params.input);
          assert.ok(packet.includes(laterText));
          const leaksId = packet.includes(unknown.communicationEventId);
          const leaksText = packet.includes('Unknown write marker requiring reconciliation');
          t.diagnostic(JSON.stringify({ heldCommunicationInLaterInput: leaksId, heldOpeningTextInLaterInput: leaksText }));
          assert.equal(leaksId, false, 'held canonical Communication ID must stay out of the later seed');
          assert.equal(leaksText, false, 'held opening text must stay out of the later seed');
          if (cancelledTarget) {
            assert.ok(!packet.includes(cancelledTarget.communicationEventId), 'cancelled Communication ID must stay out of the later seed');
            assert.doesNotMatch(packet, /Cancelled synthetic inventory instruction/);
            assert.deepEqual(laterAttempts(cancelledTarget.deliveryId), []);
            assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(cancelledTarget.deliveryId).state, 'cancelled');
          }
          await native.sendTool('ponderosa_message', { text: 'One more result.' }, { threadId: outcome.params.threadId });
          await f.settled(agent.id, [boundary.sourceRunId]);
          await f.reopen();
          assert.equal((await turns()).length, 4);
          assert.equal(laterAttempts(laterInput.deliveryId).length, 1);
          assert.deepEqual((await nativeOpens()).slice(opensBeforeRetirement).map(frame => frame.method), ['thread/start', 'thread/start']);
        }
        assert.deepEqual(originalState(), heldState);
        assert.deepEqual(snapshot(), heldSource);
      }

    }, {
      storeFactory: dir => (store = new AgentStore(dir)),
      nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    });
  });
}

for (const debate of [true, false]) {
  test(`retired browser recovery isolates four retained Codex Agents in a ${debate ? 'debate' : 'non-debate'} Chat`, { timeout: 90_000 }, async t => {
    const previous = process.env.PONDEROSA_MANAGED_BROWSER;
    t.after(() => {
      if (previous === undefined) delete process.env.PONDEROSA_MANAGED_BROWSER;
      else process.env.PONDEROSA_MANAGED_BROWSER = previous;
    });
    process.env.PONDEROSA_MANAGED_BROWSER = 'on';
    let store, native;
    const turns = async () => (await native.requests()).filter(frame => frame.method === 'turn/start');
    const opens = async () => (await native.requests()).filter(frame =>
      ['thread/start', 'thread/resume', 'thread/compact/start'].includes(frame.method));
    await withFixture(t, async f => {
      const chat = await f.createChat(debate ? 'Synthetic relocation debate' : 'Synthetic inventory reconciliation');
      f.ok(await f.api('PATCH', '/api/workspace/preferences', { contextRolloverEnabled: false }));
      const retained = [];
      for (let index = 0; index < 4; index++) {
        const agent = await f.createIdleAgent(chat, debate && index === 3 ? 'Moderator' : `Agent ${index}`);
        const openingText = debate ? `Present relocation position ${index}.` : `Record inventory category ${index}.`;
        await f.send(agent.id, openingText);
        const opening = await until(async () => (await turns()).find(frame =>
          JSON.stringify(frame.params.input).includes(openingText)), 'exact opening');
        const sessionId = opening.params.threadId;
        if (index === 3) {
          const peerText = debate ? 'Challenge: reconsider the second relocation cost.' : 'Check the count on the second inventory sheet.';
          await native.sendTool('ponderosa_message', {
            intent: 'collaboration', recipientAgentIds: [retained[0].agent.id], text: peerText,
          }, { threadId: sessionId, keepTurnOpen: true });
          await until(() => store.sqlite.prepare(`SELECT 1 FROM agent_activations
            WHERE agent_id=? AND json_extract(payload_json,'$.communication.text')=? AND state='pending'`)
            .get(retained[0].agent.id, peerText), 'held peer follow-up');
        }
        const openingReply = `Opening reply for Agent ${index}.`;
        await native.sendTool('ponderosa_message', { text: openingReply }, { threadId: sessionId, keepTurnOpen: index !== 3 });
        await until(async () => (await f.detail(agent.id)).messages.some(message => message.text === openingReply), 'accepted opening reply');
        const unknownText = `Unknown legacy instruction ${index}.`;
        if (index === 3) {
          await f.settled(agent.id);
          await native.loseNextTurnAcknowledgement();
          await f.send(agent.id, unknownText);
        } else {
          await f.send(agent.id, unknownText, { activeRunDelivery: 'steer' });
          await until(() => store.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections i
            JOIN scheduler_runs r ON r.id=i.run_id WHERE r.agent_id=? AND i.kind='steer' AND i.state='outcome_unknown'`)
            .get(agent.id), 'unknown steer');
          await native.sendTool('ponderosa_team_directory', {}, { threadId: sessionId });
        }
        const boundary = await until(() => store.uncertainProviderContextRecoveryBoundary(agent.id), 'retained boundary');
        assert.equal(boundary.providerSessionId, sessionId);
        const snapshot = () => ({
          run: store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(boundary.sourceRunId),
          inputs: store.sqlite.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? ORDER BY id').all(boundary.sourceRunId),
          replies: store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(boundary.sourceRunId),
        });
        const old = snapshot();
        assert.equal(old.run.status, index === 3 ? 'outcome_unknown' : 'completed');
        retained.push({ agent, boundary, sessionId, snapshot, old });
      }
      const peer = () => store.sqlite.prepare(`SELECT id,state FROM agent_activations WHERE agent_id=? AND kind='ordinary_message'`)
        .all(retained[0].agent.id);
      const peerBefore = peer();
      assert.equal(peerBefore.length, 1);
      assert.equal(peerBefore[0].state, 'pending');

      const missing = retained[0];
      // Remove the saved opening's prompt evidence while preserving all delivery receipts.
      const packet = store.acceptedProviderSessionInput(missing.agent.id, true);
      assert.ok(packet.exactSystemPrompt);
      assert.equal(store.sqlite.prepare("UPDATE provider_inputs SET provider_system_prompt='' WHERE execution_id=?")
        .run(packet.executionId).changes, 1);
      const startsBeforeCutover = (await turns()).length;
      const opensBeforeCutover = (await opens()).length;
      process.env.PONDEROSA_MANAGED_BROWSER = 'off';
      await f.reopen();
      const freshInputs = [];
      for (const [index, { agent }] of retained.entries()) {
        const text = `Independent after-retirement instruction ${index}.`;
        const key = randomUUID();
        const sent = await f.send(agent.id, text, { idempotencyKey: key });
        freshInputs.push({ sent, text, key });
      }
      const state = id => store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(id)?.state;
      await until(() => store.sqlite.prepare(`SELECT 1 FROM activation_sources
        WHERE activation_id=? AND source_kind='settings_transition_reservation_wait'`).get(freshInputs[0].sent.deliveryId),
      'the missing packet holds only its owner');
      for (const [index, { agent, sessionId }] of retained.entries()) {
        if (index === 0) continue;
        const { text, sent, key } = freshInputs[index];
        const fresh = await until(async () => (await turns()).slice(startsBeforeCutover).find(frame =>
          JSON.stringify(frame.params.input).includes(text)), 'independent input on fresh generation');
        assert.notEqual(fresh.params.threadId, sessionId);
        assert.doesNotMatch(JSON.stringify(fresh.params.input), /Unknown legacy instruction/);
        const reply = `Fresh canonical reply ${index}.`;
        await native.sendTool('ponderosa_message', { text: reply }, { threadId: fresh.params.threadId });
        await until(() => store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations member
          JOIN scheduler_runs run ON run.id=member.run_id WHERE member.activation_id=? AND run.status='completed'`)
          .get(sent.deliveryId), 'exact fresh Run completed');
        assert.equal(state(sent.deliveryId), 'consumed');
        assert.equal((await f.detail(agent.id)).messages.filter(item => item.text === reply).length, 1);
        assert.equal((await f.send(agent.id, text, { idempotencyKey: key })).deliveryId, sent.deliveryId);
      }
      await f.reopen();
      assert.equal(state(freshInputs[0].sent.deliveryId), 'pending');
      assert.equal(store.resumeSessionId(missing.agent.id), missing.sessionId);
      assert.deepEqual(peer(), peerBefore);
      for (const { snapshot, old } of retained) assert.deepEqual(snapshot(), old);
      const replacementOpens = (await opens()).slice(opensBeforeCutover);
      assert.deepEqual(replacementOpens.map(frame => frame.method), Array(3).fill('thread/start'));
      for (const { params } of replacementOpens) checkOffTools(params.dynamicTools, params.developerInstructions);
      assert.equal((await turns()).length - startsBeforeCutover, 3);
      t.diagnostic('Four retained Agents: three exact fresh starts, one missing-evidence hold, one held peer follow-up, zero old-session reopen or replay.');
    }, {
      storeFactory: dir => (store = new AgentStore(dir)),
      nativeAdapterForEngine: async root => (native = await inertCodex(root, { advertiseModels: true, uniqueThreads: true })).adapter,
    });
  });
}
