import { BRANCH_FINISHED_STATES, TERMINAL_REQUEST_STATES, ownedChatPath, projectAgentPath, type AssistantTask, type AssistantTaskOwner, type AssistantTaskResultReference } from "@ponderosa/core";
import type { AgentStore, AssistantTaskStore, CoordinationV3Store } from "@ponderosa/agents";
import { requestUpdateCommunicationEventId } from "./request-update-communication.js";

export const executionResultKey = (executionId: string, versionId: string, state: string) =>
  `execution:${executionId}:${versionId}:${state}`;

export const requestResultKey = (requestId: string, version: number) => `request:${requestId}:${version}`;

export function reportedAssistantResult(store: AgentStore, speaker: string, key: string): string | undefined {
  const saved = store.sqlite.prepare("SELECT communication_id id FROM assistant_report_sources WHERE speaker_agent_id=? AND source_key=?")
    .get(speaker, key) as { id: string } | undefined;
  return saved?.id;
}

export function verifiedAssistantTaskResult(store: AgentStore, tasks: AssistantTaskStore, task: AssistantTask):
  {key: string; reference: AssistantTaskResultReference; already?: string} | undefined {
  const verification = task.resultVerification;
  const key = verification && tasks.verifiedResultKey(task);
  if (!key || !verification) return;
  return {key, reference:{taskId:task.id,receipt:String(verification.receiptId ?? verification.revision)},
    already:reportedAssistantResult(store,task.agentId,key)};
}

/** Use in the same SQLite transaction as the canonical delivery. */
export function recordAssistantResult(store: AgentStore, speaker: string, key: string, communicationId: string, at: string): void {
  store.sqlite.prepare("INSERT INTO assistant_report_sources VALUES(?,?,?,?)").run(speaker, key, communicationId, at);
}

export function assistantTaskReceiptPath(taskId: string, receipt: string): string {
  return `/api/branches/assistant/tasks/${encodeURIComponent(taskId)}/receipts/${encodeURIComponent(receipt)}`;
}

export function assistantTaskResultCoverage(task: AssistantTask, key: string) {
  return {taskId:task.id, resultKey:key, sourceEventId:task.communicationEventId,
    verifiedRevision:task.resultVerification!.revision, instructionRevision:task.corrections?.at(-1)?.revision ?? task.instructionRevision ?? 1, sources:task.resultVerification!.sources, result:task.result!};
}

export function commitAssistantTaskResult(store: AgentStore, coordination: CoordinationV3Store,
  task: AssistantTask, key: string, communicationId: string, at: string,
  runAuthorization: Parameters<CoordinationV3Store["requireCurrentPromptInjection"]>[0], steeringInjectionId: string | null): void {
  const existing = reportedAssistantResult(store,task.agentId,key);
  if (existing && existing !== communicationId) throw Error("The verified result already has a canonical publication");
  if (!existing) recordAssistantResult(store,task.agentId,key,communicationId,at);

  // A milestone can be published before the whole task is ready. Only a
  // verified follow-through result with settled native dependencies answers it.
  const correction = task.corrections?.at(-1);
  const watches = task.watches.filter(({event,commitment,target}) => event === 'terminal' && commitment === 'follow_through' &&
    (target.kind === 'execution' || (target.kind === 'request' &&
      (!correction || target.id === correction.requestId) && !coordination.getRequest(target.id)?.recoverySuccessorRequestId)));
  const sources = task.resultVerification!.sources;
  if (!watches.some(({target}) => target.kind === 'execution'
    ? sources.includes(executionResultKey(target.id,target.versionId,'completed'))
    : target.kind === 'request' && sources.includes(requestResultKey(target.id,coordination.getRequest(target.id)?.version ?? -1)))) return;
  if (watches.some(({target}) => {
    if (target.kind === 'request') {
      const request = coordination.getRequest(target.id);
      return !request || !TERMINAL_REQUEST_STATES.has(request.state);
    }
    if (target.kind !== 'execution') return true;
    const execution = store.sqlite.prepare('SELECT state FROM branch_executions WHERE id=? AND branch_id=? AND version_id=?')
      .get(target.id,target.branchId,target.versionId) as {state:string} | undefined;
    return !BRANCH_FINISHED_STATES.some(state=>state===execution?.state);
  })) return;
  coordination.settleVerifiedAssistantReply({
    runAuthorization,steeringInjectionId,projectId:task.projectId,conversationId:task.conversationId,
    sourceEventId:task.communicationEventId,communicationId,
  },at);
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
  owner: AssistantTaskOwner, requestId: string, version: number, text: string): {key: string; task?: AssistantTask} {
  const sourceKey = requestResultKey(requestId,version);
  const watched = store.sqlite.prepare(`SELECT DISTINCT task.id FROM assistant_task_watches watch
    JOIN assistant_tasks task ON task.id=watch.task_id
    WHERE watch.target_kind='request' AND watch.target_id=? AND task.agent_id=? AND task.project_id=? AND task.conversation_id=?
      AND json_extract(watch.input_json,'$.event')='terminal'`)
    .all(requestId,owner.agentId,owner.projectId,owner.conversationId) as Array<{id:string}>;
  if (!watched.length) return {key:sourceKey};
  if (watched.length === 1) {
    const task = tasks?.get(owner,watched[0]!.id);
    const verified = task && tasks?.verifiedResultKey(task,sourceKey);
    if (!verified || !task) throw Error("No current verified Task result matches this Request. Reload the Task and verify its current evidence.");
    if (task.result === text) return {key:verified,task};
  }
  throw Error("For an editorial or combined Task report, load each Task with ponderosa_assistant_task get and copy taskResultRef into taskResults. terminalResults requires an exact saved result.");
}

export function assistantWorkLink(chat: {id: string; projectId: string; branchId?: string | null; executionId?: string | null},
  agentId: string, focus: string): string {
  return ownedChatPath(chat, projectAgentPath(chat.projectId, agentId) + "?" +
    new URLSearchParams({ view: "technical", focus }));
}

export { assistantTaskTitle as assistantProjectTitle } from "@ponderosa/core";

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
