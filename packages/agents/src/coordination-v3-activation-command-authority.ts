import { unresolvedSteeringForActivationSql } from "./coordination-v3-prompt-evidence.js";
import { settingsTransitionDeliveryHolds, retrySettingsTransitionHold, unsettledSettingsTransitionPredecessor } from "./coordination-v3-settings-transition-hold.js";
import {heldTaskDecisionRepairs,heldTaskDecisionRepairRuns} from './coordination-v3-task-decision-repair-hold.js';
import type Database from "better-sqlite3";
import type { CommunicationEvent, RetryMessageDeliveryResponse } from "@ponderosa/core";
import { runExitUnprovenSql } from "./coordination-v3-transition-unsubmitted.js";
import { PRIORITY } from "./coordination-v3-activation.js";
import {heldHumanRollover,canRetryHeldHumanRollover} from "./coordination-v3-rollover-held-task.js";
import { payloadHash, stableJson } from "./coordination-v3-canonical-json.js";
import type { CoordinationV3StoreSupport } from "./coordination-v3-store-support.js";
import type { CoordinationV3RuntimeArtifactAuthority } from "./coordination-v3-runtime-artifact-authority.js";
import type { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";
import type {
  ActivationDispatchPolicy,
  ActivationPromptClass,
  ActivationTerminalOutcome,
  RuntimeArtifactInputV3,
  SettleUnavailableActivationResult,
} from "./coordination-v3-types.js";

type RetryDeliveryReceipt = Omit<RetryMessageDeliveryResponse,"replayed"> & {recoveryAttemptId?:string};

interface DeliveryActivationRow {
  id: string;
  project_id: string;
  agent_id: string;
  scope_key: string;
  kind: string;
  priority: number;
  dispatch_policy: ActivationDispatchPolicy;
  prompt_class: ActivationPromptClass;
  state: string;
  payload_json: string;
}
type CreateActivation = (input: {
  projectId: string;
  agentId: string;
  kind: string;
  priority: number;
  dedupeKey: string;
  scopeKey: string;
  dispatchPolicy?: ActivationDispatchPolicy;
  promptClass?: ActivationPromptClass;
  payload: unknown;
  sourceKind: string;
  sourceId: string;
  now: string;
  externalIntake?: boolean;
}) => string;

export class CoordinationV3ActivationCommandAuthority {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly support: CoordinationV3StoreSupport,
    private readonly runtimeScopeAuthority: CoordinationV3RuntimeScopeAuthority,
    private readonly runtimeArtifactAuthority: CoordinationV3RuntimeArtifactAuthority,
    private readonly createActivation: CreateActivation,
    private readonly settleRequestsForFailedActivations: (
      activationIds: string[],
      now: string,
    ) => void,
  ) {}

  /** Read an exact still-open peer Request, never an inferred or successor task. */
  settingsTransitionRequestHold(input:{projectId:string;requestId:string}):{activationId:string;retryable:boolean;recoveryKey:string}|undefined {
    const rows=this.sqlite.prepare(`SELECT a.id,a.agent_id,a.scope_key,a.state AS activation_state,r.conversation_id,
        r.state AS request_state,r.superseded_by_request_id
      FROM coordination_requests r
      JOIN activation_sources s ON s.source_kind='request' AND s.source_id=r.id
      JOIN agent_activations a ON a.id=s.activation_id AND a.project_id=r.project_id AND a.agent_id=r.recipient_agent_id
      WHERE r.id=? AND r.project_id=? AND a.kind='coordination_request'
        AND json_extract(a.payload_json,'$.requestId')=r.id`)
      .all(input.requestId,input.projectId) as Array<{id:string;agent_id:string;scope_key:string;activation_state:string;
        conversation_id:string|null;request_state:string;superseded_by_request_id:string|null}>;
    const holds=settingsTransitionDeliveryHolds(this.sqlite,input.projectId,rows.map(row=>row.id),"request");
    const held=rows.filter(row=>holds.has(row.id));
    if(!held.length)return undefined;
    const row=held[0]!,hold=holds.get(row.id)!;
    const authorized=row.scope_key===this.runtimeScopeAuthority.coordinationScopeKey(row.conversation_id,row.agent_id) &&
      this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(input.projectId,row.agent_id,row.scope_key);
    const otherHold=this.sqlite.prepare(`SELECT 1 FROM activation_sources WHERE activation_id=?
      AND source_kind IN ('task_decision_repair_wait','task_reply_repair_wait')
      UNION ALL
      SELECT 1 FROM scheduler_run_activations attached JOIN provider_process_authority owned ON owned.run_id=attached.run_id
      WHERE attached.activation_id=?
      UNION ALL
      SELECT 1 FROM provider_context_recovery_requests recovery
      WHERE recovery.agent_id=? AND recovery.project_id=? AND recovery.scope_key=? AND recovery.state='unsupported_fenced'
      LIMIT 1`).get(row.id,row.id,row.agent_id,input.projectId,row.scope_key) ||
      unsettledSettingsTransitionPredecessor(this.sqlite,input.projectId,row.agent_id,row.scope_key,row.id);
    return {activationId:row.id,recoveryKey:hold.recoveryKey,retryable:rows.length===1 && held.length===1 && authorized &&
      row.request_state==='open' && !row.superseded_by_request_id && ['pending','retry_pending'].includes(row.activation_state) && hold.retryable && !otherHold};
  }

  retryHeldSettingsTransitionRequest(input:{projectId:string;requestId:string;idempotencyKey:string;expectedActivationId?:string;expectedHold?:string;allowNew?:boolean;now?:string}):
    {accepted:boolean;replayed:boolean;activationId?:string;targetAgentId?:string} {
    if(!input.idempotencyKey.trim())throw Error('Request retry idempotency key is required');
    const now=input.now??new Date().toISOString();
    return this.sqlite.transaction(()=>{
      const hash=payloadHash({projectId:input.projectId,requestId:input.requestId,
        ...(input.expectedActivationId?{expectedActivationId:input.expectedActivationId}:{}),
        ...(input.expectedHold?{expectedHold:input.expectedHold}:{})});
      const replay=this.idempotentReplay<{accepted:boolean;activationId?:string;targetAgentId?:string}>(
        input.projectId,'user:local-operator','retry_held_settings_request',input.idempotencyKey,hash);
      if(replay)return {...replay,replayed:true};
      if(input.allowNew===false)return {accepted:false,replayed:false};
      const match=this.settingsTransitionRequestHold(input);
      if(!match?.retryable || input.expectedActivationId && match.activationId!==input.expectedActivationId ||
        input.expectedHold && match.recoveryKey!==input.expectedHold)return {accepted:false,replayed:false};
      const row=this.sqlite.prepare('SELECT agent_id FROM agent_activations WHERE id=? AND project_id=?').get(match.activationId,input.projectId) as {agent_id:string}|undefined;
      if(!row)return {accepted:false,replayed:false};
      const hold=settingsTransitionDeliveryHolds(this.sqlite,input.projectId,[match.activationId],"request").get(match.activationId);
      if(!hold?.retryable)return {accepted:false,replayed:false};
      retrySettingsTransitionHold(this.sqlite,match.activationId,input.projectId,row.agent_id,hold,now,true);
      const result={accepted:true,activationId:match.activationId,targetAgentId:row.agent_id};
      this.recordIdempotency(input.projectId,'user:local-operator','retry_held_settings_request',input.idempotencyKey,hash,result,now);
      return {...result,replayed:false};
    })();
  }

  /** Create a new delivery attempt without duplicating the canonical user
   * message. Only the latest terminal attempt can advance the attempt chain. */
  retryMessageDelivery(input: {
    projectId: string;
    activationId: string;
    idempotencyKey: string;
    expectedRolloverAttemptId?: string;
    now?: string;
    reserveContextRecovery?: () => string;
  }): RetryMessageDeliveryResponse {
    if (!input.idempotencyKey.trim()) throw new Error("delivery retry idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction((): RetryMessageDeliveryResponse => {
      const original = this.sqlite.prepare(`
        SELECT id, project_id, agent_id, scope_key, kind, priority, dispatch_policy,
          prompt_class, state, payload_json
        FROM agent_activations WHERE id = ? AND project_id = ?
      `).get(input.activationId, input.projectId) as Pick<DeliveryActivationRow,
        "id" | "project_id" | "agent_id" | "scope_key" | "kind" | "priority" |
        "dispatch_policy" | "prompt_class" | "state" | "payload_json"
      > | undefined;
      if (!original) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "not_found",
      };

      const hash = payloadHash({ projectId: input.projectId, activationId: original.id,
        ...(input.expectedRolloverAttemptId ? {expectedRolloverAttemptId:input.expectedRolloverAttemptId} : {}) });
      const replay = this.idempotentReplay<RetryDeliveryReceipt>(
        input.projectId, "user:local-operator", "retry_message_delivery", input.idempotencyKey, hash,
      );
      if (replay) return this.replayedDeliveryRetry(input.projectId,original.id,replay);

      const sources = this.sqlite.prepare(`
        SELECT source.source_kind, source.source_id, runtime.project_id AS runtime_project_id,
          runtime.sender_json, runtime.intent, runtime.audience_json, runtime.payload_json
        FROM activation_sources source
        LEFT JOIN runtime_communications runtime
          ON source.source_kind = 'communication' AND runtime.id = source.source_id
        WHERE source.activation_id = ?
        ORDER BY source.source_kind, source.source_id
      `).all(original.id) as Array<{
        source_kind: string; source_id: string; runtime_project_id: string | null;
        sender_json: string | null; intent: string | null; audience_json: string | null; payload_json: string | null;
      }>;
      const communicationSources = sources.filter((source) => source.source_kind === "communication");
      const communicationAuthorityAgrees = communicationSources.length > 0 && communicationSources.every((source) => {
        if (source.runtime_project_id !== input.projectId || !source.sender_json || !source.intent ||
          !source.audience_json || !source.payload_json) return false;
        try {
          return this.runtimeScopeAuthority.runtimeCommunicationAuthorityAgrees({
            projectId: input.projectId,
            sender: JSON.parse(source.sender_json) as unknown,
            intent: source.intent,
            audience: JSON.parse(source.audience_json) as unknown,
            payload: JSON.parse(source.payload_json) as unknown,
            activations: [{ agentId: original.agent_id, kind: original.kind, scopeKey: original.scope_key }],
          });
        } catch {
          return false;
        }
      });
      if (!communicationAuthorityAgrees) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "recipient_unavailable",
      };
      const authoredByOperator = communicationSources.some((source) => {
        if (!source.sender_json) return false;
        try {
          const sender = JSON.parse(source.sender_json) as { kind?: unknown; userId?: unknown };
          return sender.kind === "user" && sender.userId === "local-operator";
        } catch {
          return false;
        }
      });
      if (!authoredByOperator) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "not_operator_message",
      };
      if (!this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(
        input.projectId,
        original.agent_id,
        original.scope_key,
      )) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "recipient_unavailable",
      };

      // A stale receipt cannot authorize another Run after task accounting was held.
      // Replay above only returns the already committed receipt and creates no work.
      const held = heldHumanRollover(this.sqlite,input.projectId,original.id);
      if (heldTaskDecisionRepairs(this.sqlite,input.projectId,[{activationId:original.id}]).has(original.id)
        || (held && heldTaskDecisionRepairRuns(this.sqlite,input.projectId,[held.candidate_run_id]).has(held.candidate_run_id))) return {
        accepted:false,replayed:false,state:"not_retryable",rejectionReason:"not_terminal",
      };
      const queued = original.state === 'pending' || original.state === 'retry_pending';
      if ((this.sqlite.prepare(`SELECT ${unresolvedSteeringForActivationSql("@activationId", queued)} held`)
        .get({activationId:original.id}) as {held:number}).held) return {
        accepted:false,replayed:false,state:"not_retryable",rejectionReason:"not_terminal",
      };
      const settingsHold=settingsTransitionDeliveryHolds(this.sqlite,input.projectId,[original.id]).get(original.id);
      if (settingsHold) {
        if ((!settingsHold.retryable && !input.reserveContextRecovery) || held || input.expectedRolloverAttemptId) return {
          accepted:false,replayed:false,state:"not_retryable",rejectionReason:"not_terminal",
        };
        const recoveryAttemptId=input.reserveContextRecovery?.();
        if (!recoveryAttemptId) retrySettingsTransitionHold(this.sqlite,original.id,original.project_id,original.agent_id,settingsHold,now);
        const result: Omit<RetryMessageDeliveryResponse,"replayed">={
          accepted:true,state:'queued',activationId:original.id,targetAgentId:original.agent_id,
        };
        this.recordIdempotency(input.projectId,'user:local-operator','retry_message_delivery',input.idempotencyKey,hash,
          recoveryAttemptId?{...result,recoveryAttemptId}:result,now);
        return {...result,replayed:false};
      }
      if (held) {
        if (!canRetryHeldHumanRollover(held) || input.expectedRolloverAttemptId !== held.continuation_activation_id) return {
          accepted:false,replayed:false,state:"not_retryable",rejectionReason:"not_terminal",
        };
        const prior = this.sqlite.prepare(`SELECT kind,priority,dispatch_policy,prompt_class,payload_json
          FROM agent_activations WHERE id=? AND agent_id=? AND project_id=? AND scope_key=?`)
          .get(held.continuation_activation_id,original.agent_id,original.project_id,original.scope_key) as {
            kind:string;priority:number;dispatch_policy:ActivationDispatchPolicy;prompt_class:ActivationPromptClass;payload_json:string
          } | undefined;
        if (!prior || prior.kind !== 'context_rollover_continuation') throw Error('Held rollover continuation is unavailable');
        const activationId=this.createActivation({
          projectId:original.project_id,agentId:original.agent_id,scopeKey:original.scope_key,
          kind:prior.kind,priority:prior.priority,dispatchPolicy:prior.dispatch_policy,promptClass:prior.prompt_class,
          dedupeKey:`rollover-human-retry:${held.id}:${input.idempotencyKey}`,
          payload:{...JSON.parse(prior.payload_json),humanRetry:{instruction:
            'This continuation was requested by the human after an unstarted replacement. Inspect the original task and any uncertain external effects before acting. Do not repeat completed or uncertain actions.'}},
          sourceKind:'context_rollover',sourceId:held.id,now,
        });
        // Preserve the exact original communication/request lineage for delivery
        // projection and authority; only the new continuation ID is allocated.
        this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources(activation_id,source_kind,source_id)
          SELECT ?,source_kind,source_id FROM activation_sources WHERE activation_id=?`)
          .run(activationId,held.continuation_activation_id);
        const rebound=this.sqlite.prepare(`UPDATE context_rollovers SET state='continuation_ready',
          continuation_activation_id=?,last_error=NULL,terminal_at=NULL,updated_at=?
          WHERE id=? AND state='failed' AND continuation_activation_id=? AND replacement_run_id IS NULL`)
          .run(activationId,now,held.id,held.continuation_activation_id);
        if(rebound.changes!==1)throw Error('Held rollover changed before retry');
        const result: Omit<RetryMessageDeliveryResponse,"replayed">={
          accepted:true,state:'queued',activationId,targetAgentId:original.agent_id,retryMayDuplicate:true,
        };
        this.recordIdempotency(input.projectId,'user:local-operator','retry_message_delivery',input.idempotencyKey,hash,result,now);
        return {...result,replayed:false};
      }
      if (input.expectedRolloverAttemptId) return {
        accepted:false,replayed:false,state:"not_retryable",rejectionReason:"stale_attempt",
      };
      const payload = JSON.parse(original.payload_json) as Record<string, unknown>;
      const lineage = this.sqlite.prepare(`
        SELECT root_activation_id, attempt_number
        FROM activation_delivery_retry_lineage
        WHERE successor_activation_id = ?
      `).get(original.id) as { root_activation_id: string; attempt_number: number } | undefined;
      const successor = this.sqlite.prepare(`
        SELECT successor_activation_id
        FROM activation_delivery_retry_lineage
        WHERE predecessor_activation_id = ?
      `).get(original.id) as { successor_activation_id: string } | undefined;
      if (successor) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "stale_attempt",
      };

      let retryMayDuplicate = false;
      let providerAcknowledged = false;
      let retryable = original.state === "failed";
      if (original.state === "outcome_unknown") {
        retryMayDuplicate = true;
        const recovery = this.sqlite.prepare(`
          SELECT recovery.state, recovery_activation.state AS activation_state,
            injection.state AS injection_state
          FROM scheduler_prompt_injections injection
          JOIN json_each(injection.activation_ids_json) member ON member.value = ?
          LEFT JOIN scheduler_steering_recoveries recovery ON recovery.injection_id = injection.id
          LEFT JOIN scheduler_steering_recovery_activations mapping
            ON mapping.injection_id = injection.id AND mapping.source_activation_id = ?
          LEFT JOIN agent_activations recovery_activation ON recovery_activation.id = mapping.recovery_activation_id
          ORDER BY injection.created_at DESC, injection.sequence DESC LIMIT 1
        `).get(original.id, original.id) as {
          state: "grace_period" | "wait_for_run" | "recovery_queued" | null;
          activation_state: string | null;
          injection_state: string;
        } | undefined;
        providerAcknowledged = recovery?.injection_state === "acknowledged";
        retryable = !recovery || recovery.state === null ||
          ["failed", "outcome_unknown", "cancelled"].includes(recovery.activation_state ?? "");
      }
      if (!retryable) return {
        accepted: false, replayed: false, state: "not_retryable", rejectionReason: "not_terminal",
      };

      const rootActivationId = lineage?.root_activation_id ?? original.id;
      const attemptNumber = (lineage?.attempt_number ?? 0) + 1;
      const retryPayload = {
        ...payload,
        deliveryRetry: {
          previousActivationId: original.id,
          rootActivationId,
          previousState: original.state,
          requestedBy: "local-operator",
          requestedAt: now,
        },
        ...(retryMayDuplicate ? {
          steeringRecovery: {
            instruction: providerAcknowledged
              ? "This is an operator-requested retry after the provider acknowledged the previous message, but the work outcome could not be confirmed. Audit current state before acting. If the request was already completed, report that result instead of repeating side effects."
              : "This is an operator-requested retry after the previous delivery acknowledgement was not confirmed. Audit current state before acting. If the request was already completed, report that result instead of repeating side effects.",
          },
        } : {}),
      };
      const primarySource = communicationSources[0] ?? sources[0];
      if (!primarySource) throw new Error("delivery retry has no durable source");
      const activationId = this.createActivation({
        projectId: original.project_id,
        agentId: original.agent_id,
        scopeKey: original.scope_key,
        kind: original.kind,
        priority: Math.max(original.priority, PRIORITY.human),
        dispatchPolicy: original.dispatch_policy,
        promptClass: original.prompt_class,
        dedupeKey: `delivery-retry-successor:${original.id}`,
        payload: retryPayload,
        sourceKind: primarySource.source_kind,
        sourceId: primarySource.source_id,
        now,
        externalIntake: true,
      });
      this.sqlite.prepare(`
        INSERT INTO activation_delivery_retry_lineage (
          predecessor_activation_id, successor_activation_id,
          root_activation_id, attempt_number, created_at
        ) VALUES (?, ?, ?, ?, ?)
      `).run(original.id, activationId, rootActivationId, attemptNumber, now);
      for (const source of sources) this.sqlite.prepare(`
        INSERT OR IGNORE INTO activation_sources (activation_id, source_kind, source_id)
        VALUES (?, ?, ?)
      `).run(activationId, source.source_kind, source.source_id);
      const result: Omit<RetryMessageDeliveryResponse, "replayed"> = {
        accepted: true,
        state: "queued",
        activationId,
        targetAgentId: original.agent_id,
        ...(retryMayDuplicate ? { retryMayDuplicate: true } : {}),
      };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "retry_message_delivery",
        input.idempotencyKey, hash, result, now,
      );
      return { ...result, replayed: false };
    })();
  }

  replayRetryMessageDelivery(input: {
    projectId: string;
    activationId: string;
    idempotencyKey: string;
    expectedRolloverAttemptId?: string;
  }): RetryMessageDeliveryResponse | undefined {
    if (!input.idempotencyKey.trim()) throw new Error("delivery retry idempotency key is required");
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<RetryDeliveryReceipt>(
        input.projectId,
        "user:local-operator",
        "retry_message_delivery",
        input.idempotencyKey,
        payloadHash({ projectId: input.projectId, activationId: input.activationId,
          ...(input.expectedRolloverAttemptId ? {expectedRolloverAttemptId:input.expectedRolloverAttemptId} : {}) }),
      );
      return replay ? this.replayedDeliveryRetry(input.projectId,input.activationId,replay) : undefined;
    })();
  }

  private replayedDeliveryRetry(projectId:string,activationId:string,receipt:RetryDeliveryReceipt):RetryMessageDeliveryResponse {
    const {recoveryAttemptId,...result}=receipt;
    // A legacy receipt for a recovery cannot prove which reservation it
    // belonged to. Leave an explicit Retry with a fresh key available.
    const active=recoveryAttemptId
      ?this.sqlite.prepare(`SELECT 1 FROM provider_context_recovery_requests r JOIN agent_activations a
          ON a.id=? AND a.project_id=r.project_id AND a.agent_id=r.agent_id AND a.scope_key=r.scope_key
        WHERE r.project_id=? AND json_extract(r.progress_json,'$.deliveryRetryActivationId')=a.id
          AND json_extract(r.progress_json,'$.deliveryRetryAttemptId')=?
          AND (r.state='unsupported_fenced' AND json_extract(r.progress_json,'$.phase')='reserved'
                AND coalesce(json_extract(r.progress_json,'$.maintenanceAttempts'),0)<3 AND a.state IN ('pending','retry_pending')
            OR r.state='dismissed' AND json_extract(r.progress_json,'$.phase')='canonical_reconstructed'
                AND a.state IN ('pending','retry_pending','attached'))`).get(activationId,projectId,recoveryAttemptId)
      :result.activationId!==activationId||!this.sqlite.prepare(`SELECT 1 FROM provider_context_recovery_requests
         WHERE project_id=? AND json_extract(progress_json,'$.deliveryRetryActivationId')=? LIMIT 1`).get(projectId,activationId);
    return active?{...result,replayed:true}
      :{accepted:false,replayed:true,state:'not_retryable',rejectionReason:'not_terminal'};
  }

  /** Acknowledge a terminal delivery failure without replaying the immutable
   * message. The original terminal outcome/error remain available for audit. */
  cancelTerminalMessageDelivery(input: {
    projectId: string;
    activationId: string;
    idempotencyKey: string;
    now?: string;
  }): { cancelled: boolean; replayed: boolean; state: "cancelled" | "not_cancellable"; targetAgentId?: string } {
    if (!input.idempotencyKey.trim()) throw new Error("delivery cancellation idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    const hash = payloadHash({ projectId: input.projectId, activationId: input.activationId });
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ cancelled: boolean; state: "cancelled" | "not_cancellable"; targetAgentId?: string }>(
        input.projectId, "user:local-operator", "cancel_terminal_message_delivery", input.idempotencyKey, hash,
      );
      if (replay) return { ...replay, replayed: true };
      const activation = this.sqlite.prepare(`
        SELECT agent_id FROM agent_activations WHERE id = ? AND project_id = ?
      `).get(input.activationId, input.projectId) as { agent_id: string } | undefined;
      const changed = this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'cancelled', updated_at = ?
        WHERE id = ? AND project_id = ? AND state IN ('failed', 'outcome_unknown')
          AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections injection,
            json_each(injection.activation_ids_json) member
            WHERE member.value=agent_activations.id AND injection.kind='steer'
              AND injection.state='outcome_unknown' AND agent_activations.prompt_class='human')
      `).run(now, input.activationId, input.projectId).changes;
      const result = changed === 1
        ? { cancelled: true, state: "cancelled" as const, ...(activation ? { targetAgentId: activation.agent_id } : {}) }
        : { cancelled: false, state: "not_cancellable" as const };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "cancel_terminal_message_delivery", input.idempotencyKey, hash, result, now,
      );
      return { ...result, replayed: false };
    })();
  }

  /** Idempotent, preconditioned operator repair for one known poison
   * Activation. It cannot override in-flight or ambiguous provider work. */
  settleUnavailableActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    reason?: string;
    now?: string;
  }): SettleUnavailableActivationResult {
    if (!input.idempotencyKey.trim()) throw new Error("settlement idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    const error = (input.reason?.trim() || "activation recipient is missing").slice(0, 2_000);
    const hash = payloadHash({ activationId: input.activationId, reason: error });
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<Omit<SettleUnavailableActivationResult, "replayed">>(
        input.projectId, "user:local-operator", "settle_unavailable_activation", input.idempotencyKey, hash,
      );
      if (replay) return { ...replay, replayed: true };
      const activation = this.sqlite.prepare(`
        SELECT id, agent_id, state, terminal_outcome FROM agent_activations
        WHERE id = ? AND project_id = ?
      `).get(input.activationId, input.projectId) as {
        id: string; agent_id: string; state: string; terminal_outcome: ActivationTerminalOutcome | null;
      } | undefined;
      if (!activation) throw new Error("activation not found in project");
      if (this.agentSurvives(activation.agent_id)) throw new Error("activation recipient is still available");
      const changed = this.sqlite.prepare(`
        UPDATE agent_activations
        SET state = 'failed', terminal_outcome = 'recipient_unavailable',
          terminal_at = COALESCE(terminal_at, ?), last_delivery_error = ?, updated_at = ?
        WHERE id = ? AND state IN ('pending', 'retry_pending')
      `).run(now, error, now, activation.id).changes;
      if (changed === 1) this.settleRequestsForFailedActivations([activation.id], now);
      const result: Omit<SettleUnavailableActivationResult, "replayed"> = changed === 1 || activation.terminal_outcome === "recipient_unavailable"
        ? { settled: changed === 1, status: "recipient_unavailable" }
        : { settled: false, status: "not_pending" };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "settle_unavailable_activation",
        input.idempotencyKey, hash, result, now,
      );
      return { ...result, replayed: false };
    })();
  }

  /** Startup integrity repair for detached work that can never be delivered.
   * Orphaned Runs must be recovered first so their pre-submission Activations
   * return to retry_pending before this scan. */
  reconcileUnavailableActivationRecipients(now = new Date().toISOString()): { settled: number } {
    return this.sqlite.transaction(() => {
      const error = "activation recipient is missing during startup reconciliation";
      const candidates = (this.sqlite.prepare(`
        SELECT id FROM agent_activations
        WHERE state IN ('pending', 'retry_pending') AND NOT EXISTS (
          SELECT 1 FROM agents
          WHERE agents.id = agent_activations.agent_id
            AND agents.project_id = agent_activations.project_id
            AND agents.deleted_at IS NULL
        )
      `).all() as Array<{ id: string }>).map((row) => row.id);
      const changed = this.sqlite.prepare(`
        UPDATE agent_activations
        SET state = 'failed', terminal_outcome = 'recipient_unavailable',
          terminal_at = COALESCE(terminal_at, ?), last_delivery_error = ?, updated_at = ?
        WHERE state IN ('pending', 'retry_pending') AND NOT EXISTS (
          SELECT 1 FROM agents
          WHERE agents.id = agent_activations.agent_id
            AND agents.project_id = agent_activations.project_id
            AND agents.deleted_at IS NULL
        )
      `).run(now, error, now).changes;
      this.settleRequestsForFailedActivations(candidates, now);
      return { settled: changed };
    })();
  }

  replayCancelPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    now?: string;
  }): { cancelled: boolean; replayed: true; status: "cancelled" | "delivery_started" } | undefined {
    if (!input.idempotencyKey.trim()) throw new Error("cancellation idempotency key is required");
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ cancelled: boolean; status: "cancelled" | "delivery_started" }>(
        input.projectId,
        "user:local-operator",
        "cancel_activation",
        input.idempotencyKey,
        payloadHash({ activationId: input.activationId }),
      );
      if (!replay) return undefined;
      if (replay.cancelled) this.ensureQueuedMessageCancellationOutbox(
        input.projectId,
        input.activationId,
        input.now ?? new Date().toISOString(),
      );
      return { ...replay, replayed: true as const };
    })();
  }

  cancelPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    now?: string;
  }): { cancelled: boolean; replayed: boolean; status: "cancelled" | "delivery_started" } {
    if (!input.idempotencyKey.trim()) throw new Error("cancellation idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    const hash = payloadHash({ activationId: input.activationId });
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ cancelled: boolean; status: "cancelled" | "delivery_started" }>(
        input.projectId, "user:local-operator", "cancel_activation", input.idempotencyKey, hash,
      );
      if (replay) {
        if (replay.cancelled) this.ensureQueuedMessageCancellationOutbox(
          input.projectId,
          input.activationId,
          now,
        );
        return { ...replay, replayed: true };
      }
      const changed = this.sqlite.prepare(`
        UPDATE agent_activations SET state = 'cancelled', updated_at = ?
        WHERE id = ? AND project_id = ? AND state IN ('pending', 'retry_pending')
      `).run(now, input.activationId, input.projectId).changes;
      const alreadyCancelled = changed === 0 && Boolean(this.sqlite.prepare(`
        SELECT 1 FROM agent_activations activation
        JOIN coordination_idempotency command ON command.project_id = activation.project_id AND command.payload_hash = ?
        WHERE activation.id = ? AND activation.project_id = ? AND activation.state = 'cancelled'
          AND command.actor_scope = 'user:local-operator' AND command.operation = 'cancel_activation'
          AND CASE WHEN json_valid(command.result_json) THEN json_type(command.result_json, '$.cancelled') = 'true'
            AND json_extract(command.result_json, '$.status') = 'cancelled' ELSE 0 END
      `).get(hash, input.activationId, input.projectId));
      const result = changed === 1 || alreadyCancelled
        ? { cancelled: true, status: "cancelled" as const }
        : { cancelled: false, status: "delivery_started" as const };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "cancel_activation", input.idempotencyKey, hash, result, now,
      );
      if (result.cancelled) this.ensureQueuedMessageCancellationOutbox(
        input.projectId,
        input.activationId,
        now,
      );
      return { ...result, replayed: false };
    })();
  }

  editPendingActivationText(input: {
    activationId: string;
    projectId: string;
    /** Stable operator-authored replacement used for idempotency. Prepared
     * document metadata may contain a first-attempt timestamp. */
    requestText: string;
    text: string;
    document?: Record<string, unknown>;
    artifactId?: string;
    resultRef?: string;
    revisionOwnerId: string;
    artifact?: RuntimeArtifactInputV3;
    revisionOutboxPayload: unknown;
    idempotencyKey: string;
    now?: string;
  }): { edited: boolean; replayed: boolean; status: "edited" | "delivery_started" } {
    if (!input.idempotencyKey.trim()) throw new Error("edit idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    const resolvedArtifact = input.artifact
      ? this.runtimeArtifactAuthority.resolveRuntimeArtifacts(
        input.projectId,
        [input.artifact],
        "queued edit",
      )[0]
      : undefined;
    const hash = payloadHash({
      activationId: input.activationId,
      requestText: input.requestText,
    });
    return this.sqlite.transaction(() => {
      if (resolvedArtifact) {
        this.runtimeArtifactAuthority.requireRuntimeArtifacts(
          input.projectId,
          [resolvedArtifact],
          "queued edit",
        );
      }
      const replay = this.idempotentReplay<{ edited: boolean; status: "edited" | "delivery_started" }>(
        input.projectId, "user:local-operator", "edit_activation", input.idempotencyKey, hash,
      );
      if (replay) return { ...replay, replayed: true };
      const sources = this.sqlite.prepare(`
        SELECT json_extract(runtime.payload_json, '$.communication.eventId') AS event_id
        FROM agent_activations activation
        JOIN activation_sources source
          ON source.activation_id = activation.id
          AND source.source_kind = 'communication'
        JOIN runtime_communications runtime ON runtime.id = source.source_id
          AND runtime.project_id = activation.project_id
        WHERE activation.id = ? AND activation.project_id = ?
        ORDER BY source.source_id
      `).all(input.activationId, input.projectId) as Array<{ event_id: string | null }>;
      let edited = false;
      const eventId = sources.length === 1 ? sources[0]!.event_id : undefined;
      if (typeof eventId === "string" && eventId) {
        const siblings = this.sqlite.prepare(`
          SELECT activation.id, activation.state, activation.payload_json
          FROM activation_sources source
          JOIN agent_activations activation ON activation.id = source.activation_id
          JOIN runtime_communications runtime ON runtime.id = source.source_id
            AND runtime.project_id = activation.project_id
          WHERE source.source_kind = 'communication'
            AND json_extract(runtime.payload_json, '$.communication.eventId') = ?
            AND activation.project_id = ?
          ORDER BY activation.id
        `).all(eventId, input.projectId) as Array<{
          id: string;
          state: string;
          payload_json: string;
        }>;
        const targetIncluded = siblings.some((sibling) => sibling.id === input.activationId);
        const allPending = siblings.length > 0 && siblings.every((sibling) =>
          sibling.state === "pending" || sibling.state === "retry_pending");
        const updates = targetIncluded && allPending
          ? siblings.map((sibling) => {
            const payload = JSON.parse(sibling.payload_json) as Record<string, unknown>;
            const dispatch = payload.dispatch && typeof payload.dispatch === "object"
              ? payload.dispatch as Record<string, unknown>
              : {};
            const communication = payload.communication && typeof payload.communication === "object"
              ? payload.communication as Record<string, unknown>
              : undefined;
            // Direct intake uses dispatch:<event ID>:<Agent ID> as its
            // source ID. Only the nested canonical ID groups message siblings.
            if (communication?.eventId !== eventId) return undefined;
            const { document: _oldDocument, ...communicationWithoutDocument } = communication;
            const {
              artifactId: _oldArtifactId,
              resultRef: _oldResultRef,
              ...dispatchWithoutArtifact
            } = dispatch;
            return {
              id: sibling.id,
              payload: stableJson({
                ...payload,
                communication: {
                  ...communicationWithoutDocument,
                  text: input.text,
                  ...(input.document ? { document: input.document } : {}),
                },
                dispatch: {
                  ...dispatchWithoutArtifact,
                  text: input.text,
                  ...(input.artifactId ? { artifactId: input.artifactId } : {}),
                  ...(input.resultRef ? { resultRef: input.resultRef } : {}),
                },
              }),
            };
          })
          : [];
        if (updates.length === siblings.length && updates.every((update) => update !== undefined)) {
          const updateActivation = this.sqlite.prepare(`
            UPDATE agent_activations SET payload_json = ?, updated_at = ?
            WHERE id = ? AND project_id = ? AND state IN ('pending', 'retry_pending')
          `);
          const clearRevision = this.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='queued_message_revision'");
          const recordRevision = this.sqlite.prepare("INSERT INTO activation_sources(activation_id,source_kind,source_id) VALUES(?,'queued_message_revision',?)");
          for (const update of updates) {
            if (updateActivation.run(
              update!.payload,
              now,
              update!.id,
              input.projectId,
            ).changes !== 1) {
              throw new Error("queued-message sibling changed during edit");
            }
            clearRevision.run(update!.id);
            recordRevision.run(update!.id, input.revisionOwnerId);
          }
          edited = true;
          if (resolvedArtifact) {
            this.sqlite.prepare(`
              INSERT INTO runtime_artifacts (
                id, owner_kind, owner_id, project_id, role, title, media_type,
                blob_path, blob_hash, byte_length, origin_agent_id, execution_id, created_at
              ) VALUES (?, 'communication', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              resolvedArtifact.id, input.revisionOwnerId, input.projectId,
              resolvedArtifact.role, resolvedArtifact.title, resolvedArtifact.mediaType,
              resolvedArtifact.blobPath, resolvedArtifact.blobHash.toLowerCase(), resolvedArtifact.byteLength,
              resolvedArtifact.originAgentId ?? null, resolvedArtifact.executionId ?? null, now,
            );
          }
          this.sqlite.prepare(`
            INSERT INTO activation_outbox (activation_id, event_kind, payload_json, created_at)
            VALUES (?, 'communication_revision', ?, ?)
          `).run(input.activationId, stableJson(input.revisionOutboxPayload), now);
        }
      }
      const result = edited
        ? { edited: true, status: "edited" as const }
        : { edited: false, status: "delivery_started" as const };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "edit_activation", input.idempotencyKey, hash, result, now,
      );
      return { ...result, replayed: false };
    }).immediate();
  }

  replayEditPendingActivationText(input: {
    activationId: string;
    projectId: string;
    requestText: string;
    idempotencyKey: string;
  }): { edited: boolean; replayed: true; status: "edited" | "delivery_started" } | undefined {
    if (!input.idempotencyKey.trim()) throw new Error("edit idempotency key is required");
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ edited: boolean; status: "edited" | "delivery_started" }>(
        input.projectId,
        "user:local-operator",
        "edit_activation",
        input.idempotencyKey,
        payloadHash({ activationId: input.activationId, requestText: input.requestText }),
      );
      return replay ? { ...replay, replayed: true as const } : undefined;
    })();
  }

  steerPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    now?: string;
  }): { steered: boolean; replayed: boolean; status: "steered" | "delivery_started" } {
    if (!input.idempotencyKey.trim()) throw new Error("steering idempotency key is required");
    const now = input.now ?? new Date().toISOString();
    const hash = payloadHash({ activationId: input.activationId });
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ steered: boolean; status: "steered" | "delivery_started" }>(
        input.projectId, "user:local-operator", "steer_activation", input.idempotencyKey, hash,
      );
      if (replay) return { ...replay, replayed: true };
      const changed = this.sqlite.prepare(`
        UPDATE agent_activations
        SET dispatch_policy = 'steer_or_run', priority = MAX(priority, 120),
          available_at = CASE WHEN steering_wait_reason IS NOT NULL THEN MIN(available_at, ?) ELSE available_at END,
          steering_deferrals = 0, steering_wait_reason = NULL, updated_at = ?
        WHERE id = ? AND project_id = ? AND state IN ('pending', 'retry_pending')
      `).run(now, now, input.activationId, input.projectId).changes;
      const result = changed === 1
        ? { steered: true, status: "steered" as const }
        : { steered: false, status: "delivery_started" as const };
      this.recordIdempotency(
        input.projectId, "user:local-operator", "steer_activation", input.idempotencyKey, hash, result, now,
      );
      return { ...result, replayed: false };
    })();
  }

  replaySteerPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
  }): { steered: boolean; replayed: true; status: "steered" | "delivery_started" } | undefined {
    if (!input.idempotencyKey.trim()) throw new Error("steering idempotency key is required");
    return this.sqlite.transaction(() => {
      const replay = this.idempotentReplay<{ steered: boolean; status: "steered" | "delivery_started" }>(
        input.projectId,
        "user:local-operator",
        "steer_activation",
        input.idempotencyKey,
        payloadHash({ activationId: input.activationId }),
      );
      return replay ? { ...replay, replayed: true as const } : undefined;
    })();
  }

  private agentSurvives(agentId: string): boolean {
    return Boolean(this.sqlite.prepare(
      `SELECT 1 FROM agents WHERE id = ? AND deleted_at IS NULL`,
    ).get(agentId));
  }

  private ensureQueuedMessageCancellationOutbox(
    projectId: string,
    activationId: string,
    now: string,
  ): void {
    const change = this.queuedMessageCancellationChange(activationId);
    if (!change || change.projectId !== projectId) return;
    // Cancelling queued work also ends its retry obligation when every
    // failed attempt is proven unsubmitted and drained.
    this.sqlite.prepare(`UPDATE required_reply_obligations AS obligation
      SET state='cancelled', updated_at=?, terminal_at=?
      WHERE source_activation_id=? AND project_id=? AND agent_id=? AND scope_key=?
        AND state='retried' AND recovery_activation_id IS NULL
        AND EXISTS(SELECT 1 FROM agent_activations source WHERE source.id=obligation.source_activation_id
          AND source.kind='human_message' AND source.scope_key=obligation.scope_key)
        AND EXISTS(SELECT 1 FROM scheduler_run_activations attached
          WHERE attached.activation_id=obligation.source_activation_id AND attached.run_id=obligation.run_id)
        AND NOT EXISTS(SELECT 1 FROM scheduler_run_activations attached
          LEFT JOIN scheduler_runs run ON run.id=attached.run_id
          WHERE attached.activation_id=obligation.source_activation_id AND (
            run.id IS NULL OR run.agent_id<>obligation.agent_id OR run.project_id<>obligation.project_id
            OR run.scope_key<>obligation.scope_key OR run.status<>'failed' OR run.terminal_at IS NULL
            OR attached.consumed_at IS NOT NULL OR run.provider_session_id IS NOT NULL
            OR run.prompt_injection_state<>'not_injected' OR ${runExitUnprovenSql('run.id','run.prompt_injection_state')}
            OR EXISTS(SELECT 1 FROM provider_operation_outbox operation WHERE operation.run_id=run.id AND operation.state<>'completed')))
        AND NOT EXISTS(SELECT 1 FROM scheduler_prompt_injections injection
          WHERE (injection.run_id IN (SELECT run_id FROM scheduler_run_activations WHERE activation_id=obligation.source_activation_id)
              OR EXISTS(SELECT 1 FROM json_each(injection.activation_ids_json) member WHERE member.value=obligation.source_activation_id))
            AND (injection.state<>'cancelled' OR injection.submitted_at IS NOT NULL
              OR injection.acknowledged_at IS NOT NULL OR injection.provider_turn_id IS NOT NULL))`)
      .run(now, now, activationId, projectId, change.agentId, `conversation:${change.conversationId}`);
    const canonicalPayload = stableJson({
      activationId: change.activationId,
      projectId: change.projectId,
      agentId: change.agentId,
      conversationId: change.conversationId,
      action: change.action,
    });
    this.sqlite.prepare(`
      UPDATE activation_outbox
      SET payload_json = ?
      WHERE activation_id = ? AND event_kind = 'queued_message_change'
        AND processed_at IS NULL AND claimed_by IS NULL
    `).run(canonicalPayload, activationId);
    this.sqlite.prepare(`
      UPDATE activation_outbox
      SET dead_lettered_at = NULL, last_error = NULL, attempts = 0
      WHERE activation_id = ? AND event_kind = 'queued_message_change'
        AND processed_at IS NULL AND dead_lettered_at IS NOT NULL
        AND claimed_by IS NULL
    `).run(activationId);
    this.sqlite.prepare(`
      INSERT INTO activation_outbox (
        activation_id, event_kind, payload_json, created_at
      )
      SELECT ?, 'queued_message_change', ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM activation_outbox
        WHERE activation_id = ? AND event_kind = 'queued_message_change'
      )
    `).run(
      activationId,
      canonicalPayload,
      now,
      activationId,
    );
  }

  /** The saved Communication and its source binding identify the queued Chat, including historical dispatches. */
  queuedOperatorMessage(activationId: string, projectId: string) {
    const sources = this.sqlite.prepare(`
      SELECT activation.agent_id, activation.scope_key, activation.state, activation.payload_json AS activation_payload,
        runtime.sender_json, runtime.audience_json, runtime.intent, runtime.payload_json
      FROM agent_activations activation
      JOIN activation_sources source ON source.activation_id = activation.id AND source.source_kind = 'communication'
      JOIN runtime_communications runtime ON runtime.id = source.source_id AND runtime.project_id = activation.project_id
      WHERE activation.id = ? AND activation.project_id = ?
        AND activation.kind = 'human_message' AND activation.dispatch_policy = 'next_run'
    `).all(activationId, projectId) as Array<{
      agent_id: string; scope_key: string; state: string; activation_payload: string;
      sender_json: string; audience_json: string; intent: string; payload_json: string;
    }>;
    if (sources.length !== 1) return undefined;
    const source = sources[0]!;
    type SavedMessage = {
      communication?: CommunicationEvent;
      dispatch?: { conversationId?: string; sourceConversationId?: string; text?: string; attachments?: unknown[] };
    };
    try {
      const sender = JSON.parse(source.sender_json) as CommunicationEvent["sender"];
      if (sender.kind !== "user" || sender.userId !== "local-operator") return undefined;
      const payload = JSON.parse(source.payload_json) as SavedMessage;
      const communication = payload.communication;
      if (!communication?.eventId || !this.runtimeScopeAuthority.runtimeCommunicationAuthorityAgrees({
        projectId, sender, intent: source.intent, audience: JSON.parse(source.audience_json),
        payload, activations: [{ agentId: source.agent_id, kind: "human_message", scopeKey: source.scope_key }],
      }, false)) return undefined;
      const { dispatch } = payload;
      const conversationId = communication.conversationId ?? dispatch?.sourceConversationId ?? dispatch?.conversationId ??
        (source.scope_key.startsWith("conversation:") ? source.scope_key.slice("conversation:".length) : undefined);
      if (!conversationId) return undefined;
      const current = JSON.parse(source.activation_payload) as SavedMessage;
      if (current.communication?.eventId !== communication.eventId) return undefined;
      return {
        activationId, projectId, agentId: source.agent_id, conversationId, communicationEventId: communication.eventId,
        text: current.dispatch?.text ?? communication.text,
        attachmentCount: current.dispatch?.attachments?.length ??
          communication.attachments?.filter(attachment => attachment.agentId === source.agent_id).length ?? 0,
        state: source.state,
      };
    } catch {
      return undefined;
    }
  }

  queuedMessageCancellationChange(activationId: string) {
    const row = this.sqlite.prepare("SELECT project_id FROM agent_activations WHERE id = ?")
      .get(activationId) as { project_id: string } | undefined;
    const queued = row && this.queuedOperatorMessage(activationId, row.project_id);
    if (queued?.state !== "cancelled") return undefined;
    return {
      activationId, projectId: queued.projectId, agentId: queued.agentId,
      conversationId: queued.conversationId, action: "cancelled" as const,
    };
  }

  private idempotentReplay<T>(
    projectId: string,
    actorScope: string,
    operation: string,
    key: string,
    hash: string,
  ): T | undefined {
    return this.support.idempotentReplay<T>(projectId, actorScope, operation, key, hash);
  }

  private recordIdempotency(
    projectId: string,
    actorScope: string,
    operation: string,
    key: string,
    hash: string,
    result: unknown,
    now: string,
  ): void {
    this.support.recordIdempotency(projectId, actorScope, operation, key, hash, result, now);
  }
}
