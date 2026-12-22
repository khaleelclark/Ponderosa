import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync, existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {AgentStore, BranchStore, CapabilityPolicyStore, CoordinationV3Store} from '@ponderosa/agents';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {until, withFixture} from '../shared/fixture.mjs';

for (const engine of ['codex','claude']) test(`ordinary ${engine} Assistant Send repairs Alder ownership and verifies two resident heartbeats`, {timeout:90_000}, async t => {
  const people = ['Mara', 'Ivo', 'Nell', 'Tess', 'Ren'];
  const residents = new Map(), visited = new Map();
  const userText = 'Make the five residents remember the board.';
  let store, branches, assistantId, original, coreChat, coreAgent, published, board, chatId, createChat, createResident;
  let taskId, first, second, setChatProviderEnabled, finished = false;
  const pins = ({id, branchId, versionId, bindingRevisionId}) => ({branchId:branchId ?? id,versionId,bindingRevisionId});
  const invoke = async (session, name, args) => {
    const result = await session.tool(name,args);
    return {success:result.success, body:JSON.parse(result.text)};
  };
  const run = ({agentId,input}) => {
    if (residents.has(agentId)) return {output:false,run:async session => {
      const name = residents.get(agentId);
      const prior = existsSync(board) ? readFileSync(board,'utf8').split('\n') : [];
      const seen = prior.includes(name+':first');
      const count = (visited.get(agentId) ?? 0)+1;
      assert.equal(seen,count===2);
      appendFileSync(board,name+(count===1?':first\n':':second\n'));
      visited.set(agentId,count);
      const result = await invoke(session,'ponderosa_update_request',{text:name+(seen?' read its first board entry':' wrote its first board entry')});
      assert.equal(result.success,true,JSON.stringify(result.body));
    }};
    if (agentId !== assistantId) return;
    const scope = input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./);
    const wake = input.prompt.includes('Assistant watch wakes for task IDs:');
    if (!scope && !wake) return;
    return {output:false,run:async session => {
      const call = async (name,args) => {
        const result = await invoke(session,name,args);
        assert.equal(result.success,true,JSON.stringify(result.body));
        return result.body;
      };
      const branch = args => call('ponderosa_branches',args);
      const reject = async (args,statusCode) => {
        const result = await invoke(session,'ponderosa_branches',args);
        assert.equal(result.success,false,JSON.stringify(result.body));
        assert.equal(result.body.statusCode,statusCode,JSON.stringify(result.body));
        return result.body;
      };
      const task = args => call('ponderosa_assistant_task',args);
      if (scope && input.prompt.includes(userText) && !taskId) {
        const [communicationEventId] = JSON.parse(scope[1]);
        taskId = (await task({operation:'create',assignment:{communicationEventId,outcome:userText,
          acceptanceCriteria:['Verify that all five persistent residents read their first board entries on heartbeat two.']}})).task.id;
        const before = await branch({operation:'inspect',branchId:original.id});
        const exact = pins(before.branch);
        assert.equal(before.version.definition.steps[0].target.templateRef,'local');
        assert.equal(before.branch.enabled,false);
        assert.equal(before.branch.triggerEnabled,false);
        assert.deepEqual((await branch({operation:'list_chats',branchId:original.id})).items,[]);
        const draft = await branch({operation:'stage',...exact,idempotencyKey:'stage-existing'});
        assert.equal(draft.versionId,original.versionId);
        const definition = {...before.version.definition,templates:{},steps:people.map((name,index)=>({
          id:'resident'+index,kind:'agent',target:{kind:'persistent_organization',ref:name.toLowerCase()},
          instructions:'Write and recall your own entry on the persistent board.',
        })),entry:'resident0',edges:people.slice(1).map((_,index)=>({id:'link'+index,from:'resident'+index,to:'resident'+(index+1),on:'success'}))};
        const wrong = await reject({operation:'validate',...exact,definition,
          bindings:{...before.bindings,agents:Object.fromEntries(people.map(name=>[name.toLowerCase(),coreAgent.id]))}},400);
        assert.match(wrong.error,/persistent Chat in this Branch/);
        const chatEngine = 'claude';
        createChat = {operation:'create_chat',...exact,label:'Alder Crossing Board',engine:chatEngine,idempotencyKey:'board-chat'};
        await reject({...createChat,bindingRevisionId:'stale'},409);
        const policy = new CapabilityPolicyStore(store.sqlite);
        policy.put({scopeKind:'branch',scopeId:original.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.workspaceCreateChat]});
        await reject(createChat,404);
        policy.put({scopeKind:'branch',scopeId:original.id,expectedRevision:1,restrictedCapabilityIds:[]});
        store.sqlite.exec(`CREATE TEMP TRIGGER interrupt_chat_receipt BEFORE INSERT ON workspace_agent_actions
          WHEN NEW.operation='branches.create_chat' BEGIN SELECT RAISE(ABORT,'fixture interruption before commit'); END`);
        try { await reject(createChat,400); } finally { store.sqlite.exec('DROP TRIGGER interrupt_chat_receipt'); }
        assert.deepEqual((await branch({operation:'list_chats',branchId:original.id})).items,[]);
        const both = await Promise.all([branch(createChat),branch(createChat)]);
        assert.deepEqual(both.map(item=>item.replayed).sort(),[false,true]);
        chatId = both[0].chatId;
        assert.equal(both[1].chatId,chatId);
        const {actionId} = both[0];
        assert.equal(both[1].actionId,actionId);
        const chatReceipts = store.sqlite.prepare("SELECT id FROM workspace_agent_actions WHERE operation='branches.create_chat'");
        assert.deepEqual(chatReceipts.all(),[{id:actionId}]);
        t.diagnostic(JSON.stringify({concurrentChatCreate:both.map(({chatId,actionId,replayed})=>({chatId,actionId,replayed})),
          durableReceipts:chatReceipts.all().length}));
        assert.equal(store.getConversation(chatId).branchId,original.id);
        if (engine !== chatEngine) {
          await setChatProviderEnabled(false);
          try {
            const replay = await branch(createChat);
            assert.equal(replay.replayed,true);
            assert.equal(replay.chatId,chatId);
            assert.equal(replay.actionId,actionId);
            assert.match((await reject({...createChat,label:'Changed board'},409)).error,/idempotency conflict/);
            assert.match((await reject({...createChat,idempotencyKey:'new-while-disabled'},409)).error,/provider is unavailable/);
            policy.put({scopeKind:'branch',scopeId:original.id,expectedRevision:2,restrictedCapabilityIds:[CAPABILITY_IDS.workspaceCreateChat]});
            try { await reject(createChat,404); }
            finally { policy.put({scopeKind:'branch',scopeId:original.id,expectedRevision:3,restrictedCapabilityIds:[]}); }
            policy.put({scopeKind:'chat',scopeId:chatId,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.workspaceRead]});
            try { await reject(createChat,404); }
            finally { policy.put({scopeKind:'chat',scopeId:chatId,expectedRevision:1,restrictedCapabilityIds:[]}); }
            assert.deepEqual((await branch({operation:'list_chats',branchId:original.id})).items.map(chat=>chat.id),[chatId]);
            assert.deepEqual(chatReceipts.all(),[{id:actionId}]);
            t.diagnostic('Disabled Chat provider: exact receipt replayed. Changed payload, revoked creation grant, restricted Chat, and fresh creation were refused.');
          } finally { await setChatProviderEnabled(true); }
        }
        assert.equal(store.getConversation(chatId).executionId,undefined);
        board = join(store.getChatContext(chatId).hostPath,'board.txt');
        assert.deepEqual((await branch({operation:'list_residents',branchId:original.id,chatId})).items,[]);
        const baseCreate = {operation:'create_resident',...exact,chatId,engine};
        await reject({...baseCreate,chatId:coreChat.id,name:'Mara',idempotencyKey:'wrong-owner'},404);
        store.sqlite.exec(`CREATE TEMP TRIGGER interrupt_resident_receipt BEFORE INSERT ON workspace_agent_actions
          WHEN NEW.operation='branches.create_resident' BEGIN SELECT RAISE(ABORT,'fixture interruption before commit'); END`);
        try {
          await reject({...baseCreate,name:'Mara',instructions:'Remember your board entry.',idempotencyKey:'resident-Mara'},400);
        } finally { store.sqlite.exec('DROP TRIGGER interrupt_resident_receipt'); }
        assert.deepEqual((await branch({operation:'list_residents',branchId:original.id,chatId})).items,[]);
        for (const name of people) {
          const args = {...baseCreate,name,instructions:'Remember your board entry.',idempotencyKey:'resident-'+name};
          const resident = await branch(args);
          assert.equal(store.getAgent(resident.agentId).role,'Remember your board entry.');
          assert.equal(store.getAgent(resident.agentId).conversationId,chatId);
          residents.set(resident.agentId,name);
          if (name==='Mara') createResident = args;
        }
        await reject({...createResident,name:'Other resident'},409);
        assert.deepEqual((await branch({operation:'list_residents',branchId:original.id,chatId})).items.map(r=>r.name).sort(),[...people].sort());
        const bindings = {...before.bindings,agents:Object.fromEntries([...residents].map(([id,name])=>[name.toLowerCase(),id]))};
        const edit = {...exact,definition,bindings,draftRevision:draft.draftRevision};
        assert.equal((await branch({operation:'validate',...edit})).valid,true);
        const saved = await branch({operation:'save',...edit,idempotencyKey:'resident-bindings'});
        published = await branch({operation:'publish',...exact,draftRevision:saved.draftRevision,idempotencyKey:'publish-residents'});
        assert.equal(published.enabled,false);
        assert.equal(branches.trigger(original.id).enabled,false);
        const result = await branch({operation:'test',...pins(published),taskId,input:'Heartbeat one',idempotencyKey:'first-beat'});
        first = result.executionId;
      } else if (wake && first && !second) {
        assert.equal((await branch({operation:'execution',branchId:original.id,executionId:first})).execution.state,'completed');
        assert.equal((await branch(createChat)).chatId,chatId);
        assert.equal((await branch(createResident)).agentId,[...residents.keys()][0]);
        second = (await branch({operation:'test',...pins(published),taskId,input:'Heartbeat two',idempotencyKey:'second-beat'})).executionId;
      } else if (wake && second && !finished) {
        const outcome = await branch({operation:'execution',branchId:original.id,executionId:second});
        if (outcome.execution.state !== 'completed') return;
        assert.equal(outcome.steps.filter(step=>step.output?.includes('read its first board entry')).length,5);
        const replay = await branch({operation:'test',...pins(published),taskId,input:'Heartbeat two',idempotencyKey:'second-beat'});
        assert.equal(replay.executionId,second);
        const {task:current} = await task({operation:'get',taskId});
        const evidence = current.evidence.find(item=>item.referenceId===second);
        assert.ok(evidence);
        const result = 'Verified that all five residents read their first entries on the second heartbeat.';
        await task({operation:'update',taskId,revision:current.revision,patch:{result}});
        const delivered = await task({operation:'notify',taskId,evidenceId:evidence.id,text:result});
        const {task:publishedTask,deliveries} = await task({operation:'get',taskId});
        assert.equal(deliveries[0].communicationEventId,delivered.communicationEventId);
        await task({operation:'update',taskId,revision:publishedTask.revision,patch:{state:'completed'}});
        finished = true;
      }
    }};
  };
  await withFixture(t,async f => {
    setChatProviderEnabled = async enabled => f.ok(await f.api('PATCH','/api/engines/claude',{enabled}));
    const assistant = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    assistantId = assistant.agentId;
    assert.equal(assistant.engine,engine);
    coreChat = f.ok(await f.api('POST','/api/chats',{label:'Wrong-owner Alder Chat',defaultEngine:engine},{'idempotency-key':randomUUID()}));
    coreAgent = f.ok(await f.api('POST',`/api/projects/${coreChat.projectId}/agents`,{
      title:'Wrong-owner Mara',engine,conversationId:coreChat.id,idempotencyKey:randomUUID(),
    }));
    const branch = branches.create('Alder Crossing','alder-fixture');
    const definition = {schema:'ponderosa.branch.v1',name:'Alder Crossing',entry:'temporary',
      trigger:{kind:'schedule',configRef:'cadence'},templates:{local:{
        schema:'ponderosa.agent-package.v1',mode:'template',kind:'agent',exportedAt:'2026-12-21T00:00:00.000Z',
        sourceLabel:'Temporary Alder',rootRef:'root',agents:[{ref:'root',title:'Temporary Alder',engine:'default',
          managementPermissions:{allowAutomaticDescendantDeletion:false,allowAutomaticDescendantReorganization:false}}],
      }},steps:[{id:'temporary',kind:'agent',target:{kind:'ephemeral_agent',templateRef:'local'},instructions:'Write a temporary board.'}],
      edges:[],controls:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
    const sourceConfig = {scheduleKind:'interval',everyMs:600_000,startsAt:'2035-01-01T00:00:00.000Z'};
    original = branches.deploy({chatId:'',branchId:branch.id,expectedVersionId:'',idempotencyKey:'seed-temporary',definition,
      bindings:{agents:{},directories:{},engines:{default:engine},triggers:{cadence:{enabled:false,sourceConfig}}}},
      undefined,{sourceConfig,nextFireAt:sourceConfig.startsAt});
    branches.setEnabled(original.id,false);
    f.ok(await f.api('POST',`/api/branches/engine/agents/${assistantId}/messages`,{text:userText,idempotencyKey:randomUUID()}));
    await until(()=>finished,'verified second Alder heartbeat',45_000);
    const history = branches.listExecutions(original.id);
    assert.equal(history.length,2);
    for (const execution of history) {
      assert.equal(execution.versionId,published.versionId);
      assert.equal(execution.bindingRevisionId,published.bindingRevisionId);
      assert.equal(execution.state,'completed');
    }
    assert.equal(branches.getBranch(original.id).enabled,false);
    assert.equal(branches.trigger(original.id).enabled,false);
    assert.equal(branches.triggers.listDueScheduleTriggers('2036-01-01T00:00:00.000Z').some(item=>item.branchId===original.id),false);
    assert.equal(visited.size,5);
    assert.deepEqual([...visited.values()],[2,2,2,2,2]);
    assert.equal(store.getConversation(coreChat.id).branchId,undefined);
    assert.equal(store.sqlite.prepare('SELECT COUNT(*) AS n FROM conversations WHERE branch_id=?').get(original.id).n,1);
    await f.settled(assistantId,[],'/api/branches/engine');
    await f.reopen();
    assert.equal(branches.listExecutions(original.id).length,2);
    assert.equal(store.sqlite.prepare('SELECT COUNT(*) AS n FROM conversations WHERE branch_id=?').get(original.id).n,1);
    assert.equal(store.getConversation(chatId).branchId,original.id);
    for (const id of residents.keys()) assert.equal(store.getAgent(id).conversationId,chatId);
    assert.equal(readFileSync(board,'utf8').trim().split('\n').length,10);
    t.diagnostic(JSON.stringify({branchId:original.id,chatId,published,residents:[...residents],first,second}));
  },{storeFactory:directory=>{
    store = new AgentStore(directory);
    branches = new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
    return store;
  },diagnosticProvider:true,providerInstalled:id=>id===engine,providerRunPlan:run});
});

