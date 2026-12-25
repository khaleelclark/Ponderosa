import { CapabilityPolicyStore, type AgentStore } from "@ponderosa/agents";
import { CAPABILITY_IDS, type AgentDto, type CommunicationEvent } from "@ponderosa/core";

/** Prove delegation from the exact Request attached to this worker Run. */
export function assistantAssignmentSource(store: Pick<AgentStore, "sqlite" | "getCommunicationEvent">, agent: AgentDto, runId: string) {
  const row = store.sqlite.prepare(`
    SELECT task.communication_id eventId, c.payload_json payload, task.state taskState, request.state requestState,
      task.agent_id managerId, json_type(request.payload_json,'$.assistantTaskInstruction')='text' coordinatorBound
    FROM scheduler_run_activations attached
    JOIN agent_activations opening ON opening.id=attached.activation_id AND opening.kind='coordination_request'
    JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
    JOIN coordination_requests request ON request.id=source.source_id
    JOIN assistant_tasks task ON request.id='assistant-assignment:'||task.id AND request.communication_event_id=task.communication_id
      AND task.agent_id=request.requester_agent_id AND task.project_id=request.project_id AND task.conversation_id=request.conversation_id
    JOIN runtime_communications c ON c.id='dispatch:'||task.communication_id||':'||task.agent_id AND c.project_id=task.project_id
    WHERE attached.run_id=? AND request.recipient_agent_id=? AND task.project_id=? AND task.conversation_id=?
      AND json_extract(c.payload_json,'$.assistantAssignment')=task.agent_id LIMIT 1
  `).get(runId, agent.id, agent.projectId, agent.conversationId) as {eventId:string; payload:string; taskState:string; requestState:string; managerId:string;coordinatorBound:number|null} | undefined;
  if (!row) return;
  const coordinatorBound = row.coordinatorBound === 1;
  if (row.managerId !== agent.managerAgentId || !['open','waiting'].includes(row.taskState) ||
      !['open','in_progress','waiting_dependency'].includes(row.requestState)) return {authorized:false as const,coordinatorBound};
  const policies = new CapabilityPolicyStore(store.sqlite);
  const managerRestrictions = policies.resolveForAgent(agent.managerAgentId).restrictedCapabilityIds;
  if (policies.resolveForAgent(agent.id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead) ||
      [CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.managedAgentCreate].some(id =>
        managerRestrictions.includes(id))) return {authorized:false as const,coordinatorBound};
  const communication: CommunicationEvent | undefined = store.getCommunicationEvent(agent.projectId, row.eventId);
  if (communication?.conversationId !== agent.conversationId || communication?.sender.kind !== "user" ||
      communication.audience.kind !== "user_agent" || communication.audience.agentId !== agent.managerAgentId) return {authorized:false as const,coordinatorBound};
  type Selection = {engine: string; model?: string; effort?: string; speed?: string};
  const {dispatch,assistantIdleSelection,assistantForegroundSelection} = JSON.parse(row.payload) as {
    dispatch?:Selection; assistantIdleSelection?:Selection; assistantForegroundSelection?:Selection;
  };
  const runtime = assistantIdleSelection ?? assistantForegroundSelection ?? dispatch;
  if (typeof runtime?.engine !== "string") return {authorized:false as const,coordinatorBound};
  return {authorized:true as const, communication, runtime, coordinatorBound};
}
