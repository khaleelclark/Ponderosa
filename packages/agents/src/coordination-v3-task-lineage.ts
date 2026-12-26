import { TERMINAL_REQUEST_STATES } from "@ponderosa/core";
import type Database from "better-sqlite3";
import { requestSourceLineageBody } from "./coordination-v3-request-lineage.js";

/** Structural delegation origins, not the callback's incidental reply route.
 * The same-Agent/Project/Chat Run is the authority; payload text is never used. */
function delegationOriginsCte(candidateWhere: string, pending = false): string {
  return `WITH task_wake_candidates AS MATERIALIZED (
      SELECT rowid AS selection_rowid, id, project_id, agent_id, scope_key, kind, priority, created_at FROM agent_activations
      ${pending ? "INDEXED BY agent_activations_agent_scope_runnable" : ""} WHERE ${candidateWhere}
    ), task_wake_sources AS MATERIALIZED (
      SELECT canonical_source.* FROM task_wake_candidates candidate
      CROSS JOIN activation_sources canonical_source WHERE canonical_source.activation_id=candidate.id
    ), ${requestSourceLineageBody("task_wake_sources")},
    delegation_origins(activation_id, origin_run_id, reply_source_activation_id) AS (
    SELECT DISTINCT activation.id, origin.id, NULL
    FROM task_wake_candidates activation
    JOIN request_source_lineage lineage ON lineage.activation_id = activation.id
    JOIN coordination_requests request ON request.id = lineage.request_id
    JOIN scheduler_runs origin ON origin.id = request.origin_run_id
    WHERE activation.kind <> 'required_reply_recovery' AND request.requester_agent_id = activation.agent_id
      AND origin.agent_id = activation.agent_id AND origin.project_id = activation.project_id
      AND origin.scope_key = activation.scope_key
    UNION
    SELECT activation.id, origin.run_id, origin.source_activation_id FROM task_wake_candidates activation
    CROSS JOIN required_reply_obligations origin
    WHERE origin.recovery_activation_id = activation.id
      AND activation.kind = 'required_reply_recovery' AND origin.agent_id = activation.agent_id
      AND origin.project_id = activation.project_id AND origin.scope_key = activation.scope_key
      AND origin.run_id = (SELECT current.run_id FROM required_reply_obligations current
        JOIN scheduler_runs owner ON owner.id = current.run_id
        WHERE current.source_activation_id = origin.source_activation_id AND current.project_id = origin.project_id
          AND current.agent_id = origin.agent_id AND current.scope_key = origin.scope_key
        ORDER BY owner.rowid DESC LIMIT 1)
    UNION
    SELECT DISTINCT activation.id, origin.id, NULL
    FROM task_wake_candidates activation
    JOIN task_wake_sources source ON source.activation_id = activation.id AND source.source_kind = 'join'
    JOIN coordination_joins dependency ON dependency.id = source.source_id
    JOIN scheduler_runs origin ON origin.id = dependency.origin_run_id
    WHERE activation.kind <> 'required_reply_recovery' AND dependency.owner_agent_id = activation.agent_id
      AND origin.agent_id = activation.agent_id AND origin.project_id = activation.project_id
      AND origin.scope_key = activation.scope_key
    UNION
    SELECT activation.id, origin.run_id, NULL FROM required_reply_obligations origin
    JOIN task_wake_sources source ON source.source_kind = 'task_decision'
      AND source.source_id = origin.blocking_decision_id
    JOIN task_wake_candidates activation ON activation.id = source.activation_id
    WHERE activation.kind <> 'required_reply_recovery' AND origin.agent_id = activation.agent_id
      AND origin.project_id = activation.project_id AND origin.scope_key = activation.scope_key
    )`;
}

