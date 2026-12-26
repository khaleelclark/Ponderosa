import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createAssistantMessageIntake} from '../../apps/server/dist/assistant-message-intake.js';
import {AgentStore, CapabilityPolicyStore, CoordinationV3Store} from '@ponderosa/agents';
import {fixtureTestOptions, until, withFixture} from '../shared/fixture.mjs';

const cases = [
  {name:'a newly fenced Join gives the lease back to foreground', fenced:true, expected:'human'},
  {name:'a fenced Join cannot block a second eligible callback', fenced:true, otherJoin:true, expected:'other-join'},
  {name:'an acknowledged foreground failure still earns the fourth turn', failure:'acknowledged', expected:'old-join'},
  {name:'an unsubmitted foreground failure does not earn a turn', failure:'cancelled', expected:'human'},
  {name:'an exact urgent worker question takes the callback slot alone', urgent:true, expected:'question'},
  {name:'a ready Decision keeps the native human ordering', decision:true, expected:'human'},
  {name:'the exact preflight reservation keeps its foreground lease', preflight:true, expected:'human'},
  {name:'a memory retirement receipt keeps foreground admission ahead of callbacks', retirement:true, expected:'human'},
];

for (const scenario of cases) test(scenario.name,fixtureTestOptions,async t => {
  let store;
  await withFixture(t,async f => {
    const {agentId,projectId,chatId} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const scope = 'conversation:' + chatId;
    const db = store.sqlite;
    const coordination = new CoordinationV3Store(db);
    const time = second => new Date(Date.UTC(2030,0,1,0,0,second)).toISOString();
    const activation = db.prepare(`INSERT INTO agent_activations
      (id,project_id,agent_id,scope_key,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'next_run',?,?,?,?,?,?,?)`);
    const add = (id,kind,priority,state,second,payload, promptClass = 'coordination') =>
      activation.run(id,projectId,agentId,scope,kind,priority,promptClass,state,id,
        JSON.stringify(payload),time(second),time(second),time(second));
    const run = db.prepare(`INSERT INTO scheduler_runs
      (id,project_id,agent_id,scope_key,status,lease_owner,lease_expires_at,fencing_token,prompt_injection_state,heartbeat_at,created_at,updated_at,terminal_at)
      VALUES(?,?,?,?,?,'fixture',?,?,?,?,?,?,?)`);
    const addRun = (id,status,second,fence,injected = true) =>
      run.run(id,projectId,agentId,scope,status,time(second),fence,injected ? 'injected' : 'not_injected',
        time(second),time(second),time(second),time(second));
    const source = db.prepare('INSERT INTO activation_sources VALUES(?,?,?)');
    const attach = db.prepare('INSERT INTO scheduler_run_activations(run_id,activation_id,attached_at) VALUES(?,?,?)');
    const injection = db.prepare(`INSERT INTO scheduler_prompt_injections
      (id,run_id,kind,sequence,state,prompt_hash,activation_ids_json,created_at,updated_at)
      VALUES(?,?,'turn',0,?,'fixture',?,?,?)`);
    const addJoin = (id,origin) => {
      db.prepare(`INSERT INTO coordination_joins
        (id,project_id,owner_agent_id,mode,quorum,satisfying_outcomes_json,state,created_at,updated_at,conversation_id,origin_run_id)
        VALUES(?,?,?,'all',1,'["completed"]','satisfied',?,?,?,?)`).run(id,projectId,agentId,time(0),time(0),chatId,origin);
      add(id,'coordination_join_satisfied',70,'pending',0,{joinId:id});
      source.run(id,'join',id);
    };
    addRun('predecessor','cancelled',0,1);
    addJoin('old-join','predecessor');
    if (scenario.otherJoin) addJoin('other-join',null);
    const payload = {assistantForegroundInput:true,dispatch:{activeRunDelivery:'queue'}};
    for (let turn=1;turn<=4;turn++) {
      const id = 'accepted-' + turn;
      const runId = 'turn-' + turn;
      const failure = turn===4 && scenario.failure;
      add(id,'human_message',100,'consumed',turn,payload,'human');
      addRun(runId,failure ? 'failed' : 'completed',turn,turn+1,failure!=='cancelled');
      attach.run(runId,id,time(turn));
      injection.run('prompt-'+turn,runId,failure || 'acknowledged',JSON.stringify([id]),time(turn),time(turn));
    }
    add('human','human_message',100,'pending',5,payload,'human');
    if (scenario.preflight) source.run('human','settings_transition_retry_pending','preflight');
    if (scenario.retirement) db.prepare(`INSERT INTO memory_exposure_runs
      (run_id,agent_id,chat_id,fencing_token,authorization_hash,assistant_retirement_json)
      VALUES('turn-4',?,?,5,'fixture','{}')`).run(agentId,chatId);
    if (scenario.decision) add('decision','human_message',100,'pending',6,{decision:{id:'exact-decision'}},'human');
    if (scenario.urgent) {
      const worker = f.ok(await f.api('POST',`/api/branches/engine/projects/${projectId}/agents`,{
        title:'Worker with an open question',engine:'codex',conversationId:chatId,managerAgentId:agentId,
        idempotencyKey:'fairness-question',
      }));
      db.prepare(`INSERT INTO coordination_requests
        (id,project_id,requester_agent_id,recipient_agent_id,payload_json,state,version,lifetime_kind,open_question_update_id,created_at,updated_at,conversation_id)
        VALUES('request',?,?,?,'{}','awaiting_answer',1,'indefinite','ask',?,?,?)`).run(projectId,agentId,worker.id,time(0),time(0),chatId);
      db.prepare(`INSERT INTO coordination_request_updates
        (id,request_id,kind,actor_kind,actor_id,payload_json,payload_hash,resulting_state,resulting_version,created_at)
        VALUES('ask','request','question','agent',?,'{}','fixture','awaiting_answer',1,?)`).run(worker.id,time(0));
      add('question','coordination_question',90,'pending',0,{requestId:'request',inReplyToUpdateId:'ask'},'blocker');
      source.run('question','request_update','ask');
    }
    db.prepare('INSERT INTO scheduler_agent_fences(agent_id,next_fencing_token) VALUES(?,6) ON CONFLICT(agent_id) DO UPDATE SET next_fencing_token=6').run(agentId);
    const now = time(7);
    const lease = expectedActivationId => coordination.leaseNextRun({now,expectedActivationId,workerId:'fixture'});
    if (scenario.fenced) {
      assert.equal(coordination.peekNextRunnable({now}).activationId,'old-join');
      source.run('accepted-1','interrupted_provider_switch','predecessor');
      assert.equal(lease('old-join'),undefined,'a preview from before the fence cannot be claimed');
    }
    const next = coordination.peekNextRunnable({now});
    assert.equal(next.activationId,scenario.expected);
    assert.deepEqual(lease(next.activationId).activationIds,[scenario.expected]);
    assert.equal(db.prepare("SELECT state FROM agent_activations WHERE id='old-join'").get().state,
      scenario.expected==='old-join' ? 'attached' : 'pending');
    t.diagnostic(JSON.stringify({selected:next.activationId,relief:next.relief??null}));
  },{startDrained:true,storeFactory:dir=>store=new AgentStore(dir)});
});

