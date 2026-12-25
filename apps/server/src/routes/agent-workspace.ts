import { assistantEditorialRequest, assistantWorkLink, previouslyProjectedRequestResult, recordAssistantResult, reportedAssistantResult } from "../assistant-result-delivery.js";
import {createHash,randomUUID} from 'node:crypto';
import {CapabilityPolicyStore,stableJson,type AgentStore,type AssistantTaskStore,type CoordinationV3Store,type WorkspaceStore} from '@ponderosa/agents';
import {CAPABILITY_IDS,PONDEROSA_ASSISTANT_TASK_TOOL,PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL,PONDEROSA_WORKSPACE_MANAGE_TOOL,PONDEROSA_WORKSPACE_TOOLS,canonicalizeProviderText,normalizeAgentRole,ownedChatPath,projectAgentPath,type ConversationDto,type AgentDto,type AgentHealthProjectionDto,type AssistantTaskAssignment,type CommunicationEvent} from '@ponderosa/core';
import type {FastifyInstance} from 'fastify';
import type {ActiveRun,AgentMessageCapability} from '../app-contracts.js';
import type {ChatCreator} from './projects.js';
import type {OutputAgentApps} from '../output-agent-apps.js';
import {validatedObject,exactObjectFields} from '../object-validation.js';
import type {createAssistantChatDeletion} from '../assistant-chat-deletion.js';
import {activeChatResourceOwner} from '../product-scope.js';
import {registerAssistantWorkspaceManagement} from './assistant-workspace-management.js';

interface Context {
 store:AgentStore;tasks:AssistantTaskStore;coordinationV3:CoordinationV3Store;workspace:WorkspaceStore;outputApps:OutputAgentApps;createChat:ChatCreator;
 assistantChatDeletion:ReturnType<typeof createAssistantChatDeletion>;
 commitAgentDeletion:Parameters<typeof registerAssistantWorkspaceManagement>[1]["commitAgentDeletion"];
 publishWorkspaceSince(cursor:number):void;
 capabilities:ReadonlyMap<string,AgentMessageCapability>;activeRuns:ReadonlyMap<string,ActiveRun>;
 ownsRun(capability:AgentMessageCapability,run:ActiveRun|undefined):boolean;
 recordCommunication(event:CommunicationEvent):CommunicationEvent;
 reconcile(filter:{projectId:string;communicationEventId:string}):Promise<unknown>;
 notify():void;providerEnabled(id:string):boolean;
 agentHealth(scope:AgentHealthProjectionDto['scope'],agents:AgentDto[]):AgentHealthProjectionDto;
}
const failure=(message:string,statusCode=403)=>Object.assign(new Error(message),{statusCode});
const hash=(value:unknown)=>createHash('sha256').update(stableJson(value)).digest('hex');
const chatLink = (chat: Pick<ConversationDto, 'id'|'projectId'|'branchId'|'executionId'>, agentId?: string) =>
 ownedChatPath(chat, agentId ? projectAgentPath(chat.projectId, agentId) : undefined);
const toolFor=(operation:string)=>operation==='check'?'ponderosa_assistant_check':`ponderosa_workspace_${operation}`;
const required=(body:Record<string,unknown>,key:string,max=200)=>{const v=body[key];if(typeof v!=='string'||!v.trim()||Buffer.byteLength(v,'utf8')>max)throw failure(`Invalid ${key}`,400);return key==='text'?v:v.trim();};

