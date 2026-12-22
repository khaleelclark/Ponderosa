import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {withFixture, until} from '../shared/fixture.mjs';

const amberLabel = 'AMBER-AUDIT-TASK';
const indigoLabel = 'INDIGO-AUDIT-TASK';
const amberOutcome = amberLabel+' — verify (173 × 29) + 4';
const indigoOutcome = indigoLabel+' — verify (211 × 31) + 7';

const invalidSelections = new Map([
  ['out of range','Option 99'],
  ['malformed ordinal','Option 2st'],
  ['unmatched label','Option Purple'],
]);
for (const scenario of ['legacy answer', 'legacy unrelated assignment', 'short label', 'abbreviation', 'duplicate label', 'changed revision', 'retired choice', ...invalidSelections.keys(), 'coalesced before question', 'coalesced terminal only', 'coalesced early same-run reply', 'coalesced early pending recovery', 'coalesced wrong recovery lineage', 'superseding sibling', 'unrelated question', 'unrelated assignment', 'pre-answer restart'])
test(`Assistant correction choices bind the saved instruction and target revision (${scenario})`, {timeout:30000}, async t => {
  let store, assistantId;
  let restarted = false;
  const coalesced = scenario.startsWith('coalesced ');
  await withFixture(t, async f => {
    const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    assistantId = app.agentId;
    f.ok(await f.api('PUT',`/api/branches/output-apps/${app.agentId}/schedule`,{
      expectedVersionId:app.versionId,expectedSettingsRevision:app.settingsRevision,automatic:false,everyMs:600_000,
    }));
    f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:6}));
    const path = '/api/branches/assistant/tasks';
    const headers = {'x-ponderosa-assistant':app.agentId};
    const assign = async text => f.ok(await f.api('POST',path,{text,idempotencyKey:randomUUID()},headers)).task;
    const read = async () => f.ok(await f.api('GET',path,undefined,headers)).tasks;
    const say = async text => f.ok(await f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,
      {text,idempotencyKey:randomUUID()})).communicationEventId;
    const turn = async source => {
      await until(()=>f.turns.some(turn=>turn.agentId===app.agentId && turn.input.prompt.includes(source)),'exact foreground input');
      return f.sessions.get(app.agentId);
    };
    const call = (session, patch) => session.tool('ponderosa_assistant_task',patch);
    const message = (session, body) => f.tool(session,'ponderosa_message',body);
    const create = (session, communicationEventId, outcome) => f.tool(session,'ponderosa_assistant_task',{
      operation:'create', assignment:{communicationEventId,outcome,acceptanceCriteria:['Report the result.']},
    });
    const allowAssignment = async (session, sourceId, outcome) => {
      const {task} = f.ok(await create(session,sourceId,outcome));
      assert.equal(task.communicationEventId,sourceId);
      assert.equal(f.ok(await create(session,sourceId,outcome)).task.id,task.id);
      assert.equal((await read()).filter(item=>item.id===task.id).length,1);
    };
    const heldSource = await say('What is on my agenda?');
    const held = await turn(heldSource);
    const amber = await assign(amberOutcome);
    const indigo = await assign(indigoOutcome);
    await until(()=>f.turns.filter(turn=>turn.agentId!==app.agentId).length>=2,'both original workers');
    const instruction = 'Use 716 for that one.';
    const source = await say(instruction);
    const wrongRecoveryLineage=scenario==='coalesced wrong recovery lineage';
    const earlyChoice=scenario.startsWith('coalesced early ');
    const pendingRecovery=scenario==='coalesced early pending recovery';
    const terminalOnly=scenario==='coalesced terminal only' || pendingRecovery || wrongRecoveryLineage;
    const sibling=scenario==='coalesced before question' || earlyChoice || terminalOnly ? await say('What is 7 times 8?') : scenario==='superseding sibling' ? await say('Use 720 instead.') : undefined;
    if(sibling) await until(()=> {
      const rows=store.sqlite.prepare(`SELECT json_extract(payload_json,'$.assistantClassification') classified
        FROM agent_activations WHERE json_extract(payload_json,'$.communication.eventId') IN (?,?)`).all(source,sibling);
      return rows.length===2 && rows.every(r=>r.classified);
    },'both classifications ready before lease');
    // Remove per-send fixture scheduling hints so both saved inputs can share a lease.
    if(sibling) store.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,
      '$.dispatch.activeRunDelivery','$.dispatch.engine','$.dispatch.model','$.dispatch.effort','$.dispatch.speed')
      WHERE json_extract(payload_json,'$.communication.eventId') IN (?,?)`).run(source,sibling);
    f.ok(await message(held,{text:'Your two tasks are running.'}));
    held.finish();
    const questionRun = await turn(source);
    const choice = (task,label) => ({taskId:task.id,revision:task.revision,label});
    const choices = [choice(amber,amberLabel),choice(indigo,indigoLabel)];
    const initial = scenario === 'duplicate label'
      ? [choice(amber,'Calculation'),choice(indigo,'calculation.')] : choices;
    const question = {text:'Which task should change?',assistantCorrectionSourceEventId:source,assistantCorrectionChoices:initial};
    assert.equal((await message(questionRun,{...question,assistantCorrectionChoices:[
      choice({id:randomUUID(),revision:0},'Foreign'),initial[1],
    ]})).status,409);
    assert.equal((await message(questionRun,{...question,assistantCorrectionChoices:[
      {...initial[0],revision:initial[0].revision+1},initial[1],
    ]})).status,409);
    const published = f.ok(await message(questionRun,question));
    const publication = store.getCommunicationEvent(app.projectId,published.eventId);
    assert.match(publication.text,/1\. .+\n2\. .+/);
    const stored = store.sqlite.prepare("SELECT payload_json FROM runtime_communications WHERE id=?").get(published.eventId);
    assert.deepEqual(JSON.parse(stored.payload_json).assistantCorrectionChoices,initial);
    assert.equal(f.ok(await message(questionRun,question)).eventId,published.eventId);
    if (scenario.startsWith('legacy ')) {
      store.sqlite.prepare(`UPDATE runtime_communications
        SET payload_json=json_remove(payload_json,'$.assistantCorrectionChoices','$.assistantCorrectionPromptId')
        WHERE id=?`).run(published.eventId);
    }
    let earlyAnswer;
    if(sibling){
      const coordination = new CoordinationV3Store(store.sqlite);
      const read=()=>store.sqlite.prepare(`SELECT json_extract(a.payload_json,'$.communication.eventId') source, o.run_id run,
        a.id activation, o.state, o.satisfied_communication_id receipt
        FROM required_reply_obligations o JOIN agent_activations a ON a.id=o.source_activation_id
        WHERE json_extract(a.payload_json,'$.communication.eventId') IN (?,?) ORDER BY source`).all(source,sibling);
      const partial=read();
      assert.equal(partial.length,2);
      const bound=partial.find(row=>row.source===source), unanswered=partial.find(row=>row.source===sibling);
      assert.equal(bound.run,unanswered.run,'both accepted inputs share the native Run');
      assert.equal(bound.receipt,published.eventId);
      assert.equal(unanswered.state,'pending');
      const prompt=coordination.latestAcknowledgedPromptInjection(bound.run);
      assert.equal(JSON.parse(stored.payload_json).assistantCorrectionPromptId,prompt.id);
      assert.deepEqual(coordination.activationIdsForInjection(prompt.id,bound.run).sort(),
        [bound.activation,unanswered.activation].sort(),'the exact acknowledged prompt contains both inputs');
      assert.equal(f.ok(await message(questionRun,question)).eventId,published.eventId);
      assert.deepEqual(read(),partial,'typed replay leaves the sibling pending');

      if(!coalesced){
        const answer=f.ok(await message(questionRun,{text:'7 times 8 is 56.'}));
        assert.equal(read().find(row=>row.source===sibling).receipt,answer.eventId);
        assert.equal(f.ok(await message(questionRun,question)).eventId,published.eventId);
      }else{
        const turn = f.turns.find(turn=>turn.agentId===app.agentId &&
          turn.input.prompt.includes(source) && turn.input.prompt.includes(sibling));
        assert.ok(turn);
        const text = 'Native trailing answer: 7 times 8 is 56.';
        const delta = {type:'response_text',phase:'final_answer',itemId:'coalesced-final',providerTurnId:turn.turnId};
        const barrier = 'Controlled coalesced response events consumed.';
        questionRun.events.push({...delta,kind:'start',text:''});
        questionRun.events.push({...delta,kind:'delta',text});
        questionRun.events.push({type:'reasoning',delta:barrier});
        await until(()=>store.readEvents(app.agentId).some(row=>row.event.type==='reasoning'&&row.event.delta===barrier),
          'host consumes both native response events while the sibling is pending');
        const replyEvents=()=>store.readEvents(app.agentId).filter(row=>row.event.type==='voice_reply'&&row.event.reply.runId===bound.run);
        assert.equal(replyEvents().length,0,'coalesced input cannot start a native preview');
        for(const input of [source,sibling]){
          const path=`/api/branches/engine/conversations/${app.chatId}/reply-streams/${encodeURIComponent(input)}/${app.agentId}`;
          const status=f.ok(await f.api('GET',path));
          assert.equal(status.runId,bound.run);
          assert.equal(status.reply,undefined);
        }

        if(earlyChoice)earlyAnswer=await say('indigo-audit-task.');
        const separate=terminalOnly ? undefined : f.ok(await message(questionRun,{text:'7 times 8 is 56.'}));
        if(separate){
          const receipt=coordination.runtimeCommunication(separate.eventId);
          assert.deepEqual(receipt.payload.requiredReplySourceActivationIds,[unanswered.activation]);
          assert.equal(read().find(row=>row.source===sibling).receipt,separate.eventId);
        }
        questionRun.finish({providerTurnId:turn.turnId,text});
        await until(()=>store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(bound.run)?.status==='completed',
          'original coalesced Run completed with verified native terminal output');
        assert.equal(replyEvents().length,0,'terminal fallback cannot create a native text stream');
        const completed=read();
        assert.deepEqual(completed.find(row=>row.source===source),bound);
        const after=completed.find(row=>row.source===sibling);
        const recoveries=store.sqlite.prepare(`SELECT id, json_extract(payload_json,'$.requiredReplyRecovery.sourceActivationId') source
          FROM agent_activations WHERE kind='required_reply_recovery'
          AND json_extract(payload_json,'$.requiredReplyRecovery.sourceRunId')=?`).all(bound.run);
        if(terminalOnly){
          assert.ok(['recovery_pending','superseded'].includes(after.state));
          assert.equal(after.receipt,null);
          assert.deepEqual(recoveries.map(row=>row.source),[unanswered.activation]);
        }else{
          assert.equal(after.state,'satisfied');
          assert.equal(after.receipt,separate.eventId);
          assert.deepEqual(recoveries,[]);
        }
        const replies=(await f.detail(app.agentId,'/api/branches/engine')).messages
          .filter(row=>row.executionId===bound.run&&row.role==='assistant');
        assert.deepEqual(replies.map(row=>row.communicationEventId).sort(),
          [published.eventId,...(separate?[separate.eventId]:[])].sort(),'only exact explicit receipts are canonical');
        t.diagnostic(JSON.stringify({scenario,prompt:prompt.id,partial,completed,recoveries,nativeStreamEvents:replyEvents().length}));
        if(terminalOnly && !pendingRecovery){
          const recovery=await until(()=>{
            const run=coordination.activeAgentRun(app.agentId);
            const injection=run&&coordination.latestAcknowledgedPromptInjection(run.id);
            return injection&&coordination.activationIdsForInjection(injection.id,run.id).includes(recoveries[0].id) && {run,injection};
          },'only the unanswered sibling enters an acknowledged recovery Run');
          assert.deepEqual(coordination.activationIdsForInjection(recovery.injection.id,recovery.run.id),[recoveries[0].id]);
          const recoverySession=f.sessions.get(app.agentId);
          const answer=f.ok(await message(recoverySession,{text:'Recovered sibling answer: 56.'}));
          assert.equal(coordination.requiredReplyObligationsForRun(recovery.run.id)
            .find(row=>row.sourceActivationId===recoveries[0].id).satisfiedCommunicationId,answer.eventId);
          assert.deepEqual(read().find(row=>row.source===source),bound);
          if(wrongRecoveryLineage){
            // Keep the successor and its published receipt intact while breaking the link to the original obligation.
            assert.equal(store.sqlite.prepare(`UPDATE activation_sources SET source_id=?
              WHERE activation_id=? AND source_kind='required_reply'`).run(bound.run+':'+bound.activation,recoveries[0].id).changes,1);
          }
          recoverySession.finish();
        }
      }
    }
    const holdForIntake = scenario==='short label' || invalidSelections.has(scenario);
    if (!holdForIntake && !coalesced) questionRun.finish();
    if (scenario==='pre-answer restart') {
      await f.settled(app.agentId,[],'/api/branches/engine');
      restarted = true;
      await f.reopen();
      assert.equal(store.getCommunicationEvent(app.projectId,published.eventId).text,publication.text);
    }

    let indigoRevision = indigo.revision;
    if (scenario === 'changed revision') {
      // Model a competing authorized revision committed before the choice arrives.
      store.sqlite.prepare("UPDATE assistant_tasks SET revision=revision+1 WHERE id=?").run(indigo.id);
      indigoRevision++;
    }
    if (scenario === 'retired choice') {
      store.sqlite.prepare("UPDATE assistant_tasks SET state='cancelled',revision=revision+1 WHERE id=?").run(indigo.id);
      indigoRevision++;
    }
    const unrelatedAssignment = 'Compile the independent desk-supply inventory.';
    const answer = earlyAnswer ?? await say(scenario==='legacy answer' ? indigoOutcome :
      scenario.endsWith('unrelated assignment') ? unrelatedAssignment : scenario==='duplicate label' ? 'Calculation' :
      scenario==='abbreviation' ? 'Indi' : scenario==='unrelated question' ? 'What is 9 times 3?' :
      invalidSelections.get(scenario) ?? 'indigo-audit-task.');
    if (holdForIntake) {
      const classification = store.sqlite.prepare(`SELECT json_extract(payload_json,'$.assistantClassification.reason') reason
        FROM agent_activations WHERE agent_id=? AND json_extract(payload_json,'$.communication.eventId')=?`);
      const row = await until(()=>{
        const row = classification.get(app.agentId,answer);
        return row?.reason && row;
      },'choice bypasses advisory assignment intake');
      assert.equal(row.reason,'foreground_control');
    }
    if (scenario === 'short label' || scenario === 'abbreviation') {
      // Insert an independently created task without adding a competing human turn to this Chat.
      store.sqlite.prepare(`INSERT INTO assistant_tasks
        (id,project_id,conversation_id,agent_id,communication_id,authored_json,details_json,state,created_at,updated_at)
        SELECT ?,project_id,conversation_id,agent_id,?,authored_json,json_set(details_json,'$.outcome',?),'open',created_at,updated_at
        FROM assistant_tasks WHERE id=?`).run(randomUUID(),randomUUID(),indigoLabel+' — newly added similar task',indigo.id);
      // A change to the display name cannot redirect a previously offered choice.
      store.sqlite.prepare("UPDATE assistant_tasks SET details_json=json_set(details_json,'$.outcome',?) WHERE id=?")
        .run('Retitled calculation',indigo.id);
    }
    if (holdForIntake) questionRun.finish();
    let answerRun = await turn(answer);
    let answerId = answer;
    const correction = {operation:'correct',taskId:indigo.id,revision:indigoRevision,sourceEventId:source};
    if (scenario.endsWith('unrelated assignment')) {
      await allowAssignment(answerRun,answer,unrelatedAssignment);
      assert.equal((await read()).find(item=>item.id===indigo.id).revision,indigo.revision);
      return;
    }
    if (scenario==='legacy answer') {
      const tryAssignment = () => create(answerRun,answer,'Treat the answer as new work.');
      assert.equal((await tryAssignment()).status,409);
      const receipt = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',correction));
      assert.equal(receipt.correction.resolution.answerId,answer);
      const replay = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',correction));
      assert.equal(replay.replayed,true);
      assert.equal(replay.correction.requestId,receipt.correction.requestId);
      assert.equal(replay.correction.revision,receipt.correction.revision);
      assert.deepEqual(replay.correction.resolution,receipt.correction.resolution);
      assert.equal((await tryAssignment()).status,409);
      // The consumed answer stays bound even after the live title no longer matches.
      store.sqlite.prepare("UPDATE assistant_tasks SET details_json=json_set(details_json,'$.outcome',?) WHERE id=?")
        .run('Retitled calculation',indigo.id);
      assert.equal((await tryAssignment()).status,409);
      assert.equal(store.sqlite.prepare('SELECT 1 FROM assistant_tasks WHERE communication_id=?').get(answer),undefined);
      return;
    }
    if (wrongRecoveryLineage) {
      const refused = await call(answerRun,correction);
      assert.equal(refused.success,false);
      assert.equal(JSON.parse(refused.text).statusCode,403);
      assert.equal((await read()).find(task=>task.id===indigo.id).revision,indigo.revision);
      assert.equal(store.sqlite.prepare('SELECT 1 FROM coordination_requests WHERE id=?').get('assistant-correction:'+source),undefined);
      return;
    }
    if (earlyChoice || terminalOnly || scenario==='out of range' || scenario==='abbreviation') {
      for (let attempt=0;attempt<2;attempt++) {
        const denied = await create(answerRun,answer,'Treat the answer as new work.');
        assert.equal(denied.status,409);
        assert.match(denied.body.error,/task choice/);
      }
      assert.equal(store.sqlite.prepare('SELECT 1 FROM assistant_tasks WHERE communication_id=?').get(answer),undefined);
    }
    if (scenario!=='superseding sibling') {
      assert.equal((await call(answerRun,{...correction,sourceEventId:answer})).success,false);
    }
    if (scenario==='superseding sibling' || scenario==='unrelated question') {
      assert.equal((await call(answerRun,correction)).success,false);
      assert.equal((await message(answerRun,{...question,assistantCorrectionAnswerEventId:answer})).status,409);
      assert.equal((await read()).find(task=>task.id===indigo.id).revision,indigo.revision);
      return;
    }
    assert.equal((await call(answerRun,{...correction,taskId:amber.id,revision:amber.revision})).success,false);
    if (scenario === 'retired choice') {
      assert.equal((await call(answerRun,correction)).success,false);
      assert.equal((await read()).find(({id})=>id===indigo.id).revision,indigoRevision);
      assert.equal((await read()).find(({id})=>id===amber.id).revision,amber.revision);
      assert.equal(store.sqlite.prepare('SELECT 1 FROM coordination_requests WHERE id=?').get('assistant-correction:'+source),undefined);
      return;
    }
    if (scenario === 'changed revision' || scenario === 'duplicate label' || invalidSelections.has(scenario)) {
      const unresolved = await call(answerRun,correction);
      assert.equal(unresolved.success,false);
      if (scenario==='changed revision') assert.match(unresolved.text,/offered task revision changed/);
      assert.equal((await read()).find(({id})=>id===indigo.id).revision,indigoRevision);
      assert.equal((await message(answerRun,{...question,assistantCorrectionAnswerEventId:randomUUID()})).status,409);
      f.ok(await message(answerRun,{
        ...question,text:'Which calculation should I update?',
        assistantCorrectionAnswerEventId:answer,
        assistantCorrectionChoices:[choices[0],choice({...indigo,revision:indigoRevision},indigoLabel)],
      }));
      answerRun.finish();
      answerId = await say('The second one.');
      answerRun = await turn(answerId);
      assert.equal((await call(answerRun,{...correction,sourceEventId:answerId})).success,false);
    }
    if(pendingRecovery){
      const pending=store.sqlite.prepare(`SELECT original.state FROM required_reply_obligations original
        JOIN agent_activations sibling ON sibling.id=original.source_activation_id
        WHERE json_extract(sibling.payload_json,'$.communication.eventId')=?`).get(sibling);
      assert.equal(pending.state,'recovery_pending');
    }
    const applied = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',correction));
    assert.equal(applied.correction.revision,indigoRevision+1);
    assert.equal(applied.correction.sourceId,source);
    assert.equal(applied.correction.resolution.answerId,answerId);
    if(coalesced)assert.equal(applied.correction.resolution.questionId,published.eventId);
    const retried = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',correction));
    assert.equal(retried.replayed,true);
    assert.deepEqual(retried.correction.resolution,applied.correction.resolution);
    assert.equal(retried.correction.requestId,applied.correction.requestId);
    assert.equal(retried.correction.revision,applied.correction.revision);
    if(earlyChoice){
      assert.equal((await create(answerRun,answer,'Treat the answer as new work.')).status,409);
      assert.equal((await call(answerRun,{...correction,revision:applied.correction.revision,sourceEventId:answer})).success,false);
      assert.equal(store.sqlite.prepare('SELECT 1 FROM assistant_tasks WHERE communication_id=?').get(answer),undefined);
    }
    const requests = store.sqlite.prepare('SELECT payload_json,recipient_agent_id FROM coordination_requests WHERE id=?')
      .all(applied.correction.requestId);
    const originalWorker = store.sqlite.prepare('SELECT recipient_agent_id FROM coordination_requests WHERE id=?')
      .get('assistant-assignment:'+indigo.id);
    assert.equal(requests[0]?.recipient_agent_id,originalWorker.recipient_agent_id);
    assert.equal(requests.length,1);
    const handoff = JSON.parse(requests[0].payload_json);
    assert.equal(handoff.assistantTaskId,indigo.id);
    assert.equal(handoff.assistantTaskRevision,indigoRevision+1);
    assert.ok(handoff.text.endsWith('Correction: '+instruction));
    if(coalesced)t.diagnostic(JSON.stringify({resolution:applied.correction.resolution,
      requestId:applied.correction.requestId,revision:applied.correction.revision}));
    assert.equal((await read()).find(({id})=>id===amber.id).revision,amber.revision);
    if (scenario==='abbreviation') {
      f.ok(await message(answerRun,{text:'I sent the correction to the assigned worker.'}));
      answerRun.finish();
      const newSource = await say(unrelatedAssignment);
      await allowAssignment(await turn(newSource),newSource,unrelatedAssignment);
    }
    if (scenario === 'short label') {
      const workerId = originalWorker.recipient_agent_id;
      const coordination = new CoordinationV3Store(store.sqlite);
      const injection = await until(()=>{
        const run = coordination.activeAgentRun(workerId);
        const prompt = run && coordination.latestAcknowledgedPromptInjection(run.id);
        return prompt?.kind==='steer' && f.steers.some(steer=>steer.agentId===workerId &&
          steer.input.prompt.includes(applied.correction.requestId)) && prompt;
      },'exact revision reaches the active worker');
      const worker = f.sessions.get(workerId);
      const resultText = 'Corrected result uses 716.';
      f.ok(await f.tool(worker,'ponderosa_update_request',{
        requestId:applied.correction.requestId,text:resultText,steeringInjectionId:injection.id,
      }));
      worker.finish();
      const reviewer = store.createAgent(app.projectId,{
        title:'Independent fixture reviewer',engine:'codex',conversationId:app.chatId,managerAgentId:app.agentId,
      });
      const {receipt} = f.ok(await f.tool(answerRun,'ponderosa_assistant_task',{
        operation:'reviewCorrection',taskId:indigo.id,revision:applied.correction.revision,reviewerAgentId:reviewer.id,
      }));
      const review = await until(()=>f.turns.find(turn=>turn.agentId===reviewer.id && turn.input.prompt.includes(receipt.reviewRequestId)),
        'independent review of the exact correction');
      assert.match(review.input.prompt,/Corrected result uses 716\./);
      const reviewRequest = store.sqlite.prepare('SELECT payload_json FROM coordination_requests WHERE id=?').get(receipt.reviewRequestId);
      const reviewPayload = JSON.parse(reviewRequest.payload_json);
      assert.equal(reviewPayload.reviewedRequestId,applied.correction.requestId);
      assert.equal(reviewPayload.assistantTaskRevision,applied.correction.revision);
      const reviewRun = f.sessions.get(reviewer.id);
      f.ok(await f.tool(reviewRun,'ponderosa_update_request',{text:'{"accepted":true}'}));
      reviewRun.finish();
    }
  }, {
    storeFactory:dir=>(store=new AgentStore(dir)),
    supportsVoiceReplyStream:coalesced,
    // Restart can wake interrupted-worker callbacks before the answer. Allow
    // those controlled background turns to settle without a human reply.
    providerRunPlan:({agentId,input}) => restarted && agentId===assistantId && !input.prompt.includes('indigo-audit-task.')
      ? {run:async()=>{}} : {hold:true},
    assistantIntakeOracle:async ({prompt}) => JSON.stringify({
      kind:['indigo-audit-task.',...invalidSelections.values()].includes(JSON.parse(prompt.split('\n').at(-1)).message.text)
        ? 'assignment' : 'conversation',
    }),
  });
});
