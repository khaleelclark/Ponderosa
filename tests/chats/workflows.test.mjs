import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import { AgentStore, WorkspaceStore, CoordinationV3Store } from '@ponderosa/agents';
import { processBirthMarker } from '@ponderosa/engines';
import { transitionFingerprint } from '../../apps/server/dist/context-transition-admission.js';
import { withFixture, until, runtimeAttachmentPaths, fixtureTestOptions as options } from '../shared/fixture.mjs';

async function assertAutomaticContextRecovery(f,store,agent,source,commandsBefore) {
 const recovery=await until(()=>store.sqlite.prepare("SELECT * FROM provider_context_recovery_requests WHERE agent_id=? AND source_run_id=? AND state='dismissed'").get(agent.id,source.id),'verified automatic context recovery');
 const progress=JSON.parse(recovery.progress_json);
 assert.equal(recovery.provider_session_id,source.provider_session_id);assert.equal(recovery.source_fence,source.fencing_token);
 assert.equal(recovery.project_id,agent.projectId);assert.equal(recovery.scope_key,source.scope_key);assert.equal(recovery.tool_contract_hash,store.getProviderInput(source.id,true).sourceManifest.normalRuntimeContract.contractHash);
 assert.equal(progress.automaticMaintenance,true);assert.equal(progress.nativeInvoked,true);assert.equal(progress.nativeOutcome,'completed');
 assert.equal(progress.phase,'context_accepted');assert.equal(progress.sourceWork,'held_unknown');
 const measured=store.readEvents(agent.id).find(row=>row.seq===progress.contextUsageEventSequence);
 assert.ok(measured);assert.equal(measured.event.type,'context_usage');assert.equal(progress.usedTokens,1000);assert.equal(progress.windowTokens,200000);assert.equal(measured.event.usedTokens,progress.usedTokens);assert.equal(measured.event.windowTokens,progress.windowTokens);assert.equal(measured.event.providerSessionId,recovery.provider_session_id);
 assert.deepEqual(measured.event.providerCommand,{name:'compact',executionId:source.id,fencingToken:source.fencing_token,invocationId:recovery.id});
 assert.equal(f.commands.length,commandsBefore+1);assert.equal(f.commands.at(-1).name,'compact');assert.equal(f.commands.at(-1).sessionId,source.provider_session_id);
 return recovery;
}

test('checks 14, 15: drafts converge identical edits, preserve divergent ones and fence old saves after clear', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Drafts'), ownerId = 'browser-a';
  const agent = await f.createIdleAgent(chat, 'Draft recipient');
  const url = `/api/conversations/${chat.id}/draft`;
  const get = () => f.api('GET', `${url}?ownerId=${ownerId}`).then(f.ok);
  const conflicts = () => f.api('GET', `${url}-conflicts?ownerId=${ownerId}`).then(f.ok);
  const clientId = 'page:a:draft:one';
  const attachment = f.ok(await f.api('POST', `${url}-attachments?ownerId=${ownerId}`, Buffer.from('synthetic file'), {
    'content-type': 'application/octet-stream',
    'x-ponderosa-filename': 'draft.txt',
    'x-ponderosa-media-type': 'text/plain',
    'x-ponderosa-draft-owner': ownerId,
  }));
  const binding = { agentId: agent.id, projectId: chat.projectId, handle: agent.handle, currentHandle: agent.handle, currentTitle: agent.title };
  const input = { ownerId, clientId, text: 'Saved draft', attachmentIds: [attachment.id], mentionBindings: [binding] };
  const put = (fields = {}) => f.api('PUT', url, { ...input, expectedRevision: 0, ...fields });
  const saved = f.ok(await put());
  assert.deepEqual(f.ok(await put({ clientId: 'tab-b' })), saved);
  assert.deepEqual((await conflicts()).conflicts, []);
  const rejected = await put({ clientId: 'tab-b', text: 'Conflicting draft' });
  assert.equal(rejected.status, 409);
  assert.deepEqual(rejected.body.displaced.mentionBindings, [binding]);
  assert.deepEqual(rejected.body.displaced.attachmentIds, [attachment.id]);
  assert.deepEqual(await get(), saved);
  assert.notEqual(f.ok(await f.api('GET', `${url}?ownerId=browser-b`)).text, saved.text);

  const pending = {
    idempotencyKey: randomUUID(), fingerprint: 'a'.repeat(64), text: 'Unconfirmed send', captureRevision: 0,
    request: { conversationId: chat.id, recipientAgentIds: [], runtime: { activeRunDelivery: 'steer' } },
  };
  const metadata = f.ok(await put({ captureMetadataOnly: true, expectedRevision: saved.revision, pendingSubmissions: [pending] }));
  assert.ok(metadata.revision > saved.revision);
  await f.reopen();
  assert.deepEqual(await get(), metadata);
  const next = f.ok(await put({ expectedRevision: saved.revision, text: 'Newer edit' }));
  assert.equal(next.text, 'Newer edit', 'Only capture metadata advanced the observed revision');
  assert.deepEqual(next.pendingSubmissions, [pending]);
  const clear = f.ok(await put({ expectedRevision: next.revision, text: '', attachmentIds: [], mentionBindings: [] }));
  await f.reopen();
  assert.equal((await put({ expectedRevision: next.revision, text: 'Newer edit' })).status, 409,
    'Even the same composer incarnation cannot revive a cleared editor');
  assert.deepEqual(await get(), clear);
  assert.deepEqual((await conflicts()).conflicts.map(entry => entry.displaced.text), ['Conflicting draft', 'Newer edit']);
}));

test('checks 29, 30, 91: settings persist and invalid settings do not overwrite valid values', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Settings');
  f.ok(await f.api('PATCH', `/api/conversations/${chat.id}`, { defaultModel: 'fixture', defaultEffort: 'medium', instructions: 'Saved Chat guidance' }));
  assert.equal((await f.api('PATCH', `/api/conversations/${chat.id}`, { defaultModel: 'unknown-model' })).status, 400);
  f.ok(await f.api('PATCH', '/api/workspace/preferences', { fontFamily: 'system', globalInstructions: 'Saved global guidance', maxConcurrentAgentRuns: 2 }));
  assert.equal((await f.api('PATCH', '/api/workspace/preferences', { maxConcurrentAgentRuns: 'two' })).status, 400);
  for (const route of ['/api/workspace/preferences', '/api/branches/engine/workspace/preferences']) {
    const full = 'é'.repeat(99_995) + 'TAIL!';
    f.ok(await f.api('PATCH', route, { globalInstructions: full }));
    assert.equal(f.ok(await f.api('GET', route)).globalInstructions, full);
    const rejected = await f.api('PATCH', route, { globalInstructions: full + 'X' });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /100,000 characters/);
    assert.equal(f.ok(await f.api('GET', route)).globalInstructions, full);
    f.ok(await f.api('PATCH', route, { globalInstructions: 'Saved global guidance' }));
  }
  await f.reopen();
  const c = f.ok(await f.api('GET', `/api/conversations/${chat.id}`)).conversation;
  assert.equal(c.defaultModel, 'fixture'); assert.equal(c.instructions, 'Saved Chat guidance');
  const prefs = f.ok(await f.api('GET', '/api/workspace/preferences'));
  assert.equal(prefs.maxConcurrentAgentRuns, 2); assert.equal(prefs.globalInstructions, 'Saved global guidance');
}));

test('checks 26, 35, 36: unknown commands and wrong Run cancellation fail; cancelled capabilities cannot publish', options, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Cancellation'), agent = await f.createAgent(chat, 'Worker');
    const session = await f.hold(agent.id), d = await f.detail(agent.id), run = d.runs.find(x => x.status === 'running');
    assert.ok(run);
    const packet = JSON.stringify(store.getProviderInput(run.id, true)), cancellationKey = randomUUID();
    assert.ok((await f.api('POST', `/api/agents/${agent.id}/provider-commands`, { name: 'unknown-command' })).status >= 400);
    assert.equal((await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: randomUUID(), idempotencyKey: randomUUID() })).status, 409);
    f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: run.id, idempotencyKey: cancellationKey }));
    const late = await f.tool(session, 'ponderosa_message', { text: 'Late cancelled output' });
    assert.ok(late.status >= 400);
    const before = (await f.detail(agent.id)).runs.map(x => x.id), turnsBefore = f.turns.length;
    let freshSession;
    f.plans.set(agent.id, [{ run: async next => {
      assert.equal(session.isAlive(), false, 'New work waits for observed old-root exit');
      assert.notEqual(next,session,'The cancelled process capability is never reused');
      freshSession = next.engineAgentId;
      assert.equal((await next.tool('ponderosa_message', { text: 'Fresh independent work completed' })).success, true);
    } }]);
    const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(run.id),obligations=store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id),commandsBefore=f.commands.length;
    const task='New work after cancellation';await f.send(agent.id, task);
    const queued=await until(()=>store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND instr(payload_json,?)>0").get(agent.id,task),'exact independent instruction retained');
    await until(()=>store.stoppedProviderSessionBoundary(agent.id)?.cleanupConfirmed,'exact cancelled root cleanup');
    await assertAutomaticContextRecovery(f,store,agent,original,commandsBefore);
    const next = await f.settled(agent.id, before);
    assert.equal(next.runs.filter(x => !before.includes(x.id)).length, 1);
    assert.ok(next.runs.some(x => !before.includes(x.id) && x.status === 'completed'));
    assert.equal(f.turns.length, turnsBefore + 1);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,1);
    assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(run.id),original);assert.deepEqual(store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id),obligations);
    assert.ok(!next.messages.some(x => x.text.includes('Late cancelled output')));
    assert.equal(JSON.stringify(store.getProviderInput(run.id, true)), packet, 'Cancelling a cache cannot rewrite its accepted input');
    const accepted=store.resumeSessionState(agent.id),freshRun=next.runs.find(x=>!before.includes(x.id));
    const completed=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(freshRun.id),freshPacket=f.ok(await f.api('GET',`/api/runs/${freshRun.id}/provider-input?exact=1`));
    const replay=f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: run.id, idempotencyKey: cancellationKey }));assert.equal(replay.replayed,true);
    assert.deepEqual(store.resumeSessionState(agent.id),accepted,'Replayed cancellation preserves the accepted generation');
    assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(freshRun.id),completed);
    assert.deepEqual(f.ok(await f.api('GET',`/api/runs/${freshRun.id}/provider-input?exact=1`)),freshPacket);assert.equal(f.turns.length,turnsBefore+1,'Cancellation replay cannot send more task input');
    assert.equal(store.resumeSessionId(agent.id), freshSession, 'Replayed cancellation must preserve the new accepted cache');
  }, { storeFactory: root => store = new AgentStore(root),providerValidatesResumeBeforeTurn:true,
    providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
    providerCommandResult:({sessionId})=>({outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}}) });
});

