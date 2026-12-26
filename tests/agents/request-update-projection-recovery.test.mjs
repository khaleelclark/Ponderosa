import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import Database from 'better-sqlite3';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {createAgentEventService} from '../../apps/server/dist/agent-event-service.js';
import {createCommunicationJournal} from '../../apps/server/dist/communication-journal.js';
import {createCommunicationProjectionReconciler} from '../../apps/server/dist/communication-projection-reconciler.js';
import {materializeRequestUpdateCommunication, requestUpdateCommunicationEventId} from '../../apps/server/dist/request-update-communication.js';
import {withFixture, until, fixtureTestOptions as options} from '../shared/fixture.mjs';

const quiet = detail => !detail.coordinationV3.activeRun &&
  !detail.runs.some(run => ['running','preparing'].includes(run.status)) &&
  !detail.coordinationV3.activations.some(a => ['pending','retry_pending','leased','attached'].includes(a.state));
const reconciliation = (f, chat) => f.api('GET', `/api/projects/${chat.projectId}/communication-reconciliation`);

async function settleCompletedHandoff(f, manager, worker, managerSession) {
  const final = 'The controlled worker result has been integrated.';
  // The result callback inherits the initiating user's final-reply obligation.
  f.plans.set(manager.id, [{output: false, run: async session => {
    f.ok(await f.tool(session, 'ponderosa_message', {
      intent: 'direct_to_user', text: final, taskDelivery: 'final',
    }));
  }}]);
  f.sessions.get(worker.id).finish();
  managerSession.finish();
  await until(async () => quiet(await f.detail(manager.id)) && quiet(await f.detail(worker.id)),
    'owned work settled after the final handoff');
  const detail = await f.detail(manager.id);
  assert.equal(detail.messages.filter(message => message.text === final).length, 1);
  assert.equal(f.turns.filter(turn => turn.agentId === manager.id).length, 2);
  assert.equal(f.turns.filter(turn => turn.agentId === worker.id).length, 1);
  const activations = detail.coordinationV3.activations;
  assert.deepEqual(activations.filter(activation => activation.kind === 'coordination_outcome')
    .map(activation => activation.state), ['consumed']);
  assert.equal(activations.some(activation => activation.kind === 'required_reply_recovery'), false);
}


