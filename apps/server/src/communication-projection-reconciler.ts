import {
  deriveCommunicationBehavior,
  type CommunicationEvent,
  type AssetDto,
} from "@ponderosa/core";
import type {
  AgentStore,
  ConversationDeliveryIntent,
  CoordinationV3Store,
} from "@ponderosa/agents";
import type { AssetStore, AuthoritativeRuntimeAttachment } from "./assets.js";
import { agentMentionHandle, renderDirectMessage, renderScopedMessage } from "./agent-mentions.js";
import type { createCommunicationArtifactAuthority } from "./communication-artifacts.js";
import { leaseAgentDelivery, leaseConversationDelivery } from "./delivery-leases.js";
import { materializeRequestUpdateCommunication, requestUpdateCommunicationProjection } from "./request-update-communication.js";

type CommunicationArtifactAuthority = ReturnType<typeof createCommunicationArtifactAuthority>;

interface CommunicationProjectionReconcilerContext {
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  assets: AssetStore;
  projectDeletionInProgress(projectId: string): boolean;
  agentDeletionInProgress(agentId: string): boolean;
  conversationDeletionInProgress(conversationId: string): boolean;
  attachmentDeletionInProgress(agentId: string, attachmentId: string): boolean;
  assetReconciliationInProgress(agentId: string): boolean;
  conversationDeliveryLeases: Map<string, number>;
  agentDeliveryLeases: Map<string, number>;
  recordCommunication(event: CommunicationEvent): CommunicationEvent;
  projectCommunicationArtifact: CommunicationArtifactAuthority["projectCommunicationArtifact"];
  communicationArtifactAccess: CommunicationArtifactAuthority["communicationArtifactAccess"];
  scheduleCommunicationReconciliation(projectId: string): void;
  logError(meta: Record<string, unknown>, message: string): void;
  logInfo(meta: Record<string, unknown>, message: string): void;
  projectCommunicationToAgentAudit(
    agentId: string,
    event: CommunicationEvent,
    renderedText: string,
    attachments?: AssetDto[],
  ): void;
}