test('cancelled cache is retained across failed cleanup and retired only after exact observed exit', options, async t => {
  let store, blockedSession, refuse = false, refusals = 0;
  await withFixture(t, async f => {
    try {
      const chat = await f.createChat('Cancelled cleanup boundary'), agent = await f.createIdleAgent(chat, 'Cleanup worker');
      const session = await f.hold(agent.id), run = (await f.detail(agent.id)).runs.find(x => x.status === 'running');
      blockedSession = session.engineAgentId; refuse = true;
      const resetExitObservations = [], clearResume = store.clearResumeSession.bind(store);
      store.clearResumeSession = (id, reason) => {
        if (id === agent.id && reason === 'agent_cancelled') {
          const identity = session.processIdentity;
          // Recovered native cleanup can observe OS exit before the fixture's
          // child-exit callback runs. This inert root has no descendants.
          resetExitObservations.push(!session.isAlive() || Boolean(identity && processBirthMarker(identity.pid) !== identity.birthMarker));
        }
        return clearResume(id, reason);
      };
      const packet = JSON.stringify(store.getProviderInput(run.id, true)), turnsBefore = f.turns.length;
      f.ok(await f.api('POST', `/api/agents/${agent.id}/cancel`, { targetRunId: run.id, idempotencyKey: randomUUID() }));
      await until(() => refusals > 0, 'owned cancellation cleanup refusal');
      assert.equal(session.isAlive(), true);
      assert.equal(store.resumeSessionId(agent.id), blockedSession, 'Failed cleanup must not clear the retained generation');
      assert.equal((await f.tool(session, 'ponderosa_message', { text: 'Late failed-cleanup output' })).status >= 400, true);
      f.plans.set(agent.id, [{ run: async next => {
        assert.equal(session.isAlive(), false, 'No replacement crosses unconfirmed root exit');
        assert.notEqual(next,session,'The cancelled process capability is not resumed');
        assert.equal((await next.tool('ponderosa_message', { text: 'Separate work after cleanup' })).success, true);
      } }]);
      const before = (await f.detail(agent.id)).runs.map(x => x.id);
      const original=store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(run.id),obligations=store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id),commandsBefore=f.commands.length;
      const task='Separate independent task waiting for cancellation cleanup';await f.send(agent.id, task);
      await until(() => refusals > 1 || !session.isAlive(), 'retained exact-root cleanup retry or recovered native exit');
      if (store.resumeSessionId(agent.id) === undefined) {
        await until(() => !session.isAlive(), 'fixture observes recovered exact-root exit');
      } else {
        assert.equal(store.resumeSessionId(agent.id), blockedSession);
        if (session.isAlive()) assert.equal(f.turns.length, turnsBefore, 'No input is admitted while old cleanup remains uncertain');
      }
      refuse = false;
      await until(()=>store.stoppedProviderSessionBoundary(agent.id)?.cleanupConfirmed,'exact failed-cleanup root exit');assert.equal(session.isAlive(),false);
      const queued=await until(()=>store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND instr(payload_json,?)>0").get(agent.id,task),'same independent instruction retained');
      await assertAutomaticContextRecovery(f,store,agent,original,commandsBefore);
      const finished = await f.settled(agent.id, before);
      assert.equal(session.isAlive(), false);
      assert.equal(f.turns.length, turnsBefore + 1, 'Only the separate new task executes, once');
      assert.deepEqual(resetExitObservations, [], 'Observed cleanup preserves the retained context for verified automatic recovery');
      assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(queued.id).n,1);
      assert.deepEqual(store.sqlite.prepare('SELECT * FROM scheduler_runs WHERE id=?').get(run.id),original);assert.deepEqual(store.sqlite.prepare('SELECT * FROM required_reply_obligations WHERE run_id=? ORDER BY source_activation_id').all(run.id),obligations);
      assert.equal(finished.runs.find(x => x.id === run.id).status, 'cancelled');
      assert.equal(JSON.stringify(store.getProviderInput(run.id, true)), packet);
      assert.ok(!finished.messages.some(x => x.text.includes('Late failed-cleanup output')));
    } finally { refuse = false; }
  }, { storeFactory: root => store = new AgentStore(root),providerValidatesResumeBeforeTurn:true,
    providerContextRecoverySupport:{status:'managed_compaction',crashReconciliation:'hold_without_native_query'},
    providerCommandResult:({sessionId})=>({outcome:'completed',contextUsage:{usedTokens:1000,windowTokens:200000,providerSessionGeneration:sessionId}}), beforeRuntimeClose: ({ sessionId }) => {
    if (refuse && sessionId === blockedSession) { refusals++; throw Error('Controlled cancellation cleanup refusal'); }
  } });
});

test('checks 32, 33: queued input edits and cancellation preserve exactly the remaining work', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Queue'), agent = await f.createAgent(chat, 'Queue worker');
  const session = await f.hold(agent.id), before = f.turns.filter(x => x.agentId === agent.id).length;
  await f.send(agent.id, 'First queued message', { activeRunDelivery: 'queue' });
  await f.send(agent.id, 'Second queued message', { activeRunDelivery: 'queue' });
  const list = f.ok(await f.api('GET', `/api/agents/${agent.id}/queued-messages`));
  const items = Array.isArray(list) ? list : list.items ?? list.messages;
  assert.equal(items.length, 2);
  const first = items.find(x => x.text.includes('First')), second = items.find(x => x.text.includes('Second'));
  const firstId = first.deliveryId ?? first.id, secondId = second.deliveryId ?? second.id;
  f.ok(await f.api('PATCH', `/api/agents/${agent.id}/queued-messages/${firstId}`, { text: 'Edited first queued message', idempotencyKey: randomUUID() }));
  const deleteKey=randomUUID(),deletePath=`/api/agents/${agent.id}/queued-messages/${secondId}/cancel`;
  const deletion=f.ok(await f.api('POST',deletePath,{idempotencyKey:deleteKey}));
  assert.equal(deletion.message.communicationEventId,second.messageId);assert.ok(deletion.message.deliveryReceipts.every(r=>r.queueDeletionConfirmed));
  const replay=f.ok(await f.api('POST',deletePath,{idempotencyKey:deleteKey}));assert.equal(replay.replayed,true);assert.deepEqual(replay.message,deletion.message);
  assert.ok((await f.detail(agent.id)).messages.find(m=>m.communicationEventId===second.messageId).deliveryReceipts.every(r=>r.queueDeletionConfirmed),'Canonical authored data remains for audit with deletion proof');
  session.finish();
  await until(async () => { const d = await f.detail(agent.id); return f.turns.filter(x => x.agentId === agent.id).length > before && !d.runs.some(x => ['running','preparing'].includes(x.status)); }, 'remaining queue consumption');
  const fresh = f.turns.filter(x => x.agentId === agent.id).slice(before);
  assert.equal(fresh.length, 1); assert.ok(fresh[0].input.prompt.includes('Edited first queued message'));
  assert.ok(!fresh[0].input.prompt.includes('Second queued message'));
}));

test('check 53: passive information round trip uses the next Run without waking new work', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Collaboration'), a = await f.createAgent(chat, 'Sender'), b = await f.createAgent(chat, 'Recipient');
  const sender = await f.hold(a.id), count = f.turns.filter(x => x.agentId === b.id).length;
  const marker = `Passive fact ${randomUUID()}`;
  f.ok(await f.tool(sender, 'ponderosa_message', { delivery: 'next_run', recipientAgentIds: [b.id], text: marker, idempotencyKey: randomUUID() }));
  const recipient = await f.detail(b.id);
  assert.equal(recipient.runs.filter(x => ['running','preparing'].includes(x.status)).length, 0);
  assert.equal(f.turns.filter(x => x.agentId === b.id).length, count);
  const previous = recipient.runs.map(x => x.id);
  const response = `Collaborative answer ${randomUUID()}`;
  f.plans.set(b.id, [{ run: async (s, input) => {
    assert.ok(input.prompt.includes(marker));
    f.ok(await f.tool(s, 'ponderosa_message', { delivery: 'next_run', recipientAgentIds: [a.id], text: response, idempotencyKey: randomUUID() }));
    assert.equal((await s.tool('ponderosa_message', { text: 'Explicit response to the operator' })).success, true);
  } }]);
  await f.send(b.id, 'Use any delivered passive information'); await f.settled(b.id, previous);
  assert.ok(f.turns.filter(x => x.agentId === b.id).at(-1).input.prompt.includes(marker));
  const shared = f.ok(await f.api('GET', `/api/conversations/${chat.id}`));
  assert.ok(!JSON.stringify(shared.messages ?? shared.conversation.messages).includes(marker));
  sender.finish();
  await until(async () => !(await f.detail(a.id)).runs.some(x => ['running','preparing'].includes(x.status)), 'sender completion');
  const senderPrevious = (await f.detail(a.id)).runs.map(x => x.id);
  await f.send(a.id, 'Read the response from the other Agent'); await f.settled(a.id, senderPrevious);
  assert.ok(f.turns.filter(x => x.agentId === a.id).at(-1).input.prompt.includes(response));
}));

