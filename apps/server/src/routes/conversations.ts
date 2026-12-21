import { registerChatDeletionBatches } from "./chat-deletion-batches.js";
import { chatArchiveHeldWork } from "./chat-archives.js";
import { chatArchiveBlocksChat } from "@ponderosa/agents";
import {redactProviderDiagnostic} from "../provider-failure-event.js";
import {redactKnownDiagnosticValues} from "../working-copy-diagnostic.js";
import {describeChatDeletionIntentFailure} from '../branch-deletion-diagnostics.js';
import {localMemoryFor} from '../local-memory.js';
import {activeAgentProductSql,activeChatProductSql} from '@ponderosa/agents';
import {requestProduct} from '../product-scope.js';
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type {
  Adapter,
  AgentDto,
  AgentHealthProjectionDto,
  ConversationDetailDto,
  ConversationDeletionResponseDto,
  CreateConversationRequest,
  ModelOption,
  TeamDirectoryDto,
  TeamDirectoryCaller,
  UpdateConversationRequest,
} from "@ponderosa/core";
import {
  stableJson,
  type AgentStore,
  type ConversationDeletionReceipt,
  type WorkspaceStore,
} from "@ponderosa/agents";
import { concreteRuntimeSelection, runtimeSelectionError, runtimeSpeedSelectionError } from "../runtime-selection.js";
import { applyCollectionPageHeaders, collectionGenerationKey, sendCollectionPageError, sqliteCollectionPage, type CollectionQuery } from "../collection-page.js";

interface EngineRegistration {
  adapter: Adapter;
}

const CONVERSATION_CREATE_FIELDS = new Set([
  "title",
  "defaultEngine",
  "defaultModel",
  "defaultEffort",
  "defaultSpeed",
]);
const CONVERSATION_PATCH_FIELDS = new Set([
  ...CONVERSATION_CREATE_FIELDS,
  "instructions",
]);

export function conversationMutationBodyError(
  body: unknown,
  mutation: "create" | "patch",
): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "request body must be an object";
  }
  const entries = Object.entries(body);
  if (entries.length === 0) return "request body must not be empty";
  const allowed = mutation === "create"
    ? CONVERSATION_CREATE_FIELDS
    : CONVERSATION_PATCH_FIELDS;
  for (const [key, value] of entries) {
    if (!allowed.has(key)) return `unknown field: ${key}`;
    if (key === "instructions") {
      if (typeof value !== "string" || value.length > 100_000) return "instructions must be a string of at most 100000 characters";
      continue;
    }
    const nullableRuntimeField =
      mutation === "patch" && key !== "title" && value === null;
    if (!nullableRuntimeField && typeof value !== "string") {
      return `${key} must be a string${mutation === "patch" && key !== "title" ? " or null" : ""}`;
    }
  }
  return undefined;
}

export interface ConversationRouteDependencies {
  store: AgentStore;
  workspace: WorkspaceStore;
  engines: ReadonlyMap<string, EngineRegistration>;
  cachedModelOptions: (adapter: Adapter, projectId?: string) => ModelOption[] | undefined;
  appendWorkspace: (event: Parameters<WorkspaceStore["append"]>[0]) => unknown;
  generateConversationTitle: (conversationId: string) => Promise<{ title: string; generated: boolean }>;
  conversationDetail: (
    conversationId: string,
    input: { limit: number; cursor?: string; focusId?: string },
  ) => ConversationDetailDto | undefined;
  agentHealth: (
    scope: AgentHealthProjectionDto["scope"],
    agents: AgentDto[],
  ) => AgentHealthProjectionDto;
  teamDirectory: (projectId: string, conversationId?: string, fallbackAgentId?: string, selectedAgentIds?: readonly string[], caller?: TeamDirectoryCaller) => TeamDirectoryDto;
  hasActiveRun: (agentId: string) => boolean;
  projectDeletionInProgress: (projectId: string) => boolean;
  deletingConversationIds: Set<string>;
  agentCreationConversationLeases: ReadonlyMap<string, number>;
  conversationDeliveryLeases: ReadonlyMap<string, number>;
  wakeConversationDeletionCleanup?(): void;
  processConversationDeletionCleanup(
    receipt: ConversationDeletionReceipt,
  ): Promise<boolean>;
}

