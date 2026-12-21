import '../shared/web-typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapCodexAppServerNotification, projectAgentEvent } from '../../packages/engines/dist/index.js';
import { claudeStreamEventMapper } from '../../packages/engines/dist/claude-stream-events.js';
import { buildActivityStream } from '../../apps/web/src/components/activity/activityStream.ts';

const codex = (edge, turnId, item) => mapCodexAppServerNotification({
  method: `item/${edge}`, params: { turnId, item: { type: 'mcpToolCall', server: 'fixture', tool: 'read', ...item } },
}, '/fixture')[0];
const call = (turn, id, alias) => codex('started', turn, { id, callId: alias, arguments: {} });
const result = (turn, id, output) => codex('completed', turn, { id, result: output });
const row = (seq, executionId, event) => ({
  seq, id: `activity-${seq}`, executionId, agentId: 'test-agent', createdAt: '2026-12-15T00:00:00Z',
  event: projectAgentEvent(event),
});
const build = (activity, activeExecutionId) => buildActivityStream({ activity, runOutput: [], runs: [], activeExecutionId });
const tools = entries => entries.filter(entry => entry.kind === 'tool');
const notices = entries => entries.filter(entry => entry.kind === 'notice');

test('delayed native call reconciles a trusted alias and replay yields one result after reload', () => {
  const first = row(1, 'run-a', result('turn', 'rpc-operation', 'first'));
  const start = row(4, 'run-a', call('turn', 'provider-item', 'rpc-operation'));
  const replay = row(5, 'run-a', result('turn', 'provider-item', 'first'));
  assert.equal(notices(build([first], "run-a")).length, 0, "An active run can still deliver the call");
  assert.equal(notices(build([first])).length, 1, "A settled trace retains its diagnostic");

  const page = [replay, start, first, first];
  for (const items of [page, JSON.parse(JSON.stringify(page)).reverse()]) {
    const entries = build(items);
    assert.deepEqual(tools(entries).map(entry => [entry.id, entry.result?.activityId, entry.result?.output]), [
      [start.id, first.id, '"first"'],
    ]);
    assert.deepEqual(notices(entries), []);
  }
});

test('reused IDs are isolated by run and provider turn and a genuinely missing call stays visible', () => {
  const entries = build([
    row(1, 'run-a', call('turn-1', 'reused')),
    row(2, 'run-b', call('turn-1', 'reused')),
    row(3, 'run-a', call('turn-2', 'reused')),
    row(4, 'run-a', result('turn-2', 'reused', 'turn two')),
    row(5, 'run-b', result('turn-1', 'reused', 'run b')),
    row(6, 'run-a', result('turn-1', 'reused', 'turn one')),
    row(7, 'run-a', call('turn-3', 'unrelated')),
    row(8, 'run-a', result('turn-3', 'missing', 'orphan')),
  ]);
  assert.deepEqual(tools(entries).map(entry => entry.result?.output), [
    '"turn one"', '"run b"', '"turn two"', undefined,
  ]);
  assert.deepEqual(notices(entries).map(entry => [entry.detail, entry.result?.output]), [['Call missing', '"orphan"']]);
});

test('Claude result before tool use shares a turn, and repeated IDs after turn completion stay independent', () => {
  const map = claudeStreamEventMapper();
  const envelope = { session_id: 'session', parent_tool_use_id: null };
  const assistant = { ...envelope, type: 'assistant', message: { id: 'assistant', content: [
    { type: 'tool_use', id: 'tool', name: 'Read', input: {} },
  ] } };
  const user = content => ({ ...envelope, type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'tool', content },
  ] } });
  map({ ...envelope, type: 'system', subtype: 'init' });
  const firstResult = map(user('one'))[0];
  const firstCall = map(assistant)[0];
  map({ ...envelope, type: 'result', subtype: 'success' });
  const nextCall = map(assistant)[0];
  const nextResult = map(user('two'))[0];

  const entries = build([firstResult, firstCall, nextCall, nextResult].map((event, index) => row(index + 1, 'run', event)));
  assert.deepEqual(tools(entries).map(entry => entry.result?.output), ['one', 'two']);
  assert.deepEqual(notices(entries), []);
});