test('check 10: authored Agent collaboration appears in Team Chat, with correct recipients and no shared Chat leak', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Authored collaboration'), a = await f.createAgent(chat, 'Sender'), b = await f.createAgent(chat, 'Recipient');
  const sender = await f.hold(a.id), marker = `Collaborative request ${randomUUID()}`, response = `Collaborative response ${randomUUID()}`;
  const previous = (await f.detail(b.id)).runs.map(x => x.id);
  f.plans.set(b.id, [{ run: async (s, input) => {
    assert.ok(input.prompt.includes(marker));
    f.ok(await f.tool(s, 'ponderosa_message', { intent: 'collaboration', recipientAgentIds: [a.id], text: response, idempotencyKey: randomUUID() }));
  } }]);
  f.ok(await f.tool(sender, 'ponderosa_message', { intent: 'collaboration', recipientAgentIds: [b.id], text: marker, urgency: 'urgent', idempotencyKey: randomUUID() }));
  await f.settled(b.id, previous);
  const team = f.ok(await f.api('GET', `/api/conversations/${chat.id}/collaboration`));
  assert.ok(JSON.stringify(team).includes(marker)); assert.ok(JSON.stringify(team).includes(response));
  const shared = f.ok(await f.api('GET', `/api/conversations/${chat.id}`));
  assert.ok(!JSON.stringify(shared.messages).includes(marker)); assert.ok(!JSON.stringify(shared.messages).includes(response));
  sender.finish(); await until(async () => !(await f.detail(a.id)).runs.some(x => ['running','preparing'].includes(x.status)), 'sender finish');
}));

test('checks 18, 21: attachment references survive close/reopen; removed staged files cannot be sent', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Retained attachment'), agent = await f.createAgent(chat, 'Reader');
  const bytes = `Retained bytes ${randomUUID()}`;
  const upload = async name => f.ok(await f.api('POST', `/api/agents/${agent.id}/attachments`, Buffer.from(bytes), { 'content-type': 'application/octet-stream', 'x-ponderosa-filename': name, 'x-ponderosa-media-type': 'text/plain' }));
  const retained = await upload('retained.txt'), removed = await upload('removed.txt');
  f.ok(await f.api('DELETE', `/api/agents/${agent.id}/attachments/${removed.id}`));
  await f.reopen();
  const before = (await f.detail(agent.id)).runs.map(x => x.id);
  f.plans.set(agent.id, [{ run: async (s, input, turn) => {
    const suppliedPaths = runtimeAttachmentPaths(turn);
    const supplied = suppliedPaths.length ? suppliedPaths : null;
    assert.ok(supplied); assert.equal(await readFile(supplied[0], 'utf8'), bytes);
    assert.equal((await s.tool('ponderosa_message', { text: `Retained: ${bytes}` })).success, true);
  } }]);
  await f.send(agent.id, 'Read the explicitly attached retained file', { attachmentIds: [retained.id] });
  assert.ok((await f.settled(agent.id, before)).messages.some(x => x.text.includes(`Retained: ${bytes}`)));
  assert.equal((await f.api('POST', `/api/agents/${agent.id}/messages`, { text: 'Cannot read removed file', attachmentIds: [removed.id], idempotencyKey: randomUUID() })).status, 404);
}));

test('checks 78, 80, 81, 82: template scope, duplicate import replay and malformed package refusal', { timeout: process.platform === 'win32' ? 90000 : options.timeout }, t => withFixture(t, async f => {
  const source = await f.createChat('Export source'), target = await f.createChat('Import destination');
  const root = await f.createAgent(source, 'Root'); await f.createAgent(source, 'Child', root.id);
  const pkg = f.ok(await f.api('GET', `/api/agents/${root.id}/export?mode=template&organization=true`));
  assert.equal(pkg.agents.length, 2); assert.ok(pkg.agents.every(x => !x.history && !x.artifacts));
  const key = randomUUID(), payload = { package: pkg, conversationId: target.id, engineMapping: { codex: 'codex' } };
  const first = f.ok(await f.api('POST', `/api/projects/${target.projectId}/import-agents`, payload, { 'idempotency-key': key }));
  const retry = f.ok(await f.api('POST', `/api/projects/${target.projectId}/import-agents`, payload, { 'idempotency-key': key }));
  assert.deepEqual(retry.agentIds, first.agentIds); assert.equal(retry.rootAgentId, first.rootAgentId);
  const before = f.ok(await f.api('GET', `/api/projects/${target.projectId}/agents`)).length;
  const malformed = { ...pkg, agents: pkg.agents.map((x,i) => i ? x : { ...x, history: [{ role: 'user', text: 'Forbidden template history', createdAt: new Date().toISOString() }] }) };
  assert.equal((await f.api('POST', `/api/projects/${target.projectId}/import-agents`, { ...payload, package: malformed }, { 'idempotency-key': randomUUID() })).status, 400);
  assert.equal(f.ok(await f.api('GET', `/api/projects/${target.projectId}/agents`)).length, before);
  const copied = f.ok(await f.api('POST', `/api/projects/${target.projectId}/copy-agent`, { sourceAgentId: root.id, conversationId: target.id, rootTitle: 'Renamed copy', mode: 'template', organization: true }, { 'idempotency-key': randomUUID() }));
  assert.equal((await f.detail(copied.rootAgentId)).agent.title, 'Renamed copy');
}));

test('Q01 lost shared-send acknowledgment, settled work, restart and same-key retry preserve one logical delivery', {timeout:30000},t=>withFixture(t,async f=>{
 const chat=await f.createChat('Owned lost acknowledgment'),agent=await f.createAgent(chat,'Owned reader');
 const before=(await f.detail(agent.id)).runs.map(r=>r.id),turnsBefore=f.turns.length;
 const key=randomUUID(),text='#'+agent.handle+' Owned lost acknowledgment '+randomUUID();
 const body={text,idempotencyKey:key,recipientAgentMentions:[{agentId:agent.id,projectId:chat.projectId,handle:agent.handle,currentHandle:agent.handle,currentTitle:agent.title}]};
 await assert.rejects(async()=>{f.ok(await f.api('POST',`/api/conversations/${chat.id}/messages`,body));throw Error('Owned response dropped after server acceptance');},/response dropped/);
 await f.settled(agent.id,before);
 assert.equal(f.turns.length-turnsBefore,1);
 await f.reopen();
 const retry=f.ok(await f.api('POST',`/api/conversations/${chat.id}/messages`,body));
 assert.ok(retry.communicationEventId);
 await new Promise(r=>setTimeout(r,100));
 assert.equal(f.turns.length-turnsBefore,1);
 const conversation=f.ok(await f.api('GET',`/api/conversations/${chat.id}`));
 assert.equal(conversation.messages.filter(m=>JSON.stringify(m).includes(text.split(' ').at(-1))).length,1);
 const mismatch=await f.api('POST',`/api/conversations/${chat.id}/messages`,{...body,text:'Mismatched retry'});
 assert.ok(mismatch.status>=400,'Changed same-key payload was accepted');
}));

test('Q01 lost queue-edit/cancel acknowledgments can be retried without duplicate remaining work',{timeout:30000},t=>withFixture(t,async f=>{
 const chat=await f.createChat('Owned queue retry'),agent=await f.createAgent(chat,'Owned queue reader');
 const session=await f.hold(agent.id),before=f.turns.filter(x=>x.agentId===agent.id).length;
 await f.send(agent.id,'Owned first queued',{activeRunDelivery:'queue'});
 await f.send(agent.id,'Owned second queued',{activeRunDelivery:'queue'});
 const list=f.ok(await f.api('GET',`/api/agents/${agent.id}/queued-messages`));
 const items=Array.isArray(list)?list:list.items??list.messages;
 const first=items.find(x=>x.text.includes('first')),second=items.find(x=>x.text.includes('second'));
 for(const [method,url,payload] of [
  ['PATCH',`/api/agents/${agent.id}/queued-messages/${first.deliveryId??first.id}`,{text:'Owned edited first',idempotencyKey:randomUUID()}],
  ['POST',`/api/agents/${agent.id}/queued-messages/${second.deliveryId??second.id}/cancel`,{idempotencyKey:randomUUID()}],
 ]){
  await assert.rejects(async()=>{f.ok(await f.api(method,url,payload));throw Error('Owned lost queue acknowledgment');},/lost queue/);
  f.ok(await f.api(method,url,payload));
 }
 session.finish();
 await until(async()=>{const detail=await f.detail(agent.id);return f.turns.filter(x=>x.agentId===agent.id).length>before&&!detail.runs.some(r=>['running','preparing'].includes(r.status));},'owned queue settles');
 const fresh=f.turns.filter(x=>x.agentId===agent.id).slice(before);
 assert.equal(fresh.length,1);assert.match(fresh[0].input.prompt,/Owned edited first/);assert.doesNotMatch(fresh[0].input.prompt,/Owned second queued/);
}));

