import {BoundedSseWriter,envelope} from '../../apps/server/dist/sse.js';
import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {EventEmitter,once} from 'node:events';
import net from 'node:net';
import {CapabilityPolicyStore} from '../../packages/agents/dist/index.js';
import {CAPABILITY_IDS} from '../../packages/core/dist/index.js';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const {PonderosaMemory}=await import(createRequire(new URL('../../apps/server/package.json',import.meta.url)).resolve('@local-memory/mcp-node-private/ponderosa'));
import { randomBytes, randomUUID } from 'node:crypto';
import { AgentStore, CoordinationV3Store, BranchStore } from '../../packages/agents/dist/index.js';
import { createServer } from '../../apps/server/dist/app.js';
import { isAgentStreamEvent } from '../../apps/server/dist/sse.js';
import { mapCodexAppServerNotification } from '../../packages/engines/dist/index.js';
import { PONDEROSA_VOICE_REPLY_TOOL, PONDEROSA_REPLY_STREAM_TOOL } from '../../packages/core/dist/index.js';
import { createProviderDynamicToolHandler } from '../../apps/server/dist/routes/provider-dynamic-tool-handler.js';
import { localMemoryFor } from '../../apps/server/dist/local-memory.js';
import { VoiceReplyStream } from '../../apps/server/dist/voice-reply-stream.js';
const snapshot=()=>({projectId:'p',conversationId:'c',agentId:'a',messageId:'m',runId:'r',fence:1,streamId:'s',sequence:0,text:'',state:'open',acceptedAt:'2026-10-10T00:00:00Z'});
const candidate=(kind,text='',patch={})=>({type:'response_text',providerTurnId:'provider-turn',itemId:'item',phase:'final_answer',kind,text,...patch});
const armedStream=(steering=[])=>{const initial=snapshot(),s=new VoiceReplyStream(initial,steering,'authorize');s.observeWork({type:'tool_result',id:'authorize',output:'',isError:false,voiceReplyStreamId:initial.streamId});return s;};
test('candidate bytes cannot precede an exact explicit-success normalized acknowledgement',()=>{
 const s=new VoiceReplyStream(snapshot(),[],'authorize');
 assert.equal(s.accept(candidate('start'),'at'),true);
 assert.equal(s.snapshot.state,'failed');
 s.observeWork({type:'tool_result',id:'authorize',output:'',isError:false,voiceReplyStreamId:'s'});
 assert.equal(s.accept(candidate('complete','Forbidden'),'at'),false);assert.equal(s.finalText(),undefined);
});
test('scoped SSE checks current authority at drain and discards every unsent frame on revocation', () => {
 for (const revoked of [false,true]) {
  const raw=new EventEmitter(), frames=[];
  raw.write=frame=>{frames.push(frame);return frames.length>1;};
  let allowed=true, failures=0;
  const writer=new BoundedSseWriter(raw,()=>failures++,()=>allowed);
  assert.ok(writer.write('reply',0,{text:'synthetic first frame'}));
  assert.ok(writer.write('reply',1,{text:'synthetic pending frame'}));
  assert.ok(writer.write('heartbeat',undefined,{}));
  assert.equal(frames.length,1,'nothing queued reaches the writable before drain');
  allowed=!revoked;
  raw.emit('drain');
  if(revoked){
   assert.equal(frames.length,1,'revocation discards queued application frames');
   assert.equal(failures,1);
   assert.equal(raw.listenerCount('drain'),0);
   assert.equal(writer.write('reply',2,{text:'synthetic late frame'}),false);
  }else{
   assert.match(frames[1],/synthetic pending frame/);
   assert.match(frames[2],/event: heartbeat/);
   assert.equal(failures,0);
  }
  writer.dispose();
 }
});
test('voice publishes the first sentence while the next sentence is partial',()=>{
 const stream=armedStream();stream.accept(candidate('start'),'start');
 assert.equal(stream.accept(candidate('delta','The'),'fragment'),true);
 assert.equal(stream.snapshot.firstSentenceAt,undefined);
 assert.equal(stream.accept(candidate('delta',' second test reached you. This'),'sentence'),true);
 assert.equal(stream.snapshot.text,'The second test reached you. This');
 assert.equal(stream.snapshot.firstSentenceAt,'sentence');
 assert.equal(stream.snapshot.firstSentencePublishedAt,'sentence');
 assert.equal(stream.accept(candidate('delta',' follows once. More'),'remainder'),false);
 assert.equal(stream.snapshot.text,'The second test reached you. This');
});
test('voice distinguishes decimal fragments, abbreviations and unresolved Markdown',()=>{
 const stream=armedStream();stream.accept(candidate('start'),'start');
 stream.accept(candidate('delta','Dr. Smith measured 3.'),'fragment');
 assert.equal(stream.accept(candidate('delta','14. **Details'),'complete'),true);
 assert.equal(stream.snapshot.text,'Dr. Smith measured 3.14. **Details');
 assert.equal(stream.snapshot.firstSentenceAt,'complete');
 for (const opening of ['[Link (','`code. ','**Details. ']) {
  const markup=armedStream();markup.accept(candidate('start'),'start');
  markup.accept(candidate('delta',opening),'first');
  assert.equal(markup.accept(candidate('delta','unfinished text'),'second'),false);
  assert.equal(markup.snapshot.firstSentenceAt,undefined);
 }
});
test('stream orders one item, reconciles completion and bounds text/events',()=>{
 const s=armedStream();s.accept(candidate('start'),'at');
 s.accept(candidate('delta','First sentence. '),'first');s.accept(candidate('delta','Tail'),'second');
 assert.equal(s.snapshot.firstTextAt,'first');assert.equal(s.finalText(),undefined);
 s.accept(candidate('complete','First sentence. Tail'),'complete');assert.equal(s.finalText(),'First sentence. Tail');
 s.complete('canonical-time');assert.equal(s.snapshot.completedAt,'canonical-time');
 const b=armedStream();b.accept(candidate('start'),'at');b.accept(candidate('delta','x'.repeat(10001)),'at');assert.equal(b.snapshot.state,'failed');assert.equal(b.finalText(),undefined);
});
test('commentary, foreign item, invalidation and unsupported phase cannot yield early response',()=>{
 const s=armedStream();assert.equal(s.accept(candidate('start','',{phase:'commentary'}),'at'),false);
 s.accept(candidate('start','',{phase:'unknown'}),'at');assert.equal(s.accept(candidate('delta','secret',{phase:'unknown'}),'at'),false);assert.equal(s.snapshot.text,'');
 assert.equal(s.accept(candidate('delta','foreign',{itemId:'foreign'}),'at'),false);
 s.accept(candidate('complete','Fallback',{phase:'unknown'}),'at');assert.equal(s.snapshot.state,'open');assert.equal(s.finalText(),'Fallback');
 s.invalidate();assert.equal(s.finalText(),undefined);assert.equal(s.accept(candidate('delta','late'),'at'),false);
});
test('scoped text follows canonical Unicode and steering normalization across deltas',()=>{
 const s=armedStream(['steering-id']);s.accept(candidate('start'),'at');
 s.accept(candidate('delta','  Cafe'),'at');s.accept(candidate('delta','\u0301 references steering-'),'at');s.accept(candidate('delta','id. '),'at');
 assert.equal(s.snapshot.text,'Café references [steering reference]. ');
 s.accept(candidate('complete','  Cafe\u0301 references steering-id. '),'at');
 assert.equal(s.finalText(),'Café references [steering reference].');
});
test('rapid phrase backpressure stops telemetry but retains the final authorized answer',()=>{
 const s=armedStream();s.accept(candidate('start'),'at');
 for(let i=0;i<270;i++)s.accept(candidate('delta','A. '),'at');
 assert.equal(s.snapshot.state,'failed');assert.ok(s.snapshot.sequence<=256);
 const seq=s.snapshot.sequence;s.accept(candidate('delta','late'),'at');assert.equal(s.snapshot.sequence,seq);
 s.accept(candidate('complete','A. '.repeat(270)),'at');assert.equal(s.finalText(),'A. '.repeat(270).trim());
 s.invalidate();assert.equal(s.finalText(),undefined);
});
async function boundedWait(condition,label){const deadline=Date.now()+7000;while(!condition()){assert.ok(Date.now()<deadline,label);await new Promise(r=>setTimeout(r,10));}}

