import {PONDEROSA_REPLY_STREAM_TOOL} from '@ponderosa/core';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {QueryClient,QueryClientProvider,QueryObserver} from '@tanstack/react-query';
import {ThemeProvider} from '@mui/material';
import {MutationNotificationProvider} from '../../apps/web/src/components/MutationNotifications';
import {ChatPane} from '../../apps/web/src/components/chat/ChatPane';
import {MainConversationTimeline,CollaborationTimeline} from '../../apps/web/src/components/ConversationView.parts';
import {ChatSurface} from '../../apps/web/src/components/chat/ChatSurface';
import {ConversationChromeContext} from '../../apps/web/src/components/ConversationChromeContext';
import {RequestLifecycleCard} from '../../apps/web/src/components/RequestLifecycleCard';
import {api} from '../../apps/web/src/api';
import {ApiRequestError} from '../../apps/web/src/api/types';
import {queryKeys} from '../../apps/web/src/queryKeys';
import {createPonderosaTheme} from '../../apps/web/src/theme';
import '../../apps/web/src/global.css';
function assert(value:unknown,message:string):asserts value{if(!value)throw Error(message+'; '+document.body.innerText.slice(-1500));}
const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
async function until(read:()=>boolean,message:string){const end=performance.now()+5000;while(performance.now()<end){if(read())return;await settle();}assert(false,message);}
const stamp='2026-11-10T12:00:00.000Z';
const receipt=(state='delivered',agent='agent',run='run')=>({activationId:'activation-'+agent,targetAgentId:agent,executionId:run,state,attemptCount:1,updatedAt:stamp});
const source=(id='input',agent='agent',run='run',intent='user_dm')=>({id,communicationEventId:id,conversationId:'chat',agentId:agent,seq:1,role:'user',communicationIntent:intent,text:'Input '+id,createdAt:stamp,deliveryReceipts:[receipt('delivered',agent,run)]});
const snapshot=(input='input',agent='agent',run='run',stream='stream',text='First **bold** chunk',intent='direct_to_user'):any=>({messageId:input,runId:run,runStatus:'running',memoryExposure:{state:'valid',runId:run,sessionResetSeq:1,projectGeneration:2,globalGeneration:3},reply:{presentation:'text',purpose:'answer',projectId:'project',conversationId:'chat',agentId:agent,messageId:input,runId:run,fence:7,streamId:stream,sequence:1,state:'streaming',text,acceptedAt:stamp,firstTextAt:'2026-11-10T12:00:01.000Z',publication:{kind:'message',intent}}});
const canonical=(status:any,id='final'):any=>({id,communicationEventId:id,conversationId:'chat',agentId:status.reply.agentId,seq:2,role:'assistant',authorAgentId:status.reply.agentId,executionId:status.runId,communicationIntent:status.reply.publication.intent==='direct_to_user'?'user_dm':status.reply.publication.intent,text:status.reply.text,createdAt:'2026-11-10T12:00:04.000Z',replyStream:{streamId:status.reply.streamId,sourceId:status.messageId,runId:status.runId,fence:status.reply.fence}});
async function fixture(run:(f:any)=>Promise<void>){
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host),client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const oldRead=api.getTextReplyStatus,oldLive=api.subscribeTextReply,oldSubscribe=api.subscribeAgent,oldPreferences=api.getWorkspacePreferences;api.getWorkspacePreferences=async()=>({} as any);const statuses=new Map<string,any>();let error:unknown,opened=0,closed=0,reads=0;
 api.subscribeTextReply=()=>undefined;
 api.getTextReplyStatus=async(_chat,input,agent)=>{reads++;if(error)throw error;const state=statuses.get(input+':'+agent);assert(state,'Exact source lookup '+input+':'+agent);return structuredClone(state);};
 api.subscribeAgent=(()=>{opened++;return {close(){closed++;}};}) as any;
 const render=(element:JSX.Element)=>{flushSync(()=>root.render(<ThemeProvider theme={createPonderosaTheme('light')}><QueryClientProvider client={client}><MutationNotificationProvider>{element}</MutationNotificationProvider></QueryClientProvider></ThemeProvider>));};
 const pane=(messages:any[],assistant=false,owner='agent',work:any={},chrome:Partial<NonNullable<React.ContextType<typeof ConversationChromeContext>>>={})=>render(<ConversationChromeContext.Provider value={assistant?{assistantAgentId:owner,statusHost:null,callActionsHost:null,...chrome}:undefined}><div style={{height:480,display:'flex',flexDirection:'column'}}><ChatPane {...work} messages={messages} projectId="project" fileOwnerAgentId={owner} agentNameForId={id=>'Real '+id} onOpenAgent={()=>{}} scrollStorageKey={'stable-'+owner}/></div></ConversationChromeContext.Provider>);
 const wake=(agent='agent',eventType='voice_reply',executionId?:string)=>window.dispatchEvent(new CustomEvent('ponderosa:reply-hint',{detail:{agentId:agent,projectId:'project',eventType,executionId}}));
 try{await run({host,client,render,pane,wake,statuses,setError:(value:unknown)=>{error=value;},counts:()=>({opened,closed,reads})});}
 finally{root.unmount();host.remove();client.clear();api.getTextReplyStatus=oldRead;api.subscribeTextReply=oldLive;api.subscribeAgent=oldSubscribe;api.getWorkspacePreferences=oldPreferences;}
}
const row=(host:HTMLElement,agent='agent')=>host.querySelector<HTMLElement>(`article[aria-label="Real ${agent} Message"]`);