test('Q01 accepted pending work and its durable draft identity survive restart without another logical send', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Pending restart'), blockers = [];
  for (let i = 0; i < 4; i++) { const agent = await f.createIdleAgent(chat, `Occupied ${i}`); await f.hold(agent.id); blockers.push(agent); }
  const agent = await f.createIdleAgent(chat, 'Pending reader'), key = randomUUID(), marker = `Pending restart ${randomUUID()}`;
  const url = `/api/conversations/${chat.id}/draft`, ownerId = 'pending-browser';
  const draft = f.ok(await f.api('GET', `${url}?ownerId=${ownerId}`));
  const pending = { idempotencyKey: key, fingerprint: 'a'.repeat(64), text: marker, captureRevision: draft.revision, request: { conversationId: chat.id, recipientAgentIds: [agent.id], runtime: { activeRunDelivery: 'queue' } } };
  f.ok(await f.api('PUT', url, { ownerId, clientId: 'pending-tab', expectedRevision: draft.revision, text: 'Newer unsent draft', attachmentIds: [], pendingSubmissions: [pending] }));
  const body = { text: marker, idempotencyKey: key, activeRunDelivery: 'queue' };
  f.ok(await f.api('POST', `/api/agents/${agent.id}/messages`, body)); // Discard the accepted response.
  f.ok(await f.api('POST', '/api/deployment/drain', {})); // Pause leasing before the fixture releases occupied roots.
  assert.equal((await f.detail(agent.id)).runs.length, 0);
  assert.equal(f.turns.filter(turn => turn.agentId === agent.id).length, 0, 'Work must still be pending at restart');
  await f.reopen();
  const recovered = f.ok(await f.api('GET', `${url}?ownerId=${ownerId}`));
  assert.equal(recovered.text, 'Newer unsent draft');
  const restored = recovered.pendingSubmissions.find(item => item.idempotencyKey === key); assert.ok(restored);
  for (const field of ['idempotencyKey', 'fingerprint', 'text', 'captureRevision', 'request']) assert.deepEqual(restored[field], pending[field]);
  f.ok(await f.api('POST', `/api/agents/${agent.id}/messages`, body));
  await f.settled(agent.id);
  assert.equal(f.turns.filter(turn => turn.agentId === agent.id).length, 1);
  assert.equal((await f.detail(agent.id)).messages.filter(message => message.role === 'user' && message.text.includes(marker)).length, 1);
  assert.equal((await f.api('POST', `/api/agents/${agent.id}/messages`, { ...body, text: 'Changed retry' })).status, 409);
  const latest = f.ok(await f.api('GET', `${url}?ownerId=${ownerId}`));
  const retired = f.ok(await f.api('PUT', url, { ownerId, clientId: 'pending-tab', expectedRevision: latest.revision, text: latest.text, attachmentIds: [], retirePendingSubmissionIds: [key] }));
  assert.equal(retired.text, 'Newer unsent draft'); assert.ok(!retired.pendingSubmissions?.some(item => item.idempotencyKey === key));
}));

test('Q01 exhausted required-reply recovery stops automatically and same-key explicit retry has one lineage', { timeout: process.platform === 'win32' ? 90000 : options.timeout }, t => withFixture(t, async f => {
  const chat = await f.createChat('Reply exhaustion'), agent = await f.createIdleAgent(chat, 'Silent reader'), marker = `Unanswered ${randomUUID()}`;
  f.plans.set(agent.id, Array.from({ length: 12 }, () => ({ run: async () => {} })));
  await f.send(agent.id, marker);
  const message = (await f.detail(agent.id)).messages.find(item => item.role === 'user' && item.text.includes(marker)); assert.ok(message?.communicationEventId);
  const receipts = async () => f.ok(await f.api('POST', `/api/conversations/${chat.id}/message-delivery-receipts`, { communicationEventIds: [message.communicationEventId], activationIds: [] })).items.flatMap(item => item.deliveryReceipts);
  const exhausted = await until(async () => (await receipts()).find(item => item.state === 'retry_exhausted'), 'bounded reply recovery exhaustion', process.platform === 'win32' ? 30000 : 10000);
  assert.equal(exhausted.providerAcknowledged, true); assert.equal(exhausted.retryMayDuplicate, true); assert.equal(exhausted.canRetry, true);
  const count = f.turns.filter(turn => turn.agentId === agent.id).length; assert.equal(count, 6);
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(f.turns.filter(turn => turn.agentId === agent.id).length, count);
  f.plans.set(agent.id, []);
  const url = `/api/projects/${chat.projectId}/message-deliveries/${exhausted.activationId}/retry`, body = { idempotencyKey: randomUUID() };
  const accepted = f.ok(await f.api('POST', url, body)), replay = f.ok(await f.api('POST', url, body));
  assert.equal(accepted.accepted, true); assert.equal(replay.replayed, true); assert.equal(replay.activationId, accepted.activationId);
  await until(async () => (await f.detail(agent.id)).messages.some(item => item.role === 'assistant'), 'explicit retry publishes one reply');
  assert.equal(f.turns.filter(turn => turn.agentId === agent.id).length, count + 1);
  assert.equal((await f.detail(agent.id)).messages.filter(item => item.role === 'user' && item.text.includes(marker)).length, 1);
  assert.match(f.turns.filter(turn => turn.agentId === agent.id).at(-1).input.prompt, /current state|already|repeat/iu);
}));

test('Q01 a stale stream cursor requests a canonical snapshot rather than replaying obsolete events', options, t => withFixture(t, async f => {
  const chat = await f.createChat('Stream reset'), marker = `Canonical reset ${randomUUID()}`;
  f.ok(await f.api('POST', `/api/conversations/${chat.id}/messages`, { text: marker, idempotencyKey: randomUUID() }));
  const base = await f.listen(), controller = new AbortController();
  const response = await fetch(base + '/api/workspace/stream?lastEventId=1000000000', { signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder(); let frame = '';
    while (!frame.includes('\n\n')) { const chunk = await reader.read(); assert.equal(chunk.done, false); frame += decoder.decode(chunk.value, { stream: true }); }
    assert.match(frame, /event: workspace_status/u);
    const status = JSON.parse(frame.match(/data: (.+)\n/u)[1]);
    assert.equal(status.reset, true); assert.equal(status.snapshot, true); assert.ok(status.cursor < 1000000000);
    const snapshot = f.ok(await f.api('GET', `/api/conversations/${chat.id}`));
    assert.equal(snapshot.messages.filter(item => item.text.includes(marker)).length, 1);
  } finally { await reader.cancel(); controller.abort(); }
}));

test('global instruction rejection preserves the store revision and complete saved text', options, t => withFixture(t, async f => {
  const workspace = new WorkspaceStore(f.dataDir);
  try {
    const saved = workspace.updatePreferences({globalInstructions:'keep the complete saved text'});
    assert.throws(()=>workspace.updatePreferences({globalInstructions:'x'.repeat(100_001)}),/100,000 characters/);
    assert.equal(workspace.getPreferences().revision,saved.revision);
    assert.equal(workspace.getPreferences().globalInstructions,saved.globalInstructions);
  } finally { workspace.close(); }
}));

function reserveCurrentSettingsTransition(f,store,coordination,projectId,agentId,activationId){
  const workspace=new WorkspaceStore(f.dataDir);
  try {
    const fingerprint=transitionFingerprint({app:f.app,store,workspace},projectId,agentId,activationId);
    assert.equal(coordination.holdSettingsTransitionReservation({projectId,agentId,activationId,fingerprint}),true);
  } finally { workspace.close(); }
}

test('settings-handoff held message uses the existing delivery retry endpoint', options, async t => {
  let store;
  await withFixture(t,async f=>{
    const chat=await f.createChat('Held settings retry'),agent=await f.createIdleAgent(chat,'Reader');
    await f.hold(agent.id);
    await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status='running' AND prompt_injection_state='injected'").get(agent.id),'held input acknowledged');
    const marker='Original queued instructions '+randomUUID();
    await f.send(agent.id,marker,{activeRunDelivery:'queue',model:'fixture',effort:'medium'});
    const row=store.sqlite.prepare(`SELECT a.id,json_extract(r.payload_json,'$.communication.eventId') AS event_id,a.payload_json
      FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id AND s.source_kind='communication'
      JOIN runtime_communications r ON r.id=s.source_id
      WHERE a.agent_id=? AND json_extract(r.payload_json,'$.communication.text')=?`).get(agent.id,marker);
    assert.ok(row?.event_id);
    const coordination=new CoordinationV3Store(store.sqlite),before=row.payload_json;
    reserveCurrentSettingsTransition(f,store,coordination,chat.projectId,agent.id,row.id);
    const receipts=async()=>f.ok(await f.api('POST',`/api/conversations/${chat.id}/message-delivery-receipts`,
      {communicationEventIds:[row.event_id],activationIds:[]})).items.flatMap(item=>item.deliveryReceipts);
    let receipt=(await receipts()).find(item=>item.activationId===row.id);
    assert.equal(receipt.settingsTransitionHold,'retry_available');assert.equal(receipt.canRetry,true);
    const url=`/api/projects/${chat.projectId}/message-deliveries/${row.id}/retry`,body={idempotencyKey:randomUUID()};
    const firstResponse=await f.api('POST',url,body);
    assert.equal(firstResponse.status,202); // Simulate the client losing the accepted response body.
    const replay=f.ok(await f.api('POST',url,body));
    assert.equal(replay.replayed,true);assert.equal(replay.activationId,row.id);
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(row.id).payload_json,before);
    assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(row.id).state,'pending');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(row.id).n,0);
    assert.equal((await receipts()).find(item=>item.activationId===row.id).settingsTransitionHold,undefined);
    // A stale action must be refused if a later handoff outcome is unknown.
    const rollover=randomUUID(),handoff=randomUUID(),now=new Date().toISOString(),scope='conversation:'+chat.id;
    store.sqlite.prepare(`INSERT INTO context_rollovers(id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,
      threshold,low_water_mark,compaction_cutoff_ordinal,compaction_cutoff_event_id,recent_tail_event_ids_json,recent_tail_hashes_json,
      source_run_id,source_activation_ids_json,scope_key,created_at,updated_at,terminal_at)
      VALUES(?,?,?,'outcome_unknown','old-session','old-session',100,50,1,'event','[]','[]','old-run','[]',?,?,?,?)`)
      .run(rollover,chat.projectId,agent.id,scope,now,now,now);
    const payload={rolloverId:rollover,settingsTransition:{activationId:row.id,oldSessionId:'old-session',oldContractHash:'a'.repeat(64)}};
    store.sqlite.prepare(`INSERT INTO agent_activations(id,project_id,agent_id,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at,scope_key)
      VALUES(?,?,?,'context_rollover_handoff',100,'next_run','blocker','cancelled',?,?,?,?,?,?)`)
      .run(handoff,chat.projectId,agent.id,handoff,JSON.stringify(payload),now,now,now,scope);
    store.sqlite.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES(?,'context_rollover',?)").run(handoff,rollover);
    receipt=(await receipts()).find(item=>item.activationId===row.id);
    assert.equal(receipt.settingsTransitionHold,'review_required');assert.equal(receipt.canRetry,undefined);
    assert.equal((await f.api('POST',url,{idempotencyKey:randomUUID()})).status,409);
    assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(handoff).state,'cancelled');
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(row.id).payload_json,before);
    assert.equal(f.turns.filter(turn=>turn.agentId===agent.id).length,1,'retry does not send the queued instructions to the active provider');
  },{storeFactory:root=>store=new AgentStore(root)});
});