let chroma;
async function isolatedChroma(){
 if(chroma)return chroma.url;
 const root=await mkdtemp(path.join(tmpdir(),'voice-private6-chroma-')),reserve=net.createServer();
 await new Promise(r=>reserve.listen(0,'127.0.0.1',r));const port=reserve.address().port;await new Promise(r=>reserve.close(r));
 const child=spawn(process.env.PONDEROSA_TEST_CHROMA_BIN ?? 'chroma',['run','--path',root,'--host','127.0.0.1','--port',String(port)],{stdio:'ignore',env:{...process.env,ANONYMIZED_TELEMETRY:'False'}});
 chroma={root,child,url:'http://127.0.0.1:'+port,exit:once(child,'exit')};
 for(let i=0;i<200;i++){if(child.exitCode!==null)throw Error('Owned Chroma exited');try{if((await fetch(chroma.url+'/api/v2/heartbeat')).ok)return chroma.url;}catch{}await new Promise(r=>setTimeout(r,50));}throw Error('Owned Chroma unavailable');
}
after(async()=>{if(chroma){chroma.child.kill('SIGTERM');await chroma.exit;await rm(chroma.root,{recursive:true,force:true});}});
async function fixture(options={},runCheck){
 const replyTool=options.textStream?PONDEROSA_REPLY_STREAM_TOOL:PONDEROSA_VOICE_REPLY_TOOL;
 const replyUrl=options.textStream?"/api/agent-reply-stream":"/api/agent-voice-reply";
 const dir=await realpath(await mkdtemp(path.join(tmpdir(),'voice-stream-canonical-')));console.log('OWN ROOT',dir);
 const store=new AgentStore(path.join(dir,'data')),coord=new CoordinationV3Store(store.sqlite),token=randomBytes(32).toString('hex'),headers={authorization:`Bearer ${token}`};
 const branch=new BranchStore(store.sqlite,coord).create('Disposable streaming Branch','fixture');
 const project=store.createProject({label:'Synthetic voice streaming',hostPath:dir,defaultEngine:'fixture',chatOwned:true,branchId:branch.id}),chat=store.getConversation(project.lastConversationId),agent=store.createAgent(project.id,{engine:'fixture',conversationId:chat.id,title:'Voice'});
 const installation={branchId:branch.id,projectId:project.id,conversationId:chat.id,spokespersonId:agent.id,supported:true,deliveryMode:'user-ui',voiceEnabled:true};
 let originalBindChat=PonderosaMemory.prototype.bindChat;
 let app,release,armed,reauthorization,starts=0,submitted=[],completion,reached=false,memoryRecord,memoryHeaders,globalRecord,fallbackResult;const modes=[];const gate=new Promise(r=>release=r);const done=new Promise(r=>completion=r);
 const run=async function*(opts,fresh){try{
  starts++;modes.push(fresh?'seed':'continue');const generation=options.retainedMemory?(fresh?randomBytes(16).toString('hex'):opts.resumeSessionId):undefined;if(generation)yield {type:'session',sessionId:generation};submitted.push(store.getProviderInput(coord.activeAgentRun(agent.id).id,true));
   memoryHeaders={authorization:'Bearer '+opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN};
   if(options.memory&&options.readMemory!==false&&starts===1){
    memoryHeaders={authorization:'Bearer '+opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN};
    const saved=await app.inject({method:'POST',url:'/api/agent-local-memory',headers:memoryHeaders,payload:{operation:'save',text:'Synthetic voice input remembers the OLD value',destination:'chat'}});
    assert.equal(saved.statusCode,200,saved.body);memoryRecord=saved.json().structuredContent.result;
    if(options.writePreview){
     let target;
     if(options.writePreview==='update'){const saved=await app.inject({method:'POST',url:'/api/agent-local-memory',headers:memoryHeaders,payload:{operation:'save',text:'Separate synthetic voice target',destination:'chat'}});assert.equal(saved.statusCode,200,saved.body);target=saved.json().structuredContent.result.chunk_id;}
     const preview=await app.inject({method:'POST',url:'/api/agent-local-memory',headers:memoryHeaders,payload:{operation:options.writePreview,...(target?{chunk_id:target}:{}),destination:'chat',text:options.writePreview==='save'?'Update: Synthetic voice input remembers the OLD value':'Synthetic voice input remembers the OLD value with a revised detail'}});
     assert.equal(preview.statusCode,200,preview.body);
     const result=preview.json().structuredContent.result,candidates=result.candidate_update_targets??result.candidate_stale_parallel_chunks;
     assert.ok(candidates?.some(row=>row.chunk_id===memoryRecord.chunk_id&&row.text_preview.includes('OLD value')),preview.body);
    }else{
     const got=await app.inject({method:'POST',url:'/api/agent-local-memory',headers:memoryHeaders,payload:{operation:'get',chunk_id:memoryRecord.chunk_id,source:'chat'}});
     assert.equal(got.statusCode,200,got.body);assert.equal(got.json().structuredContent.result.found,true);
    }
    if(options.global){const global=await app.inject({method:'POST',url:'/api/agent-local-memory',headers:memoryHeaders,payload:{operation:'get',chunk_id:globalRecord.chunk_id,source:'global'}});assert.equal(global.statusCode,200,global.body);assert.equal(global.json().structuredContent.result.found,true);}
   }
   if(options.noVoiceTool){
    const fence=coord.latestAcknowledgedSteeringInjection(coord.activeAgentRun(agent.id).id);
    reached=true;await gate;
    const result=await app.inject({method:'POST',url:'/api/agent-messages',headers:memoryHeaders,payload:{text:options.retainedMemory&&starts>1?(fresh?'Fresh canonical context.':'Remembered revoked memory.'):'Canonical fallback.',...(fence?{steeringInjectionId:fence}:{})}});
    fallbackResult={statusCode:result.statusCode,body:result.body};
    if(options.cancelled||options.grantRevocation)assert.ok([401,409].includes(result.statusCode),result.body);else assert.equal(result.statusCode,200,result.body);
    // The retained-session voice fixture supplies an exact completed-turn
    // checkpoint; it must not assume an unmeasured session has zero occupancy.
    if(generation)yield {type:'context_usage',providerSessionId:generation,providerSessionGeneration:generation,usedTokens:1000,windowTokens:200000,requestOutputIncluded:true};
    yield {type:'turn_done'};return;
   }
   const nativeMap=options.claudeNative?(await import('../../packages/engines/dist/claude-stream-events.js')).claudeStreamEventMapper():undefined;
   nativeMap?.({type:'system',subtype:'init',session_id:'native-session'});
   const responseEvents=(kind,text)=>{
    if(!nativeMap)return [candidate(kind,text,options.unknown?{phase:'unknown'}:{})];
    const frame=event=>({type:'stream_event',session_id:'native-session',parent_tool_use_id:null,event});
    if(kind==='start'){nativeMap(frame({type:'message_start',message:{id:'native-answer'}}));return nativeMap(frame({type:'content_block_start',index:0,content_block:{type:'text',text:''}}));}
    if(kind==='delta')return nativeMap(frame({type:'content_block_delta',index:0,delta:{type:'text_delta',text}}));
    return nativeMap({type:'assistant',session_id:'native-session',parent_tool_use_id:null,message:{id:'native-answer',content:[{type:'text',text}]}});
   };
   yield {type:'text',delta:'FORBIDDEN WORK LOG'};
  if(options.ordinaryWork)yield* mapCodexAppServerNotification({method:'item/started',params:{item:{type:'webSearch',id:'ordinary',query:'PRIVATE NATIVE PAYLOAD'}}},dir);
  if(nativeMap)yield* nativeMap({type:'assistant',session_id:'native-session',parent_tool_use_id:null,message:{id:'native-authorization',content:[{type:'tool_use',id:'native-voice-call',name:options.textStream?'mcp__ponderosa__reply_stream':'mcp__ponderosa__voice_reply',input:{}}]}});
  else yield* mapCodexAppServerNotification({method:'item/started',params:{item:{type:'dynamicToolCall',id:'voice-authorize',tool:replyTool.name,arguments:{}}}},dir);
  const fence=coord.latestAcknowledgedSteeringInjection(coord.activeAgentRun(agent.id).id);
  const authorization=await createProviderDynamicToolHandler(app,[replyTool],opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN)({id:'voice-rpc',operationId:'voice-authorize',name:replyTool.name,arguments:fence?{steeringInjectionId:fence}:{}});
  assert.deepEqual(JSON.parse(authorization.text),{...JSON.parse(armed.body),...(authorization.success?{}:{statusCode:armed.statusCode})},'actual provider tool route receipt, including normalized failure status');
  if(authorization.success){
   // Normal authorizing acknowledgement must not invalidate the stream.
   if(nativeMap)yield* nativeMap({type:'user',session_id:'native-session',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'native-voice-call',is_error:false,content:[{type:'text',text:armed.body}]}]}});
   else for(const ack of mapCodexAppServerNotification({method:'item/completed',params:{item:{type:'dynamicToolCall',id:'voice-authorize',tool:replyTool.name,success:true,contentItems:[{text:armed.body,type:'inputText'}]}}},dir))yield ack;
   if(options.delayedAuthorStart)yield {type:'tool_call',id:'voice-authorize',name:replyTool.name,input:{}};
   const work=function*(){if(options.nativeItems){for(const notification of options.nativeItems)yield* mapCodexAppServerNotification(notification,dir);}else yield options.work;};
   if(options.workAt==='before')yield* work();
   yield* responseEvents('start','');
   yield* responseEvents('delta','First stable phrase. ');
   yield {type:'reasoning',delta:'FORBIDDEN REASONING'};
   if(options.workAt==='during')yield* work();
   if(options.workAt==='after'){yield candidate('complete','First stable phrase. ');yield* work();}
   if(options.nativeItems){
    reauthorization=await createProviderDynamicToolHandler(app,[replyTool],opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN)({id:'reauthorize-rpc',operationId:'voice-authorize',name:replyTool.name,arguments:fence?{steeringInjectionId:fence}:{}});
    // A duplicate original acknowledgement and new candidates cannot restore authority.
    yield* mapCodexAppServerNotification({method:'item/completed',params:{item:{type:'dynamicToolCall',id:'voice-authorize',tool:replyTool.name,success:true,contentItems:[{text:authorization.text,type:'inputText'}]}}},dir);
   }
   if(options.overflow){
    yield candidate('delta','x'.repeat(options.textStream?15001:10001));
    if(options.textStream)await new Promise(resolve=>setTimeout(resolve,80));
   }
   if(options.workAt==='afterOverflow')yield* work();
   reached=true; await gate;
   // Deliberately yield late bytes even after abort; host must fence them.
   yield* responseEvents('delta','Second phrase.');yield* responseEvents('complete','First stable phrase. Second phrase.');
  }else{await gate;const result=await app.inject({method:'POST',url:'/api/agent-messages',headers:{authorization:`Bearer ${opts.environment.PONDEROSA_AGENT_MESSAGE_TOKEN}`},payload:{text:'Canonical fallback.',...(fence?{steeringInjectionId:fence}:{})}});assert.equal(result.statusCode,200,result.body);}
  yield {type:'turn_done'};
 }catch(error){console.log("VOICE FIXTURE ERROR",error.stack);throw error;}finally{completion();}};
 const adapter={id:'fixture',displayName:'Inert',trustedSystemPromptChannel:'developer',supportsVoiceReplyStream:!options.unsupported,listModels:()=>[],listEfforts:()=>[],seed:opts=>run(opts,true),continue:opts=>run(opts,false)};
 try{
 // This inert voice fixture exercises voice authority, not the live CI
 // host's pressure. Admission holds/recovery are tested with explicit samples.
 const previousPocketAssets=process.env.PONDEROSA_POCKET_ASSETS;
 if(options.pocketAudio){
  const assets=path.join(dir,'pocket-fixture');
  await mkdir(path.join(assets,'model','test_wavs'),{recursive:true});
  await mkdir(path.join(assets,'node_modules','sherpa-onnx-node'),{recursive:true});
  await writeFile(path.join(assets,'model','test_wavs','bria.wav'),'fixture');
  await writeFile(path.join(assets,'node_modules','sherpa-onnx-node','index.js'),`
   exports.readWave = () => ({samples: new Float32Array(8), sampleRate: 24000});
   exports.GenerationConfig = class {};
   exports.OfflineTts = class {generate(){return {samples:new Float32Array(6000).fill(.2),sampleRate:24000};}};
  `);
  process.env.PONDEROSA_POCKET_ASSETS=assets;
 }
 try{
 app=createServer({resourceAdmissionObservation:{sample:async()=>({availableBytes:8*1024**3,memoryFullPercent:0,ioFullPercent:0,source:'linux_host'})},dataDir:path.join(dir,'data'),store,authToken:token,engines:[{adapter,authStatus:async()=>({authenticated:true})}],logger:false,...(options.memory?{localMemory:{chromaUrl:await isolatedChroma(),collectionPrefix:'voice_'+branch.id.replaceAll('-',''),modelDir:process.env.PONDEROSA_TEST_MEMORY_MODEL_DIR ?? path.join(tmpdir(),'unconfigured-memory-models'),stateDirectory:path.join(dir,'memory-policy'),provision:true}}:{}),communicationV3:{pollMs:10}});
 }finally{
  if(previousPocketAssets===undefined)delete process.env.PONDEROSA_POCKET_ASSETS;
  else process.env.PONDEROSA_POCKET_ASSETS=previousPocketAssets;
 }
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url===replyUrl)armed={statusCode:reply.statusCode,body:typeof payload==='string'?payload:JSON.stringify(payload)};return payload;});
 if(options.observePublication)app.addHook('onSend',async(request,reply,payload)=>{if(request.url==='/api/agent-messages'&&reply.statusCode===200)await options.observePublication({app,store,coord,payload:typeof payload==='string'?JSON.parse(payload):payload});return payload;});
 const memoryUrl='/api/agent-local-memory';
 if(options.publicationAckRace){
  let changed=false;
  app.addHook('onSend',async(request,reply,payload)=>{
   if(request.url==='/api/agent-messages'&&reply.statusCode===200&&!changed){
    changed=true;
    const update=await app.inject({method:'POST',url:memoryUrl,headers:memoryHeaders,payload:{operation:'update',chunk_id:memoryRecord.chunk_id,destination:'chat',text:'Synthetic voice input NEW after commit'}});
    assert.equal(update.statusCode,200,update.body);
   }
   return payload;
  });
 }
 if(options.publicationRace){
  let changed=false;
  app.addHook('preHandler',async request=>{
   if(request.url==='/api/agent-messages'&&!changed){
    changed=true;
    const update=await app.inject({method:'POST',url:memoryUrl,headers:memoryHeaders,payload:{operation:'update',chunk_id:memoryRecord.chunk_id,destination:'chat',text:'Synthetic voice input NEW at publication'}});
    assert.equal(update.statusCode,200,update.body);
   }
  });
 }
 await app.ready();
 const bindChat=PonderosaMemory.prototype.bindChat;
 if(options.previewFault)PonderosaMemory.prototype.bindChat=function(...args){
  const binding=bindChat.apply(this,args),call=binding.call.bind(binding);
  binding.call=async(...args)=>{
   const result=await call(...args);
   if(result.candidate_update_targets?.length){
    const db=localMemoryFor(app).core.database,get=db.get;
    db.get=async(...args)=>{db.get=get;if(options.previewFault==='missing')return null;if(options.previewFault==='error')throw Error('Synthetic preview lookup failure');const row=await get.apply(db,args);return {...row,text:'Synthetic changed preview'};};
   }
   return result;
  };return binding;
 };
 if(options.global){
  const saved=await app.inject({method:'POST',url:'/api/branches/engine/local-memory/global',headers,payload:{operation:'save',text:'Synthetic voice input GLOBAL OLD',destination:'global'}});assert.equal(saved.statusCode,200,saved.body);globalRecord=saved.json().structuredContent.result;
  const grant=await app.inject({method:'PUT',url:'/api/branches/engine/local-memory/grants/'+chat.id,headers,payload:{readGlobal:true,expectedRevision:0}});assert.equal(grant.statusCode,200,grant.body);
 }
 if(options.operatorRead){
  const read=await app.inject({method:'POST',url:'/api/branches/engine/local-memory/global',headers,payload:{operation:'get',chunk_id:globalRecord.chunk_id,source:'global'}});
  assert.equal(read.statusCode,200,read.body);assert.equal(read.json().structuredContent.result.found,true);
 }
 if(options.restricted)new CapabilityPolicyStore(store.sqlite).put({scopeKind:'agent',scopeId:agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
 if(options.exposureFull)for(let i=0;i<128;i++)localMemoryFor(app).speech.set('occupied-'+i,{authority:{actor:{id:'occupied-'+i},runId:'occupied-'+i},refs:new Map(),invalid:false,started:false,expires:Date.now()+3600000});
 const input={text:'Synthetic voice input' ,idempotencyKey:'turn',recipients:[{agentId:agent.id}],activeRunDelivery:!options.ordinary&&!options.textStream?'steer':'queue',...(!options.ordinary&&!options.textStream?{voiceReply:true}:{})};
 const sendUrl=options.agentDispatch?`/api/branches/engine/agents/${agent.id}/messages`:`/api/branches/engine/conversations/${chat.id}/direct-messages`;
 const payload=options.agentDispatch?{text:input.text,idempotencyKey:input.idempotencyKey,activeRunDelivery:'queue'}:input;
 const sent=await app.inject({method:'POST',url:sendUrl,headers,payload});assert.ok(options.agentDispatch?[200,202].includes(sent.statusCode):sent.statusCode===200,sent.body);
 const messageId=options.agentDispatch?sent.json().communicationEventId:sent.json().message.communicationEventId;assert.ok(messageId);
 await boundedWait(()=>options.noVoiceTool?reached:armed,'provider ready');
 await boundedWait(()=>options.unsupported||options.ordinary||reached,'candidate processed');
 const url=`/api/branches/engine/conversations/${chat.id}/${options.textStream?"reply-streams":"voice-replies"}/${messageId}/${agent.id}`;
 await runCheck({app,store,coord,agent,chat,project,headers,messageId,url,release,done,installation,get armed(){return armed;},get reauthorization(){return reauthorization;},get fallbackResult(){return fallbackResult;},get modes(){return modes;},get starts(){return starts;},memoryRecord,globalRecord,memoryUrl,memoryHeaders,submitted});
 }finally{PonderosaMemory.prototype.bindChat=originalBindChat;release();if(app){if(starts)await done;app.prepareForShutdown();await app.close();assert.equal(app.server.listening,false);console.log('OWN SERVER CLOSED');}store.close();await rm(dir,{recursive:true,force:true});
  await new Promise(resolve=>setImmediate(resolve));
  console.log('FIXTURE RESOURCE OBSERVATION',JSON.stringify({root:dir,listening:app?.server.listening??false,activeResources:process.getActiveResourcesInfo(),activeHandleTypes:process._getActiveHandles().map(x=>x.constructor.name)}));
  console.log('RELEASED ROOT',dir);}
}
test('inert Branch-owned accepted DM → scheduled Run → scoped early text → one canonical final and delivery receipt',async()=>fixture({},async f=>{
 assert.equal(f.armed.statusCode,200,f.armed.body);
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(early.reply.text,'First stable phrase. ');assert.equal(early.reply.state,'streaming');
 await f.app.listen({host:'127.0.0.1',port:0});
 const origin=`http://127.0.0.1:${f.app.server.address().port}`;
 const streamPath=`/api/branches/engine/agents/${f.agent.id}/stream`;
 const anonymousStream=await fetch(origin+streamPath);assert.equal(anonymousStream.status,200,'actual socket needs no operator authentication');await anonymousStream.body.cancel();
 async function replay(cursor=0){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  let reader;
  try{
   const response=await fetch(origin+streamPath+`?lastEventId=${cursor}`,{headers:f.headers,signal:controller.signal});assert.equal(response.status,200);
   reader=response.body.getReader();let text='';const events=[];
   while(!events.some(e=>e.event?.type==='voice_reply'&&e.event.reply.state==='streaming')){
    const chunk=await reader.read();assert.equal(chunk.done,false);text+=new TextDecoder().decode(chunk.value);
    let boundary;while((boundary=text.indexOf('\n\n'))>=0){const frame=text.slice(0,boundary);text=text.slice(boundary+2);if(frame.startsWith('event: message')||frame.includes('\nevent: message')){const line=frame.split('\n').find(l=>l.startsWith('data: '));if(line)events.push(JSON.parse(line.slice(6)));}}
   }
   return events;
  }finally{clearTimeout(timer);await reader?.cancel().catch(()=>{});controller.abort()}
 }
 const firstReplay=await replay();const snapshots=firstReplay.filter(e=>e.event?.type==='voice_reply');
 assert.ok(snapshots.every(e=>e.agentId===f.agent.id&&e.event.reply.runId===early.runId));
 const reconnect=await replay(Math.max(0,snapshots.at(-1).seq-1));
 assert.equal(reconnect.filter(e=>e.event?.type==='voice_reply').at(-1).event.reply.sequence,snapshots.at(-1).event.reply.sequence,'reconnect returns the same cumulative snapshot');

 assert.ok(early.acceptedAt&&early.leasedAt&&early.runStartedAt&&early.reply.firstTextAt);
 assert.ok(Date.parse(early.runStartedAt)>=Date.parse(early.acceptedAt));
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent').length,0);
 assert.equal((await f.app.inject({method:'GET',url:f.url})).statusCode,200);
 assert.equal((await f.app.inject({method:'GET',url:f.url.replace(f.messageId,'foreign'),headers:f.headers})).statusCode,404);
 assert.equal((await f.app.inject({method:'GET',url:f.url.replace('/api/branches/engine/','/api/'),headers:f.headers})).statusCode,404,'ordinary product cannot read Branch voice snapshots');
 const reconnected=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.deepEqual(reconnected.reply,early.reply,'cumulative recovery snapshot is stable without a new event');
 f.release();await f.done;
 await boundedWait(()=>f.coord.runtimeCommunications(f.project.id).some(x=>x.payload.communication?.sender.kind==='agent'),'canonical reply');
 await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'run released');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'First stable phrase. Second phrase.');assert.equal(replies[0].payload.communication.intent,'user_dm');assert.equal(replies[0].payload.communication.audience.kind,'user_agent');
 const after=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(after.reply.state,'completed');assert.equal(after.reply.firstTextAt,early.reply.firstTextAt);
 const chat=(await f.app.inject({method:'GET',url:`/api/branches/engine/conversations/${f.chat.id}?limit=20`,headers:f.headers})).json();
 assert.equal(chat.messages.filter(x=>x.role==='assistant').length,1);const sent=chat.messages.find(x=>x.communicationEventId===f.messageId);assert.equal(sent.deliveryReceipts[0].state,'processed');
 const evidence=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply');assert.equal(evidence.at(-1).event.reply.state,'completed');assert.equal(evidence.at(-1).event.reply.completedAt,replies[0].createdAt);
 console.log('CANONICAL STREAM ORACLE',JSON.stringify({communications:replies.length,receipt:sent.deliveryReceipts[0].state,snapshots:evidence.length,runId:early.runId,timings:early}));
}));
test('exact cancellation rejects late chunks and final publication; successor is never guessed',async()=>fixture({},async f=>{
 const run=f.coord.activeAgentRun(f.agent.id);
 const url=`/api/branches/engine/agents/${f.agent.id}/cancel`,body={targetRunId:run.id,idempotencyKey:'cancel'};
 const cancel=f.app.inject({method:'POST',url,headers:f.headers,payload:body});
 await boundedWait(()=>f.coord.isSchedulerRunCancelled(run.id),"canonical cancellation fence");
 f.release();const result=await cancel;assert.equal(result.statusCode,200,result.body);await f.done;
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent').length,0);
 const events=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply');assert.ok(events.every(x=>!x.event.reply.text.includes('Second phrase')));
}));
for(const options of [{unsupported:true},{unsupported:true,memory:true},{ordinary:true},{unknown:true},{overflow:true}])test(`canonical fallback ${JSON.stringify(options)}`,async()=>fixture(options,async f=>{
 assert.equal(f.armed.statusCode,options.unknown||options.overflow?200:409,f.armed.body);
 if(options.overflow){const status=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(status.reply.state,'failed');assert.ok(status.reply.text.length<=10000);}
 if(options.unknown){const status=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(status.reply.text,'');}
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'fallback completed');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');assert.equal(replies.length,1);assert.equal(f.starts,1);
  if(options.memory)assert.equal((await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json().memoryExposure.state,'valid');
}));