const recoveryCases=['replay','restart'].flatMap(recover=>[0,1,2,3,'team-metadata','author-metadata','peer-metadata'].map(after=>[recover,after,'codex']));
recoveryCases.push(['replay','author-metadata','claude'], ['restart','author-metadata','claude']);
for (const [recover,after,engine] of recoveryCases) {
  test(`${engine} passive Request metadata recovers by ${recover} after durable write ${after}`, options, t => withFixture(t, async f => {
    const chat = await f.createChat('Interrupted passive handoff');
    const manager = await f.createIdleAgent(chat,'Manager');
    const worker=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/agents`,{
      title:'Worker',engine,conversationId:chat.id,idempotencyKey:randomUUID(),
    }));
    const unrelated = await f.createIdleAgent(chat,'Unrelated');
    const managerSession = await f.hold(manager.id);
    f.plans.set(worker.id,[{hold:true}]);
    const coordinated = f.ok(await f.tool(managerSession,'ponderosa_coordinate',{
      idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,text:'One controlled assignment',lifetime:{kind:'indefinite'}}],
    }));
    await until(()=>f.sessions.has(worker.id),'worker received its Request');
    const requestId = coordinated.requestIds[0], updateId = randomUUID(), text = `Canonical result ${randomUUID()}`;
    const eventId = requestUpdateCommunicationEventId(chat.projectId,requestId,updateId);
    let written = 0, injected = false;
    const methods = ['appendCommunicationEvent','appendConversationMessage','appendEvent','appendCommunicationProjection'];
    const originals = new Map(methods.map(name=>[name,AgentStore.prototype[name]]));
    for (const name of methods) AgentStore.prototype[name] = function(...args) {
      const projection=args[1];
      if(name==='appendCommunicationProjection' && !injected && projection.eventId===eventId && projection.message && (
        (after==='team-metadata'&&projection.surface==='collaboration_view') ||
        (after==='author-metadata'&&projection.surface==='direct_agent_audit'&&projection.projectionKey===worker.id) ||
        (after==='peer-metadata'&&projection.surface==='direct_agent_audit'&&projection.projectionKey===manager.id)
      )) {injected=true;throw Error('Controlled metadata failure after raw dispatch/audit append');}
      const result = originals.get(name).apply(this,args);
      const matching = name === 'appendCommunicationEvent' ? args[0].eventId === eventId
        : name === 'appendConversationMessage' ? args[6] === eventId
          : args[1]?.type === 'communication_projection' && args[1].communicationEventId === eventId;
      if (matching && !injected && written++ === after) {injected=true;throw Error('Controlled failure after durable passive projection write');}
      return result;
    };
    const update = {requestId,updateId,kind:'completed',text};
    let accepted;
    try {accepted=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));}
    finally {for(const [name,method] of originals)AgentStore.prototype[name]=method;}
    assert.equal(injected,true);
    // These fields are the actual route's202 committed/recovering branch.
    assert.equal(accepted.committed,true);assert.equal(accepted.recovering,true);
    assert.equal((await f.detail(worker.id)).coordinationV3.requests.find(r=>r.id===requestId).state,'completed');
    const beforeReport = await reconciliation(f,chat);
    assert.equal(beforeReport.body.missingProjectionMetadataEventIds.includes(eventId),after!==3);
    if(recover==='replay') {
      const before = [await f.detail(manager.id),await f.detail(worker.id)];
      const replay=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));
      assert.equal(replay.replayed,true);assert.equal(replay.recovering,undefined);
      const originalLedger=AgentStore.prototype.ensureCommunicationProjectionLedger;
      AgentStore.prototype.ensureCommunicationProjectionLedger=()=>{throw Error('Complete replay unnecessarily rebuilt history');};
      let again;try{again=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));}
      finally{AgentStore.prototype.ensureCommunicationProjectionLedger=originalLedger;}
      assert.equal(again.replayed,true);
      assert.equal(again.recovering,undefined);
      // Readiness reads the cached diagnostic. Do not mask stale drift by
      // calling the explicit reconciliation GET before this assertion.
      const readinessStarted = performance.now();
      await until(async()=>(await f.api('GET','/api/ready')).body.checks.communicationMigration.ok,'replay refreshes cached projection readiness');
      t.diagnostic(`Readiness converged ${Math.round(performance.now() - readinessStarted)} ms after replay`);
      const afterReplay=[await f.detail(manager.id),await f.detail(worker.id)];
      for(let i=0;i<2;i++) {
        assert.deepEqual(afterReplay[i].runs.map(r=>r.id),before[i].runs.map(r=>r.id));
        assert.deepEqual(afterReplay[i].coordinationV3.requests,before[i].coordinationV3.requests);
        assert.deepEqual(afterReplay[i].coordinationV3.activations,before[i].coordinationV3.activations);
      }
    } else {
      await settleCompletedHandoff(f, manager, worker, managerSession);
      assert.equal((await reconciliation(f,chat)).body.missingProjectionMetadataEventIds.includes(eventId),after!==3,
        'the durable projection cut is still present before restart');
      const before=[await f.detail(manager.id),await f.detail(worker.id)];
      await f.reopen();
      await until(async()=>(await f.api('GET','/api/ready')).body.checks.communicationMigration.ok,
        'startup verifies repaired metadata without a diagnostic read');
      await until(async()=>(await reconciliation(f,chat)).body.ok,'startup completed passive metadata repair');
      const afterRestart=[await f.detail(manager.id),await f.detail(worker.id)];
      for(let i=0;i<2;i++) {
        assert.deepEqual(afterRestart[i].runs.map(r=>r.id),before[i].runs.map(r=>r.id));
        assert.deepEqual(afterRestart[i].coordinationV3.requests,before[i].coordinationV3.requests);
        assert.deepEqual(afterRestart[i].coordinationV3.activations,before[i].coordinationV3.activations);
      }
      await f.reopen();
    }
    const report=await reconciliation(f,chat);assert.equal(report.status,200);assert.equal(report.body.ok,true);
    for(const agent of [manager,worker]) {
      const messages=(await f.detail(agent.id)).messages.filter(m=>m.communicationEventId===eventId);
      assert.equal(messages.length,1);assert.equal(messages[0].text,text);
    }
    assert.equal((await f.detail(unrelated.id)).messages.some(m=>m.communicationEventId===eventId),false);
    const team=f.ok(await f.api('GET',`/api/conversations/${chat.id}/collaboration`));
    assert.equal(team.messages.filter(m=>m.communicationEventId===eventId||m.id===eventId).length,1);
    const main=f.ok(await f.api('GET',`/api/conversations/${chat.id}`));
    assert.equal(main.messages.some(m=>m.communicationEventId===eventId||m.text===text),false);
    const records=async file=>(await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    const projectDir=path.join(f.dataDir,'projects',chat.projectId);
    assert.equal((await records(path.join(projectDir,'message-dispatches.jsonl'))).filter(row=>row.eventId===eventId).length,1);
    for(const agent of [manager,worker])assert.equal((await records(path.join(projectDir,'agents',agent.id,'events.jsonl')))
      .filter(row=>row.event.type==='communication_projection'&&row.event.communicationEventId===eventId).length,1,'Recovery duplicated durable Agent audit history');
  },{diagnosticProvider:engine==='claude'}));
}

test('an exact route replay repairs an answer older than the100-update inspector window',options,t=>withFixture(t,async f=>{
  const chat=await f.createChat('Historical handoff replay');
  const manager=await f.createIdleAgent(chat,'Manager'),worker=await f.createIdleAgent(chat,'Worker');
  const managerSession=await f.hold(manager.id);f.plans.set(worker.id,[{hold:true}]);
  const requestId=f.ok(await f.tool(managerSession,'ponderosa_coordinate',{
    idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,text:'Controlled question',lifetime:{kind:'indefinite'}}],
  })).requestIds[0];
  await until(()=>f.sessions.has(worker.id),'worker Request');
  const managerRunId=(await f.detail(manager.id)).coordinationV3.activeRun.id;
  const questionId=randomUUID();
  f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',{requestId,updateId:questionId,kind:'question',text:'Exact question'}));
  const sqlite=new Database(path.join(f.dataDir,'ponderosa.db'),{readonly:true});
  try {
    const attached=sqlite.prepare(`
      SELECT 1 FROM scheduler_run_activations attachment
      JOIN scheduler_runs run ON run.id=attachment.run_id
      JOIN agent_activations activation ON activation.id=attachment.activation_id
      JOIN activation_sources source ON source.activation_id=activation.id
      JOIN coordination_request_updates request_update ON request_update.id=source.source_id
      WHERE run.id=? AND run.agent_id=? AND run.status='running'
        AND activation.agent_id=run.agent_id AND source.source_kind='request_update'
        AND request_update.id=? AND request_update.request_id=?
    `);
    await until(()=>attached.get(managerRunId,manager.id,questionId,requestId),
      'exact question Activation attached to the held manager Run');
  } finally {sqlite.close();}
  const updateId=randomUUID(),eventId=requestUpdateCommunicationEventId(chat.projectId,requestId,updateId);
  const update={requestId,updateId,kind:'answer',text:'Exact historical answer',inReplyToUpdateId:questionId};
  const original=AgentStore.prototype.appendCommunicationEvent;let injected=false;
  AgentStore.prototype.appendCommunicationEvent=function(event){
    const result=original.call(this,event);
    if(event.eventId===eventId&&!injected){
      injected=true;const v3=new CoordinationV3Store(this.sqlite);
      // Canonical later updates advance the real bounded read model. They
      // deliberately do not create any additional passive Communication.
      for(let i=0;i<105;i++)v3.updateRequest({requestId,updateId:randomUUID(),kind:'progress',actor:{kind:'agent',id:worker.id},
        payload:{text:'Later controlled progress'},now:new Date(Date.now()+1000+i).toISOString()});
      assert.equal(v3.requestLifecycleDetails({projectId:chat.projectId,conversationId:chat.id,recordId:requestId}).updates.some(u=>u.id===updateId),false);
      throw Error('Controlled interruption after canonical answer');
    }
    return result;
  };
  let accepted;try{accepted=f.ok(await f.tool(managerSession,'ponderosa_update_request',update));}
  finally{AgentStore.prototype.appendCommunicationEvent=original;}
  assert.equal(injected,true);assert.equal(accepted.recovering,true);
  assert.equal((await reconciliation(f,chat)).body.missingProjectionMetadataEventIds.includes(eventId),true);
  const replay=f.ok(await f.tool(managerSession,'ponderosa_update_request',update));
  assert.equal(replay.replayed,true);assert.equal(replay.recovering,undefined);
  assert.equal((await reconciliation(f,chat)).body.ok,true);
  for(const agent of [manager,worker])assert.equal((await f.detail(agent.id)).messages.filter(m=>m.communicationEventId===eventId).length,1);
}));

async function withCanonicalHandoff(run) {
  const root=await mkdtemp(path.join(tmpdir(),'ponderosa-passive-recovery-'));
  const hostPath=path.join(root,'work');await mkdir(hostPath);
  const store=new AgentStore(path.join(root,'data'));
  try {
    const coordinationV3=new CoordinationV3Store(store.sqlite);
    const project=store.createProject({label:'Canonical passive fixture',hostPath,defaultEngine:'codex'});
    const chat=store.createConversation(project.id,{title:'Exact Request scope'});
    const manager=store.createAgent(project.id,{title:'Manager',engine:'codex',conversationId:chat.id});
    const worker=store.createAgent(project.id,{title:'Worker',engine:'codex',conversationId:chat.id});
    const outsider=store.createAgent(project.id,{title:'Unrelated',engine:'codex',conversationId:chat.id});
    const requestId=randomUUID(),questionId=randomUUID(),updateId=randomUUID();
    coordinationV3.coordinate({projectId:project.id,conversationId:chat.id,requesterAgentId:manager.id,
      actorScope:'user:local-operator',idempotencyKey:randomUUID(),requests:[{requestId,recipientAgentId:worker.id,lifetime:{kind:'indefinite'},payload:{text:'Question fixture'}}]});
    coordinationV3.updateRequest({requestId,updateId:questionId,kind:'question',actor:{kind:'agent',id:worker.id},payload:{text:'Exact question'},now:'2026-10-01T00:00:00.000Z'});
    const at='2026-10-01T00:00:01.000Z',text='Exact canonical answer';
    coordinationV3.updateRequest({requestId,updateId,kind:'answer',inReplyToUpdateId:questionId,actor:{kind:'agent',id:manager.id},payload:{text},now:at});
    const event={schemaVersion:2,eventId:requestUpdateCommunicationEventId(project.id,requestId,updateId),projectId:project.id,
      conversationId:chat.id,sender:{kind:'agent',agentId:manager.id},intent:'collaboration',audience:{kind:'agents',agentIds:[worker.id]},
      text,createdAt:at,correlationId:requestId,idempotencyKey:`request-update:${requestId}:${updateId}`};
    const fences={project:false,chat:false,agents:new Set()};
    const service=createAgentEventService({store,coordinationV3,subscribers:new Map(),recordCommunication:()=>{throw Error('Recovery created Communication');},
      refreshProviderUsageAfterRun(){},appendWorkspace(){},notifyScheduler(){throw Error('Recovery woke scheduler');},isClosed:()=>false,publishCoordinationV3Changed(){}});
    const context={store,coordinationV3,projectDeletionInProgress:()=>fences.project,conversationDeletionInProgress:()=>fences.chat,
      agentDeletionInProgress:id=>fences.agents.has(id),projectCommunicationToAgentAudit:service.projectCommunicationToAgentAudit};
    const counts=()=>['coordination_requests','coordination_request_updates','agent_activations','scheduler_runs','runtime_communications']
      .map(table=>store.sqlite.prepare(`SELECT count(*) n FROM ${table}`).get().n);
    await run({store,coordinationV3,project,chat,manager,worker,outsider,requestId,updateId,event,context,fences,counts});
  } finally {store.close();await rm(root,{recursive:true,force:true});}
}

test('old passive handoff recovery uses its exact canonical update outside the100-update UI window',options,()=>withCanonicalHandoff(async x=>{
  x.store.appendCommunicationEvent(x.event);
  for(let i=0;i<105;i++)x.coordinationV3.updateRequest({requestId:x.requestId,updateId:randomUUID(),kind:'progress',actor:{kind:'agent',id:x.worker.id},payload:{text:'Later progress'},now:new Date(Date.UTC(2026,9,1,0,1,i)).toISOString()});
  assert.equal(x.coordinationV3.requestLifecycleDetails({projectId:x.project.id,conversationId:x.chat.id,recordId:x.requestId}).updates.some(u=>u.id===x.updateId),false);
  const before=x.counts();assert.equal(materializeRequestUpdateCommunication(x.context,x.event),3);
  assert.equal(materializeRequestUpdateCommunication(x.context,x.event),0);
  assert.deepEqual(x.counts(),before);assert.equal(x.store.readCommunicationEvents(x.project.id).length,1);
  assert.equal(x.store.reconcileCommunicationEvents(x.project.id).ok,true);
}));

for(const field of ['text','sender','audience','createdAt','idempotencyKey','causationId','conversationId','projectId']) {
  test(`ambiguous passive ${field} cannot create projection metadata`,options,()=>withCanonicalHandoff(async x=>{
    const otherProject=field==='projectId'?x.store.createProject({label:'Different Project',hostPath:x.project.hostPath,defaultEngine:'codex'}):undefined;
    const otherChat=['conversationId','projectId'].includes(field)?x.store.createConversation(otherProject?.id??x.project.id,{title:'Different scope'}):undefined;
    const otherAgents=otherChat?['Sender','Recipient'].map(title=>x.store.createAgent(otherChat.projectId,{title,engine:'codex',conversationId:otherChat.id})):undefined;
    const scope=otherChat?{projectId:otherChat.projectId,conversationId:otherChat.id,
      sender:{kind:'agent',agentId:otherAgents[0].id},audience:{kind:'agents',agentIds:[otherAgents[1].id]},
      eventId:requestUpdateCommunicationEventId(otherChat.projectId,x.requestId,x.updateId)}:undefined;
    const event={...x.event,...({text:{text:'Not the canonical answer'},sender:{sender:{kind:'agent',agentId:x.outsider.id}},
      audience:{audience:{kind:'agents',agentIds:[x.outsider.id]}},createdAt:{createdAt:'2026-10-02T00:00:00.000Z'},
      idempotencyKey:{idempotencyKey:'not-a-request-update'},causationId:{causationId:'unrelated-source'},
      conversationId:scope,projectId:scope}[field])};
    x.store.appendCommunicationEvent(event);const before=x.counts();
    assert.equal(materializeRequestUpdateCommunication(x.context,event),0);assert.deepEqual(x.counts(),before);
    assert.ok(x.store.readCommunicationProjections(event.projectId).every(p=>!p.message));
  }));
}

test('deletion fences keep passive history out of blocked Projects, Chats and Agent audit targets',options,()=>withCanonicalHandoff(async x=>{
  x.store.appendCommunicationEvent(x.event);
  x.fences.project=true;assert.equal(materializeRequestUpdateCommunication(x.context,x.event),0);
  x.fences.project=false;x.fences.chat=true;assert.equal(materializeRequestUpdateCommunication(x.context,x.event),0);
  x.fences.chat=false;x.fences.agents.add(x.worker.id);
  assert.equal(materializeRequestUpdateCommunication(x.context,x.event),2);
  assert.equal(x.store.getCommunicationProjection(x.project.id,x.event.eventId,'direct_agent_audit',x.worker.id).message,undefined);
  assert.equal(x.store.getProjectedAgentMessages(x.outsider.id).length,0);
}));

test('filtered recovery cannot restore a durable audit into a newly fenced Agent',options,()=>withCanonicalHandoff(async x=>{
  x.store.appendCommunicationEvent(x.event);
  const original=x.store.appendCommunicationProjection.bind(x.store);let injected=false;
  x.store.appendCommunicationProjection=(projectId,projection)=>{
    if(!injected&&projection.surface==='direct_agent_audit'&&projection.projectionKey===x.manager.id&&projection.message){
      injected=true;throw Error('Controlled audit metadata failure');
    }
    return original(projectId,projection);
  };
  assert.throws(()=>materializeRequestUpdateCommunication(x.context,x.event),/Controlled audit metadata/);
  x.store.appendCommunicationProjection=original;x.fences.agents.add(x.manager.id);
  let rebuilds=0;
  const recover=(event,agentIds)=>{
    rebuilds++;assert.equal(agentIds.includes(x.manager.id),false);
    x.store.ensureCommunicationProjectionLedger(event.projectId,{eventIds:new Set([event.eventId]),agentIds:new Set(agentIds)});
  };
  assert.equal(materializeRequestUpdateCommunication(x.context,x.event,recover),1);
  assert.equal(rebuilds,1);
  assert.equal(x.store.getCommunicationProjection(x.project.id,x.event.eventId,'direct_agent_audit',x.manager.id).message,undefined);
  assert.equal(x.store.getProjectedAgentMessages(x.worker.id).filter(m=>m.communicationEventId===x.event.eventId).length,1);
  assert.equal(materializeRequestUpdateCommunication(x.context,x.event,()=>{throw Error('No-op recovery rebuilt history');}),0);
}));

test('deleted Agents are never recreated by passive handoff recovery',options,()=>withCanonicalHandoff(async x=>{
  x.store.appendCommunicationEvent(x.event);assert.equal(x.store.deleteAgent(x.worker.id),true);
  assert.equal(materializeRequestUpdateCommunication(x.context,x.event),2);
  assert.equal(x.store.getAgent(x.worker.id),undefined);
  assert.equal(x.store.getCommunicationProjection(x.project.id,x.event.eventId,'direct_agent_audit',x.worker.id)?.message,undefined);
}));


test('partial Chat metadata rebuild is retried before another passive handoff can append an audit',options,()=>withCanonicalHandoff(async x=>{
  const nextQuestionId=randomUUID(),nextUpdateId=randomUUID();
  x.coordinationV3.updateRequest({requestId:x.requestId,updateId:nextQuestionId,kind:'question',
    actor:{kind:'agent',id:x.worker.id},payload:{text:'Second canonical question'},now:'2026-10-01T00:00:02.000Z'});
  x.coordinationV3.updateRequest({requestId:x.requestId,updateId:nextUpdateId,kind:'answer',inReplyToUpdateId:nextQuestionId,
    actor:{kind:'agent',id:x.manager.id},payload:{text:'Second canonical answer'},now:'2026-10-01T00:00:03.000Z'});
  const second={...x.event,eventId:requestUpdateCommunicationEventId(x.project.id,x.requestId,nextUpdateId),
    text:'Second canonical answer',createdAt:'2026-10-01T00:00:03.000Z',idempotencyKey:`request-update:${x.requestId}:${nextUpdateId}`};
  const events=[x.event,second],originalProjection=x.store.appendCommunicationProjection.bind(x.store);
  for(const event of events){
    x.store.appendCommunicationEvent(event);
    x.store.appendCommunicationProjection=(projectId,projection)=>{
      if(projection.eventId===event.eventId&&projection.surface==='direct_agent_audit'&&projection.projectionKey===x.manager.id&&projection.message)
        throw Error('Controlled missing metadata after durable author audit');
      return originalProjection(projectId,projection);
    };
    assert.throws(()=>materializeRequestUpdateCommunication(x.context,event),/Controlled missing metadata/);
  }
  x.store.appendCommunicationProjection=originalProjection;
  const rawCounts=()=>events.map(event=>x.store.readEvents(x.manager.id)
    .filter(row=>row.event.type==='communication_projection'&&row.event.communicationEventId===event.eventId).length);
  assert.deepEqual(rawCounts(),[1,1]);
  const originalLedger=x.store.ensureCommunicationProjectionLedger.bind(x.store);let rebuilds=0;
  x.store.ensureCommunicationProjectionLedger=(projectId,filter)=>{
    rebuilds++;
    if(rebuilds===1){
      // One event's durable metadata is restored, then the Project pass fails.
      originalLedger(projectId,{...filter,eventIds:new Set([x.event.eventId])});
      throw Error('Controlled partial Project metadata rebuild');
    }
    return originalLedger(projectId,filter);
  };
  const unexpected=()=>{throw Error('Passive recovery invoked unrelated authority');};
  const reconciler=createCommunicationProjectionReconciler({...x.context,assets:{},
    attachmentDeletionInProgress:()=>false,assetReconciliationInProgress:()=>false,
    conversationDeliveryLeases:new Map(),agentDeliveryLeases:new Map(),recordCommunication:unexpected,
    projectCommunicationArtifact:unexpected,communicationArtifactAccess:unexpected,
    scheduleCommunicationReconciliation(){},logError(){},logInfo(){}});
  const filter={projectId:x.project.id,conversationId:x.chat.id},before=x.counts();
  await assert.rejects(reconciler.reconcileRuntimeCommunicationProjections(filter),/recovery is incomplete/);
  assert.equal(rebuilds,2,'A failed Project rebuild must not suppress the next event recovery');
  assert.deepEqual(rawCounts(),[1,1],'A later event duplicated an already durable author audit');
  await reconciler.reconcileRuntimeCommunicationProjections(filter);
  await reconciler.reconcileRuntimeCommunicationProjections(filter);
  assert.deepEqual(rawCounts(),[1,1]);assert.deepEqual(x.counts(),before);
  assert.equal(x.store.reconcileCommunicationEvents(x.project.id).ok,true);
  for(const event of events){
    for(const agent of [x.manager,x.worker])assert.equal(x.store.getProjectedAgentMessages(agent.id).filter(row=>row.communicationEventId===event.eventId).length,1);
    assert.ok(x.store.getProjectedConversationMessageById(x.chat.id,'collaboration',event.eventId));
    assert.equal(x.store.getProjectedConversationMessageById(x.chat.id,'main',event.eventId),undefined);
  }
}));


test('a no-op passive replay refreshes cached drift after a completed metadata write loses its acknowledgement',options,t=>withFixture(t,async f=>{
  const chat=await f.createChat('Post-write recovery cache');
  const manager=await f.createIdleAgent(chat,'Manager'),worker=await f.createIdleAgent(chat,'Worker');
  const managerSession=await f.hold(manager.id);f.plans.set(worker.id,[{hold:true}]);
  const requestId=f.ok(await f.tool(managerSession,'ponderosa_coordinate',{
    idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,text:'Controlled cached recovery',lifetime:{kind:'indefinite'}}],
  })).requestIds[0];
  await until(()=>f.sessions.has(worker.id),'worker Request');
  const updateId=randomUUID(),eventId=requestUpdateCommunicationEventId(chat.projectId,requestId,updateId);
  const update={requestId,updateId,kind:'completed',text:'Exact cached recovery result'};
  const originalPlacement=AgentStore.prototype.appendConversationMessage;
  let ownedStore,canonicalFailure=false;
  AgentStore.prototype.appendConversationMessage=function(...args){
    if(args[6]===eventId&&!canonicalFailure){ownedStore=this;canonicalFailure=true;throw Error('Controlled interruption before Team placement');}
    return originalPlacement.apply(this,args);
  };
  let initial;try{initial=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));}
  finally{AgentStore.prototype.appendConversationMessage=originalPlacement;}
  assert.equal(canonicalFailure,true);assert.equal(initial.recovering,true);
  const cachedMigration=async()=>(await f.api('GET','/api/ready')).body.checks.communicationMigration;
  // Observe the existing scheduled verifier's red result, rather than using
  // the diagnostic GET that would itself mutate the cached evidence.
  await until(async()=>/projections=drift/.test((await cachedMigration()).detail),'initial cached drift is verified');
  const originalProjection=AgentStore.prototype.appendCommunicationProjection;
  let postwriteFailure=false;
  AgentStore.prototype.appendCommunicationProjection=function(projectId,projection){
    const result=originalProjection.call(this,projectId,projection);
    if(!postwriteFailure&&projection.eventId===eventId&&projection.surface==='direct_agent_audit'&&
      projection.projectionKey===manager.id&&projection.message){
      postwriteFailure=true;throw Error('Controlled lost acknowledgement after last metadata write');
    }
    return result;
  };
  let restored;try{restored=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));}
  finally{AgentStore.prototype.appendCommunicationProjection=originalProjection;}
  assert.equal(postwriteFailure,true);assert.equal(restored.recovering,true);
  assert.ok(ownedStore.getProjectedConversationMessageById(chat.id,'collaboration',eventId));
  for(const agent of [manager,worker])assert.notEqual(ownedStore.getCommunicationProjection(chat.projectId,eventId,'direct_agent_audit',agent.id)?.message?.sequence,undefined);
  assert.match((await cachedMigration()).detail,/projections=drift/,'The post-write failure left verified-red cached evidence');
  const originalLedger=AgentStore.prototype.ensureCommunicationProjectionLedger;
  AgentStore.prototype.ensureCommunicationProjectionLedger=()=>{throw Error('A complete metadata replay rebuilt history');};
  let replay;try{replay=f.ok(await f.tool(f.sessions.get(worker.id),'ponderosa_update_request',update));}
  finally{AgentStore.prototype.ensureCommunicationProjectionLedger=originalLedger;}
  assert.equal(replay.replayed,true);assert.equal(replay.recovering,undefined);
  const readinessStarted = performance.now();
  await until(async()=>(await cachedMigration()).ok,'a true no-op replay refreshes cached drift without a diagnostic GET');
  t.diagnostic(`Readiness converged ${Math.round(performance.now() - readinessStarted)} ms after no-op replay`);
  await settleCompletedHandoff(f, manager, worker, managerSession);
  await until(async () => (await cachedMigration()).ok, 'readiness verified after all work settled');
  const reconcile = ownedStore.reconcileCommunicationEventsCooperatively;
  let idleVerifications = 0;
  ownedStore.reconcileCommunicationEventsCooperatively = function(...args) {
    idleVerifications++;
    return reconcile.apply(this, args);
  };
  const idleStarted = performance.now();
  const cpuStarted = process.cpuUsage();
  try {
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(idleVerifications, 0, 'idle Server does no background projection verification after the queue drains');
  } finally {
    delete ownedStore.reconcileCommunicationEventsCooperatively;
  }
  const cpuUsed = process.cpuUsage(cpuStarted);
  t.diagnostic(JSON.stringify({
    idleServerMs: Math.round(performance.now() - idleStarted),
    idleServerCpuMicroseconds: cpuUsed.user + cpuUsed.system,
    idleProjectionVerifications: idleVerifications,
  }));
}));

test('private streamed Request first insert binds exact source/Run/fence without changing replay identity',options,async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Private stream correlation'),manager=await f.createIdleAgent(chat,'Manager'),worker=await f.createIdleAgent(chat,'Worker');
  const managerSession=await f.hold(manager.id);f.plans.set(worker.id,[{hold:true}]);
  const requestId=f.ok(await f.tool(managerSession,'ponderosa_coordinate',{idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,text:'Controlled private result',lifetime:{kind:'indefinite'}}]})).requestIds[0];
  await until(()=>f.sessions.has(worker.id),'Exact worker Request Run');
  const v3=new CoordinationV3Store(store.sqlite),run=await until(()=>{const r=v3.activeAgentRun(worker.id);return r?.promptInjectionState==='injected'?r:false;},'Exact injected Run');
  const correlation={streamId:randomUUID(),sourceId:requestId,runId:run.id,fence:run.fencingToken};
  const input={requestId,updateId:randomUUID(),kind:'completed',actor:{kind:'agent',id:worker.id},payload:{text:'Exact private result'},runAuthorization:{runId:run.id,agentId:worker.id,fencingToken:run.fencingToken}};
  for(const patch of [{fence:correlation.fence+1},{sourceId:'other-request'},{runId:'other-run'}])assert.throws(()=>v3.updateRequest({...input,replyStream:{...correlation,...patch}}),/Invalid host Request stream correlation/);
  assert.throws(()=>v3.updateRequest({...input,payload:{...input.payload,__replyStream:correlation}}),/host metadata/);
  assert.equal(v3.updateRequest({...input,replyStream:correlation}).replayed,false);
  const read=()=>v3.requestLifecycleDetails({projectId:chat.projectId,conversationId:chat.id,recordId:requestId}).updates.find(update=>update.id===input.updateId);
  assert.deepEqual(read().replyStream,correlation);
  assert.equal(v3.updateRequest(input).replayed,true,'Existing semantic key replays without transient host metadata');
  assert.equal(v3.updateRequest({...input,replyStream:{...correlation,streamId:randomUUID()}}).replayed,true);
  assert.deepEqual(read().replyStream,correlation,'Replay cannot rebind the first canonical publication');
  assert.equal(store.sqlite.prepare('SELECT count(*) n FROM coordination_request_updates WHERE id=?').get(input.updateId).n,1);
 },{storeFactory:data=>(store=new AgentStore(data))});
});

for(const {engine, revoke} of [{engine:'codex'}, {engine:'claude'}, {engine:'codex',revoke:true}])test(
 revoke ? 'private Request reply discards unsent synthetic frames when context changes before drain' :
 engine+' private Request stream adopts exact canonical update without entering main Chat',options,async t=>{
 let store;
 await withFixture(t,async f=>{
  const chat=await f.createChat('Private streamed result'),manager=await f.createIdleAgent(chat,'Manager');
  const worker=f.ok(await f.api('POST',`/api/projects/${chat.projectId}/agents`,{title:'Worker',engine,conversationId:chat.id,idempotencyKey:randomUUID()}));
  const managerSession=await f.hold(manager.id);f.plans.set(worker.id,[{hold:true}]);
  const requestId=f.ok(await f.tool(managerSession,'ponderosa_coordinate',{idempotencyKey:randomUUID(),requests:[{recipientAgentId:worker.id,text:'Controlled private stream',lifetime:{kind:'indefinite'}}]})).requestIds[0];
  const session=await until(()=>f.sessions.get(worker.id),'Exact worker runtime'),v3=new CoordinationV3Store(store.sqlite);
  await until(()=>v3.activeAgentRun(worker.id)?.promptInjectionState==='injected','Worker prompt admitted');
  const auth=await session.tool('ponderosa_reply_stream',{publication:{kind:'request_update',requestId,updateKind:'completed'}},'private-authorize');assert.equal(auth.success,true,auth.text);const armed=JSON.parse(auth.text);
  session.events.push({type:'tool_result',id:'private-authorize',output:auth.text,isError:false,voiceReplyStreamId:armed.streamId});
  const run=v3.activeAgentRun(worker.id);
  const response=(kind,text='')=>({type:'response_text',kind,text,phase:'final_answer',providerTurnId:'private-turn',itemId:'private-answer'});
  session.events.push(response('start'));session.events.push(response('delta','Private **first** chunk. '));
  await until(()=>store.latestVoiceReply(worker.id,requestId,run.id)?.text==='Private **first** chunk. ','Authorized private text');
  const url=`/api/conversations/${chat.id}/reply-streams/${requestId}/${worker.id}`,early=f.ok(await f.api('GET',url));assert.equal(early.reply.publication.kind,'request_update');
  const livePath=url+'/live?streamId='+armed.streamId;
  let delayed;
  const written=[];
  if(revoke){
   f.app.server.prependListener('request',(request,raw)=>{
    if(request.url!==livePath)return;
    delayed=raw;
    const write=raw.write.bind(raw);
    raw.write=(frame,...args)=>{
     written.push(String(frame));
     const ready=write(frame,...args);
     return written.length>1&&ready;
    };
   });
  }
  const listener=await f.listen();
  const denied=await f.api('GET',`/api/conversations/${chat.id}/reply-streams/${requestId}/${manager.id}/live?streamId=${armed.streamId}`);
  assert.equal(denied.status,404);
  const live=await fetch(listener+livePath,{signal:AbortSignal.timeout(5_000)});
  assert.equal(live.status,200);
  const reader=live.body.getReader();
  const initialFrame=new TextDecoder().decode((await reader.read()).value);
  assert.match(initialFrame,/event: reply\n/);
  assert.match(initialFrame,/Private \*\*first\*\* chunk/);
  if(revoke){
   const pending='Synthetic pending fragment.';
   session.events.push(response('delta',pending));
   await until(async()=>f.ok(await f.api('GET',url)).reply?.text.endsWith(pending),'fresh status contains the authorized synthetic fragment');
   assert.equal(written.length,1,'application frame is queued behind the accepted write');
   store.appendEvent(worker.id,{type:'session_reset',reason:'explicit_compaction'});
   delayed.emit('drain');
   assert.equal(written.length,1,'no further application bytes reach the writable after the context fence changed');
   assert.equal(delayed.listenerCount('drain'),0);
   await reader.cancel().catch(()=>undefined);
   const reconciled=f.ok(await f.api('GET',url));
   assert.equal(reconciled.reply.state,'failed');
   assert.equal(reconciled.reply.text,'');
   return;
  }
  await reader.cancel();
  session.events.push(response('delta','Final chunk.'));session.events.push(response('complete','Private **first** chunk. Final chunk.'));session.finish();
  await until(()=>!v3.activeAgentRun(worker.id),'Exact Request stream finalized');
  const final=f.ok(await f.api('GET',url)),update=v3.requestLifecycleDetails({projectId:chat.projectId,conversationId:chat.id,recordId:requestId}).updates.find(item=>item.id===final.reply?.canonicalRequestUpdateId);
  assert.ok(update,'Final snapshot names exact committed private update');assert.equal(update.text,'Private **first** chunk. Final chunk.');assert.equal(update.replyStream.streamId,armed.streamId);assert.equal(update.replyStream.sourceId,requestId);assert.equal(update.replyStream.runId,run.id);assert.equal(update.replyStream.fence,run.fencingToken);
  assert.equal(f.ok(await f.api('GET',`/api/conversations/${chat.id}`)).messages.some(message=>message.text?.includes('Private **first** chunk')),false,'Private Request result is not Broadcast');
 },{storeFactory:data=>(store=new AgentStore(data)),supportsVoiceReplyStream:true,diagnosticProvider:engine==='claude'});
});

const mountReportViews = process.env.PONDEROSA_REPORT_BROWSER === '1';
test('canonical 15,000-point reports hand off once with authorized Team Chat and Files & Results readback',
  mountReportViews ? {timeout: 100_000} : options, async t => {
  let store;
  await withFixture(t, async f => {
    const chat = await f.createChat('Report handoff');
    const lead = await f.createIdleAgent(chat, 'Lead');
    const peer = await f.createIdleAgent(chat, 'Unrelated peer');
    const other = await f.createChat('Other Chat');
    const manager = await f.hold(lead.id);
    const workers = [];
    for (const count of [14_999, 15_000, 15_001]) {
      const worker = await f.createIdleAgent(chat, `Worker ${count}`);
      workers.push(worker);
      f.plans.set(worker.id, [{hold: true}]);
    }
    const coordinated = f.ok(await f.tool(manager, 'ponderosa_coordinate', {
      delegations: workers.map(worker => ({recipientAgentId: worker.id, text: 'Provide the exact controlled report'})),
      completionMode: 'join', wakePolicy: 'final_only',
    }));
    const v3 = new CoordinationV3Store(store.sqlite);
    const reportRecords = [];
    for (const [index, worker] of workers.entries()) {
      const requestId = coordinated.requestIds[index];
      const session = await until(() => v3.activeAgentRun(worker.id)?.promptInjectionState === 'injected' &&
        f.sessions.get(worker.id), 'worker prompt admitted');
      const rawHeader = `## Cafe\u0301 report ${index}\r\n\r\n[Evidence](https://example.test/result)\r\n\r\n`;
      const header = rawHeader.replaceAll('\r\n', '\n').normalize('NFC');
      const tail = '🦊'.repeat(14_999 + index - [...header].length);
      const canonical = header + tail;
      const update = {requestId, updateId: randomUUID(), text: rawHeader + tail};
      const legacyPointer = index === 2;
      const originalUpdate = CoordinationV3Store.prototype.updateRequest;
      let first;
      try {
        if (legacyPointer) CoordinationV3Store.prototype.updateRequest = function(input) {
          if (input.updateId !== update.updateId) return originalUpdate.call(this, input);
          return originalUpdate.call(this, {
            ...input, payload: {...input.payload, text: `Full result: ${input.payload.resultRef}`},
          });
        };
        first = f.ok(await f.tool(session, 'ponderosa_update_request', update));
      } finally {
        CoordinationV3Store.prototype.updateRequest = originalUpdate;
      }
      const replay = f.ok(await f.tool(session, 'ponderosa_update_request', update));
      assert.equal(replay.replayed, true);
      assert.equal(replay.resultRef, first.resultRef);
      assert.equal((await f.tool(session, 'ponderosa_update_request', {...update, text: update.text + 'x'})).status, 409);
      const eventId = requestUpdateCommunicationEventId(chat.projectId, requestId, update.updateId);
      const reports = v3.runtimeArtifacts('request_update', update.updateId);
      const workerFiles = async () => f.ok(await f.api('GET', `/api/agents/${worker.id}/artifacts?limit=1`));
      if (index === 0) {
        assert.deepEqual(reports, []);
        assert.equal(store.getCommunicationEvent(chat.projectId, eventId).text, canonical);
        assert.deepEqual((await workerFiles()).items, []);
      } else {
        assert.equal(reports.length, 1);
        const artifactId = reports[0].id;
        const team = f.ok(await f.api('GET', `/api/conversations/${chat.id}/collaboration`));
        const messages = team.messages.filter(message => message.id === eventId);
        assert.equal(messages.length, 1);
        const [message] = messages;
        assert.equal(message.text.startsWith(header), !legacyPointer);
        assert.doesNotMatch(message.text, /ponderosa:\/\/artifact/);
        assert.equal(message.authorAgentId, worker.id);
        const [attachment] = message.attachments;
        assert.equal(attachment.id, artifactId);
        const [file] = (await workerFiles()).items;
        assert.equal(file.id, artifactId);
        assert.deepEqual(file.requestResult, {requestId, updateId: update.updateId});
        const agentPreview = f.ok(await f.api('GET', `/api/agents/${worker.id}/artifacts/${artifactId}`));
        assert.equal(agentPreview.content, canonical);
        assert.equal((await f.api('GET', `/api/agents/${peer.id}/artifacts/${artifactId}`)).status, 404);
        for (const url of [file.previewUrl, file.downloadUrl, attachment.previewUrl, attachment.downloadUrl]) {
          const result = await f.api('GET', url);
          assert.equal(result.status, 200);
          assert.deepEqual(result.rawBody, Buffer.from(canonical, 'utf8'));
        }
        const scoped = f.ok(await f.api('GET', `/api/projects/${chat.projectId}/agent-work/items/request/${requestId}?conversationId=${chat.id}`));
        assert.equal(scoped.requestLifecycle.updates.find(entry => entry.id === update.updateId).artifacts[0].id, artifactId);
        assert.equal((await f.api('GET', file.downloadUrl.replace(chat.projectId, other.projectId))).status, 404);
        assert.equal(store.agentCanReadProjectArtifact(chat.projectId, artifactId, lead.id), true);
        assert.equal(store.agentCanReadProjectArtifact(chat.projectId, artifactId, peer.id), false);
        reportRecords.push({worker, eventId, artifactId, downloadUrl: file.downloadUrl, canonical, header});
      }
      session.finish();
    }
    assert.deepEqual(f.ok(await f.api('GET', `/api/agents/${peer.id}/artifacts`)).items, []);
    const main = f.ok(await f.api('GET', `/api/conversations/${chat.id}`));
    assert.equal(main.messages.some(message => message.text?.startsWith('## Café report')), false);
    f.plans.set(lead.id, [{output: false, run: async (session) => {
      f.ok(await f.tool(session, 'ponderosa_message', {
        intent: 'direct_to_user', text: 'Synthesized the three controlled reports.', taskDelivery: 'final',
      }));
    }}]);
    manager.finish();
    const followup = await until(() => f.turns.filter(turn => turn.agentId === lead.id)[1], 'one lead result wake');
    for (const report of reportRecords) {
      assert.ok(followup.input.prompt.includes(report.artifactId));
      assert.ok(followup.input.prompt.includes(report.header.trim()));
    }
    await until(async () => quiet(await f.detail(lead.id)), 'lead result consumed');
    assert.equal(f.turns.filter(turn => turn.agentId === lead.id).length, 2);
    await f.reopen();
    for (const report of reportRecords) {
      const files = f.ok(await f.api('GET', `/api/agents/${report.worker.id}/artifacts`));
      assert.deepEqual(files.items.map(file => file.id), [report.artifactId]);
      assert.deepEqual((await f.api('GET', report.downloadUrl)).rawBody, Buffer.from(report.canonical, 'utf8'));
      const team = f.ok(await f.api('GET', `/api/conversations/${chat.id}/collaboration`));
      assert.equal(team.messages.filter(message => message.id === report.eventId).length, 1);
    }
    if (mountReportViews) {
      const {createRequire} = await import('node:module');
      const {chromium} = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
      const origin = await f.listen();
      const evidence = process.env.PONDEROSA_REPORT_SCREENSHOTS;
      if (evidence) await mkdir(evidence, {recursive: true});
      const browser = await chromium.launch({headless: true, executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome'});
      try {
        for (const width of [1328, 390]) {
          const page = await browser.newPage({viewport: {width, height: 900}, hasTouch: width === 390, serviceWorkers: 'block'});
          await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
          const root = `${origin}/projects/${chat.projectId}`;
          await page.goto(`${root}/chats/${chat.id}?view=team`);
          const [report] = reportRecords;
          const message = page.locator('article.chat-message').filter({hasText: 'Café report 1'});
          await message.getByRole('button', {name: 'Preview Request result', exact: true}).click();
          const dialog = page.getByRole('dialog', {name: 'Request result'});
          const link = dialog.getByRole('link', {name: 'Evidence', exact: true});
          await link.waitFor();
          assert.equal(await link.getAttribute('href'), 'https://example.test/result');
          const downloaded = await dialog.getByRole('link', {name: 'Download Request result', exact: true}).getAttribute('href');
          assert.equal(downloaded, report.downloadUrl);
          const bytes = await page.request.get(new URL(downloaded, origin).href);
          assert.deepEqual(await bytes.body(), Buffer.from(report.canonical, 'utf8'));
          if (evidence) await page.screenshot({path: path.join(evidence, `team-${width}.png`)});
          await page.goto(`${root}/agents/${report.worker.id}?view=artifacts`);
          await page.getByRole('navigation', {name: 'Agent Files And Results'}).getByRole('link', {name: /Open Request result/}).waitFor();
          await page.getByRole('link', {name: 'Evidence', exact: true}).waitFor();
          const [download] = await Promise.all([
            page.waitForEvent('download'),
            page.getByRole('link', {name: 'Download', exact: true}).click(),
          ]);
          assert.deepEqual(await readFile(await download.path()), Buffer.from(report.canonical, 'utf8'));
          if (evidence) await page.screenshot({path: path.join(evidence, `files-${width}.png`)});
          await page.close();
        }
      } finally {
        await browser.close();
      }
    }
  }, {
    storeFactory: root => store = new AgentStore(root),
    ...(mountReportViews ? {webDist: new URL('../../apps/web/dist/', import.meta.url).pathname} : {}),
  });
});

test('communication verification coalesces dirty Projects, retries failures and becomes idle', options, async t => {
  const attempts = [];
  const errors = [];
  let invalidateDuringRead = true;
  let projectReads = 0;
  let invalidatedReport;
  const healthy = {ok: true};
  const drift = {ok: false};
  const journal = createCommunicationJournal({
    store: {
      getProject() {
        projectReads++;
        return {};
      },
      async reconcileCommunicationEventsCooperatively(projectId) {
        attempts.push({projectId, at: performance.now()});
        if (projectId === 'busy' && invalidateDuringRead) {
          invalidateDuringRead = false;
          journal.scheduleCommunicationReconciliation(projectId);
          return drift;
        }
        if (projectId === 'retry' && errors.length === 0) {
          invalidatedReport = journal.communicationReconciliation.get('busy');
          throw Error('Controlled verification failure');
        }
        return projectId === 'drift' ? drift : healthy;
      },
    },
    logReconciliationError: (projectId, error) => errors.push({projectId, error: error.message}),
  });
  t.after(journal.stopCommunicationReconciliation);
  const started = performance.now();
  for (let i = 0; i < 100; i++) journal.scheduleCommunicationReconciliation('busy');
  journal.scheduleCommunicationReconciliation('retry');
  journal.scheduleCommunicationReconciliation('drift');
  assert.equal(journal.dirtyCommunicationProjects.size, 3);
  assert.equal(projectReads, 0);
  journal.startCommunicationReconciliation();
  await until(() => journal.communicationReconciliation.get('retry')?.report === healthy,
    'failed verification retried without another write');
  assert.deepEqual(invalidatedReport, {state: 'pending'});
  assert.deepEqual(errors, [{projectId: 'retry', error: 'Controlled verification failure'}]);
  assert.deepEqual(attempts.map(attempt => attempt.projectId), ['busy', 'retry', 'drift', 'busy', 'retry']);
  assert.equal(journal.communicationReconciliation.get('busy')?.report, healthy);
  assert.equal(journal.communicationReconciliation.get('drift')?.report, drift);
  assert.equal(journal.dirtyCommunicationProjects.size, 0);
  const readsAfterDrain = projectReads;
  const idleStarted = performance.now();
  const cpuStarted = process.cpuUsage();
  await new Promise(resolve => setTimeout(resolve, 350));
  const idleCpu = process.cpuUsage(cpuStarted);
  assert.equal(projectReads, readsAfterDrain, 'no verification database reads once drained');
  t.diagnostic(JSON.stringify({
    burstQueueDepth: 3,
    verificationAttempts: attempts.map(({projectId, at}) => ({projectId, delayMs: Math.round(at - started)})),
    idleMs: Math.round(performance.now() - idleStarted),
    idleProcessCpuMicroseconds: idleCpu.user + idleCpu.system,
    idleProjectReads: projectReads - readsAfterDrain,
  }));
  journal.scheduleCommunicationReconciliation('busy');
  journal.stopCommunicationReconciliation();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(projectReads, readsAfterDrain, 'shutdown cancels the outstanding background verification');
});

test('a stale verification cannot publish after redirty, deletion, or shutdown', options, async t => {
  const stale = {ok: false};
  const current = {ok: true};
  const present = new Set(['redirty', 'delete', 'stop']);
  let pendingRead;
  const journal = createCommunicationJournal({
    store: {
      getProject: id => present.has(id) ? {id} : undefined,
      async reconcileCommunicationEventsCooperatively(id, isCurrent) {
        if (pendingRead) return current;
        const read = Promise.withResolvers();
        pendingRead = {id, isCurrent, resolve: read.resolve};
        return read.promise;
      },
    },
    logReconciliationError: (_id, error) => assert.fail(error),
  });
  t.after(journal.stopCommunicationReconciliation);
  journal.startCommunicationReconciliation();
  journal.scheduleCommunicationReconciliation('redirty');
  await until(() => pendingRead?.id === 'redirty', 'first verification in flight');
  journal.scheduleCommunicationReconciliation('redirty');
  assert.equal(pendingRead.isCurrent(), false);
  pendingRead.resolve(stale);
  await until(() => journal.communicationReconciliation.get('redirty')?.report === current,
    'new generation owns verified evidence');
  pendingRead = undefined;
  journal.scheduleCommunicationReconciliation('delete');
  await until(() => pendingRead?.id === 'delete', 'Project deletion verification in flight');
  present.delete('delete');
  journal.communicationReconciliation.delete('delete');
  journal.dirtyCommunicationProjects.delete('delete');
  assert.equal(pendingRead.isCurrent(), false);
  pendingRead.resolve(stale);
  pendingRead = undefined;
  journal.scheduleCommunicationReconciliation('stop');
  await until(() => pendingRead?.id === 'stop', 'shutdown verification in flight');
  journal.stopCommunicationReconciliation();
  assert.equal(pendingRead.isCurrent(), false);
  pendingRead.resolve(stale);
  await until(() => journal.dirtyCommunicationProjects.has('stop'), 'aborted verification remains pending');
  assert.equal(journal.communicationReconciliation.has('delete'), false);
  assert.deepEqual(journal.communicationReconciliation.get('stop'), {state: 'pending'});
});
