import { createHash, randomUUID } from "node:crypto";
import {
  CapabilityPolicyStore, stableJson, type AgentManagementAuthorization, type AgentStore, type AssistantTaskStore, type CoordinationV3Store,
  type ManagementPlan, type WorkspaceStore,
} from "@ponderosa/agents";
import {
  ASSISTANT_WORKSPACE_ACTION_FIELDS, CAPABILITY_IDS, canonicalizeProviderText, normalizeAgentRole,
  normalizeAgentTitle, ownedChatPath, projectAgentPath, type AssistantWorkspaceAction, type CommunicationEvent,
  type CommitAgentDeletionResponse, type ResolveDecisionRequest, type WorkspaceFileReviewDto, type ArtifactDto,
  type AgentDto, type AgentRuntimeSettingsSnapshot, type WorkspacePreferencesDto,
} from "@ponderosa/core";
import type { FastifyInstance, FastifyRequest, InjectOptions } from "fastify";
import { isAppApproval } from "../app-approval.js";
import type { AgentMessageCapability } from "../app-contracts.js";
import { assistantRuntimeSettingsInstruction, isAgentRuntimeSettingsSnapshot } from "../assistant-message-intake.js";
import { assistantWorkLink } from "../assistant-result-delivery.js";
import { activeChatResourceOwner } from "../branch-resource-owner.js";
import { decisionPayloadError } from "../decision-payload.js";
import { exactObjectFields } from "../object-validation.js";
import { artifactInProduct, productPreferences, resourceInProduct } from "../product-scope.js";
import { changeAssistantTaskState } from "./assistant-tasks.js";
import type { OutputAgentApps } from "../output-agent-apps.js";

type Context = {
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  workspace: WorkspaceStore;
  tasks: AssistantTaskStore;
  notify(): void;
  outputApps: Pick<OutputAgentApps, "status">;
  commitAgentDeletion(roots: string[], previewHash: string, authorization: AgentManagementAuthorization,
    applyingRunId: string, requireCurrentAssistantAuthority: () => void): Promise<CommitAgentDeletionResponse>;
  publishWorkspaceSince(cursor: number): void;
};

const readActions = new Set<AssistantWorkspaceAction>(["inspect_chat", "chat_history", "list_artifacts", "inspect_artifact", "inspect_agent", "list_runs", "read_file", "inspect_request"]);
const runActions = new Set<AssistantWorkspaceAction>(["stop_run", "pause_run", "resume_run", "cancel_request", "retry_request", "answer_decision"]);
const dispatchHeader = "x-ponderosa-assistant-workspace-dispatch";
const digest = (input: unknown) => createHash("sha256").update(stableJson(input)).digest("hex");
const failure = (error: string, statusCode = 409) => Object.assign(new Error(error), { statusCode });
const encode = encodeURIComponent;
const text = (value: unknown, name: string, max = 200): string => {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > max) {
    throw failure(`Invalid ${name}`, 400);
  }
  return value.trim();
};

const runtimeSettings = (agent: AgentDto): AgentRuntimeSettingsSnapshot => ({
  activeEngine: agent.activeEngine,
  model: agent.model ?? null,
  effort: agent.effort ?? null,
  speed: agent.speed ?? null,
});

function exactRuntimeSettings(value: unknown, field: string): AgentRuntimeSettingsSnapshot {
  if (!isAgentRuntimeSettingsSnapshot(value)) {
    throw failure(`Supply exact ${field} with activeEngine, model, effort and speed. Use null for an unset override.`, 400);
  }
  return value;
}