interface CommunicationProjectionReconciliationOptions {
  yieldEvery?: number;
  deferUnavailableProjects?: boolean;
  shouldContinue?(): boolean;
  onProgress?(phase: 'passive_requests' | 'runtime_delivery', scanned: number, repaired: number): void;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function runtimeProjectionTargets(
  event: CommunicationEvent,
  recipientAgentIds: readonly string[],
): ReturnType<typeof deriveCommunicationBehavior>["projectionTargets"] {
  const targets = [...deriveCommunicationBehavior(event).projectionTargets];
  if (event.intent !== "broadcast" || event.sender.kind !== "user") return targets;
  // A Project message remains an organization-scoped Broadcast, while its
  // runtime recipients identify the exact Agents whose audit chats should show
  // the user handoff. Do not widen this to every Agent in the Project.
  for (const agentId of recipientAgentIds) {
    if (!targets.some((target) =>
      target.surface === "direct_agent_audit" && target.projectionKey === agentId)) {
      targets.push({ surface: "direct_agent_audit", projectionKey: agentId });
    }
  }
  return targets;
}

function mergeAttachments(
  ...groups: Array<readonly AssetDto[] | undefined>
): AssetDto[] {
  const attachments = new Map<string, AssetDto>();
  for (const group of groups) {
    for (const attachment of group ?? []) attachments.set(attachment.id, attachment);
  }
  return [...attachments.values()];
}

export function createCommunicationProjectionReconciler(
  context: CommunicationProjectionReconcilerContext,
) {
  const {
    store,
    coordinationV3,
    assets,
    projectDeletionInProgress,
    agentDeletionInProgress,
    conversationDeletionInProgress,
    attachmentDeletionInProgress,
    assetReconciliationInProgress,
    conversationDeliveryLeases,
    agentDeliveryLeases,
    recordCommunication,
    projectCommunicationArtifact,
    communicationArtifactAccess,
    scheduleCommunicationReconciliation,
    logError,
    logInfo,
    projectCommunicationToAgentAudit,
  } = context;

  async function reconcileRuntimeCommunicationProjections(filter?: {
    projectId?: string;
    communicationEventId?: string;
    conversationId?: string;
    allowQuarantinedAgentIds?: ReadonlySet<string>;
  }, options: CommunicationProjectionReconciliationOptions = {}): Promise<number> {
    let repaired = 0;
    let skippedUnavailableTargets = 0;
    let deferredUnavailableProjectRows = 0;
    let scanned = 0;
    const repairedProjectIds = new Set<string>();
    const exactCanonicalEvents = new Map<string, CommunicationEvent>();
    const exactRecipientAgentIds = new Map<string, string[]>();
    const exactCommunicationEventIds = new Set<string>();
    const exactScope = Boolean(filter?.projectId &&
      (filter.communicationEventId || filter.conversationId));
    let exactRecoveryError: unknown;
    const markExactRecoveryIncomplete = (
      projectId: string,
      communicationEventId: string,
      message: string,
    ): void => {
      if (exactCommunicationEventIds.has(communicationEventId) &&
          filter?.projectId === projectId) {
        exactRecoveryError ??= new Error(message);
      }
    };
    const readSources = () => {
      const exactRuntime = filter?.communicationEventId
        ? coordinationV3.runtimeCommunication(filter.communicationEventId)
        : undefined;
      if (exactRuntime) return [exactRuntime];
      // Legacy rows can have a runtime ID different from their event ID.
      // Preserve their recovery path, scoped to the requested Project.
      return [
        ...coordinationV3.runtimeCommunications(filter?.projectId),
        ...coordinationV3.requestCommunicationsNeedingProjection(filter?.projectId, filter?.communicationEventId),
      ];
    };
    // Passive Request handoffs have canonical Communication but no runtime
    // delivery row. Exact retries read one event; only startup and explicit
    // Chat recovery enumerate history, never ordinary runtime publication.
    function* passiveRequestUpdates(): Generator<CommunicationEvent> {
      if (filter?.projectId && filter.communicationEventId) {
        const event = store.getCommunicationEvent(filter.projectId, filter.communicationEventId);
        if (event?.eventId.startsWith("request-update-")) yield event;
        return;
      }
      if (filter && !filter.conversationId) return;
      const projects = filter?.projectId ? [store.getProject(filter.projectId)] : store.listProjects();
      for (const project of projects) {
        if (!project) continue;
        for (const event of store.readCommunicationEvents(project.id)) {
          if (event.eventId.startsWith("request-update-") &&
              (!filter?.conversationId || event.conversationId === filter.conversationId)) yield event;
        }
      }
    }
    const rebuiltProjects = new Set<string>();
    options.onProgress?.('passive_requests', scanned, repaired);
    for (const event of passiveRequestUpdates()) {
      if (options.shouldContinue && !options.shouldContinue()) break;
      scanned += 1;
      options.onProgress?.('passive_requests', scanned, repaired);
      if (options.yieldEvery && scanned > 1 && (scanned - 1) % options.yieldEvery === 0) {
        await yieldToEventLoop();
        if (options.shouldContinue && !options.shouldContinue()) break;
      }
      if (exactScope) {
        exactCommunicationEventIds.add(event.eventId);
        exactCanonicalEvents.set(event.eventId, event);
      }
      try {
        const count = materializeRequestUpdateCommunication(context, event, filter ? current => {
          if (rebuiltProjects.has(current.projectId)) return;
          const candidates = filter.communicationEventId ? [current] : store.readCommunicationEvents(current.projectId);
          const plans = candidates.flatMap(candidate => {
            if (filter.conversationId && candidate.conversationId !== filter.conversationId) return [];
            const plan = requestUpdateCommunicationProjection(context, candidate);
            return plan ? [plan] : [];
          });
          // Eligibility and this filtered rebuild share one synchronous turn.
          store.ensureCommunicationProjectionLedger(current.projectId, {
            eventIds: new Set(plans.map(plan => plan.event.eventId)),
            agentIds: new Set(plans.flatMap(plan => plan.targets)),
          });
          rebuiltProjects.add(current.projectId);
        } : undefined);
        repaired += count;
        if (count) repairedProjectIds.add(event.projectId);
      } catch (error) {
        if (exactScope) exactRecoveryError = error;
        logError({ err: error, communicationEventId: event.eventId }, "passive Request projection recovery failed");
      }
    }
    if (options.shouldContinue && !options.shouldContinue()) return repaired;
    options.onProgress?.('runtime_delivery', scanned, repaired);
    const sources = readSources();
    for (const row of sources) {
      if (filter?.projectId && row.projectId !== filter.projectId) continue;
      if (options.shouldContinue && !options.shouldContinue()) break;
      scanned += 1;
      options.onProgress?.('runtime_delivery', scanned, repaired);
      if (options.yieldEvery && scanned > 1 && (scanned - 1) % options.yieldEvery === 0) {
        await yieldToEventLoop();
        if (options.shouldContinue && !options.shouldContinue()) break;
      }
      const payload = row.payload && typeof row.payload === "object"
        ? row.payload as Record<string, unknown>
        : undefined;
      const candidate = payload?.communication ?? row.payload;
      if (!candidate || typeof candidate !== "object") continue;
      let event = candidate as Partial<CommunicationEvent>;
      if (
        typeof event.eventId !== "string" ||
        typeof event.projectId !== "string" ||
        typeof event.text !== "string" ||
        typeof event.createdAt !== "string" ||
        event.projectId !== row.projectId
      ) continue;
      const communicationEventId = event.eventId;
      if (filter?.communicationEventId && communicationEventId !== filter.communicationEventId) continue;
      if (filter?.conversationId && event.conversationId !== filter.conversationId) continue;
      // Startup quarantine can hide the Project projection while its runtime rows
      // still own recovery. Leave those rows alone until the Project is visible.
      if (options.deferUnavailableProjects && !store.getProject(row.projectId)) {
        deferredUnavailableProjectRows += 1;
        continue;
      }
      if (exactScope) exactCommunicationEventIds.add(communicationEventId);
      if (payload?.assistantNativeHandoff === true) {
        if (!event.conversationId || projectDeletionInProgress(row.projectId) ||
            conversationDeletionInProgress(event.conversationId) || !store.getConversation(event.conversationId)) continue;
        // This host-authored passive handoff was committed with its Request.
        try {
          const canonical = store.getCommunicationEvent(row.projectId,communicationEventId) ?? recordCommunication(event as CommunicationEvent);
          const count = materializeRequestUpdateCommunication(context, canonical);
          repaired += count;
          if (count) repairedProjectIds.add(canonical.projectId);
          if (exactScope) exactCanonicalEvents.set(canonical.eventId, canonical);
        } catch (error) {
          if (exactScope) exactRecoveryError = error;
          logError({err: error, communicationEventId}, "Assistant Request handoff recovery failed");
        }
        continue;
      }
      // Completed authored messages no longer depend on their original runtime
      // upload reservation. Deleted targets are not resurrected during replay.
      const existingCanonical = store.getCommunicationEvent(row.projectId, communicationEventId);
      const existingRecipients = row.recipientAgentIds ??
        coordinationV3.communicationRecipientAgentIds(row.projectId, row.id);
      if (existingCanonical) {
        const requiredTargets = runtimeProjectionTargets(existingCanonical, existingRecipients)
          .filter(target => store.canProjectCommunication(existingCanonical.projectId, {
            eventId: existingCanonical.eventId, surface: target.surface, projectionKey: target.projectionKey,
          }));
        const projections = requiredTargets.map(target => store.getCommunicationProjection(
          existingCanonical.projectId, existingCanonical.eventId, target.surface, target.projectionKey));
        const complete = projections.every(projection => Boolean(projection?.message));
        const artifactsComplete = (existingCanonical.artifactIds ?? []).every(id => Boolean(store.getProjectArtifact(row.projectId, id)));
        let liveAssociationsComplete = true;
        for (const attachment of mergeAttachments(existingCanonical.attachments as AssetDto[] | undefined,
          ...projections.map(projection => projection?.message?.attachments as AssetDto[] | undefined))) {
          if (!attachment.agentId || (!store.getAgent(attachment.agentId) &&
              !(attachment.conversationId === attachment.agentId && store.getConversation(attachment.agentId)))) continue;
          // A canonical message can precede the association durability barrier.
          // Keep that recovery path for live staged uploads, but do not require
          // the obsolete reservation once their actual metadata is associated.
          const stored = typeof assets.read === "function" ? await assets.read(row.projectId, attachment.agentId, attachment.id) : undefined;
          if (!stored || stored.state !== "associated" || stored.size !== attachment.size ||
              (attachment.sha256 && stored.sha256 !== attachment.sha256)) { liveAssociationsComplete = false; break; }
        }
        if (complete && artifactsComplete && liveAssociationsComplete) {
          if (exactScope) {
            exactCanonicalEvents.set(existingCanonical.eventId, existingCanonical);
            exactRecipientAgentIds.set(existingCanonical.eventId, existingRecipients);
          }
          continue;
        }
      }
      const runtimeArtifacts = row.sourceKind === "request"
        ? []
        : coordinationV3.runtimeArtifacts("communication", row.id);
      let artifactsAvailable = true;
      for (const artifact of runtimeArtifacts) {
        if (!assets.authoritativeRuntimeArtifact(row.projectId, artifact)) {
          artifactsAvailable = false;
          break;
        }
      }
      if (!artifactsAvailable) {
        markExactRecoveryIncomplete(
          row.projectId,
          communicationEventId,
          "runtime Communication artifact is unavailable",
        );
        logError({ runtimeCommunicationId: row.id, communicationEventId }, "runtime communication artifact is unavailable; projection remains uncommitted");
        continue;
      }
      const dispatch = payload?.dispatch && typeof payload.dispatch === "object"
        ? payload.dispatch as Record<string, unknown>
        : undefined;
      const skippedRecipientAttachments = Array.isArray(payload?.skippedRecipientAttachments)
        ? payload.skippedRecipientAttachments.flatMap((value) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return [];
            const item = value as Record<string, unknown>;
            return typeof item.projectId === "string" && typeof item.agentId === "string" &&
                Array.isArray(item.attachmentIds) &&
                item.attachmentIds.every(id => typeof id === "string")
              ? [{
                  projectId: item.projectId,
                  agentId: item.agentId,
                  attachmentIds: item.attachmentIds as string[],
                }]
              : [];
          })
        : [];

      const recipientAgentIds = row.recipientAgentIds
        ?? coordinationV3.communicationRecipientAgentIds(row.projectId, row.id);
      const expectedAttachmentOwners = new Map<string, string>();
      let attachmentEnvelopeValid = true;
      const expectAttachment = (owner: unknown, raw: unknown): void => {
        if (typeof owner !== "string" || !raw || typeof raw !== "object" || Array.isArray(raw)) {
          attachmentEnvelopeValid = false;
          return;
        }
        const expected = raw as Record<string, unknown>;
        if (typeof expected.id !== "string" || typeof expected.name !== "string" ||
            typeof expected.mediaType !== "string" || !Number.isSafeInteger(expected.size)) {
          attachmentEnvelopeValid = false;
          return;
        }
        const prior = expectedAttachmentOwners.get(expected.id);
        if (prior !== undefined && prior !== owner) attachmentEnvelopeValid = false;
        expectedAttachmentOwners.set(expected.id, owner);
      };
      for (const raw of event.attachments ?? []) expectAttachment(raw.agentId, raw);
      if (Array.isArray(dispatch?.recipients)) {
        for (const value of dispatch.recipients) {
          if (!value || typeof value !== "object" || Array.isArray(value)) {
            attachmentEnvelopeValid = false;
            continue;
          }
          const recipient = value as Record<string, unknown>;
          if (recipient.attachments === undefined) continue;
          if (!Array.isArray(recipient.attachments)) {
            attachmentEnvelopeValid = false;
            continue;
          }
          for (const raw of recipient.attachments) expectAttachment(recipient.agentId, raw);
        }
      }
      if (Array.isArray(dispatch?.attachments)) {
        const canonicalOwners = new Set(dispatch.attachments.flatMap((raw) => {
          const id = raw && typeof raw === "object" ? (raw as Record<string, unknown>).id : undefined;
          const owner = typeof id === "string" ? expectedAttachmentOwners.get(id) : undefined;
          return owner ? [owner] : [];
        }));
        const owner = recipientAgentIds.length === 1
          ? recipientAgentIds[0]
          : canonicalOwners.size === 1
            ? [...canonicalOwners][0]
            : undefined;
        for (const raw of dispatch.attachments) expectAttachment(owner, raw);
      }
      const validateReservedAttachments = (): Map<string, AuthoritativeRuntimeAttachment> | undefined => {
        if (!attachmentEnvelopeValid) return undefined;
        const reserved = assets.authoritativeRuntimeCommunicationAttachments(row.id);
        if (!reserved || reserved.length !== expectedAttachmentOwners.size) return undefined;
        const byKey = new Map(reserved.map((item) =>
          [`${item.attachment.agentId}\0${item.attachment.id}`, item] as const));
        for (const [attachmentId, owner] of expectedAttachmentOwners) {
          const authoritative = byKey.get(`${owner}\0${attachmentId}`);
          if (!authoritative) return undefined;
          const appearances: unknown[] = [
            ...(event.attachments ?? []).filter((item) => item.id === attachmentId),
            ...(Array.isArray(dispatch?.attachments)
              ? dispatch.attachments.filter((item) => item && typeof item === "object" &&
                  (item as Record<string, unknown>).id === attachmentId)
              : []),
            ...(Array.isArray(dispatch?.recipients) ? dispatch.recipients.flatMap((value) => {
              if (!value || typeof value !== "object" || Array.isArray(value)) return [];
              const recipient = value as Record<string, unknown>;
              return Array.isArray(recipient.attachments)
                ? recipient.attachments.filter((item) => item && typeof item === "object" &&
                    (item as Record<string, unknown>).id === attachmentId)
                : [];
            }) : []),
          ];
          for (const appearance of appearances) {
            const expected = appearance as Record<string, unknown>;
            if (expected.name !== authoritative.attachment.name ||
                expected.mediaType !== authoritative.attachment.mediaType ||
                expected.size !== authoritative.attachment.size ||
                (expected.agentId !== undefined && expected.agentId !== authoritative.attachment.agentId) ||
                (expected.sha256 !== undefined && expected.sha256 !== authoritative.contentHash) ||
                (expected.localPath !== undefined && expected.localPath !== authoritative.localPath)) return undefined;
          }
        }
        return byKey;
      };
      let reservedAttachments = validateReservedAttachments();
      if (!reservedAttachments) {
        markExactRecoveryIncomplete(
          row.projectId,
          communicationEventId,
          "runtime Communication attachment is unavailable",
        );
        logError({ runtimeCommunicationId: row.id, communicationEventId },
          "runtime communication attachment is unavailable; canonical projection remains uncommitted");
        continue;
      }

      // The runtime row is the durable handoff boundary. Multi-recipient sends
      // deliberately store target-owned copies under dispatch.recipients; the
      // top-level form remains for single-recipient/direct legacy handoffs.
      const rawRecipientSets: Array<{ agentId: string; rawAttachments: unknown[] }> = [];
      if (Array.isArray(dispatch?.recipients)) {
        for (const value of dispatch.recipients) {
          if (!value || typeof value !== "object") continue;
          const recipient = value as Record<string, unknown>;
          if (typeof recipient.agentId !== "string" || !Array.isArray(recipient.attachments)) continue;
          rawRecipientSets.push({ agentId: recipient.agentId, rawAttachments: recipient.attachments });
        }
      }
      if (Array.isArray(dispatch?.attachments)) {
        for (const agentId of recipientAgentIds) {
          if (!rawRecipientSets.some((recipient) => recipient.agentId === agentId)) {
            rawRecipientSets.push({ agentId, rawAttachments: dispatch.attachments });
          }
        }
      }

      const attachmentsByAgent = new Map<string, AssetDto[]>();
      for (const { agentId, rawAttachments } of rawRecipientSets) {
        if (attachmentsByAgent.has(agentId) || new Set(rawAttachments.map((raw) =>
          raw && typeof raw === "object" ? (raw as Record<string, unknown>).id : undefined)).size !== rawAttachments.length) continue;
        const recovered: AssetDto[] = [];
        for (const raw of rawAttachments) {
          if (!raw || typeof raw !== "object") continue;
          const expected = raw as Record<string, unknown>;
          if (typeof expected.id !== "string") continue;
          const authoritative = reservedAttachments.get(`${agentId}\0${expected.id}`);
          if (!authoritative || authoritative.attachment.name !== expected.name ||
              authoritative.attachment.mediaType !== expected.mediaType ||
              authoritative.attachment.size !== expected.size) continue;
          recovered.push({ ...authoritative.attachment, state: "associated" });
        }
        if (recovered.length === rawAttachments.length) attachmentsByAgent.set(agentId, recovered);
      }

      const firstRecoveredAttachments = [...attachmentsByAgent.values()].find((items) => items.length > 0);
      const conversationAttachmentIds = Array.isArray(dispatch?.conversationAttachmentIds) &&
          dispatch.conversationAttachmentIds.every((id) => typeof id === "string")
        ? dispatch.conversationAttachmentIds as string[]
        : undefined;
      const recoveredConversationAttachments = conversationAttachmentIds === undefined
        ? firstRecoveredAttachments
        : conversationAttachmentIds.flatMap((id) =>
            [...reservedAttachments!.values()].flatMap((item) =>
              item.attachment.id === id ? [{ ...item.attachment, state: "associated" as const }] : []));
      if (conversationAttachmentIds &&
          (recoveredConversationAttachments?.length ?? 0) !== conversationAttachmentIds.length) {
        markExactRecoveryIncomplete(
          row.projectId,
          communicationEventId,
          "runtime conversation attachment is unavailable",
        );
        logError({ runtimeCommunicationId: row.id, communicationEventId },
          "runtime conversation attachment is unavailable; projection remains uncommitted");
        continue;
      }
      if (!event.attachments?.length && recoveredConversationAttachments?.length) {
        event = { ...event, attachments: recoveredConversationAttachments };
      }
      if (projectDeletionInProgress(row.projectId)) {
        markExactRecoveryIncomplete(
          row.projectId,
          communicationEventId,
          "Project deletion is in progress",
        );
        continue;
      }
      const conversationId = event.conversationId;
      if (conversationId) {
        const conversation = store.getConversation(conversationId, { includeDeleting: filter?.conversationId === conversationId });
        if (!conversation || conversation.projectId !== row.projectId ||
            (conversationDeletionInProgress(conversationId) &&
              filter?.conversationId !== conversationId)) {
          markExactRecoveryIncomplete(
            row.projectId,
            communicationEventId,
            "runtime Communication Chat is unavailable",
          );
          continue;
        }
      }
      const leasedAgentIds = [...new Set([
        ...recipientAgentIds,
        ...expectedAttachmentOwners.values(),
        ...runtimeArtifacts.flatMap((artifact) => artifact.originAgentId ? [artifact.originAgentId] : []),
        ...(event.sender?.kind === "agent" ? [event.sender.agentId] : []),
      ])];
      if (leasedAgentIds.some((agentId) =>
        (agentDeletionInProgress(agentId) && !filter?.allowQuarantinedAgentIds?.has(agentId)) ||
          assetReconciliationInProgress(agentId)) ||
          [...expectedAttachmentOwners].some(([attachmentId, agentId]) =>
            attachmentDeletionInProgress(agentId, attachmentId))) {
        markExactRecoveryIncomplete(
          row.projectId,
          communicationEventId,
          "runtime Communication attachment association is busy",
        );
        continue;
      }
      const releaseProjectionLease = conversationId
        ? leaseConversationDelivery(
            conversationDeliveryLeases,
            agentDeliveryLeases,
            conversationId,
            leasedAgentIds,
          )
        : leaseAgentDelivery(agentDeliveryLeases, leasedAgentIds);
      try {
        let canonical = store.getCommunicationEvent(row.projectId, communicationEventId);
        if (!canonical) {
          reservedAttachments = validateReservedAttachments();
          if (!reservedAttachments) throw new Error("runtime Communication attachment changed before canonical projection");
          canonical = recordCommunication(event as CommunicationEvent);
          repaired += 1;
          repairedProjectIds.add(row.projectId);
        }
        if (!canonical) continue;
        if (exactScope) {
          exactCanonicalEvents.set(canonical.eventId, canonical);
          exactRecipientAgentIds.set(canonical.eventId, recipientAgentIds);
        }
        for (const artifact of runtimeArtifacts) {
          projectCommunicationArtifact(
            row.projectId,
            artifact.originAgentId ?? (canonical.sender.kind === "agent" ? canonical.sender.agentId : "local-operator"),
            { ...artifact, createdAt: artifact.createdAt, mediaType: "text/markdown" },
            communicationArtifactAccess(canonical),
          );
        }

        const behavior = deriveCommunicationBehavior(canonical);
        const runtimeTargets = runtimeProjectionTargets(canonical, recipientAgentIds);
        const projectionTargets = runtimeTargets.filter((target) =>
          store.canProjectCommunication(canonical.projectId, {
            eventId: canonical.eventId,
            surface: target.surface,
            projectionKey: target.projectionKey,
          }));
        skippedUnavailableTargets += runtimeTargets.length - projectionTargets.length;
        const recipientIds = canonical.intent === "broadcast" && canonical.sender.kind === "user"
          ? recipientAgentIds
          : behavior.deliveryRecipients.flatMap((recipient) =>
              recipient.kind === "agent" ? [recipient.agentId] : []);
        const roomAttachments = conversationAttachmentIds === undefined
          ? canonical.attachments ?? recoveredConversationAttachments
          : recoveredConversationAttachments;
        const role = canonical.sender.kind === "user" ? "user" : canonical.sender.kind === "system" ? "system" : "assistant";
        const requestProjectionText = row.sourceKind === "request"
          ? `${recipientAgentIds.flatMap((agentId) => {
              const recipient = store.getAgent(agentId);
              return recipient ? [`#${recipient.handle}`] : [];
            }).join(" ")} ${canonical.text}`.trim()
          : undefined;
        const dispatchText = typeof dispatch?.text === "string"
          ? dispatch.text
          : requestProjectionText ?? canonical.text;
        const persistedConversationText = typeof dispatch?.conversationText === "string"
          ? dispatch.conversationText
          : undefined;
        const conversationText = canonical.intent === "broadcast"
          ? persistedConversationText ?? (canonical.sender.kind === "agent"
              ? dispatchText
              : renderScopedMessage("broadcast", canonical.text))
          : canonical.schemaVersion === 2 && canonical.intent === "user_dm" && canonical.sender.kind === "agent"
            ? renderScopedMessage("user", canonical.text)
            : canonical.schemaVersion === 2 && canonical.intent === "user_dm" &&
                canonical.sender.kind === "user" && !Array.isArray(dispatch?.recipients)
              ? (() => {
                  const targetAgentId = typeof dispatch?.targetAuthorAgentId === "string"
                    ? dispatch.targetAuthorAgentId
                    : recipientIds.length === 1 ? recipientIds[0] : undefined;
                  const target = targetAgentId ? store.getAgent(targetAgentId) : undefined;
                  const targetLabel = targetAgentId
                    ? canonical.identity?.recipientLabels?.[targetAgentId] ?? target?.title
                    : undefined;
                  const targetHandle = target?.handle ?? (targetLabel ? agentMentionHandle(targetLabel) : undefined);
                  return targetHandle ? renderDirectMessage(targetHandle, dispatchText) : dispatchText;
                })()
              : dispatchText;
        const roomTarget = projectionTargets.find((target) =>
          target.surface === "conversation" || target.surface === "collaboration_view");
        if (roomTarget && canonical.conversationId) {
          const channel = roomTarget.surface === "collaboration_view" ? "collaboration" : "main";
          const roomMessage = store.getProjectedConversationMessageById(canonical.conversationId, channel, canonical.eventId);
          const deliveryIntents: ConversationDeliveryIntent[] = recipientIds.map((agentId) => ({
            targetAgentId: agentId,
            relayDepth: 0,
            mentionTrail: [],
            kind: canonical.intent === "collaboration" ? "tag" : "direct",
            ...(canonical.intent === "collaboration" ? { audience: canonical.audienceSelector ?? "mention" } : {}),
            ...(attachmentsByAgent.get(agentId)?.length
              ? { attachmentIds: attachmentsByAgent.get(agentId)!.map((item) => item.id) }
              : {}),
          }));
          if (!roomMessage) {
            store.appendConversationMessage(
              canonical.conversationId,
              {
                role,
                text: conversationText,
                ...(roomAttachments?.length ? { attachments: roomAttachments } : {}),
              },
              canonical.sender.kind === "agent" ? canonical.sender.agentId : undefined,
              channel,
              deliveryIntents.length ? deliveryIntents : undefined,
              canonical.idempotencyKey,
              canonical.eventId,
            );
            repaired += 1;
            repairedProjectIds.add(canonical.projectId);
          } else if (roomAttachments?.length && !roomMessage.attachments?.length) {
            const enriched = store.appendCommunicationProjection(canonical.projectId, {
              eventId: canonical.eventId, surface: roomTarget.surface, projectionKey: canonical.conversationId,
              projectedAt: roomMessage.createdAt,
              message: {
                messageId: roomMessage.id, role: roomMessage.role, renderedText: roomMessage.text,
                createdAt: roomMessage.createdAt, attachments: roomAttachments,
                ...(roomMessage.authorAgentId ? { authorAgentId: roomMessage.authorAgentId } : {}),
              },
            });
            if (!enriched.replayed) {
              repaired += 1;
              repairedProjectIds.add(canonical.projectId);
            }
          }
        }

        for (const target of projectionTargets.filter((item) => item.surface === "direct_agent_audit")) {
          const before = store.getCommunicationProjection(
            canonical.projectId,
            canonical.eventId,
            target.surface,
            target.projectionKey,
          );
          const targetAttachments = canonical.intent === "broadcast" &&
              canonical.sender.kind === "user" &&
              recipientAgentIds.includes(target.projectionKey)
            ? mergeAttachments(roomAttachments, attachmentsByAgent.get(target.projectionKey))
            : attachmentsByAgent.get(target.projectionKey) ??
              (canonical.sender.kind === "agent" && canonical.sender.agentId === target.projectionKey
                ? roomAttachments ?? []
                : []);
          const auditText = canonical.intent === "broadcast"
            ? renderScopedMessage("broadcast", canonical.text)
            : dispatchText;
          projectCommunicationToAgentAudit(target.projectionKey, canonical, auditText, targetAttachments);
          const after = store.getCommunicationProjection(
            canonical.projectId,
            canonical.eventId,
            target.surface,
            target.projectionKey,
          );
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            repaired += 1;
            repairedProjectIds.add(canonical.projectId);
          }
        }

        const associationIdsByAgent = new Map<string, string[]>();
        for (const [attachmentId, agentId] of expectedAttachmentOwners) {
          associationIdsByAgent.set(agentId, [
            ...(associationIdsByAgent.get(agentId) ?? []),
            attachmentId,
          ]);
        }
        for (const [agentId, attachmentIds] of associationIdsByAgent) {
          const agent = store.getAgent(agentId);
          const shared = canonical.intent === "broadcast" && canonical.sender.kind === "user" &&
            canonical.conversationId === agentId &&
            Boolean(store.getConversation(agentId)) &&
            canonical.attachments?.some((item) => item.agentId === agentId && item.conversationId === agentId) &&
            canonical.attachments?.filter((item) => item.agentId === agentId).every((item) => item.conversationId === agentId);
          if ((!agent || agent.projectId !== canonical.projectId) && !shared) {
            throw new Error("runtime Communication attachment owner is unavailable");
          }
          await assets.associate(canonical.projectId, agentId, attachmentIds);
        }
        // Cleanup is a consequence of the durable runtime row, never a
        // pre-commit side effect. Replaying this pass safely re-enqueues it.
        for (const skipped of skippedRecipientAttachments) {
          for (const attachmentId of skipped.attachmentIds) {
            await assets.enqueueRemoval(skipped.projectId, skipped.agentId, attachmentId);
          }
        }
      } catch (error) {
        if (exactCommunicationEventIds.has(communicationEventId) &&
            filter?.projectId === row.projectId) {
          exactRecoveryError = error;
        }
        logError({
          err: error,
          runtimeCommunicationId: row.id,
          communicationEventId,
        }, "runtime communication projection recovery failed");
      } finally {
        releaseProjectionLease();
      }
    }
    if (deferredUnavailableProjectRows > 0) {
      logInfo({ deferredUnavailableProjectRows },
        "runtime communication recovery deferred rows with unavailable Project projections");
    }
    if (skippedUnavailableTargets > 0) {
      logInfo({ skippedUnavailableTargets },
        "runtime communication recovery skipped unavailable historical projection surfaces");
    }
    for (const projectId of repairedProjectIds) scheduleCommunicationReconciliation(projectId);
    if (exactScope && filter?.projectId) {
      if (exactRecoveryError) {
        throw new Error("runtime communication projection recovery is incomplete; exact retry remains safe", {
          cause: exactRecoveryError,
        });
      }
      // Do not let an archive/delete race past a handoff committed after this
      // pass took its source snapshot. Its delivery lease may already have
      // been released by the time the route checks again, so force that route
      // to retry instead of silently stranding the new durable row.
      const latestSources = readSources();
      for (const row of latestSources) {
        if (row.projectId !== filter.projectId) continue;
        const payload = row.payload && typeof row.payload === "object"
          ? row.payload as Record<string, unknown>
          : undefined;
        const candidate = payload?.communication ?? row.payload;
        if (!candidate || typeof candidate !== "object") continue;
        const event = candidate as Partial<CommunicationEvent>;
        if (typeof event.eventId !== "string" || event.projectId !== row.projectId) continue;
        if (filter.communicationEventId && event.eventId !== filter.communicationEventId) continue;
        if (filter.conversationId && event.conversationId !== filter.conversationId) continue;
        if (!exactCommunicationEventIds.has(event.eventId)) {
          throw new Error("runtime communication projection scope changed during recovery; retry remains safe");
        }
      }
      for (const communicationEventId of exactCommunicationEventIds) {
        const canonical = exactCanonicalEvents.get(communicationEventId) ??
          store.getCommunicationEvent(filter.projectId, communicationEventId);
        // Legacy audit-first recovery can already own the one stable room
        // dispatch under the canonical idempotency receipt while the newer V3
        // runtime row has a different deterministic event ID. That durable
        // dispatch is the exact-once visible placement; manufacturing a second
        // room message would violate its identity.
        const receiptMessage = canonical?.conversationId && canonical.idempotencyKey
          ? store.getConversationMessageByReceiptKey(canonical.conversationId, canonical.idempotencyKey)
          : undefined;
        const passive = canonical && requestUpdateCommunicationProjection(context,canonical);
        if (passive) {
          const missing = passive.targets.some(agentId => !store.getCommunicationProjection(
            canonical!.projectId, communicationEventId, "direct_agent_audit", agentId)?.message);
          const missingRoom = passive.roomAllowed && !store.getProjectedConversationMessageById(
            passive.conversationId, "collaboration", communicationEventId);
          if (missing || missingRoom) throw new Error("passive Request projection recovery is incomplete; exact retry remains safe");
          continue;
        }
        const incompleteTargets = canonical
            ? runtimeProjectionTargets(
              canonical,
              exactRecipientAgentIds.get(canonical.eventId) ?? [],
            ).filter((target) => {
              if (target.surface !== "conversation" && target.surface !== "collaboration_view" &&
                  target.surface !== "direct_agent_audit") return false;
              // Completion must use the same visibility policy as recovery and reads.
              // A pending Chat deletion hides every view of its Communication.
              if (!store.canProjectCommunication(canonical.projectId, {
                eventId: canonical.eventId, surface: target.surface, projectionKey: target.projectionKey,
              })) return false;
              return !((target.surface === "conversation" || target.surface === "collaboration_view") && receiptMessage) &&
                !store.getCommunicationProjection(
                  canonical.projectId,
                  canonical.eventId,
                  target.surface,
                  target.projectionKey,
                )?.message;
            })
          : [];
        if (!canonical || incompleteTargets.length > 0) {
          throw new Error("runtime communication projection recovery is incomplete; exact retry remains safe");
        }
      }
      // A prior crash may have left cached red evidence even when another
      // durable handoff already supplied the missing metadata. Exact replay
      // always invalidates that evidence before it can report success.
      scheduleCommunicationReconciliation(filter.projectId);
    }
    return repaired;
  }

  const reconcileConversationRuntimeCommunicationProjections = (
    projectId: string,
    conversationId: string,
  ): Promise<number> => reconcileRuntimeCommunicationProjections({ projectId, conversationId });

  return {
    reconcileConversationRuntimeCommunicationProjections,
    reconcileRuntimeCommunicationProjections,
  };
}
