import { pendingPromptUnsubmittedSql, refusedSteeringAttemptSql, returnPendingSteering, unresolvedSteeringForActivationSql } from "./coordination-v3-prompt-evidence.js";
import { heldHumanRollovers, heldHumanRolloverKey } from "./coordination-v3-rollover-held-task.js";
import { heldTaskDecisionRepairs } from "./coordination-v3-task-decision-repair-hold.js";
import { settledSteeringDeliveries } from "./coordination-v3-steering-recovery-read.js";
import { branchAdmissionHoldActivationSql } from "./branch-admission-hold.js";
import { assistantMemoryRefreshUnsubmittedSql } from "./coordination-v3-transition-unsubmitted.js";
import { assertCanonicalRefreshDispatch, canonicalRefreshCandidateEligible, canonicalRefreshLeaseSql, hasCanonicalRefreshReviewSql } from "./coordination-v3-canonical-refresh.js";
import { chatArchiveActivationSql } from "./chat-archive.js";
import {settingsTransitionActivationHoldSql} from './coordination-v3-settings-transition-hold.js';
import { ReviewedSteeringAuthority } from "./coordination-v3-reviewed-steering.js";
import {branchInstallationHoldSql,branchInstallationTables} from './branch-installation-hold.js';
import {generationExitHoldSql} from './branch-generation-exit-fence.js';
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { CoordinationRequestState, DeliveryEligibilityDto } from "@ponderosa/core";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { PRIORITY } from "./coordination-v3-activation.js";
import { interruptedProviderSwitchSourceIds, openWorkerQuestionSql, wakesInterruptedProviderWork } from "./coordination-v3-task-lineage.js";
import type { CoordinationV3ActivationLifecycleAuthority } from "./coordination-v3-activation-lifecycle-authority.js";
import { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";
import type { CoordinationV3StoreSupport } from "./coordination-v3-store-support.js";
import type { SchedulerLease } from "./coordination-v3-types.js";
import {
  providerActivation,
  type ProviderActivationRow as ActivationRow,
  providerSafeActivationPayload,
} from "./coordination-v3-provider-failure-projection.js";

// Preserve recovery rows created by older versions, but do not run or coalesce
// one while its original human steering outcome remains unknown.
const heldSteeringRecovery = `NOT EXISTS (
 SELECT 1 FROM scheduler_steering_recovery_activations mapping
 JOIN scheduler_prompt_injections source ON source.id=mapping.injection_id
 WHERE mapping.recovery_activation_id=a.id AND source.state='outcome_unknown'
   AND EXISTS(SELECT 1 FROM json_each(source.activation_ids_json) member
     JOIN agent_activations original ON original.id=member.value WHERE original.prompt_class='human')
)`;

/** Recovers abandoned scheduler work and exclusively creates new Runs. */
const assistantTaskWakeEligible = (alias: string) => `(${alias}.kind <> 'assistant_task_watch' OR EXISTS (
  SELECT 1 FROM assistant_tasks task WHERE task.id=json_extract(${alias}.payload_json,'$.taskId')
    AND task.wake_activation_id=${alias}.id AND task.project_id=${alias}.project_id AND task.agent_id=${alias}.agent_id
    AND ${alias}.scope_key='conversation:'||task.conversation_id AND task.state IN ('open','waiting')
))`;

const assistantForegroundSql = (alias: string) =>
  `${alias}.kind='human_message' AND json_extract(${alias}.payload_json,'$.assistantForegroundInput')=1`;

const routineCallbackSql = (alias: string) =>
  `(${alias}.kind IN ('assistant_task_watch','coordination_outcome') OR ${alias}.kind GLOB 'coordination_join_*')`;

const decisionResponseSql = `a.kind='human_message' AND json_type(a.payload_json,'$.decision')='object'`;
const urgentCoordinationSql = `a.priority>=${PRIORITY.urgent}
  AND (a.kind='urgent_message' OR a.kind GLOB 'coordination_*')
  AND NOT ${routineCallbackSql('a')}`;
const foregroundBurst = 4;

// A replacement opened to unblock a worker first delivers the exact question.
const settingsQuestionTargetSql = `(SELECT wake.id FROM activation_sources binding
  JOIN agent_activations wake ON wake.id = binding.source_id
  WHERE binding.activation_id = r.continuation_activation_id AND binding.source_kind = 'settings_transition_question'
    AND wake.agent_id = r.agent_id AND wake.project_id = r.project_id AND wake.scope_key = r.scope_key
    AND wake.state IN ('pending','retry_pending') AND ${openWorkerQuestionSql('wake')})`;

const pausedActivationSql = `EXISTS(SELECT 1 FROM agent_run_pauses pause WHERE pause.agent_id=a.agent_id
            AND pause.state IN ('paused','resume_requested') AND NOT (pause.state='resume_requested'
              AND pause.recovery_activation_id=a.id))`;
const noActiveRunSql = `NOT EXISTS (
            SELECT 1 FROM scheduler_runs r
            WHERE r.agent_id = a.agent_id
              AND r.status IN ('leased', 'running')
          )`;

// A lost release wake keeps the original input in front of later input in
// the same scope until its persisted maintenance check becomes due.
const earlierAssetMaintenanceWaitSql = `EXISTS (
  SELECT 1 FROM agent_activations waiting
  WHERE waiting.agent_id=a.agent_id AND waiting.scope_key=a.scope_key AND waiting.project_id=a.project_id
    AND waiting.state IN ('pending','retry_pending') AND waiting.available_at>@now
    AND waiting.available_at=json_extract(waiting.payload_json,'$.assetMaintenanceWait.nextCheck')
    AND (waiting.created_at<a.created_at OR (waiting.created_at=a.created_at AND waiting.rowid<a.rowid))
)`;

// The lease selector and read-side classifications use the same durable
// predicate. Previewing does not run asynchronous provider preflight.
function runnableActivationSql(sqlite: Database.Database): string {
  const branchTables = branchInstallationTables(sqlite);
  const installationFence = branchTables === "ready"
    ? `AND NOT ${branchInstallationHoldSql("a.agent_id", "CASE WHEN a.scope_key LIKE 'conversation:%' THEN substr(a.scope_key,14) END")}`
    : branchTables === "partial" ? "AND 0" : "";
  return `
          AND NOT (a.kind='coordination_request' AND json_type(a.payload_json,'$.resultRepair') IS NOT NULL)
          AND NOT ${chatArchiveActivationSql('a')}
          AND NOT ${earlierAssetMaintenanceWaitSql}
          AND NOT EXISTS (SELECT 1 FROM assistant_worker_retirements retired WHERE retired.agent_id=a.agent_id)
          AND ${assistantTaskWakeEligible('a')}
          AND NOT ${branchAdmissionHoldActivationSql(sqlite, "a")}
          AND ${heldSteeringRecovery}
          AND NOT ${settingsTransitionActivationHoldSql('a')}
          AND NOT ${unresolvedSteeringForActivationSql('a.id')}
          AND ${canonicalRefreshLeaseSql('a')}
          ${installationFence}
          AND NOT ${generationExitHoldSql('a.agent_id',"CASE WHEN a.scope_key LIKE 'conversation:%' THEN substr(a.scope_key,14) END")}
          AND NOT EXISTS(SELECT 1 FROM coordination_destination_admissions d LEFT JOIN agents staged_agent ON staged_agent.id=a.agent_id WHERE d.state!='admitted' AND (d.conversation_id=staged_agent.conversation_id OR a.scope_key='conversation:'||d.conversation_id OR EXISTS(SELECT 1 FROM coordination_destination_members m WHERE m.admission_id=d.id AND m.agent_id=a.agent_id)))
          AND NOT EXISTS(SELECT 1 FROM coordination_destination_group_chats g JOIN coordination_destination_admissions d ON d.id=g.admission_id LEFT JOIN agents staged_agent ON staged_agent.id=a.agent_id WHERE d.state!='admitted' AND (g.conversation_id=staged_agent.conversation_id OR a.scope_key='conversation:'||g.conversation_id))
          AND NOT EXISTS(SELECT 1 FROM coordination_destination_retirements d LEFT JOIN agents staged_agent ON staged_agent.id=a.agent_id WHERE d.conversation_id=staged_agent.conversation_id OR a.scope_key='conversation:'||d.conversation_id OR EXISTS(SELECT 1 FROM json_each(d.receipt_json,'$.resources') retired_resource WHERE json_extract(retired_resource.value,'$.destination.conversationId')=staged_agent.conversation_id OR a.scope_key='conversation:'||json_extract(retired_resource.value,'$.destination.conversationId')) OR EXISTS(SELECT 1 FROM json_each(d.members_json) m WHERE json_extract(m.value,'$.agent_id')=a.agent_id))
          AND NOT EXISTS(SELECT 1 FROM provider_context_recovery_requests recovery WHERE recovery.agent_id=a.agent_id AND recovery.state='unsupported_fenced')
          AND NOT ${pausedActivationSql}
          -- An earlier Assistant reservation can still be released during asynchronous admission.
          AND (COALESCE(json_extract(a.payload_json,'$.assistantForegroundInput'),0)=0 OR NOT EXISTS (
            SELECT 1 FROM agent_activations earlier
            WHERE earlier.agent_id=a.agent_id AND earlier.scope_key=a.scope_key AND earlier.state='pending'
              AND earlier.kind='human_message' AND earlier.available_at>@now
              AND json_extract(earlier.payload_json,'$.assistantInterpretation')=1
              AND json_extract(earlier.payload_json,'$.assistantDisposition') IS NULL
              AND (earlier.created_at<a.created_at OR (earlier.created_at=a.created_at AND earlier.rowid<a.rowid))
          ))
          AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=a.id AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','branch_schedule_update'))
          AND (
            (EXISTS (SELECT 1 FROM agent_pause_recoveries recovery WHERE recovery.activation_id=a.id AND recovery.state='pending'))
            OR (a.kind = 'context_rollover_handoff' AND EXISTS (
              SELECT 1 FROM context_rollovers rollover
              WHERE rollover.agent_id = a.agent_id
                AND rollover.id = json_extract(a.payload_json, '$.rolloverId')
                AND rollover.state = 'requested'
            ))
            OR (a.kind <> 'context_rollover_handoff' AND NOT EXISTS (
              SELECT 1 FROM context_rollovers rollover
              WHERE rollover.agent_id = a.agent_id
                AND rollover.state IN ('requested','handoff_committed','session_retiring')
            ))
          )
          -- A settings transition must confirm the replacement before any
          -- queued work can run in it, regardless of activation priority.
          AND NOT EXISTS (
            SELECT 1 FROM context_rollovers transition
            WHERE transition.agent_id = a.agent_id
              AND transition.state = 'continuation_ready'
              AND a.id <> transition.continuation_activation_id
              AND EXISTS (
                SELECT 1 FROM agent_activations handoff
                WHERE handoff.kind = 'context_rollover_handoff'
                  AND json_extract(handoff.payload_json, '$.rolloverId') = transition.id
                  AND (json_type(handoff.payload_json, '$.settingsTransition') = 'object' OR json_type(handoff.payload_json, '$.workingCopyTransition') = 'object')
              )
          )
          -- The first task using a verified replacement must see that exact
          -- context before a competing Run can add unverified exposure.
          AND NOT EXISTS (
            SELECT 1 FROM context_rollovers r
            JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
            JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
            JOIN agent_activations target ON target.id=COALESCE(${settingsQuestionTargetSql},
              json_extract(h.payload_json,'$.settingsTransition.activationId'))
            WHERE r.project_id=a.project_id AND r.agent_id=a.agent_id AND r.scope_key=a.scope_key
              AND r.state='completed' AND r.completion_reason='replacement_verified'
              AND json_type(h.payload_json,'$.settingsTransition.targetSystemPromptHash')='text'
              AND target.id<>a.id AND target.state IN ('pending','retry_pending') AND
                (EXISTS (SELECT 1 FROM activation_sources binding WHERE binding.activation_id=r.continuation_activation_id
                  AND binding.source_kind='settings_transition_question' AND binding.source_id=target.id)
                 OR target.available_at<=@now AND NOT ${settingsTransitionActivationHoldSql('target')})
              AND NOT ${chatArchiveActivationSql('target')}
              AND ${assistantTaskWakeEligible('target')}
              AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=target.id
                AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','branch_schedule_update'))
              AND NOT EXISTS (SELECT 1 FROM activation_outbox audit WHERE audit.activation_id=target.id
                AND audit.event_kind='communication_revision' AND audit.processed_at IS NULL)
          )
          AND NOT EXISTS (
            SELECT 1 FROM activation_outbox audit
            WHERE audit.activation_id = a.id
              AND audit.event_kind = 'communication_revision'
              AND audit.processed_at IS NULL
          )
          AND ${noActiveRunSql}
  `;
}

export function readSchedulerDeliveryEligibility(sqlite: Database.Database, input: {
  projectId: string;
  scopeKey?: string;
  agentIds?: readonly string[];
  activationIds?: readonly string[];
  now?: string;
}, settledSteering?: ReadonlySet<string>): { activationId: string; agentId: string; scopeKey: string; engine?: string; deliveryKey?: string; eligibility: DeliveryEligibilityDto }[] {
  if (!(input.agentIds?.length || input.activationIds?.length)) return [];
  const now = input.now ?? new Date().toISOString();
  const rows = sqlite.prepare(`
    SELECT a.id, a.agent_id, a.scope_key, a.state, a.updated_at, a.available_at,
      ${hasCanonicalRefreshReviewSql("a")} AS canonical_review,
      json_extract(a.payload_json,'$.dispatch.engine') AS engine,
      CASE WHEN a.available_at>@now AND
        a.available_at=json_extract(a.payload_json,'$.assetMaintenanceWait.nextCheck')
        THEN json_extract(a.payload_json,'$.assetMaintenanceWait.since') END AS maintenance_since,
      (SELECT COALESCE(json_extract(runtime.payload_json,'$.communication.eventId'), runtime.id)
       FROM activation_sources source JOIN runtime_communications runtime ON runtime.id=source.source_id
       WHERE source.activation_id=a.id AND source.source_kind='communication' AND runtime.project_id=a.project_id
       ORDER BY runtime.id LIMIT 1) AS delivery_key,
      CASE
        WHEN a.state='attached' THEN NULL
        WHEN ${settingsTransitionActivationHoldSql("a")} THEN 'settings_transition'
        WHEN a.state='outcome_unknown' OR ${unresolvedSteeringForActivationSql('a.id')} THEN 'recovery_required'
        WHEN ${pausedActivationSql} THEN 'scope_paused'
        WHEN NOT (${noActiveRunSql}) THEN 'current_run'
        WHEN ${earlierAssetMaintenanceWaitSql} THEN 'asset_maintenance'
        WHEN (1=1 ${runnableActivationSql(sqlite)}) THEN NULL
        ELSE 'scheduler_hold'
      END AS reason
    FROM agent_activations a JOIN agents agent ON agent.id=a.agent_id AND agent.project_id=a.project_id
    WHERE a.project_id=@projectId AND agent.deleted_at IS NULL
      AND (a.scope_key='agent:'||a.agent_id OR EXISTS (
        SELECT 1 FROM conversations chat
        JOIN agent_conversation_memberships member ON member.conversation_id=chat.id AND member.agent_id=a.agent_id
        WHERE chat.id=substr(a.scope_key,14) AND a.scope_key='conversation:'||chat.id AND chat.project_id=a.project_id
          AND NOT EXISTS (SELECT 1 FROM conversation_deletion_receipts deleted WHERE deleted.conversation_id=chat.id)
      ))
      AND a.state IN ('pending','retry_pending','attached','outcome_unknown')
      AND NOT EXISTS (SELECT 1 FROM activation_delivery_retry_lineage retry WHERE retry.predecessor_activation_id=a.id)
      ${input.scopeKey ? "AND a.scope_key=@scopeKey" : ""}
      ${input.agentIds ? "AND a.agent_id IN (SELECT value FROM json_each(@agentIds))" : ""}
      ${input.activationIds ? "AND a.id IN (SELECT value FROM json_each(@activationIds))" : ""}
    ORDER BY a.created_at, a.rowid
  `).all({
    now, projectId: input.projectId, scopeKey: input.scopeKey,
    agentIds: JSON.stringify(input.agentIds ?? []), activationIds: JSON.stringify(input.activationIds ?? []),
  }) as { id: string; agent_id: string; scope_key: string; state: string; updated_at: string; available_at: string;
    maintenance_since: string | null; canonical_review: number; engine: string | null; delivery_key: string | null; reason: DeliveryEligibilityDto["reason"] | null }[];
  const scope = new CoordinationV3RuntimeScopeAuthority(sqlite);
  // A consumed successor settles only its exact latest steering mapping.
  const settled = settledSteering ?? settledSteeringDeliveries(sqlite, rows
    .filter(row => row.state === "outcome_unknown").map(row => row.id));
  const settledCandidates = rows.filter(row => row.state === "outcome_unknown" &&
    row.reason === "recovery_required" && settled.has(row.id)).map(row => ({
    activationId: row.id, communicationEventId: row.delivery_key ?? undefined,
  }));
  const rolloverHolds = heldHumanRollovers(sqlite, input.projectId, settledCandidates);
  const decisionHolds = heldTaskDecisionRepairs(sqlite, input.projectId, settledCandidates);
  const retired = new Set(settledCandidates.filter(({ activationId, communicationEventId }) =>
    !rolloverHolds.has(heldHumanRolloverKey(activationId, communicationEventId)) &&
    !decisionHolds.has(activationId)).map(row => row.activationId));
  return rows.filter(row => !retired.has(row.id)).map(row => {
    const candidate = { activationId: row.id, agentId: row.agent_id, scopeKey: row.scope_key };
    const reason = row.reason ?? (row.state !== "attached" && row.canonical_review &&
      !canonicalRefreshCandidateEligible(sqlite, scope, { ...candidate, projectId: input.projectId }) ? "scheduler_hold" : undefined);
    return {
      ...candidate,
      ...(row.engine ? { engine: row.engine } : {}),
      ...(row.delivery_key ? { deliveryKey: row.delivery_key } : {}),
      eligibility: {
        since: row.updated_at,
        ...(row.state === "attached" ? { state: "attached" as const }
          : reason ? { state: "held" as const, reason }
          : row.available_at > now ? { state: "timed" as const, nextAt: row.available_at,
            ...(row.maintenance_since ? {reason:"asset_maintenance" as const, since:row.maintenance_since} : {}) }
          : { state: "ready" as const }),
      },
    };
  });
}

export type AssistantForegroundPreference = (acknowledgementId: string, questionId: string, now: string) => boolean;

export type AssistantForegroundCapacity = () => {
  owner(): {agentId: string; scopeKey: string} | undefined;
  limit: number;
  interpretationSlots: number;
} | undefined;

export class CoordinationV3SchedulerLeaseAuthority {
  preferAssistantQuestion?: AssistantForegroundPreference;
  assistantForegroundCapacity?: AssistantForegroundCapacity;
  constructor(
    private readonly sqlite: Database.Database,
    private readonly support: CoordinationV3StoreSupport,
    private readonly runtimeScopeAuthority: CoordinationV3RuntimeScopeAuthority,
    private readonly activationLifecycle: CoordinationV3ActivationLifecycleAuthority,
    private readonly markRelatedRequestsOutcomeUnknown: (
      runId: string,
      now: string,
      reason: string,
      eligibleStates: CoordinationRequestState[],
      incidentId?: string,
    ) => void,
    private readonly registerRequiredReply: (input: {
      runId: string;
      projectId: string;
      agentId: string;
      scopeKey: string;
      activations: ReadonlyArray<{ id: string; kind: string; payload: unknown }>;
      now: string;
    }) => void,
    private readonly recoverRequiredReply: (runId: string, now: string) => void,
    private readonly settleRetriedRequiredReply: (runId: string, now: string) => void,
    private readonly restoreUninjectedDecisionRoots: (runId: string, now: string) => void,
    private readonly containPauseRecovery: (runId:string,error:string) => boolean,
  ) {}

  /** A coarse injection flag alone cannot certify that abandoned work never
   * reached a provider. Preserve accepted evidence and use unknown-outcome
   * accounting rather than replaying its exact Activation. */
  canRetryUninjectedRun(runId: string): boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run WHERE run.id=?
      AND ((run.prompt_injection_state='not_injected' AND run.started_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM provider_inputs WHERE scheduler_run_id=run.id)
      AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections attempt WHERE attempt.run_id=run.id
        AND NOT (attempt.kind='turn' AND ${pendingPromptUnsubmittedSql('attempt')} OR ${refusedSteeringAttemptSql('attempt')}))) OR ${assistantMemoryRefreshUnsubmittedSql('run')})`).get(runId));
  }

  recoverOrphanedRuns(
    workerId: string,
    now = new Date().toISOString(),
  ): { retried: number; outcomeUnknown: number } {
    return this.sqlite.transaction(() => {
      const runs = this.sqlite.prepare(`
        SELECT id, prompt_injection_state FROM scheduler_runs
        WHERE status IN ('leased', 'running') AND lease_owner <> ?
      `).all(workerId) as Array<{
        id: string;
        prompt_injection_state: string;
      }>;
      let retried = 0;
      let outcomeUnknown = 0;
      const retryableRunIds = new Set(runs.filter(run => this.canRetryUninjectedRun(run.id)).map(run => run.id));
      const incidentId = runs.some(run => !retryableRunIds.has(run.id))
        ? randomUUID() : undefined;
      if (incidentId) {
        this.sqlite.prepare(`
          INSERT INTO system_incidents (id, kind, observed_at)
          VALUES (?, 'startup_orphaned_run_recovery', ?)
        `).run(incidentId, now);
      }
      for (const run of runs) {
        if(this.containPauseRecovery(run.id,"Recovery execution ownership expired or the server restarted")){outcomeUnknown+=1;continue;}
        returnPendingSteering(this.sqlite,run.id,now);
        if (retryableRunIds.has(run.id)) {
          this.sqlite.prepare(`
            UPDATE scheduler_runs
            SET status = 'failed', updated_at = ?, terminal_at = ?
            WHERE id = ?
          `).run(now, now, run.id);
          this.sqlite.prepare(`
            UPDATE agent_activations
            SET state = 'retry_pending', available_at = ?, updated_at = ?
            WHERE id IN (
              SELECT activation_id FROM scheduler_run_activations
              WHERE run_id = ?
            ) AND state = 'attached'
          `).run(now, now, run.id);
          this.sqlite.prepare(`
            UPDATE scheduler_prompt_injections
            SET state = 'cancelled', updated_at = ?, terminal_at = ?
            WHERE run_id = ? AND state = 'pending'
          `).run(now, now, run.id);
          this.restoreUninjectedDecisionRoots(run.id, now);
          this.settleRetriedRequiredReply(run.id, now);
          retried += 1;
        } else {
          this.sqlite.prepare(`
            INSERT INTO system_incident_runs (incident_id, run_id) VALUES (?, ?)
          `).run(incidentId, run.id);
          this.sqlite.prepare(`
            UPDATE scheduler_runs
            SET status = 'outcome_unknown', updated_at = ?, terminal_at = ?
            WHERE id = ?
          `).run(now, now, run.id);
          this.sqlite.prepare(`
            UPDATE agent_activations
            SET state = 'outcome_unknown', updated_at = ?
            WHERE id IN (
              SELECT activation_id FROM scheduler_run_activations
              WHERE run_id = ?
            ) AND state = 'attached'
          `).run(now, run.id);
          this.sqlite.prepare(`
            UPDATE scheduler_prompt_injections
            SET state = 'outcome_unknown', updated_at = ?, terminal_at = ?
            WHERE run_id = ? AND state IN ('pending', 'submitted')
          `).run(now, now, run.id);
          this.markRelatedRequestsOutcomeUnknown(
            run.id,
            now,
            "server_restart_after_prompt_submission",
            [
              "open",
              "in_progress",
              "waiting_dependency",
              "awaiting_answer",
            ],
            incidentId,
          );
          this.recoverRequiredReply(run.id, now);
          outcomeUnknown += 1;
        }
      }
      return { retried, outcomeUnknown };
    })();
  }

  /** Recover expired live leases before scheduler capacity accounting. The
   * whole Run/Activation/request/rollover transition is one transaction, so a
   * saturated daemon cannot count stale ownership without also fencing it. */
  recoverExpiredRuns(now: string): { retried: number; outcomeUnknown: number } {
    return this.sqlite.transaction(() => this.recoverExpiredRunsInTransaction(now))();
  }

  foregroundCapacity(): {full?: true; reservedFor?: {agentId: string; scopeKey: string}} {
    const capacity = this.assistantForegroundCapacity?.();
    if (!capacity) return {};
    const active = this.sqlite.prepare("SELECT count(*) n FROM scheduler_runs WHERE status IN ('leased','running')")
      .get() as { n: number };
    const remaining = capacity.limit - active.n - capacity.interpretationSlots;
    if (remaining <= 0) return {full:true};
    if (capacity.limit <= 1 || remaining > 1) return {};
    const owner = capacity.owner();
    if (!owner) return {};
    // The owner cannot lease another Run until this slot is released.
    const usingHeadroom = this.sqlite.prepare(`
      SELECT 1 FROM scheduler_runs
      WHERE agent_id=? AND scope_key=? AND status IN ('leased','running') LIMIT 1
    `).get(owner.agentId, owner.scopeKey);
    return usingHeadroom ? {} : {reservedFor:owner};
  }

  /** Read-only preview of the same eligibility query used by leaseNextRun.
   * A later lease may differ after asynchronous work or expiry recovery. */
  peekNextRunnable(input: {
    now?: string;
    excludedAgentIds?: readonly string[];
    onForegroundCapacityHold?: (activationId: string) => void;
  } = {}):
    { activationId:string; agentId:string; projectId:string; scopeKey:string; relief?: "routine" | "urgent" | "idle"; deferredAcknowledgements?: string[] } | undefined {
    const now=input.now ?? new Date().toISOString();
    const excludedAgentIds=[...new Set(input.excludedAgentIds ?? [])];
    const runnable = runnableActivationSql(this.sqlite);
    const capacity = this.foregroundCapacity();
    if (capacity.full) return undefined;
    const reservedFor = capacity.reservedFor;
    for (;;) {
      const excludedClause=excludedAgentIds.length
        ? `AND a.agent_id NOT IN (${excludedAgentIds.map(()=>'?').join(', ')})` : '';
      type Candidate = {activation_id:string; agent_id:string; project_id:string; scope_key:string;
        foreground:number; routine:number; urgent:number; acknowledgement:number; can_defer:number; conversation:number};
      const select = (relief?: {candidate:Candidate; readySince:string}, lookAhead = false, useReservation = true) => {
        const scope = useReservation ? reservedFor : undefined;
        const statement = this.sqlite.prepare(`
        SELECT a.id activation_id, a.agent_id, a.project_id, a.scope_key,
          ${reservedFor ? `((${assistantForegroundSql('a')} AND json_type(a.payload_json,'$.assistantAcknowledgementTaskId') IS NULL)
            OR (${decisionResponseSql})
            OR a.kind IN ('context_rollover_handoff','context_rollover_continuation')
            OR EXISTS (SELECT 1 FROM agent_pause_recoveries resume
              WHERE resume.activation_id=a.id AND resume.state='pending'))` : '0'} conversation,
          (${assistantForegroundSql('a')} AND json_type(a.payload_json,'$.assistantAcknowledgementTaskId')='text') acknowledgement,
          (json_type(a.payload_json,'$.assistantAcknowledgementDeferredBy') IS NULL) can_defer,
          (${assistantForegroundSql('a')} AND a.priority=${PRIORITY.human} AND NOT EXISTS (
            SELECT 1 FROM activation_sources source WHERE source.activation_id=a.id
              AND source.source_kind IN ('settings_transition_retry_pending','reviewed_steering','decision_ack_recovery')
          )) foreground, ${routineCallbackSql('a')} routine, (${urgentCoordinationSql}) urgent
        FROM agent_activations a
        WHERE a.state IN ('pending', 'retry_pending')
          AND a.available_at <= @now
          ${runnable}
          ${excludedClause}
          ${scope ? "AND a.agent_id=? AND a.scope_key=?" : ""}
          ${relief ? `AND a.agent_id=? AND a.project_id=? AND a.scope_key=?
            AND ((${routineCallbackSql('a')} AND a.available_at<=?) OR (${decisionResponseSql}) OR (${urgentCoordinationSql}))` : ''}
        -- Older durable watches still carry the previous priority of 105.
        ORDER BY ${relief ? `CASE WHEN ${decisionResponseSql} THEN 0 WHEN urgent THEN 1 ELSE 2 END, CASE WHEN urgent THEN a.priority ELSE 0 END DESC` :
          `CASE WHEN a.kind='assistant_task_watch' THEN MIN(a.priority,${PRIORITY.satisfied}) ELSE a.priority END DESC`},
          a.created_at, a.rowid
        ${relief ? '' : lookAhead ? 'LIMIT 2 OFFSET 1' : 'LIMIT 1'}
        `);
        const params = [{ now }, ...excludedAgentIds, ...(scope ? [scope.agentId,scope.scopeKey] : [])];
        if (relief) {
          const {candidate,readySince} = relief;
          return statement.iterate(...params,candidate.agent_id,candidate.project_id,candidate.scope_key,readySince) as Iterable<Candidate>;
        }
        if (lookAhead) return statement.all(...params) as Candidate[];
        const first = statement.get(...params) as Candidate | undefined;
        return first ? [first] : [];
      };
      if (reservedFor && input.onForegroundCapacityHold) {
        const [head] = select(undefined,false,false);
        if (head && (head.agent_id !== reservedFor.agentId || head.scope_key !== reservedFor.scopeKey) &&
            canonicalRefreshCandidateEligible(this.sqlite,this.runtimeScopeAuthority,{
              activationId:head.activation_id, agentId:head.agent_id, projectId:head.project_id, scopeKey:head.scope_key,
            })) input.onForegroundCapacityHold(head.activation_id);
      }
      const [first] = select();
      if (!first) return undefined;
      const readySince = first.foreground ? this.assistantForegroundBurstStart(first.agent_id,first.project_id,first.scope_key) : undefined;
      let relief: Candidate | undefined;
      if (readySince) {
        const historicalSources = new Set(interruptedProviderSwitchSourceIds(this.sqlite,first.agent_id,first.project_id,first.scope_key));
        let urgent: Candidate | undefined;
        for (const alternate of select({candidate:first,readySince})) {
          if (wakesInterruptedProviderWork(this.sqlite,alternate.activation_id,historicalSources)) continue;
          if (alternate.routine) {
            relief = urgent ?? alternate;
            break;
          }
          // Exact Decisions keep their ordinary admission order.
          if (!alternate.urgent) break;
          urgent ??= alternate;
        }
      }
      // Two separated assignments may be ready together. Stop at the first
      // unrelated turn or missing proof. Due relief keeps its existing place.
      const acknowledgements = [first];
      let question: Candidate | undefined;
      if (!relief && first.foreground && first.acknowledgement && first.can_defer && this.preferAssistantQuestion) {
        try {
          const historicalSources = new Set(interruptedProviderSwitchSourceIds(this.sqlite,first.agent_id,first.project_id,first.scope_key));
          const safe = (candidate: Candidate) => candidate.foreground && candidate.agent_id === first.agent_id &&
            candidate.project_id === first.project_id && candidate.scope_key === first.scope_key &&
            !wakesInterruptedProviderWork(this.sqlite,candidate.activation_id,historicalSources) &&
            !assertCanonicalRefreshDispatch(this.sqlite, this.runtimeScopeAuthority, {
              agentId:candidate.agent_id, projectId:candidate.project_id,
              scopeKey:candidate.scope_key,activationIds:[candidate.activation_id],
            });
          if (safe(first)) {
            for (const adjacent of select(undefined, true)) {
              if (!safe(adjacent)) break;
              if (adjacent.acknowledgement) {
                if (!adjacent.can_defer) break;
                acknowledgements.push(adjacent);
                continue;
              }
              if (acknowledgements.every(ack=>this.preferAssistantQuestion!(ack.activation_id,adjacent.activation_id,now))) {
                question = adjacent;
              }
              break;
            }
          }
        } catch {
          // Missing or stale optional proof leaves the normal ordering intact.
        }
      }
      const preferred = relief ?? question;
      for (const candidate of preferred ? [preferred,first] : [first]) {
        const next = {activationId:candidate.activation_id, agentId:candidate.agent_id,
          projectId:candidate.project_id, scopeKey:candidate.scope_key,
          ...(candidate === question ? {deferredAcknowledgements:acknowledgements.map(ack=>ack.activation_id)} : {}),
          ...(candidate === relief ? {relief: candidate.urgent ? "urgent" as const : "routine" as const} : {})};
        if (!canonicalRefreshCandidateEligible(this.sqlite, this.runtimeScopeAuthority, next)) continue;
        if (!reservedFor) return next;
        if (candidate.agent_id === reservedFor.agentId && candidate.scope_key === reservedFor.scopeKey) {
          if (candidate.conversation || candidate === relief) return next;
          // After checking foreground preference, admit one same-owner routine input.
          if (candidate.routine || candidate.acknowledgement) return {...next, relief:"idle"};
        }
        input.onForegroundCapacityHold?.(candidate.activation_id);
      }
      if (reservedFor) return undefined;
      excludedAgentIds.push(first.agent_id);
    }
  }

  /** The recent fenced Runs give a durable, bounded fairness budget. Only
   * a callback already due at the start can use the slot. An acknowledged
   * provider failure still used a foreground turn. */
  private assistantForegroundBurstStart(agentId:string, projectId:string, scopeKey:string): string | undefined {
    // Once a memory mutation retires a generation, the next ordinary human
    // input must reach existing refresh admission before routine callbacks.
    const recent = this.sqlite.prepare(`
      WITH recent AS (
        SELECT id,project_id,scope_key,status,created_at FROM scheduler_runs
        WHERE agent_id=? ORDER BY fencing_token DESC LIMIT ${foregroundBurst}
      )
      SELECT MIN(run.created_at) readySince FROM recent run
      WHERE run.project_id=? AND run.scope_key=? AND run.status IN ('completed','failed')
        AND NOT EXISTS (SELECT 1 FROM memory_exposure_runs memory WHERE memory.run_id=run.id
          AND memory.assistant_retirement_json IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM scheduler_prompt_injections injection
          JOIN agent_activations input ON input.id=json_extract(injection.activation_ids_json,'$[0]')
          WHERE injection.run_id=run.id AND injection.sequence=0 AND injection.state='acknowledged'
            AND ${assistantForegroundSql('input')}
        )
      HAVING COUNT(*)=${foregroundBurst}
    `).get(agentId,projectId,scopeKey) as {readySince:string}|undefined;
    return recent?.readySince;
  }

  leaseNextRun(input: {
    workerId: string;
    now?: string;
    leaseMs?: number;
    coalesceLimit?: number;
    excludedAgentIds?: readonly string[];
    expectedActivationId?: string | null;
  }): SchedulerLease | undefined {
    const now = input.now ?? new Date().toISOString();
    const leaseMs = input.leaseMs ?? 30_000;
    const limit = Math.max(1, Math.min(input.coalesceLimit ?? 8, 64));
    const excludedAgentIds = [...new Set(input.excludedAgentIds ?? [])];
    return this.sqlite.transaction(() => {
      this.recoverExpiredRunsInTransaction(now);
      this.activationLifecycle.settleUnauthorizedPendingActivations(now);
      if (input.expectedActivationId === null) return undefined;
      const candidate = this.peekNextRunnable({now, excludedAgentIds});
      if (candidate && input.expectedActivationId !== undefined &&
          candidate.activationId !== input.expectedActivationId) return undefined;
      if (!candidate) return undefined;
      let guardedRefresh: boolean;
      try {
        guardedRefresh = assertCanonicalRefreshDispatch(this.sqlite, this.runtimeScopeAuthority, {
          ...candidate, activationIds: [candidate.activationId],
        });
      } catch {
        return undefined;
      }
      const queuedActivations = this.sqlite.prepare(`
        SELECT a.* FROM agent_activations a
        WHERE agent_id = ? AND scope_key = ?
          AND state IN ('pending', 'retry_pending') AND available_at <= @now
          AND NOT ${earlierAssetMaintenanceWaitSql}
          ${candidate.relief === "routine" ? `AND ${routineCallbackSql('a')}` : ''}
          AND NOT (a.kind='coordination_request' AND json_type(a.payload_json,'$.resultRepair') IS NOT NULL)
          AND NOT ${chatArchiveActivationSql('a')}
          AND NOT EXISTS (SELECT 1 FROM assistant_worker_retirements retired WHERE retired.agent_id=a.agent_id)
          AND ${assistantTaskWakeEligible('a')}
          AND NOT ${branchAdmissionHoldActivationSql(this.sqlite, "a")}
          AND ${heldSteeringRecovery}
          AND NOT ${settingsTransitionActivationHoldSql('a')}
          AND NOT ${unresolvedSteeringForActivationSql('a.id')}
          AND ${canonicalRefreshLeaseSql('a')}
          AND NOT EXISTS(SELECT 1 FROM provider_context_recovery_requests recovery WHERE recovery.agent_id=a.agent_id AND recovery.state='unsupported_fenced')
          AND NOT EXISTS(SELECT 1 FROM agent_run_pauses pause WHERE pause.agent_id=a.agent_id
            AND pause.state IN ('paused','resume_requested') AND NOT (pause.state='resume_requested'
              AND pause.recovery_activation_id=a.id))
          AND NOT EXISTS (SELECT 1 FROM activation_sources held WHERE held.activation_id=a.id AND held.source_kind IN ('task_decision_repair_wait','task_reply_repair_wait','branch_schedule_update'))
          AND (
            (EXISTS (SELECT 1 FROM agent_pause_recoveries recovery WHERE recovery.activation_id=a.id AND recovery.state='pending'))
            OR (kind = 'context_rollover_handoff' AND EXISTS (
              SELECT 1 FROM context_rollovers rollover
              WHERE rollover.agent_id = a.agent_id
                AND rollover.id = json_extract(a.payload_json, '$.rolloverId')
                AND rollover.state = 'requested'
            ))
            OR (kind <> 'context_rollover_handoff' AND NOT EXISTS (
              SELECT 1 FROM context_rollovers rollover
              WHERE rollover.agent_id = a.agent_id
                AND rollover.state IN ('requested','handoff_committed','session_retiring')
            ))
          )
          -- A settings transition must confirm the replacement before any
          -- queued work can run in it, regardless of activation priority.
          AND NOT EXISTS (
            SELECT 1 FROM context_rollovers transition
            WHERE transition.agent_id = a.agent_id
              AND transition.state = 'continuation_ready'
              AND a.id <> transition.continuation_activation_id
              AND EXISTS (
                SELECT 1 FROM agent_activations handoff
                WHERE handoff.kind = 'context_rollover_handoff'
                  AND json_extract(handoff.payload_json, '$.rolloverId') = transition.id
                  AND (json_type(handoff.payload_json, '$.settingsTransition') = 'object' OR json_type(handoff.payload_json, '$.workingCopyTransition') = 'object')
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM activation_outbox audit
            WHERE audit.activation_id = a.id
              AND audit.event_kind = 'communication_revision'
              AND audit.processed_at IS NULL
          )
        ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, priority DESC, created_at, rowid LIMIT 64
      `).all(
        {now},
        candidate.agentId,
        candidate.scopeKey,
        candidate.activationId,
      ) as ActivationRow[];
      const startsFreshTask = (activation: ActivationRow) =>
        activation.kind === "coordination_request";
      const candidateStartsFreshTask = startsFreshTask(
        queuedActivations[0]!,
      );
      const isExplicitQueuedTurn = (activation: ActivationRow): boolean => {
        try {
          const payload = JSON.parse(activation.payload_json) as {
            dispatch?: { activeRunDelivery?: unknown };
          };
          return payload.dispatch?.activeRunDelivery === "queue";
        } catch {
          return false;
        }
      };
      const candidateIsExplicitQueuedTurn = isExplicitQueuedTurn(
        queuedActivations[0]!,
      );
      const isBranchGuidance = (activation: ActivationRow): boolean => Boolean(this.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='branch_guidance'").get(activation.id));
      const candidateIsBranchGuidance = isBranchGuidance(queuedActivations[0]!);
      // A separately requested model/voice boundary needs its own admission
      // check before it can be attached to a provider Run.
      const hasIndependentDispatch = (activation: ActivationRow): boolean => {
        try {
          const payload = JSON.parse(activation.payload_json) as {
            dispatch?: Record<string, unknown>;
          };
          const dispatch = payload.dispatch;
          return Boolean(dispatch && ["engine", "model", "effort", "speed", "voiceReply"]
            .some((key) => Object.hasOwn(dispatch, key)));
        } catch {
          return true;
        }
      };
      const awaitsSettingsPreflight = (activation: ActivationRow): boolean => Boolean(
        this.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='settings_transition_retry_pending'")
          .get(activation.id));
      const isContextRolloverCandidate = (activation: ActivationRow): boolean =>
        Boolean(this.sqlite.prepare(`
          SELECT 1 FROM agent_pause_recoveries WHERE activation_id=?
          UNION ALL SELECT 1
          FROM context_rollovers rollover
          WHERE rollover.agent_id = ? AND rollover.project_id = ?
            AND (
              rollover.continuation_activation_id = ?
              OR EXISTS (
                SELECT 1 FROM activation_sources recovery
                WHERE recovery.activation_id = ?
                  AND recovery.source_kind = 'context_rollover_recovery'
                  AND recovery.source_id = rollover.id
              )
            )
          LIMIT 1
        `).get(
          activation.id,
          candidate.agentId,
          candidate.projectId,
          activation.id,
          activation.id,
        ));
      const candidateIsContextRollover = isContextRolloverCandidate(
        queuedActivations[0]!,
      );
      // A verified handoff belongs to one exact pending task. Do not let a
      // different ordinary activation bypass that task's target recheck.
      const hasVerifiedTransition = (activation: ActivationRow): boolean => Boolean(this.sqlite.prepare(`
        SELECT 1 FROM context_rollovers r
        JOIN activation_sources x ON x.source_kind='context_rollover' AND x.source_id=r.id
        JOIN agent_activations h ON h.id=x.activation_id AND h.kind='context_rollover_handoff'
        WHERE r.project_id=? AND r.agent_id=? AND r.state='completed' AND r.completion_reason='replacement_verified'
          AND json_type(h.payload_json,'$.settingsTransition.targetSystemPromptHash')='text'
          AND COALESCE(${settingsQuestionTargetSql},json_extract(h.payload_json,'$.settingsTransition.activationId'))=? LIMIT 1`)
        .get(candidate.projectId,candidate.agentId,activation.id));
      const isReviewedSteering = (activation: ActivationRow) => Boolean(this.sqlite.prepare(
        "SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='reviewed_steering'"
      ).get(activation.id));
      const isRecoveredDecision = (activation: ActivationRow) => Boolean(this.sqlite.prepare(
        "SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='decision_ack_recovery'"
      ).get(activation.id));
      const candidateIsReviewedSteering = isReviewedSteering(queuedActivations[0]!);
      const historicalSources=new Set(interruptedProviderSwitchSourceIds(this.sqlite,candidate.agentId,candidate.projectId,candidate.scopeKey));
      if(wakesInterruptedProviderWork(this.sqlite,candidate.activationId,historicalSources)) return undefined;
      const activations = candidate.relief === "urgent" || candidate.relief === "idle" || candidate.deferredAcknowledgements || guardedRefresh || candidateIsExplicitQueuedTurn || candidateIsBranchGuidance || candidateIsContextRollover || candidateIsReviewedSteering || isRecoveredDecision(queuedActivations[0]!) || hasVerifiedTransition(queuedActivations[0]!) || hasIndependentDispatch(queuedActivations[0]!) || awaitsSettingsPreflight(queuedActivations[0]!)
        ? [queuedActivations[0]!]
        : queuedActivations
          .filter((activation) =>
            !isExplicitQueuedTurn(activation) &&
            !isBranchGuidance(activation) &&
            !hasIndependentDispatch(activation) &&
            !awaitsSettingsPreflight(activation) &&
            !isContextRolloverCandidate(activation) &&
            !isReviewedSteering(activation) && !isRecoveredDecision(activation) &&
            !wakesInterruptedProviderWork(this.sqlite,activation.id,historicalSources) &&
            !hasVerifiedTransition(activation) &&
            startsFreshTask(activation) === candidateStartsFreshTask)
          .slice(0, limit);
      if (activations.length === 0) return undefined;
      if (!this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(
        candidate.projectId,
        candidate.agentId,
        candidate.scopeKey,
      )) {
        this.activationLifecycle.settleUnauthorizedPendingActivations(now);
        return undefined;
      }
      if (candidateIsReviewedSteering) {
        try {
          new ReviewedSteeringAuthority(this.sqlite, () => { throw new Error("Unexpected activation creation"); })
            .assertClaim(candidate.projectId, activations[0]!.id);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "Reviewed continuation evidence changed.";
          this.sqlite.prepare("UPDATE agent_activations SET state='failed',terminal_outcome='permanent_failure',last_delivery_error=?,terminal_at=?,updated_at=? WHERE id=? AND state IN ('pending','retry_pending')")
            .run(reason, now, now, activations[0]!.id);
          return undefined;
        }
      }
      const fencingToken = this.support.nextFence(candidate.agentId);
      const runId = randomUUID();
      const injectionId = randomUUID();
      const leaseExpiresAt = new Date(
        Date.parse(now) + leaseMs,
      ).toISOString();
      this.sqlite.prepare(`
        INSERT INTO scheduler_runs (
          id, project_id, agent_id, scope_key, status, lease_owner,
          lease_expires_at, fencing_token, prompt_injection_state,
          heartbeat_at, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, 'leased', ?, ?, ?, 'not_injected', ?, ?, ?
        )
      `).run(
        runId,
        candidate.projectId,
        candidate.agentId,
        candidate.scopeKey,
        input.workerId,
        leaseExpiresAt,
        fencingToken,
        now,
        now,
        now,
      );
      if (candidate.deferredAcknowledgements) {
        // Charge the deferral only at the committed eligible lease, once per
        // acknowledgement, so blocked wall time cannot use up its turn.
        const defer = this.sqlite.prepare(`UPDATE agent_activations
          SET payload_json=json_set(payload_json,'$.assistantAcknowledgementDeferredBy',?), updated_at=?
          WHERE id=? AND state='pending'`);
        for (const id of candidate.deferredAcknowledgements) {
          if (defer.run(runId,now,id).changes !== 1) throw new Error("acknowledgement deferral race");
        }
      }
      const attach = this.sqlite.prepare(`
        INSERT INTO scheduler_run_activations (
          run_id, activation_id, attached_at
        ) VALUES (?, ?, ?)
      `);
      const setAttached = this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'attached', updated_at = ?, steering_wait_reason = NULL
        WHERE id = ? AND state IN ('pending', 'retry_pending')
      `);
      for (const activation of activations) {
        if (setAttached.run(now, activation.id).changes !== 1) {
          throw new Error("activation claim race");
        }
        attach.run(runId, activation.id, now);
      }
      this.sqlite.prepare(`
        INSERT INTO scheduler_prompt_injections (
          id, run_id, kind, sequence, state, prompt_hash,
          activation_ids_json, created_at, updated_at
        ) VALUES (?, ?, 'turn', 0, 'pending', '', ?, ?, ?)
      `).run(
        injectionId,
        runId,
        stableJson(activations.map((activation) => activation.id)),
        now,
        now,
      );
      this.sqlite.prepare(`UPDATE agent_pause_recoveries SET run_id=? WHERE activation_id=? AND state='pending' AND run_id IS NULL`)
        .run(runId,activations[0]!.id);
      this.registerRequiredReply({
        runId,
        projectId: candidate.projectId,
        agentId: candidate.agentId,
        scopeKey: candidate.scopeKey,
        activations: activations.map((activation) => ({
          id: activation.id,
          kind: activation.kind,
          payload: providerSafeActivationPayload(
            this.sqlite,
            activation.id,
            activation.payload_json,
          ),
        })),
        now,
      });
      return {
        runId,
        projectId: candidate.projectId,
        agentId: candidate.agentId,
        scopeKey: candidate.scopeKey,
        fencingToken,
        leaseOwner: input.workerId,
        leaseExpiresAt,
        injectionId,
        activationIds: activations.map((activation) => activation.id),
        activations: activations.map((activation) => providerActivation(this.sqlite, activation)),
      };
    })();
  }

  private recoverExpiredRunsInTransaction(now: string): {
    retried: number;
    outcomeUnknown: number;
  } {
    const runs = this.sqlite.prepare(`
      SELECT id, prompt_injection_state FROM scheduler_runs
      WHERE status IN ('leased', 'running') AND lease_expires_at <= ?
    `).all(now) as Array<{
      id: string;
      prompt_injection_state: string;
    }>;
    let retried = 0;
    let outcomeUnknown = 0;
    for (const run of runs) {
      if(this.containPauseRecovery(run.id,"Recovery execution ownership expired or the server restarted")){outcomeUnknown+=1;continue;}
      returnPendingSteering(this.sqlite,run.id,now);
      if (this.canRetryUninjectedRun(run.id)) {
        this.sqlite.prepare(`
          UPDATE scheduler_runs
          SET status = 'failed', updated_at = ?, terminal_at = ?
          WHERE id = ?
        `).run(now, now, run.id);
        this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'retry_pending', available_at = ?, updated_at = ?
          WHERE id IN (
            SELECT activation_id FROM scheduler_run_activations
            WHERE run_id = ?
          ) AND state = 'attached'
        `).run(now, now, run.id);
        this.sqlite.prepare(`
          UPDATE scheduler_prompt_injections
          SET state = 'cancelled', updated_at = ?, terminal_at = ?
          WHERE run_id = ? AND state = 'pending'
        `).run(now, now, run.id);
        this.restoreUninjectedDecisionRoots(run.id, now);
        this.settleRetriedRequiredReply(run.id, now);
        retried += 1;
      } else {
        // Lease recovery runs inside the same immediate scheduler transaction
        // as the next claim. Once an injected replacement loses its lease, its
        // provider outcome is unknown and the matching unverified rollover can
        // no longer remain active. Terminalize that exact binding before any
        // recovery Activation is considered; the old accepted session and
        // unconsumed handoff remain authoritative until verified acceptance.
        this.sqlite.prepare(`
          UPDATE context_rollovers
          SET state = 'outcome_unknown',
            last_error = 'replacement Run lease expired after prompt injection before verified acceptance',
            updated_at = ?, terminal_at = COALESCE(terminal_at, ?)
          WHERE replacement_run_id = ?
            AND state = 'continuation_ready'
            AND replacement_verified_at IS NULL
        `).run(now, now, run.id);
        this.terminalizeUncommittedRolloverForAbandonedRun(
          run.id,
          now,
          "rollover Run lease expired after prompt injection before durable handoff commit",
        );
        this.sqlite.prepare(`
          UPDATE scheduler_runs
          SET status = 'outcome_unknown', updated_at = ?, terminal_at = ?
          WHERE id = ?
        `).run(now, now, run.id);
        this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'outcome_unknown', updated_at = ?
          WHERE id IN (
            SELECT activation_id FROM scheduler_run_activations
            WHERE run_id = ?
          ) AND state = 'attached'
        `).run(now, run.id);
        this.sqlite.prepare(`
          UPDATE scheduler_prompt_injections
          SET state = 'outcome_unknown', updated_at = ?, terminal_at = ?
          WHERE run_id = ? AND state IN ('pending', 'submitted')
        `).run(now, now, run.id);
        this.markRelatedRequestsOutcomeUnknown(
          run.id,
          now,
          "lease_expired_after_prompt_injection",
          [
            "open",
            "in_progress",
            "waiting_dependency",
            "awaiting_answer",
          ],
        );
        this.recoverRequiredReply(run.id, now);
        outcomeUnknown += 1;
      }
    }
    return { retried, outcomeUnknown };
  }

  /** An injected source or handoff Run cannot be retried as ordinary delivery
   * after its lease is abandoned. Terminalize only a rollover that has not
   * committed a handoff, preserving the separate recovery authority for
   * committed handoffs and unverified replacement candidates. */
  private terminalizeUncommittedRolloverForAbandonedRun(
    runId: string,
    now: string,
    error: string,
  ): void {
    const rows = this.sqlite.prepare(`
      SELECT rollover.id
      FROM context_rollovers rollover
      WHERE rollover.state = 'requested'
        AND rollover.handoff_event_id IS NULL
        AND rollover.agent_id = (
          SELECT agent_id FROM scheduler_runs WHERE id = ?
        )
        AND rollover.project_id = (
          SELECT project_id FROM scheduler_runs WHERE id = ?
        )
        AND (
          rollover.source_run_id = ?
          OR EXISTS (
            SELECT 1
            FROM scheduler_run_activations attached
            JOIN agent_activations activation
              ON activation.id = attached.activation_id
              AND activation.kind = 'context_rollover_handoff'
            JOIN activation_sources source
              ON source.activation_id = activation.id
              AND source.source_kind = 'context_rollover'
              AND source.source_id = rollover.id
            WHERE attached.run_id = ?
          )
        )
    `).all(runId, runId, runId, runId) as Array<{ id: string }>;
    if (rows.length === 0) return;
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    this.sqlite.prepare(`
      UPDATE context_rollovers
      SET state = 'outcome_unknown', last_error = ?, updated_at = ?,
        terminal_at = COALESCE(terminal_at, ?)
      WHERE id IN (${placeholders}) AND state = 'requested'
        AND handoff_event_id IS NULL
    `).run(error, now, now, ...ids);
    this.sqlite.prepare(`
      UPDATE agent_activations
      SET state = 'cancelled', updated_at = ?, terminal_at = ?
      WHERE kind = 'context_rollover_handoff'
        AND state IN ('pending','retry_pending')
        AND id IN (
          SELECT activation_id FROM activation_sources
          WHERE source_kind = 'context_rollover'
            AND source_id IN (${placeholders})
        )
    `).run(now, now, ...ids);
  }
}
