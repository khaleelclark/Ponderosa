import '../../../tests/shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import test from 'node:test';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

test('Assistant composer saves separate work while Josh stays busy', {timeout: 120_000}, async t => {
  const {AgentStore} = await import("../../../packages/agents/dist/index.js");
  let store;
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const f = await fixture({
    webDist: fileURLToPath(new URL('../dist', import.meta.url)),
    storeFactory: directory => (store = new AgentStore(directory)),
    schedulerMaxConcurrentRuns: 3, providerRunPlan: () => ({hold: true, output: false}),
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    await f.dispose();
  });
  const assistant = f.ok(await f.api('POST', '/api/branches/assistant', {initialize: true})).app;
  const path = `/api/branches/engine/agents/${assistant.agentId}/messages`;
  const send = (body) => f.api('POST', path, {idempotencyKey: randomUUID(), ...body});
  const list = async () => f.ok(await f.api('GET', '/api/branches/assistant/tasks', undefined, {'x-ponderosa-assistant': assistant.agentId})).tasks;
  const joeTurn = await send({text: 'Keep the existing synthetic turn active'});
  const originalReceipt = f.ok(joeTurn);
  const started = await until(() => f.turns.find(turn => turn.agentId === assistant.agentId), 'original Assistant turn');
  const busySince = Date.now();
  const original = f.sessions.get(assistant.agentId);
  const tool = (name, body) => f.tool(original, name, body).then(f.ok);
  const {task: watched} = await tool('ponderosa_assistant_task', {operation:'create', assignment:{
    communicationEventId:originalReceipt.communicationEventId, outcome:'Track synthetic Branch', acceptanceCriteria:['Report the finished execution'],
  }});
  const branch = await tool('ponderosa_branches', {operation:'create', name:'Composer watch fixture', idempotencyKey:'create-fixture'});
  const saved = await tool('ponderosa_branches', {operation:'save', branchId:branch.branchId, versionId:'',
    idempotencyKey:'save-fixture', definition:{schema:'ponderosa.branch.v1', name:'Composer watch fixture', entry:'review',
      trigger:{kind:'manual'}, steps:[{id:'review', kind:'human_gate', prompt:'Approve the isolated sample', editable:false}],
      edges:[], controls:[], policy:{maxConcurrentExecutions:1, failure:{action:'stop'}}},
    bindings:{agents:{}, directories:{}}});
  const {executionId} = await tool('ponderosa_branches', {operation:'start', branchId:branch.branchId, versionId:saved.versionId,
    bindingRevisionId:saved.bindingRevisionId, input:'review the sample', idempotencyKey:'run-fixture', taskId:watched.id});
  const gate = await until(async () => f.ok(await f.api('GET', '/api/branch-executions/' + executionId)).gates
    .find(row => row.state === 'waiting'), 'isolated Branch gate');
  const origin = await f.listen();
  browser = await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const page = await browser.newPage({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, serviceWorkers: 'block'});
  page.setDefaultTimeout(10_000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + '/assistant');
  const edit = page.getByLabel('Message', {exact:true});
  await edit.waitFor();
  const startTask = page.getByRole('button', {name:'Start Task', exact:true});
  const submit = async (text) => {
    await edit.fill(text);
    const receipt = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST' &&
      response.request().postDataJSON()?.assistantTask === true);
    const start = Date.now();
    await startTask.tap();
    const response = await receipt;
    const body = await response.json();
    assert.equal(response.status(), 202, JSON.stringify(body));
    const saveMs = Date.now() - start;
    assert(saveMs <= 2000, `Task save and receipt took ${saveMs}ms`);
    await page.getByText(/Message saved\. Task registered/).waitFor();
    return {body, request: response.request().postDataJSON(), saveMs, start};
  };
  const lease = async (sent, eligibility = sent.start) => {
    const task = await until(async () => (await list()).find(row => row.id === sent.body.assistantTask.id && row.workerAgentId), 'owned worker', 5000);
    const turn = await until(() => f.turns.find(row => row.agentId === task.workerAgentId), 'worker started', 5000);
    const leaseMs = Date.now() - eligibility;
    assert(leaseMs <= 5000, `Eligible worker took ${leaseMs}ms to start`);
    assert.equal(turn.agentId, task.workerAgentId);
    assert.notEqual(turn.agentId, assistant.agentId);
    console.log(JSON.stringify({saveMs:sent.saveMs, workerStartMs:leaseMs}));
    return turn;
  };

  const file = Buffer.from('Synthetic exact attachment contents.');
  await page.locator('input[type=file][aria-label="Choose Files"]').setInputFiles({name:'fixture.txt', mimeType:'text/plain', buffer:file});
  const first = await submit('Independently review the attached fixture α.');
  const firstTurn = await lease(first);
  assert.match(firstTurn.input.prompt, /Independently review the attached fixture α/);
  assert.match(firstTurn.input.prompt, /fixture\.txt|text\/plain/);
  const typed = firstTurn.input.inputFiles?.find(item => item.kind === 'attachment');
  assert.equal(typed?.original.sha256, createHash('sha256').update(file).digest('hex'));
  assert.equal(typed.source.id, first.body.communicationEventId);
  const rootDetail = await f.detail(assistant.agentId, '/api/branches/engine');
  const source = rootDetail.messages.find(message => message.communicationEventId === first.body.communicationEventId);
  assert.equal(source.attachments[0].name, 'fixture.txt');
  const retry = f.ok(await f.api('POST', path, first.request));
  assert.equal(retry.assistantTask.id, first.body.assistantTask.id);
  assert.equal(retry.communicationEventId, first.body.communicationEventId);
  assert.equal((await f.api('POST', path, {...first.request,text:'Changed retry'})).status, 409);

  assert.equal((await f.api('POST', path.replace(assistant.agentId, firstTurn.agentId),
    {text:'Accidental non-Assistant delegation', idempotencyKey:randomUUID(), assistantTask:true})).status, 400);
  assert.equal((await send({text:'Explicit queue belongs to its original lane', assistantTask:true, activeRunDelivery:'queue'})).status, 400);

  const second = await submit('Independently verify a different synthetic sample β.');
  const secondTurn = await lease(second);
  assert.notEqual(secondTurn.agentId, firstTurn.agentId);
  const longText = 'Wait for the next available worker slot γ. ' + 'Synthetic long body. '.repeat(510) + 'Exact trailing text.';
  const third = await submit(longText);
  assert.equal(third.body.assistantTask.wait, 'capacity');
  assert.equal((await list()).find(row => row.id === third.body.assistantTask.id).waitingOn, 'A worker slot');
  assert.equal(f.turns.filter(turn => turn.agentId === assistant.agentId).length, 1);
  assert.equal(f.steers.length, 0, 'Separate task intake never steers Josh');

  const openedAt = Date.now();
  const worker = f.sessions.get(firstTurn.agentId);
  const result = await worker.tool('ponderosa_update_request', {text: 'Verified synthetic attachment.'});
  assert.equal(result.success, true, result.text);
  worker.finish();
  const thirdTurn = await lease(third, openedAt);
  const fullDocument = thirdTurn.input.inputFiles?.find(item => item.kind === 'artifact');
  assert.equal(fullDocument?.original.sha256, createHash('sha256').update(longText).digest('hex'));
  assert.equal(fullDocument.source.id, third.body.communicationEventId);

  await edit.fill('Keep this correction in the current conversation.');
  const steer = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST' &&
    response.request().postDataJSON()?.text === 'Keep this correction in the current conversation.');
  await page.getByRole('button', {name:'Send Message', exact:true}).tap();
  const reply = await steer;
  assert.equal(reply.request().postDataJSON().assistantTask, undefined);
  const followUp = await reply.json();
  assert.equal(followUp.queued, true);
  const directActivation = store.sqlite.prepare('SELECT agent_id agentId FROM agent_activations WHERE id=?').get(followUp.deliveryId);
  assert.equal(directActivation.agentId, assistant.agentId, 'The correction stays with Josh');
  assert.equal((await list()).length, 4);
  assert.equal(f.turns.find(turn => turn.agentId === assistant.agentId).turnId, started.turnId);

  const decision = await tool('ponderosa_decision', {
    mode:'text', question:'What is the exact isolated answer?', blocking:true, idempotencyKey:'exact-decision',
  });
  const question = page.locator(`details[id="decision:${decision.id}"]`);
  await question.getByRole('button', {name:'Answer', exact:true}).tap();
  await question.getByRole('textbox', {name:'Your Answer', exact:true}).fill('The exact synthetic Decision answer.');
  const answerReply = page.waitForResponse(response => response.url().endsWith('/decisions/' + decision.id + '/respond') &&
    response.request().method() === 'POST');
  await question.getByRole('button', {name:'Send Response', exact:true}).tap();
  assert.equal((await answerReply).status(), 200);
  const answerDelivery = await until(() => f.steers.find(item => item.agentId === assistant.agentId &&
    item.input.prompt.includes('The exact synthetic Decision answer.')), 'Decision answer delivered to the original Assistant');
  const decisionReply = await original.tool('ponderosa_message', {text:'Saved the exact Decision response.',
    steeringInjectionId:answerDelivery.input.clientMessageId});
  assert.equal(decisionReply.success, true, decisionReply.text);
  assert.equal((await list()).length, 4, 'A Decision answer creates no standalone task');
  f.ok(await f.api('POST', '/api/branch-gates/' + gate.id + '/resolve',
    {commandKey:'approve-fixture', expectedRevision:gate.revision, decision:'approve'}));
  await until(async () => f.ok(await f.api('GET', '/api/branch-executions/' + executionId)).execution.state === 'completed',
    'watched Branch completed while the Assistant remains active');

  await page.reload();
  await page.getByText('Independently review the attached fixture α.', {exact:true}).waitFor();
  assert.equal((await list()).length, 4);
  const remaining = 60_000 - (Date.now() - busySince);
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
  assert.equal((await f.detail(assistant.agentId, '/api/branches/engine')).runs[0].status, 'running');
  const noticeText = 'Verified the exact isolated Branch completion.';
  f.plans.set(assistant.agentId, [{run: async session => {
    const call = (body) => f.tool(session, 'ponderosa_assistant_task', body).then(f.ok);
    const {task} = await call({operation:'get', taskId:watched.id});
    const evidence = task.evidence.find(item => item.referenceId === executionId && item.state === 'completed');
    assert(evidence);
    const notify = {operation:'notify', taskId:watched.id, evidenceId:evidence.id, text:noticeText};
    assert.equal((await call(notify)).replayed, false);
    assert.equal((await call(notify)).replayed, true);
  }}]);
  original.events.push({type:'context_usage', providerSessionId:original.engineAgentId,
    providerSessionGeneration:original.engineAgentId, usedTokens:1800, windowTokens:200000, requestOutputIncluded:true});
  await until(() => store.readEvents(assistant.agentId).some(({event}) => event.type === 'context_usage' && event.usedTokens === 1800),
    'fresh provider context measurement before settling the held turn');
  const rootSettledAt = Date.now();
  original.finish();
  await until(() => f.turns.find(turn => turn.agentId === assistant.agentId && turn.turnId !== started.turnId &&
    turn.input.prompt.includes(watched.id)), 'watched Branch wake while foreground workers continue', 5000).catch(error => {
    console.error({
      rootTurns: f.turns.filter(turn => turn.agentId === assistant.agentId).map(turn=>({id:turn.turnId, includesWatch:turn.input.prompt.includes(watched.id)})),
      activations: store.sqlite.prepare('SELECT kind,state,priority,last_delivery_error FROM agent_activations WHERE agent_id=?').all(assistant.agentId),
      runs: store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE agent_id=?').all(assistant.agentId),
      errors: store.readEvents(assistant.agentId).filter(row => row.event.type === "error").map(row => row.event.message),
    });
    throw error;
  });
  console.log(JSON.stringify({watchStartMs: Date.now() - rootSettledAt, heldAssistantMs: rootSettledAt - busySince}));
  await page.getByText(noticeText, {exact:true}).waitFor();
  assert.equal(await page.getByText(noticeText, {exact:true}).count(), 1);

});