/** Match a canonical, still-open worker question to the exact lead wake. */
export function openWorkerQuestionSql(wake: string): string {
  return `(${wake}.kind = 'coordination_question' AND EXISTS (
    SELECT 1 FROM activation_sources source
    JOIN coordination_request_updates question ON question.id = source.source_id AND question.kind = 'question'
    JOIN coordination_requests request ON request.id = question.request_id AND request.open_question_update_id = question.id
    WHERE source.activation_id = ${wake}.id AND source.source_kind = 'request_update'
      AND request.state = 'awaiting_answer' AND request.project_id = ${wake}.project_id
      AND request.requester_agent_id = ${wake}.agent_id AND ${wake}.scope_key = 'conversation:' || request.conversation_id
      AND question.actor_kind = 'agent' AND question.actor_id = request.recipient_agent_id
      AND request.id = json_extract(${wake}.payload_json, '$.requestId')
      AND question.id = json_extract(${wake}.payload_json, '$.inReplyToUpdateId')
      AND NOT EXISTS (SELECT 1 FROM coordination_question_suspensions suspension
        WHERE suspension.question_update_id = question.id AND suspension.state = 'open')
  ))`;
}

export function delegationOriginsForActivation(sqlite: Database.Database, activationId: string): string[] {
  return [...new Set(delegationReplyOrigins(sqlite, activationId).map(origin => origin.runId))];
}

export function delegationReplyOrigins(sqlite: Database.Database, activationId: string) {
  return sqlite.prepare(`${delegationOriginsCte("id=?")}
    SELECT DISTINCT origin_run_id AS runId, reply_source_activation_id AS sourceActivationId FROM delegation_origins`)
    .all(activationId) as Array<{ runId: string; sourceActivationId: string | null }>;
}

/** Fence old source work while the exact successor owns its lease, and keep
 * the fence after submission. A pre-submission failure releases this claim. */
export function interruptedProviderSwitchSourceIds(sqlite:Database.Database,agentId:string,projectId:string,scopeKey:string):string[] {
  return (sqlite.prepare(`
    SELECT DISTINCT old.id FROM activation_sources reference
    JOIN scheduler_run_activations attached ON attached.activation_id=reference.activation_id
    JOIN scheduler_runs successor ON successor.id=attached.run_id
    JOIN scheduler_runs old ON old.id=reference.source_id
      AND old.agent_id=successor.agent_id AND old.project_id=successor.project_id AND old.scope_key=successor.scope_key
      AND old.fencing_token<successor.fencing_token
    WHERE reference.source_kind='interrupted_provider_switch'
      AND successor.agent_id=? AND successor.project_id=? AND successor.scope_key=?
      AND (successor.status IN ('leased','running') OR successor.prompt_injection_state<>'not_injected')
    UNION SELECT old.id FROM provider_context_recovery_requests recovery
      JOIN scheduler_runs old ON old.id=recovery.source_run_id AND old.agent_id=recovery.agent_id
        AND old.project_id=recovery.project_id AND old.scope_key=recovery.scope_key
        AND old.fencing_token=recovery.source_fence AND old.provider_session_id=recovery.provider_session_id
      WHERE recovery.agent_id=? AND recovery.project_id=? AND recovery.scope_key=? AND recovery.state='dismissed'
        AND json_extract(recovery.progress_json,'$.phase')='canonical_reconstructed'
        AND json_type(recovery.progress_json,'$.retiredBrowserReconstruction')='object'
  `).all(agentId,projectId,scopeKey,agentId,projectId,scopeKey) as {id:string}[]).map(row=>row.id);
}

export function wakesInterruptedProviderWork(sqlite:Database.Database,activationId:string,sourceRunIds:ReadonlySet<string>):boolean {
  return sourceRunIds.size!==0 &&
    // A separately reviewed continuation carries its own exact authority.
    !sqlite.prepare("SELECT 1 FROM activation_sources WHERE activation_id=? AND source_kind='reviewed_steering'").get(activationId) &&
    delegationOriginsForActivation(sqlite,activationId).some(id=>sourceRunIds.has(id));
}

/** Bound after structural lineage filtering, never after unrelated inbox rows. */
export function pendingTaskWakeIds(sqlite: Database.Database, input: {
  projectId: string; agentId: string; scopeKey: string; originRunIds: string[]; replyRunId: string;
}): string[] {
  if (!input.originRunIds.length) return [];
  return (sqlite.prepare(`${delegationOriginsCte(`project_id=? AND agent_id=? AND scope_key=?
      AND state IN ('pending','retry_pending')
      AND (kind LIKE 'coordination_%' OR kind='required_reply_recovery' OR kind='human_message')`, true)}
    SELECT DISTINCT wake.id FROM task_wake_candidates wake
    JOIN delegation_origins origin ON origin.activation_id=wake.id
    WHERE origin.origin_run_id IN (SELECT value FROM json_each(?))
      AND (origin.reply_source_activation_id IS NULL OR origin.origin_run_id = ?)
    ORDER BY wake.priority DESC, wake.created_at, wake.selection_rowid LIMIT 64`)
    .all(input.projectId, input.agentId, input.scopeKey, JSON.stringify(input.originRunIds), input.replyRunId) as Array<{ id: string }>).map(row => row.id);
}