function assertPrivateNativeEvidence(f, executionId, completionId) {
 const audit=f.store.readEvents(f.agent.id);
 const markers=audit.filter(x=>x.event.type==='work_start').map(x=>x.event);
 assert.ok(markers.some(marker=>marker.executionId===executionId)||completionId&&audit.some(({event})=>event.type==='tool_result'&&event.id===completionId),'exact native-work marker or existing completion evidence remains in the internal audit');
 for(const marker of markers){
  assert.deepEqual(Object.keys(marker).sort(),['callId','executionId','kind','type'].filter(key=>key in marker).sort());
  assert.equal(isAgentStreamEvent(marker),false,'internal evidence is never public Agent telemetry');
  assert.ok(!JSON.stringify(marker).includes('PRIVATE NATIVE PAYLOAD'),'native payload is not retained in the marker');
 }
 assert.ok(!f.store.readEvents(f.agent.id).some(x=>x.event.type==='response_text'),'provisional text never becomes LogEvent');
}

for(const work of [{type:'work_start',kind:'command',callId:'native'}, {type:'work_start',kind:'file_change',callId:'native'}, {type:'command',command:'inert native work',cwd:'/synthetic',callId:'native'},
 {type:'file_change',path:'synthetic.txt',kind:'edit',callId:'native'}])
for(const workAt of ['before','during','after'])test(`native ${work.type} ${workAt} invalidates irreversibly on actual host path`,async()=>fixture({work,workAt},async f=>{
 assert.equal(f.armed.statusCode,200,f.armed.body);
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 assert.equal(early.reply.state,'failed');
 const failures=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply'&&x.event.reply.state==='failed');assert.ok(failures.length);
 const firstFailedSeq=failures[0].seq;
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'invalidated Run completed');
 const events=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply'&&x.seq>firstFailedSeq);
 assert.ok(events.every(x=>x.event.reply.state==='failed'&&!x.event.reply.text.includes('Second phrase')));
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(replies.filter(x=>x.payload.communication.sender.executionId===early.runId).length,0,'stale item never becomes canonical Communication in its exact Run');
 assert.ok(replies.every(x=>x.payload.communication.text==='Canonical fallback.'),'only explicit canonical recovery fallback may publish');
 console.log('INVALIDATED EXACT RUN ORACLE',JSON.stringify({work,workAt,originalRun:early.runId,originalCanonicalRows:0,recoveredExplicitFallbacks:replies.length,adapterStarts:f.starts}));
 if(work.type==='work_start')assertPrivateNativeEvidence(f,early.runId);
 else assert.ok(f.store.readEvents(f.agent.id).some(x=>x.event.type===work.type),'ordinary work evidence remains');
}));

test('exact delayed authorizing start/ack preserve streaming and one canonical reply',async()=>fixture({delayedAuthorStart:true},async f=>{
 assert.equal((await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json().reply.state,'streaming');
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'authorized complete');
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent').length,1);
}));