test('An unavailable selected provider does not block later independent work', {timeout: 40_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  let claudeInstalled = false, rootId;
  const f = await fixture({diagnosticProvider:true,
    providerInstalled:id => id !== 'claude' || claudeInstalled,
    providerRunPlan:({agentId}) => ({run:async session => {
      if (agentId === rootId) return;
      const result = await session.tool('ponderosa_update_request', {text:'Synthetic worker result.'});
      assert.equal(result.success, true, result.text);
    }}),
  });
  t.after(() => f.dispose());
  const assistant = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true})).app;
  rootId = assistant.agentId;
  const path = `/api/branches/engine/agents/${assistant.agentId}/messages`;
  const input = {text:'Keep the explicitly selected provider.', idempotencyKey:'provider-selection-original', assistantTask:true, engine:'claude'};
  const waiting = f.ok(await f.api('POST', path, input));
  assert.equal(waiting.assistantTask.wait, 'provider');
  const ready = f.ok(await f.api('POST', path, {...input,text:'Other provider can proceed.', idempotencyKey:'provider-selection-next', engine:'codex'}));
  assert.notEqual(ready.assistantTask.id, waiting.assistantTask.id);
  const independent = await until(() => f.turns.find(turn => turn.input.prompt.includes('Other provider can proceed.')), 'eligible provider runs');
  assert.notEqual(independent.agentId, assistant.agentId);
  assert(!f.turns.some(turn => turn.agentId !== rootId && turn.input.prompt.includes(input.text)));
  await f.settled(independent.agentId, [], '/api/branches/engine');

  claudeInstalled = true;
  await f.reopen();
  const replay = f.ok(await f.api('POST', path, input));
  assert.equal(replay.assistantTask.id, waiting.assistantTask.id);
  assert.equal(replay.communicationEventId, waiting.communicationEventId);
  const resumed = await until(() => f.turns.find(turn => turn.agentId !== rootId && turn.input.prompt.includes(input.text)), 'restored task starts once');
  const {agent, runs} = await f.settled(resumed.agentId, [], '/api/branches/engine');
  assert.equal(agent.activeEngine, 'claude');
  assert.equal(runs[0].engine, 'claude');
  assert.equal(f.turns.filter(turn => turn.agentId !== rootId && turn.input.prompt.includes(input.text)).length, 1);
});