/** Scheduled admission and the manual tool share the same bounded source scan. */
export function scanAssistantReport(store:AgentStore,agentId:string,everyMs:number,policies:CapabilityPolicyStore) {
    const last=store.sqlite.prepare("SELECT MAX(reported_at) at FROM assistant_report_sources WHERE speaker_agent_id=? AND communication_id LIKE 'assistant-report:%'").get(agentId) as {at:string|null};
    if(last.at&&Date.now()-Date.parse(last.at)<everyMs)return undefined;
    const cursor=store.sqlite.prepare('SELECT after_sequence sequence FROM assistant_report_scan WHERE speaker_agent_id=?').get(agentId) as {sequence:number}|undefined;
    const rows=store.sqlite.prepare(`SELECT s.sequence,s.kind,s.source_key sourceKey,s.source_id sourceId,s.project_id projectId,s.chat_id chatId,s.agent_id agentId,
      CASE s.kind WHEN 'communication' THEN substr(json_extract(c.payload_json,'$.communication.text'),1,300)
       WHEN 'request' THEN substr(json_extract(u.payload_json,'$.text'),1,300) ELSE substr(r.title,1,300) END text,
      CASE WHEN s.kind='communication' OR u.resulting_state='completed' THEN 'completed' ELSE 'issue' END state
      FROM assistant_status_sources s
      LEFT JOIN runtime_communications c ON s.kind='communication' AND c.id=s.source_id
      LEFT JOIN coordination_request_updates u ON s.kind='request' AND u.id=(SELECT update_row.id FROM coordination_request_updates update_row WHERE update_row.request_id=s.source_id AND update_row.resulting_version=s.source_version ORDER BY update_row.rowid DESC LIMIT 1)
      LEFT JOIN runs r ON s.kind='run' AND r.id=s.source_id AND r.agent_id=s.agent_id
      WHERE s.sequence>? AND s.agent_id<>? ORDER BY s.sequence LIMIT 201`).all(cursor?.sequence??0,agentId) as Array<{sequence:number;kind:string;sourceKey:string;sourceId:string;projectId:string;chatId:string;agentId:string;text:string;state:string}>;
    const fresh:typeof rows=[];let scanned:typeof rows[number]|undefined,scanCount=0;
    for(const row of rows.slice(0,200)){
      scanned=row;scanCount++;
      const owner=activeChatResourceOwner(store,'chat',row.chatId);
      if(owner&&!owner.executionId&&!policies.resolveForChat(row.chatId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)&&
          activeChatResourceOwner(store,'agent',row.agentId)&&!policies.resolveForAgent(row.agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)&&
          !reportedAssistantResult(store,agentId,row.sourceKey)&&
          !(row.kind==='request'&&(assistantEditorialRequest(store,agentId,row.sourceId) ||
            previouslyProjectedRequestResult(store,agentId,row.sourceKey))))fresh.push(row);
      if(fresh.length===50)break;
    }
    const sequence=scanned?.sequence??(store.sqlite.prepare('SELECT COALESCE(MAX(sequence),0) sequence FROM assistant_status_sources').get() as {sequence:number}).sequence;
    const advance=()=>{store.sqlite.prepare('INSERT INTO assistant_report_scan VALUES(?,?) ON CONFLICT(speaker_agent_id) DO UPDATE SET after_sequence=MAX(after_sequence,excluded.after_sequence)').run(agentId,sequence);};
    return {fresh,advance,hasMore:scanCount<rows.length};
}

