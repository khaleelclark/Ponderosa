import {randomUUID as cryptoRandomId} from "node:crypto";
import type Database from "better-sqlite3";
import type { CheckpointPackageReceipt, CheckpointPackageSource } from "@ponderosa/core";
import { payloadHash, stableJson } from "./coordination-v3-canonical-json.js";

export interface BranchExpertCopyIdentity {
  executionId:string; stepExecutionId:string; attemptId:string;
  sourceAgentId:string; sourceChatId:string; sourceProjectId:string;
  snapshotSource:CheckpointPackageSource;
}
export type ExpertFinalRetryReason = "source_changed"|"interrupted"|"writer_pending"|"writer_unknown"|"memory_unknown";

export interface BranchExpertCopyReceipt extends BranchExpertCopyIdentity {
  schema:"branch-expert-copy.v1"; state:"reserved"|"active";
  snapshotReceipt?:CheckpointPackageReceipt;
  snapshotFailures?:Array<{source:CheckpointPackageSource;reason:"source_changed"}>;
  snapshotRetryBase?:number; snapshotRetryHeld?:boolean;
  copyAgentId?:string; copyChatId?:string; copyProjectId?:string; creationOperationId?:string; requestId?:string; task?:{instructions:string;input:string};
  consent?:{snapshotSha256:string;reviewSha256:string;copySourceMemory:boolean;allowFindingsWriteback:boolean};
  finalSnapshotSource?:CheckpointPackageSource; finalSnapshotReceipt?:CheckpointPackageReceipt; finalFenceSha256?:string; finalVerifiedSha256?:string; finalSnapshotFailures?:Array<{source:CheckpointPackageSource;reason:"source_changed"|"interrupted"}>;
  finalSnapshotRetry?:{notBefore:number;count:number;reason:ExpertFinalRetryReason};
  approvalHistory?:import("@ponderosa/core").BranchCopyApprovalRecord[];
  accessReview?:import("@ponderosa/core").AgentAccessImportReviewDto;
  accessChoice?:NonNullable<import("@ponderosa/core").ImportAgentPackageRequest["accessSettingsResolution"]>;
}
const key=(stepId:string)=>`expert-copy:${stepId}`;
const identity=(r:BranchExpertCopyReceipt):BranchExpertCopyIdentity=>({
  executionId:r.executionId,stepExecutionId:r.stepExecutionId,attemptId:r.attemptId,
  sourceAgentId:r.sourceAgentId,sourceChatId:r.sourceChatId,sourceProjectId:r.sourceProjectId,snapshotSource:r.snapshotSource,
});
/** Receipt writes are composed inside the existing Branch unit transaction. */
export function readBranchExpertCopy(db:Database.Database,executionId:string,stepId:string):BranchExpertCopyReceipt|undefined {
  const row=db.prepare("SELECT input_hash,result_json FROM branch_commands WHERE execution_id=? AND command_key=?").get(executionId,key(stepId)) as {input_hash:string;result_json:string}|undefined;
  if(!row)return undefined;
  const r=JSON.parse(row.result_json) as BranchExpertCopyReceipt;
  if(r.schema!=="branch-expert-copy.v1"||r.executionId!==executionId||r.stepExecutionId!==stepId||
    stableJson(r)!==row.result_json||payloadHash(identity(r))!==row.input_hash||
    !["reserved","active"].includes(r.state)||!r.attemptId||!r.sourceAgentId||!r.sourceChatId||!r.sourceProjectId||
    r.snapshotSource?.sourceChatId!==r.sourceChatId||r.snapshotSource?.intent.executionId!==executionId||
    r.snapshotSource?.intent.resourceStepId!==stepId||stableJson(r.snapshotSource?.agentIds)!==stableJson([r.sourceAgentId]))
    throw Error("Expert copy receipt integrity failure");
  if(r.snapshotFailures&&(!Array.isArray(r.snapshotFailures)||r.snapshotFailures.some(failure=>
    failure.reason!=="source_changed"||!failure.source?.checkpointId||stableJson({...failure.source,checkpointId:r.snapshotSource.checkpointId})!==stableJson(r.snapshotSource))))
    throw Error("Temporary agent copy snapshot retry history differs");
  if(r.snapshotRetryBase!==undefined&&(!Number.isSafeInteger(r.snapshotRetryBase)||r.snapshotRetryBase<0||r.snapshotRetryBase>(r.snapshotFailures?.length??0)))throw Error("Temporary agent copy retry boundary differs");
  if(r.snapshotRetryHeld&&(!r.snapshotFailures?.length||stableJson(r.snapshotFailures.at(-1)?.source)!==stableJson(r.snapshotSource)))throw Error("Temporary agent copy held retry evidence differs");
  if(r.snapshotReceipt){
    const {version,custodyId,boundaryId,sha256,byteLength,...source}=r.snapshotReceipt;
    if(version!==1||!custodyId||!boundaryId||!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(byteLength)||byteLength<=0||
      stableJson(source)!==stableJson(r.snapshotSource))throw Error("Expert copy snapshot receipt integrity failure");
  }
  if(r.consent&&(!r.snapshotReceipt||!r.accessChoice||r.consent.snapshotSha256!==r.snapshotReceipt.sha256||
    r.consent.reviewSha256!==r.accessChoice.reviewSha256||typeof r.consent.copySourceMemory!=="boolean"||typeof r.consent.allowFindingsWriteback!=="boolean"))
    throw Error("Expert copy consent integrity failure");
  if(r.approvalHistory&&(!Array.isArray(r.approvalHistory)||r.approvalHistory.some(a=>
    !a||a.reason!=='run_reviewed_temporary_copy'||a.actor?.kind!=='user'||a.actor.id!=='local-operator'||a.origin!=='operator_api'||
    typeof a.requestId!=='string'||!a.requestId||a.requestId.length>200||!Number.isFinite(Date.parse(a.createdAt))||
    !/^[a-f0-9]{64}$/.test(a.snapshotSha256)||!/^[a-f0-9]{64}$/.test(a.resolution?.reviewSha256)||
    !['keep_destination','use_source'].includes(a.resolution.action)||
    a.resolution.agentActions&&Object.values(a.resolution.agentActions).some(v=>!['keep_destination','use_source'].includes(v))||
    typeof a.copySourceMemory!=='boolean'||typeof a.allowFindingsWriteback!=='boolean')))
    throw Error('Expert copy approval history integrity failure');
  if(r.state==="active"&&(!r.snapshotReceipt||!r.creationOperationId||!r.copyAgentId||!r.copyChatId||!r.copyProjectId||!r.requestId||
    !r.consent||typeof r.task?.instructions!=="string"||typeof r.task?.input!=="string"))throw Error("Expert copy activation receipt incomplete");
  if(r.finalSnapshotSource&&(!r.finalFenceSha256||r.finalSnapshotSource.sourceChatId!==r.copyChatId||
    r.finalSnapshotSource.intent.executionId!==executionId||r.finalSnapshotSource.intent.resourceStepId!==stepId||
    !r.copyAgentId||!r.finalSnapshotSource.agentIds.includes(r.copyAgentId)||r.finalSnapshotSource.agentIds.includes(r.sourceAgentId)))
    throw Error("Expert final capture source integrity failure");
  if(r.finalSnapshotReceipt){
    const {version,custodyId,boundaryId,sha256,byteLength,...source}=r.finalSnapshotReceipt;
    if(!r.finalSnapshotSource||version!==1||!custodyId||!boundaryId||!/^[a-f0-9]{64}$/.test(sha256)||
      !Number.isSafeInteger(byteLength)||byteLength<=0||stableJson(source)!==stableJson(r.finalSnapshotSource))
      throw Error("Expert final capture receipt integrity failure");
  }
  return r;
}
export function reserveBranchExpertCopy(db:Database.Database,input:BranchExpertCopyIdentity):BranchExpertCopyReceipt {
  const previous=readBranchExpertCopy(db,input.executionId,input.stepExecutionId);
  if(previous){if(stableJson(identity(previous))!==stableJson(input))throw Error("Expert copy reservation differs");return previous;}
  const receipt:BranchExpertCopyReceipt={schema:"branch-expert-copy.v1",...input,state:"reserved"};
  db.prepare("INSERT INTO branch_commands VALUES(?,?,?,?,?)").run(input.executionId,key(input.stepExecutionId),payloadHash(input),stableJson(receipt),new Date().toISOString());
  return receipt;
}
/** The caller has observed that this exact private capture never published. */
export function renewBranchExpertSnapshot(db:Database.Database,executionId:string,stepId:string,previous:CheckpointPackageSource,next:CheckpointPackageSource):boolean {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r||r.state!=="reserved"||r.snapshotReceipt||r.copyChatId||r.snapshotRetryHeld||stableJson(r.snapshotSource)!==stableJson(previous))throw Error("Temporary agent copy snapshot retry is fenced");
  const failures=[...(r.snapshotFailures??[]),{source:previous,reason:"source_changed" as const}];
  const exhausted=failures.length-(r.snapshotRetryBase??0)>=3;
  if(!exhausted&&(previous.checkpointId===next.checkpointId||stableJson({...previous,checkpointId:next.checkpointId})!==stableJson(next)))throw Error("Temporary agent copy retry changed its source identity");
  const updated:BranchExpertCopyReceipt={...r,snapshotSource:exhausted?previous:next,snapshotFailures:failures,...(exhausted?{snapshotRetryHeld:true}:{})};
  db.prepare("UPDATE branch_commands SET input_hash=?,result_json=? WHERE execution_id=? AND command_key=?").run(payloadHash(identity(updated)),stableJson(updated),executionId,key(stepId));
  return !exhausted;
}
export function resumeBranchExpertSnapshot(db:Database.Database,executionId:string,stepId:string):void {
  const r=readBranchExpertCopy(db,executionId,stepId),last=r?.snapshotFailures?.at(-1);
  if(!r||r.state!=="reserved"||r.snapshotReceipt||r.copyChatId||!r.snapshotRetryHeld||!last||last.reason!=="source_changed"||
    stableJson(last.source)!==stableJson(r.snapshotSource))throw Error("Temporary agent copy snapshot retry evidence is unavailable");
  const updated:BranchExpertCopyReceipt={...r,snapshotSource:{...r.snapshotSource,checkpointId:cryptoRandomId()},snapshotRetryHeld:false,snapshotRetryBase:r.snapshotFailures!.length};
  db.prepare("UPDATE branch_commands SET input_hash=?,result_json=? WHERE execution_id=? AND command_key=?").run(payloadHash(identity(updated)),stableJson(updated),executionId,key(stepId));
}
export function sealBranchExpertSnapshot(db:Database.Database,executionId:string,stepId:string,receipt:CheckpointPackageReceipt):void {
  const r=readBranchExpertCopy(db,executionId,stepId);if(!r||r.state!=="reserved")throw Error("Expert copy snapshot reservation unavailable");
  const {version,custodyId,boundaryId,sha256,byteLength,...source}=receipt;
  if(version!==1||!custodyId||!boundaryId||!sha256||!byteLength||stableJson(source)!==stableJson(r.snapshotSource))throw Error("Expert copy snapshot differs from its reservation");
  if(r.snapshotReceipt&&stableJson(r.snapshotReceipt)!==stableJson(receipt))throw Error("Expert copy snapshot already sealed differently");
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,snapshotReceipt:receipt}),executionId,key(stepId));
}
export function reserveBranchExpertChat(db:Database.Database,executionId:string,stepId:string,chat:{copyChatId:string;copyProjectId:string}):void {
  const r=readBranchExpertCopy(db,executionId,stepId);if(!r||r.state!=="reserved"||!r.snapshotReceipt||!chat.copyChatId||!chat.copyProjectId||chat.copyChatId===r.sourceChatId)throw Error("Expert copy Chat reservation invalid");
  if(r.copyChatId&&(r.copyChatId!==chat.copyChatId||r.copyProjectId!==chat.copyProjectId))throw Error("Expert copy Chat identity changed");
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,...chat}),executionId,key(stepId));
}
export function reserveBranchExpertImport(db:Database.Database,executionId:string,stepId:string,creationOperationId:string):void {
  const r=readBranchExpertCopy(db,executionId,stepId);if(!r||r.state!=="reserved"||!r.copyChatId||!creationOperationId)throw Error("Expert copy import reservation invalid");
  if(r.creationOperationId&&r.creationOperationId!==creationOperationId)throw Error("Expert copy import identity changed");
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,creationOperationId}),executionId,key(stepId));
}
export function reviewBranchExpertAccess(db:Database.Database,executionId:string,stepId:string,review:import("@ponderosa/core").AgentAccessImportReviewDto,choice?:NonNullable<import("@ponderosa/core").ImportAgentPackageRequest["accessSettingsResolution"]>,consent?:{snapshotSha256:string;reviewSha256:string;copySourceMemory:boolean;allowFindingsWriteback:boolean},approvalOrigin?:import("@ponderosa/core").BranchCopyApprovalOrigin):void {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r||r.state!=="reserved"||!r.copyChatId||!r.snapshotReceipt||r.creationOperationId)throw Error("Expert copy access review is unavailable");
  if(choice&&choice.reviewSha256!==review.reviewSha256)throw Error("Expert copy access review changed");
  if(consent&&(!choice||consent.reviewSha256!==review.reviewSha256||consent.snapshotSha256!==r.snapshotReceipt.sha256||typeof consent.copySourceMemory!=="boolean"||typeof consent.allowFindingsWriteback!=="boolean"))throw Error("Expert copy consent does not match this snapshot and review");
  if(approvalOrigin&&(!choice||!consent||approvalOrigin.actor?.kind!=='user'||approvalOrigin.actor.id!=='local-operator'||approvalOrigin.origin!=='operator_api'||typeof approvalOrigin.requestId!=='string'||!approvalOrigin.requestId||approvalOrigin.requestId.length>200))throw Error('Copy approval requires actual operator request provenance');
  const {accessChoice:previous,consent:previousConsent,...unchosen}=r;
  const approvalHistory=approvalOrigin&&choice&&consent?[...(r.approvalHistory??[]),{
    actor:approvalOrigin.actor,origin:approvalOrigin.origin,requestId:approvalOrigin.requestId,createdAt:new Date().toISOString(),
    snapshotSha256:consent.snapshotSha256,reason:'run_reviewed_temporary_copy' as const,resolution:choice,copySourceMemory:consent.copySourceMemory,allowFindingsWriteback:consent.allowFindingsWriteback,
  }]:r.approvalHistory;
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...unchosen,accessReview:review,...(choice?{accessChoice:choice}:{}),...(consent?{consent}:{}),...(approvalHistory?{approvalHistory}:{})}),executionId,key(stepId));
}
export function bindBranchExpertCopy(db:Database.Database,executionId:string,stepId:string,copy:{copyAgentId:string;copyChatId:string;copyProjectId:string;requestId:string;task:{instructions:string;input:string}}):void {
  const r=readBranchExpertCopy(db,executionId,stepId);if(!r||r.state!=="reserved"||!r.snapshotReceipt||!r.accessChoice||!r.consent||r.consent.reviewSha256!==r.accessChoice.reviewSha256||r.consent.snapshotSha256!==r.snapshotReceipt.sha256)throw Error("Expert copy source snapshot or explicit consent unavailable");
  if(!copy.copyAgentId||!copy.copyChatId||!copy.copyProjectId||!copy.requestId||typeof copy.task?.instructions!=="string"||typeof copy.task?.input!=="string"||!r.creationOperationId||copy.copyChatId!==r.copyChatId||copy.copyProjectId!==r.copyProjectId||copy.copyAgentId===r.sourceAgentId||copy.copyChatId===r.sourceChatId)throw Error("Expert copy destination identity invalid");
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,...copy,state:"active"}),executionId,key(stepId));
}