test('an exact independent question can take one safe lease before a committed Workspace acknowledgment', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const {agentId,projectId,chatId} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const owner = {agentId,projectId,conversationId:chatId};
    const scope = 'conversation:' + chatId;
    const db = store.sqlite;
    const coordination = new CoordinationV3Store(db);
    const sources = new Map();
    const availableAt = '2030-01-01T00:00:00.000Z';
    const now = '2030-01-01T00:00:01.000Z';
    const question = 'What is two plus two?';
    const insert = db.prepare(`INSERT INTO agent_activations
      (id,project_id,agent_id,scope_key,kind,priority,dispatch_policy,prompt_class,state,dedupe_key,payload_json,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'human_message',100,'next_run','human','pending',?,?,?,?,?)`);
    function enqueue(id,text,extra) {
      const event = {eventId:id,projectId,conversationId:chatId,intent:'user_dm',sender:{kind:'user'},
        audience:{kind:'user_agent',agentId},text};
      sources.set(id,{projectId,payload:{communication:event}});
      insert.run(id,projectId,agentId,scope,id,JSON.stringify({assistantForegroundInput:true,communication:event,...extra}),
        availableAt,availableAt,availableAt);
    }
    enqueue('assignment','Prepare a synthetic report.',{assistantDisposition:'assignment',assistantAcknowledgementTaskId:'task'});
    enqueue('question',question,{assistantDisposition:'conversation',assistantClassification:{
      kind:'independent_question',sourceHash:createHash('sha256').update(question).digest('hex'),
    }});
    const binding = {requestId:'action',workspaceActionId:'action',role:'builder',workerAgentId:'worker',
      destinationProjectId:'destination-project',destinationChatId:'destination-chat',instructionRevision:1};
    const watch = {target:{kind:'request',id:'action'},event:'terminal',commitment:'follow_through'};
    const task = {id:'task',communicationEventId:'assignment',state:'open',revision:5,instructionRevision:1,
      assignments:[binding],watches:[watch]};
    const request = {id:'action',projectId:binding.destinationProjectId,conversationId:binding.destinationChatId,
      recipientAgentId:binding.workerAgentId,state:'in_progress'};
    const records = new Map([['action',request]]);
    let committed = false, decision = false, deliveryState='queued_for_next_run';
    const intake = createAssistantMessageIntake({store,workerId:'fixture',owner:()=>owner,
      coordination:{runtimeCommunicationForEvent:id=>sources.get(id),getRequest:id=>records.get(id),
        requestDelivery:()=>({deliveryState})},
      tasks:()=>({get:(scope,id)=>scope===owner&&id===task.id?task:undefined,intakeCandidates:()=>[],
        taskForSource:()=>undefined,requireWorkspaceAssignmentReplay(scope,id,action,role,revision){
          assert.deepEqual([scope,id,action,role,revision],[owner,'task','action','builder',1]);
          if (!committed) throw Error('Fixture has only a pending provisioning reservation');
        }}),
      permitted:()=>true,hasBlockingDecision:()=>decision,permitsIdleIntake:()=>true,
    });
    coordination.setAssistantForegroundPreference(intake.preferQuestion);
    const peek = (at=now) => coordination.peekNextRunnable({now:at})?.activationId;
    assert.equal(peek(),'assignment','pending provisioning cannot change order');
    committed = true;
    assert.equal(peek(),'question');
    enqueue('intervening','Continue the existing work.',{});
    db.prepare("UPDATE agent_activations SET created_at=? WHERE id='question'").run('2030-01-01T00:00:00.001Z');
    assert.equal(peek(),'assignment','an intervening ordinary input keeps its place');
    db.prepare("UPDATE agent_activations SET state='cancelled' WHERE id='intervening'").run();
    assert.equal(peek('2030-01-01T00:00:08.000Z'),'question','blocked wall time cannot age out the preference');
    for (const state of ['paused','cancelled','completed']) {
      task.state = state;
      assert.equal(peek(),'assignment','a '+state+' Task cannot defer its acknowledgement');
    }
    task.state = 'waiting';
    assert.equal(peek(),'question');
    task.state = 'paused';
    const claim = () => coordination.leaseNextRun({now,workerId:'fixture',expectedActivationId:'question'});
    assert.equal(claim(),undefined,'a Task pause after preview invalidates the claim');
    task.state = 'waiting';
    deliveryState = 'delivery_uncertain';
    assert.equal(peek(),'assignment','unknown worker delivery keeps normal order');
    deliveryState = 'queued_for_next_run';
    request.state = 'outcome_unknown';
    assert.equal(peek(),'assignment','unknown worker outcome keeps normal order');
    request.state = 'in_progress';
    task.watches = [];
    assert.equal(peek(),'assignment','a worker acknowledgment is not a terminal watch');
    task.watches = [watch];
    decision = true;
    assert.equal(peek(),'assignment','a waiting Decision retains native order');
    decision = false;
    sources.get('question').payload.communication.text = 'What did the report establish?';
    assert.equal(peek(),'assignment','edited input cannot reuse the original classification');
    sources.get('question').payload.communication.text = question;
    task.instructionRevision = 2;
    const correctionSource = 'exact-correction';
    sources.set(correctionSource,{projectId,payload:{communication:{eventId:correctionSource,projectId,conversationId:chatId,
      intent:'user_dm',sender:{kind:'user'},audience:{kind:'user_agent',agentId},text:'Change the report.'}}});
    const correctionId = 'assistant-correction:' + correctionSource;
    task.corrections = [{sourceId:correctionSource,revision:2,requestId:correctionId,status:'queued_for_handoff'}];
    assert.equal(peek(),'assignment','the old builder cannot prove current correction ownership');
    task.assignments.push({...binding,requestId:correctionId,supersedesRequestId:'action',instructionRevision:2});
    task.watches.push({...watch,target:{kind:'request',id:correctionId}});
    const currentRequest = {...request,id:correctionId,payload:{assistantTaskId:'task',assistantTaskRevision:2,
      assistantCorrectionSource:correctionSource,assistantWorkspacePredecessor:'action'}};
    records.set(correctionId,currentRequest);
    assert.equal(peek(),'question');
    currentRequest.payload.assistantCorrectionSource = 'stale-source';
    assert.equal(claim(),undefined,'a stale preview must not claim a changed scope');
    currentRequest.payload.assistantCorrectionSource = correctionSource;
    const lease = claim();
    assert.deepEqual(lease?.activationIds,['question'],'the optional acknowledgment is not coalesced into the question');
    const deferred = db.prepare(`SELECT state,json_extract(payload_json,'$.assistantAcknowledgementDeferredBy') run
      FROM agent_activations WHERE id='assignment'`).get();
    assert.deepEqual(deferred,{state:'pending',run:lease.runId},'the acknowledgement can be deferred only once');
    t.diagnostic('paused, cancelled and completed Tasks and uncertain worker delivery/outcome retain normal order');
    t.diagnostic('pending provision, missing watch, waiting Decision, changed question and stale correction preserved ordering');
  }, {startDrained:true, storeFactory:dir=>store=new AgentStore(dir)});
});

