import { CapabilityPolicyStore, stableJson, withSourceMutation, type AgentStore, type CoordinationV3Store, type WorkspaceStore } from "@ponderosa/agents";
import { CAPABILITY_IDS, PONDEROSA_ASSISTANT_TASK_TOOL, PONDEROSA_BRANCHES_TOOL,
  PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL, type DecisionDto } from "@ponderosa/core";
import type { OutputAgentApps } from "./output-agent-apps.js";
import { activeChatResourceOwner } from "./branch-resource-owner.js";
import { decisionPayloadError } from "./decision-payload.js";
import { assistantChatDeletionBatchPrefix, type registerChatDeletionBatches } from "./routes/chat-deletion-batches.js";

type Approval = Extract<NonNullable<DecisionDto["approvalScope"]>, { kind: "assistant_chat_deletion" }>;
const refusal = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const batchId = (id: string) => assistantChatDeletionBatchPrefix + id;
const reviewLabel = (value: string) => value.replace(/[\s\p{Cf}]+/gu, " ").replace(/[\\`*_[\]{}<>!#|~]/gu, "\\$&");

export function createAssistantChatDeletion(options: {
  store: AgentStore;
  workspace: WorkspaceStore;
  outputApps: Pick<OutputAgentApps, "status">;
  batches: ReturnType<typeof registerChatDeletionBatches>;
  publishWorkspaceSince(cursor: number): void;
  report(error: unknown): void;
}) {
  const { store, workspace, outputApps, batches } = options;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const openRequests = store.sqlite.prepare(
    "SELECT id FROM coordination_requests WHERE conversation_id=? AND terminal_at IS NULL ORDER BY id LIMIT 101");
  const affectedAgents = store.sqlite.prepare(
    "SELECT id, title FROM agents WHERE conversation_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id LIMIT 101");
  const archive = store.sqlite.prepare("SELECT 1 FROM chat_archives WHERE conversation_id=?");
  const queuedWork = store.sqlite.prepare(`
    SELECT 1 FROM agent_activations WHERE project_id=@projectId AND scope_key='conversation:' || @chatId
      AND state IN ('pending','retry_pending','attached')
    UNION ALL
    SELECT 1 FROM agents a JOIN agent_activations activation ON activation.agent_id=a.id
      AND activation.project_id=a.project_id
    WHERE a.project_id=@projectId AND a.conversation_id=@chatId AND a.deleted_at IS NULL
      AND activation.state IN ('pending','retry_pending','attached')
    UNION ALL
    SELECT 1 FROM communication_v4_next_run_deliveries delivery
      JOIN communication_v4_next_run_recipients recipient ON recipient.delivery_id=delivery.id
    WHERE delivery.project_id=@projectId AND delivery.conversation_id=@chatId AND recipient.state='pending'
    LIMIT 1`);
  const currentAssistant = (agentId: string, chatId: string) => {
    const assistant = outputApps.status().app;
    return assistant?.agentId === agentId && assistant.chatId === chatId ? assistant : undefined;
  };
  const epoch = (agentId: string) => workspace.getPreferences().outputApps?.agentEpochs?.[agentId] ?? 0;

  function review(chats: readonly string[], assistantChatId: string): Approval["review"] {
    return chats.map(id => {
      const owner = activeChatResourceOwner(store, "chat", id);
      const chat = owner && store.getConversation(id);
      if (!chat || id === assistantChatId || owner.branchId || owner.executionId || archive.get(id) ||
          policies.resolveForChat(id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) {
        throw refusal("Select available ordinary Chats outside the Assistant and workflow lifecycle.");
      }
      const agents = affectedAgents.all(id, owner.projectId) as Approval["review"][number]["agents"];
      if (agents.some(agent => !activeChatResourceOwner(store, "agent", agent.id) ||
        policies.resolveForAgent(agent.id).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead))) {
        throw refusal("A selected Chat contains an Agent that cannot be reviewed.");
      }
      if (store.sqlite.prepare(`SELECT 1 FROM agents a JOIN scheduler_runs r ON r.agent_id=a.id
        WHERE a.conversation_id=? AND r.status IN ('leased','running') LIMIT 1`).get(id)) {
        throw refusal("Stop active Agents before reviewing deletion of this Chat.");
      }
      if (queuedWork.get({ projectId: owner.projectId, chatId: id })) {
        throw refusal("A selected Chat has queued work. Finish or cancel that work before reviewing deletion.");
      }
      const requestIds = (openRequests.all(id) as { id: string }[]).map(row => row.id);
      const decisions = workspace.listDecisions({ conversationId: id, status: "pending" }).map(item => item.id).sort();
      if (agents.length > 100 || requestIds.length > 100 || decisions.length > 100) {
        throw refusal("A selected Chat has too much work to review safely in this plan.");
      }
      return { id, projectId: owner.projectId, title: chat.title, branchId: owner.branchId,
        agents, pendingDecisionIds: decisions, openRequestIds: requestIds };
    });
  }

  function status(decision: DecisionDto) {
    const batch = batches.result(batchId(decision.id));
    const state = decision.status === "pending" ? "awaiting_approval"
      : decision.response?.optionId !== "approve" ? "declined"
      : batch?.items.every(item => item.state === "refused") ? "refused" : batch ? "admitted" : "approved";
    return { decisionId: decision.id, state, ...(batch ? { batch } : {}) };
  }

  function handle(input: { agentId: string; chatId: string; runId: string; coordinationRunId: string;
    key?: string; chatIds?: string[]; decisionId?: string }) {
    const assistant = currentAssistant(input.agentId, input.chatId);
    if (!assistant) throw refusal("Only the current Assistant can request or inspect Chat deletion.", 403);
    const prior = input.decisionId ? workspace.getDecision(input.decisionId)
      : workspace.decisionForIdempotency(input.agentId, "assistant-chat-deletion:" + input.key);
    if (prior) {
      if (prior.approvalScope?.kind !== "assistant_chat_deletion" || prior.agentId !== input.agentId ||
          prior.projectId !== assistant.projectId || prior.conversationId !== input.chatId ||
          prior.approvalScope.assistantEpoch !== epoch(input.agentId)) {
        throw refusal("Chat deletion Decision is unavailable.", 404);
      }
      const originalIds = prior.approvalScope.review.map(item => item.id);
      if (input.chatIds && stableJson(input.chatIds) !== stableJson(originalIds)) {
        throw refusal("This deletion request already has a different reviewed Chat selection.");
      }
      publishNotice(prior);
      return status(prior);
    }
    if (input.decisionId || !input.chatIds) throw refusal("Chat deletion Decision is unavailable.", 404);

    const reviewed = review(input.chatIds, input.chatId);
    const prompt = {
      mode: "approval" as const,
      question: `Permanently delete ${reviewed.length === 1 ? "this Chat" : `these ${reviewed.length} Chats`}?`,
      context: reviewed.map(item => {
        const agents = item.agents.map(agent => reviewLabel(agent.title) + " (" + reviewLabel(agent.id) + ")").join(", ");
        return `- ${reviewLabel(item.title)} (${reviewLabel(item.id)})\n  Agents: ${agents || "none"}. Open assignments: ${item.openRequestIds.length}. Pending Decisions: ${item.pendingDecisionIds.length}.`;
      }).join("\n\n") + "\n\nThe Chats’ Ponderosa history and Agent state are removed. User working folders remain.",
      options: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }],
      allowOther: false,
    };
    const invalid = decisionPayloadError(prompt);
    if (invalid) throw refusal("This review is too large for one Decision. Ask the user to select a smaller batch.", 413);
    const cursor = workspace.cursor();
    const decision = workspace.createDecision({
      ...prompt, idempotencyKey: "assistant-chat-deletion:" + input.key,
      runId: input.runId, coordinationRunId: input.coordinationRunId,
      agentId: input.agentId, conversationId: input.chatId, projectId: assistant.projectId,
      blocking: false, approvalScope: { kind: "assistant_chat_deletion", assistantEpoch: epoch(input.agentId), review: reviewed },
    });
    publishNotice(decision, cursor);
    return status(decision);
  }

  function publishNotice(decision: DecisionDto, cursor = workspace.cursor()): void {
    if (decision.status === "pending") {
      workspace.createNotification({
        kind: "decision", category: "decision", severity: "attention", status: "open",
        dedupeKey: `decision:${decision.id}`, action: { kind: "open_decision", targetId: decision.id },
        title: "Approve Chat deletion", body: decision.question, agentId: decision.agentId,
        conversationId: decision.conversationId, projectId: decision.projectId,
        decision: { id: decision.id, mode: decision.mode, options: decision.options, allowOther: false, status: "pending" },
      }, true);
    }
    options.publishWorkspaceSince(cursor);
  }

  const pending = new Set<string>();
  let initialized = false;
  function observe(id: string): boolean {
    const decision = workspace.getDecision(id);
    if (decision?.approvalScope?.kind !== "assistant_chat_deletion" || decision.status !== "resolved" ||
      decision.response?.optionId !== "approve" || batches.result(batchId(id))) return false;
    pending.add(id);
    return true;
  }
  async function reconcile(): Promise<void> {
    if (!initialized) {
      for (const decision of workspace.listDecisions()) {
        if (decision.approvalScope?.kind !== "assistant_chat_deletion") continue;
        if (decision.status === "pending") publishNotice(decision);
        else observe(decision.id);
      }
      initialized = true;
    }
    for (const id of [...pending].slice(0, 20)) {
      pending.delete(id);
      try {
        await withSourceMutation(async () => {
          const decision = workspace.getDecision(id);
          const approval = decision?.approvalScope;
          if (!decision || decision.status !== "resolved" || decision.response?.optionId !== "approve" ||
              approval?.kind !== "assistant_chat_deletion" || !decision.conversationId || batches.result(batchId(id))) return;

          const items = approval.review.map(item => ({
            id: item.id, title: item.title, expectedAgentIds: item.agents.map(agent => agent.id),
          }));
          try {
            batches.admitBatch(batchId(id), items, () => {
              const assistant = currentAssistant(decision.agentId, decision.conversationId!);
              if (assistant?.projectId !== decision.projectId || epoch(decision.agentId) !== approval.assistantEpoch ||
                policies.resolveForAgent(decision.agentId).restrictedCapabilityIds.includes(CAPABILITY_IDS.workspaceRead)) {
                throw refusal("The Assistant’s authority changed. Review a new plan.");
              }
              const current = review(items.map(item => item.id), decision.conversationId!);
              if (stableJson(current) !== stableJson(approval.review)) {
                throw refusal("The reviewed Chats, Agents or open work changed. Review a new plan.");
              }
            });
          } catch (error) {
            const issue = error as Error & { statusCode?: number };
            if (issue.statusCode !== 409 && issue.statusCode !== 404) throw error;
            batches.admitBatch(batchId(id), items, undefined, issue.message);
          }
        });
      } catch (error) {
        pending.add(id);
        options.report(error);
      }
    }
  }
  return { handle, observe, reconcile };
}

/** A managed descendant plan carries the ordinary Request and workspace relay provenance. */
export function assistantDeletionRequiresApproval(
  store: AgentStore, workspace: WorkspaceStore, coordination: CoordinationV3Store,
  agentId: string, runId: string,
): boolean {
  const roles = workspace.getPreferences().outputApps;
  const assistant = roles?.speakerAgentId;
  const assistantToolNames: readonly string[] = [
    PONDEROSA_ASSISTANT_TASK_TOOL.name, PONDEROSA_BRANCHES_TOOL.name, PONDEROSA_WORKSPACE_DELETE_CHATS_TOOL.name,
  ];

  const runExists = store.sqlite.prepare("SELECT 1 FROM scheduler_runs WHERE id=? AND agent_id=?");
  const requestOrigin = store.sqlite.prepare(`
    SELECT r.requester_agent_id AS agentId, r.origin_run_id AS runId,
      r.communication_event_id AS communicationId,
      relay.source_agent_id AS relayAgentId, relay.source_run_id AS relayRunId
    FROM coordination_requests r
    LEFT JOIN workspace_agent_actions relay ON relay.id=r.communication_event_id AND relay.operation='start_work'
      AND json_extract(relay.result_json,'$.actionId')=relay.id
      AND json_extract(relay.result_json,'$.communicationId')=r.communication_event_id
      AND json_extract(relay.result_json,'$.requestId')=r.id
      AND json_extract(relay.result_json,'$.agentId')=r.recipient_agent_id
      AND json_extract(relay.result_json,'$.chatId')=r.conversation_id
      AND json_extract(relay.result_json,'$.projectId')=r.project_id
      AND json_extract(relay.result_json,'$.sourceAgentId')=relay.source_agent_id
      AND json_extract(relay.result_json,'$.sourceRunId')=relay.source_run_id
    WHERE r.id=? AND r.recipient_agent_id=?
  `);
  const pending = [{ agentId, runId }];
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current.agentId === assistant) return true;
    const key = JSON.stringify([current.agentId, current.runId]);
    if (seen.has(key)) continue;
    // Incomplete or unusually deep delegated provenance cannot grant automatic deletion.
    if (seen.size >= 100 || !runExists.get(current.runId, current.agentId)) return true;
    seen.add(key);
    const packet = store.getProviderInput(current.runId);
    if (!packet || packet.schedulerRunId !== current.runId) return true;
    const manifest = packet.sourceManifest;
    const speaker = manifest.schemaVersion === 3 ? manifest.assistantSpeakerAgentId : undefined;
    if (speaker != null || (manifest.schemaVersion === 3 &&
        manifest.normalRuntimeContract?.dynamicTools?.some(tool => assistantToolNames.includes(tool.name)))) return true;
    // Older packets cannot disambiguate an Output change from a speaker change.
    if (speaker === undefined && (roles?.agentEpochs?.[current.agentId] ?? 0) > 0) return true;
    for (const requestId of coordination.requestIdsAttachedToRun(current.runId, current.agentId)) {
      const source = requestOrigin.get(requestId, current.agentId) as {
        agentId: string | null; runId: string | null; communicationId: string | null;
        relayAgentId: string | null; relayRunId: string | null;
      } | undefined;
      // A Request attached for a requester answering its worker does not
      // confer the worker's own authority upon that requester.
      if (!source) continue;
      if (source.relayAgentId && source.relayRunId) {
        pending.push({ agentId: source.relayAgentId, runId: source.relayRunId });
      } else if (source.communicationId?.startsWith("workspace:")) {
        return true;
      }
      if (assistant && source.agentId === assistant) return true;
      if (source.agentId && source.runId) pending.push({ agentId: source.agentId, runId: source.runId });
      else if (source.agentId || source.runId) return true;
    }
  }
  return false;
}