export async function directReplyEligibilityRegression():Promise<void>{await fixture(async(f:any)=>{
 let sent=source(),status=snapshot();f.statuses.set('input:agent',status);f.pane([sent],true);await until(()=>Boolean(row(f.host)),'First authorized text is an Assistant agent row');
 const initialReads=f.counts().reads;await new Promise(resolve=>setTimeout(resolve,550));assert(f.counts().reads===initialReads,'Quiet reply streams do not poll');
 const node=row(f.host)!,avatar=node.querySelector('[aria-label="Real agent Avatar"]'),body=node.querySelector('.chat-message-body');assert(avatar&&body&&!node.querySelector('strong')&&body.textContent?.includes('First **bold** chunk'),'Provisional text uses the stable reply frame without Markdown');
 for(const state of ['queued','started','delivered','processed']){sent={...sent,deliveryReceipts:[receipt(state)]};f.pane([sent],true);f.wake();await settle();assert(row(f.host)===node&&node.querySelector('.chat-message-body')===body,'Receipt '+state+' preserves mounted row/body');}
 status={...status,reply:{...status.reply,sequence:2,text:'First **bold** chunk\n\nSecond paragraph'}};f.statuses.set('input:agent',status);await until(()=>node.textContent?.includes('Second paragraph')===true,'Second chunk catches up without an SSE hint');
 status={...status,runStatus:'completed',reply:{...status.reply,state:'completed',sequence:3,canonicalReplyEventId:'final'}};f.statuses.set('input:agent',status);f.wake();await settle();assert(row(f.host)===node&&node.textContent?.includes('Second paragraph'),'Completion keeps text until exact canonical available');
 const unrelated={...canonical(status,'other'),replyStream:undefined,text:'Different result in same Run'};f.pane([sent,unrelated],true);assert(row(f.host)===node,'Same Agent/Run/intent is not reconciliation');
 f.pane([sent,unrelated,canonical(status)],true);await settle();const adopted=f.host.querySelector('#message-final');assert(node.querySelector('strong'),'Canonical adoption renders settled Markdown');assert(adopted===node&&node.querySelector('.chat-message-body')===body&&node.querySelector('[aria-label="Real agent Avatar"]')===avatar,'Exact final metadata/actions adopt in the same mounted row');assert(f.host.querySelectorAll('article[aria-label="Real agent Message"]').length===2,'No duplicate provisional reply');assert(f.counts().opened===f.counts().closed,'Exact adoption closes stream reads and subscriptions');
});}

export async function textReplyCatchUpRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source(),initial=snapshot();
 f.statuses.set('input:agent',initial);
 f.pane([sent]);
 await until(()=>Boolean(row(f.host)),'Initial status supplies preview after opening');
 const beforeReload=row(f.host)!;
 f.render(<div/>);
 f.pane([sent]);
 await until(()=>Boolean(row(f.host)),'Opening again restores the authorized preview');
 const node=row(f.host)!;
 assert(node!==beforeReload,'Preview reopens after the old view is gone');
 const push=(sequence:number,text:string,extra:Record<string,unknown>={})=>{
  f.statuses.set('input:agent',{...initial,reply:{...initial.reply,sequence,text,...extra}});
 };
 push(2,'Recovered on reconnect');
 window.dispatchEvent(new CustomEvent('ponderosa:reply-hint'));
 await until(()=>node.textContent?.includes('Recovered on reconnect')===true,'Reconnect refreshes the exact mounted preview');

 const descriptor=Object.getOwnPropertyDescriptor(document,'visibilityState');
 try{
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  const reads=f.counts().reads;
  push(3,'Recovered on return');
  for(let i=0;i<12;i++)f.wake();
  await new Promise(resolve=>setTimeout(resolve,600));
  assert(f.counts().reads===reads,'Hidden views make no catch-up reads');
  Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
  document.dispatchEvent(new Event('visibilitychange'));
  await until(()=>node.textContent?.includes('Recovered on return')===true,'Visibility refreshes the mounted preview');
 }finally{
  if(descriptor)Object.defineProperty(document,'visibilityState',descriptor);
  else delete (document as any).visibilityState;
  document.dispatchEvent(new Event('visibilitychange'));
 }

 const settled={...initial,runStatus:'completed',reply:{...initial.reply,sequence:4,state:'completed',
  text:'Recovered on return',canonicalReplyEventId:'exact-final'}};
 const final={...canonical(settled,'exact-final'),text:'Canonical replacement outside the preview'};
 let canonicalReads=0;
 const observer=new QueryObserver(f.client,{
  queryKey:queryKeys.conversations.detail('chat'),initialData:[sent],staleTime:Infinity,
  queryFn:async()=>{canonicalReads++;return [sent,final];},
 });
 const unsubscribe=observer.subscribe(result=>{if(result.data?.length===2)f.pane(result.data);});
 try{
  f.statuses.set('input:agent',settled);
  await until(()=>node.textContent?.includes(final.text)===true,'The completed status repairs a missed canonical hint');
  assert(f.host.querySelector('#message-exact-final')===node,'Canonical replacement retains the preview row');
  const reads=f.counts().reads;
  assert(canonicalReads===1,'One canonical refetch settles the preview');
  for(let i=0;i<12;i++)f.wake();
  await new Promise(resolve=>setTimeout(resolve,1700));
  assert(f.counts().reads===reads&&canonicalReads===1,'Settled views stop status and canonical reads');
  f.render(<div/>);
  f.pane([sent,final]);
  await settle();
  assert(f.counts().reads===reads&&f.host.querySelectorAll('article[aria-label="Real agent Message"]').length===1,'Reload after completion never reopens the draft');
 }finally{unsubscribe();}
});}

