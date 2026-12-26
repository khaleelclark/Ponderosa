import { historyArtifactReferences } from "../communication-artifacts.js";
import { chatBrowserOwnerId } from "@ponderosa/core";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AgentStore, CoordinationV3Store, StoredLogEvent, WorkspaceStore } from "@ponderosa/agents";
import {
  CompactionHistoryQueryError,
  normalizeCompactionHistoryQuery,
  publishManagedArtifactContentAsync,
} from "@ponderosa/agents";
import { PONDEROSA_HISTORY_TOOL, PONDEROSA_IMPORT_FILE_TOOL } from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import {
  browserUploadEligibility,
  validBrowserActionSelector,
  BrowserSessionError,
  type BrowserSessionManager,
  type BrowserScope,
} from "../browser-session-manager.js";
import { activeChatResourceOwner, retainedRuntimeResources } from "../product-scope.js";
import { BrowserDriverActionError } from "../chrome-cdp-driver.js";
import { managedBrowserDisabled } from "../browser-security.js";
import type { BrowserProfileAuthority } from "../browser-profile-authority.js";
import type {
  ActiveRun,
  AgentMessageCapability,
} from "../app-contracts.js";
import type { ProjectBrowserGrant } from "./browsers.js";
import type { AssetStore, GeneratedArtifactImportReceipt } from "../assets.js";
import { legacyPublicationDecision, FilePublicationError, publicationOwnerIsCurrent, readPublicationSource } from "../file-publication.js";

interface AgentRuntimeToolRoutesContext {
  // Kept for existing route callers; roots no longer gate host-file publication.
  allowedImportRoots?: string[];
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  agentMessageCapabilities: ReadonlyMap<string, AgentMessageCapability>;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  browserSessions: BrowserSessionManager;
  projectBrowserSessions: BrowserSessionManager;
  browserProfiles: BrowserProfileAuthority;
  workspace: WorkspaceStore;
  publishWorkspaceSince(cursor: number): void;
  projectBrowserGrants: Map<string, ProjectBrowserGrant>;
  deletingProjectIds: ReadonlySet<string>;
  deletingAgentIds: ReadonlySet<string>;
  deletingConversationIds: ReadonlySet<string>;
  dataDir: string;
  assets: AssetStore;
  publish(agentId: string, stored: StoredLogEvent): void;
  projectBrowserScope(projectId: string, grant?: { agentId: string; runId: string }): BrowserScope;
  capabilityOwnsAuthoritativeRun(
    capability: AgentMessageCapability,
    run: ActiveRun | undefined,
  ): boolean;
}

function browserDriverSessionError(error: BrowserDriverActionError): BrowserSessionError {
  switch (error.reason) {
    case "page_not_found":
      return new BrowserSessionError(
        "The active browser page is no longer available. Open or activate a page and retry.",
        404,
        error.reason,
      );
    case "last_page":
      return new BrowserSessionError("The last browser page cannot be closed.", 409, error.reason);
    case "selector_count_timeout":
      return new BrowserSessionError("The selected page element could not be counted before the deadline; no input was attempted.", 409, error.reason);
    case "selector_count_unconfirmed":
      return new BrowserSessionError("The selected page element could not be counted; no input was attempted.", 409, error.reason);
    case "invalid_selector":
      return new BrowserSessionError("The browser selector is invalid.", 400, error.reason);
    case "selector_not_found":
      return new BrowserSessionError("The browser could not find that page element.", 404, error.reason);
    case "selector_ambiguous":
      return new BrowserSessionError("The selector matched multiple elements. Inspect and use a unique selector.", 409, error.reason);
    case "selector_not_interactable":
      return new BrowserSessionError("The selected element is covered or not currently interactable. Inspect before retrying.", 409, error.reason);
    case "click_unconfirmed":
      return new BrowserSessionError("The click could not be confirmed and may have taken effect. Inspect before any retry.", 409, error.reason);
    case "fill_unconfirmed":
      return new BrowserSessionError("The field input could not be confirmed and may have partially changed the field. Inspect before retrying.", 409, error.reason);
    case "selector_not_editable":
      return new BrowserSessionError("The selected page element cannot be edited.", 409, error.reason);
    case "upload_disabled":
      return new BrowserSessionError("Browser file uploads are unavailable for this session.", 503, error.reason);
    case "selector_not_file_input":
      return new BrowserSessionError("The selected page element is not a file input.", 409, error.reason);
    case "file_input_disabled":
      return new BrowserSessionError("The selected file input is disabled.", 409, error.reason);
    case "file_type_not_accepted":
      return new BrowserSessionError("The selected file input does not accept this file type.", 415, error.reason);
    case "no_pending_file_chooser":
      return new BrowserSessionError("No browser file chooser is waiting for a file.", 409, error.reason);
    case "stale_file_chooser":
      return new BrowserSessionError("The browser file chooser expired. Open it again and retry.", 409, error.reason);
    case "unsupported_file_chooser":
      return new BrowserSessionError("This browser file chooser is not supported.", 409, error.reason);
    case "stale_upload_context":
      return new BrowserSessionError("The browser page changed before the file could be attached. Retry on the current page.", 409, error.reason);
    case "upload_verification_failed":
      return new BrowserSessionError("The browser could not verify that the file was attached.", 409, error.reason);
  }
}
function importedArtifactMediaType(file: string): string {
  const extension = path.extname(file).toLowerCase();
  return ({
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".jar": "application/java-archive",
    ".md": "text/plain", ".txt": "text/plain", ".csv": "text/plain", ".log": "text/plain",
    ".json": "application/json", ".html": "text/html", ".zip": "application/zip",
  } as Record<string, string>)[extension] ?? "application/octet-stream";
}
function stableImportArtifactId(projectId: string, runId: string, toolCallId: string): string {
  return `import_${createHash("sha256")
    .update(projectId).update("\0").update(runId).update("\0").update(toolCallId)
    .digest("hex").slice(0, 48)}`;
}


