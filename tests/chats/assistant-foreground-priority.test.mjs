import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {fixtureTestOptions, until, withFixture} from '../shared/fixture.mjs';

const mounted = process.env.PONDEROSA_ASSISTANT_PRIORITY_MOUNTED === '1';
const legacyWatch = process.env.PONDEROSA_ASSISTANT_PRIORITY_LEGACY_WATCH === '1';
const stageLease = process.env.PONDEROSA_ASSISTANT_PRIORITY_DIRECT !== '1' || legacyWatch;
const prefix = '/api/branches/engine';
const taskTool = 'ponderosa_assistant_task';
const question = index => 'What is two plus two? Question ' + index;
const answer = index => 'Four. Answer ' + index;

test('Assistant foreground wins the next safe lease and routine follow-through shares sustained load',
  mounted ? {timeout:60_000} : fixtureTestOptions, async t => {
  let store, assistant, workers, taskId, reviewedRequestId, completionId, failure;
  let browser, initialRun;
  const assistantTurns = [];
  const humanReceipts = [];
  const requestIds = [];
  const releaseInitial = Promise.withResolvers();
  const releaseResults = Promise.withResolvers();
  const releaseWorkerTail = Promise.withResolvers();
  const laterForeground = Promise.withResolvers();
  const reviewerFinished = Promise.withResolvers();
  const workerStarts = new Set();
  const call = (session, tool, args) => session.tool(tool,args).then(result => {
    assert(result.success,result.text);
    return JSON.parse(result.text);
  });
  const taskCall = (session, args) => call(session, taskTool, args);
  const watch = (session, id) => taskCall(session,{operation:'watch',taskId,
    watch:{target:{kind:'request',id},event:'terminal',commitment:'follow_through'}});
  const attached = runId => store.sqlite.prepare(`SELECT a.id,a.kind,a.priority,a.created_at,
    json_extract(a.payload_json,'$.communication.eventId') eventId,
    json_extract(a.payload_json,'$.communication.text') text
    FROM scheduler_run_activations x JOIN agent_activations a ON a.id=x.activation_id
    WHERE x.run_id=? ORDER BY a.rowid`).all(runId);
  const active = () => new CoordinationV3Store(store.sqlite).activeAgentRun(assistant.agentId);
  const checked = (read,label) => until(() => {
    if (failure) throw failure;
    return read();
  },label);
  const plan = run => ({output:false,run:async (...args) => {
    try { await run(...args); }
    catch (error) { failure = error; throw error; }
  }});
  const webDist = mounted ? fileURLToPath(new URL('../../apps/web/dist',import.meta.url)) : undefined;
  await withFixture(t,async f => {
    try {
      assistant = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
      f.ok(await f.api('PUT',`/api/branches/output-apps/${assistant.agentId}/schedule`,{
        expectedVersionId:assistant.versionId,expectedSettingsRevision:assistant.settingsRevision,automatic:false,everyMs:600000,
      }));
      f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:3}));
      const path = `${prefix}/agents/${assistant.agentId}/messages`;
      const send = (text,idempotencyKey) => f.api('POST',path,{text,idempotencyKey}).then(f.ok);
      workers = [];
      for (const title of ['Research north','Research south','Independent comparison reviewer']) {
        workers.push(f.ok(await f.api('POST',`${prefix}/projects/${assistant.projectId}/agents`,{
          title,engine:'codex',conversationId:assistant.chatId,managerAgentId:assistant.agentId,idempotencyKey:title,
        })));
      }
      f.plans.set(assistant.agentId,[plan(async (session,input) => {
        initialRun = active().id;
        const [source] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
        const {task} = await taskCall(session,{operation:'create',assignment:{
          communicationEventId:source,outcome:'Verify both controlled sources',acceptanceCriteria:['Independent comparison'],
        }});
        taskId = task.id;
        for (const worker of workers.slice(0,2)) {
          const result = await call(session,'ponderosa_coordinate',{recipientAgentId:worker.id,
            text:'Check the controlled research source',idempotencyKey:worker.title});
          assert(result.joinId);
          requestIds.push(result.requestIds[0]);
        }
        await watch(session,requestIds[0]);
        await watch(session,requestIds[1]);
        await call(session,'ponderosa_message',{intent:'direct_to_user',text:'Both researchers are assigned.'});
        await releaseInitial.promise;
      })]);
      await send('Compare the controlled sources and have a different worker verify the result.','priority-assignment');
      await checked(() => workerStarts.size === 2,'both native worker turns overlap');
      if (mounted) {
        const {chromium} = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
        const origin = await f.listen();
        browser = await chromium.launch({headless:true,executablePath:process.env.PONDEROSA_CHROME_PATH ?? '/usr/bin/google-chrome',args:['--no-sandbox']});
        const context = await browser.newContext({serviceWorkers:'block'});
        await context.route('**/*',route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        const page = await context.newPage();
        const submissions = [];
        page.on('request',request => {
          if (new URL(request.url()).pathname === path && request.method() === 'POST') submissions.push(request.url());
        });
        page.setDefaultTimeout(8000);
        await page.goto(origin+'/assistant');
        await page.getByRole('textbox',{name:'Message',exact:true}).fill(question(1));
        const button = page.getByRole('button',{name:'Send Message',exact:true});
        assert.equal(await button.count(),1);
        const response = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
        await button.click();
        const accepted = await response;
        assert(accepted.ok());
        humanReceipts.push(await accepted.json());
        assert.equal(submissions.length,1);
        assert.equal(accepted.status(),202);
      } else {
        humanReceipts.push(await send(question(1),'priority-human-1'));
      }
      for (let i=2;i<=7;i++) humanReceipts.push(await send(question(i),'priority-human-'+i));
      assert.equal(new Set(humanReceipts.map(item=>item.communicationEventId)).size,7);
      assert(humanReceipts.every(item=>item.communicationEventId && !item.assistantTask));
      assert.equal(active().id,initialRun);
      // Keep the already accepted inputs in the queue while the active Run
      // settles and normal evidence reconciliation makes the watch runnable.
      if (stageLease) f.ok(await f.api('POST','/api/deployment/drain'));
      releaseResults.resolve();
      await checked(() => store.sqlite.prepare(`SELECT COUNT(*) n FROM agent_activations
        WHERE agent_id=? AND state='pending' AND kind='coordination_join_satisfied'`).get(assistant.agentId).n===2,
        'both joins finish while the assignment still owns the Assistant');
      releaseInitial.resolve();
      const queued = stageLease ? await checked(() => {
        const rows = store.sqlite.prepare(`SELECT kind,priority FROM agent_activations
          WHERE agent_id=? AND state='pending' AND (kind='assistant_task_watch' OR kind='coordination_join_satisfied') ORDER BY kind`).all(assistant.agentId);
        return rows.length === 3 && rows;
      },'one exact task watch and both completed joins before lease admission') : undefined;
      if (stageLease) assert(!active());
      if (legacyWatch) {
        const changed = store.sqlite.prepare(`UPDATE agent_activations SET priority=105
          WHERE id=(SELECT wake_activation_id FROM assistant_tasks WHERE id=?) AND kind='assistant_task_watch' AND state='pending'`).run(taskId);
        assert.equal(changed.changes,1);
      }
      const resumedAt = Date.now();
      if (stageLease) f.ok(await f.api('POST','/api/deployment/resume'));
      const first = await checked(() => assistantTurns[0],'the first provider dispatch after the current Run');
      const boundary = store.sqlite.prepare('SELECT terminal_at FROM scheduler_runs WHERE id=?').get(initialRun).terminal_at;
      console.log(JSON.stringify({case:'Assistant foreground priority',mounted,stageLease,legacyWatch,queued,first,
        acceptedToLeaseMs:Date.parse(first.leasedAt)-Date.parse(first.inputs[0].created_at),
        settledToLeaseMs:Date.parse(first.leasedAt)-Date.parse(boundary),
        eligibleToLeaseMs:Date.parse(first.leasedAt)-(stageLease ? resumedAt : Date.parse(boundary)),
        providerStartAfterLeaseMs:first.providerAt-Date.parse(first.leasedAt)}));
      assert.deepEqual(first.inputs.map(item=>item.eventId),[humanReceipts[0].communicationEventId],
        'the first turn must be the exact foreground human input only');
      assert(first.workerStillActive);
      releaseWorkerTail.resolve();
      await checked(() => completionId,'the independently verified completion publication');
      await checked(() => assistantTurns.filter(turn=>turn.inputs.some(item=>item.eventId)).length===7 && !active(),'all foreground turns settle');
      const humanTurnIds = assistantTurns.flatMap(turn=>turn.inputs.flatMap(item=>item.eventId?[item.eventId]:[]));
      assert.deepEqual(humanTurnIds,humanReceipts.map(item=>item.communicationEventId));
      const firstRoutine = assistantTurns.findIndex(turn=>turn.inputs.some(item=>item.kind==='assistant_task_watch'));
      assert.equal(firstRoutine,4,'a retained routine callback progresses after four foreground turns while more are queued');
      const {tasks} = f.ok(await f.api('GET','/api/branches/assistant/tasks',undefined,{'x-ponderosa-assistant':assistant.agentId}));
      const task = tasks.find(task=>task.id===taskId);
      assert.equal(task.state,'completed');
      const saved = JSON.parse(store.sqlite.prepare('SELECT details_json FROM assistant_tasks WHERE id=?').get(taskId).details_json);
      assert.equal(saved.resultEvidence.requestId,reviewedRequestId);
      assert(saved.resultVerification);
      console.log(JSON.stringify({case:'durable follow-through',firstRoutine,foregroundTurns:humanTurnIds.length,
        reviewRequestId:reviewedRequestId,verifiedRevision:saved.resultVerification.revision}));
      const detail = await f.detail(assistant.agentId,prefix);
      assert.equal(detail.messages.filter(message=>message.communicationEventId===completionId).length,1);
      for(let i=1;i<=7;i++) assert.equal(detail.messages.filter(message=>message.text===answer(i)).length,1);
      assert.equal(f.steers.length,0);
      if (mounted) {
        const [page] = browser.contexts()[0].pages();
        await page.getByText(answer(1),{exact:true}).waitFor();
        assert.equal(await page.getByText(answer(1),{exact:true}).count(),1);
      }
    } finally {
      releaseInitial.resolve();
      releaseResults.resolve();
      releaseWorkerTail.resolve();
      laterForeground.resolve();
      reviewerFinished.resolve();
      await browser?.close();
    }
  },{webDist,storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:3,
    providerRunPlan({agentId}) {
      if (agentId === assistant?.agentId) return plan(async session => {
        const run = active();
        const inputs = attached(run.id);
        const workerStillActive = Boolean(new CoordinationV3Store(store.sqlite).activeAgentRun(workers[1].id));
        assistantTurns.push({inputs,workerStillActive,leasedAt:run.leaseStartedAt,providerAt:Date.now()});
        const foreground = inputs.find(input=>input.eventId);
        if (foreground) {
          const index = Number(foreground.text.split(' ').at(-1));
          if (index===5) {
            laterForeground.resolve(run.id);
            await reviewerFinished.promise;
          }
          await call(session,'ponderosa_message',{intent:'direct_to_user',text:answer(index)});
        }
        if (!inputs.some(input=>input.kind==='assistant_task_watch')) return;
        const {task,requestResults} = await taskCall(session,{operation:'get',taskId});
        if (!reviewedRequestId) {
          for (const requestId of requestIds) {
            assert.equal(requestResults.find(row=>row.requestId===requestId)?.state,'completed');
          }
          const review = await call(session,'ponderosa_coordinate',{recipientAgentId:workers[2].id,
            text:'Independently verify both native researcher results',completionMode:'record',idempotencyKey:'priority-review'});
          [reviewedRequestId] = review.requestIds;
          await watch(session,reviewedRequestId);
          return;
        }
        if (completionId) return;
        const result = requestResults.find(row=>row.requestId===reviewedRequestId);
        assert.equal(result?.state,'completed');
        const evidence = task.evidence.find(item=>item.referenceId===result.requestId && item.state==='completed');
        assert(evidence);
        const {task:verified} = await taskCall(session,{operation:'update',taskId,revision:task.revision,
          patch:{resultEvidence:{requestId:result.requestId,version:result.version}}});
        const notice = {operation:'notify',taskId,evidenceId:evidence.id,text:result.text};
        const published = await taskCall(session,notice);
        assert.equal((await taskCall(session,notice)).communicationEventId,published.communicationEventId);
        const {task:completed} = await taskCall(session,{operation:'update',taskId,revision:verified.revision,patch:{state:'completed'}});
        assert.equal(completed.state,'completed');
        completionId = published.communicationEventId;
      });
      if (!workers?.some(worker=>worker.id===agentId)) return undefined;
      return plan(async session => {
        if (agentId===workers[2].id) {
          const foregroundRunId = await laterForeground.promise;
          if (!foregroundRunId) return;
          assert.equal(active()?.id,foregroundRunId);
          await call(session,'ponderosa_update_request',{text:'Both source results independently verified.'});
          assert.equal(active()?.id,foregroundRunId);
          reviewerFinished.resolve();
          return;
        }
        workerStarts.add(agentId);
        await releaseResults.promise;
        await call(session,'ponderosa_update_request',{text:'Research source verified.'});
        if (agentId===workers[1].id) await releaseWorkerTail.promise;
      });
    },
  });
});

