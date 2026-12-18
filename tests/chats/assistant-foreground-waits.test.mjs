import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fixtureTestOptions, until, withFixture} from '../shared/fixture.mjs';

test('an ordinary Assistant send records scheduler capacity and drain in its delivery receipt', fixtureTestOptions, async t => {
  await withFixture(t, async f => {
    const chat = await f.createChat('Occupy the only Run slot');
    const worker = await f.createIdleAgent(chat, 'Controlled background worker');
    const {app: assistant} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize: true}));
    const workerSession = await f.hold(worker.id);
    const agentRoute = '/api/branches/engine/agents/' + assistant.agentId;
    const response = f.ok(await f.api('POST', agentRoute + '/messages', {
      text: 'What is the current status?',
      idempotencyKey: 'assistant-waits-question',
    }));
    assert(response.communicationEventId);
    assert.equal(response.assistantTask, undefined);
    const receipt = async () => {
      const detail = await f.detail(assistant.agentId, '/api/branches/engine');
      return detail.messages.find(message => message.communicationEventId === response.communicationEventId)
        ?.deliveryReceipts?.find(row => row.targetAgentId === assistant.agentId);
    };
    await until(async () => (await receipt())?.queueWaitReason === 'scheduler_capacity', 'the sole slot is occupied');
    f.ok(await f.api('POST', '/api/deployment/drain'));
    await until(async () => (await receipt())?.queueWaitReason === 'deployment_drain', 'the deployment drain is visible');
    assert.equal(f.turns.filter(turn => turn.agentId === assistant.agentId).length, 0);
    workerSession.finish();
    await f.settled(worker.id);
    f.ok(await f.api('POST', '/api/deployment/resume'));
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    assert.equal((await receipt()).queueWaitReason, undefined);
    assert.equal(f.turns.filter(turn => turn.agentId === assistant.agentId).length, 1);
  }, {schedulerMaxConcurrentRuns: 1});
});