for(const work of [{type:'tool_call',id:'foreign',name:'ponderosa_voice_reply',input:{}},
 {type:'tool_call',id:'voice-authorize',name:'foreign.ponderosa_voice_reply',input:{}},
 {type:'tool_result',id:'foreign',output:'authorizing prose'},
 {type:'tool_result',id:'voice-authorize',output:'authorizing prose'},
 {type:'tool_result',id:'voice-authorize',output:'forged receipt',voiceReplyStreamId:'foreign-stream',isError:false},
 {type:'tool_result',id:'voice-authorize',output:'failure',isError:true}])test(`foreign/error operation ${work.type} ${work.id} ${work.name??''} cannot exempt work`,async()=>fixture({work,workAt:'after'},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(early.reply.state,'failed');
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'foreign work completed');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(replies.filter(x=>x.payload.communication.sender.executionId===early.runId).length,0);assert.ok(replies.every(x=>x.payload.communication.text==='Canonical fallback.'));
 console.log('FOREIGN WORK EXACT RUN ORACLE',JSON.stringify({work,originalRun:early.runId,originalCanonicalRows:0,recoveredExplicitFallbacks:replies.length}));
}));
test('ordinary nonvoice native work still permits its explicit canonical reply',async()=>fixture({ordinary:true,ordinaryWork:true},async f=>{
 assert.equal(f.armed.statusCode,409);f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'ordinary completion');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'Canonical fallback.');
 assertPrivateNativeEvidence(f,replies[0].payload.communication.sender.executionId);
}));

const nativeItem=(type,method)=>({method,params:{item:{type,id:'native-work',query:'PRIVATE NATIVE PAYLOAD',path:'/inert/image',tool:'inert',arguments:{},changes:[]}}});
const nativeCases=[];
for(const type of ['webSearch','imageView','collabToolCall'])for(const method of ['item/started','item/completed'])for(const workAt of ['before','during','after'])nativeCases.push({label:`${type} ${method} ${workAt}`,nativeItems:[nativeItem(type,method)],workAt});
for(const type of ['commandExecution','fileChange','mcpToolCall','dynamicToolCall','functionCallOutput','enteredReviewMode','exitedReviewMode','hookPrompt','collabAgentToolCall','sleep','imageGeneration','futureNativeTool'])nativeCases.push({label:`${type} completion-only after`,nativeItems:[nativeItem(type,'item/completed')],workAt:'after'});
nativeCases.push({label:'reordered completion then start after',nativeItems:[nativeItem('webSearch','item/completed'),nativeItem('webSearch','item/started')],workAt:'after'});
nativeCases.push({label:'malformed missing item during',nativeItems:[{method:'item/started',params:{}}],workAt:'during'});
for(const {label,nativeItems,workAt} of nativeCases)test(`mapper native ${label} fails closed on authenticated host path`,async()=>fixture({nativeItems,workAt},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 assert.equal(early.reply.state,'failed');
 assert.equal(f.reauthorization.success,false,'broken authority cannot be reauthorized');
 assert.equal(JSON.parse(f.reauthorization.text).authorized,false);
 const failures=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply'&&x.event.reply.state==='failed');assert.ok(failures.length);
 const seq=failures[0].seq;
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'native invalidation completed');
 const late=f.store.readEvents(f.agent.id).filter(x=>x.event.type==='voice_reply'&&x.seq>seq&&x.event.reply.runId===early.runId);
 assert.ok(late.every(x=>x.event.reply.state==='failed'&&!x.event.reply.text.includes('Second phrase')));
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(replies.filter(x=>x.payload.communication.sender.executionId===early.runId).length,0);
 assert.ok(replies.every(x=>x.payload.communication.sender.executionId!==early.runId&&x.payload.communication.text==='Canonical fallback.'));
 assertPrivateNativeEvidence(f,early.runId,'native-work');
 const chat=(await f.app.inject({method:'GET',url:`/api/branches/engine/conversations/${f.chat.id}?limit=20`,headers:f.headers})).json();
 assert.ok(!JSON.stringify(chat).includes('PRIVATE NATIVE PAYLOAD'),'native payload never becomes Chat');
 console.log('MAPPER NATIVE EXACT RUN ORACLE',JSON.stringify({label,originalCanonicalRows:0,recoveredExplicitFallbacks:replies.length,adapterStarts:f.starts,originalRun:early.runId,reauthorization:f.reauthorization.success}));
}));

test('short split sentence emits a new cumulative snapshot before completion without trailing space',()=>{
 const s=armedStream();s.accept(candidate('start'),'at');
 s.accept(candidate('delta','A short'),'one');const sequence=s.snapshot.sequence;
 assert.equal(s.accept(candidate('delta',' sentence.'),'two'),true);
 assert.ok(s.snapshot.sequence>sequence);assert.equal(s.snapshot.text,'A short sentence.');
 assert.equal(s.finalText(),undefined);
});
for(const operation of ['update','forget'])test(`memory ${operation} invalidates exposed speech while model is paused and rejects stale final`,async()=>fixture({memory:true},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(early.reply.state,'streaming');
 const record=f.memoryRecord;
 const changed=await f.app.inject({method:'POST',url:f.memoryUrl,headers:f.memoryHeaders,payload:{operation,chunk_id:record.chunk_id,destination:'chat',...(operation==='update'?{text:'Synthetic voice input now remembers the NEW value'}:{})}});
 assert.equal(changed.statusCode,200,changed.body);
 // No model event arrives during this wait: notification must not rely on a next chunk.
 let failure;
 await boundedWait(()=>{failure=f.store.readEvents(f.agent.id).find(e=>e.event.type==='voice_reply'&&e.event.reply.failureReason==='context_changed');return failure;},'paused stream notified after memory mutation');
 assert.equal(failure.event.reply.state,'failed');
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'stale Run released');
 const late=f.store.readEvents(f.agent.id).filter(e=>e.event.type==='voice_reply'&&e.seq>failure.seq);
 assert.ok(late.every(e=>e.event.reply.state==='failed'&&!e.event.reply.text.includes('Second phrase')));
 const original=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId);
 assert.equal(original.length,0,'memory-stale Run cannot publish its canonical voice fallback');
 await boundedWait(()=>f.submitted.length>=2,'fresh required-reply recovery turn prepared');
 const successor=f.submitted[1];const selected=successor.sourceManifest.sources.filter(x=>x.kind==='memory');
 assert.equal(selected.length,0,'private.6 is explicit tool memory; no automatic recall is synthesized');
 assert.ok(!successor.exactPrompt.includes('Synthetic voice input remembers the OLD value'),'fresh turn never silently retains a memory packet');
 let recovered;
 const deadline=Date.now()+7000;
 do {
  recovered=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
  if(recovered.canonicalReplyEventId)break;
  assert.equal(recovered.recoveryState,'recovering');
  await new Promise(resolve=>setTimeout(resolve,25));
 }while(Date.now()<deadline);
 assert.equal(recovered.recoveryState,'recovered');
 assert.ok(recovered.canonicalReplyEventId);
 assert.equal(recovered.runId,early.runId,'recovery does not change playback authority of the original turn');
 const correspondence=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(correspondence.length,1);
 assert.equal(correspondence[0].id,recovered.canonicalReplyEventId);
 console.log('MEMORY STREAM ORACLE',JSON.stringify({operation,runId:early.runId,failedSequence:failure.seq,originalCanonicalReplies:original.length}));
}));

test('memory policy invalidates the paused stream without another provider chunk',async()=>fixture({memory:true},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(early.reply.state,'streaming');
 new CapabilityPolicyStore(f.store.sqlite).put({scopeKind:'agent',scopeId:f.agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
 await boundedWait(()=>f.store.readEvents(f.agent.id).some(e=>e.event.type==='voice_reply'&&e.event.reply.failureReason==='context_changed'),'paused stream policy notice');
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'invalid context Run released');
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId).length,0);
}));

test('memory grant invalidates the paused stream without another provider chunk',async()=>fixture({memory:true,global:true,pocketAudio:true},async f=>{
 const status=(url=f.url)=>f.app.inject({method:'GET',url,headers:f.headers}).then(r=>r.json());
 const play=(messageId,runId)=>f.app.inject({method:'POST',url:'/api/branches/engine/speech/pocket/play',headers:f.headers,payload:{
  kind:'call',conversationId:f.chat.id,agentId:f.agent.id,messageId,runId,purpose:'answer',playbackId:randomUUID(),sequence:0,text:'First stable phrase.',
 }});
 const grant=async(readGlobal,expectedRevision)=>{
  const result=await f.app.inject({method:'PUT',url:'/api/branches/engine/local-memory/grants/'+f.chat.id,headers:f.headers,payload:{readGlobal,expectedRevision}});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json(),{chatId:f.chat.id,readGlobal,revision:expectedRevision+1});
 };
 const assertAudio=response=>{
  assert.equal(response.statusCode,200,response.body.slice(0,100));
  const frameBytes=response.rawPayload.readUInt32LE(0);
  assert.ok(frameBytes>0&&frameBytes<=9600&&response.rawPayload.length>frameBytes);
 };
 const early=await status();
 assert.equal(early.reply.state,'streaming');
 assert.equal(early.memoryExposure.state,'valid');
 const warm=await f.app.inject({method:'POST',url:'/api/branches/engine/speech/pocket/warm',headers:f.headers});
 assert.equal(warm.statusCode,204,warm.body);
 assertAudio(await play(f.messageId,early.runId));

 await f.app.listen({host:'127.0.0.1',port:0});
 const streamUrl=`http://127.0.0.1:${f.app.server.address().port}/api/branches/engine/agents/${f.agent.id}/stream`;
 const events=await fetch(streamUrl,{headers:f.headers,signal:AbortSignal.timeout(5000)});
 assert.equal(events.status,200);
 const reader=events.body.getReader();
 try{
  await grant(false,1);
  const decoder=new TextDecoder();
  let pending='', notice;
  while(!notice){
   const chunk=await reader.read();
   assert.equal(chunk.done,false);
   pending+=decoder.decode(chunk.value,{stream:true});
   let lineEnd;
   while((lineEnd=pending.indexOf('\n'))>=0){
    const line=pending.slice(0,lineEnd);
    pending=pending.slice(lineEnd+1);
    if(!line.startsWith('data: '))continue;
    const envelope=JSON.parse(line.slice(6));
    if(envelope.event?.type==='voice_reply'&&envelope.event.reply.failureReason==='context_changed')notice=envelope;
   }
  }
  assert.equal(notice.agentId,f.agent.id);
  assert.equal(notice.event.reply.runId,early.runId);
  assert.equal(notice.event.reply.streamId,early.reply.streamId);
 }finally{await reader.cancel().catch(()=>{});}
 const invalid=await status();
 assert.equal(invalid.runId,early.runId);
 assert.equal(invalid.memoryExposure.state,'invalid');
 assert.equal(invalid.reply.failureReason,'context_changed');
 const notices=()=>f.store.readEvents(f.agent.id).filter(({event})=>event.type==='voice_reply'&&event.reply.runId===early.runId&&event.reply.failureReason==='context_changed');
 assert.equal(notices().length,1,'the committed fence emits one notice before the grant response');
 const denied=await play(f.messageId,early.runId);
 assert.equal(denied.statusCode,404);
 assert.equal(denied.json().error,'Speech source is unavailable.');
 await grant(true,2);
 assert.equal((await status()).memoryExposure.state,'invalid');
 const regrantDenied=await play(f.messageId,early.runId);
 assert.equal(regrantDenied.statusCode,404);
 assert.equal(regrantDenied.json().error,'Speech source is unavailable.');

 f.release();await f.done;
 const stopped=await f.app.inject({method:'POST',url:`/api/branches/engine/agents/${f.agent.id}/cancel`,headers:f.headers,
  payload:{targetRunId:early.runId,idempotencyKey:'clear-revoked-hold'}});
 assert.equal(stopped.statusCode,200,stopped.body);
 const sent=await f.app.inject({method:'POST',url:`/api/branches/engine/conversations/${f.chat.id}/direct-messages`,headers:f.headers,
  payload:{text:'Fresh synthetic voice input',idempotencyKey:'post-grant-voice',recipients:[{agentId:f.agent.id}],activeRunDelivery:'steer',voiceReply:true}});
 assert.equal(sent.statusCode,200,sent.body);
 const messageId=sent.json().message.communicationEventId;
 await boundedWait(()=>f.starts===2&&f.coord.activeAgentRun(f.agent.id)===undefined,'fresh authorized Run finished');
 const fresh=await status(f.url.replace(f.messageId,messageId));
 assert.notEqual(fresh.runId,early.runId);
 assert.equal(fresh.memoryExposure.state,'valid');
 const freshAudio=await play(messageId,fresh.runId);
 assertAudio(freshAudio);
 assert.equal(notices().length,1);
 console.log('GRANT STREAM ORACLE',JSON.stringify({revisions:[1,2,3],readiness:[early.memoryExposure.state,invalid.memoryExposure.state,fresh.memoryExposure.state],
  nativeNotices:notices().length,sseNotice:true,oldAudioHttp:[denied.statusCode,regrantDenied.statusCode],freshFirstFrameBytes:freshAudio.rawPayload.readUInt32LE(0)}));
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId).length,0);
}));

