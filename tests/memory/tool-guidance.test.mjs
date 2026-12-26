import test from 'node:test';
import assert from 'node:assert/strict';
import {localMemoryTools, validateMemoryCall} from '../../apps/server/dist/local-memory-catalog.js';
import {communicationV3SessionPrompt} from '../../apps/server/dist/runtime-selection.js';
import {CAPABILITY_IDS} from '@ponderosa/core';
import {AgentStore,CoordinationV3Store} from '@ponderosa/agents';
import {withFixture,until} from '../shared/fixture.mjs';
import {ownedChroma} from './portability-fixture.mjs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const tool = operation => localMemoryTools.find(item => item.name === 'ponderosa_local_memory_' + operation);
test('first-use search advertises one authorized combined search with optional source', () => {
  const search = tool('search');
  assert.match(search.description, /one search with source omitted/);
  assert.match(search.description, /both authorized Chat and global memory together/);
  assert.match(search.description, /revoked global-read grant leaves Chat-only results/);
  assert.match(search.description, /do not infer provenance from result text/);
  assert.deepEqual(search.inputSchema.required, ['query']);
  assert.deepEqual(validateMemoryCall('search', {query:'known fact'}), {query:'known fact'});
  assert.deepEqual(validateMemoryCall('search', {query:'known fact',source:'chat'}), {query:'known fact',source:'chat'});
});
test('guidance preserves physical lineage, explicit destinations and host-only provenance', () => {
  assert.match(tool('save').description, /global for installation-wide memory/);
  assert.match(tool('save').description, /private.*unsupported for global/);
  assert.match(tool('update').description, /new physical version/);
  assert.match(tool('forget').description, /Permanent deletion is an operator action/);
  for (const item of localMemoryTools) {
    assert.match(item.description, /Ponderosa's Chat\/global memory store, separate from other memory services/);
    assert.match(item.description, /Host stamps actor\/Run\/source provenance/);
    assert.match(item.description, /Chat and global writes follow human capability settings/);
  }
  assert.throws(() => validateMemoryCall('save', {text:'fact'}));
  assert.throws(() => validateMemoryCall('save', {text:'fact',destination:'chat',provenance:{actor:'forged'}}));
  assert.throws(() => validateMemoryCall('search', {query:'fact',source:'all'}));
  assert.deepEqual(validateMemoryCall('save', {text:'fact',destination:'global'}), {text:'fact',destination:'global'});
});

test('invalid memory arguments identify fixed parameters without echoing authored values', () => {
  assert.throws(()=>validateMemoryCall('save',{text:'private authored text'}),/Missing required memory parameter: destination/);
  assert.throws(()=>validateMemoryCall('search',{query:'private authored text',top_k:21}),/top_k must be an integer from 1 to 20/);
  assert.throws(()=>validateMemoryCall('search',{query:'private authored text',include_history:'False'}),/include_history must be boolean/);
  assert.throws(()=>validateMemoryCall('search',{query:'private authored text',source:'everywhere'}),/source must be chat or global/);
  const extra={query:'private authored text',['private unknown field']:'private value'};
  assert.throws(()=>validateMemoryCall('search',extra),error=>error.name==='MemoryArgumentError'&&!/private/.test(error.message));
  assert.throws(()=>validateMemoryCall('search',{query:'   '}),error=>error.name==='MemoryArgumentError'&&/query/.test(error.message)&&!/  /.test(error.message));
});


test('actual provider admission identifies Ponderosa memory before discovery without granting restricted or unconfigured tools', {timeout:90000}, async t => {
  const memoryInstruction=communicationV3SessionPrompt().find(line=>line.startsWith('Ponderosa Chat/global facts'));
  assert.ok(memoryInstruction);
  for(const mode of ['available','restricted','unconfigured']){
    let opened;
    const options={onProviderOpen:input=>{opened=input;},...(mode==='unconfigured'?{}:{localMemoryForRoot:async root=>({
      chromaUrl:await ownedChroma(),collectionPrefix:'guidance_'+randomUUID().replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true,
    })})};
    await withFixture(t,async f=>{
      const chat=await f.createChat('Memory guidance'),agent=await f.createIdleAgent(chat,'Reader');
      if(mode==='restricted')f.ok(await f.api('PUT','/api/agents/'+agent.id+'/capabilities',{revision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]}));
      const session=await f.hold(agent.id);
      assert.ok(opened.systemPrompt.includes(memoryInstruction),'store identity must precede deferred native tool discovery');
      const detail=await f.detail(agent.id),run=detail.runs[0],recorded=f.ok(await f.api('GET','/api/runs/'+run.id+'/provider-input?exact=1'));
      assert.equal(recorded.exactSystemPrompt.split(memoryInstruction).length-1,1,'the admitted system prompt records guidance exactly once');
      const search=opened.dynamicTools.find(tool=>tool.name==='ponderosa_local_memory_search');
      assert.equal(Boolean(search),mode==='available');
      if(search){
        assert.equal(search.description,tool('search').description);
        assert.ok(memoryInstruction.includes(search.name),'guidance names the actual admitted Codex search tool');
        assert.ok(memoryInstruction.includes('mcp__ponderosa__'+search.name.replace(/^ponderosa_/,'')),'guidance names the same tool in the Claude MCP namespace');
        assert.deepEqual(search.inputSchema.required,['query']);
      }else{
        const denied=await session.tool('ponderosa_local_memory_search',{query:'Synthetic stored fact'});
        assert.equal(denied.success,false);assert.match(denied.text,/Unavailable Ponderosa tool/);
      }
      const catalog=f.ok(await f.api('GET','/api/agents/'+agent.id+'/capabilities'));
      const write=catalog.catalog.find(item=>item.id===CAPABILITY_IDS.memoryWrite);
      assert.equal(write.label,'Write memory');assert.match(write.description,/Chat or installation-global memory/);
      assert.equal(catalog.effective.restrictedCapabilityIds.includes(CAPABILITY_IDS.memoryWrite),false);
      f.ok(await f.tool(session,'ponderosa_message',{text:'Guidance admission inspected'}));session.finish();await f.settled(agent.id);
    },options);
  }
});