export type ConversationDeletionResult = ConversationDeletionResponseDto;
export type ConversationDeleter=(conversationId:string,expectedAgentIds?:string[])=>Promise<ConversationDeletionResult>;

export function registerConversationRoutes(
  app: FastifyInstance,
  dependencies: ConversationRouteDependencies,
): {deleteConversation:ConversationDeleter;chatDeletionBatches:ReturnType<typeof registerChatDeletionBatches>} {
  const {
    store,
    workspace,
    engines,
    cachedModelOptions,
    appendWorkspace,
    generateConversationTitle,
    conversationDetail,
    agentHealth,
    teamDirectory,
    hasActiveRun,
    projectDeletionInProgress = () => false,
    deletingConversationIds,
    agentCreationConversationLeases,
    conversationDeliveryLeases,
    processConversationDeletionCleanup,
  } = dependencies;
  app.get<{ Params: { id: string }; Querystring: CollectionQuery }>("/api/projects/:id/team-directory", async (request, reply) => {
    if (!store.getProject(request.params.id)) return reply.code(404).send({ error: "project not found" });
    try {
      const normalizedSearch = request.query.search?.trim().toLocaleLowerCase() ?? "";
      const page = sqliteCollectionPage(store.sqlite, request.query, {
        baseSql: `
          SELECT id, title, updated_at
          FROM agents
          WHERE project_id = ? AND deleted_at IS NULL AND ${activeAgentProductSql('agents',requestProduct(request))}
            ${normalizedSearch ? "AND lower(title || ' ' || active_engine || ' ' || COALESCE(model, '')) LIKE ? ESCAPE char(92)" : ""}
        `,
        params: normalizedSearch
          ? [request.params.id, `%${normalizedSearch.replace(/[\\%_]/g, match => `\\${match}`)}%`]
          : [request.params.id],
        order: "title",
        scope: `team-directory:${request.params.id}:${requestProduct(request)}`,
        generationKeys: [collectionGenerationKey("agents", `project:${request.params.id}`)],
        hydrate: id => store.getAgent(id),
      });
      const directory = teamDirectory(request.params.id, undefined, undefined, page.items.map(agent => agent.id), { kind: "operator" });
      applyCollectionPageHeaders(reply, page);
      return { ...directory, totalAgents: page.total, hasMoreAgents: page.hasMore, ...(page.cursor ? { agentCursor: page.cursor } : {}) };
    } catch (error) {
      return sendCollectionPageError(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: CollectionQuery }>("/api/projects/:id/conversations", async (request, reply) => {
    if (!store.getProject(request.params.id)) return reply.code(404).send({ error: "project not found" });
    try {
      const normalizedSearch = request.query.search?.trim().toLocaleLowerCase() ?? "";
      const page = sqliteCollectionPage(store.sqlite, request.query, {
        baseSql: `
          SELECT id, title, updated_at
          FROM conversations
          WHERE project_id = ? AND ${activeChatProductSql('conversations',requestProduct(request))}
            ${normalizedSearch ? "AND lower(title) LIKE ? ESCAPE char(92)" : ""}
        `,
        params: normalizedSearch
          ? [request.params.id, `%${normalizedSearch.replace(/[\\%_]/g, match => `\\${match}`)}%`]
          : [request.params.id],
        order: "updated",
        scope: `project-conversations:${request.params.id}:${requestProduct(request)}`,
        generationKeys: [collectionGenerationKey("conversations", `project:${request.params.id}`)],
        hydrate: id => store.getConversation(id),
      });
      applyCollectionPageHeaders(reply, page);
      return page.items;
    } catch (error) {
      return sendCollectionPageError(reply, error);
    }
  });

  app.get<{ Params: { id: string }; Querystring: CollectionQuery }>(
    "/api/conversations/:id/members",
    async (request, reply) => {
      const conversation = store.getConversation(request.params.id);
      if (!conversation) return reply.code(404).send({ error: "conversation not found" });
      try {
        const normalizedSearch = request.query.search?.trim().toLocaleLowerCase() ?? "";
        const page = sqliteCollectionPage(store.sqlite, request.query, {
          baseSql: `
            SELECT agent.id, agent.title, agent.updated_at
            FROM agents agent
            WHERE agent.conversation_id = ? AND agent.deleted_at IS NULL AND ${activeAgentProductSql('agent',requestProduct(request),true)}
              ${normalizedSearch ? "AND lower(agent.title || ' ' || agent.active_engine || ' ' || COALESCE(agent.model, '')) LIKE ? ESCAPE char(92)" : ""}
          `,
          params: normalizedSearch
            ? [conversation.id, `%${normalizedSearch.replace(/[\\%_]/g, match => `\\${match}`)}%`]
            : [conversation.id],
          order: "title",
          scope: `conversation-members:${conversation.id}:${requestProduct(request)}`,
          generationKeys: [
            collectionGenerationKey("agents", `project:${conversation.projectId}`),
            collectionGenerationKey("memberships", `conversation:${conversation.id}`),
          ],
          hydrate: id => store.getAgent(id),
        });
        applyCollectionPageHeaders(reply, page);
        return page.items;
      } catch (error) {
        return sendCollectionPageError(reply, error);
      }
    },
  );

  app.post<{
    Params: { id: string };
    Headers: { "idempotency-key"?: string };
    Body: unknown;
  }>("/api/projects/:id/conversations", async (request, reply) => {
    if (projectDeletionInProgress(request.params.id)) {
      return reply.code(409).send({ error: "Project deletion is in progress" });
    }
    const idempotencyKey = request.headers["idempotency-key"]?.trim();
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,128}$/u.test(idempotencyKey)) {
      return reply.code(400).send({ error: "a valid Chat creation idempotency key is required" });
    }
    const bodyError = conversationMutationBodyError(request.body, "create");
    if (bodyError) return reply.code(400).send({ error: bodyError });
    const body = request.body as CreateConversationRequest;
    const title = body.title?.trim() || "New Chat";
    const creationIdentity = {
      idempotencyKey,
      payloadHash: createHash("sha256").update(stableJson({
        title,
        defaultEngine: body.defaultEngine ?? null,
        defaultModel: body.defaultModel ?? null,
        defaultEffort: body.defaultEffort ?? null,
        defaultSpeed: body.defaultSpeed ?? null,
      })).digest("hex"),
    };
    try {
      const replay = store.getConversationCreation(request.params.id, creationIdentity);
      if (replay) {
        try { await localMemoryFor(app)?.verifyChat(replay.id); }
        catch { return reply.code(409).send({error:'Chat exists, but its memory setup is incomplete. The Chat and existing memory were preserved. Submitted collection creation is not repeated automatically; review memory health.',code:'memory_provision_pending',chatId:replay.id}); }
        return replay;
      }
    } catch (error) {
      return reply.code(409).send({
        error: error instanceof Error ? error.message : "Chat creation replay conflict",
      });
    }
    const project = store.getProject(request.params.id);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (body.defaultEngine && !engines.has(body.defaultEngine)) {
      return reply.code(400).send({ error: "unknown engine" });
    }
    if (!body.defaultEngine && (body.defaultModel || body.defaultEffort || body.defaultSpeed)) {
      return reply.code(400).send({ error: "default engine is required when selecting a model, effort, or speed" });
    }
    const defaultEngine = body.defaultEngine ?? project.defaultEngine;
    const registration = engines.get(defaultEngine);
    if (!registration) return reply.code(400).send({ error: "unknown engine" });
    const projectModelOptions = cachedModelOptions(registration.adapter, project.id);
    const selectionError = runtimeSelectionError(
      registration.adapter,
      body.defaultModel,
      body.defaultEffort,
      projectModelOptions,
    );
    if (selectionError) return reply.code(400).send({ error: selectionError });
    const resolved = concreteRuntimeSelection(registration.adapter, [
      { model: body.defaultModel, effort: body.defaultEffort },
      project.defaultEngine === defaultEngine ? { model: project.defaultModel, effort: project.defaultEffort } : undefined,
      workspace.getPreferences().engineDefaults?.[defaultEngine],
    ], projectModelOptions);
    const speedError = runtimeSpeedSelectionError(
      registration.adapter,
      resolved.model,
      body.defaultSpeed,
      projectModelOptions,
    );
    if (speedError) return reply.code(400).send({ error: speedError });
    let freshlyCommittedChatId: string | undefined;
    const conversation = store.createConversation(request.params.id, {
      title,
      defaultEngine,
      ...resolved,
      ...(body.defaultSpeed ? { defaultSpeed: body.defaultSpeed } : {}),
    }, creationIdentity, undefined, chatId => { localMemoryFor(app)?.reserveNewChat(chatId,true); freshlyCommittedChatId = chatId; });
    if (freshlyCommittedChatId) {
      try { await localMemoryFor(app)?.provisionNewChat(freshlyCommittedChatId); }
      catch { return reply.code(409).send({error:'Chat was created, but its memory setup is incomplete. The Chat and existing memory were preserved. Submitted collection creation is not repeated automatically; review memory health.',code:'memory_provision_pending',chatId:freshlyCommittedChatId}); }
    }
    appendWorkspace({ type: "conversation_changed", projectId: request.params.id, conversationId: conversation.id, action: "created" });
    appendWorkspace({ type: "project_changed", projectId: request.params.id, action: "used" });
    return conversation;
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string; cursor?: string; focusId?: string } }>("/api/conversations/:id", async (request, reply) => {
    const limit = Math.min(1_000, Math.max(1, Number(request.query.limit ?? 100) || 100));
    try {
      const detail = conversationDetail(request.params.id, { limit, cursor: request.query.cursor, focusId: request.query.focusId });
      if (!detail) return reply.code(404).send({ error: "conversation not found" });
      const archive = store.sqlite.prepare("SELECT archived_at FROM chat_archives WHERE conversation_id=?").get(request.params.id) as { archived_at: string | null } | undefined;
      if (archive) return {
        ...detail,
        conversation: { ...detail.conversation, ...(archive.archived_at ? { archivedAt: archive.archived_at } : { archivePending: true }) },
      };
      const blockingAgents = chatArchiveHeldWork(store, request.params.id).filter(item => item.blocksNewWork).map(item => item.agentTitle);
      return blockingAgents.length ? {
        ...detail, conversation: { ...detail.conversation, archivedWorkBlockingAgents: [...new Set(blockingAgents)] },
      } : detail;
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "invalid history cursor" });
    }
  });

  app.post<{ Params: { id: string } }>("/api/conversations/:id/generate-title", async (request, reply) => {
    if (!store.getConversation(request.params.id)) return reply.code(404).send({ error: "conversation not found" });
    if (chatArchiveBlocksChat(store.sqlite, request.params.id)) return { title: store.getConversation(request.params.id)!.title, generated: false };
    return generateConversationTitle(request.params.id);
  });

  app.get<{ Params: { id: string } }>("/api/conversations/:id/agent-health", async (request, reply) => {
    const master = store.getConversation(request.params.id);
    if (!master) return reply.code(404).send({ error: "conversation not found" });
    const agents = store.listAgents(master.projectId).filter((agent) => agent.conversationId === master.id);
    return agentHealth({ type: "conversation", id: master.id }, agents);
  });

  app.patch<{
    Params: { id: string };
    Body: unknown;
  }>("/api/conversations/:id", async (request, reply) => {
    const bodyError = conversationMutationBodyError(request.body, "patch");
    if (bodyError) return reply.code(400).send({ error: bodyError });
    const body = request.body as UpdateConversationRequest;
    const current = store.getConversation(request.params.id);
    if (!current) return reply.code(404).send({ error: "conversation not found" });
    if (deletingConversationIds.has(current.id)) {
      return reply.code(409).send({ error: "Chat deletion is already in progress" });
    }
    if ((agentCreationConversationLeases.get(current.id) ?? 0) > 0) {
      return reply.code(409).send({
        error: "Wait for Agent creation to finish before changing this Chat",
      });
    }
    if (body.defaultEngine && !engines.has(body.defaultEngine)) {
      return reply.code(400).send({ error: "unknown engine" });
    }
    const defaultEngine = body.defaultEngine === null ? undefined : body.defaultEngine ?? current.defaultEngine;
    const defaultModel = body.defaultModel === null ? undefined : body.defaultModel ?? current.defaultModel;
    const defaultEffort = body.defaultEffort === null ? undefined : body.defaultEffort ?? current.defaultEffort;
    const defaultSpeed = body.defaultSpeed === null ? undefined : body.defaultSpeed ?? current.defaultSpeed;
    if (!defaultEngine && (defaultModel || defaultEffort || defaultSpeed)) {
      return reply.code(400).send({ error: "default engine is required when selecting a model, effort, or speed" });
    }
    if (defaultEngine) {
      const configuredDefaultEngine = engines.get(defaultEngine);
      if (!configuredDefaultEngine) return reply.code(400).send({ error: "unknown engine" });
      const selectionError = runtimeSelectionError(
        configuredDefaultEngine.adapter,
        defaultModel,
        defaultEffort,
        cachedModelOptions(configuredDefaultEngine.adapter, current.projectId),
      );
      if (selectionError) return reply.code(400).send({ error: selectionError });
      const speedError = runtimeSpeedSelectionError(
        configuredDefaultEngine.adapter,
        defaultModel,
        defaultSpeed,
        cachedModelOptions(configuredDefaultEngine.adapter, current.projectId),
      );
      if (speedError) return reply.code(400).send({ error: speedError });
    }
    const conversation = store.updateConversation(request.params.id, body);
    if (conversation && (current.title !== conversation.title || Object.keys(body).some(key => key !== "title"))) {
      appendWorkspace({ type: "conversation_changed", projectId: conversation.projectId, conversationId: conversation.id, action: "updated",
        ...(current.title !== conversation.title ? { titleChange: {
          previousTitle: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(current.title))), title: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(conversation.title))),
          actor: { kind: "operator_api" }, origin: "operator_request", requestId: request.id,
        } } : {}) });
    }
    return conversation;
  });

  const admitConversationDeletion = (conversationId: string, expectedAgentIds?: string[]) => {
    const current = store.getConversation(conversationId);
    const pending = store.getConversationDeletionReceipt(conversationId);
    if (projectDeletionInProgress(current?.projectId ?? pending?.projectId ?? "")) {
      throw Object.assign(new Error("Project deletion is already in progress"), { statusCode: 409 });
    }
    if (pending) return pending;
    if (!current) throw Object.assign(new Error("conversation not found"), { statusCode: 404 });
    if (store.sqlite.prepare("SELECT 1 FROM chat_archives WHERE conversation_id=? AND archived_at IS NULL").get(current.id)) {
      throw Object.assign(new Error("Finish archiving this Chat before deleting it"), { statusCode: 409 });
    }
    if (deletingConversationIds.has(current.id)) {
      throw Object.assign(new Error("Chat deletion is already in progress"), { statusCode: 409 });
    }
    if ((agentCreationConversationLeases.get(current.id) ?? 0) > 0) {
      throw Object.assign(new Error("Wait for Agent creation to finish before deleting this Chat"), { statusCode: 409 });
    }
    if ((conversationDeliveryLeases.get(current.id) ?? 0) > 0) {
      throw Object.assign(new Error("Wait for message delivery to finish before deleting this Chat"), { statusCode: 409 });
    }
    const linkedAgents = store.sqlite.prepare(`
      SELECT id FROM agents WHERE project_id = ? AND conversation_id = ? AND deleted_at IS NULL ORDER BY id
    `).all(current.projectId, current.id) as { id: string }[];
    if (expectedAgentIds) {
      const expected = [...expectedAgentIds].sort();
      if (linkedAgents.length !== expected.length || linkedAgents.some(({ id }, index) => id !== expected[index])) {
        throw Object.assign(new Error("Assigned Agents changed. Review the current list before deleting this Chat."), { statusCode: 409 });
      }
    }
    if (linkedAgents.some(({ id }) => hasActiveRun(id))) {
      throw Object.assign(new Error("Stop active Agents before deleting this Chat."), { statusCode: 409 });
    }
    try {
      return store.markConversationDeletionPending(current.id);
    } catch (error) {
      throw Object.assign(new Error(describeChatDeletionIntentFailure(error), { cause: error }), {
        statusCode: 503, cleanupPending: false, retryable: true,
      });
    }
  };
  const deletionResult = (receipt: ConversationDeletionReceipt, replayed: boolean): ConversationDeletionResult => {
    const deleted = receipt.canonicalDeletionCompleted;
    return {
      deleted,
      deletionReceiptId: receipt.conversationId,
      cleanupPending: !deleted || !(receipt.storageCleanupCompleted && receipt.serverCleanupCompleted),
      ...(!deleted ? { deletionPending: true, retryable: true } : {}),
      ...(replayed ? { replayed: true } : {}),
    };
  };
  const deleteConversation: ConversationDeleter = async (conversationId, expectedAgentIds) => {
    const replayed = Boolean(store.getConversationDeletionReceipt(conversationId));
    const receipt = admitConversationDeletion(conversationId, expectedAgentIds);
    deletingConversationIds.add(conversationId);
    await processConversationDeletionCleanup(receipt);
    return deletionResult(store.getConversationDeletionReceipt(conversationId)!, replayed);
  };
  app.get<{ Params: { id: string } }>("/api/conversations/:id/deletion", async (request, reply) => {
    const receipt = store.getConversationDeletionReceipt(request.params.id);
    if (receipt) return deletionResult(receipt, true);
    if (store.getConversation(request.params.id)) return { state: "available" };
    return reply.code(404).send({ error: "Chat deletion outcome is unavailable." });
  });
  const chatDeletionBatches = registerChatDeletionBatches(app, {
    store,
    admit: admitConversationDeletion,
    registerPending: id => { deletingConversationIds.add(id); },
    wake: () => dependencies.wakeConversationDeletionCleanup?.(),
  });
  app.delete<{ Params: { id: string }; Body: unknown }>("/api/conversations/:id", async (request, reply) => {
    const body = request.body;
    if (body !== undefined && (
      !body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => key !== "expectedAgentIds") ||
      !Array.isArray((body as { expectedAgentIds?: unknown }).expectedAgentIds) ||
      (body as { expectedAgentIds: unknown[] }).expectedAgentIds.some(id =>
        typeof id !== "string" || !id || id.length > 200) ||
      new Set((body as { expectedAgentIds: string[] }).expectedAgentIds).size !==
        (body as { expectedAgentIds: string[] }).expectedAgentIds.length
    )) return reply.code(400).send({ error: "expectedAgentIds must be a list of distinct Agent IDs" });
    const expectedAgentIds = body === undefined
      ? undefined
      : (body as { expectedAgentIds: string[] }).expectedAgentIds;
    try {
      const result=await deleteConversation(request.params.id,expectedAgentIds);
      return reply.code(result.deleted?200:202).send(result);
    } catch(error) {
      const failure=error as Error&{statusCode?:number;cleanupPending?:boolean;retryable?:boolean};
      if(!failure.statusCode)throw error;
      return reply.code(failure.statusCode).send({error:failure.message,
        ...(failure.cleanupPending===undefined?{}:{cleanupPending:failure.cleanupPending}),
        ...(failure.retryable===undefined?{}:{retryable:failure.retryable})});
    }
  });
  return {deleteConversation, chatDeletionBatches};

}