test('Assistant workflow lifecycle requires fresh native Decisions and keeps retry on the admitted execution', {timeout:90_000},async t=>{
  let store, branches;
  await withFixture(t,async f=>{
    const assistant = f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const decisions = new Map();
    let completed = false, runError;
    const runPath = `/api/branches/engine/agents/${assistant.agentId}/messages`;
    const send = text=>f.api('POST',runPath,{text,idempotencyKey:randomUUID()});
    f.plans.set(assistant.agentId,[{output:false,run:async (session,input)=>{
      try {
        async function tool(name,args,status=200) {
          const result = await f.tool(session,name,args);
          assert.equal(result.status,status,JSON.stringify(result.body));
          return result.body;
        }
        let steeringInjectionId;
        const branch = (args,status) => tool('ponderosa_branches',{...args,...(steeringInjectionId?{steeringInjectionId}:{})},status);
        const [communicationEventId] = JSON.parse(input.prompt.match(/Assistant assignment source IDs for this Run: (\[[^\n]+?\])\./)[1]);
        const {task} = await tool('ponderosa_assistant_task',{operation:'create',assignment:{communicationEventId,
          outcome:'Exercise controlled workflow lifecycle',acceptanceCriteria:['Verified native lifecycle and bounded recovery']}});
        const draft = await branch({operation:'create',name:'Lifecycle fixture',idempotencyKey:'life-create'});
        const {branchId} = draft;
        const original = {branchId,versionId:'',bindingRevisionId:'',draftRevision:draft.draftRevision};
        const marker = join(f.root,'retry-ready');
        const sourceConfig = {scheduleKind:'interval',everyMs:600_000,startsAt:'2035-01-01T00:00:00.000Z'};
        const definition = {schema:'ponderosa.branch.v1',name:'Reviewed lifecycle fixture',entry:'render',
          trigger:{kind:'schedule',configRef:'cadence'},parameters:{word:{type:'text',default:'sample'}},
          steps:[{id:'render',kind:'script',runtime:'node',cwdRef:'root',timeoutMs:2000,
            source:`import {existsSync} from 'node:fs'; if (!existsSync(${JSON.stringify(marker)})) process.exit(5); console.log('verified');`}],
          controls:[],edges:[],policy:{maxConcurrentExecutions:1,failure:{action:'stop'}}};
        const bindings = {agents:{},directories:{root:f.root},triggers:{cadence:{enabled:true,sourceConfig}}};
        const diff = await branch({operation:'diff',...original,definition,bindings});
        assert(diff.preview.operations.some(op=>op.ref==='render'));
        const saved = await branch({operation:'save',...original,definition,bindings,idempotencyKey:'life-save'});
        const version = await branch({operation:'publish',...original,draftRevision:saved.draftRevision,idempotencyKey:'life-publish'});
        const pins = {branchId,versionId:version.versionId,bindingRevisionId:version.bindingRevisionId};
        const inspect = await branch({operation:'inspect',branchId});
        const configuration = {...inspect.configuration,parameters:{word:'reviewed'}};
        assert.equal(inspect.schedule.enabled,false);
        const approved = async (operation,idempotencyKey) => {
          const plan = await branch({operation,...pins,idempotencyKey});
          assert.equal(plan.state,'awaiting_approval');
          decisions.set(idempotencyKey,plan.decisionId);
          const acknowledged = await until(()=>decisions.get(idempotencyKey)?.acknowledged,idempotencyKey+' human approval');
          steeringInjectionId = acknowledged;
          return plan.decisionId;
        };
        await branch({operation:'enable',...pins,decisionId:'unrelated'},404);
        const stale = await approved('request_enable','stale-review');
        const command = {operation:'configure',...pins,configurationRevision:inspect.configurationRevision,configuration,idempotencyKey:'variables'};
        const configured = await branch(command);
        assert.equal(configured.configurationRevision,inspect.configurationRevision+1);
        assert.equal((await branch({operation:'inspect',branchId})).configuration.parameters.word,'reviewed');
        await branch({...command,idempotencyKey:'stale-config'},400);
        await branch({operation:'enable',...pins,decisionId:stale},400);
        const admitted = await branch({operation:'test',...pins,taskId:task.id,input:'Controlled sample',idempotencyKey:'test'});
        t.diagnostic('Admitted test '+admitted.executionId);
        const failed = await until(()=> {
          const execution = branches.execution(admitted.executionId);
          return execution?.state==='failed' && execution;
        },'failed first attempt');
        t.diagnostic('First attempt failed at revision '+failed.revision);
        const result = await branch({operation:'execution',branchId,executionId:admitted.executionId});
        assert.equal(result.attempts.length,1);
        const retry = {operation:'retry_attempt',branchId,executionId:admitted.executionId,
          executionRevision:failed.revision,attemptId:result.attempts[0].id,reason:'Fixture verified the local prerequisite',idempotencyKey:'retry'};
        await branch({...retry,executionRevision:failed.revision+1},400);
        appendFileSync(marker,'ready');
        await branch(retry);
        t.diagnostic('Retry admitted for the original execution');
        await until(()=>branches.execution(admitted.executionId)?.state==='completed','exact retry completion');
        await branch(retry);
        assert.equal((await branch({operation:'execution',branchId,executionId:admitted.executionId})).attempts.length,2);
        assert.equal((await branch({operation:'history',branchId,historyKind:'executions'})).items.length,1);
        assert.equal((await branch({operation:'history',branchId,historyKind:'versions'})).items[0].id,version.versionId);
        const enable = await approved('request_enable','fresh-enable');
        assert.equal((await branch({operation:'enable',...pins,decisionId:enable})).enabled,true);
        assert.equal(branches.trigger(branchId).enabled,true);
        const enabledRemoval = await approved('request_delete','enabled-delete');
        assert.equal((await branch({operation:'disable',...pins,idempotencyKey:'disable'})).enabled,false);
        assert.equal(branches.trigger(branchId).enabled,false);
        await branch({operation:'delete',...pins,decisionId:enabledRemoval},409);
        const obsoleteRemoval = await approved('request_delete','stale-delete');
        const chat = await branch({operation:'create_chat',...pins,label:'New exact owned Chat',engine:'codex',idempotencyKey:'new-owner'});
        await branch({operation:'delete',...pins,decisionId:obsoleteRemoval},409);
        assert.equal(store.getConversation(chat.chatId).branchId,branchId);
        const removal = await approved('request_delete','delete');
        const deleted = await branch({operation:'delete',...pins,decisionId:removal});
        assert.ok(deleted.deleted || deleted.pending);
        await until(()=>!branches.getBranch(branchId),'native Branch deletion');
        assert.equal(store.getConversation(chat.chatId),undefined);
        assert.equal((await branch({operation:'delete',...pins,decisionId:removal})).replayed,true);
        completed = true;
      } catch (error) { runError=error; throw error; }
    }}]);
    f.ok(await send('Set up and verify the disposable lifecycle workflow.'));
    for (const key of ['stale-review','fresh-enable','enabled-delete','stale-delete','delete']) {
      const id = await until(()=>{if(runError)throw runError;return decisions.get(key);},key+' Decision',30_000);
      const before = f.steers.length;
      f.ok(await f.api('POST',`/api/branches/engine/decisions/${id}/respond`,{optionId:'approve'}));
      const delivered = await until(()=>f.steers[before],key+' answer delivery');
      decisions.set(key,{acknowledged:delivered.input.clientMessageId});
    }
    await until(()=>{if(runError)throw runError;return completed;},'Assistant lifecycle verified');
  },{storeFactory:directory=>{
    store = new AgentStore(directory);
    branches = new BranchStore(store.sqlite,new CoordinationV3Store(store.sqlite));
    return store;
  }});
});