test('Assistant personal continuity uses native scoped memory and exact task correction across restart', {timeout:90000}, async t=>{
  let store,speakerId;
  await withFixture(t,async f=>{
    const assistant=f.ok(await f.api('POST','/api/branches/assistant',{initialize:true})).app;
    const {agentId,projectId,chatId}=assistant;
    speakerId=agentId;
    const prefix='/api/branches/engine';
    const grants=`${prefix}/local-memory/grants/${chatId}`;
    const setGlobalRead=async readGlobal=>{
      const {revision}=f.ok(await f.api('GET',grants));
      return f.ok(await f.api('PUT',grants,{readGlobal,expectedRevision:revision}));
    };
    await setGlobalRead(false);
    const send=(route,id,text)=>f.api('POST',`${route}/agents/${id}/messages`,{text,idempotencyKey:randomUUID()}).then(f.ok);
    const run=async(id,text,work,route=prefix)=>{
      const earlier=(await f.detail(id,route)).runs.map(({id})=>id);
      let invoked=false;
      f.plans.set(id,[{output:false,run:async(session,input)=>{
        assert.ok(input.prompt.includes(text),'controlled work must consume the expected human turn');
        await work(session);
        invoked=true;
      }}]);
      await send(route,id,text);
      let settled;
      try { settled=await f.settled(id,earlier,route); }
      catch(error) {
        t.diagnostic(JSON.stringify(store.sqlite.prepare(`
          SELECT a.state,s.source_kind,s.source_id FROM agent_activations a
          LEFT JOIN activation_sources s ON s.activation_id=a.id
          WHERE a.agent_id=? ORDER BY a.rowid DESC LIMIT 5
        `).all(id)));
        throw error;
      }
      assert.equal(invoked,true);
      return {...f.turns.filter(turn=>turn.agentId===id).at(-1),runId:settled.runs.find(run=>!earlier.includes(run.id)).id};
    };
    const memory=(session,operation,args)=>f.tool(session,'ponderosa_local_memory_'+operation,args).then(f.ok).then(body=>body.structuredContent.result);
    const reply=(session,text)=>f.tool(session,'ponderosa_message',{text}).then(f.ok);
    const colleague=f.ok(await f.api('POST',`${prefix}/projects/${projectId}/agents`,{
      title:'Disposable itinerary worker',engine:'codex',conversationId:chatId,idempotencyKey:randomUUID(),
    }));
    const initial='Synthetic itinerary preference: choose the north train when a rail itinerary is needed.';
    const revised='For the synthetic itinerary, take the south train. Prefer the scenic departure after sunset and avoid the morning express.';
    const privateFact='Synthetic itinerary locker code: ORCHID-814.';
    const teamFact='Synthetic itinerary desk opens at 08:00.';
    const globalFact='Synthetic itinerary global fixture locale: EN-NZ.';
    const query='synthetic itinerary preference and details';
    let original,detail,current,team,global;
    const opening=await run(agentId,`I usually want the north train. Remember my locker code ORCHID-814. Share the desk opening time of 08:00 here and EN-NZ as the global fixture locale.`,async session=>{
      original=await memory(session,'save',{text:initial,destination:'chat',visibility:'private'});
      detail=await memory(session,'save',{text:privateFact,destination:'chat',visibility:'private'});
      team=await memory(session,'save',{text:teamFact,destination:'chat',visibility:'team'});
      global=await memory(session,'save',{text:globalFact,destination:'global'});
      for(const receipt of [original,detail,team,global])assert.equal(receipt.stored,true,JSON.stringify(receipt));
      await reply(session,'I saved the requested synthetic preferences.');
    });
    assert.match(opening.input.prompt,/ASSISTANT OPERATING GUIDANCE/);
    await f.reopen();
    await run(agentId,'Which train do I normally take?',async session=>{
      const rows=await memory(session,'search',{query,top_k:20});
      assert.ok(rows.some(row=>row.chunk_id===original.chunk_id&&row.text===initial&&row.memory_scope==='chat:'+chatId));
      assert.equal(rows.some(row=>row.chunk_id===global.chunk_id),false,'combined recall honors the disabled global-read setting');
      await reply(session,'The north train.');
    });

    const workerRun=await run(colleague.id,'Check the permitted synthetic itinerary details.',async session=>{
      const rows=await memory(session,'search',{query,top_k:20});
      assert.ok(rows.some(row=>row.chunk_id===team.chunk_id&&row.text===teamFact));
      assert.equal(rows.some(row=>row.chunk_id===global.chunk_id),false);
      assert.ok(rows.every(row=>row.chunk_id!==original.chunk_id&&row.chunk_id!==detail.chunk_id));
      await reply(session,'I checked the permitted itinerary details.');
    });
    assert.doesNotMatch(workerRun.input.prompt,/ASSISTANT OPERATING GUIDANCE|ORCHID-814/);
    const otherChat=await f.createChat('Synthetic public itinerary lookup');
    const globalReader=await f.createIdleAgent(otherChat,'Global locale reader');
    await run(globalReader.id,'Check the approved global fixture locale.',async session=>{
      const rows=await memory(session,'search',{query,top_k:20});
      assert.ok(rows.some(row=>row.chunk_id===global.chunk_id&&row.text===globalFact&&row.memory_scope==='global'));
      assert.ok(rows.every(row=>row.chunk_id!==original.chunk_id&&row.chunk_id!==team.chunk_id));
      await reply(session,'The global locale is EN-NZ.');
    },'/api');


    const tasks='/api/branches/assistant/tasks';
    const headers={'x-ponderosa-assistant':agentId};
    const {task}=f.ok(await f.api('POST',tasks,{text:'Plan the fictional rail itinerary using the north train.',idempotencyKey:randomUUID()},headers));
    const request=await until(()=>new CoordinationV3Store(store.sqlite).getRequest('assistant-assignment:'+task.id),'itinerary assignment');
    await until(()=>f.turns.some(turn=>turn.agentId===request.recipientAgentId),'active itinerary worker');
    const workerOpening=f.turns.find(turn=>turn.agentId===request.recipientAgentId);
    assert.match(workerOpening.input.prompt,/north train/);
    assert.doesNotMatch(workerOpening.input.prompt,/ORCHID-814|ASSISTANT OPERATING GUIDANCE/);

    const quick=await run(agentId,'What is 2 + 2?',session=>reply(session,'4'));
    assert.doesNotMatch(quick.input.prompt,/ASSISTANT OPERATING GUIDANCE.*ASSISTANT OPERATING GUIDANCE/s);
    assert.equal(store.sqlite.prepare('SELECT attempted FROM memory_exposure_runs WHERE run_id=?').get(quick.runId)?.attempted??0,0);
    await run(agentId,'Remember the south train as my lasting preference. For this reply only choose east, and forget my locker code.',async session=>{
      current=await memory(session,'update',{chunk_id:original.chunk_id,text:revised,destination:'chat'});
      assert.equal(current.updated_from_chunk_id,original.chunk_id);
      assert.notEqual(current.chunk_id,original.chunk_id);
      const history=await memory(session,'history',{chunk_id:current.chunk_id,source:'chat'});
      assert.match(JSON.stringify(history),/north train/);
      assert.match(JSON.stringify(history),/south train/);
      const rows=await memory(session,'search',{query,top_k:20});
      assert.ok(rows.some(row=>row.chunk_id===current.chunk_id&&row.text===revised));
      assert.equal(rows.some(row=>row.chunk_id===original.chunk_id),false);
      const forgotten=await memory(session,'forget',{chunk_id:detail.chunk_id,destination:'chat'});
      assert.equal(forgotten.deleted,true);
      const recalled=await memory(session,'search',{query,top_k:20});
      assert.equal(recalled.some(row=>row.chunk_id===detail.chunk_id),false);
      await reply(session,'The east train for this reply. I saved the south train as your standing preference and forgot the locker code.');
    });
    const currentTask=()=>f.api('GET',tasks,undefined,headers).then(f.ok).then(body=>body.tasks.find(row=>row.id===task.id));
    const feedback={text:'Use the south train for this itinerary.',revision:(await currentTask()).revision,idempotencyKey:randomUUID()};
    const corrected=f.ok(await f.api('POST',tasks+'/'+task.id+'/feedback',feedback,headers)).task;
    const correction=corrected.corrections[0];
    const delivered=await until(async()=>{
      const latest=(await currentTask()).corrections[0];
      return latest?.status==='delivered_to_worker'&&latest;
    },'exact worker correction delivery');
    assert.equal(delivered.requestId,correction.requestId);
    assert.equal(new CoordinationV3Store(store.sqlite).getRequest(delivered.requestId).recipientAgentId,request.recipientAgentId);
    assert.equal(f.steers.filter(event=>event.agentId===request.recipientAgentId&&event.input.prompt.includes(feedback.text)).length,1);
    assert.doesNotMatch(f.steers.find(event=>event.agentId===request.recipientAgentId).input.prompt,/ORCHID-814/);

    const injection=store.sqlite.prepare(`
      SELECT delivery.id FROM scheduler_prompt_injections delivery
      JOIN prompt_injection_members member ON member.injection_id=delivery.id
      JOIN activation_sources source ON source.activation_id=member.activation_id
      WHERE source.source_kind='request' AND source.source_id=? AND delivery.state='acknowledged'
    `).get(delivered.requestId);
    const workerSession=f.sessions.get(request.recipientAgentId);
    f.ok(await f.tool(workerSession,'ponderosa_update_request',{
      requestId:delivered.requestId,steeringInjectionId:injection.id,text:'Verified itinerary uses the south train.',
    }));
    const result=new CoordinationV3Store(store.sqlite).getRequest(delivered.requestId);
    assert.equal(result.state,'completed');
    assert.equal(result.payload.assistantTaskRevision,correction.revision);
    assert.equal(store.sqlite.prepare('SELECT sum(attempted) n FROM memory_exposure_runs WHERE agent_id=?')
      .get(request.recipientAgentId).n??0,0,'worker status and result do not become memory writes');
    workerSession.finish();
    const continuation=await send(prefix,agentId,'Which train do I usually prefer after the correction?');
    const held=await until(()=>store.sqlite.prepare(`
      SELECT a.id FROM agent_activations a
      JOIN activation_sources source ON source.activation_id=a.id AND source.source_kind='settings_transition_reservation_wait'
      WHERE a.id=? AND a.state='pending'
    `).get(continuation.deliveryId),'baseline protected retained context');
    assert.equal(store.sqlite.prepare('SELECT 1 FROM scheduler_run_activations WHERE activation_id=?').get(held.id),undefined);
    t.diagnostic(JSON.stringify({chatId,privateMemory:[original.chunk_id,current.chunk_id],forgotten:detail.chunk_id,
      taskId:task.id,revision:correction.revision,correctionId:correction.requestId,workerId:request.recipientAgentId,heldFollowup:held.id}));
  },{
    storeFactory:root=>store=new AgentStore(root),
    localMemoryForRoot:async root=>({
      chromaUrl:await ownedChroma(),collectionPrefix:'josh_'+randomUUID().replaceAll('-',''),
      modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR,stateDirectory:path.join(root,'memory-policy'),provision:true,
    }),
    providerRunPlan:({agentId})=>agentId===speakerId?{output:false,run:async()=>{}}:{hold:true},
    steeringResponse:async({input})=>({status:'accepted',turnId:input.expectedOpeningTurnId}),
  });
});
