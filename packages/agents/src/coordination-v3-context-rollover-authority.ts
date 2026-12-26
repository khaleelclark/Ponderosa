import type { CoordinationV3ContextRecoveryAuthority } from "./coordination-v3-context-recovery-authority.js";
import { CapabilityPolicyStore } from "./capability-policy-store.js";
import { failedSettingsHandoffUnsubmittedSql, transitionUnsubmittedActivationSql } from "./coordination-v3-transition-unsubmitted.js";
import { createHash, randomUUID } from "node:crypto";
import {
  publicProviderFailureSummary,
  isGrantOnlyRestrictionsChange, runtimeRestrictions,
  TERMINAL_REQUEST_STATES,
  type CoordinationReplyAuthority,
  type CoordinationRequestState,
  type ProviderInstructionRevision,
  type RuntimeCapabilityRestrictions,
  type RuntimeInputFile,
} from "@ponderosa/core";
import type Database from "better-sqlite3";
import { MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES } from "@ponderosa/core/seed-history";
import type { CreateActivationV3Input } from "./coordination-v3-runtime-communication-authority.js";
import { REQUEST_SOURCE_LINEAGE_CTE } from "./coordination-v3-request-lineage.js";
import type { ContextRolloverState, ContextRolloverV3, CoordinationV3StoreOptions } from "./coordination-v3-types.js";
import { canonicalRefreshDeliverySha256, canonicalRefreshPolicySha256, pinCanonicalRefresh } from "./coordination-v3-canonical-refresh.js";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { hasUnresolvedHumanSteering, unfinishedHumanSourceActivationIds } from "./coordination-v3-required-reply-authority.js";
import { renderUnfinishedHumanTaskContext } from "./coordination-v3-task-objective.js";
import { delegationReplyOrigins, hasOutstandingDelegation, openWorkerQuestionSql, pendingTaskWakeIds, runOwnsAwaitedDelegation, taskOriginRunIds } from "./coordination-v3-task-lineage.js";
import type { DirectMessageHistoryProof } from "./direct-message-history.js";

const MAX_INTERNAL_ROLLOVER_FAILURE_CHARACTERS = 1_000;
const UNSAFE_INTERNAL_ROLLOVER_FAILURE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const CONTEXT_ROLLOVER_HANDOFF_GUIDANCE =
  "Produce only one concise, self-contained continuation handoff. Prefer clear sections for the objective, completed and unfinished work, blockers, exact next action, verified facts, and assumptions, but use any readable format. Include concrete references only when they materially help continuity. Keep the handoff at or below 20,000 Unicode characters. Do not call a tool, send a message, resume the task, or repeat its output contract; place the handoff only in the Work log. The Ponderosa runtime, not a provider tool call, owns session replacement.";

function boundedInternalRolloverFailure(error: string): string {
  const value = error.trim();
  if (!value || UNSAFE_INTERNAL_ROLLOVER_FAILURE.test(value)) {
    return "Context rollover failed due to an internal runtime error.";
  }
  return value.slice(0, MAX_INTERNAL_ROLLOVER_FAILURE_CHARACTERS);
}

/** The old tuple owns the isolated handoff; the target tuple owns the
 * replacement and the still-pending user work. */
export interface SettingsTransition {
  reason:"settings"|"voice"|"prompt";
  targetSystemPromptHash?:string; targetSystemPromptCompatibilityHash?:string; targetRestrictionsHash?:string; targetToolApprovalsHash?:string; restoredDecisionGrant?:true;
  activationId:string; sourceRunId:string; sourceFence:number;
  oldSessionId:string; oldContractHash:string;
  engineId:string; model:string; effort?:string; speed?:string;
  targetModel:string; targetEffort?:string; targetSpeed?:string;
  authorizationSignatureHash?:string; authorizationOriginRunId?:string;
  diagnostics?: { contractChanges: string[]; historyProof: "legacy_recovered" | "manifest_verified" | "existing_tail";
    instructionSources?: Array<keyof ProviderInstructionRevision["components"] | "unclassified">;
    targetInstructionRevision?: ProviderInstructionRevision;
    derivedDirectMessage?: DirectMessageHistoryProof; recoveredDirectActivationIds?: string[] };
}

/** One operator working-folder choice, retained on its existing rollover. */
export interface WorkingCopyTransition {
  mode:"shared"|"separate_git";
  oldCopy:{id:string;mode:"shared"|"separate_git";rootPath:string};
  appliedCopy?:{id:string;mode:"shared"|"separate_git";rootPath:string};
  mutationStarted?:boolean; keptCurrent?:boolean; freshContext?:boolean; failureMessage?:string;
  sourceRunId:string; oldSessionId:string; sourceFence:number; oldContractHash:string; settingsHash:string;
  authorizationSignatureHash?:string; authorizationOriginRunId?:string;
}

interface RolloverRow {
  id: string; project_id: string; agent_id: string; state: ContextRolloverState;
  old_provider_session_id: string; provider_session_generation: string;
  cycle_number: number;
  detected_occupancy: number | null; aggregate_tokens: number | null; threshold: number;
  context_window: number | null; low_water_mark: number;
  low_water_confirmation_required: number; source_run_id: string;
  trigger_kind: "automatic" | "human";
  compaction_cutoff_ordinal: number; compaction_cutoff_event_id: string | null;
  recent_tail_event_ids_json: string;
  recent_tail_hashes_json: string;
  source_activation_ids_json: string; scope_key: string; conversation_id: string | null;
  reply_authority_json: string | null;
  handoff_event_id: string | null; continuation_activation_id: string | null;
  replacement_session_id: string | null; visible_response_committed: number;
  continuity_waiting: number;
  replacement_run_id: string | null; replacement_prompt_hash: string | null;
  replacement_system_prompt_hash: string | null;
  replacement_manifest_hash: string | null;
  replacement_attempt: number;
  handoff_committed_at: string | null; session_retiring_at: string | null;
  continuation_ready_at: string | null; replacement_session_at: string | null;
  replacement_input_committed_at: string | null; replacement_verified_at: string | null;
  visible_response_committed_at: string | null;
  completion_reason: ContextRolloverV3["completionReason"] | null;
  failure_signal: ContextRolloverV3["failureSignal"] | null;
  failure_provenance: ContextRolloverV3["failureProvenance"];
  last_error: string | null; created_at: string; updated_at: string; terminal_at: string | null;
}

