import type Database from 'better-sqlite3';
import {createHash} from 'node:crypto';
import type {PromptInjectionSourceManifestDto,ProviderInputSourceManifest} from '@ponderosa/core';
import {stableJson} from './coordination-v3-canonical-json.js';
import {requireExactRunStartsDrained} from './provider-start-journal.js';

const sha256=(text:string)=>createHash('sha256').update(text).digest('hex');
type Run = {id:string; created_at:string; agent_id:string; project_id:string; scope_key:string; fencing_token:number; lease_owner:string;
  status:string; terminal_at:string|null; started_at:string|null; prompt_injection_state:string; provider_session_id:string|null;
  attached_at:string; consumed_at:string|null; activation_id:string};
type Injection = {id:string; kind:string; sequence:number; state:string; prompt_hash:string; exact_prompt:string|null;
  activation_ids_json:string; source_manifest_json:string|null; submitted_at:string|null; acknowledged_at:string|null;
  terminal_at:string|null; provider_turn_id:string|null; created_at:string};
type Packet = {execution_id:string; scheduler_run_id:string; agent_id:string; project_id:string;
  provider_prompt:string; prompt_hash:string; provider_system_prompt:string; system_prompt_hash:string; source_manifest_json:string};

/** Both journals are ordered; the provider packet can wrap the scheduler prompt. */
function exactTurn(db:Database.Database,run:Run,conversationId:string,submitted:boolean):boolean {
 const rows=db.prepare('SELECT * FROM scheduler_prompt_injections WHERE run_id=? LIMIT 2').all(run.id) as Injection[];
 const delivery=rows[0];
 if(rows.length!==1||!delivery||delivery.kind!=='turn'||delivery.sequence!==0||
    delivery.activation_ids_json!==stableJson([run.activation_id])||delivery.created_at!==run.attached_at||delivery.created_at!==run.created_at||
    !db.prepare('SELECT 1 FROM prompt_injection_members WHERE injection_id=? AND activation_id=?').get(delivery.id,run.activation_id)||
    db.prepare('SELECT 1 FROM prompt_injection_members WHERE injection_id=? AND activation_id<>?').get(delivery.id,run.activation_id))return false;
 if(submitted ? delivery.state!=='acknowledged'||!delivery.submitted_at||!delivery.acknowledged_at
    : delivery.state!=='cancelled'||delivery.terminal_at!==run.terminal_at||
      delivery.submitted_at!==null||delivery.acknowledged_at!==null||delivery.provider_turn_id!==null) return false;
 if(delivery.exact_prompt===null){
  if(submitted||run.started_at||delivery.prompt_hash!==''||delivery.source_manifest_json!==null)return false;
 }else{
  if(!delivery.exact_prompt||sha256(delivery.exact_prompt)!==delivery.prompt_hash||!delivery.source_manifest_json)return false;
  const manifest=JSON.parse(delivery.source_manifest_json) as PromptInjectionSourceManifestDto;
  if(stableJson(manifest)!==delivery.source_manifest_json||manifest.schemaVersion!==1||manifest.runId!==run.id||
    manifest.injectionId!==delivery.id||manifest.kind!=='turn'||stableJson(manifest.activationIds)!==delivery.activation_ids_json||
    stableJson(manifest.sources)!==stableJson([{kind:'activation',ref:run.activation_id}]))return false;
 }
 const packets=db.prepare('SELECT * FROM provider_inputs WHERE scheduler_run_id=? OR execution_id=? LIMIT 2').all(run.id,run.id) as Packet[];
 const packet=packets[0];
 // A scheduler compilation may finish before provider preparation starts.
 if(!packets.length)return !submitted&&run.started_at===null&&run.provider_session_id===null;
 if(packets.length!==1||!packet||!run.started_at||!delivery.exact_prompt||packet.execution_id!==run.id||
    packet.scheduler_run_id!==run.id||packet.agent_id!==run.agent_id||packet.project_id!==run.project_id||
    !packet.provider_prompt||sha256(packet.provider_prompt)!==packet.prompt_hash||
    (packet.provider_system_prompt?sha256(packet.provider_system_prompt):'')!==packet.system_prompt_hash)return false;
 const manifest=JSON.parse(packet.source_manifest_json) as ProviderInputSourceManifest;
 return stableJson(manifest)===packet.source_manifest_json&&[1,2,3].includes(manifest.schemaVersion)&&
    manifest.conversationId===conversationId&&stableJson(manifest.activationIds)===delivery.activation_ids_json&&
    Array.isArray(manifest.sources)&&manifest.sources.filter(s=>s.kind==='activation').length===1&&
    manifest.sources.some(s=>s.kind==='activation'&&s.ref===run.activation_id&&
      (manifest.schemaVersion===1||'delivery' in s&&s.delivery==='submitted'))&&
    !(manifest.schemaVersion===3&&manifest.nativeAction);
}

type ExactBranchRecoveryInput = {
  sourceRunId:string; reportId:string; requestId:string; agentId:string; projectId:string; conversationId:string;
  persistentRequestId?:string;
};

