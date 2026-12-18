// Built app and disposable Engine. Run with Node 24 and a local Chrome installation.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {AgentStore} from '../../packages/agents/dist/index.js';
import {fixture, until} from '../shared/fixture.mjs';

const {chromium} = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const checkActivity = process.env.PONDEROSA_EXPECT_ASSISTANT_ACTIVITY === '1';
const drillCapacityWait = process.env.PONDEROSA_ASSISTANT_CAPACITY_DRILL === '1';
const webDist = process.env.PONDEROSA_ASSISTANT_WEB ?? fileURLToPath(new URL('../../apps/web/dist', import.meta.url));
const projects = ['Rent calculator', 'Desk comparison', 'Music shortlist'];
const questions = [
  {question: 'What is two plus two?', answer: 'Four'},
  {question: 'What is the capital of France?', answer: 'Paris'},
  {question: 'Check the current task list. How many projects are active?', answer: 'Three active projects', useTool: true},
];
const active = new Set();
const replies = new Map();
const releaseWorkers = Promise.withResolvers();
let assistantId, store;
const f = await fixture({
  webDist,
  supportsVoiceReplyStream: true,
  schedulerMaxConcurrentRuns: 4,
  storeFactory: dir => (store = new AgentStore(dir)),
  providerRunPlan({agentId, input}) {
    if (agentId !== assistantId) {
      const project = projects.find(name => input.prompt.includes(name));
      if (!project) return {run: async () => {}};
      return {run: async session => {
        active.add(project);
        try {
          await releaseWorkers.promise;
          const result = await session.tool('ponderosa_update_request', {text: `Verified ${project}`});
          assert(result.success, result.text);
        } finally {
          active.delete(project);
        }
      }};
    }
    const sample = questions.find(row => replies.has(row.question) && !replies.get(row.question).providerStartedAt && input.prompt.includes(row.question));
    if (!sample) return {run: async () => {}};
    return {run: async (session, _input, {turnId}) => {
      const probe = replies.get(sample.question);
      assert(probe, 'browser probe must be armed before scheduling foreground work');
      assert.deepEqual([...active].sort(), [...projects].sort());
      probe.providerStartedAt = Date.now();
      if (sample.useTool) {
        const id = randomUUID(), name = 'ponderosa_assistant_task', args = {operation: 'list'};
        session.events.push({type: 'tool_call', id, name, input: args});
        const result = await session.tool(name, args, id);
        assert(result.success, result.text);
        const {tasks} = JSON.parse(result.text);
        for (const project of projects) assert(tasks.some(task => task.outcome === project), project);
        session.events.push({type: 'tool_result', id, output: result.text, isError: false});
        probe.toolAt = Date.now();
      }
      const id = randomUUID(), name = 'ponderosa_reply_stream';
      session.events.push({type: 'tool_call', id, name, input: {}});
      const stream = await session.tool(name, {}, id);
      assert(stream.success, stream.text);
      const {streamId} = JSON.parse(stream.text);
      session.events.push({type: 'tool_result', id, output: stream.text, isError: false, voiceReplyStreamId: streamId});
      await probe.releaseText.promise;
      session.events.push({type: 'response_text', providerTurnId: turnId, itemId: 'answer', kind: 'start', phase: 'final_answer', text: ''});
      session.events.push({type: 'response_text', providerTurnId: turnId, itemId: 'answer', kind: 'delta', phase: 'final_answer', text: sample.answer});
      await probe.releaseFinal.promise;
      session.events.push({type: 'response_text', providerTurnId: turnId, itemId: 'answer', kind: 'complete', phase: 'final_answer', text: sample.answer + '. Verified.'});
      // The runtime needs a measured, trusted tail before retaining a session
      // that ran tools. Supply the normal provider observation in this fixture.
      session.events.push({
        type: 'context_usage', providerSessionId: session.engineAgentId, providerSessionGeneration: session.engineAgentId,
        usedTokens: 1000, windowTokens: 200000, requestOutputIncluded: true,
      });
    }};
  },
});