export function registerAgentRuntimeToolRoutes(
  app: FastifyInstance,
  context: AgentRuntimeToolRoutesContext,
): void {
  const {
    store,
    coordinationV3,
    agentMessageCapabilities,
    activeRuns,
    browserSessions,
    projectBrowserSessions,
    browserProfiles,
    workspace,
    publishWorkspaceSince,
    projectBrowserGrants,
    deletingProjectIds,
    deletingAgentIds,
    deletingConversationIds,
    projectBrowserScope,
    capabilityOwnsAuthoritativeRun,
    dataDir,
    assets,
    publish,
  } = context;
  // Keep the browser selected by a Run even after a shared control grant is revoked.
  const savedBrowserUsedByRun = new WeakSet<ActiveRun>();
  const chromeRoutes = new WeakMap<ActiveRun, {
    sessionId: string; fallback: boolean; pine?: boolean; requireInspect?: boolean;
    attempts: Set<string>;
    uncertainAttemptId?: string;
    lastConfirmed?: { operation: string; pageId?: string; attemptId?: string };
  }>();
  const projectImportReceipt = (
    receipt: GeneratedArtifactImportReceipt,
    recoveryArtifactIds?: Map<string, Set<string>>,
  ) => {
    const artifact = receipt.artifact;
    const project = store.getProject(artifact.projectId);
    const agent = store.getAgent(artifact.agentId);
    if (!project || !agent || !assets.generatedArtifactImportIsAvailable(receipt)) {
      assets.quarantineGeneratedArtifactImport(receipt);
      return undefined;
    }
    const catalogArtifact = {
      ...artifact,
      visibility: "project" as const,
      pinned: false,
    };
    let artifactIds = recoveryArtifactIds?.get(agent.id);
    if (recoveryArtifactIds && !artifactIds) {
      artifactIds = new Set(store.readEvents(agent.id).flatMap(({ event }) =>
        event.type === "generated_artifact" ? [event.artifactId] : []));
      recoveryArtifactIds.set(agent.id, artifactIds);
    }
    const existing = artifactIds?.has(artifact.id) ?? store.readEvents(agent.id).some(({ event }) =>
      event.type === "generated_artifact" && event.artifactId === artifact.id);
    let captured: StoredLogEvent | undefined;
    if (!existing) {
      captured = store.appendEvent(agent.id, {
        type: "generated_artifact",
        artifactId: artifact.id,
        executionId: artifact.executionId ?? receipt.runId,
        path: artifact.path,
        sourcePath: artifact.sourcePath ?? artifact.path,
        name: artifact.summary,
        mediaType: artifact.mediaType,
        size: artifact.size,
        sha256: artifact.sha256,
        visibility: "project",
      }, artifact.createdAt);
    }
    artifactIds?.add(artifact.id);
    store.recordProjectArtifact(catalogArtifact);
    assets.markGeneratedArtifactImportProjected(receipt);
    if (captured) publish(agent.id, captured);
    return catalogArtifact;
  };

  // This synchronous recovery batch shares scans; later requests read current history.
  {
    const recoveryArtifactIds = new Map<string, Set<string>>();
    for (const receipt of assets.pendingGeneratedArtifactImports()) {
      projectImportReceipt(receipt, recoveryArtifactIds);
    }
  }


  app.post<{
    Body: {
      action?: unknown;
      source?: unknown;
      reference?: unknown;
      continuation?: unknown;
      x?: unknown;
      y?: unknown;
      delta_x?: unknown;
      delta_y?: unknown;
      query?: unknown;
      communicationEventId?: unknown;
      limit?: unknown;
      before?: unknown;
      after?: unknown;
    };
  }>("/api/agent-history", async (request, reply) => {
    const startedAt = performance.now();
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = token ? agentMessageCapabilities.get(token) : undefined;
    const active = capability ? activeRuns.get(capability.agentId) : undefined;
    const agent = capability ? store.getAgent(capability.agentId) : undefined;
    if (!capability || !active || !agent || !capabilityOwnsAuthoritativeRun(capability, active) ||
        active.messageCapability !== token) {
      return reply.code(401).send({ error: "history capability is not authorized for an active run" });
    }
    if (!capability.availableToolNames?.includes(PONDEROSA_HISTORY_TOOL.name)) {
      return reply.code(403).send({ error: "History is not authorized by the server-issued tool set." });
    }
    const requestedSource = request.body?.source;
    if (requestedSource !== undefined && requestedSource !== "canonical" && requestedSource !== "imported") {
      return reply.code(400).send({ error: "source must be canonical or imported" });
    }
    const owner = activeChatResourceOwner(store, "agent", agent.id);
    const ownsResource = owner ? owner.projectId === agent.projectId
      : Boolean(capability.v3SchedulerRunId) && Number.isSafeInteger(capability.v3FencingToken) &&
        retainedRuntimeResources(store, { conversationId: agent.conversationId, agentId: agent.id,
          runId: capability.v3SchedulerRunId, fencingToken: capability.v3FencingToken }).has(agent.id);
    const ownerChat=store.getConversation(agent.conversationId);
    const routedChat = capability.conversationId ? store.getConversation(capability.conversationId) : ownerChat;
    if(!ownsResource||!ownerChat||ownerChat.deletedAt||ownerChat.projectId!==agent.projectId||
        !routedChat || routedChat.deletedAt || routedChat.projectId !== agent.projectId ||
        context.deletingConversationIds.has(routedChat.id) ||
        active.controller.signal.aborted||context.deletingProjectIds.has(agent.projectId)||
        context.deletingAgentIds.has(agent.id)||context.deletingConversationIds.has(agent.conversationId)||
        active.conversationId!==capability.conversationId){
      return reply.code(403).send({error:'History requires a live authorized Agent and Chat owner.'});
    }
    const requestedAction = request.body?.action;
    if (requestedSource === "imported") {
      const archiveVersion = capability.importedHistoryArchiveVersion;
      if (!archiveVersion) {
        return reply.code(403).send({ error: "Imported history is not authorized by this Run’s archive grant." });
      }
      if (active.conversationId !== agent.conversationId || capability.conversationId !== agent.conversationId) {
        return reply.code(403).send({error:'Imported history requires the exact owning Chat.'});
      }
      const action = requestedAction === "read" ? "read" as const : "search" as const;
      const rawQuery = typeof request.body?.query === "string" ? request.body.query : "";
      const rawReference = typeof request.body?.reference === "string" ? request.body.reference : "";
      const rawContinuation = request.body?.continuation;
      const appendAudit = (input: {
        normalizedQuery?: string;
        outcome: "results" | "no_match" | "rejected";
        reason?: string;
        eligibleMessages?: number;
        matchedMessages?: number;
        selected?: Array<{ reference: string; contentSha256: string; startCodePoint?: number; endCodePoint?: number }>;
        responseUtf8Bytes?: number;
        hasMore?: boolean;
      }) => store.appendEvent(agent.id, {
        type: "compaction_history_retrieval",
        source: "imported",
        executionId: active.executionId,
        runId: active.runId,
        archiveVersion,
        action,
        ...(action === "search" ? { query: rawQuery.trim().slice(0, 200), strategy: "lexical" as const } : {
          reference: rawReference.slice(0, 2048),
        }),
        ...(input.normalizedQuery ? { normalizedQuery: input.normalizedQuery } : {}),
        querySha256: createHash("sha256").update(action === "search" ? rawQuery.trim()
          : `read:${rawReference}:${typeof rawContinuation === "string" ? rawContinuation : ""}`).digest("hex"),
        outcome: input.outcome,
        ...(input.reason ? { reason: input.reason } : {}),
        scannedMessages: input.eligibleMessages ?? 0,
        eligibleMessages: input.eligibleMessages ?? 0,
        matchedMessages: input.matchedMessages ?? 0,
        selected: input.selected ?? [],
        responseUtf8Bytes: input.responseUtf8Bytes ?? 0,
        hasMore: input.hasMore ?? false,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      });
      try {
        const allowedKeys = new Set(["action", "source", "query", "reference", "continuation", "limit", "before", "after"]);
        if (request.body && Object.keys(request.body).some(key => !allowedKeys.has(key))) {
          throw new CompactionHistoryQueryError("imported history request contains an unsupported field");
        }
        if (requestedAction !== "search" && requestedAction !== "read") {
          throw new CompactionHistoryQueryError("action must be search or read");
        }
        const availability = store.getImportedHistoryAvailability(agent.id);
        if (availability.status === "unavailable" || availability.archiveVersion !== archiveVersion) {
          const code = availability.status === "unavailable" ? "imported_history_unavailable" : "imported_history_version_changed";
          appendAudit({ outcome: "rejected", reason: code });
          return reply.code(409).send({ code, error: "Imported history archive is unavailable or changed since this Run was authorized." });
        }
        if (availability.status === "preparing") {
          appendAudit({ outcome: "rejected", reason: "imported_history_index_preparing" });
          return reply.code(503).send({ code: "imported_history_index_preparing", error: "Imported History: Index Preparing. Normal Agent work remains available; retry this retrieval later." });
        }
        if (action === "read") {
          const { before, after } = request.body ?? {};
          if (before !== undefined && (!Number.isSafeInteger(before) || Number(before) < 0 || Number(before) > 2) ||
              after !== undefined && (!Number.isSafeInteger(after) || Number(after) < 0 || Number(after) > 2)) {
            throw new CompactionHistoryQueryError("before and after must be integers from 0 to 2");
          }
          if (!rawReference || rawReference.length > 2048 ||
              rawContinuation !== undefined && (typeof rawContinuation !== "string" || !rawContinuation || rawContinuation.length > 4096)) {
            throw new CompactionHistoryQueryError("imported read requires a valid reference and optional continuation");
          }
          const { response, audit } = store.readImportedHistory({
            agentId: agent.id, archiveVersion, reference: rawReference,
            ...(typeof rawContinuation === "string" ? { continuation: rawContinuation } : {}),
            ...(before !== undefined ? { before: Number(before) } : {}),
            ...(after !== undefined ? { after: Number(after) } : {}),
          });
          appendAudit({ outcome: "results", eligibleMessages: audit.eligibleMessages,
            matchedMessages: response.messages.length, selected: audit.selected,
            responseUtf8Bytes: response.utf8Bytes, hasMore: response.messages.some(message => !message.complete) });
          return response;
        }
        if (request.body?.reference !== undefined || rawContinuation !== undefined ||
            request.body?.before !== undefined || request.body?.after !== undefined) {
          throw new CompactionHistoryQueryError("imported search does not accept read fields");
        }
        const normalized = normalizeCompactionHistoryQuery(rawQuery);
        const limit = request.body?.limit;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 8)) {
          throw new CompactionHistoryQueryError("limit must be an integer from 1 to 8");
        }
        const { response, audit } = store.searchImportedHistory({
          agentId: agent.id, archiveVersion, query: rawQuery,
          ...(limit !== undefined ? { limit: Number(limit) } : {}),
        });
        appendAudit({ normalizedQuery: normalized.normalizedQuery, outcome: response.noMatch ? "no_match" : "results",
          eligibleMessages: response.eligibleMessages, matchedMessages: response.hits.length,
          selected: audit.selected, responseUtf8Bytes: response.utf8Bytes, hasMore: response.hasMore });
        return response;
      } catch (error) {
        if (!(error instanceof CompactionHistoryQueryError)) throw error;
        appendAudit({ outcome: "rejected", reason: error.message });
        return reply.code(400).send({ error: error.message });
      }
    }
    const historyBoundary = capability.historyRetrievalBoundary;
    if (!historyBoundary) {
      return reply.code(401).send({ error: "canonical history capability is not authorized for this accepted run boundary" });
    }
    const action = requestedAction === "read" ? "read" as const : "search" as const;
    const rawQuery = typeof request.body?.query === "string" ? request.body.query : "";
    const rawCommunicationEventId = typeof request.body?.communicationEventId === "string"
      ? request.body.communicationEventId : "";
    const rawLimit = request.body?.limit;
    const rawBefore = request.body?.before;
    const rawAfter = request.body?.after;
    const strategy = "lexical" as const;
    const appendAudit = (input: {
      normalizedQuery?: string;
      outcome: "results" | "no_match" | "rejected";
      reason?: string;
      eligibleMessages?: number;
      matchedMessages?: number;
      selected?: Array<{
        communicationEventId: string;
        contentSha256: string;
        matchBasis?: "lexical";
        startCodePoint?: number; endCodePoint?: number; totalCodePoints?: number; complete?: boolean;
      }>;
      excludedCurrentContextEventIds?: string[];
      responseUtf8Bytes?: number;
      hasMore?: boolean;
    }) => store.appendEvent(agent.id, {
      type: "compaction_history_retrieval",
      executionId: active.executionId,
      runId: active.runId,
      action,
      ...(action === "search" ? { query: rawQuery.trim().slice(0, 200), strategy } : {
        communicationEventId: rawCommunicationEventId.trim().slice(0, 200),
      }),
      ...(input.normalizedQuery ? { normalizedQuery: input.normalizedQuery } : {}),
      querySha256: createHash("sha256").update(
        action === "search" ? rawQuery.trim() : `read:${rawCommunicationEventId.trim()}`,
      ).digest("hex"),
      ...(action === "search" ? { strategy } : {}),
      compactionCutoffOrdinal: historyBoundary.canonicalOrdinal,
      outcome: input.outcome,
      ...(input.reason ? { reason: input.reason } : {}),
      scannedMessages: input.eligibleMessages ?? 0,
      eligibleMessages: input.eligibleMessages ?? 0,
      matchedMessages: input.matchedMessages ?? 0,
      selected: input.selected ?? [],
      excludedCurrentContextEventIds: input.excludedCurrentContextEventIds ?? [],
      responseUtf8Bytes: input.responseUtf8Bytes ?? 0,
      hasMore: input.hasMore ?? false,
      durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
    });
    try {
      const allowedKeys = new Set(["action", "source", "query", "communicationEventId", "continuation", "limit", "before", "after"]);
      if (request.body && Object.keys(request.body).some((key) => !allowedKeys.has(key))) {
        throw new CompactionHistoryQueryError("history request contains an unsupported field");
      }
      if (requestedAction !== "search" && requestedAction !== "read") {
        throw new CompactionHistoryQueryError("action must be search or read");
      }
      const common = {
        agentId: agent.id,
        ...(capability.conversationId ? { currentConversationId: capability.conversationId } : {}),
        boundary: historyBoundary,
        readableArtifactReferences: (event: import("@ponderosa/core").CommunicationEvent,
          chunk: { text: string; start: number; end: number }) =>
          historyArtifactReferences({ projectId: agent.projectId, agentId: agent.id, store, assets, event, chunk }),
        excludedCommunicationEventIds: new Set(
          capability.historyRetrievalExcludedCommunicationEventIds,
        ),
      };
      if (action === "read") {
        if (rawBefore !== undefined && (!Number.isSafeInteger(rawBefore) || Number(rawBefore) < 0 || Number(rawBefore) > 2) ||
            rawAfter !== undefined && (!Number.isSafeInteger(rawAfter) || Number(rawAfter) < 0 || Number(rawAfter) > 2)) {
          throw new CompactionHistoryQueryError("before and after must be integers from 0 to 2");
        }
        const { response, audit } = store.readCompactionHistory({
          ...common,
          communicationEventId: rawCommunicationEventId,
          integrityKey: token!,
          ...(request.body?.continuation !== undefined ? { continuation: (()=>{
            if(typeof request.body.continuation!=='string'||request.body.continuation.length>256)throw new CompactionHistoryQueryError('invalid canonical history continuation');
            return request.body.continuation;
          })() } : {}),
          ...(rawBefore !== undefined ? { before: Number(rawBefore) } : {}),
          ...(rawAfter !== undefined ? { after: Number(rawAfter) } : {}),
        });
        appendAudit({
          outcome: "results",
          eligibleMessages: audit.eligibleMessages,
          matchedMessages: response.messages.length,
          selected: audit.selected,
          excludedCurrentContextEventIds: audit.excludedRecentTailEventIds,
          responseUtf8Bytes: response.utf8Bytes,
        });
        return response;
      }
      if (request.body?.continuation !== undefined) {
        throw new CompactionHistoryQueryError("search does not accept a read continuation");
      }
      const normalized = normalizeCompactionHistoryQuery(rawQuery);
      if (rawLimit !== undefined && (!Number.isSafeInteger(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 8)) {
        throw new CompactionHistoryQueryError("limit must be an integer from 1 to 8");
      }
      const { response, audit } = store.searchCompactionHistory({
        ...common,
        query: rawQuery,
        ...(rawLimit !== undefined ? { limit: Number(rawLimit) } : {}),
      });
      appendAudit({
        normalizedQuery: normalized.normalizedQuery,
        outcome: response.noMatch ? "no_match" : "results",
        eligibleMessages: response.eligibleMessages,
        matchedMessages: response.hits.length,
        selected: audit.selected,
        excludedCurrentContextEventIds: audit.excludedRecentTailEventIds,
        responseUtf8Bytes: response.utf8Bytes,
        hasMore: response.hasMore,
      });
      return response;
    } catch (error) {
      if (!(error instanceof CompactionHistoryQueryError)) throw error;
      let normalizedQuery: string | undefined;
      if (action === "search") {
        try { normalizedQuery = normalizeCompactionHistoryQuery(rawQuery).normalizedQuery; } catch { /* rejected */ }
      }
      appendAudit({ normalizedQuery, outcome: "rejected", reason: error.message });
      return reply.code(400).send({ error: error.message });
    }
  });

  app.post<{
    Body: { path?: unknown; toolCallId?: unknown };
  }>("/api/agent-import-file", async (request, reply) => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = token ? agentMessageCapabilities.get(token) : undefined;
    const active = capability ? activeRuns.get(capability.agentId) : undefined;
    const agent = capability ? store.getAgent(capability.agentId) : undefined;
    if (!capability || !active || !agent ||
        !capabilityOwnsAuthoritativeRun(capability, active) ||
        active.messageCapability !== token) {
      return reply.code(401).send({
        error: "file import capability is not authorized for an active run",
      });
    }
    if (!capability.availableToolNames?.includes(PONDEROSA_IMPORT_FILE_TOOL.name)) {
      return reply.code(403).send({ error: "File import is not authorized by the server-issued tool set." });
    }
    const requestedPath = typeof request.body?.path === "string"
      ? request.body.path.trim()
      : "";
    const toolCallId = typeof request.body?.toolCallId === "string"
      ? request.body.toolCallId.trim()
      : "";
    if (!requestedPath || requestedPath.length > 4096 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(requestedPath)) {
      return reply.code(400).send({
        error: "path must be a non-empty filesystem path of at most 4096 characters",
      });
    }
    if (!toolCallId || toolCallId.length > 256 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(toolCallId)) {
      return reply.code(400).send({
        error: "toolCallId must identify the provider tool call",
      });
    }
    const project = store.getChatContext(agent.conversationId);
    if (!project) {
      return reply.code(404).send({ error: "run Project is unavailable" });
    }
    const workingRoot = active.workingCopy.rootPath;
    const absoluteSourcePath = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(workingRoot, requestedPath);
    const authorityIsCurrent = () => {
      const current = activeRuns.get(agent.id);
      const owner = store.getAgent(agent.id);
      const chat = store.getConversation(agent.conversationId);
      return current === active && !active.controller.signal.aborted &&
        capabilityOwnsAuthoritativeRun(capability, current) && current.messageCapability === token &&
        owner?.projectId === agent.projectId && owner.conversationId === agent.conversationId &&
        Boolean(chat) &&
        !context.deletingAgentIds?.has(agent.id) && !context.deletingProjectIds?.has(agent.projectId) &&
        !context.deletingConversationIds?.has(agent.conversationId);
    };
    if (!authorityIsCurrent()) return reply.code(409).send({ code: "publication_cancelled", error: "Run authority ended before file import." });
    let publication: ReturnType<typeof legacyPublicationDecision>;
    try {
      publication = legacyPublicationDecision({
        workspace, store, coordinationV3, agentId: agent.id, projectId: agent.projectId,
        conversationId: agent.conversationId, runId: active.runId, coordinationRunId: capability.runId,
        sourcePath: absoluteSourcePath, authorityIsCurrent,
      });
    } catch (error) {
      if (error instanceof FilePublicationError) return reply.code(error.statusCode).send({
        error: error.message, code: error.code, ...(error.decisionId ? { decisionId: error.decisionId } : {}),
      });
      return reply.code(503).send({ code: "publication_storage_failure", error: "Existing publication state could not be read. Nothing was published. Retry this import request." });
    }
    const receiptRunId = publication?.runId ?? active.runId;
    const receiptToolCallId = publication ? `publication:${publication.approvalScope.operationId}` : toolCallId;
    const requestHash = createHash("sha256")
      .update(JSON.stringify({ path: absoluteSourcePath, ...(publication ? { operationId: publication.approvalScope.operationId, sha256: publication.approvalScope.sha256 } : {}) }))
      .digest("hex");
    const artifactResponse = (
      catalogArtifact: ReturnType<typeof projectImportReceipt>,
      body: Buffer,
    ) => {
      if (!catalogArtifact) throw new Error("file import projection is unavailable");
      const eligibility = browserUploadEligibility(catalogArtifact, body);
      const artifactRoot = `/api/projects/${encodeURIComponent(agent.projectId)}/artifacts/${encodeURIComponent(catalogArtifact.id)}`;
      return {
        artifact: {
          id: catalogArtifact.id,
          name: catalogArtifact.summary,
          mediaType: catalogArtifact.mediaType,
          size: catalogArtifact.size,
          sha256: catalogArtifact.sha256,
          previewUrl: `${artifactRoot}/preview`,
          downloadUrl: `${artifactRoot}/download`,
        },
        browserUpload: eligibility,
        ...(eligibility.eligible ? {
          next: { browserUpload: { artifact_id: catalogArtifact.id } },
        } : {}),
      };
    };
    const prior = assets.generatedArtifactImportReceipt(
      agent.projectId, receiptRunId, receiptToolCallId,
    );
    if (prior) {
      if (!authorityIsCurrent()) return reply.code(409).send({ code: "publication_cancelled", error: "Run authority ended before receipt recovery." });
      if (prior.requestHash !== requestHash) {
        return reply.code(409).send({
          error: "tool call was already used for a different file import",
        });
      }
      const catalogArtifact = projectImportReceipt(prior);
      if (!catalogArtifact) {
        return reply.code(409).send({ error: "file import could not be recovered" });
      }
      const resolved = assets.authoritativeGeneratedArtifact(agent.projectId, catalogArtifact);
      if (!resolved) {
        return reply.code(409).send({ error: "imported file content is unavailable" });
      }
      return artifactResponse(catalogArtifact, resolved.body);
    }
    const publicationIsCurrent = () => !publication ||
      workspace.getDecision(publication.id)?.status === "resolved" &&
      workspace.getDecision(publication.id)?.response?.optionId === "approve" &&
      Date.parse(publication.approvalScope.expiresAt) > Date.now() && publicationOwnerIsCurrent(store, publication);
    let source: Awaited<ReturnType<typeof readPublicationSource>>;
    try {
      source = await readPublicationSource(absoluteSourcePath, active.controller.signal);
    } catch (error) {
      if (error instanceof FilePublicationError) return reply.code(error.statusCode).send({ code: error.code, error: error.message });
      return reply.code(400).send({ code: "publication_unsafe_file", error: "The source file could not be read safely." });
    }
    if (publication && (source.body.length !== publication.approvalScope.size ||
        createHash("sha256").update(source.body).digest("hex") !== publication.approvalScope.sha256)) {
      return reply.code(409).send({ code: "publication_file_changed", error: "The source bytes differ from the approved file. Nothing was published." });
    }
    if (!authorityIsCurrent() || !publicationIsCurrent()) {
      return reply.code(409).send({ code: "publication_cancelled", error: "Run or publication authority ended before file import." });
    }
    const artifactId = stableImportArtifactId(agent.projectId, receiptRunId, receiptToolCallId);
    const extension = path.extname(source.name).toLowerCase();
    const name = publication?.approvalScope.filename ?? (source.name
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "_")
      .trim() || `imported-${artifactId}${extension}`);
    const mediaType = importedArtifactMediaType(name);
    const managedPath = `imported/${artifactId}${extension}`;
    try {
      const publishedArtifact = await publishManagedArtifactContentAsync(
        dataDir, agent.projectId, artifactId, source.body, active.controller.signal,
      );
      if (!authorityIsCurrent() || !publicationIsCurrent()) {
        return reply.code(409).send({ code: "publication_cancelled", error: "Run or publication authority ended during file import." });
      }
      const receipt = assets.registerPublishedGeneratedArtifactImport({
        id: artifactId,
        projectId: agent.projectId,
        agentId: agent.id,
        originAgentId: agent.id,
        executionId: active.executionId,
        kind: "generated_file",
        path: managedPath,
        sourcePath: absoluteSourcePath,
        summary: name,
        createdAt: new Date().toISOString(),
        mediaType,
        size: publishedArtifact.size,
        sha256: publishedArtifact.sha256,
      }, publishedArtifact, { runId: receiptRunId, toolCallId: receiptToolCallId, requestHash });
      const catalogArtifact = projectImportReceipt(receipt);
      if (!catalogArtifact) {
        return reply.code(409).send({ code: "publication_storage_failure", error: "File import could not be projected. Retry the same publication." });
      }
      return artifactResponse(catalogArtifact, source.body);
    } catch {
      if (!authorityIsCurrent() || !publicationIsCurrent()) {
        return reply.code(409).send({ code: "publication_cancelled", error: "Run or publication authority ended during file import." });
      }
      return reply.code(503).send({ code: "publication_storage_failure", error: "The file could not be published or its receipt recovered. Retry the same publication; do not copy it elsewhere." });
    }
  });

  app.post<{
    Body: {
      operation?: "open" | "navigate" | "inspect" | "new_page" | "switch_page" | "close_page" | "upload" | "act" | "console" | "network" | "recording_start" | "recording_stop" | "screenshot" | "take_control" | "close";
      url?: string;
      action?: unknown;
      selector?: unknown;
      text?: unknown;
      key?: unknown;
      page_id?: unknown;
      artifact_id?: unknown;
      query?: import("@ponderosa/core").BrowserConsoleQuery;
      cursor?: unknown;
      limit?: unknown;
      recording_id?: unknown;
      consequence?: unknown;
      attempt_id?: unknown;
      browser?: "saved" | "temporary" | "chrome" | "pine" | "chrome_with_pine_fallback";
    };
  }>("/api/agent-browser", async (request, reply) => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = token ? agentMessageCapabilities.get(token) : undefined;
    const active = capability ? activeRuns.get(capability.agentId) : undefined;
    const agent = capability ? store.getAgent(capability.agentId) : undefined;
    if (!capability || !active || !agent || !capabilityOwnsAuthoritativeRun(capability, active) || active.messageCapability !== token) {
      return reply.code(401).send({ error: "browser capability is not authorized for an active run" });
    }
    const operations = ["open", "navigate", "inspect", "new_page", "switch_page", "close_page", "upload", "act", "console", "network", "recording_start", "recording_stop", "screenshot", "take_control", "close"] as const;
    const operation = request.body?.operation;
    if (!operation || !operations.includes(operation)) return reply.code(400).send({ error: "unknown browser operation" });
    if (!capability.availableToolNames?.includes(`ponderosa_browser_${operation}`)) return reply.code(403).send({ error: "This browser operation is not authorized by the server-issued tool set." });
    const chat = store.getConversation(agent.conversationId);
    if (!chat || chat.deletedAt || chat.projectId !== agent.projectId ||
        active.conversationId !== chat.id || capability.conversationId !== chat.id || deletingConversationIds.has(chat.id)) {
      return reply.code(403).send({ error: "Browser access requires the exact live Agent and Run Chat owner." });
    }
    const chatOwnerId = chatBrowserOwnerId(chat.id);
    if (deletingProjectIds.has(agent.projectId) || deletingAgentIds.has(agent.id)) {
      return reply.code(409).send({ error: "browser owner deletion is in progress" });
    }
    if (browserSessions.managedBrowserEnabled === false) return reply.code(503).send(managedBrowserDisabled);
    const requestedSelection = request.body?.browser;
    if (requestedSelection !== undefined && (operation !== "open" ||
        !["saved", "temporary", "chrome", "pine", "chrome_with_pine_fallback"].includes(requestedSelection))) {
      return reply.code(400).send({ error: "Select a browser when opening the browser." });
    }
    const localScope = projectBrowserScope(chatOwnerId);
    const chatBrowser = projectBrowserSessions.get(localScope.agentId);
    let initialChatGrant = projectBrowserGrants.get(chatOwnerId);
    const runtimeForm = active.runtimeFormBrowserGrant;
    if (runtimeForm && (requestedSelection !== undefined || initialChatGrant !== runtimeForm.grant ||
        chatBrowser?.status !== "ready" || chatBrowser.id !== runtimeForm.sessionId ||
        chatBrowser.controlOwner !== "agent" || chatBrowser.controlEpoch !== runtimeForm.controlEpoch ||
        !["open", "inspect", "navigate", "act", "console", "network", "screenshot"].includes(operation) ||
        (operation === "act" && request.body.consequence === "submission"))) {
      return reply.code(409).send({ code: "guarded_form_browser_required",
        error: "This Run may prepare only its exact guarded Chat browser. Use the approved form contract to attach, release, or close." });
    }
    if (active.finalSubmissionGrant) {
      if (initialChatGrant !== active.finalSubmissionGrant || requestedSelection !== undefined ||
          !["act", "inspect", "console", "network", "recording_start", "recording_stop", "screenshot", "close"].includes(operation) ||
          (operation === "act" && (request.body.consequence !== "submission" || request.body.action !== "click" ||
            request.body.attempt_id !== active.finalSubmissionGrant.finalSubmissionAttemptId))) {
        return reply.code(409).send({ code: "hosted_submission_final_only",
          error: "This Run may only observe or perform its approved final selector click in the assigned browser." });
      }
    }
    let ownsChrome = initialChatGrant?.agentId === agent.id && initialChatGrant.runId === active.runId;
    const grantedMode = ownsChrome ? initialChatGrant?.browser : chatBrowser?.nextRunAgentId === agent.id
      ? projectBrowserSessions.nextRunBrowser(localScope, agent.id, active.runId, active.conversationId) : undefined;
    if (grantedMode && requestedSelection && requestedSelection !== "chrome" &&
        requestedSelection !== "chrome_with_pine_fallback") {
      return reply.code(409).send({ code: "browser_selection_conflict", error: "The operator assigned Chrome to this Run. Ask the operator to change its browser grant." });
    }
    const selection = grantedMode ?? requestedSelection;
    const wholeChrome = chatBrowser?.location === "local" && chatBrowser.localActionUncertain !== undefined;
    const wantsChrome = selection === "chrome" || selection === "chrome_with_pine_fallback";
    if (wantsChrome && !ownsChrome && wholeChrome && chatBrowser.nextRunAgentId === agent.id) {
      try {
        if (await projectBrowserSessions.claimNextRun(localScope, agent.id, active.runId, active.conversationId)) {
          if (activeRuns.get(agent.id) !== active || !capabilityOwnsAuthoritativeRun(capability, active)) {
            await projectBrowserSessions.revokeAgentControl(localScope);
            return reply.code(409).send({ error: "Run ended before Chrome access could be granted." });
          }
          initialChatGrant = { agentId: agent.id, runId: active.runId, ...(grantedMode && { browser: grantedMode }) };
          projectBrowserGrants.set(chatOwnerId, initialChatGrant);
          ownsChrome = true;
        }
      } catch {
        return reply.code(409).send({ code: "chrome_grant_required", error: "The next-Run Chrome grant changed." });
      }
    }
    let chromeRoute = active.finalSubmissionGrant || runtimeForm ? undefined : chromeRoutes.get(active);
    let requestedBrowser = selection === "pine" ? "saved" : wantsChrome ? undefined : selection;
    let startingPine = selection === "pine";
    if (wantsChrome && !chromeRoute && chatBrowser?.status !== "ready" && !ownsChrome &&
        !chatBrowser?.localDisconnectReason && selection === "chrome_with_pine_fallback") {
      startingPine = true;
      requestedBrowser = "saved";
    } else if (!chromeRoute && wholeChrome && ownsChrome && (wantsChrome || selection === undefined)) {
      chromeRoute = { sessionId: chatBrowser.id, fallback: selection === "chrome_with_pine_fallback", attempts: new Set() };
      chromeRoutes.set(active, chromeRoute);
    } else if (wantsChrome && !chromeRoute) {
      return reply.code(409).send({ code: "chrome_grant_required", error: "In the Chat Browser, choose Agent, then This Chrome, then Give Control to the Agent on this Run. Continue in the same paired tab." });
    }
    if (chromeRoute && !chromeRoute.pine && ownsChrome && chatBrowser?.id === chromeRoute.sessionId) {
      if (grantedMode) chromeRoute.fallback = grantedMode === "chrome_with_pine_fallback";
      else if (chatBrowser.status === "ready" && selection === "chrome_with_pine_fallback") chromeRoute.fallback = true;
    }
    const pauseForChrome = (error: string, nextAction: string) => reply.code(409).send({
      code: "chrome_handoff_paused", error, nextAction, lastConfirmed: chromeRoute?.lastConfirmed,
      uncertainAttemptId: chromeRoute?.uncertainAttemptId,
    });
    const reconcileChrome = () => pauseForChrome(
      "A Chrome action may have taken effect.",
      "Ask the operator to check the original Chrome tab and verify the action outcome before starting another Run.",
    );
    let handoff = false;
    const stillEligible = () => {
      const current = projectBrowserSessions.get(projectBrowserScope(chatOwnerId).agentId);
      return chromeRoute && current?.id === chromeRoute.sessionId && current.localFallbackEligible === true &&
        !current.localActionUncertain && projectBrowserGrants.get(chatOwnerId) === initialChatGrant;
    };
    if (operation === "act" && request.body.consequence === "submission" &&
        (request.body.action !== "click" || !validBrowserActionSelector(request.body.selector))) {
      return reply.code(409).send({ code: "submission_selector_required",
        error: "Submission requires a verified selector click on the current page." });
    }
    const chromeAttempt = chromeRoute && operation === "act" && typeof request.body.attempt_id === "string" &&
      request.body.attempt_id.length > 0 && request.body.attempt_id.length <= 120
      ? request.body.attempt_id : undefined;
    if (chromeAttempt && chromeRoute?.attempts.has(chromeAttempt)) {
      return pauseForChrome("This Chrome attempt was already issued.", "Check its outcome before taking any further action. The same attempt will not be sent again.");
    }
    if (chromeRoute && !chromeRoute.pine) {
      if (chatBrowser?.id === chromeRoute.sessionId && chatBrowser.localActionUncertain && operation !== "inspect" && operation !== "close") {
        return reconcileChrome();
      }
      if (chatBrowser?.status === "ready" && chatBrowser.localPaused) return pauseForChrome(
        "Chrome is paused for manual control.", "Finish sign-in or reconciliation locally, then resume and grant the Run control.");
      if (!ownsChrome || chatBrowser?.id !== chromeRoute.sessionId || chatBrowser?.status !== "ready") {
        if (!chromeRoute.fallback || !ownsChrome || !stillEligible() || !chromeRoute.lastConfirmed) return pauseForChrome(
          "The assigned Chrome session is unavailable.", "Check Chrome and reconcile its last action before choosing another browser.");
        if (operation === "close") return pauseForChrome("The assigned Chrome session ended.", "Ask the operator to close the disconnected Chrome browser.");
        requestedBrowser = "saved";
        startingPine = true;
        handoff = true;
      } else if (selection === "saved" || selection === "pine" || selection === "temporary") {
        return pauseForChrome("This Run already controls Chrome.", "Release Chrome before choosing another browser.");
      }
    }
    if (chromeRoute?.pine && selection && selection !== "pine" && selection !== "saved") {
      return pauseForChrome("This Run moved to Pine.", "Continue on Pine with the existing grant.");
    }
    if (chromeRoute?.requireInspect && operation !== "inspect" && operation !== "close") {
      return pauseForChrome("This Run moved to Pine.", "Inspect the current Pine tabs before sending another action.");
    }
    if (requestedBrowser === "saved" && typeof request.body?.url === "string") {
      return reply.code(400).send({ error: "Open the saved browser without a URL, then inspect its tabs before navigating." });
    }
    if (requestedBrowser === "temporary" && ["saved-browser", chatOwnerId].some(id => {
      const grant = projectBrowserGrants.get(id);
      return grant?.agentId === agent.id && grant.runId === active.runId;
    })) {
      return reply.code(409).send({ code: "browser_selection_conflict", error: "This Run currently controls a shared browser. Release it before opening a temporary browser; no tabs were closed." });
    }
    try {
      const savedPending = !active.finalSubmissionGrant && !runtimeForm && requestedBrowser !== "temporary" && projectBrowserSessions.get(projectBrowserScope("saved-browser").agentId)?.nextRunAgentId === agent.id;
      if (savedPending && !browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id)) return reply.code(403).send({ error: "Saved-browser access was not authorized; no control was granted." });
      const ownerProjectId = savedPending ? "saved-browser" : chatOwnerId;
      if (!active.finalSubmissionGrant && !runtimeForm && !chromeRoute?.pine && requestedBrowser !== "saved" && requestedBrowser !== "temporary" && await projectBrowserSessions.claimNextRun(projectBrowserScope(ownerProjectId), agent.id, active.runId, active.conversationId)) {
        if (activeRuns.get(agent.id) !== active || !capabilityOwnsAuthoritativeRun(capability, active)) {
          const current = projectBrowserSessions.get(projectBrowserScope(ownerProjectId).agentId);
          if (current) await projectBrowserSessions.setControl(projectBrowserScope(ownerProjectId), "operator", current.controlEpoch);
          return reply.code(409).send({ error: "Run ended before browser access could be granted." });
        }
        projectBrowserGrants.set(ownerProjectId, { agentId: agent.id, runId: active.runId });
        if (ownerProjectId === "saved-browser") savedBrowserUsedByRun.add(active);
      }
    } catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "Browser authorization changed." }); }
    if (requestedBrowser === "saved") {
      const privateSession = browserSessions.get(agent.id);
      if (privateSession?.status === "ready" || privateSession?.status === "opening") {
        return reply.code(409).send({ code: "browser_selection_conflict", error: "This Agent already has a temporary browser. Close it explicitly before switching to the saved browser; no tabs were closed." });
      }
      const chatGrant = projectBrowserGrants.get(chatOwnerId);
      if (!handoff && chatGrant?.agentId === agent.id && chatGrant.runId === active.runId) {
        return reply.code(409).send({ code: "browser_selection_conflict", error: "This Run currently controls the chat browser. Release it before using the saved browser; no tabs were closed." });
      }
      if (startingPine && !browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id)) {
        return pauseForChrome("Pine access is unavailable for this Agent and saved profile.", "Ask the operator to grant Pine access.");
      }
      if (!browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id)) {
        const saved = browserProfiles.savedBrowser();
        if (!saved) return reply.code(404).send({ code: "saved_browser_unavailable", error: "No saved browser exists. Temporary browsing remains available." });
        const question = `Allow ${agent.title} to use the saved browser in this Chat until you revoke access?`;
        const cursor = workspace.cursor();
        const decision = workspace.createDecision({
          idempotencyKey: `saved-browser:${saved.profileId}:${active.runId}:${agent.id}`,
          projectId: agent.projectId,
          ...(active.conversationId ? { conversationId: active.conversationId } : {}),
          agentId: agent.id,
          runId: active.runId,
          coordinationRunId: capability.runId,
          mode: "approval",
          question,
          context: "This browser may contain signed-in accounts. Approval applies only to this Agent in this Chat, across Runs, until you revoke it. Chrome may separately ask to approve its agent connection. Declining does not affect temporary browsing.",
          options: [{ id: "approve", label: "Allow saved browser" }, { id: "do_not_approve", label: "Not now" }],
          allowOther: false,
          blocking: true,
          approvalScope: { kind: "saved_browser", profileId: saved.profileId, projectId: agent.projectId, agentId: agent.id },
        });
        if (decision.approvalScope?.kind !== "saved_browser" || decision.approvalScope.profileId !== saved.profileId ||
            decision.approvalScope.projectId !== agent.projectId || decision.approvalScope.agentId !== agent.id || decision.status !== "pending") {
          return reply.code(409).send({ code: "saved_browser_permission_request_changed", error: "The saved-browser permission request is no longer pending. No access was granted." });
        }
        workspace.createNotification({
          projectId: agent.projectId,
          conversationId: decision.conversationId,
          conversationIds: [agent.conversationId],
          agentId: agent.id,
          agentIds: [agent.id],
          kind: "decision",
          category: "decision",
          severity: "urgent",
          status: "open",
          dedupeKey: `decision:${decision.id}`,
          action: { kind: "open_decision", targetId: decision.id },
          title: `${agent.title} Needs Saved-Browser Access`,
          body: question,
          decision: { id: decision.id, mode: decision.mode, options: decision.options, allowOther: decision.allowOther, status: decision.status },
        }, true);
        publishWorkspaceSince(cursor);
        return reply.code(202).send({ code: "saved_browser_permission_pending", decisionId: decision.id, message: "A saved-browser approval is waiting for the operator in Ponderosa. End this Run without asking them to re-lend the browser. After approval resumes you, call ponderosa_browser_open with browser: saved again." });
      }
      const savedScope = projectBrowserScope("saved-browser");
      let current = projectBrowserSessions.get(savedScope.agentId);
      if (startingPine && (!current || current.status === "closed") && !projectBrowserGrants.has("saved-browser")) {
        try {
          current = await projectBrowserSessions.open(savedScope, undefined, "operator", undefined,
            process.platform === "linux", process.platform === "linux");
        } catch {
          return pauseForChrome("The authorized saved Pine browser did not open.", "Ask the operator to check the saved browser.");
        }
      }
      if (!current || current.status !== "ready") {
        return reply.code(409).send({ code: "saved_browser_unavailable", error: "The saved browser is not open. Ask the operator to reopen it; no replacement was started." });
      }
      if (startingPine && current.profileId !== browserProfiles.savedBrowser()?.profileId) {
        return pauseForChrome("The authorized Pine profile is unavailable.", "Ask the operator to reopen the saved Pine profile.");
      }
      if (current.privateSignIn || (current.manualControl && current.manualControl !== "automation")) {
        return reply.code(409).send({ code: "saved_browser_connection_required", error: "The saved browser is under manual control. The operator must connect Chrome for agent access; its tabs were not replaced." });
      }
      const existing = projectBrowserGrants.get("saved-browser");
      if (existing && (existing.agentId !== agent.id || existing.runId !== active.runId)) {
        return reply.code(409).send({ code: "saved_browser_occupied", error: "Another agent currently controls the saved browser. Ask the operator for a handoff or wait until it is released." });
      }
      if (!existing) {
        const grant = { agentId: agent.id, runId: active.runId };
        projectBrowserGrants.set("saved-browser", grant);
        try {
          await projectBrowserSessions.setControl(savedScope, "agent", current.controlEpoch);
          if ((handoff && !stillEligible()) || projectBrowserGrants.get("saved-browser") !== grant || !browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id) || activeRuns.get(agent.id) !== active || !capabilityOwnsAuthoritativeRun(capability, active)) {
            const latest = projectBrowserSessions.get(savedScope.agentId);
            if (latest?.status === "ready" && latest.controlOwner === "agent") await projectBrowserSessions.setControl(savedScope, "operator", latest.controlEpoch);
            throw new BrowserSessionError("Saved browser access changed before it could be granted.", 409);
          }
        } catch (error) {
          if (projectBrowserGrants.get("saved-browser") === grant) projectBrowserGrants.delete("saved-browser");
          if (error instanceof BrowserSessionError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
          return reply.code(409).send({ error: "The saved browser could not hand control to this agent. Its tabs were preserved." });
        }
      }
    }
    if (handoff && chromeRoute && stillEligible() && projectBrowserGrants.get("saved-browser")?.runId === active.runId) {
      projectBrowserGrants.delete(chatOwnerId);
      chromeRoute.pine = true;
      chromeRoute.requireInspect = true;
      savedBrowserUsedByRun.add(active);
      return pauseForChrome("Chrome went offline and this Run now controls Pine.", "Inspect Pine before continuing. Chrome tabs and form state were not transferred.");
    }
    const savedGrant = projectBrowserGrants.get("saved-browser");
    if (savedGrant?.agentId === agent.id && savedGrant.runId === active.runId) savedBrowserUsedByRun.add(active);
    if (!active.finalSubmissionGrant && !runtimeForm && (request.body?.operation !== "open" || chromeRoute?.pine) && savedBrowserUsedByRun.has(active) &&
        (savedGrant?.agentId !== agent.id || savedGrant.runId !== active.runId)) {
      const authorized = browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id);
      return reply.code(409).send(authorized
        ? { code: "saved_browser_control_changed", error: "The saved browser is no longer assigned to this Run. This action was not applied. Wait for an operator handoff before opening it again." }
        : { code: "saved_browser_access_revoked", error: "Saved browser access was revoked. This action was not applied. Ask the operator to approve access again if needed; temporary browsing remains available." });
    }
    const ownerProjectId = !active.finalSubmissionGrant && !runtimeForm && requestedBrowser !== "temporary" && savedGrant?.agentId === agent.id && savedGrant.runId === active.runId ? "saved-browser" : chatOwnerId;
    const projectGrant = projectBrowserGrants.get(ownerProjectId);
    const borrowingProjectBrowser = requestedBrowser !== "temporary" && projectGrant?.agentId === agent.id && projectGrant.runId === active.runId;
    if (initialChatGrant?.finalSubmissionAttemptId && initialChatGrant.agentId === agent.id &&
        initialChatGrant.runId === active.runId && (!borrowingProjectBrowser || ownerProjectId !== chatOwnerId)) {
      return reply.code(409).send({ code: "submission_grant_mismatch",
        error: "This Run is assigned to the approved Chat browser." });
    }
    const sessionManager = borrowingProjectBrowser ? projectBrowserSessions : browserSessions;
    const scope: BrowserScope = borrowingProjectBrowser
      ? projectBrowserScope(ownerProjectId, projectGrant)
      : {
          projectId: agent.projectId,
          owner: { version: 1, kind: "chat", conversationId: chat.id },
          agentId: agent.id,
          runId: active.runId,
          conversationId: chat.id,
        };
    const confirm = (session: {activePageId?: string}) => {
      if (chromeRoute && !chromeRoute.pine) chromeRoute.lastConfirmed = {
        operation, pageId: session.activePageId,
        ...(operation === "act" && typeof request.body.attempt_id === "string" && { attemptId: request.body.attempt_id }),
      };
    };
    try {
      switch (request.body?.operation) {
        case "open": {
          const session = await sessionManager.open(scope, request.body.url);
          confirm(session);
          const snapshot = await sessionManager.inspect(scope);
          if (borrowingProjectBrowser && ownerProjectId === "saved-browser") savedBrowserUsedByRun.add(active);
          else savedBrowserUsedByRun.delete(active);
          return { session, snapshot };
        }
        case "navigate": {
          if (typeof request.body.url !== "string") throw new BrowserSessionError("url is required");
          const session = await sessionManager.navigate(scope, request.body.url, "agent");
          confirm(session);
          return { session, snapshot: await sessionManager.inspect(scope) };
        }
        case "inspect": {
          if (request.body.selector !== undefined && typeof request.body.selector !== "string") {
            throw new BrowserSessionError("selector must be a string");
          }
          const session = sessionManager.get(scope.agentId);
          const snapshot = await sessionManager.inspect(scope, request.body.selector as string | undefined);
          if (chromeRoute) chromeRoute.requireInspect = false;
          if (session && !chromeRoute?.lastConfirmed) confirm(session);
          return {
            session,
            pages: session ? { activePageId: session.activePageId, pages: session.pages } : undefined,
            snapshot,
          };
        }
        case "new_page": {
          const current = sessionManager.get(scope.agentId);
          if (!current) throw new BrowserSessionError("browser session is unavailable", 404);
          const session = await sessionManager.newPage(scope, current.controlEpoch, "agent");
          confirm(session);
          return { session, pages: { activePageId: session.activePageId, pages: session.pages } };
        }
        case "switch_page": {
          if (typeof request.body.page_id !== "string") throw new BrowserSessionError("page_id is required");
          const current = sessionManager.get(scope.agentId);
          if (!current) throw new BrowserSessionError("browser session is unavailable", 404);
          const session = await sessionManager.activatePage(scope, request.body.page_id, "agent", current.controlEpoch);
          confirm(session);
          return { session, pages: { activePageId: session.activePageId, pages: session.pages }, snapshot: await sessionManager.inspect(scope) };
        }
        case "close_page": {
          if (typeof request.body.page_id !== "string") throw new BrowserSessionError("page_id is required");
          const current = sessionManager.get(scope.agentId);
          if (!current) throw new BrowserSessionError("browser session is unavailable", 404);
          const session = await sessionManager.closePage(scope, request.body.page_id, "agent", current.controlEpoch);
          confirm(session);
          return { session, pages: { activePageId: session.activePageId, pages: session.pages }, snapshot: await sessionManager.inspect(scope) };
        }
        case "upload": {
          if (typeof request.body.artifact_id !== "string") throw new BrowserSessionError("artifact_id is required");
          if (request.body.selector !== undefined && typeof request.body.selector !== "string") {
            throw new BrowserSessionError("selector must be a string");
          }
          const current = sessionManager.get(scope.agentId);
          if (!current) throw new BrowserSessionError("browser session is unavailable", 404);
          const response = await sessionManager.upload(
            scope,
            request.body.artifact_id,
            request.body.selector as string | undefined,
            "agent",
            current.controlEpoch,
          );
          confirm(response.session);
          return {
            session: response.session,
            upload: response.upload,
            snapshot: await sessionManager.inspect(scope),
            note: "The file was attached to the browser input; the form was not submitted.",
          };
        }
        case "act": {
          if (!chromeRoute || chromeRoute.pine) {
            const session = await sessionManager.act(scope, request.body);
            if (request.body.consequence === "submission" && (session.location === "local" || projectGrant?.finalSubmissionAttemptId)) {
              return { session, note: "Click acknowledged. Inspect the resulting page separately. Do not repeat the click." };
            }
            return { session, snapshot: await sessionManager.inspect(scope) };
          }
          if (request.body.consequence === "submission" && request.body.page_id !== chatBrowser?.activePageId) {
            throw new BrowserSessionError("Inspect the active application tab before submitting.", 409);
          }
          if (chromeAttempt && request.body.consequence) chromeRoute.attempts.add(chromeAttempt);
          let session;
          try {
            session = await sessionManager.act(scope, request.body);
          } catch (error) {
            const current = sessionManager.get(scope.agentId);
            if (current?.id === chromeRoute.sessionId && projectBrowserGrants.get(chatOwnerId) === projectGrant) {
              if (current.localActionUncertain) {
                if (chromeAttempt) chromeRoute.uncertainAttemptId = chromeAttempt;
                return reconcileChrome();
              }
              if (chromeAttempt && error instanceof BrowserSessionError && error.code === "chrome_target_moved") {
                chromeRoute.attempts.delete(chromeAttempt);
              }
            }
            throw error;
          }
          confirm(session);
          if (request.body.consequence === "submission") {
            return { session, note: "Click acknowledged. Inspect the resulting page separately. Do not repeat the click." };
          }
          try {
            return { session, snapshot: await sessionManager.inspect(scope) };
          } catch {
            return { outcome: "confirmed", note: "Chrome confirmed the action. The follow-up view is unavailable. Check the page before continuing." };
          }
        }
        case "console":
          return sessionManager.consoleQuery(scope, request.body.query);
        case "network":
          return sessionManager.networkQuery(scope, request.body.page_id, request.body.cursor, request.body.limit);
        case "recording_start":
          if (typeof request.body.page_id !== "string") throw new BrowserSessionError("page_id is required");
          return sessionManager.startRecording(scope, request.body.page_id);
        case "recording_stop":
          if (typeof request.body.recording_id !== "string") throw new BrowserSessionError("recording_id is required");
          return sessionManager.stopRecording(scope, request.body.recording_id);
        case "screenshot": {
          const observed = sessionManager.get(scope.agentId);
          const { artifact, frame } = await sessionManager.captureArtifact(scope);
          const session = sessionManager.get(scope.agentId);
          if (activeRuns.get(agent.id) !== active || !capabilityOwnsAuthoritativeRun(capability, active) ||
              !session || session.id !== observed?.id || session.controlOwner !== "agent" ||
              session.controlEpoch !== observed.controlEpoch || session.activePageId !== observed.activePageId) {
            return reply.code(409).send({error:"Browser screenshot authority ended during capture."});
          }
          if (request.headers.accept === "image/png") {
            return reply.header("cache-control", "no-store")
              .header("x-ponderosa-browser-artifact", JSON.stringify(artifact)).type("image/png").send(frame);
          }
          return { session, artifact };
        }
        case "take_control":
          if (borrowingProjectBrowser) {
            return reply.code(409).send({ code: "shared_browser_operator_handoff_required",
              error: "Only the operator can give an Agent control of a shared browser." });
          }
          return { session: await sessionManager.setControl(scope, "agent") };
        case "close": {
          if (borrowingProjectBrowser) {
            const session = sessionManager.get(scope.agentId);
            if (!session) throw new BrowserSessionError("project browser session is unavailable", 404);
            const released = await sessionManager.setControl(scope, "operator", session.controlEpoch).catch((error: unknown) => {
              if (error instanceof BrowserSessionError) throw error;
              throw new BrowserSessionError("Browser handoff did not finish. Its tabs and Agent grant were preserved; retry or ask the operator to take control.", 409, "browser_handoff_incomplete");
            });
            if (projectBrowserGrants.get(ownerProjectId) === projectGrant) projectBrowserGrants.delete(ownerProjectId);
            return { session: released };
          }
          return { session: await sessionManager.close(scope, "agent_closed") };
        }
        default:
          return reply.code(400).send({ error: "unknown browser operation" });
      }
    } catch (error) {
      if (error instanceof BrowserSessionError) return reply.code(error.statusCode).send({ error: error.message, ...(error.code ? { code: error.code } : {}) });
      if (error instanceof BrowserDriverActionError) {
        const mapped = browserDriverSessionError(error);
        return reply.code(mapped.statusCode).send({ error: mapped.message });
      }
      if (error instanceof Error && /native manual control|manual mode|awaiting Chrome connection approval/i.test(error.message)) {
        return reply.code(409).send({ code: "browser_connection_required", error: "The browser is under manual control or awaiting Chrome approval. The operator must connect Chrome before Agent actions; no tabs were replaced." });
      }
      if (error instanceof Error && /Browser service did not respond/i.test(error.message)) {
        return reply.code(504).send({ code: "browser_service_timeout", error: "The browser service did not respond. No replacement was opened; check the existing browser before retrying." });
      }
      if (error instanceof Error && /Target page, context or browser has been closed/i.test(error.message)) {
        return reply.code(409).send({ code: "browser_page_changed", error: "The browser tab closed during the action. Inspect the current tabs before retrying; no action was repeated." });
      }
      throw error;
    }
  });
}
