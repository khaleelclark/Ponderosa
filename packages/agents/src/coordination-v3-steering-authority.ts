import { branchAdmissionHoldActivationSql } from "./branch-admission-hold.js";
import { canonicalRefreshLeaseSql } from "./coordination-v3-canonical-refresh.js";
import { chatArchiveActivationSql } from "./chat-archive.js";
import { settingsTransitionActivationHoldSql } from "./coordination-v3-settings-transition-hold.js";
import {branchInstallationHoldSql,branchInstallationTables} from './branch-installation-hold.js';
import { branchScheduleTarget, branchScheduleActivationEligible, type BranchScheduleUpdateTarget } from "./coordination-v3-branch-schedule.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { pendingPromptUnsubmittedSql, returnPendingSteering, refusedSteeringMemberSql, unresolvedSteeringForActivationSql } from "./coordination-v3-prompt-evidence.js";
import { PRIORITY } from "./coordination-v3-activation.js";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { interruptedProviderSwitchSourceIds, wakesInterruptedProviderWork } from "./coordination-v3-task-lineage.js";
import type { CoordinationV3ActivationLifecycleAuthority } from "./coordination-v3-activation-lifecycle-authority.js";
import type { CoordinationV3QuestionAuthority } from "./coordination-v3-question-authority.js";
import { preserveInitialRepliesForUnknownSteering } from "./coordination-v3-required-reply-authority.js";
import type { CreateActivationV3Input } from "./coordination-v3-runtime-communication-authority.js";
import type { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";
import type { CoordinationV3StoreSupport } from "./coordination-v3-store-support.js";
import type {
  SteeringLease,
  SteeringOpening,
  CoordinationV3StoreOptions,
  RunAuthorizationV3,
  SteeringRecoveryDecisionResult,
} from "./coordination-v3-types.js";
import {
  providerActivation,
  type ProviderActivationRow as ActivationRow,
} from "./coordination-v3-provider-failure-projection.js";

const acknowledgedOpening = (opening: string, run: string): string =>
  `${opening}.run_id=${run}.id AND ${opening}.sequence=0 AND ${opening}.kind='turn'
    AND ${opening}.state='acknowledged' AND ${opening}.submitted_at IS NOT NULL
    AND ${opening}.acknowledged_at IS NOT NULL`;

// Revalidate at claim time, not when the Decision answer was enqueued: its
// owning Run can finish before another same-Chat task starts. Every coalesced
// answer must belong to this Run's latest live root; ordinary steering keeps
// its established Agent/scope selection.
const decisionSteeringAuthority = (activation: string, runId: string): string => `NOT EXISTS (
  SELECT 1 FROM activation_sources decision
  WHERE decision.activation_id=${activation}.id AND decision.source_kind='task_decision'
    AND NOT EXISTS (SELECT 1 FROM required_reply_obligations obligation
      JOIN scheduler_runs owner_run ON owner_run.id=obligation.run_id
      WHERE obligation.run_id=${runId} AND owner_run.side_effects_fenced_at IS NULL
        AND obligation.agent_id=${activation}.agent_id AND obligation.project_id=${activation}.project_id
        AND obligation.scope_key=${activation}.scope_key AND obligation.blocking_decision_id=decision.source_id
        AND json_extract(${activation}.payload_json,'$.decision.id')=decision.source_id
        AND (obligation.state='pending' OR (obligation.delivery_phase='initial' AND obligation.state='satisfied'))
        AND json_extract(obligation.reply_authority_json,'$.intent') IN ('broadcast','direct_to_user')
        AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer JOIN scheduler_runs newer_run ON newer_run.id=newer.run_id
          WHERE newer.source_activation_id=obligation.source_activation_id AND newer.agent_id=obligation.agent_id
            AND newer.project_id=obligation.project_id AND newer.scope_key=obligation.scope_key AND newer_run.rowid>owner_run.rowid))
)`;

/** Claims, defers, settles, and recovers steering prompt injections. */
export class CoordinationV3SteeringAuthority {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly support: CoordinationV3StoreSupport,
    private readonly runtimeScopeAuthority: CoordinationV3RuntimeScopeAuthority,
    private readonly activationLifecycle: CoordinationV3ActivationLifecycleAuthority,
    private readonly questionAuthority: CoordinationV3QuestionAuthority,
    private readonly createActivation: (input: CreateActivationV3Input) => string,
    private readonly canonicalTaskDecisions: CoordinationV3StoreOptions["canonicalTaskDecisions"],
  ) {}

  branchScheduleUpdateTarget(branchId:string,now=new Date().toISOString()):BranchScheduleUpdateTarget|undefined {
    const target=branchScheduleTarget(this.sqlite,branchId,now,this.canonicalTaskDecisions);
    return target && {runId:target.runId,attemptId:target.attemptId,fence:target.fence,executionId:target.executionId};
  }

  queueBranchScheduleUpdate(input:{occurrenceId:string;runId:string;attemptId:string;fence:number;now?:string}):{activationId:string;replayed:boolean} {
    const now=input.now??new Date().toISOString();
    return this.sqlite.transaction(()=>{
      const existing=this.sqlite.prepare("SELECT source.activation_id,activation.payload_json FROM activation_sources source JOIN agent_activations activation ON activation.id=source.activation_id WHERE source.source_kind='branch_schedule_update' AND source.source_id=?").get(input.occurrenceId) as {activation_id:string;payload_json:string}|undefined;
      const occurrence=this.sqlite.prepare(`SELECT occurrence.* FROM trigger_occurrences occurrence JOIN trigger_definitions trigger ON trigger.id=occurrence.trigger_id AND trigger.branch_id=occurrence.branch_id AND trigger.source_kind='schedule' WHERE occurrence.id=?`).get(input.occurrenceId) as {
        branch_id:string;branch_execution_id:string|null;state:string;activation_config_json:string;payload_json:string;provenance_json:string;payload_media_type:string;
      }|undefined;
      if(!occurrence)throw new Error('scheduled occurrence not found');
      const config=JSON.parse(occurrence.activation_config_json) as {schedule?:{policy?:string;firstScheduledAt?:string;lastScheduledAt?:string;eventCount?:number};steering?:{runId?:string;attemptId?:string;fence?:number}};
      if(config.schedule?.policy!=='update_current' || config.steering?.runId!==input.runId || config.steering.attemptId!==input.attemptId || config.steering.fence!==input.fence)throw new Error('scheduled update target binding changed');
      // Replay never reselects a later task after the original target ends.
      if(existing){
        const bound=JSON.parse(existing.payload_json).steering;
        if(bound?.runId!==input.runId||bound?.attemptId!==input.attemptId||bound?.fence!==input.fence)throw new Error('scheduled update idempotency conflict');
        return {activationId:existing.activation_id,replayed:true};
      }
      const target=branchScheduleTarget(this.sqlite,occurrence.branch_id,now,this.canonicalTaskDecisions);
      if(occurrence.state!=='pending'||!target||target.runId!==input.runId||target.attemptId!==input.attemptId||target.fence!==input.fence||
        (occurrence.branch_execution_id&&occurrence.branch_execution_id!==target.executionId))throw new Error('scheduled update target is unavailable');
      const activationId=this.createActivation({projectId:target.projectId,agentId:target.agentId,scopeKey:target.scopeKey,
        kind:'branch_schedule_update',sourceKind:'branch_schedule_update',sourceId:input.occurrenceId,dedupeKey:`branch_schedule_update:${input.occurrenceId}`,
        priority:PRIORITY.ordinary,dispatchPolicy:'steer_or_run',promptClass:'ordinary',externalIntake:true,now,
        payload:{occurrenceId:input.occurrenceId,branchId:occurrence.branch_id,executionId:target.executionId,attemptId:target.attemptId,steering:{runId:target.runId,attemptId:target.attemptId,fence:target.fence},schedule:config.schedule,
          occurrence:{artifactRef:`trigger-occurrence:${input.occurrenceId}`,payload:JSON.parse(occurrence.payload_json),provenance:JSON.parse(occurrence.provenance_json),payloadMediaType:occurrence.payload_media_type},
          instruction:'Perform the latest scheduled check within this exact active workflow Request. Incorporate its current result, then report through the existing Request. Do not start another workflow execution or repeat completed side effects.'}});
      return {activationId,replayed:false};
    })();
  }

  branchScheduleUpdateStatus(occurrenceId:string,now=new Date().toISOString()):{state:'queued'|'acknowledged'|'not_delivered'|'outcome_unknown';activationId?:string;injectionId?:string} {
    const activation=this.sqlite.prepare(`SELECT activation.id,activation.state,activation.payload_json FROM activation_sources source JOIN agent_activations activation ON activation.id=source.activation_id
      WHERE source.source_kind='branch_schedule_update' AND source.source_id=?`).get(occurrenceId) as {id:string;state:string;payload_json:string}|undefined;
    if(!activation)return {state:'not_delivered'};
    const boundRunId=JSON.parse(activation.payload_json).steering?.runId;
    if(typeof boundRunId!=='string')return {state:'outcome_unknown',activationId:activation.id};
    const injections=this.sqlite.prepare(`SELECT injection.id,injection.run_id,injection.state,
      ${refusedSteeringMemberSql('injection','member.value')} AS refusal_proven
      FROM scheduler_prompt_injections injection,json_each(injection.activation_ids_json) member
      WHERE injection.run_id=? AND member.value=? ORDER BY injection.sequence DESC`).all(boundRunId,activation.id) as {id:string;run_id:string;state:string;refusal_proven:number}[];
    const result=(state:'queued'|'acknowledged'|'not_delivered'|'outcome_unknown',injectionId?:string)=>({state,activationId:activation.id,...(injectionId?{injectionId}:{})});
    const unknown=injections.find(injection=>injection.state==='outcome_unknown' || injection.state==='cancelled' && !injection.refusal_proven);
    if(activation.state==='outcome_unknown'||unknown)return result('outcome_unknown',unknown?.id);
    const acknowledged=injections.find(injection=>injection.state==='acknowledged');
    if(acknowledged)return result('acknowledged',acknowledged.id);
    const unsettled=injections.find(injection=>injection.state==='pending'||injection.state==='submitted');
    if(unsettled)return result('queued',unsettled.id);
    // An attachment without an exact cancelled injection cannot prove non-delivery.
    const ambiguous=this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached WHERE attached.activation_id=? AND NOT EXISTS(
      SELECT 1 FROM scheduler_prompt_injections injection,json_each(injection.activation_ids_json) member WHERE injection.run_id=attached.run_id AND member.value=? AND injection.state='cancelled') OR (attached.activation_id=? AND EXISTS(
      SELECT 1 FROM scheduler_prompt_injections injection,json_each(injection.activation_ids_json) member WHERE injection.run_id=attached.run_id AND member.value=? AND injection.state<>'cancelled')) LIMIT 1`).get(activation.id,activation.id,activation.id,activation.id);
    if(ambiguous)return result('outcome_unknown');
    if(injections.length||!['pending','retry_pending'].includes(activation.state))return result('not_delivered');
    const occurrence=this.sqlite.prepare('SELECT activation_config_json FROM trigger_occurrences WHERE id=?').get(occurrenceId) as {activation_config_json:string}|undefined;
    const runId=occurrence&&JSON.parse(occurrence.activation_config_json).steering?.runId;
    return result(runId&&branchScheduleActivationEligible(this.sqlite,activation.id,runId,now,this.canonicalTaskDecisions)?'queued':'not_delivered');
  }

  cancelUndeliveredBranchScheduleUpdate(occurrenceId:string,now=new Date().toISOString()):boolean {
    return this.sqlite.transaction(()=>{
      const status=this.branchScheduleUpdateStatus(occurrenceId,now);
      if(!status.activationId)return true;
      const unsafe=this.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections injection,json_each(injection.activation_ids_json) member
        WHERE injection.run_id=json_extract((SELECT payload_json FROM agent_activations WHERE id=?),'$.steering.runId') AND member.value=? AND injection.state<>'cancelled' LIMIT 1`).get(status.activationId,status.activationId);
      if(unsafe||status.state==='outcome_unknown'||status.state==='acknowledged')return false;
      const changed=this.sqlite.prepare("UPDATE agent_activations SET state='cancelled',updated_at=?,terminal_at=? WHERE id=? AND state IN ('pending','retry_pending','failed','cancelled')").run(now,now,status.activationId).changes;
      return changed===1;
    })();
  }

  /** Verification is isolated until its Run actually finishes, even if the
   * rollover has already recorded replacement acceptance. */
  private settingsConfirmationRun(run:string):string {
    return `EXISTS (SELECT 1 FROM scheduler_run_activations attached
      JOIN agent_activations confirmation ON confirmation.id=attached.activation_id
      WHERE attached.run_id=${run} AND confirmation.kind='context_rollover_continuation'
        AND json_type(confirmation.payload_json,'$.settingsTransition')='object')`;
  }

  /** A verified handoff is delivered only to its own new Run. */
  private verifiedTransitionTask(activation:string):string {
    return `EXISTS (SELECT 1 FROM context_rollovers r
      JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
      JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
      WHERE r.project_id=${activation}.project_id AND r.agent_id=${activation}.agent_id
        AND r.state='completed' AND r.completion_reason='replacement_verified'
        AND json_type(h.payload_json,'$.settingsTransition.targetSystemPromptHash')='text'
        AND json_extract(h.payload_json,'$.settingsTransition.activationId')=${activation}.id)`;
  }

  leaseNextSteering(input: {
    workerId: string;
    now?: string;
    coalesceLimit?: number;
    openings?: readonly SteeringOpening[];
  }): SteeringLease | undefined {
    const now = input.now ?? new Date().toISOString();
    const limit = Math.max(1, Math.min(input.coalesceLimit ?? 4, 16));
    return this.sqlite.transaction(() => {
      this.activationLifecycle.settleUnauthorizedPendingActivations(now);
      const branchTables=branchInstallationTables(this.sqlite);
      const installationFence=branchTables==='ready'
        ? `AND NOT ${branchInstallationHoldSql('a.agent_id',"CASE WHEN a.scope_key LIKE 'conversation:%' THEN substr(a.scope_key,14) END")}`
        : branchTables==='partial'?'AND 0':'';
      const candidates = this.sqlite.prepare(`
        SELECT a.id AS activation_id,EXISTS(SELECT 1 FROM activation_sources source WHERE source.activation_id=a.id AND source.source_kind='branch_schedule_update') AS scheduled,a.agent_id, a.project_id, a.scope_key, r.id AS run_id,
          r.fencing_token, r.provider_session_id, opening.provider_turn_id
        FROM agent_activations a
        JOIN scheduler_runs r
          ON r.agent_id = a.agent_id AND r.scope_key = a.scope_key
          AND r.project_id=a.project_id AND r.status = 'running'
        JOIN scheduler_prompt_injections opening ON ${acknowledgedOpening('opening', 'r')}
        WHERE a.state IN ('pending', 'retry_pending')
          AND r.lease_owner=? AND r.lease_expires_at>? AND r.side_effects_fenced_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_run_pauses p WHERE p.agent_id=r.agent_id
            AND p.state IN ('paused','resume_requested'))
          ${input.openings === undefined ? '' : `AND EXISTS (SELECT 1 FROM json_each(?) evidence
            WHERE json_extract(evidence.value,'$.runId')=r.id
              AND json_extract(evidence.value,'$.fencingToken')=r.fencing_token
              AND json_extract(evidence.value,'$.providerSessionId')=r.provider_session_id
              AND json_extract(evidence.value,'$.providerTurnId')=opening.provider_turn_id)`}
          AND NOT ${chatArchiveActivationSql('a')}
          AND NOT ${branchAdmissionHoldActivationSql(this.sqlite, "a")}
          AND ${canonicalRefreshLeaseSql('a')}
          ${installationFence}
          AND a.available_at <= ?
          AND a.dispatch_policy = 'steer_or_run'
          AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=a.id AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','settings_transition_retry_pending'))
          AND NOT ${settingsTransitionActivationHoldSql('a')}
          AND NOT ${unresolvedSteeringForActivationSql('a.id', true)}
          AND NOT ${this.settingsConfirmationRun('r.id')}
          AND NOT ${this.verifiedTransitionTask('a')}
          AND ${decisionSteeringAuthority('a', 'r.id')}
          AND (a.kind = 'context_rollover_handoff' OR NOT EXISTS (
            SELECT 1 FROM context_rollovers rollover
            WHERE rollover.agent_id = a.agent_id
              AND (rollover.state IN ('handoff_committed','session_retiring','continuation_ready')
                OR rollover.state = 'requested' AND rollover.source_run_id <> r.id)
          ))
          AND NOT EXISTS (
            SELECT 1 FROM activation_outbox audit
            WHERE audit.activation_id = a.id
              AND audit.event_kind = 'communication_revision'
              AND audit.processed_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM scheduler_prompt_injections injection
            WHERE injection.run_id = r.id AND injection.kind = 'steer'
              AND injection.state IN ('pending', 'submitted')
          )
        ORDER BY a.priority DESC, a.created_at, a.id
        LIMIT 64
      `).all(input.workerId, now, ...(input.openings === undefined ? [] : [JSON.stringify(input.openings)]), now) as Array<{
        activation_id:string;
        scheduled:number;
        agent_id: string;
        project_id: string;
        scope_key: string;
        run_id: string;
        fencing_token: number;
        provider_session_id: string | null;
        provider_turn_id: string | null;
      }>;
      const sourceIdsByRun = new Map<string, Set<string>>();
      const historicalSources = (row: typeof candidates[number]) => {
        let ids=sourceIdsByRun.get(row.run_id);
        if(!ids) {
          ids=new Set(interruptedProviderSwitchSourceIds(this.sqlite,row.agent_id,row.project_id,row.scope_key));
          sourceIdsByRun.set(row.run_id,ids);
        }
        return ids;
      };
      const candidate=candidates.find(row=>
        !wakesInterruptedProviderWork(this.sqlite,row.activation_id,historicalSources(row)) &&
        (!row.scheduled||branchScheduleActivationEligible(this.sqlite,row.activation_id,row.run_id,now,this.canonicalTaskDecisions)));
      if (!candidate) return undefined;
      // Human steering recovery may retry its sources on a fresh Run. Schedule
      // updates must never share that recovery boundary or acquire that fallback.
      const scheduled=Boolean(candidate.scheduled);
      const historical=historicalSources(candidate);
      const eligibleActivations = (this.sqlite.prepare(`
        SELECT * FROM agent_activations
        WHERE agent_id = ? AND scope_key = ?
          AND state IN ('pending', 'retry_pending')
          AND available_at <= ?
          AND dispatch_policy = 'steer_or_run'
          AND NOT ${chatArchiveActivationSql('agent_activations')}
          AND NOT ${branchAdmissionHoldActivationSql(this.sqlite, "agent_activations")}
          AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=agent_activations.id AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','settings_transition_retry_pending'))
          AND NOT ${settingsTransitionActivationHoldSql('agent_activations')}
          AND NOT ${unresolvedSteeringForActivationSql('agent_activations.id', true)}
          AND NOT ${this.settingsConfirmationRun('?')}
          AND NOT ${this.verifiedTransitionTask('agent_activations')}
          AND ${decisionSteeringAuthority('agent_activations', '?')}
          AND EXISTS(SELECT 1 FROM activation_sources source WHERE source.activation_id=agent_activations.id AND source.source_kind='branch_schedule_update')=?
          AND (kind = 'context_rollover_handoff' OR NOT EXISTS (
            SELECT 1 FROM context_rollovers rollover
            WHERE rollover.agent_id = agent_activations.agent_id
              AND (rollover.state IN ('handoff_committed','session_retiring','continuation_ready')
                OR rollover.state = 'requested' AND rollover.source_run_id <> ?)
          ))
          AND NOT EXISTS (
            SELECT 1 FROM activation_outbox audit
            WHERE audit.activation_id = agent_activations.id
              AND audit.event_kind = 'communication_revision'
              AND audit.processed_at IS NULL
          )
        ORDER BY priority DESC, created_at, id LIMIT ?
      `).all(
        candidate.agent_id,
        candidate.scope_key,
        now,
        candidate.run_id,
        candidate.run_id,
        scheduled?1:0,
        candidate.run_id,
        scheduled||historical.size?64:limit,
      ) as ActivationRow[]).filter(activation=>!wakesInterruptedProviderWork(this.sqlite,activation.id,historical) &&
        (!scheduled||branchScheduleActivationEligible(this.sqlite,activation.id,candidate.run_id,now,this.canonicalTaskDecisions)));
      // A workflow guidance delivery has its own receipt and cancellation
      // boundary; never combine it with another activation in one submission.
      const isBranchGuidance=(id:string)=>Boolean(this.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='branch_guidance'").get(id));
      const candidateGuidance=isBranchGuidance(candidate.activation_id);
      // Each call turn owns one immutable source and reply obligation. Never
      // coalesce it with another call, ordinary work, or a Request.
      const isVoiceCall=(a: ActivationRow)=>JSON.parse(a.payload_json)?.dispatch?.voiceReply===true;
      const candidateVoice=eligibleActivations.find(a=>a.id===candidate.activation_id);
      const isolatedEligible=eligibleActivations.filter(a=>
        candidateVoice && isVoiceCall(candidateVoice) ? a.id===candidate.activation_id
        : !isVoiceCall(a) && (candidateGuidance?a.id===candidate.activation_id:!isBranchGuidance(a.id)));
      // Human interruptions and peer messages or Requests have different recovery
      // obligations. Keep each kind in a separate provider submission so a
      // single uncertain submission cannot combine human and peer work.
      let hasHuman = false;
      let hasRequest = false;
      const activations = isolatedEligible.filter(activation => {
        if (activation.prompt_class === "human") {
          if (hasRequest) return false;
          hasHuman = true;
        } else if (["coordination_request", "ordinary_message", "urgent_message"].includes(activation.kind)) {
          if (hasHuman) return false;
          hasRequest = true;
        }
        return true;
      }).slice(0,limit);
      if (activations.length === 0) return undefined;
      if (!this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(
        candidate.project_id,
        candidate.agent_id,
        candidate.scope_key,
      )) {
        this.activationLifecycle.settleUnauthorizedPendingActivations(now);
        return undefined;
      }
      const injectionId = randomUUID();
      const sequence = (this.sqlite.prepare(`
        SELECT COALESCE(MAX(sequence), -1) + 1 AS sequence
        FROM scheduler_prompt_injections WHERE run_id = ?
      `).get(candidate.run_id) as { sequence: number }).sequence;
      const attach = this.sqlite.prepare(`
        INSERT OR IGNORE INTO scheduler_run_activations (
          run_id, activation_id, attached_at
        ) VALUES (?, ?, ?)
      `);
      const setAttached = this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'attached', updated_at = ?, steering_wait_reason = NULL
        WHERE id = ? AND state IN ('pending', 'retry_pending')
      `);
      for (const activation of activations) {
        if (setAttached.run(now, activation.id).changes !== 1) {
          throw new Error("steering activation claim race");
        }
        attach.run(candidate.run_id, activation.id, now);
      }
      this.sqlite.prepare(`
        INSERT INTO scheduler_prompt_injections (
          id, run_id, kind, sequence, state, prompt_hash,
          activation_ids_json, created_at, updated_at
        ) VALUES (?, ?, 'steer', ?, 'pending', '', ?, ?, ?)
      `).run(
        injectionId,
        candidate.run_id,
        sequence,
        stableJson(activations.map((activation) => activation.id)),
        now,
        now,
      );
      return {
        runId: candidate.run_id,
        projectId: candidate.project_id,
        agentId: candidate.agent_id,
        scopeKey: candidate.scope_key,
        fencingToken: candidate.fencing_token,
        injectionId,
        ...(candidate.provider_session_id
          ? { providerSessionId: candidate.provider_session_id }
          : {}),
        openingTurnId: candidate.provider_turn_id ?? undefined,
        activationIds: activations.map((activation) => activation.id),
        activations: activations.map((activation) => providerActivation(this.sqlite, activation)),
      };
    })();
  }

  ownsSteeringOpening(lease: SteeringLease, workerId: string, now: string): boolean {
    return Boolean(this.sqlite.prepare(`
      SELECT 1 FROM scheduler_runs r
      JOIN scheduler_prompt_injections opening ON ${acknowledgedOpening('opening', 'r')}
      JOIN scheduler_prompt_injections claim ON claim.run_id=r.id AND claim.kind='steer'
      WHERE r.id=? AND r.fencing_token=? AND r.lease_owner=? AND r.lease_expires_at>?
        AND r.agent_id=? AND r.project_id=? AND r.scope_key=? AND r.status='running'
        AND r.side_effects_fenced_at IS NULL AND r.provider_session_id=?
        AND opening.provider_turn_id=? AND claim.id=? AND claim.state IN ('pending','submitted')
        AND claim.activation_ids_json=? AND json_array_length(claim.activation_ids_json)>0
        AND NOT EXISTS (SELECT 1 FROM json_each(claim.activation_ids_json) member
          LEFT JOIN agent_activations a ON a.id=member.value AND a.state='attached'
            AND a.agent_id=r.agent_id AND a.project_id=r.project_id AND a.scope_key=r.scope_key
          LEFT JOIN scheduler_run_activations attached ON attached.run_id=r.id AND attached.activation_id=a.id
            AND attached.consumed_at IS NULL
          WHERE attached.activation_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM agent_run_pauses p WHERE p.agent_id=r.agent_id
          AND p.state IN ('paused','resume_requested'))
    `).get(lease.runId, lease.fencingToken, workerId, now, lease.agentId, lease.projectId,
      lease.scopeKey, lease.providerSessionId ?? null, lease.openingTurnId ?? null, lease.injectionId, stableJson(lease.activationIds))) &&
      this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(lease.projectId, lease.agentId, lease.scopeKey);
  }

  failSteeringForActivationCompilation(input: {
    injectionId: string;
    runId: string;
    fencingToken: number;
    activationId: string;
    errorCode: string;
    errorDetail?: string;
    now?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    this.sqlite.transaction(() => {
      const run = this.support.getFencedRun(input.runId, input.fencingToken);
      if (run.status !== "running") {
        throw new Error("Run is not authoritative for steering containment");
      }
      const injection = this.sqlite.prepare(`
        SELECT activation_ids_json FROM scheduler_prompt_injections
        WHERE id = ? AND run_id = ? AND kind = 'steer' AND state = 'pending'
      `).get(input.injectionId, input.runId) as { activation_ids_json: string } | undefined;
      if (!injection) throw new Error("pending steering injection not found");
      const activationIds = JSON.parse(injection.activation_ids_json) as string[];
      if (!activationIds.includes(input.activationId)) {
        throw new Error("offending activation is not attached to the steering injection");
      }
      const detail = input.errorDetail
        ? (input.errorCode + ": " + input.errorDetail).slice(0, 2_000)
        : input.errorCode;
      this.sqlite.prepare(`
        UPDATE agent_activations
        SET state = 'failed', terminal_outcome = 'permanent_failure',
          last_delivery_error = ?, updated_at = ?, terminal_at = ?
        WHERE id = ? AND state = 'attached'
      `).run(detail, now, now, input.activationId);
      const retriedIds = activationIds.filter((id) => id !== input.activationId);
      if (retriedIds.length) {
        const placeholders = retriedIds.map(() => "?").join(", ");
        this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'retry_pending', available_at = ?, updated_at = ?,
            last_delivery_error = ?, terminal_outcome = NULL, terminal_at = NULL
          WHERE id IN (${placeholders}) AND state = 'attached'
        `).run(
          now,
          now,
          "Steering preparation was retried after isolating another activation.",
          ...retriedIds,
        );
      }
      this.sqlite.prepare(`
        UPDATE scheduler_prompt_injections
        SET state = 'cancelled', updated_at = ?, terminal_at = ?
        WHERE id = ? AND run_id = ? AND state = 'pending'
      `).run(now, now, input.injectionId, input.runId);
      this.activationLifecycle.settleRequestsForFailedActivations(
        [input.activationId],
        now,
      );
    })();
  }

  deferSteering(input: {
    injectionId: string;
    runId: string;
    fencingToken: number;
    retryDelayMs?: number;
    preserveSteering?: boolean;
    activeTurnRefusedSteering?: boolean;
    providerTurnEnded?: boolean;
    deliveryEvidence?: "not_written" | "rejected";
    waitReason?: "provider_not_ready" | "provider_unsupported" | "preparation_retry";
    now?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    this.sqlite.transaction(() => {
      const run = this.support.getFencedRun(input.runId, input.fencingToken);
      const injection = this.sqlite.prepare(`
        SELECT activation_ids_json, ${pendingPromptUnsubmittedSql('attempt')} AS unsubmitted,
          state='submitted' AND submitted_at IS NOT NULL AND acknowledged_at IS NULL AND provider_turn_id IS NULL AS submitted
        FROM scheduler_prompt_injections attempt
        WHERE id=? AND run_id=? AND kind='steer' AND state IN ('pending','submitted')
      `).get(input.injectionId, input.runId) as {
        activation_ids_json: string; unsubmitted: number; submitted: number;
      } | undefined;
      if (!injection) throw new Error("pending steering injection not found");
      if (!injection.unsubmitted && !(injection.submitted && input.deliveryEvidence === 'rejected')) {
        this.markSteeringOutcomeUnknown({ ...input, now, error: "Steering transport did not prove non-delivery" });
        return;
      }
      if (run.status !== 'running' || run.side_effects_fenced_at || String(run.lease_expires_at) <= now ||
          !this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(String(run.project_id), String(run.agent_id), String(run.scope_key)))
        throw new Error("Steering return lost the current scoped Run");
      const activationIds = JSON.parse(injection.activation_ids_json) as string[];
      const member = this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
        JOIN agent_activations activation ON activation.id=attached.activation_id
        WHERE attached.run_id=? AND activation.id=? AND attached.consumed_at IS NULL AND activation.state='attached'
          AND activation.agent_id=? AND activation.project_id=? AND activation.scope_key=?`);
      if (!activationIds.length || new Set(activationIds).size !== activationIds.length ||
          activationIds.some(id => !member.get(input.runId,id,run.agent_id,run.project_id,run.scope_key)))
        throw new Error("Steering return lost exact membership");
      const recordProof = this.sqlite.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES(?,?,?)");
      for (const id of activationIds)
        recordProof.run(id, injection.unsubmitted ? 'steering_not_written' : 'steering_definitively_refused', input.injectionId);
      if (activationIds.length) {
        const placeholders = activationIds.map(() => "?").join(", ");
        const update = this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'retry_pending', dispatch_policy = CASE WHEN ? THEN dispatch_policy ELSE 'next_run' END,
            available_at = ?, updated_at = ?, steering_wait_reason = ?, steering_deferrals = steering_deferrals + 1
          WHERE id = ? AND state = 'attached'
        `);
        const active = this.sqlite.prepare(`
          SELECT id, kind, prompt_class, steering_deferrals,
            EXISTS (SELECT 1 FROM activation_sources WHERE activation_id=agent_activations.id
              AND source_kind='branch_schedule_update') AS scheduled
          FROM agent_activations WHERE id IN (${placeholders}) AND state='attached'
        `).all(...activationIds) as Array<{ id: string; kind: string; prompt_class: string; steering_deferrals: number; scheduled: number }>;
        for (const activation of active) {
          const unsupportedPeer = input.waitReason === "provider_unsupported" &&
            (activation.kind === "coordination_request" || activation.kind === "ordinary_message" ||
              (activation.kind === "urgent_message" && activation.prompt_class !== "human"));
          const retryActiveTurn = input.activeTurnRefusedSteering === true;
          const exhausted = activation.steering_deferrals >= 5 && !retryActiveTurn;
          const keepSteering = !activation.scheduled && !unsupportedPeer && !exhausted && input.preserveSteering === true;
          const delay = keepSteering
            ? Math.min(30_000, Math.max(500, input.retryDelayMs ?? 0) * 2 ** Math.min(6, activation.steering_deferrals))
            : input.retryDelayMs ?? 0;
          update.run(keepSteering ? 1 : 0, new Date(Date.parse(now) + delay).toISOString(), now,
            input.waitReason ?? null, activation.id);
          // A steer deliberately queued before submission can return to
          // pending admission. Keep its cancelled injection as exact audit evidence.
          if (injection.unsubmitted && !input.preserveSteering) {
            const detached = this.sqlite.prepare(`
              DELETE FROM scheduler_run_activations WHERE run_id = ? AND activation_id = ? AND consumed_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections prior,
                  json_each(prior.activation_ids_json) member WHERE member.value = scheduler_run_activations.activation_id
                  AND prior.id <> ? AND NOT ${refusedSteeringMemberSql('prior', 'member.value')})
            `).run(input.runId, activation.id, input.injectionId);
            if (detached.changes) this.sqlite.prepare(`
              UPDATE agent_activations SET state='pending' WHERE id=? AND state='retry_pending'
                AND NOT EXISTS(SELECT 1 FROM scheduler_run_activations WHERE activation_id=?)
            `).run(activation.id, activation.id);
          }
          // This no-write refusal cannot settle the queued input when the old Run
          // ends. Its refused injection remains in the audit trail.
          if (input.providerTurnEnded || unsupportedPeer || exhausted) this.sqlite.prepare(`
            DELETE FROM scheduler_run_activations WHERE run_id = ? AND activation_id = ? AND consumed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections prior,
                json_each(prior.activation_ids_json) member
                WHERE prior.run_id = scheduler_run_activations.run_id
                  AND prior.id <> ? AND member.value = scheduler_run_activations.activation_id
                  AND NOT ${refusedSteeringMemberSql('prior', 'member.value')})
          `).run(input.runId, activation.id, input.injectionId);
        }
      }
      this.sqlite.prepare(`
        UPDATE scheduler_prompt_injections
        SET state = 'cancelled', updated_at = ?, terminal_at = ?
        WHERE id = ? AND run_id = ?
          AND state IN ('pending', 'submitted')
      `).run(now, now, input.injectionId, input.runId);
      // A known refusal did not replace the acknowledged turn with uncertain input.
      this.sqlite.prepare(`UPDATE scheduler_runs SET prompt_injection_state='injected',updated_at=?
        WHERE id=? AND fencing_token=? AND status='running' AND prompt_injection_state='injecting'
          AND EXISTS (SELECT 1 FROM scheduler_prompt_injections accepted
            WHERE accepted.run_id=scheduler_runs.id AND accepted.kind='turn' AND accepted.state='acknowledged')
          AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections unsettled
            WHERE unsettled.run_id=scheduler_runs.id AND unsettled.state IN ('pending','submitted','outcome_unknown'))`)
        .run(now,input.runId,input.fencingToken);
    })();
  }

  settleAtRunCompletion(runId: string, fencingToken: number, now: string): void {
    returnPendingSteering(this.sqlite, runId, now);
    const unsettled = this.sqlite.prepare(`
      SELECT id FROM scheduler_prompt_injections
      WHERE run_id=? AND kind='steer' AND state IN ('pending','submitted')
    `).pluck().all(runId) as string[];
    for (const injectionId of unsettled) {
      this.markSteeringOutcomeUnknown({ injectionId, runId, fencingToken, now,
        error: "Provider turn ended before steering delivery was confirmed" });
    }
  }

  markSteeringOutcomeUnknown(input: {
    injectionId: string;
    runId: string;
    fencingToken: number;
    now?: string;
    error?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    this.sqlite.transaction(() => {
      this.support.getFencedRun(input.runId, input.fencingToken);
      const injection = this.sqlite.prepare(`
        SELECT activation_ids_json FROM scheduler_prompt_injections
        WHERE id = ? AND run_id = ? AND kind='steer'
          AND state IN ('pending', 'submitted')
      `).get(input.injectionId, input.runId) as {
        activation_ids_json: string;
      } | undefined;
      if (!injection) {
        if (this.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections
          WHERE id=? AND run_id=? AND kind='steer' AND state='outcome_unknown'`).get(input.injectionId, input.runId)) return;
        throw new Error("unsettled steering injection not found");
      }
      const activationIds = JSON.parse(
        injection.activation_ids_json,
      ) as string[];
      this.questionAuthority.terminalizeUnansweredQuestionsForActivations(
        activationIds,
        input.runId,
        now,
        "steering_outcome_unknown",
      );
      if (activationIds.length) {
        const placeholders = activationIds.map(() => "?").join(", ");
        this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'outcome_unknown',
            last_delivery_error = COALESCE(?, last_delivery_error),
            updated_at = ?
          WHERE id IN (${placeholders}) AND state = 'attached'
        `).run(
          input.error?.slice(0, 2_000) ?? null,
          now,
          ...activationIds,
        );
      }
      this.sqlite.prepare(`
        UPDATE scheduler_prompt_injections
        SET state = 'outcome_unknown', updated_at = ?, terminal_at = ?
        WHERE id = ? AND run_id = ?
          AND state IN ('pending', 'submitted')
      `).run(now, now, input.injectionId, input.runId);
      const hasHumanActivation =
        activationIds.length > 0 &&
        Boolean(this.sqlite.prepare(`
          SELECT 1 FROM agent_activations
          WHERE id IN (${activationIds.map(() => "?").join(", ")})
            AND prompt_class = 'human' LIMIT 1
        `).get(...activationIds));
      if (hasHumanActivation) {
        preserveInitialRepliesForUnknownSteering(this.sqlite,input.runId,now);
        const run = this.sqlite.prepare(`
          SELECT agent_id FROM scheduler_runs WHERE id = ?
        `).get(input.runId) as { agent_id: string };
        this.sqlite.prepare(`
          INSERT OR IGNORE INTO scheduler_steering_recoveries (
            injection_id, run_id, agent_id, state, recover_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'grace_period', ?, ?, ?)
        `).run(
          input.injectionId,
          input.runId,
          run.agent_id,
          now,
          now,
          now,
        );
      }
    })();
  }

  // An unconfirmed steer is held until explicitly resolved. This action only
  // lets the existing Run finish; it does not create a retry or cancel work.
  letCurrentRunFinish(input: {
    injectionId: string;
    idempotencyKey: string;
    now?: string;
  }): SteeringRecoveryDecisionResult {
    if (!input.idempotencyKey.trim()) throw new Error("steering recovery idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction((): SteeringRecoveryDecisionResult => {
      const recovery = this.sqlite.prepare(
        "SELECT agent_id,state FROM scheduler_steering_recoveries WHERE injection_id=?"
      ).get(input.injectionId) as {agent_id:string;state:string} | undefined;
      if (!recovery) return {accepted:false,replayed:false,state:"not_recoverable"};
      if (recovery.state === "wait_for_run") return {accepted:true,replayed:true,state:"waiting_for_run",agentId:recovery.agent_id};
      if (recovery.state !== "grace_period") return {accepted:false,replayed:false,state:"not_recoverable"};
      this.sqlite.prepare("UPDATE scheduler_steering_recoveries SET state='wait_for_run',decision_idempotency_key=?,updated_at=? WHERE injection_id=? AND state='grace_period'")
        .run(input.idempotencyKey,now,input.injectionId);
      return {accepted:true,replayed:false,state:"waiting_for_run",agentId:recovery.agent_id};
    })();
  }

  /** Current acknowledged prompt identity, not only the optional steer kind.
   * Null keeps the existing no-steering legacy call contract; a supplied ID
   * must identify the current acknowledged prompt on this authoritative Run.
   */
  requireCurrentPromptInjection(
    authorization: RunAuthorizationV3,
    injectionId: string | null,
  ): void {
    this.support.requireAuthorizedRun(authorization);
    const latest = this.latestAcknowledgedPromptInjection(authorization.runId);
    if (latest?.kind === "steer" && injectionId !== latest.id) {
      throw new Error("output is fenced behind acknowledged steering; reconsider the newest steering prompt");
    }
    if (injectionId === null) return;
    if (latest?.id !== injectionId) {
      throw new Error("output prompt injection is not an acknowledged current prompt for this Run");
    }
  }

  latestAcknowledgedPromptInjection(runId: string): { id: string; kind: "turn" | "steer" } | undefined {
    return this.sqlite.prepare(`SELECT id, kind FROM scheduler_prompt_injections
      WHERE run_id = ? AND state = 'acknowledged'
      ORDER BY sequence DESC, created_at DESC, id DESC LIMIT 1`)
      .get(runId) as { id: string; kind: "turn" | "steer" } | undefined;
  }

  latestAcknowledgedSteeringInjection(
    runId: string,
  ): string | undefined {
    return (this.sqlite.prepare(`
      SELECT id FROM scheduler_prompt_injections
      WHERE run_id = ? AND kind = 'steer' AND state = 'acknowledged'
      ORDER BY sequence DESC, created_at DESC, id DESC LIMIT 1
    `).get(runId) as { id: string } | undefined)?.id;
  }

  steeringInjectionIds(runId: string): string[] {
    return (this.sqlite.prepare(`
      SELECT id FROM scheduler_prompt_injections
      WHERE run_id = ?
      ORDER BY sequence, created_at, id
    `).all(runId) as Array<{ id: string }>).map((row) => row.id);
  }

}
