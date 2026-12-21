import {isAppApproval,unavailableAppApproval,visibleAppApproval} from "./app-approval.js";
import {browserOwnerFromId} from "@ponderosa/core";
import {browserRouteUsesOwnerHandle} from "./browser-owner-route.js";
import type {
  DecisionDto,
  WorkspaceNotificationDto,
  WorkspacePreferencesDto,
  UpdateWorkspacePreferencesRequest,
} from '@ponderosa/core';
import { managedArtifactProductSql, REQUEST_SOURCE_LINEAGE_CTE, projectProductSql,type ProductScope, type AgentStore, type WorkspaceStore } from '@ponderosa/agents';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IncomingMessage } from 'node:http';
import {activeChatResourceOwner} from './branch-resource-owner.js';
export {activeChatResourceOwner} from './branch-resource-owner.js';
export {activeChatProductSql,chatProductSql,projectProductSql,type ProductScope} from '@ponderosa/agents';
type ProductRequest = IncomingMessage & { ponderosaProduct?: ProductScope };
/** Namespace selection is transport, never ownership authority. */
export function rewriteProductUrl(request: IncomingMessage): string {
  const url=request.url??'/';
  if(url.startsWith('/api/branches/engine/')){
    (request as ProductRequest).ponderosaProduct='branches';
    return '/api/'+url.slice('/api/branches/engine/'.length);
  }
  (request as ProductRequest).ponderosaProduct='dev';return url;
}
export function requestProduct(request:FastifyRequest):ProductScope {return (request.raw as ProductRequest).ponderosaProduct??'dev';}
export function projectInProduct(store:Pick<AgentStore,'sqlite'>,id:string,product:ProductScope):boolean {
  return Boolean(store.sqlite.prepare(`SELECT 1 FROM projects WHERE id=? AND ${projectProductSql('projects.id',product)}`).get(id));
}
/** One canonical Automation ownership predicate for collection and direct routes. */
export function triggerProductSql(triggerAlias:string,product:ProductScope):string {
  return product==='branches'?`${triggerAlias}.branch_id IS NOT NULL AND EXISTS(SELECT 1 FROM branches destination WHERE destination.id=${triggerAlias}.branch_id AND destination.deleting=0 AND destination.trigger_id=${triggerAlias}.id)`:'0';
}
export function occurrenceProductSql(occurrenceAlias:string,product:ProductScope):string {
  return `json_extract(${occurrenceAlias}.trigger_snapshot_json,'$.productScope')='${product}'`;
}
export function artifactInProduct(store:AgentStore,projectId:string,artifactId:string,product:ProductScope):boolean {
  return store.operatorCanReadProjectArtifact(projectId,artifactId)&&Boolean(store.sqlite.prepare(`SELECT 1 FROM managed_artifact_projection artifact WHERE artifact.project_id=? AND artifact.artifact_id=? AND ${managedArtifactProductSql('artifact',product)}`).get(projectId,artifactId));
}
export function resourceInProduct(store:Pick<AgentStore,'sqlite'>,kind:string,id:string,product:ProductScope):boolean {
  if(kind==='branch')return product==='branches'&&Boolean(store.sqlite.prepare('SELECT 1 FROM branches WHERE id=? AND deleting=0').get(id));
  if(kind==='project')return projectInProduct(store,id,product);
  if(kind==='agent'){
   const owner=activeChatResourceOwner(store,'agent',id);return Boolean(owner)&&(owner!.branchId?product==='branches':product==='dev');
  }
  if(kind==='conversation'||kind==='chat'){
   const owner=activeChatResourceOwner(store,kind,id);return Boolean(owner)&&(owner!.branchId?product==='branches':product==='dev');
  }
  if(kind==='trigger')return Boolean(store.sqlite.prepare(`SELECT 1 FROM trigger_definitions scoped_trigger WHERE scoped_trigger.id=? AND ${triggerProductSql('scoped_trigger',product)}`).get(id));
  return false;
}
/** Decisions inherit their product from their canonical Chat and Agent, never
 * from a Project row that may legitimately contain both products. */
export function decisionInProduct(
  store:Pick<AgentStore,'sqlite'>,
  decision:Pick<DecisionDto,'conversationId'|'agentId'>,
  product:ProductScope,
):boolean {
  if(!decision.conversationId)return resourceInProduct(store,'agent',decision.agentId,product);
  if(!resourceInProduct(store,'conversation',decision.conversationId,product))return false;
  const active=store.sqlite.prepare('SELECT conversation_id FROM agents WHERE id=? AND deleted_at IS NULL').get(decision.agentId) as {conversation_id:string}|undefined;
  if(active)return active.conversation_id===decision.conversationId&&resourceInProduct(store,'agent',decision.agentId,product);
  const historical=store.sqlite.prepare('SELECT conversation_id FROM agent_deletion_tombstones WHERE agent_id=?').get(decision.agentId) as {conversation_id:string|null}|undefined;
  return historical?.conversation_id===decision.conversationId;
}
/** One canonical notification ownership predicate for reads and every mutation.
 * A mixed Project is insufficient authority: a notification must carry a
 * canonical Chat/Agent reference, an explicit Branch, or belong to a Project
 * with only one product. */
export function notificationInProduct(
  store:Pick<AgentStore,'sqlite'>,
  notification:WorkspaceNotificationDto,
  product:ProductScope,
  belongs:(kind:string,id:string,scope:ProductScope)=>boolean=(kind,id,scope)=>resourceInProduct(store,kind,id,scope),
):boolean {
  const chatIds=[...new Set([
    ...(notification.conversationId?[notification.conversationId]:[]),
    ...(notification.conversationIds??[]),
  ])];
  const agentIds=[...new Set([
    ...(notification.agentId?[notification.agentId]:[]),
    ...(notification.agentIds??[]),
    ...(notification.sourceAgentId?[notification.sourceAgentId]:[]),
  ])];
  const hasCanonicalOwner=chatIds.length>0||agentIds.length>0;
  if(chatIds.some(id=>!belongs('conversation',id,product)))return false;
  if(agentIds.some(id=>!belongs('agent',id,product)))return false;
  if(hasCanonicalOwner){
    if(notification.branchId&&product!=='branches')return false;
    return true;
  }
  if(notification.branchId)return product==='branches';
  if(!notification.projectId)return product==='dev';
  const dev=belongs('project',notification.projectId,'dev');
  const branches=belongs('project',notification.projectId,'branches');
  return dev!==branches&&(product==='dev'?dev:branches);
}
/** A single synchronous projection can reuse exact owner observations without
 * retaining a cache across later lifecycle or installation changes. */