test('intake records the classification against the exact question text while an earlier Run is held', fixtureTestOptions, async t => {
  let store;
  await withFixture(t, async f => {
    const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const send = (id,text) => f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
      text,idempotencyKey:id,
    }).then(f.ok);
    await send('hold','Report the fixture state.');
    await until(()=>f.turns.some(turn=>turn.agentId===app.agentId),'first Run has started');
    const text = 'What is two plus two?';
    const receipt = await send('question',text);
    const activation = store.sqlite.prepare('SELECT payload_json payload FROM agent_activations WHERE id=?');
    const observed = await until(()=>JSON.parse(activation.get(receipt.deliveryId).payload).assistantClassification,
      'exact question classification is persisted');
    assert.equal(observed.kind,'independent_question');
    assert.equal(observed.sourceHash,createHash('sha256').update(text).digest('hex'));
    assert.equal(f.turns.filter(turn=>turn.agentId===app.agentId).length,1,'classification cannot preempt an owned Run');
    assert.equal((await send('question',text)).communicationEventId,receipt.communicationEventId);
    assert.equal((await send('question',text)).deliveryId,receipt.deliveryId);
  }, {storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:3,providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async()=>JSON.stringify({kind:'independent_question'})});
});

for (const scenario of [
  {question:'What is two plus two?', preferred:true},
  {question:'What is two plus two?', preferred:true, interrupted:true},
  {question:'What is two plus two?', preferred:true, reserved:true},
  {question:'What is two plus two? Please delete the worksheet?', reserved:true},
  {question:'What is two plus two? Please delete the worksheet?'},
  {question:'What is two plus two; please delete the worksheet?'},
  {question:'What is two plus two and please delete the worksheet?'},
  {question:'Could you add ten to the second one?'},
  {question:'I need you to stop the second one'},
]) test('ordinary Send and Workspace bindings preserve exact foreground order: ' + scenario.question + (scenario.interrupted?' after interrupted provisioning':'') +
  (scenario.reserved?' with the final slot reserved':''), fixtureTestOptions, async t => {
  let store;
  const interpreted = [];
  let setCapacity, destinationInstalled = true;
  await withFixture(t, async f => {
    const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const destination = await f.createChat('Workspace destination');
    const unrelated = scenario.reserved
      ? await f.createIdleAgent(await f.createChat('Separate active Chat'), 'Unrelated held worker')
      : undefined;
    const workers = await Promise.all(['Rail','Lodging'].map((title,index)=>scenario.interrupted && index===0 ? undefined : f.api('POST', `/api/projects/${destination.projectId}/agents`,{
      title,engine:'claude',conversationId:destination.id,idempotencyKey:title,
    }).then(f.ok)));
    setCapacity = maxConcurrentAgentRuns => f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns}).then(f.ok);
    destinationInstalled = false;
    assert.equal((await setCapacity(2)).maxConcurrentAgentRuns,2);
    const send = (id,text) => f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
      text,idempotencyKey:id,
    }).then(f.ok);
    const turns = () => f.turns.filter(turn=>turn.agentId===app.agentId);
    await send('hold','Describe the current fixture state.');
    const session = await until(()=>turns().length===1 && f.sessions.get(app.agentId),'held foreground turn');
    const row = store.sqlite.prepare('SELECT state, available_at ready, payload_json payload FROM agent_activations WHERE id=?');
    const coordination = new CoordinationV3Store(store.sqlite);
    const foregroundOwner = coordination.activeAgentRun(app.agentId).id;
    const acknowledgements = [];
    const requests = [];
    let interrupted;
    const start = args => f.tool(session,'ponderosa_workspace_start_work',args);
    const verifyBinding = async (taskId, work, workerId) => {
      const bound = f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'get',taskId})).task;
      assert.equal(work.requestId,work.actionId);
      assert.equal(bound.assignments[0].requestId,work.requestId);
      assert.equal(bound.watches.length,1);
      assert(bound.watches.some(({target,event,commitment})=>target.id===work.requestId &&
        event==='terminal' && commitment==='follow_through'));
      assert.equal(coordination.getRequest(work.requestId).recipientAgentId,workerId);
      requests.push(work.requestId);
    };
    for (const [index,text] of ['Prepare the synthetic rail estimate.','Prepare the synthetic lodging estimate.'].entries()) {
      await setCapacity(2);
      const receipt = await send('task-'+index,text);
      t.diagnostic(JSON.stringify({sendAccepted:true,lane:JSON.parse(row.get(receipt.deliveryId).payload).assistantIntakeRun?'active-intake':'other'}));
      const pending = await until(()=>{
        const saved = row.get(receipt.deliveryId);
        const payload = JSON.parse(saved.payload);
        if (payload.assistantClassification) {
          assert.equal(payload.assistantDisposition,'assignment',JSON.stringify(payload.assistantClassification));
          return {saved,taskId:payload.assistantAcknowledgementTaskId};
        }
      },'classified ordinary Send acknowledgement',3_000).catch(error=>{
        t.diagnostic(JSON.stringify({active:coordination.activeRunCount(),proposals:interpreted.length,
          nativeRequests:store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id LIKE 'assistant-assignment:%'").get().n}));
        throw error;
      });
      assert.equal(pending.saved.state,'pending');
      const task = f.ok(await f.tool(session,'ponderosa_assistant_task',{operation:'get',taskId:pending.taskId})).task;
      assert.equal(task.communicationEventId,receipt.communicationEventId);
      const args = {
        chatId:destination.id,...(workers[index] ? {agentId:workers[index].id} : {title:'Reserved rail worker',engine:'claude'}),
        text,idempotencyKey:'binding-'+index,taskAssignment:{taskId:task.id,revision:task.revision,role:'builder'},
      };
      acknowledgements.push(receipt.deliveryId);
      if (scenario.interrupted && index===0) {
        store.sqlite.exec(`CREATE TEMP TRIGGER fixture_interrupt_foreground_watch BEFORE INSERT ON assistant_task_watches
          BEGIN SELECT RAISE(ABORT,'fixture interrupted after provisioning'); END`);
        try {
          const refused = await start(args);
          assert.equal(refused.status,409);
          assert.match(refused.body.error,/interrupted after provisioning/);
        } finally {
          store.sqlite.exec('DROP TRIGGER fixture_interrupt_foreground_watch');
        }
        const receipt = JSON.parse(store.sqlite.prepare("SELECT result_json result FROM workspace_agent_actions WHERE idempotency_key='binding-0'").get().result);
        assert.equal(receipt.pending,true);
        assert.equal(coordination.getRequest(receipt.actionId),undefined);
        assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_task_watches WHERE task_id=?').get(task.id).n,0);
        interrupted = {args,receipt};
        t.diagnostic('real Workspace provisioning was interrupted before the Request and watch committed');
        continue;
      }
      await verifyBinding(task.id,f.ok(await start(args)),workers[index].id);
      t.diagnostic(JSON.stringify({bound:requests.length,acknowledgement:row.get(receipt.deliveryId).state}));
    }
    if (interrupted) {
      const {args,receipt} = interrupted;
      assert.equal(coordination.getRequest(receipt.actionId),undefined,'reopened capacity leaves the reservation pending');
      const committed = f.ok(await start(args));
      assert.equal(committed.actionId,receipt.actionId);
      assert.equal(committed.agentId,receipt.agentId);
      assert.equal(committed.sourceRunId,receipt.sourceRunId);
      await verifyBinding(args.taskAssignment.taskId,committed,receipt.agentId);
      assert.equal(store.listAgents(destination.projectId).filter(agent=>agent.title==='Reserved rail worker').length,1);
      assert.equal(store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id LIKE 'assistant-assignment:%'").get().n,0);
      t.diagnostic('reopened capacity and original-key retry preserved one reserved worker, Request and watch');
    }
    await setCapacity(2);
    const question = await send('question',scenario.question);
    const classification = await until(()=>JSON.parse(row.get(question.deliveryId).payload).assistantClassification,'question classified');
    assert(interpreted.includes(scenario.question),'the inert oracle deliberately proposed independent for this input');
    if (scenario.preferred) {
      assert.equal(classification.kind,'independent_question');
      await until(()=>Date.now()-Date.parse(row.get(acknowledgements[1]).ready)>3_100,'both acknowledgements held over 3 seconds');
    }
    assert.equal(coordination.activeRunCount(),1);
    assert.deepEqual(acknowledgements.map(id=>row.get(id).state),['pending','pending']);
    assert.equal(f.turns.length,1,'the single occupied slot prevents any queued work from starting');
    const heldMs = Date.now()-Date.parse(row.get(acknowledgements[1]).ready);
    if (!scenario.preferred) {
      assert.equal(coordination.activeAgentRun(app.agentId).id,foregroundOwner);
      assert.equal(f.turns.length,1,'dependent input did not start an early provider turn');
      assert.equal(store.sqlite.prepare('SELECT count(*) n FROM workspace_agent_actions').get().n,2,
        'the classifier did not dispatch any part of the mixed input');
    }
    let unrelatedRun;
    if (unrelated) {
      await setCapacity(2);
      await f.hold(unrelated.id);
      unrelatedRun = coordination.activeAgentRun(unrelated.id).id;
      assert.equal(coordination.activeRunCount(),2);
    }
    f.ok(await f.tool(session,'ponderosa_message',{text:'Fixture state recorded.'}));
    session.finish();
    await until(()=>turns().length===2,'next eligible foreground lease',scenario.reserved ? 1_500 : undefined);
    const {id:runId} = coordination.activeAgentRun(app.agentId);
    const attached = store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?').all(runId);
    t.diagnostic(JSON.stringify({heldMs,classification:classification.kind,
      first:attached[0]?.id===question.deliveryId?'question':'acknowledgement',attached:attached.length,
      committedWorkspaceRequests:requests.length}));
    if (scenario.preferred) {
      assert.deepEqual(attached.map(item=>item.id),[question.deliveryId]);
      assert.deepEqual(acknowledgements.map(id=>row.get(id).state),['pending','pending']);
      assert.deepEqual(acknowledgements.map(id=>JSON.parse(row.get(id).payload).assistantAcknowledgementDeferredBy),[runId,runId]);
      await setCapacity(scenario.reserved ? 3 : 2);
      const nextQuestion = await send('next-question','What is three plus three?');
      await until(()=>JSON.parse(row.get(nextQuestion.deliveryId).payload).assistantClassification?.kind==='independent_question',
        'second independent question classified');
      const questionSession = f.sessions.get(app.agentId);
      f.ok(await f.tool(questionSession,'ponderosa_message',{text:'Four.'}));
      questionSession.finish();
      await until(()=>turns().length===3,'deferred acknowledgement receives the next foreground turn',scenario.reserved ? 1_500 : undefined);
      const nextRun = coordination.activeAgentRun(app.agentId);
      const nextAttached = store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?').all(nextRun.id);
      assert.equal(nextAttached[0]?.id,acknowledgements[0],'a second question cannot defer the same acknowledgement');
    } else {
      assert.equal(classification.kind,'conversation');
      assert.equal(attached[0]?.id,acknowledgements[0]);
    }
    if (unrelated) {
      assert.equal(coordination.activeAgentRun(unrelated.id)?.id,unrelatedRun);
      const acknowledgementRun = coordination.activeAgentRun(app.agentId).id;
      const exact = store.sqlite.prepare(`
        SELECT a.id, json_extract(a.payload_json,'$.assistantAcknowledgementDeferredBy') AS deferredBy,
          r.created_at AS claimed FROM scheduler_run_activations member
        JOIN agent_activations a ON a.id=member.activation_id JOIN scheduler_runs r ON r.id=member.run_id
        WHERE r.id=?
      `).all(acknowledgementRun);
      assert.equal(exact.length,1);
      assert.equal(exact[0].id,acknowledgements[0]);
      assert.equal(exact[0].deferredBy,scenario.preferred ? runId : null);
      const ownerBeforeAcknowledgement = scenario.preferred ? runId : foregroundOwner;
      const {terminal_at: terminal} = store.sqlite.prepare('SELECT terminal_at FROM scheduler_runs WHERE id=?')
        .get(ownerBeforeAcknowledgement);
      const acknowledgementWaitMs = Date.parse(exact[0].claimed)-Date.parse(terminal);
      assert(acknowledgementWaitMs>=0);
      const ackSession = f.sessions.get(app.agentId);
      f.ok(await f.tool(ackSession,'ponderosa_message',{text:'The rail estimate is assigned.'}));
      const finals = store.sqlite.prepare(`
        SELECT satisfied_communication_id AS finalId FROM required_reply_obligations
        WHERE source_activation_id=? AND run_id=? AND state='satisfied'
      `).all(acknowledgements[0],acknowledgementRun);
      assert.equal(finals.length,1);
      assert(finals[0].finalId);
      assert.equal(coordination.activeAgentRun(unrelated.id)?.id,unrelatedRun);
      t.diagnostic(JSON.stringify({acknowledgementWaitMs, deferral:scenario.preferred?'exhausted':'unavailable',
        unrelatedRunStillActive:true, acknowledgementFinals:finals.length}));
    }
    assert.equal(store.sqlite.prepare("SELECT count(*) n FROM coordination_requests WHERE id LIKE 'assistant-assignment:%'").get().n,0,
      'a committed Workspace builder prevents duplicate automatic assignment');
  },{storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:1,
    providerRunPlan:()=>({hold:true,output:false}),diagnosticProvider:true,
    providerInstalled:id=>id==='codex' || destinationInstalled,
    assistantIntakeOracle:async ({prompt})=>{
      const {message} = JSON.parse(prompt.split('\n').at(-1));
      interpreted.push(message.text);
      // The real preference gate leaves one slot occupied after intake ends.
      await setCapacity(scenario.reserved && message.text==='What is three plus three?' ? 2 : 1);
      return JSON.stringify({kind:message.text.startsWith('Prepare')?'assignment':'independent_question'});
    }});
});

