import '../../../tests/shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import test from 'node:test';
import { MESSAGE_ARTIFACT_MIN_CODE_POINTS } from '@ponderosa/core';

const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');

const oracleInput = prompt => JSON.parse(prompt.split("\n").at(-1));
const assignment = JSON.stringify({kind:"assignment"});
const flightCorrection = 'For “Look into flights”, depart on Friday.';

for (const classifier of [true, false])
test(`A3/A4 ordinary Send applies a clear named correction through native authority (${classifier ? 'with' : 'without'} intake classifier)`, {timeout:30_000}, async t => {
  const {AgentStore} = await import('../../../packages/agents/dist/index.js');
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  let store;
  const f = await fixture({
    webDist:fileURLToPath(new URL('../dist', import.meta.url)),
    storeFactory:directory => (store = new AgentStore(directory)),
    providerRunPlan:() => ({hold:true}),
    ...(classifier ? {assistantIntakeOracle:async ({prompt}) => {
      const {tasks} = oracleInput(prompt);
      const rent = tasks.find(task=>task.outcome==='Rent calculator');
      return JSON.stringify({kind:'follow_up',taskId:rent.id,revision:rent.revision,sourceId:rent.sourceId});
    }} : {}),
  });
  let browser;
  t.after(async () => {await browser?.close(); await f.dispose();});
  const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
  f.ok(await f.api('PUT','/api/branches/output-apps/'+app.agentId+'/schedule',{
    expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,everyMs:600_000,
  }));
  const path = '/api/branches/assistant/tasks';
  const headers = {'x-ponderosa-assistant':app.agentId};
  const messagePath = '/api/branches/engine/agents/'+app.agentId+'/messages';
  f.ok(await f.api('POST',messagePath,{text:'Keep the original turn open.',idempotencyKey:randomUUID()}));
  await until(()=>f.turns.some(turn=>turn.agentId===app.agentId),'foreground started');
  const rent = f.ok(await f.api('POST',path,{text:'Rent calculator',idempotencyKey:'rent-assignment'},headers)).task;
  const desk = f.ok(await f.api('POST',path,{text:'Desk plan',idempotencyKey:'desk-assignment'},headers)).task;
  const list = async () => f.ok(await f.api('GET',path,undefined,headers)).tasks;
  await until(()=>f.turns.length>=3,'both workers started');
  const origin = await f.listen();
  browser = await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const mobile = process.env.TEST_WIDTH === '390';
  const context = await browser.newContext({viewport:{width:mobile ? 390 : 1280,height:900},hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.route('**/*', route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
  await page.goto(origin+'/assistant');
  const send = async (text, waitForClassification = classifier) => {
    await page.getByLabel('Message',{exact:true}).fill(text);
    const receipt = page.waitForResponse(response=>response.url().endsWith(messagePath) && response.request().method()==='POST');
    await page.getByRole('button',{name:'Send Message',exact:true}).click();
    const response = await receipt;
    assert.equal(response.status(),202);
    const {communicationEventId} = await response.json();
    const read = store.sqlite.prepare(`SELECT json_extract(a.payload_json,'$.assistantCorrectionNeedsTarget') clarification
      FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
      JOIN runtime_communications r ON r.id=s.source_id
      WHERE json_extract(r.payload_json,'$.communication.eventId')=? AND a.kind='human_message'`);
    const [row] = await until(()=>{
      const rows = read.all(communicationEventId);
      return rows.length && (!waitForClassification || rows[0].clarification !== null) && rows;
    },'one durable ordinary Send');
    assert.equal(read.all(communicationEventId).length,1);
    return {communicationEventId,clarification:row.clarification};
  };
  const text = 'Rent calculator should use 716';
  const sent = await send(text);
  assert.equal(sent.clarification,classifier ? 0 : null);
  const row = page.locator('.chat-message-frame').filter({hasText:text});
  await row.waitFor();
  assert.equal(await row.getByRole('button',{name:'Use as task correction',exact:true}).count(),0);
  const original = f.sessions.get(app.agentId);
  f.ok(await f.tool(original,'ponderosa_message',{text:'Original question answered.'}));
  original.finish();
  const foreground = await until(()=>f.turns.find(turn=>turn.agentId===app.agentId && turn.input.prompt.includes(text)),
    'the original saved correction reaches the foreground');
  const live = f.sessions.get(app.agentId);
  const sourceIds = JSON.parse(foreground.input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
  assert.ok(sourceIds.includes(sent.communicationEventId));
  const call = input => live.tool('ponderosa_assistant_task',input);
  const {task: observed} = f.ok(await f.tool(live,'ponderosa_assistant_task',{operation:'get',taskId:rent.id}));
  assert.equal(observed.outcome,'Rent calculator');
  const exact = {operation:'correct',taskId:observed.id,revision:observed.revision,sourceEventId:sent.communicationEventId};
  const stale = await call({...exact, revision:exact.revision+1});
  assert.equal(stale.success,false);
  assert.match(stale.text,/exact revision/);
  assert.equal((await call({...exact,sourceEventId:randomUUID()})).success,false);
  assert.equal((await call({...exact,taskId:desk.id,revision:desk.revision})).success,false);
  assert.equal((await list()).find(task=>task.id===rent.id).revision,observed.revision);
  const saved = f.ok(await f.tool(live,'ponderosa_assistant_task',exact));
  assert.equal(saved.replayed,false);
  assert.equal(saved.correction.sourceId,sent.communicationEventId);
  assert.equal(saved.correction.previousRevision,observed.revision);
  assert.equal(saved.correction.revision,observed.revision+1);
  const replay = f.ok(await f.tool(live,'ponderosa_assistant_task',exact));
  assert.equal(replay.replayed,true);
  assert.equal(replay.correction.requestId,saved.correction.requestId);
  assert.equal((await call({...exact,revision:saved.correction.revision})).success,false);
  const updated = await list();
  assert.equal(updated.find(task=>task.id===rent.id).corrections.length,1);
  assert.equal(updated.find(task=>task.id===desk.id).revision,desk.revision);
  const handoff = store.sqlite.prepare('SELECT payload_json FROM coordination_requests WHERE id=?')
    .all(saved.correction.requestId);
  assert.equal(handoff.length,1);
  const payload = JSON.parse(handoff[0].payload_json);
  assert.equal(payload.assistantTaskId,rent.id);
  assert.equal(payload.assistantTaskRevision,observed.revision+1);
  assert.equal(payload.assistantCorrectionSource,sent.communicationEventId);
  assert.ok(payload.text.endsWith('Correction: '+text));

  const current = rent.revision+1;
  const replyAndFinish = async (session, text) => {
    const reply = f.ok(await f.tool(session,'ponderosa_message',{text}));
    session.finish();
    return reply;
  };
  const turnFor = async (sent, text) => {
    await until(()=>f.turns.some(turn=>turn.agentId===app.agentId &&
      turn.input.prompt.includes(sent.communicationEventId) && turn.input.prompt.includes(text)), 'saved current input');
    return f.sessions.get(app.agentId);
  };
  const beginClarification = async (session, instruction, typed = true) => {
    const sent = await send(instruction);
    assert.equal(sent.clarification,classifier ? 1 : null);
    await replyAndFinish(session,'I answered the preceding message.');
    const clarificationRun = await turnFor(sent,instruction);
    const correction = {operation:'correct',taskId:rent.id,revision:current,sourceEventId:sent.communicationEventId};
    if (classifier) assert.equal((await clarificationRun.tool('ponderosa_assistant_task',correction)).success,false);
    const text = 'Which task should this change?';
    if (typed) {
      const question = {text, assistantCorrectionSourceEventId:sent.communicationEventId,
        assistantCorrectionChoices:[
          {taskId:desk.id,revision:desk.revision,label:'Desk plan'},
          {taskId:rent.id,revision:current,label:'Rent calculator'},
        ]};
      assert.equal((await clarificationRun.tool('ponderosa_message',{
        ...question, assistantCorrectionSourceEventId:'unrelated-saved-source',
      })).success,false);
      const saved = f.ok(await f.tool(clarificationRun,'ponderosa_message',question));
      const unresolved = await clarificationRun.tool('ponderosa_assistant_task',correction);
      assert.equal(unresolved.success,false,'the typed question keeps the source unresolved until the answer');
      assert.equal((await list()).find(task=>task.id===rent.id).revision,current);
      const retry = f.ok(await f.tool(clarificationRun,'ponderosa_message',question));
      assert.equal(retry.eventId,saved.eventId);
      assert.equal(retry.replayed,true);
      clarificationRun.finish();
    } else {
      await replyAndFinish(clarificationRun,text);
    }
    return correction;
  };
  const staleExchange = await beginClarification(live,'Use 717 for that one.');
  const unrelatedText = 'Tell me the weather.';
  const unrelated = await send(unrelatedText,false);
  const unrelatedRun = await turnFor(unrelated,unrelatedText);
  assert.equal((await unrelatedRun.tool('ponderosa_assistant_task',staleExchange)).success,false);
  await replyAndFinish(unrelatedRun,'The weather reading is not available.');
  const tooLateText = 'The Rent calculator.';
  const tooLate = await send(tooLateText,false);
  const tooLateRun = await turnFor(tooLate,tooLateText);
  assert.equal((await tooLateRun.tool('ponderosa_assistant_task',staleExchange)).success,false);

  const untyped = await beginClarification(tooLateRun,'Use 719 for that one.',false);
  const untypedAnswer = await send(tooLateText,false);
  const untypedAnswerRun = await turnFor(untypedAnswer,tooLateText);
  assert.equal((await untypedAnswerRun.tool('ponderosa_assistant_task',untyped)).success,false);

  const newInstruction = 'Use 718 for that one.';
  const clarified = await beginClarification(untypedAnswerRun,newInstruction);
  const answerText = 'Rent calculator.';
  const answer = await send(answerText,false);
  const answerRun = await turnFor(answer,answerText);
  const correct = args => answerRun.tool('ponderosa_assistant_task',args);
  assert.equal((await correct({...clarified,taskId:desk.id,revision:desk.revision})).success,false);
  assert.equal((await correct({...clarified,revision:current-1})).success,false);
  assert.equal((await correct({...clarified,sourceEventId:answer.communicationEventId})).success,false);
  const receipt = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',clarified));
  assert.equal(receipt.correction.sourceId,clarified.sourceEventId);
  assert.equal(receipt.correction.resolution.answerId,answer.communicationEventId);
  const typedQuestion = store.sqlite.prepare(`SELECT json_extract(payload_json,'$.assistantCorrectionSourceEventId') source
    FROM runtime_communications WHERE id=?`).get(receipt.correction.resolution.questionId);
  assert.equal(typedQuestion.source,clarified.sourceEventId);
  assert.equal(receipt.correction.revision,current+1);
  const retried = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',clarified));
  assert.equal(retried.replayed,true);
  assert.deepEqual(retried.correction.resolution,receipt.correction.resolution);
  const request = store.sqlite.prepare('SELECT payload_json FROM coordination_requests WHERE id=?')
    .get(receipt.correction.requestId);
  assert.ok(JSON.parse(request.payload_json).text.endsWith('Correction: '+newInstruction));

  const labelOnly = await send(answerText,false);
  await replyAndFinish(answerRun,'The revised request is saved.');
  const labelRun = await turnFor(labelOnly,answerText);
  const labelCorrection = {...clarified,revision:current+1,sourceEventId:labelOnly.communicationEventId};
  assert.equal((await labelRun.tool('ponderosa_assistant_task',labelCorrection)).success,false);
  f.ok(await f.tool(labelRun,'ponderosa_message', {
    text:'Which task should this change?', assistantCorrectionSourceEventId:labelOnly.communicationEventId,
    assistantCorrectionChoices:[{taskId:rent.id,revision:current+1,label:'Rent calculator'}],
  }));
  labelRun.finish();

  const labelAnswer = await send(tooLateText,false);
  const labelAnswerRun = await turnFor(labelAnswer,tooLateText);
  const refused = await labelAnswerRun.tool('ponderosa_assistant_task',labelCorrection);
  assert.equal(refused.success,false,'a task label alone cannot become a correction through clarification');
  assert.match(refused.text,/clarify the correction/i);
  assert.equal((await list()).find(task=>task.id===rent.id).revision,current+1);
  assert.equal((await list()).find(task=>task.id===desk.id).revision,desk.revision);
  assert.equal(store.sqlite.prepare(`SELECT count(*) count FROM coordination_requests
    WHERE json_extract(payload_json,'$.assistantCorrectionSource')=?`).get(labelOnly.communicationEventId).count,0);

});

test('Assistant composer saves separate work while Josh stays busy', {timeout: 120_000}, async t => {
  const {AgentStore} = await import("../../../packages/agents/dist/index.js");
  let store;
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  const f = await fixture({
    webDist: fileURLToPath(new URL('../dist', import.meta.url)),
    storeFactory: directory => (store = new AgentStore(directory)),
    resourceAdmissionObservation: {sample: async () => ({
      availableBytes: 8 * 1024 ** 3, memoryFullPercent: 0, ioFullPercent: 0, source: 'linux_host',
    })},
    assistantIntakeOracle: async ({prompt, model, effort}) => {
      assert.equal(model, 'fixture');
      assert.equal(effort, 'medium');
      const {message, tasks, activeMessages} = oracleInput(prompt);
      assert(activeMessages.some(source => source.text === 'Keep the existing synthetic turn active'));
      if (message.text === flightCorrection) {
        const target = tasks.find(task => task.outcome === 'Look into flights');
        assert(target);
        return JSON.stringify({kind:"follow_up", taskId:target.id, revision:target.revision, sourceId:target.sourceId});
      }
      if (message.text === 'Thanks, Josh.' || message.text === 'Could you narrow that down?') {
        assert(tasks.length >= 2);
        return JSON.stringify({kind:"conversation"});
      }
      return assignment;
    },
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
  assert.equal(originalReceipt.assistantTask, undefined, 'Idle conversation belongs to Josh');
  const started = await until(() => f.turns.find(turn => turn.agentId === assistant.agentId), 'original Assistant turn');
  const busySince = Date.now();
  const original = f.sessions.get(assistant.agentId);
  const tool = (name, body) => f.tool(original, name, body).then(f.ok);
  const {task: watched} = await tool('ponderosa_assistant_task', {operation:'create', assignment:{
    communicationEventId:originalReceipt.communicationEventId, outcome:'Track synthetic Branch', acceptanceCriteria:['Report the finished execution'],
  }});
  const branch = await tool('ponderosa_branches', {operation:'create', name:'Composer watch fixture', idempotencyKey:'create-fixture'});
  const draft = await tool('ponderosa_branches', {operation:'save', branchId:branch.branchId, versionId:'', draftRevision:branch.draftRevision,
    idempotencyKey:'save-fixture', definition:{schema:'ponderosa.branch.v1', name:'Composer watch fixture', entry:'review',
      trigger:{kind:'manual'}, steps:[{id:'review', kind:'human_gate', prompt:'Approve the isolated sample', editable:false}],
      edges:[], controls:[], policy:{maxConcurrentExecutions:1, failure:{action:'stop'}}},
    bindings:{agents:{}, directories:{}}});
  const saved = await tool('ponderosa_branches', {operation:'publish', branchId:branch.branchId, versionId:'',
    draftRevision:draft.draftRevision, idempotencyKey:'publish-fixture'});
  const {executionId} = await tool('ponderosa_branches', {operation:'test', branchId:branch.branchId, versionId:saved.versionId,
    bindingRevisionId:saved.bindingRevisionId, input:'review the sample', idempotencyKey:'run-fixture', taskId:watched.id});
  const gate = await until(async () => f.ok(await f.api('GET', '/api/branch-executions/' + executionId)).gates
    .find(row => row.state === 'waiting'), 'isolated Branch gate');
  const origin = await f.listen();
  browser = await chromium.launch({executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const page = await browser.newPage({viewport: {width: 1280, height: 900}, serviceWorkers: 'block'});
  page.setDefaultTimeout(10_000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + '/assistant');
  const edit = page.getByLabel('Message', {exact:true});
  await edit.waitFor();
  assert.equal(await page.getByRole('button', {name:'Start Task', exact:true}).count(), 0);
  const sendButton = page.getByRole('button', {name:'Send Message', exact:true});
  const submit = async (text, keyboard = false) => {
    await edit.fill(text);
    const receipt = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST');
    const start = Date.now();
    if (keyboard) await edit.press("Enter");
    else await sendButton.click();
    const response = await receipt;
    const body = await response.json();
    assert.equal(response.status(), 202, JSON.stringify(body));
    assert.equal(response.request().postDataJSON().assistantTask, undefined);
    assert.equal(typeof body.deliveryId, 'string', JSON.stringify(body));
    const saveMs = Date.now() - start;
    assert(saveMs <= 2000, `Task save and receipt took ${saveMs}ms`);
    return {body, request: response.request().postDataJSON(), saveMs, start};
  };
  const lease = async (sent, eligibility = sent.start) => {
    const task = await until(async () => {
      const owned = store.sqlite.prepare("SELECT id FROM assistant_tasks WHERE communication_id=?").get(sent.body.communicationEventId);
      return owned && (await list()).find(row => row.id === owned.id && row.workerAgentId);
    }, 'owned worker', 5000);
    sent.taskId = task.id;
    const turn = await until(() => f.turns.find(row => row.agentId === task.workerAgentId), 'worker started', 5000);
    const run = store.sqlite.prepare("SELECT created_at FROM scheduler_runs WHERE agent_id=? AND status='running'").get(turn.agentId);
    const leaseMs = Date.parse(run.created_at) - eligibility;
    assert(leaseMs <= 5000, `Eligible worker took ${leaseMs}ms to start`);
    assert.equal(turn.agentId, task.workerAgentId);
    assert.notEqual(turn.agentId, assistant.agentId);
    sent.leaseMs = leaseMs;
    return turn;
  };

  const file = Buffer.from('Synthetic exact attachment contents.');
  await page.locator('input[type=file][aria-label="Choose Files"]').setInputFiles({name:'fixture.txt', mimeType:'text/plain', buffer:file});
  const first = await submit('Look into flights');
  const firstTurn = await lease(first);
  assert.match(firstTurn.input.prompt, /Look into flights/);
  assert.match(firstTurn.input.prompt, /fixture\.txt|text\/plain/);
  const typed = firstTurn.input.inputFiles?.find(item => item.kind === 'attachment');
  assert.equal(typed?.original.sha256, createHash('sha256').update(file).digest('hex'));
  assert.equal(typed.source.id, first.body.communicationEventId);
  const rootDetail = await f.detail(assistant.agentId, '/api/branches/engine');
  const source = rootDetail.messages.find(message => message.communicationEventId === first.body.communicationEventId);
  assert.equal(source.attachments[0].name, 'fixture.txt');
  const retry = f.ok(await f.api('POST', path, first.request));
  assert.equal(retry.assistantTask.id, first.taskId);
  assert.equal(retry.communicationEventId, first.body.communicationEventId);
  assert.equal((await f.api('POST', path, {...first.request,text:'Changed retry'})).status, 409);

  assert.equal((await f.api('POST', path.replace(assistant.agentId, firstTurn.agentId),
    {text:'Accidental non-Assistant delegation', idempotencyKey:randomUUID(), assistantTask:true})).status, 400);
  assert.equal((await send({text:'Explicit queue belongs to its original lane', assistantTask:true, activeRunDelivery:'queue'})).status, 400);

  const second = await submit('Review a different synthetic sample β.', true);
  const secondTurn = await lease(second);
  assert.notEqual(secondTurn.agentId, firstTurn.agentId);
  const third = await submit('Review the third synthetic sample after capacity opens γ.');
  assert.equal((await list()).length, 3, 'The saved third message waits for interpretation capacity');
  assert.equal(f.turns.filter(turn => turn.agentId === assistant.agentId).length, 1);
  assert.equal(f.steers.length, 0, 'Separate task intake never steers Josh');
  const {available_at: fallbackAt} = store.sqlite.prepare("SELECT available_at FROM agent_activations WHERE id=?")
    .get(third.body.deliveryId);
  await until(() => Date.now() > Date.parse(fallbackAt), 'ordinary fallback window elapsed with all slots occupied');
  assert.equal((await list()).length, 3);

  const resultFrame = text => page.locator('[data-assistant-layout] .chat-message-frame').filter({hasText:text});
  const milestones = [];
  const finishWorker = async (sent, turn, text) => {
    const worker = f.sessions.get(turn.agentId);
    const completed = await worker.tool('ponderosa_update_request', {text});
    assert.equal(completed.success, true, completed.text);
    worker.finish();
    const workerCompletedMs = Date.now() - sent.start;
    const evidence = await until(async () => {
      const {task} = await tool('ponderosa_assistant_task', {operation:'get', taskId:sent.taskId});
      return task.evidence.find(item => item.state === 'completed' &&
        task.watches.some(watch => watch.id === item.watchId && watch.target.kind === 'request'));
    }, 'exact completed Request evidence');
    const milestone = 'Milestone: ' + text.replace('Verified ', 'Checked ');
    milestones.push(milestone);
    const {task} = await tool('ponderosa_assistant_task', {operation:'get',taskId:sent.taskId});
    await tool('ponderosa_assistant_task', {operation:'update',taskId:task.id,revision:task.revision,patch:{result:milestone}});
    await tool('ponderosa_assistant_task', {operation:'notify', taskId:sent.taskId, evidenceId:evidence.id, text:milestone});
    const message = resultFrame(milestone);
    await message.waitFor().catch(async error => {
      const details = await f.detail(assistant.agentId, '/api/branches/engine');
      console.error({canonical: details.messages.find(row=>row.text.includes(text)),
        rendered: (await page.locator('.chat-message-frame').allTextContents()).map(row=>row.slice(0,200))});
      throw error;
    });
    assert.equal(await message.count(), 1);
    assert.equal(await resultFrame(text).count(), 0, 'Raw worker output stays in its Request trace');
    console.log(JSON.stringify({task:sent.taskId, saveMs:sent.saveMs,
      leaseMs:sent.leaseMs, workerCompletedMs, visibleReplyMs:Date.now()-sent.start}));
  };
  const openedAt = Date.now();
  await finishWorker(first, firstTurn, 'Verified synthetic flights.');
  const thirdTurn = await lease(third, openedAt);
  assert.match(thirdTurn.input.prompt, /Review the third synthetic sample after capacity opens γ/);
  await finishWorker(second, secondTurn, 'Verified the different synthetic sample.');
  await finishWorker(third, thirdTurn, 'Verified the third synthetic sample.');

  for (const text of ['Thanks, Josh.', flightCorrection, 'Could you narrow that down?']) {
    const accepted = await submit(text);
    const state = await until(() => {
      const row = store.sqlite.prepare("SELECT state,available_at FROM agent_activations WHERE id=?").get(accepted.body.deliveryId);
      return row.state === 'consumed' || Date.parse(row.available_at) <= Date.now() ? row.state : undefined;
    }, 'ordinary message resolved to the existing lane');
    assert.equal(state, 'pending');
    assert.equal((await list()).length, 4);
    if (text === flightCorrection) {
      const before = store.sqlite.prepare("SELECT details_json FROM assistant_tasks WHERE id=?").get(first.taskId);
      assert(!JSON.parse(before.details_json).feedbackEventIds.includes(accepted.body.communicationEventId));
    }
  }

  const decision = await tool('ponderosa_decision', {
    mode:'text', question:'What is the exact isolated answer?', blocking:true, idempotencyKey:'exact-decision',
  });
  const question = page.locator(`details[id="decision:${decision.id}"]`);
  await question.getByRole('button', {name:'Answer', exact:true}).click();
  await question.getByRole('textbox', {name:'Your Answer', exact:true}).fill('The exact synthetic Decision answer.');
  const answerReply = page.waitForResponse(response => response.url().endsWith('/decisions/' + decision.id + '/respond') &&
    response.request().method() === 'POST');
  await question.getByRole('button', {name:'Send Response', exact:true}).click();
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
  const savedTasks = await list();
  assert.equal(savedTasks.length, 4);
  for (const sent of [first,second,third]) {
    assert.equal(savedTasks.filter(task => task.id === sent.taskId).length, 1);
  }
  for (const result of milestones) {
    const message = resultFrame(result);
    await message.waitFor();
    assert.equal(await message.count(), 1);
  }
  const remaining = 60_000 - (Date.now() - busySince);
  if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
  assert.equal((await f.detail(assistant.agentId, '/api/branches/engine')).runs[0].status, 'running');
  const noticeText = 'Verified the exact isolated Branch completion.';
  f.plans.set(assistant.agentId, [{run: async session => {
    const call = (body) => f.tool(session, 'ponderosa_assistant_task', body).then(f.ok);
    const {task} = await call({operation:'get', taskId:watched.id});
    const evidence = task.evidence.find(item => item.referenceId === executionId && item.state === 'completed');
    assert(evidence);
    await call({operation:'update',taskId:task.id,revision:task.revision,patch:{result:noticeText}});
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
    turn.input.prompt.includes(watched.id)), 'watched Branch wake after the held Assistant settles', 5000).catch(error => {
    console.error({
      rootTurns: f.turns.filter(turn => turn.agentId === assistant.agentId).map(turn=>({id:turn.turnId, includesWatch:turn.input.prompt.includes(watched.id)})),
      activations: store.sqlite.prepare('SELECT kind,state,priority,last_delivery_error FROM agent_activations WHERE agent_id=?').all(assistant.agentId),
      runs: store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE agent_id=?').all(assistant.agentId),
      errors: store.readEvents(assistant.agentId).filter(row => row.event.type === "error").map(row => row.event.message),
    });
    throw error;
  });
  console.log(JSON.stringify({watchStartMs: Date.now() - rootSettledAt, heldAssistantMs: rootSettledAt - busySince}));
  await resultFrame(noticeText).waitFor();
  assert.equal(await resultFrame(noticeText).count(), 1);

});

test('An unavailable selected provider does not block later independent work', {timeout: 40_000}, async t => {
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  let claudeInstalled = false, rootId;
  const f = await fixture({diagnosticProvider:true,
    providerInstalled:id => id !== 'claude' || claudeInstalled,
    assistantIntakeOracle:async () => assignment,
    providerRunPlan:({agentId}) => agentId === rootId ? {hold:true} : {run:async session => {
      const result = await session.tool('ponderosa_update_request', {text:'Synthetic worker result.'});
      assert.equal(result.success, true, result.text);
    }},
  });
  t.after(() => f.dispose());
  const assistant = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true})).app;
  rootId = assistant.agentId;
  const path = `/api/branches/engine/agents/${assistant.agentId}/messages`;
  f.ok(await f.api('POST', path, {text:'Hold the synthetic Assistant Run', idempotencyKey:'provider-selection-hold'}));
  await until(() => f.turns.find(turn => turn.agentId === rootId), 'held Assistant Run');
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

test('Stale proposals fall back to Josh and saved intake survives a lost acknowledgement and restart', {timeout:30_000}, async t => {
  const {AgentStore} = await import('../../../packages/agents/dist/index.js');
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  let store, started, finish, restartProbeEntered, restartProbeCalls = 0;
  const f = await fixture({
    storeFactory:directory => (store = new AgentStore(directory)),
    providerRunPlan:() => ({hold:true, output:false}),
    assistantIntakeOracle:async ({prompt, signal}) => {
      const {message, tasks} = oracleInput(prompt);
      if (message.text === 'For the flights, prefer Friday.') {
        const [target] = tasks;
        assert(target);
        started = target;
        await new Promise(resolve => { finish = resolve; signal.addEventListener('abort', resolve, {once:true}); });
        return JSON.stringify({kind:'follow_up',taskId:target.id,revision:target.revision,sourceId:target.sourceId});
      }
      if (message.text === 'Compare synthetic hotel rates' && ++restartProbeCalls === 1) {
        restartProbeEntered = true;
        await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
      }
      return assignment;
    },
  });
  t.after(() => f.dispose());
  const {app} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
  const path = '/api/branches/engine/agents/' + app.agentId + '/messages';
  const taskPath = '/api/branches/assistant/tasks';
  const headers = {'x-ponderosa-assistant':app.agentId};
  const send = body => f.api('POST', path, body).then(f.ok);
  const taskRows = () => store.sqlite.prepare("SELECT id,revision,state,communication_id,details_json FROM assistant_tasks").all();
  await send({text:'Hold Josh for the race fixture',idempotencyKey:'intake-race-root'});
  await until(() => f.turns.some(turn => turn.agentId === app.agentId), 'held Josh');
  const original = await send({text:'Look into flights',idempotencyKey:'intake-race-first'});
  const task = await until(() => taskRows().find(row => row.communication_id === original.communicationEventId), 'existing flight task');
  const followupInput = {text:'For the flights, prefer Friday.',idempotencyKey:'intake-race-correction'};
  const followup = await send(followupInput);
  await until(() => finish, 'interpretation captured the old revision');
  assert.equal(started.id, task.id);
  f.ok(await f.api('PATCH', taskPath + '/' + task.id, {action:'pause',revision:task.revision}, headers));
  finish();
  const activation = id => store.sqlite.prepare("SELECT state,available_at,payload_json FROM agent_activations WHERE id=?").get(id);
  await until(() => Date.parse(activation(followup.deliveryId).available_at) <= Date.now(), 'stale interpretation returned to Josh');
  assert.equal(activation(followup.deliveryId).state, 'pending');
  assert.equal(taskRows().length, 1);
  assert.equal(JSON.parse(taskRows()[0].details_json).feedbackEventIds.length,0);
  assert.equal((await send(followupInput)).communicationEventId,followup.communicationEventId);

  const restartInput = {text:'Compare synthetic hotel rates',idempotencyKey:'intake-restart'};
  const receipt = await send(restartInput);
  await until(() => restartProbeEntered, 'saved intake is in interpretation');
  const replay = await send(restartInput);
  assert.equal(replay.deliveryId,receipt.deliveryId);
  assert.equal(replay.communicationEventId,receipt.communicationEventId);
  await f.reopen();
  const reopened = await send(restartInput);
  assert.equal(reopened.communicationEventId,receipt.communicationEventId);
  await until(() => {
    const row = activation(receipt.deliveryId);
    return row.state === 'consumed' || Date.parse(row.available_at) <= Date.now();
  }, 'exact intake resumed or reached its durable Josh fallback');
  const earlier = await send({text:'Look into flights',idempotencyKey:'intake-race-first'});
  assert.equal(earlier.communicationEventId,original.communicationEventId);
  assert.equal(earlier.assistantTask.id,task.id);
  const audit = store.sqlite.prepare("SELECT prompt,prompt_sha256,source_manifest_json FROM assistant_intake_inputs WHERE activation_id=?").get(receipt.deliveryId);
  assert.equal(audit.prompt_sha256,createHash('sha256').update(audit.prompt).digest('hex'));
  assert.equal(JSON.parse(audit.source_manifest_json).messageId,receipt.communicationEventId);
  const originalSource = store.sqlite.prepare(`SELECT count(*) n FROM runtime_communications
    WHERE json_extract(payload_json,'$.communication.eventId')=?`).get(receipt.communicationEventId);
  assert.equal(originalSource.n,1);
  assert(taskRows().filter(row => row.communication_id === receipt.communicationEventId).length <= 1);
  assert.equal(restartProbeCalls,1, "An interrupted model invocation falls back without resending the input");
});

test('Document previews and fenced Runs cannot authorize an independent Send', {timeout:30_000}, async t => {
  const {AgentStore, CoordinationV3Store} = await import('../../../packages/agents/dist/index.js');
  const {fixture, until} = await import('../../../tests/shared/fixture.mjs');
  let store, resolveProbe;
  const probed = [];
  const f = await fixture({
    storeFactory: directory => (store = new AgentStore(directory)),
    providerRunPlan: () => ({hold:true, output:false}),
    assistantIntakeOracle: async ({prompt, signal}) => {
      probed.push(oracleInput(prompt).message.id);
      await new Promise(resolve => {
        resolveProbe = resolve;
        signal.addEventListener('abort',resolve,{once:true});
      });
      return assignment;
    },
  });
  t.after(() => f.dispose());
  const {app} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
  const url = '/api/branches/engine/agents/' + app.agentId + '/messages';
  const send = text => f.api('POST',url,{text,idempotencyKey:randomUUID()}).then(f.ok);
  const activation = id => store.sqlite.prepare("SELECT state,payload_json FROM agent_activations WHERE id=?").get(id);
  await send('Keep the original fixture running.');
  await until(() => f.sessions.get(app.agentId),'original Josh Run');
  const longText = 'Review this separate sample. ' + 'Synthetic document body. '.repeat(Math.ceil(MESSAGE_ARTIFACT_MIN_CODE_POINTS / 'Synthetic document body. '.length)) +
    'Correction: keep this in the current conversation and do not create a task.';
  const document = await send(longText);
  const source = JSON.parse(activation(document.deliveryId).payload_json);
  const documentRow = (await f.detail(app.agentId, '/api/branches/engine')).messages
    .find(row => row.communicationEventId === document.communicationEventId);
  assert.equal(documentRow.document.artifactId,source.communication.document.artifactId);
  const download = await f.api('GET',documentRow.document.downloadUrl);
  assert.equal(download.status,200);
  assert.equal(download.body,longText);
  assert.equal(source.assistantInterpretation,undefined);

  const racing = await send('Review a separate short sample.');
  await until(() => resolveProbe,'proposal in flight');
  const run = store.sqlite.prepare("SELECT id,fencing_token,lease_owner FROM scheduler_runs WHERE agent_id=? AND status='running'").get(app.agentId);
  const authority = new CoordinationV3Store(store.sqlite);
  authority.fenceRunSideEffects(run.id,run.fencing_token,run.lease_owner);
  const late = await send('Review a separate sample after the fence.');
  assert.equal(JSON.parse(activation(late.deliveryId).payload_json).assistantInterpretation,undefined);
  resolveProbe();
  await until(() => JSON.parse(activation(racing.deliveryId).payload_json).assistantDisposition === 'conversation','fenced proposal released to ordinary Josh delivery');
  assert.deepEqual(probed,[racing.communicationEventId]);
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,0);
  for (const receipt of [document,racing,late]) assert.equal(activation(receipt.deliveryId).state,'pending');
});

test('Warm Assistant foreground replies paint while two independent workers remain active', {timeout:45_000}, async t => {
  const {fixture,until}=await import('../../../tests/shared/fixture.mjs');
  const {AgentStore}=await import('../../../packages/agents/dist/index.js');
  let root,store,browser;
  const f=await fixture({
    webDist:fileURLToPath(new URL('../dist',import.meta.url)),
    storeFactory:directory=>(store=new AgentStore(directory)),
    assistantIntakeOracle:async ()=>assignment,
    providerRunPlan:({agentId,input})=>({
      hold:agentId!==root || input.prompt.includes('Hold the warm fixture briefly'),
      output:false,
      run:async session=>f.ok(await f.tool(session,'ponderosa_message',{text:'The fixture work is saved and assigned.'})),
    }),
  });
  t.after(async()=>{await browser?.close();await f.dispose();});
  root=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app.agentId;
  const path='/api/branches/engine/agents/'+root+'/messages';
  const origin=await f.listen();
  browser=await chromium.launch({executablePath:process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
  const page=await browser.newPage({viewport:{width:1280,height:900},serviceWorkers:'block'});
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await page.goto(origin+'/assistant');
  const edit=page.getByLabel('Message',{exact:true});
  const send=page.getByRole('button',{name:'Send Message',exact:true});
  const submit=async text=>{
    await edit.fill(text);
    const pending=page.waitForResponse(response=>response.url()===origin+path && response.request().method()==='POST');
    await send.click();
    const response=await pending;
    assert.equal(response.status(),202);
    return response;
  };
  const turns=()=>f.turns.filter(turn=>turn.agentId===root);
  const settled=()=>until(()=>!store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE agent_id=? AND status IN ('leased','running')").get(root),
    'foreground Run settled');
  const activeWorkers=()=>store.sqlite.prepare("SELECT count(*) n FROM scheduler_runs WHERE agent_id<>? AND status='running'").get(root).n;
  const orderedQuestions=[
    ['Compute eleven plus six.','The sum is 17.'],['Compute twenty minus three.','The difference is 17.'],
    ['Compute five times nine.','The product is 45.'],['Compute ninety divided by five.','The quotient is 18.'],
  ];
  const samples={};
  await submit('Warm the otherwise idle foreground session.');
  await until(()=>turns().length===1,'initial warm session');
  await settled();
  for (const [mode,workerCount] of [['idle',0],['overlap',2]]) {
    if (workerCount) {
      await submit('Hold the warm fixture briefly');
      await until(()=>turns().length===6,'bounded foreground hold');
      await submit('Build the isolated rail comparison.');
      await submit('Build the isolated lodging comparison.');
      await until(()=>activeWorkers()===2,'both independent native Requests started');
      const foreground=f.sessions.get(root);
      f.ok(await f.tool(foreground,'ponderosa_message',{text:'Foreground released.'}));
      foreground.finish();
      await until(()=>turns().length===8,'both receipt turns got the warm foreground');
      await settled();
    }
    samples[mode]=[];
    for (const [question,answer] of orderedQuestions) {
      let providerAt;
      f.plans.set(root,[{output:false,run:async session=>{
        providerAt=Date.now();
        f.ok(await f.tool(session,'ponderosa_message',{text:answer}));
      }}]);
      const frame=page.locator('.chat-message-frame').filter({hasText:answer});
      const before=await frame.count();
      const browserSample=await page.evaluateHandle(({question,answer})=>{
        const count=text=>[...document.querySelectorAll('.chat-message-frame')].filter(row=>row.textContent.includes(text)).length;
        const originals=new Map([[question,count(question)],[answer,count(answer)]]);
        const timing={sentAt:0,questionAt:0,answerAt:0};
        document.querySelector('[aria-label="Send Message"]').addEventListener('click',()=>{timing.sentAt=Date.now();},{capture:true,once:true});
        const observer=new MutationObserver(()=>{
          if (!timing.sentAt) return;
          if (!timing.questionAt && count(question)>originals.get(question)) timing.questionAt=Date.now();
          if (count(answer)<=originals.get(answer)) return;
          observer.disconnect();
          requestAnimationFrame(()=>requestAnimationFrame(()=>{timing.answerAt=Date.now();}));
        });
        observer.observe(document.body,{subtree:true,childList:true,characterData:true});
        return timing;
      },{question,answer});
      const response=await submit(question);
      const {communicationEventId,deliveryId}=await response.json();
      await until(async()=>await frame.count()===before+1,'one new visible answer');
      const timing=await until(async()=>{
        const sample=await browserSample.jsonValue();
        return sample.answerAt && sample;
      },'observed first answer paint');
      await browserSample.dispose();
      const requestTiming=response.request().timing();
      const admission=store.sqlite.prepare(`SELECT activation.created_at acceptedAt, run.created_at leasedAt
        FROM agent_activations activation JOIN scheduler_run_activations attached ON attached.activation_id=activation.id
        JOIN scheduler_runs run ON run.id=attached.run_id WHERE activation.id=?`).get(deliveryId);
      samples[mode].push({sourceId:communicationEventId,localMs:timing.questionAt-timing.sentAt,
        receiptMs:Math.round(requestTiming.startTime+requestTiming.responseStart-timing.sentAt),
        leaseWaitMs:Date.parse(admission.leasedAt)-Date.parse(admission.acceptedAt),
        leaseToProviderMs:providerAt-Date.parse(admission.leasedAt),
        providerMs:providerAt-timing.sentAt,paintMs:timing.answerAt-timing.sentAt});
      assert.ok(timing.questionAt && providerAt);
      assert.equal(activeWorkers(),workerCount);
      assert.equal(turns().at(-1).sessionId,turns()[0].sessionId);
      await settled();
    }
  }
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,2);
  assert.equal(f.steers.length,0);
  const stats=(rows,key)=>{
    const sorted=rows.map(row=>row[key]).sort((a,b)=>a-b);
    return {median:(sorted[1]+sorted[2])/2,p95:sorted[3],max:sorted[3]};
  };
  const handoffs=store.sqlite.prepare(`SELECT task.id taskId, task.communication_id sourceId, request.id requestId,
      run.agent_id workerId, task.created_at taskAt, request.created_at requestAt, run.created_at leaseAt
    FROM assistant_tasks task JOIN coordination_requests request ON request.id='assistant-assignment:'||task.id
    JOIN activation_sources source ON source.source_kind='request' AND source.source_id=request.id
    JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
    JOIN scheduler_runs run ON run.id=attached.run_id AND run.agent_id=request.recipient_agent_id ORDER BY task.created_at`).all();
  assert.equal(handoffs.length,2);
  t.diagnostic(JSON.stringify({harness:'inert persistent provider fixture',samples,handoffs,timings:Object.fromEntries(
    Object.entries(samples).map(([mode,rows])=>[mode,Object.fromEntries(
      ['localMs','receiptMs','leaseWaitMs','leaseToProviderMs','providerMs','paintMs'].map(key=>[key,stats(rows,key)]))]))}));
});
