import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {fixtureTestOptions, holdInertDiagnostic, until, withFixture} from '../shared/fixture.mjs';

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

test('the scheduler reserves the final effective slot for Assistant conversation and workers still progress', fixtureTestOptions, async t => {
  let store, diagnostic;
  const diagnosticExit = Promise.withResolvers();
  await withFixture(t, async f => {
    const chat = await f.createChat('Independent worker sessions');
    const workers = await Promise.all([
      f.createIdleAgent(chat, 'First held worker'),
      f.createIdleAgent(chat, 'Second ready worker'),
    ]);
    const {app: assistant} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
    const coordination = new CoordinationV3Store(store.sqlite);
    const [first, second] = workers;
    const firstSession = await f.hold(first.id);
    const workerInput = await f.send(second.id, 'Run independently after the first worker');
    assert(workerInput.communicationEventId);
    const attached = (agentId, eventId) => store.sqlite.prepare(`
      SELECT r.created_at AS claimed FROM scheduler_runs r
      JOIN scheduler_run_activations member ON member.run_id=r.id
      JOIN agent_activations a ON a.id=member.activation_id
      WHERE r.agent_id=? AND json_extract(a.payload_json,'$.communication.eventId')=?
    `).all(agentId, eventId);
    await delay(550);
    assert.deepEqual(attached(second.id, workerInput.communicationEventId), [], 'the second worker cannot borrow idle conversational headroom');
    assert.equal(coordination.activeRunCount(), 1);
    const readWorkerReceipt = async () => {
      const detail = await f.detail(second.id);
      return detail.messages.find(message => message.communicationEventId===workerInput.communicationEventId)
        ?.deliveryReceipts?.find(row => row.targetAgentId===second.id);
    };
    const receipt = await readWorkerReceipt();
    assert.equal(receipt?.queueWaitReason,'scheduler_capacity');
    assert.equal(receipt?.eligibility?.state,'held');

    let answered = false;
    let question;
    const release = Promise.withResolvers();
    f.plans.set(assistant.agentId, [{output:false,run:async session => {
      const answer = await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Four.'});
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      answered = true;
      await release.promise;
    }}]);
    const agentRoute = '/api/branches/engine/agents/' + assistant.agentId;
    let recheck;
    try {
      if (process.platform === 'linux') {
        recheck = f.api('POST', '/api/engines/codex/recheck');
        await until(() => diagnostic, 'healthy Codex availability diagnostic');
        assert.equal((await readWorkerReceipt()).queueWaitReason, 'scheduler_capacity');
      }
      question = f.ok(await f.api('POST', agentRoute + '/messages', {
        text:'What is two plus two?', idempotencyKey:'assistant-reserved-question',
      }));
      await until(() => answered, 'reserved conversational turn');
      assert.equal(coordination.activeRunCount(), 2);
      assert.deepEqual(attached(second.id, workerInput.communicationEventId), []);
      const [foreground] = attached(assistant.agentId, question.communicationEventId);
      assert(foreground);
      firstSession.finish();
      await f.settled(second.id);
      assert(coordination.activeAgentRun(assistant.agentId), 'worker progress occurs while the foreground owns its separate session');
      const [background] = attached(second.id, workerInput.communicationEventId);
      assert(background && background.claimed >= foreground.claimed);
      assert.equal(attached(assistant.agentId, question.communicationEventId).length, 1);
      assert.equal(attached(second.id, workerInput.communicationEventId).length, 1);
      const diagnosticStillOwned = diagnostic?.isAlive();
      if (recheck) assert.equal(diagnosticStillOwned, true);
      t.diagnostic(JSON.stringify({capacity:2, foregroundClaimedAt:foreground.claimed,
        backgroundClaimedAt:background.claimed, queuedWhileHeadroomWasIdleMs:550, diagnosticStillOwned}));
    } finally {
      release.resolve();
      diagnosticExit.resolve();
    }
    if (recheck) assert.equal(f.ok(await recheck).intakeReady, true);
    await f.settled(assistant.agentId, [], '/api/branches/engine');
    const replies = store.sqlite.prepare(`
      SELECT reply.state, reply.satisfied_communication_id AS id FROM required_reply_obligations reply
      JOIN agent_activations a ON a.id=reply.source_activation_id
      WHERE a.agent_id=? AND json_extract(a.payload_json,'$.communication.eventId')=?
    `).all(assistant.agentId, question.communicationEventId);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].state, 'satisfied');
    assert(replies[0].id);
  }, {schedulerMaxConcurrentRuns:2, storeFactory: dir => store=new AgentStore(dir),
    codexAvailabilityProbe: async options => {
      await holdInertDiagnostic(options, handle => { diagnostic = handle; }, diagnosticExit.promise);
      return { available: true };
    },
  });
});