test('held peer Request retries the same assignment through Work controls', options, async t => {
  let store;
  await withFixture(t,async f=>{
    const chat=await f.createChat('Held peer request'),manager=await f.createIdleAgent(chat,'Manager'),worker=await f.createIdleAgent(chat,'Worker');
    await f.hold(worker.id);
    await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status='running' AND prompt_injection_state='injected'").get(worker.id),'held input acknowledged');
    const coordination=new CoordinationV3Store(store.sqlite),requestId=randomUUID();
    const originalPayload={text:'Finish this exact assigned work',references:['safe-reference'],priority:'high'};
    const assigned=coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,requesterAgentId:manager.id,
      actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{requestId,recipientAgentId:worker.id,
        lifetime:{kind:'indefinite'},payload:originalPayload}]});
    assert.deepEqual(assigned.requestIds,[requestId]);
    const original=store.sqlite.prepare(`SELECT a.id,a.payload_json FROM agent_activations a JOIN activation_sources s
      ON s.activation_id=a.id AND s.source_kind='request' WHERE s.source_id=? AND a.kind='coordination_request'`).get(requestId);
    assert.ok(original);
    reserveCurrentSettingsTransition(f,store,coordination,chat.projectId,worker.id,original.id);
    const details=async()=>f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work/items/request/${requestId}?conversationId=${chat.id}`));
    assert.equal((await details()).requestLifecycle.request.settingsTransitionHold,'retry_available');
    const url=`/api/requests/${requestId}/retry`,body={idempotencyKey:randomUUID(),retryHeldContext:true};
    const first=await f.api('POST',url,body);assert.equal(first.status,200); // discard body, as if response was lost
    const replay=f.ok(await f.api('POST',url,body));
    assert.equal(replay.replayed,true);assert.deepEqual(replay.requestIds,[requestId]);assert.equal(replay.retryOfRequestId,requestId);
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(original.id).payload_json,original.payload_json);
    assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(original.id).state,'pending');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(original.id).n,0);
    assert.ok(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'").get(original.id));
    assert.equal(coordination.leaseNextSteering({workerId:'independent-retry-check'}),undefined,
      'a retried Request cannot bypass preflight by steering the current Run');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM coordination_requests WHERE project_id=?').get(chat.projectId).n,1);
    assert.deepEqual(coordination.getRequest(requestId).payload,originalPayload);
    assert.equal((await details()).requestLifecycle.request.settingsTransitionHold,undefined);
    assert.equal(f.turns.filter(turn=>turn.agentId===worker.id).length,1);
    // Preserve and expose an unknown transition; neither retry mode may replay it.
    const rollover=randomUUID(),handoff=randomUUID(),now=new Date().toISOString(),scope='conversation:'+chat.id;
    store.sqlite.prepare(`INSERT INTO context_rollovers(id,project_id,agent_id,state,old_provider_session_id,provider_session_generation,
      threshold,low_water_mark,compaction_cutoff_ordinal,compaction_cutoff_event_id,recent_tail_event_ids_json,recent_tail_hashes_json,
      source_run_id,source_activation_ids_json,scope_key,created_at,updated_at,terminal_at)
      VALUES(?,?,?,'outcome_unknown','old-session','old-session',100,50,1,'event','[]','[]','old-run','[]',?,?,?,?)`)
      .run(rollover,chat.projectId,worker.id,scope,now,now,now);
    const payload={rolloverId:rollover,settingsTransition:{activationId:original.id,oldSessionId:'old-session',oldContractHash:'a'.repeat(64)}};
    store.sqlite.prepare(`INSERT INTO agent_activations(id,project_id,agent_id,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at,scope_key)
      VALUES(?,?,?,'context_rollover_handoff',100,'next_run','blocker','cancelled',?,?,?,?,?,?)`)
      .run(handoff,chat.projectId,worker.id,handoff,JSON.stringify(payload),now,now,now,scope);
    store.sqlite.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES(?,'context_rollover',?)").run(handoff,rollover);
    assert.equal((await details()).requestLifecycle.request.settingsTransitionHold,'review_required');
    assert.equal((await f.api('POST',url,{idempotencyKey:randomUUID(),retryHeldContext:true})).status,409);
    store.sqlite.prepare("UPDATE coordination_requests SET state='outcome_unknown' WHERE id=?").run(requestId);
    assert.equal((await f.api('POST',url,{idempotencyKey:randomUUID()})).status,409,'ordinary retry cannot bypass this hold');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM coordination_requests WHERE project_id=?').get(chat.projectId).n,1);
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(original.id).payload_json,original.payload_json);
  },{storeFactory:root=>store=new AgentStore(root)});
});

test('changed settings reservation defers a peer Request until context preflight', options, async t => {
  let store;
  await withFixture(t,async f=>{
    const chat=await f.createChat('Changed reservation preflight'),manager=await f.createIdleAgent(chat,'Manager'),worker=await f.createIdleAgent(chat,'Worker');
    const session=await f.hold(worker.id);
    await until(()=>store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status='running' AND prompt_injection_state='injected'").get(worker.id),'held input acknowledged');
    const coordination=new CoordinationV3Store(store.sqlite),requestId=randomUUID();
    coordination.coordinate({projectId:chat.projectId,conversationId:chat.id,requesterAgentId:manager.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
      requests:[{requestId,recipientAgentId:worker.id,lifetime:{kind:'indefinite'},payload:{text:'Preserve this exact work'}}]});
    const original=store.sqlite.prepare("SELECT a.id,a.payload_json FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id AND s.source_kind='request' WHERE s.source_id=? AND a.kind='coordination_request'").get(requestId);
    assert.ok(original);
    const hold={projectId:chat.projectId,agentId:worker.id,activationId:original.id,fingerprint:'a'.repeat(64)};
    assert.equal(coordination.holdSettingsTransitionReservation(hold),true);
    assert.equal(coordination.settingsTransitionReservationHeld({...hold,fingerprint:'b'.repeat(64)}),false);
    assert.ok(store.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'").get(original.id));
    assert.equal(coordination.leaseNextSteering({workerId:'preflight-bypass-check'}),undefined,'changed context must not steer the old Run');
    assert.equal(store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(original.id).state,'pending');
    assert.equal(store.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(original.id).payload_json,original.payload_json);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(original.id).n,0);
    f.plans.set(worker.id,[{hold:true}]);
    assert.equal((await f.tool(session,'ponderosa_message',{text:'The earlier task is complete'})).status,200);
    session.finish();
    await until(()=>f.turns.filter(turn=>turn.agentId===worker.id).length===2,'the original Request reaches its later preflighted Run');
    const resumed=f.turns.filter(turn=>turn.agentId===worker.id).at(-1);
    assert.match(resumed.input.prompt,/Preserve this exact work/);
    assert.equal(store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE project_id=?").get(chat.projectId).n,1);
  },{storeFactory:root=>store=new AgentStore(root)});
});

test('conversation queue listing preserves exact receipts without projecting the full history', options, t => {
  let store;
  return withFixture(t, async f => {
    const chat = await f.createChat('Scoped queue listing'), agent = await f.createAgent(chat, 'Queue target');
    const session = await f.hold(agent.id), path = '/api/conversations/' + chat.id;
    const submissions = [];
    for (const text of ['First queued task', 'Second queued task']) {
      const response = f.ok(await f.api('POST', path + '/direct-messages', {
        text, recipients: [{agentId: agent.id}], activeRunDelivery: 'queue', idempotencyKey: randomUUID(),
      }));
      assert.equal(response.recipients[0].state, 'queued');
      submissions.push({text, response});
    }
    const original = store.getConversationMessages;
    store.getConversationMessages = () => { throw Error('Queue listing must not project unrelated chat history'); };
    let queued;
    try { queued = f.ok(await f.api('GET', path + '/queued-messages')); }
    finally { store.getConversationMessages = original; }
    assert.deepEqual(queued.map(row => ({
      deliveryId: row.deliveryId, messageId: row.messageId,
      targetAgentId: row.targetAgentId, text: row.text,
      position: row.position, conversationId: row.conversationId, status: row.status,
    })), submissions.map(({text, response}, index) => ({
      deliveryId: response.recipients[0].deliveryId, messageId: response.messageId,
      targetAgentId: agent.id, text, position: index + 1,
      conversationId: chat.id, status: 'queued',
    })));
    for (const row of queued) {
      const cancelled = f.ok(await f.api('POST', path + '/queued-messages/' + row.deliveryId + '/cancel', {idempotencyKey: randomUUID()}));
      assert.equal(cancelled.cancelled, true);
      assert.equal(cancelled.message.communicationEventId,row.messageId);assert.ok(cancelled.message.deliveryReceipts.every(r=>r.queueDeletionConfirmed));
    }
    session.finish(); await f.settled(agent.id);
  }, {storeFactory: root => store = new AgentStore(root)});
});

test('queued deletion uses the saved Chat for old pending and retry deliveries', options, t => {
  let store;
  return withFixture(t, async f => {
    const chat = await f.createChat('Historical queue owner');
    const foreign = await f.createChat('Foreign project');
    const otherChatId = randomUUID(), createdAt = new Date().toISOString();
    store.sqlite.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(otherChatId, chat.projectId, 'Other Chat in the same project', createdAt, createdAt);
    const agents = [await f.createIdleAgent(chat, 'Queue recipient'), await f.createIdleAgent(chat, 'Other recipient')];
    const v3 = new CoordinationV3Store(store.sqlite);
    const chatQueue = id => `/api/conversations/${id}/queued-messages`;
    const agentQueue = id => `/api/agents/${id}/queued-messages`;
    const read = async queue => f.ok(await f.api('GET', queue));
    const cancel = (queue, delivery, key = randomUUID()) => f.api('POST', `${queue}/${delivery}/cancel`, { idempotencyKey: key });
    const submit = async (text, targets = agents.slice(0, 1)) => f.ok(await f.api('POST',
      `/api/conversations/${chat.id}/direct-messages`, {
        text, recipients: targets.map(agent => ({ agentId: agent.id })), activeRunDelivery: 'queue', idempotencyKey: randomUUID(),
      }));
    const rowState = id => store.sqlite.prepare('SELECT state FROM agent_activations WHERE id=?').get(id)?.state;
    const older = (message, state) => {
      const id = message.recipients[0].deliveryId;
      store.sqlite.prepare(`UPDATE agent_activations SET state=?, payload_json=json_remove(payload_json, '$.dispatch.conversationId', '$.dispatch.sourceConversationId') WHERE id=?`).run(state, id);
      store.sqlite.prepare(`UPDATE runtime_communications SET payload_json=json_remove(payload_json, '$.dispatch.conversationId', '$.dispatch.sourceConversationId')
        WHERE id IN (SELECT source_id FROM activation_sources WHERE source_kind='communication' AND activation_id=?)`).run(id);
      return id;
    };

    const pending = await submit('Older pending message'), pendingId = older(pending, 'pending');
    const retry = await submit('Older retry message'), retryId = older(retry, 'retry_pending');
    const unrelated = await submit('Keep the newer message'), unrelatedId = unrelated.recipients[0].deliveryId;
    for (const queue of [chatQueue(chat.id), agentQueue(agents[0].id)]) {
      assert.deepEqual(new Set((await read(queue)).map(row => row.deliveryId)), new Set([pendingId, retryId, unrelatedId]));
      assert.ok((await read(queue)).every(row => row.conversationId === chat.id));
    }
    assert.equal((await cancel(chatQueue(otherChatId), pendingId)).status, 404);
    assert.equal((await cancel(chatQueue(foreign.id), pendingId)).status, 404);
    assert.equal((await cancel(agentQueue(agents[1].id), pendingId)).status, 404);
    assert.equal(rowState(pendingId), 'pending');

    const foreignUser = { kind: 'user', userId: 'other-operator' };
    const foreignAudience = { kind: 'user_agent', userId: foreignUser.userId, agentId: agents[0].id };
    const foreignEvent = { eventId: randomUUID(), schemaVersion: 2, projectId: chat.projectId, conversationId: chat.id,
      sender: foreignUser, audience: foreignAudience, intent: 'user_dm', text: 'Authored by another user', createdAt: new Date().toISOString() };
    const otherSender = v3.recordRuntimeCommunication({
      id: foreignEvent.eventId, projectId: chat.projectId, sender: foreignUser, audience: foreignAudience, intent: 'user_dm',
      payload: { communication: foreignEvent }, activation: { agentId: agents[0].id, kind: 'human_message', priority: 100,
        dispatchPolicy: 'next_run', promptClass: 'human' }, now: foreignEvent.createdAt,
    });
    assert.ok(otherSender.activationId);
    assert.equal((await cancel(chatQueue(chat.id), otherSender.activationId)).status, 404);
    assert.equal((await cancel(agentQueue(agents[0].id), otherSender.activationId)).status, 404);
    assert.equal(rowState(otherSender.activationId), 'pending');

    const cancellationKey = randomUUID();
    const first = f.ok(await cancel(chatQueue(chat.id), pendingId, cancellationKey));
    assert.equal(first.message.communicationEventId, pending.messageId);
    assert.ok(first.message.deliveryReceipts.every(receipt => receipt.queueDeletionConfirmed));
    assert.equal(f.ok(await cancel(agentQueue(agents[0].id), pendingId, cancellationKey)).replayed, true);
    assert.equal(f.ok(await cancel(agentQueue(agents[0].id), pendingId)).status, 'cancelled');
    assert.equal(f.ok(await cancel(agentQueue(agents[0].id), retryId)).status, 'cancelled');

    const group = await submit('Keep the delivered sibling', agents);
    const removed = group.recipients.find(row => row.agentId === agents[0].id).deliveryId;
    const delivered = group.recipients.find(row => row.agentId === agents[1].id).deliveryId;
    store.sqlite.prepare("UPDATE agent_activations SET state='consumed' WHERE id=?").run(delivered);
    const sibling = f.ok(await cancel(chatQueue(chat.id), removed)).message.deliveryReceipts;
    assert.equal(sibling.find(receipt => receipt.activationId === removed).queueDeliveryCancelled, true);
    assert.equal(sibling.find(receipt => receipt.activationId === delivered).state, 'processed');
    assert.ok(!sibling.some(receipt => receipt.queueDeletionConfirmed));

    const race = await submit('Lease versus cancellation');
    const raceId = race.recipients[0].deliveryId;
    store.sqlite.prepare('UPDATE agent_activations SET priority=1000 WHERE id=?').run(raceId);
    const [deletion, lease] = await Promise.all([
      cancel(chatQueue(chat.id), raceId),
      Promise.resolve().then(() => v3.leaseNextRun({ workerId: 'queue-race-fixture', expectedActivationId: raceId, coalesceLimit: 1 })),
    ]);
    assert.equal(Boolean(lease), deletion.status === 409);
    if (lease) {
      assert.equal(deletion.body.status, 'delivery_started');
      assert.equal(deletion.body.error, 'Already started');
      assert.ok(deletion.body.message.deliveryReceipts.some(receipt => receipt.state === 'preparing'));
    } else {
      assert.equal(deletion.body.status, 'cancelled');
    }

    await f.reopen();
    for (const id of [pendingId, retryId, removed]) assert.equal(rowState(id), 'cancelled');
    assert.equal(rowState(unrelatedId), 'pending');
    for (const queue of [chatQueue(chat.id), agentQueue(agents[0].id)]) {
      const rows = await read(queue);
      assert.ok(rows.some(row => row.deliveryId === unrelatedId));
      assert.ok(!rows.some(row => [pendingId, retryId, removed].includes(row.deliveryId)));
    }
    const receipts = f.ok(await f.api('POST', `/api/conversations/${chat.id}/message-delivery-receipts`, {
      activationIds: [], communicationEventIds: [pending.messageId, retry.messageId, group.messageId],
    }));
    const byId = new Map(receipts.items.map(item => [item.communicationEventId, item.deliveryReceipts]));
    for (const message of [pending, retry]) {
      assert.ok(byId.get(message.messageId)?.length);
      assert.ok(byId.get(message.messageId).every(receipt => receipt.queueDeletionConfirmed));
    }
    assert.ok(byId.get(group.messageId).some(receipt => receipt.state === 'processed'));
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id IN (?, ?)').get(pendingId, retryId).n, 0);
  }, { startDrained: true, storeFactory: root => store = new AgentStore(root) });
});

test('Chat rename history records real PATCH origin, survives restart and never invents no-op or legacy provenance',options,async t=>{
 const known='synthetic-literal-title-token-'+randomUUID(),prior=process.env.PONDEROSA_TEST_TITLE_TOKEN;process.env.PONDEROSA_TEST_TITLE_TOKEN=known;t.after(()=>{if(prior===undefined)delete process.env.PONDEROSA_TEST_TITLE_TOKEN;else process.env.PONDEROSA_TEST_TITLE_TOKEN=prior;});
 let store;await withFixture(t,async f=>{
  const secret='synthetic-old-title-secret',chat=await f.createChat(`Original orchard ${known} api_key=${secret}`);
  const initialJournal=new WorkspaceStore(f.dataDir),cursor=initialJournal.cursor();initialJournal.close();
  const read=async(id=chat.id,projectId=chat.projectId,prefix='/api')=>f.ok(await f.api('GET',`${prefix}/projects/${projectId}/agent-work?conversationId=${id}`));
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{title:'First orchard title'}));
  const firstView=await read();assert.ok(firstView.chatChanges,'the existing Work response must expose recorded changes for its exact Chat');let rows=firstView.chatChanges.items;
  assert.equal(rows.length,1);const first=rows[0];
  assert.equal(first.titleChange.title,'First orchard title');assert.match(first.titleChange.previousTitle,/Original orchard/u);assert.equal(first.titleChange.previousTitle.includes(secret),false);assert.equal(first.titleChange.previousTitle.includes(known),false,'known literal credential is redacted before persistence');
  assert.deepEqual(first.titleChange.actor,{kind:'operator_api'});assert.equal(first.titleChange.origin,'operator_request');assert.ok(first.titleChange.requestId);
  const {AgentWorkProjection}=await import('../../apps/server/dist/routes/agent-work.js');const projectionJournal=new WorkspaceStore(f.dataDir);
  try{const projection=new AgentWorkProjection(store,new CoordinationV3Store(store.sqlite),projectionJournal),agent=await f.createIdleAgent(chat,'Inspector owner');for(const scope of [{conversationId:chat.id},{conversationId:chat.id,agentId:agent.id},{agentId:agent.id}])assert.equal(projection.inspect({projectId:chat.projectId,...scope}).chatChanges,undefined,'shared non-operator projection never gains private title history by default');}finally{projectionJournal.close();}
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{title:'First orchard title'}));assert.equal((await read()).chatChanges.items.length,1,'an unchanged title creates no fake Rename');
  f.ok(await f.api('PATCH',`/api/conversations/${chat.id}`,{title:'Second orchard title'}));rows=(await read()).chatChanges.items;
  assert.equal(rows.length,2);assert.equal(rows[0].titleChange.previousTitle,'First orchard title');assert.equal(rows[0].titleChange.title,'Second orchard title');assert.notEqual(rows[0].titleChange.requestId,first.titleChange.requestId);
  const other=await f.createChat('Other Chat');
  f.ok(await f.api('PATCH',`/api/conversations/${other.id}`,{title:'OTHER_CHAT_RENAME'}));
  const scoped=await read();assert.equal(scoped.chatChanges.items.length,2);assert.ok(scoped.chatChanges.items.every(row=>row.conversationId===chat.id&&row.projectId===chat.projectId));assert.equal(JSON.stringify(scoped.chatChanges).includes('OTHER_CHAT_RENAME'),false);
  const foreign=await f.createChat('Foreign project');assert.equal((await f.api('GET',`/api/projects/${foreign.projectId}/agent-work?conversationId=${chat.id}`)).status,404);
  assert.equal((await f.api('GET',`/api/branches/engine/projects/${chat.projectId}/agent-work?conversationId=${chat.id}`)).status,404,'another product cannot expose the same Chat history');
  assert.equal((await f.api('GET',`/api/projects/${chat.projectId}/agent-work`)).body.chatChanges,undefined,'project scope does not clone all Chat histories');
  // Give the one canonical workspace writer a clean lifecycle boundary before
  // adding a retained generic event that predates enriched title provenance.
  await f.shutdownProduct();const journal=new WorkspaceStore(f.dataDir);
  try{
   const persisted=journal.readSince(cursor,10).filter(item=>item.event.type==='conversation_changed'&&item.event.conversationId===chat.id&&item.event.action==='updated');
   assert.equal(persisted.length,2);assert.equal(JSON.stringify(persisted).includes(secret),false,'new durable event never stores the credential value');assert.equal(JSON.stringify(persisted).includes(known),false,'new durable event never stores the known literal credential');
   journal.append({type:'conversation_changed',projectId:chat.projectId,conversationId:chat.id,action:'updated'});
  }finally{journal.close();}
  await f.restartAfterProductShutdown();delete process.env.PONDEROSA_TEST_TITLE_TOKEN;const restarted=(await read()).chatChanges.items;
  assert.equal(restarted.length,3);assert.equal(restarted[0].titleChange,undefined,'legacy generic event does not become a fabricated Rename');
  assert.deepEqual(restarted.find(item=>item.id===first.id),first,'restart retains old/new/origin/request and timestamp');assert.equal(JSON.stringify(restarted).includes(secret),false);assert.equal(JSON.stringify(restarted).includes(known),false);
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});

test('automatic Chat title records system provenance independently of operator renames',options,async t=>{
 await withFixture(t,async f=>{
  const chat=await f.createChat('New Chat'),agent=await f.createIdleAgent(chat,'Synthetic title worker');
  await f.send(agent.id,'Plan the synthetic orchard review.');await f.settled(agent.id);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/generate-title`));
  const history=f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work?conversationId=${chat.id}`)).chatChanges.items;
  const automatic=history.filter(item=>item.titleChange?.origin==='automatic_title');assert.equal(automatic.length,1);
  assert.deepEqual(automatic[0].titleChange.actor,{kind:'system'});assert.equal(automatic[0].titleChange.previousTitle,'New Chat');assert.notEqual(automatic[0].titleChange.title,'New Chat');assert.equal(automatic[0].titleChange.requestId,undefined);
  f.ok(await f.api('POST',`/api/conversations/${chat.id}/generate-title`));
  assert.equal(f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work?conversationId=${chat.id}`)).chatChanges.items.length,history.length,'repeated automatic title request invents no new change');
 });
});