test('memory change between final validation and injected canonical publication is rejected at durable boundary',async()=>fixture({memory:true,publicationRace:true},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'publication-race Run released');
 assert.ok(f.store.readEvents(f.agent.id).some(e=>e.event.type==='voice_reply'&&e.event.reply.failureReason==='context_changed'));
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId).length,0);
}));

test('context invalidation cannot be resurrected by completion or an old success acknowledgement',()=>{
 const s=armedStream();s.accept(candidate('start'),'at');s.accept(candidate('complete','A reply.'),'at');
 s.invalidate('context_changed');const sequence=s.snapshot.sequence;
 s.observeWork({type:'tool_result',id:'authorize',output:'',isError:false,voiceReplyStreamId:'s'});
 s.complete('late-success');assert.equal(s.snapshot.state,'failed');assert.equal(s.snapshot.sequence,sequence);assert.equal(s.finalText(),undefined);
});
test('memory change after canonical commit but before its HTTP acknowledgement cannot rearm speech',async()=>fixture({memory:true,publicationAckRace:true},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();f.release();await f.done;
 await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'committed Run released');
 const status=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(status.reply.state,'failed');assert.equal(status.reply.failureReason,'context_changed');
 const original=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId);
 assert.equal(original.length,1,'historical canonical commit preceded correction and is preserved');
}));

async function completeFallback(f){
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'fallback Run released');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent');
 assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'Canonical fallback.');assert.equal(f.starts,1);
 return (await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
}
for(const extra of [{},{readMemory:false},{unsupported:false},{readMemory:false,restricted:true},{global:true,operatorRead:true}])
 test(`non-streaming voice fallback retains valid exposure without any voice tool ${JSON.stringify(extra)}`,async()=>fixture({memory:true,unsupported:true,noVoiceTool:true,...extra},async f=>{
  const before=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.notEqual(before.memoryExposure.state,'invalid');assert.equal(before.reply,undefined);
  const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'valid');assert.equal(after.reply,undefined);
  assert.throws(()=>localMemoryFor(f.app).beginSpeech(f.memoryHeaders.authorization.slice(7)),/Invalid speech Run/,'released capability cannot rearm');
 }));
for(const extra of [{ordinary:true},{exposureFull:true}])
 test(`unarmed fallback keeps canonical text and fails audio closed ${JSON.stringify(extra)}`,async()=>fixture({memory:true,readMemory:false,unsupported:true,noVoiceTool:true,...extra},async f=>{
  const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'invalid');
 }));
for(const operation of ['update','forget'])
 test(`non-streaming fallback suppresses speech after memory ${operation} but preserves canonical text`,async()=>fixture({memory:true,unsupported:true,noVoiceTool:true},async f=>{
  const changed=await f.app.inject({method:'POST',url:f.memoryUrl,headers:f.memoryHeaders,payload:{operation,chunk_id:f.memoryRecord.chunk_id,destination:'chat',...(operation==='update'?{text:'Corrected memory'}:{})}});assert.equal(changed.statusCode,200,changed.body);
  const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'invalid');
 }));
test('completed fallback with missing ephemeral exposure cannot be reconstructed',async()=>fixture({memory:true,unsupported:true,noVoiceTool:true,readMemory:false},async f=>{
 const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'valid');
 // Drop ephemeral exposure as a new host process would; GET must not rebuild it.
 localMemoryFor(f.app).speech.clear();
 const reopened=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(reopened.memoryExposure.state,'invalid');
}));

for(const mode of ['policy','grant','reset','expiry','fence','lease'])
 test(`fallback ${mode} change cannot reauthorize stale speech`,async()=>fixture({memory:true,unsupported:true,noVoiceTool:true,global:mode==='grant',grantRevocation:mode==='grant'},async f=>{
  const memory=localMemoryFor(f.app),run=f.coord.activeAgentRun(f.agent.id),token=f.memoryHeaders.authorization.slice(7);
  const policy=new CapabilityPolicyStore(f.store.sqlite);
  const grant=async(readGlobal,expectedRevision)=>{const result=await f.app.inject({method:'PUT',url:'/api/branches/engine/local-memory/grants/'+f.chat.id,headers:f.headers,payload:{readGlobal,expectedRevision}});assert.equal(result.statusCode,200,result.body);};
  if(mode==='policy')policy.put({scopeKind:'agent',scopeId:f.agent.id,expectedRevision:0,restrictedCapabilityIds:[CAPABILITY_IDS.memoryRead]});
  if(mode==='grant')await grant(false,1);
  if(mode==='reset')f.store.appendEvent(f.agent.id,{type:'session_reset'});
  if(mode==='expiry')memory.speech.get(run.id).expires=Date.now()-1;
  if(mode==='fence')f.store.sqlite.prepare('UPDATE scheduler_runs SET fencing_token=fencing_token+1 WHERE id=?').run(run.id);
  if(mode==='lease')f.store.sqlite.prepare('UPDATE scheduler_runs SET lease_expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z',run.id);
  const invalid=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(invalid.memoryExposure.state,'invalid');
  if(mode==='policy')policy.put({scopeKind:'agent',scopeId:f.agent.id,expectedRevision:1,restrictedCapabilityIds:[]});
  if(mode==='grant')await grant(true,2);
  if(mode==='fence')f.store.sqlite.prepare('UPDATE scheduler_runs SET fencing_token=? WHERE id=?').run(run.fencingToken,run.id);
  if(mode==='lease')f.store.sqlite.prepare('UPDATE scheduler_runs SET lease_expires_at=? WHERE id=?').run(run.leaseExpiresAt,run.id);
  assert.throws(()=>memory.beginSpeech(token),/Memory changed|Invalid speech Run/);
  if(mode==='grant'){
   f.release();await f.done;
   assert.equal(f.fallbackResult?.statusCode,401,f.fallbackResult?.body);
   console.log('GRANT FALLBACK ORACLE',JSON.stringify({runStatus:invalid.runStatus,readiness:invalid.memoryExposure.state,providerHttp:f.fallbackResult.statusCode}));
   assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent').length,0);
   assert.equal((await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json().memoryExposure.state,'invalid');
  }else{
   const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'invalid');
  }
 }));

test('cancelled fallback rejects retained provider publication and cannot rearm audio',async()=>fixture({memory:true,readMemory:false,unsupported:true,noVoiceTool:true,cancelled:true},async f=>{
 const run=f.coord.activeAgentRun(f.agent.id);
 const cancellation=f.app.inject({method:'POST',url:`/api/branches/engine/agents/${f.agent.id}/cancel`,headers:f.headers,payload:{targetRunId:run.id,idempotencyKey:'cancel-fallback'}});
 await boundedWait(()=>f.coord.isSchedulerRunCancelled(run.id),'fallback cancellation fence');
 assert.throws(()=>localMemoryFor(f.app).beginSpeech(f.memoryHeaders.authorization.slice(7)),/Invalid speech Run/);
 f.release();assert.equal((await cancellation).statusCode,200);await f.done;
 assert.ok(f.fallbackResult,'retained callback reached the messaging route');assert.ok([401,409].includes(f.fallbackResult.statusCode),f.fallbackResult.body);
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent').length,0);
 const status=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.notEqual(status.memoryExposure.state,'valid');assert.equal(await localMemoryFor(f.app).speechStatus(run.id),false);
}));
test('reopened host never rebuilds completed fallback speech authorization',async()=>fixture({memory:true,readMemory:false,unsupported:true,noVoiceTool:true},async f=>{
 const after=await completeFallback(f);assert.equal(after.memoryExposure.state,'valid');
 const opts=localMemoryFor(f.app).ports.opts;
 f.app.prepareForShutdown();await f.app.close();
 // Startup replaces opts.dataDir with a process-local descriptor; restart uses the owned physical root.
 const config={dataDir:path.join(f.project.hostPath,'data'),authToken:f.headers.authorization.slice(7),engines:[],logger:false,communicationV3:{pollMs:10},localMemory:{...opts.localMemory,provision:false}};
 const code=`
 import assert from 'node:assert/strict';
 import {createServer} from ${JSON.stringify(new URL('../../apps/server/dist/app.js',import.meta.url).href)};
 import {localMemoryFor} from ${JSON.stringify(new URL('../../apps/server/dist/local-memory.js',import.meta.url).href)};
 const adapter={id:'fixture',displayName:'Inert restart',trustedSystemPromptChannel:'developer',listModels:()=>[],listEfforts:()=>[],seed:async function*(){yield {type:'turn_done'};}};
 const app=createServer({...${JSON.stringify(config)},engines:[{adapter,authStatus:async()=>({authenticated:true})}]});
 try{
  await app.ready();const memory=localMemoryFor(app);
  assert.equal(memory.ports.store.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(${JSON.stringify(after.memoryExposure.runId)}).status,'completed');
  assert.equal(await memory.speechStatus(${JSON.stringify(after.memoryExposure.runId)}),false);
  const response=await app.inject({method:'GET',url:${JSON.stringify(f.url)},headers:${JSON.stringify(f.headers)}});
  assert.equal(response.statusCode,200,response.body);assert.equal(response.json().memoryExposure.state,'invalid');
  console.log('Fresh host rejects historical fallback speech through the service and authenticated route');
 }finally{app.prepareForShutdown();await app.close();}`;
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:20000});
 assert.ok(!child.error,child.error?.message);assert.equal(child.status,0,child.stdout+child.stderr);

}));