export async function requestReplyPreviewRegression():Promise<void>{await fixture(async(f:any)=>{
 const status=snapshot('request');status.reply.publication={kind:'request_update',requestId:'request',updateKind:'completed'};delete status.reply.replyIntent;f.statuses.set('request:agent',status);
 const key=queryKeys.agentWork.detail('project','chat','request:request');const request={id:'request',state:'in_progress',recipientAgentId:'agent',text:'Private task',updatedAt:stamp,refs:[],version:1};
 const render=(updates:any[]=[],state='in_progress')=>{f.client.setQueryData(key,{requestLifecycle:{request:{...request,state},updates}});f.render(<RequestLifecycleCard projectId="project" conversationId="chat" requestId="request" state={state as any} recipientAgentId="agent" updatedAt={stamp} agentTitle={()=>'Real agent'} defaultExpanded/>);};
 render();await until(()=>f.host.textContent?.includes('First bold chunk')||f.host.textContent?.includes('First **bold** chunk'),'Private stream remains in Request');let item=f.host.querySelector('li')!;assert(item&&item.textContent?.includes('Result In Progress')&&!f.host.querySelector('article'),'No authored/terminal claim or Chat bubble for private draft');
 f.setError(new ApiRequestError(503,'Temporary private read failure'));f.wake();await settle();assert(f.host.querySelector('li')===item&&item.textContent?.includes('First **bold** chunk'),'Transient private read keeps its authorized update');
 f.setError(new ApiRequestError(403,'Private permission denied'));f.wake();await until(()=>f.host.textContent?.includes('Access Denied')===true,'Private read denial has scoped actionable feedback');assert(!item.isConnected,'Denied private content is removed');
 f.setError(undefined);const beforeRetry=f.counts().reads;f.host.querySelector<HTMLButtonElement>('[aria-label="Retry Reply"]')!.click();await until(()=>f.counts().reads>beforeRetry&&Boolean(f.host.querySelector('li')),'Explicit Request Retry performs a fresh authorized read');item=f.host.querySelector('li')!;
 const update={id:'update',kind:'completed',actorKind:'agent',actorId:'agent',text:'Final private result',createdAt:stamp,refs:[],artifacts:[],resultingState:'completed',resultingVersion:2,replyStream:{streamId:'stream',sourceId:'request',runId:'run',fence:7}};
 render([update],'completed');await until(()=>item.textContent?.includes('Final private result')===true,'Private canonical adopts');assert(f.host.querySelector('li')===item&&f.host.querySelectorAll('li').length===1,'Request result retains its mounted private update');assert(f.counts().opened===f.counts().closed,'Private canonical adoption releases observers');
 const evidence = { instructionId: 'human-exact', forwardingId: 'peer-exact',
   instruction: 'Only the second worker must use GREEN', forwarding: 'Verify GREEN for your assignment',
   leadAcknowledgedAt: stamp, workerAcknowledgedAt: stamp };
 render([{...update, requestInputAcknowledgedAt: stamp, steeringEvidence: evidence}], 'completed');
 await until(()=>item.textContent?.includes('Acknowledged inputs')===true,'Authorized proof appears inside the canonical update');
 const details=item.querySelector('details')!;
 assert(!details.open,'Evidence stays collapsed during normal reading');
 details.querySelector('summary')!.click();
 assert(details.open&&details.innerText.includes(evidence.instruction)&&details.innerText.includes(evidence.forwarding),'Open evidence shows both exact input previews');
 assert(details.innerText.includes('Worker acknowledged this Request'),'The scoped receipt is explicit');
 assert(details.innerText.includes('may concern other work'),'Surrounding prompt context is not presented as a Request link');
 assert(details.innerText.includes('Check the result against the current criteria'),'Delivery proof does not claim semantic verification');

});}

export async function broadcastAndCollaborationPreviewRegression():Promise<void>{await fixture(async(f:any)=>{
 const first=source('one','agent','run','broadcast'),second=source('two','other','run','broadcast');const a=snapshot('one','agent','run','s1','First agent stream','broadcast'),b=snapshot('two','other','run','s2','Second agent stream','broadcast');f.statuses.set('one:agent',a);f.statuses.set('two:other',b);
 const props={projectId:'project',healthByAgentId:new Map(),agentTitle:(id:string)=>'Real '+id,agentIdForHandle:()=>undefined,onOpenAgent:()=>{},mentionAgent:()=>{},markCommunicationVisible:()=>{},notifications:[]};
 const main=(messages:any[])=>f.render(<MainConversationTimeline {...props} mainTimeline={messages.map(message=>({kind:'message',id:'message:'+message.id,at:message.createdAt,message}))}/>);
 main([first]);await until(()=>Boolean(row(f.host)),'Broadcast stream uses standard row');const one=row(f.host)!;main([first,second]);await until(()=>Boolean(row(f.host,'other')),'Second input does not discard earlier stream');assert(row(f.host)===one,'Earlier source remains mounted beside simultaneous Agent');
 main([first,second,canonical(b,'b')]);await settle();assert(row(f.host)===one&&one.textContent?.includes('First agent stream'),'Only exact second result reconciles');
 main([first,second,canonical(b,'b'),canonical(a,'a')]);await settle();assert(f.host.querySelector('#master-message-a')===one,'Main Chat canonical adopts first stream in place');
 const peer={...source('peer','agent','peer-run','collaboration'),role:'assistant',authorAgentId:'sender',communicationSender:{kind:'agent',agentId:'sender'},collaborationRecipients:[{id:'agent',title:'Real agent',available:true}]};const p=snapshot('peer','agent','peer-run','peer-stream','Collaboration stream','collaboration');p.reply.publication.recipientAgentIds=['sender'];f.statuses.set('peer:agent',p);
 const collab=(messages:any[])=>f.render(<CollaborationTimeline {...props} operationalEvents={[]} collaborationMessages={messages}/>);
 collab([peer]);await until(()=>Boolean(row(f.host)),'Supported collaboration uses named standard row');const peerRow=row(f.host);const final={...canonical(p,'peer-final'),collaborationRecipients:[{id:'sender',title:'Real sender',available:true}]};collab([peer,final]);await settle();assert(f.host.querySelector('#master-message-peer-final')===peerRow,'Exact collaboration return adopts mounted row');
 const beforePrivate=f.counts();collab([{...peer,id:'private-linked',communicationEventId:'private-linked',coordinationRequests:[{recordId:'request',state:'in_progress'}]}]);await settle();assert(f.counts().reads===beforePrivate.reads&&f.counts().opened===beforePrivate.opened,'Request-linked collaboration never opens an ordinary Chat stream');
});}