test('Chat change projection is bounded, project-and-Chat exact and rebuilt from the existing workspace log',()=>{
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-chat-changes-'));let workspace=new WorkspaceStore(root);
 try{
  for(let i=0;i<110;i++)workspace.append({type:'conversation_changed',projectId:'p',conversationId:'chat',action:'updated',titleChange:{previousTitle:`Title ${i}`,title:`Title ${i+1}`,actor:{kind:'operator_api'},origin:'operator_request',requestId:`request-${i}`}});
  workspace.append({type:'conversation_changed',projectId:'foreign',conversationId:'chat',action:'updated'});workspace.append({type:'conversation_changed',projectId:'p',conversationId:'other',action:'updated'});
  const read=()=>workspace.listConversationChanges({projectId:'p',conversationId:'chat',limit:3});
  const selected=read();assert.equal(selected.items.length,3);assert.equal(selected.truncated,true);assert.deepEqual(selected.items.map(item=>item.titleChange.title),['Title 110','Title 109','Title 108']);
  assert.ok(selected.items.every(item=>item.projectId==='p'&&item.conversationId==='chat'));assert.equal(workspace.listConversationChanges({projectId:'p',conversationId:'chat',limit:1000}).items.length,100);
  workspace.close();workspace=new WorkspaceStore(root);assert.deepEqual(read(),selected);assert.equal(workspace.listConversationChanges({projectId:'missing',conversationId:'chat'}).items.length,0);
 }finally{workspace.close();rmSync(root,{recursive:true,force:true});}
});