export function registerAssistantWorkspaceManagement(app: FastifyInstance, context: Context) {
  const { store, workspace, coordinationV3, tasks } = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const archived = store.sqlite.prepare("SELECT archived_at AS archivedAt FROM chat_archives WHERE conversation_id=?");
  const receipts = store.sqlite.prepare("SELECT payload_hash AS hash, result_json AS result FROM workspace_agent_actions WHERE id=?");
  const insertReceipt = store.sqlite.prepare("INSERT INTO workspace_agent_actions VALUES(?,?,?,?,?,?,?,?)");
  const completeReceipt = store.sqlite.prepare("UPDATE workspace_agent_actions SET result_json=? WHERE id=?");
  const sourceAttached = store.sqlite.prepare(`
    SELECT 1 FROM scheduler_run_activations a JOIN activation_sources s ON s.activation_id=a.activation_id
    WHERE a.run_id=? AND s.source_kind='communication' AND s.source_id=? LIMIT 1`);
  const latestResult = store.sqlite.prepare(`
    SELECT kind, resulting_version AS version, substr(json_extract(payload_json,'$.text'),1,12001) AS text
    FROM coordination_request_updates
    WHERE request_id=? AND resulting_version=? AND kind IN ('completed','blocked','failed','cancelled','superseded','question')
    ORDER BY rowid DESC LIMIT 1`);
  const operationsInFlight = new Set<string>();

  // Only this closure can issue a one-use dispatch to the fixed native route.
  // Recheck the active Run and destination after Fastify's asynchronous hooks.
  const dispatches = new Map<string, {
    method: string;
    url: string;
    check(): void;
    onSuccess?: (payload: unknown) => void;
  }>();
  const dispatchReceipts = new WeakMap<FastifyRequest, (payload: unknown) => void>();
  app.addHook("preHandler", async (request, reply) => {
    const ticket = request.headers[dispatchHeader];
    if (ticket === undefined) return;
    const dispatch = typeof ticket === "string" ? dispatches.get(ticket) : undefined;
    if (!dispatch || dispatch.method !== request.method || dispatch.url !== request.url) {
      return reply.code(403).send({ error: "Unavailable Assistant workspace dispatch" });
    }
    dispatches.delete(ticket as string);
    try {
      dispatch.check();
      if (dispatch.onSuccess) dispatchReceipts.set(request, dispatch.onSuccess);
    } catch (error) {
      return reply.code((error as { statusCode?: number }).statusCode ?? 409).send({ error: (error as Error).message });
    }
  });
  // Certify only the successful response from the admitted native request.
  // A crash before this hook leaves a pending receipt; matching state alone is ambiguous.
  app.addHook("preSerialization", async (request, reply, payload) => {
    const record = dispatchReceipts.get(request);
    dispatchReceipts.delete(request);
    if (record && reply.statusCode >= 200 && reply.statusCode < 300) record(payload);
    return payload;
  });

  return async function manage(body: Record<string, unknown>, cap: AgentMessageCapability, live: () => void) {
    const action = text(body.action, "action") as AssistantWorkspaceAction;
    if (!Object.hasOwn(ASSISTANT_WORKSPACE_ACTION_FIELDS, action)) throw failure("Unknown workspace management action", 400);
    const fields = ASSISTANT_WORKSPACE_ACTION_FIELDS[action];
    const read = readActions.has(action);
    exactObjectFields(body, ["operation", "action", "chatId", ...fields, ...(!read ? ["steeringInjectionId", ...(action === "apply_agent_deletion" ? [] : ["idempotencyKey"])] : [])], "Assistant workspace management");

    const chatId = text(body.chatId, "chatId");
    const agentId = (fields as readonly string[]).includes("agentId") ? text(body.agentId, "agentId") : undefined;
    const requiredCapabilities = [CAPABILITY_IDS.workspaceRead, CAPABILITY_IDS.workspaceManage,
      ...(runActions.has(action) ? [CAPABILITY_IDS.workspaceStartWork] : [])];
    const assertAllowed = (denied: readonly string[]) => {
      if (requiredCapabilities.some(id => denied.includes(id))) {
        throw failure("Human capability settings restrict this workspace operation", 403);
      }
    };
    function assistant() {
      live();
      const current = context.outputApps.status().app;
      if (!current || current.agentId !== cap.agentId || current.chatId !== cap.conversationId) {
        throw failure("Only the current Assistant can manage installation workspace resources", 403);
      }
      assertAllowed(policies.resolveForAgent(cap.agentId, cap.runId).restrictedCapabilityIds);
      return current;
    }
    function chatAndOwner() {
      const owner = activeChatResourceOwner(store, "chat", chatId);
      const chat = owner && store.getConversation(chatId);
      if (!owner || !chat || owner.executionId) throw failure("Chat is unavailable for native workspace management", 404);
      assertAllowed(policies.resolveForChat(chatId).restrictedCapabilityIds);
      return { chat, owner };
    }
    function target(id: string) {
      const owner = activeChatResourceOwner(store, "agent", id);
      const agent = owner && store.getAgent(id);
      if (!agent || agent.conversationId !== chatId || owner?.executionId) throw failure("Agent is unavailable in this Chat", 404);
      assertAllowed(policies.resolveForAgent(id).restrictedCapabilityIds);
      return agent;
    }
    function recheck() {
      const current = assistant();
      const { chat } = chatAndOwner();
      if (action === "archive_chat" || action === "restore_chat") {
        for (const agent of store.listAgents(chat.projectId)) {
          if (agent.conversationId === chat.id) target(agent.id);
        }
      }
      if (!read && action !== "archive_chat" && action !== "restore_chat" && archived.get(chatId)) {
        throw failure("Restore this Chat before changing its settings or work");
      }
      if (agentId) target(agentId);
      if (action === "move_agent") {
        target(text(body.managerAgentId, "managerAgentId"));
        if (body.expectedManagerAgentId !== null) target(text(body.expectedManagerAgentId, "expectedManagerAgentId"));
        for (const agent of store.listAgentSubtree(agentId!)) {
          if (agent.id === cap.agentId) throw failure("Manage the Assistant's own reporting line through Assistant settings", 403);
          target(agent.id);
        }
      }
      if (!read) coordinationV3.requireCurrentPromptInjection(
        { runId: cap.v3SchedulerRunId, agentId: cap.agentId, fencingToken: cap.v3FencingToken },
        typeof body.steeringInjectionId === "string" ? body.steeringInjectionId : null,
      );
      return current;
    }
    const current = recheck();
    const { chat, owner } = chatAndOwner();
    const archive = archived.get(chatId) as { archivedAt: string | null } | undefined;
    const product = owner.branchId ? "branches" : "dev";
    const prefix = product === "branches" ? "/api/branches/engine" : "/api";
    const chatUrl = `${prefix}/conversations/${encode(chatId)}`;
    const agentUrl = agentId ? `${prefix}/agents/${encode(agentId)}` : undefined;
    const chatHref = ownedChatPath(chat);
    const callProduct = async (method: NonNullable<InjectOptions["method"]>, url: string, payload?: object,
      check: () => void = recheck, onSuccess?: (payload: unknown) => void) => {
      const ticket = randomUUID();
      dispatches.set(ticket, { method, url: url.replace(/^\/api\/branches\/engine\//u, "/api/"), check, onSuccess });
      try {
        const response = await app.inject({ method, url, headers: { [dispatchHeader]: ticket },
          ...(payload ? { payload } : {}) });
        const result = response.json();
        if (response.statusCode >= 400) throw failure(result.error ?? "The native operation failed", response.statusCode);
        return result;
      } finally {
        dispatches.delete(ticket);
      }
    };

    function attachedHumanSource() {
      const sourceEventId = text(body.sourceEventId, "sourceEventId");
      const dispatch = coordinationV3.runtimeCommunicationForEvent(sourceEventId, cap.agentId);
      const source = store.getCommunicationEvent(current.projectId, sourceEventId) ??
        (dispatch?.payload as { communication?: CommunicationEvent } | undefined)?.communication;
      if (source?.sender.kind !== "user" || source.projectId !== current.projectId ||
          source.conversationId !== current.chatId || source.audience.kind !== "user_agent" ||
          source.audience.agentId !== cap.agentId || !dispatch || !sourceAttached.get(cap.v3SchedulerRunId, dispatch.id)) {
        throw failure("This action requires an exact human instruction attached to the current Assistant Run", 403);
      }
      return source;
    }

    if (action === "inspect_chat") {
      const preferences = productPreferences(store, workspace.getPreferences(), product);
      return { chat: { id: chat.id, projectId: chat.projectId, branchId: chat.branchId, title: chat.title,
        updatedAt: chat.updatedAt, archive: archive ? archive.archivedAt ? "archived" : "pending" : "active", href: chatHref },
        folderRevision: preferences.revision, folders: (preferences.chatFolders ?? []).map(folder => ({
          id: folder.id, name: folder.name, containsChat: folder.conversationIds.includes(chatId),
        })) };
    }
    if (action === "chat_history") {
      const page = store.getProjectedConversationMessagePage(chatId, "main", {
        limit: 25, cursor: body.cursor === undefined ? undefined : text(body.cursor, "cursor", 4096),
      });
      const messages = page.messages.flatMap(message => {
        if (message.communicationIntent !== "broadcast" || !message.communicationEventId) return [];
        if (message.communicationSender?.kind === "agent") {
          try { target(message.communicationSender.agentId); } catch { return []; }
        }
        const original = message.authoredText ?? message.text;
        return [{ id: message.communicationEventId, sender: message.communicationSender, text: original.slice(0, 4000),
          createdAt: message.createdAt, truncated: original.length > 4000 }];
      });
      return { messages, hasMore: page.hasMore, cursor: page.cursor, chatHref };
    }
    function visibleArtifact(artifact: ArtifactDto) {
      if (!artifactInProduct(store, chat.projectId, artifact.id, product)) return undefined;
      if (artifact.origin?.kind === "operator") {
        if (artifact.origin.conversationId !== chatId) return undefined;
      } else {
        try { target(artifact.originAgentId ?? artifact.agentId); } catch { return undefined; }
        if (!store.projectArtifactIsOrganizationVisible(chat.projectId, artifact.id)) return undefined;
      }
      const downloadUrl = artifact.downloadUrl?.replace(/^\/api\//u, prefix + "/");
      return { id: artifact.id, name: artifact.path, kind: artifact.kind, mediaType: artifact.mediaType,
        createdAt: artifact.createdAt, size: artifact.size, downloadUrl };
    }
    if (action === "list_artifacts") {
      const page = store.getProjectArtifactPage(chat.projectId, {
        limit: 25, cursor: body.cursor === undefined ? undefined : text(body.cursor, "cursor", 4096),
        conversationId: chatId, productScope: product,
      });
      return { artifacts: page.items.flatMap(item => visibleArtifact(item) ?? []),
        hasMore: page.history.hasMore, cursor: page.history.cursor, chatHref };
    }
    if (action === "inspect_artifact") {
      const artifact = store.getProjectArtifact(chat.projectId, text(body.artifactId, "artifactId"));
      const visible = artifact && visibleArtifact(artifact);
      if (!visible) throw failure("Artifact is unavailable in this Chat", 404);
      return { artifact: visible, chatHref };
    }
    if (action === "inspect_agent") {
      const agent = target(agentId!);
      const runtime = coordinationV3.agentSnapshot(agent.id);
      return { agent: { id: agent.id, chatId, projectId: agent.projectId, title: agent.title, role: agent.role ?? null,
        engine: agent.activeEngine, model: agent.model, effort: agent.effort, speed: agent.speed, managerAgentId: agent.managerAgentId,
        state: agent.state, updatedAt: agent.updatedAt, href: ownedChatPath(chat, projectAgentPath(agent.projectId, agent.id)) },
        runtimeSettings: runtimeSettings(agent), activeRunId: runtime.activeRun?.id, pause: runtime.pause };
    }
    if (action === "list_runs") {
      const agent = target(agentId!);
      const page = store.getRunPage(agent.id, {
        limit: 25, cursor: body.cursor === undefined ? undefined : text(body.cursor, "cursor", 4096),
      });
      return { runs: page.items.map(run => ({ id: run.id, status: run.status, reason: run.reason,
        engine: run.engine, title: run.title, startedAt: run.startedAt, completedAt: run.completedAt })),
        hasMore: page.history.hasMore, cursor: page.history.cursor, chatHref };
    }
    if (action === "read_file") {
      const path = text(body.path, "path", 4000);
      const file: WorkspaceFileReviewDto = await callProduct("GET", `${agentUrl}/workspace/file?path=${encode(path)}`);
      recheck();
      if (file.workingCopyId !== target(agentId!).workingCopy.id) throw failure("Agent workspace changed during the read");
      const content = file.content?.slice(0, 32000);
      return { path: file.path, chatId, agentId, exists: file.exists, content,
        truncated: file.truncated || (file.content?.length ?? 0) > 32000, chatHref };
    }
    function requestTarget() {
      const work = coordinationV3.getRequest(text(body.requestId, "requestId"));
      if (!work || work.conversationId !== chatId || work.projectId !== chat.projectId) throw failure("Request is unavailable in this Chat", 404);
      target(work.recipientAgentId);
      if (work.requesterAgentId) target(work.requesterAgentId);
      return work;
    }
    if (action === "inspect_request") {
      const work = requestTarget();
      const result = latestResult.get(work.id, work.version) as { kind: string; version: number; text: string | null } | undefined;
      return { id: work.id, state: work.state, version: work.version, agentId: work.recipientAgentId,
        result: result && { kind: result.kind, version: result.version, text: result.text?.slice(0, 12000),
          truncated: (result.text?.length ?? 0) > 12000 },
        href: assistantWorkLink(chat, work.recipientAgentId, `request:${work.id}`) };
    }

    if (action === "archive_chat" || action === "restore_chat") {
      if (owner.branchId) throw failure("Branch Chat availability belongs to its Branch lifecycle");
    }
    if (action !== "answer_decision" && (agentId === cap.agentId || (chatId === current.chatId && action === "archive_chat"))) {
      throw failure("Manage the current Assistant's own identity and lifecycle through Assistant settings");
    }
    const decisionId = action === "answer_decision" ? text(body.decisionId, "decisionId") : undefined;
    function answerTarget() {
      const decision = workspace.getDecision(decisionId!);
      if (!decision || decision.conversationId !== chatId || decision.projectId !== chat.projectId) {
        throw failure("Decision is unavailable in this Chat", 404);
      }
      target(decision.agentId);
      if (decision.runtimeAction || decision.approvalScope || isAppApproval(store, decision) || decision.questions) {
        throw failure("Use this Decision's native human response control");
      }
      return decision;
    }
    if (decisionId) answerTarget();
    const requestMutation = action === "cancel_request" || action === "retry_request";
    const workspaceRequestOrigin = (requestId: string) => /^[a-z]+:[a-f0-9]{64}$/u.test(requestId) &&
      Boolean(store.sqlite.prepare(`
        SELECT 1 FROM workspace_agent_actions WHERE id=? AND operation='start_work' AND source_agent_id=?
          AND json_extract(result_json, '$.requestId')=? AND json_extract(result_json, '$.chatId')=?
      `).get(requestId, cap.agentId, requestId, chatId));
    if (requestMutation && !workspaceRequestOrigin(requestTarget().id)) {
      throw failure("Use the original Request's management controls. This Request was not opened by this Assistant workspace.", 403);
    }

    if (action === "plan_agent_deletion" || action === "apply_agent_deletion") {
      if (owner.branchId || chatId === current.chatId) throw failure("Use the Branch or Assistant lifecycle for this Chat");
      const epoch = () => workspace.getPreferences().outputApps?.agentEpochs?.[cap.agentId] ?? 0;
      const roots = action === "plan_agent_deletion" ? [agentId!] : undefined;
      const key = roots ? text(body.idempotencyKey, "idempotencyKey", 128) : undefined;
      const planId = key ? `assistant-workspace-deletion:${digest([cap.agentId, key])}` : text(body.planId, "planId");
      let plan = store.getAgentManagementPlan(planId);
      if (plan && (plan.agentId !== cap.agentId || plan.projectId !== current.projectId ||
          plan.conversationId !== current.chatId || plan.assistantDeletion?.chatId !== chatId ||
          plan.assistantDeletion?.epoch !== epoch() || (roots && plan.deletionPreview?.rootAgentIds[0] !== agentId))) {
        throw failure("Deletion plan changed or is outside this Assistant's current scope");
      }
      if (roots) {
        if (!plan) {
          const preview = store.previewAgentDeletion(roots);
          if (preview.projectId !== chat.projectId || preview.affectedAgents.length > 20 ||
              preview.affectedAgents.some(agent => agent.id === cap.agentId)) throw failure("Choose a smaller reviewable Agent subtree in this Chat");
          for (const agent of preview.affectedAgents) target(agent.id);
          const assistantDeletion = { chatId, epoch: epoch() };
          const scopeHash = digest({ planId, assistantDeletion, preview, sourceRunId: cap.runId });
          const candidate: ManagementPlan = { id: planId, agentId: cap.agentId, runId: cap.runId,
            projectId: current.projectId, conversationId: current.chatId, idempotencyKey: `workspace-delete:${key}`,
            operations: [{ kind: "delete_agent", targetAgentId: agentId }], requestHash: digest({ chatId, roots }),
            deletionPreview: preview, assistantDeletion, scopeHash, approvalRequired: true, status: "planned",
            operationProgress: [], refs: {}, changedAgentIds: [], createdAt: new Date().toISOString() };
          plan = store.createAgentManagementPlan(candidate).plan;
        }
        const preview = plan.deletionPreview!;
        for (const agent of preview.affectedAgents) target(agent.id);
        if (plan.approvalDecisionId) {
          return { planId, decisionId: plan.approvalDecisionId, approvalStatus: workspace.getDecision(plan.approvalDecisionId)?.status };
        }
        const label = (value: string) => value.replace(/[\s\p{Cf}]+/gu, " ").replace(/[\\`*_[\]{}<>!#|~]/gu, "\\$&");
        const prompt = { mode: "approval" as const, allowOther: true,
          question: `Permanently delete the reviewed Agents in ${label(chat.title).slice(0, 200)}?`,
          context: preview.affectedAgents.map(agent => `- ${label(agent.title)} (${agent.id})`).join("\n") +
            "\n\nThis deletes the listed Agents’ private history and stops their work.",
          options: [{ id: "approve", label: "Approve" }, { id: "deny", label: "Deny" }] };
        if (decisionPayloadError(prompt)) throw failure("Choose a smaller Agent subtree for this Decision");
        const cursor = workspace.cursor();
        const decision = workspace.createDecision({ ...prompt, blocking: true, idempotencyKey: planId,
          runId: plan.runId, coordinationRunId: cap.v3SchedulerRunId, agentId: cap.agentId,
          projectId: current.projectId, conversationId: current.chatId,
          approvalScope: { kind: "agent_management", planId, operationKinds: ["delete_agent"],
            targetAgentIds: preview.rootAgentIds, previewHash: preview.previewHash, scopeHash: plan.scopeHash } });
        store.createAgentManagementApproval({ decisionId: decision.id, planId, projectId: current.projectId,
          conversationId: current.chatId, ownerAgentId: cap.agentId, runId: plan.runId, scopeHash: plan.scopeHash });
        store.updateAgentManagementPlan(planId, { approvalDecisionId: decision.id });
        workspace.createNotification({ kind: "decision", category: "decision", severity: "attention", status: "open",
          dedupeKey: `decision:${decision.id}`, action: { kind: "open_decision", targetId: decision.id },
          title: "Approve Agent deletion", body: decision.question, agentId: cap.agentId,
          conversationId: current.chatId, projectId: current.projectId,
          decision: { id: decision.id, mode: "approval", options: decision.options, allowOther: true, status: "pending" },
        }, true);
        context.publishWorkspaceSince(cursor);
        return { planId, decisionId: decision.id, approvalStatus: "pending" };
      }

      const approvedPlan = plan;
      const preview = approvedPlan?.deletionPreview;
      const decision = approvedPlan?.approvalDecisionId ? workspace.getDecision(approvedPlan.approvalDecisionId) : undefined;
      const approval = decision?.approvalScope;
      if (!approvedPlan || !preview || !decision || decision.status !== "resolved" || decision.response?.optionId !== "approve" ||
          decision.agentId !== cap.agentId || decision.runId !== approvedPlan.runId ||
          decision.projectId !== current.projectId || decision.conversationId !== current.chatId ||
          approval?.kind !== "agent_management" || approval.planId !== planId ||
          approval.scopeHash !== approvedPlan.scopeHash || approval.previewHash !== preview.previewHash ||
          stableJson(approval.operationKinds) !== stableJson(["delete_agent"]) ||
          stableJson(approval.targetAgentIds) !== stableJson(preview.rootAgentIds)) {
        throw failure("An exact human Decision must approve this Agent deletion plan");
      }
      const alreadyDeleted = store.getAgentDeletionReceiptByPreviewHash(preview.previewHash);
      if (!alreadyDeleted && decision.runId !== cap.runId &&
          !coordinationV3.decisionResponseAttachedToRun(decision.id, cap.v3SchedulerRunId, cap.agentId)) {
        throw failure("This Run is not the authorized continuation of the exact deletion Decision");
      }
      const guard = () => {
        recheck();
        if (epoch() !== approvedPlan.assistantDeletion?.epoch) throw failure("The Assistant’s authority changed. Review a new plan.");
        if (!store.getAgentDeletionReceiptByPreviewHash(preview.previewHash)) {
          for (const agent of preview.affectedAgents) target(agent.id);
        }
      };
      guard();
      const authorization: AgentManagementAuthorization = { planId, projectId: current.projectId,
        conversationId: current.chatId, ownerAgentId: cap.agentId, runId: approvedPlan.runId,
        scopeHash: approvedPlan.scopeHash, permission: "deletion", approvalDecisionId: decision.id, assistantTargetChatId: chatId };
      if (approvedPlan.status === "planned") store.updateAgentManagementPlan(planId, { status: "applying" });
      const result = await context.commitAgentDeletion(preview.rootAgentIds, preview.previewHash, authorization, cap.v3SchedulerRunId, guard);
      if (approvedPlan.status !== "completed") store.updateAgentManagementPlan(planId, { status: "completed",
        appliedAt: new Date().toISOString(), result, changedAgentIds: result.deletedAgentIds });
      return { ...result, planId, chatId, chatHref };
    }

    const taskOwner = {agentId: current.agentId, projectId: current.projectId, conversationId: current.chatId};
    if (action === "change_task_state") {
      if (chatId !== current.chatId) throw failure("Task controls require this Assistant's current Chat", 403);
      if (!tasks.get(taskOwner, text(body.taskId, "taskId"))) throw failure("Assistant task unavailable.", 404);
    }
    const key = text(body.idempotencyKey, "idempotencyKey", 128);
    const actionId = `workspace:${digest([cap.agentId, "manage", key])}`;
    const { steeringInjectionId: _fence, ...payload } = body;
    const payloadHash = digest(payload);
    function folderScope(folderId: string, allowMissing = false) {
      recheck();
      const preferences = workspace.getPreferences();
      const folder = preferences.chatFolders?.find(item => item.id === folderId);
      if (!folder && allowMissing) return {folder, preferences};
      if (!folder?.conversationIds.includes(chatId) || folder.conversationIds.some(id =>
        !resourceInProduct(store, "chat", id, product) || activeChatResourceOwner(store, "chat", id)?.executionId !== null ||
        requiredCapabilities.some(capability => policies.resolveForChat(id).restrictedCapabilityIds.includes(capability)))) {
        throw failure("Chat folder contains unavailable or restricted Chats", 404);
      }
      return {folder, preferences};
    }
    const prior = receipts.get(actionId) as { hash: string; result: string } | undefined;
    if (prior && prior.hash !== payloadHash) throw failure("Workspace action idempotency conflict");
    const saved = prior && JSON.parse(prior.result);
    if (saved && !saved.pending) {
      if (action === "create_chat_folder" || action === "rename_chat_folder") folderScope(saved.folderId);
      if (saved.recoveredByReadback === true &&
          (action === "create_chat_folder" || action === "rename_chat_folder" || action === "move_agent")) {
        throw failure("Could not verify that this workspace action committed. Inspect the current state.");
      }
      return { ...saved, replayed: true };
    }
    if (operationsInFlight.has(actionId)) throw failure("This action is still in progress. Read its state and retry the same key.");

    const identity = { actionId, sourceAgentId: cap.agentId, sourceRunId: saved?.sourceRunId ?? cap.runId };
    const reserve = () => {
      if (!prior) insertReceipt.run(actionId, cap.agentId, cap.runId, "manage", key, payloadHash,
        JSON.stringify({ ...identity, pending: true }), new Date().toISOString());
    };
    const saveReceipt = (result: object) => {
      const savedResult = { ...result, ...identity, chatId, chatHref };
      completeReceipt.run(JSON.stringify(savedResult), actionId);
      return savedResult;
    };
    const mutate = async (method: "POST" | "PATCH" | "PUT", url: string, productPayload: object, check: () => void = recheck) => {
      reserve();
      return callProduct(method, url, productPayload, check);
    };
    const mutateWithReceipt = async (method: "PATCH" | "PUT", url: string, productPayload: object,
      check: () => void, resultFromResponse: (payload: unknown) => object) => {
      reserve();
      let receipt: ReturnType<typeof saveReceipt> | undefined;
      await callProduct(method, url, productPayload, check, payload => {
        receipt = saveReceipt(resultFromResponse(payload));
      });
      if (!receipt) throw failure("Could not verify that this workspace action committed.");
      return receipt;
    };
    const cleaned = (input: string) => canonicalizeProviderText(input, coordinationV3.steeringInjectionIds(cap.runId));
    let result: object;
    operationsInFlight.add(actionId);
    try {
      switch (action) {
        case "create_chat_folder":
        case "rename_chat_folder": {
          const create = action === "create_chat_folder";
          const folderId = create ? `folder-${actionId.slice(-40)}` : text(body.folderId, "folderId");
          const name = text(cleaned(text(body.name, "name", 240)), "name", 240);
          const revision = body.expectedRevision;
          const checkFolder = () => folderScope(folderId, create);
          const {folder, preferences} = checkFolder();
          if (saved?.pending && folder?.name === name) {
            throw failure("The folder already has the requested name. Could not verify that this action committed. Inspect the Chat.");
          }
          if (preferences.revision !== revision || (create && folder)) throw failure("Chat folders changed. Inspect the Chat again.");
          const folders = productPreferences(store, preferences, product).chatFolders ?? [];
          const chatFolders = create
            ? [...folders.map(item => ({...item,conversationIds:item.conversationIds.filter(id => id !== chatId)})),
              {id:folderId,name,conversationIds:[chatId],expanded:true}]
            : folders.map(item => item.id === folderId ? {...item,name} : item);
          return await mutateWithReceipt("PATCH", `${prefix}/workspace/preferences`, {chatFolders,chatFoldersRevision:revision}, checkFolder,
            payload => {
              const updated = payload as WorkspacePreferencesDto;
              if (!updated.chatFolders?.some(folder => folder.id === folderId && folder.name === name &&
                folder.conversationIds.includes(chatId))) throw failure("Could not verify that this folder action committed.");
              return {folderId,name,folderRevision:updated.revision};
            });
        }
        case "move_chat_to_folder": {
          const revision = body.expectedRevision;
          const folderId = body.folderId === null ? null : text(body.folderId, "folderId");
          const preferences = productPreferences(store, workspace.getPreferences(), product);
          const folders = preferences.chatFolders ?? [];
          const existingIds = folders.filter(folder => folder.conversationIds.includes(chatId)).map(folder => folder.id);
          if (saved?.pending && (folderId ? existingIds.length === 1 && existingIds[0] === folderId : !existingIds.length)) {
            result = { folderId, recoveredByReadback: true };
            break;
          }
          if (typeof revision !== "number" || !Number.isSafeInteger(revision) || preferences.revision !== revision) {
            throw failure("Chat folders changed. Inspect the Chat again.");
          }
          if (folderId && !folders.some(folder => folder.id === folderId)) throw failure("Chat folder is unavailable in this product", 404);
          const chatFolders = folders.map(folder => ({
            ...folder,
            conversationIds: [...folder.conversationIds.filter(id => id !== chatId), ...(folder.id === folderId ? [chatId] : [])],
          }));
          await mutate("PATCH", `${prefix}/workspace/preferences`, { chatFolders, chatFoldersRevision: revision });
          result = { folderId, folderRevision: workspace.getPreferences().revision };
          break;
        }
        case "rename_chat": {
          const expectedTitle = text(body.expectedTitle, "expectedTitle", 960);
          const title = text(cleaned(text(body.title, "title", 960)), "title", 960);
          const check = () => {
            const assistant = recheck();
            if (chatAndOwner().chat.title !== expectedTitle) throw failure("Chat title changed. Inspect the exact Chat again.");
            return assistant;
          };
          if (saved?.pending && chat.title === title) {
            result = { title, recoveredByReadback: true };
          } else {
            check();
            const updated = await mutate("PATCH", chatUrl, { title }, check);
            result = { title: updated.title };
          }
          break;
        }
        case "rename_agent": {
          const expectedTitle = text(body.expectedTitle, "expectedTitle", 320);
          const title = normalizeAgentTitle(cleaned(text(body.title, "title", 320)));
          const updated = saved?.pending && target(agentId!).title === title
            ? { title, recoveredByReadback: true }
            : await mutate("PATCH", agentUrl!, { title, expectedTitle });
          result = { agentId, title: updated.title, ...(updated.recoveredByReadback ? { recoveredByReadback: true } : {}) };
          break;
        }
        case "move_agent": {
          const managerAgentId = text(body.managerAgentId, "managerAgentId");
          const expectedManagerAgentId = body.expectedManagerAgentId === null ? null : text(body.expectedManagerAgentId, "expectedManagerAgentId");
          const source = attachedHumanSource();
          if (source.text.trim() !== `Move Agent ${agentId} under Agent ${managerAgentId}`) {
            throw failure("The exact human instruction must name this Agent and its new manager", 403);
          }
          const check = () => {
            const assistant = recheck();
            if ((target(agentId!).managerAgentId ?? null) !== expectedManagerAgentId) throw failure("Agent reporting line changed. Inspect it again.");
            return assistant;
          };
          if (saved?.pending && target(agentId!).managerAgentId === managerAgentId) {
            throw failure("The Agent already reports to the requested manager. Could not verify that this action committed. Inspect the Agent.");
          }
          return await mutateWithReceipt("PUT", `${agentUrl}/manager`, { managerAgentId }, check, payload => {
            const updated = payload as AgentDto;
            if (updated.id !== agentId || updated.managerAgentId !== managerAgentId) {
              throw failure("Could not verify that this reporting line change committed.");
            }
            return { agentId, managerAgentId, sourceEventId: source.eventId };
          });
        }
        case "update_agent_runtime": {
          if (saved?.pending) {
            throw failure("Could not verify that this runtime settings action committed. Inspect the Agent before requesting another change.");
          }
          const expected = exactRuntimeSettings(body.expectedRuntimeSettings, "expectedRuntimeSettings");
          const requested = exactRuntimeSettings(body.runtimeSettings, "runtimeSettings");
          const source = attachedHumanSource();
          const authorized = assistantRuntimeSettingsInstruction(source.text);
          if (!authorized || authorized.agentId !== agentId ||
              stableJson(authorized.expectedRuntimeSettings) !== stableJson(expected) ||
              stableJson(authorized.runtimeSettings) !== stableJson(requested)) {
            throw failure("The exact human instruction must specify this Agent, its observed settings and its requested next-Run settings", 403);
          }
          if (stableJson(expected) === stableJson(requested)) throw failure("Supply a change to the saved runtime settings", 400);
          return await mutateWithReceipt("PATCH", agentUrl!, { ...requested, expectedRuntimeSettings: expected }, () => {
            recheck();
            attachedHumanSource();
          }, payload => {
            const updated = payload as AgentDto;
            const persisted = runtimeSettings(updated);
            if (updated.id !== agentId || stableJson(persisted) !== stableJson(requested)) {
              throw failure("Could not verify that this runtime settings action committed.");
            }
            return { agentId, runtimeSettings: persisted, sourceEventId: source.eventId };
          });
        }
        case "update_agent_role": {
          const role = body.role === null ? null : normalizeAgentRole(cleaned(text(body.role, "role", 64000))) ?? null;
          const expectedRole = body.expectedRole;
          if (expectedRole !== null && typeof expectedRole !== "string") throw failure("Use the exact saved role or null", 400);
          const updated = saved?.pending && (target(agentId!).role ?? null) === role
            ? { role, recoveredByReadback: true }
            : await mutate("PATCH", agentUrl!, { role, expectedRole });
          result = { agentId, role: updated.role ?? null, ...(updated.recoveredByReadback ? { recoveredByReadback: true } : {}) };
          break;
        }
        case "archive_chat":
          result = await mutate("POST", `${chatUrl}/archive`, {});
          break;
        case "restore_chat":
          result = await mutate("POST", `${chatUrl}/restore`, {});
          break;
        case "stop_run":
        case "pause_run": {
          const targetRunId = text(body.targetRunId, "targetRunId");
          const verb = action === "stop_run" ? "cancel" : "pause";
          result = await mutate("POST", `${agentUrl}/${verb}`, { targetRunId, idempotencyKey: actionId });
          break;
        }
        case "resume_run":
          result = await mutate("POST", `${agentUrl}/resume`, { pauseId: text(body.pauseId, "pauseId"), idempotencyKey: actionId });
          break;
        case "cancel_request":
        case "retry_request": {
          const work = requestTarget();
          const expectedVersion = body.expectedVersion;
          if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
            throw failure("Supply the exact Request version", 400);
          }
          const cancel = action === "cancel_request";
          const check = () => {
            const assistant = recheck();
            const latest = requestTarget();
            if (latest.version !== expectedVersion && !(saved?.pending && cancel && latest.state === "cancelled")) {
              throw failure("Request changed. Inspect the exact Request again.");
            }
            if (!cancel && !["blocked", "expired", "failed", "recipient_unavailable"].includes(latest.state)) {
              throw failure("Review the exact work before retrying. Uncertain or held work requires its native recovery controls.");
            }
            return assistant;
          };
          check();
          const verb = cancel ? "cancel" : "retry";
          result = await mutate("POST", `${prefix}/requests/${encode(work.id)}/${verb}`, { idempotencyKey: actionId }, check);
          break;
        }
        case "change_task_state": {
          const taskId = text(body.taskId, "taskId");
          const taskAction = body.taskAction;
          if (taskAction !== "pause" && taskAction !== "resume" && taskAction !== "cancel") {
            throw failure("Choose pause, resume, or cancel for the exact Task", 400);
          }
          const source = attachedHumanSource();
          const instruction = `${taskAction[0]!.toUpperCase() + taskAction.slice(1)} Task ${taskId}`;
          if (source.text.trim() !== instruction) throw failure("The exact human instruction must identify this Task and action", 403);
          const revision = body.expectedRevision;
          if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
            throw failure("Supply the current Task revision", 400);
          }
          const committed = store.sqlite.transaction(() => {
            recheck();
            attachedHumanSource();
            const updated = changeAssistantTaskState(tasks, taskOwner, taskId, revision, taskAction);
            const result = { task: { id: updated.id, revision: updated.revision, state: updated.state },
              sourceEventId: source.eventId, ...identity, chatId, chatHref };
            reserve();
            completeReceipt.run(JSON.stringify(result), actionId);
            return result;
          }).immediate();
          if (committed.task.state === "open") context.notify();
          return committed;
        }
        case "answer_decision": {
          const decision = answerTarget();
          const expectedUpdatedAt = text(body.expectedUpdatedAt, "expectedUpdatedAt");
          const source = attachedHumanSource();
          const sourceEventId = source.eventId;
          if (source.createdAt < decision.createdAt) throw failure("The human answer predates the Decision", 403);
          const message = source.text.trim();
          const label = `Answer Decision ${decision.id}: `;
          const choice = /^Choose (\S+) for Decision (\S+)$/u.exec(message);
          const answer: ResolveDecisionRequest = message.startsWith(label)
            ? { text: text(message.slice(label.length), "Decision answer", 16000) }
            : choice?.[2] === decision.id ? { optionId: choice[1] } : {};
          if (!answer.text && !answer.optionId) throw failure("The exact human message must identify this Decision and answer", 400);
          if (saved?.pending && decision.status === "resolved" &&
              decision.response?.text === answer.text && decision.response?.optionId === answer.optionId) {
            result = { decisionId, status: "resolved", sourceEventId, recoveredByReadback: true };
          } else {
            const check = () => {
              const assistant = recheck();
              const latest = answerTarget();
              if (latest.status !== "pending" || latest.updatedAt !== expectedUpdatedAt) throw failure("Decision changed. Inspect the exact pending Decision again.");
              return assistant;
            };
            check();
            const resolved = await mutate("POST", `${prefix}/decisions/${encode(decision.id)}/respond`, answer, check);
            if (resolved.status !== "resolved" || resolved.response?.text !== answer.text ||
                resolved.response?.optionId !== answer.optionId) throw failure("The Decision was not resolved with this human answer");
            result = { decisionId, status: resolved.status, sourceEventId };
          }
          break;
        }
        default:
          throw failure("Unsupported workspace management action", 400);
      }
      return saveReceipt(result);
    } finally {
      operationsInFlight.delete(actionId);
    }
  };
}