export function reserveBranchExpertFinal(db:Database.Database,executionId:string,stepId:string,source:CheckpointPackageSource,fenceSha256:string):void {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r||r.state!=="active"||!r.copyAgentId||!r.copyChatId||source.sourceChatId!==r.copyChatId||
    source.intent.executionId!==executionId||source.intent.resourceStepId!==stepId||!source.agentIds.includes(r.copyAgentId)||
    source.agentIds.includes(r.sourceAgentId)||!/^[a-f0-9]{64}$/.test(fenceSha256))throw Error("Expert final capture identity invalid");
  if(r.finalSnapshotSource){
    if(stableJson(r.finalSnapshotSource)!==stableJson(source)||r.finalFenceSha256!==fenceSha256)throw Error("Expert final capture reservation changed");
    return;
  }
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,finalSnapshotSource:source,finalFenceSha256:fenceSha256}),executionId,key(stepId));
}
export const EXPERT_FINAL_RETRY_STATUS = "Temporary agent copy final custody is pending while its source settles";
export const EXPERT_FINAL_UNKNOWN_STATUS = "Temporary agent copy final custody is held for source mutation reconciliation";

export function renewBranchExpertFinal(db:Database.Database,executionId:string,stepId:string,previous:CheckpointPackageSource,reason:ExpertFinalRetryReason,next?:CheckpointPackageSource):void {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r||r.state!=="active"||r.finalSnapshotReceipt||stableJson(r.finalSnapshotSource)!==stableJson(previous))throw Error("Temporary agent copy final capture retry is fenced");
  const discarded=reason==="source_changed"||reason==="interrupted";
  if(discarded!==Boolean(next))throw Error("Expert final retry does not match its capture disposition");
  if(next&&(previous.checkpointId===next.checkpointId||stableJson({...previous,checkpointId:next.checkpointId})!==stableJson(next)))throw Error("Temporary agent copy final retry changed its source identity");
  const failures=r.finalSnapshotFailures??[];
  const count=Math.min((r.finalSnapshotRetry?.count??failures.length)+1,7);
  const notBefore=Date.now()+Math.min(30_000,500*2**(count-1));
  // Custody retains the original attempt journals. Keep recent provenance and
  // backoff in the Branch row without growing that row indefinitely.
  const finalSnapshotFailures=discarded?[...failures.slice(-7),{source:previous,reason}]:failures;
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({
    ...r,finalSnapshotSource:next??previous,finalSnapshotFailures,
    finalSnapshotRetry:{notBefore,count,reason}
  }),executionId,key(stepId));
  db.prepare("UPDATE branch_resources SET error=? WHERE execution_id=? AND step_execution_id=?").run(reason==="writer_unknown"||reason==="memory_unknown"?EXPERT_FINAL_UNKNOWN_STATUS:EXPERT_FINAL_RETRY_STATUS,executionId,stepId);
}
export function sealBranchExpertFinal(db:Database.Database,executionId:string,stepId:string,receipt:CheckpointPackageReceipt):void {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r||r.state!=="active"||!r.finalSnapshotSource||!r.finalFenceSha256)throw Error("Expert final capture reservation unavailable");
  const {version,custodyId,boundaryId,sha256,byteLength,...source}=receipt;
  if(version!==1||!custodyId||!boundaryId||!/^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(byteLength)||byteLength<=0||
    stableJson(source)!==stableJson(r.finalSnapshotSource))throw Error("Expert final snapshot differs from its reservation");
  if(r.finalSnapshotReceipt&&stableJson(r.finalSnapshotReceipt)!==stableJson(receipt))throw Error("Expert final snapshot already sealed differently");
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...r,finalSnapshotReceipt:receipt}),executionId,key(stepId));
}

export function verifyBranchExpertFinal(db:Database.Database,executionId:string,stepId:string,sha256:string):void {
  const r=readBranchExpertCopy(db,executionId,stepId);
  if(!r?.finalSnapshotReceipt||r.finalSnapshotReceipt.sha256!==sha256)throw Error("Temporary agent copy final verification differs");
  const {finalSnapshotRetry:retry,...retained}=r;
  db.prepare("UPDATE branch_commands SET result_json=? WHERE execution_id=? AND command_key=?").run(stableJson({...retained,finalVerifiedSha256:sha256}),executionId,key(stepId));
  db.prepare("UPDATE branch_resources SET error=NULL WHERE execution_id=? AND step_execution_id=? AND error IN (?,?)").run(executionId,stepId,EXPERT_FINAL_RETRY_STATUS,EXPERT_FINAL_UNKNOWN_STATUS);
}