test('memory exposure capacity recovers for a fresh Run without rearming the missed Run',async()=>fixture({memory:true,exposureFull:true,unsupported:true,noVoiceTool:true},async f=>{
 const memory=localMemoryFor(f.app),token=f.memoryHeaders.authorization.slice(7);
 assert.throws(()=>memory.beginSpeech(token),/exposure|capacity/i);
 for(const entry of memory.speech.values())entry.expires=Date.now()-1;
 assert.throws(()=>memory.beginSpeech(token),/exposure|capacity/i,'the same live Run remains denied after expiry');
 const first=await completeFallback(f);assert.equal(first.memoryExposure.state,'invalid');
 const sent=await f.app.inject({method:'POST',url:'/api/branches/engine/conversations/'+f.chat.id+'/direct-messages',headers:f.headers,payload:{text:'Fresh voice Run after capacity recovery',idempotencyKey:'after-exposure-expiry',recipients:[{agentId:f.agent.id}],activeRunDelivery:'steer',voiceReply:true}});
 assert.equal(sent.statusCode,200,sent.body);
 await boundedWait(()=>f.starts===2&&f.coord.activeAgentRun(f.agent.id)===undefined,'fresh fallback completed');
 const messageId=sent.json().message.communicationEventId;
 const next=(await f.app.inject({method:'GET',url:'/api/branches/engine/conversations/'+f.chat.id+'/voice-replies/'+messageId+'/'+f.agent.id,headers:f.headers})).json();
 assert.equal(next.memoryExposure.state,'valid','a fresh canonical Run recovers without restarting the host');
 assert.equal((await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json().memoryExposure.state,'invalid','the missed Run stays invalid');
}));
test('pruning an expired live exposure cannot recreate speech authority without its source refs',async()=>fixture({memory:true,unsupported:true,noVoiceTool:true},async f=>{
 const memory=localMemoryFor(f.app),run=f.coord.activeAgentRun(f.agent.id),entry=memory.speech.get(run.id);
 entry.expires=Date.now()-1;
 assert.throws(()=>memory.speechEntry({...entry.authority,runId:'unowned-expiry-probe'}),/Speech Run authority changed/);
 assert.throws(()=>memory.beginSpeech(f.memoryHeaders.authorization.slice(7)),/exposure|capacity/i);
 assert.equal((await completeFallback(f)).memoryExposure.state,'invalid');
}));
for(const writePreview of ['save','update'])for(const mutate of [false,true])
 test('write '+writePreview+' previews retain speech freshness '+(mutate?'after source mutation':'without mutation'),async()=>fixture({memory:true,unsupported:true,noVoiceTool:true,writePreview},async f=>{
  const before=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.notEqual(before.memoryExposure.state,'invalid');
  if(mutate){const changed=await f.app.inject({method:'POST',url:f.memoryUrl,headers:f.memoryHeaders,payload:{operation:'forget',chunk_id:f.memoryRecord.chunk_id,destination:'chat'}});assert.equal(changed.statusCode,200,changed.body);}
  assert.equal((await completeFallback(f)).memoryExposure.state,mutate?'invalid':'valid');
 }));

for(const previewFault of ['missing','mismatch','error'])
 test('committed save preserves its response and denies speech on '+previewFault+' preview verification',async()=>fixture({memory:true,unsupported:true,noVoiceTool:true,writePreview:'save',previewFault},async f=>{
  assert.ok(f.memoryRecord.chunk_id,'the original memory write succeeded');
  assert.equal((await completeFallback(f)).memoryExposure.state,'invalid');
 }));


test('memory-authorized voice stream completes with unchanged exposure',async()=>fixture({memory:true},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 assert.equal(early.reply.state,'streaming');assert.equal(early.memoryExposure.state,'valid');
 assert.ok(f.store.sqlite.prepare("SELECT 1 FROM memory_exposure_sources e JOIN memory_exposure_runs r ON r.run_id=e.run_id WHERE r.agent_id=? AND e.source_id=?").get(f.agent.id,f.memoryRecord.chunk_id),'the actual source read is tracked');
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'unchanged voice Run released');
 const final=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 assert.equal(final.reply.state,'completed');assert.equal(final.memoryExposure.state,'valid');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&x.payload.communication.sender.executionId===early.runId);
 assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'First stable phrase. Second phrase.');
}));

for(const {memory,voice,streaming}of [{memory:true,voice:true,streaming:true},{memory:true,voice:true,streaming:false},{memory:true,voice:false,streaming:false},{memory:false,voice:true,streaming:false}])
test('retained-context boundary '+JSON.stringify({memory,voice,streaming}),()=>fixture({memory,readMemory:memory,global:memory,ordinary:true,unsupported:!streaming,noVoiceTool:true,retainedMemory:true},async f=>{
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'first ordinary memory Run released');
 const accepted=f.store.resumeSessionState(f.agent.id);assert.ok(accepted?.sessionId);
 if(memory){
  const source=f.store.sqlite.prepare("SELECT e.content_hash FROM memory_exposure_sources e JOIN memory_exposure_runs r ON r.run_id=e.run_id WHERE r.agent_id=? AND e.scope='global' AND e.source_id=?").get(f.agent.id,f.globalRecord.chunk_id);
  assert.ok(source?.content_hash,'the earlier Run actually read this exact global source');
  const changed=await f.app.inject({method:'PUT',url:'/api/branches/engine/local-memory/grants/'+f.chat.id,headers:f.headers,payload:{readGlobal:false,expectedRevision:1}});assert.equal(changed.statusCode,200,changed.body);
 }
 const second=await f.app.inject({method:'POST',url:'/api/branches/engine/conversations/'+f.chat.id+'/direct-messages',headers:f.headers,payload:{text:'What do you remember?',idempotencyKey:'retained-voice',recipients:[{agentId:f.agent.id}],activeRunDelivery:voice?'steer':'queue',...(voice?{voiceReply:true}:{})}});
 assert.equal(second.statusCode,200,second.body);
 const messageId=second.json().message.communicationEventId;
 if(memory){
  let activation;
  await boundedWait(()=>activation=f.store.sqlite.prepare(`SELECT a.id,a.state,a.payload_json FROM agent_activations a JOIN activation_sources h ON h.activation_id=a.id AND h.source_kind='settings_transition_reservation_wait'
   WHERE a.agent_id=? AND a.kind='human_message' AND json_extract(a.payload_json,'$.communication.eventId')=?`).get(f.agent.id,messageId),'exact revoked-context task held');
  assert.equal(activation.state,'pending');assert.ok(activation.payload_json.includes('What do you remember?'));
  assert.equal(f.store.sqlite.prepare('SELECT count(*) n FROM scheduler_run_activations WHERE activation_id=?').get(activation.id).n,0,'the original task is not attached to any Run');
  assert.deepEqual(f.modes,['seed']);assert.equal(f.starts,1);assert.equal(f.submitted.length,1,'no old or fresh provider receives the revoked context');
  assert.equal(f.store.resumeSessionState(f.agent.id)?.sessionId,accepted.sessionId,'the accepted prior session remains intact');
  assert.equal(f.store.sqlite.prepare("SELECT count(*) n FROM runtime_communications WHERE payload_json LIKE '%Remembered revoked memory.%'").get().n,0,'no revoked result becomes canonical communication');
  assert.ok(!f.store.readEvents(f.agent.id).some(row=>row.event.type==='voice_reply'&&row.event.reply.messageId===messageId),'held work does not publish a voice stream');
  const notices=await f.app.inject({method:'GET',url:'/api/branches/engine/notifications',headers:f.headers});assert.equal(notices.statusCode,200,notices.body);
  assert.ok(notices.json().items.some(n=>n.agentId===f.agent.id&&n.title.includes('Context Needs Review')&&n.body.includes('revoked or changed')),'the exact Agent context hold is visible');
  if(voice){
   const status=await f.app.inject({method:'GET',url:'/api/branches/engine/conversations/'+f.chat.id+'/voice-replies/'+messageId+'/'+f.agent.id,headers:f.headers});
   assert.equal(status.statusCode,200,status.body);assert.equal(status.json().memoryExposure.state,'pending');assert.equal(status.json().reply,undefined,'held voice input cannot publish a reply');
  }
  return;
 }
 await boundedWait(()=>f.starts===2&&f.coord.activeAgentRun(f.agent.id)===undefined,'second Run released');
 if(voice){
  const status=await f.app.inject({method:'GET',url:'/api/branches/engine/conversations/'+f.chat.id+'/voice-replies/'+messageId+'/'+f.agent.id,headers:f.headers});
  assert.equal(status.statusCode,200,status.body);assert.equal(status.json().memoryExposure.state,'disabled');
 }
 assert.deepEqual(f.modes,['seed','continue'],'unchanged memory-disabled context remains usable');
 assert.equal(f.submitted[1].sourceManifest.providerSessionDisposition,'continued_session');
}));

test('durable voice lookup survives unrelated event volume and remains exact to Agent/message/Run', async () => {
 const root=await mkdtemp(path.join(tmpdir(),'voice-exact-status-'));
 const store=new AgentStore(path.join(root,'data'));
 try {
  const project=store.createProject({label:'Voice history',hostPath:root,defaultEngine:'fixture',chatOwned:true});
  const agent=store.createAgent(project.id,{engine:'fixture',conversationId:project.lastConversationId,title:'Voice'});
  const first={...snapshot(),projectId:project.id,agentId:agent.id,conversationId:agent.conversationId,sequence:1,state:'completed',text:'Retained final reply.'};
  store.appendEvent(agent.id,{type:'voice_reply',reply:first});
  for(let i=0;i<300;i++)store.appendEvent(agent.id,{type:'text',delta:'Later unrelated work '+i});
  store.appendEvent(agent.id,{type:'voice_reply',reply:{...first,runId:'other-run',sequence:2,text:'Foreign Run'}});
  store.appendEvent(agent.id,{type:'voice_reply',reply:{...first,messageId:'other-message',sequence:3,text:'Foreign input'}});
  assert.deepEqual(store.latestVoiceReply(agent.id,'m','r'),first);
  assert.equal(store.latestVoiceReply(agent.id,'missing','r'),undefined);
  assert.equal(store.latestVoiceReply('other-agent','m','r'),undefined);
  const final={...first,sequence:4,text:'Exact latest revision'};
  store.appendEvent(agent.id,{type:'voice_reply',reply:final});
  assert.deepEqual(store.latestVoiceReply(agent.id,'m','r'),final);
 } finally { store.close(); await rm(root,{recursive:true,force:true}); }
});

test('voice status route retains a completed reply beyond the recent-event window',async()=>fixture({},async f=>{
 f.release();await f.done;
 await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'completed voice Run');
 const before=await f.app.inject({method:'GET',url:f.url,headers:f.headers});
 assert.equal(before.statusCode,200,before.body);assert.equal(before.json().reply.state,'completed');
 for(let i=0;i<300;i++)f.store.appendEvent(f.agent.id,{type:'text',delta:'Unrelated later work '+i});
 const after=await f.app.inject({method:'GET',url:f.url,headers:f.headers});
 assert.equal(after.statusCode,200,after.body);assert.deepEqual(after.json().reply,before.json().reply);
}));

