import {requiredWorkflowImportDirectories,type BranchImportFolderIssue,type BranchDefinition,type BranchConfiguration} from '@ponderosa/core';
import {mergeChatTitleHistory} from "./portable-chat-title-history.js";
import {portableChatTitleHistoryError,AGENT_PACKAGE_MAX_BYTES} from "@ponderosa/core";
import {MEMORY_CLEANUP_HOLD_REASONS,isMemoryCleanupHold} from './local-memory-authority.js';
import {BranchWorkingDataHeldError,branchWorkingDataInputHash,branchWorkingRootDestinations,type BranchWorkingDataApplication,type BranchWorkingDataPreparation} from './apply-branch-working-data.js';
import {createBranchWorkingData,validateBranchWorkingData} from './branch-working-data.js';
import {validateReviewedUserDataActivation,requireReviewedMetadataApplication,parseReviewedUserData} from './portable-reviewed-user-data.js';
import {validateReviewedUserDataSelection,validateGitStorageSelections} from './portable-reviewed-user-data.js';
import {composeBranchChat} from './branch-package-group.js';
import {isAbsolute,resolve,sep} from 'node:path';
import type {BranchPackageEngine,BranchAgentExportSet} from './routes/agent-packages.js';
import {selectBranchMemory} from './branch-memory-update.js';
import {validateOutputRoles} from './portable-output-roles.js';
import type {OutputAgentApps} from './output-agent-apps.js';
import {agentPackageJsonUtf8Bytes} from '@ponderosa/core';
import type {ChatCreator} from "./routes/projects.js";
import {readRuntimeImportFacts,captureBranchRuntimeData,validateBranchRuntimeData,branchDefinitionChanges,validateBranchBindings,validateBranchExecutionTree,planBranchExecutionTree,readHeldTreeForContinuation} from "@ponderosa/agents";
import {randomUUID,createHash} from 'node:crypto';
import type {AgentStore,BranchStore} from '@ponderosa/agents';
import {stableJson,validateBranchDefinition,validateBranchConfiguration,interpolateBranchText,branchDeletionErrorResourceId} from '@ponderosa/agents';
import type {AgentPortablePackageDto,BranchBindings,ImportAgentPackageResponse,DeployBranchRequest,BranchDto,BranchPackageChat,InstalledBranchPackage,BranchInstallationPreviewDto,BranchInstallationOperationDto} from '@ponderosa/core';
import {lstatSync,realpathSync,statSync} from 'node:fs';
import {portableArtifactByteLength} from './agent-package-codec.js';
import {validatePortableAgentPackage} from './portable-agent-package-validation.js';

type Row=Record<string,any>;
const PREVIEW_TTL_MS=24*60*60*1000;
const MAX_OUTSTANDING_PLANS=32;
const RESERVED_PHYSICAL_HOLDS=new Set([
 'Reserved physical artifact identity is unavailable; no replay',
 'Reserved physical receipt differs from its exact source and destination; no replay',
 'Reserved physical receipt differs from current exact source/destination bindings',
 'A reserved recovery destination now exists; preserve it and review the original plan',
 'A reserved recovery destination cannot be verified; preserve it and review the original plan',
]);
const MAX_OUTSTANDING_PLANS_PER_BRANCH=8;
const MAX_RETAINED_PLAN_BYTES=512*1024*1024;
const TERMINAL_RECEIPT_TTL_MS=30*24*60*60*1000;
const MAX_TERMINAL_RECEIPTS=10_000;
const IMPORT_DEADLINE_MS=5*60*1000;
export const BRANCH_INSTALLATION_HOLD_UNTIL='9999-12-31T23:59:59.999Z';
// The scheduler and lifecycle readback share this predicate so the UI never
// promises a retry when an explicit review or an incomplete write fences it.
export const BRANCH_INSTALLATION_RETRY_READY_SQL="json_extract(preview_json,'$.pendingAccess') IS NULL AND json_extract(preview_json,'$.pendingWorkingRoot') IS NULL AND (COALESCE(json_extract(preview_json,'$.workingDataApplication.state'),'') NOT IN ('applying','incomplete') OR (json_extract(preview_json,'$.workingDataApplication.state')='applying' AND json_extract(preview_json,'$.workingDataApplication.phase')='reserved' AND error IS NULL AND next_attempt_at IS NULL))";

export {describeBranchDeletionFailure} from './branch-deletion-diagnostics.js';
import {describeBranchDeletionFailure,type BranchDeletionStep} from './branch-deletion-diagnostics.js';
class InstallationStoppedError extends Error{}
class InstallationConflictError extends Error{}
type ChatSnapshot={id:string;title:string;instructions?:string};
type AgentSnapshot={id:string;title:string;handle:string;activeEngine:string;model:string|null;effort:string|null;speed:string|null;managementPermissions:unknown;managerAgentId:string|null};
type InstallationJournal={chats:Array<ChatSnapshot&{applied?:ChatSnapshot}>;agents:Array<AgentSnapshot&{applied?:Omit<AgentSnapshot,'managerAgentId'>;appliedManager?:string|null;configurationRestored?:boolean}>};
type AccessReview=import('@ponderosa/core').AgentAccessImportReviewDto;
type AccessChoice=NonNullable<import('@ponderosa/core').ImportAgentPackageRequest['accessSettingsResolution']>;
type TreePlan={runtime?:import('@ponderosa/core').BranchRuntimeTreePlan;reviewSha256:string;bindings:Record<string,BranchBindings>;branchMap:Record<string,string>;chatOwners:Record<string,string>};
type PendingWorkingRoot={chatRef:string;agentRef:string;chatId:string;sharedRoot:string};
type PendingAccess={chatRef:string;agentRef:string;chatId:string;review:AccessReview;agentRefs?:string[]};
/** Coordinates existing Chat/Agent lifecycle operations. It never creates provider Runs. */
export class BranchImportFolderError extends Error {
 constructor(readonly issue:BranchImportFolderIssue){super(issue.message)}
}