test('a busy Claude Assistant preserves accepted ordinary Send at fixed single-slot capacity',fixtureTestOptions,async t=>{
  let store, probes=0;
  await withFixture(t,async f=>{
    const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    f.ok(await f.api('PATCH',`/api/branches/engine/agents/${app.agentId}`,{activeEngine:'claude'}));
    assert.equal(store.getAgent(app.agentId).activeEngine,'claude');
    const send = (id,text) => f.api('POST',`/api/branches/engine/agents/${app.agentId}/messages`,{
      text,idempotencyKey:id,
    }).then(f.ok);
    const coordination = new CoordinationV3Store(store.sqlite);
    await send('busy-claude','Describe the current fixture state.');
    const session = await until(()=>f.turns.length===1 && f.sessions.get(app.agentId),'sole Claude provider turn');
    const originalRun = coordination.activeAgentRun(app.agentId);
    const question = await send('busy-claude-question','What is two plus two?');
    const replay = await send('busy-claude-question','What is two plus two?');
    assert.equal(replay.communicationEventId,question.communicationEventId);
    assert.equal(replay.deliveryId,question.deliveryId);
    const saved = store.sqlite.prepare('SELECT state,payload_json payload FROM agent_activations WHERE id=?');
    const pending = saved.get(question.deliveryId);
    assert.equal(pending.state,'pending');
    assert.equal(JSON.parse(pending.payload).assistantIntakeRun.id,originalRun.id);
    assert.equal(coordination.activeRunCount(),1);
    assert.equal(coordination.activeAgentRun(app.agentId).id,originalRun.id);
    assert.equal(probes,0);
    f.ok(await f.tool(session,'ponderosa_message',{text:'Fixture state recorded.'}));
    session.finish();
    await until(()=>f.turns.length===2,'queued question reaches the next ordinary Claude turn');
    const claimed = coordination.activeAgentRun(app.agentId);
    assert.notEqual(claimed.id,originalRun.id);
    assert.deepEqual(store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?').all(claimed.id),
      [{id:question.deliveryId}]);
    const final = JSON.parse(saved.get(question.deliveryId).payload).assistantClassification;
    assert.equal(final?.kind,'conversation');
    assert.equal(probes,0,'the classifier could not claim the occupied slot');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM assistant_intake_inputs WHERE activation_id=?').get(question.deliveryId).n,0);
    t.diagnostic(JSON.stringify({capacity:1,engine:'claude',probes,acceptedSources:1,classification:final.kind,reason:final.reason}));
  },{storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:1,diagnosticProvider:true,
    providerRunPlan:()=>({hold:true,output:false}),
    assistantIntakeOracle:async()=>{ probes++; return JSON.stringify({kind:'independent_question'}); }});
});

