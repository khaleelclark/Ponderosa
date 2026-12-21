import type { AgentStore } from "@ponderosa/agents";
import type { CoordinationRequestUpdateDto } from "@ponderosa/core";

/** Retain the exact Run-relative receipt without forwarding its publication fence. */
export function acknowledgedInputSequence(
  db: AgentStore["sqlite"], runId: string, injectionId: string | undefined,
): number | undefined {
  if (!injectionId) return undefined;
  return (db.prepare(`
    SELECT sequence FROM scheduler_prompt_injections
    WHERE id = ? AND run_id = ? AND state = 'acknowledged'
  `).get(injectionId, runId) as { sequence: number } | undefined)?.sequence;
}

/** Operator-only proof of the two explicit deliveries behind an ordinary result. */
export function requestSteeringEvidence(
  db: AgentStore["sqlite"],
  projectId: string,
  requestId: string,
  updateId: string,
): CoordinationRequestUpdateDto["steeringEvidence"] {
  const rows = db.prepare(`
    SELECT json_extract(human.payload_json, '$.communication.eventId') AS instructionId,
      peer.id AS forwardingId,
      json_extract(human.payload_json, '$.communication.text') AS instruction,
      json_extract(peer.payload_json, '$.communication.text') AS forwarding,
      lead_input.acknowledged_at AS leadAcknowledgedAt,
      worker_input.acknowledged_at AS workerAcknowledgedAt
    FROM coordination_request_updates result
    JOIN coordination_requests request ON request.id = result.request_id
    JOIN scheduler_prompt_injections worker_input
      ON worker_input.run_id = json_extract(result.payload_json, '$.executionId')
      AND worker_input.sequence = json_extract(result.payload_json, '$.acknowledgedInputSequence')
      AND worker_input.kind = 'steer' AND worker_input.state = 'acknowledged'
      AND worker_input.acknowledged_at <= result.created_at
    JOIN scheduler_runs worker ON worker.id = worker_input.run_id
      AND worker.project_id = request.project_id AND worker.agent_id = request.recipient_agent_id
      AND worker.scope_key = 'conversation:' || request.conversation_id
    JOIN json_each(worker_input.activation_ids_json) worker_member
    JOIN agent_activations worker_delivery ON worker_delivery.id = worker_member.value
      AND worker_delivery.project_id = worker.project_id AND worker_delivery.agent_id = worker.agent_id
      AND worker_delivery.scope_key = worker.scope_key
    JOIN activation_sources worker_source ON worker_source.activation_id = worker_delivery.id
      AND worker_source.source_kind = 'communication'
    JOIN runtime_communications peer ON peer.id = worker_source.source_id
      AND peer.project_id = request.project_id AND peer.intent = 'collaboration'
      AND json_extract(peer.sender_json, '$.kind') = 'agent'
      AND json_extract(peer.sender_json, '$.agentId') = request.requester_agent_id
      AND json_extract(peer.payload_json, '$.communication.conversationId') = request.conversation_id
      AND EXISTS (SELECT 1 FROM json_each(peer.audience_json, '$.agentIds') WHERE value = worker.agent_id)
    JOIN scheduler_prompt_injections lead_input
      ON lead_input.run_id = json_extract(peer.sender_json, '$.executionId')
      AND lead_input.sequence = json_extract(peer.payload_json, '$.acknowledgedInputSequence')
      AND lead_input.state = 'acknowledged' AND lead_input.acknowledged_at <= peer.created_at
    JOIN scheduler_runs lead ON lead.id = lead_input.run_id
      AND lead.project_id = request.project_id AND lead.agent_id = request.requester_agent_id
      AND lead.scope_key = worker.scope_key
    JOIN json_each(lead_input.activation_ids_json) lead_member
    JOIN agent_activations lead_delivery ON lead_delivery.id = lead_member.value
      AND lead_delivery.project_id = lead.project_id AND lead_delivery.agent_id = lead.agent_id
      AND lead_delivery.scope_key = lead.scope_key
    JOIN activation_sources lead_source ON lead_source.activation_id = lead_delivery.id
      AND lead_source.source_kind = 'communication'
    JOIN runtime_communications human ON human.id = lead_source.source_id
      AND human.project_id = request.project_id AND human.intent = 'user_dm'
      AND json_extract(human.sender_json, '$.kind') = 'user'
      AND json_extract(human.payload_json, '$.communication.conversationId') = request.conversation_id
      AND json_extract(human.audience_json, '$.kind') = 'user_agent'
      AND json_extract(human.audience_json, '$.agentId') = lead.agent_id
    WHERE result.id = ? AND request.id = ? AND request.project_id = ?
      AND result.actor_kind = 'agent' AND result.actor_id = request.recipient_agent_id
      AND result.kind IN ('completed', 'blocked', 'failed')
    LIMIT 2
  `).all(updateId, requestId, projectId) as NonNullable<CoordinationRequestUpdateDto["steeringEvidence"]>[];
  if (rows.length !== 1) return undefined;
  const row = rows[0]!;
  if (typeof row.instruction !== "string" || typeof row.forwarding !== "string") return undefined;
  const preview = (text: string) => text.length > 900 ? `${text.slice(0, 900)}…` : text;
  return { ...row, instruction: preview(row.instruction), forwarding: preview(row.forwarding) };
}
