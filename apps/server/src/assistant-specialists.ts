import { createHash } from "node:crypto";
import { AgentWorkingCopyUnavailableError, assistantWorkerAvailable, resolveAgentWorkingCopy, type AgentStore, type CapabilityPolicyStore } from "@ponderosa/agents";
import type { AgentDto, AssistantTaskOwner, CommunicationEvent } from "@ponderosa/core";

export type AssignmentRuntime = {engine: string; model?: string; effort?: string; speed?: string};

export function specialistScope(
  store: AgentStore, owner: AssistantTaskOwner, runtime: AssignmentRuntime,
  restricted: readonly string[], source?: CommunicationEvent,
): string | undefined {
  // Document and attachment grants belong to an exact assignment, so these
  // workers are never admitted to the generic text-assignment pool.
  if (source?.document || source?.attachments?.length || source?.artifactIds?.length) return;
  const project = store.getProject(owner.projectId);
  const chat = store.getConversation(owner.conversationId);
  if (!project || !chat || chat.archivedAt || chat.archivePending || chat.executionId) return;
  return createHash("sha256").update(JSON.stringify([owner.projectId, owner.conversationId, owner.agentId, chat.branchId ?? null,
    chat.workingDirectory ?? project.hostPath, runtime.engine, runtime.model ?? null,
    runtime.effort ?? null, runtime.speed ?? null, [...restricted].sort()])).digest("hex");
}

export function assistantAssignmentWorkerHold(
  store: AgentStore, owner: AssistantTaskOwner, runtime: AssignmentRuntime, worker: AgentDto,
  hasPendingDecision: (agentId: string) => boolean,
): string | undefined {
  if (worker.projectId !== owner.projectId || worker.conversationId !== owner.conversationId ||
      worker.managerAgentId !== owner.agentId) return "Restore the saved worker to this Assistant’s Chat";
  if (worker.activeEngine !== runtime.engine || worker.model !== runtime.model ||
      worker.effort !== runtime.effort || worker.speed !== runtime.speed) return "Restore the saved worker’s provider settings";
  const project = store.getProject(owner.projectId);
  const workspaceHold = "Restore the saved worker’s shared workspace";
  if (!project || worker.workingCopyChange || worker.workingCopy.mode !== "shared") return workspaceHold;
  try {
    resolveAgentWorkingCopy(worker,project);
  } catch (error) {
    if (error instanceof AgentWorkingCopyUnavailableError) return workspaceHold;
    throw error;
  }
  if (!assistantWorkerAvailable(store.sqlite,worker) || hasPendingDecision(worker.id)) return "The saved worker to become available";
}

export function selectAssistantSpecialist(
  store: AgentStore, policies: CapabilityPolicyStore, owner: AssistantTaskOwner,
  runtime: AssignmentRuntime, restricted: readonly string[], scope: string,
  hasPendingDecision: (agentId: string) => boolean,
): AgentDto | undefined {
  // Use the creation Request and its operator receipt for provenance. The
  // current reporting tree, names, and JSON written by Agents grant nothing.
  const eligible = store.sqlite.prepare(`
    SELECT worker.id
    FROM agents worker
    JOIN coordination_requests opening ON opening.id=worker.creation_idempotency_key
      AND opening.recipient_agent_id=worker.id AND opening.requester_agent_id=@owner
      AND opening.project_id=worker.project_id AND opening.conversation_id=worker.conversation_id
    JOIN coordination_idempotency receipt ON receipt.project_id=opening.project_id
      AND receipt.actor_scope='user:local-operator' AND receipt.operation='coordinate'
      AND receipt.idempotency_key=opening.id AND json_extract(receipt.result_json,'$.requestIds[0]')=opening.id
    WHERE worker.manager_agent_id=@owner AND worker.project_id=@project AND worker.conversation_id=@chat
      AND worker.deleted_at IS NULL AND worker.active_engine=@engine AND worker.model IS @model
      AND worker.effort IS @effort AND worker.speed IS @speed AND opening.state='completed'
      AND opening.id='assistant-assignment:' || json_extract(opening.payload_json,'$.assistantTaskId')
      AND json_extract(opening.payload_json,'$.specialistScope')=@scope
      AND NOT EXISTS (
        SELECT 1 FROM coordination_requests owned
        JOIN assistant_tasks task ON task.id=json_extract(owned.payload_json,'$.assistantTaskId')
          AND task.agent_id=@owner AND task.project_id=@project AND task.conversation_id=@chat
        WHERE owned.recipient_agent_id=worker.id AND owned.requester_agent_id=@owner
          AND owned.id='assistant-assignment:' || task.id AND task.state NOT IN ('completed','cancelled')
      )
    ORDER BY worker.created_at,worker.id
  `).all({owner:owner.agentId,project:owner.projectId,chat:owner.conversationId,scope,
    engine:runtime.engine,model:runtime.model??null,effort:runtime.effort??null,speed:runtime.speed??null}) as {id:string}[];
  // Worker availability already fences owned rollovers. Unbound handoff notes
  // are historical and do not own another assignment.
  for (const {id} of eligible) {
    const worker = store.getAgent(id);
    if (!worker || worker.role || worker.presetSnapshot || worker.importedFrom || worker.importedHistoryCount ||
        worker.managementPermissions.allowAutomaticDescendantDeletion ||
        worker.managementPermissions.allowAutomaticDescendantReorganization ||
        assistantAssignmentWorkerHold(store,owner,runtime,worker,hasPendingDecision)) continue;
    if (JSON.stringify([...policies.resolveForAgent(id).restrictedCapabilityIds].sort()) !== JSON.stringify([...restricted].sort())) continue;
    return worker;
  }
}

