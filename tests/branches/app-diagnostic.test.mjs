import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import test from 'node:test';
import {AgentStore,CoordinationV3Store} from '@ponderosa/agents';
import {withFixture} from '../shared/fixture.mjs';

test('Job Radar diagnostic locates only current authorized exact evidence and never dispatches work',async t=>{
 let store;
 await withFixture(t,async f=>{
  const read=async path=>f.ok(await f.api('GET',path));
  const post=async(path,body)=>f.ok(await f.api('POST',path,body,{'idempotency-key':randomUUID()}));
  const engine='/api/branches/engine';
  const branch=await post('/api/branches',{name:'Application workflow',idempotencyKey:randomUUID()});
  const chat=await post(`/api/branches/${branch.id}/chats`,{label:'Blocked application',defaultEngine:'codex'});
  const agent=await post(`${engine}/projects/${chat.projectId}/agents`,{
   title:'Application Agent',engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID(),
  });
  const other=await post(`${engine}/projects/${chat.projectId}/agents`,{
   title:'Different Agent',engine:'codex',conversationId:chat.id,idempotencyKey:randomUUID(),
  });
  const send=async(agentId,text)=>post(`${engine}/conversations/${chat.id}/direct-messages`,{
   text,idempotencyKey:randomUUID(),recipients:[{agentId}],
  });
  const receipt=await send(agent.id,'Private application instructions');
  const run=(await f.settled(agent.id,[],engine)).runs[0];
  await send(agent.id,'Unrelated work reached a newer Run');
  const recent=(await f.settled(agent.id,[run.id],engine)).runs.map(item=>item.id);
  const foreign=await send(other.id,'Work belonging to another Agent');
  const foreignRun=(await f.settled(other.id,[],engine)).runs[0];
  const {requestIds:[requestId]}=new CoordinationV3Store(store.sqlite).coordinate({
   projectId:chat.projectId,conversationId:chat.id,actorScope:'user:local-operator',idempotencyKey:randomUUID(),
   requests:[{recipientAgentId:agent.id,lifetime:{kind:'indefinite'},payload:{text:'Synthetic work receipt'}}],
  });
  await f.settled(agent.id,recent,engine);
  const turns=f.turns.length;
  const attemptId='attempt:'+randomUUID();
  const owner={branchId:branch.id,projectId:chat.projectId,chatId:chat.id,agentId:agent.id};
  const diagnostic={
   ...owner,attemptId,jobId:'job-one',packetRevision:10,approvalRecorded:true,submissionState:'not_dispatched',
   blocker:'The approved browser session could not be read.',
  };
  const deliveryId=receipt.recipients[0].deliveryId;
  assert.ok(deliveryId);
  let observation={...diagnostic,messageId:receipt.messageId,deliveryId,runId:run.id};
  const reads=[];
  const peer=createServer((req,res)=>{
   reads.push({method:req.method,path:req.url,bearer:req.headers.authorization});
   res.writeHead(observation?200:404,{'content-type':'application/json'}).end(JSON.stringify(observation??{}));
  });
  peer.listen(0,'127.0.0.1');
  await once(peer,'listening');
  const radar=`http://127.0.0.1:${peer.address().port}`;
  const config={
   PONDEROSA_JOB_RADAR_BRANCH_ID:branch.id,PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN:radar,
   PONDEROSA_JOB_RADAR_APPROVAL_TOKEN:'test-loopback',PONDEROSA_JOB_RADAR_OPERATOR_ORIGIN:radar,
  };
  const previous=Object.keys(config).map(key=>[key,process.env[key]]);
  Object.assign(process.env,config);
  try {
   const path='/api/branches/diagnostics/'+encodeURIComponent(attemptId);
   const assertUnavailable=async()=>assert.deepEqual(await read(path),{state:'unavailable'});
   const result=await f.api('GET',path);
   assert.equal(result.status,200);
   assert.equal(result.headers['cache-control'],'private, no-store');
   assert.deepEqual(reads[0],{
    method:'GET',path:'/internal/branches/diagnostic?attemptId='+encodeURIComponent(attemptId),bearer:'Bearer test-loopback',
   });
   assert.deepEqual(result.body,{
    state:'available',source:'Job Radar',agentName:agent.title,
    packetRevision:10,approvalRecorded:true,submissionState:'not_dispatched',blocker:diagnostic.blocker,
    returnUrl:radar+'/#inbox/job-one',record:{kind:'run',id:run.id},
    target:{kind:'work',...owner,focusId:'run:'+run.id},
   });
   assert.equal(JSON.stringify(result.body).includes('Private application instructions'),false);
   const inspector=await read(`${engine}/projects/${chat.projectId}/agent-work?agentId=${agent.id}&focusId=${encodeURIComponent(result.body.target.focusId)}`);
   assert.ok(inspector.items.some(item=>item.id===result.body.target.focusId));

   observation={...diagnostic,messageId:receipt.messageId,deliveryId,returnPath:'//untrusted.test/payload'};
   const delivery=await read(path);
   assert.deepEqual(delivery.record,{kind:'delivery',id:deliveryId});
   assert.equal(delivery.target.focusId,'activation:'+deliveryId);
   assert.equal(delivery.returnUrl,radar+'/#inbox/job-one');

   observation={...observation,runId:randomUUID()};
   assert.deepEqual(await read(path),delivery,'A missing Run cannot hide a separately verified delivery');
   observation={...observation,deliveryId:foreign.recipients[0].deliveryId};
   await assertUnavailable();

   observation={...diagnostic,messageId:receipt.messageId};
   assert.equal((await read(path)).target.focusMessageId,receipt.messageId);

   observation={...diagnostic,requestId};
   const request=await read(path);
   assert.deepEqual(request.record,{kind:'request',id:requestId});
   assert.equal(request.target.focusId,'request:'+requestId);

   observation=diagnostic;
   const pending=await read(path);
   assert.equal(pending.state,'available');
   assert.equal(pending.target,undefined);
   assert.equal(pending.packetRevision,10);

   for(const stale of [
    {...diagnostic,runId:foreignRun.id},
    {...diagnostic,runId:randomUUID()},
    {...diagnostic,messageId:foreign.messageId,deliveryId},
    {...diagnostic,messageId:receipt.messageId,deliveryId:foreign.recipients[0].deliveryId},
    {...diagnostic,chatId:randomUUID()},
    {...diagnostic,attemptId:randomUUID()},
    null,
   ]){
    observation=stale;
    await assertUnavailable();
   }
   observation={...diagnostic,runId:run.id};
   await f.reopen();
   assert.deepEqual(await read(path),result.body);
   store.sqlite.prepare('UPDATE branches SET deleting=1 WHERE id=?').run(branch.id);
   await assertUnavailable();
   assert.equal(f.turns.length,turns);
   assert.ok(reads.every(call=>call.method==='GET'));
  } finally {
   for(const [key,value] of previous) value===undefined?delete process.env[key]:process.env[key]=value;
   peer.closeAllConnections();
   await new Promise(resolve=>peer.close(resolve));
  }
 },{storeFactory:dir=>(store=new AgentStore(dir))});
});