export function notificationProductPredicate(store:Pick<AgentStore,'sqlite'>,product:ProductScope):(notification:WorkspaceNotificationDto)=>boolean {
  const owners=new Map<string,boolean>();
  return notification=>notificationInProduct(store,notification,product,(kind,id,scope)=>{
    const key=`${scope}:${kind}:${id}`;
    if(!owners.has(key))owners.set(key,resourceInProduct(store,kind,id,scope));
    return owners.get(key)!;
  });
}
const preferenceResourceKinds:Record<string,string>={branchOrder:'branch',projectOrder:'project',starredProjectIds:'project',chatOrder:'conversation',agentOrder:'agent',homeOrder:'key',starredResourceIds:'key'};
function preferenceMember(store:Pick<AgentStore,'sqlite'>,kind:string,id:string,product:ProductScope):boolean {
 if(kind!=='key')return resourceInProduct(store,kind,id,product);
 const split=id.indexOf(':');return split>0&&resourceInProduct(store,id.slice(0,split),id.slice(split+1),product);
}
/** Project role references against current ownership, including an active
 * resource whose installation is not yet committed. Workspace events carry
 * historical preference snapshots, so perform this check at delivery time. */
function visibleOutputAgent(store:Pick<AgentStore,'sqlite'>,id:string):boolean {
 // Assistant and Output roles are global, and are shown from Core as well as
 // Branches. Their owning Chat remains a Branches resource in either view.
 if(!resourceInProduct(store,'agent',id,'branches'))return false;
 return Boolean(store.sqlite.prepare(`SELECT 1 FROM agents a JOIN conversations c ON c.id=a.conversation_id AND c.project_id=a.project_id
  JOIN branches b ON b.id=c.branch_id AND b.deleting=0
  WHERE a.id=? AND a.deleted_at IS NULL AND c.branch_execution_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id IN (a.id,c.id)
   AND (r.state!='active' OR (r.staging_plan_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM branch_installation_plans p WHERE p.id=r.staging_plan_id AND p.state='completed'))))`).get(id));
}
export function productPreferences(store:Pick<AgentStore,'sqlite'>,preferences:WorkspacePreferencesDto,product:ProductScope):WorkspacePreferencesDto {
 const result={...preferences} as WorkspacePreferencesDto & Record<string,unknown>;
 if(preferences.outputApps){
  const roles=preferences.outputApps,visible=new Map<string,boolean>();
  const permits=(id:string)=>{if(!visible.has(id))visible.set(id,visibleOutputAgent(store,id));return visible.get(id)!;};
  // Import reviews and setup are internal journal state. Reviews are returned
  // by their dedicated preview endpoints, not by workspace preferences.
  const {importReviews:_reviews,setup:_setup,agentEpochs,...publicRoles}=roles;
  const agentIds=roles.agentIds.filter(permits);
  result.outputApps={...publicRoles,agentIds,speakerAgentId:roles.speakerAgentId&&agentIds.includes(roles.speakerAgentId)?roles.speakerAgentId:null,
   ...(agentEpochs?{agentEpochs:Object.fromEntries(Object.entries(agentEpochs).filter(([id])=>permits(id)))}:{})};
 }
 for(const [key,kind]of Object.entries(preferenceResourceKinds))if(Array.isArray(result[key]))result[key]=(result[key] as string[]).filter(id=>preferenceMember(store,kind,id,product));
 result.notificationScopes=Object.fromEntries(Object.entries(preferences.notificationScopes??{}).filter(([key])=>preferenceMember(store,'key',key,product)));
 result.projectFolders=preferences.projectFolders?.filter(folder=>folder.projectIds.length?folder.projectIds.some(id=>resourceInProduct(store,'project',id,product)):product==='dev').map(folder=>({...folder,projectIds:folder.projectIds.filter(id=>resourceInProduct(store,'project',id,product))}));
 result.chatFolders=preferences.chatFolders?.filter(folder=>folder.conversationIds.length?folder.conversationIds.some(id=>resourceInProduct(store,'conversation',id,product)):product==='dev').map(folder=>({...folder,conversationIds:folder.conversationIds.filter(id=>resourceInProduct(store,'conversation',id,product))}));
 if(product==='branches')result.branchFolders=preferences.branchFolders?.map(folder=>({...folder,branchIds:folder.branchIds.filter(id=>resourceInProduct(store,'branch',id,product))}));
 else {delete result.branchFolders;delete result.branchOrder;delete result.branchSort;}
 return result;
}
export function mergeProductPreferencePatch(store:Pick<AgentStore,'sqlite'>,current:WorkspacePreferencesDto,patch:UpdateWorkspacePreferencesRequest,product:ProductScope):UpdateWorkspacePreferencesRequest {
 const result={...patch} as UpdateWorkspacePreferencesRequest & Record<string,unknown>;
 if(product!=='branches'){delete result.branchFolders;delete result.branchFoldersRevision;delete result.branchOrder;delete result.branchSort;}
 for(const [key,kind]of Object.entries(preferenceResourceKinds))if(Array.isArray(result[key])){
  const own=(result[key] as string[]).filter(id=>preferenceMember(store,kind,id,product));
  const foreign=((current as unknown as Record<string,unknown>)[key] as string[]|undefined)?.filter(id=>!preferenceMember(store,kind,id,product))??[];
  result[key]=[...own,...foreign];
 }
 for(const key of ['projectFolders','chatFolders'] as const)if(result[key]){
  const member=key==='projectFolders'?'projectIds':'conversationIds',kind=key==='projectFolders'?'project':'conversation';
  const incoming=result[key] as unknown as Array<Record<string,unknown>>,previous=(current[key]??[]) as unknown as Array<Record<string,unknown>>;
  const merged=incoming.flatMap(folder=>{
   const old=previous.find(f=>f.id===folder.id),oldMembers=(old?.[member]??[]) as string[],own=(folder[member] as string[]).filter(id=>resourceInProduct(store,kind,id,product));
   if(old&&((oldMembers.length&&!oldMembers.some(id=>resourceInProduct(store,kind,id,product)))||(!oldMembers.length&&product!=='dev')))return [old];
   if(!old&&!own.length&&product!=='dev')return [];
   const foreign=oldMembers.filter(id=>!resourceInProduct(store,kind,id,product));
   return [{...(foreign.length?old:folder),[member]:[...own,...foreign]}];
  });
  for(const folder of previous)if(!incoming.some(f=>f.id===folder.id)){const foreign=(folder[member] as string[]).filter(id=>!resourceInProduct(store,kind,id,product));if(foreign.length||(!(folder[member] as string[]).length&&product!=='dev'))merged.push({...folder,[member]:foreign});}
  result[key]=merged as never;
 }
 return result;
}
// Draft surface IDs are storage keys, not globally valid conversation aliases.
// Keep this list aligned with the registered DraftService routes and methods.
const agentDraftMethods: Readonly<Record<string, readonly string[]>> = {
  '/api/conversations/:id/draft': ['GET', 'HEAD', 'PUT'],
  '/api/conversations/:id/draft-conflicts': ['GET', 'HEAD'],
  '/api/conversations/:id/draft-conflicts/:conflictId/restore': ['POST'],
  '/api/conversations/:id/draft-conflicts/:conflictId': ['DELETE'],
  '/api/conversations/:id/draft-attachments': ['POST'],
  '/api/conversations/:id/draft-attachments/:attachmentId': ['GET', 'HEAD', 'DELETE'],
};
function agentDraftOwner(store:AgentStore,request:FastifyRequest):{surfaceId:string;agentId:string;conversationId:string}|undefined {
  if(!agentDraftMethods[request.routeOptions.url??'']?.includes(request.method))return undefined;
  const surfaceId=(request.params as {id?:string}).id;
  const match=typeof surfaceId==='string'?/^agent:([^:\s/\\%]+)$/u.exec(surfaceId):null;
  if(!match||surfaceId!.length>200)return undefined;
  const agentId=match[1]!;
  const row=store.sqlite.prepare(`SELECT a.conversation_id FROM agents a
    JOIN conversations c ON c.id=a.conversation_id AND c.project_id=a.project_id
    JOIN projects p ON p.id=c.project_id
    WHERE a.id=? AND a.deleted_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM agent_deletion_pending WHERE agent_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM project_deletion_pending WHERE project_id=p.id)
      AND NOT EXISTS(SELECT 1 FROM conversation_deletion_receipts WHERE conversation_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM branch_installation_resources inactive
        WHERE inactive.local_id IN (a.id,c.id) AND (inactive.state!='active' OR
          (inactive.staging_plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM branch_installation_plans plan WHERE plan.id=inactive.staging_plan_id AND plan.state='completed'))))`).get(agentId) as {conversation_id:string}|undefined;
  if(!row||store.agentCreationPending(agentId))return undefined;
  return {surfaceId:surfaceId!,agentId,conversationId:row.conversation_id};
}
/** Supplied only after server authentication and exact live scheduler ownership. */
export interface RuntimeProductOwner { conversationId: string; agentId: string; runId: string; fencingToken: number }
export function retainedRuntimeResources(store:Pick<AgentStore,'sqlite'>,owner:string|RuntimeProductOwner|undefined):Set<string> {
  if(!owner||typeof owner==='string')return new Set();
  const retained=store.sqlite.prepare(`${REQUEST_SOURCE_LINEAGE_CTE} SELECT chat.project_id FROM scheduler_runs run
    JOIN scheduler_run_activations attached ON attached.run_id=run.id
    JOIN agent_activations activation ON activation.id=attached.activation_id AND activation.agent_id=run.agent_id
    JOIN request_source_lineage source ON source.activation_id=activation.id
    JOIN coordination_requests request ON request.id=source.request_id AND request.recipient_agent_id=run.agent_id
    JOIN branch_attempts attempt ON attempt.request_id=request.id
    JOIN branch_step_executions step ON step.id=attempt.step_execution_id
    JOIN branch_executions execution ON execution.id=step.execution_id
    JOIN branch_resource_references ref ON ref.execution_id=execution.id AND ref.chat_id=?
    JOIN agents agent ON agent.id=run.agent_id AND agent.conversation_id=ref.chat_id AND agent.deleted_at IS NULL
    JOIN conversations chat ON chat.id=ref.chat_id AND chat.branch_id=execution.branch_id
    WHERE run.id=? AND run.agent_id=? AND run.fencing_token=? AND run.status IN ('leased','running')
      AND run.side_effects_fenced_at IS NULL AND run.lease_expires_at>?
      AND request.state IN ('open','in_progress','waiting_dependency','awaiting_answer')
      AND execution.state IN ('running','waiting') AND execution.cancel_requested=0 AND attempt.cancel_requested=0
      AND NOT EXISTS(SELECT 1 FROM branch_installation_resources inactive
        WHERE inactive.local_id IN (agent.id,chat.id) AND (inactive.state NOT IN ('active','retiring') OR
          (inactive.staging_plan_id IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM branch_installation_plans plan WHERE plan.id=inactive.staging_plan_id AND plan.state='completed'))))
      AND EXISTS(SELECT 1 FROM branch_installation_resources retired
        WHERE retired.local_id IN (agent.id,chat.id) AND retired.state='retiring')
    LIMIT 1`).get(owner.conversationId,owner.runId,owner.agentId,owner.fencingToken,new Date().toISOString()) as {project_id:string}|undefined;
  return new Set(retained?[owner.conversationId,owner.agentId,retained.project_id]:[]);
}
function browserHandleInProduct(store:AgentStore,request:FastifyRequest,id:string,product:ProductScope):boolean {
 if(!browserRouteUsesOwnerHandle(request.routeOptions.url)||id!==(request.params as {projectId?:string}).projectId)return false;
 const owner=browserOwnerFromId(id);
 return Boolean(owner&&(owner.kind==='saved'||resourceInProduct(store,'chat',owner.conversationId,product)));
}
/** These two wire types use agentId as an asset storage owner. Only the
 * already-authorized canonical route Chat can be that owner; actual asset
 * admission/read/delete remains under AssetStore, including absent cleanup. */
