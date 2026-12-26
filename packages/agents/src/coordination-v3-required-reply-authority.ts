import type Database from "better-sqlite3";
import { MAX_PROVIDER_RECOVERY_ATTEMPTS, normalizeProviderFailureCategory, providerRecoveryDelay, publicProviderFailureSummary } from "@ponderosa/core";
import type {
  CommunicationAudience,
  CommunicationIntent,
  CoordinationReplyAuthority,
  DecisionDto,
} from "@ponderosa/core";
import { PRIORITY } from "./coordination-v3-activation.js";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { delegationReplyOrigins, hasOutstandingDelegation, taskOriginRunIds } from "./coordination-v3-task-lineage.js";
import type { CreateActivationV3Input } from "./coordination-v3-runtime-communication-authority.js";
import { requireProviderStartsDrained } from "./provider-start-journal.js";
import { CoordinationV3SourceEffectsAuthority } from "./coordination-v3-source-effects-authority.js";
import { providerRecoveryAttempts } from "./coordination-v3-provider-recovery.js";

/** Exact human steer whose provider submission could have taken effect. */
export function hasUnresolvedHumanSteering(sqlite: Database.Database, runId: string): boolean {
  return Boolean(sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections injection,
    json_each(injection.activation_ids_json) member
    JOIN agent_activations activation ON activation.id=member.value
    WHERE injection.run_id=? AND injection.kind='steer' AND injection.state IN ('pending','submitted','outcome_unknown')
      AND activation.prompt_class='human' LIMIT 1`).get(runId));
}

/** Restore only initial responses when this exact Run's human steer became unknown. */
export function preserveInitialRepliesForUnknownSteering(sqlite: Database.Database, runId: string, now: string): void {
  const unknown=sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections injection,
    json_each(injection.activation_ids_json) member
    JOIN agent_activations activation ON activation.id=member.value
    WHERE injection.run_id=? AND injection.kind='steer' AND injection.state='outcome_unknown'
      AND activation.prompt_class='human' LIMIT 1`).get(runId);
  if (!unknown) return;
  sqlite.prepare(`UPDATE required_reply_obligations SET delivery_phase='final',state='pending',
    interim_communication_id=COALESCE(interim_communication_id,satisfied_communication_id),
    satisfied_communication_id=NULL,terminal_at=NULL,updated_at=?
    WHERE run_id=? AND delivery_phase='initial' AND state='satisfied'`).run(now,runId);
}

const MAX_REQUIRED_REPLY_ATTEMPTS = MAX_PROVIDER_RECOVERY_ATTEMPTS - 1;
const REQUIRED_REPLY_EXHAUSTED_ERROR =
  `Required Chat reply was not published after ${MAX_REQUIRED_REPLY_ATTEMPTS + 1} provider Runs. Automatic recovery stopped; use Try Delivery Again to start an explicit bounded retry.`;

type ActivationInput = { id: string; kind: string; payload: unknown };
type RequiredReplyTerminalState = "cancelled" | "retried" | "superseded";

export interface RequiredReplyObligation {
  runId: string;
  sourceActivationId: string;
  projectId: string;
  agentId: string;
  scopeKey: string;
  replyAuthority: CoordinationReplyAuthority;
  attemptCount: number;
  deliveryPhase: "initial" | "final";
  interimCommunicationId?: string;
  blockingDecisionId?: string;
  state:
    | "pending"
    | "satisfied"
    | "recovery_pending"
    | "failed"
    | RequiredReplyTerminalState;
  satisfiedCommunicationId?: string;
  recoveryActivationId?: string;
  /** Canonical Decision accounting could not be repaired; automatic recovery is held. */
  decisionWaitRepairPending?: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function normalizeCoordinationReplyAuthority(value: unknown): CoordinationReplyAuthority | undefined {
  const candidate = record(value);
  if (!candidate || !(candidate.intent === "broadcast" || candidate.intent === "direct_to_user" || candidate.intent === "collaboration")) {
    return undefined;
  }
  const rawRecipients = candidate.recipientAgentIds;
  const recipients = Array.isArray(rawRecipients)
    ? rawRecipients.filter((agentId): agentId is string => typeof agentId === "string" && Boolean(agentId.trim()))
    : [];
  if ((rawRecipients !== undefined && (!Array.isArray(rawRecipients) || recipients.length !== rawRecipients.length)) ||
      (candidate.intent === "collaboration" ? recipients.length === 0 : recipients.length > 0)) return undefined;
  return {
    intent: candidate.intent,
    ...(recipients.length ? { recipientAgentIds: [...new Set(recipients)].sort() } : {}),
  };
}

const EXPLICIT_PROTOCOL_REPLY_KINDS = new Set([
  "human_message",
  "required_reply_recovery",
  "coordination_outcome",
  "coordination_join_satisfied",
  "coordination_join_impossible",
  "context_rollover_handoff",
]);

function replyAuthorityForActivation(activation: ActivationInput): CoordinationReplyAuthority | undefined {
  const payload = record(activation.payload);
  if (!payload) return undefined;
  if (EXPLICIT_PROTOCOL_REPLY_KINDS.has(activation.kind)) {
    const inherited = normalizeCoordinationReplyAuthority(payload.replyAuthority);
    if (inherited) return inherited;
  }
  if (activation.kind !== "human_message") return undefined;
  const communication = record(payload.communication);
  const sender = record(communication?.sender);
  if (!communication || sender?.kind !== "user") return undefined;
  if (communication.intent === "broadcast") return { intent: "broadcast" };
  if (communication.intent === "user_dm") return { intent: "direct_to_user" };
  return undefined;
}

export function requiredReplyAuthoritiesForActivations(
  activations: readonly ActivationInput[],
): Array<{ activationId: string; replyAuthority: CoordinationReplyAuthority; attemptCount: number }> {
  return activations.flatMap((activation) => {
    const replyAuthority = replyAuthorityForActivation(activation);
    if (!replyAuthority) return [];
    const recovery = record(record(activation.payload)?.requiredReplyRecovery);
    const attemptCount = typeof recovery?.attempt === "number" && Number.isSafeInteger(recovery.attempt)
      ? Math.max(0, recovery.attempt)
      : 0;
    return [{ activationId: activation.id, replyAuthority, attemptCount }];
  });
}

export function communicationSatisfiesReplyAuthority(
  authority: CoordinationReplyAuthority,
  intent: CommunicationIntent | string,
  audience: CommunicationAudience,
): boolean {
  if (authority.intent === "broadcast") return intent === "broadcast" && audience.kind === "organization";
  if (authority.intent === "direct_to_user") {
    return (intent === "user_dm" && audience.kind === "user_agent") ||
      (intent === "direct_to_user" && audience.kind === "user");
  }
  if (intent !== "collaboration" || audience.kind !== "agents") return false;
  const expected = [...new Set(authority.recipientAgentIds ?? [])].sort();
  const actual = [...new Set(audience.agentIds)].sort();
  return stableJson(expected) === stableJson(actual);
}

export function unfinishedHumanSourceActivationIds(sqlite: Database.Database, runId: string): string[] {
    return (sqlite.prepare(`WITH RECURSIVE roots AS (
      SELECT * FROM required_reply_obligations WHERE run_id=? AND state IN ('pending','recovery_pending')
    ), task_runs(id) AS (
      SELECT run_id FROM roots UNION
      SELECT prior.run_id FROM roots root JOIN required_reply_obligations prior
        ON root.delivery_phase='final' AND prior.source_activation_id=root.source_activation_id
        AND prior.agent_id=root.agent_id AND prior.project_id=root.project_id AND prior.scope_key=root.scope_key
    ), sources(id) AS (
      SELECT source_activation_id FROM roots
      UNION
      SELECT member.value FROM task_runs task JOIN scheduler_prompt_injections injection ON injection.run_id=task.id
        AND injection.state='acknowledged' JOIN json_each(injection.activation_ids_json) member
      UNION
      SELECT prior.source_activation_id FROM sources
      JOIN required_reply_obligations prior ON prior.recovery_activation_id=sources.id
      JOIN scheduler_runs current ON current.id=?
      WHERE prior.agent_id=current.agent_id AND prior.project_id=current.project_id
        AND prior.scope_key=current.scope_key
    ) SELECT activation.id FROM sources JOIN agent_activations activation ON activation.id=sources.id
      JOIN scheduler_runs current ON current.id=?
      WHERE activation.kind='human_message' AND activation.agent_id=current.agent_id
        AND activation.project_id=current.project_id AND activation.scope_key=current.scope_key
        AND json_extract(activation.payload_json,'$.communication.sender.kind')='user'
      ORDER BY activation.created_at, activation.rowid`)
      .all(runId, runId, runId) as Array<{ id: string }>).map(row => row.id);
  }


export class CoordinationV3RequiredReplyAuthority {
  constructor(
    private readonly sqlite: Database.Database,
    private readonly createActivation: (input: CreateActivationV3Input) => string,
    private readonly afterRecoveryCreated: (activationId: string, now: string) => void,
    private readonly canonicalTaskDecisions?: (runIds: ReadonlySet<string>) => readonly DecisionDto[],
  ) {}

