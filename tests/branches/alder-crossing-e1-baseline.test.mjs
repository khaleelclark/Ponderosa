import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { AgentStore, stableJson } from '@ponderosa/agents';
import { fixture, until } from '../shared/fixture.mjs';

const pilot = JSON.parse(await readFile(new URL('./fixtures/alder-crossing-e1.json', import.meta.url)));
const seed = '# Alder Crossing Community Board\n\nThe old depot is available on Saturdays. What should we do with it?';
const digest = value => createHash('sha256').update(stableJson(value)).digest('hex');

test('Alder Crossing runs the original resident chain and refuses the five Core-owned bindings', { timeout: 60_000 }, async t => {
  const { definition, source } = pilot;
  assert.equal(digest(definition), source.scheduled.hash);
  const [mara, ...rest] = definition.steps;
  assert.equal(digest({
    ...definition, trigger: { kind: 'manual' },
    steps: [{ ...mara, instructions: source.manual.maraInstructions }, ...rest],
  }), source.manual.hash);
  const posts = [
    'Let’s hold a book swap at the old depot.',
    'I can repair bikes during the book swap.',
    'I’ll bring rolls for the volunteers.',
    'I’ll set out seed envelopes by the book swap.',
    'I’ll put chairs by the bike repair table.',
  ];
  const residents = definition.steps.map(step => definition.templates[step.target.templateRef].agents[0].title);
  let board = seed;
  let store;
  const f = await fixture({
    storeFactory: dir => (store = new AgentStore(dir)),
    providerRunPlan: ({ input }) => ({
      run: async session => {
        const index = f.turns.length - 1;
        const resident = residents[index];
        assert(resident, 'Only the five expected provider turns may run');
        const activation = input.prompt.split('\n').filter(line => line.startsWith('- payload: ')).at(-1);
        assert(activation, 'The provider received the native workflow Request');
        const { request } = JSON.parse(activation.slice('- payload: '.length));
        assert.equal(request.text, definition.steps[index].instructions);
        assert.equal(request.input, board, `The actual ${resident} prompt carries the previous step’s board`);
        board = request.input + `\n\n### ${resident}\n\n${posts[index]}`;
        const receipt = await session.tool('ponderosa_update_request', { text: board });
        assert(receipt.success, receipt.text);
      },
    }),
  });
  t.after(() => f.dispose());
  const get = url => f.api('GET', url).then(f.ok);
  const post = (url, body) => f.api('POST', url, body).then(f.ok);
  const branch = await post('/api/branches', { name: definition.name, idempotencyKey: 'alder-create' });
  const branchUrl = `/api/branches/${branch.id}`;
  const boardPath = join(f.root, 'community-board.md');
  await writeFile(boardPath, seed);
  const bindings = { agents: {}, directories: {}, engines: { default: 'codex' }, triggers: { heartbeat: pilot.disabledSchedule } };
  const published = await post('/api/branches/deploy', {
    branchId: branch.id, chatId: '', expectedVersionId: '', idempotencyKey: 'alder-initial-publication', definition, bindings,
  });
  assert.equal((await get(`${branchUrl}/versions/${published.versionId}`)).hash, source.scheduled.hash);
  assert.equal((await get(`${branchUrl}/trigger`)).enabled, false);
  assert.deepEqual(await get(`${branchUrl}/chats`), []);

  const mistakenOwner = await f.createChat('Alder Crossing Community');
  assert.equal(store.getConversation(mistakenOwner.id).branchId, undefined);
  const agents = {};
  for (const [index, resident] of residents.entries()) {
    const agent = await f.createIdleAgent(mistakenOwner, resident);
    assert.equal(store.getAgent(agent.id).conversationId, mistakenOwner.id);
    agents[`resident${index}`] = agent.id;
  }
  const wrongOwner = {
    branchId: branch.id, chatId: '', expectedVersionId: published.versionId, idempotencyKey: 'alder-wrong-owner',
    definition: pilot.wrongOwnerDefinition, bindings: { ...bindings, agents, directories: { board: f.root } },
  };
  const before = await get(branchUrl);
  const triggerBefore = await get(`${branchUrl}/trigger`);
  const versionsBefore = await get(`${branchUrl}/versions`);
  const bindingsBefore = await get(`${branchUrl}/configuration`);
  for (const action of ['preview', 'deploy']) {
    const refused = await f.api('POST', `/api/branches/${action}`, wrongOwner);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'Persistent Agents must belong to a persistent Chat in this Branch');
    assert.deepEqual(refused.body.issues, [{ nodeId: 'resident0', section: 'task', field: 'target', message: refused.body.error }]);
    t.diagnostic(`${action} refused five Core-owned residents: ${JSON.stringify(refused.body)}`);
  }
  assert.deepEqual(await get(branchUrl), before);
  assert.deepEqual(await get(`${branchUrl}/trigger`), triggerBefore);
  assert.deepEqual(await get(`${branchUrl}/versions`), versionsBefore);
  assert.deepEqual(await get(`${branchUrl}/configuration`), bindingsBefore);
  assert.deepEqual(await get(`${branchUrl}/executions`), []);
  assert.deepEqual(await get(`${branchUrl}/chats`), []);
  assert.equal(await readFile(boardPath, 'utf8'), seed);
  assert.equal(f.turns.length, 0);

  const intent = { occurrenceKey: 'alder-baseline-heartbeat', expectedVersionId: published.versionId, input: seed };
  const admitted = await post(`${branchUrl}/executions`, intent);
  assert.equal((await post(`${branchUrl}/executions`, intent)).id, admitted.id);
  const readDetail = async () => {
    const current = await get(`/api/branch-executions/${admitted.id}/full-detail`);
    assert.notEqual(current.execution.state, 'failed', JSON.stringify(current));
    return current;
  };
  const detail = await (async () => {
    // Bound a stalled step separately from the five serial handoffs.
    for (const { id } of definition.steps) {
      await until(async () => (await readDetail()).steps.some(step =>
        step.stepId === id && step.state === 'completed'), `baseline heartbeat step ${id}`, 12_000);
    }
    return until(async () => {
      const current = await readDetail();
      return current.execution.state === 'completed' && current;
    }, 'baseline heartbeat to complete', 12_000);
  })().catch(async error => {
    const blocked = await get(`/api/branch-executions/${admitted.id}/full-detail`);
    t.diagnostic(JSON.stringify({ execution: blocked.execution, steps: blocked.steps,
      turns: f.turns.map(turn => ({ agentId: turn.agentId, promptTail: turn.input.prompt.slice(-1500) })) }));
    throw error;
  });
  const expected = seed + residents.map((resident, index) => `\n\n### ${resident}\n\n${posts[index]}`).join('');
  assert.equal(detail.execution.output, expected);
  assert.equal(detail.execution.admissionSource, 'manual');
  assert.deepEqual(detail.steps.map(step => step.stepId).sort(), definition.steps.map(step => step.id).sort());
  assert.equal(new Set(f.turns.map(turn => turn.agentId)).size, 5);
  assert.equal(f.turns.length, 5);
  assert.equal((await get(`${branchUrl}/executions`)).length, 1);
  assert.equal((await get(`${branchUrl}/trigger`)).enabled, false);
  assert.deepEqual(await get(`${branchUrl}/chats`), []);
  assert.equal(await readFile(boardPath, 'utf8'), seed, 'The original workflow has no persistent board write');
  t.diagnostic(JSON.stringify({ branchId: branch.id, versionId: published.versionId, bindingRevisionId: published.bindingRevisionId,
    executionId: admitted.id, admissionSource: detail.execution.admissionSource, agentIds: f.turns.map(turn => turn.agentId),
    wrongOwnerChatId: mistakenOwner.id, wrongOwnerAgentIds: agents, outputHash: digest(expected) }));
});