export class BranchInstallationService {
 private engine?:BranchPackageEngine;
 private outputApps?:OutputAgentApps;
 setOutputApps(owner:OutputAgentApps){this.outputApps=owner;}
 // Import records each selected recovery destination before writing it. If a
 // prior attempt left any destination behind, its bytes are not a receipt of a
 // complete copy and must not be replayed or adopted without review.
 private retainedImportWorkingFiles(planId:string):string|undefined{
  const prefix=`branch-install:${planId}:`;
  const operations=this.rows("SELECT result_json FROM agent_creation_operations WHERE kind='import' AND actor_scope='user:local-operator' AND status IN ('preparing','rolling_back','rolled_back') AND substr(idempotency_key,1,?)=? AND result_json IS NOT NULL",prefix.length,prefix);
  const retained=new Set<string>();
  for(const operation of operations){
   let result:unknown;try{result=JSON.parse(operation.result_json);}catch{return 'A prior import receipt cannot be read; automatic retry is held. Inspect its retained working files.';}
   if(!result||typeof result!=='object'||Array.isArray(result))return 'A prior import receipt cannot be read; automatic retry is held. Inspect its retained working files.';
   const saved=result as Record<string,unknown>,paths:unknown[]=[];
   if(saved.workingFilesDestination!==undefined)paths.push(saved.workingFilesDestination);
   if(saved.liveWorkingRoots!==undefined){
    if(!Array.isArray(saved.liveWorkingRoots))return 'A prior live working-root receipt is invalid; automatic retry is held.';
    for(const root of saved.liveWorkingRoots){
     if(!root||typeof root!=='object'||Array.isArray(root))return 'A prior live working-root receipt is invalid; automatic retry is held.';
     paths.push((root as Record<string,unknown>).path);
    }
   }
   if(saved.workingRootDestinations!==undefined){
    if(!saved.workingRootDestinations||typeof saved.workingRootDestinations!=='object'||Array.isArray(saved.workingRootDestinations))return 'A prior import destination receipt is invalid; automatic retry is held.';
    paths.push(...Object.values(saved.workingRootDestinations));
   }
   for(const path of paths){
    if(typeof path!=='string'||!isAbsolute(path))return 'A prior import destination receipt is invalid; automatic retry is held.';
    try{lstatSync(path);retained.add(path);}catch(error){if(!['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))retained.add(path);}
   }
  }
  return retained.size?`Imported working files may remain at ${JSON.stringify([...retained].sort())}. Automatic retry is held; inspect the retained copies before continuing.`:undefined;
 }
 private roleBinding(pkg:InstalledBranchPackage,bindings:BranchBindings,branchId?:string){return createHash('sha256').update(stableJson({package:pkg,bindings,destination:branchId??'new'})).digest('hex');}
 private rolePlan(plan:Row):{workingDataPreparations?:Record<string,BranchWorkingDataPreparation>;workingDataApplication?:BranchWorkingDataApplication;tree?:TreePlan;treeReceipt?:import('@ponderosa/core').BranchDefinitionTreeReceipt;runtimeTreeReceipt?:import('@ponderosa/core').BranchRuntimeTreeReceipt;review?:import('@ponderosa/core').OutputRoleImportReviewDto;binding?:string;published?:boolean;mapping?:Record<string,string>;accessChoices?:Record<string,AccessChoice>;pendingAccess?:PendingAccess;pendingWorkingRoot?:PendingWorkingRoot;fileSelections?:import('@ponderosa/core').BranchImportFileSelections;importResults?:Record<string,Pick<ImportAgentPackageResponse,'workingFilesDestination'|'workingRoots'|'accessSettingsToReview'|'liveWorkingRoots'|'reviewedUserDataApplications'|'reviewedMetadataApplications'>>;operations?:BranchInstallationOperationDto[];memoryUpdate?:{review:import('@ponderosa/core').BranchMemoryUpdateReviewDto;hash:string}} {const value=JSON.parse(plan.preview_json);return Array.isArray(value)?{operations:value}:value;}
 private finishRoles(plan:Row){
  const state=this.rolePlan(plan);if(state.review){if(!this.outputApps)throw new Error('Output role service unavailable');this.outputApps.finalizeImport(state.review.id,state.binding!,plan.id,state.mapping!);}
  this.store.sqlite.transaction(()=>{
   this.ensureApplying(plan.id,plan.branch_id);
   const current=this.row('SELECT package_json,preview_json FROM branch_installation_plans WHERE id=?',plan.id);
   if(!current||current.package_json!==plan.package_json||current.preview_json!==plan.preview_json||!this.rolePlan(current).published)throw new Error('Branch publication source changed');
   this.completePlan(plan.id);
  }).immediate();
  if(state.review)this.outputApps!.finishImport(state.review.id);
  this.runtimeRefreshPending=true;
 }

 private pending?:Promise<void>;
 private stopped=false;
 private readonly activeImports=new Map<string,AbortController>();
 private agentCleanupCursor=0;
 private chatCleanupCursor=0;
 private publish?:(input:DeployBranchRequest,configuration?:import('@ponderosa/core').BranchConfiguration)=>BranchDto;
 private refreshRuntime?:()=>Promise<void>;
 private runtimeRefreshPending=false;
 setPublisher(publish:(input:DeployBranchRequest,configuration?:import('@ponderosa/core').BranchConfiguration)=>BranchDto,refreshRuntime?:()=>Promise<void>):void{this.publish=publish;this.refreshRuntime=refreshRuntime;}
 status(id:string):{workingDataPreparations?:Record<string,BranchWorkingDataPreparation>;workingDataApplication?:BranchWorkingDataApplication;runtimeTreeReceipt?:import('@ponderosa/core').BranchRuntimeTreeReceipt;definitionTreeReceipt?:import('@ponderosa/core').BranchDefinitionTreeReceipt;runtimeDataReceipt?:import('@ponderosa/core').BranchRuntimeDataReceipt;branchId?:string;state:string;error?:string;accessSettingsReview?:PendingAccess;workingRootReview?:PendingWorkingRoot;importResults?:Record<string,Pick<ImportAgentPackageResponse,'workingFilesDestination'|'workingRoots'|'accessSettingsToReview'|'liveWorkingRoots'|'reviewedUserDataApplications'|'reviewedMetadataApplications'>>}|undefined{
  const p=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);if(!p)return;
  const state=this.rolePlan(p),runtimeDataReceipt=p.branch_id?this.branches.runtimeData(p.id,p.branch_id)?.receipt:undefined;
  const runtimeTree=state.runtimeTreeReceipt?this.branches.runtimeTreeData(id,p.branch_id):undefined;
  if(state.runtimeTreeReceipt&&(!runtimeTree||stableJson(runtimeTree.receipt)!==stableJson(state.runtimeTreeReceipt)))throw new Error('Runtime tree saved receipt differs');
  if(state.treeReceipt)this.verifyTreeReceipt(state.treeReceipt,runtimeTree);
  return {workingDataPreparations:state.workingDataPreparations,workingDataApplication:state.workingDataApplication,runtimeTreeReceipt:state.runtimeTreeReceipt,definitionTreeReceipt:state.treeReceipt,runtimeDataReceipt,branchId:p.branch_id??undefined,state:p.state,error:p.error??undefined,importResults:state.importResults,workingRootReview:state.pendingWorkingRoot,...(state.pendingAccess?{accessSettingsReview:state.pendingAccess}:{})};
 }
 constructor(private store:AgentStore,private branches:BranchStore,private deleteChat:(id:string)=>Promise<void>,private deleteAgent:(id:string)=>Promise<void>,private createChat:ChatCreator,private settleNotifications?:(branchId:string)=>void,private workspace?:Pick<import("@ponderosa/agents").WorkspaceStore,"exportChatTitleHistory"|"reconcileImportedChatTitleHistory">){}
 setEngine(engine:BranchPackageEngine):void{this.engine=engine;}
 private rows(sql:string,...args:unknown[]):Row[]{return this.store.sqlite.prepare(sql).all(...args) as Row[];}
 private row(sql:string,...args:unknown[]):Row|undefined{return this.store.sqlite.prepare(sql).get(...args) as Row|undefined;}
 private run(sql:string,...args:unknown[]):void{this.store.sqlite.prepare(sql).run(...args);}
 private planState(id:string):string|undefined{return this.row('SELECT state FROM branch_installation_plans WHERE id=?',id)?.state;}
 private compactPlan(id:string,state:string,error?:string):void{
  const pins=this.rows('SELECT id FROM coordination_destination_retained_sources WHERE installation_plan_id=?',id);
  for(const pin of pins)this.branches.retainedDestinationInstallationEvidence(pin.id);
  if(pins.length)throw new Error('Retained destination source pins installation evidence');
  if(state!=='completed'&&this.journal(id))throw new Error('Installation compensation remains unresolved; its journal must be retained');
  const saved=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',id)!),results=saved.importResults;
  const retained={...(saved.workingDataPreparations?{workingDataPreparations:saved.workingDataPreparations}:{}),...(saved.workingDataApplication?{workingDataApplication:saved.workingDataApplication}:{}),...(results?{importResults:results}:{}),...(state==='completed'&&saved.treeReceipt?{treeReceipt:saved.treeReceipt}:{}),...(state==='completed'&&saved.runtimeTreeReceipt?{runtimeTreeReceipt:saved.runtimeTreeReceipt}:{})};
  this.run("UPDATE branch_installation_plans SET state=?,error=?,package_json='{}',bindings_json='{}',preview_json=?,journal_json='{}',owned_resources_json='[]',expected_version_id=NULL,expected_configuration_revision=NULL,expected_resources_hash=NULL,next_attempt_at=NULL,updated_at=? WHERE id=?",state,error??null,Object.keys(retained).length?stableJson(retained):'[]',new Date().toISOString(),id);
 }
 private completePlan(id:string):void{
  if(!this.store.sqlite.inTransaction)throw new Error('Branch publication requires its canonical transaction');
  this.compactPlan(id,'completed');
  this.run("UPDATE branch_installation_resources SET staging_plan_id=NULL WHERE staging_plan_id=? AND state='active'",id);
 }
 private maintainPlans(now=new Date()):void{
  const cutoff=new Date(now.getTime()-PREVIEW_TTL_MS).toISOString();
  for(const plan of this.rows("SELECT id FROM branch_installation_plans WHERE state='preview' AND created_at<? AND NOT EXISTS(SELECT 1 FROM coordination_destination_retained_sources s WHERE s.installation_plan_id=branch_installation_plans.id)",cutoff))this.compactPlan(plan.id,'expired','Installation preview expired; review the package again');
  for(const plan of this.rows("SELECT id,state,error FROM branch_installation_plans WHERE state IN ('completed','canceled','expired','review_required') AND journal_json='{}' AND (package_json!='{}' OR bindings_json!='{}' OR (preview_json!='[]' AND json_extract(preview_json,'$.importResults') IS NULL AND json_extract(preview_json,'$.treeReceipt') IS NULL)) AND NOT EXISTS(SELECT 1 FROM coordination_destination_retained_sources s WHERE s.installation_plan_id=branch_installation_plans.id)"))this.compactPlan(plan.id,plan.state,plan.error??undefined);
  const receiptCutoff=new Date(now.getTime()-TERMINAL_RECEIPT_TTL_MS).toISOString();
  this.run("DELETE FROM branch_installation_plans WHERE state IN ('completed','canceled','expired','review_required') AND journal_json='{}' AND updated_at<? AND NOT EXISTS(SELECT 1 FROM coordination_destination_retained_sources s WHERE s.installation_plan_id=branch_installation_plans.id)",receiptCutoff);
  this.run("DELETE FROM branch_installation_plans WHERE id IN (SELECT id FROM branch_installation_plans WHERE state IN ('completed','canceled','expired','review_required') AND journal_json='{}' ORDER BY updated_at DESC,id DESC LIMIT -1 OFFSET ?) AND NOT EXISTS(SELECT 1 FROM coordination_destination_retained_sources s WHERE s.installation_plan_id=branch_installation_plans.id)",MAX_TERMINAL_RECEIPTS);
 }
 private assertPlanCapacity(branchId:string|undefined,incomingBytes:number):void{
  const global=this.row("SELECT COUNT(*) n FROM branch_installation_plans WHERE state IN ('preview','applying','canceling')")!.n as number;
  if(global>=MAX_OUTSTANDING_PLANS)throw new Error('Too many outstanding Branch installation plans; finish or stop an existing update');
  const retained=this.row("SELECT COALESCE(SUM(length(CAST(package_json AS BLOB))+length(CAST(bindings_json AS BLOB))+length(CAST(preview_json AS BLOB))),0) n FROM branch_installation_plans WHERE state IN ('preview','applying','canceling')")!.n as number;
  if(retained+incomingBytes>MAX_RETAINED_PLAN_BYTES)throw new Error('Outstanding Branch installation previews exceed the retained payload limit');
  if(branchId){const local=this.row("SELECT COUNT(*) n FROM branch_installation_plans WHERE branch_id=? AND state IN ('preview','applying','canceling')",branchId)!.n as number;if(local>=MAX_OUTSTANDING_PLANS_PER_BRANCH)throw new Error('Too many outstanding installation plans for this Branch');}
 }
 private stopStaging(branchId:string):void{
  this.run("UPDATE branch_installation_resources SET state='retiring' WHERE branch_id=? AND state='staging'",branchId);
  // Only explicit Branch deletion can cancel a published plan. Its resources
  // may already be mapped to descendants, so retain exact plan ownership.
  this.run("UPDATE branch_installation_resources SET state='retiring' WHERE state='active' AND staging_plan_id IN (SELECT p.id FROM branch_installation_plans p JOIN branches b ON b.id=p.branch_id WHERE p.branch_id=? AND b.deleting=1 AND p.state='canceling' AND json_extract(p.preview_json,'$.published')=1)",branchId);
 }
 private ensureApplying(id:string,branchId:string):void{
  if(this.stopped)throw new Error('Branch installation paused by server shutdown');
  if(this.planState(id)==='applying')return;
  this.stopStaging(branchId);
  throw new InstallationStoppedError('Installation update was stopped');
 }
 private identity(branchId:string,chatId:string,agentId?:string):{packageId:string;chatRef:string;agentRef?:string}{
  let b=this.row('SELECT package_id FROM branches WHERE id=?',branchId)!;
  if(!b.package_id){b={package_id:randomUUID()};this.run('UPDATE branches SET package_id=? WHERE id=?',b.package_id,branchId);}
  let c=this.row("SELECT * FROM branch_installation_resources WHERE branch_id=? AND local_id=? AND agent_ref='' AND state!='deleted'",branchId,chatId);
  if(!c){c={chat_ref:randomUUID()};this.run("INSERT INTO branch_installation_resources(branch_id,package_id,chat_ref,agent_ref,local_id,state) VALUES(?,?,?,'',?,'active')",branchId,b.package_id,c.chat_ref,chatId);}
  let a=agentId?this.row("SELECT * FROM branch_installation_resources WHERE branch_id=? AND local_id=? AND agent_ref!='' AND state!='deleted'",branchId,agentId):undefined;
  if(agentId&&!a){a={agent_ref:randomUUID()};this.run("INSERT INTO branch_installation_resources(branch_id,package_id,chat_ref,agent_ref,local_id,state) VALUES(?,?,?,?,?,'active')",branchId,b.package_id,c.chat_ref,a.agent_ref,agentId);}
  return {packageId:b.package_id,chatRef:c.chat_ref,...(a?{agentRef:a.agent_ref}:{})};
 }
 resolveWorkingRoot(id:string,chatRef:string,agentRef:string,sharedRoot:string){
  this.store.sqlite.transaction(()=>{
   const plan=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);
   if(!plan||plan.state!=='applying')throw new Error('Installation is not awaiting working-root review');
   const state=this.rolePlan(plan),pending=state.pendingWorkingRoot;
   if(!pending||pending.chatRef!==chatRef||pending.agentRef!==agentRef||pending.sharedRoot!==sharedRoot)throw new Error('Working-root review changed');
   const chat=this.store.getConversation(pending.chatId),project=chat&&this.store.getProject(chat.projectId);
   if(!project||project.hostPath!==sharedRoot||this.store.listAgents(project.id).length)throw new Error('NEW managed Chat root changed or is no longer empty');
   const key=JSON.stringify([chatRef,agentRef]),selection=state.fileSelections?.[key];
   if(!selection?.newManagedChatFolderName&&!(JSON.parse(plan.package_json) as InstalledBranchPackage).workingData)throw new Error('Managed destination creation choice unavailable');
   const root=resolve(sharedRoot);
   for(const file of Object.values(state.fileSelections??{}))for(const destination of [file.workingFilesDestination,...Object.values(file.workingRootDestinations??{})]){
    if(destination!==undefined){const retained=resolve(destination);if(retained===root||retained.startsWith(root+sep)||root.startsWith(retained+sep))throw new Error('Recovery destinations must be separate from the new live root');}
   }
   const {pendingWorkingRoot,...rest}=state;
   this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...rest,fileSelections:{...state.fileSelections,[key]:{...selection,workingFilesActivation:{sharedRoot}}}}),id);
  }).immediate();return this.status(id)!;
 }
 private retainImportResult(planId:string,key:string,result:ImportAgentPackageResponse){
  const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',planId)!;
  const state=this.rolePlan(current);
  this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...state,importResults:{...state.importResults,[key]:{workingFilesDestination:result.workingFilesDestination,workingRoots:result.workingRoots,accessSettingsToReview:result.accessSettingsToReview,liveWorkingRoots:result.liveWorkingRoots,reviewedUserDataApplications:result.reviewedUserDataApplications,reviewedMetadataApplications:result.reviewedMetadataApplications}}}),planId);
 }
 private definitionClosure(root:string):string[]{
  const visited=new Set<string>(),pending=[root];
  while(pending.length){const id=pending.pop()!;if(visited.has(id))continue;if(visited.size>=100)throw new Error('Branch dependency inventory exceeds 100');visited.add(id);
   const b=this.branches.getBranch(id),d=b&&this.branches.version(id,b.versionId)?.definition,bindings=this.branches.localConfiguration(id);
   if(!b||!d||!bindings)throw new Error('Dependency Branch is unpublished or unavailable');
   for(const pin of this.rows('SELECT v.definition_json,b.bindings_json FROM branch_executions e JOIN branch_versions v ON v.id=e.version_id JOIN branch_bindings b ON b.id=e.binding_revision_id WHERE e.branch_id=?',id)){const original=JSON.parse(pin.definition_json),bindings=JSON.parse(pin.bindings_json);for(const call of original.steps)if(call.kind==='branch_call'){const target=bindings.branches?.[call.branchRef];if(!target)throw new Error('Historical Call binding is unavailable');pending.push(target);}}
   for(const linked of this.rows('SELECT DISTINCT child.branch_id FROM branch_executions e JOIN branch_executions child ON child.parent_execution_id=e.id WHERE e.branch_id=? UNION SELECT DISTINCT parent.branch_id FROM branch_executions e JOIN branch_executions parent ON parent.id=e.parent_execution_id WHERE e.branch_id=?',id,id))pending.push(linked.branch_id);
   for(const step of d.steps)if(step.kind==='branch_call'){const target=bindings.branches?.[step.branchRef];if(!target)throw new Error('Dependency binding is missing');pending.push(target);}
  }
  return [...visited];
 }
 private async exportDefinitionTree(root:string,ids:string[],includeValues:boolean,selections:import('@ponderosa/core').BranchExportFileSelections,operatorTitleHistory=false):Promise<InstalledBranchPackage>{
  const snapshot=()=>this.store.sqlite.transaction(()=>{return stableJson(ids.map(id=>({branch:this.branches.getBranch(id),bindings:this.branches.localConfiguration(id),configuration:this.branches.configuration(id),runtime:captureBranchRuntimeData(this.store.sqlite,id,Object.fromEntries(this.rows('SELECT id FROM conversations WHERE branch_id=? ORDER BY id',id).map(c=>[c.id,c.id])),Object.fromEntries(this.rows('SELECT a.id,a.conversation_id FROM agents a JOIN conversations c ON c.id=a.conversation_id WHERE c.branch_id=? ORDER BY a.id',id).map(a=>[a.id,{chatRef:a.conversation_id,agentRef:a.id}])),true),chats:this.rows('SELECT id,branch_execution_id FROM conversations WHERE branch_id=? ORDER BY id',id),agents:this.rows('SELECT a.id,a.conversation_id FROM agents a JOIN conversations c ON c.id=a.conversation_id WHERE c.branch_id=? ORDER BY a.id',id)})));}).deferred();
  const refuse=()=>{for(const id of ids)if(this.row("SELECT 1 FROM conversations c JOIN branch_installation_resources r ON r.local_id=c.id WHERE c.branch_id=? AND r.state!='active'",id)||this.row("SELECT 1 FROM agents a JOIN conversations c ON c.id=a.conversation_id JOIN branch_installation_resources r ON r.local_id=a.id WHERE c.branch_id=? AND r.state!='active'",id)||this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')",id))throw new Error('Multi-Branch export requires settled installation/resource ownership');};
  refuse();
  for(const row of this.rows("SELECT provenance_json FROM branch_executions WHERE branch_id IN ("+ids.map(()=>'?').join(',')+")",...ids)){const origin=JSON.parse(row.provenance_json);if(origin.source==='portable_runtime_data'&&origin.tree){const saved=this.row('SELECT result_json FROM branch_commands WHERE command_key=?',`portable-runtime-tree-manifest:${createHash('sha256').update(stableJson(origin.planId)).digest('hex')}`);if(!saved)throw new Error('Original private tree manifest unavailable');readHeldTreeForContinuation(this.store.sqlite,origin.planId,JSON.parse(saved.result_json).receipt.rootBranchId);}}
  const before=snapshot(),packages:InstalledBranchPackage[]=[],nodes:import('@ponderosa/core').BranchPortableDefinitionNode[]=[];
  const sourceIds=this.rows("SELECT a.id FROM agents a JOIN conversations c ON c.id=a.conversation_id WHERE c.branch_id IN ("+ids.map(()=>'?').join(',')+") AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id IN (a.id,c.id) AND r.state!='active') ORDER BY c.created_at,c.id,a.created_at,a.id",...ids).map(row=>row.id as string);
  const captured=this.engine?.exportAgentSet?await this.engine.exportAgentSet(sourceIds,'full',selections):undefined;
  if(!captured&&Object.values(selections).some(selection=>selection.wholeWorkingFolder||selection.gitStorageBindings))throw new Error('The shared package engine must capture the complete Branch working-root closure');
  const selected=new Set(Object.keys(selections));
  for(const id of ids){const local=Object.fromEntries(Object.entries(selections).filter(([agent])=>!!this.row('SELECT 1 FROM agents a JOIN conversations c ON c.id=a.conversation_id WHERE a.id=? AND c.branch_id=?',agent,id)));for(const key of Object.keys(local))selected.delete(key);
   const pkg=await this.export(id,'full',includeValues,local,true,true,captured,operatorTitleHistory);
   const chatRef=(ref:string)=>JSON.stringify([id,ref]);pkg.chats.forEach(c=>{c.ref=chatRef(c.ref);});
   pkg.agentBindings=Object.fromEntries(Object.entries(pkg.agentBindings).map(([ref,target])=>[ref,{...target,chatRef:chatRef(target.chatRef)}]));
   for(const role of pkg.outputRoles??[])role.chatRef=chatRef(role.chatRef);
   if(pkg.runtimeData){const d=pkg.runtimeData;for(const key of Object.keys(d.identities.chats))d.identities.chats[key]=chatRef(d.identities.chats[key]!);for(const a of Object.values(d.identities.agents))a.chatRef=chatRef(a.chatRef);for(const o of d.owners){o.chatRefs=o.chatRefs.map(chatRef);o.sha256=createHash('sha256').update(stableJson({sourceExecutionId:o.sourceExecutionId,sourceBranchId:o.sourceBranchId,chatRefs:o.chatRefs,facts:o.facts})).digest('hex');}d.sha256=createHash('sha256').update(stableJson({schema:d.schema,sourceBranchId:d.sourceBranchId,identities:d.identities,owners:d.owners})).digest('hex');}
   const b=this.branches.getBranch(id)!,bindings=this.branches.localConfiguration(id)!;
   nodes.push({sourceBranchId:id,sourceVersionId:b.versionId,sourceBindingRevisionId:b.bindingRevisionId,packageId:pkg.packageId,definition:pkg.definition,agentBindings:pkg.agentBindings,chatRefs:pkg.chats.map(c=>c.ref),limits:pkg.limits,parameters:pkg.parameters,triggers:pkg.triggers,engines:pkg.engines,configuration:{...this.branches.configuration(id),secretBindings:{}},dependencies:Object.fromEntries(pkg.definition.steps.filter(step=>step.kind==='branch_call').map(step=>[step.branchRef,bindings.branches![step.branchRef]!]))});packages.push(pkg);
  }
  if(selected.size)throw new Error('Export selection is outside dependency closure');
  refuse();if(stableJson(this.definitionClosure(root).sort())!==stableJson([...ids].sort()))throw new Error('Dependency closure changed during export');
  // Identity assignment by the existing exporter is allowed; pins, ownership and configuration must remain stable.
  const after=snapshot();if(before!==after)throw new Error('Definition dependency source changed during export; review again');
  const runtimeBranches=Object.fromEntries(packages.filter(p=>p.runtimeData).map(p=>[p.runtimeData!.sourceBranchId,p.runtimeData!])),runtimeInventory={schema:'ponderosa.branch-runtime-tree.v1' as const,rootSourceBranchId:root,branches:runtimeBranches};
  const executionTree=Object.values(runtimeBranches).some(b=>b.owners.length)?validateBranchExecutionTree({...runtimeInventory,sha256:createHash('sha256').update(stableJson(runtimeInventory)).digest('hex')}):undefined;
  const flattened:InstalledBranchPackage={...packages[0]!,runtimeData:undefined,...(executionTree?{executionTree}:{}),chats:packages.flatMap(p=>p.chats),outputRoles:packages.flatMap(p=>p.outputRoles??[])};
  if(captured?.working){
    const owners=Object.fromEntries(captured.working.agents.map(node=>{const agent=this.store.getAgent(node.ref),chat=agent&&this.store.getConversation(agent.conversationId);if(!agent||!chat?.branchId||!ids.includes(chat.branchId))throw new Error('Selected physical root owner left the Branch dependency closure');const logical=this.identity(chat.branchId,chat.id,agent.id);return [node.ref,{chatRef:JSON.stringify([chat.branchId,logical.chatRef]),agentRef:logical.agentRef!}];}));
    flattened.workingData=createBranchWorkingData(captured.working,owners);
  }
  const inventory={rootSourceBranchId:root,nodes,packageSha256:createHash('sha256').update(stableJson(flattened)).digest('hex')},definitionTree={...inventory,sha256:createHash('sha256').update(stableJson(inventory)).digest('hex')};
  return this.validate({...flattened,definitionTree});
 }
 private validateDefinitionTree(pkg:InstalledBranchPackage):void{
  const tree=pkg.definitionTree!;
  if(pkg.mode!=='full'||pkg.runtimeData||!tree||Object.keys(tree).some(k=>!['rootSourceBranchId','nodes','packageSha256','sha256'].includes(k))||!Array.isArray(tree.nodes)||!tree.nodes.length||tree.nodes.length>100||createHash('sha256').update(stableJson({rootSourceBranchId:tree.rootSourceBranchId,nodes:tree.nodes,packageSha256:tree.packageSha256})).digest('hex')!==tree.sha256)throw new Error('Invalid execution-free Branch inventory');
  if(tree.packageSha256!==createHash('sha256').update(stableJson({...pkg,definitionTree:undefined})).digest('hex'))throw new Error('Branch Chat/Agent package bytes differ from the manifest');
  const nodes=new Map(tree.nodes.map(n=>[n.sourceBranchId,n]));if(nodes.size!==tree.nodes.length||!nodes.has(tree.rootSourceBranchId))throw new Error('Ambiguous Branch identities');
  const chats=new Set<string>();
  for(const n of tree.nodes){
   if(typeof n.sourceBranchId!=='string'||!n.sourceBranchId||typeof n.sourceVersionId!=='string'||!n.sourceVersionId||typeof n.sourceBindingRevisionId!=='string'||!n.sourceBindingRevisionId||typeof n.packageId!=='string'||!n.packageId||Object.keys(n).some(k=>!['sourceBranchId','sourceVersionId','sourceBindingRevisionId','packageId','definition','agentBindings','chatRefs','limits','parameters','triggers','engines','configuration','dependencies'].includes(k))||!Array.isArray(n.chatRefs)||!n.dependencies||typeof n.dependencies!=='object'||Array.isArray(n.dependencies))throw new Error('Incomplete Branch pins');
   if(!n.configuration||Object.keys(n.configuration.secretBindings??{}).length)throw new Error('Portable configuration cannot contain credentials');
   validateBranchConfiguration(n.configuration,n.definition);
   for(const key of Object.keys(n.configuration.parameters??{}))if(n.definition.parameters?.[key]?.type==='secret')throw new Error('Secret parameter in tree configuration');
   const part=this.validate({schema:pkg.schema,packageId:n.packageId,mode:pkg.mode,exportedAt:pkg.exportedAt,definition:n.definition,chats:pkg.chats.filter(c=>n.chatRefs.includes(c.ref)).map(c=>({...c,executionRef:undefined})),agentBindings:n.agentBindings,limits:n.limits,parameters:n.parameters,triggers:n.triggers,engines:n.engines});
   if(stableJson(part.definition)!==stableJson(n.definition))throw new Error('Noncanonical Branch definition');
   if(Object.values(n.agentBindings).some(t=>pkg.chats.find(c=>c.ref===t.chatRef)?.executionRef))throw new Error('Persistent Branch bindings cannot target execution-owned Agents');
   if(part.chats.length!==n.chatRefs.length)throw new Error('Missing Branch Chat');for(const ref of n.chatRefs){if(chats.has(ref))throw new Error('Ambiguous final Chat owner');chats.add(ref);}
   const calls=new Set(n.definition.steps.filter(s=>s.kind==='branch_call').map(s=>s.branchRef));if(Object.keys(n.dependencies).length!==calls.size||Object.entries(n.dependencies).some(([ref,id])=>!calls.has(ref)||!nodes.has(id)))throw new Error('Incomplete dependency closure');
  }
  if(chats.size!==pkg.chats.length)throw new Error('Unowned Chat in Branch inventory');
  const reached=new Set<string>(),pending=[tree.rootSourceBranchId];while(pending.length){const id=pending.pop()!;if(reached.has(id))continue;if(!nodes.has(id))throw new Error('Historical dependency Branch is absent from manifest');reached.add(id);pending.push(...Object.values(nodes.get(id)!.dependencies));if(pkg.executionTree){const all=Object.values(pkg.executionTree.branches).flatMap(b=>b.owners);for(const o of all){const e=JSON.parse(o.facts.find(f=>f.kind==='frontier')!.json).execution[0],parent=all.find(p=>p.sourceExecutionId===e.parent_execution_id);if(o.sourceBranchId===id){const definition=JSON.parse(o.facts.find(f=>f.kind==='definition')!.json),bindings=JSON.parse(o.facts.find(f=>f.kind==='bindings')!.json);for(const call of definition.steps)if(call.kind==='branch_call')pending.push(bindings.branches[call.branchRef]);}if(parent&&parent.sourceBranchId===id)pending.push(o.sourceBranchId);if(parent&&o.sourceBranchId===id)pending.push(parent.sourceBranchId);}}}if(reached.size!==nodes.size)throw new Error('Unreachable Branch inventory');
  const root=nodes.get(tree.rootSourceBranchId)!;for(const key of ['packageId','definition','agentBindings','limits','parameters','triggers','engines'] as const)if(stableJson(pkg[key]??null)!==stableJson(root[key]??null))throw new Error('Root package differs from inventory');
 }
 private verifyTreeReceipt(receipt:import('@ponderosa/core').BranchDefinitionTreeReceipt,runtime?:import('@ponderosa/core').BranchRuntimeTreeReadback):void{
  if(Object.keys(receipt.nodes).length!==Object.keys(receipt.branchMap).length||new Set(Object.values(receipt.branchMap)).size!==Object.keys(receipt.branchMap).length)throw new Error('Branch tree receipt is incomplete');
  const chatRefs=new Set<string>(),agentRefs=new Set<string>();
  for(const [source,n] of Object.entries(receipt.nodes)){
   const b=this.branches.getBranch(n.branchId);if(receipt.branchMap[source]!==n.branchId||!b||b.enabled||b.versionId!==n.versionId||b.bindingRevisionId!==n.bindingRevisionId||this.row('SELECT package_id FROM branches WHERE id=?',n.branchId)?.package_id!==n.packageId||stableJson(this.branches.version(n.branchId,n.versionId)?.definition)!==stableJson(n.definition)||stableJson(this.branches.localConfiguration(n.branchId))!==stableJson(n.bindings)||stableJson(this.branches.configuration(n.branchId))!==stableJson(n.configuration)||this.branches.trigger(n.branchId)?.enabled||!runtime&&this.row('SELECT 1 FROM branch_executions WHERE branch_id=?',n.branchId))throw new Error('Branch definition tree readback integrity failure');
   const deps=this.rows('SELECT ref,target_branch_id FROM branch_dependencies WHERE branch_id=? ORDER BY ref',n.branchId);
   if(stableJson(Object.fromEntries(deps.map(d=>[d.ref,d.target_branch_id])))!==stableJson(n.bindings.branches??{}))throw new Error('Branch dependency map differs');
   const expectedChats=n.chatRefs.map(ref=>receipt.chatMap[ref]).sort(),actualChats=this.rows('SELECT id FROM conversations WHERE branch_id=? ORDER BY id',n.branchId).map(c=>c.id);if(stableJson(actualChats)!==stableJson(expectedChats))throw new Error('Branch Chat inventory differs');
   for(const ref of n.chatRefs){chatRefs.add(ref);const id=receipt.chatMap[ref],c=id&&this.store.getConversation(id),owner=runtime&&Object.values(runtime.data.branches).flatMap(b=>b.owners).find(o=>o.chatRefs.includes(ref)),expectedExecution=owner?runtime!.receipt.executionMap[owner.sourceExecutionId]:undefined;
    if(!c||c.branchId!==n.branchId||c.executionId!==expectedExecution||this.row("SELECT local_id FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref='' AND state='active'",n.branchId,n.packageId,ref)?.local_id!==id)throw new Error('Final Chat owner differs');const expectedAgents=Object.entries(receipt.agentMap).filter(([key])=>JSON.parse(key)[0]===ref).map(([,id])=>id).sort(),actualAgents=this.rows('SELECT id FROM agents WHERE conversation_id=? ORDER BY id',id).map(a=>a.id);if(stableJson(expectedAgents)!==stableJson(actualAgents))throw new Error('Chat Agent inventory differs');for(const a of this.rows("SELECT agent_ref,local_id FROM branch_installation_resources WHERE branch_id=? AND chat_ref=? AND agent_ref!='' AND state='active'",n.branchId,ref)){const key=JSON.stringify([ref,a.agent_ref]);agentRefs.add(key);if(receipt.agentMap[key]!==a.local_id||this.store.getAgent(a.local_id)?.conversationId!==id)throw new Error('Final Agent map differs');}}
  }
  if(chatRefs.size!==Object.keys(receipt.chatMap).length||agentRefs.size!==Object.keys(receipt.agentMap).length||new Set(Object.values(receipt.chatMap)).size!==chatRefs.size||new Set(Object.values(receipt.agentMap)).size!==agentRefs.size)throw new Error('Aliased or incomplete tree resource maps');
 }
 async export(branchId:string,mode:'template'|'full',includeValues=false,fileSelections:import('@ponderosa/core').BranchExportFileSelections={},single=false,called=false,capturedSource?:BranchAgentExportSet,operatorTitleHistory=false):Promise<InstalledBranchPackage>{
  if(mode==='full'&&!single){const closure=this.definitionClosure(branchId);if(closure.length>1||this.branches.version(branchId,this.branches.getBranch(branchId)!.versionId)!.definition.steps.some(s=>s.kind==='branch_call'))return this.exportDefinitionTree(branchId,closure,includeValues,fileSelections,operatorTitleHistory);}
  if(!this.engine)throw new Error('Package Engine unavailable');
  if(!fileSelections||typeof fileSelections!=='object'||Array.isArray(fileSelections))throw new Error('Invalid export file selections');
  const requested=new Set(Object.keys(fileSelections));
  for(const selection of Object.values(fileSelections)){
   if(!selection||typeof selection!=='object'||Array.isArray(selection)||Object.keys(selection).some(k=>!['selectedWorkingFiles','wholeWorkingFolder','reviewedUserData','gitStorageBindings'].includes(k))||selection.wholeWorkingFolder!==undefined&&typeof selection.wholeWorkingFolder!=='boolean'||selection.selectedWorkingFiles!==undefined&&(!Array.isArray(selection.selectedWorkingFiles)||selection.selectedWorkingFiles.some(p=>typeof p!=='string')))throw new Error('Invalid export file selection');
   if(selection.gitStorageBindings!==undefined){validateGitStorageSelections(selection.gitStorageBindings);}
   if(selection.reviewedUserData!==undefined){validateReviewedUserDataSelection(selection.reviewedUserData);if(mode!=='full'||!selection.wholeWorkingFolder)throw new Error('Git/settings review data requires full export and explicit whole working-folder selection');}
  }
  const branch=this.branches.getBranch(branchId),definition=branch&&this.branches.version(branchId,branch.versionId)?.definition;
  if(!branch||!definition)throw new Error('Publish a Branch before exporting');
  const chats:BranchPackageChat[]=[],refs=new Map<string,{chatRef:string;agentRef:string}>(),chatRefs:Record<string,string>={};
  // Capture before asynchronous Agent exports; a moving source must be reviewed again.
  if(mode==='full'&&this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')",branchId))throw new Error('Full runtime export waits for installation updates to settle');
  const sourceChats=this.rows("SELECT c.id,c.branch_execution_id FROM conversations c WHERE c.branch_id=? AND (?=1 OR c.branch_execution_id IS NULL) AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id=c.id AND r.state!='active') ORDER BY c.created_at,c.id",branchId,mode==='full'?1:0);
  const sourceAgents=new Map<string,ReturnType<AgentStore['listAgents']>>();
  for(const row of sourceChats){const c=this.store.getConversation(row.id)!,identity=this.identity(branchId,c.id),agents=this.store.listAgents(c.projectId).filter(a=>a.conversationId===c.id&&!this.row("SELECT 1 FROM branch_installation_resources WHERE local_id=? AND state!='active'",a.id));chatRefs[c.id]=identity.chatRef;sourceAgents.set(c.id,agents);for(const a of agents){const id=this.identity(branchId,c.id,a.id);refs.set(a.id,{chatRef:id.chatRef,agentRef:id.agentRef!});}}
  const roster=()=>stableJson(this.rows("SELECT c.id,c.branch_execution_id FROM conversations c WHERE c.branch_id=? AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id=c.id AND r.state!='active') ORDER BY c.id",branchId).map(c=>({...c,agents:this.rows("SELECT id FROM agents WHERE conversation_id=? ORDER BY id",c.id)})));
  const sourceRoster=mode==='full'?roster():undefined;
  const runtimeData=mode==='full'?captureBranchRuntimeData(this.store.sqlite,branchId,chatRefs,Object.fromEntries(refs),called):undefined;
  const sourceRuntimeJson=runtimeData?stableJson(runtimeData):undefined;
  const sourceIds=[...sourceAgents.values()].flat().map(agent=>agent.id);
  const captured=capturedSource??(this.engine.exportAgentSet?await this.engine.exportAgentSet(sourceIds,mode,fileSelections):undefined);
  if(!captured&&Object.values(fileSelections).some(selection=>selection.wholeWorkingFolder||selection.gitStorageBindings))throw new Error('The shared package engine must capture the complete Branch working-root closure');

  for(const row of sourceChats){
   const c=this.store.getConversation(row.id)!;const identity=this.identity(branchId,c.id),agents=sourceAgents.get(c.id)!;
   const nodes:BranchPackageChat['agents']=[];let exportedTeamMemory=false;
   for(const a of agents){requested.delete(a.id);const portable=structuredClone(captured?.agents[a.id]??await this.engine.exportAgent(a.id,mode,fileSelections[a.id])),ref=refs.get(a.id)!.agentRef;
    if(portable.memory){
      for(const entry of portable.memory){
        entry.agentRefs=Object.fromEntries(Object.keys(entry.agentRefs).map(id=>[id,ref]));
        if(exportedTeamMemory){const team='chat:'+entry.snapshot.sourceChatId+':team';entry.snapshot.chunks=entry.snapshot.chunks.filter(row=>row.stamp.audience!==team);entry.snapshot.conflicts=entry.snapshot.conflicts.filter(row=>row.stamp.audience!==team);}
      }
      exportedTeamMemory=true;
    }
    delete portable.outputRoles;
    nodes.push({ref,...(a.managerAgentId&&refs.has(a.managerAgentId)?{managerRef:refs.get(a.managerAgentId)!.agentRef}:{}),definition:{...portable,rootRef:ref,agents:portable.agents.map(n=>({...n,ref,managerRef:undefined}))}});
   }
   let titleHistory:import('@ponderosa/core').PortableChatTitleChangeDto[]|undefined;
   if(operatorTitleHistory&&mode==='full'){
    if(!this.workspace)throw Error('Selected Chat title history exporter is unavailable');
    titleHistory=this.workspace.exportChatTitleHistory({projectId:c.projectId,conversationId:c.id,maximumBytes:AGENT_PACKAGE_MAX_BYTES});
    titleHistory=mergeChatTitleHistory(titleHistory);
   }
   chats.push({ref:identity.chatRef,title:c.title,instructions:c.instructions,agents:nodes,...(titleHistory?.length?{titleHistory}:{}),...(mode==='full'&&row.branch_execution_id?{executionRef:row.branch_execution_id}:{})});
  }
  if(requested.size)throw new Error('Export selection Agent is not owned by this workflow');
  const configuration=this.branches.configuration(branchId),bindings=this.branches.localConfiguration(branchId)!,agentBindings:InstalledBranchPackage['agentBindings']={};
  for(const [ref,id] of Object.entries(bindings.agents)){const target=refs.get(id);if(!target)throw new Error(`Cannot export unavailable Agent binding: ${ref}`);agentBindings[ref]=target;}
  let packageId=this.row('SELECT package_id FROM branches WHERE id=?',branchId)!.package_id;
  if(!packageId){packageId=randomUUID();this.run('UPDATE branches SET package_id=? WHERE id=?',packageId,branchId);}
  const portable:InstalledBranchPackage={schema:'ponderosa.branch-installation.v1',packageId,mode,exportedAt:new Date().toISOString(),definition,chats,agentBindings,limits:configuration.limits,...(mode==='full'&&includeValues?{parameters:configuration.parameters}:{}),triggers:bindings.triggers,engines:bindings.engines};
  if(!capturedSource&&captured?.working){
    const owners=Object.fromEntries(captured.working.agents.map(node=>{const owner=refs.get(node.ref);if(!owner)throw new Error('Physical root owner is outside the selected workflow');return [node.ref,owner];}));
    portable.workingData=createBranchWorkingData(captured.working,owners);
  }
  const roles=this.outputApps?.portableRoles([...refs.keys()]);
  if(roles?.length)portable.outputRoles=roles.map(role=>({...refs.get(role.ref)!,output:role.output,speaker:role.speaker}));
  if(mode==='full'){if(roster()!==sourceRoster)throw new Error('Runtime Chat or Agent roster changed during export');const current=captureBranchRuntimeData(this.store.sqlite,branchId,chatRefs,Object.fromEntries(refs),called);if(stableJson(current??null)!==stableJson(runtimeData??null)||this.branches.getBranch(branchId)?.versionId!==branch.versionId)throw new Error('Runtime source changed during export; review again');if(runtimeData)portable.runtimeData=runtimeData;}
  if(runtimeData){
   for(const owner of runtimeData.owners){
    const receipts=new Map<string,import('@ponderosa/core').CheckpointPackageReceipt>();
    for(const fact of owner.facts.filter(f=>f.kind==='command')){
     const command=JSON.parse(fact.json);
     if(! /^(resource-capture:|issued-resource-capture:|issued-group-capture:|resource-generation-exit:)/u.test(command.command_key))continue;
     const journal=JSON.parse(command.result_json);
     for(const receipt of [journal.receipt,...(Array.isArray(journal.receipts)?journal.receipts:[])].filter(Boolean)){
      if(receipt.intent?.executionId!==owner.sourceExecutionId)throw new Error('Private package custody escapes its runtime owner');
      const previous=receipts.get(receipt.custodyId);if(previous&&stableJson(previous)!==stableJson(receipt))throw new Error('Private package receipt aliases');receipts.set(receipt.custodyId,receipt);
     }
    }
    for(const [key,receipt] of receipts){
     let evidence:unknown;
     try{
      const wireJson=await this.engine.readCheckpointBytes(receipt),data=await this.engine.readCheckpoint(receipt);
      validatePortableAgentPackage(data);
      if(Buffer.byteLength(wireJson)!==receipt.byteLength||createHash('sha256').update(wireJson).digest('hex')!==receipt.sha256||stableJson(JSON.parse(wireJson))!==stableJson(data))throw Error('Private custody original wire and parsed package differ');
      evidence={receipt,disposition:'retained_data',package:data,packageSha256:createHash('sha256').update(stableJson(data)).digest('hex'),wireJson,currentAuthority:false};
     }
     catch(error){evidence={receipt,disposition:'unavailable_held',reason:(error as Error).message,currentAuthority:false};}
     const json=stableJson(evidence);owner.facts.push({kind:'custody',key,json,sha256:createHash('sha256').update(json).digest('hex')});
    }
    owner.sha256=createHash('sha256').update(stableJson({sourceExecutionId:owner.sourceExecutionId,sourceBranchId:owner.sourceBranchId,chatRefs:owner.chatRefs,facts:owner.facts})).digest('hex');
   }
   runtimeData.sha256=createHash('sha256').update(stableJson({schema:runtimeData.schema,sourceBranchId:runtimeData.sourceBranchId,identities:runtimeData.identities,owners:runtimeData.owners})).digest('hex');
   portable.runtimeData=validateBranchRuntimeData(runtimeData,called);
   // Custody reads also await host I/O; do not publish a mixed source cut.
   const after=captureBranchRuntimeData(this.store.sqlite,branchId,chatRefs,Object.fromEntries(refs),called);
   if(stableJson(after)!==sourceRuntimeJson||roster()!==sourceRoster||this.branches.getBranch(branchId)?.versionId!==branch.versionId)throw new Error('Runtime source changed during private package reads; review again');
  }
  agentPackageJsonUtf8Bytes(portable);return portable;
 }
 validate(value:unknown):InstalledBranchPackage{
  agentPackageJsonUtf8Bytes(value);
  const p=structuredClone(value) as InstalledBranchPackage;
  if(!p||p.schema!=='ponderosa.branch-installation.v1'||typeof p.packageId!=='string'||!p.packageId||!['template','full'].includes(p.mode)||!Array.isArray(p.chats)||p.chats.length>100||!p.agentBindings)throw new Error('Invalid Branch installation package');
  if(Object.keys(p).some(k=>!['schema','packageId','mode','exportedAt','definition','chats','agentBindings','limits','parameters','triggers','engines','outputRoles','runtimeData','definitionTree','executionTree','workingData'].includes(k)))throw new Error('Unsupported package field');
  if(p.runtimeData!==undefined){if(p.mode!=='full')throw new Error('Template packages cannot contain runtime data');p.runtimeData=validateBranchRuntimeData(p.runtimeData);}
  if(p.executionTree){if(!p.definitionTree||p.runtimeData||p.mode!=='full')throw new Error('Runtime tree requires its full Branch inventory');p.executionTree=validateBranchExecutionTree(p.executionTree);}
  p.definition=validateBranchDefinition(p.definition);
  const seen=new Set<string>();let count=0;
  for(const c of p.chats){
   if(!c.ref||seen.has(c.ref)||typeof c.title!=='string'||!Array.isArray(c.agents))throw new Error('Invalid Chat identity');seen.add(c.ref);
   if(c.titleHistory!==undefined){if(p.mode!=='full')throw Error('Template Chats cannot contain title history');const error=portableChatTitleHistoryError(c.titleHistory);if(error)throw Error(error);}
   const agents=new Map(c.agents.map(a=>[a.ref,a]));if(agents.size!==c.agents.length)throw new Error('Duplicate Agent identity');
   for(const a of c.agents){validatePortableAgentPackage(a.definition);if(++count>1000||!a.ref||a.definition?.schema!=='ponderosa.agent-package.v1'||a.definition.agents.length!==1||a.definition.agents[0]?.ref!==a.ref||a.definition.rootRef!==a.ref||a.definition.agents[0]?.managerRef)throw new Error('Expected a single portable Agent for each logical identity');
    if(p.mode==='template'&&a.definition.mode!=='template')throw new Error('Template package cannot contain Agent history');
    const visited=new Set([a.ref]);let parent=a.managerRef;while(parent){if(!agents.has(parent)||visited.has(parent))throw new Error('Invalid organization relationships');visited.add(parent);parent=agents.get(parent)!.managerRef;}
   }
  }
  if(p.workingData!==undefined)validateBranchWorkingData(p.workingData,p.chats,p.mode);
  if(p.runtimeData){
   const d=p.runtimeData;
   if(Object.values(d.identities.chats).length!==p.chats.length||Object.values(d.identities.chats).some(ref=>!p.chats.some(c=>c.ref===ref)))throw new Error('Runtime Chat inventory is incomplete');
   const agents=p.chats.flatMap(c=>c.agents.map(a=>JSON.stringify([c.ref,a.ref])));
   if(Object.values(d.identities.agents).length!==agents.length||Object.values(d.identities.agents).some(a=>!agents.includes(JSON.stringify([a.chatRef,a.agentRef]))))throw new Error('Runtime Agent inventory is incomplete');
   for(const c of p.chats){const owners=d.owners.filter(o=>o.chatRefs.includes(c.ref));if(owners.length>1||c.executionRef!==(owners[0]?.sourceExecutionId))throw new Error('Execution Chat owner differs from runtime manifest');}
  }else if(!p.executionTree&&p.chats.some(c=>c.executionRef!==undefined))throw new Error('Execution Chat requires runtime evidence');
  const key=(chat:string,agent:string)=>JSON.stringify([chat,agent]);
  const refs=new Set(p.chats.flatMap(c=>c.agents.map(a=>key(c.ref,a.ref))));
  const enclosing=p.outputRoles===undefined?undefined:(()=>{
    if(!Array.isArray(p.outputRoles))throw new Error('Invalid output roles');
    return p.outputRoles.map(value=>{if(!value||typeof value!=='object'||Object.keys(value).some(k=>!['chatRef','agentRef','output','speaker'].includes(k))||typeof value.chatRef!=='string'||typeof value.agentRef!=='string')throw new Error('Invalid Branch output role identity');return {ref:key(value.chatRef,value.agentRef),output:value.output,speaker:value.speaker};});
  })();
  const nested=p.chats.flatMap(c=>c.agents.flatMap(a=>(a.definition.outputRoles??[]).map(role=>({...role,ref:key(c.ref,role.ref)}))));
  const normalized=validateOutputRoles(enclosing??nested,refs)!;
  if(enclosing)for(const role of nested)if(!normalized.some(v=>stableJson(v)===stableJson(role)))throw new Error('Nested output roles contradict enclosing Branch declarations');
  if(p.outputRoles!==undefined||nested.length)p.outputRoles=normalized.map(role=>{const [chatRef,agentRef]=JSON.parse(role.ref);return {chatRef,agentRef,output:role.output,speaker:role.speaker};});
  for(const c of p.chats)for(const a of c.agents)delete a.definition.outputRoles;
  for(const target of Object.values(p.agentBindings))if(!p.chats.find(c=>c.ref===target.chatRef)?.agents.some(a=>a.ref===target.agentRef))throw new Error('Agent binding refers to missing logical identity');
  for(const key of Object.keys(p.parameters??{}))if(p.definition.parameters?.[key]?.type==='secret')throw new Error('Secrets must never appear in a package');
  validateBranchConfiguration({parameters:p.parameters??{},limits:p.limits},p.definition);
  if(p.definitionTree)this.validateDefinitionTree(p);
  if(p.executionTree){if(stableJson(Object.keys(p.executionTree.branches).sort())!==stableJson(p.definitionTree!.nodes.map(n=>n.sourceBranchId).sort()))throw new Error('Runtime tree omits Branch participant inventories');if(p.executionTree.rootSourceBranchId!==p.definitionTree!.rootSourceBranchId)throw new Error('Runtime tree root differs from Branch inventory');for(const [source,d] of Object.entries(p.executionTree.branches)){const n=p.definitionTree!.nodes.find(n=>n.sourceBranchId===source);if(!n||stableJson(Object.values(d.identities.chats).sort())!==stableJson([...n.chatRefs].sort()))throw new Error('Runtime tree Branch Chat inventory differs');for(const c of p.chats.filter(c=>n.chatRefs.includes(c.ref))){const owner=d.owners.find(o=>o.chatRefs.includes(c.ref));if(c.executionRef!==owner?.sourceExecutionId)throw new Error('Runtime tree execution Chat ownership differs');}const agents=p.chats.filter(c=>n.chatRefs.includes(c.ref)).flatMap(c=>c.agents.map(a=>stableJson({chatRef:c.ref,agentRef:a.ref}))).sort();if(stableJson(agents)!==stableJson(Object.values(d.identities.agents).map(a=>stableJson(a)).sort()))throw new Error('Runtime tree Agent inventory differs');}if(p.chats.some(c=>c.executionRef&&!Object.values(p.executionTree!.branches).some(d=>d.owners.some(o=>o.sourceExecutionId===c.executionRef))))throw new Error('Runtime tree execution Chat owner omitted');}
  return p;
 }
 private resourceRevision(branchId:string):string {
  const resources=this.rows("SELECT c.id,c.project_id FROM conversations c WHERE c.branch_id=? AND c.branch_execution_id IS NULL AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id=c.id AND r.state!='active') ORDER BY c.id",branchId).map(c=>{
   const chat=this.store.getConversation(c.id);
   return {id:c.id,title:chat?.title,instructions:chat?.instructions,agents:this.store.listAgents(c.project_id).filter(a=>a.conversationId===c.id&&!this.row("SELECT 1 FROM branch_installation_resources WHERE local_id=? AND state!='active'",a.id)).map(a=>({id:a.id,title:a.title,engine:a.activeEngine,model:a.model,effort:a.effort,speed:a.speed,manager:a.managerAgentId,permissions:a.managementPermissions})).sort((a,b)=>a.id.localeCompare(b.id))};
  });
  return createHash('sha256').update(stableJson(resources)).digest('hex');
 }
 private journal(planId:string):InstallationJournal|undefined{const raw=this.row('SELECT journal_json FROM branch_installation_plans WHERE id=?',planId)?.journal_json;if(!raw||raw==='{}')return;return JSON.parse(raw) as InstallationJournal;}
 private chatSnapshot(chat:{id:string;title:string;instructions?:string}):ChatSnapshot{return {id:chat.id,title:chat.title,instructions:chat.instructions??''};}
 private agentSnapshot(agent:import('@ponderosa/core').AgentDto):AgentSnapshot{return {id:agent.id,title:agent.title,handle:agent.handle,activeEngine:agent.activeEngine,model:agent.model??null,effort:agent.effort??null,speed:agent.speed??null,managementPermissions:agent.managementPermissions,managerAgentId:agent.managerAgentId??null};}
 private saveJournal(planId:string,journal:InstallationJournal):void{
  this.run('UPDATE branch_installation_plans SET journal_json=?,updated_at=? WHERE id=?',journal.chats.length||journal.agents.length?stableJson(journal):'{}',new Date().toISOString(),planId);
 }
 private compensate(planId:string):void{
  const journal=this.journal(planId);if(!journal)return;
  const conflicts:string[]=[];
  // Each inverse write has its own durable progress. A crash after the canonical
  // write is safe: current==before proves it was already restored on the next pass.
  for(const before of [...journal.chats]){
   const current=this.store.getConversation(before.id);
   if(current&&stableJson(this.chatSnapshot(current))!==stableJson(this.chatSnapshot(before))){
    if(!before.applied||stableJson(this.chatSnapshot(current))!==stableJson(this.chatSnapshot(before.applied))){conflicts.push('Chat '+before.id);continue;}
    this.store.updateConversation(before.id,{title:before.title,instructions:before.instructions??''});
   }
   journal.chats.splice(journal.chats.indexOf(before),1);this.saveJournal(planId,journal);
  }
  for(const before of [...journal.agents]){
   const current=this.store.getAgent(before.id);
   if(!current){journal.agents.splice(journal.agents.indexOf(before),1);this.saveJournal(planId,journal);continue;}
   const {managerAgentId:beforeManager,applied,appliedManager,configurationRestored,...configuration}=before;
   const {managerAgentId:currentManager,...currentConfiguration}=this.agentSnapshot(current);
   if(!configurationRestored){
    if(stableJson(currentConfiguration)!==stableJson(configuration)){
     if(!applied||stableJson(currentConfiguration)!==stableJson(applied)){conflicts.push('Agent settings '+before.id);continue;}
     this.store.restoreAgentConfiguration(before.id,{...configuration,managementPermissions:configuration.managementPermissions as never});
    }
    before.configurationRestored=true;this.saveJournal(planId,journal);
   }
   if(currentManager!==beforeManager){
    if(!Object.prototype.hasOwnProperty.call(before,'appliedManager')||currentManager!==appliedManager){conflicts.push('Agent manager '+before.id);continue;}
    try { this.store.updateAgentOrganization(before.id,{managerAgentId:beforeManager}); }
    catch {
     // Another owned inverse may need to detach first (a valid tree reversal).
     // Continue independent restorations and retain this entry for the next pass.
     conflicts.push('Agent manager '+before.id);continue;
    }
   }
   journal.agents.splice(journal.agents.indexOf(before),1);this.saveJournal(planId,journal);
  }
  this.saveJournal(planId,journal);
  if(conflicts.length)throw new Error('Installation compensation needs review; newer or unproven changes were preserved: '+conflicts.slice(0,8).join(', '));
 }
 private cancelReady(plan:Row):boolean{
  return !this.row("SELECT 1 FROM branch_installation_resources WHERE staging_plan_id=? AND state IN ('staging','retiring')",plan.id);
 }
 private rememberOwned(planId:string,id:string):void{const row=this.row('SELECT owned_resources_json FROM branch_installation_plans WHERE id=?',planId);const ids=new Set<string>(JSON.parse(row?.owned_resources_json||'[]'));ids.add(id);this.run('UPDATE branch_installation_plans SET owned_resources_json=?,updated_at=? WHERE id=?',stableJson([...ids]),new Date().toISOString(),planId);}
 private configurationFor(pkg:InstalledBranchPackage,branchId?:string){
  const current=branchId?this.branches.configuration(branchId):undefined;
  const retained=Object.fromEntries(Object.entries(current?.parameters??{}).filter(([key,value])=>{
   const type=pkg.definition.parameters?.[key]?.type;return type==='text'||type==='path'?typeof value==='string':type==='number'?typeof value==='number':type==='boolean'?typeof value==='boolean':false;
  }));
  return validateBranchConfiguration({parameters:{...retained,...pkg.parameters},limits:pkg.limits,secretBindings:Object.fromEntries(Object.entries(current?.secretBindings??{}).filter(([key])=>pkg.definition.parameters?.[key]?.type==='secret'))},pkg.definition);
 }
 private async memoryInventory(branchId:string){
  const snapshots:import('@ponderosa/core').PortableChatMemorySnapshotDto[]=[];
  for(const chat of this.rows("SELECT local_id FROM branch_installation_resources WHERE branch_id=? AND agent_ref='' AND state='active' ORDER BY local_id",branchId)){
   const ids=this.rows("SELECT local_id FROM branch_installation_resources WHERE branch_id=? AND chat_ref=(SELECT chat_ref FROM branch_installation_resources WHERE branch_id=? AND local_id=? AND agent_ref='') AND agent_ref!='' AND state='active' ORDER BY local_id",branchId,branchId,chat.local_id).map(r=>r.local_id as string);
   const snapshot=await this.engine!.exportMemory(chat.local_id,ids);snapshot.chunks.sort((a,b)=>a.id.localeCompare(b.id));snapshot.conflicts.sort((a,b)=>a.id.localeCompare(b.id));snapshots.push(snapshot);
  }
  return snapshots;
 }
 private async checkMemory(plan:Row){const update=this.rolePlan(plan).memoryUpdate;if(update&&createHash('sha256').update(stableJson(await this.memoryInventory(plan.branch_id))).digest('hex')!==update.hash)throw new InstallationConflictError('Destination memory changed; review a new additive preview');}
 private validateImportFolders(definition:BranchDefinition,bindings:BranchBindings,configuration:BranchConfiguration,hasChats:boolean,sourceBranchId?:string){
  const directories=bindings?.directories??{};
  if(typeof directories!=='object'||Array.isArray(directories))throw new Error('Choose working folder paths.');
  const issue=(ref:string,message:string)=>new BranchImportFolderError({ref,sourceBranchId,message});
  for(const ref of requiredWorkflowImportDirectories(definition,hasChats)){
   if(!Object.hasOwn(directories,ref)||typeof directories[ref]!=='string'||!directories[ref].trim())throw issue(ref,'Choose a working folder on this host.');
  }
  for(const [ref,directory] of Object.entries(directories)){
   if(typeof directory!=='string'||!directory.trim()||directory.length>4096)throw issue(ref,'Enter a working folder path of at most 4096 characters.');
   try{if(!statSync(realpathSync(interpolateBranchText(directory,definition,configuration))).isDirectory())throw new Error()}
   catch{throw issue(ref,'Choose an existing, accessible working folder on this host. Check the path and permissions.')}
  }
 }
 async preview(value:unknown,bindings:BranchBindings,branchId?:string,memorySelection?:import('@ponderosa/core').BranchMemoryUpdateSelectionDto,fileSelections:import('@ponderosa/core').BranchImportFileSelections={},treeBindings?:Record<string,BranchBindings>):Promise<BranchInstallationPreviewDto>{
  this.maintainPlans();
  if(!this.engine)throw new Error('Package Engine unavailable');
  const pkg=this.validate(value);
  let tree:TreePlan|undefined;
  if(pkg.definitionTree){
   if(branchId||memorySelection)throw new Error('Definition tree requires a NEW installation');
   const inventory=pkg.definitionTree;
   if(!treeBindings||Object.keys(treeBindings).length!==inventory.nodes.length||inventory.nodes.some(n=>!Object.hasOwn(treeBindings,n.sourceBranchId)))throw new Error('Review destination bindings for EVERY source Branch');
   const reviewed:Record<string,BranchBindings>=Object.create(null);
   for(const n of inventory.nodes){const destination=treeBindings[n.sourceBranchId]!;
    if(Object.keys(destination.agents??{}).length||Object.keys(destination.branches??{}).length)throw new Error('Tree Agent and dependency bindings come from the exact manifest');
    if(n.definition.trigger.kind!=='manual'&&!destination.triggers?.[n.definition.trigger.configRef])throw new Error('Review current trigger configuration for each automatic Branch');
    this.validateImportFolders(n.definition,destination,validateBranchConfiguration(n.configuration,n.definition),n.chatRefs.length>0,n.sourceBranchId);
    const logical=Object.fromEntries(Object.keys(n.agentBindings).map(ref=>[ref,'pending-'+ref]));
    reviewed[n.sourceBranchId]=validateBranchBindings({...destination,agents:logical,branches:n.dependencies},n.definition);
    reviewed[n.sourceBranchId]!.agents={};
    for(const c of pkg.chats.filter(c=>n.chatRefs.includes(c.ref)))for(const a of c.agents)this.engine.validateAgent(a.definition,destination.engines??n.engines??{});
   }
   tree={...(pkg.executionTree?{runtime:planBranchExecutionTree(pkg.executionTree,pkg.definitionTree!,this.store.sqlite)}:{}),reviewSha256:createHash('sha256').update(stableJson({manifestSha256:inventory.sha256,bindings:reviewed})).digest('hex'),bindings:reviewed,branchMap:Object.fromEntries(inventory.nodes.map(n=>[n.sourceBranchId,randomUUID()])),chatOwners:Object.fromEntries(inventory.nodes.flatMap(n=>n.chatRefs.map(ref=>[ref,n.sourceBranchId])))};
   bindings=reviewed[inventory.rootSourceBranchId]!;
  }else if(treeBindings!==undefined)throw new Error('Destination tree bindings require a tree manifest');
  if(pkg.runtimeData&&branchId)throw new Error('Runtime data requires a NEW workflow installation; existing owners cannot be overwritten');
  if(!fileSelections||typeof fileSelections!=='object'||Array.isArray(fileSelections))throw new Error('Invalid working folder destinations');
  const targetKeys=new Set(pkg.chats.flatMap(c=>c.agents.map(a=>JSON.stringify([c.ref,a.ref])))),paths:string[]=[];
  for(const [key,selection] of Object.entries(fileSelections)){
   if(!targetKeys.has(key)||!selection||typeof selection!=='object'||Array.isArray(selection)||Object.keys(selection).some(k=>!['workingFilesDestination','workingRootDestinations','workingFilesActivation','reviewedUserDataActivation','reviewedMetadataActivation','newManagedChatFolderName'].includes(k)))throw new Error('Invalid working folder destination target');
   if(selection.workingFilesDestination&&selection.workingRootDestinations)throw new Error('Choose one folder destination format');
   if(selection.newManagedChatFolderName!==undefined){
    if(typeof selection.newManagedChatFolderName!=='string'||! /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,79}$/u.test(selection.newManagedChatFolderName))throw new Error('Choose a safe NEW managed Chat folder name');
    const [chatRef,agentRef]=JSON.parse(key),group=pkg.chats.find(c=>c.ref===chatRef)!;
    if(group.agents.length>1){const combined=await composeBranchChat(group,this.engine!);if(combined.rootRef!==agentRef||!pkg.workingData&&Object.keys(fileSelections).some(k=>k!==key&&JSON.parse(k)[0]===chatRef))throw new Error('Choose grouped activation and recovery destinations on the first authored reporting root only');}
    if(selection.workingFilesActivation===undefined||selection.workingFilesActivation.sharedRoot!==undefined)throw new Error('Choose live activation, then confirm the actual created root in the staged review');
   }
   if(selection.reviewedMetadataActivation!==undefined)requireReviewedMetadataApplication(selection.reviewedMetadataActivation);
   if(selection.reviewedUserDataActivation!==undefined){
    validateReviewedUserDataActivation(selection.reviewedUserDataActivation);
    if(!pkg.workingData&&!selection.workingFilesActivation)throw new Error('Reviewed user-data activation requires fresh live working roots');
   }
   if(selection.workingFilesActivation!==undefined){
    const activation=selection.workingFilesActivation;
    if(!activation||typeof activation!=='object'||Array.isArray(activation)||Object.keys(activation).some(k=>k!=='sharedRoot')
      ||activation.sharedRoot!==undefined&&(typeof activation.sharedRoot!=='string'||!isAbsolute(activation.sharedRoot)))throw new Error('Invalid live working-root activation');
    if(!pkg.workingData&&!selection.workingFilesDestination&&!Object.keys(selection.workingRootDestinations??{}).length)throw new Error('Live activation requires separate NEW recovery destinations');
    if(activation.sharedRoot!==undefined)throw new Error('Shared root confirmation is accepted only after NEW managed Chat creation in the staged working-root review');
   }
   if(selection.workingRootDestinations&&(typeof selection.workingRootDestinations!=='object'||Array.isArray(selection.workingRootDestinations)))throw new Error('Invalid working roots');
   for(const path of [selection.workingFilesDestination,...Object.values(selection.workingRootDestinations??{})].filter(p=>p!==undefined)){
    if(typeof path!=='string'||!isAbsolute(path))throw new Error('Choose NEW absolute working folder destinations');const canonical=resolve(path);
    if(!pkg.workingData&&paths.some(p=>p===canonical||p.startsWith(canonical+sep)||canonical.startsWith(p+sep)))throw new Error('Working folder destinations must be distinct and cannot nest');paths.push(canonical);
   }
  }
  if(pkg.workingData)branchWorkingRootDestinations(pkg.workingData,fileSelections);
  const branch=branchId?this.branches.getBranch(branchId):undefined;
  if(branchId&&this.row('SELECT 1 FROM branches WHERE id=? AND deleting=1',branchId))throw new Error('Branch deletion is pending');
  if(branchId&&!branch)throw new Error('Branch unavailable');
  if(branchId&&memorySelection===undefined&&pkg.chats.some(c=>c.agents.some(a=>a.definition.memory?.some(m=>m.snapshot.chunks.length||m.snapshot.conflicts.length))))throw new Error('Memory-bearing workflow packages require fresh installation or explicit additive memory selections');
  if(memorySelection!==undefined&&(!branchId||pkg.mode!=='full'))throw new Error('Additive memory selection requires an existing workflow and full package');
  if(branchId&&this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')",branchId))throw new Error('Another update is still applying');
  if(!tree)this.validateImportFolders(pkg.definition,bindings,this.configurationFor(pkg,branchId),pkg.chats.length>0);
  for(const chat of (tree?[]:pkg.chats))for(const agent of chat.agents)this.engine.validateAgent(agent.definition,bindings.engines??pkg.engines??{});
  for(const chat of pkg.chats)if(chat.agents.length>1&&chat.agents.some(a=>fileSelections[JSON.stringify([chat.ref,a.ref])]?.newManagedChatFolderName))this.engine.validateAgent(await composeBranchChat(chat,this.engine!),tree?tree.bindings[tree.chatOwners[chat.ref]!]!.engines??pkg.definitionTree!.nodes.find(n=>n.sourceBranchId===tree.chatOwners[chat.ref])!.engines??{}:bindings.engines??pkg.engines??{});
  if(branchId&&branch){for(const c of this.rows("SELECT id,project_id FROM conversations WHERE branch_id=? AND branch_execution_id IS NULL AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r WHERE r.local_id=conversations.id AND r.state!='active')",branchId)){this.identity(branchId,c.id);for(const a of this.store.listAgents(c.project_id))if(a.conversationId===c.id)this.identity(branchId,c.id,a.id);}}
  const existing=branchId?this.rows("SELECT * FROM branch_installation_resources WHERE branch_id=? AND state='active'",branchId):[];
  if(memorySelection!==undefined&&existing.some(r=>r.package_id!==pkg.packageId))throw new Error('Additive memory update requires the same installed package identity');
  let memoryUpdate:ReturnType<BranchInstallationService['rolePlan']>['memoryUpdate'];
  if(memorySelection!==undefined){
   const chosen=selectBranchMemory(pkg,memorySelection,existing as Array<{chat_ref:string;agent_ref:string}>),destination=await this.memoryInventory(branchId!);
   memoryUpdate={review:{...chosen,destination},hash:createHash('sha256').update(stableJson(destination)).digest('hex')};
   for(const c of pkg.chats)for(const a of c.agents){const old=existing.find(r=>r.chat_ref===c.ref&&r.agent_ref===a.ref);if(old)a.definition.agents[0]!.managementPermissions=this.store.getAgent(old.local_id)!.managementPermissions;}
  }
  const keys=new Set<string>(),operations:BranchInstallationOperationDto[]=[];
  if(pkg.workingData){
   const captured=pkg.workingData,roots=[...new Set(captured.package.agents.map(node=>node.workingRootRef??node.ref))];
   if(Object.values(captured.owners).some(owner=>existing.some(resource=>resource.package_id===pkg.packageId&&resource.chat_ref===owner.chatRef&&resource.agent_ref===owner.agentRef)))throw new Error('Captured working data requires new destination Agents; existing folders are never overwritten');
   operations.push({kind:'retain-content',resource:'Complete working-folder closure',label:'Restore each captured physical root once; preserve separate Chat history and memory owners',after:{workingDataSha256:captured.sha256,roots:roots.map(ref=>({ref,owners:captured.package.agents.filter(node=>(node.workingRootRef??node.ref)===ref).map(node=>captured.owners[node.ref]),destination:branchWorkingRootDestinations(captured,fileSelections)[ref]})),nesting:captured.package.workingRootNesting??[]}});
  }

  if(pkg.executionTree)operations.push({kind:'retain-private-runtime-tree',resource:'Execution owners and Call ancestry',label:'Review every private fact, supported held frontier, original Call edge and evidence-only leaf. No acceptance or dispatch.',after:{data:pkg.executionTree,frontiers:tree!.runtime!.frontiers}});
  if(tree)operations.push({kind:'install-definition-tree',resource:'Branch dependency closure',label:'Review every definition, destination binding and final Chat owner. All workflows and triggers remain disabled; no execution authority.',after:{inventory:pkg.definitionTree,bindings:tree.bindings,chatOwners:tree.chatOwners}});
  if(pkg.runtimeData)operations.push({kind:'retain-private-runtime-data',resource:'Executions and checkpoints',label:'Review every private fact. Recreate fresh held data owners and execution Chats; no source process, grant, lease or dispatch is adopted. Secrets must be reentered.',after:pkg.runtimeData});
  for(const [key,selection] of Object.entries(fileSelections)){
   const [chatRef,agentRef]=JSON.parse(key) as string[];
   if(selection.newManagedChatFolderName&&existing.some(r=>r.package_id===pkg.packageId&&r.chat_ref===chatRef))throw new Error('Choose a NEW installation Chat for managed live activation');
   if(existing.some(r=>r.package_id===pkg.packageId&&r.chat_ref===chatRef&&r.agent_ref===agentRef))throw new Error('Existing Agents retain their working roots; choose a new Agent for imported folder content');
   const grouped=selection.newManagedChatFolderName&&pkg.chats.find(c=>c.ref===chatRef)!.agents.length>1?await composeBranchChat(pkg.chats.find(c=>c.ref===chatRef)!,this.engine!):undefined;
   const metadataWorkingRootRefs=grouped?.agents.flatMap(node=>{
    if(!node.workingFolder||!node.workingRootRef)return [];
    const original=node.workingFiles?.find(file=>file.path==='.ponderosa-portable-review/user-data.json'),artifact=node.artifacts?.find(artifact=>artifact.ref===original?.artifactRef);
    return artifact&&parseReviewedUserData(Buffer.from(artifact.dataBase64,'base64')).filesystemMetadata?[node.workingRootRef]:[];
   });
   operations.push({kind:'retain-content',resource:'Working folder',label:selection.workingFilesActivation!==undefined?'Retain NEW recovery copies and activate fresh locally owned working roots':'Retain NEW recovery copies only',after:{target:key,...selection,...(grouped?{groupedAgentRefs:pkg.chats.find(c=>c.ref===chatRef)!.agents.map(a=>a.ref),workingRootRefs:[...new Set(grouped.agents.flatMap(a=>a.workingRootRef?[a.workingRootRef]:[]))],metadataWorkingRootRefs:[...new Set(metadataWorkingRootRefs)]}:{})}});
  }
  const compare=(resource:string,label:string,before:unknown,after:unknown)=>{if(stableJson(before??null)!==stableJson(after??null))operations.push({kind:'change',resource,label,before:before??null,after:after??null});};
  for(const c of pkg.chats){const ownNode=pkg.definitionTree?.nodes.find(n=>n.chatRefs.includes(c.ref)),ownBindings=ownNode&&tree?tree.bindings[ownNode.sourceBranchId]!:bindings;for(const a of [{ref:'',title:c.title},...c.agents.map(a=>({ref:a.ref,title:a.definition.agents[0]!.title}))]){
    const key=stableJson([pkg.packageId,c.ref,a.ref]);keys.add(key);const old=existing.find(r=>r.package_id===pkg.packageId&&r.chat_ref===c.ref&&r.agent_ref===a.ref);
    operations.push({kind:old?'preserve-and-update':'create',resource:a.ref?'Agent':'Chat',label:a.title});
    if(a.ref){const node=c.agents.find(n=>n.ref===a.ref)!.definition.agents[0]!;
     operations.push({kind:'apply-settings',resource:'Agent',label:`${a.title}: Engine ${ownBindings.engines?.[node.engine]??ownNode?.engines?.[node.engine]??pkg.engines?.[node.engine]??node.engine}; model ${node.model??'default'}; reasoning ${node.effort??'default'}; automatic descendant deletion ${node.managementPermissions.allowAutomaticDescendantDeletion?'enabled':'disabled'}; automatic reorganization ${node.managementPermissions.allowAutomaticDescendantReorganization?'enabled':'disabled'}`});
     if(old){const previous=this.store.getAgent(old.local_id);compare('Agent settings',a.title,previous?{title:previous.title,engine:previous.activeEngine,model:previous.model,effort:previous.effort,managementPermissions:previous.managementPermissions}:null,{title:node.title,engine:ownBindings.engines?.[node.engine]??ownNode?.engines?.[node.engine]??pkg.engines?.[node.engine]??node.engine,model:node.model,effort:node.effort,managementPermissions:node.managementPermissions});}
     if(old)operations.push({kind:'preserve-context',resource:'Agent',label:`${a.title}: existing history and opening instructions remain; incoming history does not replace them`});
    }else{const previous=old?this.store.getConversation(old.local_id):undefined;compare('Chat instructions',c.title,previous?{title:previous.title,instructions:previous.instructions??''}:null,{title:c.title,instructions:c.instructions??''});}
  }}
  if(memoryUpdate)operations.push({kind:'preserve-context',resource:'Memory',label:'Existing Agent memory and destination permissions remain; only selected additions are imported',before:memoryUpdate.review.destination,after:memoryUpdate.review.incoming});
  for(const old of existing)if(!keys.has(stableJson([old.package_id,old.chat_ref,old.agent_ref])))operations.push({kind:'remove-after-active-executions-drain',resource:old.agent_ref?'Agent':'Chat',label:old.agent_ref?this.store.getAgent(old.local_id)?.title??old.agent_ref:this.store.getConversation(old.local_id)?.title??old.chat_ref});
  for(const resource of ['Workflow and scripts','Primary trigger','Parameter definitions','Branch dependencies','Organization relationships','Execution limits'])operations.push({kind:branch?'replace':'create',resource,label:resource});
  const previousDefinition=branch?.versionId?this.branches.version(branch.id,branch.versionId)?.definition:undefined;
  for(const change of branchDefinitionChanges(previousDefinition,pkg.definition))operations.push({...change,label:change.ref});
  const logicalAgent=(id:string)=>{const resource=existing.find(r=>r.local_id===id&&r.agent_ref);return resource?{chatRef:resource.chat_ref,agentRef:resource.agent_ref}:null;};
  const oldBindings=branch?this.branches.localConfiguration(branch.id):undefined;
  compare('Local bindings','Directories, Engines, called Branches and primary trigger',oldBindings?{...oldBindings,agents:Object.fromEntries(Object.entries(oldBindings.agents).map(([ref,id])=>[ref,logicalAgent(id)]))}:undefined,{...bindings,agents:pkg.agentBindings,triggers:bindings.triggers??pkg.triggers,engines:bindings.engines??pkg.engines});
  compare('Execution limits','Applied to new executions',branch?this.branches.configuration(branch.id).limits:undefined,pkg.limits);
  compare('Parameter values','Normal local configuration',branch?this.branches.configuration(branch.id).parameters:undefined,this.configurationFor(pkg,branchId).parameters);
  compare('Organization relationships','Exact logical Agent and manager identities',existing.filter(r=>r.agent_ref).sort((a,b)=>`${a.chat_ref}:${a.agent_ref}`.localeCompare(`${b.chat_ref}:${b.agent_ref}`)).map(r=>({chat:r.chat_ref,agent:r.agent_ref,manager:logicalAgent(this.store.getAgent(r.local_id)?.managerAgentId??'')?.agentRef??null})),pkg.chats.flatMap(c=>c.agents.map(a=>({chat:c.ref,agent:a.ref,manager:a.managerRef??null}))).sort((a,b)=>`${a.chat}:${a.agent}`.localeCompare(`${b.chat}:${b.agent}`)));
  const fullImportAgents:import('@ponderosa/core').BranchFullImportAgentReviewDto[]|undefined=pkg.mode==='full'?pkg.chats.flatMap(c=>c.agents.flatMap(a=>{
   const old=existing.find(r=>r.package_id===pkg.packageId&&r.chat_ref===c.ref&&r.agent_ref===a.ref);if(old)return [];
   const node=a.definition.agents[0]!,instructions=node.initialInstructions??'',history=node.history??[],artifacts=node.artifacts??[];
   const multipart=(node.workingFiles??[]).filter(file=>file.parts);
   const partRefs=new Set(multipart.flatMap(file=>file.parts!.refs));
   const items=[...artifacts.filter(item=>!partRefs.has(item.ref)).map(item=>({name:item.path,kind:item.kind,mediaType:item.mediaType??'application/octet-stream',bytes:portableArtifactByteLength(item)})),...multipart.map(file=>({name:file.path,kind:'working file',mediaType:'application/octet-stream',bytes:file.parts!.byteLength}))];
   const carrier=pkg.workingData?.package.agents.find(candidate=>pkg.workingData?.owners[candidate.ref]?.chatRef===c.ref&&pkg.workingData?.owners[candidate.ref]?.agentRef===a.ref);
   for(const file of carrier?.workingFiles??[]){
    const original=carrier?.artifacts?.find(item=>item.ref===file.artifactRef);
    if(!original)throw new Error("Missing working original in import review");
    items.push({name:file.path,kind:"working file",mediaType:"application/octet-stream",bytes:file.parts?.byteLength??portableArtifactByteLength(original)});
   }
   const roles={user:0,assistant:0,system:0};for(const message of history)roles[message.role]++;
   return [{chat:c.title,agent:node.title,mode:a.definition.mode==='full'?'full':'template' as const,initialInstructions:{bytes:Buffer.byteLength(instructions),...(instructions?{preview:instructions.slice(0,2000)}:{}),truncated:instructions.length>2000},history:{messages:history.length,bytes:history.reduce((n,m)=>n+Buffer.byteLength(m.text),0),roles},artifacts:{count:items.length,bytes:items.reduce((n,item)=>n+item.bytes,0),items}}];
  })):undefined;
  const fullImportReview=pkg.mode==='full'?{mode:'full' as const,warning:'Full import adds the listed opening instructions and conversation history to each new Agent context and writes the listed files into managed Branch storage. Imported context may affect future model responses. Review every Agent before continuing.',agents:fullImportAgents!}:undefined;
  const targets=pkg.outputRoles?.map(role=>({ref:JSON.stringify([role.chatRef,role.agentRef]),output:role.output,speaker:role.speaker}));
  const roleBinding=tree?createHash('sha256').update(stableJson({binding:this.roleBinding(pkg,bindings,branchId),tree})).digest('hex'):this.roleBinding(pkg,bindings,branchId);
  const mapping=Object.fromEntries(existing.filter(r=>r.package_id===pkg.packageId&&r.agent_ref).map(r=>[JSON.stringify([r.chat_ref,r.agent_ref]),r.local_id]));
  const outputRoleReview=targets?.length?this.outputApps?.reviewImport(targets,roleBinding,true,mapping):undefined;
  if(targets?.length&&!outputRoleReview)throw new Error('Output role service unavailable');
  if(targets)for(const target of targets)operations.push({kind:'change',resource:'Output role',label:target.ref,before:this.outputApps?.portableRoles(mapping[target.ref]?[mapping[target.ref]]:[]),after:target});
  const packageJson=stableJson(pkg),bindingsJson=stableJson(bindings),previewJson=stableJson(tree||outputRoleReview||memoryUpdate||Object.keys(fileSelections).length?{...(tree?{tree}:{}),...(Object.keys(fileSelections).length?{fileSelections}:{}),...(outputRoleReview?{review:outputRoleReview,binding:roleBinding}:{}),...(memoryUpdate?{memoryUpdate}:{}),operations}:operations);this.assertPlanCapacity(branchId,Buffer.byteLength(packageJson)+Buffer.byteLength(bindingsJson)+Buffer.byteLength(previewJson));
  const id=randomUUID(),createdAt=new Date().toISOString();this.run("INSERT INTO branch_installation_plans(id,branch_id,expected_version_id,expected_configuration_revision,package_json,bindings_json,preview_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",id,branchId??null,branch?.versionId??null,branchId?this.row('SELECT configuration_revision FROM branches WHERE id=?',branchId)!.configuration_revision:null,packageJson,bindingsJson,previewJson,createdAt,createdAt);
  if(branchId)this.run('UPDATE branch_installation_plans SET expected_resources_hash=? WHERE id=?',this.resourceRevision(branchId),id);
  return {id,operations,...(tree?{definitionTreeReview:{manifestSha256:pkg.definitionTree!.sha256,reviewSha256:tree.reviewSha256,branches:pkg.definitionTree!.nodes.length,bindings:tree.bindings}}:{}),...(pkg.executionTree?{runtimeDataReview:{manifestSha256:pkg.executionTree.sha256,owners:Object.values(pkg.executionTree.branches).reduce((n,b)=>n+b.owners.length,0),facts:Object.values(pkg.executionTree.branches).flatMap(b=>b.owners).reduce((n,o)=>n+o.facts.length,0),disposition:'held' as const,currentAuthority:false as const}}:pkg.runtimeData?{runtimeDataReview:{manifestSha256:pkg.runtimeData.sha256,owners:pkg.runtimeData.owners.length,facts:pkg.runtimeData.owners.reduce((n,o)=>n+o.facts.length,0),disposition:'held' as const,currentAuthority:false as const}}:{}),...(memoryUpdate?{memoryUpdateReview:memoryUpdate.review}:{}),...(outputRoleReview?{outputRoleReview}:{}),...(fullImportReview?{fullImportReview}:{})};
 }
 runtimeImportFacts(planId:string,input:{manifestSha256:string;sourceBranchId:string;path:string[];selection?:{ownerId:string;kind:string;key:string}}){
  const plan=this.row('SELECT package_json,branch_id,state FROM branch_installation_plans WHERE id=?',planId);
  if(!plan)throw Error('Saved installation preview unavailable');
  const pkg=JSON.parse(plan.package_json),saved=plan.state==='completed'&&plan.branch_id?this.runtimeData(planId,plan.branch_id):undefined;
  const runtime=saved?.data??(pkg.executionTree??pkg.runtimeData),tree=runtime?.schema==='ponderosa.branch-runtime-tree.v1';
  if(plan.state==='completed'&&(!saved||!this.branches.getBranch(plan.branch_id)))throw Error('Saved runtime destination unavailable');
  if(!runtime||runtime.sha256!==input.manifestSha256)throw Error('Saved runtime manifest differs');
  const data=tree?runtime.branches[input.sourceBranchId]:runtime;
  if(!data||data.sourceBranchId!==input.sourceBranchId)throw Error('Saved runtime Branch differs');
  return {manifestSha256:runtime.sha256,...readRuntimeImportFacts(data,input.path,input.selection,tree)};
 }
 runtimeData(planId:string,branchId:string){return this.branches.runtimeTreeData(planId,branchId)??this.branches.runtimeData(planId,branchId);}
 async resolveAccess(id:string,chatRef:string,agentRef:string,choice:AccessChoice){
  if(!choice||!['keep_destination','use_source'].includes(choice.action)||typeof choice.reviewSha256!=='string'||!/^[a-f0-9]{64}$/.test(choice.reviewSha256))throw new Error('Invalid access settings review');
  const plan=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);
  if(!plan||plan.state!=='applying'||!this.engine)throw new Error('Installation access review unavailable');
  const pending=this.rolePlan(plan).pendingAccess;
  if(!pending||pending.chatRef!==chatRef||pending.agentRef!==agentRef)throw new Error('Installation access review changed');
  const pkg=this.validate(JSON.parse(plan.package_json)),agent=pkg.chats.find(c=>c.ref===chatRef)?.agents.find(a=>a.ref===agentRef);
  if(!agent)throw new Error('Installation Agent unavailable');
  const group=pkg.chats.find(c=>c.ref===chatRef)!;
  const definition=pending.agentRefs?await composeBranchChat(group,this.engine!):agent.definition;
  if(pending.agentRefs&&stableJson(pending.agentRefs)!==stableJson(definition.agents.map(a=>a.ref)))throw new Error('Grouped access review identity changed');
  if(choice.agentActions!==undefined){
   const required=definition.agents.filter(a=>a.accessSettings).map(a=>a.ref).sort();
   if(!choice.agentActions||typeof choice.agentActions!=='object'||Array.isArray(choice.agentActions)||stableJson(Object.keys(choice.agentActions).sort())!==stableJson(required)||Object.values(choice.agentActions).some(action=>!['keep_destination','use_source'].includes(action)))throw new Error('Choose access settings for every reviewed source Agent');
  }
  const review=await this.engine.reviewAccess(definition,pending.chatId,pkg.workingData?undefined:this.rolePlan(plan).fileSelections?.[JSON.stringify([chatRef,agentRef])]);
  this.store.sqlite.transaction(()=>{
   const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);
   if(!current||current.state!=='applying')throw new Error('Installation access review unavailable');
   const state=this.rolePlan(current);
   if(stableJson(state.pendingAccess)!==stableJson(pending))throw new Error('Installation access review changed');
   if(review.reviewSha256!==choice.reviewSha256||pending.review.reviewSha256!==choice.reviewSha256){
    this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...state,pendingAccess:{...pending,review}}),id);return;
   }
   const {pendingAccess,...rest}=state;
   this.run('UPDATE branch_installation_plans SET preview_json=?,error=NULL,next_attempt_at=NULL WHERE id=?',stableJson({...rest,accessChoices:{...state.accessChoices,[JSON.stringify([chatRef,agentRef])]:choice}}),id);
  })();
  const result=this.status(id)!;
  if(result.accessSettingsReview)throw new Error('Access settings changed. Review the current source and destination again.');
  return result;
 }
 private async importAccess(plan:Row,chatRef:string,agentRef:string,chatId:string,pkg:AgentPortablePackageDto):Promise<AccessChoice|undefined>{
  const selection=(JSON.parse(plan.package_json) as InstalledBranchPackage).workingData?undefined:this.rolePlan(plan).fileSelections?.[JSON.stringify([chatRef,agentRef])];
  if(!selection?.reviewedUserDataActivation&&!selection?.reviewedMetadataActivation&&!pkg.agents.some(node=>node.accessSettings?.restrictedCapabilityIds.length))return;
  const review=await this.engine!.reviewAccess(pkg,chatId,selection);
  this.ensureApplying(plan.id,plan.branch_id);
  const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!,state=this.rolePlan(current),choice=state.accessChoices?.[JSON.stringify([chatRef,agentRef])];
  if(choice?.reviewSha256===review.reviewSha256)return choice;
  this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...state,pendingAccess:{chatRef,agentRef,chatId,review,...(pkg.agents.length>1?{agentRefs:pkg.agents.map(a=>a.ref)}:{})}}),plan.id);
  throw new Error('Review imported Agent restrictions and destination access before continuing');
 }
 async cancel(id:string):Promise<{branchId?:string;state:string;error?:string}>{
  let plan=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);
  if(!plan)throw new Error('Installation update unavailable');
  if(this.rolePlan(plan).published)throw new Error('Import resources are already committed; finish output-role recovery before stopping');
  if(['completed','canceled'].includes(plan.state))return {branchId:plan.branch_id??undefined,state:plan.state,...(plan.error?{error:plan.error}:{})};
  if(plan.state!=='applying'&&plan.state!=='canceling')throw new Error('Only an applying update can be stopped');
  if(plan.state==='applying')this.run("UPDATE branch_installation_plans SET state='canceling',error=?,next_attempt_at=NULL,updated_at=? WHERE id=?",'Stopping update and restoring prior resource state',new Date().toISOString(),id);
  this.activeImports.get(id)?.abort(new Error('Installation update was stopped'));
  if(this.pending)void this.tick().then(()=>this.tick()).catch(()=>undefined);
  else await this.tick();
  plan=this.row('SELECT branch_id,state,error FROM branch_installation_plans WHERE id=?',id)!;
  return {branchId:plan.branch_id??undefined,state:plan.state,...(plan.error?{error:plan.error}:{})};
 }
 async delete(branchId:string,admit?:()=>void):Promise<{deleted:boolean;pending:boolean}>{
  const admitted=this.store.sqlite.transaction(()=>{
   if(!this.branches.getBranch(branchId)){
    if(admit)throw Object.assign(new Error('Reviewed workflow is already absent and has no matching deletion receipt.'),{statusCode:404});
    return false;
   }
   admit?.();
   // A root deletion must not retire resources owned by another Branch,
   // even when the saved tree metadata is incomplete.
   for(const plan of this.rows("SELECT * FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')",branchId)){
    const state=this.rolePlan(plan),otherOwner=this.row("SELECT 1 FROM branch_installation_resources WHERE staging_plan_id=? AND branch_id!=? AND state IN ('staging','active','retiring') LIMIT 1",plan.id,branchId);
    if(otherOwner)throw new Error('Finish Output role recovery before deleting a published Branch tree');
    if(state.published){
     const pkg=JSON.parse(plan.package_json),tree=state.tree,receipt=state.treeReceipt;
     if(pkg.definitionTree||tree||receipt){
      const map=tree?.branchMap,ids=map&&typeof map==='object'&&!Array.isArray(map)?Object.values(map):[];
      if(!receipt||!map||stableJson(map)!==stableJson(receipt.branchMap)||ids.length!==1||ids[0]!==branchId)throw new Error('Finish Output role recovery before deleting a published Branch tree');
     }
    }
   }
   this.branches.beginDeletion(branchId);
   for(const plan of this.rows("SELECT id FROM branch_installation_plans WHERE branch_id=? AND state='applying'",branchId))this.run("UPDATE branch_installation_plans SET state='canceling',error=?,next_attempt_at=NULL,updated_at=? WHERE id=?",'Branch deletion stopped this update',new Date().toISOString(),plan.id);
   for(const plan of this.rows("SELECT id,state,error FROM branch_installation_plans WHERE branch_id=? AND state NOT IN ('applying','canceling')",branchId))this.compactPlan(plan.id,plan.state==='preview'?'expired':plan.state,plan.state==='preview'?'Branch deletion invalidated this preview':plan.error??undefined);
   if(!this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state='canceling'",branchId))for(const c of this.rows('SELECT id FROM conversations WHERE branch_id=?',branchId)){const identity=this.identity(branchId,c.id);this.run("UPDATE branch_installation_resources SET state='retiring' WHERE branch_id=? AND package_id=? AND chat_ref=?",branchId,identity.packageId,identity.chatRef);}
   return true;
  }).immediate();
  if(!admitted)return {deleted:true,pending:false};
  this.settleNotifications?.(branchId);
  this.activeImports.forEach((controller,id)=>{if(this.row('SELECT branch_id FROM branch_installation_plans WHERE id=?',id)?.branch_id===branchId)controller.abort(new Error('Branch deletion stopped this update'));});
  if(this.pending)void this.tick().then(()=>this.tick()).catch(()=>undefined);
  else await this.tick();
  return {deleted:!this.branches.getBranch(branchId),pending:Boolean(this.branches.getBranch(branchId))};
 }
 reviewPublishedRoles(id:string){const plan=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);if(!plan||plan.state!=='applying')throw new Error('Committed import unavailable');const state=this.rolePlan(plan);if(!state.published||!state.review)throw new Error('Import has no pending role finalization');return this.outputApps!.reReviewImport(state.review.id,state.binding!,id,state.mapping!);}
 async confirm(id:string,acknowledgeFullImport=false,outputRoleReviewId?:string,acknowledgeMemoryUpdate=false,acknowledgeRuntimeDataSha256?:string,acknowledgeDefinitionTreeSha256?:string):Promise<{branchId:string;state:string;error?:string;runtimeDataReceipt?:import('@ponderosa/core').BranchRuntimeDataReceipt;definitionTreeReceipt?:import('@ponderosa/core').BranchDefinitionTreeReceipt;runtimeTreeReceipt?:import('@ponderosa/core').BranchRuntimeTreeReceipt}>{
  const captured=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);if(!captured)throw new Error('Update preview unavailable');
  let plan=captured;
  if(plan.state==='completed')return {branchId:plan.branch_id,state:plan.state,runtimeTreeReceipt:this.status(id)?.runtimeTreeReceipt,definitionTreeReceipt:this.status(id)?.definitionTreeReceipt,runtimeDataReceipt:this.status(id)?.runtimeDataReceipt};
  if(plan.state!=='preview'&&plan.state!=='applying')throw new Error('Update preview is no longer available; review the package again');
  const incoming=JSON.parse(plan.package_json) as InstalledBranchPackage,runtimeData=incoming.runtimeData;
  if(plan.state==='preview'&&incoming.definitionTree&&acknowledgeDefinitionTreeSha256!==this.rolePlan(plan).tree?.reviewSha256)throw new Error('Acknowledge the exact Branch definition inventory and every destination binding');
  if(plan.state==='preview'&&incoming.executionTree&&acknowledgeRuntimeDataSha256!==incoming.executionTree.sha256)throw new Error('Acknowledge every private runtime tree fact');
  if(plan.state==='preview'&&runtimeData&&acknowledgeRuntimeDataSha256!==runtimeData.sha256)throw new Error('Review every runtime fact and acknowledge the exact runtime manifest hash');
  if(plan.state==='preview'&&(JSON.parse(plan.package_json) as InstalledBranchPackage).mode==='full'&&!acknowledgeFullImport)throw new Error('Explicit acknowledgement is required to import full Agent context and files');
  if(plan.state==='preview'&&this.rolePlan(plan).memoryUpdate&&!acknowledgeMemoryUpdate)throw new Error('Explicit acknowledgement is required for reviewed additive memory');
  if(plan.state==='preview')await this.checkMemory(plan);
  // Inventory IO must not let a delayed confirmation revive a stopped or expired plan.
  this.maintainPlans();
  const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);if(!current)throw new Error('Update preview unavailable');
  plan=current;
  if(plan.state==='completed')return {branchId:plan.branch_id,state:plan.state,runtimeTreeReceipt:this.status(id)?.runtimeTreeReceipt,definitionTreeReceipt:this.status(id)?.definitionTreeReceipt,runtimeDataReceipt:this.status(id)?.runtimeDataReceipt};
  if(plan.state!=='preview'&&plan.state!=='applying')throw new Error('Update preview is no longer available; review the package again');
  let roleState=this.rolePlan(plan);
  if(outputRoleReviewId){if(!roleState.published||!roleState.review)throw new Error('No committed role outcome to review');this.outputApps!.claimImport(outputRoleReviewId,roleState.binding!,plan.id);const old=roleState.review.id;roleState={...roleState,review:this.outputApps!.checkImport(outputRoleReviewId,roleState.binding!,plan.id).review};this.run('UPDATE branch_installation_plans SET preview_json=?,next_attempt_at=NULL,error=NULL WHERE id=?',stableJson(roleState),plan.id);this.outputApps!.abandonReview(old);}
  if(roleState.review)this.outputApps!.claimImport(roleState.review.id,roleState.binding!,plan.id);
  if(plan.state==='preview')this.store.sqlite.transaction(()=>{
   const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id);
   if(!current||current.state!=='preview')throw new Error('Update preview is no longer available; review the package again');
   plan=current;
   if(plan.branch_id&&this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state='applying' AND id!=?",plan.branch_id,id))throw new Error('Another update is still applying');
   if(plan.branch_id&&this.row('SELECT 1 FROM branches WHERE id=? AND deleting=1',plan.branch_id))throw new Error('Branch deletion is pending');
   if(plan.branch_id&&plan.expected_resources_hash!==this.resourceRevision(plan.branch_id))throw new Error('Chats or Agent settings changed; review a new preview');
   if(plan.branch_id){const b=this.branches.getBranch(plan.branch_id);if(!b||b.versionId!==plan.expected_version_id||this.row('SELECT configuration_revision FROM branches WHERE id=?',plan.branch_id)!.configuration_revision!==plan.expected_configuration_revision)throw new Error('Branch changed; review a new preview');}
   else {const pkg=JSON.parse(plan.package_json),tree=this.rolePlan(plan).tree;if(tree){const fresh=tree.branchMap[pkg.definitionTree.rootSourceBranchId]!;this.branches.reserveInstallationBranch(fresh,pkg.definition.name);plan.branch_id=fresh;}else plan.branch_id=this.branches.create(pkg.definition.name,`installation-${id}`).id;this.run('UPDATE branch_installation_plans SET branch_id=? WHERE id=?',plan.branch_id,id);}
   if(this.store.sqlite.prepare("UPDATE branch_installation_plans SET state='applying',error=NULL,next_attempt_at=NULL,updated_at=? WHERE id=? AND state='preview'").run(new Date().toISOString(),id).changes!==1)throw new Error('Update preview is no longer available; review the package again');
  })();
  await this.tick();const next=this.row('SELECT * FROM branch_installation_plans WHERE id=?',id)!;return {branchId:next.branch_id,state:next.state,runtimeTreeReceipt:this.status(id)?.runtimeTreeReceipt,definitionTreeReceipt:this.status(id)?.definitionTreeReceipt,runtimeDataReceipt:this.status(id)?.runtimeDataReceipt,...(next.error?{error:next.error}:{})};
 }
 async tick():Promise<void>{if(this.stopped)return;if(this.pending)return this.pending;this.pending=this.work();try{await this.pending}finally{this.pending=undefined;}}
  activeOperationCount():number{return Number(Boolean(this.pending));}
 requestStop():void{
  this.stopped=true;
  for(const controller of this.activeImports.values())controller.abort(new Error('Branch workflow shutdown interrupted package import'));
 }
 async stop():Promise<void>{
  this.requestStop();
  if(this.pending)await this.pending;
 }
 private async work():Promise<void>{
  // Recover the visibility notification before completed plan receipts can be pruned.
  let canPrunePlans=Boolean(this.outputApps);
  try{this.outputApps?.reconcileCompletedImports();}catch{canPrunePlans=false;}
  const now=new Date();if(canPrunePlans)this.maintainPlans(now);
  // Deletion fences request cancellation first so external canonical writes are compensated before receipts compact.
  for(const b of this.rows('SELECT id FROM branches WHERE deleting=1'))this.store.sqlite.transaction(()=>{
   for(const plan of this.rows("SELECT id FROM branch_installation_plans WHERE branch_id=? AND state='applying'",b.id))this.run("UPDATE branch_installation_plans SET state='canceling',error=?,next_attempt_at=NULL,updated_at=? WHERE id=?",'Branch deletion stopped this update',now.toISOString(),plan.id);
   this.activeImports.forEach((controller,id)=>{if(this.row('SELECT branch_id FROM branch_installation_plans WHERE id=?',id)?.branch_id===b.id)controller.abort(new Error('Branch deletion stopped this update'));});
   if(!this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state IN ('applying','canceling')",b.id))for(const c of this.rows('SELECT id FROM conversations WHERE branch_id=?',b.id)){const identity=this.identity(b.id,c.id);this.run("UPDATE branch_installation_resources SET state='retiring' WHERE branch_id=? AND package_id=? AND chat_ref=?",b.id,identity.packageId,identity.chatRef);}
  })();
  for(const plan of this.rows("SELECT * FROM branch_installation_plans WHERE state='canceling' ORDER BY updated_at,created_at"))try{
   this.compensate(plan.id);
   if(plan.branch_id)this.stopStaging(plan.branch_id);
  }catch(error){this.run('UPDATE branch_installation_plans SET error=?,updated_at=? WHERE id=?','Restoring the prior resource state remains pending: '+(error as Error).message,new Date().toISOString(),plan.id);}
  for(const prior of this.rows("SELECT * FROM branch_installation_plans WHERE state='applying' AND json_extract(preview_json,'$.workingDataApplication.state')='applying'")){
   if(this.activeImports.has(prior.id))continue;
   const state=this.rolePlan(prior),receipt=state.workingDataApplication!;
   // Only a clean crash at the exact write-ahead reservation can restart.
   // Any recorded failure or later phase remains held for inspection.
   if(receipt.phase==='reserved' && !prior.error && !prior.next_attempt_at)continue;
   const message=receipt.phase==='reserved'&&RESERVED_PHYSICAL_HOLDS.has(prior.error)
    ? prior.error
    : 'A prior working-folder restoration stopped before a completion receipt. Partial folders and original artifacts are retained; inspect the exact receipt without replay.';
   this.run('UPDATE branch_installation_plans SET preview_json=?,error=?,next_attempt_at=NULL WHERE id=?',stableJson({...state,workingDataApplication:{...receipt,state:'incomplete',error:{message,code:'ERR_INTERRUPTED_WORKING_DATA',partialStatePossible:true}}}),message,prior.id);
  }
  if(this.engine)for(const plan of this.rows(`SELECT * FROM branch_installation_plans WHERE state='applying' AND ${BRANCH_INSTALLATION_RETRY_READY_SQL} AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY COALESCE(next_attempt_at,created_at),created_at LIMIT 1`,now.toISOString()))try{
   const retained=this.retainedImportWorkingFiles(plan.id);if(retained)throw new BranchWorkingDataHeldError(retained);
   await this.apply(plan);
  }catch(error){
   if(error instanceof InstallationStoppedError||this.planState(plan.id)!=='applying')continue;
   const retained=this.retainedImportWorkingFiles(plan.id);
   if(retained){this.run('UPDATE branch_installation_plans SET error=?,next_attempt_at=?,updated_at=? WHERE id=?',retained,BRANCH_INSTALLATION_HOLD_UNTIL,new Date().toISOString(),plan.id);continue;}
   if(error instanceof Error&&isMemoryCleanupHold(error)){this.run('UPDATE branch_installation_plans SET error=?,next_attempt_at=?,updated_at=? WHERE id=?',error.message,BRANCH_INSTALLATION_HOLD_UNTIL,new Date().toISOString(),plan.id);continue;}
   if(error instanceof BranchWorkingDataHeldError){this.run('UPDATE branch_installation_plans SET error=?,next_attempt_at=?,updated_at=? WHERE id=?',error.message,BRANCH_INSTALLATION_HOLD_UNTIL,new Date().toISOString(),plan.id);continue;}

   if((error as import('./routes/agent-packages.js').BranchPackageImportError).accessSettingsReview){const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!;const state=this.rolePlan(current);this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...state,accessChoices:{}}),plan.id);}
   const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id);
   if(current&&this.rolePlan(current).published&&(error instanceof InstallationConflictError||(error as {statusCode?:number}).statusCode===409)){
    this.run('UPDATE branch_installation_plans SET error=?,next_attempt_at=?,updated_at=? WHERE id=?',(error as Error).message,BRANCH_INSTALLATION_HOLD_UNTIL,new Date().toISOString(),plan.id);continue;
   }
   if(error instanceof InstallationConflictError){if(plan.branch_id)this.stopStaging(plan.branch_id);this.compactPlan(plan.id,'review_required',error.message);continue;}
   const attempt=(plan.attempt_count??0)+1,delay=Math.min(60_000,1000*2**Math.min(attempt-1,6));
   this.run('UPDATE branch_installation_plans SET error=?,attempt_count=?,next_attempt_at=?,updated_at=? WHERE id=?',(error as Error).message,attempt,new Date(now.getTime()+delay).toISOString(),now.toISOString(),plan.id);
  }
  for(const r of this.rows(`SELECT r.rowid position,r.*,chat.local_id chat_id FROM branch_installation_resources r JOIN branch_installation_resources chat ON chat.branch_id=r.branch_id AND chat.package_id=r.package_id AND chat.chat_ref=r.chat_ref AND chat.agent_ref='' WHERE r.state='retiring' AND r.agent_ref!='' AND chat.state IN ('active','retiring') AND NOT EXISTS(SELECT 1 FROM branch_retirement_errors held WHERE held.resource_id=r.local_id AND held.error IN (${MEMORY_CLEANUP_HOLD_REASONS.map(()=>'?').join(',')})) AND NOT EXISTS(SELECT 1 FROM branch_retirement_references ref JOIN branch_executions e ON e.id=ref.execution_id WHERE ref.resource_id=r.local_id AND e.state IN ('queued','running','waiting')) ORDER BY CASE WHEN r.rowid>? THEN 0 ELSE 1 END,r.rowid LIMIT 5`,...MEMORY_CLEANUP_HOLD_REASONS,this.agentCleanupCursor))try{
   this.agentCleanupCursor=r.position;
   if(this.row('SELECT deleting FROM branches WHERE id=?',r.branch_id)?.deleting)this.branches.requireDeletionReady(r.branch_id);
   const root=r.staging_plan_id&&this.row('SELECT b.id FROM branch_installation_plans p JOIN branches b ON b.id=p.branch_id WHERE p.id=? AND b.deleting=1',r.staging_plan_id);
   if(root&&root.id!==r.branch_id)this.branches.requireDeletionReady(root.id);
   if(r.staging_plan_id&&r.creation_operation_id&&this.engine&&!this.row("SELECT 1 FROM branch_installation_plans WHERE id=? AND json_extract(preview_json,'$.published')=1",r.staging_plan_id))await this.engine.rollbackStagedMemory(r.creation_operation_id);
   await this.deleteAgent(r.local_id);this.run("UPDATE branch_installation_resources SET state='deleted' WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=?",r.branch_id,r.package_id,r.chat_ref,r.agent_ref);
  }catch(error){this.retirementError(r.local_id,new Error(describeBranchDeletionFailure(error,'agent')))}
  for(const r of this.rows(`SELECT r.rowid position,r.* FROM branch_installation_resources r WHERE r.state='retiring' AND r.agent_ref='' AND NOT EXISTS(SELECT 1 FROM branch_installation_resources child WHERE child.branch_id=r.branch_id AND child.package_id=r.package_id AND child.chat_ref=r.chat_ref AND child.agent_ref!='' AND child.state!='deleted') AND NOT EXISTS(SELECT 1 FROM branch_retirement_errors held WHERE held.resource_id=r.local_id AND held.error IN (${MEMORY_CLEANUP_HOLD_REASONS.map(()=>'?').join(',')})) AND NOT EXISTS(SELECT 1 FROM branch_resource_references ref JOIN branch_executions e ON e.id=ref.execution_id WHERE ref.chat_id=r.local_id AND e.state IN ('queued','running','waiting')) ORDER BY CASE WHEN r.rowid>? THEN 0 ELSE 1 END,r.rowid LIMIT 5`,...MEMORY_CLEANUP_HOLD_REASONS,this.chatCleanupCursor))try{
   this.chatCleanupCursor=r.position;
   if(this.row('SELECT deleting FROM branches WHERE id=?',r.branch_id)?.deleting)this.branches.requireDeletionReady(r.branch_id);
   const root=r.staging_plan_id&&this.row('SELECT b.id FROM branch_installation_plans p JOIN branches b ON b.id=p.branch_id WHERE p.id=? AND b.deleting=1',r.staging_plan_id);
   if(root&&root.id!==r.branch_id)this.branches.requireDeletionReady(root.id);
   await this.deleteChat(r.local_id);this.run("UPDATE branch_installation_resources SET state='deleted' WHERE branch_id=? AND package_id=? AND chat_ref=?",r.branch_id,r.package_id,r.chat_ref);this.run('DELETE FROM branch_retirement_errors WHERE resource_id=?',r.local_id);
  }catch(error){this.retirementError(r.local_id,new Error(describeBranchDeletionFailure(error,'chat')))}
  for(const plan of this.rows("SELECT * FROM branch_installation_plans WHERE state='canceling' ORDER BY updated_at,created_at"))if(!this.journal(plan.id)&&this.cancelReady(plan)){
   const state=this.rolePlan(plan);
   if(state.published&&state.review){
    if(!this.outputApps||!state.binding||!state.mapping)continue;
    try{this.outputApps.finishCanceledBranchImport(state.review.id,state.binding,plan.id,state.mapping);}catch(error){this.run('UPDATE branch_installation_plans SET error=?,updated_at=? WHERE id=?','Canceled Output role cleanup remains pending: '+(error as Error).message,new Date().toISOString(),plan.id);continue;}
   }
   const removeEmptyImport=Boolean(plan.branch_id&&plan.expected_version_id==null);
   if(removeEmptyImport&&plan.branch_id)this.branches.beginDeletion(plan.branch_id);
   this.compactPlan(plan.id,'canceled',plan.error?.startsWith('Stopping update')?undefined:plan.error??undefined);
  }
  for(const b of this.rows(`SELECT id FROM branches WHERE deleting=1 AND NOT EXISTS(SELECT 1 FROM branch_installation_resources r JOIN branch_retirement_errors held ON held.resource_id=r.local_id WHERE r.branch_id=branches.id AND held.error IN (${MEMORY_CLEANUP_HOLD_REASONS.map(()=>'?').join(',')})) ORDER BY updated_at,id LIMIT 5`,...MEMORY_CLEANUP_HOLD_REASONS)){
   let step:BranchDeletionStep='pending';
   try{
    if(this.row("SELECT 1 FROM branch_installation_plans WHERE branch_id=? AND state='canceling'",b.id))continue;
    step='receipts';
    for(const plan of this.rows("SELECT id,state,error FROM branch_installation_plans WHERE branch_id=?",b.id))this.compactPlan(plan.id,plan.state==='preview'?'expired':plan.state,plan.state==='preview'?'Branch deletion invalidated this preview':plan.error??undefined);
    step='notifications';this.settleNotifications?.(b.id);
    step='records';this.branches.deleteBranch(b.id);
   }catch(error){
    // Preserve exact known hold messages: cleanup retries classify them by
    // equality. Other causes get only the fixed local step and safe code.
    this.retirementError(branchDeletionErrorResourceId(b.id),new Error(describeBranchDeletionFailure(error,step)));
    this.run('UPDATE branches SET updated_at=? WHERE id=?',now.toISOString(),b.id);
   }
  }
  if(this.runtimeRefreshPending&&this.refreshRuntime)try{await this.refreshRuntime();this.runtimeRefreshPending=false;}catch{/* The next scheduler tick retries. Startup also reconciles every source. */}
 }
 private retirementError(id:string,error:unknown):void{this.run('INSERT INTO branch_retirement_errors VALUES(?,?,?) ON CONFLICT(resource_id) DO UPDATE SET error=excluded.error,updated_at=excluded.updated_at',id,(error as Error).message,new Date().toISOString());}
 private async apply(plan:Row):Promise<void>{
  const retained=this.rolePlan(plan);
  if(retained.published){this.finishRoles(plan);return;}
  let pkg:ReturnType<BranchInstallationService['validate']>;
  try{pkg=this.validate(JSON.parse(plan.package_json));}
  catch(error){
   if(retained.workingDataApplication)throw new BranchWorkingDataHeldError('Original installation source is unavailable or invalid; the physical receipt and folders are retained without replay. Inspect the original operation.');
   throw error;
  }
  const bindings=JSON.parse(plan.bindings_json) as BranchBindings,branchId=plan.branch_id as string;
  const tree=this.rolePlan(plan).tree;
  if(pkg.definitionTree){
   const inventory=pkg.definitionTree;
   if(!tree||tree.branchMap[inventory.rootSourceBranchId]!==branchId||Object.keys(tree.branchMap).length!==inventory.nodes.length||new Set(Object.values(tree.branchMap)).size!==inventory.nodes.length||inventory.nodes.some(n=>!tree.bindings[n.sourceBranchId]||!tree.branchMap[n.sourceBranchId]||n.chatRefs.some(ref=>tree.chatOwners[ref]!==n.sourceBranchId))||Object.keys(tree.chatOwners).length!==pkg.chats.length||tree.reviewSha256!==createHash('sha256').update(stableJson({manifestSha256:inventory.sha256,bindings:tree.bindings})).digest('hex'))throw new Error('Reviewed Branch publication maps differ from the manifest');
  }
  const context=(ref:string)=>{const node=pkg.definitionTree?.nodes.find(n=>n.chatRefs.includes(ref));return node&&tree?{bindings:{...tree.bindings[node.sourceBranchId]!,engines:tree.bindings[node.sourceBranchId]!.engines??node.engines??{}},definition:node.definition,configuration:validateBranchConfiguration(node.configuration,node.definition)}:{bindings,definition:pkg.definition,configuration:this.configurationFor(pkg,branchId)};};
  const configuration=this.configurationFor(pkg,branchId);
  this.ensureApplying(plan.id,branchId);
  // A crashed attempt must finish compensating before any new mutation is admitted.
  this.compensate(plan.id);
  await this.checkMemory(plan);
  for(const c of pkg.chats)for(const a of c.agents){const own=context(c.ref);this.engine!.validateAgent(a.definition,own.bindings.engines??pkg.definitionTree?.nodes.find(n=>n.chatRefs.includes(c.ref))?.engines??pkg.engines??{});}
  for(const c of pkg.chats)for(const a of ['',...c.agents.map(a=>a.ref)])if(this.row("SELECT 1 FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=? AND state='retiring'",branchId,pkg.packageId,c.ref,a))throw new Error('A matching resource is still retiring; this update will resume after it drains');
  const bind=(chat:string,agent:string,id:string,creationOperationId?:string)=>this.store.sqlite.transaction(()=>{this.run("INSERT INTO branch_installation_resources(branch_id,package_id,chat_ref,agent_ref,local_id,state,staging_plan_id,creation_operation_id) VALUES(?,?,?,?,?,'staging',?,?) ON CONFLICT(branch_id,package_id,chat_ref,agent_ref) DO UPDATE SET local_id=excluded.local_id,state='staging',staging_plan_id=excluded.staging_plan_id,creation_operation_id=excluded.creation_operation_id",branchId,pkg.packageId,chat,agent,id,plan.id,creationOperationId??null);this.rememberOwned(plan.id,id);})();
  const get=(chat:string,agent:string)=>this.row("SELECT * FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=? AND state IN ('active','staging')",branchId,pkg.packageId,chat,agent);
  const sharedRootForChat=(chatRef:string)=>pkg.workingData?.package.agents.find(node=>(node.workingCopyMode??'shared')==='shared'&&pkg.workingData!.owners[node.ref]?.chatRef===chatRef)?.workingRootRef;
  const sharedPrimary=(ref:string)=>pkg.chats.find(chat=>pkg.workingData!.package.agents.some(node=>node.workingRootRef===ref&&(node.workingCopyMode??'shared')==='shared'&&pkg.workingData!.owners[node.ref]?.chatRef===chat.ref));
  const orderedChats:BranchPackageChat[]=[],pendingChats=new Set<string>(),seenChats=new Set<string>();
  const orderChat=(chat:BranchPackageChat)=>{
   if(seenChats.has(chat.ref))return;if(pendingChats.has(chat.ref))throw new InstallationConflictError('Shared nested Chat destinations have a circular registration dependency; preserve the reviewed carrier');
   pendingChats.add(chat.ref);const ref=sharedRootForChat(chat.ref),primary=ref&&sharedPrimary(ref);
   if(primary&&primary.ref!==chat.ref)orderChat(primary);
   // Source Separate actors register provisionally; physical nesting is ordered after all canonical owners exist.
   pendingChats.delete(chat.ref);seenChats.add(chat.ref);orderedChats.push(chat);
  };
  for(const chat of pkg.chats)orderChat(chat);
  // The first check precedes project-lock acquisition. Recheck after the
  // package engine has acquired that same lock, before any import admission.
  const assertImportReady=()=>{this.ensureApplying(plan.id,branchId);const retained=this.retainedImportWorkingFiles(plan.id);if(retained)throw new BranchWorkingDataHeldError(retained);};
  const controller=new AbortController();this.activeImports.set(plan.id,controller);
  const timer=setTimeout(()=>controller.abort(new Error('Branch package Agent import exceeded its deadline')),IMPORT_DEADLINE_MS);
  try{
   for(const c of orderedChats){
    const {bindings,definition,configuration}=context(c.ref);
    let chatResource=get(c.ref,''),chatId=chatResource?.local_id as string|undefined;
    if(!chatId){
     const first=c.agents[0]?.definition.agents[0];
     const folderChoice=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!).fileSelections?.[JSON.stringify([c.ref,c.agents.find(a=>!a.managerRef)?.ref])]?.newManagedChatFolderName;
     let derivedHostPath:string|undefined;
     const carrier=pkg.workingData,sharedRef=sharedRootForChat(c.ref),primary=sharedRef&&sharedPrimary(sharedRef);
     const currentState=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!);
     const live=Object.entries(currentState.fileSelections??{}).some(([key,choice])=>JSON.parse(key)[0]===c.ref&&!!choice.workingFilesActivation);
     if(carrier&&sharedRef&&live){
      const boundary=carrier.package.workingRootNesting?.find(item=>item.childRootRef===sharedRef);
      if(!boundary&&primary&&primary.ref!==c.ref){
       const source=get(primary.ref,''),parent=source&&this.store.getConversation(source.local_id),project=parent&&this.store.getProject(parent.projectId);
       if(!project)throw new InstallationConflictError('Shared destination creator is not yet registered');
       const choice=Object.entries(currentState.fileSelections??{}).find(([key,choice])=>JSON.parse(key)[0]===primary.ref&&choice.workingFilesActivation?.sharedRoot===project.hostPath);
       if(!choice)throw new InstallationConflictError('Confirm the source-group destination before registering its shared Chat aliases');
       derivedHostPath=project.hostPath;
      }
     }
     const provisionalNested=Boolean(carrier&&sharedRef&&live&&carrier.package.workingRootNesting?.some(item=>item.childRootRef===sharedRef));
     const created=await this.createChat({label:c.title,...(provisionalNested?{createFolderName:'Import staging '+createHash('sha256').update(plan.id+':'+c.ref).digest('hex').slice(0,20)}:derivedHostPath?{hostPath:derivedHostPath}:folderChoice?{createFolderName:folderChoice}:{hostPath:interpolateBranchText(bindings.directories.workspace!,definition,configuration)}),

       defaultEngine:bindings.engines?.[first?.engine??'default']??first?.engine??bindings.engines?.default??'codex'},
       'branch-install-'+createHash('sha256').update(plan.id+':'+c.ref).digest('hex'),{branchId});
     chatId=created.id;bind(c.ref,'',chatId);chatResource=get(c.ref,'');
     this.ensureApplying(plan.id,branchId);
    }
    const chat=this.store.getConversation(chatId);if(!chat)throw new Error('Installed Chat unavailable');
    if(chatResource?.state!=='active')this.store.updateConversation(chatId,{title:c.title,instructions:c.instructions??''});
    const groupState=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!),root=c.agents.find(a=>!a.managerRef),groupChoice=root&&groupState.fileSelections?.[JSON.stringify([c.ref,root.ref])];
    const carrierShared=sharedRootForChat(c.ref),carrierPrimary=carrierShared&&sharedPrimary(carrierShared),derivedShared=!!(carrierShared&&(pkg.workingData?.package.workingRootNesting?.some(item=>item.childRootRef===carrierShared)||carrierPrimary&&carrierPrimary.ref!==c.ref));
    const provisionalNested=!!(carrierShared&&pkg.workingData?.package.workingRootNesting?.some(item=>item.childRootRef===carrierShared));
    if(pkg.workingData&&derivedShared&&!provisionalNested&&groupChoice?.workingFilesActivation&&groupChoice.workingFilesActivation.sharedRoot===undefined){
     const project=this.store.getProject(chat.projectId);if(!project)throw new Error('Created derived Project unavailable');
     this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...groupState,pendingWorkingRoot:{chatRef:c.ref,agentRef:root!.ref,chatId,sharedRoot:project.hostPath}}),plan.id);return;
    }
    const grouped=c.agents.length>1&&(!!groupChoice?.workingFilesActivation&&!!pkg.workingData||!!groupChoice?.newManagedChatFolderName);
    if(grouped){
     const combined=await composeBranchChat(c,this.engine!),refs=combined.agents.map(a=>a.ref);
     if(!provisionalNested&&groupChoice!.workingFilesActivation?.sharedRoot===undefined){
      const project=this.store.getProject(chat.projectId);if(!project)throw new Error('Created managed Project unavailable');
      this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...groupState,pendingWorkingRoot:{chatRef:c.ref,agentRef:root!.ref,chatId,sharedRoot:project.hostPath}}),plan.id);return;
     }
     let resources=refs.map(ref=>get(c.ref,ref));
     if(resources.some(Boolean)){
      const receiptId=resources[0]?.creation_operation_id;
      if(!receiptId||resources.some(r=>!r||r.state!=='staging'||r.creation_operation_id!==receiptId))throw new InstallationConflictError('Grouped import bindings require one complete staged creation receipt');
      const receipt=this.row('SELECT status,result_json FROM agent_creation_operations WHERE id=? AND project_id=?',receiptId,chat.projectId);
      if(!receipt)throw new InstallationConflictError('Grouped creation receipt unavailable');
      if(receipt.status==='rolled_back'){
       if(resources.some(r=>this.store.getAgent(r!.local_id)))throw new InstallationConflictError('Rolled-back group still owns live Agents');
       this.store.sqlite.transaction(()=>{for(const ref of refs)this.run("DELETE FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=? AND state='staging'",branchId,pkg.packageId,c.ref,ref);plan.attempt_count=(plan.attempt_count??0)+1;this.run('UPDATE branch_installation_plans SET attempt_count=? WHERE id=?',plan.attempt_count,plan.id);})();resources=[];
      }else {
       if(receipt.status!=='completed')throw new Error('Grouped import recovery is pending');
       const members=this.rows('SELECT agent_id FROM agent_creation_operation_members WHERE operation_id=? ORDER BY position',receiptId).map(row=>row.agent_id);
       const result=receipt.result_json?JSON.parse(receipt.result_json) as ImportAgentPackageResponse:undefined;
       if(!result||refs.some((ref,i)=>result.agentRefs?.[ref]!==result.agentIds[i])||stableJson(members)!==stableJson(result.agentIds))throw new InstallationConflictError('Grouped receipt membership mismatch');
       if(!result||result.agentIds.length!==refs.length||refs.some((_,i)=>resources[i]!.local_id!==result.agentIds[i]||!this.store.getAgent(result.agentIds[i]!))||result.rootAgentId!==get(c.ref,combined.rootRef)?.local_id)throw new InstallationConflictError('Grouped receipt identity mismatch');
       await this.engine!.verifyStagedMemory(receiptId,combined);
       for(const ref of refs)this.retainImportResult(plan.id,JSON.stringify([c.ref,ref]),result);
      }
     }
     if(!resources.length||resources.every(r=>!r)){
      const accessSettingsResolution=await this.importAccess(plan,c.ref,combined.rootRef,chatId,combined);
      this.ensureApplying(plan.id,branchId);
      const result=await this.engine!.importAgent(chat.projectId,chatId,combined,bindings.engines??pkg.engines??{},'branch-install:'+plan.id+':'+(plan.attempt_count??0)+':'+c.ref+':group',{signal:controller.signal,accessSettingsResolution,...(!pkg.workingData?{workingFilesDestination:groupChoice!.workingFilesDestination,workingRootDestinations:groupChoice!.workingRootDestinations,workingFilesActivation:groupChoice!.workingFilesActivation,reviewedUserDataActivation:groupChoice!.reviewedUserDataActivation,reviewedMetadataActivation:groupChoice!.reviewedMetadataActivation}:{}),branchHooks:{assertImportReady,
       plan:(ids,receiptId)=>{if(!receiptId||ids.length!==refs.length||new Set(ids).size!==ids.length)throw new Error('Grouped import identity plan mismatch');this.store.sqlite.transaction(()=>{refs.forEach((ref,i)=>bind(c.ref,ref,ids[i]!,receiptId));})();},
       commit:result=>{if(refs.some((ref,i)=>result.agentRefs?.[ref]!==result.agentIds[i])||result.agentIds.length!==refs.length||refs.some((ref,i)=>get(c.ref,ref)?.local_id!==result.agentIds[i])||get(c.ref,combined.rootRef)?.local_id!==result.rootAgentId)throw new Error('Grouped import commit identity mismatch');}
      }});
      this.ensureApplying(plan.id,branchId);for(const ref of refs)this.retainImportResult(plan.id,JSON.stringify([c.ref,ref]),result);
     }
    }
    for(const a of c.agents){
     const fileState=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!),fileChoice=fileState.fileSelections?.[JSON.stringify([c.ref,a.ref])];
     if(!provisionalNested&&fileChoice?.newManagedChatFolderName&&fileChoice.workingFilesActivation?.sharedRoot===undefined){
      const project=this.store.getProject(chat.projectId);if(!project)throw new Error('Created managed Project unavailable');
      this.run('UPDATE branch_installation_plans SET preview_json=? WHERE id=?',stableJson({...fileState,pendingWorkingRoot:{chatRef:c.ref,agentRef:a.ref,chatId,sharedRoot:project.hostPath}}),plan.id);return;
     }
     let resource=get(c.ref,a.ref),id=resource?.local_id as string|undefined;
     if(grouped&&(!id||!this.store.getAgent(id)))throw new InstallationConflictError('Grouped Agent identity disappeared; individual retry is not allowed');
     if(id&&!this.store.getAgent(id)){
      if(resource?.state==='active')throw new InstallationConflictError('An installed Agent is missing; review the package again');
      if(resource?.creation_operation_id){const receipt=this.row('SELECT status FROM agent_creation_operations WHERE id=?',resource.creation_operation_id);if(!receipt)throw new InstallationConflictError('A staged Agent import receipt is unavailable; review the package again');if(receipt.status!=='rolled_back'){if(receipt.status==='completed')throw new InstallationConflictError('A completed Agent import is missing its Agent; review the package again');throw new Error('The staged Agent import is still being recovered');}}
      plan.attempt_count=(plan.attempt_count??0)+1;this.run('UPDATE branch_installation_plans SET attempt_count=?,updated_at=? WHERE id=?',plan.attempt_count,new Date().toISOString(),plan.id);
      this.run("DELETE FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=? AND state='staging'",branchId,pkg.packageId,c.ref,a.ref);resource=undefined;id=undefined;
     }
     if(id&&resource?.state==='staging'&&!grouped){
      if(!resource.creation_operation_id)throw new InstallationConflictError('A staged Agent has no durable import receipt; review the package again');
      const receipt=this.row('SELECT o.status,o.result_json FROM agent_creation_operations o JOIN agent_creation_operation_members m ON m.operation_id=o.id WHERE o.id=? AND o.project_id=? AND m.agent_id=?',resource.creation_operation_id,chat.projectId,id);
      if(!receipt)throw new InstallationConflictError('A staged Agent import receipt is unavailable; review the package again');
      if(receipt.status!=='completed')throw new Error('The staged Agent import is still being recovered');
      const result=receipt.result_json?JSON.parse(receipt.result_json) as ImportAgentPackageResponse:undefined;
      if(!result||result.rootAgentId!==id||result.agentIds.length!==1||result.agentIds[0]!==id)throw new InstallationConflictError('A staged Agent does not match its completed import receipt; review the package again');
      this.retainImportResult(plan.id,JSON.stringify([c.ref,a.ref]),result);
      await this.engine!.verifyStagedMemory(resource.creation_operation_id,a.definition);
     }
     if(!id){this.ensureApplying(plan.id,branchId);const accessSettingsResolution=await this.importAccess(plan,c.ref,a.ref,chatId,a.definition);const result=await this.engine!.importAgent(chat.projectId,chatId,a.definition,bindings.engines??pkg.engines??{},'branch-install:'+plan.id+':'+(plan.attempt_count??0)+':'+c.ref+':'+a.ref,{signal:controller.signal,accessSettingsResolution,...(fileChoice&&!pkg.workingData?{workingFilesDestination:fileChoice.workingFilesDestination,workingRootDestinations:fileChoice.workingRootDestinations,workingFilesActivation:fileChoice.workingFilesActivation,reviewedUserDataActivation:fileChoice.reviewedUserDataActivation,reviewedMetadataActivation:fileChoice.reviewedMetadataActivation}:{}),branchHooks:{assertImportReady,plan:(ids,creationOperationId)=>{if(ids.length!==1)throw new Error('Expected one planned Agent identity');if(!creationOperationId)throw new Error('Expected a durable Agent import receipt');bind(c.ref,a.ref,ids[0]!,creationOperationId);},commit:result=>{const bound=get(c.ref,a.ref)?.local_id;if(bound!==result.rootAgentId||result.agentIds.length!==1||result.agentIds[0]!==bound)throw new Error('Imported Agent identity did not match its durable Branch binding');}}});this.ensureApplying(plan.id,branchId);this.retainImportResult(plan.id,JSON.stringify([c.ref,a.ref]),result);id=result.rootAgentId;resource=get(c.ref,a.ref);this.ensureApplying(plan.id,branchId);}
     const node=a.definition.agents[0]!;
     if(resource?.state!=='active')this.store.updateAgent(id,{title:node.title,activeEngine:bindings.engines?.[node.engine]??pkg.engines?.[node.engine]??node.engine,model:node.model??null,effort:node.effort??null,managementPermissions:node.managementPermissions});
    }
   }
   this.ensureApplying(plan.id,branchId);
   if(pkg.workingData){
    const current=this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!,state=this.rolePlan(current);
    const agentIds=Object.fromEntries(Object.entries(pkg.workingData.owners).map(([source,owner])=>{const resource=get(owner.chatRef,owner.agentRef);if(!resource?.local_id)throw new InstallationConflictError('Carrier canonical Agent binding is absent');return [source,resource.local_id as string];}));
    const input={planId:plan.id,data:pkg.workingData,agentIds,fileSelections:state.fileSelections??{},preparations:state.workingDataPreparations??{}};
    const expected=branchWorkingDataInputHash(input);
    let result=state.workingDataApplication;
    const reserved=result?.state==='applying'&&result.phase==='reserved'&&!current.error&&!current.next_attempt_at?result:undefined;
    if(result&&!reserved){
     if(result.state!=='completed')throw new BranchWorkingDataHeldError('Original physical working-folder outcome remains held; no automatic replay');
     if(result.sourceSha256!==pkg.workingData.sha256||result.inputSha256!==expected)throw new BranchWorkingDataHeldError('Completed physical receipt differs from current exact source/destination bindings');
    }else{
     if(reserved&&(reserved.sourceSha256!==pkg.workingData.sha256||reserved.inputSha256!==expected))throw new BranchWorkingDataHeldError('Reserved physical receipt differs from current exact source/destination bindings');
     try{
      result=await this.engine!.applyWorkingData({...input,...(reserved?{reservedApplication:reserved}:{})},receipt=>{
       const latest=this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id);if(!latest)throw new Error('Installation plan disappeared while saving physical evidence');
       this.run('UPDATE branch_installation_plans SET preview_json=?,updated_at=? WHERE id=?',stableJson({...this.rolePlan(latest),workingDataApplication:receipt}),new Date().toISOString(),plan.id);
      },controller.signal);
     }catch(error){if(error instanceof BranchWorkingDataHeldError)throw error;const retained=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!).workingDataApplication;if(retained)throw new BranchWorkingDataHeldError('Physical receipt retained; outcome must be inspected without replay: '+(error as Error).message);throw new InstallationConflictError((error as Error).message);}
    }
    if(!result||result.state!=='completed')throw new BranchWorkingDataHeldError('Completed physical receipt unavailable for canonical result recovery');
      for(const [source,owner] of Object.entries(pkg.workingData.owners)){
       const roots=result.roots.filter(root=>root.agentIds.includes(agentIds[source]!));
       const existing=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!).importResults?.[JSON.stringify([owner.chatRef,owner.agentRef])];
       this.retainImportResult(plan.id,JSON.stringify([owner.chatRef,owner.agentRef]),{rootAgentId:agentIds[source]!,agentIds:[agentIds[source]!],...existing,
        workingRoots:roots.map(root=>({ref:root.ref,destination:root.recoveryPath,agentIds:root.agentIds})),liveWorkingRoots:roots.filter(root=>root.livePath).map(root=>({ref:root.ref,path:root.livePath!,agentIds:root.agentIds})),
        reviewedUserDataApplications:result.reviewedUserDataApplications.filter(item=>roots.some(root=>root.ref===item.ref)),reviewedMetadataApplications:result.reviewedMetadataApplications.filter(item=>roots.some(root=>root.ref===item.ref))});
      }
   }
   await this.checkMemory(plan);
   if(plan.expected_resources_hash&&this.resourceRevision(branchId)!==plan.expected_resources_hash)throw new InstallationConflictError('Chats or Agent settings changed while the update was applying; review the package again');
   const journal:InstallationJournal={chats:[],agents:[]};
   for(const c of pkg.chats){
    const chatResource=get(c.ref,'');
    if(chatResource?.state==='active'){const chat=this.store.getConversation(chatResource.local_id);if(chat)journal.chats.push({id:chat.id,title:chat.title,instructions:chat.instructions});}
    for(const a of c.agents){const resource=get(c.ref,a.ref);if(resource?.state==='active'){const agent=this.store.getAgent(resource.local_id);if(agent)journal.agents.push({id:agent.id,title:agent.title,handle:agent.handle,activeEngine:agent.activeEngine,model:agent.model??null,effort:agent.effort??null,speed:agent.speed??null,managementPermissions:agent.managementPermissions,managerAgentId:agent.managerAgentId??null});}}
   }
   this.run('UPDATE branch_installation_plans SET journal_json=?,updated_at=? WHERE id=?',stableJson(journal),new Date().toISOString(),plan.id);
   try{
    for(const c of pkg.chats){
     const {bindings}=context(c.ref);
     const chatResource=get(c.ref,'');
     if(chatResource?.state==='active'){
      const changed=this.store.updateConversation(chatResource.local_id,{title:c.title,instructions:c.instructions??''});
      const entry=journal.chats.find(row=>row.id===chatResource.local_id);if(entry&&changed){entry.applied=this.chatSnapshot(changed);this.saveJournal(plan.id,journal);}
     }
     for(const a of c.agents){const resource=get(c.ref,a.ref)!,node=a.definition.agents[0]!;if(resource.state==='active'){
      const changed=this.store.updateAgent(resource.local_id,{title:node.title,activeEngine:bindings.engines?.[node.engine]??pkg.engines?.[node.engine]??node.engine,model:node.model??null,effort:node.effort??null,managementPermissions:node.managementPermissions});
      const entry=journal.agents.find(row=>row.id===resource.local_id);if(entry&&changed){const {managerAgentId,...configuration}=this.agentSnapshot(changed);entry.applied=configuration;this.saveJournal(plan.id,journal);}
     }}
    }
    for(const c of pkg.chats)for(const a of c.agents){
     const id=get(c.ref,a.ref)!.local_id,manager=a.managerRef?get(c.ref,a.managerRef)!.local_id:null;
     this.store.updateAgentOrganization(id,{managerAgentId:manager});
     const entry=journal.agents.find(row=>row.id===id);if(entry){entry.appliedManager=manager;this.saveJournal(plan.id,journal);}
    }
    this.ensureApplying(plan.id,branchId);
    const agentBindings:Record<string,string>={};for(const [ref,target]of Object.entries(pkg.agentBindings))agentBindings[ref]=get(target.chatRef,target.agentRef)!.local_id;
    const roleState=this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!);
    if(roleState.review)this.outputApps!.checkImport(roleState.review.id,roleState.binding!,plan.id);
    this.store.sqlite.transaction(()=>{
     this.ensureApplying(plan.id,branchId);
     // Preserve source metadata before the existing plan receipt compacts.
     // This is passive imported evidence, never a destination Rename or grant.
     for(const c of pkg.chats)if(c.titleHistory?.length){
      if(!this.workspace)throw Error('Imported Chat title history storage is unavailable');
      const resource=get(c.ref,'');const destination=resource&&this.store.getConversation(resource.local_id);if(!destination)throw Error('Imported Chat title history destination is unavailable');
      const incoming=mergeChatTitleHistory(c.titleHistory);
      const retained=this.workspace.exportChatTitleHistory({projectId:destination.projectId,conversationId:destination.id,maximumBytes:AGENT_PACKAGE_MAX_BYTES});
      mergeChatTitleHistory(retained,incoming);
      const identity=(row:import('@ponderosa/core').PortableChatTitleChangeDto)=>JSON.stringify([row.sourceInstanceId,row.projectId,row.conversationId,row.eventId]),known=new Set(retained.map(identity));
      // Keep the original already-retained row when only current redaction differs.
      // The normalized comparison above still rejects inconsistent source history.
      const novel=incoming.filter(row=>!known.has(identity(row)));
      if(novel.length)this.workspace.reconcileImportedChatTitleHistory(destination.projectId,destination.id,plan.id+':'+destination.id,novel);
     }
     const branch=this.branches.getBranch(branchId)!;
     if(!this.publish)throw new Error('Package publisher unavailable');
     if(branch.versionId!==(plan.expected_version_id??''))throw new InstallationConflictError('Branch changed while the update was applying; review the package again');
     if(tree&&pkg.definitionTree){
      const handles=new Map(pkg.chats.flatMap(c=>['',...c.agents.map(a=>a.ref)].map(ref=>[JSON.stringify([c.ref,ref]),get(c.ref,ref)!] as const)));
      if([...handles.values()].some(r=>!r))throw new Error('Incomplete staged tree handles');
      const local=(chat:string,agent:string)=>handles.get(JSON.stringify([chat,agent]))!.local_id as string;
      for(const n of pkg.definitionTree.nodes)this.branches.reserveInstallationBranch(tree.branchMap[n.sourceBranchId]!,n.definition.name);
      // Resource keys stay under the root until every asynchronous import has settled.
      for(const n of pkg.definitionTree.nodes)for(const ref of n.chatRefs){
       const final=tree.branchMap[n.sourceBranchId]!;this.run('UPDATE conversations SET branch_id=? WHERE id=? AND branch_execution_id IS NULL',final,local(ref,''));
       this.run("UPDATE branch_installation_resources SET branch_id=?,package_id=?,state='active' WHERE branch_id=? AND package_id=? AND chat_ref=? AND staging_plan_id=?",final,n.packageId,branchId,pkg.packageId,ref,plan.id);
      }
      const nodes:import('@ponderosa/core').BranchDefinitionTreeReceipt['nodes']=Object.create(null);
      for(const n of pkg.definitionTree.nodes){const final=tree.branchMap[n.sourceBranchId]!,destination=tree.bindings[n.sourceBranchId]!;
       const agents=Object.fromEntries(Object.entries(n.agentBindings).map(([ref,t])=>[ref,local(t.chatRef,t.agentRef)]));
       const triggers=Object.fromEntries(Object.entries(destination.triggers??n.triggers??{}).map(([ref,t])=>[ref,{...t,enabled:false}]));
       const resolved={...destination,agents,branches:Object.fromEntries(Object.entries(n.dependencies).map(([ref,source])=>[ref,tree.branchMap[source]!])),engines:destination.engines??n.engines,triggers};
       const config=validateBranchConfiguration(n.configuration,n.definition);
       const published=this.publish({chatId:'',branchId:final,expectedVersionId:'',idempotencyKey:'install:'+plan.id+':'+n.sourceBranchId,definition:n.definition,bindings:resolved},config);
       this.run('UPDATE branches SET package_id=? WHERE id=?',n.packageId,final);this.branches.setEnabled(final,false);
       nodes[n.sourceBranchId]={sourceVersionId:n.sourceVersionId,sourceBindingRevisionId:n.sourceBindingRevisionId,branchId:final,versionId:published.versionId,bindingRevisionId:published.bindingRevisionId,definition:n.definition,bindings:this.branches.localConfiguration(final)!,configuration:this.branches.configuration(final),packageId:n.packageId,chatRefs:n.chatRefs};
      }
      const treeReceipt:import('@ponderosa/core').BranchDefinitionTreeReceipt={manifestSha256:pkg.definitionTree.sha256,branchMap:tree.branchMap,chatMap:Object.fromEntries(pkg.chats.map(c=>[c.ref,local(c.ref,'')])),agentMap:Object.fromEntries(pkg.chats.flatMap(c=>c.agents.map(a=>[JSON.stringify([c.ref,a.ref]),local(c.ref,a.ref)]))),nodes,executionOwners:pkg.executionTree?Object.values(pkg.executionTree.branches).reduce((n,b)=>n+b.owners.length,0):0,currentAuthority:false,dispatched:false,workflowEnabled:false};
      let runtimeTreeReceipt:import('@ponderosa/core').BranchRuntimeTreeReceipt|undefined;
      if(pkg.executionTree){if(!tree.runtime)throw new Error('Runtime tree preallocation unavailable');const chats=Object.assign(Object.create(null),...Object.values(pkg.executionTree.branches).map(d=>d.identities.chats)),agents=Object.assign(Object.create(null),...Object.values(pkg.executionTree.branches).map(d=>d.identities.agents));runtimeTreeReceipt=this.branches.importRuntimeTree(plan.id,pkg.executionTree,tree.runtime,tree.branchMap,Object.fromEntries(Object.entries(chats).map(([id,ref])=>[id,local(ref as string,'')])),Object.fromEntries(Object.entries(agents).map(([id,target])=>{const a=target as {chatRef:string;agentRef:string};return [id,local(a.chatRef,a.agentRef)];})));}
      this.verifyTreeReceipt(treeReceipt,runtimeTreeReceipt?this.branches.runtimeTreeData(plan.id,branchId):undefined);
      const mapping=treeReceipt.agentMap;
      this.run("UPDATE branch_installation_plans SET preview_json=?,journal_json='{}' WHERE id=?",stableJson({...roleState,treeReceipt,...(runtimeTreeReceipt?{runtimeTreeReceipt}:{}),published:true,mapping}),plan.id);
      if(!roleState.review)this.completePlan(plan.id);
      return;
     }
     const targetKeys=new Set(pkg.chats.flatMap(c=>['',...c.agents.map(a=>a.ref)].map(a=>stableJson([pkg.packageId,c.ref,a]))));
     for(const r of this.rows("SELECT * FROM branch_installation_resources WHERE branch_id=? AND state IN ('active','staging')",branchId)){
      const state=targetKeys.has(stableJson([r.package_id,r.chat_ref,r.agent_ref]))?'active':'retiring';
      if(state==='retiring'&&r.agent_ref){const chat=this.row("SELECT local_id FROM branch_installation_resources WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=''",branchId,r.package_id,r.chat_ref);this.run("INSERT OR IGNORE INTO branch_retirement_references SELECT ?,ref.execution_id FROM branch_resource_references ref JOIN branch_executions e ON e.id=ref.execution_id WHERE ref.chat_id=? AND e.state IN ('queued','running','waiting')",r.local_id,chat?.local_id??'');}
      this.run("UPDATE branch_installation_resources SET state=? WHERE branch_id=? AND package_id=? AND chat_ref=? AND agent_ref=?",state,branchId,r.package_id,r.chat_ref,r.agent_ref);
     }
     // Publication validates Agent availability. Promote only inside this same
     // transaction so failed validation rolls back every resource transition.
     if(pkg.runtimeData)this.branches.setEnabled(branchId,false);
     this.publish({chatId:'',branchId,expectedVersionId:branch.versionId,idempotencyKey:'install:'+plan.id,definition:pkg.definition,bindings:{...bindings,agents:agentBindings,triggers:bindings.triggers??pkg.triggers,engines:bindings.engines??pkg.engines}},configuration);
     this.run('UPDATE branches SET package_id=? WHERE id=?',pkg.packageId,branchId);
     if(pkg.runtimeData){
      const chatMap=Object.fromEntries(Object.entries(pkg.runtimeData.identities.chats).map(([source,ref])=>[source,get(ref,'')!.local_id]));
      const agentMap=Object.fromEntries(Object.entries(pkg.runtimeData.identities.agents).map(([source,ref])=>[source,get(ref.chatRef,ref.agentRef)!.local_id]));
      this.branches.importRuntimeData(plan.id,branchId,pkg.runtimeData,chatMap,agentMap);
     }
     if(roleState.review){const mapping=Object.fromEntries(pkg.chats.flatMap(c=>c.agents.map(a=>[JSON.stringify([c.ref,a.ref]),get(c.ref,a.ref)!.local_id])));
      this.run("UPDATE branch_installation_plans SET preview_json=?,journal_json='{}' WHERE id=?",stableJson({...roleState,published:true,mapping}),plan.id);
     }else this.completePlan(plan.id);
    })();
    if(roleState.review)this.finishRoles(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!);
    this.runtimeRefreshPending=true;
   }catch(error){if(!this.rolePlan(this.row('SELECT * FROM branch_installation_plans WHERE id=?',plan.id)!).published)this.compensate(plan.id);throw error;}
  }finally{clearTimeout(timer);if(this.activeImports.get(plan.id)===controller)this.activeImports.delete(plan.id);}
 }

}