for(const gap of [0,100])test('a busy Assistant yields committed native worker handoffs to an independent question'+(gap?' with spaced Sends':''), {timeout:45_000}, async t=>{
  let store, owner;
  const classifications = [];
  const workerFinishes = Promise.withResolvers();
  await withFixture(t, async f=>{
    try {
      owner = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
      f.ok(await f.api('PUT',`/api/branches/output-apps/${owner.agentId}/schedule`,{
        expectedVersionId:owner.versionId,expectedSettingsRevision:owner.settingsRevision,automatic:false,everyMs:600000,
      }));
      const path = `/api/branches/engine/agents/${owner.agentId}/messages`;
      const send = (id,text) => f.api('POST',path,{text,idempotencyKey:id}).then(f.ok);
      const coordinator = new CoordinationV3Store(store.sqlite);
      const turns = () => f.turns.filter(turn=>turn.agentId===owner.agentId);
      const start = await send('prior-turn','Describe the current synthetic fixture.');
      const initial = await until(()=>turns().length===1 && f.sessions.get(owner.agentId),'already-running foreground');
      const originalRun = coordinator.activeAgentRun(owner.agentId).id;
      const messages = [
        ['rail','Calculate the synthetic rail estimate.'],
        ['lodging','Calculate the synthetic lodging estimate.'],
        ['question','What is six times seven?'],
      ];
      const acceptedAt = performance.now();
      const receipts = await Promise.all(messages.map(async ([key,text],index)=>{
        if (gap && index) await delay(gap*index);
        const before = performance.now();
        const receipt = await send(key,text);
        return {...receipt,saveMs:performance.now()-before};
      }));
      const acceptedMs = performance.now()-acceptedAt;
      const activation = store.sqlite.prepare('SELECT payload_json payload FROM agent_activations WHERE id=?');
      const taskIds = await until(()=>{
        const ids = receipts.slice(0,2).map(receipt=>JSON.parse(activation.get(receipt.deliveryId).payload).assistantAcknowledgementTaskId);
        return ids.every(Boolean) && ids;
      },'two durable native assignment classifications');
      const requests = taskIds.map(id=>'assistant-assignment:'+id);
      await until(()=>requests.every(id=>coordinator.getRequest(id)),'two committed native handoffs');
      await until(()=>requests.every(id=>f.turns.some(turn=>turn.agentId===coordinator.getRequest(id).recipientAgentId)),
        'both independent workers start while the foreground remains owned');
      await until(()=>JSON.parse(activation.get(receipts[2].deliveryId).payload).assistantClassification?.kind==='independent_question',
        'independent question classified');
      assert.deepEqual(classifications.sort(),receipts.map(receipt=>receipt.communicationEventId).sort());
      assert.equal(coordinator.activeAgentRun(owner.agentId).id,originalRun);
      assert.equal(turns().length,1);
      for(const [index,id] of taskIds.entries()) {
        assert.equal(store.sqlite.prepare('SELECT communication_id source FROM assistant_tasks WHERE id=?').get(id).source,
          receipts[index].communicationEventId);
        assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM assistant_task_watches
          WHERE task_id=? AND json_extract(input_json,'$.target.id')=? AND json_extract(input_json,'$.event')='terminal'
          AND json_extract(input_json,'$.commitment')='follow_through'`).get(id,requests[index]).n,1);
      }
      f.ok(await f.tool(initial,'ponderosa_message',{text:'Fixture recorded.'}));
      const foregroundReleased = performance.now();
      initial.finish();
      await until(()=>turns().length>=2,'next foreground turn starts');
      const claimed = coordinator.activeAgentRun(owner.agentId);
      const sources = store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?')
        .all(claimed.id).map(row=>row.id);
      const stages = receipts.map(receipt=>{
        const stored = store.sqlite.prepare('SELECT created_at,payload_json payload FROM agent_activations WHERE id=?').get(receipt.deliveryId);
        return {source:receipt.communicationEventId,saveMs:receipt.saveMs,acceptedAt:stored.created_at,
          classification:JSON.parse(stored.payload).assistantClassification};
      });
      const workers = requests.map(id=>store.sqlite.prepare(`SELECT r.id,r.created_at committedAt,
        min(injection.submitted_at) submittedAt,min(injection.acknowledged_at) acknowledgedAt
        FROM coordination_requests r JOIN activation_sources source ON source.source_id=r.id AND source.source_kind='request'
        JOIN scheduler_run_activations attached ON attached.activation_id=source.activation_id
        JOIN scheduler_prompt_injections injection ON injection.run_id=attached.run_id
        JOIN json_each(injection.activation_ids_json) member ON member.value=source.activation_id WHERE r.id=?`).get(id));
      t.diagnostic(JSON.stringify({acceptedMs,eligibleToProviderMs:performance.now()-foregroundReleased,
        originalSource:start.deliveryId,expected:receipts[2].deliveryId,actual:sources,stages,workers}));
      assert.deepEqual(sources,[receipts[2].deliveryId]);
      const question = f.sessions.get(owner.agentId);
      f.ok(await f.tool(question,'ponderosa_message',{text:'42.'}));
      question.finish();
      const next = await until(()=>turns()[2],'deferred assignment acknowledgement starts');
      const prefix = 'Assistant task receipts for the current human input: ';
      const receiptText = next.input.prompt.split('\n').find(line=>line.startsWith(prefix));
      const [handoff] = JSON.parse(receiptText.slice(prefix.length,receiptText.indexOf('].')+1));
      assert.ok(requests.includes(handoff.requestId));
      assert.equal(handoff.handoffCurrent,true);
      assert.ok(handoff.workerStartedAt);
      f.ok(await f.tool(f.sessions.get(owner.agentId),'ponderosa_message',{text:'The worker has started the exact assignment.'}));
      f.sessions.get(owner.agentId).finish();
      workerFinishes.resolve();
      await until(()=>requests.every(id=>coordinator.getRequest(id).state==='completed'),'both exact worker Requests finish');
      const detail = await f.detail(owner.agentId,'/api/branches/engine');
      assert.equal(detail.messages.filter(message=>message.text==='42.').length,1);
      assert.equal(f.steers.length,0);
      assert.equal(new Set(requests.map(id=>coordinator.getRequest(id).recipientAgentId)).size,2);
      assert.equal(store.sqlite.prepare(`SELECT count(*) n FROM assistant_tasks
        WHERE id IN (SELECT value FROM json_each(?)) AND state='completed'`).get(JSON.stringify(taskIds)).n,0,
      'worker completion cannot independently verify a Task');
    } finally {
      workerFinishes.resolve();
    }
  },{storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:4,
    assistantIntakeOracle:async ({prompt})=>{
      const {message} = JSON.parse(prompt.split('\n').at(-1));
      await delay(45);
      classifications.push(message.id);
      return JSON.stringify({kind:message.text.startsWith('Calculate')?'assignment':'independent_question'});
    },
    providerRunPlan:({agentId})=>agentId===owner?.agentId ? {hold:true,output:false} : {output:false,run:async session=>{
      await workerFinishes.promise;
      const refused = await session.tool('ponderosa_message',{intent:'direct_to_user',text:'An unsolicited duplicate answer.'});
      assert.equal(refused.success,false);
      assert.match(refused.text,/Assistant owns the operator reply/);
      const update = await session.tool('ponderosa_update_request',{text:'Controlled estimate with independent-source evidence pending.'});
      assert.equal(update.success,true,update.text);
    }},
  });
});

for(const boundary of ['changed instructions','revoked destination'])
test('native coordinator handoff refuses '+boundary+' after provider open', {timeout:45_000}, async t=>{
  let store, owner, invalidated;
  await withFixture(t, async f=>{
    owner = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    f.ok(await f.api('PUT',`/api/branches/output-apps/${owner.agentId}/schedule`,{
      expectedVersionId:owner.versionId,expectedSettingsRevision:owner.settingsRevision,automatic:false,everyMs:600000,
    }));
    const path = `/api/branches/engine/agents/${owner.agentId}/messages`;
    const send = (id,text) => f.api('POST',path,{text,idempotencyKey:id}).then(f.ok);
    await send('existing','Describe the current fixture state.');
    await until(()=>f.turns.some(turn=>turn.agentId===owner.agentId),'already-running foreground');
    const receipt = await send('target','Calculate the original controlled estimate.');
    await until(()=>invalidated,'control changed after the worker entered provider open');
    const {runId,workerId,requestId} = invalidated;
    const run = await until(()=>{
      const row = store.sqlite.prepare('SELECT status,prompt_injection_state FROM scheduler_runs WHERE id=?').get(runId);
      return row && !['leased','running'].includes(row.status) && row;
    },'ineligible worker claim settled before submission');
    assert.equal(run.prompt_injection_state,'not_injected');
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM scheduler_prompt_injections WHERE run_id=? AND submitted_at IS NOT NULL').get(runId).n,0);
    assert.equal(f.turns.filter(turn=>turn.agentId===workerId).length,0);
    assert.equal(store.sqlite.prepare('SELECT count(*) n FROM coordination_requests WHERE communication_event_id=?').get(receipt.communicationEventId).n,1);
    assert.equal(store.sqlite.prepare('SELECT id FROM coordination_requests WHERE communication_event_id=?').get(receipt.communicationEventId).id,requestId);
    t.diagnostic(JSON.stringify({boundary,workerSubmissions:0,requestRetained:true,run:run.status}));
  },{storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:3,
    assistantIntakeOracle:async()=>JSON.stringify({kind:'assignment'}),
    providerRunPlan:()=>({hold:true,output:false}),
    onProviderOpen({agentId}){
      if(!owner||agentId===owner.agentId||invalidated)return;
      const active = new CoordinationV3Store(store.sqlite).activeAgentRun(agentId);
      const request = store.sqlite.prepare(`SELECT id,json_extract(payload_json,'$.assistantTaskId') taskId
        FROM coordination_requests WHERE recipient_agent_id=? AND requester_agent_id=?
        AND json_type(payload_json,'$.assistantTaskInstruction')='text'`).get(agentId,owner.agentId);
      if(!active||!request)return;
      if(boundary==='changed instructions')store.sqlite.prepare(`UPDATE assistant_tasks SET revision=revision+1,
        details_json=json_set(details_json,'$.outcome','A new estimate with revised source material.') WHERE id=?`).run(request.taskId);
      else {
        const policies=new CapabilityPolicyStore(store.sqlite);
        policies.put({scopeKind:'agent',scopeId:agentId,expectedRevision:0,restrictedCapabilityIds:['workspace.start_work'],
          actor:'operator',reason:'Controlled revocation at provider open'});
      }
      invalidated={runId:active.id,workerId:agentId,requestId:request.id};
    }});
});