test('at one slot an accepted question takes the first safe lease before a worker callback', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const {app: assistant} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
    const worker = f.ok(await f.api('POST', '/api/branches/engine/projects/' + assistant.projectId + '/agents', {
      title:'Held worker', engine:'codex', conversationId:assistant.chatId, managerAgentId:assistant.agentId,
      idempotencyKey:'single-slot-worker',
    }));
    const agentRoute = '/api/branches/engine/agents/' + assistant.agentId;
    const send = (text, idempotencyKey) => f.api('POST', agentRoute + '/messages', {text,idempotencyKey}).then(f.ok);
    const coordination = new CoordinationV3Store(store.sqlite);
    let joinId;
    f.plans.set(worker.id, [{hold:true}]);
    const observed = [];
    const attach = runId => store.sqlite.prepare(`
      SELECT kind, json_extract(payload_json,'$.communication.eventId') AS eventId,
        json_extract(payload_json,'$.joinId') AS joinId
      FROM agent_activations a JOIN scheduler_run_activations member ON member.activation_id=a.id
      WHERE member.run_id=? ORDER BY a.rowid
    `).all(runId);
    f.plans.set(assistant.agentId, [
      {output:false,run:async session => {
        const delegated = await f.tool(session,'ponderosa_coordinate',{
          recipientAgentId:worker.id, text:'Run the controlled background check.', idempotencyKey:'single-slot-callback',
        });
        assert.equal(delegated.status,200,JSON.stringify(delegated.body));
        joinId = delegated.body.joinId;
        assert(joinId);
        const reply = await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'The check is queued.'});
        assert.equal(reply.status,200,JSON.stringify(reply.body));
      }},
      {output:false,run:async session => {
        observed.push({runId:coordination.activeAgentRun(assistant.agentId).id});
        const reply = await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Four.'});
        assert.equal(reply.status,200,JSON.stringify(reply.body));
      }},
      {output:false,run:async () => {
        observed.push({runId:coordination.activeAgentRun(assistant.agentId).id});
      }},
    ]);
    await send('Ask the worker to perform the controlled check.','single-slot-setup');
    await until(() => f.turns.find(turn => turn.agentId===worker.id), 'worker holds the sole slot');
    const heldRun = coordination.activeAgentRun(worker.id).id;
    const question = await send('What is two plus two?','single-slot-independent-question');
    const queued = await until(async () => {
      const detail = await f.detail(assistant.agentId,'/api/branches/engine');
      const receipt = detail.messages.find(message => message.communicationEventId===question.communicationEventId)
        ?.deliveryReceipts?.find(row => row.targetAgentId===assistant.agentId);
      return receipt?.queueWaitReason==='scheduler_capacity' && receipt;
    },'actual single-slot scheduler wait');
    assert.equal(coordination.activeAgentRun(worker.id).id,heldRun);
    assert.equal(observed.length,0);
    const workerSession = f.sessions.get(worker.id);
    const completed = await f.tool(workerSession,'ponderosa_update_request',{text:'Controlled check complete.'});
    assert.equal(completed.status,200,JSON.stringify(completed.body));
    await until(() => store.sqlite.prepare(`
      SELECT 1 FROM agent_activations WHERE agent_id=? AND kind='coordination_join_satisfied'
        AND state='pending' AND json_extract(payload_json,'$.joinId')=?
    `).get(assistant.agentId,joinId), 'routine callback ready while the worker still owns the slot');
    assert.equal(observed.length,0);
    workerSession.finish();
    await until(() => observed.length===2,'question and its waiting routine callback both run');
    await f.settled(assistant.agentId,[],'/api/branches/engine');
    assert.deepEqual(attach(observed[0].runId), [{kind:'human_message',eventId:question.communicationEventId,joinId:null}]);
    assert(attach(observed[1].runId).some(input => input.kind==='coordination_join_satisfied' && input.joinId===joinId));
    const times = store.sqlite.prepare(`
      SELECT previous.terminal_at AS workerTerminal, r.created_at AS questionClaimed,
        a.created_at AS accepted, obligation.satisfied_communication_id AS finalId
      FROM scheduler_runs r JOIN scheduler_runs previous ON previous.id=?
      JOIN scheduler_run_activations member ON member.run_id=r.id
      JOIN agent_activations a ON a.id=member.activation_id
      JOIN required_reply_obligations obligation ON obligation.run_id=r.id AND obligation.source_activation_id=a.id
      WHERE r.id=? AND obligation.state='satisfied'
    `).all(heldRun,observed[0].runId);
    assert.equal(times.length,1);
    assert(times[0].finalId);
    const {workerTerminal, questionClaimed, accepted} = times[0];
    assert(Date.parse(questionClaimed)>=Date.parse(workerTerminal));
    t.diagnostic(JSON.stringify({capacity:1,waitReason:queued.queueWaitReason,
      acceptedToClaimMs:Date.parse(questionClaimed)-Date.parse(accepted),
      workerTerminalToClaimMs:Date.parse(questionClaimed)-Date.parse(workerTerminal),
      questionFinals:times.length,followThrough:true}));
  }, {schedulerMaxConcurrentRuns:1,storeFactory:dir=>store=new AgentStore(dir)});
});