test('Claude native MCP receipt binds exact host operation before response candidates can stream', async () => {
 const {claudeStreamEventMapper}=await import('../../packages/engines/dist/claude-stream-events.js');
 const map=claudeStreamEventMapper(),s=new VoiceReplyStream(snapshot(),[],'mcp-operation');
 map({type:'system',subtype:'init',session_id:'native-session'});
 const message=content=>({type:'assistant',session_id:'native-session',parent_tool_use_id:null,message:{id:'native-message',content}});
 const receipt={authorized:true,streamId:'s',operationId:'mcp-operation'};
 const result=(id,patch={})=>({type:'user',session_id:'native-session',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:id,content:[{type:'text',text:JSON.stringify(receipt)}],...patch}]}});
 const unrelated=map(result('unrelated'));
 assert.ok(unrelated.every(event=>!event.voiceReplyStreamId));
 map(message([{type:'tool_use',id:'native-voice-call',name:'mcp__ponderosa__voice_reply',input:{}}]));
 const acknowledged=map(result('native-voice-call'));
 assert.equal(acknowledged[0].voiceReplyStreamId,'s');assert.equal(acknowledged[0].voiceReplyOperationId,'mcp-operation');
 assert.equal(s.observeWork(acknowledged[0]),false);
 const frame=event=>({type:'stream_event',session_id:'native-session',parent_tool_use_id:null,event});
 map(frame({type:'message_start',message:{id:'answer'}}));
 for(const event of map(frame({type:'content_block_start',index:0,content_block:{type:'text',text:''}})))if(event.type==='response_text')s.accept(event,'start');
 for(const event of map(frame({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Early authorized answer.'}})))if(event.type==='response_text')s.accept(event,'partial');
 assert.equal(s.snapshot.state,'streaming');assert.equal(s.snapshot.text,'Early authorized answer.');
 const complete=map({...message([{type:'text',text:'Early authorized answer. Complete.'}]),message:{id:'answer',content:[{type:'text',text:'Early authorized answer. Complete.'}]}});
 for(const event of complete)if(event.type==='response_text')s.accept(event,'complete');
 assert.equal(s.finalText(),'Early authorized answer. Complete.');
 // Completion cleared this message identity; a new native message owns later work.
 map(frame({type:'message_start',message:{id:'later-message'}}));
 for(const event of map(frame({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'later',name:'Bash'}})))s.observeWork(event);
 assert.equal(s.finalText(),undefined);
});

test('failed, foreign and arbitrary Claude tool receipts cannot manufacture voice candidates', async()=>{
 const {claudeStreamEventMapper}=await import('../../packages/engines/dist/claude-stream-events.js');
 for(const kind of ['failed','foreign','other-tool','replayed']){
  const map=claudeStreamEventMapper();map({type:'system',subtype:'init',session_id:'s'});
  map({type:'assistant',session_id:'s',parent_tool_use_id:null,message:{id:'m',content:[{type:'tool_use',id:'call',name:kind==='other-tool'?'mcp__other__voice_reply':'mcp__ponderosa__voice_reply',input:{}}]}});
  const events=map({type:'user',session_id:kind==='foreign'?'foreign':'s',parent_tool_use_id:null,isReplay:kind==='replayed',message:{content:[{type:'tool_result',tool_use_id:'call',is_error:kind==='failed',content:[{type:'text',text:JSON.stringify({authorized:true,streamId:'s',operationId:'op'})}]}]}});
  assert.ok(events.every(event=>!event.voiceReplyStreamId));
  const answer=map({type:'assistant',session_id:'s',parent_tool_use_id:null,message:{id:'answer',content:[{type:'text',text:'Not authorized for speech'}]}});
  const candidates=answer.filter(event=>event.type==='response_text');
  assert.deepEqual(candidates.map(event=>event.phase),['unknown','unknown']);
  const speech=new VoiceReplyStream(snapshot(),[],'op');
  for(const event of [...events,...candidates]){
   if(event.type==='response_text')speech.accept(event,'fixture');
   else speech.observeWork(event);
  }
  assert.equal(speech.snapshot.text,'');
  assert.equal(speech.finalText(),undefined);
 }
});

test('Claude-native normalized authorization and partials use the actual server publisher exactly once',async()=>fixture({claudeNative:true},async f=>{
 const early=await f.app.inject({method:'GET',url:f.url,headers:f.headers});
 assert.equal(early.statusCode,200,early.body);assert.equal(early.json().reply.state,'streaming');assert.equal(early.json().reply.text,'First stable phrase. ');
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(row=>row.payload.communication?.sender.kind==='agent').length,0);
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'Claude normalized completion');
 const replies=f.coord.runtimeCommunications(f.project.id).filter(row=>row.payload.communication?.sender.kind==='agent');
 assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'First stable phrase. Second phrase.');
 const final=await f.app.inject({method:'GET',url:f.url,headers:f.headers});assert.equal(final.json().reply.state,'completed');
}));


for (const claudeNative of [false,true]) test('explicit nonvoice publication streams before canonical commit '+JSON.stringify({claudeNative}),async()=>{
 let firstInsert;
 await fixture({textStream:true,claudeNative,observePublication:({coord,payload})=>{firstInsert=coord.runtimeCommunication(payload.eventId)?.payload.communication?.replyStream;assert.ok(firstInsert,'Exact correlation exists at canonical insertion, before final snapshot');}},async f=>{
  assert.equal(f.armed.statusCode,200,f.armed.body);
  const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
  assert.equal(early.reply.presentation,'text');assert.equal(early.reply.text,'First stable phrase. ');
  const forged=await f.app.inject({method:'POST',url:'/api/agent-messages',headers:{...f.memoryHeaders,'x-ponderosa-text-publication':'forged'},payload:{text:'Forged correlation'}});assert.equal(forged.statusCode,409);
  assert.equal(f.coord.runtimeCommunications(f.project.id).filter(row=>row.payload.communication?.sender.kind==='agent').length,0);
  f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'text completion');
  const replies=f.coord.runtimeCommunications(f.project.id).filter(row=>row.payload.communication?.sender.kind==='agent');
  assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.text,'First stable phrase. Second phrase.');
  const final=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();assert.equal(final.reply.state,'completed');
  assert.deepEqual(firstInsert,{streamId:early.reply.streamId,sourceId:f.messageId,runId:early.runId,fence:early.reply.fence});
  assert.equal(final.canonicalReplyEventId,replies[0].id);assert.equal(final.reply.canonicalReplyEventId,replies[0].id);
  const detail=(await f.app.inject({method:'GET',url:`/api/branches/engine/agents/${f.agent.id}`,headers:f.headers})).json();
  assert.deepEqual(detail.messages.find(m=>m.communicationEventId===replies[0].id).replyStream,firstInsert,'Normal Agent read model carries exact binding');
  const raw=f.store.readEvents(f.agent.id),name=claudeNative?'mcp__ponderosa__reply_stream':'ponderosa_reply_stream';
  const call=raw.find(item=>item.event.type==='tool_call'&&item.event.name===name),result=raw.find(item=>item.event.type==='tool_result'&&item.event.id===call?.event.id);assert(call&&result,'Actual native tool call/result are retained');
  const before=JSON.stringify([call,result]),expected={...call.event,name:'ponderosa_reply_stream'};
  const foreign=f.store.appendEvent(f.agent.id,{type:'tool_call',id:'foreign-reply',name:'mcp__other__reply_stream',input:{}});
  const failure=f.store.appendEvent(f.agent.id,{type:'tool_result',id:'foreign-reply',output:'Controlled rejection',isError:true});
  const current=(await f.app.inject({method:'GET',url:`/api/branches/engine/agents/${f.agent.id}`,headers:f.headers})).json();
  const history=(await f.app.inject({method:'GET',url:`/api/branches/engine/agents/${f.agent.id}/history/activity?limit=100`,headers:f.headers})).json();
  for(const items of [current.activity,history.items]){
   assert.deepEqual(items.find(item=>item.seq===call.seq).event,expected);assert.deepEqual(items.find(item=>item.seq===result.seq).event,result.event);
   assert.deepEqual(items.find(item=>item.seq===foreign.seq).event,foreign.event);assert.deepEqual(items.find(item=>item.seq===failure.seq).event,failure.event);
  }
  for(const replayed of [false,true]){const value=envelope(f.agent.id,call,replayed);assert.deepEqual(value.event,expected);assert.equal(value.agentId,f.agent.id);assert.equal(value.seq,call.seq);assert.equal(value.replayed,replayed||undefined);assert.deepEqual(envelope(f.agent.id,foreign,replayed).event,foreign.event);}
  assert.equal(JSON.stringify([call,result]),before);assert.equal(f.store.readEvents(f.agent.id).find(item=>item.seq===call.seq).event.name,name,'Read projections leave raw native audit unchanged');
 });
});

test('Agent direct dispatch resolves scoped text streaming by canonical event identity',async()=>fixture({textStream:true,agentDispatch:true},async f=>{
 assert.equal(f.armed.statusCode,200,f.armed.body);
 const target='/api/branches/engine/conversations/'+f.chat.id+'/reply-streams/'+f.messageId+'/'+f.agent.id;
 const early=await f.app.inject({method:'GET',url:target,headers:f.headers});assert.equal(early.statusCode,200,early.body);assert.equal(early.json().reply.text,'First stable phrase. ');
 assert.equal(f.coord.runtimeCommunication(f.messageId),undefined,'Direct dispatch is stored by its scoped dispatch identity');
 const runtime=f.coord.runtimeCommunicationForEvent(f.messageId,f.agent.id);assert.equal(runtime.payload.communication.eventId,f.messageId);
 assert.equal(f.coord.runtimeCommunicationForEvent(f.messageId,'foreign-agent'),undefined,'Another Agent cannot resolve the dispatch');
 const forbidden=await f.app.inject({method:'GET',url:'/api/branches/engine/conversations/'+f.chat.id+'/reply-streams/'+f.messageId+'/foreign-agent',headers:f.headers});assert.equal(forbidden.statusCode,404);
 f.release();await f.done;await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'text completion');
 const final=await f.app.inject({method:'GET',url:target,headers:f.headers});assert.equal(final.statusCode,200,final.body);assert.equal(final.json().reply.text,'First stable phrase. Second phrase.');assert.equal(final.json().reply.state,'completed');
}));

test('normalized Claude receipt survives the actual closed adapter projection and rejects orphan operation identity',async()=>{
 const {projectAgentEvent}=await import('../../packages/engines/dist/index.js');
 const receipt={type:'tool_result',id:'native-call',output:'',isError:false,voiceReplyStreamId:'stream',voiceReplyOperationId:'host-operation'};
 assert.deepEqual(projectAgentEvent(receipt),receipt);
 assert.throws(()=>projectAgentEvent({...receipt,voiceReplyStreamId:undefined}));
 assert.throws(()=>projectAgentEvent({...receipt,isError:true}));
});


test('text streaming selects canonical shared/private/peer routes and refuses correlated or foreign scope',async()=>fixture({textStream:true},async f=>{
 const {canonicalVoiceReplyInput}=await import('../../apps/server/dist/voice-reply-input.js');
 for(const intent of ['broadcast','direct_to_user','collaboration']){
  const input={eventId:'source',projectId:f.project.id,conversationId:f.chat.id,createdAt:'2026-10-10T00:00:00Z',text:'request',
   intent:intent==='direct_to_user'?'user_dm':intent,
   sender:intent==='collaboration'?{kind:'agent',agentId:'peer'}:{kind:'user',userId:'local-operator'},
   audience:intent==='broadcast'?{kind:'organization',organizationId:'org'}:intent==='collaboration'?{kind:'agents',agentIds:[f.agent.id]}:{kind:'user_agents',userId:'local-operator',agentIds:[f.agent.id]}};
  const activation={id:'activation',kind:'human_message',promptClass:'human',payload:{communication:input}};
  const fake={requestIdsAttachedToRun:()=>[],requiredReplyObligationsForRun:()=>[{state:'pending',replyAuthority:{intent,...(intent==='collaboration'?{recipientAgentIds:['peer']}:{})}}],
   activationIdsAttachedToRun:()=>['activation'],activationPayloads:()=>[activation],runtimeCommunicationForEvent:()=>({projectId:f.project.id,payload:{communication:input},activations:[{id:'activation',agentId:f.agent.id}]})};
  const scope={runId:'run',agentId:f.agent.id,conversationId:f.chat.id};
  assert.equal(canonicalVoiceReplyInput(f.store,fake,scope,'text').input.eventId,'source');
  assert.equal(canonicalVoiceReplyInput(f.store,{...fake,requestIdsAttachedToRun:()=>['correlated']},scope,'text'),undefined);
  input.conversationId='foreign';assert.equal(canonicalVoiceReplyInput(f.store,fake,scope,'text'),undefined);
 }
 const openingInput={eventId:`agent-opening:${f.agent.id}`,projectId:f.project.id,conversationId:f.chat.id,createdAt:'2026-10-10T00:00:00Z',text:'First task',intent:'broadcast',sender:{kind:'user',userId:'local-operator'},audience:{kind:'organization',organizationId:f.project.id}};
 const opening=(patch={})=>{
  const input={...openingInput,...patch.input},source={id:'opening',kind:'managed_agent_opening',promptClass:patch.promptClass??'human',payload:{communication:input}};
  const fake={requestIdsAttachedToRun:()=>[],requiredReplyObligationsForRun:()=>[],latestAcknowledgedPromptInjection:()=>undefined,activationIdsAttachedToRun:(run,agent)=>patch.detached!==true&&run==='run'&&agent===f.agent.id?['opening']:[],activationPayloads:(_agent,ids)=>ids.length?[source]:[],runtimeCommunicationForEvent:()=>({projectId:f.project.id,payload:{communication:input},activations:[{id:patch.acceptedActivationId??'opening',agentId:patch.acceptedAgentId??f.agent.id}]})};
  return canonicalVoiceReplyInput(f.store,fake,{runId:'run',agentId:f.agent.id,conversationId:f.chat.id,...patch.scope},patch.presentation??'text',patch.publication);
 };
 assert.equal(opening().input.eventId,openingInput.eventId);
 for(const patch of [{input:{eventId:'agent-opening:other-agent'}},{input:{sender:{kind:'user',userId:'other-human'}}},{input:{sender:{kind:'agent',agentId:f.agent.id}}},{promptClass:'system'},{acceptedAgentId:'other-agent'},{acceptedActivationId:'other-activation'},{detached:true},{presentation:'voice'},{scope:{runId:'other-run'}},{scope:{agentId:'other-agent'}},{input:{conversationId:'other-chat'}},{publication:{kind:'message',intent:'direct_to_user'}}])assert.equal(opening(patch),undefined);
}));


