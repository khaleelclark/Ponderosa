import type { AgentStore, CoordinationV3Store } from "@ponderosa/agents";
import type { ReplyStreamCorrelation, VoiceReplySnapshot } from "@ponderosa/core";

/** Read the original publication after a lost or malformed response. This
 * lookup can acknowledge an effect but has no authority to repeat it. */
export function committedTextReply(store: AgentStore, coordination: CoordinationV3Store, snapshot: VoiceReplySnapshot) {
  const { publication, streamId, messageId, runId, fence, steeringInjectionId, projectId, conversationId, agentId } = snapshot;
  const exact = (binding?: ReplyStreamCorrelation) => binding?.streamId === streamId && binding.sourceId === messageId &&
    binding.runId === runId && binding.fence === fence && binding.steeringInjectionId === steeringInjectionId;
  if (publication?.kind === "request_update") {
    const updates = coordination.requestLifecycleDetails({ projectId, conversationId, recordId: publication.requestId })?.updates;
    const update = updates?.find(row => row.actorKind === "agent" && row.actorId === agentId && row.kind === publication.updateKind && exact(row.replyStream));
    return update ? { at: update.createdAt, updateId: update.id } : undefined;
  }
  if (publication?.kind !== "message") return;
  const intent = publication.intent === "direct_to_user" ? "user_dm" : publication.intent;
  // The sender/run/intent/Chat prefix uses the existing public-reply index.
  const rows = store.sqlite.prepare(
    "SELECT id,created_at at FROM runtime_communications " +
    "WHERE project_id=? AND json_extract(sender_json,'$.agentId')=? AND json_extract(sender_json,'$.executionId')=? " +
    "AND intent=? AND json_extract(payload_json,'$.communication.conversationId')=? " +
    "AND json_extract(payload_json,'$.communication.replyStream.streamId')=? " +
    "AND json_extract(payload_json,'$.communication.replyStream.sourceId')=? " +
    "AND json_extract(payload_json,'$.communication.replyStream.runId')=? " +
    "AND json_extract(payload_json,'$.communication.replyStream.fence')=? " +
    "AND json_extract(payload_json,'$.communication.replyStream.steeringInjectionId') IS ? LIMIT 2",
  ).all(projectId, agentId, runId, intent, conversationId, streamId, messageId, runId, fence, steeringInjectionId ?? null) as { id: string; at: string }[];
  const row = rows.length === 1 ? rows[0] : undefined;
  return row ? { at: row.at, eventId: row.id } : undefined;
}
