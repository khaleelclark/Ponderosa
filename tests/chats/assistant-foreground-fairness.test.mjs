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
    const task = {id:'task',communicationEventId:'assignment',revision:5,instructionRevision:1,
      assignments:[binding],watches:[watch]};
    const request = {id:'action',projectId:binding.destinationProjectId,conversationId:binding.destinationChatId,
      recipientAgentId:binding.workerAgentId,state:'in_progress'};
    const records = new Map([['action',request]]);
    let committed = false, decision = false;
    const intake = createAssistantMessageIntake({store,workerId:'fixture',owner:()=>owner,
      coordination:{runtimeCommunicationForEvent:id=>sources.get(id),getRequest:id=>records.get(id)},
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
    assert.equal(peek('2030-01-01T00:00:03.000Z'),'assignment','the ready acknowledgment has a bounded wait');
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
    assert.equal(coordination.leaseNextRun({now,workerId:'fixture',expectedActivationId:'question'}),undefined,
      'a stale preview must not claim a changed scope');
    currentRequest.payload.assistantCorrectionSource = correctionSource;
    const lease = coordination.leaseNextRun({now,workerId:'fixture',expectedActivationId:'question'});
    assert.deepEqual(lease?.activationIds,['question'],'the optional acknowledgment is not coalesced into the question');
    assert.equal(db.prepare("SELECT state FROM agent_activations WHERE id='assignment'").get().state,'pending');
    t.diagnostic('pending provision, missing watch, waiting Decision, changed question, stale correction and bounded wait preserved ordering');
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