test('an idle Assistant burst delegates two assignments before answering the queued question', mounted ? {timeout:60_000} : fixtureTestOptions, async t => {
  const texts = ['Calculate the synthetic rail budget.', 'Calculate the synthetic lodging budget.', 'What is six times seven?'];
  let store;
  let probes = 0;
  const workerTurns = new Set();
  const firstWorkerStarted = Promise.withResolvers();
  let assistantId;
  await withFixture(t, async f => {
    const {app:owner} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    assistantId = owner.agentId;
    f.ok(await f.api('PUT',`/api/branches/output-apps/${owner.agentId}/schedule`,{
      expectedVersionId:owner.versionId,expectedSettingsRevision:owner.settingsRevision,automatic:false,everyMs:600000,
    }));
    f.ok(await f.api('POST','/api/deployment/drain'));
    const receipts = [];
    const path = `${prefix}/agents/${owner.agentId}/messages`;
    let page, browser;
    try {
      if (mounted) {
        const {chromium} = createRequire(new URL('../../apps/server/package.json',import.meta.url))('playwright-core');
        const origin = await f.listen();
        browser = await chromium.launch({headless:true,executablePath:process.env.PONDEROSA_CHROME_PATH ?? '/usr/bin/google-chrome',args:['--no-sandbox']});
        const context = await browser.newContext({serviceWorkers:'block'});
        await context.route('**/*',route=>new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        page = await context.newPage();
        page.setDefaultTimeout(8000);
        await page.goto(origin+'/assistant');
      }
      for (const [index,text] of texts.entries()) {
        let started;
        let receipt;
        if (page) {
          const box = page.getByRole('textbox',{name:'Message',exact:true});
          const button = page.getByRole('button',{name:'Send Message',exact:true});
          await box.fill(text);
          assert.equal(await button.count(),1);
          const response = page.waitForResponse(item=>new URL(item.url()).pathname===path && item.request().method()==='POST');
          started = performance.now();
          await button.click();
          const accepted = await response;
          assert.equal(accepted.status(),202);
          receipt = await accepted.json();
        } else {
          started = performance.now();
          receipt = f.ok(await f.api('POST',path,{text,idempotencyKey:'idle-burst-'+index}));
        }
        assert(receipt.queued && receipt.deliveryId && receipt.communicationEventId);
        receipts.push({deliveryId:receipt.deliveryId,communicationEventId:receipt.communicationEventId,ackMs:performance.now()-started});
      }
      const db = store.sqlite;
      const runs = () => db.prepare(`SELECT a.id, a.payload_json payload, r.created_at leasedAt
        FROM scheduler_run_activations attached JOIN scheduler_runs r ON r.id=attached.run_id
        JOIN agent_activations a ON a.id=attached.activation_id
        WHERE a.agent_id=? AND a.kind='human_message' ORDER BY r.rowid, a.rowid`).all(owner.agentId);
      assert.deepEqual(runs(), [], 'all inputs are durably accepted before the first lease');
      assert.equal(new Set(receipts.map(item=>item.deliveryId)).size, 3);
      const resumed = performance.now();
      f.ok(await f.api('POST','/api/deployment/resume'));
      await until(()=>f.turns.some(turn=>turn.agentId===owner.agentId),'first Assistant turn');
      const first = runs()[0];
      assert(first,`the first Assistant turn has a human activation: ${JSON.stringify(db.prepare(`SELECT a.kind,a.payload_json
        FROM scheduler_run_activations attached JOIN agent_activations a ON a.id=attached.activation_id
        WHERE a.agent_id=? ORDER BY attached.run_id`).all(owner.agentId))}`);
      const payload = JSON.parse(first.payload);
      t.diagnostic(JSON.stringify({receipts,first:{id:first.id,leasedAt:first.leasedAt,source:payload.communication.eventId},
        probes,workersAtFirstTurn:workerTurns.size,eligibleToProviderMs:performance.now()-resumed}));
      assert.equal(first.id,receipts[2].deliveryId,'the question gets the first foreground provider turn');
      assert.equal(probes,2);
      const firstQuestionTurn = f.turns.findIndex(turn=>turn.agentId===owner.agentId);
      assert(f.turns.slice(0,firstQuestionTurn).some(turn=>workerTurns.has(turn.agentId)),
        'the question begins while a worker is in flight');
      for (const receipt of receipts.slice(0,2)) {
        const {manifest} = db.prepare('SELECT source_manifest_json manifest FROM assistant_intake_inputs WHERE activation_id=?').get(receipt.deliveryId);
        const source = JSON.parse(manifest);
        assert.equal(source.idleActivationId,receipt.deliveryId);
        assert.equal(source.messageId,receipt.communicationEventId);
        assert.equal(source.runId,undefined);
      }
      await until(()=>workerTurns.size===2,'two independent native worker starts');
      const session = f.sessions.get(owner.agentId);
      f.ok(await f.tool(session,'ponderosa_message',{text:'The answer is 42.'}));
      session.finish();
      for (const [index,receipt] of receipts.slice(0,2).entries()) {
        const task = db.prepare('SELECT id FROM assistant_tasks WHERE communication_id=?').get(receipt.communicationEventId);
        const worker = db.prepare('SELECT state,recipient_agent_id FROM coordination_requests WHERE id=?').get('assistant-assignment:'+task?.id);
        assert(workerTurns.has(worker?.recipient_agent_id), `assignment ${index+1} dispatches its own worker`);
        assert(!['completed','failed','cancelled'].includes(worker.state));
      }
      assert.equal((await f.detail(owner.agentId,prefix)).messages.filter(message=>message.text==='The answer is 42.').length,1);
      if (page) {
        const result = page.getByText('The answer is 42.',{exact:true});
        await result.waitFor();
        assert.equal(await result.count(),1);
      }
      t.diagnostic(JSON.stringify({mounted,eligibleToPublishedAnswerMs:performance.now()-resumed}));
    } finally {
      await browser?.close();
    }
  }, {
    webDist: mounted ? fileURLToPath(new URL('../../apps/web/dist',import.meta.url)) : undefined,
    storeFactory: directory=>store=new AgentStore(directory),
    assistantIntakeOracle: async ({prompt, signal}) => {
      probes++;
      if (probes===2) await new Promise(resolve => {
        const release = () => {
          signal.removeEventListener('abort',release);
          resolve();
        };
        signal.addEventListener('abort',release,{once:true});
        void firstWorkerStarted.promise.then(release);
      });
      const {message} = JSON.parse(prompt.split('\n').at(-1));
      return JSON.stringify({kind:message.text.startsWith('Calculate')?'assignment':'conversation'});
    },
    providerRunPlan({agentId}) {
      if (assistantId && agentId !== assistantId) {
        workerTurns.add(agentId);
        firstWorkerStarted.resolve();
      }
      return {hold:true,output:false};
    },
  });
});

test('idle intake leaves isolated questions alone and releases a timed-out burst in native order', fixtureTestOptions, async t => {
  let store;
  let probes = 0;
  await withFixture(t, async f => {
    const {app:owner} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const path = `${prefix}/agents/${owner.agentId}/messages`;
    const send = (text,idempotencyKey) => f.api('POST',path,{text,idempotencyKey}).then(f.ok);
    const turns = () => f.turns.filter(turn=>turn.agentId===owner.agentId);
    const reply = async text => {
      const session = f.sessions.get(owner.agentId);
      f.ok(await f.tool(session,'ponderosa_message',{text}));
      session.finish();
    };
    await send('What is two plus two?','single');
    await until(()=>turns().length===1,'single ordinary provider turn');
    assert.equal(probes,0);
    await reply('Four.');
    await f.settled(owner.agentId,[],prefix);

    f.ok(await f.api('POST','/api/deployment/drain'));
    const first = await send('Calculate the synthetic budget.','timed-out');
    const last = await send('What is three plus three?','after-timeout');
    f.ok(await f.api('POST','/api/deployment/resume'));
    await until(()=>turns().length===2,'timed-out reservation returns to its normal turn',6_000);
    assert.equal(probes,1);
    assert.match(turns()[1].input.prompt,/Calculate the synthetic budget/);
    const classified = store.sqlite.prepare('SELECT payload_json payload FROM agent_activations WHERE id=?').get(first.deliveryId);
    assert.equal(JSON.parse(classified.payload).assistantClassification?.reason,'timeout');
    await reply('I have the budget instruction.');
    await until(()=>turns().length===3,'later question receives its turn');
    assert.match(turns()[2].input.prompt,/What is three plus three/);
    await reply('Six.');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,0);
    assert.equal((await send('Calculate the synthetic budget.','timed-out')).communicationEventId,first.communicationEventId);
    assert.equal((await send('What is three plus three?','after-timeout')).communicationEventId,last.communicationEventId);
    await until(()=>!new CoordinationV3Store(store.sqlite).activeAgentRun(owner.agentId),'ordinary conversation settles');

    f.ok(await f.api('POST','/api/deployment/drain'));
    const interrupted = await send('Calculate the synthetic rail distance.','interrupted');
    await send('What is four plus four?','after-interruption');
    f.ok(await f.api('POST','/api/deployment/resume'));
    await until(()=>probes===2,'intake probe starts before restart');
    assert.equal(turns().length,3);
    await f.reopen();
    await until(()=>turns().length===4,'restart releases the existing reservation',6_000);
    assert.equal(probes,2,'a started classification is never replayed after restart');
    assert.match(turns()[3].input.prompt,/Calculate the synthetic rail distance/);
    assert.equal((await send('Calculate the synthetic rail distance.','interrupted')).communicationEventId,interrupted.communicationEventId);
    await reply('I have the rail distance instruction.');
    await until(()=>turns().length===5,'independent question after restart');
    assert.match(turns()[4].input.prompt,/four plus four/);
    await reply('Eight.');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_tasks').get().n,0);
  }, {
    storeFactory:directory=>store=new AgentStore(directory),
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async ({signal})=>{
      probes++;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return '{"kind":"assignment"}';
    },
  });
});