test('operator Work details trace coalesced messages and every exact Run publication without latest-Run inference', {...options,timeout:90000},async t=>{
 let store,session;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Canonical message trail'),agent=await f.createIdleAgent(chat,'Worker');
  try{
   f.plans.set(agent.id,[{run:async initial=>assert.equal((await initial.tool('ponderosa_message',{text:'Earlier completed Run answer'})).success,true)}]);
   await f.send(agent.id,'Earlier completed requested work');const earlier=(await f.settled(agent.id)).runs.find(run=>run.status==='completed');assert.ok(earlier);
   const work=f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work?conversationId=${chat.id}`));
   const assigned=work.items.filter(item=>item.kind==='activation'&&item.state==='consumed');assert.ok(assigned.length);
   assert.ok(assigned.every(item=>item.title.includes('work input was assigned to a Run')&&item.summary==='The work input was assigned to a Run.'),'consumed means Run assignment, not completion of the task');
   session=await f.hold(agent.id);const first=(await f.detail(agent.id)).runs.find(run=>run.status==='running');assert.ok(first);
   const queued=await f.createIdleAgent(chat,'Queued worker');await f.send(queued.id,'Waiting message with no admitted Run');
   const wake=await until(()=>store.sqlite.prepare("SELECT id FROM agent_activations WHERE agent_id=? AND kind='human_message' AND state='pending'").get(queued.id),'queued user message');
   const waiting=f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work/items/activation/${wake.id}?conversationId=${chat.id}`)).messageTrace;
   assert.equal(waiting.inputs.length,1);assert.equal(waiting.inputs[0].text,'Waiting message with no admitted Run');assert.deepEqual(waiting.runIds,[]);assert.deepEqual(waiting.replies,[],'a queued input never invents a Run or reply');
   assert.equal((await f.tool(session,'ponderosa_message',{text:'First published answer'})).status,200);
   const secret='fixture-secret-value-for-trail-redaction';await f.send(agent.id,`Second requested check. Authorization: Bearer ${secret}`);
   await until(()=>store.sqlite.prepare('SELECT COUNT(*) n FROM scheduler_run_activations attached JOIN scheduler_runs run ON run.id=attached.run_id LEFT JOIN provider_inputs provider ON provider.scheduler_run_id=run.id WHERE (run.id=? OR provider.execution_id=?)').get(first.id,first.id).n===2,'both actual user inputs attached to the same active Run');
   const endpoint=`/api/projects/${chat.projectId}/agent-work/items/run/${first.id}?conversationId=${chat.id}`;
   const record=f.ok(await f.api('GET',endpoint)),trace=record.messageTrace;assert.ok(trace);
   assert.equal(trace.inputs.length,2);assert.ok(trace.inputs.some(input=>input.text==='Controlled held task'));assert.ok(trace.inputs.some(input=>input.text.includes('Second requested check.')));
   assert.ok(trace.inputs.every(input=>input.sender==='You (local operator)'&&input.recipient==='Worker'&&input.communicationEventId&&input.activationId),'actual intake IDs/source labels are selected, not inferred from text');
   assert.deepEqual(trace.replies.map(reply=>reply.text),['First published answer'],'the one accepted canonical publication is returned; multiple-record rendering is qualified separately');
   assert.ok(trace.replies.every(reply=>reply.runId===first.id&&reply.communicationEventId&&reply.messageId),'all publications retain exact Run/Communication/message identity');
   assert.ok(trace.inputs.every(input=>input.createdAt)&&trace.inputs.some(input=>Date.parse(input.createdAt)>=Math.max(...trace.replies.map(reply=>Date.parse(reply.createdAt)))),'recorded timestamps expose that these Run-level messages precede the later input; no per-input reply is invented');
   assert.equal(JSON.stringify(trace).includes(secret),false,'plain cause excerpts preserve the existing diagnostic secret redaction');
   const earlierTrace=f.ok(await f.api('GET',`/api/projects/${chat.projectId}/agent-work/items/run/${earlier.id}?conversationId=${chat.id}`)).messageTrace;
   assert.deepEqual(earlierTrace.replies.map(reply=>reply.text),['Earlier completed Run answer'],'later same-Agent publications are never attached to an earlier Run by recency');
   assert.deepEqual(f.ok(await f.api('GET',endpoint)).messageTrace,trace,'reading the same evidence invents no action or changing linkage');
   const foreign=await f.createChat('Foreign scope');assert.equal((await f.api('GET',`/api/projects/${foreign.projectId}/agent-work/items/run/${first.id}`)).status,404);
   assert.equal((await f.api('GET',`/api/branches/engine/projects/${chat.projectId}/agent-work/items/run/${first.id}?conversationId=${chat.id}`)).status,404,'other-product inspector cannot expose the Chat');
   const {AgentWorkProjection}=await import('../../apps/server/dist/routes/agent-work.js'),workspace=new WorkspaceStore(f.dataDir);
   try{const projection=new AgentWorkProjection(store,new CoordinationV3Store(store.sqlite),workspace);assert.equal(projection.itemDetails({projectId:chat.projectId,conversationId:chat.id,kind:'run',recordId:first.id}).messageTrace,undefined,'shared callers never obtain host-only message content by default');}finally{workspace.close();}
  }finally{session?.finish();}
 },{storeFactory:dir=>(store=new AgentStore(dir)),schedulerMaxConcurrentRuns:1});
});