let browser;
const dispatchFailures = [];
const inject = f.app.inject.bind(f.app);
f.app.inject = async request => {
  const response = await inject(request);
  if (request.payload?.v3SchedulerRunId && response.statusCode >= 400) {
    dispatchFailures.push({runId: request.payload.v3SchedulerRunId, status: response.statusCode, error: response.body});
  }
  return response;
};
try {
  const {app} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize: true}));
  assistantId = app.agentId;
  const post = '/api/branches/engine/agents/' + assistantId + '/messages';
  f.ok(await f.api('PUT', '/api/branches/output-apps/' + assistantId + '/schedule', {
    expectedVersionId: app.versionId, expectedSettingsRevision: app.settingsRevision, automatic: false, everyMs: 600000,
  }));
  f.ok(await f.api('PATCH', '/api/workspace/preferences', {maxConcurrentAgentRuns: 4}));
  // Establish the running load through native Assistant admission before measuring ordinary Send.
  for (const project of projects) {
    const receipt = f.ok(await f.api('POST', post, {text: project, idempotencyKey: randomUUID(), assistantTask: true}));
    assert(receipt.assistantTask?.id);
  }
  await until(() => active.size === 3, 'all three loaded projects', 20000);

  const origin = await f.listen();
  browser = await chromium.launch({headless: true, executablePath: process.env.PONDEROSA_CHROME_PATH ?? '/usr/bin/google-chrome', args: ['--no-sandbox']});
  const context = await browser.newContext({serviceWorkers: 'block'});
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(origin + '/assistant');
  const editor = page.getByRole('textbox', {name: 'Message', exact: true});
  const send = page.getByRole('button', {name: 'Send Message', exact: true});
  const load = await f.api('GET', '/api/diagnostics/ready');
  console.log(JSON.stringify({scenario: 'three active projects', readiness: load.body.deploymentDrain, runtimes: load.body.runtimes}));
  for (const sample of questions) {
    const waitAtCapacity = drillCapacityWait && sample === questions[0];
    if (waitAtCapacity) f.ok(await f.api('PATCH', '/api/workspace/preferences', {maxConcurrentAgentRuns: 3}));
    const probe = {releaseText: Promise.withResolvers(), releaseFinal: Promise.withResolvers()};
    replies.set(sample.question, probe);
    await editor.fill(sample.question);
    assert.equal(await send.count(), 1);
    await page.evaluate(question => {
      window.__assistantTiming = {};
      const timing = window.__assistantTiming;
      const observer = new MutationObserver(() => {
        if (!timing.clickAt) return;
        const chat = document.querySelector('[data-assistant-layout]');
        const rows = chat?.querySelectorAll('.chat-message-frame') ?? [];
        if (!timing.feedbackAt && [...rows].some(row => row.textContent?.includes(question))) timing.feedbackAt = Date.now();
        if (!timing.activityAt) {
          const indicator = chat?.querySelector('[data-assistant-reply-activity]');
          if (indicator?.textContent?.trim()) {
            timing.activityAt = Date.now();
            timing.activity = indicator.textContent.trim();
          }
        }
      });
      observer.observe(document.body, {subtree: true, childList: true, attributes: true, characterData: true});
      timing.disconnect = () => observer.disconnect();
      document.addEventListener('click', () => { timing.clickAt = Date.now(); }, {once: true, capture: true});
    }, sample.question);
    const accepted = page.waitForResponse(response => new URL(response.url()).pathname === post && response.request().method() === 'POST');
    await send.click();
    const response = await accepted;
    const acceptedAt = Date.now();
    assert(response.ok(), `Send returned ${response.status()}`);
    const body = await response.json();
    const messageId = body.communicationEventId ?? body.message?.communicationEventId;
    assert(messageId, 'normal Send must return a durable message receipt');
    assert.equal(body.assistantTask, undefined, 'ordinary question must not register another project');
    if (waitAtCapacity) {
      const receipts = await until(async () => {
        const detail = await f.detail(assistantId, '/api/branches/engine');
        const rows = detail.messages.find(message => message.communicationEventId === messageId)?.deliveryReceipts;
        return rows?.some(receipt => !receipt.executionId && receipt.queueWaitReason === 'scheduler_capacity') && rows;
      }, 'the accepted message is waiting for the fourth slot', 5000);
      await page.locator('[data-assistant-reply-activity]').getByRole('button', {name: 'Reply queued', exact: true}).waitFor();
      assert.equal(probe.providerStartedAt, undefined);
      console.log(JSON.stringify({scenario: 'mounted capacity wait', messageId, receipts}));
      f.ok(await f.api('PATCH', '/api/workspace/preferences', {maxConcurrentAgentRuns: 4}));
    }
    try {
      await until(() => probe.providerStartedAt, 'foreground provider starts during load');
    } catch (error) {
      const detail = await f.detail(assistantId, '/api/branches/engine');
      console.error(JSON.stringify({
        question: sample.question,
        initialResponse: body,
        dispatchFailures,
        runs: detail.runs.map(run => ({id: run.id, status: run.status, error: run.error})),
        errors: detail.activity.filter(item => item.event.type === 'error').map(item => item.event.message),
        waits: detail.messages.find(message => message.communicationEventId === messageId)?.deliveryReceipts,
        scheduler: store.sqlite.prepare(
          'SELECT r.id, r.status, r.context_disposition, r.provider_failure_json, p.execution_id FROM scheduler_runs r LEFT JOIN provider_inputs p ON p.scheduler_run_id=r.id WHERE r.agent_id=?',
        ).all(assistantId),
        providerTurns: f.turns.filter(turn => turn.agentId === assistantId).map(turn =>
          questions.filter(row => turn.input.prompt.includes(row.question)).map(row => row.question)),
      }));
      throw error;
    }
    if (sample.useTool) await until(() => probe.toolAt, 'tool-backed foreground activity');
    if (checkActivity) await page.waitForFunction(() => window.__assistantTiming.activityAt, undefined, {timeout: 2000});
    assert(await page.evaluate(() => window.__assistantTiming.clickAt && window.__assistantTiming.feedbackAt),
      'mounted product shows one immediate outgoing message');
    probe.releaseText.resolve();
    await page.getByText(sample.answer, {exact: true}).waitFor();
    if (checkActivity || waitAtCapacity) await page.locator('[data-assistant-reply-activity]').waitFor({state: 'hidden'});
    const firstTextAt = Date.now();
    probe.releaseFinal.resolve();
    const finalText = sample.answer + '. Verified.';
    await page.getByText(finalText, {exact: true}).waitFor();
    const finalAt = Date.now();
    assert.equal(await page.getByText(finalText, {exact: true}).count(), 1);
    const detail = await f.settled(assistantId, [], '/api/branches/engine');
    const reply = detail.messages.find(message => message.role === 'assistant' && message.text === finalText);
    assert(reply?.executionId, 'final reply must have one canonical execution identity');
    const run = store.sqlite.prepare(
      'SELECT r.created_at, r.started_at FROM scheduler_runs r JOIN provider_inputs p ON p.scheduler_run_id=r.id WHERE p.execution_id=?',
    ).get(reply.executionId);
    assert(run?.created_at, 'correlate the published reply with its exact scheduler lease');
    const receipt = detail.messages.find(message => message.communicationEventId === messageId);
    assert(receipt, 'receipt must resolve to the canonical input');
    const {clickAt, feedbackAt, activityAt, activity} = await page.evaluate(() => {
      window.__assistantTiming.disconnect();
      const {clickAt, feedbackAt, activityAt, activity} = window.__assistantTiming;
      return {clickAt, feedbackAt, activityAt, activity};
    });
    console.log(JSON.stringify({
      question: sample.question, messageId, runId: reply.executionId,
      feedbackMs: feedbackAt - clickAt, acknowledgedMs: acceptedAt - clickAt,
      firstActivityMs: activityAt ? activityAt - clickAt : null, firstTextMs: firstTextAt - clickAt,
      finalMs: finalAt - clickAt, durableAcceptance: receipt.createdAt,
      scheduledAt: run?.created_at, runStartedAt: run?.started_at,
      providerStartMs: probe.providerStartedAt - clickAt, toolMs: probe.toolAt ? probe.toolAt - clickAt : null,
      activity: activity ?? null, waits: receipt.deliveryReceipts,
    }));
  }
  assert.equal(active.size, 3, 'foreground messages must keep background project work running');
  assert.equal(f.steers.length, 0, 'ordinary questions must never steer the background workers');
} finally {
  for (const probe of replies.values()) {
    probe.releaseText.resolve();
    probe.releaseFinal.resolve();
  }
  releaseWorkers.resolve();
  try { await browser?.close(); } finally { await f.dispose(); }
}