export class CoordinationV3ContextRolloverAuthority {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly createActivation: (input: CreateActivationV3Input) => string,
    private readonly recoveryAuthority: () => CoordinationV3ContextRecoveryAuthority,
    private readonly canonicalTaskDecisions: CoordinationV3StoreOptions["canonicalTaskDecisions"],
  ) {}

  /** The original handoff Activation is retained as durable transition
   * evidence even after consumption; retries must carry the identical marker. */
  settingsTransition(id:string):SettingsTransition|undefined {
    const rows=this.sqlite.prepare(`SELECT activation.payload_json FROM agent_activations activation
      JOIN activation_sources source ON source.activation_id=activation.id
      WHERE source.source_kind='context_rollover' AND source.source_id=? AND activation.kind='context_rollover_handoff'
      ORDER BY activation.created_at,activation.id`).all(id) as Array<{payload_json:string}>;
    let marker:SettingsTransition|undefined;
    for(const row of rows){
      const candidate=JSON.parse(row.payload_json)?.settingsTransition as SettingsTransition|undefined;
      if(!candidate)continue;
      if(marker && stableJson(marker)!==stableJson(candidate))throw new Error("Settings transition evidence is ambiguous");
      marker=candidate;
    }
    return marker;
  }

  workingCopyTransition(id:string):WorkingCopyTransition|undefined {
    const rows=this.sqlite.prepare(`SELECT a.payload_json FROM agent_activations a
      JOIN activation_sources s ON s.activation_id=a.id
      WHERE s.source_kind='context_rollover' AND s.source_id=? AND a.kind='context_rollover_handoff'
      ORDER BY a.created_at,a.id`).all(id) as Array<{payload_json:string}>;
    let marker:WorkingCopyTransition|undefined;
    for(const row of rows){const next=JSON.parse(row.payload_json)?.workingCopyTransition as WorkingCopyTransition|undefined;
      if(!next)continue;
      if(marker&&stableJson(marker)!==stableJson(next))throw Error('Working-folder transition evidence is ambiguous');
      marker=next;}
    return marker;
  }

  workingCopyTransitionForAgent(agentId:string):{rollover:ContextRolloverV3;change:WorkingCopyTransition}|undefined {
    const row=this.sqlite.prepare(`SELECT r.id FROM context_rollovers r WHERE r.agent_id=?
      AND EXISTS(SELECT 1 FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id
        WHERE s.source_kind='context_rollover' AND s.source_id=r.id AND a.kind='context_rollover_handoff'
          AND json_type(a.payload_json,'$.workingCopyTransition')='object')
      ORDER BY r.rowid DESC LIMIT 1`).get(agentId) as {id:string}|undefined;
    const rollover=row&&this.get(row.id),change=row&&this.workingCopyTransition(row.id);
    return rollover&&change?{rollover,change}:undefined;
  }

  updateWorkingCopyTransition(id:string,runId:string,fencingToken:number,fields:{mutationStarted?:true;failureMessage?:string}):void {
    this.sqlite.transaction(()=>{
      const r=this.get(id),marker=this.workingCopyTransition(id);
      const owned=r&&this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run JOIN scheduler_run_activations attached ON attached.run_id=run.id
        WHERE run.id=? AND run.agent_id=? AND run.fencing_token=? AND run.status IN ('leased','running') AND attached.activation_id=?`)
        .get(runId,r.agentId,fencingToken,r.continuationActivationId);
      if(!r||!marker||r.state!=='continuation_ready'||!owned)throw Error('The working-folder result lost its exact Run custody.');
      for(const [key,value] of Object.entries(fields))this.sqlite.prepare(`UPDATE agent_activations
        SET payload_json=json_set(payload_json,?,json(?)) WHERE kind='context_rollover_handoff'
        AND id IN(SELECT activation_id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?)`)
        .run('$.workingCopyTransition.'+key,JSON.stringify(value),id);
    })();
  }

  canKeepWorkingCopyTransition(id:string,freshContext=false):boolean {
    const r=this.sqlite.prepare('SELECT * FROM context_rollovers WHERE id=?').get(id) as RolloverRow|undefined,marker=this.workingCopyTransition(id);
    if(!r||!marker||!['failed','outcome_unknown'].includes(r.state))return false;
    const copy=freshContext?marker.appliedCopy:marker.oldCopy;
    if(!copy || (freshContext ? copy.mode!==marker.mode :
      marker.mutationStarted||marker.appliedCopy||r.replacement_input_committed_at||r.replacement_session_id))return false;
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM agents a WHERE a.id=? AND a.project_id=?
      AND ((a.active_session_id=? AND a.active_session_contract_hash=?) OR (?=1 AND a.active_session_id IS NULL))
      AND json_extract(a.working_copy_json,'$.id')=? AND json_extract(a.working_copy_json,'$.mode')=? AND json_extract(a.working_copy_json,'$.rootPath')=?
      AND json_extract(a.working_copy_json,'$.state')='ready'
      AND NOT EXISTS(SELECT 1 FROM scheduler_runs run WHERE run.agent_id=a.id AND run.status IN ('leased','running'))
      AND (?=1 OR NOT EXISTS (SELECT 1 FROM scheduler_runs run WHERE run.agent_id=a.id AND run.fencing_token>=?
        AND (run.status='outcome_unknown' OR run.prompt_injection_state='injecting')
        AND NOT (?='outcome_unknown' AND EXISTS (
          SELECT 1 FROM scheduler_run_activations attached
          JOIN agent_activations activation ON activation.id=attached.activation_id AND activation.kind='context_rollover_handoff'
          JOIN activation_sources owner ON owner.activation_id=activation.id AND owner.source_kind='context_rollover'
          WHERE attached.run_id=run.id AND owner.source_id=?))))
      AND NOT EXISTS(SELECT 1 FROM provider_operation_outbox outbox JOIN scheduler_runs run ON run.id=outbox.run_id
        WHERE run.agent_id=a.id AND outbox.state<>'completed')
      AND (?=1 OR NOT EXISTS(SELECT 1 FROM scheduler_runs run JOIN scheduler_run_activations attached ON attached.run_id=run.id
        WHERE attached.activation_id=? AND (run.prompt_injection_state<>'not_injected' OR run.provider_session_id IS NOT NULL)))
      AND NOT EXISTS(SELECT 1 FROM agent_run_pauses p WHERE p.agent_id=a.id AND p.state IN ('paused','resume_requested'))
      AND NOT EXISTS(SELECT 1 FROM provider_context_recovery_requests p WHERE p.agent_id=a.id AND p.state='unsupported_fenced')`)
      .get(r.agent_id,r.project_id,r.old_provider_session_id,marker.oldContractHash,Number(freshContext),
        copy.id,copy.mode,copy.rootPath,Number(freshContext),marker.sourceFence,r.state,r.id,Number(freshContext),r.continuation_activation_id));
  }

  keepWorkingCopyTransition(id:string,freshContext=false,now=new Date().toISOString()):void {
    this.sqlite.transaction(()=>{
      if(!this.canKeepWorkingCopyTransition(id,freshContext))throw Error('The exact working folder or transition changed.');
      this.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_set(payload_json,'$.workingCopyTransition.keptCurrent',json('true'),
        '$.workingCopyTransition.freshContext',json(?))
        WHERE kind='context_rollover_handoff' AND id IN(SELECT activation_id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?)`)
        .run(JSON.stringify(freshContext),id);
      this.sqlite.prepare(`UPDATE agent_activations SET state='cancelled',terminal_at=?,updated_at=?
        WHERE state IN ('pending','retry_pending') AND kind IN ('context_rollover_handoff','context_rollover_continuation')
        AND id IN (SELECT activation_id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?)`).run(now,now,id);
      this.sqlite.prepare(`UPDATE context_rollovers SET state='completed',completion_reason=NULL,last_error=NULL,
        terminal_at=?,updated_at=? WHERE id=? AND state IN ('failed','outcome_unknown')`).run(now,now,id);
    })();
  }

  /** Bind only setMode's returned canonical tuple under the exact replacement lease. */
  recordWorkingCopyTransitionCopy(input:{id:string;runId:string;fencingToken:number;
    previous:WorkingCopyTransition['oldCopy'];copy:WorkingCopyTransition['oldCopy']}):void {
    this.sqlite.transaction(()=>{
      const marker=this.workingCopyTransition(input.id),r=this.get(input.id);
      const known=marker?.appliedCopy??marker?.oldCopy;
      const owner=r&&this.sqlite.prepare(`SELECT a.working_copy_json FROM agents a JOIN scheduler_runs run ON run.agent_id=a.id
        JOIN scheduler_run_activations attached ON attached.run_id=run.id
        WHERE a.id=? AND a.project_id=? AND run.id=? AND run.fencing_token=? AND run.status IN ('leased','running')
          AND attached.activation_id=?`).get(r.agentId,r.projectId,input.runId,input.fencingToken,r.continuationActivationId) as {working_copy_json:string}|undefined;
      const copy=owner&&JSON.parse(owner.working_copy_json);
      if(!r||r.state!=='continuation_ready'||!known||stableJson(known)!==stableJson(input.previous)||
        !copy||copy.id!==input.copy.id||copy.mode!==input.copy.mode||copy.rootPath!==input.copy.rootPath)
        throw Error('Working-folder receipt lost its exact intent or Run ownership; preserve the folder and handoff.');
      this.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_set(payload_json,'$.workingCopyTransition.appliedCopy',json(?))
        WHERE kind='context_rollover_handoff' AND id IN(SELECT activation_id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?)`)
        .run(JSON.stringify(input.copy),r.id);
    })();
  }

  /** Explicit Save retry only before any replacement provider input. Never replay a handoff. */
  retryWorkingCopyTransition(id:string,now=new Date().toISOString()):void {
    this.sqlite.transaction(()=>{
      const row=this.sqlite.prepare('SELECT * FROM context_rollovers WHERE id=?').get(id) as RolloverRow|undefined;
      const marker=this.workingCopyTransition(id);
      if(!row||!marker||row.state!=='failed'||!row.handoff_event_id||row.replacement_input_committed_at||row.replacement_session_id)
        throw Error('Working-folder recovery is uncertain. Inspect Activity before another change.');
      const prior=this.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=?').get(row.continuation_activation_id) as {payload_json:string}|undefined;
      const injected=this.sqlite.prepare(`SELECT 1 FROM scheduler_runs r JOIN scheduler_run_activations attached ON attached.run_id=r.id
        WHERE attached.activation_id=? AND (r.prompt_injection_state<>'not_injected' OR r.provider_session_id IS NOT NULL
          OR EXISTS(SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=r.id AND (i.submitted_at IS NOT NULL OR i.state='outcome_unknown')))`)
        .get(row.continuation_activation_id);
      const known=marker.appliedCopy??marker.oldCopy;
      const accepted=this.sqlite.prepare(`SELECT 1 FROM agents WHERE id=? AND active_session_id=? AND active_session_contract_hash=?
        AND json_extract(working_copy_json,'$.id')=? AND json_extract(working_copy_json,'$.mode')=? AND json_extract(working_copy_json,'$.rootPath')=?`)
        .get(row.agent_id,row.old_provider_session_id,marker.oldContractHash,known.id,known.mode,known.rootPath);
      if(!prior||injected||!accepted)throw Error('Working-folder continuation cannot be safely retried; inspect its retained context.');
      const attempts=(this.sqlite.prepare(`SELECT count(*) n FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id
        WHERE s.source_kind='context_rollover' AND s.source_id=? AND a.kind='context_rollover_continuation'`).get(id) as {n:number}).n;
      const activationId=this.createActivation({projectId:row.project_id,agentId:row.agent_id,scopeKey:row.scope_key,
        kind:'context_rollover_continuation',priority:110,dispatchPolicy:'next_run',promptClass:'blocker',
        dedupeKey:`working-folder-retry:${id}:${attempts}`,payload:JSON.parse(prior.payload_json),sourceKind:'context_rollover',sourceId:id,now});
      this.sqlite.prepare(`UPDATE agent_activations SET payload_json=json_remove(payload_json,'$.workingCopyTransition.failureMessage')
        WHERE kind='context_rollover_handoff' AND id IN(SELECT activation_id FROM activation_sources WHERE source_kind='context_rollover' AND source_id=?)`).run(id);
      this.sqlite.prepare(`UPDATE context_rollovers SET state='continuation_ready',continuation_activation_id=?,
        replacement_run_id=NULL,last_error=NULL,failure_signal=NULL,terminal_at=NULL,updated_at=? WHERE id=?`)
        .run(activationId,now,id);
    })();
  }

  /** Read the exact same eligibility used by the transaction that reserves
   * a transition; callers must still recheck under that transaction. */
  settingsTransitionUnsubmittedActivation(input:{projectId:string;agentId:string;activationId:string;scopeKey:string}):boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM agent_activations a
      WHERE a.id=? AND a.project_id=? AND a.agent_id=? AND a.scope_key=?
        AND ${transitionUnsubmittedActivationSql('a')}`)
      .get(input.activationId,input.projectId,input.agentId,input.scopeKey));
  }

  private recordSettingsTransitionReservation(activationId: string, fingerprint: string): void {
    const [evidence, settings] = fingerprint.split(':');
    const inserted = this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
      VALUES(?,'settings_transition_reservation_wait',?)`).run(activationId,evidence);
    if (inserted.changes && settings) {
      this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
        VALUES(?,'settings_transition_reservation_config',?)`).run(activationId,fingerprint);
    }
  }

  /** Record only an exact, provably unsubmitted activation. The fingerprint is
   * caller-computed from source evidence and a separate effective settings pin. */
  holdSettingsTransitionReservation(input: { projectId:string; agentId:string; activationId:string; fingerprint:string }): boolean {
    if (!/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/u.test(input.fingerprint)) throw new Error("Invalid transition reservation fingerprint");
    return this.sqlite.transaction(() => {
      const pending=this.sqlite.prepare(`SELECT 1 FROM agent_activations a
        WHERE a.id=? AND a.agent_id=? AND a.project_id=?
          AND ${transitionUnsubmittedActivationSql('a')}`)
        .get(input.activationId,input.agentId,input.projectId);
      if (!pending) return false;
      this.recordSettingsTransitionReservation(input.activationId,input.fingerprint);
      return true;
    })();
  }

  /** Fence exact queued work whose old attempt evidence is uncertain. This
   * records no permission to execute or retry; later reads re-prove eligibility. */
  holdUncertainSettingsTransitionReservation(input: {
    projectId:string;agentId:string;activationId:string;scopeKey:string;fingerprint:string;
  }): boolean {
    if (!/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/u.test(input.fingerprint)) throw new Error("Invalid transition reservation fingerprint");
    return this.sqlite.transaction(() => {
      const queued=this.sqlite.prepare(`SELECT 1 FROM agent_activations a
        WHERE a.id=? AND a.project_id=? AND a.agent_id=? AND a.scope_key=? AND a.state IN ('pending','retry_pending')`)
        .get(input.activationId,input.projectId,input.agentId,input.scopeKey);
      if (!queued) return false;
      this.recordSettingsTransitionReservation(input.activationId,input.fingerprint);
      return true;
    })();
  }

  /** Re-evaluate only after the observed identity/settings fingerprint changes.
   * Uncertain rollover holds are independent and cannot be released here. */
  settingsTransitionReservationHeld(input: { projectId:string; agentId:string; activationId:string; fingerprint:string }): boolean {
    if (!/^[a-f0-9]{64}(?::[a-f0-9]{64})?$/u.test(input.fingerprint)) throw new Error("Invalid transition reservation fingerprint");
    return this.sqlite.transaction(() => {
      const holds = this.sqlite.prepare(`SELECT a.state, held.source_id, substr(config.source_id,66) AS settings
        FROM activation_sources held JOIN agent_activations a ON a.id=held.activation_id
        LEFT JOIN activation_sources config ON config.activation_id=held.activation_id
          AND config.source_kind='settings_transition_reservation_config' AND substr(config.source_id,1,64)=held.source_id
        WHERE a.id=? AND a.agent_id=? AND a.project_id=?
          AND held.source_kind='settings_transition_reservation_wait'`)
        .all(input.activationId,input.agentId,input.projectId) as {state:string;source_id:string;settings:string|null}[];
      if (!holds.length) return false;
      const held = ['pending','retry_pending','attached','outcome_unknown'].includes(holds[0]!.state);
      const [evidence, settings] = input.fingerprint.split(':');
      if (!held || holds.some(hold => hold.source_id === evidence && (!hold.settings || hold.settings === settings))) return held;
      const settingsChanged = Boolean(settings && holds.every(hold => hold.settings && hold.settings !== settings));
      // An edited queue entry or a later provider turn can change the evidence
      // without resolving the configuration that blocked this activation.
      const pending=this.sqlite.prepare(`SELECT 1 FROM agent_activations a
        WHERE a.id=? AND a.agent_id=? AND a.project_id=?
          AND ${transitionUnsubmittedActivationSql('a')}
          AND (? OR (
            NOT EXISTS (SELECT 1 FROM activation_sources edit WHERE edit.activation_id=a.id
              AND edit.source_kind='queued_message_revision')
            AND NOT EXISTS (
              SELECT 1 FROM scheduler_runs newer
              LEFT JOIN scheduler_prompt_injections accepted ON accepted.run_id=newer.id AND accepted.kind='turn'
              WHERE newer.agent_id=a.agent_id AND newer.project_id=a.project_id
                AND ((newer.status IN ('leased','running') AND newer.created_at>=a.created_at)
                  OR accepted.acknowledged_at>=a.created_at OR accepted.submitted_at>=a.created_at
                  OR EXISTS (
                    SELECT 1 FROM scheduler_run_activations prior_source
                    JOIN scheduler_runs prior ON prior.id=prior_source.run_id
                      AND prior.agent_id=a.agent_id AND prior.project_id=a.project_id AND prior.scope_key=a.scope_key
                    WHERE prior_source.activation_id=a.id AND newer.fencing_token>prior.fencing_token
                      AND accepted.state='acknowledged'
                  ))
            )
          ))`)
        .get(input.activationId,input.agentId,input.projectId,Number(settingsChanged));
      if (!pending) return true;
      this.sqlite.prepare(`DELETE FROM activation_sources WHERE activation_id=?
        AND source_kind IN ('settings_transition_reservation_wait','settings_transition_reservation_config')`).run(input.activationId);
      // Force full preflight after release and keep the old Run off the steering path.
      this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
        VALUES(?,'settings_transition_retry_pending','preflight')`).run(input.activationId);
      return false;
    })();
  }

  /** A changed effective target can release only a failure before any handoff
   * Run attached, with the exact original session still active. Anything that
   * might have reached a provider stays held for explicit recovery. */
  releaseUnstartedFailedSettingsTransition(input: {
    projectId:string; agentId:string; activationId:string; rolloverId:string;
    targetModel:string; targetEffort?:string; targetSpeed?:string;
  }): boolean {
    return this.sqlite.transaction(() => {
      const rollover=this.get(input.rolloverId);
      const marker=this.settingsTransition(input.rolloverId);
      if (!rollover || !marker || rollover.state!=='failed' ||
          rollover.projectId!==input.projectId || rollover.agentId!==input.agentId ||
          marker.activationId!==input.activationId || !input.targetModel?.trim() ||
          (marker.targetModel===input.targetModel && (marker.targetEffort??null)===(input.targetEffort??null) &&
           (marker.targetSpeed??null)===(input.targetSpeed??null))) return false;
      const safe=this.sqlite.prepare(`SELECT 1 FROM agent_activations original JOIN agents ag ON ag.id=original.agent_id
        WHERE original.id=? AND original.project_id=? AND original.agent_id=?
          AND ${transitionUnsubmittedActivationSql('original')}
          AND ag.project_id=original.project_id AND ag.deleted_at IS NULL AND ag.active_session_id=?
          AND ag.active_session_contract_hash=?
          AND NOT EXISTS(SELECT 1 FROM activation_sources src JOIN scheduler_run_activations attached
            ON attached.activation_id=src.activation_id
            WHERE src.source_kind='context_rollover' AND src.source_id=?)`)
        .get(input.activationId,input.projectId,input.agentId,marker.oldSessionId,marker.oldContractHash,input.rolloverId);
      if (!safe || rollover.handoffEventId || rollover.replacementRunId) return false;
      this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
        VALUES(?,'settings_transition_release',?)`).run(input.activationId,input.rolloverId);
      return true;
    })();
  }

  request(input: {
    projectId: string; agentId: string; oldProviderSessionId: string;
    providerSessionGeneration: string; detectedOccupancy?: number; aggregateTokens?: number;
    threshold: number; contextWindow?: number; lowWaterMark: number;
    triggerKind?: "automatic" | "human";
    settingsTransition?: SettingsTransition;
    workingCopyTransition?: WorkingCopyTransition;
    /** Explicit idle recovery with no provider-held unfinished work. */
    canonicalOnlyRefresh?: {
      fencingToken: number;
      afterFailedHandoff?: {
        rolloverId: string; continuationActivationId: string;
        deliverySha256: string; policySha256: string; engineId: string;
      };
    };
    /** Internal fallback: exact invoked recovery, not permission to replay its work. */
    recoveryReconstruction?: { recoveryId:string };
    sourceRunId: string;
    compactionCutoffOrdinal: number; compactionCutoffEventId: string;
    recentTail: Array<{ communicationEventId: string; contentSha256: string }>;
    sourceActivationIds: string[]; scopeKey: string; conversationId?: string;
    replyAuthority?: CoordinationReplyAuthority; visibleResponseCommitted?: boolean; now?: string;
  }): { rollover: ContextRolloverV3; created: boolean } {
    const now = input.now ?? new Date().toISOString();
    if (input.detectedOccupancy !== undefined && (!Number.isSafeInteger(input.detectedOccupancy) ||
        input.detectedOccupancy < 0) || input.triggerKind !== "human" && !input.settingsTransition && !input.recoveryReconstruction && input.detectedOccupancy === undefined) {
      throw new Error("context rollover requires valid measured occupancy or an explicit human refresh");
    }
    if (!Number.isSafeInteger(input.compactionCutoffOrdinal) || input.compactionCutoffOrdinal <= 0 ||
        !input.compactionCutoffEventId.trim()) {
      throw new Error("context rollover requires an exact positive canonical boundary");
    }
    if (input.recentTail.length === 0 ||
        Buffer.byteLength(JSON.stringify(input.recentTail), "utf8") > MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES ||
        new Set(input.recentTail.map((binding) => binding.communicationEventId)).size !== input.recentTail.length ||
        input.recentTail.some((binding) => !binding.communicationEventId.trim() || !/^[a-f0-9]{64}$/u.test(binding.contentSha256))) {
      throw new Error("context rollover requires a bounded unique content-hash-bound recent tail");
    }
    return this.sqlite.transaction(() => {
      let reconstructionPredecessorId:string|undefined;
      if(input.recoveryReconstruction) {
        if(input.canonicalOnlyRefresh||input.settingsTransition||input.workingCopyTransition||input.triggerKind==='human'||input.detectedOccupancy!==undefined)
          throw new Error('Reconstruction cannot impersonate a native measurement or another transition');
        const r=this.recoveryAuthority().assertReconstruction(input.agentId,input.recoveryReconstruction.recoveryId);
        if(r.projectId!==input.projectId||r.sourceRunId!==input.sourceRunId||r.scopeKey!==input.scopeKey||
          r.providerSessionId!==input.oldProviderSessionId||r.providerSessionId!==input.providerSessionGeneration)
          throw new Error('Reconstruction does not match its recovery source');
        reconstructionPredecessorId=this.recoveryAuthority().reconstructionPredecessor(r);
      }
      if(input.workingCopyTransition){
        const t=input.workingCopyTransition;
        if(input.triggerKind!=='human'||input.settingsTransition||input.canonicalOnlyRefresh||t.sourceRunId!==input.sourceRunId||t.oldSessionId!==input.oldProviderSessionId||
          !['shared','separate_git'].includes(t.mode)||!['shared','separate_git'].includes(t.oldCopy.mode)||
          !t.oldCopy.id||!t.oldCopy.rootPath||!Number.isSafeInteger(t.sourceFence)||t.sourceFence<1||
          !/^[a-f0-9]{64}$/.test(t.oldContractHash)||!/^[a-f0-9]{64}$/.test(t.settingsHash))throw Error('Invalid exact working-folder transition');
        const source=this.sqlite.prepare(`SELECT 1 FROM agents a JOIN scheduler_runs r ON r.agent_id=a.id
          WHERE a.id=? AND a.project_id=? AND a.active_session_id=? AND a.active_session_contract_hash=?
            AND json_extract(a.working_copy_json,'$.id')=? AND json_extract(a.working_copy_json,'$.rootPath')=? AND json_extract(a.working_copy_json,'$.mode')=?
            AND r.id=? AND r.provider_session_id=a.active_session_id AND r.fencing_token=? AND r.scope_key=?
            AND r.status='completed' AND r.prompt_injection_state='injected'
            AND EXISTS(SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=r.id AND i.kind='turn' AND i.state='acknowledged')
            AND NOT EXISTS(SELECT 1 FROM scheduler_runs later WHERE later.agent_id=a.id AND (later.status IN ('leased','running')
              OR later.fencing_token>r.fencing_token AND (later.status='outcome_unknown' OR later.prompt_injection_state='injecting' OR later.prompt_injection_state<>'not_injected')))`)
          .get(input.agentId,input.projectId,input.oldProviderSessionId,t.oldContractHash,t.oldCopy.id,t.oldCopy.rootPath,t.oldCopy.mode,input.sourceRunId,t.sourceFence,input.scopeKey);
        if(!source)throw Error('The saved working-folder context boundary changed; context and folder were retained.');
      }
      if(input.settingsTransition){
        const t=input.settingsTransition;
        const sameRuntimeSettings=t.model===t.targetModel && (t.effort??null)===(t.targetEffort??null) && (t.speed??'standard')===(t.targetSpeed??'standard');
        if(input.triggerKind==='human' || input.canonicalOnlyRefresh || t.sourceRunId!==input.sourceRunId ||
           !Number.isSafeInteger(t.sourceFence) || t.sourceFence<1 || !['codex','claude'].includes(t.engineId) ||
           !t.activationId || input.sourceActivationIds.includes(t.activationId) || !t.model?.trim() || !t.targetModel?.trim() ||
           !/^[a-f0-9]{64}$/u.test(t.oldContractHash) ||
           ((t.authorizationSignatureHash===undefined)!==(t.authorizationOriginRunId===undefined)) ||
           (t.authorizationSignatureHash!==undefined && (!/^[a-f0-9]{64}$/u.test(t.authorizationSignatureHash) || !t.authorizationOriginRunId?.trim())) || t.oldSessionId!==input.oldProviderSessionId ||
           t.oldSessionId!==input.providerSessionGeneration ||
           (t.reason!=='settings' && t.reason!=='voice' && t.reason!=='prompt') ||
           (t.targetSystemPromptHash!==undefined && !/^[a-f0-9]{64}$/u.test(t.targetSystemPromptHash)) ||
           (t.targetSystemPromptCompatibilityHash!==undefined && (!t.targetSystemPromptHash || !/^[a-f0-9]{64}$/u.test(t.targetSystemPromptCompatibilityHash))) ||
           (t.targetRestrictionsHash!==undefined && !/^[a-f0-9]{64}$/u.test(t.targetRestrictionsHash)) ||
           (t.targetToolApprovalsHash!==undefined && !/^[a-f0-9]{64}$/u.test(t.targetToolApprovalsHash)) ||
           (t.reason==='prompt' && (!/^[a-f0-9]{64}$/u.test(t.targetSystemPromptHash??'') ||
            t.model!==t.targetModel || (t.effort??null)!==(t.targetEffort??null) ||
            (t.speed??'standard')!==(t.targetSpeed??'standard'))) ||
           (t.reason==='settings' && sameRuntimeSettings && !t.targetRestrictionsHash))
          throw new Error("Invalid exact settings transition");
        const pending=this.sqlite.prepare(`SELECT 1 FROM agent_activations a JOIN agents ag ON ag.id=a.agent_id
          WHERE a.id=? AND a.project_id=? AND a.agent_id=? AND a.scope_key=?
            AND ${transitionUnsubmittedActivationSql('a')}
            AND ag.project_id=a.project_id AND ag.deleted_at IS NULL AND ag.active_engine=?
            AND ag.active_session_id=? AND ag.active_session_contract_hash=?`)
          .get(t.activationId,input.projectId,input.agentId,input.scopeKey,t.engineId,t.oldSessionId,t.oldContractHash);
        if (t.reason === "voice") {
          const row = this.sqlite.prepare(`SELECT a.kind,a.prompt_class,a.payload_json,r.id AS runtime_id,r.payload_json AS runtime_payload
            FROM agent_activations a JOIN activation_sources s ON s.activation_id=a.id AND s.source_kind='communication'
            JOIN runtime_communications r ON r.id=s.source_id AND r.project_id=a.project_id
            JOIN agents ag ON ag.id=a.agent_id AND ag.project_id=a.project_id
            JOIN conversations c ON c.id=ag.conversation_id AND c.project_id=a.project_id
            WHERE a.id=? AND a.agent_id=? AND a.project_id=? AND c.id=?`)
            .get(t.activationId,input.agentId,input.projectId,input.conversationId ?? '') as
              {kind:string;prompt_class:string;payload_json:string;runtime_id:string;runtime_payload:string}|undefined;
          let activation:any, accepted:any;
          try { activation=JSON.parse(row?.payload_json??'null'); accepted=JSON.parse(row?.runtime_payload??'null'); } catch { /* hold */ }
          const eventId=activation?.communication?.eventId, event=accepted?.communication, dispatch=accepted?.dispatch;
          const canonicalId=typeof eventId==='string' && this.sqlite.prepare("SELECT 1 FROM runtime_communications WHERE id=?").get(eventId)
            ? eventId : `dispatch:${eventId}:${input.agentId}`;
          if (!row || row.kind!=='human_message' || row.prompt_class!=='human' || typeof eventId!=='string' ||
              row.runtime_id!==canonicalId || activation?.dispatch?.voiceReply!==true ||
              event?.eventId!==eventId || event?.projectId!==input.projectId || event?.conversationId!==input.conversationId ||
              event?.intent!=='user_dm' || event?.sender?.kind!=='user' || event?.sender?.userId!=='local-operator' ||
              event?.audience?.kind!=='user_agents' || event?.audience?.userId!=='local-operator' ||
              !Array.isArray(event?.audience?.agentIds) || event.audience.agentIds.length!==1 ||
              event.audience.agentIds[0]!==input.agentId || event.document!==undefined ||
              dispatch?.voiceReply!==true || !['queue','steer'].includes(dispatch.activeRunDelivery) || dispatch.conversationId!==input.conversationId ||
              !Array.isArray(dispatch.recipients) || dispatch.recipients.length!==1 || dispatch.recipients[0]?.agentId!==input.agentId)
            throw new Error("Settings transition requires exact canonical unsubmitted voice work");
        }
        const source=this.sqlite.prepare(`SELECT 1 FROM scheduler_runs r WHERE r.id=? AND r.project_id=? AND r.agent_id=? AND r.scope_key=?
          AND r.status='completed' AND r.terminal_at IS NOT NULL AND r.prompt_injection_state='injected'
          AND r.provider_session_id=? AND r.fencing_token=?
          AND EXISTS (SELECT 1 FROM scheduler_prompt_injections turn WHERE turn.run_id=r.id AND turn.kind='turn' AND turn.state='acknowledged')
          AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections unresolved WHERE unresolved.run_id=r.id AND unresolved.state IN ('pending','submitted','outcome_unknown'))
          AND NOT EXISTS (SELECT 1 FROM scheduler_runs later WHERE later.agent_id=r.agent_id AND later.id<>r.id
            AND (later.status IN ('leased','running') OR later.fencing_token>r.fencing_token AND later.prompt_injection_state<>'not_injected'))`)
          .get(input.sourceRunId,input.projectId,input.agentId,input.scopeKey,t.oldSessionId,t.sourceFence);
        const packet=this.sqlite.prepare("SELECT source_manifest_json,system_prompt_hash FROM provider_inputs WHERE execution_id=? AND scheduler_run_id=? AND agent_id=? AND project_id=?")
          .get(input.sourceRunId,input.sourceRunId,input.agentId,input.projectId) as {source_manifest_json:string;system_prompt_hash:string}|undefined;
        let contract:any;
        try{const manifest=JSON.parse(packet?.source_manifest_json??'null');if(manifest?.schemaVersion===3)contract=manifest.normalRuntimeContract;}catch{/* hold */}
        if(!pending || !source || !contract || contract.contractHash!==t.oldContractHash || contract.engineId!==t.engineId ||
           (contract.model??null)!==t.model || (contract.effort??null)!==(t.effort??null) || (contract.speed??null)!==(t.speed??null))
          throw new Error("Settings transition source or pending work changed; original work remains queued");
        if(t.reason==='settings' && sameRuntimeSettings){
          const current=runtimeRestrictions(new CapabilityPolicyStore(this.sqlite).resolveForAgent(input.agentId),t.engineId);
          if(!isGrantOnlyRestrictionsChange(contract.capabilityRestrictions,current) ||
             t.targetRestrictionsHash!==createHash('sha256').update(JSON.stringify(current)).digest('hex') ||
             t.targetSystemPromptHash!==packet?.system_prompt_hash)
            throw new Error("Same-setting transition requires an exact capability grant with unchanged instructions");
        }
      }
      let sourceActivationIds = input.sourceActivationIds;
      if (input.canonicalOnlyRefresh) {
        const latest = this.sqlite.prepare(`SELECT id, status, provider_session_id, fencing_token, prompt_injection_state
          FROM scheduler_runs WHERE agent_id=? AND project_id=? AND prompt_injection_state<>'not_injected'
          ORDER BY fencing_token DESC LIMIT 1`).get(input.agentId, input.projectId) as {
            id: string; status: string; provider_session_id: string | null; fencing_token: number; prompt_injection_state: string;
          } | undefined;
        if (input.triggerKind !== "human" || latest?.id !== input.sourceRunId || latest.status !== "completed" ||
            latest.provider_session_id !== input.oldProviderSessionId || latest.prompt_injection_state !== "injected" ||
            latest.fencing_token !== input.canonicalOnlyRefresh.fencingToken || input.providerSessionGeneration !== input.oldProviderSessionId) {
          throw new Error("canonical context refresh requires the exact completed idle generation");
        }
        const recovery = input.canonicalOnlyRefresh.afterFailedHandoff;
        if (recovery) {
          // Manual compact can record a more recent uninjected failure as its
          // source. Bind its exact handoff to the generation, and prove the
          // accepted completed source independently above.
          const failed = this.sqlite.prepare(`SELECT 1 FROM context_rollovers prior
            WHERE prior.id=? AND prior.agent_id=? AND prior.project_id=? AND prior.scope_key=?
              AND prior.conversation_id=? AND prior.old_provider_session_id=?
              AND prior.provider_session_generation=? AND prior.trigger_kind='human'
              AND prior.cycle_number=(SELECT max(cycle_number) FROM context_rollovers
                WHERE agent_id=prior.agent_id AND provider_session_generation=prior.provider_session_generation)
              AND ${failedSettingsHandoffUnsubmittedSql('prior')}`).get(recovery.rolloverId, input.agentId,
                input.projectId, input.scopeKey, input.conversationId,
                input.oldProviderSessionId, input.providerSessionGeneration);
          const continuation = this.sqlite.prepare(`SELECT id, scope_key, state, kind, dispatch_policy,
            json_extract(payload_json,'$.communication.sender.kind') sender_kind,
            json_extract(payload_json,'$.communication.sender.userId') sender_id,
            EXISTS(SELECT 1 FROM scheduler_run_activations WHERE activation_id=activation.id) AS attached
            FROM agent_activations activation WHERE agent_id=? AND project_id=?
              AND state IN ('pending','retry_pending','attached') ORDER BY id LIMIT 2`)
            .all(input.agentId, input.projectId) as Array<{
              id: string; scope_key: string; state: string; kind: string; dispatch_policy: string; attached: number;
              sender_kind: string; sender_id: string;
            }>;
          const queued = continuation[0];
          if (!failed || continuation.length !== 1 || queued?.id !== recovery.continuationActivationId ||
              queued.scope_key !== input.scopeKey || queued.state !== 'pending' ||
              queued.kind !== 'human_message' || queued.dispatch_policy !== 'next_run' || queued.attached ||
              queued.sender_kind !== 'user' || queued.sender_id !== 'local-operator') {
            throw new Error("Canonical refresh requires the exact failed unsubmitted handoff and sole never-attempted human delivery");
          }
          if (canonicalRefreshDeliverySha256(this.sqlite, queued.id) !== recovery.deliverySha256 ||
              canonicalRefreshPolicySha256(this.sqlite, input.agentId, recovery.engineId) !== recovery.policySha256) {
            throw new Error("The reviewed delivery revision or reduced capability policy changed");
          }
          if (this.sqlite.prepare(`SELECT 1 FROM context_rollovers WHERE agent_id=? AND state IN
              ('requested','handoff_committed','session_retiring','continuation_ready','outcome_unknown')`).get(input.agentId)) {
            throw new Error("Unrelated provider retirement cleanup is still pending");
          }
        }
        // Only future, never-attempted human input may wait across retirement.
        // All older obligations and ambiguous deliveries retain their owners.
        // A terminal human delivery rejected before every provider boundary is
        // retained as a failed audit, rather than provider-held unfinished work.
        const unfinished = this.sqlite.prepare(`SELECT 1 FROM scheduler_runs WHERE agent_id=?
            AND (status IN ('leased','running','outcome_unknown') OR prompt_injection_state='injecting')
          UNION ALL SELECT 1 FROM scheduler_prompt_injections injection JOIN scheduler_runs run ON run.id=injection.run_id
            WHERE run.agent_id=? AND injection.state IN ('submitted','outcome_unknown')
          UNION ALL SELECT 1 FROM required_reply_obligations obligation WHERE agent_id=?
            AND obligation.state NOT IN ('satisfied','cancelled','superseded')
            AND NOT (obligation.state='failed' AND EXISTS (
              SELECT 1 FROM scheduler_runs failed JOIN scheduler_run_activations attached ON attached.run_id=failed.id
                JOIN agent_activations source ON source.id=attached.activation_id
              WHERE failed.id=obligation.run_id AND source.id=obligation.source_activation_id
                AND failed.agent_id=obligation.agent_id AND failed.project_id=obligation.project_id
                AND failed.scope_key=obligation.scope_key AND failed.status='failed' AND failed.terminal_at IS NOT NULL
                AND source.kind='human_message' AND source.state='failed' AND source.terminal_at IS NOT NULL
                AND source.terminal_outcome IS NOT NULL AND source.agent_id=failed.agent_id
                AND source.project_id=failed.project_id AND source.scope_key=failed.scope_key
                AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations history JOIN scheduler_runs attempt ON attempt.id=history.run_id
                  WHERE history.activation_id=source.id AND (attempt.prompt_injection_state<>'not_injected'
                    OR attempt.provider_session_id IS NOT NULL OR attempt.started_at IS NOT NULL
                    OR EXISTS (SELECT 1 FROM provider_inputs packet WHERE packet.scheduler_run_id=attempt.id)
                    OR EXISTS (SELECT 1 FROM scheduler_prompt_injections injection WHERE injection.run_id=attempt.id
                      AND (injection.state NOT IN ('pending','cancelled') OR injection.submitted_at IS NOT NULL
                        OR injection.acknowledged_at IS NOT NULL))))))
          UNION ALL SELECT 1 FROM coordination_joins WHERE owner_agent_id=? AND state='open'
          UNION ALL SELECT 1 FROM agent_activations activation WHERE activation.agent_id=? AND (
            activation.state='outcome_unknown' OR activation.state IN ('pending','retry_pending','attached') AND (
              activation.kind<>'human_message' OR EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=activation.id)))
          UNION ALL SELECT 1 FROM coordination_requests request WHERE (recipient_agent_id=? OR requester_agent_id=?)
            AND state NOT IN ('completed','failed','cancelled','superseded','expired','recipient_unavailable')
            AND NOT (request.state='open' AND request.requester_agent_id IS NULL AND request.origin_run_id IS NULL
              AND request.open_question_update_id IS NULL AND EXISTS (SELECT 1 FROM activation_sources source
                JOIN agent_activations activation ON activation.id=source.activation_id
                WHERE source.source_kind='request' AND source.source_id=request.id AND activation.agent_id=?
                  AND activation.kind='human_message' AND activation.state='pending'
                  AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=activation.id)))
          LIMIT 1`).get(...Array(8).fill(input.agentId));
        if (unfinished) throw new Error("Context Refresh is waiting for unfinished work or an uncertain outcome. Resolve its existing Request, Decision or recovery before refreshing.");
        sourceActivationIds = (this.sqlite.prepare(`SELECT DISTINCT attached.activation_id FROM scheduler_run_activations attached
          JOIN scheduler_runs run ON run.id=attached.run_id WHERE run.agent_id=? AND run.project_id=?
            AND run.provider_session_id=? AND run.prompt_injection_state='injected' ORDER BY attached.activation_id`)
          .all(input.agentId, input.projectId, input.oldProviderSessionId) as Array<{activation_id: string}>).map(row => row.activation_id);
      }
      const latest = this.sqlite.prepare(`
        SELECT * FROM context_rollovers
        WHERE agent_id = ? AND provider_session_generation = ?
        ORDER BY cycle_number DESC LIMIT 1
      `).get(input.agentId, input.providerSessionGeneration) as RolloverRow | undefined;
      // A delayed duplicate from an earlier completed cycle must resolve to
      // its original record even after a newer cycle has been requested.
      const matchingBoundary = this.sqlite.prepare(`
        SELECT * FROM context_rollovers
        WHERE agent_id = ? AND provider_session_generation = ?
          AND compaction_cutoff_ordinal = ? AND compaction_cutoff_event_id = ?
        ORDER BY cycle_number DESC LIMIT 1
      `).get(input.agentId, input.providerSessionGeneration,
        input.compactionCutoffOrdinal, input.compactionCutoffEventId) as RolloverRow | undefined;
      const existing = input.settingsTransition || input.canonicalOnlyRefresh?.afterFailedHandoff
        ? latest : matchingBoundary ?? latest;
      // Automatic pressure owns at most one attempt per durable cycle. A
      // restored headroom can start a later cycle in a later Run.
      // Failed handoffs cannot manufacture a rollover loop. A human may retry only
      // an attempt that failed before either a handoff or replacement candidate
      // became durable. That retry receives a new rollover ID and fresh frozen
      // boundary; recovery of a committed handoff remains bound to the original
      // record and can never be mistaken for a manual retry.
      if(existing&&input.workingCopyTransition&&!(existing.state==='completed'&&this.workingCopyTransition(existing.id)?.keptCurrent===true)){
        const retained=this.workingCopyTransition(existing.id);
        if(!retained||stableJson(retained)!==stableJson(input.workingCopyTransition))
          throw Error('Another context transition already owns this saved session; inspect its status before changing folders.');
      }
      if (existing && input.settingsTransition) {
        const prior=this.settingsTransition(existing.id);
        const settled=prior&&this.sqlite.prepare(`SELECT 1 FROM context_rollovers prior
          JOIN agent_activations original ON original.id=? AND original.project_id=prior.project_id
            AND original.agent_id=prior.agent_id AND original.scope_key=prior.scope_key
          WHERE prior.id=? AND ${failedSettingsHandoffUnsubmittedSql('prior')}
            AND (original.state='cancelled' OR EXISTS(SELECT 1 FROM activation_sources released
              WHERE released.activation_id=original.id AND released.source_kind='settings_transition_release'
                AND released.source_id=prior.id))`).get(prior.activationId,existing.id);
        if(!settled && prior && stableJson(prior)===stableJson(input.settingsTransition)) {
          if(existing.project_id!==input.projectId || existing.source_run_id!==input.sourceRunId ||
             existing.scope_key!==input.scopeKey || existing.compaction_cutoff_ordinal!==input.compactionCutoffOrdinal ||
             existing.compaction_cutoff_event_id!==input.compactionCutoffEventId ||
             existing.recent_tail_event_ids_json!==JSON.stringify(input.recentTail.map(binding=>binding.communicationEventId)) ||
             existing.recent_tail_hashes_json!==JSON.stringify(input.recentTail.map(binding=>binding.contentSha256)))
            throw new Error("Settings transition replay conflicts with its durable boundary");
          return {rollover:this.view(existing),created:false};
        }
        if((existing.state!=='completed' && !settled) || existing.project_id!==input.projectId ||
           existing.scope_key!==input.scopeKey || existing.old_provider_session_id!==input.oldProviderSessionId)
          throw new Error("A prior context transition remains active or uncertain");
      }
      if (existing && !input.settingsTransition && !input.recoveryReconstruction) {
        const terminalFailure = ["failed", "outcome_unknown"].includes(existing.state);
        const explicitSafeRetry = input.triggerKind === "human" &&
          terminalFailure &&
          existing.id === latest?.id &&
          existing.handoff_event_id === null &&
          existing.replacement_run_id === null;
        const nextHeadroomCycle = existing.id === latest?.id &&
          existing.state === "completed" && (["native_compaction", "headroom_restored"].includes(existing.completion_reason ?? "") || input.workingCopyTransition&&this.workingCopyTransition(existing.id)?.keptCurrent===true) &&
          (input.triggerKind === "human" || !matchingBoundary &&
            existing.compaction_cutoff_ordinal < input.compactionCutoffOrdinal &&
            existing.source_run_id !== input.sourceRunId);
        if (input.triggerKind === "human" && existing.trigger_kind === "automatic" &&
            !explicitSafeRetry && !nextHeadroomCycle) {
          throw new Error("context_refresh_already_underway");
        }
        // Further pressure from the same live source does not refreeze its tail.
        // The isolated handoff captures all accepted steering at the boundary.
        if (existing.state === 'requested' && existing.source_run_id === input.sourceRunId &&
            existing.project_id === input.projectId && existing.old_provider_session_id === input.oldProviderSessionId &&
            input.triggerKind !== 'human' && this.sqlite.prepare(`SELECT 1 FROM scheduler_runs
              WHERE id=? AND agent_id=? AND status='running'`).get(input.sourceRunId,input.agentId)) {
          return { rollover: this.view(existing), created: false };
        }
        if (existing.project_id !== input.projectId ||
            existing.old_provider_session_id !== input.oldProviderSessionId ||
            (!terminalFailure && !nextHeadroomCycle && (
              existing.compaction_cutoff_ordinal !== input.compactionCutoffOrdinal ||
              existing.compaction_cutoff_event_id !== input.compactionCutoffEventId ||
              existing.recent_tail_event_ids_json !== JSON.stringify(input.recentTail.map((binding) => binding.communicationEventId)) ||
              existing.recent_tail_hashes_json !== JSON.stringify(input.recentTail.map((binding) => binding.contentSha256))))) {
          throw new Error("context rollover provider generation replay conflicts with its durable owner");
        }
        if (!explicitSafeRetry && !nextHeadroomCycle) {
          return { rollover: this.view(existing), created: false };
        }
      }
      const id = randomUUID();
      if(input.recoveryReconstruction)this.recoveryAuthority().bindReconstruction(input.agentId,input.recoveryReconstruction.recoveryId,id,reconstructionPredecessorId);
      this.sqlite.prepare(`
        INSERT INTO context_rollovers (
          id, project_id, agent_id, state, old_provider_session_id,
          provider_session_generation, cycle_number, detected_occupancy, aggregate_tokens,
          threshold, context_window, low_water_mark, low_water_confirmation_required, source_run_id,
          trigger_kind,
          compaction_cutoff_ordinal, compaction_cutoff_event_id, recent_tail_event_ids_json,
          recent_tail_hashes_json,
          source_activation_ids_json, scope_key, conversation_id, reply_authority_json,
          visible_response_committed, visible_response_committed_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, input.projectId, input.agentId, input.oldProviderSessionId,
        input.providerSessionGeneration, (latest?.cycle_number ?? 0) + 1,
        input.detectedOccupancy ?? null, input.aggregateTokens ?? null,
        input.threshold, input.contextWindow ?? null, input.lowWaterMark,
        input.sourceRunId,
        input.triggerKind ?? "automatic",
        input.compactionCutoffOrdinal,
        input.compactionCutoffEventId,
        JSON.stringify(input.recentTail.map((binding) => binding.communicationEventId)),
        JSON.stringify(input.recentTail.map((binding) => binding.contentSha256)),
        JSON.stringify([...new Set(sourceActivationIds)].sort()), input.scopeKey,
        input.conversationId ?? null,
        input.replyAuthority ? JSON.stringify(input.replyAuthority) : null,
        input.visibleResponseCommitted ? 1 : 0,
        input.visibleResponseCommitted ? now : null,
        now, now,
      );
      if (input.canonicalOnlyRefresh || input.recoveryReconstruction) {
        this.sqlite.prepare(`UPDATE context_rollovers SET state='completed', completion_reason='no_continuation_required',
          terminal_at=? WHERE id=?`).run(now, id);
        const review = input.canonicalOnlyRefresh?.afterFailedHandoff;
        if (review) {
          pinCanonicalRefresh(this.sqlite, { agentId: input.agentId, rolloverId: id, activationId: review.continuationActivationId,
            deliverySha256: review.deliverySha256, policySha256: review.policySha256, engineId: review.engineId,
            sourceFence: input.canonicalOnlyRefresh!.fencingToken });
        }
        return { rollover: this.get(id)!, created: true };
      }
      this.createActivation({
        projectId: input.projectId,
        agentId: input.agentId,
        scopeKey: input.scopeKey,
        kind: "context_rollover_handoff",
        priority: 100,
        // The source task may have an exact output contract (for example,
        // reply only DONE). A rollover handoff therefore runs at the next
        // scheduler boundary on the retained old provider session, where its
        // bounded output cannot be confused with or override task output.
        dispatchPolicy: "next_run",
        promptClass: "blocker",
        dedupeKey: `context-rollover-handoff:${id}`,
        payload: {
          rolloverId: id,
          ...(input.workingCopyTransition?{workingCopyTransition:input.workingCopyTransition}:{}),
          ...(input.settingsTransition?{settingsTransition:input.settingsTransition,dispatch:{
            engine:input.settingsTransition.engineId,model:input.settingsTransition.model,
            ...(input.settingsTransition.effort?{effort:input.settingsTransition.effort}:{}),
            ...(input.settingsTransition.speed?{speed:input.settingsTransition.speed}:{}),
          }}:{}),
          ...(input.detectedOccupancy === undefined ? {} : { detectedOccupancy: input.detectedOccupancy }),
          threshold: input.threshold,
          instruction: `${input.settingsTransition?'The settings transition source Run has ended.':'The pressure source Run has ended.'} ${CONTEXT_ROLLOVER_HANDOFF_GUIDANCE}`,
        },
        sourceKind: "context_rollover",
        sourceId: id,
        now,
      });
      return { rollover: this.get(id)!, created: true };
    })();
  }

  /** Freeze again only at the isolated handoff boundary, after live steering ends. */
  rebindHandoffBoundary(input: {
    id: string; handoffRunId: string; fencingToken: number;
    bind: (communicationEventIds: string[]) => {
      canonicalOrdinal: number; communicationEventId: string;
      recentTail: Array<{ communicationEventId: string; contentSha256: string }>;
    };
    now?: string;
  }): ContextRolloverV3 {
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction(() => {
      const current = this.get(input.id);
      if (!current) throw new Error('context rollover not found');
      const handoff = this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run
        JOIN scheduler_run_activations attached ON attached.run_id=run.id
        JOIN agent_activations activation ON activation.id=attached.activation_id
        JOIN activation_sources source ON source.activation_id=activation.id
        WHERE run.id=? AND run.fencing_token=? AND run.status='leased' AND run.lease_expires_at>?
          AND run.prompt_injection_state='not_injected' AND run.side_effects_fenced_at IS NULL
          AND run.agent_id=? AND run.project_id=? AND run.scope_key=?
          AND activation.kind='context_rollover_handoff' AND source.source_kind='context_rollover' AND source.source_id=?`)
        .get(input.handoffRunId, input.fencingToken, now, current.agentId, current.projectId, current.scopeKey, input.id);
      const source = this.sqlite.prepare(`SELECT status FROM scheduler_runs
        WHERE id=? AND agent_id=? AND project_id=? AND scope_key=? AND provider_session_id=?`)
        .get(current.sourceRunId, current.agentId, current.projectId, current.scopeKey, current.oldProviderSessionId) as {status:string}|undefined;
      if (current.state !== 'requested' || !handoff || source?.status !== 'completed') {
        throw new Error('context rollover boundary requires the exact live handoff after its completed source');
      }
      const uncertain = this.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections
        WHERE run_id=? AND state IN ('pending','submitted','outcome_unknown') LIMIT 1`).get(current.sourceRunId);
      if (uncertain) throw new Error('context rollover boundary has unresolved source input');
      const activations = this.sqlite.prepare(`SELECT DISTINCT activation.id FROM scheduler_run_activations attached
        JOIN agent_activations activation ON activation.id=attached.activation_id
        WHERE attached.run_id=? AND activation.agent_id=? AND activation.project_id=? AND activation.scope_key=?
          AND EXISTS (SELECT 1 FROM scheduler_prompt_injections injection, json_each(injection.activation_ids_json) member
            WHERE injection.run_id=attached.run_id AND injection.state='acknowledged' AND member.value=activation.id)
        ORDER BY activation.id`).all(current.sourceRunId,current.agentId,current.projectId,current.scopeKey) as Array<{id:string}>;
      const communications = this.sqlite.prepare(`SELECT DISTINCT json_extract(runtime.payload_json,'$.communication.eventId') AS id
        FROM scheduler_run_activations attached JOIN activation_sources source ON source.activation_id=attached.activation_id
        JOIN runtime_communications runtime ON runtime.id=source.source_id AND source.source_kind='communication'
        WHERE attached.run_id=? AND runtime.project_id=?
          AND attached.activation_id IN (SELECT value FROM json_each(?))`)
        .all(current.sourceRunId,current.projectId,JSON.stringify(activations.map(row=>row.id))) as Array<{id:string|null}>;
      // The binder checks canonical scope, current revisions, hashes and rendered size.
      const boundary = input.bind([...new Set([...current.recentTailCommunicationEventIds,
        ...communications.flatMap(row=>row.id ? [row.id] : [])])]);
      const ids = activations.map(row=>row.id);
      this.sqlite.prepare(`UPDATE context_rollovers SET compaction_cutoff_ordinal=?, compaction_cutoff_event_id=?,
        recent_tail_event_ids_json=?,recent_tail_hashes_json=?,source_activation_ids_json=?,
        updated_at=?
        WHERE id=? AND state='requested'`).run(boundary.canonicalOrdinal,boundary.communicationEventId,
          JSON.stringify(boundary.recentTail.map(row=>row.communicationEventId)),
          JSON.stringify(boundary.recentTail.map(row=>row.contentSha256)),JSON.stringify(ids),now,current.id);
      return this.get(current.id)!;
    })();
  }

  get(id: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`SELECT * FROM context_rollovers WHERE id = ?`).get(id) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  ownerForGeneration(agentId: string, providerSessionGeneration: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE agent_id = ? AND provider_session_generation = ?
      ORDER BY cycle_number DESC
      LIMIT 1
    `).get(agentId, providerSessionGeneration) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  ownerForOldSession(agentId: string, oldProviderSessionId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE agent_id = ? AND old_provider_session_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(agentId, oldProviderSessionId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  activeForAgent(agentId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT * FROM context_rollovers WHERE agent_id = ?
        AND state IN ('requested','handoff_committed','session_retiring','continuation_ready')
      ORDER BY updated_at DESC, id DESC LIMIT 1
    `).get(agentId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  hasViableHandoffActivation(id: string): boolean {
    return this.sqlite.prepare(`
      SELECT 1
      FROM agent_activations activation
      JOIN activation_sources source
        ON source.activation_id = activation.id
        AND source.source_kind = 'context_rollover'
        AND source.source_id = ?
      WHERE activation.kind = 'context_rollover_handoff'
        AND activation.state IN ('pending','retry_pending')
        AND json_extract(activation.payload_json, '$.rolloverId') = ?
      LIMIT 1
    `).get(id, id) !== undefined;
  }

  retryHandoff(
    id: string,
    validationError: string,
    now = new Date().toISOString(),
  ): { rollover: ContextRolloverV3; scheduled: boolean } {
    return this.sqlite.transaction(() => {
      const current = this.get(id);
      if (!current) throw new Error("context rollover not found");
      if (current.state !== "requested" || current.handoffEventId) {
        return { rollover: current, scheduled: false };
      }
      const handoffAttempts = (this.sqlite.prepare(`
        SELECT COUNT(*) AS count
        FROM agent_activations activation
        JOIN activation_sources source ON source.activation_id = activation.id
        WHERE source.source_kind = 'context_rollover'
          AND source.source_id = ?
          AND activation.kind = 'context_rollover_handoff'
      `).get(id) as { count: number }).count;
      if (handoffAttempts >= 2) return { rollover: current, scheduled: false };
      const diagnostic = boundedInternalRolloverFailure(validationError);
      const transition=this.settingsTransition(id),folder=this.workingCopyTransition(id);
      this.sqlite.prepare(`
        UPDATE context_rollovers SET last_error = ?, updated_at = ?
        WHERE id = ? AND state = 'requested' AND handoff_event_id IS NULL
      `).run(`initial continuation handoff was unusable: ${diagnostic}`, now, id);
      this.createActivation({
        projectId: current.projectId,
        agentId: current.agentId,
        scopeKey: current.scopeKey,
        kind: "context_rollover_handoff",
        priority: 100,
        dispatchPolicy: "next_run",
        promptClass: "blocker",
        dedupeKey: `context-rollover-handoff-retry:${id}`,
        payload: {
          rolloverId: id,
          retryAttempt: 1,
          ...(folder?{workingCopyTransition:folder}:{}),
          ...(transition?{settingsTransition:transition,dispatch:{engine:transition.engineId,model:transition.model,
            ...(transition.effort?{effort:transition.effort}:{}),...(transition.speed?{speed:transition.speed}:{})}}:{}),
          instruction: `The previous continuation handoff could not be used because ${diagnostic}. Retry once. ${CONTEXT_ROLLOVER_HANDOFF_GUIDANCE}`,
        },
        sourceKind: "context_rollover",
        sourceId: id,
        now,
      });
      return { rollover: this.get(id)!, scheduled: true };
    })();
  }

  forReplacementSession(agentId: string, replacementSessionId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE agent_id = ? AND replacement_session_id = ?
      ORDER BY updated_at DESC, id DESC LIMIT 1
    `).get(agentId, replacementSessionId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  forContinuationRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT rollover.*
      FROM context_rollovers rollover
      JOIN scheduler_run_activations attached
        ON attached.activation_id = rollover.continuation_activation_id
      JOIN scheduler_runs run ON run.id = attached.run_id
      WHERE attached.run_id = ? AND run.agent_id = ?
        AND rollover.agent_id = run.agent_id
      ORDER BY rollover.updated_at DESC, rollover.id DESC LIMIT 1
    `).get(runId, agentId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  /** Resolve both the original continuation Activation and one explicitly
   * authorized recovery Activation to the exact rollover generation they may
   * replace. Ordinary Runs never become replacement candidates by carrying a
   * handoff-like prompt. */
  candidateForRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    const rows = this.sqlite.prepare(`
      SELECT DISTINCT rollover.*
      FROM context_rollovers rollover
      JOIN scheduler_runs run ON run.id = ? AND run.agent_id = ?
        AND run.agent_id = rollover.agent_id AND run.project_id = rollover.project_id
      JOIN scheduler_run_activations attached ON attached.run_id = run.id
      LEFT JOIN activation_sources recovery
        ON recovery.activation_id = attached.activation_id
        AND recovery.source_kind = 'context_rollover_recovery'
        AND recovery.source_id = rollover.id
      WHERE (
        attached.activation_id = rollover.continuation_activation_id
        OR recovery.activation_id IS NOT NULL
      )
      ORDER BY rollover.updated_at DESC, rollover.id DESC
    `).all(runId, agentId) as RolloverRow[];
    if (rows.length > 1) throw new Error("provider Run is attached to multiple context rollover generations");
    return rows[0] ? this.view(rows[0]) : undefined;
  }

  recoveryForRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT rollover.*
      FROM scheduler_run_activations attached
      JOIN scheduler_runs run ON run.id = attached.run_id
      JOIN activation_sources recovery
        ON recovery.activation_id = attached.activation_id
        AND recovery.source_kind = 'context_rollover_recovery'
      JOIN context_rollovers rollover ON rollover.id = recovery.source_id
      WHERE attached.run_id = ? AND run.agent_id = ?
        AND rollover.agent_id = run.agent_id
        AND rollover.state IN ('failed','outcome_unknown')
        AND rollover.handoff_event_id IS NOT NULL
      ORDER BY rollover.terminal_at DESC, rollover.updated_at DESC,
        rollover.id DESC
      LIMIT 1
    `).get(runId, agentId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  recoveryForRequest(requestId: string): ContextRolloverV3 | undefined {
    const row = this.sqlite.prepare(`
      SELECT rollover.*
      FROM agent_activations activation
      JOIN activation_sources request_source
        ON request_source.activation_id = activation.id
        AND request_source.source_kind = 'request'
        AND request_source.source_id = ?
      JOIN activation_sources recovery
        ON recovery.activation_id = activation.id
        AND recovery.source_kind = 'context_rollover_recovery'
      JOIN context_rollovers rollover ON rollover.id = recovery.source_id
      ORDER BY rollover.terminal_at DESC, rollover.updated_at DESC,
        rollover.id DESC
      LIMIT 1
    `).get(requestId) as RolloverRow | undefined;
    return row ? this.view(row) : undefined;
  }

  active(projectId?: string): ContextRolloverV3[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE state IN ('requested','handoff_committed','session_retiring','continuation_ready')
        AND (? IS NULL OR project_id = ?)
      ORDER BY updated_at, id
    `).all(projectId ?? null, projectId ?? null) as RolloverRow[];
    return rows.map(row => {
      const rollover = this.view(row);
      if (rollover.state === "session_retiring" && this.settingsTransition(rollover.id)) {
        rollover.retirementWaitReason = this.settingsRetirementWait(rollover);
      }
      return rollover;
    });
  }

  cancelledReplacements(): ContextRolloverV3[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE state = 'outcome_unknown'
        AND failure_signal = 'replacement_cancelled'
      ORDER BY terminal_at, id
    `).all() as RolloverRow[];
    return rows.map((row) => this.view(row));
  }

  canonicalAcceptanceCandidates(): ContextRolloverV3[] {
    const rows = this.sqlite.prepare(`
      SELECT * FROM context_rollovers
      WHERE replacement_session_id IS NOT NULL
        AND replacement_run_id IS NOT NULL
        AND replacement_verified_at IS NOT NULL
        AND handoff_event_id IS NOT NULL
        AND completion_reason IS NULL
      ORDER BY updated_at, id
    `).all() as RolloverRow[];
    return rows.map((row) => this.view(row));
  }

  /** Reconcile the narrow crash boundary where the canonical acceptance event
   * was fsynced and projected, but coordination completion did not commit. The
   * projected accepted snapshot and exact handoff consumption are required;
   * terminal failure state alone can never authorize a switch. */
  reconcileCanonicalAcceptance(input: {
    id: string;
    replacementSessionId: string;
    replacementRunId: string;
    handoffEventId: string;
    now?: string;
  }): ContextRolloverV3 {
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction(() => {
      const row = this.sqlite.prepare(`
        SELECT rollover.*, agent.active_session_id,
          handoff.consumed_by_execution_id, handoff.consumed_at
        FROM context_rollovers rollover
        JOIN agents agent ON agent.id = rollover.agent_id
        JOIN continuation_handoffs handoff
          ON handoff.id = rollover.handoff_event_id
          AND handoff.agent_id = rollover.agent_id
        WHERE rollover.id = ?
      `).get(input.id) as (RolloverRow & {
        active_session_id: string | null;
        consumed_by_execution_id: string | null;
        consumed_at: string | null;
      }) | undefined;
      if (!row || !row.replacement_verified_at ||
          row.replacement_session_id !== input.replacementSessionId ||
          row.replacement_run_id !== input.replacementRunId ||
          row.handoff_event_id !== input.handoffEventId ||
          row.active_session_id !== input.replacementSessionId ||
          row.consumed_by_execution_id !== input.replacementRunId || !row.consumed_at) {
        throw new Error("canonical context rollover acceptance is not exactly projected");
      }
      this.sqlite.prepare(`
        UPDATE context_rollovers
        SET state = 'completed', completion_reason = 'replacement_verified',
          last_error = NULL, updated_at = ?, terminal_at = COALESCE(terminal_at, ?)
        WHERE id = ? AND replacement_session_id = ?
          AND replacement_run_id = ? AND replacement_verified_at IS NOT NULL
      `).run(now, now, input.id, input.replacementSessionId, input.replacementRunId);
      return this.get(input.id)!;
    })();
  }

  failUnidentifiedReplacementAfterRestart(id: string, now = new Date().toISOString()): ContextRolloverV3 {
    this.sqlite.prepare(`
      UPDATE context_rollovers SET state = 'outcome_unknown',
        failure_provenance = 'internal',
        last_error = 'server restarted after replacement input commit but before the candidate provider session was durably identified',
        updated_at = ?, terminal_at = COALESCE(terminal_at, ?)
      WHERE id = ? AND state = 'continuation_ready'
        AND replacement_run_id IS NOT NULL AND replacement_input_committed_at IS NOT NULL
        AND replacement_session_id IS NULL AND replacement_verified_at IS NULL
    `).run(now, now, id);
    const result = this.get(id);
    if (!result || result.state !== "outcome_unknown") {
      throw new Error("context rollover is not an unidentified restart candidate");
    }
    return result;
  }

  commitHandoff(id: string, handoffEventId: string, now = new Date().toISOString()): ContextRolloverV3 {
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        UPDATE context_rollovers SET state = 'handoff_committed', handoff_event_id = ?,
          handoff_committed_at = COALESCE(handoff_committed_at, ?),
          last_error = NULL, updated_at = ?
        WHERE id = ? AND state IN ('requested','handoff_committed')
          AND (handoff_event_id IS NULL OR handoff_event_id = ?)
      `).run(handoffEventId, now, now, id, handoffEventId);
      // A manual rollover already supplied the bounded handoff. Retire only
      // the still-unclaimed request Activation so it cannot be coalesced into
      // the replacement Run alongside the continuation Activation.
      this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'cancelled', updated_at = ?, terminal_at = ?
        WHERE kind = 'context_rollover_handoff' AND state IN ('pending','retry_pending')
          AND id IN (
            SELECT activation_id FROM activation_sources
            WHERE source_kind = 'context_rollover' AND source_id = ?
          )
      `).run(now, now, id);
    })();
    const result = this.get(id);
    if (!result?.handoffEventId || result.handoffEventId !== handoffEventId) throw new Error("context rollover handoff conflict");
    return result;
  }

  beginRetiring(id: string, now = new Date().toISOString()): ContextRolloverV3 {
    this.sqlite.prepare(`
      UPDATE context_rollovers SET state = 'session_retiring',
        session_retiring_at = COALESCE(session_retiring_at, ?), updated_at = ?
      WHERE id = ? AND state IN ('handoff_committed','session_retiring') AND handoff_event_id IS NOT NULL
    `).run(now, now, id);
    const result = this.get(id);
    if (!result || !["session_retiring", "continuation_ready", "completed"].includes(result.state)) {
      throw new Error("context rollover is not ready to retire its session");
    }
    return result;
  }

  markVisibleResponseCommitted(agentId: string, sourceRunId: string, now = new Date().toISOString()): ContextRolloverV3 | undefined {
    this.sqlite.prepare(`
      UPDATE context_rollovers SET visible_response_committed = 1,
        visible_response_committed_at = COALESCE(visible_response_committed_at, ?), updated_at = ?
      WHERE agent_id = ? AND source_run_id = ?
        AND state IN ('requested','handoff_committed','session_retiring')
    `).run(now, now, agentId, sourceRunId);
    return this.activeForAgent(agentId);
  }

  /** A temporary grant may end while its exact Decision answer is queued.
   * The historic handoff remains immutable. Confirm under the restored old policy. */
  private settingsForDecisionConfirmation(r: ContextRolloverV3, transition: SettingsTransition): SettingsTransition {
    if (transition.reason !== "settings" || !transition.targetRestrictionsHash ||
        transition.model !== transition.targetModel || transition.effort !== transition.targetEffort ||
        (transition.speed ?? "standard") !== (transition.targetSpeed ?? "standard")) return transition;
    const current = runtimeRestrictions(new CapabilityPolicyStore(this.sqlite).resolveForAgent(r.agentId), transition.engineId);
    const hash = createHash("sha256").update(JSON.stringify(current)).digest("hex");
    if (hash === transition.targetRestrictionsHash) return transition;
    const packet = this.sqlite.prepare(`SELECT p.system_prompt_hash, json_extract(p.source_manifest_json,
        '$.normalRuntimeContract.capabilityRestrictions') restrictions
      FROM provider_inputs p JOIN scheduler_runs source ON source.id=p.scheduler_run_id
      WHERE p.execution_id=? AND p.agent_id=? AND p.project_id=? AND source.provider_session_id=?
        AND source.fencing_token=? AND json_extract(p.source_manifest_json, '$.schemaVersion')=3
        AND json_extract(p.source_manifest_json, '$.normalRuntimeContract.contractHash')=?
        AND json_extract(p.source_manifest_json, '$.normalRuntimeContract.engineId')=?`)
      .get(r.sourceRunId,r.agentId,r.projectId,r.oldProviderSessionId,transition.sourceFence,
        transition.oldContractHash,transition.engineId) as { system_prompt_hash: string; restrictions: string | null } | undefined;
    const prior = packet?.restrictions && JSON.parse(packet.restrictions) as RuntimeCapabilityRestrictions;
    return prior && packet?.system_prompt_hash === transition.targetSystemPromptHash && stableJson(prior) === stableJson(current)
      ? { ...transition, targetRestrictionsHash: hash, restoredDecisionGrant: true } : transition;
  }

  /** One startup retry of a restored-policy confirmation that never reached
   * the provider. Keep the old activation and its failed Run as audit evidence. */
  private canRetryDecisionConfirmation(r: ContextRolloverV3, transition: SettingsTransition): boolean {
    if (!transition.restoredDecisionGrant || !r.continuationActivationId || !r.handoffEventId) return false;
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM context_rollovers rollover
      JOIN agents owner ON owner.id=rollover.agent_id AND owner.project_id=rollover.project_id AND owner.deleted_at IS NULL
      JOIN agent_activations confirmation ON confirmation.id=rollover.continuation_activation_id
      JOIN scheduler_run_activations attached ON attached.activation_id=confirmation.id
      JOIN scheduler_runs candidate ON candidate.id=attached.run_id AND candidate.agent_id=owner.id
        AND candidate.project_id=rollover.project_id AND candidate.scope_key=rollover.scope_key
      WHERE rollover.id=? AND rollover.state='failed' AND rollover.replacement_run_id IS NULL
        AND rollover.replacement_input_committed_at IS NULL AND rollover.replacement_session_id IS NULL
        AND owner.active_session_id=rollover.old_provider_session_id AND owner.active_session_contract_hash=?
        AND confirmation.kind='context_rollover_continuation' AND confirmation.state='failed'
        AND confirmation.agent_id=owner.id AND confirmation.project_id=rollover.project_id AND confirmation.scope_key=rollover.scope_key
        AND EXISTS(SELECT 1 FROM activation_sources source WHERE source.activation_id=confirmation.id
          AND source.source_kind='context_rollover' AND source.source_id=rollover.id)
        AND json_extract(confirmation.payload_json,'$.settingsTransition.targetRestrictionsHash')=?
        AND (SELECT COUNT(*) FROM activation_sources s JOIN agent_activations a ON a.id=s.activation_id
          WHERE s.source_kind='context_rollover' AND s.source_id=rollover.id AND a.kind='context_rollover_continuation')=1
        AND (SELECT COUNT(*) FROM scheduler_run_activations a WHERE a.activation_id=confirmation.id)=1
        AND candidate.status='failed' AND candidate.terminal_at IS NOT NULL AND candidate.started_at IS NULL
        AND attached.consumed_at IS NULL AND candidate.prompt_injection_state='not_injected'
        AND candidate.provider_session_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM scheduler_runs r WHERE r.agent_id=owner.id AND r.status IN ('leased','running'))
        AND NOT EXISTS(SELECT 1 FROM provider_inputs p WHERE p.scheduler_run_id=candidate.id OR p.execution_id=candidate.id)
        AND NOT EXISTS(SELECT 1 FROM scheduler_prompt_injections i WHERE i.run_id=candidate.id AND
          (i.state NOT IN ('pending','cancelled') OR i.submitted_at IS NOT NULL OR i.acknowledged_at IS NOT NULL OR i.provider_turn_id IS NOT NULL))`)
      .get(r.id,transition.oldContractHash,transition.targetRestrictionsHash));
  }

  prepareContinuation(input: { id: string; now?: string }): ContextRolloverV3 {
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction(() => {
      const current = this.get(input.id);
      if (!current) throw new Error("context rollover not found");
      if (current.state === "completed" || current.state === "continuation_ready") return current;
      if (current.state !== "session_retiring" && current.state !== "failed") throw new Error("context rollover session is not retiring");
      if (hasUnresolvedHumanSteering(this.sqlite, current.sourceRunId)) return current;
      let transition = this.settingsTransition(input.id);
      const questionWake = transition && this.settingsQuestionWake(current);
      if (transition) {
        if (this.settingsRetirementWait(current, Boolean(questionWake))) return current;
        if (this.hasOutstandingDecisionWait(current)) {
          // Confirmation carries no task sources. The exact answer stays
          // queued until the fresh provider session has been verified.
          transition = this.settingsForDecisionConfirmation(current, transition);
        }
      }
      const retry = current.state === "failed";
      if (retry && (!transition || !this.canRetryDecisionConfirmation(current, transition))) return current;
      if (!transition && current.triggerKind === "automatic" && (this.hasOwnedDelegation(current) || this.hasOutstandingDecisionWait(current))) {
        const wake = pendingTaskWakeIds(this.sqlite, { projectId: current.projectId, agentId: current.agentId,
          scopeKey: current.scopeKey, replyRunId: current.sourceRunId, originRunIds: taskOriginRunIds(this.sqlite, current.sourceRunId) })
          .find(id => this.wakeBelongsToTask(current, id));
        if (wake) return this.bindDelegationWake(current, wake, now);
        if (this.hasOwnedDelegation(current, true) || this.hasOutstandingDecisionWait(current)) {
          this.sqlite.prepare(`UPDATE context_rollovers SET state = 'completed',
            completion_reason = 'no_continuation_required', continuity_waiting = 1,
            updated_at = ?, terminal_at = ? WHERE id = ? AND state = 'session_retiring'`)
            .run(now, now, current.id);
          return this.get(current.id)!;
        }
      }
      if (!transition && current.triggerKind !== "human" && (
        current.visibleResponseCommitted && !this.hasPendingSourceReply(current) ||
        !this.continuationObligationRemains(current)
      )) {
        this.sqlite.prepare(`
          UPDATE context_rollovers SET state = 'completed',
            completion_reason = 'no_continuation_required', updated_at = ?, terminal_at = ?
          WHERE id = ? AND state = 'session_retiring'
        `).run(now, now, input.id);
        return this.get(input.id)!;
      }
      const activationId = this.createActivation({
        projectId: current.projectId,
        agentId: current.agentId,
        scopeKey: current.scopeKey,
        kind: "context_rollover_continuation",
        // This must open the replacement generation before unrelated queued
        // work in another chat can claim the Agent's one active Run slot.
        priority: 110,
        dispatchPolicy: "next_run",
        promptClass: "blocker",
        dedupeKey: retry ? `context-rollover:${current.id}:unsubmitted-confirmation` : `context-rollover:${current.id}`,
        payload: {
          rolloverId: current.id,
          sourceRunId: current.sourceRunId,
          sourceActivationIds: transition ? [] : current.sourceActivationIds,
          ...(!transition && current.replyAuthority ? { replyAuthority: current.replyAuthority } : {}),
          ...(transition?{settingsTransition:transition,dispatch:{
            engine:transition.engineId,model:transition.targetModel,
            ...(transition.targetEffort?{effort:transition.targetEffort}:{}),
            ...(transition.targetSpeed?{speed:transition.targetSpeed}:{}),
          }}:{}),
          instruction: transition
            ? "Verify this settings-transition rollover in the fresh provider session. Use the bounded handoff only as non-authoritative continuity context. Do not publish Communication or resume queued work; provide one concise Work-log confirmation after reconstruction."
            : current.triggerKind === "human"
            ? "Verify this human-requested safe rollover in the fresh provider session. Use the bounded handoff only as non-authoritative continuity context. Do not publish Communication or resume unrelated work; provide one concise Work-log confirmation after reconstruction."
            : "Continue the unfinished task from the bounded continuation handoff in this fresh provider session. Preserve the original reply route and do not duplicate already committed communication.",
        },
        sourceKind: "context_rollover",
        sourceId: current.id,
        now,
      });
      if (questionWake) this.sqlite.prepare(`INSERT INTO activation_sources (activation_id, source_kind, source_id)
        VALUES (?, 'settings_transition_question', ?)`).run(activationId, questionWake);
      if (!transition && current.sourceActivationIds.length > 0) {
        const placeholders = current.sourceActivationIds.map(() => "?").join(", ");
        // The continuation executes only its bounded handoff Activation, but
        // inherits the source Run's canonical lineage. Request capability,
        // wake/source projections, automatic result publication, and terminal
        // settlement can therefore follow durable sources without attaching
        // or re-executing the original Activations.
        this.sqlite.prepare(`
          INSERT OR IGNORE INTO activation_sources (
            activation_id, source_kind, source_id
          )
          SELECT ?, source.source_kind, source.source_id
          FROM activation_sources source
          JOIN agent_activations original ON original.id = source.activation_id
          WHERE source.activation_id IN (${placeholders})
            AND original.project_id = ? AND original.agent_id = ?
        `).run(
          activationId,
          ...current.sourceActivationIds,
          current.projectId,
          current.agentId,
        );
      }
      this.sqlite.prepare(`
        UPDATE context_rollovers SET state = 'continuation_ready', continuation_activation_id = ?,
          continuation_ready_at = COALESCE(continuation_ready_at, ?), updated_at = ?,
          last_error = NULL, terminal_at = NULL, failure_signal = NULL, failure_provenance = 'internal'
        WHERE id = ? AND state IN ('session_retiring','failed')
      `).run(activationId, now, now, input.id);
      return this.get(input.id)!;
    })();
  }

  /** A delegation result supplies the wake; no polling or idle replacement Run.
   * Bind before leasing so the existing scheduler's candidate isolation applies. */
  bindWaitingWake(activationId: string, now: string): void {
    this.reconcileRetainedContinuity(now);
    const owners = this.sqlite.prepare(`SELECT rollover.* FROM context_rollovers rollover
      JOIN agent_activations wake ON wake.agent_id = rollover.agent_id
        AND wake.project_id = rollover.project_id AND wake.scope_key = rollover.scope_key
      JOIN agents owner ON owner.id = rollover.agent_id AND owner.deleted_at IS NULL
      WHERE wake.id = ? AND wake.state IN ('pending','retry_pending')
        AND rollover.state = 'completed' AND rollover.continuity_waiting = 1
      ORDER BY rollover.rowid DESC`)
      .all(activationId) as RolloverRow[];
    const matches = owners.map(row => this.view(row)).filter(r => this.wakeBelongsToTask(r, activationId));
    if (matches.length > 1) throw new Error("delegation wake has multiple retained continuity owners");
    if (matches[0]) this.bindDelegationWake(matches[0], activationId, now);
  }

  /** Retained working state is not an immortal session or task. Terminal
   * ownership removes its availability without rewriting the historical
   * handoff or fabricating a successful delivery. */
  reconcileRetainedContinuity(now: string): void {
    const rows = this.sqlite.prepare(`SELECT * FROM context_rollovers
      WHERE state = 'completed' AND continuity_waiting = 1`).all() as RolloverRow[];
    for (const row of rows) {
      const owner = this.sqlite.prepare(`SELECT 1 FROM agents owner
        JOIN scheduler_runs source ON source.agent_id = owner.id
        WHERE source.id = ? AND source.project_id = ? AND source.scope_key = ?
          AND source.status <> 'cancelled' AND owner.deleted_at IS NULL`)
        .get(row.source_run_id, row.project_id, row.scope_key);
      const roots = this.sqlite.prepare(`SELECT source_activation_id FROM required_reply_obligations
        WHERE run_id = ? AND json_extract(reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')`)
        .all(row.source_run_id) as Array<{ source_activation_id: string }>;
      const pending = roots.length ? roots.some(root => this.sqlite.prepare(`SELECT 1 FROM (
        SELECT obligation.state, run.status AS run_status FROM required_reply_obligations obligation
        JOIN scheduler_runs run ON run.id = obligation.run_id
        WHERE obligation.source_activation_id = ? AND obligation.agent_id = ?
          AND obligation.project_id = ? AND obligation.scope_key = ?
        ORDER BY run.rowid DESC LIMIT 1) WHERE run_status <> 'cancelled' AND state IN ('pending','recovery_pending','retried')`)
        .get(root.source_activation_id, row.agent_id, row.project_id, row.scope_key))
          || this.hasOutstandingDecisionWait(this.view(row))
        : !this.inheritedTaskIsTerminal(this.view(row)) &&
          (this.continuationObligationRemains(this.view(row)) || this.hasOwnedDelegation(this.view(row), true));
      if (!owner || !pending) this.sqlite.prepare(`UPDATE context_rollovers
        SET continuity_waiting = 0, updated_at = ? WHERE id = ? AND continuity_waiting = 1`).run(now, row.id);
    }
  }

  private settingsQuestionWake(r: ContextRolloverV3): string | undefined {
    const wakes = pendingTaskWakeIds(this.sqlite, {
      ...r, replyRunId: r.sourceRunId, originRunIds: taskOriginRunIds(this.sqlite, r.sourceRunId),
    });
    const exact = this.sqlite.prepare(`SELECT 1 FROM agent_activations wake
      WHERE wake.id = ? AND ${openWorkerQuestionSql('wake')} AND ${transitionUnsubmittedActivationSql('wake')}
        AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id = wake.id
          AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','settings_transition_reservation_wait'))`);
    return wakes.find(id => exact.get(id));
  }

  private settingsRetirementWait(
    r: ContextRolloverV3, questionAvailable?: boolean,
  ): ContextRolloverV3["retirementWaitReason"] {
    if (this.hasOutstandingDecisionWait(r, undefined, true)) return "decision";
    if (!(questionAvailable ?? Boolean(this.settingsQuestionWake(r))) && this.hasUnsettledDelegation(r)) return "delegation";
    return undefined;
  }

  /** A satisfied initial receipt is not task completion while its exact
   * Decision remains outstanding. Only the latest live scoped owner counts;
   * an answer wake must name that blocker in both provenance and payload. */
  private hasOutstandingDecisionWait(r: ContextRolloverV3, activationId?: string, ignoreQueuedAnswers = false): boolean {
    if (this.inheritedTaskIsTerminal(r)) return false;
    const blockers = this.sqlite.prepare(`SELECT DISTINCT latest.run_id, latest.blocking_decision_id
      FROM required_reply_obligations origin
      JOIN scheduler_runs source_run ON source_run.id = origin.run_id AND source_run.status <> 'cancelled'
      JOIN agents owner ON owner.id = origin.agent_id AND owner.deleted_at IS NULL
      JOIN required_reply_obligations latest ON latest.source_activation_id = origin.source_activation_id
        AND latest.agent_id = origin.agent_id AND latest.project_id = origin.project_id AND latest.scope_key = origin.scope_key
      JOIN scheduler_runs latest_run ON latest_run.id = latest.run_id AND latest_run.status <> 'cancelled'
      WHERE origin.run_id = ? AND origin.agent_id = ? AND origin.project_id = ? AND origin.scope_key = ?
        AND latest.run_id = (SELECT candidate.run_id FROM required_reply_obligations candidate
          JOIN scheduler_runs candidate_run ON candidate_run.id = candidate.run_id
          WHERE candidate.source_activation_id = origin.source_activation_id AND candidate.agent_id = origin.agent_id
            AND candidate.project_id = origin.project_id AND candidate.scope_key = origin.scope_key
          ORDER BY candidate_run.rowid DESC LIMIT 1)
        AND latest.blocking_decision_id IS NOT NULL
        AND (latest.state IN ('pending','recovery_pending','retried') OR (latest.delivery_phase = 'initial' AND latest.state = 'satisfied'))
        AND json_extract(latest.reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM agent_activations wake
          JOIN activation_sources provenance ON provenance.activation_id = wake.id AND provenance.source_kind = 'task_decision'
          WHERE wake.id = ? AND wake.agent_id = latest.agent_id AND wake.project_id = latest.project_id AND wake.scope_key = latest.scope_key
            AND provenance.source_id = latest.blocking_decision_id AND json_extract(wake.payload_json, '$.decision.id') = provenance.source_id))
      `).all(r.sourceRunId, r.agentId, r.projectId, r.scopeKey, activationId ?? null, activationId ?? null) as Array<{ run_id: string; blocking_decision_id: string }>;
    return ignoreQueuedAnswers
      ? blockers.some(blocker => !this.hasQueuedCanonicalDecisionAnswer(r, blocker.run_id, blocker.blocking_decision_id))
      : blockers.length > 0;
  }

  /** A different wake may unblock this reservation only with the exact
   * response persisted by the host and its canonical delivery identity. */
  private hasQueuedCanonicalDecisionAnswer(r: ContextRolloverV3, ownerRunId: string, decisionId: string): boolean {
    if (!this.canonicalTaskDecisions) return false;
    const messageId = `decision:${decisionId}:response`;
    const wake = this.sqlite.prepare(`SELECT json_extract(wake.payload_json, '$.decision.response') AS response
      FROM agent_activations wake
      JOIN activation_sources task ON task.activation_id = wake.id AND task.source_kind = 'task_decision'
      JOIN activation_sources message ON message.activation_id = wake.id AND message.source_kind = 'message'
      WHERE wake.kind = 'human_message' AND wake.agent_id = ? AND wake.project_id = ? AND wake.scope_key = ?
        AND task.source_id = ? AND json_extract(wake.payload_json, '$.decision.id') = task.source_id
        AND message.source_id = ? AND wake.dedupe_key = ?
        AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id = wake.id
          AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','settings_transition_reservation_wait'))
        AND ${transitionUnsubmittedActivationSql('wake')}`)
      .get(r.agentId, r.projectId, r.scopeKey, decisionId, messageId, `message:${messageId}`) as { response: string | null } | undefined;
    if (!wake?.response) return false;
    try {
      const origins = new Set(taskOriginRunIds(this.sqlite, ownerRunId));
      const decision = this.canonicalTaskDecisions(origins).find(d => d.id === decisionId);
      if (!decision?.blocking || !decision.coordinationRunId || !origins.has(decision.coordinationRunId) ||
          decision.agentId !== r.agentId || decision.projectId !== r.projectId ||
          (decision.conversationId ? `conversation:${decision.conversationId}` : `agent:${decision.agentId}`) !== r.scopeKey ||
          !decision.response || (decision.status !== 'resolved' && !(decision.status === 'cancelled' && decision.response.skipped))) return false;
      return stableJson(JSON.parse(wake.response)) === stableJson(decision.response);
    } catch {
      return false;
    }
  }

  private hasOwnedDelegation(r: ContextRolloverV3, outstanding = false): boolean {
    if (this.inheritedTaskIsTerminal(r)) return false;
    const origins = taskOriginRunIds(this.sqlite, r.sourceRunId);
    if (!outstanding) return origins.some(id => runOwnsAwaitedDelegation(this.sqlite, id));
    const roots = this.sqlite.prepare(`SELECT source_activation_id, blocking_decision_id
      FROM required_reply_obligations WHERE run_id = ? AND delivery_phase = 'final'
        AND state IN ('pending','recovery_pending','retried')`)
      .all(r.sourceRunId) as Array<{ source_activation_id: string; blocking_decision_id: string | null }>;
    if (roots.length) return roots.some(root => Boolean(root.blocking_decision_id) || hasOutstandingDelegation(this.sqlite, {
      sourceActivationId: root.source_activation_id, projectId: r.projectId,
      agentId: r.agentId, scopeKey: r.scopeKey, runId: r.sourceRunId,
    }));
    return this.hasUnsettledDelegation(r);
  }

  /** A settings confirmation can precede delivery of settled results. Only
   * actual Requests or Joins still in flight keep the old task waiting. */
  private hasUnsettledDelegation(r: ContextRolloverV3): boolean {
    if (this.inheritedTaskIsTerminal(r)) return false;
    const origins = JSON.stringify(taskOriginRunIds(this.sqlite, r.sourceRunId));
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM coordination_requests
      WHERE origin_run_id IN (SELECT value FROM json_each(?)) AND project_id = ? AND requester_agent_id = ?
        AND COALESCE(json_extract(payload_json, '$.completionMode'), '') <> 'record'
        AND state NOT IN (SELECT value FROM json_each(?))
      UNION ALL SELECT 1 FROM coordination_joins
      WHERE origin_run_id IN (SELECT value FROM json_each(?)) AND project_id = ? AND owner_agent_id = ?
        AND state = 'open' LIMIT 1`)
      .get(origins, r.projectId, r.agentId, JSON.stringify([...TERMINAL_REQUEST_STATES]), origins, r.projectId, r.agentId));
  }

  private inheritedTaskIsTerminal(r: ContextRolloverV3): boolean {
    const inherited = this.sqlite.prepare(`${REQUEST_SOURCE_LINEAGE_CTE}
      SELECT DISTINCT request.state FROM request_source_lineage lineage
      JOIN coordination_requests request ON request.id = lineage.request_id
      WHERE lineage.activation_id IN (SELECT value FROM json_each(?))
        AND request.recipient_agent_id = ? AND request.project_id = ?`)
      .all(JSON.stringify(r.sourceActivationIds), r.agentId, r.projectId) as Array<{ state: CoordinationRequestState }>;
    return inherited.length > 0 && inherited.every(request => TERMINAL_REQUEST_STATES.has(request.state));
  }

  private wakeBelongsToTask(r: ContextRolloverV3, activationId: string): boolean {
    const source = this.sqlite.prepare(`SELECT status FROM scheduler_runs
      WHERE id = ? AND agent_id = ? AND project_id = ? AND scope_key = ?`)
      .get(r.sourceRunId, r.agentId, r.projectId, r.scopeKey) as { status: string } | undefined;
    if (!source || source.status === 'cancelled') return false;
    const taskRuns = taskOriginRunIds(this.sqlite, r.sourceRunId);
    const origins = delegationReplyOrigins(this.sqlite, activationId).filter(origin => origin.sourceActivationId
      ? origin.runId === r.sourceRunId : taskRuns.includes(origin.runId));
    if (!origins.length) return false;
    const roots = this.sqlite.prepare(`SELECT source_activation_id FROM required_reply_obligations WHERE run_id = ?`)
      .all(r.sourceRunId) as Array<{ source_activation_id: string }>;
    if (!roots.length) return this.continuationObligationRemains(r);
    const matchingRoots = roots.filter(root => origins.some(origin =>
      origin.sourceActivationId === null || origin.sourceActivationId === root.source_activation_id));
    return this.hasOutstandingDecisionWait(r, activationId) || matchingRoots.some(root => Boolean(this.sqlite.prepare(`SELECT 1 FROM (
      SELECT obligation.state, obligation.delivery_phase, obligation.blocking_decision_id, run.status AS run_status FROM required_reply_obligations obligation
      JOIN scheduler_runs run ON run.id = obligation.run_id
      WHERE obligation.source_activation_id = ? AND obligation.agent_id = ?
        AND obligation.project_id = ? AND obligation.scope_key = ?
      ORDER BY run.rowid DESC LIMIT 1) WHERE run_status <> 'cancelled' AND state IN ('pending','recovery_pending','retried')
        AND NOT (delivery_phase = 'initial' AND blocking_decision_id IS NOT NULL)`)
      .get(root.source_activation_id, r.agentId, r.projectId, r.scopeKey)));
  }

  private bindDelegationWake(r: ContextRolloverV3, activationId: string, now: string): ContextRolloverV3 {
    this.sqlite.prepare(`UPDATE context_rollovers SET state = 'continuation_ready',
      continuity_waiting = 0, completion_reason = NULL, terminal_at = NULL,
      continuation_activation_id = ?, continuation_ready_at = ?, updated_at = ?
      WHERE id = ? AND (state = 'session_retiring' OR (state = 'completed' AND continuity_waiting = 1))`)
      .run(activationId, now, now, r.id);
    this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources (activation_id, source_kind, source_id)
      VALUES (?, 'context_rollover', ?)` ).run(activationId, r.id);
    this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources (activation_id, source_kind, source_id)
      SELECT ?, source.source_kind, source.source_id FROM activation_sources source
      JOIN agent_activations original ON original.id = source.activation_id
      WHERE source.activation_id IN (SELECT value FROM json_each(?))
        AND original.agent_id = ? AND original.project_id = ? AND original.scope_key = ?`)
      .run(activationId, JSON.stringify(r.sourceActivationIds), r.agentId, r.projectId, r.scopeKey);
    return this.get(r.id)!;
  }

  recordReplacementSessionForRun(runId: string, agentId: string, replacementSessionId: string, now = new Date().toISOString()): ContextRolloverV3 | undefined {
    return this.sqlite.transaction(() => {
      const candidate = this.candidateForRun(runId, agentId);
      if (!candidate) return undefined;
      if (candidate.replacementRunId !== runId || !candidate.replacementInputCommittedAt) {
        throw new Error("context rollover replacement input is not durably committed");
      }
      const current = this.sqlite.prepare(`
        SELECT rollover.*, provider.prompt_hash AS current_prompt_hash,
          provider.system_prompt_hash AS current_system_prompt_hash,
          provider.source_manifest_json AS current_source_manifest_json
        FROM context_rollovers rollover
        JOIN scheduler_runs run ON run.id = ? AND run.agent_id = ?
          AND run.project_id = rollover.project_id
        JOIN provider_inputs provider ON provider.scheduler_run_id = run.id
          AND provider.agent_id = run.agent_id AND provider.project_id = run.project_id
        WHERE rollover.agent_id = run.agent_id
          AND rollover.replacement_run_id = run.id
      `).get(runId, agentId) as (RolloverRow & {
        current_prompt_hash: string;
        current_system_prompt_hash: string;
        current_source_manifest_json: string;
      }) | undefined;
      if (!current) throw new Error("context rollover replacement Run binding is unavailable");
      const currentManifestHash = createHash("sha256")
        .update(current.current_source_manifest_json).digest("hex");
      if (current.replacement_prompt_hash !== current.current_prompt_hash ||
          current.replacement_system_prompt_hash !== current.current_system_prompt_hash ||
          current.replacement_manifest_hash !== currentManifestHash) {
        throw new Error("context rollover replacement input changed after its durable commit");
      }
      if (current.replacement_session_id) {
        if (current.replacement_session_id !== replacementSessionId) {
          throw new Error("context rollover replacement session conflict");
        }
        return this.view(current);
      }
      if (current.state !== "continuation_ready") {
        throw new Error("context rollover is not ready for a replacement session");
      }
      if (!current.replacement_input_committed_at) {
        throw new Error("context rollover replacement input is not durably committed");
      }
      this.sqlite.prepare(`
        UPDATE context_rollovers SET replacement_session_id = ?,
          replacement_session_at = COALESCE(replacement_session_at, ?), updated_at = ?
        WHERE id = ? AND replacement_run_id = ?
          AND replacement_session_id IS NULL AND state = 'continuation_ready'
      `).run(replacementSessionId, now, now, current.id, runId);
      return this.get(current.id)!;
    })();
  }

  commitReplacementInputForRun(runId: string, agentId: string, now = new Date().toISOString()): ContextRolloverV3 | undefined {
    return this.sqlite.transaction(() => {
      const row = this.sqlite.prepare(`
        SELECT rollover.*, provider.provider_prompt, provider.prompt_hash, provider.system_prompt_hash,
          provider.source_manifest_json,
          CASE WHEN EXISTS (
            SELECT 1 FROM scheduler_run_activations recovery_attached
            JOIN activation_sources recovery_source
              ON recovery_source.activation_id = recovery_attached.activation_id
              AND recovery_source.source_kind = 'context_rollover_recovery'
              AND recovery_source.source_id = rollover.id
            WHERE recovery_attached.run_id = ?
          ) THEN 1 ELSE 0 END AS is_recovery,
          run.status AS run_status, run.project_id AS run_project_id,
          run.agent_id AS run_agent_id
        FROM context_rollovers rollover
        JOIN scheduler_runs run ON run.id = ?
        JOIN scheduler_run_activations attached ON attached.run_id = run.id
        JOIN provider_inputs provider
          ON provider.scheduler_run_id = run.id
          AND provider.agent_id = rollover.agent_id
          AND provider.project_id = rollover.project_id
        WHERE rollover.agent_id = ?
          AND run.agent_id = rollover.agent_id
          AND run.project_id = rollover.project_id
          AND (
            attached.activation_id = rollover.continuation_activation_id
            OR EXISTS (
              SELECT 1 FROM activation_sources recovery
              WHERE recovery.activation_id = attached.activation_id
                AND recovery.source_kind = 'context_rollover_recovery'
                AND recovery.source_id = rollover.id
            )
          )
        LIMIT 1
      `).get(runId, runId, agentId) as (RolloverRow & {
        provider_prompt: string;
        prompt_hash: string;
        system_prompt_hash: string;
        source_manifest_json: string;
        is_recovery: number;
        run_status: string;
        run_project_id: string;
        run_agent_id: string;
      }) | undefined;
      if (!row) return undefined;
      const recovery = row.is_recovery === 1;
      if (row.run_status !== "running") throw new Error("context rollover replacement Run is not running");
      if (recovery) {
        if (!["failed", "outcome_unknown"].includes(row.state) ||
            row.completion_reason || row.replacement_verified_at) {
          throw new Error("context rollover recovery is not fenced to a failed unaccepted candidate");
        }
        if (row.failure_signal === "seed_overflow") {
          throw new Error("context rollover seed overflow is terminal for this provider generation");
        }
        if (row.replacement_run_id && row.replacement_run_id !== runId) {
          const previous = this.sqlite.prepare(`
            SELECT status FROM scheduler_runs WHERE id = ? AND agent_id = ? AND project_id = ?
          `).get(row.replacement_run_id, agentId, row.project_id) as { status: string } | undefined;
          if (!previous || !["completed", "failed", "cancelled", "outcome_unknown"].includes(previous.status)) {
            throw new Error("context rollover previous candidate Run is not durably terminal");
          }
        }
      } else if (row.state !== "continuation_ready") {
        throw new Error("context rollover continuation is not ready for replacement input");
      }
      const manifest = JSON.parse(row.source_manifest_json) as {
        schemaVersion?: unknown;
        historyMessageCount?: unknown;
        retainedSessionSourceCount?: unknown;
        activationIds?: unknown;
        communicationEventIds?: unknown;
        artifactIds?: unknown;
        inputFiles?: RuntimeInputFile[];
        providerSessionDisposition?: unknown;
        conversationId?: unknown;
        environmentFacts?: unknown;
        sources?: unknown;
      };
      if (manifest.schemaVersion !== 3 || manifest.providerSessionDisposition !== "reseeded" ||
          manifest.retainedSessionSourceCount !== 0 || !Array.isArray(manifest.activationIds) ||
          !Array.isArray(manifest.communicationEventIds) || !Array.isArray(manifest.artifactIds) ||
          manifest.artifactIds.length !== 0 || !Array.isArray(manifest.sources)) {
        throw new Error("context rollover replacement manifest is not an exact fresh V3 packet");
      }
      const direct = this.settingsTransition(row.id)?.diagnostics?.derivedDirectMessage;
      const document = direct?.document;
      if (document) {
        const file = manifest.inputFiles?.[0];
        if (manifest.inputFiles?.length !== 1 || file?.kind !== "artifact" || file.id !== document.artifactId ||
            file.source.kind !== "communication" || file.source.id !== direct.eventId ||
            file.attachmentOwnerId !== undefined || file.image !== undefined ||
            file.original.mediaType !== "text/markdown" || file.original.sha256 !== document.sha256 ||
            file.original.byteLength !== document.byteLength) {
          throw new Error("context rollover replacement document does not match its frozen direct-message proof");
        }
      }
      const attachedActivationIds = (this.sqlite.prepare(`
        SELECT activation_id FROM scheduler_run_activations WHERE run_id = ? ORDER BY activation_id
      `).all(runId) as Array<{ activation_id: string }>).map((attached) => attached.activation_id);
      if (attachedActivationIds.length !== 1 || (!recovery &&
          attachedActivationIds[0] !== row.continuation_activation_id)) {
        throw new Error("context rollover replacement Run contains unrelated attached work");
      }
      if (recovery) {
        const recoveryBinding = this.sqlite.prepare(`
          SELECT COUNT(*) AS count
          FROM activation_sources
          WHERE activation_id = ?
            AND source_kind = 'context_rollover_recovery'
            AND source_id = ?
        `).get(attachedActivationIds[0], row.id) as { count: number };
        if (recoveryBinding.count !== 1) {
          throw new Error("context rollover recovery Run is not isolated to its exact authorization");
        }
      }
      const manifestActivationIds = manifest.activationIds.filter((id): id is string => typeof id === "string").sort();
      if (manifestActivationIds.length !== manifest.activationIds.length ||
          (!recovery && JSON.stringify(manifestActivationIds) !== JSON.stringify(attachedActivationIds))) {
        throw new Error("context rollover replacement manifest activation binding is mismatched");
      }
      // Original human objectives are reconstruction data, not additional
      // attached work. Resolve their exact scoped obligation lineage in the
      // same transaction and verify each original payload is in this packet.
      const taskSourceIds = unfinishedHumanSourceActivationIds(this.sqlite, runId)
        .filter(id => !manifestActivationIds.includes(id));
      const taskSources = taskSourceIds.map(id => {
        const source = this.sqlite.prepare('SELECT payload_json FROM agent_activations WHERE id=? AND agent_id=? AND project_id=? AND scope_key=?')
          .get(id, row.agent_id, row.project_id, row.scope_key) as {payload_json:string} | undefined;
        const communication = source && (JSON.parse(source.payload_json) as {communication?: {eventId?:unknown; text?:unknown; sender?:{kind?:unknown}}}).communication;
        if (!communication || communication.sender?.kind !== 'user' || typeof communication.eventId !== 'string' || typeof communication.text !== 'string')
          throw new Error('context rollover original human objective is unavailable');
        return {id, eventId:communication.eventId as string, communication, hash:createHash('sha256').update(communication.text).digest('hex')};
      });
      const taskBlock = renderUnfinishedHumanTaskContext(taskSources.map(source => ({sourceActivationId:source.id,communication:source.communication})));
      if (taskBlock && row.provider_prompt.split('\n\n').filter(section => section === taskBlock).length !== 1)
        throw new Error('context rollover original human objective is unavailable');
      const recentTail = JSON.parse(row.recent_tail_event_ids_json) as string[];
      const recentTailHashes = JSON.parse(row.recent_tail_hashes_json) as string[];
      if (manifest.historyMessageCount !== recentTail.length) {
        throw new Error("context rollover replacement history count does not match its frozen tail");
      }
      const communicationEventIds = manifest.communicationEventIds.filter((id): id is string => typeof id === "string");
      const expectedCommunicationEventIds = [...new Set([...recentTail, ...taskSources.map(source => source.eventId)])];
      if (communicationEventIds.length !== manifest.communicationEventIds.length ||
          JSON.stringify(communicationEventIds) !== JSON.stringify(expectedCommunicationEventIds)) {
        throw new Error("context rollover replacement manifest does not exactly match its frozen recent tail");
      }
      const communicationSources = manifest.sources.filter((source): source is {
        kind: string; ref: string; hash?: string; delivery?: string;
      } => Boolean(source && typeof source === "object" &&
        (source as { kind?: unknown }).kind === "communication" &&
        typeof (source as { ref?: unknown }).ref === "string"));
      if (communicationSources.length !== expectedCommunicationEventIds.length || recentTail.some((eventId, index) => {
        const source = communicationSources[index];
        return source?.ref !== eventId || source.delivery !== "submitted" ||
          source.hash !== recentTailHashes[index];
      }) || communicationSources.slice(recentTail.length).some((source, index) =>
        source.ref !== expectedCommunicationEventIds[recentTail.length + index] ||
        source.delivery !== 'submitted' ||
        (source.hash !== undefined && source.hash !== taskSources.find(task => task.eventId === source.ref)?.hash)))
        throw new Error("context rollover replacement sources do not match frozen canonical content hashes");
      const handoffSources = manifest.sources.filter((source): source is { kind: string; ref: string; hash?: string; delivery?: string } =>
        Boolean(source && typeof source === "object" &&
          (source as { kind?: unknown }).kind === "continuation_handoff" &&
          typeof (source as { ref?: unknown }).ref === "string"));
      const handoff = row.handoff_event_id ? this.sqlite.prepare(`
        SELECT handoff.text, handoff.source_execution_id,
          handoff.consumed_at, handoff.created_at,
          handoff_run.project_id AS source_project_id,
          handoff_run.agent_id AS source_agent_id,
          handoff_run.scope_key AS source_scope_key,
          handoff_activation.id AS handoff_activation_id
        FROM continuation_handoffs handoff
        JOIN scheduler_runs handoff_run
          ON handoff_run.id = handoff.source_execution_id
        JOIN scheduler_run_activations attached
          ON attached.run_id = handoff_run.id
        JOIN agent_activations handoff_activation
          ON handoff_activation.id = attached.activation_id
          AND handoff_activation.kind = 'context_rollover_handoff'
        JOIN activation_sources handoff_source
          ON handoff_source.activation_id = handoff_activation.id
          AND handoff_source.source_kind = 'context_rollover'
          AND handoff_source.source_id = ?
        WHERE handoff.id = ? AND handoff.agent_id = ?
          AND json_extract(handoff_activation.payload_json, '$.rolloverId') = ?
          AND EXISTS (
            SELECT 1
            FROM scheduler_prompt_injections injection,
              json_each(injection.activation_ids_json) injected_activation
            WHERE injection.run_id = handoff_run.id
              AND injection.state = 'acknowledged'
              AND injected_activation.value = handoff_activation.id
          )
      `).get(row.id, row.handoff_event_id, row.agent_id, row.id) as {
        text: string;
        source_execution_id: string;
        consumed_at: string | null;
        created_at: string;
        source_project_id: string;
        source_agent_id: string;
        source_scope_key: string;
        handoff_activation_id: string;
      } | undefined : undefined;
      const expectedHandoffHash = handoff
        ? createHash("sha256").update(handoff.text).digest("hex")
        : undefined;
      if (!handoff || handoff.source_project_id !== row.project_id ||
          handoff.source_agent_id !== row.agent_id || handoff.source_scope_key !== row.scope_key ||
          handoff.consumed_at ||
          handoffSources.length !== 1 || handoffSources[0]!.ref !== row.handoff_event_id ||
          handoffSources[0]!.delivery !== "submitted" || handoffSources[0]!.hash !== expectedHandoffHash ||
          ("createdAt" in handoffSources[0]! && handoffSources[0]!.createdAt !== handoff.created_at)) {
        throw new Error("context rollover replacement manifest is not bound to its exact durable handoff");
      }
      const sourceRecords = manifest.sources.filter((source): source is {
        kind: string;
        ref: string;
        hash?: string;
        delivery?: string;
      } => Boolean(source && typeof source === "object" &&
        typeof (source as { kind?: unknown }).kind === "string" &&
        typeof (source as { ref?: unknown }).ref === "string"));
      if (sourceRecords.length !== manifest.sources.length || sourceRecords.some((source) =>
        !["environment", "identity", "policy", "team_directory", "continuation_handoff", "communication", "activation"]
          .includes(source.kind) || source.delivery !== "submitted")) {
        throw new Error("context rollover replacement manifest contains an unapproved source kind or delivery");
      }
      const sourcesOf = (kind: string) => sourceRecords.filter((source) => source.kind === kind);
      const environmentSources = sourcesOf("environment");
      if (manifest.environmentFacts === undefined) {
        // Previously frozen packets did not include these observations.
        if (environmentSources.length) throw new Error("context rollover environment facts are unavailable");
      } else {
        const owner = this.sqlite.prepare("SELECT working_copy_json FROM agents WHERE id = ? AND project_id = ?")
          .get(row.agent_id, row.project_id) as { working_copy_json: string } | undefined;
        const workingCopy = owner ? JSON.parse(owner.working_copy_json) as { id?: unknown; rootPath?: unknown } : undefined;
        const facts = manifest.environmentFacts as {
          cwd?: unknown; platform?: unknown; executables?: Array<{ name?: unknown; availability?: unknown }>;
          reportOutputRoot?: unknown;
        } | null;
        // The immutable source hash was produced with JSON.stringify before
        // stableJson sorted the stored manifest. Restore that DTO field order;
        // do not rewrite existing hashes or hash a newly sorted representation.
        const originalFacts = facts && Array.isArray(facts.executables) ? {
          cwd: facts.cwd, platform: facts.platform,
          executables: facts.executables.map(({ name, availability }) => ({ name, availability })),
          ...(facts.reportOutputRoot === undefined ? {} : { reportOutputRoot: facts.reportOutputRoot }),
        } : undefined;
        if (!originalFacts || stableJson(originalFacts) !== stableJson(facts) || facts!.cwd !== workingCopy?.rootPath ||
            environmentSources.length !== 1 || environmentSources[0]!.ref !== workingCopy?.id ||
            environmentSources[0]!.hash !== createHash("sha256").update(JSON.stringify(originalFacts)).digest("hex")) {
          throw new Error("context rollover environment source is not bound to its exact working copy and facts");
        }
      }
      const identitySources = sourcesOf("identity");
      const policySources = sourcesOf("policy");
      const teamSources = sourcesOf("team_directory");
      const activationSources = sourcesOf("activation");
      const expectedActivationSourceIds = [...(recovery ? manifestActivationIds : attachedActivationIds), ...taskSourceIds].sort();
      if (identitySources.length !== 1 || identitySources[0]!.ref !== row.agent_id ||
          policySources.length !== 1 || !/^[a-f0-9]{64}$/u.test(policySources[0]!.hash ?? "") ||
          teamSources.length !== 1 || !/^[a-f0-9]{64}$/u.test(teamSources[0]!.hash ?? "") ||
          JSON.stringify(activationSources.map((source) => source.ref).sort()) !==
            JSON.stringify(expectedActivationSourceIds)) {
        throw new Error("context rollover replacement manifest source multiset is mismatched");
      }
      if ((row.conversation_id ?? undefined) !== (typeof manifest.conversationId === "string" ? manifest.conversationId : undefined)) {
        throw new Error("context rollover replacement manifest conversation scope is mismatched");
      }
      const manifestHash = createHash("sha256").update(row.source_manifest_json).digest("hex");
      if (recovery && row.replacement_run_id && (
        row.replacement_prompt_hash !== row.prompt_hash ||
        row.replacement_system_prompt_hash !== row.system_prompt_hash ||
        row.replacement_manifest_hash !== manifestHash
      )) throw new Error("context rollover recovery must replay the exact previously committed provider packet");
      if (!recovery && row.replacement_run_id && (
        row.replacement_run_id !== runId ||
        row.replacement_prompt_hash !== row.prompt_hash ||
        row.replacement_system_prompt_hash !== row.system_prompt_hash ||
        row.replacement_manifest_hash !== manifestHash
      )) throw new Error("context rollover replacement input conflict");
      this.sqlite.prepare(`
        UPDATE context_rollovers SET replacement_run_id = ?, replacement_prompt_hash = ?,
          replacement_system_prompt_hash = ?, replacement_manifest_hash = ?,
          replacement_attempt = replacement_attempt + CASE WHEN replacement_run_id = ? THEN 0 ELSE 1 END,
          replacement_input_committed_at = ?, replacement_session_id = NULL,
          replacement_session_at = NULL, replacement_verified_at = NULL,
          state = 'continuation_ready', completion_reason = NULL, failure_signal = NULL, last_error = NULL,
          terminal_at = NULL, updated_at = ?
        WHERE id = ? AND state IN ('continuation_ready','failed','outcome_unknown')
      `).run(runId, row.prompt_hash, row.system_prompt_hash, manifestHash, runId, now, now, row.id);
      return this.get(row.id)!;
    })();
  }

  observeReplacementOccupancy(id: string, replacementSessionId: string, usedTokens: number, now = new Date().toISOString()): ContextRolloverV3 {
    if (!Number.isSafeInteger(usedTokens) || usedTokens < 0) {
      throw new Error("replacement context occupancy must be a nonnegative safe integer");
    }
    const current = this.get(id);
    if (!current || current.state !== "continuation_ready" || current.replacementSessionId !== replacementSessionId) {
      throw new Error("replacement session does not own this context rollover");
    }
    if (usedTokens >= current.lowWaterMark) {
      return this.fail(
        id,
        "failed",
        "replacement context remained above the rollover low-water mark",
        "internal",
        now,
        "seed_overflow",
      );
    }
    this.sqlite.prepare(`
      UPDATE context_rollovers SET replacement_verified_at = COALESCE(replacement_verified_at, ?),
        updated_at = ?
      WHERE id = ? AND state = 'continuation_ready' AND replacement_session_id = ?
    `).run(now, now, id, replacementSessionId);
    return this.get(id)!;
  }

  completeVerifiedReplacement(id: string, replacementSessionId: string, now = new Date().toISOString()): ContextRolloverV3 {
    this.sqlite.prepare(`
      UPDATE context_rollovers SET state = 'completed', completion_reason = 'replacement_verified',
        updated_at = ?, terminal_at = ?
      WHERE id = ? AND state = 'continuation_ready'
        AND replacement_session_id = ? AND replacement_verified_at IS NOT NULL
    `).run(now, now, id, replacementSessionId);
    const result = this.get(id);
    if (!result || result.state !== "completed" || result.replacementSessionId !== replacementSessionId) {
      throw new Error("context rollover replacement was not verified for atomic switch");
    }
    return result;
  }

  retireAfterHeadroomRecovery(input: {
    agentId: string;
    providerSessionGeneration: string;
    providerSessionId: string;
    usedTokens: number;
    now?: string;
  }): ContextRolloverV3 | undefined {
    const now = input.now ?? new Date().toISOString();
    if (!Number.isSafeInteger(input.usedTokens) || input.usedTokens < 0) return undefined;
    return this.sqlite.transaction(() => {
      const row = this.sqlite.prepare(`
        SELECT * FROM context_rollovers
        WHERE agent_id = ? AND provider_session_generation = ?
          AND old_provider_session_id = ?
          AND state IN ('requested','handoff_committed','session_retiring')
        ORDER BY updated_at DESC, id DESC LIMIT 1
      `).get(input.agentId, input.providerSessionGeneration, input.providerSessionId) as RolloverRow | undefined;
      if (!row || row.trigger_kind !== "automatic" || this.settingsTransition(row.id) || row.detected_occupancy === null ||
          input.usedTokens >= row.low_water_mark || input.usedTokens >= row.detected_occupancy) return undefined;
      this.sqlite.prepare(`
        UPDATE context_rollovers SET state = 'completed', completion_reason = 'headroom_restored',
          updated_at = ?, terminal_at = ? WHERE id = ?
          AND state IN ('requested','handoff_committed','session_retiring')
      `).run(now, now, row.id);
      this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'cancelled', updated_at = ?, terminal_at = ?
        WHERE kind = 'context_rollover_handoff' AND state IN ('pending','retry_pending')
          AND id IN (
            SELECT activation_id FROM activation_sources
            WHERE source_kind = 'context_rollover' AND source_id = ?
          )
      `).run(now, now, row.id);
      return this.get(row.id)!;
    })();
  }

  fail(
    id: string,
    state: "failed" | "outcome_unknown",
    error: string,
    provenance: ContextRolloverV3["failureProvenance"],
    now = new Date().toISOString(),
    failureSignal?: ContextRolloverV3["failureSignal"],
  ): ContextRolloverV3 {
    const publicError = provenance === "provider"
      ? publicProviderFailureSummary(error) ?? "Provider execution failed."
      : boundedInternalRolloverFailure(error);
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        UPDATE context_rollovers SET state = ?, failure_signal = ?, failure_provenance = ?,
          last_error = ?, updated_at = ?, terminal_at = ?
        WHERE id = ? AND state IN ('requested','handoff_committed','session_retiring','continuation_ready')
      `).run(state, failureSignal ?? null, provenance, publicError, now, now, id);
      this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'cancelled', updated_at = ?, terminal_at = ?
        WHERE kind IN ('context_rollover_handoff','context_rollover_continuation')
          AND state IN ('pending','retry_pending')
          AND id IN (
            SELECT activation_id FROM activation_sources
            WHERE source_kind = 'context_rollover' AND source_id = ?
          )
      `).run(now, now, id);
    })();
    const result = this.get(id);
    if (!result) throw new Error("context rollover not found");
    return result;
  }

  /** Historical response commitment cannot discharge a later canonical reply root. */
  private hasPendingSourceReply(rollover: ContextRolloverV3): boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM required_reply_obligations obligation
      JOIN json_each(?) source ON source.value=obligation.source_activation_id
      WHERE obligation.run_id=? AND obligation.agent_id=? AND obligation.project_id=? AND obligation.scope_key=?
        AND obligation.state IN ('pending','recovery_pending','retried') LIMIT 1`)
      .get(JSON.stringify(rollover.sourceActivationIds),rollover.sourceRunId,rollover.agentId,rollover.projectId,rollover.scopeKey));
  }

  private continuationObligationRemains(
    rollover: ContextRolloverV3,
  ): boolean {
    if (this.hasPendingSourceReply(rollover)) return true;
    const requests = this.sqlite.prepare(`
      ${REQUEST_SOURCE_LINEAGE_CTE}
      SELECT DISTINCT request.id, request.state, request.recipient_agent_id
      FROM request_source_lineage lineage
      JOIN json_each(?) source_activation
        ON source_activation.value = lineage.activation_id
      JOIN agent_activations activation
        ON activation.id = lineage.activation_id
      JOIN coordination_requests request ON request.id = lineage.request_id
      WHERE activation.project_id = ? AND activation.agent_id = ?
    `).all(
      JSON.stringify(rollover.sourceActivationIds),
      rollover.projectId,
      rollover.agentId,
    ) as Array<{
      id: string;
      state: CoordinationRequestState;
      recipient_agent_id: string;
    }>;
    if (requests.some(request =>
      !TERMINAL_REQUEST_STATES.has(request.state))) return true;
    if (requests.some(request =>
      request.recipient_agent_id === rollover.agentId)) return false;
    return Boolean(rollover.replyAuthority);
  }

  private view(row: RolloverRow): ContextRolloverV3 {
    const publicLastError = row.last_error
      ? row.failure_provenance === "provider"
        ? publicProviderFailureSummary(row.last_error) ?? "Provider execution failed."
        : boundedInternalRolloverFailure(row.last_error)
      : undefined;
    return {
      id: row.id, projectId: row.project_id, agentId: row.agent_id, state: row.state,
      oldProviderSessionId: row.old_provider_session_id,
      providerSessionGeneration: row.provider_session_generation,
      cycleNumber: row.cycle_number,
      ...(row.detected_occupancy === null ? {} : { detectedOccupancy: row.detected_occupancy }),
      ...(row.aggregate_tokens !== null ? { aggregateTokens: row.aggregate_tokens } : {}),
      threshold: row.threshold,
      ...(row.context_window !== null ? { contextWindow: row.context_window } : {}),
      lowWaterMark: row.low_water_mark,
      triggerKind: row.trigger_kind,
      compactionCutoffOrdinal: row.compaction_cutoff_ordinal,
      ...(row.compaction_cutoff_event_id ? { compactionCutoffEventId: row.compaction_cutoff_event_id } : {}),
      recentTailCommunicationEventIds: JSON.parse(row.recent_tail_event_ids_json) as string[],
      recentTailContentHashes: JSON.parse(row.recent_tail_hashes_json) as string[],
      sourceRunId: row.source_run_id,
      sourceActivationIds: JSON.parse(row.source_activation_ids_json) as string[],
      scopeKey: row.scope_key,
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      ...(row.reply_authority_json
        ? { replyAuthority: JSON.parse(row.reply_authority_json) as CoordinationReplyAuthority }
        : {}),
      ...(row.handoff_event_id ? { handoffEventId: row.handoff_event_id } : {}),
      ...(row.continuation_activation_id ? { continuationActivationId: row.continuation_activation_id } : {}),
      ...(row.replacement_session_id ? { replacementSessionId: row.replacement_session_id } : {}),
      ...(row.replacement_run_id ? { replacementRunId: row.replacement_run_id } : {}),
      ...(row.replacement_prompt_hash ? { replacementPromptHash: row.replacement_prompt_hash } : {}),
      ...(row.replacement_system_prompt_hash ? { replacementSystemPromptHash: row.replacement_system_prompt_hash } : {}),
      ...(row.replacement_manifest_hash ? { replacementManifestHash: row.replacement_manifest_hash } : {}),
      replacementAttempt: row.replacement_attempt,
      visibleResponseCommitted: row.visible_response_committed === 1,
      continuityWaiting: row.continuity_waiting === 1,
      ...(row.handoff_committed_at ? { handoffCommittedAt: row.handoff_committed_at } : {}),
      ...(row.session_retiring_at ? { sessionRetiringAt: row.session_retiring_at } : {}),
      ...(row.continuation_ready_at ? { continuationReadyAt: row.continuation_ready_at } : {}),
      ...(row.replacement_session_at ? { replacementSessionAt: row.replacement_session_at } : {}),
      ...(row.replacement_input_committed_at ? { replacementInputCommittedAt: row.replacement_input_committed_at } : {}),
      ...(row.replacement_verified_at ? { replacementVerifiedAt: row.replacement_verified_at } : {}),
      ...(row.visible_response_committed_at
        ? { visibleResponseCommittedAt: row.visible_response_committed_at }
        : {}),
      ...(publicLastError ? { lastError: publicLastError } : {}),
      ...(row.completion_reason ? { completionReason: row.completion_reason } : {}),
      ...(row.failure_signal ? { failureSignal: row.failure_signal } : {}),
      failureProvenance: row.failure_provenance,
      createdAt: row.created_at, updatedAt: row.updated_at,
      ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
    };
  }
}