const assistantRequestAuthority = `
  (receipt.actor_scope='user:local-operator' AND (
    request.id='assistant-assignment:' || json_extract(request.payload_json,'$.assistantTaskId')
    OR request.id='assistant-correction:' || json_extract(request.payload_json,'$.assistantCorrectionSource')
  )) OR (receipt.actor_scope='agent:' || request.requester_agent_id
    AND (request.id GLOB 'assistant-correction-review:*' OR request.id GLOB 'assistant-correction-rework:*'))
`;

const requestReceipt = `
  JOIN coordination_idempotency receipt ON receipt.project_id=request.project_id
    AND receipt.operation='coordinate' AND receipt.idempotency_key=request.id
    AND json_extract(receipt.result_json,'$.requestIds[0]')=request.id
`;

/** A session snapshot proves its generation. Its submitted injections prove
 * which work actually entered it, including later turns and live steering. */
function retainedTaskSession(store: AgentStore, agent: AgentDto, runId: string, requesterId: string, taskId: string): boolean {
  const sessionId = store.resumeSessionId(agent.id);
  const origin = sessionId && store.providerSessionOriginRunId(agent.id,sessionId);
  if (!origin || !store.acceptedProviderSessionInput(agent.id)) return false;
  const manifest = store.getProviderInput(origin)?.sourceManifest;
  if (manifest?.schemaVersion !== 3 || manifest.sources.some(source =>
    (source.kind==="history_message" && source.communicationIntent!=="broadcast") ||
    source.kind==="continuation_handoff" || source.kind==="pause_checkpoint")) return false;
  return Boolean(store.sqlite.prepare(`
    WITH submitted_runs AS (
      SELECT run.id,run.status,run.provider_session_id,run.scope_key FROM scheduler_runs run
      WHERE run.agent_id=@agent AND run.fencing_token >= (SELECT fencing_token FROM scheduler_runs WHERE id=@origin)
        AND run.fencing_token < (SELECT fencing_token FROM scheduler_runs WHERE id=@run)
        AND (run.provider_session_id=@session OR run.provider_session_id IS NULL)
        AND (run.prompt_injection_state<>'not_injected' OR EXISTS (
          SELECT 1 FROM scheduler_prompt_injections injection WHERE injection.run_id=run.id AND injection.submitted_at IS NOT NULL
        ))
      ORDER BY run.fencing_token LIMIT 65
    )
    SELECT 1 WHERE (SELECT COUNT(*) FROM submitted_runs) BETWEEN 1 AND 64
      AND (SELECT COUNT(*) FROM scheduler_run_activations WHERE run_id=@run)=1
      AND NOT EXISTS (
        SELECT 1 FROM submitted_runs run
        WHERE run.status<>'completed' OR run.provider_session_id IS NOT @session OR run.scope_key<>@scope
          OR NOT EXISTS (SELECT 1 FROM scheduler_prompt_injections injection WHERE injection.run_id=run.id
                        AND injection.kind='turn' AND injection.state='acknowledged')
          OR EXISTS (
            SELECT 1 FROM scheduler_prompt_injections injection
            WHERE injection.run_id=run.id AND injection.submitted_at IS NOT NULL
              AND (injection.state<>'acknowledged' OR json_array_length(injection.activation_ids_json)=0 OR EXISTS (
                SELECT 1 FROM json_each(injection.activation_ids_json) member
                WHERE NOT EXISTS (
                  SELECT 1 FROM scheduler_run_activations attached
                  JOIN agent_activations activation ON activation.id=attached.activation_id AND activation.kind='coordination_request'
                  JOIN activation_sources source ON source.activation_id=activation.id AND source.source_kind='request'
                  JOIN coordination_requests request ON request.id=source.source_id
                  ${requestReceipt}
                  WHERE attached.run_id=run.id AND attached.activation_id=member.value AND request.recipient_agent_id=@agent
                    AND request.project_id=@project AND request.conversation_id=@chat AND request.requester_agent_id=@requester
                    AND json_extract(request.payload_json,'$.assistantTaskId')=@task AND (${assistantRequestAuthority})
                )
              ))
          )
      )
  `).get({agent:agent.id,project:agent.projectId,chat:agent.conversationId,scope:`conversation:${agent.conversationId}`,
    session:sessionId,origin,run:runId,requester:requesterId,task:taskId}));
}

/** Prove a separate Assistant task boundary from the exact attached Request. */
export function freshAssistantSpecialistAssignment(store: AgentStore, agent: AgentDto, runId: string): boolean {
  const request = store.sqlite.prepare(`
    SELECT request.id,request.requester_agent_id requesterId,activation.dispatch_policy dispatchPolicy,
      json_extract(request.payload_json,'$.assistantTaskId') taskId
    FROM scheduler_run_activations attached
    JOIN agent_activations activation ON activation.id=attached.activation_id AND activation.kind='coordination_request'
    JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
    JOIN coordination_requests request ON request.id=source.source_id
    ${requestReceipt}
    WHERE attached.run_id=? AND request.recipient_agent_id=? AND request.project_id=? AND request.conversation_id=?
      AND (${assistantRequestAuthority})
    ORDER BY CASE WHEN activation.dispatch_policy='next_run' THEN 0 ELSE 1 END, request.id
    LIMIT 1
  `).get(runId,agent.id,agent.projectId,agent.conversationId) as
    {id:string;requesterId:string;dispatchPolicy:string;taskId:string|null} | undefined;
  if (!request) return false;
  if (request.id.startsWith("assistant-assignment:") && request.requesterId !== agent.managerAgentId) {
    throw new Error("The assigned specialist is no longer owned by this Assistant.");
  }
  // Long generations without a bounded proof restart through the native fresh path.
  return request.dispatchPolicy==="next_run" || !request.taskId ||
    !retainedTaskSession(store,agent,runId,request.requesterId,request.taskId);
}