  /** Undo only an exact copied, unaccepted Decision or delivery-recovery root
   * when its input is requeued. Keep the released Run/input audit and original
   * receipt, route and retry budget. Cancellation never calls this method. */
  restoreUninjectedDecisionRoots(runId: string, now: string): boolean {
    if (!this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run WHERE run.id=? AND run.status<>'cancelled'
      AND run.prompt_injection_state='not_injected' AND run.started_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM provider_inputs WHERE scheduler_run_id=run.id)
      AND NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections WHERE run_id=run.id
        AND state NOT IN ('pending','cancelled'))`).get(runId)) return true;
    let restored = true;
    for (const current of this.forRun(runId)) {
      if (!['pending','satisfied'].includes(current.state) || current.recoveryActivationId ||
          (current.deliveryPhase === 'initial' && current.blockingDecisionId)) continue;
      const previousRow = this.sqlite.prepare(`SELECT prior.run_id, previous.status FROM required_reply_obligations prior
        JOIN scheduler_runs previous ON previous.id=prior.run_id
        JOIN scheduler_runs current ON current.id=?
        WHERE prior.source_activation_id=? AND prior.agent_id=? AND prior.project_id=? AND prior.scope_key=?
          AND previous.rowid<current.rowid
          AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer JOIN scheduler_runs newer_run ON newer_run.id=newer.run_id
            WHERE newer.source_activation_id=prior.source_activation_id AND newer.agent_id=prior.agent_id
              AND newer.project_id=prior.project_id AND newer.scope_key=prior.scope_key AND newer_run.rowid>current.rowid)
        ORDER BY previous.rowid DESC LIMIT 1`)
        .get(runId, current.sourceActivationId, current.agentId, current.projectId, current.scopeKey) as { run_id: string; status: string } | undefined;
      const previous = previousRow && this.forRun(previousRow.run_id).find(o => o.sourceActivationId === current.sourceActivationId);
      if (current.deliveryPhase === 'final') {
        if (!previous || previousRow?.status === 'cancelled' || previous.state !== 'superseded' || previous.deliveryPhase !== 'final' ||
            current.state !== 'pending' || !previous.recoveryActivationId || current.attemptCount !== previous.attemptCount + 1 ||
            stableJson(previous.replyAuthority) !== stableJson(current.replyAuthority) ||
            previous.interimCommunicationId !== current.interimCommunicationId || previous.satisfiedCommunicationId !== current.satisfiedCommunicationId ||
            (previous.blockingDecisionId && current.blockingDecisionId && previous.blockingDecisionId !== current.blockingDecisionId) ||
            this.sqlite.prepare('SELECT 1 FROM coordination_requests WHERE origin_run_id=? UNION ALL SELECT 1 FROM coordination_joins WHERE origin_run_id=? LIMIT 1')
              .get(runId, runId)) continue;
        const blocker = current.blockingDecisionId ?? previous.blockingDecisionId;
        const exactRecovery = this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
          JOIN agent_activations recovery ON recovery.id=attached.activation_id
          JOIN activation_sources source ON source.activation_id=recovery.id AND source.source_kind='required_reply' AND source.source_id=?
          WHERE attached.run_id=? AND recovery.id=? AND recovery.kind='required_reply_recovery'
            AND (recovery.state IN ('attached','pending','retry_pending') OR (recovery.state='cancelled' AND ? IS NOT NULL))
            AND recovery.agent_id=? AND recovery.project_id=? AND recovery.scope_key=?
            AND recovery.dedupe_key=? AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceRunId')=?
            AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceActivationId')=?
            AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.attempt')=?`)
          .get(`${previous.runId}:${previous.sourceActivationId}`, runId, previous.recoveryActivationId, blocker ?? null,
            current.agentId, current.projectId, current.scopeKey, `required-reply-recovery:${previous.runId}:${previous.sourceActivationId}`,
            previous.runId, previous.sourceActivationId, current.attemptCount);
        if (!exactRecovery) continue;
        try {
          this.sqlite.transaction(() => {
            this.sqlite.prepare(`UPDATE required_reply_obligations SET state=?, recovery_activation_id=?, blocking_decision_id=?,
              terminal_at=NULL, updated_at=? WHERE run_id=? AND source_activation_id=? AND state='superseded'`)
              .run(blocker ? 'pending' : 'recovery_pending', blocker ? null : previous.recoveryActivationId, blocker ?? null,
                now, previous.runId, previous.sourceActivationId);
            this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources SELECT activation_id,source_kind,? FROM activation_sources
              WHERE activation_id=? AND source_kind='task_decision_repair' AND source_id=?`)
              .run(previous.runId, current.sourceActivationId, runId);
            this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources SELECT activation_id,source_kind,json_set(source_id,'$.runId',?)
              FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_pending_repair' AND json_extract(source_id,'$.runId')=?`)
              .run(previous.runId, current.sourceActivationId, runId);
            this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources SELECT activation_id,source_kind,? FROM activation_sources
              WHERE activation_id=? AND source_kind='task_reply_repair_wait' AND source_id=?`)
              .run(previous.runId, previous.recoveryActivationId, runId);
            this.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_repair' AND source_id=?")
              .run(current.sourceActivationId, runId);
            this.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_pending_repair' AND json_extract(source_id,'$.runId')=?")
              .run(current.sourceActivationId, runId);
            this.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='task_reply_repair_wait' AND source_id=?")
              .run(previous.recoveryActivationId, runId);
            this.sqlite.prepare('DELETE FROM required_reply_obligations WHERE run_id=? AND source_activation_id=?').run(runId, current.sourceActivationId);
          })();
        } catch (error) {
          // Optional ownership compensation must not undo actual lease recovery.
          // Keep the exact current owner and retry its canonical accounting;
          // the savepoint preserves both roots and existing proof on failure.
          // A still-live benign deferral must remain atomic: it subsequently
          // marks the claim cancelled, so it cannot retain that claim as owner.
          const status = this.sqlite.prepare('SELECT status FROM scheduler_runs WHERE id=?').get(runId) as { status: string };
          if (!['failed','outcome_unknown'].includes(status.status)) throw error;
          for (const heldRunId of this.holdTaskOwnerRepair(current)) this.sqlite.prepare(`UPDATE required_reply_obligations
            SET updated_at=MAX(updated_at,?) WHERE run_id=? AND source_activation_id IN
              (SELECT activation_id FROM activation_sources WHERE source_kind='task_decision_repair' AND source_id=?)`)
            .run(now, heldRunId, heldRunId);
          restored = false;
        }
        continue;
      }
      if (!previous || previousRow?.status === 'cancelled' || previous.deliveryPhase !== 'initial' || !previous.blockingDecisionId || previous.recoveryActivationId ||
          previous.state !== (current.state === 'satisfied' ? 'satisfied' : 'superseded') ||
          previous.attemptCount !== current.attemptCount || stableJson(previous.replyAuthority) !== stableJson(current.replyAuthority) ||
          previous.interimCommunicationId !== current.interimCommunicationId ||
          previous.satisfiedCommunicationId !== current.satisfiedCommunicationId) continue;
      const exactRequeuedAnswer = this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
        JOIN agent_activations wake ON wake.id=attached.activation_id
        JOIN activation_sources source ON source.activation_id=wake.id AND source.source_kind='task_decision'
        WHERE attached.run_id=? AND wake.kind='human_message' AND wake.state IN ('attached','pending','retry_pending')
          AND wake.agent_id=? AND wake.project_id=? AND wake.scope_key=? AND source.source_id=?
          AND json_extract(wake.payload_json,'$.decision.id')=source.source_id
        LIMIT 1`).get(runId, current.agentId, current.projectId, current.scopeKey, previous.blockingDecisionId);
      if (!exactRequeuedAnswer) continue;
      if (previous.state === 'superseded') this.sqlite.prepare(`UPDATE required_reply_obligations
        SET state='pending', terminal_at=NULL, updated_at=? WHERE run_id=? AND source_activation_id=? AND state='superseded'`)
        .run(now, previous.runId, previous.sourceActivationId);
      this.sqlite.prepare('DELETE FROM required_reply_obligations WHERE run_id=? AND source_activation_id=?')
        .run(runId, current.sourceActivationId);
    }
    return restored;
  }

  /** Repair at the common terminal-accounting seam, including failures and
   * abandoned leases. A savepoint failure holds recovery durably without
   * rolling back the actual provider outcome or fabricating a Decision. */
  /** A saved informational answer may be delivered once in a fresh Run
   * after the original process has exited. Keep the uncertain injection and
   * original work receipts intact, and hold approvals and ambiguous effects. */
  recoverInterruptedDecisionAnswers(now: string): void {
    if (!this.canonicalTaskDecisions) return;
    const rows = this.sqlite.prepare(`SELECT wake.id,wake.payload_json,run.id runId,run.fencing_token fence,
        run.agent_id agentId,run.project_id projectId,run.scope_key scopeKey,task.source_id decisionId,injection.id injectionId
      FROM agent_activations wake
      JOIN activation_sources task ON task.activation_id=wake.id AND task.source_kind='task_decision'
      JOIN activation_sources message ON message.activation_id=wake.id AND message.source_kind='message'
        AND message.source_id='decision:'||task.source_id||':response'
      JOIN scheduler_run_activations attached ON attached.activation_id=wake.id
      JOIN scheduler_runs run ON run.id=attached.run_id AND run.agent_id=wake.agent_id AND run.project_id=wake.project_id AND run.scope_key=wake.scope_key
      JOIN scheduler_prompt_injections injection ON injection.run_id=run.id AND injection.kind='steer'
        AND injection.state='outcome_unknown' AND injection.submitted_at IS NOT NULL AND injection.acknowledged_at IS NULL
        AND injection.provider_turn_id IS NULL AND injection.activation_ids_json=json_array(wake.id)
      WHERE wake.kind='human_message' AND wake.dedupe_key='message:'||message.source_id
        AND wake.state='outcome_unknown' AND wake.dispatch_policy='steer_or_run'
        AND run.status='outcome_unknown'
        AND NOT EXISTS (SELECT 1 FROM provider_process_authority process WHERE process.agent_id=run.agent_id)
        AND NOT EXISTS (SELECT 1 FROM activation_sources retry WHERE retry.activation_id=wake.id AND retry.source_kind='decision_ack_recovery')
        AND NOT EXISTS (SELECT 1 FROM scheduler_runs newer WHERE newer.agent_id=run.agent_id AND newer.rowid>run.rowid)
        AND EXISTS (SELECT 1 FROM required_reply_obligations root WHERE root.run_id=run.id
          AND root.blocking_decision_id=task.source_id AND (root.state='pending' OR (root.state='satisfied' AND root.delivery_phase='initial')))`)
      .all() as Array<{id:string;payload_json:string;runId:string;fence:number;agentId:string;projectId:string;scopeKey:string;decisionId:string;injectionId:string}>;
    for (const row of rows) {
      try {
        const decision = this.canonicalTaskDecisions(new Set([row.runId])).find(d=>d.id===row.decisionId);
        if (!decision?.response || decision.status!=="resolved" || !decision.blocking || decision.mode!=="text" ||
          decision.approvalScope || decision.continuationRequestIds?.length || decision.coordinationRunId!==row.runId ||
          decision.agentId!==row.agentId || decision.projectId!==row.projectId ||
          row.scopeKey!==`conversation:${decision.conversationId}` ||
          stableJson(record(record(JSON.parse(row.payload_json))?.decision)?.response)!==stableJson(decision.response)) continue;
        requireProviderStartsDrained(this.sqlite,row.agentId);
        const effects = new CoordinationV3SourceEffectsAuthority(this.sqlite).inspect({
          agentId:row.agentId,sourceRunId:row.runId,sourceFence:row.fence,
        });
        if (effects.effects.some(effect=>effect.kind!=="communication")) continue;
      } catch {
        // Missing or uncertain evidence keeps the exact original delivery held.
        continue;
      }
      this.sqlite.prepare(`INSERT INTO activation_sources (activation_id,source_kind,source_id)
        VALUES (?,'decision_ack_recovery',?)`).run(row.id,row.injectionId);
      this.sqlite.prepare(`UPDATE agent_activations SET state='pending',dispatch_policy='next_run',
        available_at=?,updated_at=?,terminal_at=NULL,terminal_outcome=NULL,last_delivery_error=NULL WHERE id=?`)
        .run(now,now,row.id);
    }
  }

  private canonicalBlockingDecisions(origins: ReadonlySet<string>, owner: {
    agentId: string; projectId: string; scopeKey: string;
  }): readonly DecisionDto[] {
    return this.canonicalTaskDecisions?.(origins).filter(decision => {
      const scope = decision.conversationId ? `conversation:${decision.conversationId}` : `agent:${decision.agentId}`;
      return decision.blocking && decision.coordinationRunId && origins.has(decision.coordinationRunId) &&
        decision.agentId === owner.agentId && decision.projectId === owner.projectId && scope === owner.scopeKey &&
        (decision.status === 'pending' || (decision.response &&
          (decision.status === 'resolved' || (decision.status === 'cancelled' && decision.response.skipped))));
    }) ?? [];
  }

  repairCanonicalDecisionWait(runId: string, now: string): boolean {
    const run = this.sqlite.prepare('SELECT agent_id, project_id, scope_key, status FROM scheduler_runs WHERE id=?')
      .get(runId) as { agent_id: string; project_id: string; scope_key: string; status: string } | undefined;
    if (!run) return false;
    // Retry optional compensation before canonical accounting can release its
    // old Activation and mint a second recovery for the copied current root.
    if (run.status === 'failed' && this.sqlite.prepare(
      "SELECT 1 FROM activation_sources WHERE source_kind='task_decision_repair' AND source_id=? LIMIT 1",
    ).get(runId) && !this.restoreUninjectedDecisionRoots(runId, now)) return false;
    const eligible = this.forRun(runId).filter(o => ['broadcast','direct_to_user'].includes(o.replyAuthority.intent) &&
      Boolean(this.sqlite.prepare(`SELECT 1 FROM required_reply_obligations latest JOIN scheduler_runs owner ON owner.id=latest.run_id
        WHERE latest.source_activation_id=? AND latest.agent_id=? AND latest.project_id=? AND latest.scope_key=?
          AND owner.status<>'cancelled' AND (latest.state IN ('pending','recovery_pending') OR (latest.state='satisfied' AND latest.delivery_phase='initial'))
          AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer JOIN scheduler_runs newer_run ON newer_run.id=newer.run_id
            WHERE newer.source_activation_id=latest.source_activation_id AND newer.agent_id=latest.agent_id
              AND newer.project_id=latest.project_id AND newer.scope_key=latest.scope_key AND newer_run.rowid>owner.rowid)`)
        .get(o.sourceActivationId, o.agentId, o.projectId, o.scopeKey)));
    if (run.status === 'cancelled' || !eligible.length) {
      this.retireDecisionRepairHold(runId, now);
      return run.status !== 'cancelled';
    }
    // A default store may reopen durable holds, but cannot certify canonical
    // accounting without the trusted reader that created those holds.
    if (!this.canonicalTaskDecisions) {
      let held = false;
      for (const root of eligible) {
        const inheritedHold = this.sqlite.prepare(`SELECT 1 FROM activation_sources source
          JOIN required_reply_obligations previous ON previous.run_id=source.source_id AND previous.source_activation_id=source.activation_id
          JOIN scheduler_runs previous_run ON previous_run.id=previous.run_id AND previous_run.status<>'cancelled'
          WHERE source.source_kind='task_decision_repair' AND source.activation_id=?
            AND previous.agent_id=? AND previous.project_id=? AND previous.scope_key=? AND previous.reply_authority_json=?
            AND previous.state NOT IN ('cancelled','failed') LIMIT 1`)
          .get(root.sourceActivationId, root.agentId, root.projectId, root.scopeKey, stableJson(root.replyAuthority));
        if (!inheritedHold) continue;
        // Carry the exact existing uncertainty onto its latest owner. Without
        // this marker, reopening with the reader restored could visit only a
        // superseded origin and never resume the completed current owner's repair.
        this.holdTaskOwnerRepair(root);
        held = true;
      }
      return !held;
    }
    try {
      const origins = new Set(taskOriginRunIds(this.sqlite, runId));
      const decisions = this.canonicalBlockingDecisions(origins,{
        agentId:run.agent_id,projectId:run.project_id,scopeKey:run.scope_key,
      });
      // Keep exact, server-observed pending evidence outside the association
      // savepoint. A generic read outage is not proof that a satisfied initial
      // receipt still owns a question; nor can historical answer prose be one.
      for (const decision of decisions.filter(d => d.status === 'pending')) for (const root of eligible) {
        this.sqlite.prepare("INSERT OR IGNORE INTO activation_sources (activation_id,source_kind,source_id) VALUES (?,'task_decision_pending_repair',?)")
          .run(root.sourceActivationId, stableJson({ runId, decisionRunId: decision.coordinationRunId, decisionId: decision.id }));
      }
      this.sqlite.transaction(() => {
        for (const decision of decisions) {
          const scope = decision.conversationId ? `conversation:${decision.conversationId}` : `agent:${decision.agentId}`;
          this.reconcileDecision({ decisionId: decision.id, runId: decision.coordinationRunId!,
            agentId: decision.agentId, projectId: decision.projectId, scopeKey: scope,
            ...(decision.response ? { response: decision.response } : {}) }, now);
          if (decision.response && (decision.status === 'resolved' ||
              (decision.status === 'cancelled' && decision.response.skipped))) {
            const wakes = this.sqlite.prepare(`SELECT wake.id, wake.payload_json FROM agent_activations wake
              JOIN activation_sources held ON held.activation_id=wake.id AND held.source_kind='task_decision_repair_wait'
              JOIN activation_sources message ON message.activation_id=wake.id AND message.source_kind='message'
              WHERE held.source_id=? AND message.source_id=? AND wake.dedupe_key=? AND wake.kind='human_message'
                AND wake.agent_id=? AND wake.project_id=? AND wake.scope_key=?
                AND wake.state IN ('pending','retry_pending') AND json_extract(wake.payload_json,'$.decision.id')=?`)
              .all(runId, `decision:${decision.id}:response`, `message:decision:${decision.id}:response`,
                decision.agentId, decision.projectId, scope, decision.id) as Array<{ id: string; payload_json: string }>;
            for (const wake of wakes) {
              if (stableJson(record(record(JSON.parse(wake.payload_json))?.decision)?.response) !== stableJson(decision.response)) continue;
              this.attachDecisionWake(decision.id, wake.id);
              this.afterRecoveryCreated(wake.id, now);
              this.sqlite.prepare("DELETE FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_repair_wait' AND source_id=?")
                .run(wake.id, runId);
            }
          }
        }
        this.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='task_decision_repair' AND source_id=?").run(runId);
        this.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='task_reply_repair_wait' AND source_id=?").run(runId);
        this.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='task_decision_pending_repair' AND json_extract(source_id,'$.runId')=?").run(runId);
      })();
      return true;
    } catch {
      const heldRuns = new Set([runId]);
      for (const root of eligible) {
        for (const heldRunId of this.holdTaskOwnerRepair(root)) heldRuns.add(heldRunId);
      }
      // Age the whole attempted marker cohort, including displaced roots.
      // Otherwise one stale sibling can pin this Run in every bounded batch.
      for (const heldRunId of heldRuns) this.sqlite.prepare(`UPDATE required_reply_obligations SET updated_at=MAX(updated_at,?) WHERE run_id=?
        AND source_activation_id IN (SELECT activation_id FROM activation_sources
          WHERE source_kind='task_decision_repair' AND source_id=?)`).run(now, heldRunId, heldRunId);
      return false;
    }
  }

  private retireDecisionRepairHold(runId: string, now: string): void {
    this.sqlite.prepare(`UPDATE agent_activations SET state='cancelled', terminal_outcome=NULL, terminal_at=?, updated_at=?
      WHERE state IN ('pending','retry_pending') AND id IN (SELECT activation_id FROM activation_sources
        WHERE source_kind IN ('task_decision_repair_wait','task_reply_repair_wait') AND source_id=?)`).run(now, now, runId);
    this.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind IN ('task_decision_repair','task_decision_repair_wait','task_reply_repair_wait') AND source_id=?").run(runId);
    this.sqlite.prepare("DELETE FROM activation_sources WHERE source_kind='task_decision_pending_repair' AND json_extract(source_id,'$.runId')=?").run(runId);
  }

  /** Startup repairs the original Decision Run, which may no longer own the
   * task. Retain its evidence and hold the exact latest live owner as well;
   * only that owner may have the pre-upgrade recovery awaiting admission. */
  private holdTaskOwnerRepair(root: RequiredReplyObligation): string[] {
    const latest = this.sqlite.prepare(`SELECT obligation.run_id,run.status FROM required_reply_obligations obligation
      JOIN scheduler_runs run ON run.id=obligation.run_id
      WHERE obligation.source_activation_id=? AND obligation.agent_id=? AND obligation.project_id=? AND obligation.scope_key=?
      ORDER BY run.rowid DESC LIMIT 1`).get(root.sourceActivationId, root.agentId, root.projectId, root.scopeKey) as
      { run_id: string; status: string } | undefined;
    const owner = latest?.status !== 'cancelled' && latest && this.forRun(latest.run_id).find(o =>
      o.sourceActivationId === root.sourceActivationId && stableJson(o.replyAuthority) === stableJson(root.replyAuthority) &&
      (['pending','recovery_pending'].includes(o.state) || (o.state === 'satisfied' && o.deliveryPhase === 'initial')));
    const roots = owner && owner.runId !== root.runId ? [root, owner] : [root];
    for (const held of roots) {
      this.sqlite.prepare("INSERT OR IGNORE INTO activation_sources (activation_id,source_kind,source_id) VALUES (?,'task_decision_repair',?)")
        .run(held.sourceActivationId, held.runId);
      this.holdExistingReplyRecovery(held);
    }
    return roots.map(held => held.runId);
  }

  /** An upgrade can reopen a recovery queued before canonical wait repair
   * existed. Hold only that exact, still-unaccepted server-owned recovery;
   * unrelated inputs remain independent of the original task's uncertainty. */
  private holdExistingReplyRecovery(root: RequiredReplyObligation): void {
    for (const activationId of this.unacceptedTaskReplyRecoveryIds(root)) {
      this.sqlite.prepare("INSERT OR IGNORE INTO activation_sources (activation_id,source_kind,source_id) VALUES (?,'task_reply_repair_wait',?)")
        .run(activationId, root.runId);
    }
  }

  /** A pre-upgrade claim can move the root while the exact recovery pointer
   * stays on its predecessor. Follow that scoped source, not just the latest
   * row's pointer. An attached claim is eligible only before any submission,
   * accepted packet or provider start; historical accepted work is untouched. */
  private unacceptedTaskReplyRecoveryIds(root: RequiredReplyObligation): string[] {
    return (this.sqlite.prepare(`SELECT DISTINCT recovery.id FROM required_reply_obligations predecessor
      JOIN scheduler_runs predecessor_run ON predecessor_run.id=predecessor.run_id AND predecessor_run.status<>'cancelled'
      JOIN scheduler_runs owner_run ON owner_run.id=? AND owner_run.status<>'cancelled' AND predecessor_run.rowid<=owner_run.rowid
      JOIN agent_activations recovery ON recovery.id=predecessor.recovery_activation_id
      JOIN activation_sources source ON source.activation_id=recovery.id AND source.source_kind='required_reply'
        AND source.source_id=predecessor.run_id||':'||predecessor.source_activation_id
      WHERE predecessor.source_activation_id=? AND predecessor.agent_id=? AND predecessor.project_id=? AND predecessor.scope_key=?
        AND predecessor.reply_authority_json=? AND predecessor.state IN ('recovery_pending','superseded')
        AND recovery.kind='required_reply_recovery' AND recovery.agent_id=predecessor.agent_id
        AND recovery.project_id=predecessor.project_id AND recovery.scope_key=predecessor.scope_key
        AND recovery.dedupe_key='required-reply-recovery:'||predecessor.run_id||':'||predecessor.source_activation_id
        AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceRunId')=predecessor.run_id
        AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.sourceActivationId')=predecessor.source_activation_id
        AND json_extract(recovery.payload_json,'$.requiredReplyRecovery.attempt')=predecessor.attempt_count+1
        AND (recovery.state IN ('pending','retry_pending') OR (recovery.state='attached'
          AND owner_run.prompt_injection_state='not_injected' AND owner_run.started_at IS NULL
          AND EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.run_id=owner_run.id AND attached.activation_id=recovery.id)))
        AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached JOIN scheduler_runs accepted ON accepted.id=attached.run_id
          WHERE attached.activation_id=recovery.id AND (accepted.prompt_injection_state<>'not_injected' OR accepted.started_at IS NOT NULL
            OR EXISTS (SELECT 1 FROM provider_inputs packet WHERE packet.scheduler_run_id=accepted.id)
            OR EXISTS (SELECT 1 FROM scheduler_prompt_injections injection WHERE injection.run_id=accepted.id AND injection.state NOT IN ('pending','cancelled'))))`)
      .all(root.runId, root.sourceActivationId, root.agentId, root.projectId, root.scopeKey, stableJson(root.replyAuthority)) as Array<{ id: string }>).map(row => row.id);
  }

  holdDecisionWakeForRepair(runId: string, decisionId: string, activationId: string): boolean {
    return this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources (activation_id,source_kind,source_id)
      SELECT wake.id,'task_decision_repair_wait',run.id FROM agent_activations wake
      JOIN scheduler_runs run ON run.id=? AND run.agent_id=wake.agent_id AND run.project_id=wake.project_id AND run.scope_key=wake.scope_key
      JOIN activation_sources message ON message.activation_id=wake.id AND message.source_kind='message' AND message.source_id=?
      WHERE wake.id=? AND wake.kind='human_message' AND wake.dedupe_key=?
        AND wake.state IN ('pending','retry_pending') AND json_extract(wake.payload_json,'$.decision.id')=?
        AND EXISTS (SELECT 1 FROM activation_sources held JOIN required_reply_obligations obligation
          ON obligation.run_id=held.source_id AND obligation.source_activation_id=held.activation_id
          WHERE held.source_kind='task_decision_repair' AND held.source_id=run.id
            AND obligation.agent_id=wake.agent_id AND obligation.project_id=wake.project_id AND obligation.scope_key=wake.scope_key)`)
      .run(runId, `decision:${decisionId}:response`, activationId, `message:decision:${decisionId}:response`, decisionId).changes > 0 ||
      Boolean(this.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_repair_wait' AND source_id=?")
        .get(activationId, runId));
  }

  retryDecisionWaitRepairs(now: string): string[] {
    if (!this.canonicalTaskDecisions) return [];
    const rows = this.sqlite.prepare(`SELECT source.source_id AS run_id FROM activation_sources source
      JOIN scheduler_runs run ON run.id=source.source_id
      JOIN required_reply_obligations obligation ON obligation.run_id=run.id AND obligation.source_activation_id=source.activation_id
      WHERE source.source_kind='task_decision_repair' AND run.status IN ('completed','failed','outcome_unknown')
      GROUP BY source.source_id ORDER BY MIN(obligation.updated_at), run.rowid LIMIT 64`).all() as Array<{ run_id: string }>;
    for (const row of rows) this.recoverPending(row.run_id, now);
    return rows.filter(row => !this.sqlite.prepare(
      "SELECT 1 FROM activation_sources WHERE source_kind='task_decision_repair' AND source_id=? LIMIT 1",
    ).get(row.run_id)).map(row => row.run_id);
  }

  registerForRun(input: {
    runId: string;
    projectId: string;
    agentId: string;
    scopeKey: string;
    activations: readonly ActivationInput[];
    now: string;
  }): RequiredReplyObligation[] {
    const pausedOrigins=input.activations.flatMap(activation=>{
      const row=this.sqlite.prepare(`SELECT COALESCE((SELECT previous.run_id FROM agent_pause_recoveries previous
          WHERE previous.pause_id=pause.id AND previous.state='rejected' AND previous.run_id IS NOT NULL
            AND previous.rowid<recovery.rowid ORDER BY previous.rowid DESC LIMIT 1),pause.run_id) AS run_id
        FROM agent_pause_recoveries recovery
        JOIN agent_run_pauses pause ON pause.id=recovery.pause_id
        WHERE recovery.activation_id=? AND recovery.run_id=? AND pause.agent_id=? AND pause.state='resume_requested'`)
        .get(activation.id,input.runId,input.agentId) as {run_id:string}|undefined;
      return row?[row.run_id]:[];
    });
    this.transferFromOrigins(input,pausedOrigins,false,true);
    this.transferContextRolloverObligations(input,pausedOrigins.length>0);
    // A reviewed interruption continues the exact existing root even when the
    // original Run had not yet sent its initial reply.
    const reviewedActivations = input.activations.filter(a => Boolean(this.sqlite.prepare(
      "SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='reviewed_steering'"
    ).get(a.id)));
    const reviewedIds = new Set(reviewedActivations.map(a => a.id));
    const origins = input.activations.flatMap(a => delegationReplyOrigins(this.sqlite, a.id)
      .map(origin => ({...origin, reviewed: reviewedIds.has(a.id)})));
    for (const origin of origins.filter(o => o.reviewed)) {
      this.transferFromOrigins(input, [origin.runId], false, false, origin.sourceActivationId);
    }
    for (const origin of origins) {
      this.transferFromOrigins(input, [origin.runId], true, false, origin.sourceActivationId);
    }
    const inheritedFinalRoutes = new Set(origins.flatMap(origin => this.forRun(origin.runId)
      .filter(o => o.deliveryPhase === 'final' && (!origin.sourceActivationId || o.sourceActivationId === origin.sourceActivationId)))
      .map(o => stableJson(o.replyAuthority)));
    const required = requiredReplyAuthoritiesForActivations(input.activations);
    const insert = this.sqlite.prepare(`
      INSERT OR IGNORE INTO required_reply_obligations (
        run_id, source_activation_id, project_id, agent_id, scope_key,
        reply_authority_json, attempt_count, state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `);
    for (const obligation of required) {
      const source = input.activations.find(a => a.id === obligation.activationId);
      // Callback convenience routes must not create a second copy of their
      // task root. A distinct authored input or recovery still owns its own
      // obligation even when its route happens to match that root.
      if (source && ['coordination_outcome', 'coordination_join_satisfied', 'coordination_join_impossible'].includes(source.kind) &&
          inheritedFinalRoutes.has(stableJson(obligation.replyAuthority))) continue;
      // Reviewed recovery already transferred its original reply root above.
      if (reviewedActivations.some(a => a.id === obligation.activationId) &&
          this.sqlite.prepare(`SELECT 1 FROM required_reply_obligations prior
            JOIN required_reply_obligations current ON current.source_activation_id=prior.source_activation_id
            WHERE prior.recovery_activation_id=? AND current.run_id=?
              AND prior.project_id=? AND prior.agent_id=? AND prior.scope_key=?`)
            .get(obligation.activationId,input.runId,input.projectId,input.agentId,input.scopeKey)) continue;
      // Final-delivery recovery retains one root and increments its existing
      // generation. Do not also create a second initial-response obligation.
      if (input.activations.some(a => a.id === obligation.activationId && a.kind === 'required_reply_recovery') &&
          this.sqlite.prepare(`SELECT 1 FROM required_reply_obligations
            WHERE recovery_activation_id = ? AND delivery_phase = 'final'
              AND project_id = ? AND agent_id = ? AND scope_key = ?`)
            .get(obligation.activationId, input.projectId, input.agentId, input.scopeKey)) continue;
      this.sqlite.prepare(`
        UPDATE required_reply_obligations
        SET state = 'superseded', updated_at = ?, terminal_at = ?
        WHERE recovery_activation_id = ? AND state = 'recovery_pending'
      `).run(input.now, input.now, obligation.activationId);
      insert.run(
        input.runId,
        obligation.activationId,
        input.projectId,
        input.agentId,
        input.scopeKey,
        stableJson(obligation.replyAuthority),
        obligation.attemptCount,
        input.now,
        input.now,
      );
    }
    return this.forRun(input.runId);
  }

  /** Register distinct authored requests only after their exact steer is
   * acknowledged. Decision answers continue the existing task root instead. */
  registerAcknowledgedSteering(injectionId: string, runId: string, now: string): void {
    if (!this.sqlite.prepare(`SELECT 1 FROM scheduler_prompt_injections
      WHERE id = ? AND run_id = ? AND kind = 'steer' AND state = 'acknowledged'`).get(injectionId, runId)) return;
    const run = this.sqlite.prepare(`SELECT project_id, agent_id, scope_key FROM scheduler_runs
      WHERE id = ? AND status = 'running' AND side_effects_fenced_at IS NULL`)
      .get(runId) as { project_id: string; agent_id: string; scope_key: string } | undefined;
    if (!run) throw new Error('Run is not authoritative for steering reply registration');
    const activations = this.sqlite.prepare(`SELECT activation.id, activation.kind, activation.payload_json
      FROM scheduler_prompt_injections injection JOIN json_each(injection.activation_ids_json) member
      JOIN scheduler_run_activations attached ON attached.run_id = injection.run_id AND attached.activation_id = member.value
      JOIN agent_activations activation ON activation.id = attached.activation_id
      WHERE injection.id = ? AND injection.run_id = ? AND injection.kind = 'steer' AND injection.state = 'acknowledged'
        AND activation.kind = 'human_message' AND activation.project_id = ? AND activation.agent_id = ? AND activation.scope_key = ?
        AND NOT EXISTS (SELECT 1 FROM activation_sources source
          WHERE source.activation_id = activation.id AND source.source_kind = 'task_decision')`)
      .all(injectionId, runId, run.project_id, run.agent_id, run.scope_key) as Array<{ id: string; kind: string; payload_json: string }>;
    this.registerForRun({ runId, projectId: run.project_id, agentId: run.agent_id, scopeKey: run.scope_key,
      activations: activations.map(a => ({ id: a.id, kind: a.kind, payload: JSON.parse(a.payload_json) as unknown })), now });
  }

  /** A context-rollover continuation is not a new authored request, but it
   * executes the unfinished source task in a replacement provider session.
   * Move the exact source obligations onto that Run and retire the recovery
   * Activations they had queued when the pressure-source Run completed. This
   * keeps one durable reply owner while preserving its retry generation. */
  private transferContextRolloverObligations(input: {
    runId: string;
    projectId: string;
    agentId: string;
    scopeKey: string;
    activations: readonly ActivationInput[];
    now: string;
  }, paused = false): void {
    const continuations = input.activations.filter(
      (activation) => activation.kind === "context_rollover_continuation",
    );
    if (continuations.length === 0) return;
    if (continuations.length !== 1 || input.activations.length !== 1) {
      throw new Error("context rollover continuation Run must be isolated");
    }
    const continuation = continuations[0]!;
    const payload = record(continuation.payload);
    const rolloverId = typeof payload?.rolloverId === "string"
      ? payload.rolloverId
      : undefined;
    const payloadReplyAuthority = normalizeCoordinationReplyAuthority(
      payload?.replyAuthority,
    );
    if (!rolloverId) {
      throw new Error("context rollover continuation is missing its durable owner");
    }
    const rollover = this.sqlite.prepare(`
      SELECT id, source_run_id, source_activation_ids_json,
        reply_authority_json
      FROM context_rollovers
      WHERE id = ? AND continuation_activation_id = ?
        AND project_id = ? AND agent_id = ? AND scope_key = ?
        AND state = 'continuation_ready'
    `).get(
      rolloverId,
      continuation.id,
      input.projectId,
      input.agentId,
      input.scopeKey,
    ) as {
      id: string;
      source_run_id: string;
      source_activation_ids_json: string;
      reply_authority_json: string | null;
    } | undefined;
    if (!rollover) {
      throw new Error("context rollover continuation authority is unavailable");
    }
    if (!rollover.reply_authority_json) {
      if (payloadReplyAuthority) {
        throw new Error("context rollover continuation reply authority conflicts with its durable owner");
      }
    }
    if (rollover.reply_authority_json && (!payloadReplyAuthority ||
        stableJson(payloadReplyAuthority) !== rollover.reply_authority_json)) {
      throw new Error("context rollover continuation reply authority conflicts with its durable owner");
    }
    const sourceActivationIds = JSON.parse(
      rollover.source_activation_ids_json,
    ) as unknown;
    if (!Array.isArray(sourceActivationIds) ||
        sourceActivationIds.some((id) => typeof id !== "string")) {
      throw new Error("context rollover source activation lineage is invalid");
    }
    if (sourceActivationIds.length === 0) return;
    const sourceRun = this.sqlite.prepare(`
      SELECT project_id, agent_id, scope_key
      FROM scheduler_runs
      WHERE id = ?
    `).get(rollover.source_run_id) as {
      project_id: string;
      agent_id: string;
      scope_key: string;
    } | undefined;
    if (!sourceRun || sourceRun.project_id !== input.projectId ||
        sourceRun.agent_id !== input.agentId ||
        sourceRun.scope_key !== input.scopeKey) {
      throw new Error("context rollover source Run authority conflicts with its durable owner");
    }
    const attachedSourceCount = this.sqlite.prepare(`
      SELECT COUNT(DISTINCT source.value) AS count
      FROM json_each(?) source
      JOIN scheduler_run_activations attached
        ON attached.run_id = ? AND attached.activation_id = source.value
      JOIN agent_activations activation ON activation.id = attached.activation_id
      WHERE activation.project_id = ? AND activation.agent_id = ?
        AND activation.scope_key = ?
    `).get(
      rollover.source_activation_ids_json,
      rollover.source_run_id,
      input.projectId,
      input.agentId,
      input.scopeKey,
    ) as { count: number };
    if (attachedSourceCount.count !== sourceActivationIds.length) {
      throw new Error("context rollover source activation lineage conflicts with its source Run");
    }
    this.transferFromOrigins(input, [rollover.source_run_id],false,paused);
  }

  private transferFromOrigins(input: {
    runId: string; projectId: string; agentId: string; scopeKey: string; now: string;
    activations?: readonly ActivationInput[];
  }, originRunIds: string[], finalOnly = false, paused = false, recoverySource?: string | null): void {
    for (const originRunId of new Set(originRunIds)) {
      const roots = this.forRun(originRunId).filter(o =>
        o.projectId === input.projectId && o.agentId === input.agentId && o.scopeKey === input.scopeKey);
      for (const root of roots) {
        if (recoverySource && root.sourceActivationId !== recoverySource) continue;
        const row = this.sqlite.prepare(`
          SELECT obligation.run_id, run.status AS run_status FROM required_reply_obligations obligation
          JOIN scheduler_runs run ON run.id = obligation.run_id
          WHERE obligation.source_activation_id = ? AND obligation.project_id = ?
            AND obligation.agent_id = ? AND obligation.scope_key = ?
          ORDER BY run.rowid DESC LIMIT 1
        `).get(root.sourceActivationId, input.projectId, input.agentId, input.scopeKey) as { run_id: string; run_status: string } | undefined;
        const predecessor = row ? this.forRun(row.run_id).find(o => o.sourceActivationId === root.sourceActivationId) : undefined;
        if (!predecessor || predecessor.runId === input.runId) continue;
        const isRecovery = input.activations?.some(a => a.id === predecessor.recoveryActivationId && a.kind === 'required_reply_recovery');
        if (recoverySource && !isRecovery) continue;
        const answeredDecision = predecessor.blockingDecisionId && input.activations?.some(a => Boolean(this.sqlite.prepare(`
          SELECT 1 FROM activation_sources source JOIN agent_activations wake ON wake.id=source.activation_id
          WHERE source.activation_id=? AND source.source_kind='task_decision' AND source.source_id=?
            AND wake.agent_id=? AND wake.project_id=? AND wake.scope_key=?
            AND json_extract(wake.payload_json, '$.decision.id')=source.source_id
        `).get(a.id, predecessor.blockingDecisionId, input.agentId, input.projectId, input.scopeKey)));
        // Only an exact answered Decision may carry a pending or satisfied initial root
        // into a later Run. It remains satisfied until this Run delegates;
        // ordinary callbacks cannot revive completed or cancelled work.
        const answeredInitial = predecessor.deliveryPhase === 'initial' && ['pending','satisfied'].includes(predecessor.state) &&
          answeredDecision && row?.run_status !== 'cancelled';
        const satisfiedInitial = (answeredInitial || paused) && predecessor.state === 'satisfied';
        if (!["pending", "recovery_pending", "retried"].includes(predecessor.state) && !answeredInitial && !(paused && predecessor.state === "satisfied")) continue;
        if (finalOnly && predecessor.deliveryPhase !== 'final' && !answeredInitial && !(paused && predecessor.state === "satisfied")) continue;
        this.sqlite.prepare(`
          INSERT OR IGNORE INTO required_reply_obligations (
            run_id, source_activation_id, project_id, agent_id, scope_key, reply_authority_json,
            attempt_count, state, delivery_phase, interim_communication_id, blocking_decision_id,
            satisfied_communication_id, terminal_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(input.runId, predecessor.sourceActivationId, input.projectId, input.agentId, input.scopeKey,
          stableJson(predecessor.replyAuthority), predecessor.attemptCount + (isRecovery ? 1 : 0),
          satisfiedInitial ? 'satisfied' : 'pending', predecessor.deliveryPhase,
          predecessor.interimCommunicationId ?? null,
          answeredDecision ? null : predecessor.blockingDecisionId ?? null,
          satisfiedInitial ? predecessor.satisfiedCommunicationId ?? null : null,
          satisfiedInitial ? input.now : null, input.now, input.now);
        if (predecessor.recoveryActivationId) this.sqlite.prepare(`
          UPDATE agent_activations SET state = 'cancelled', updated_at = ?, terminal_at = ?
          WHERE id = ? AND state IN ('pending','retry_pending')
        `).run(input.now, input.now, predecessor.recoveryActivationId);
        this.sqlite.prepare(`
          UPDATE required_reply_obligations SET state = 'superseded', updated_at = ?, terminal_at = ?
          WHERE run_id = ? AND source_activation_id = ? AND state IN ('pending','recovery_pending','retried')
        `).run(input.now, input.now, predecessor.runId, predecessor.sourceActivationId);
      }
    }
  }

  /** Creating a tracked delegation establishes a distinct final-delivery
   * obligation. An earlier initial reply is preserved as an interim receipt,
   * not retroactively presented as task completion. Historical rows are never
   * inferred or backfilled. An already satisfied final obligation stays final. */
  retainForDelegation(runId: string, now: string): void {
    this.sqlite.prepare(`
      UPDATE required_reply_obligations SET delivery_phase = 'final', state = 'pending',
        interim_communication_id = satisfied_communication_id, satisfied_communication_id = NULL,
        terminal_at = NULL, updated_at = ?
      WHERE run_id = ? AND delivery_phase = 'initial'
        AND state IN ('pending','satisfied')
        AND json_extract(reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')
    `).run(now, runId);
  }

  /** Called only after a canonical, blocking operator Decision is stored by
   * the active Run's authenticated server route. A Decision is a wait, not
   * fabricated completion or permission. Its exact response supplies a wake. */
  waitForDecision(runId: string, decisionId: string, now: string): void {
    if (this.forRun(runId).some(o => ['broadcast','direct_to_user'].includes(o.replyAuthority.intent) &&
        (o.state === 'pending' || (o.deliveryPhase === 'initial' && o.state === 'satisfied')) &&
        o.blockingDecisionId && o.blockingDecisionId !== decisionId)) {
      throw new Error('task_decision_already_pending: answer the existing exact blocking Decision first');
    }
    this.sqlite.prepare(`UPDATE required_reply_obligations
      SET blocking_decision_id = ?, updated_at = ?
      WHERE run_id = ? AND (state = 'pending' OR (delivery_phase = 'initial' AND state = 'satisfied'))
        AND json_extract(reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')`)
      .run(decisionId, now, runId);
  }

  attachDecisionWake(decisionId: string, activationId: string): void {
    this.sqlite.prepare(`INSERT OR IGNORE INTO activation_sources (activation_id, source_kind, source_id)
      SELECT wake.id, 'task_decision', obligation.blocking_decision_id
      FROM agent_activations wake JOIN required_reply_obligations obligation
        ON obligation.agent_id = wake.agent_id AND obligation.project_id = wake.project_id
          AND obligation.scope_key = wake.scope_key
      WHERE wake.id = ? AND obligation.blocking_decision_id = ?
        AND json_extract(wake.payload_json, '$.decision.id')=obligation.blocking_decision_id
        AND (obligation.state = 'pending' OR (obligation.delivery_phase = 'initial' AND obligation.state = 'satisfied'))
        AND json_extract(obligation.reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')
        AND EXISTS (SELECT 1 FROM scheduler_runs run JOIN agents owner ON owner.id=run.agent_id
          WHERE run.id=obligation.run_id AND run.status<>'cancelled' AND owner.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer JOIN scheduler_runs newer_run ON newer_run.id=newer.run_id
              WHERE newer.source_activation_id=obligation.source_activation_id AND newer.agent_id=obligation.agent_id
                AND newer.project_id=obligation.project_id AND newer.scope_key=obligation.scope_key AND newer_run.rowid>run.rowid))`)
      .run(activationId, decisionId);
  }

  /** A confirmed steering answer belongs to the current Run, so no later
   * obligation transfer will clear its wait. Called in the acknowledgement
   * transaction, after the Run fence and exact injection have been checked. */
  acknowledgeDecisionSteering(injectionId: string, runId: string, now: string): void {
    this.sqlite.prepare(`UPDATE required_reply_obligations AS obligation
      SET blocking_decision_id = NULL, updated_at = ?
      WHERE obligation.run_id = ? AND obligation.blocking_decision_id IS NOT NULL
        AND (obligation.state = 'pending' OR (obligation.delivery_phase = 'initial' AND obligation.state = 'satisfied'))
        AND json_extract(obligation.reply_authority_json, '$.intent') IN ('broadcast','direct_to_user')
        AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer
          JOIN scheduler_runs newer_run ON newer_run.id = newer.run_id
          JOIN scheduler_runs current_run ON current_run.id = obligation.run_id
          WHERE newer.source_activation_id = obligation.source_activation_id
            AND newer.agent_id = obligation.agent_id AND newer.project_id = obligation.project_id
            AND newer.scope_key = obligation.scope_key AND newer_run.rowid > current_run.rowid)
        AND EXISTS (SELECT 1 FROM scheduler_prompt_injections injection
          JOIN scheduler_runs run ON run.id = injection.run_id
          JOIN agents owner ON owner.id = run.agent_id AND owner.deleted_at IS NULL
          JOIN json_each(injection.activation_ids_json) member
          JOIN scheduler_run_activations attached ON attached.activation_id = member.value AND attached.run_id = run.id
          JOIN agent_activations wake ON wake.id = member.value
          JOIN activation_sources source ON source.activation_id = wake.id AND source.source_kind = 'task_decision'
          WHERE injection.id = ? AND injection.run_id = obligation.run_id
            AND injection.kind = 'steer' AND injection.state = 'acknowledged' AND run.status = 'running'
            AND run.side_effects_fenced_at IS NULL
            AND run.agent_id = obligation.agent_id AND run.project_id = obligation.project_id AND run.scope_key = obligation.scope_key
            AND wake.agent_id = run.agent_id AND wake.project_id = run.project_id AND wake.scope_key = run.scope_key
            AND source.source_id = obligation.blocking_decision_id
            AND json_extract(wake.payload_json, '$.decision.id') = source.source_id)`)
      .run(now, runId, injectionId);
  }

  private acknowledgedDecisionAnswer(input: {
    decisionId: string; projectId: string; agentId: string; scopeKey: string; response?: DecisionDto['response'];
  }) {
    const answerAcknowledged = input.response && (this.sqlite.prepare(`SELECT wake.payload_json, injection.run_id,
        acknowledged_run.side_effects_fenced_at
      FROM activation_sources source JOIN agent_activations wake ON wake.id=source.activation_id
      JOIN scheduler_run_activations attached ON attached.activation_id=wake.id
      JOIN scheduler_prompt_injections injection ON injection.run_id=attached.run_id
      JOIN scheduler_runs acknowledged_run ON acknowledged_run.id=injection.run_id
      JOIN json_each(injection.activation_ids_json) member ON member.value=wake.id
      WHERE source.source_kind='message' AND source.source_id=?
        AND wake.dedupe_key=? AND wake.kind='human_message'
        AND wake.agent_id=? AND wake.project_id=? AND wake.scope_key=?
        AND acknowledged_run.agent_id=wake.agent_id AND acknowledged_run.project_id=wake.project_id
        AND acknowledged_run.scope_key=wake.scope_key
        AND json_extract(wake.payload_json,'$.decision.id')=? AND injection.state='acknowledged'
      LIMIT 1`).get(`decision:${input.decisionId}:response`, `message:decision:${input.decisionId}:response`,
      input.agentId, input.projectId, input.scopeKey, input.decisionId) as { payload_json: string; run_id: string; side_effects_fenced_at: string | null } | undefined);
    return answerAcknowledged &&
      stableJson(record(record(JSON.parse(answerAcknowledged.payload_json))?.decision)?.response) === stableJson(input.response)
      ? answerAcknowledged : undefined;
  }

  reconcileDecision(input: { decisionId: string; runId: string; projectId: string; agentId: string; scopeKey: string;
    response?: NonNullable<DecisionDto['response']> }, now: string, exactOwner?: RequiredReplyObligation): void {
    const source = this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run JOIN agents owner ON owner.id = run.agent_id
      WHERE run.id = ? AND run.agent_id = ? AND run.project_id = ? AND run.scope_key = ?
        AND run.status <> 'cancelled' AND owner.deleted_at IS NULL`)
      .get(input.runId, input.agentId, input.projectId, input.scopeKey);
    if (!source) return;
    // A canonical response can survive before its activation is enqueued.
    // Conversely, reopening must not restore a wait for an exact response
    // already acknowledged by the provider. An arbitrary Decision-shaped
    // payload, consumed activation or task tag is not acknowledgement.
    const answerAcknowledged = this.acknowledgedDecisionAnswer(input);
    const roots = exactOwner ? [exactOwner] : this.forRun(input.runId);
    for (const root of roots.filter(o => ['broadcast','direct_to_user'].includes(o.replyAuthority.intent))) {
      const latest = this.sqlite.prepare(`SELECT obligation.run_id, run.status FROM required_reply_obligations obligation
        JOIN scheduler_runs run ON run.id = obligation.run_id
        WHERE source_activation_id = ? AND obligation.agent_id = ? AND obligation.project_id = ? AND obligation.scope_key = ?
        ORDER BY run.rowid DESC LIMIT 1`).get(root.sourceActivationId, input.agentId, input.projectId, input.scopeKey) as { run_id: string; status: string } | undefined;
      if (!latest || latest.status === 'cancelled') continue;
      const pending = this.forRun(latest.run_id).find(o => o.sourceActivationId === root.sourceActivationId);
      if (!pending || !(['pending','recovery_pending'].includes(pending.state) ||
          (pending.deliveryPhase === 'initial' && pending.state === 'satisfied'))) continue;
      if (pending.blockingDecisionId && pending.blockingDecisionId !== input.decisionId) continue;
      // A resolved historical initial receipt is not unfinished work merely
      // because it once asked a question. Repair its missing association only
      // while its exact Run is active or a durable retained rollover still
      // records that task's live wait; never revive it from answer prose.
      if (input.response && pending.state === 'satisfied' && !pending.blockingDecisionId &&
          latest.status !== 'running' && !this.sqlite.prepare(`SELECT 1 FROM activation_sources observed
            JOIN activation_sources held ON held.activation_id=observed.activation_id AND held.source_kind='task_decision_repair'
              AND held.source_id=json_extract(observed.source_id,'$.runId')
            JOIN required_reply_obligations held_root ON held_root.run_id=held.source_id AND held_root.source_activation_id=held.activation_id
            WHERE observed.activation_id=? AND observed.source_kind='task_decision_pending_repair'
              AND json_extract(observed.source_id,'$.decisionRunId')=? AND json_extract(observed.source_id,'$.decisionId')=?
              AND held_root.agent_id=? AND held_root.project_id=? AND held_root.scope_key=? LIMIT 1`)
            .get(root.sourceActivationId, input.runId, input.decisionId, input.agentId, input.projectId, input.scopeKey) &&
          !this.sqlite.prepare(`SELECT 1 FROM context_rollovers
            WHERE source_run_id=? AND agent_id=? AND project_id=? AND scope_key=?
              AND continuity_waiting=1 AND state='completed' AND completion_reason='no_continuation_required' LIMIT 1`)
            .get(input.runId, input.agentId, input.projectId, input.scopeKey)) continue;
      if (answerAcknowledged) {
        // An ambiguous historical answer accepted into unrelated work does
        // not grant that work authority over this root. Do not replay it or
        // manufacture a new task owner during startup repair.
        if (!this.forRun(answerAcknowledged.run_id).some(o => o.sourceActivationId === root.sourceActivationId &&
            o.agentId === input.agentId && o.projectId === input.projectId && o.scopeKey === input.scopeKey)) continue;
        // Fencing cannot erase an accepted answer or reopen its cleared wait.
        // Nor may startup clear a still-present blocker on a fenced Run.
        if (answerAcknowledged.side_effects_fenced_at !== null) continue;
        this.sqlite.prepare(`UPDATE required_reply_obligations SET blocking_decision_id=NULL, updated_at=?
          WHERE run_id=? AND source_activation_id=? AND blocking_decision_id=?`)
          .run(now, pending.runId, pending.sourceActivationId, input.decisionId);
        continue;
      }
      for (const activationId of this.unacceptedTaskReplyRecoveryIds(pending)) this.sqlite.prepare(`UPDATE agent_activations
        SET state='cancelled', updated_at=?, terminal_at=? WHERE id=? AND state IN ('pending','retry_pending','attached')`)
        .run(now, now, activationId);
      this.sqlite.prepare(`UPDATE required_reply_obligations SET state=?, blocking_decision_id=?,
        recovery_activation_id=NULL, updated_at=? WHERE run_id=? AND source_activation_id=?`)
        .run(pending.state === 'satisfied' ? 'satisfied' : 'pending', input.decisionId, now, pending.runId, pending.sourceActivationId);
    }
  }

  /** An unanswered task wait can precede delegation and its initial receipt.
   * Historical associations are not authority after cancellation or a newer
   * terminal root. Used only to recover the exact canonical response wake. */
  ownsDecision(decisionId: string): boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM required_reply_obligations obligation
      JOIN scheduler_runs run ON run.id=obligation.run_id
      JOIN agents owner ON owner.id=obligation.agent_id AND owner.deleted_at IS NULL
      WHERE obligation.blocking_decision_id=? AND run.status<>'cancelled'
        AND (obligation.state='pending' OR (obligation.delivery_phase='initial' AND obligation.state='satisfied'))
        AND json_extract(obligation.reply_authority_json,'$.intent') IN ('broadcast','direct_to_user')
        AND NOT EXISTS (SELECT 1 FROM required_reply_obligations newer
          JOIN scheduler_runs newer_run ON newer_run.id=newer.run_id
          WHERE newer.source_activation_id=obligation.source_activation_id
            AND newer.agent_id=obligation.agent_id AND newer.project_id=obligation.project_id
            AND newer.scope_key=obligation.scope_key AND newer_run.rowid>run.rowid)
      LIMIT 1`).get(decisionId));
  }

  forRun(runId: string): RequiredReplyObligation[] {
    const rows = this.sqlite.prepare(`
      SELECT run_id, source_activation_id, project_id, agent_id, scope_key,
        reply_authority_json, attempt_count, state, delivery_phase, interim_communication_id, blocking_decision_id,
        satisfied_communication_id, recovery_activation_id
      FROM required_reply_obligations WHERE run_id = ?
      ORDER BY source_activation_id
    `).all(runId) as Array<{
      run_id: string; source_activation_id: string; project_id: string;
      agent_id: string; scope_key: string; reply_authority_json: string;
      attempt_count: number; state: RequiredReplyObligation["state"];
      delivery_phase: "initial" | "final"; interim_communication_id: string | null;
      blocking_decision_id: string | null;
      satisfied_communication_id: string | null; recovery_activation_id: string | null;
    }>;
    return rows.map((row) => ({
      runId: row.run_id,
      sourceActivationId: row.source_activation_id,
      projectId: row.project_id,
      agentId: row.agent_id,
      scopeKey: row.scope_key,
      replyAuthority: JSON.parse(row.reply_authority_json) as CoordinationReplyAuthority,
      attemptCount: row.attempt_count,
      deliveryPhase: row.delivery_phase,
      ...(row.interim_communication_id ? { interimCommunicationId: row.interim_communication_id } : {}),
      ...(row.blocking_decision_id ? { blockingDecisionId: row.blocking_decision_id } : {}),
      state: row.state,
      ...(row.satisfied_communication_id ? { satisfiedCommunicationId: row.satisfied_communication_id } : {}),
      ...(row.recovery_activation_id ? { recoveryActivationId: row.recovery_activation_id } : {}),
      ...(this.sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='task_decision_repair' AND source_id=?")
        .get(row.source_activation_id, row.run_id) ? { decisionWaitRepairPending: true } : {}),
    }));
  }

  unambiguousForRun(runId: string): RequiredReplyObligation | undefined {
    const obligations = this.forRun(runId);
    const distinct = new Set(obligations.map((item) => stableJson(item.replyAuthority)));
    return distinct.size === 1 ? obligations[0] : undefined;
  }

  authoritiesForRun(runId: string): CoordinationReplyAuthority[] {
    return [...new Map(
      this.forRun(runId)
        .filter((item) => item.state === "pending")
        .map((item) => [stableJson(item.replyAuthority), item.replyAuthority]),
    ).values()];
  }

  /** Original human inputs remain required reconstruction material while their
   * exact task is unfinished. Follow bounded delivery recovery, never peer prose,
   * and never widen the Run's Agent/Chat ownership. UNION also rejects cycles. */
  unfinishedHumanSourceActivationIds(runId: string): string[] {
    return unfinishedHumanSourceActivationIds(this.sqlite, runId);
  }

  markSatisfied(input: {
    runId: string;
    communicationId: string;
    intent: CommunicationIntent | string;
    audience: CommunicationAudience;
    taskDelivery?: "final" | "blocked";
    sourceActivationIds?: readonly string[];
    now: string;
  }): number {
    const update = this.sqlite.prepare(`
      UPDATE required_reply_obligations
      SET state = 'satisfied', satisfied_communication_id = ?, updated_at = ?, terminal_at = ?
      WHERE run_id = ? AND source_activation_id = ? AND state = 'pending'
    `);
    let satisfied = 0;
    const uncertainSteering = hasUnresolvedHumanSteering(this.sqlite, input.runId);
    if (uncertainSteering && input.taskDelivery === "final") {
      throw new Error("steering_delivery_unconfirmed: review the uncertain instruction before marking the whole task complete");
    }
    const obligations = this.forRun(input.runId);
    if (input.sourceActivationIds) for (const id of input.sourceActivationIds) {
      const obligation = obligations.find(o => o.sourceActivationId === id);
      if (!obligation || !communicationSatisfiesReplyAuthority(obligation.replyAuthority, input.intent, input.audience) ||
          (obligation.state !== 'pending' && !(obligation.state === 'satisfied' && obligation.satisfiedCommunicationId === input.communicationId))) {
        throw new Error('required reply source is no longer pending for this publication');
      }
    }
    for (const obligation of obligations) {
      if (input.sourceActivationIds && !input.sourceActivationIds.includes(obligation.sourceActivationId)) continue;
      if (obligation.state !== "pending" ||
          !communicationSatisfiesReplyAuthority(obligation.replyAuthority, input.intent, input.audience)) continue;
      if (obligation.deliveryPhase === 'final' && obligation.interimCommunicationId === input.communicationId) continue;
      if (input.taskDelivery === 'blocked' && !obligation.blockingDecisionId) {
        throw new Error('task_delivery_blocker_required: create an actionable blocking Decision; unfinished work or a completed batch is not a task blocker');
      }
      if (obligation.deliveryPhase === 'final' && input.taskDelivery === 'final' &&
          (obligation.blockingDecisionId || hasOutstandingDelegation(this.sqlite, obligation))) {
        throw new Error('task_delivery_dependencies_pending: integrate the exact pending results or publish an explicit blocked outcome');
      }
      // A blocked status can accompany an actionable Decision, but must not
      // sever the exact answer's continuation from its unfinished task.
      if (uncertainSteering || obligation.blockingDecisionId || (obligation.deliveryPhase === "final" && !input.taskDelivery)) {
        this.sqlite.prepare(`UPDATE required_reply_obligations SET interim_communication_id = ?, updated_at = ?
          WHERE run_id = ? AND source_activation_id = ? AND state = 'pending'`)
          .run(input.communicationId, input.now, input.runId, obligation.sourceActivationId);
        continue;
      }
      satisfied += update.run(
        input.communicationId,
        input.now,
        input.now,
        input.runId,
        obligation.sourceActivationId,
      ).changes;
    }
    return satisfied;
  }

  /** A verified Assistant publication can fulfill its own authored input even
   * when the current Run was leased for a watch or a coalesced callback. */
  settleVerifiedAssistantReply(input: {
    runId: string; projectId: string; agentId: string; scopeKey: string;
    sourceEventId: string; communicationId: string; now: string; currentRunOnly?: boolean;
  }): boolean {
    const {runId, projectId, agentId, scopeKey, sourceEventId, communicationId, now} = input;
    const candidates = this.sqlite.prepare(`
      WITH RECURSIVE roots(id) AS (
        SELECT a.id FROM activation_sources source JOIN agent_activations a ON a.id=source.activation_id
        WHERE source.source_kind='communication' AND source.source_id IN (?,?)
          AND a.kind='human_message' AND a.agent_id=? AND a.project_id=? AND a.scope_key=?
          AND json_extract(a.payload_json,'$.communication.eventId')=?
          AND json_extract(a.payload_json,'$.communication.sender.kind')='user'
          AND json_extract(a.payload_json,'$.communication.sender.userId')='local-operator'
          AND json_extract(a.payload_json,'$.communication.intent')='user_dm'
          AND json_extract(a.payload_json,'$.communication.audience.kind')='user_agent'
          AND json_extract(a.payload_json,'$.communication.audience.agentId')=a.agent_id
          AND json_extract(a.payload_json,'$.communication.audience.userId')='local-operator'
      ), lineage(id) AS (
        SELECT id FROM roots
        UNION
        SELECT o.recovery_activation_id FROM lineage JOIN required_reply_obligations o
          ON o.source_activation_id=lineage.id AND o.project_id=? AND o.agent_id=? AND o.scope_key=?
        WHERE o.recovery_activation_id IS NOT NULL
      ), owners AS (
        SELECT o.run_id runId,o.source_activation_id sourceActivationId,r.status,r.rowid runOrder,o.attempt_count
        FROM lineage JOIN required_reply_obligations o ON o.source_activation_id=lineage.id
          AND o.project_id=? AND o.agent_id=? AND o.scope_key=?
        JOIN scheduler_runs r ON r.id=o.run_id
        WHERE (SELECT count(*) FROM roots)=1
          AND EXISTS (SELECT 1 FROM roots JOIN prompt_injection_members m ON m.activation_id=roots.id
            JOIN scheduler_prompt_injections p ON p.id=m.injection_id
            JOIN scheduler_runs origin ON origin.id=p.run_id
            WHERE p.state='acknowledged' AND origin.agent_id=o.agent_id AND origin.project_id=o.project_id
              AND origin.scope_key=o.scope_key)
      )
      SELECT runId,sourceActivationId,status,
        (SELECT json_group_array(DISTINCT runId) FROM owners WHERE status<>'cancelled') originRunIds
      FROM owners ORDER BY runOrder DESC,attempt_count DESC LIMIT 1
    `).get(sourceEventId,`dispatch:${sourceEventId}:${agentId}`,agentId,projectId,scopeKey,sourceEventId,
      projectId,agentId,scopeKey,projectId,agentId,scopeKey) as
      {runId: string; sourceActivationId: string; status: string; originRunIds: string} | undefined;
    if (!candidates || (candidates.runId !== runId && (input.currentRunOnly || candidates.status !== 'completed'))) return false;
    const selected = this.forRun(candidates.runId).find(o => o.sourceActivationId === candidates.sourceActivationId);
    if (!selected || selected.replyAuthority.intent !== 'direct_to_user') return false;
    if (selected.state === 'satisfied') return selected.satisfiedCommunicationId === communicationId;
    if (!['pending','recovery_pending'].includes(selected.state)) return false;
    const origins = new Set<string>(JSON.parse(candidates.originRunIds));
    try {
      for (const decision of this.canonicalBlockingDecisions(origins,{agentId,projectId,scopeKey})) {
        const wait = {decisionId:decision.id,runId:decision.coordinationRunId!,projectId,agentId,scopeKey,response:decision.response};
        this.sqlite.transaction(() => this.reconcileDecision(wait,now,selected))();
        const answer = this.acknowledgedDecisionAnswer(wait);
        if (decision.status === 'pending' || !answer || answer.side_effects_fenced_at !== null ||
            !origins.has(answer.run_id)) return false;
      }
    } catch {
      // A journal read or association failure cannot authorize final delivery.
      return false;
    }
    const obligation = this.forRun(candidates.runId).find(o => o.sourceActivationId === candidates.sourceActivationId);
    if (!obligation || !['pending','recovery_pending'].includes(obligation.state) || obligation.blockingDecisionId ||
        obligation.interimCommunicationId === communicationId ||
        hasUnresolvedHumanSteering(this.sqlite,runId) ||
        (candidates.runId !== runId && hasUnresolvedHumanSteering(this.sqlite,candidates.runId)) ||
        hasOutstandingDelegation(this.sqlite,{...obligation,runId})) return false;
    if (obligation.state === 'recovery_pending') {
      const cancelled = this.sqlite.prepare(`
        UPDATE agent_activations SET state='cancelled',updated_at=?,terminal_at=?
        WHERE id=? AND kind='required_reply_recovery' AND state IN ('pending','retry_pending')
          AND agent_id=? AND project_id=? AND scope_key=?
          AND EXISTS (SELECT 1 FROM activation_sources s WHERE s.activation_id=agent_activations.id
            AND s.source_kind='required_reply' AND s.source_id=?)
      `).run(now,now,obligation.recoveryActivationId,agentId,projectId,scopeKey,
        `${obligation.runId}:${obligation.sourceActivationId}`);
      if (cancelled.changes !== 1) return false;
    }
    return this.sqlite.prepare(`
      UPDATE required_reply_obligations
      SET state='satisfied',satisfied_communication_id=?,updated_at=?,terminal_at=?
      WHERE run_id=? AND source_activation_id=? AND state IN ('pending','recovery_pending')
    `).run(communicationId,now,now,obligation.runId,obligation.sourceActivationId).changes === 1;
  }

  recoverPending(runId: string, now: string): RequiredReplyObligation[] {
    // An operator-reviewed continuation must never acquire an automatic
    // successor after its outcome becomes uncertain.
    if (this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id
      WHERE attached.run_id=? AND source.source_kind='reviewed_steering' LIMIT 1`).get(runId))
      return this.forRun(runId);
    // Do not restart an objective while the exact human steer may already have acted.
    if (hasUnresolvedHumanSteering(this.sqlite, runId)) {
      preserveInitialRepliesForUnknownSteering(this.sqlite, runId, now);
      return this.forRun(runId);
    }
    // A failed or uncertain, unverified rollover owns its original handoff and
    // task obligations. Ordinary reply recovery must not silently resume the
    // old provider session or replay potentially uncertain effects.
    const heldRollover = this.sqlite.prepare(`SELECT 1 FROM scheduler_runs run
      JOIN context_rollovers rollover ON rollover.agent_id=run.agent_id
        AND rollover.project_id=run.project_id AND rollover.scope_key=run.scope_key
      WHERE run.id=? AND rollover.state IN ('failed','outcome_unknown','continuation_ready')
        AND rollover.replacement_verified_at IS NULL AND (
          rollover.replacement_run_id=run.id OR EXISTS (
            SELECT 1 FROM scheduler_run_activations attached
            LEFT JOIN activation_sources recovery ON recovery.activation_id=attached.activation_id
              AND recovery.source_kind IN ('context_rollover','context_rollover_recovery') AND recovery.source_id=rollover.id
            WHERE attached.run_id=run.id
              AND (attached.activation_id=rollover.continuation_activation_id OR recovery.activation_id IS NOT NULL)
          )
        ) LIMIT 1`).get(runId);
    if (heldRollover) return this.forRun(runId);
    if (!this.repairCanonicalDecisionWait(runId, now)) return this.forRun(runId);
    const run = this.sqlite.prepare('SELECT provider_failure_json FROM scheduler_runs WHERE id=?').get(runId) as { provider_failure_json: string | null } | undefined;
    let failure: Record<string, unknown> | undefined;
    try { failure = record(JSON.parse(run?.provider_failure_json ?? 'null')); } catch { /* Unclassified retained failure. */ }
    const category = failure ? normalizeProviderFailureCategory(failure.category) : undefined;
    for (const obligation of this.forRun(runId)) {
      if (obligation.state !== "pending") continue;
      if (obligation.blockingDecisionId || (obligation.deliveryPhase === "final" && hasOutstandingDelegation(this.sqlite, obligation))) continue;
      const attempts = Math.max(1, providerRecoveryAttempts(this.sqlite, runId, obligation.sourceActivationId));
      const delay = providerRecoveryDelay(category, attempts, failure?.retryable !== false,
        typeof failure?.retryAfterMs === 'number' ? failure.retryAfterMs : 0);
      if (delay === null) {
        const exhausted = attempts >= MAX_PROVIDER_RECOVERY_ATTEMPTS;
        const error = exhausted ? REQUIRED_REPLY_EXHAUSTED_ERROR
          : publicProviderFailureSummary(typeof failure?.message === 'string' ? failure.message : undefined, category)
            ?? 'Automatic recovery stopped; review the failed Run before trying delivery again.';
        const sourceActivation = this.sqlite.prepare(`
          WITH RECURSIVE reply_chain(activation_id, depth) AS (
            SELECT ?, 0
            UNION ALL
            SELECT parent.source_activation_id, reply_chain.depth + 1
            FROM reply_chain
            JOIN required_reply_obligations parent
              ON parent.recovery_activation_id = reply_chain.activation_id
            WHERE reply_chain.depth <= ?
          )
          SELECT activation.id
          FROM reply_chain
          JOIN agent_activations activation ON activation.id = reply_chain.activation_id
          JOIN activation_sources source
            ON source.activation_id = activation.id AND source.source_kind = 'communication'
          JOIN runtime_communications runtime ON runtime.id = source.source_id
          WHERE activation.kind = 'human_message'
            AND json_extract(runtime.sender_json, '$.kind') = 'user'
            AND runtime.intent IN ('broadcast', 'user_dm')
          ORDER BY reply_chain.depth DESC
          LIMIT 1
        `).get(
          obligation.sourceActivationId,
          MAX_REQUIRED_REPLY_ATTEMPTS,
        ) as { id: string } | undefined;
        if (sourceActivation) this.sqlite.prepare(`
          UPDATE agent_activations
          SET state = 'outcome_unknown',
            delivery_failures = MAX(delivery_failures, ?), provider_failure_category = ?,
            last_delivery_error = ?,
            terminal_outcome = ?,
            terminal_at = ?, updated_at = ?
          WHERE id = ? AND state IN ('consumed', 'outcome_unknown')
        `).run(
          attempts,
          (category === 'quota_exhausted' || category === 'throttled') ? 'rate_limit' : category ?? null,
          error,
          exhausted ? 'retry_exhausted' : 'permanent_failure',
          now,
          now,
          sourceActivation.id,
        );
        this.sqlite.prepare(`
          UPDATE required_reply_obligations
          SET state = 'failed', updated_at = ?, terminal_at = ?
          WHERE run_id = ? AND source_activation_id = ? AND state = 'pending'
        `).run(now, now, runId, obligation.sourceActivationId);
        continue;
      }
      const activationId = this.createActivation({
        projectId: obligation.projectId,
        agentId: obligation.agentId,
        scopeKey: obligation.scopeKey,
        kind: "required_reply_recovery",
        priority: PRIORITY.human,
        dispatchPolicy: "next_run",
        promptClass: "human",
        dedupeKey: `required-reply-recovery:${runId}:${obligation.sourceActivationId}`,
        payload: {
          replyAuthority: obligation.replyAuthority,
          requiredReplyRecovery: {
            sourceRunId: runId,
            sourceActivationId: obligation.sourceActivationId,
            attempt: obligation.attemptCount + 1,
            instruction: "The previous provider Run ended without publishing this source's required Chat reply. Ordinary provider output remains Work log only. Review canonical context, then publish exactly one reply through the inherited Ponderosa reply capability.",
          },
        },
        sourceKind: "required_reply",
        sourceId: `${runId}:${obligation.sourceActivationId}`,
        now,
        availableAt: new Date(Date.parse(now) + delay).toISOString(),
      });
      this.sqlite.prepare(`
        UPDATE required_reply_obligations
        SET state = 'recovery_pending', recovery_activation_id = ?, updated_at = ?
        WHERE run_id = ? AND source_activation_id = ? AND state = 'pending'
      `).run(activationId, now, runId, obligation.sourceActivationId);
      this.afterRecoveryCreated(activationId, now);
    }
    return this.forRun(runId);
  }

  settleRetried(runId: string, now: string): number {
    return this.sqlite.prepare(`
      UPDATE required_reply_obligations
      SET state = 'retried', updated_at = ?, terminal_at = ?
      WHERE run_id = ? AND state = 'pending' AND (
        source_activation_id IN (
          SELECT activation_id FROM scheduler_run_activations attached
          JOIN agent_activations activation ON activation.id = attached.activation_id
          WHERE attached.run_id = ? AND activation.state = 'retry_pending'
        ) OR EXISTS (
          SELECT 1 FROM scheduler_run_activations attached
          JOIN agent_activations activation ON activation.id = attached.activation_id
          JOIN context_rollovers rollover
            ON rollover.continuation_activation_id = activation.id
          WHERE attached.run_id = required_reply_obligations.run_id
            AND activation.kind = 'context_rollover_continuation'
            AND activation.state = 'retry_pending'
        )
      )
    `).run(now, now, runId, runId).changes;
  }

  settleForRun(runId: string, state: Exclude<RequiredReplyTerminalState, "retried">, now: string): number {
    this.retireDecisionRepairHold(runId, now);
    return this.sqlite.prepare(`
      UPDATE required_reply_obligations
      SET state = ?, updated_at = ?, terminal_at = ?
      WHERE run_id = ? AND state IN ('pending', 'recovery_pending')
    `).run(state, now, now, runId).changes;
  }
}
