import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {createAssistantMessageIntake} from '../../apps/server/dist/assistant-message-intake.js';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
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
  {question:'What is two plus two? Please delete the worksheet?'},
  {question:'What is two plus two; please delete the worksheet?'},
  {question:'What is two plus two and please delete the worksheet?'},
  {question:'Could you add ten to the second one?'},
  {question:'I need you to stop the second one'},
]) test('ordinary Send and Workspace bindings preserve exact foreground order: ' + scenario.question + (scenario.interrupted?' after interrupted provisioning':''), fixtureTestOptions, async t => {
  let store;
  const interpreted = [];
  let setCapacity, destinationInstalled = true;
  await withFixture(t, async f => {
    const {app} = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true}));
    const destination = await f.createChat('Workspace destination');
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
    f.ok(await f.tool(session,'ponderosa_message',{text:'Fixture state recorded.'}));
    session.finish();
    await until(()=>turns().length===2,'next eligible foreground lease');
    const {id:runId} = coordination.activeAgentRun(app.agentId);
    const attached = store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?').all(runId);
    t.diagnostic(JSON.stringify({heldMs,classification:classification.kind,
      first:attached[0]?.id===question.deliveryId?'question':'acknowledgement',attached:attached.length,
      committedWorkspaceRequests:requests.length}));
    if (scenario.preferred) {
      assert.deepEqual(attached.map(item=>item.id),[question.deliveryId]);
      assert.deepEqual(acknowledgements.map(id=>row.get(id).state),['pending','pending']);
      assert.deepEqual(acknowledgements.map(id=>JSON.parse(row.get(id).payload).assistantAcknowledgementDeferredBy),[runId,runId]);
      await setCapacity(2);
      const nextQuestion = await send('next-question','What is three plus three?');
      await until(()=>JSON.parse(row.get(nextQuestion.deliveryId).payload).assistantClassification?.kind==='independent_question',
        'second independent question classified');
      const questionSession = f.sessions.get(app.agentId);
      f.ok(await f.tool(questionSession,'ponderosa_message',{text:'Four.'}));
      questionSession.finish();
      await until(()=>turns().length===3,'deferred acknowledgement receives the next foreground turn');
      const nextRun = coordination.activeAgentRun(app.agentId);
      const nextAttached = store.sqlite.prepare('SELECT activation_id id FROM scheduler_run_activations WHERE run_id=?').all(nextRun.id);
      assert.equal(nextAttached[0]?.id,acknowledgements[0],'a second question cannot defer the same acknowledgement');
    } else {
      assert.equal(classification.kind,'conversation');
      assert.equal(attached[0]?.id,acknowledgements[0]);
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
      await setCapacity(1);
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