export async function replyPreviewRateLimitRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source(),status=snapshot();f.statuses.set('input:agent',status);f.pane([sent]);await until(()=>Boolean(row(f.host)),'Authorized snapshot shown');const node=row(f.host);
 f.setError(new ApiRequestError(503,'Temporary read failure'));f.wake();await settle();assert(row(f.host)===node&&node?.textContent?.includes('First **bold** chunk'),'Recoverable read failure retains verified content');
 const continued='Newer chunk\n\n'+'A long streamed reply uses the available conversation lane. '.repeat(100);
 f.setError(undefined);f.statuses.set('input:agent',{...status,reply:{...status.reply,sequence:2,text:continued}});f.wake();await until(()=>node?.textContent?.includes('Newer chunk')===true,'Reconnect continues from verified snapshot');f.statuses.set('input:agent',status);f.wake();await settle();assert(node?.textContent?.includes('Newer chunk'),'Older status sequence cannot regress text');
 const body=node!.querySelector('.chat-message-body')!,width=body.getBoundingClientRect().width;
 assert(Math.abs(body.getBoundingClientRect().right-node!.getBoundingClientRect().right)<1,'Streaming long reply fills its lane after the avatar');
 f.pane([sent,canonical({...status,reply:{...status.reply,text:continued+'\n\nCanonical arrived first'}},'early')]);await settle();assert(f.host.querySelector('#message-early')===node&&node?.textContent?.includes('Canonical arrived first'),'Canonical before last stream chunk adopts without duplicate or replay');
 assert(node!.querySelector('.chat-message-body')===body&&Math.abs(body.getBoundingClientRect().width-width)<1,'Canonical completion preserves the mounted body and available reply width');
});}

export async function requestLifecyclePreviewOwnerRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source();f.statuses.set('input:agent',snapshot());f.pane([sent]);await until(()=>Boolean(row(f.host)),'Owner stream admitted');assert(f.counts().opened===0,'Reply previews do not open per-Agent streams');
 f.pane([source('next','other','other-run')],false,'other');f.statuses.set('next:other',snapshot('next','other','other-run','other-stream','Other owner'));f.wake();await settle();assert(!row(f.host)&&!f.host.textContent?.includes('First **bold** chunk'),'Navigation fences old owner and late callbacks');
 f.wake('other');await until(()=>Boolean(row(f.host,'other')),'New owner has only its own stream');f.setError(new ApiRequestError(403,'Permission revoked'));f.wake('other');await until(()=>!row(f.host,'other'),'Access revocation removes provisional content');f.setError(undefined);const before=f.counts().reads;f.host.querySelector<HTMLButtonElement>('[aria-label="Retry Reply"]')!.click();await until(()=>f.counts().reads>before&&Boolean(row(f.host,'other')),'Explicit read Retry revalidates only the current owner');f.wake();await settle();assert(!row(f.host),'Late old-owner status cannot revive revoked text');
});}

export async function replyStreamAttemptFencesRegression():Promise<void>{await fixture(async(f:any)=>{
 let sent={...source(),deliveryReceipts:[{...receipt(),injectionKind:'steer',injectionId:'steer-one'}]};let status=snapshot();status.reply.steeringInjectionId='steer-one';f.statuses.set('input:agent',status);f.pane([sent]);await until(()=>Boolean(row(f.host)),'First exact steering attempt admitted');
 sent={...sent,deliveryReceipts:[{...receipt(),injectionKind:'steer',injectionId:'steer-two'}]};f.pane([sent]);await settle();assert(!row(f.host),'New steering authority fences old stream');status={...snapshot('input','agent','run','stream-two','Current steering reply'),reply:{...snapshot('input','agent','run','stream-two','Current steering reply').reply,steeringInjectionId:'steer-two'}};f.statuses.set('input:agent',status);f.wake();await until(()=>row(f.host)?.textContent?.includes('Current steering reply')===true,'Stale first status does not poison a new same-Run attempt');
 f.wake('agent','memory_changed');await until(()=>!row(f.host),'Memory invalidation removes authorized text');f.wake();await settle();assert(!row(f.host),'Invalidated authority cannot revive from late callbacks');
});}

export async function replyStreamScrollContinuityRegression():Promise<void>{await fixture(async(f:any)=>{
 const history=Array.from({length:20},(_,i)=>({...canonical(snapshot('old-'+i,'history'),'old-'+i),replyStream:undefined,text:'Older message '+i+'\n\n'+('Historical prose. '.repeat(20)),createdAt:new Date(Date.parse(stamp)-100000+i*1000).toISOString()}));
 const status=snapshot();status.reply.acceptedAt='2026-11-10T11:58:00.000Z';status.reply.firstTextAt='2026-11-10T11:58:01.000Z';
 const sent={...source(),createdAt:'2026-11-10T11:58:00.000Z'};f.statuses.set('input:agent',status);f.pane([sent,...history]);await until(()=>Boolean(row(f.host)),'Earlier stream rendered before newer history');await settle();
 const region=f.host.querySelector<HTMLElement>('.chat-scroll-region')!;region.scrollTop=700;region.dispatchEvent(new Event('scroll'));await settle();const bodies=[...region.querySelectorAll<HTMLElement>('.chat-message-body')],top=region.getBoundingClientRect().top,anchor=bodies.find(body=>body.getBoundingClientRect().bottom>top)!;const offset=anchor.getBoundingClientRect().top-top;
 f.statuses.set('input:agent',{...status,reply:{...status.reply,sequence:2,text:'Growing reply\n\n'+('More prose. '.repeat(120))}});f.wake();await until(()=>row(f.host)?.textContent?.includes('Growing reply')===true,'Earlier streaming body grows');await settle();assert(Math.abs(anchor.getBoundingClientRect().top-region.getBoundingClientRect().top-offset)<2,'Growth above the reader preserves their mounted message position');assert(region.scrollTop<region.scrollHeight-region.clientHeight-100,'Reader is not pulled back to latest');
 f.pane([sent,...history,canonical(status)]);await settle();assert(Math.abs(anchor.getBoundingClientRect().top-region.getBoundingClientRect().top-offset)<2,'Final adoption and height contraction keep reading anchor');
});}

export async function replyStreamTerminalSafetyRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source(),legacy=snapshot();legacy.runStatus='completed';legacy.reply.state='completed';f.statuses.set('input:agent',legacy);
 f.pane([sent,{...canonical(legacy,'legacy'),replyStream:undefined}]);await settle();assert(f.host.querySelectorAll('article[aria-label="Real agent Message"]').length===1,'Unbound historical completed stream cannot duplicate canonical history');assert(f.counts().opened===f.counts().closed,'Legacy terminal stream releases its read loop');
 const active=snapshot('next','other','next-run','next-stream','Current valid text');f.statuses.set('next:other',active);const next=source('next','other','next-run');f.pane([next],false,'other');await until(()=>Boolean(row(f.host,'other')),'Next owner admitted');f.pane([{...next,deliveryReceipts:[receipt('cancelled','other','next-run')]}],false,'other');await settle();assert(!row(f.host,'other'),'Canonical cancellation removes provisional content immediately');assert(f.counts().opened===f.counts().closed,'Cancellation closes the exact stream subscription');
});}

export async function replyStreamColdHistoryRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent={...source(),deliveryReceipts:[{...receipt(),providerAcknowledged:true,injectionId:'turn-injection',injectionKind:'turn',liveProgress:{text:'Actual progress remains visible',createdAt:stamp,seq:1,recipientHandle:'Agent'}}]},status=snapshot();
 const final=canonical(status);f.pane([sent,final]);await settle();assert(f.counts().opened===0&&f.counts().reads===0,'Cold exact canonical history opens no observer/read loops');assert(f.host.textContent?.includes('Actual progress remains visible'),'Unchanged user-row progress stays visible');
 const fresh={...sent,deliveryReceipts:[{...sent.deliveryReceipts[0],injectionKind:'steer',injectionId:'new-steering'}]};const next=snapshot('input','agent','run','new-stream','Fresh same-Run work');next.reply.steeringInjectionId='new-steering';f.statuses.set('input:agent',next);f.pane([fresh,final]);await until(()=>f.host.textContent?.includes('Fresh same-Run work')===true,'Old canonical source does not suppress new steering attempt in same Run');
 f.setError(new ApiRequestError(503,'Temporary read failure'));f.wake();await settle();assert(f.host.textContent?.includes('Actual progress remains visible'),'Read feedback composes with canonical progress');
});}

export async function assistantActiveReplyContinuityRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source(),status=snapshot();f.statuses.set('input:agent',status);
 let run:any={id:'run',agentId:'agent',status:'running',startedAt:stamp,communicationEventId:'input'};
 const activity:any[]=[{id:'call',agentId:'agent',executionId:'run',seq:2,createdAt:stamp,event:{type:'tool_call',id:'transport',name:PONDEROSA_REPLY_STREAM_TOOL.name,input:{}}},{id:'result',agentId:'agent',executionId:'run',seq:3,createdAt:stamp,event:{type:'tool_result',id:'transport',output:JSON.stringify({text:'First **bold** chunk'})}}];
 const earlier:any[]=[];let activityOpen=false,taskReads=0;
 const originalFetch=window.fetch;
 window.fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input),location.href);
  if(url.pathname==='/api/branches/assistant/tasks'){
   assert(new Headers(init?.headers).get('x-ponderosa-assistant')==='agent','Activity reads tasks for the mounted Assistant');
   taskReads++;return Response.json({tasks:[]});
  }
  return originalFetch(input,init);
 };
 const render=(messages:any[],meaningful=false)=>f.pane([...earlier,...messages],true,'agent',{runs:[run],activeExecutionId:run.status==='running'?'run':undefined,activity:meaningful?[...activity,{id:'test',agentId:'agent',executionId:'run',seq:4,createdAt:stamp,event:{type:'test_result',passed:true,summary:'Useful verified work'}}]:activity,runOutput:[{id:'answer',executionId:'run',seq:5,createdAt:stamp,kind:'response',text:'First **bold** chunk'}]},{activityOpen,closeActivity:()=>{activityOpen=false;render(messages,meaningful);}});
 let observer:MutationObserver|undefined;
 try{
 render([sent]);await until(()=>Boolean(row(f.host)),'Active Assistant renders its authorized reply');const node=row(f.host)!,body=node.querySelector('.chat-message-body'),avatar=node.querySelector('[aria-label$=" Avatar"]');
 assert(body&&avatar&&!f.host.querySelector('article[aria-label="Agent Work Details"]'),'Transport-only greeting has a stable reply without timeline work details');
 let disconnected=false;observer=new MutationObserver(records=>{if(!node.isConnected||records.some(record=>[...record.removedNodes].some(removed=>removed===node||removed.contains(node))))disconnected=true;});observer.observe(f.host,{childList:true,subtree:true});
 activityOpen=true;render([sent],true);
 const trace=()=>document.querySelector<HTMLElement>('[role="dialog"] [data-assistant-activity-run="run"] article');
 await until(()=>taskReads===1&&trace()?.textContent?.includes('Useful verified work')===true,'Active work appears in the mounted Activity drawer');
 const details=trace()!;
 assert(!node.contains(details)&&!details.textContent?.includes(PONDEROSA_REPLY_STREAM_TOOL.name)&&!details.textContent?.includes('First bold chunk'),'Drawer work excludes internal transport and duplicate answer output');
 const oldReply=canonical(snapshot('older-source','agent','run','older-stream','Earlier result in the same Run'),'older-final');oldReply.createdAt='2026-11-10T11:59:00.000Z';earlier.push(oldReply);render([sent],true);await settle();assert(trace()===details&&row(f.host)!.id==='message-older-final','A delayed earlier same-Run reply preserves the mounted Activity trace');
 for(const state of ['queued','started','delivered']){render([{...sent,deliveryReceipts:[receipt(state)]}],true);await settle();assert(node.isConnected,'Normal delivery transition keeps the same active reply');}
 status.reply={...status.reply,sequence:2,text:'First **bold** chunk\n\nSecond paragraph'};f.statuses.set('input:agent',status);f.wake();await until(()=>node.textContent?.includes('Second paragraph')===true,'Multiple active chunks grow in place');
 render([sent,canonical(status)],true);await settle();assert(f.host.querySelector('#message-final')===node&&node.querySelector('.chat-message-body')===body&&node.querySelector('[aria-label$=" Avatar"]')===avatar,'Canonical publication while active preserves frame, body and avatar');assert(trace()===details&&f.host.querySelectorAll('article[aria-label="Real agent Message"]').length===2,'Publication keeps the same Activity trace and one row per reply');
 run={...run,status:'completed',completedAt:'2026-11-10T12:00:09.000Z'};render([sent,canonical(status)],true);await settle();assert(trace()===details&&details.isConnected,'Completion retains useful work in the Activity drawer');assert(f.host.querySelector('#message-final')===node&&!disconnected,'No disconnected interval during publication or completion');
 activity[1].event.isError=true;render([sent,canonical(status)],true);await settle();
 if(details.querySelector('[aria-expanded="false"]'))details.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!.click();
 await settle();assert(details.textContent?.includes('Reply Delivery Needs Review')&&!details.textContent?.includes(PONDEROSA_REPLY_STREAM_TOOL.name),'Failed transport retains a compact review notice while the raw tool remains in advanced audit');
 }finally{observer?.disconnect();window.fetch=originalFetch;}
});}

export async function replyPendingEvidenceContinuityRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source(),status=snapshot();f.statuses.set('input:agent',status);f.pane([sent],true);await until(()=>Boolean(row(f.host)),'Verified reply initially visible');const node=row(f.host);
 for(const pending of [{...status,memoryExposure:{state:'pending',runId:'run'},reply:{...status.reply,sequence:2,text:'Unverified text must stay hidden'}},{...status,memoryExposure:undefined},{...status,runId:undefined,reply:undefined}]){f.statuses.set('input:agent',pending);f.wake();await settle();assert(row(f.host)===node&&node?.textContent?.includes('First **bold** chunk'),'Incomplete authority read retains prior verified text without accepting unverified chunks');}
 f.statuses.set('input:agent',{...status,runStatus:'completed',reply:{...status.reply,state:'completed'}});f.wake();await settle();assert(row(f.host)===node,'Missing final binding does not discard a previously authorized reply');
 f.statuses.set('input:agent',{...status,memoryExposure:{...status.memoryExposure,state:'invalid'}});f.wake();await until(()=>!row(f.host),'Verified authority invalidation still fences the visible reply');
});}

export async function replyPendingContradictionRegression():Promise<void>{
 for(const patch of [
  {runId:'replacement-run',memoryExposure:{state:'pending',runId:'replacement-run'}},
  {memoryExposure:{state:'pending',runId:'run',sessionResetSeq:2}},
  {memoryExposure:{state:'pending',runId:'run',projectGeneration:4}},
  {memoryExposure:{state:'pending',runId:'run',globalGeneration:4}},
  {memoryExposure:{state:'pending',runId:'run'},reply:{...snapshot().reply,streamId:'replacement-stream'}},
  {memoryExposure:{state:'pending',runId:'run'},reply:{...snapshot().reply,state:'failed'}},
 ])await fixture(async(f:any)=>{
  const sent=source(),status=snapshot();f.statuses.set('input:agent',status);f.pane([sent],true);await until(()=>Boolean(row(f.host)),'Verified reply admitted before pending contradiction');
  const noRun={...sent,deliveryReceipts:[{...receipt(),executionId:undefined}]};f.pane([noRun],true);await settle();f.statuses.set('input:agent',{...status,...patch});f.wake();await until(()=>!row(f.host),'Supplied conflicting authority fences even when other evidence is pending or missing');
 });
}

