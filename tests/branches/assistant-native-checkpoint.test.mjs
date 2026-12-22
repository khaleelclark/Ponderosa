import '../shared/workspace-resolution.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {AgentStore, CoordinationV3Store} from '@ponderosa/agents';
import {withFixture, until} from '../shared/fixture.mjs';

const deadlineMs = Number(process.env.PONDEROSA_TEST_CHECKPOINT_DEADLINE_MS ?? 90_000);
const getSource = input => JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1])[0];

test('Native Assistant deadline qualification', {concurrency:2,timeout:130_000}, async t => {
  await Promise.all([false,true].map(replace => t.test(replace ? 'HARD-1216-6' : 'HARD-1216-5', async scenario => {
    let store, taskId, requestId, dueAt, observation, winner, fixtureError, workerSession, milestoneId;
    let dueTurns=0, workerTurns=0, completionTurns=0;
    const label=replace?'Verified one replacement outcome.':'The active attempt expired and needs reconciliation.';
    await withFixture(scenario,async f=>{
      const root=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
      f.ok(await f.api('PUT',`/api/branches/output-apps/${root.agentId}/schedule`,{
        expectedVersionId:root.versionId,expectedSettingsRevision:root.settingsRevision,automatic:false,everyMs:600000,
      }));
      f.ok(await f.api('PATCH','/api/workspace/preferences',{maxConcurrentAgentRuns:replace?1:2}));
      const api='/api/branches/engine', tasksApi='/api/branches/assistant/tasks';
      const headers={'x-ponderosa-assistant':root.agentId};
      const worker=f.ok(await f.api('POST',`${api}/projects/${root.projectId}/agents`,{
        title:'Exact checkpoint worker',engine:'codex',conversationId:root.chatId,managerAgentId:root.agentId,idempotencyKey:randomUUID(),
      }));
      const request=() => new CoordinationV3Store(store.sqlite).getRequest(requestId);
      const taskCall=(session,body)=>f.tool(session,'ponderosa_assistant_task',body).then(f.ok);
      const plan=run=>({output:false,run:async (...args)=>{
        try { await run(...args); }
        catch (error) { fixtureError=error; throw error; }
      }});
      const checked=(read,description,timeout)=>until(()=>{
        if(fixtureError)throw fixtureError;
        return read();
      },description,timeout);
      const initial=plan(async (session,input)=>{
        const {task}=await taskCall(session,{operation:'create',assignment:{
          communicationEventId:getSource(input),outcome:'Verify exact checkpoint output',acceptanceCriteria:['One accepted output'],
        }});
        taskId=task.id;
        dueAt=new Date(Date.now()+deadlineMs).toISOString();
        const result=f.ok(await f.tool(session,'ponderosa_coordinate',{
          recipientAgentId:worker.id,text:'Run the controlled fixture once',completionMode:'record',
          lifetime:{kind:'deadline',at:dueAt},idempotencyKey:'checkpoint-native-request',
        }));
        [requestId]=result.requestIds;
        const args={operation:'watch',taskId,watch:{event:'terminal',commitment:'follow_through',
          target:{kind:'request',id:requestId,checkpoint:{dueAt,policy:'retry_unstarted'}}}};
        const first=await taskCall(session,args);
        assert.equal((await taskCall(session,args)).watch.id,first.watch.id);
        const changed=structuredClone(args);
        changed.watch.target.checkpoint.dueAt=new Date(Date.parse(dueAt)+1000).toISOString();
        assert.equal((await f.tool(session,'ponderosa_assistant_task',changed)).status,409);
        const inaccessible=await f.tool(session,'ponderosa_assistant_task',{operation:'checkpoint',taskId,evidenceId:randomUUID()});
        assert.equal(inaccessible.status,409);
        f.ok(await f.tool(session,'ponderosa_message',{text:'The original checkpoint is saved.'}));
      });
      const announce=async (session,evidenceId) => {
        const args={operation:'notify',taskId,evidenceId,text:label};
        const first=await taskCall(session,args);
        milestoneId=first.communicationEventId;
        assert(milestoneId);
        assert.deepEqual(await taskCall(session,args),{...first,replayed:true});
      };
      const wake=plan(async (session,input)=>{
        dueTurns++;
        const dispatchAt=new Date().toISOString();
        assert.match(input.prompt,/Assistant watch wakes for task IDs/);
        const {task}=await taskCall(session,{operation:'get',taskId});
        const evidence=task.evidence.find(item=>item.state==='native_check_due');
        assert.equal(evidence.referenceId,requestId);
        assert.equal(task.watches.find(item=>item.id===evidence.watchId).lastCheckedAt,undefined);
        const args={operation:'checkpoint',taskId,evidenceId:evidence.id};
        const receipt=await taskCall(session,args);
        assert.equal(receipt.dueAt,dueAt);
        assert.equal(receipt.state,'expired');
        if(replace){
          assert.equal(receipt.disposition,'replacement_queued');
          winner=receipt.winnerRequestId;
          assert(winner);
          assert.equal((await taskCall(session,args)).winnerRequestId,winner);
          assert.equal((await f.tool(session,'ponderosa_assistant_task',{operation:'notify',taskId,evidenceId:evidence.id,text:'Obsolete checkpoint'})).status,409);
        }else{
          assert.equal(receipt.disposition,'reconcile');
          assert.equal(receipt.run.status,'running');
          assert.equal(receipt.winnerRequestId,undefined);
          await announce(session,evidence.id);
        }
        const lease=store.sqlite.prepare(`SELECT attached.attached_at leasedAt, attached.run_id runId
          FROM assistant_task_watch_evidence evidence JOIN scheduler_run_activations attached ON attached.activation_id=evidence.activation_id
          WHERE evidence.id=?`).get(evidence.id);
        observation={dueAt,recordedAt:evidence.recordedAt,...lease,dispatchAt,checkpointHandledAt:new Date().toISOString(),requestId,workerId:worker.id};
      });
      const completion=plan(async session=>{
        completionTurns++;
        const {task,requestResults}=await taskCall(session,{operation:'get',taskId});
        const accepted=requestResults.find(row=>row.requestId===winner);
        assert.equal(accepted.state,'completed');
        assert.equal(accepted.text,label);
        const evidence=task.evidence.find(item=>item.referenceId===winner&&item.state==='completed');
        assert(evidence);
        await taskCall(session,{operation:'update',taskId,revision:task.revision,
          patch:{resultEvidence:{requestId:accepted.requestId,version:accepted.version}}});
        await announce(session,evidence.id);
        const {task:published,deliveries} = await taskCall(session,{operation:'get',taskId});
        assert.equal(deliveries[0].communicationEventId,milestoneId);
        await taskCall(session,{operation:'update',taskId,revision:published.revision,patch:{state:'completed'}});
      });
      const settles=replace ? [initial,wake,completion] : [initial,wake];
      if(replace) {
        initial.hold=true;
        initial.onStart=initial.run;
      }
      f.plans.set(root.agentId,settles);
      f.plans.set(worker.id,[replace ? plan(async session=>{
        workerTurns++;
        assert.notEqual(winner,undefined);
        assert.equal(request().recoverySuccessorRequestId,winner);
        const stale=await f.tool(session,'ponderosa_update_request',{requestId,text:'Late output must not be accepted.'});
        assert.equal(stale.status,409);
        f.ok(await f.tool(session,'ponderosa_update_request',{text:label}));
      }) : {hold:true,output:false,onStart:session=>{ workerTurns++;workerSession=session; }}]);
      f.ok(await f.api('POST',`${api}/agents/${root.agentId}/messages`,{text:'Register one native checkpoint',idempotencyKey:randomUUID()}));
      await checked(async()=>{
        if(!requestId)return false;
        const {tasks}=f.ok(await f.api('GET',tasksApi,undefined,headers));
        return tasks[0]?.scheduledWatches?.some(w=>w.nextCheckAt===dueAt) && tasks[0];
      },'durable native due time',12_000);
      if(replace){
        const before=f.ok(await f.api('GET',tasksApi,undefined,headers)).tasks[0];
        const patch=(action,revision)=>f.api('PATCH',`${tasksApi}/${taskId}`,{action,revision},headers).then(f.ok);
        const paused=(await patch('pause',before.revision)).task;
        await checked(()=>request()?.state==='expired','original native lifetime elapsed',deadlineMs+5000);
        assert.equal(dueTurns,0);
        assert.equal(workerTurns,0);
        await f.reopen();
        assert.equal(f.ok(await f.api('GET',tasksApi,undefined,headers)).tasks[0].state,'paused');
        assert.equal(workerTurns,0);
        await patch('resume',paused.revision);
      }else{
        await checked(()=>workerSession,'original worker attached and injected',10000);
      }
      await checked(()=>observation,'native due wake with no work nudge',deadlineMs+10_000);
      assert(Date.parse(observation.recordedAt)>=Date.parse(dueAt));
      assert(Date.parse(observation.leasedAt)>=Date.parse(dueAt));
      assert(Date.parse(observation.leasedAt)<=Date.parse(observation.dispatchAt));
      assert(Date.parse(observation.dispatchAt)-Date.parse(dueAt)<=10_000,JSON.stringify(observation));
      if(replace){
        await checked(async()=>f.ok(await f.api('GET',tasksApi,undefined,headers)).tasks[0].state==='completed','one accepted winner');
        assert.equal(completionTurns,1);
      }else{
        const late=await f.tool(workerSession,'ponderosa_update_request',{text:'Late output must not be accepted.'});
        assert.equal(late.status,409);
        assert.match(late.body.error,/terminal \(expired\)/);
        assert.equal(store.sqlite.prepare("SELECT COUNT(*) n FROM coordination_request_updates WHERE request_id=? AND kind='completed'").get(requestId).n,0);
        workerSession.finish();
      }
      const verify=async()=>{
        assert.equal(dueTurns,1);
        assert.equal(workerTurns,1);
        assert.equal(request().state,'expired');
        assert.equal(request().recoverySuccessorRequestId,winner);
        const count=store.sqlite.prepare("SELECT COUNT(*) n FROM assistant_task_watch_evidence WHERE state='native_check_due'").get();
        assert.equal(count.n,1);
        assert.equal(store.listAgents(root.projectId).length,2,'no helper worker');
        const detail=await f.detail(root.agentId,api);
        const notices=detail.messages.filter(item=>item.text.includes(label));
        assert.equal(notices.length,1);
        assert.equal(notices[0].communicationEventId,milestoneId);
        assert(notices[0].text.startsWith('**Verify exact checkpoint output**\n\n'));
        assert.equal(detail.messages.filter(item=>item.text.includes('Late output must not be accepted')).length,0);
        return notices[0].createdAt;
      };
      await checked(async()=> (await f.detail(root.agentId,api)).messages.some(item=>item.communicationEventId===milestoneId),'operator milestone projected');
      const milestoneAt=await verify();
      assert(Date.parse(milestoneAt)>=Date.parse(observation.dispatchAt));
      await f.reopen();
      assert.equal(await verify(),milestoneAt);
      console.log(JSON.stringify({case:scenario.name,...observation,milestoneAt,winner,workerTurns,dueTurns,completionTurns}));
    },{storeFactory:dir=>store=new AgentStore(dir),schedulerMaxConcurrentRuns:2});
  })));
});