test('frozen text preview still loses canonical publication on native work invalidation',async()=>fixture({
 textStream:true,overflow:true,work:{type:'work_start',kind:'command',callId:'native'},workAt:'afterOverflow',
},async f=>{
 const early=(await f.app.inject({method:'GET',url:f.url,headers:f.headers})).json();
 assert.equal(early.reply.state,'failed');
 assert.equal(early.reply.text,'','failed text status withholds the former preview');
 assert.equal([...f.store.latestVoiceReply(f.agent.id,f.messageId,early.runId).text].length,15000);
 f.release();await f.done;
 await boundedWait(()=>f.coord.activeAgentRun(f.agent.id)===undefined,'invalidated text Run completed');
 assert.equal(f.coord.runtimeCommunications(f.project.id).filter(x=>x.payload.communication?.sender.kind==='agent'&&
   x.payload.communication.sender.executionId===early.runId).length,0);
}));

test('text preview freezes at a Unicode-safe cap and publishes only the complete native item', () => {
 const initial={...snapshot(),presentation:'text'},stream=new VoiceReplyStream(initial,[],'authorize');
 stream.observeWork({type:'tool_result',id:'authorize',isError:false,voiceReplyStreamId:initial.streamId});
 const send=(kind,text='',patch={})=>stream.accept(candidate(kind,text,patch),'now');
 assert.equal(send('start','',{phase:'commentary'}),false);
 assert.equal(send('delta','private progress',{phase:'commentary'}),false);
 send('start');
 assert.equal(send('delta','x'.repeat(14999)+'\uD83D'),true);
 assert.equal(initial.text,'x'.repeat(14999));
 send('delta','\uDE00');
 assert.equal(initial.text,'x'.repeat(14999)+'😀');
 const frozen={...initial};
 assert.equal(send('delta','ignore'),false);
 assert.equal(send('complete','different item',{itemId:'other'}),false);
 const final='😀'.repeat(15102)+' authoritative final.';
 assert.ok(final.length>30_000);
 send('complete',final);
 assert.equal(initial.text,'😀'.repeat(15_000));
 assert.ok(initial.sequence>frozen.sequence);
 assert.equal(stream.finalText(),final);
 stream.invalidate('context_changed');
 assert.equal(stream.finalText(),undefined);
 assert.equal(initial.state,'failed');
});

test('small text deltas flush by time while durable checkpoints stay bounded',async()=>{
 const initial={...snapshot(),presentation:'text'},stream=new VoiceReplyStream(initial,[],'authorize');
 stream.observeWork({type:'tool_result',id:'authorize',isError:false,voiceReplyStreamId:initial.streamId});
 stream.accept(candidate('start'),'now');
 const observed=[];
 const off=stream.subscribeText(()=>observed.push(initial.text));
 const send=(kind,text)=>stream.accept(candidate(kind,text),'now','now',()=>true);
 assert.equal(send('delta','First'),true);
 assert.equal(send('delta',' small'),false);
 assert.deepEqual(observed,['First']);
 await boundedWait(()=>observed.length===2,'time-based text flush');
 assert.deepEqual(observed,['First','First small']);
 send('delta',' fragment');
 send('complete','Exact canonical replacement.');
 assert.equal(initial.text,'Exact canonical replacement.');
 assert.equal(stream.finalText(),'Exact canonical replacement.');
 stream.complete('settled',{eventId:'canonical-id'});
 assert.equal(initial.canonicalReplyEventId,'canonical-id');
 off();
});

test('a delayed flush is fenced and more than 255 eligible updates fit the preview',async()=>{
 const initial={...snapshot(),presentation:'text'},stream=new VoiceReplyStream(initial,[],'authorize');
 stream.observeWork({type:'tool_result',id:'authorize',isError:false,voiceReplyStreamId:initial.streamId});
 stream.accept(candidate('start'),'now');
 for(let i=0;i<300;i++)stream.accept(candidate('delta','x'),'now');
 assert.equal(initial.text.length,300);
 assert.equal(initial.sequence,300);
 stream.accept(candidate('delta','late'),'now','now',()=>false);
 await new Promise(resolve=>setTimeout(resolve,60));
 assert.equal(initial.text.length,300);
});

for(const lostAck of [false,true])test('first public Chat opening streams and publishes exactly one canonical shared reply'+(lostAck?' after lost ACK':''), async () => {
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'first-chat-stream-'))),dataDir=path.join(root,'data');
 const store=new AgentStore(dataDir),coord=new CoordinationV3Store(store.sqlite);
 const answer=lostAck?'A controlled first Chat '+('😀'.repeat(15101))+' final.':'A controlled first Chat reply.';
 let publicationAttempts=0,app,authorization,providerError,capability,runId,starts=0,release,completed;
 const gate=new Promise(resolve=>release=resolve),done=new Promise(resolve=>completed=resolve);
 const adapter={id:'codex',displayName:'Controlled opening',trustedSystemPromptChannel:'developer',supportsVoiceReplyStream:true,
  listModels:()=>[{id:'fixture',label:'Fixture'}],listEfforts:()=>[],defaultModel:()=> 'fixture',
  async *seed(options){try{
   starts++;runId=options.providerRun.runId;capability=options.environment.PONDEROSA_AGENT_MESSAGE_TOKEN;
   yield* mapCodexAppServerNotification({method:'item/started',params:{item:{type:'dynamicToolCall',id:'opening-authorize',tool:'ponderosa_reply_stream',arguments:{}}}},root);
   authorization=await createProviderDynamicToolHandler(app,[PONDEROSA_REPLY_STREAM_TOOL],capability)({id:'opening-rpc',operationId:'opening-authorize',name:'ponderosa_reply_stream',arguments:{}});
   assert.equal(authorization.success,true,authorization.text);
   yield* mapCodexAppServerNotification({method:'item/completed',params:{item:{type:'dynamicToolCall',id:'opening-authorize',tool:'ponderosa_reply_stream',success:true,contentItems:[{type:'inputText',text:authorization.text}]}}},root);
   yield candidate('start');yield candidate('delta','A controlled first Chat ');await gate;
   yield candidate('delta',lostAck?answer.slice('A controlled first Chat '.length):'reply.');
   yield candidate('complete',answer);yield {type:'turn_done'};
  }catch(error){providerError=error;throw error;}finally{completed();}},
  async *continue(){throw Error('Opening must not require a second provider turn');}};
 try{
  app=createServer({dataDir,store,logger:false,engines:[{adapter,isInstalled:()=>true,authStatus:async()=>({authenticated:true,billingMode:'subscription',source:'cli_status',detail:'Controlled observation; no provider account'}),availabilityProbe:async()=>({available:true})}],
   resourceAdmissionObservation:{sample:async()=>({availableBytes:8*1024**3,memoryFullPercent:0,ioFullPercent:0,source:'linux_host'})},communicationV3:{pollMs:10}});
  await app.ready();
  const inject=app.inject.bind(app);
  app.inject=async(options)=>{
   if(!options.headers?.['x-ponderosa-text-publication'])return inject(options);
   publicationAttempts++;
   const result=await inject(options);
   if(lostAck)throw Error('Synthetic loss after durable publication');
   return result;
  };
  const created=await app.inject({method:'POST',url:'/api/chats',headers:{'idempotency-key':'opening-chat'},payload:{label:'First public Chat',defaultEngine:'codex'}});assert.equal(created.statusCode,200,created.body);const chat=created.json();
  const body={title:'First Agent',engine:'codex',conversationId:chat.id,initialMessage:'Reply in this Chat.',idempotencyKey:'opening-agent'};
  const admitted=await app.inject({method:'POST',url:`/api/projects/${chat.projectId}/agents`,payload:body});assert.equal(admitted.statusCode,200,admitted.body);const agent=admitted.json(),eventId=`agent-opening:${agent.id}`;
  await boundedWait(()=>authorization||providerError,'opening stream authorization');if(providerError)throw providerError;
  assert.equal(authorization.success,true,authorization.text);
  const runtime=coord.runtimeCommunicationForEvent(eventId,agent.id);assert.equal(runtime.payload.communication.intent,'broadcast');assert.equal(runtime.payload.communication.conversationId,chat.id);
  const source=coord.activationPayloads(agent.id,coord.activationIdsAttachedToRun(runId,agent.id),runId);assert.equal(source.length,1);assert.equal(source[0].kind,'managed_agent_opening');assert.equal(source[0].payload.communication.eventId,eventId);
  const statusUrl=`/api/conversations/${chat.id}/reply-streams/${encodeURIComponent(eventId)}/${agent.id}`;
  await boundedWait(()=>store.latestVoiceReply(agent.id,eventId,runId)?.text==='A controlled first Chat ','opening preview');
  const early=await app.inject({method:'GET',url:statusUrl});assert.equal(early.statusCode,200,early.body);assert.equal(early.json().reply.presentation,'text');assert.equal(early.json().reply.text,'A controlled first Chat ');
  assert.equal(coord.runtimeCommunications(chat.projectId).filter(row=>row.payload.communication?.sender.kind==='agent').length,0,'no work output substitutes for committed reply');
  release();await done;await boundedWait(()=>coord.activeAgentRun(agent.id)===undefined,'opening Run completed');if(providerError)throw providerError;
  const visible=await app.inject({method:'GET',url:`/api/conversations/${chat.id}`});assert.equal(visible.statusCode,200,visible.body);
  const messages=visible.json().messages.filter(message=>message.role==='assistant'&&message.authorAgentId===agent.id);
  assert.equal(messages.length,1);
  if(!lostAck)assert.equal(messages[0].text,answer);
  else {
   const backing=messages[0].document;
   assert.ok(backing,JSON.stringify(messages[0]).slice(0,500));
   const artifact=await app.inject({method:'GET',url:'/api/projects/'+chat.projectId+'/artifacts/'+encodeURIComponent(backing.artifactId)+'/download'});
   assert.equal(artifact.statusCode,200,artifact.body.slice(0,150));
   assert.equal(artifact.body,answer);
  }
  assert.equal(publicationAttempts,1);
  const settled=(await app.inject({method:'GET',url:statusUrl})).json().reply;
  assert.equal(settled.state,'completed');
  assert.equal(settled.canonicalReplyEventId,messages[0].communicationEventId);
  if(lostAck)assert.equal([...settled.text].length,15000);
  const replies=coord.runtimeCommunications(chat.projectId).filter(row=>row.payload.communication?.sender.kind==='agent');assert.equal(replies.length,1);assert.equal(replies[0].payload.communication.conversationId,chat.id);assert.equal(replies[0].payload.communication.sender.executionId,runId);
  const replay=await app.inject({method:'POST',url:`/api/projects/${chat.projectId}/agents`,payload:body});assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().id,agent.id);assert.equal(starts,1);
  const late=await app.inject({method:'POST',url:'/api/agent-reply-stream',headers:{authorization:`Bearer ${capability}`},payload:{}});assert.equal(late.statusCode,401,late.body);assert.equal(coord.runtimeCommunications(chat.projectId).filter(row=>row.payload.communication?.sender.kind==='agent').length,1);
 }finally{release();if(starts)await done;if(app){app.prepareForShutdown();await app.close();assert.equal(app.server.listening,false);}store.close();await rm(root,{recursive:true,force:true});}
});
