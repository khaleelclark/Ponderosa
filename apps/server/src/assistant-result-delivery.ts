import { ownedChatPath, projectAgentPath, type AssistantTaskOwner } from "@ponderosa/core";
import type { AgentStore, AssistantTaskStore } from "@ponderosa/agents";
import { requestUpdateCommunicationEventId } from "./request-update-communication.js";

export const executionResultKey = (executionId: string, versionId: string, state: string) =>
  `execution:${executionId}:${versionId}:${state}`;

export const requestResultKey = (requestId: string, version: number) => `request:${requestId}:${version}`;

export function reportedAssistantResult(store: AgentStore, speaker: string, key: string): string | undefined {
  const saved = store.sqlite.prepare("SELECT communication_id id FROM assistant_report_sources WHERE speaker_agent_id=? AND source_key=?")
    .get(speaker, key) as { id: string } | undefined;
  return saved?.id;
}

/** Use in the same SQLite transaction as the canonical delivery. */
export function recordAssistantResult(store: AgentStore, speaker: string, key: string, communicationId: string, at: string): void {
  store.sqlite.prepare("INSERT INTO assistant_report_sources VALUES(?,?,?,?)").run(speaker, key, communicationId, at);
}

/** A watched Request keeps its native handoff in the trace while Josh publishes the milestone. */
export function assistantEditorialRequest(store: AgentStore, speaker: string, requestId: string):
  {title: string} | undefined {
  return store.sqlite.prepare(`SELECT json_extract(task.details_json,'$.outcome') title
    FROM assistant_task_watches watch
    JOIN assistant_tasks task ON task.id=watch.task_id
    WHERE watch.target_kind='request' AND watch.target_id=? AND task.agent_id=?
      AND json_extract(watch.input_json,'$.event')='terminal'
    ORDER BY task.id LIMIT 1`).get(requestId, speaker) as {title: string} | undefined;
}

/** Watched Requests can be linked in a final reply only with its exact saved result. */
export function assistantRequestDeliveryKey(store: AgentStore, tasks: AssistantTaskStore | undefined,
  owner: AssistantTaskOwner, requestId: string, version: number, text: string): string {
  const sourceKey = requestResultKey(requestId,version);
  const watched = store.sqlite.prepare(`SELECT DISTINCT task.id FROM assistant_task_watches watch
    JOIN assistant_tasks task ON task.id=watch.task_id
    WHERE watch.target_kind='request' AND watch.target_id=? AND task.agent_id=? AND task.project_id=? AND task.conversation_id=?
      AND json_extract(watch.input_json,'$.event')='terminal'`)
    .all(requestId,owner.agentId,owner.projectId,owner.conversationId) as Array<{id:string}>;
  if (!watched.length) return sourceKey;
  if (watched.length === 1) {
    const task = tasks?.get(owner,watched[0]!.id);
    const verified = task?.result === text && tasks?.verifiedResultKey(task,sourceKey);
    if (verified) return verified;
  }
  throw Error("Record the verified current task revision and publish its exact saved result.");
}

export function assistantWorkLink(chat: {id: string; projectId: string; branchId?: string | null; executionId?: string | null},
  agentId: string, focus: string): string {
  return ownedChatPath(chat, projectAgentPath(chat.projectId, agentId) + "?" +
    new URLSearchParams({ view: "technical", focus }));
}

export function assistantProjectTitle(outcome: string): string {
  return outcome.trim().split(/\r?\n/u, 1)[0]!.slice(0, 96);
}

export function requestResultVersion(store: AgentStore, requestId: string, version: number) {
  return store.sqlite.prepare(`SELECT r.project_id projectId,r.conversation_id chatId,r.requester_agent_id requesterId,
    r.recipient_agent_id agentId,u.id updateId,u.created_at createdAt,u.kind,
    json_extract(u.payload_json,'$.text') text,json_extract(u.payload_json,'$.artifactId') artifactId,
    r.communication_event_id sourceId
    FROM assistant_status_sources s JOIN coordination_requests r ON r.id=s.source_id
    JOIN coordination_request_updates u ON u.request_id=r.id AND u.resulting_version=s.source_version
      AND u.actor_kind='agent' AND u.actor_id=r.recipient_agent_id
    WHERE s.source_key=? AND r.version=u.resulting_version AND u.kind IN ('completed','blocked','failed')`)
    .get(requestResultKey(requestId, version)) as {
      projectId: string; chatId: string | null; requesterId: string | null; agentId: string;
      updateId: string; createdAt: string; kind: string; text: string | null; artifactId: string | null; sourceId: string | null;
    } | undefined;
}

/** Older releases projected native handoffs before the shared ledger existed. */
export function previouslyProjectedRequestResult(store: AgentStore, speaker: string, key: string): string | undefined {
  const row = store.sqlite.prepare(`SELECT s.project_id projectId,s.source_id requestId,u.id updateId
    FROM assistant_status_sources s JOIN coordination_requests r ON r.id=s.source_id
    JOIN coordination_request_updates u ON u.request_id=r.id AND u.resulting_version=s.source_version
      AND u.actor_kind='agent' AND u.actor_id=r.recipient_agent_id
    WHERE s.source_key=? AND s.kind='request' AND r.requester_agent_id=?
      AND u.kind IN ('completed','blocked','failed')`).get(key, speaker) as {
        projectId: string; requestId: string; updateId: string;
      } | undefined;
  if (!row || assistantEditorialRequest(store, speaker, row.requestId)) return;
  const id = requestUpdateCommunicationEventId(row.projectId, row.requestId, row.updateId);
  return store.getCommunicationProjection(row.projectId, id, "direct_agent_audit", speaker)?.message?.sequence !== undefined
    ? id : undefined;
}