/** All Runs carrying the same durable task roots, with exact ownership/scope. */
export function taskOriginRunIds(sqlite: Database.Database, runId: string): string[] {
  return (sqlite.prepare(`SELECT id FROM scheduler_runs WHERE id = ?
    UNION SELECT origin.run_id FROM required_reply_obligations current
    JOIN required_reply_obligations origin ON origin.source_activation_id = current.source_activation_id
      AND origin.agent_id = current.agent_id AND origin.project_id = current.project_id
      AND origin.scope_key = current.scope_key
    WHERE current.run_id = ? AND current.delivery_phase = 'final'`)
    .all(runId, runId) as Array<{ id: string }>).map(r => r.id);
}

export function runOwnsAwaitedDelegation(sqlite: Database.Database, runId: string): boolean {
  return Boolean(sqlite.prepare(`SELECT 1 FROM coordination_joins WHERE origin_run_id = ?
    UNION ALL SELECT 1 FROM coordination_requests WHERE origin_run_id = ?
      AND COALESCE(json_extract(payload_json, '$.completionMode'), '') <> 'record' LIMIT 1`)
    .get(runId, runId));
}

/** Replies remain interim while any delegation for this exact authored root
 * is outstanding. Roots survive transfer across Runs without widening scope. */
export function hasOutstandingDelegation(sqlite: Database.Database, input: {
  sourceActivationId: string; projectId: string; agentId: string; scopeKey: string; runId: string;
}): boolean {
  return Boolean(sqlite.prepare(`
    SELECT 1 FROM required_reply_obligations origin
    WHERE origin.source_activation_id = ? AND origin.project_id = ?
      AND origin.agent_id = ? AND origin.scope_key = ? AND (
        EXISTS (SELECT 1 FROM coordination_requests request
          WHERE request.origin_run_id = origin.run_id AND request.requester_agent_id = origin.agent_id
            AND request.project_id = origin.project_id
            AND COALESCE(json_extract(request.payload_json, '$.completionMode'), '') <> 'record'
            AND request.state NOT IN (SELECT value FROM json_each(?)))
        OR EXISTS (SELECT 1 FROM coordination_joins dependency
          WHERE dependency.origin_run_id = origin.run_id AND dependency.owner_agent_id = origin.agent_id
            AND dependency.project_id = origin.project_id AND dependency.state = 'open')
        OR EXISTS (SELECT 1 FROM agent_activations wake
          JOIN activation_sources source ON source.activation_id = wake.id
          WHERE wake.agent_id = origin.agent_id AND wake.project_id = origin.project_id
            AND wake.scope_key = origin.scope_key AND wake.state IN ('pending','retry_pending','attached')
            AND NOT EXISTS (SELECT 1 FROM scheduler_run_activations attached
              WHERE attached.activation_id = wake.id AND attached.run_id = ?)
            AND ((source.source_kind = 'join' AND EXISTS (SELECT 1 FROM coordination_joins dependency
              WHERE dependency.id = source.source_id AND dependency.origin_run_id = origin.run_id))
              OR (source.source_kind IN ('request','request_update') AND EXISTS (
                SELECT 1 FROM coordination_requests request WHERE request.origin_run_id = origin.run_id
                  AND request.requester_agent_id = origin.agent_id
                  AND (request.id = source.source_id OR EXISTS (SELECT 1 FROM coordination_request_updates update_record
                    WHERE update_record.id = source.source_id AND update_record.request_id = request.id)))))
        )
      ) LIMIT 1
  `).get(input.sourceActivationId, input.projectId, input.agentId, input.scopeKey,
    JSON.stringify([...TERMINAL_REQUEST_STATES]), input.runId));
}