test('UI018 metadata-only capture retirement preserves editors, legacy recovery and strict CAS across restart', options, t=>withFixture(t,async f=>{
 const chat=await f.createChat('Metadata retirement'),ownerId='capture-owner',clientId='page:ui018:draft:one',url=`/api/conversations/${chat.id}/draft`;
 const legacy={idempotencyKey:randomUUID(),fingerprint:'b'.repeat(64),text:'Legacy recovery',request:{conversationId:chat.id,recipientAgentIds:[],runtime:{activeRunDelivery:'steer'}}};
 const initial=f.ok(await f.api('PUT',url,{ownerId,clientId,expectedRevision:0,text:'Newest editor text',attachmentIds:[],pendingSubmission:legacy}));
 const target={idempotencyKey:randomUUID(),fingerprint:'a'.repeat(64),text:'Browser-only rejection',captureRevision:0,draftAttachmentIds:[randomUUID()],request:{conversationId:chat.id,recipientAgentIds:[],runtime:{activeRunDelivery:'steer'}}};
 const body={ownerId,clientId,captureMetadataOnly:true,text:'Stale text must never overwrite',attachmentIds:[],pendingSubmissions:[target],retirePendingSubmissionIds:[target.idempotencyKey]};
 const conflictsBefore=f.ok(await f.api('GET',`${url}-conflicts?ownerId=${ownerId}`));
 const stale=await f.api('PUT',url,{...body,expectedRevision:0});assert.equal(stale.status,409);assert.equal(stale.body.code,'DRAFT_METADATA_CONFLICT');
 assert.deepEqual(f.ok(await f.api('GET',`${url}-conflicts?ownerId=${ownerId}`)),conflictsBefore,'Bookkeeping CAS creates no editable conflict');
 const retired=f.ok(await f.api('PUT',url,{...body,expectedRevision:initial.revision}));
 assert.equal(retired.text,'Newest editor text');assert.deepEqual(retired.pendingSubmission,legacy,'Legacy recovery cannot be overwritten/cleared by metadata');assert.equal(retired.clientId,clientId);
 assert.ok(retired.retiredPendingSubmissionIds.some(item=>item.idempotencyKey===target.idempotencyKey));assert.ok(!retired.pendingSubmissions?.some(item=>item.idempotencyKey===target.idempotencyKey));
 const again=f.ok(await f.api('PUT',url,{...body,expectedRevision:retired.revision}));assert.equal(again.text,retired.text);assert.ok(!again.pendingSubmissions?.length);
 await f.reopen();const saved=f.ok(await f.api('GET',`${url}?ownerId=${ownerId}`));assert.equal(saved.text,retired.text);assert.deepEqual(saved.pendingSubmission,legacy);assert.ok(saved.retiredPendingSubmissionIds.some(item=>item.idempotencyKey===target.idempotencyKey));
}));

test('UI018 maintenance excludes new upload references and retirement survives deferred/restarted GC', options,async()=>{
 const {createRequire}=await import('node:module'),Fastify=createRequire(new URL('../../apps/server/package.json',import.meta.url))('fastify');
 const {registerDraftRoutes}=await import('../../apps/server/dist/routes/drafts.js');
 const {leaseAgentAssetReconciliation}=await import('../../apps/server/dist/server-lifecycle.js');
 const {AssetStore}=await import('../../apps/server/dist/assets.js');
 const root=mkdtempSync(path.join(tmpdir(),'ponderosa-ui018-retirement-')),workspace=new WorkspaceStore(root),app=Fastify();let assets=new AssetStore(root);
 const projectId=randomUUID(),chat=randomUUID(),ownerId='one',agentOwner=randomUUID(),reconciling=new Set();
 const body=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
 const staged=await assets.stage({projectId,agentId:chat,conversationId:chat,body,name:'owned.png',declaredType:'image/png'});
 const shared=await assets.stage({projectId,agentId:chat,conversationId:chat,body,name:'shared.png',declaredType:'image/png'});
 const sent=await assets.stage({projectId,agentId:chat,conversationId:chat,body,name:'sent.png',declaredType:'image/png'});await assets.associate(projectId,chat,[sent.id]);
 const agentFile=await assets.stage({projectId,agentId:agentOwner,body,name:'agent.png',declaredType:'image/png'});
 const pending=(id,ids,assetOwner=chat)=>({idempotencyKey:id,fingerprint:'a'.repeat(64),text:'Frozen original',captureRevision:0,request:{conversationId:chat,recipientAgentIds:[],runtime:{activeRunDelivery:'steer'}},uploads:[{scope:'broadcast',recipients:[{agentId:assetOwner,attachmentIds:ids}]}]});
 const target=pending(randomUUID(),[staged.id,shared.id]),other=pending(randomUUID(),[shared.id]);
 const service={validId:()=>true,normalizedOwner:x=>x,acquireMutationLease:()=>()=>{},withMutationLock:(_id,_owner,fn)=>fn(),canEditOwner:()=>true,hydrate:async(id,owner)=>workspace.getDraft(id,owner),read:async()=>undefined,enqueueReleasedAttachments:()=>{},reconcileAttachmentCleanup:async()=>{}};
 registerDraftRoutes(app,service,workspace,8,()=>{},id=>reconciling.has(id));
 const put=async(owner,pendingSubmissions,extra={})=>{const current=workspace.getDraft(chat,owner);return app.inject({method:'PUT',url:`/api/conversations/${chat}/draft`,payload:{ownerId:owner,clientId:'tab',text:current.text,attachmentIds:[],expectedRevision:current.revision,pendingSubmissions,...extra}});};
 try{
  const emptyOwner=randomUUID();
  const unnecessary=()=>assert.fail('empty asset owner read conversation history');
  assert.equal(await assets.reconcile(projectId,emptyOwner,unnecessary),0);
  mkdirSync(path.join(root,'projects',projectId,'agents',emptyOwner,'attachments'),{recursive:true});
  assert.equal(await assets.reconcile(projectId,emptyOwner,unnecessary),0);
  const portableAssets=new AssetStore(root,{portableFiles:true});
  try { assert.equal(await portableAssets.reconcile(projectId,emptyOwner,unnecessary),0); }
  finally { portableAssets.close(); }
  const release=leaseAgentAssetReconciliation(new Map(),new Set(),()=>false,reconciling,chat);assert.ok(release);assert.equal(leaseAgentAssetReconciliation(new Map([[chat,1]]),new Set(),()=>false,new Set(),chat),undefined,'In-flight delivery excludes maintenance');
  const rejected=await put(ownerId,[target]);assert.equal(rejected.statusCode,409);assert.equal(workspace.getDraft(chat,ownerId).pendingSubmissions?.length??0,0,'Paused GC cannot admit an untracked old upload');release();
  assert.equal((await put(ownerId,[target])).statusCode,200);assert.equal((await put('another-owner',[other])).statusCode,200);
  const retirement=await put(ownerId,[target],{captureMetadataOnly:true,retirePendingSubmissionIds:[target.idempotencyKey]});assert.equal(retirement.statusCode,200);assert.ok(!retirement.json().pendingSubmissions?.length,'Logical removal completes before GC');
  const retained=new Set(workspace.draftRecoveryInventory().flatMap(item=>item.pendingUploads.filter(upload=>upload.agentId===chat).flatMap(upload=>upload.attachmentIds)));assert.ok(retained.has(shared.id));assert.ok(!retained.has(staged.id));
  const reachability=()=>({associatedIds:new Set([sent.id]),retainedStagedIds:retained});
  const complete=assets.completeDeletion;assets.completeDeletion=async()=>{throw Error('Controlled delayed cleanup');};await assert.rejects(assets.reconcile(projectId,chat,reachability,Date.now()+600000),/delayed cleanup/);assets.completeDeletion=complete;assets.close();assets=new AssetStore(root);
  await assets.reconcile(projectId,chat,reachability,Date.now()+600000);assert.equal(await assets.read(projectId,chat,staged.id),undefined,'Restart resumes exact durable deletion receipt');assert.ok(await assets.read(projectId,chat,shared.id),'Another draft owner keeps shared upload');assert.ok(await assets.read(projectId,chat,sent.id),'Sent assets are preserved');
  await assets.reconcile(projectId,agentOwner,new Set(),Date.now()+600000);assert.equal(await assets.read(projectId,agentOwner,agentFile.id),undefined,'Existing Agent TTL path remains supported');assert.ok(workspace.getDraft(chat,ownerId).retiredPendingSubmissionIds.some(item=>item.idempotencyKey===target.idempotencyKey),'Cleanup never resurrects retired input');
 }finally{await app.close();assets.close();workspace.close();rmSync(root,{recursive:true,force:true});}
});

test('missing draft attachments do not block startup or enter new stale-revision conflicts',options,async t=>withFixture(t,async f=>{
 const chat=await f.createChat('Missing draft attachment recovery');
 const ownerId='browser-owner',clientId='first-tab',missing=randomUUID();
 const url=`/api/conversations/${chat.id}/draft`;
 await f.shutdownProduct();
 const workspace=new WorkspaceStore(f.dataDir);
 try{
   workspace.putDraft(chat.id,{ownerId,clientId,text:'Preserved draft text',attachmentIds:[missing],expectedRevision:0});
 }finally{workspace.close();}
 await f.restartAfterProductShutdown();
 const recovered=f.ok(await f.api('GET',`${url}?ownerId=${ownerId}`));
 assert.equal(recovered.text,'Preserved draft text');
 assert.deepEqual(recovered.attachments,[]);
 const unchanged=f.ok(await f.api('PUT',url,{ownerId,clientId:'other-tab',text:recovered.text,attachmentIds:[missing],expectedRevision:0}));
 assert.equal(unchanged.revision,recovered.revision);
 const edited=f.ok(await f.api('PUT',url,{ownerId,clientId,text:'Edited existing draft',attachmentIds:[missing],expectedRevision:recovered.revision}));
 assert.equal(edited.text,'Edited existing draft');
 const stale=await f.api('PUT',url,{ownerId,clientId:'stale-tab',text:'Stale editor text',attachmentIds:[missing],expectedRevision:0});
 assert.equal(stale.status,400);
 assert.deepEqual(stale.body.unavailableAttachmentIds,[missing]);
 assert.deepEqual(f.ok(await f.api('GET',`${url}-conflicts?ownerId=${ownerId}`)).conflicts,[]);
}));