test('accepted Assistant Decision reply with final effective slot idle', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const {app: assistant} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
    const route = '/api/branches/engine/agents/' + assistant.agentId;
    const other = await f.createChat('Independent chat');
    const worker = await f.createIdleAgent(other, 'Worker holding one slot');
    let decision;
    f.plans.set(assistant.agentId,[{output:false,run:async session=>{
      decision=f.ok(await f.tool(session,'ponderosa_decision',{
        mode:'text', question:'What is the review marker?', blocking:true, idempotencyKey:'decision-review',
      }));
    }},{output:false,run:async session=>{
      f.ok(await f.tool(session,'ponderosa_message',{intent:'direct_to_user', text:'Review marker received.'}));
    }}]);
    f.ok(await f.api('POST',route+'/messages',{text:'Ask the review question.',idempotencyKey:'decision-source'}));
    await until(()=>decision,'decision created');
    await f.settled(assistant.agentId,[],'/api/branches/engine');
    const held=await f.hold(worker.id);
    try {
      const v3=new CoordinationV3Store(store.sqlite);
      const workerRun = v3.activeAgentRun(worker.id);
      assert(workerRun);
      const started = performance.now();
      f.ok(await f.api('POST','/api/branches/engine/decisions/'+decision.id+'/respond',{text:'Confirmed review marker.'}));
      const read = ()=>store.sqlite.prepare(`
        SELECT a.id, a.state, a.priority, json_extract(a.payload_json,'$.assistantForegroundInput') AS foreground,
          (SELECT count(*) FROM scheduler_run_activations member WHERE member.activation_id=a.id) AS leases
        FROM agent_activations a
        WHERE a.agent_id=? AND json_type(a.payload_json,'$.decision')='object'
      `).get(assistant.agentId);
      const row=await until(read,'canonical Decision input');
      await until(()=>read()?.leases===1,'exact Decision response leases while the unrelated worker is still active');
      assert.equal(v3.activeAgentRun(worker.id)?.id,workerRun.id);
      assert.equal(read().id,row.id);
      t.diagnostic(JSON.stringify({decisionLeases:read().leases, workerStillActive:true, decisionToClaimMs:Math.round(performance.now()-started)}));
    } finally {
      held.finish();
    }
  },{schedulerMaxConcurrentRuns:2,storeFactory:dir=>store=new AgentStore(dir)});
});