export async function replyStreamPrependContinuityRegression():Promise<void>{
 await replyStreamPrepend(0);
 await replyStreamPrepend(5);
}
async function replyStreamPrepend(displacement:number):Promise<void>{await fixture(async(f:any)=>{
 f.host.style.cssText='position:fixed;inset:0';
 const history=Array.from({length:20},(_,i)=>({...canonical(snapshot('past-'+i,'history'),'past-'+i),replyStream:undefined,text:'History '+i+'\n\n'+('Readable history. '.repeat(25)),createdAt:new Date(Date.parse(stamp)-100000+i*1000).toISOString()}));
 const sent=source(),status=snapshot();f.statuses.set('input:agent',status);let loads=0;
 const render=(prefix:any[]=[],hasOlder=true)=>f.pane([...prefix,...history,sent],true,'agent',{hasOlder,onLoadOlder:()=>{loads++;}});
 render();await until(()=>Boolean(row(f.host)),'Reply below history starts streaming');await settle();const region=f.host.querySelector<HTMLElement>('.chat-scroll-region')!;
 const away=()=>region.scrollHeight-region.clientHeight-region.scrollTop;
 const latest=()=>f.host.querySelector<HTMLButtonElement>('button[aria-label="Scroll to latest"]');
 assert(region.getBoundingClientRect().top<innerHeight,'The actual Chat viewport is visible for keyboard input');
 await until(()=>away()<1,'Initial native reply is following latest');
 const bottom=region.scrollTop;
 await (window as Window&{pressReadingPageUp:()=>Promise<void>}).pressReadingPageUp();
 await until(()=>region.scrollTop<bottom-10&&away()>10&&Boolean(latest()),'Focused PageUp enters the product reading mode');
 const witness=()=>{const top=region.getBoundingClientRect().top;const node=[...region.querySelectorAll<HTMLElement>('.chat-message-body')].find(row=>row.getBoundingClientRect().bottom>top)!;return {node,offset:node.getBoundingClientRect().top-top}};
 const checkpoint=(label:string)=>(window as Window&{phase2UiCheckpoint?:(name:string)=>Promise<void>}).phase2UiCheckpoint?.(label);
 [...f.host.querySelectorAll<HTMLButtonElement>('button')].find(node=>node.textContent==='Load Older History')!.click();assert(loads===1,'Existing pagination requests one earlier page');
 status.reply={...status.reply,sequence:2,text:'Growing below the reader\n\n'+('New response prose. '.repeat(160))};f.statuses.set('input:agent',status);f.wake();
 await until(()=>row(f.host)?.textContent?.includes('Growing below the reader')===true,'Reply grows while the earlier page is pending');
 let previous=region.scrollTop,stillSince=performance.now();
 await until(()=>{
  if(region.scrollTop!==previous){previous=region.scrollTop;stillSince=performance.now();}
  return performance.now()-stillSince>=130;
 },'The native PageUp settles before measuring the layout displacement');
 await checkpoint('reading-before-prepend');
 const {node:anchor,offset}=witness();
 assert(away()>10&&latest()&&anchor.closest('article')?.id.startsWith('message-past-'),
  'The settled witness is earlier history and the product remains in reading mode');
 const delta=()=>anchor.getBoundingClientRect().top-region.getBoundingClientRect().top-offset;
 if (!displacement) {
  const composer = document.createElement('textarea');
  composer.value = 'Retained draft';
  f.host.append(composer);
  composer.focus({preventScroll:true});
  composer.setSelectionRange(2, 6);
  const image = new Image();
  region.querySelector('.chat-message-body')!.append(image);
  image.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="40" height="120"/>';
  const previousHeight=region.style.height;
  region.style.height='300px';
  region.style.flexShrink='0';
  try {
   await image.decode(); await settle();
   assert(image.height===120&&Math.abs(delta())<=2,'Late image above the reader preserves the historical anchor at reduced viewport height');
   f.wake();
   await settle();
   assert(document.activeElement===composer&&composer.value==='Retained draft'&&composer.selectionStart===2&&composer.selectionEnd===6,'Viewport change keeps draft focus and selection');
  } finally {
   region.style.height=previousHeight;region.style.removeProperty('flex-shrink');composer.remove();
  }
  await settle();
  assert(Math.abs(delta())<=2,'Restoring viewport height keeps the same reading anchor');
 }
 const prefix=[{...history[0],id:'prepended',communicationEventId:'prepended',seq:1,text:'Earlier page\n\n'+('Older readable prose. '.repeat(25)),createdAt:new Date(Date.parse(stamp)-200000).toISOString()}];
 render(prefix,false);const immediate=delta();await settle();
 await checkpoint('reading-after-prepend');
 assert(anchor.isConnected&&Math.abs(immediate)<2&&Math.abs(delta())<2,`Prepending and removing pagination preserve the mounted reading anchor despite reply growth below (commit ${immediate} CSS px, settled ${delta()} CSS px)`);
 const finished={...status,runStatus:'completed',reply:{...status.reply,state:'completed',sequence:3,canonicalReplyEventId:'final'}};
 const beforeAdoption=delta(),topBeforeAdoption=region.scrollTop,heightBeforeAdoption=region.scrollHeight;
 // Model an unrelated viewport displacement that has not delivered its scroll
 // notification when canonical adoption changes the geometry below the reader.
 if(displacement)region.scrollTo({top:topBeforeAdoption+displacement,behavior:'instant'});
 const displaced=delta();
 assert(Math.abs(displaced-beforeAdoption+displacement)<.5,`The controlled displacement precedes the adoption commit (offset ${beforeAdoption} → ${displaced}, scrollTop ${topBeforeAdoption} → ${region.scrollTop})`);
 f.statuses.set('input:agent',finished);f.wake();f.pane([...prefix,...history,sent,canonical(finished)],true);
 const commit=delta();
 await settle();
 await until(()=>Boolean(f.host.querySelector('#message-final')),'Stream adopts its exact canonical reply');
 assert(anchor.isConnected&&away()>10&&latest()&&Math.abs(commit)<2&&Math.abs(delta())<2,`Canonical adoption preserves the earlier reading anchor (before ${beforeAdoption}, displaced ${displaced}, commit ${commit}, settled ${delta()} CSS px, scrollTop ${topBeforeAdoption} → ${region.scrollTop}, height ${heightBeforeAdoption} → ${region.scrollHeight})`);
 const button=latest();
 assert(button,'Explicit return to latest stays reachable');button.click();
 await until(()=>away()<1,'Explicit return follows the settled answer');

});}