function chatStorageOwnerObjects(request:FastifyRequest,value:unknown,chatId:string):Set<object> {
  const owners=new Set<object>();
  if(!value||typeof value!=="object"||Array.isArray(value))return owners;
  const body=value as Record<string,unknown>,route=request.routeOptions.url;
  if(route==="/api/conversations/:id/messages"&&request.method==="POST"&&Array.isArray(body.attachments)){
    for(const asset of body.attachments)if(asset&&typeof asset==="object"&&asset.agentId===chatId&&asset.conversationId===chatId)owners.add(asset);
  }
  if(route==="/api/conversations/:id/draft"&&["GET","PUT"].includes(request.method)){
    for(const pending of [...(body.pendingSubmission?[body.pendingSubmission]:[]),...(Array.isArray(body.pendingSubmissions)?body.pendingSubmissions:[])]){
      if(!pending||typeof pending!=="object")continue;
      const captured=pending as {request?:{conversationId?:string;broadcastAttachmentOwnerAgentId?:string};uploads?:Array<{scope?:string;recipients?:Array<{agentId?:string}>}>};
      if(captured.request?.conversationId!==chatId||captured.request.broadcastAttachmentOwnerAgentId!==chatId)continue;
      for(const upload of Array.isArray(captured.uploads)?captured.uploads:[]){
        if(upload?.scope!=="broadcast")continue;
        for(const recipient of Array.isArray(upload.recipients)?upload.recipients:[])if(recipient&&recipient.agentId===chatId)owners.add(recipient);
      }
    }
  }
  return owners;
}
export function registerProductScope(app:FastifyInstance,store:AgentStore,workspace:WorkspaceStore,
  runtimeOwner:(request:FastifyRequest)=>string|RuntimeProductOwner|undefined):void {
  const ordinaryBelongs=(id:string,kind:string,product:ProductScope):boolean=>{
    if(['project','agent','conversation','chat','trigger'].includes(kind))return resourceInProduct(store,kind,id,product);
    if(kind==='notification'){const notification=workspace.getNotification(id);return Boolean(notification&&notificationInProduct(store,notification,product));}
    if(kind==='decision'){const decision=workspace.getDecision(id);return Boolean(decision&&decisionInProduct(store,decision,product));}
    return true;
  };
  app.addHook('preHandler',async(request,reply)=>{
    if(!request.url.startsWith('/api/'))return;
    if(request.routeOptions.url==='/api/trigger-webhooks/:id')return;
    // Workspace tools validate source Run and destination human policy across products.
    if(request.routeOptions.url==='/api/agent-workspace')return;
    // Exact import recovery validates Chat, Project, product and deletion receipts.
    // The live-resource gate would hide deleted destinations before those checks.
    if(request.method==='GET'&&request.routeOptions.url==='/api/projects/:id/agent-import-operations/by-request/:requestId')return;
    const owner=runtimeOwner(request);
    const runtimeChat=typeof owner==='string'?owner:owner?.conversationId;
    const retained=retainedRuntimeResources(store,owner);
    const receiptId=(request.params as {id?:string}).id;
    const chatDeletionReceiptRoute=(request.method==='DELETE'&&request.routeOptions.url==='/api/conversations/:id')
      || (request.method==='GET'&&request.routeOptions.url==='/api/conversations/:id/deletion');
    const chatRemoval=chatDeletionReceiptRoute&&receiptId?store.getConversationDeletionReceipt(receiptId):undefined;
    const projectRemoval=request.method==='DELETE'&&request.routeOptions.url==='/api/projects/:id'&&receiptId?store.getProjectDeletionReceipt(receiptId):undefined;
    // Quarantine hides ordinary Project resources, but the exact Core deletion
    // retry must still reach its drain and memory-uncertainty checks.
    const pendingCoreProjectRemoval=request.method==='DELETE'&&request.routeOptions.url==='/api/projects/:id'&&receiptId&&Boolean(store.sqlite.prepare(`
      SELECT 1 FROM project_deletion_pending pending JOIN projects p ON p.id=pending.project_id
      WHERE pending.project_id=?
      AND NOT EXISTS(SELECT 1 FROM conversations c WHERE c.project_id=p.id AND c.branch_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM conversation_deletion_receipts r WHERE r.project_id=p.id AND r.branch_id IS NOT NULL)
    `).get(receiptId));
    const belongs=(id:string,kind:string,product:ProductScope):boolean=>
      (chatRemoval&&id===chatRemoval.conversationId&&['conversation','chat'].includes(kind)?(chatRemoval.branchId?'branches':'dev')===product:false)||
      (projectRemoval&&id===projectRemoval.projectId&&kind==='project'?projectRemoval.productScope===product:false)||
      (pendingCoreProjectRemoval&&id===receiptId&&kind==='project'&&product==='dev')||
      (product==='branches'&&['agent','conversation','chat','project'].includes(kind)&&retained.has(id))||(kind==='project'&&browserHandleInProduct(store,request,id,product))||ordinaryBelongs(id,kind,product);
    if(runtimeChat){(request.raw as ProductRequest).ponderosaProduct=store.getConversation(runtimeChat)?.branchId?'branches':'dev';}
    const product=requestProduct(request);
    const draftOwner=agentDraftOwner(store,request);
    const externalMutation=!['GET','HEAD','OPTIONS'].includes(request.method)&&!runtimeChat;
    const resourceMutable=(id:string):boolean=>(retained.has(id)||!store.sqlite.prepare("SELECT 1 FROM branch_installation_resources WHERE local_id=? AND state!='active'").get(id))&&(!externalMutation||!store.sqlite.prepare("SELECT 1 FROM conversations c JOIN branch_installation_plans p ON p.branch_id=c.branch_id WHERE p.state IN ('applying','canceling') AND (c.id=? OR c.project_id=? OR EXISTS(SELECT 1 FROM agents a WHERE a.conversation_id=c.id AND a.id=?))").get(id,id,id));
    // The nested :id is a deleted Agent, not the outer Project. Its active
    // Chat ownership is gone, so require its exact tombstone and original Chat.
    const deletedCopyRoute=request.method==='DELETE'&&request.routeOptions.url==='/api/projects/:projectId/deleted-agents/:id/working-copy';
    const deletedCopyParams=request.params as {id?:string;projectId?:string};
    const deletedCopyOwner=deletedCopyRoute&&deletedCopyParams.id&&deletedCopyParams.projectId?store.sqlite.prepare(`SELECT tombstone.conversation_id FROM agent_deletion_tombstones tombstone
      JOIN agents agent ON agent.id=tombstone.agent_id AND agent.project_id=tombstone.project_id
      JOIN conversations chat ON chat.id=tombstone.conversation_id AND chat.project_id=tombstone.project_id
      WHERE tombstone.agent_id=? AND tombstone.project_id=? AND agent.deleted_at IS NOT NULL AND agent.conversation_id IS NULL
      AND chat.branch_execution_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id=agent.id AND r.agent_ref!='' AND r.state='active')`).get(deletedCopyParams.id,deletedCopyParams.projectId) as {conversation_id:string}|undefined:undefined;
    const deletedCopyAvailable=Boolean(deletedCopyParams.id&&deletedCopyParams.projectId&&deletedCopyOwner
      &&resourceMutable(deletedCopyParams.id)&&resourceMutable(deletedCopyParams.projectId)&&resourceMutable(deletedCopyOwner.conversation_id)
      &&ordinaryBelongs(deletedCopyParams.projectId,'project',product)&&ordinaryBelongs(deletedCopyOwner.conversation_id,'conversation',product));
    const browserOwner=browserRouteUsesOwnerHandle(request.routeOptions.url)?browserOwnerFromId((request.params as {projectId:string}).projectId):undefined;
    if(browserOwner?.kind==='chat'){
      if(!resourceMutable(browserOwner.conversationId)||!belongs(browserOwner.conversationId,'chat',product))return reply.code(404).send({error:'Browser Chat is unavailable in this product'});
      if(externalMutation&&store.getConversation(browserOwner.conversationId)?.executionId)return reply.code(409).send({error:'Execution-owned browser work must be controlled through its Branch execution'});
    }
    // Branch lifecycle routes validate their own installed Branch and Chat bindings.
    if(/^\/api\/branch(?:es|\-executions|\-gates)(?:\/|$)/.test(request.url))return;
    // Indirect runtime IDs carry the same owner as their canonical Agent/Chat.
    // A Run or Request URL must not bypass the ordinary resource boundary.
    const runtimeKind=request.routeOptions.url?.startsWith('/api/runs/:id/')?'run'
      :request.routeOptions.url?.startsWith('/api/requests/:id/')?'request'
      :request.routeOptions.url==='/api/message-deliveries/:injectionId/let-current-run-finish'?'injection'
      :request.routeOptions.url==='/api/communication-v3/activations/:id/settle-recipient-unavailable'||request.routeOptions.url?.startsWith('/api/projects/:projectId/message-deliveries/:activationId/')?'activation':undefined;
    if(runtimeKind){
      const params=request.params as {id?:string;activationId?:string;injectionId?:string},id=params.id??params.activationId??params.injectionId;
      const row=store.sqlite.prepare(runtimeKind==='run'
        ?'SELECT r.agent_id,r.project_id,r.scope_key,NULL conversation_id FROM provider_inputs input JOIN scheduler_runs r ON r.id=input.scheduler_run_id WHERE input.execution_id=?'
        :runtimeKind==='injection'?'SELECT r.agent_id,r.project_id,r.scope_key,NULL conversation_id FROM scheduler_prompt_injections input JOIN scheduler_runs r ON r.id=input.run_id WHERE input.id=?'
        :runtimeKind==='request'?'SELECT recipient_agent_id agent_id,project_id,conversation_id,NULL scope_key FROM coordination_requests WHERE id=?'
        :'SELECT agent_id,project_id,scope_key,NULL conversation_id FROM agent_activations WHERE id=?').get(id) as {agent_id:string;project_id:string;conversation_id:string|null;scope_key:string|null}|undefined;
      if(!row)return reply.code(404).send({error:'Runtime resource is unavailable in this product'});
      const agent=store.sqlite.prepare('SELECT conversation_id,deleted_at FROM agents WHERE id=? AND project_id=?').get(row.agent_id,row.project_id) as {conversation_id:string|null;deleted_at:string|null}|undefined;
      const tombstone=agent?.deleted_at?store.sqlite.prepare('SELECT conversation_id FROM agent_deletion_tombstones WHERE agent_id=? AND project_id=?').get(row.agent_id,row.project_id) as {conversation_id:string|null}|undefined:undefined;
      const chatId=row.conversation_id??(row.scope_key?.startsWith('conversation:')?row.scope_key.slice(13):undefined)??agent?.conversation_id??tombstone?.conversation_id;
      const chat=chatId?store.getConversation(chatId):undefined;
      const available=Boolean(chat&&chat.projectId===row.project_id&&belongs(chat.id,'conversation',product)
        &&(!agent||agent.deleted_at||resourceMutable(row.agent_id)&&belongs(row.agent_id,'agent',product)))
        ||Boolean(runtimeKind==='activation'&&!chatId&&!agent&&product==='dev'&&projectInProduct(store,row.project_id,'dev')&&!projectInProduct(store,row.project_id,'branches'));
      if(!available)return reply.code(404).send({error:'Runtime resource is unavailable in this product'});
      if(externalMutation&&chat?.executionId)return reply.code(409).send({error:'Execution-owned work must be controlled through its Branch execution'});
    }
    if(request.routeOptions.url==='/api/projects/:id/deletion-preview'&&projectInProduct(store,(request.params as {id:string}).id,'branches'))return reply.code(409).send({error:'Installed Branch resources must be removed through the Branch lifecycle'});
    if(request.routeOptions.url?.startsWith('/api/projects/:id/agent-work')){
      const id=(request.params as {id:string}).id,query=request.query as {conversationId?:string;agentId?:string};
      // This inspector compresses its response before Fastify serialization.
      // A mixed restored Project needs an exact canonical Chat/Agent scope.
      if(!query.conversationId&&!query.agentId&&projectInProduct(store,id,'dev')&&projectInProduct(store,id,'branches'))return reply.code(400).send({error:'Choose a Chat or Agent to inspect work in this mixed Project'});
    }
    if(externalMutation&&product==='branches'){
      const tempChat=(id:string)=>Boolean(store.sqlite.prepare('SELECT 1 FROM conversations WHERE id=? AND branch_execution_id IS NOT NULL').get(id));
      const tempAgent=(id:string)=>Boolean(store.sqlite.prepare('SELECT 1 FROM agents a JOIN conversations c ON c.id=a.conversation_id WHERE a.id=? AND c.branch_execution_id IS NOT NULL').get(id));
      const scoped=request.routeOptions.url??'';
      const params=request.params as Record<string,string>;
      const pathTarget=(draftOwner&&tempAgent(draftOwner.agentId))||(scoped.startsWith('/api/agents/:id')&&params.id&&tempAgent(params.id))||(scoped.startsWith('/api/conversations/:id')&&params.id&&tempChat(params.id));
      const targetIds=(value:unknown,depth=0):boolean=>{
        if(depth>12||!value||typeof value!=='object'||Buffer.isBuffer(value))return false;
        if(Array.isArray(value))return value.some(item=>targetIds(item,depth+1));
        return Object.entries(value).some(([key,item])=>{
          if(typeof item==='string'&&['conversationId','chatId'].includes(key))return tempChat(item);
          if(typeof item==='string'&&['agentId','rootAgentId','managerAgentId','sourceAgentId','recipientAgentId','targetAgentId'].includes(key))return tempAgent(item);
          if(key==='rootAgentIds'&&Array.isArray(item))return item.some(id=>typeof id==='string'&&tempAgent(id));
          return key==='package'||key==='definition'?false:targetIds(item,depth+1);
        });
      };
      const tempProject=/^\/api\/projects\/:(?:id|projectId)(?:\/|$)/.test(scoped)&&(params.id||params.projectId)&&store.sqlite.prepare('SELECT 1 FROM conversations WHERE project_id=? AND branch_execution_id IS NOT NULL').get(params.id??params.projectId);
      if(pathTarget||tempProject||targetIds(request.params)||targetIds(request.body)||targetIds(request.query))return reply.code(409).send({error:'Execution-owned temporary Chats and Agents are read-only outside workflow runtime'});
    }
    // Installed Branch resources are deleted only by the Branch lifecycle. The
    // direct internal lifecycle helpers own dependency/drain handling; generic
    // operator routes must never bypass those boundaries.
    // Draft attachment cleanup removes no Chat or Agent; its route retains owner/reference checks.
    if(externalMutation&&request.method==='DELETE'&&request.routeOptions.url!=='/api/conversations/:id/draft-attachments/:attachmentId'){
      const path=/^\/api\/(projects|conversations|chats|agents)\/([^/?]+)/.exec(request.url);
      if(path){
        const kind=path[1],id=decodeURIComponent(path[2]!);
        const branchOwned=kind==='projects'
          ? (projectRemoval&&['branches','mixed'].includes(projectRemoval.productScope))||store.sqlite.prepare('SELECT 1 FROM conversations WHERE project_id=? AND branch_id IS NOT NULL UNION ALL SELECT 1 FROM conversation_deletion_receipts WHERE project_id=? AND branch_id IS NOT NULL LIMIT 1').get(id,id)
          : kind==='agents'
            ? store.sqlite.prepare("SELECT 1 FROM branch_installation_resources WHERE local_id=? AND agent_ref!='' AND state='active'").get(id)
            : chatRemoval?.branchId||store.sqlite.prepare('SELECT 1 FROM conversations WHERE id=? AND branch_id IS NOT NULL').get(id);
        // A mixed Project may contain a Core-owned deleted copy. Only its
        // exact proven Core owner may bypass the Project-wide deletion guard.
        if(branchOwned&&!(deletedCopyRoute&&deletedCopyAvailable&&product==='dev'))return reply.code(409).send({error:'Installed Branch resources must be removed through the Branch lifecycle'});
      }
    }
    const agentDeletionRoute=externalMutation&&request.routeOptions.url?.startsWith('/api/projects/:id/agent-deletions/');
    if(agentDeletionRoute){
      const body=request.body as {rootAgentIds?:unknown;previewHash?:unknown};
      if(Array.isArray(body?.rootAgentIds)&&body.rootAgentIds.every(id=>typeof id==='string'&&id.trim())){
        let affectedIds:string[]|undefined;
        const receipt=typeof body.previewHash==='string'?store.getAgentDeletionReceiptByPreviewHash(body.previewHash):undefined;
        if(receipt){
          if(receipt.projectId!==(request.params as {id?:string}).id||receipt.productScope!==product)return reply.code(404).send({error:'Deletion receipt is unavailable in this product'});
          affectedIds=receipt.deletedAgentIds;
        }else{
          try{affectedIds=store.previewAgentDeletion(body.rootAgentIds).affectedAgents.map(agent=>agent.id);}
          catch{/* The canonical route returns its normal validation error. */}
        }
        if(affectedIds){
          if(!receipt&&affectedIds.some(id=>!resourceInProduct(store,'agent',id,product)))return reply.code(404).send({error:'Agent deletion includes a resource unavailable in this product'});
          if(affectedIds.some(id=>store.sqlite.prepare("SELECT 1 FROM branch_installation_resources WHERE local_id=? AND agent_ref!='' AND state='active'").get(id)))return reply.code(409).send({error:'Installed Branch Agents must be removed through a reviewed Branch update'});
        }
      }
    }
    const params=request.params as Record<string,string>;
    const storageChat=!draftOwner&&params.id?store.getConversation(params.id):undefined;
    const storageOwners=storageChat&&resourceMutable(storageChat.id)&&resourceMutable(storageChat.projectId)&&belongs(storageChat.id,"conversation",product)&&belongs(storageChat.projectId,"project",product)
      ?chatStorageOwnerObjects(request,request.body,storageChat.id):new Set<object>();
    const scopeKinds:Record<string,string>={projectId:'project',conversationId:'conversation',chatId:'chat',agentId:'agent',rootAgentId:'agent',managerAgentId:'agent',sourceAgentId:'agent',recipientAgentId:'agent',targetAgentId:'agent',triggerId:'trigger',notificationId:'notification',decisionId:'decision'};
    const inspect=(value:unknown,depth=0):boolean=>{
      if(depth>12)return false;
      if(Array.isArray(value))return value.every(v=>inspect(v,depth+1));
      if(!value||typeof value!=='object')return true;
      return Object.entries(value).every(([key,v])=>{
        // This read-only reconciliation endpoint filters stale/foreign IDs
        // itself and reveals nothing about entries outside the current product.
        if(request.routeOptions.url==='/api/notifications/active'&&key==='notificationIds')return true;
        // Canonical DM admission reports missing recipients while delivering to
        // available members exactly once. An absent ID grants no resource access.
        if(request.routeOptions.url==='/api/conversations/:id/direct-messages'&&key==='agentId'&&typeof v==='string'&&!store.sqlite.prepare('SELECT 1 FROM agents WHERE id=?').get(v))return true;
        if(agentDeletionRoute&&key==='rootAgentIds')return true;
        // Native Branch schedules have no Project/Chat owner. A reviewed snapshot
        // retains those empty fields for the trigger route's exact-value check.
        if(key==='reviewedDefinition'&&v&&typeof v==='object'&&
            request.routeOptions.url?.startsWith('/api/triggers/:id')){
          const reviewed=v as Record<string,unknown>;
          const native=store.sqlite.prepare('SELECT id,branch_id,project_id,conversation_id FROM trigger_definitions WHERE id=?').get((request.params as {id:string}).id) as {id:string;branch_id:string|null;project_id:string;conversation_id:string}|undefined;
          if(native?.branch_id&&native.project_id===''&&native.conversation_id===''&&
              reviewed.id===native.id&&reviewed.branchId===native.branch_id&&reviewed.projectId===''&&reviewed.conversationId==='')
            return inspect({...reviewed,projectId:undefined,conversationId:undefined},depth+1);
        }
        if(scopeKinds[key]&&typeof v==='string')return key==='agentId'&&storageOwners.has(value)||resourceMutable(v)&&belongs(v,scopeKinds[key]!,product);
        if(key.endsWith('Ids')&&Array.isArray(v)&&scopeKinds[key.slice(0,-1)]){
          if(v.some(id=>typeof id!=='string'||!id||id.length>200))return true;
          return v.every(id=>resourceMutable(id)&&belongs(id,scopeKinds[key.slice(0,-1)]!,product));
        }
        // Portable definitions contain logical identities; they are validated by their own importer.
        return key==='package'||key==='definition'||inspect(v,depth+1);
      });
    };
    if(request.routeOptions.url==='/api/notification-settings/:kind/:id'){const p=request.params as {kind:string;id:string};if(!resourceInProduct(store,p.kind,p.id,product))return reply.code(404).send({error:'Resource is unavailable in this product'});}
    if(request.routeOptions.url==='/api/workspace/recent-resources/use'){const b=request.body as {kind?:string;resourceId?:string};if(b?.kind&&b.resourceId&&!resourceInProduct(store,b.kind,b.resourceId,product))return reply.code(404).send({error:'Resource is unavailable in this product'});}
    // Nested :id belongs to its declared resource, not the outer Project.
    const resource=/\/(projects|agents|conversations|chats|triggers|notifications|decisions)\/:id(?:\/|$)/.exec(request.routeOptions.url??'')
      ?? /^\/api\/(projects|agents|conversations|chats|triggers|notifications|decisions)\/([^/?]+)/.exec(request.url);
    if(params.projectId&&params.aid&&!artifactInProduct(store,params.projectId,params.aid,product))return reply.code(404).send({error:'Resource is unavailable in this product'});
    const pathAvailable=deletedCopyRoute
      ? deletedCopyAvailable
      : draftOwner
        ? resourceMutable(draftOwner.agentId)&&resourceMutable(draftOwner.conversationId)
          &&ordinaryBelongs(draftOwner.agentId,'agent',product)&&ordinaryBelongs(draftOwner.conversationId,'conversation',product)
        : !resource||!params.id||(resourceMutable(params.id)&&belongs(params.id,resource[1]!.replace(/s$/,''),product));
    if(!pathAvailable||!inspect(request.body)||!inspect(request.query)||!inspect(request.params))return reply.code(404).send({error:'Resource is unavailable in this product'});
    if(product==='branches'&&request.method==='POST'&&['/api/projects','/api/chats'].includes(request.url))return reply.code(400).send({error:'Create Chats inside a Branch'});
  });
  // Defense in depth for global projections; primary collections filter before pagination.
  app.addHook('preSerialization',async(request,_reply,payload)=>{
    // The exact recovery handler has already authorized this content-free deletion status.
    if(request.method==='GET'&&request.routeOptions.url==='/api/projects/:id/agent-import-operations/by-request/:requestId'&&_reply.statusCode===409&&payload&&typeof payload==='object'&&'state' in payload&&payload.state==='destination_deleted')return payload;
    if(request.routeOptions.url==='/api/agent-workspace')return payload;
    if(!request.url.startsWith('/api/')||/^\/api\/branch(?:es|\-executions|\-gates)(?:\/|$)/.test(request.url))return payload;
    const product=requestProduct(request);
    const draftOwner=agentDraftOwner(store,request);
    const retained=retainedRuntimeResources(store,runtimeOwner(request));
    const belongs=(id:string,kind:string,scope:ProductScope):boolean=>
      (scope==='branches'&&['agent','conversation','chat','project'].includes(kind)&&retained.has(id))||(kind==='project'&&browserHandleInProduct(store,request,id,scope))||ordinaryBelongs(id,kind,scope);
    if(['/api/workspace/preferences','/api/notification-settings/:kind/:id'].includes(request.routeOptions.url??'')&&payload&&typeof payload==='object'&&'projectOrder' in payload)return productPreferences(store,payload as WorkspacePreferencesDto,product);
    const responseChatId=(request.params as {id?:string}).id;
    const responseChat=!draftOwner&&responseChatId?store.getConversation(responseChatId):undefined;
    const storageOwners=responseChat&&belongs(responseChat.id,"conversation",product)&&belongs(responseChat.projectId,"project",product)
      ?chatStorageOwnerObjects(request,payload,responseChat.id):new Set<object>();
    const filter=(value:unknown,answer?:DecisionDto):unknown=>{
      if(Array.isArray(value))return value.map(item=>filter(item,answer)).filter(v=>v!==undefined);
      if(!value||typeof value!=='object'||Buffer.isBuffer(value))return value;
      const object=value as Record<string,unknown>;
      // Branch trigger occurrences can have no Project target. Their immutable
      // occurrence scope, rather than a Project fallback, decides visibility.
      if(['/api/triggers/:id/occurrences','/api/agents/:id/trigger-occurrences','/api/projects/:id/trigger-occurrences','/api/trigger-occurrences/:id'].includes(request.routeOptions.url??'')
        &&typeof object.id==='string'&&typeof object.triggerId==='string'&&typeof object.occurredAt==='string')
        return store.sqlite.prepare(`SELECT 1 FROM trigger_occurrences occurrence WHERE occurrence.id=? AND ${occurrenceProductSql('occurrence',product)}`).get(object.id)?object:undefined;
      // Branch triggers are owned by their Branch and deliberately have no Chat, Agent, or Project target.
      if(typeof object.id==='string'&&typeof object.branchId==='string'&&typeof object.sourceKind==='string')return belongs(object.id,'trigger',product)?object:undefined;
      const artifactRoute=request.routeOptions.url?.startsWith('/api/projects/:projectId/artifacts');
      const artifactOwner=typeof object.originAgentId==='string'?object.originAgentId:typeof object.agentId==='string'?object.agentId:undefined;
      const scopedArtifact=Boolean(artifactRoute&&typeof object.id==='string'&&typeof object.path==='string'&&typeof object.projectId==='string'&&artifactOwner);
      if(scopedArtifact&&!artifactInProduct(store,object.projectId as string,object.id as string,product))return undefined;
      if(typeof object.id==='string'&&typeof object.hostPath==='string'&&!belongs(object.id,'project',product))return undefined;
      if(typeof object.id==='string'&&typeof object.activeEngine==='string'&&!belongs(object.id,'agent',product))return undefined;
      if(typeof object.id==='string'&&typeof object.defaultEngine==='string'&&typeof object.projectId==='string'&&!belongs(object.id,'conversation',product))return undefined;
      // Chat attachments use the canonical Chat ID as their storage owner.
      const chatAttachment=typeof object.conversationId==='string'&&object.agentId===object.conversationId
        &&typeof object.downloadUrl==='string'&&belongs(object.conversationId,'conversation',product);
      // Canonical Decision evidence survives its Agent when the original Chat survives.
      // Propagate that exact response owner; a matching filename or URL grants nothing.
      const savedFile=answer?.response?.attachments?.find(file=>file.id===object.id&&file.agentId===object.agentId&&file.sha256===object.sha256&&file.size===object.size);
      const decisionAttachment=Boolean(savedFile&&answer&&decisionInProduct(store,answer,product));
      if(!scopedArtifact&&!chatAttachment&&!decisionAttachment&&!storageOwners.has(object)&&typeof object.agentId==='string'&&!belongs(object.agentId,'agent',product)&&
        !(typeof object.conversationId==='string'&&decisionInProduct(store,{agentId:object.agentId,conversationId:object.conversationId},product)))return undefined;
      if(!scopedArtifact&&typeof object.originAgentId==='string'&&!belongs(object.originAgentId,'agent',product))return undefined;
      if(typeof object.conversationId==='string'&&!(draftOwner&&object.conversationId===draftOwner.surfaceId
        &&ordinaryBelongs(draftOwner.agentId,'agent',product)&&ordinaryBelongs(draftOwner.conversationId,'conversation',product))
        &&!belongs(object.conversationId,'conversation',product))return undefined;
      // Promotion returns the new saved owner while the request still names its source Chat.
      const promotedSavedBrowser=request.method==='POST'&&request.routeOptions.url==='/api/projects/:projectId/browser/promote'
        &&object.projectId==='saved-browser'&&typeof object.owner==='object'&&object.owner!==null
        &&(object.owner as {version?:unknown;kind?:unknown}).version===1&&(object.owner as {kind?:unknown}).kind==='saved'
        &&browserOwnerFromId((request.params as {projectId:string}).projectId)?.kind==='chat'
        &&browserHandleInProduct(store,request,(request.params as {projectId:string}).projectId,product);
      if(!scopedArtifact&&!promotedSavedBrowser&&typeof object.projectId==='string'&&!belongs(object.projectId,'project',product))return undefined;
      const result:Record<string,unknown>=Object.create(null);
      for(const [key,v] of Object.entries(object)){
        if(key==='unavailableRecipients'&&request.routeOptions.url==='/api/conversations/:id/direct-messages'&&Array.isArray(v)){
          const recipients=(request.body as {recipients?:Array<{agentId?:unknown}>})?.recipients;
          const submitted=new Set(Array.isArray(recipients)?recipients.map(recipient=>recipient?.agentId):[]);
          result[key]=v.filter(item=>item&&typeof item==='object'&&submitted.has(item.agentId)&&['missing','wrong_project'].includes(item.reason)).map(item=>({agentId:item.agentId,reason:item.reason}));
          continue;
        }
        if(key==='lastConversationId'&&typeof v==='string'&&!belongs(v,'conversation',product))continue;
        const next=product==='branches'&&['url','previewUrl','downloadUrl','thumbnailUrl','contentUrl'].includes(key)&&typeof v==='string'&&v.startsWith('/api/')?'/api/branches/engine/'+v.slice(5):filter(v,key==='response'&&typeof object.id==='string'&&typeof object.mode==='string'?workspace.getDecision(object.id):answer);
        if(next!==undefined)result[key]=next;
      }
      if (product === "branches" && object.mode === "approval" && typeof object.id === "string") {
        const decision = workspace.getDecision(object.id);
        if (decision && decisionInProduct(store, decision, product)) {
          const approval = (object.appApproval as DecisionDto["appApproval"]) ?? decision.appApproval;
          if (approval) result.appApproval = visibleAppApproval(store, workspace, decision, approval);
          else if (isAppApproval(store, decision)) result.appApproval = unavailableAppApproval;
        }
      }
      return result;
    };
    const filtered=filter(payload);
    if(filtered===undefined){_reply.code(404);return {error:'Resource is unavailable in this product'};}
    return filtered;
  });
}