test('a ready callback uses idle Assistant headroom while an unrelated Run stays active', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const {app: assistant} = f.ok(await f.api('POST', '/api/branches/assistant', {initialize:true}));
    const worker = f.ok(await f.api('POST', '/api/branches/engine/projects/' + assistant.projectId + '/agents', {
      title:'Held worker', engine:'codex', conversationId:assistant.chatId, managerAgentId:assistant.agentId,
      idempotencyKey:'single-slot-worker',
    }));
    const agentRoute = '/api/branches/engine/agents/' + assistant.agentId;
    const send = (text, idempotencyKey) => f.api('POST', agentRoute + '/messages', {text,idempotencyKey}).then(f.ok);
    const coordination = new CoordinationV3Store(store.sqlite);
    const other = await f.createChat('Second ordinary Chat');
    const unrelated = await f.createIdleAgent(other,'Unrelated held worker');
    const releaseQuestion = Promise.withResolvers();
    f.plans.set(unrelated.id,[{output:false,hold:true}]);
    let joinId;
    f.plans.set(worker.id, [{hold:true}]);
    const observed = [];
    const attach = runId => store.sqlite.prepare(`
      SELECT kind, json_extract(payload_json,'$.communication.eventId') AS eventId,
        json_extract(payload_json,'$.joinId') AS joinId
      FROM agent_activations a JOIN scheduler_run_activations member ON member.activation_id=a.id
      WHERE member.run_id=? ORDER BY a.rowid
    `).all(runId);
    f.plans.set(assistant.agentId, [
      {output:false,run:async session => {
        const delegated = await f.tool(session,'ponderosa_coordinate',{
          recipientAgentId:worker.id, text:'Run the controlled background check.', idempotencyKey:'single-slot-callback',
        });
        assert.equal(delegated.status,200,JSON.stringify(delegated.body));
        joinId = delegated.body.joinId;
        assert(joinId);
        const reply = await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'The check is queued.'});
        assert.equal(reply.status,200,JSON.stringify(reply.body));
      }},
      {output:false,run:async session => {
        observed.push({runId:coordination.activeAgentRun(assistant.agentId).id});
        const reply = await f.tool(session,'ponderosa_message',{intent:'direct_to_user',text:'Four.'});
        assert.equal(reply.status,200,JSON.stringify(reply.body));
        await releaseQuestion.promise;
      }},
      {output:false,run:async () => {
        observed.push({runId:coordination.activeAgentRun(assistant.agentId).id});
      }},
    ]);
    await send('Ask the worker to perform the controlled check.','single-slot-setup');
    await until(() => f.turns.find(turn => turn.agentId===worker.id), 'assignment worker holds the first slot');
    const question = await send('What is two plus two?','single-slot-independent-question');
    await until(() => observed.length===1,'question holds the other slot');
    const competing = await f.send(unrelated.id,'Occupy the next worker slot');
    assert(competing.communicationEventId);
    const workerSession = f.sessions.get(worker.id);
    const completed = await f.tool(workerSession,'ponderosa_update_request',{text:'Controlled check complete.'});
    assert.equal(completed.status,200,JSON.stringify(completed.body));
    await until(() => store.sqlite.prepare(`
      SELECT 1 FROM agent_activations WHERE agent_id=? AND kind='coordination_join_satisfied'
        AND state='pending' AND json_extract(payload_json,'$.joinId')=?
    `).get(assistant.agentId,joinId), 'routine callback ready while the worker still owns the slot');
    workerSession.finish();
    try {
      const second = await until(()=>coordination.activeAgentRun(unrelated.id),'second worker active while question is held');
      assert(coordination.activeAgentRun(assistant.agentId));
      releaseQuestion.resolve();
      await until(()=>observed.length===2,'callback leases before the unrelated worker ends',1_500);
      assert.equal(coordination.activeAgentRun(unrelated.id)?.id,second.id);
      assert.deepEqual(attach(observed[0].runId), [{kind:'human_message',eventId:question.communicationEventId,joinId:null}]);
      assert.deepEqual(attach(observed[1].runId), [{kind:'coordination_join_satisfied',eventId:null,joinId}]);
      const times = store.sqlite.prepare(`
        SELECT previous.terminal_at AS questionTerminal, callback.created_at AS callbackClaimed,
          obligation.satisfied_communication_id AS finalId
        FROM scheduler_runs previous JOIN scheduler_runs callback ON callback.id=?
        JOIN required_reply_obligations obligation ON obligation.run_id=previous.id
        WHERE previous.id=? AND obligation.state='satisfied'
      `).all(observed[1].runId,observed[0].runId);
      assert.equal(times.length,1);
      assert(times[0].finalId);
      const callbackWaitMs = Date.parse(times[0].callbackClaimed)-Date.parse(times[0].questionTerminal);
      assert(callbackWaitMs>=0);
      t.diagnostic(JSON.stringify({callbackWaitMs,unrelatedRunStillActive:true,questionFinals:times.length}));
    } finally {
      releaseQuestion.resolve();
      f.sessions.get(unrelated.id)?.finish();
    }
  }, {schedulerMaxConcurrentRuns:2,storeFactory:dir=>store=new AgentStore(dir)});
});