/** Workspace actions are a separate host relay, never cross-Chat Communication authority. */
export function registerAgentWorkspaceActions(app:FastifyInstance,context:Context):void {
 const {store,coordinationV3}=context,policies=new CapabilityPolicyStore(store.sqlite);
 const manage=registerAssistantWorkspaceManagement(app,context);
 const denied=(ids:readonly string[],id:string)=>ids.includes(id);
 const chatAllowed=(chatId:string,id:string)=>{
  const owner=activeChatResourceOwner(store,'chat',chatId);
  return Boolean(owner&&!owner.executionId&&!denied(policies.resolveForChat(chatId).restrictedCapabilityIds,id));
 };
 app.post('/api/agent-workspace',async(request,reply)=>{
  try{
   const token=request.headers.authorization?.replace(/^Bearer\s+/i,''),capability=token?context.capabilities.get(token):undefined;
   const live=()=>{const active=capability&&context.activeRuns.get(capability.agentId);if(!capability||!context.ownsRun(capability,active)||active?.messageCapability!==token||!activeChatResourceOwner(store,'agent',capability.agentId))throw failure('Invalid or expired workspace Run capability',401);};live();
   const cap=capability!,author=store.getAgent(cap.agentId)!;
   const body=validatedObject(request.body,'workspace action'),operation=required(body,'operation'),tool=toolFor(operation);
   if((tool!==PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL.name&&tool!==PONDEROSA_WORKSPACE_MANAGE_TOOL.name&&!PONDEROSA_WORKSPACE_TOOLS.some(t=>t.name===tool))||!cap.availableToolNames.includes(tool))throw failure('Workspace tool unavailable for this Run');
   if(operation==='manage')return await manage(body,cap,live);
   const authorization={runId:cap.v3SchedulerRunId,agentId:cap.agentId,fencingToken:cap.v3FencingToken};
   const sourceAllows=()=>{live();const ids=policies.resolveForAgent(cap.agentId,cap.runId).restrictedCapabilityIds;
    const id=operation==='create_chat'?CAPABILITY_IDS.workspaceCreateChat:operation==='start_work'?CAPABILITY_IDS.workspaceStartWork:CAPABILITY_IDS.workspaceRead;
    if(denied(ids,id))throw failure('Human workspace access settings restrict this action');return ids;};sourceAllows();
   const fence=()=>{const ids=sourceAllows();coordinationV3.requireCurrentPromptInjection(authorization,typeof body.steeringInjectionId==='string'?body.steeringInjectionId:null);return ids;};
   if(operation==='delete_chats'){
    if(!author.conversationId||cap.conversationId!==author.conversationId)throw failure('Chat deletion requires the Assistant conversation');
    exactObjectFields(body,['operation','chatIds','idempotencyKey','decisionId','steeringInjectionId'],'Chat deletion');
    const identity={agentId:author.id,chatId:author.conversationId!,runId:cap.runId,coordinationRunId:cap.v3SchedulerRunId};
    if(body.decisionId!==undefined){
     if(body.chatIds!==undefined||body.idempotencyKey!==undefined)throw failure('Use decisionId alone to check a deletion plan',400);
     return context.assistantChatDeletion.handle({...identity,decisionId:required(body,'decisionId')});
    }
    const chatIds=body.chatIds;
    if(!Array.isArray(chatIds)||!chatIds.length||chatIds.length>20||
       chatIds.some(id=>typeof id!=='string'||!id.length||id.length>200)||new Set(chatIds).size!==chatIds.length)
     throw failure('Choose between 1 and 20 distinct Chat IDs',400);
    const key=required(body,'idempotencyKey',128);
    fence();
    return context.assistantChatDeletion.handle({...identity,key,chatIds:[...chatIds].sort()});
   }
   if(operation==='projects'){
    exactObjectFields(body,['operation','afterId','chatId','afterAgentId'],'project listing');
    if(body.afterId!==undefined&&typeof body.afterId!=='string')throw failure('Invalid afterId',400);
    const afterId=body.afterId as string|undefined;
    const chatId=body.chatId===undefined?undefined:required(body,'chatId');
    const afterAgentId=body.afterAgentId===undefined?undefined:required(body,'afterAgentId');
    if((afterAgentId!==undefined&&chatId===undefined)||(chatId!==undefined&&afterId!==undefined))throw failure('Use afterId for Chats, or chatId and optional afterAgentId for Agents',400);
    if(chatId!==undefined&&!chatAllowed(chatId,CAPABILITY_IDS.workspaceRead))throw failure('Chat is unavailable or restricted');
    const rows=(chatId===undefined
     ?store.sqlite.prepare(`SELECT id,project_id projectId,title FROM conversations WHERE id>? ORDER BY id LIMIT 51`).all(afterId??'')
     :store.sqlite.prepare('SELECT id,project_id projectId,title FROM conversations WHERE id=?').all(chatId)) as Array<{id:string;projectId:string;title:string}>;
    const items=rows.slice(0,50).filter(row=>chatAllowed(row.id,CAPABILITY_IDS.workspaceRead)).map(row=>{
     const agents=store.listAgents(row.projectId).filter(a=>a.conversationId===row.id&&a.id>(afterAgentId??'')&&activeChatResourceOwner(store,'agent',a.id)&&!policies.resolveForAgent(a.id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0).slice(0,51);
     const chat = store.getConversation(row.id)!;
     return {...row,href:chatLink(chat),agents:agents.slice(0,50).map(a=>({id:a.id,title:a.title,state:a.state,href:chatLink(chat,a.id)})),hasMoreAgents:agents.length>50,...(agents.length>50?{afterAgentId:agents[49]!.id}:{})};
    });
    return {items,hasMore:rows.length>50,...(rows.length>50?{afterId:rows[49]!.id}:{})};
   }
   if(operation==='chat_status'){
    exactObjectFields(body,['operation','chatId','title'],'Chat status');
    if ((body.chatId===undefined)===(body.title===undefined)) throw failure('Choose one exact Chat ID or title',400);
    const choices=(body.chatId!==undefined
      ? [store.getConversation(required(body,'chatId'))].flatMap(chat=>chat?[chat]:[])
      : (store.sqlite.prepare('SELECT id FROM conversations WHERE title=? COLLATE NOCASE ORDER BY id LIMIT 51')
        .all(required(body,'title',240)) as Array<{id:string}>).flatMap(row=>{
          const chat=store.getConversation(row.id);return chat?[chat]:[];
        }));
    const visible=choices.filter(chat=>chatAllowed(chat.id,CAPABILITY_IDS.workspaceRead));
    const locator=(chat:typeof visible[number])=>({id:chat.id,title:chat.title,projectId:chat.projectId,href:chatLink(chat)});
    if(visible.length!==1 || choices.length===51){
      if(!visible.length) throw failure('Chat is unavailable or restricted');
      return {needsSelection:true,choices:visible.slice(0,50).map(locator),partial:choices.length===51};
    }
    const chat=visible[0]!;
    const chatAgents=store.listAgents(chat.projectId).filter(agent=>agent.conversationId===chat.id);
    const authorized=chatAgents.filter(agent=>activeChatResourceOwner(store,'agent',agent.id)&&
      !denied(policies.resolveForAgent(agent.id).restrictedCapabilityIds,CAPABILITY_IDS.workspaceRead));
    const projected=authorized.slice(0,100);
    const health=context.agentHealth({type:'conversation',id:chat.id},projected);
    const ids=new Set(projected.map(agent=>agent.id));
    const counts:Record<string,number>={};
    for(const item of health.agents) counts[item.status]=(counts[item.status]??0)+1;
    const decisions=context.workspace.listDecisions({projectId:chat.projectId,conversationId:chat.id,status:'pending'})
      .filter(decision=>ids.has(decision.agentId));
    return {chat:locator(chat),asOf:health.generatedAt,counts,
      partial:chatAgents.length!==projected.length||decisions.length>50,
      agents:health.agents.map(item=>({
        id:item.agentId,title:projected.find(agent=>agent.id===item.agentId)?.title,href:chatLink(chat,item.agentId),
        status:item.status,reason:item.reason,runId:item.schedulerRunId,latestOutcome:item.assignedWorkOutcome,
        blocker:item.admissionBlocker,
      })),
      decisions:decisions.slice(0,50).map(decision=>({
        id:decision.id,agentId:decision.agentId,mode:decision.mode,question:decision.question,
        options:decision.options,updatedAt:decision.updatedAt,
        href:assistantWorkLink(chat,decision.agentId,'decision:'+decision.id),
      }))};
   }
   if(operation==='check'){
    exactObjectFields(body,['operation','steeringInjectionId'],'Assistant check');
    if(context.outputApps.status().app?.agentId!==author.id)throw failure('Only the current Ponderosa speaker can publish an Assistant check');
    const delivery=store.sqlite.transaction(()=>{
      fence();
      const scan=scanAssistantReport(store,author.id,context.outputApps.get(author.id).everyMs??600000,policies);
      if(!scan)return {published:false as const,deferred:true};
      const {fresh,advance,hasMore}=scan;
      advance();
      if(!fresh.length)return {published:false as const,changes:0,hasMore};
      const text = fresh.map(row => {
        const chat = store.getConversation(row.chatId);
        const label = `${chat?.title ?? 'Chat'} / ${store.getAgent(row.agentId)?.title ?? 'Agent'}`;
        const line = `${row.state === 'completed' ? 'Completed' : 'Issue'} — ${label}: ${String(row.text ?? 'Work requires attention').slice(0,300)}`
          .replace(/\s+/gu,' ').replace(/[\\`*_[\]{}<>!#|]/gu,"\\$&");
        const href = row.kind === 'request' && chat && assistantWorkLink(chat,row.agentId,`request:${row.sourceId}`);
        return href ? `${line} · [Request result](${href})` : line;
      }).join('\n\n');
      const event:CommunicationEvent={eventId:`assistant-report:${randomUUID()}`,schemaVersion:2,projectId:author.projectId,conversationId:author.conversationId!,sender:{kind:'agent',agentId:author.id,executionId:cap.runId},intent:'user_dm',audience:{kind:'user_agent',userId:'local-operator',agentId:author.id},createdAt:new Date().toISOString(),text};
      coordinationV3.recordRuntimeCommunication({id:event.eventId,projectId:event.projectId,sender:event.sender,intent:event.intent,audience:event.audience,payload:{communication:event,assistantSources:fresh.map(r=>({key:r.sourceKey,projectId:r.projectId,chatId:r.chatId,agentId:r.agentId}))},scopeKey:`conversation:${author.conversationId}`,runAuthorization:authorization});
      for(const row of fresh)recordAssistantResult(store,author.id,row.sourceKey,event.eventId,event.createdAt);
      return {published:true as const,hasMore,communicationId:event.eventId,sources:fresh.map(r=>r.sourceKey)};
    }).immediate();
    if(delivery.published)await context.reconcile({projectId:author.projectId,communicationEventId:delivery.communicationId});
    return delivery;
   }
   const assignment=operation==='start_work'&&body.taskAssignment!==undefined ? (() => {
    const selection=validatedObject(body.taskAssignment,'Task assignment');
    exactObjectFields(selection,['taskId','revision','role'],'Task assignment');
    const {role,revision}=selection;
    if((role!=='builder'&&role!=='reviewer'&&role!=='support')||typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<0)
     throw failure('Choose an exact Task revision and assignment role',400);
    if(!author.conversationId||cap.conversationId!==author.conversationId||
       !cap.availableToolNames.includes(PONDEROSA_ASSISTANT_TASK_TOOL.name)||sourceAllows().includes(CAPABILITY_IDS.workspaceRead))
     throw failure('Task assignment requires current Assistant Task access');
    return {taskId:required(selection,'taskId'),revision,role:role as AssistantTaskAssignment['role'],
     owner:{agentId:author.id,projectId:author.projectId,conversationId:author.conversationId}};
   })() : undefined;
   const idempotencyKey=required(body,'idempotencyKey',128),payloadHash=hash({...body,steeringInjectionId:undefined});
   const id=`workspace:${hash([author.id,operation,idempotencyKey])}`;
   const replay=store.sqlite.prepare('SELECT payload_hash hash,result_json result FROM workspace_agent_actions WHERE id=?').get(id) as {hash:string;result:string}|undefined;
   // URLs are readback from current exact ownership, not part of the receipt identity.
   const withLinks = <T extends { chat?: ConversationDto; chatId?: string; agentId?: string; requestId?: string }>(result: T) => {
    const chat = result.chat ?? (result.chatId ? store.getConversation(result.chatId) : undefined);
    if (!chat) return result;
    if (result.chat) return {...result,chat:{...result.chat,href:chatLink(chat)}};
    return {...result,chatHref:chatLink(chat),...(result.agentId ? {
     agentHref:chatLink(chat,result.agentId),
     ...(result.requestId ? {requestHref:assistantWorkLink(chat,result.agentId,'request:'+result.requestId)} : {}),
    } : {})};
   };
   const checkTaskReceipt=(instructionRevision:number|undefined)=>{
    if(!assignment)return;
    if(fence().includes(CAPABILITY_IDS.workspaceRead))throw failure('Task assignment access changed');
    context.tasks.requireWorkspaceAssignmentReplay(assignment.owner,assignment.taskId,id,assignment.role,instructionRevision);
   };
   if(replay){
    if(assignment)fence();
    if(replay.hash!==payloadHash)throw failure('Workspace action idempotency conflict',409);
    const result=JSON.parse(replay.result);
    if(!result.pending){
     if(operation==='start_work'&&body.role!==undefined){
      const assistant=context.outputApps.status().app;
      if(assistant?.agentId!==author.id||assistant.chatId!==cap.conversationId||sourceAllows().includes(CAPABILITY_IDS.workspaceManage)||!chatAllowed(result.chatId,CAPABILITY_IDS.workspaceManage))
       throw failure('Workspace management access changed');
     }
     if(operation==='create_chat'&&(policies.resolveForProduct('interactive').restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceCreateChat)||!activeChatResourceOwner(store,'chat',result.chat.id)))throw failure('Created Chat is unavailable or restricted');
     if(operation==='start_work'&&(!chatAllowed(result.chatId,CAPABILITY_IDS.workspaceStartWork)||!activeChatResourceOwner(store,'agent',result.agentId)||policies.resolveForAgent(result.agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceStartWork)))throw failure('Destination work is unavailable or restricted');
     if(assignment){
      checkTaskReceipt(result.taskAssignment?.instructionRevision);
      // The first response can be lost before the committed relay is projected.
      await context.reconcile({projectId:result.projectId,communicationEventId:id});
      context.notify();
      checkTaskReceipt(result.taskAssignment?.instructionRevision);
     }
     return {...withLinks(result),replayed:true};
    }
   }
   const receipt=(result:object)=>{const committed=store.sqlite.prepare('SELECT payload_hash hash,result_json result FROM workspace_agent_actions WHERE id=?').get(id) as {hash:string;result:string}|undefined;if(committed){if(committed.hash!==payloadHash)throw failure('Workspace action idempotency conflict',409);return {...JSON.parse(committed.result),replayed:true};}const value={...result,actionId:id,sourceAgentId:author.id,sourceRunId:cap.runId};store.sqlite.prepare('INSERT INTO workspace_agent_actions VALUES(?,?,?,?,?,?,?,?)').run(id,author.id,cap.runId,operation,idempotencyKey,payloadHash,JSON.stringify(value),new Date().toISOString());return value;};
   if(operation==='create_chat'){
    exactObjectFields(body,['operation','label','engine','idempotencyKey','steeringInjectionId'],'Chat creation');
    if(policies.resolveForProduct('interactive').restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceCreateChat))throw failure('Human destination settings restrict Chat creation');
    const engine=required(body,'engine'),label=required(body,'label',240);if(!context.providerEnabled(engine))throw failure('Selected provider is unavailable',409);
    fence();if(!replay)receipt({pending:true});
    const chat=await context.createChat({label,defaultEngine:engine},`workspace-${hash([author.id,idempotencyKey]).slice(0,48)}`);
    const accepted=JSON.parse((store.sqlite.prepare('SELECT result_json result FROM workspace_agent_actions WHERE id=?').get(id) as {result:string}).result);
    if(!accepted.pending)return {...withLinks(accepted),replayed:true};
    const result={chat,actionId:id,sourceAgentId:accepted.sourceAgentId,sourceRunId:accepted.sourceRunId};
    store.sqlite.prepare('UPDATE workspace_agent_actions SET result_json=? WHERE id=?').run(JSON.stringify(result),id);return withLinks(result);
   }
   exactObjectFields(body,['operation','chatId','agentId','title','engine','role','text','idempotencyKey','steeringInjectionId','taskAssignment'],'work request');
   const chatId=required(body,'chatId'),chat=store.getConversation(chatId);if(!chat||!chatAllowed(chatId,CAPABILITY_IDS.workspaceStartWork))throw failure('Human destination settings restrict work in this Chat');
   const text=required(body,'text',16000),existing=body.agentId===undefined?undefined:store.getAgent(required(body,'agentId'));
   if(body.agentId!==undefined&&(!existing||existing.conversationId!==chatId||!activeChatResourceOwner(store,'agent',existing.id)||policies.resolveForAgent(existing.id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceStartWork)))throw failure('Destination Agent is unavailable or restricted');
   const engine=existing?.activeEngine??required(body,'engine'),title=existing?.title??required(body,'title',240);
   if(!existing&&(sourceAllows().includes(CAPABILITY_IDS.managedAgentCreate)||!chatAllowed(chatId,CAPABILITY_IDS.managedAgentCreate)))throw failure('Human settings restrict Agent creation');
   let role:string|undefined;
   if(body.role!==undefined){
    if(existing)throw failure('Use workspace_manage to change the standing role of an existing Agent',400);
    const assistant=context.outputApps.status().app;
    if(assistant?.agentId!==author.id||assistant.chatId!==cap.conversationId||sourceAllows().includes(CAPABILITY_IDS.workspaceManage)||!chatAllowed(chatId,CAPABILITY_IDS.workspaceManage))
     throw failure('Only the current Assistant with workspace management access can set a new Agent role');
    role=normalizeAgentRole(canonicalizeProviderText(required(body,'role',32000),coordinationV3.steeringInjectionIds(cap.runId)));
   }
   if(!context.providerEnabled(engine))throw failure('Selected provider is unavailable',409);
   let reservation = assignment&&replay ? JSON.parse(replay.result) : undefined;
   const prepare=(agent?:AgentDto)=>{
    if(!assignment)return;
    if(!chatAllowed(chatId,CAPABILITY_IDS.workspaceRead))throw failure('Destination assignment is unavailable or restricted');
    if(assignment.role==='builder'&&store.sqlite.prepare(`SELECT 1 FROM workspace_agent_actions
      WHERE source_agent_id=? AND operation='start_work' AND id<>?
        AND json_extract(result_json,'$.pending')=1 AND json_extract(result_json,'$.taskAssignment.taskId')=?
        AND json_extract(result_json,'$.taskAssignment.role')='builder' LIMIT 1`).get(author.id,id,assignment.taskId))
     throw failure('The primary builder is being provisioned. Reuse the original workspace key.',409);
    return context.tasks.prepareWorkspaceAssignment(assignment.owner,assignment.taskId,assignment.revision,assignment.role,
     agent?{agentId:agent.id,projectId:chat.projectId,conversationId:chatId}:undefined,reservation?.taskInstructionIdentity);
   };
   const assignmentReceipt=(prepared:ReturnType<typeof prepare>)=>assignment&&prepared&&{
    taskId:assignment.taskId,role:assignment.role,instructionRevision:prepared.instructionRevision,
   };
   const createWorker=(onCreated?:(agentId:string)=>void)=>{
    const creation=store.beginAgentCreationOperation({projectId:chat.projectId,actorScope:`agent:${author.id}:workspace`,kind:'managed',idempotencyKey:id,payloadHash});
    return store.createAgent(chat.projectId,{title,engine,conversationId:chatId,...(role?{role}:{})},
     {agentId:author.id,executionId:cap.runId,idempotencyKey,prompt:text},undefined,undefined,agentId=>{
      store.addAgentCreationOperationMember(creation.operation.id,agentId,0);
      store.updateAgentCreationOperation(creation.operation.id,{status:'completed',result:{agentId}});
      onCreated?.(agentId);
     });
   };
   // Agent creation publishes files after its catalog commit. The pending receipt owns the idle Agent until dispatch.
   if(assignment&&!existing&&!reservation){
    const prepared=prepare()!;
    fence();
    createWorker(agentId=>{reservation=receipt({pending:true,agentId,chatId,projectId:chat.projectId,
     taskAssignment:assignmentReceipt(prepared),taskInstructionIdentity:prepared.instructionIdentity});});
   }
   const result=store.sqlite.transaction(()=>{
    fence();
    const reserved=reservation&&store.getAgent(reservation.agentId);
    if(reservation&&(!reservation.pending||reservation.actionId!==id||reservation.sourceAgentId!==author.id||
       reservation.chatId!==chatId||reservation.projectId!==chat.projectId||
       !reserved||reserved.conversationId!==chatId||reserved.projectId!==chat.projectId||reserved.activeEngine!==engine||
       reserved.spawnedByAgentId!==author.id||reserved.spawnedByExecutionId!==reservation.sourceRunId||
       !activeChatResourceOwner(store,'agent',reserved.id)))
     throw failure('The reserved workspace worker is unavailable. Inspect the original workspace receipt.',409);
    const prepared=prepare(existing??reserved);
    const taskAssignment=assignmentReceipt(prepared);
    if(reservation&&stableJson(reservation.taskAssignment)!==stableJson(taskAssignment))
     throw failure('The reserved Task assignment changed.',409);
    const agent=existing??reserved??createWorker();
    const workspaceOrigin={agentId:author.id,runId:reservation?.sourceRunId??cap.runId,actionId:id};
    // A host relay is system-authored in the destination, with immutable source provenance.
    const event:CommunicationEvent={eventId:id,schemaVersion:2,projectId:chat.projectId,conversationId:chatId,sender:{kind:'system',component:'workspace-relay'},intent:'collaboration',audience:{kind:'agents',agentIds:[agent.id]},text,createdAt:new Date().toISOString()};
    coordinationV3.recordRuntimeCommunication({id,projectId:chat.projectId,sender:event.sender,intent:event.intent,audience:event.audience,payload:{communication:event,workspaceOrigin},scopeKey:`conversation:${chatId}`});
    const work=coordinationV3.coordinate({projectId:chat.projectId,conversationId:chatId,actorScope:`workspace:${id}`,idempotencyKey:id,requests:[{requestId:id,recipientAgentId:agent.id,communicationEventId:id,lifetime:{kind:'indefinite'},payload:{text,workspaceOrigin}}]});
    const opened={agentId:agent.id,chatId,projectId:chat.projectId,communicationId:id,requestId:work.requestIds[0],
     ...(taskAssignment?{taskAssignment}:{})};
    const committed=reservation ? {...opened,actionId:id,sourceAgentId:author.id,sourceRunId:workspaceOrigin.runId} : receipt(opened);
    if(reservation)store.sqlite.prepare('UPDATE workspace_agent_actions SET result_json=? WHERE id=?').run(JSON.stringify(committed),id);
    if(assignment&&prepared)context.tasks.bindAssignment(assignment.owner,assignment.taskId,prepared.revision,id,assignment.role,!existing);
    return committed;
   }).immediate();
   await context.reconcile({projectId:chat.projectId,communicationEventId:id});
   context.notify();
   if(assignment)checkTaskReceipt(result.taskAssignment?.instructionRevision);
   return withLinks(result);
  }catch(error){return reply.code((error as {statusCode?:number}).statusCode??409).send({error:(error as Error).message,...(error instanceof Error&&'chatId' in error&&typeof error.chatId==='string'?{chatId:error.chatId,code:'memory_provision_pending'}:{})});}
 });
}