export async function readingMotionSnapshotRegression():Promise<void>{await fixture(async(f:any)=>{
 f.host.style.cssText='position:fixed;inset:0';
 const history=Array.from({length:20},(_,i)=>({...canonical(snapshot('motion-'+i,'history'),'motion-'+i),replyStream:undefined,
  text:'History '+i+'\n\n'+('Readable history. '.repeat(45)),createdAt:new Date(Date.parse(stamp)-100000+i*1000).toISOString()}));
 f.pane(history,true);
 const region=f.host.querySelector<HTMLElement>('.chat-scroll-region')!;
 await until(()=>region.scrollTop>1200&&region.scrollHeight-region.clientHeight-region.scrollTop<1,'Timeline starts at latest');
 // Keep the modeled gesture on its own clock through the snapshot. Rendering
 // the replacement timeline can itself take longer than the gesture window.
 const originalClock=Object.getOwnPropertyDescriptor(performance,'now');
 let sampleTime=performance.now();
 performance.now=()=>sampleTime;
 try{
  const start=region.scrollTop;
  const moved=Promise.withResolvers<void>();
  const acknowledge=()=>{
   if(region.scrollTop>=start-1)return;
   region.removeEventListener('scroll',acknowledge);
   moved.resolve();
  };
  region.addEventListener('scroll',acknowledge);
  region.dispatchEvent(new WheelEvent('wheel',{deltaY:-120}));
  region.scrollTop-=120;
  await moved.promise;
  sampleTime+=16;
  const anchor=region.querySelector<HTMLElement>('#message-motion-5 .chat-message-body')!;
  const offset=()=>anchor.getBoundingClientRect().top-region.getBoundingClientRect().top;
  // Model the compositor advancing again before its scroll notification and a
  // concurrent layout change below the new viewport but above the old anchor.
  (region.firstElementChild as HTMLElement).style.paddingBottom='64px';
  region.scrollTop+=offset()+20;
  const before=offset();
  f.pane(history.map((item,i)=>i===9?{...item,text:item.text+'\n\n'+('New body below the reader. '.repeat(400))}:item),true);
  const drift=offset()-before;
  assert(anchor.isConnected&&Math.abs(drift)<2,`The commit keeps the latest gesture position (${drift} CSS px)`);
 }finally{
  if(originalClock)Object.defineProperty(performance,'now',originalClock);
  else Reflect.deleteProperty(performance,'now');
 }

 const latest=()=>f.host.querySelector<HTMLButtonElement>('[aria-label="Scroll to latest"]');
 latest()!.click();
 await until(()=>!latest()&&region.scrollHeight-region.clientHeight-region.scrollTop<=1,'The second gesture starts at latest');
 const bottom=region.scrollTop;
 // The first compositor sample acknowledges the gesture while still inside
 // the one-pixel bottom tolerance. The next sample must enter reading mode.
 region.dispatchEvent(new WheelEvent('wheel',{deltaY:-120}));
 const firstSample=new Promise<void>(resolve=>region.addEventListener('scroll',()=>resolve(),{once:true}));
 region.scrollTop=bottom-1;
 await firstSample;
 assert(!latest(),'A one-pixel move is still within the latest tolerance');
 region.scrollTop=bottom-120;
 await until(()=>Boolean(latest()),'The second sample enters the product reading mode');
 assert(Math.abs(region.scrollTop-(bottom-120))<=1,
  `The same gesture leaves the latest tolerance (${bottom} → ${region.scrollTop})`);

});}

export async function replyUnknownRunInvalidationRegression():Promise<void>{await fixture(async(f:any)=>{
 const sent=source();
 const unknown={...sent,deliveryReceipts:[{...receipt(),executionId:undefined}]};
 const withdrawn=snapshot('input','agent','withdrawn','old-stream','Withdrawn bytes');
 const successor=snapshot('input','agent','successor','new-stream','Current reply');
 const read=api.getTextReplyStatus;
 const held=Promise.withResolvers<typeof withdrawn>();
 let started=false;
 let frame:((status:typeof successor)=>void)|undefined;
 api.getTextReplyStatus=async(...args)=>{
  if(!started){started=true;return held.promise;}
  return read(...args);
 };
 api.subscribeTextReply=(_conversation,_source,_agent,_stream,onStatus)=>{
  frame=onStatus;
  return {close(){}};
 };
 f.statuses.set('input:agent',withdrawn);
 f.pane([unknown],true);
 await until(()=>started,'Initial scoped status is in flight with no Run identity');
 f.wake('agent','memory_changed','withdrawn');
 held.resolve(withdrawn);
 await settle();
 assert(!row(f.host)&&!frame,'Late withdrawn status cannot paint or open a stream');

 f.pane([{...sent,deliveryReceipts:[receipt('delivered','agent','withdrawn')]}],true);
 f.wake();
 await settle();
 assert(!row(f.host)&&!frame,'Delivery receipt cannot restore withdrawn bytes');

 f.statuses.set('input:agent',successor);
 f.pane([{...sent,deliveryReceipts:[{...receipt('delivered','agent','successor'),activationId:'replacement'}]}],true);
 await until(()=>Boolean(frame)&&row(f.host)?.textContent?.includes('Current reply')===true,'A different Run streams for the same source');
 f.wake('agent','memory_changed','withdrawn');
 frame!(withdrawn);
 await settle();
 assert(row(f.host)?.textContent?.includes('Current reply'),'Earlier Run hint and late frame do not remove the successor');
 frame!({...successor,reply:{...successor.reply,sequence:2,text:'Current reply grows'}});
 await until(()=>row(f.host)?.textContent?.includes('Current reply grows')===true,'Authorized successor continues progressively');
 const previousFrame=frame!;
 f.wake('agent','memory_changed','successor');
 previousFrame(successor);
 await settle();
 assert(!row(f.host),'An exact Run hint removes its preview and fences queued stream events');

 const replacement=snapshot('replacement','agent','withdrawn','third-stream','Independent source reply');
 f.statuses.set('replacement:agent',replacement);
 f.pane([source('replacement','agent','withdrawn')],true);
 await until(()=>row(f.host)?.textContent?.includes('Independent source reply')===true,'A replaced source has independent view state');
 f.wake('agent','memory_changed');
 frame!(replacement);
 await settle();
 assert(!row(f.host),'An identity-less hint fails closed');
});}