export function inspectExactBranchRecoveryProof(db:Database.Database,input:ExactBranchRecoveryInput):
  {sourceFence:number}|{reason:string} {
 const {sourceRunId,reportId,requestId,agentId,projectId,conversationId,persistentRequestId}=input;
 if(persistentRequestId!==undefined&&persistentRequestId!==requestId)return {reason:'The pinned resident does not own this Request.'};
 try{
  const originals=db.prepare(`SELECT run.*,member.*,run.id FROM scheduler_runs run
    JOIN scheduler_run_activations member ON member.run_id=run.id
    JOIN activation_sources link ON link.activation_id=member.activation_id
      AND link.source_kind='request' AND link.source_id=?
    WHERE run.id=? LIMIT 2`).all(requestId,sourceRunId) as Run[];
  const source=originals[0];
  const reportLineage=db.prepare(`SELECT repair.id,repair.agent_id,repair.project_id,repair.scope_key,
    json_extract(repair.payload_json,'$.resultRepair.sourceRunId') AS sourceRunId,
    json_extract(repair.payload_json,'$.requestId') AS requestId
    FROM activation_sources link JOIN agent_activations repair ON repair.id=link.activation_id
    WHERE link.source_kind='request' AND link.source_id=? AND repair.kind='coordination_request'
      AND json_type(repair.payload_json,'$.resultRepair') IS NOT NULL LIMIT 4097`).all(requestId) as Array<{
        id:string;agent_id:string;project_id:string;scope_key:string;sourceRunId:string;requestId:string;
      }>;
  if(reportLineage.length>4096||!reportLineage.some(row=>row.id===reportId)||
    reportLineage.some(row=>row.agent_id!==agentId||row.project_id!==projectId||
      row.scope_key!=='conversation:'+conversationId||row.sourceRunId!==sourceRunId||row.requestId!==requestId))return {reason:'The saved result repair lineage does not match the original Request and Run.'};
  const reportIds=stableJson(reportLineage.map(row=>row.id));
  if(db.prepare(`SELECT 1 FROM scheduler_prompt_injections injection
    JOIN scheduler_runs run ON run.id=injection.run_id
    JOIN json_each(injection.activation_ids_json) member
    WHERE run.agent_id=? AND member.value IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.run_id=run.id AND attached.activation_id=member.value)
    UNION ALL SELECT 1 FROM provider_inputs packet
    JOIN json_each(packet.source_manifest_json,'$.activationIds') member
    WHERE packet.agent_id=? AND member.value IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached
        WHERE attached.run_id=packet.scheduler_run_id AND attached.activation_id=member.value)
    LIMIT 1`).get(agentId,reportIds,agentId,reportIds))return {reason:'A result repair has a provider receipt without matching Run custody.'};
  const repairs=db.prepare(`SELECT run.*,member.*,run.id FROM scheduler_run_activations member
    JOIN scheduler_runs run ON run.id=member.run_id
    WHERE member.activation_id IN (SELECT value FROM json_each(?)) LIMIT 4097`)
   .all(reportIds) as Run[];
  if(originals.length!==1||!source||source.status!=='completed'||!source.consumed_at||
    source.prompt_injection_state!=='injected'||repairs.length>4096)return {reason:'The original completed Run or bounded result repair inventory could not be verified.'};
  // A failed Run retains its lease fence. Its cancellation and the sole turn
  // row share the exact terminal commit, and any actual start must match that fence.
  for(const run of [source,...repairs]){
   const original=run===source;
   if(!run.terminal_at||!Number.isSafeInteger(run.fencing_token)||run.fencing_token<1||
     run.project_id!==projectId||run.agent_id!==agentId||run.scope_key!==`conversation:${conversationId}`||
     (!original&&(run.status!=='failed'||run.consumed_at!==null||run.prompt_injection_state!=='not_injected'||
       run.fencing_token<=source.fencing_token))||
     db.prepare('SELECT 1 FROM scheduler_run_activations WHERE run_id=? AND activation_id<>?').get(run.id,run.activation_id)||
     db.prepare("SELECT 1 FROM provider_operation_outbox WHERE run_id=? AND state<>'completed'").get(run.id)||
     !exactTurn(db,run,conversationId,original))return {reason:'The original turn or a result repair has inconsistent or unsettled delivery evidence.'};
   try {
    requireExactRunStartsDrained(db,{runId:run.id,runFence:run.fencing_token,workerId:run.lease_owner,
      agentId,projectId,conversationId,persistentRequestId},original);
   } catch {
    return {reason:original?'The original Run provider start or process custody is unproven.':
      'A result repair provider start or process outcome is unresolved.'};
   }
  }
  return {sourceFence:source.fencing_token};
 }catch{
  return {reason:'The original Run or result repair contains unreadable custody evidence.'};
 }
}

export function hasExactBranchRecoveryProof(db:Database.Database,input:ExactBranchRecoveryInput):{sourceFence:number}|undefined {
 const proof=inspectExactBranchRecoveryProof(db,input);
 return 'sourceFence' in proof?proof:undefined;
}
