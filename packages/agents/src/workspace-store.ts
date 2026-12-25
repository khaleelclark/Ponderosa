import { admitDataDirectory, type StateAdmission } from "./state-admission.js";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "@ponderosa/native-host/fs";
import { dirname } from "node:path";
import { decisionAnswersError, normalizeSpeechPreferences, draftPendingSubmissionError, draftPendingSubmissionRetired, LONG_TEXT_MAX_UTF8_BYTES, utf8ByteLength } from "@ponderosa/core";
import type {
  ConversationDraftDto,
  ConversationMutationDto,
  PortableChatTitleChangeDto,
  PutConversationDraftRequest,
  AppApprovalSettlement,
  DecisionDto,
  ConversationDraftConflictDto,
  ConversationDraftConflictListDto,
  UpdateWorkspacePreferencesRequest,
  WorkspaceEvent,
  WorkspaceEventEnvelope,
  WorkspaceNotificationCountProjectionDto,
  WorkspaceNotificationDto,
  WorkspaceNotificationProjectionDto,
  WorkspaceProjectNotificationProjectionDto,
  NotificationPreferencesDto,
  WorkspacePreferencesDto,
  WorkspaceResourceKind,
  WorkspaceResourceRecencyDto,
  WorkspaceResourceRecencyListDto,
  WebPushSubscriptionDto,
} from "@ponderosa/core";
import { appendFsyncedJsonl, readRepairableJsonl, writeAtomicFsyncedJsonl } from "./append-jsonl.js";
import {portableChatTitleHistoryError} from "@ponderosa/core";
import { stableJson } from "./coordination-v3-canonical-json.js";
import { workspaceEventsPath, workspaceInstancePath } from "./paths.js";

/** A single materialized metadata relation lets SQLite index canonical ID joins. */
export const workspaceRecencyCte = `recent_use AS MATERIALIZED (
  SELECT CAST(json_extract(value, '$[0]') AS TEXT) id,
    CAST(json_extract(value, '$[1]') AS TEXT) last_used_at FROM json_each(?)
)`;

type CanonicalWorkspaceEvent = WorkspaceEventEnvelope & {
  mutation?:
    | { kind: "draft"; draft: ConversationDraftDto }
    | {
        kind: "draft_conflict";
        conflict: ConversationDraftConflictDto;
        superseded?: ConversationDraftConflictDto[];
      }
    | {
        kind: "draft_conflict_resolved";
        resolution: DraftConflictResolution;
      }
    | { kind: "draft_deleted"; draftId: string }
    | { kind: "quiet_activity"; item: WorkspaceNotificationDto }
    | { kind: "quiet_activity_read"; communicationEventIds: string[] }
    | { kind: "notification"; notification: WorkspaceNotificationDto; renewedFromNotificationId?: string; pushTargets?: Array<{ deviceId: string; subscriptionUpdatedAt: string }> }
    | { kind: "notifications_read"; conversationId: string; readAt: string }
    | { kind: "notifications_read_ids"; notificationIds: string[]; readAt: string }
    | { kind: "notifications_acknowledged_ids"; notificationIds: string[]; acknowledgedAt: string }
    | { kind: "notifications_read_all"; readAt: string }
    | { kind: "notifications_cleared"; notificationIds: string[] }
    | { kind: "notifications_dismissed"; notificationIds: string[]; at: string }
    | { kind: "notification_status"; notificationId: string; status: "resolved" | "dismissed"; at: string; preserveDismissal?: true }
    | { kind: "decision"; decision: DecisionDto; idempotencyKey: string }
    | { kind: "push_subscription"; subscription?: WebPushSubscriptionDto; deviceId: string; replacedDeviceIds?: string[] }
    | { kind: "push_delivery"; delivery: PushDeliveryRecord };
};

interface DraftConflictResolution {
  conflictId: string;
  conversationId: string;
  ownerId: string;
  action: "restored" | "discarded";
  draft?: ConversationDraftDto;
  displaced?: ConversationDraftConflictDto["displaced"];
  attachmentReplacements?: Array<{ fromId: string; toId: string }>;
  unavailableAttachmentIds?: string[];
}

export interface DecisionEventProjection {
  kind: "decision" | "decision_response";
  id: string;
  createdAt: string;
  decision: DecisionDto;
}

const withdrawnActionPush = "Notice no longer requires a user action";

export interface PushDeliveryRecord {
  notificationId: string;
  deviceId: string;
  subscriptionUpdatedAt: string;
  status: "pending" | "delivered" | "abandoned";
  attempts: number;
  nextAttemptAt: string;
  deliveredAt?: string;
  lastError?: string;
}

const DEFAULT_PREFERENCES: WorkspacePreferencesDto = {
  revision: 0,
  projectSort: "last_used",
  projectOrder: [],
  homeOrder: [],
  homeSort: "last_used",
  chatOrder: [],
  chatSort: "last_used",
  agentOrder: [],
  agentSort: "last_used",
  branchOrder:[],
  branchSort:'last_used',
  starredResourceIds: [],
  starredProjectIds: [],
  sidebarCollapsed: false,
  sidebarWidth: 288,
  notifications: { directResponses: false, broadcasts: false },
  fontFamily: "inter",
  providerAvailability: {},
  engineDefaults: {},
  claudeModelOptions: [],
  globalInstructions: "",
  maxConcurrentAgentRuns: 8,
  contextRolloverEnabled: true,
  contextRolloverTokens: 150_000,
  contextRolloverWindowFraction: 0.7,
  onboardingCompletedAt: null,
  profile: { displayName: "User", handle: "operator", avatarId: "default-user" },
  updatedAt: new Date(0).toISOString(),
};

function sameDraftContent(
  current: Pick<ConversationDraftDto, "text" | "decisionAnswers" | "attachmentIds" | "pastedTextAttachmentId" | "mentionBindings">,
  input: typeof current,
): boolean {
  return current.text === input.text &&
    stableJson(current.decisionAnswers ?? []) === stableJson(input.decisionAnswers ?? []) &&
    stableJson(current.attachmentIds) === stableJson(input.attachmentIds) &&
    current.pastedTextAttachmentId === input.pastedTextAttachmentId &&
    stableJson(current.mentionBindings ?? []) === stableJson(input.mentionBindings ?? []);
}

/** Coordination traces regroup; the canonical Request/Join owns its notice. */
function notificationWorkKey(item: Pick<WorkspaceNotificationDto, "category" | "projectId" | "workContext">): string | undefined {
  if (!item.projectId || !item.workContext) return undefined;
  if (item.category === "communication" && item.workContext.kind === "activation")
    return JSON.stringify([item.projectId, "communication", item.workContext.recordId]);
  if (item.category === "coordination" && item.workContext.kind === "activation" && item.workContext.traceId?.startsWith("settings-transition:"))
    return JSON.stringify([item.projectId, item.workContext.traceId]);
  return item.category === "coordination" && ["request", "join"].includes(item.workContext.kind)
    ? JSON.stringify([item.projectId, item.workContext.kind, item.workContext.recordId]) : undefined;
}

function isOpenAttentionNotification(item: WorkspaceNotificationDto): boolean {
  return (item.status ?? "open") === "open" && (
    item.kind === "decision" ||
    item.kind === "operational" ||
    item.severity === "attention" ||
    item.severity === "urgent"
  );
}

function isOpenNotificationUpdate(item: WorkspaceNotificationDto): boolean {
  return (item.status ?? "open") === "open" && !isOpenAttentionNotification(item);
}

type NotificationLiveKind = "attention" | "update";

function notificationLiveKind(item: WorkspaceNotificationDto): NotificationLiveKind | undefined {
  if (item.kind === "collaboration" || (item.status ?? "open") !== "open") return undefined;
  if (isOpenAttentionNotification(item)) return "attention";
  return !item.readAt && isOpenNotificationUpdate(item) ? "update" : undefined;
}

const IMPORTANT_MESSAGE_NOTIFICATION_KINDS = new Set<WorkspaceNotificationDto["kind"]>([
  "direct_responses",
  "everyone",
]);

const MESSAGE_NOTIFICATION_KINDS = new Set<WorkspaceNotificationDto["kind"]>([
  ...IMPORTANT_MESSAGE_NOTIFICATION_KINDS,
  "broadcasts",
]);

function unreadProjectionKind(
  item: WorkspaceNotificationDto,
): "important" | "ordinary" | undefined {
  if ((item.status ?? "open") !== "open" || item.kind === "collaboration") return undefined;
  if (isOpenAttentionNotification(item)) return item.acknowledgedAt ? undefined : "important";
  if (item.readAt || !MESSAGE_NOTIFICATION_KINDS.has(item.kind)) return undefined;
  return IMPORTANT_MESSAGE_NOTIFICATION_KINDS.has(item.kind) ? "important" : "ordinary";
}

interface NotificationProjectionAccumulator {
  importantIds: Set<string>;
  ordinaryIds: Set<string>;
}

function emptyNotificationProjectionAccumulator(): NotificationProjectionAccumulator {
  return { importantIds: new Set<string>(), ordinaryIds: new Set<string>() };
}

function addNotificationProjection(
  accumulator: NotificationProjectionAccumulator,
  item: WorkspaceNotificationDto,
  kind: "important" | "ordinary",
): void {
  if (kind === "important") {
    accumulator.importantIds.add(item.id);
    accumulator.ordinaryIds.delete(item.id);
  } else if (!accumulator.importantIds.has(item.id)) {
    accumulator.ordinaryIds.add(item.id);
  }
}

function notificationProjectionCounts(
  accumulator: NotificationProjectionAccumulator,
): WorkspaceNotificationCountProjectionDto {
  return {
    importantCount: accumulator.importantIds.size,
    ordinaryCount: accumulator.ordinaryIds.size,
    totalCount: accumulator.importantIds.size + accumulator.ordinaryIds.size,
  };
}

export interface WorkspaceNotificationPageCursor {
  createdAt: string;
  id: string;
}

export interface WorkspaceNotificationPage {
  items: WorkspaceNotificationDto[];
  openActionCount: number;
  unacknowledgedActionCount: number;
  unreadUpdateCount: number;
  nextCursor?: WorkspaceNotificationPageCursor;
}

function compareNotificationsNewestFirst(
  left: Pick<WorkspaceNotificationDto, "createdAt" | "id">,
  right: Pick<WorkspaceNotificationDto, "createdAt" | "id">,
): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
}

/** Canonical workspace/user event log with rebuildable in-memory projections. */
export class WorkspaceStore {
  private readonly retainedFile: string;
  private get file(): string { this.admission.assertRoot(this.admission.dataDir); return this.retainedFile; }
  private readonly instance: string;
  private readonly events: CanonicalWorkspaceEvent[] = [];
  private readonly drafts = new Map<string, ConversationDraftDto>();
  private readonly draftContentRevisions = new Map<string, number>();
  private readonly conversationMutationHistory = new Map<string, ConversationMutationDto[]>();
  private readonly importedTitleHistoryReceipts = new Map<string,string>();
  private readonly draftConflicts = new Map<string, ConversationDraftConflictDto[]>();
  private readonly draftConflictResolutions = new Map<string, DraftConflictResolution>();
  private readonly supersededDraftConflicts = new Map<string, ConversationDraftConflictDto[]>();
  private readonly quietActivityByConversation = new Map<string, Set<string>>();
  private readonly quietActivity = new Map<string, WorkspaceNotificationDto>();
  private readonly notifications = new Map<string, WorkspaceNotificationDto>();
  private readonly notificationsByDedupeKey = new Map<string, WorkspaceNotificationDto>();
  private readonly notificationsByWork = new Map<string, WorkspaceNotificationDto>();
  private readonly openCoordinationAttentionByProject = new Map<string | undefined, Map<string, WorkspaceNotificationDto>>();
  private readonly openUnkeyedOperationalNotifications = new Map<string, WorkspaceNotificationDto>();
  private readonly openOperationalNotificationsByDedupeKey = new Map<string, WorkspaceNotificationDto>();
  private readonly activeNotifications: WorkspaceNotificationDto[] = [];
  private notificationOpenActionCount = 0;
  private notificationUnacknowledgedActionCount = 0;
  private notificationUnreadUpdateCount = 0;
  private readonly unreadNotificationIdsByCommunication = new Map<string, Set<string>>();
  private readonly unreadNotificationIdsByConversation = new Map<string, Set<string>>();
  private readonly decisions = new Map<string, DecisionDto>();
  private readonly decisionIdempotency = new Map<string, string>();
  private readonly decisionIdsByProject = new Map<string, string[]>();
  private readonly decisionIdsByConversation = new Map<string, string[]>();
  private readonly decisionIdsByAgent = new Map<string, string[]>();
  private readonly decisionIdsByConversationAgent = new Map<string, string[]>();
  private readonly decisionIdsByRun = new Map<string, Set<string>>();
  private readonly decisionEventIds: string[] = [];
  private readonly decisionEventIdsByProject = new Map<string, string[]>();
  private readonly decisionEventIdsByConversation = new Map<string, string[]>();
  private readonly decisionEventIdsByAgent = new Map<string, string[]>();
  private readonly pushSubscriptions = new Map<string, WebPushSubscriptionDto>();
  private readonly pushDeliveries = new Map<string, PushDeliveryRecord>();
  private readonly deletedProjectIds = new Set<string>();
  private readonly projectDeletionEvents = new Map<string, WorkspaceEventEnvelope>();
  private readonly conversationDeletionEvents = new Map<string, WorkspaceEventEnvelope>();
  private readonly queuedMessageChanges = new Set<string>();
  private readonly resourceRecency = new Map<string, WorkspaceResourceRecencyDto>();
  private readonly resourceRecencySnapshots = new Map<WorkspaceResourceKind, { json: string; revision: string }>();
  private readonly resourceRecencyLinks = new Map<
    string,
    { newer?: string; older?: string }
  >();
  private newestResourceRecencyKey?: string;
  private oldestResourceRecencyKey?: string;
  private preferences = DEFAULT_PREFERENCES;

  private draftKey(conversationId: string, ownerId = "legacy"): string {
    return `${conversationId}\u0000${ownerId}`;
  }

  private readonly admission: StateAdmission;
  close(): void { this.admission.close(); }

  constructor(dataDir: string) {
    this.admission = admitDataDirectory(dataDir);
    dataDir = this.admission.dataDir;
    try {
    this.retainedFile = workspaceEventsPath(dataDir);
    const instanceFile = workspaceInstancePath(dataDir);
    mkdirSync(dirname(this.file), { recursive: true });
    if (!existsSync(instanceFile)) writeFileSync(instanceFile, `${randomUUID()}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(instanceFile, 0o600);
    this.instance = readFileSync(instanceFile, "utf8").trim();
    if (!existsSync(this.file)) closeSync(openSync(this.file, "a", 0o600));
    chmodSync(this.file, 0o600);
    let notifications = 0;
    const latestAgentPulse = new Map<string, { id: number; ts: string }>();
    const isPulse = (record: CanonicalWorkspaceEvent) => !record.mutation &&
      (record.event.type === "agent_event" || record.event.type === "usage_changed" || record.event.type === "provider_status_changed");
    readRepairableJsonl<CanonicalWorkspaceEvent>(this.file, "workspace event log", true, record => {
      if (isPulse(record)) {
        notifications++;
        if (record.event.type === "agent_event") {
          const previous = latestAgentPulse.get(record.event.agentId);
          if (!previous || previous.ts < record.ts) {
            latestAgentPulse.set(record.event.agentId, { id: record.id, ts: record.ts });
          }
        }
      }
      this.rememberEvent(record);
      this.project(record);
    });
    // Keep the entire stream replay window contiguous. Earlier entries with
    // no projected state can be retired without altering authority or IDs.
    // Keep each Agent's latest recency evidence even outside that window.
    if (notifications > 10_000) {
      const cutoff = this.cursor() - 5_000;
      writeAtomicFsyncedJsonl(this.file, write =>
        readRepairableJsonl<CanonicalWorkspaceEvent>(this.file, "workspace event log", false, record => {
          if (record.id > cutoff || !isPulse(record) ||
              (record.event.type === "agent_event" && latestAgentPulse.get(record.event.agentId)?.id === record.id)) write(record);
        }));
    }
    } catch (error) { this.admission.close(); throw error; }
  }

  private notificationSearchIndexEligible(item: WorkspaceNotificationDto): boolean {
    // Reading a Communication must also clear alerts suppressed by scope settings.
    return notificationLiveKind(item) === "update";
  }

  notificationAllowed(item: Pick<WorkspaceNotificationDto, "agentId" | "sourceAgentId" | "conversationId" | "kind" | "severity" | "category" | "projectId" | "workContext">, recoveredIncidentId?: string): boolean {
    const workKey = notificationWorkKey(item);
    const owner = workKey ? this.notificationsByWork.get(workKey) : undefined;
    if (owner && (!("id" in item) || item.id !== owner.id) &&
        !(owner.id === recoveredIncidentId && (owner.status === "resolved" || owner.recoveredAt))) return false;
    const scopes = this.preferences.notificationScopes ?? {};
    const agentId = item.sourceAgentId ?? item.agentId;
    const mode = (agentId ? scopes[`agent:${agentId}`] : undefined)
      ?? (item.conversationId ? scopes[`conversation:${item.conversationId}`] : undefined) ?? "all";
    return mode === "all" || (mode === "attention" && (item.kind === "decision" || item.kind === "operational" || item.severity === "attention" || item.severity === "urgent"));
  }

  private updateNotificationSearchIndex(item: WorkspaceNotificationDto, add: boolean): void {
    if (!this.notificationSearchIndexEligible(item)) return;
    for (const [key, index] of [
      [item.communicationEventId, this.unreadNotificationIdsByCommunication],
      [item.conversationId, this.unreadNotificationIdsByConversation],
    ] as const) {
      if (!key) continue;
      if (add) {
        const ids = index.get(key) ?? new Set<string>();
        ids.add(item.id);
        index.set(key, ids);
      } else {
        const ids = index.get(key);
        ids?.delete(item.id);
        if (ids?.size === 0) index.delete(key);
      }
    }
  }

  private unlinkNotificationIndexes(current: WorkspaceNotificationDto, keepCoordinationPosition = false): void {
    this.updateNotificationSearchIndex(current, false);
    this.removeActiveNotification(current);
    if (!keepCoordinationPosition) {
      const coordination = this.openCoordinationAttentionByProject.get(current.projectId);
      if (coordination?.delete(current.id) && !coordination.size) this.openCoordinationAttentionByProject.delete(current.projectId);
    }
    this.openUnkeyedOperationalNotifications.delete(current.id);
    if (current.dedupeKey && this.notificationsByDedupeKey.get(current.dedupeKey)?.id === current.id) {
      this.notificationsByDedupeKey.delete(current.dedupeKey);
    }
    if (current.dedupeKey && this.openOperationalNotificationsByDedupeKey.get(current.dedupeKey)?.id === current.id) {
      this.openOperationalNotificationsByDedupeKey.delete(current.dedupeKey);
    }
  }

  private setNotification(item: WorkspaceNotificationDto): void {
    // A cleared alert cannot hide its still-open canonical question. Derive
    // question visibility here so historical dismissals reconcile on reopen too.
    const decision = item.decision ? this.decisions.get(item.decision.id) : undefined;
    if (decision?.status === "pending" && decision.agentId === item.agentId &&
        decision.projectId === item.projectId) {
      const { resolvedAt: _resolvedAt, ...pending } = item;
      item = { ...pending, status: "open", decision: { ...item.decision!, status: "pending" } };
    }
    const openCoordination = item.dedupeKey?.startsWith("coordination-attention:") && (item.status ?? "open") === "open";
    const current = this.notifications.get(item.id);
    if (current) {
      const previousKey = notificationWorkKey(current);
      if (previousKey && previousKey !== notificationWorkKey(item) && this.notificationsByWork.get(previousKey)?.id === current.id) this.notificationsByWork.delete(previousKey);
      this.unlinkNotificationIndexes(current, openCoordination && current.projectId === item.projectId);
    }
    this.notifications.set(item.id, item);
    const workKey = notificationWorkKey(item);
    if (workKey) {
      const previous = this.notificationsByWork.get(workKey);
      // A retained dismissal/closure wins over older regrouped open notices.
      if (!previous || previous.id === item.id || item.status === "dismissed"
        || (previous.status !== "dismissed" && (item.status === "resolved" || (previous.status ?? "open") === "open"))) {
        if (previous && previous.id !== item.id) { this.updateNotificationSearchIndex(previous, false); this.removeActiveNotification(previous); }
        this.notificationsByWork.set(workKey, item);
      }
    }
    if (item.dedupeKey) this.notificationsByDedupeKey.set(item.dedupeKey, item);
    if (openCoordination) {
      let coordination = this.openCoordinationAttentionByProject.get(item.projectId);
      if (!coordination) this.openCoordinationAttentionByProject.set(item.projectId, coordination = new Map());
      coordination.set(item.id, item);
    }
    if ((item.kind === "operational" || item.kind === "information") && item.dedupeKey && (item.status ?? "open") === "open") {
      this.openOperationalNotificationsByDedupeKey.set(item.dedupeKey, item);
    } else if (item.kind === "operational" && (item.status ?? "open") === "open") {
      this.openUnkeyedOperationalNotifications.set(item.id, item);
    }
    this.updateNotificationSearchIndex(item, true);
    this.insertActiveNotification(item);
  }

  private deleteNotification(id: string): void {
    const current = this.notifications.get(id);
    if (current) {
      this.unlinkNotificationIndexes(current);
    }
    this.notifications.delete(id);
    const workKey = current && notificationWorkKey(current);
    if (workKey && this.notificationsByWork.get(workKey)?.id === id) this.notificationsByWork.delete(workKey);
  }

  private removeActiveNotification(item: WorkspaceNotificationDto): void {
    const kind = notificationLiveKind(item);
    if (!kind) return;
    const index = this.activeNotifications.findIndex((candidate) => candidate.id === item.id);
    if (index < 0) return;
    this.activeNotifications.splice(index, 1);
    if (kind === "attention") {
      this.notificationOpenActionCount -= 1;
      if (!item.acknowledgedAt) this.notificationUnacknowledgedActionCount -= 1;
    }
    else this.notificationUnreadUpdateCount -= 1;
  }

  private insertActiveNotification(item: WorkspaceNotificationDto): void {
    if (!this.notificationAllowed(item)) return;
    const kind = notificationLiveKind(item);
    if (!kind) return;
    let low = 0;
    let high = this.activeNotifications.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareNotificationsNewestFirst(this.activeNotifications[middle]!, item) <= 0) low = middle + 1;
      else high = middle;
    }
    this.activeNotifications.splice(low, 0, item);
    if (kind === "attention") {
      this.notificationOpenActionCount += 1;
      if (!item.acknowledgedAt) this.notificationUnacknowledgedActionCount += 1;
    }
    else this.notificationUnreadUpdateCount += 1;
  }

  private project(record: CanonicalWorkspaceEvent): void {
    if(record.event.type==="conversation_changed"&&record.event.importedTitleHistory){const e=record.event;this.importedTitleHistoryReceipts.set(JSON.stringify([e.projectId,e.conversationId,e.importedTitleHistory!.importId]),stableJson(e.importedTitleHistory));}
    if (record.event.type === "conversation_changed" && record.event.action === "updated" && !record.event.importedTitleHistory) {
      const event = record.event, key = `${event.projectId}\0${event.conversationId}`;
      const history = this.conversationMutationHistory.get(key) ?? [];
      history.push({ id: record.id, projectId: event.projectId, conversationId: event.conversationId, createdAt: record.ts,
        ...(event.titleChange ? { titleChange: structuredClone(event.titleChange) } : {}) });
      // Bounded projection only; older canonical events remain in the existing log.
      if (history.length > 101) history.shift();
      this.conversationMutationHistory.set(key, history);
    }
    this.projectResourceRecency(record);
    this.projectDeletedProjectNotifications(record);
    if (record.event.type === "queued_message_changed") {
      this.queuedMessageChanges.add([
        record.event.conversationId,
        record.event.deliveryId,
        record.event.action,
      ].join("\0"));
    }
    if (record.event.type === "preferences_updated") {
      const preferences = record.event.preferences;
      const revision = Number.isSafeInteger(preferences.revision) &&
        preferences.revision > this.preferences.revision
        ? preferences.revision
        : this.preferences.revision + 1;
      const normalized: WorkspacePreferencesDto = {
        ...DEFAULT_PREFERENCES,
        ...preferences,
        revision,
        notifications: normalizeNotifications(preferences.notifications),
        speech: normalizeSpeechPreferences(preferences.speech),
        projectOrder: preferences.projectOrder ?? [],
        homeOrder: (preferences.homeOrder ?? []).filter(key => /^(?:project|conversation|agent):/u.test(key)),
        homeSort: preferences.homeSort ?? "last_used",
        chatOrder: preferences.chatOrder ?? [],
        chatSort: preferences.chatSort ?? "last_used",
        agentOrder: preferences.agentOrder ?? [],
        agentSort: preferences.agentSort ?? "last_used",
        branchOrder:preferences.branchOrder??[],
        branchSort:preferences.branchSort??'last_used',
        starredResourceIds: (preferences.starredResourceIds ?? []).filter(key => /^(?:project|conversation|agent|branch):/u.test(key)),
        starredProjectIds: preferences.starredProjectIds ?? [],
        providerAvailability: preferences.providerAvailability ?? {},
        engineDefaults: preferences.engineDefaults ?? {},
        claudeModelOptions: normalizeClaudeModelOptions(preferences.claudeModelOptions),
        globalInstructions: preferences.globalInstructions ?? "",
        maxConcurrentAgentRuns: preferences.maxConcurrentAgentRuns ?? DEFAULT_PREFERENCES.maxConcurrentAgentRuns,
        contextRolloverEnabled: preferences.contextRolloverEnabled ?? DEFAULT_PREFERENCES.contextRolloverEnabled,
        contextRolloverTokens: clampContextRolloverTokens(
          preferences.contextRolloverTokens ?? DEFAULT_PREFERENCES.contextRolloverTokens,
        ),
        contextRolloverWindowFraction: clampContextRolloverWindowFraction(
          preferences.contextRolloverWindowFraction ?? DEFAULT_PREFERENCES.contextRolloverWindowFraction,
        ),
        onboardingCompletedAt: preferences.onboardingCompletedAt ?? null,
        profile: normalizeProfile(preferences.profile),
      };
      record.event = { ...record.event, preferences: normalized };
      const notificationScopesChanged = JSON.stringify(this.preferences.notificationScopes) !== JSON.stringify(normalized.notificationScopes);
      this.preferences = normalized;
      if (notificationScopesChanged) {
      this.activeNotifications.length = 0;
      this.notificationOpenActionCount = 0;
      this.notificationUnacknowledgedActionCount = 0;
      this.notificationUnreadUpdateCount = 0;
      this.unreadNotificationIdsByCommunication.clear();
      this.unreadNotificationIdsByConversation.clear();
      for (const item of this.notifications.values()) {
        this.insertActiveNotification(item);
        this.updateNotificationSearchIndex(item, true);
      }
      }
    }
    if (record.mutation?.kind === "draft") this.applyDraft(record.mutation.draft);
    if (record.mutation?.kind === "draft_conflict") {
      const raw = record.mutation.conflict as ConversationDraftConflictDto & { id?: string };
      const conflict: ConversationDraftConflictDto = {
        ...raw,
        id: raw.id ?? `draft-conflict-event-${record.id}`,
      };
      const conversationId = conflict.current.conversationId;
      const key = this.draftKey(conversationId, record.mutation.conflict.current.ownerId);
      const supersededIds = new Set(
        (record.mutation.superseded ?? []).map(candidate => {
          this.draftConflictResolutions.set(candidate.id, {
            conflictId: candidate.id,
            conversationId: candidate.current.conversationId,
            ownerId: candidate.current.ownerId,
            action: "discarded",
            displaced: candidate.displaced,
          });
          return candidate.id;
        }),
      );
      if (record.mutation.superseded?.length) {
        this.supersededDraftConflicts.set(conflict.id, record.mutation.superseded);
      }
      const conflicts = (this.draftConflicts.get(key) ?? [])
        .filter(candidate => !supersededIds.has(candidate.id));
      if (!this.draftConflictResolutions.has(conflict.id) &&
          !conflicts.some(candidate => candidate.id === conflict.id)) conflicts.push(conflict);
      // Keep the canonical log complete, but bound the projection used by the UI.
      this.draftConflicts.set(key, conflicts.slice(-20));
    }
    if (record.mutation?.kind === "draft_conflict_resolved") {
      const resolution = record.mutation.resolution;
      this.draftConflictResolutions.set(resolution.conflictId, resolution);
      const key = this.draftKey(resolution.conversationId, resolution.ownerId);
      this.draftConflicts.set(
        key,
        (this.draftConflicts.get(key) ?? []).filter(
          conflict => conflict.id !== resolution.conflictId,
        ),
      );
      if (resolution.draft) this.applyDraft(resolution.draft);
    }
    if (record.mutation?.kind === "draft_deleted") {
      const draftId = record.mutation.draftId;
      const prefix = `${draftId}\u0000`;
      for (const key of this.drafts.keys()) if (key.startsWith(prefix)) {
        this.drafts.delete(key);
        this.draftContentRevisions.delete(key);
      }
      for (const key of [...this.draftConflicts.keys()]) if (key.startsWith(prefix)) this.draftConflicts.delete(key);
      for (const [id, resolution] of this.draftConflictResolutions) {
        if (resolution.conversationId === record.mutation.draftId) {
          this.draftConflictResolutions.delete(id);
        }
      }
      for (const [id, conflicts] of this.supersededDraftConflicts) {
        if (conflicts.some(conflict => conflict.current.conversationId === draftId)) {
          this.supersededDraftConflicts.delete(id);
        }
      }
    }
    if (record.mutation?.kind === "notification") {
      let notification = this.deletedProjectNotification(
        record.mutation.notification,
        record.ts,
      );
      const canonicalDecision = notification.decision
        ? this.decisions.get(notification.decision.id)
        : undefined;
      if (canonicalDecision && canonicalDecision.status !== "pending") {
        notification = {
          ...notification,
          decision: { ...notification.decision!, status: canonicalDecision.status },
          status: "resolved",
          resolvedAt: canonicalDecision.updatedAt,
        };
      }
      const workKey = notificationWorkKey(notification), prior = workKey ? this.notificationsByWork.get(workKey) : undefined;
      if (workKey && prior && prior.id === record.mutation.renewedFromNotificationId && (prior.status === "resolved" || prior.recoveredAt)) this.notificationsByWork.delete(workKey);
      this.setNotification(notification);
      for (const target of record.mutation.pushTargets ?? []) {
        if ((notification.status ?? "open") !== "open") continue;
        const key = this.pushDeliveryKey(notification.id, target.deviceId);
        const previous = this.pushDeliveries.get(key);
        if (!previous || (previous.status === "abandoned" && previous.lastError === withdrawnActionPush)) this.pushDeliveries.set(key, {
          notificationId: notification.id,
          deviceId: target.deviceId,
          subscriptionUpdatedAt: target.subscriptionUpdatedAt,
          status: "pending",
          attempts: 0,
          nextAttemptAt: record.ts,
        });
      }
    }
    if (record.mutation?.kind === "quiet_activity") {
      const item = record.mutation.item;
      this.quietActivity.set(item.id, item);
      if (item.conversationId) {
        const ids = this.quietActivityByConversation.get(item.conversationId) ?? new Set<string>();
        ids.add(item.id);
        this.quietActivityByConversation.set(item.conversationId, ids);
      }
    }
    if (record.mutation?.kind === "quiet_activity_read") for (const id of record.mutation.communicationEventIds) {
      const item = this.quietActivity.get(id);
      if (item?.conversationId) {
        const ids = this.quietActivityByConversation.get(item.conversationId);
        ids?.delete(id);
        if (!ids?.size) this.quietActivityByConversation.delete(item.conversationId);
      }
      this.quietActivity.delete(id);
    }
    if (record.mutation?.kind === "notifications_read") {
      for (const item of this.notifications.values()) {
        if (item.conversationId === record.mutation.conversationId && !item.readAt) {
          this.setNotification({ ...item, readAt: record.mutation.readAt });
        }
      }
    }
    if (record.mutation?.kind === "notifications_read_ids") {
      for (const notificationId of record.mutation.notificationIds) {
        const current = this.notifications.get(notificationId);
        if (current && !current.readAt) this.setNotification({ ...current, readAt: record.mutation.readAt });
      }
    }
    if (record.mutation?.kind === "notifications_acknowledged_ids") {
      for (const notificationId of record.mutation.notificationIds) {
        const current = this.notifications.get(notificationId);
        if (current && isOpenAttentionNotification(current) && !current.acknowledgedAt) {
          this.setNotification({ ...current, acknowledgedAt: record.mutation.acknowledgedAt });
        }
      }
    }
    if (record.mutation?.kind === "notifications_read_all") {
      for (const item of this.notifications.values()) {
        if (!item.readAt) this.setNotification({ ...item, readAt: record.mutation.readAt });
      }
    }
    if (record.mutation?.kind === "notifications_dismissed") {
      for (const notificationId of record.mutation.notificationIds) {
        const current = this.notifications.get(notificationId);
        if (current) this.setNotification({ ...current, status: "dismissed", resolvedAt: record.mutation.at, readAt: current.readAt ?? record.mutation.at });
        for (const key of this.pushDeliveries.keys()) {
          if (key.startsWith(`${notificationId}\u0000`)) this.pushDeliveries.delete(key);
        }
      }
    }
    if (record.mutation?.kind === "notifications_cleared") {
      for (const notificationId of record.mutation.notificationIds) {
        this.deleteNotification(notificationId);
        for (const key of this.pushDeliveries.keys()) {
          if (key.startsWith(`${notificationId}\u0000`)) this.pushDeliveries.delete(key);
        }
      }
    }
    if (record.mutation?.kind === "notification_status") {
      const current = this.notifications.get(record.mutation.notificationId);
      if (current) {
        this.setNotification({
          ...current,
          status: record.mutation.preserveDismissal && current.status === "dismissed" ? "dismissed" : record.mutation.status,
          resolvedAt: record.mutation.preserveDismissal && current.status === "dismissed" ? current.resolvedAt : record.mutation.at,
          ...(record.mutation.preserveDismissal ? { recoveredAt: record.mutation.at } : {}),
          ...(record.mutation.status === "dismissed" ? { readAt: current.readAt ?? record.mutation.at } : {}),
        });
        if (record.mutation.status === "dismissed") {
          for (const key of this.pushDeliveries.keys()) {
            if (key.startsWith(`${current.id}\u0000`)) this.pushDeliveries.delete(key);
          }
        }
      }
    }
    if (record.mutation?.kind === "decision") {
      const previous = this.decisions.get(record.mutation.decision.id);
      const isNew = !previous;
      this.decisions.set(record.mutation.decision.id, record.mutation.decision);
      this.decisionIdempotency.set(record.mutation.idempotencyKey, record.mutation.decision.id);
      if (isNew) {
        this.indexDecision(record.mutation.decision);
        this.indexDecisionEvent(record.mutation.decision, "decision");
      }
      if (record.mutation.decision.response?.respondedAt && !previous?.response?.respondedAt) {
        this.indexDecisionEvent(record.mutation.decision, "decision_response");
      }
      for (const notification of this.notifications.values()) {
        if (notification.decision?.id !== record.mutation.decision.id) continue;
        this.setNotification({
          ...notification,
          decision: { ...notification.decision, status: record.mutation.decision.status },
          ...(record.mutation.decision.status === "pending" ? {} : {
            status: "resolved" as const,
            resolvedAt: record.mutation.decision.updatedAt,
          }),
        });
      }
    }
    if (record.mutation?.kind === "push_subscription") {
      for (const replacedDeviceId of record.mutation.replacedDeviceIds ?? []) this.pushSubscriptions.delete(replacedDeviceId);
      if (record.mutation.subscription) this.pushSubscriptions.set(record.mutation.deviceId, record.mutation.subscription);
      else this.pushSubscriptions.delete(record.mutation.deviceId);
    }
    if (record.mutation?.kind === "push_delivery") {
      const delivery = record.mutation.delivery;
      this.pushDeliveries.set(this.pushDeliveryKey(delivery.notificationId, delivery.deviceId), delivery);
    }
  }

  private deletedProjectNotification(
    notification: WorkspaceNotificationDto,
    at: string,
  ): WorkspaceNotificationDto {
    if (!notification.projectId || !this.deletedProjectIds.has(notification.projectId)) {
      return notification;
    }
    // Deletion cleanup is workspace-owned after its Project has gone. Keep the
    // alert current without retaining a dead Project destination.
    if (notification.dedupeKey?.startsWith("project-deletion:")) {
      const { projectId: _deletedProjectId, ...workspaceNotification } = notification;
      return workspaceNotification;
    }
    return {
      ...notification,
      status: "resolved",
      readAt: notification.readAt ?? at,
      resolvedAt: notification.resolvedAt ?? at,
    };
  }

  /** Project lifecycle is the durable boundary for retaining historical
   * notifications without leaving deleted destinations unread or actionable. */
  private projectDeletedProjectNotifications(record: CanonicalWorkspaceEvent): void {
    const event = record.event;
    if (event.type !== "project_changed") return;
    if (event.action === "created") {
      this.deletedProjectIds.delete(event.projectId);
      this.projectDeletionEvents.delete(event.projectId);
      return;
    }
    if (event.action !== "deleted") return;
    this.deletedProjectIds.add(event.projectId);
    this.projectDeletionEvents.set(event.projectId, record);
    for (const notification of this.notifications.values()) {
      if (notification.projectId !== event.projectId) continue;
      const reconciled = this.deletedProjectNotification(notification, record.ts);
      this.setNotification(reconciled);
      if ((reconciled.status ?? "open") === "open") continue;
      for (const key of this.pushDeliveries.keys()) {
        if (key.startsWith(`${notification.id}\u0000`)) this.pushDeliveries.delete(key);
      }
    }
  }

  private projectResourceRecency(record: CanonicalWorkspaceEvent): void {
    const event = record.event;
    if (event.type === "resource_used" && ["project", "conversation", "agent", "branch"].includes(event.kind)) {
      this.touchResourceRecency(event.kind, event.resourceId, record.ts);
      return;
    }
    if (event.type === "project_changed") {
      if (event.action === "deleted") {
        this.deleteResourceRecency(`project:${event.projectId}`);
      } else if (event.action === "created" || event.action === "used") {
        this.touchResourceRecency("project", event.projectId, record.ts);
      }
      return;
    }
    if (event.type === "conversation_changed") {
      if (event.action === "deleted") {
        this.conversationDeletionEvents.set(event.conversationId, record);
        this.deleteResourceRecency(`conversation:${event.conversationId}`);
      } else if (
        event.action === "created"
        || event.action === "used"
        || event.action === "message"
      ) {
        this.touchResourceRecency("conversation", event.conversationId, record.ts);
      }
      return;
    }
    if (
      event.type === "agent_event"
      || event.type === "coordination_changed"
    ) {
      this.touchResourceRecency("agent", event.agentId, record.ts);
      return;
    }
  }

  private touchResourceRecency(
    kind: WorkspaceResourceKind,
    resourceId: string,
    lastUsedAt: string,
  ): WorkspaceResourceRecencyDto {
    const resourceKey = `${kind}:${resourceId}` as const;
    const current = this.resourceRecency.get(resourceKey);
    if (current && current.lastUsedAt >= lastUsedAt) return current;
    const next: WorkspaceResourceRecencyDto = {
      resourceKey,
      kind,
      resourceId,
      lastUsedAt,
    };
    this.deleteResourceRecency(resourceKey);
    this.resourceRecency.set(resourceKey, next);
    this.resourceRecencySnapshots.delete(kind);
    this.insertResourceRecency(resourceKey);
    return next;
  }

  private compareResourceRecencyKeys(leftKey: string, rightKey: string): number {
    const left = this.resourceRecency.get(leftKey)!;
    const right = this.resourceRecency.get(rightKey)!;
    return right.lastUsedAt.localeCompare(left.lastUsedAt)
      || left.resourceKey.localeCompare(right.resourceKey);
  }

  private insertResourceRecency(resourceKey: string): void {
    const head = this.newestResourceRecencyKey;
    if (!head) {
      this.newestResourceRecencyKey = resourceKey;
      this.oldestResourceRecencyKey = resourceKey;
      this.resourceRecencyLinks.set(resourceKey, {});
      return;
    }

    // Appended workspace events normally move a resource directly to the head.
    // Only equal-time tie ordering or repaired legacy input needs a short walk.
    let olderKey: string | undefined = head;
    while (
      olderKey
      && this.compareResourceRecencyKeys(resourceKey, olderKey) > 0
    ) {
      olderKey = this.resourceRecencyLinks.get(olderKey)?.older;
    }
    if (!olderKey) {
      const tail = this.oldestResourceRecencyKey!;
      this.resourceRecencyLinks.get(tail)!.older = resourceKey;
      this.resourceRecencyLinks.set(resourceKey, { newer: tail });
      this.oldestResourceRecencyKey = resourceKey;
      return;
    }

    const newerKey = this.resourceRecencyLinks.get(olderKey)?.newer;
    this.resourceRecencyLinks.set(resourceKey, { newer: newerKey, older: olderKey });
    this.resourceRecencyLinks.get(olderKey)!.newer = resourceKey;
    if (newerKey) this.resourceRecencyLinks.get(newerKey)!.older = resourceKey;
    else this.newestResourceRecencyKey = resourceKey;
  }

  private deleteResourceRecency(resourceKey: string): void {
    const links = this.resourceRecencyLinks.get(resourceKey);
    if (links) {
      if (links.newer) this.resourceRecencyLinks.get(links.newer)!.older = links.older;
      else this.newestResourceRecencyKey = links.older;
      if (links.older) this.resourceRecencyLinks.get(links.older)!.newer = links.newer;
      else this.oldestResourceRecencyKey = links.newer;
      this.resourceRecencyLinks.delete(resourceKey);
    }
    const resource = this.resourceRecency.get(resourceKey);
    if (resource) this.resourceRecencySnapshots.delete(resource.kind);
    this.resourceRecency.delete(resourceKey);
  }

  private decisionOrder(leftId: string, rightId: string): number {
    const left = this.decisions.get(leftId)!;
    const right = this.decisions.get(rightId)!;
    return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
  }

  private insertDecisionId(index: Map<string, string[]>, key: string, decisionId: string): void {
    const ids = index.get(key) ?? [];
    ids.push(decisionId);
    ids.sort((left, right) => this.decisionOrder(left, right));
    index.set(key, ids);
  }

  private indexDecision(decision: DecisionDto): void {
    this.insertDecisionId(this.decisionIdsByProject, decision.projectId, decision.id);
    this.insertDecisionId(this.decisionIdsByAgent, decision.agentId, decision.id);
    if (decision.conversationId) {
      this.insertDecisionId(this.decisionIdsByConversation, decision.conversationId, decision.id);
      this.insertDecisionId(
        this.decisionIdsByConversationAgent,
        `${decision.conversationId}\u0000${decision.agentId}`,
        decision.id,
      );
    }
    for (const runId of new Set([decision.runId, decision.coordinationRunId].filter((id): id is string => Boolean(id)))) {
      const runIds = this.decisionIdsByRun.get(runId) ?? new Set<string>();
      runIds.add(decision.id);
      this.decisionIdsByRun.set(runId, runIds);
    }
  }

  private decisionEventId(decisionId: string, kind: DecisionEventProjection["kind"]): string {
    return kind === "decision" ? `decision:${decisionId}` : `decision-response:${decisionId}`;
  }

  private decisionEventForId(eventId: string): DecisionEventProjection | undefined {
    const response = eventId.startsWith("decision-response:");
    const decisionId = eventId.slice(response ? "decision-response:".length : "decision:".length);
    const decision = this.decisions.get(decisionId);
    if (!decision) return undefined;
    const createdAt = response ? decision.response?.respondedAt : decision.createdAt;
    if (!createdAt) return undefined;
    return {
      kind: response ? "decision_response" : "decision",
      id: eventId,
      createdAt,
      decision,
    };
  }

  private decisionEventOrder(leftId: string, rightId: string): number {
    const left = this.decisionEventForId(leftId)!;
    const right = this.decisionEventForId(rightId)!;
    return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id);
  }

  private insertDecisionEventId(index: string[], eventId: string): void {
    if (index.includes(eventId)) return;
    index.push(eventId);
    index.sort((left, right) => this.decisionEventOrder(left, right));
  }

  private indexDecisionEvent(decision: DecisionDto, kind: DecisionEventProjection["kind"]): void {
    const eventId = this.decisionEventId(decision.id, kind);
    this.insertDecisionEventId(this.decisionEventIds, eventId);
    const projectIds = this.decisionEventIdsByProject.get(decision.projectId) ?? [];
    this.insertDecisionEventId(projectIds, eventId);
    this.decisionEventIdsByProject.set(decision.projectId, projectIds);
    const agentIds = this.decisionEventIdsByAgent.get(decision.agentId) ?? [];
    this.insertDecisionEventId(agentIds, eventId);
    this.decisionEventIdsByAgent.set(decision.agentId, agentIds);
    if (decision.conversationId) {
      const conversationIds = this.decisionEventIdsByConversation.get(decision.conversationId) ?? [];
      this.insertDecisionEventId(conversationIds, eventId);
      this.decisionEventIdsByConversation.set(decision.conversationId, conversationIds);
    }
  }

  private rememberEvent(record: CanonicalWorkspaceEvent): void {
    this.events.push(record);
    if (this.events.length > 5_500) this.events.splice(0, 500);
  }

  append(event: WorkspaceEvent, mutation?: CanonicalWorkspaceEvent["mutation"]): WorkspaceEventEnvelope {
    const record: CanonicalWorkspaceEvent = {
      id: (this.events.at(-1)?.id ?? 0) + 1,
      ts: new Date().toISOString(),
      event,
      ...(mutation ? { mutation } : {}),
    };
    // These notifications carry no source data. Canonical metadata and text
    // are written and fenced separately by the owning stores.
    const observation = !mutation && (
      event.type === "provider_status_changed" && !event.usageCreditsInvalidated && !event.creditRevokedThrough ||
      event.type === "conversation_changed" && event.action === "message" && !event.importedTitleHistory ||
      event.type === "project_changed" && event.action === "updated"
    );
    appendFsyncedJsonl(this.file, [record], observation ? { observationOnly: true } : undefined);
    this.rememberEvent(record);
    this.project(record);
    return record;
  }

  /** Materialize an irreversible Project receipt in the durable workspace log.
   * Returning the original envelope makes publication retries idempotent. */
  reconcileProjectDeletion(projectId: string): WorkspaceEventEnvelope {
    const existing = this.projectDeletionEvents.get(projectId);
    if (existing) return existing;
    return this.append({ type: "project_changed", projectId, action: "deleted" });
  }

  /** Materialize an irreversible Chat receipt in the durable workspace log.
   * Returning the original envelope makes cleanup and publication retries idempotent. */
  reconcileConversationDeletion(
    projectId: string,
    conversationId: string,
  ): WorkspaceEventEnvelope {
    const existing = this.conversationDeletionEvents.get(conversationId);
    if (existing) return existing;
    return this.append({
      type: "conversation_changed",
      projectId,
      conversationId,
      action: "deleted",
    });
  }

  readSince(id: number, limit?: number): WorkspaceEventEnvelope[] {
    // Reconnects usually ask for a small tail of a long canonical log. Locate
    // that tail without rescanning every prior event.
    let low = 0;
    let high = this.events.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (this.events[middle]!.id <= id) low = middle + 1;
      else high = middle;
    }
    return this.events.slice(low, limit === undefined ? undefined : low + limit)
      .map(({ mutation: _mutation, ...event }) => event);
  }

  cursor(): number { return this.events.at(-1)?.id ?? 0; }

  /** Complete selected new Rename metadata, never the bounded UI tail. */
  exportChatTitleHistory(input: { projectId: string; conversationId: string; maximumBytes: number }): PortableChatTitleChangeDto[] {
    if(!Number.isSafeInteger(input.maximumBytes)||input.maximumBytes<2)throw Error("Invalid Chat title history budget");
    const result=new Map<string,PortableChatTitleChangeDto>();let bytes=2;
    const add=(row:PortableChatTitleChangeDto)=>{const key=JSON.stringify([row.sourceInstanceId,row.projectId,row.conversationId,row.eventId]),prior=result.get(key);
      if(prior){if(stableJson(prior)!==stableJson(row))throw Error("Retained Chat title history identity differs");return;}
      bytes+=utf8ByteLength(JSON.stringify(row))+(result.size?1:0);
      if(bytes>input.maximumBytes)throw Object.assign(Error("Selected Chat title history exceeds the existing package budget; no records were omitted"),{statusCode:413});
      result.set(key,structuredClone(row));
    };
    readRepairableJsonl<CanonicalWorkspaceEvent>(this.file,"workspace event log",false,record=>{const event=record.event;
      if(event.type!=="conversation_changed"||event.action!=="updated"||event.projectId!==input.projectId||event.conversationId!==input.conversationId)return;
      if(event.titleChange)add({sourceInstanceId:this.instance,eventId:record.id,projectId:event.projectId,conversationId:event.conversationId,createdAt:record.ts,change:event.titleChange});
      for(const row of event.importedTitleHistory?.items??[])add(row);
    });return [...result.values()];
  }

  /** Retained source metadata only, never a destination Rename or Communication. */
  reconcileImportedChatTitleHistory(projectId:string,conversationId:string,importId:string,items:PortableChatTitleChangeDto[]):void {
    const error=portableChatTitleHistoryError(items);if(error)throw Error(error);
    const value={importId,items},key=JSON.stringify([projectId,conversationId,importId]),hash=stableJson(value),prior=this.importedTitleHistoryReceipts.get(key);
    if(prior){if(prior!==hash)throw Error("Imported Chat title history identity changed");return;}
    this.append({type:"conversation_changed",projectId,conversationId,action:"updated",importedTitleHistory:structuredClone(value)});
  }

  listConversationChanges(input: { projectId: string; conversationId: string; limit?: number }): { items: ConversationMutationDto[]; truncated?: boolean } {
    const limit = Math.min(100, Math.max(1, Math.trunc(input.limit ?? 50)));
    const history = this.conversationMutationHistory.get(`${input.projectId}\0${input.conversationId}`) ?? [];
    return { items: structuredClone(history.slice(-limit).reverse()), ...(history.length > limit ? { truncated: true } : {}) };
  }

  hasQueuedMessageChange(input: {
    conversationId: string;
    deliveryId: string;
    action: Extract<WorkspaceEvent, { type: "queued_message_changed" }>["action"];
  }): boolean {
    return this.queuedMessageChanges.has([
      input.conversationId,
      input.deliveryId,
      input.action,
    ].join("\0"));
  }

  instanceId(): string { return this.instance; }

  setPlaywrightBrowsing(chatId: string, allow: boolean): void {
    const chats = new Set(this.preferences.playwrightBrowsingChats);
    if (chats.has(chatId) === allow) return;
    if (allow) chats.add(chatId);
    else chats.delete(chatId);
    this.updatePreferences({ playwrightBrowsingChats: [...chats] });
  }

  getPreferences(): WorkspacePreferencesDto { return this.preferences; }

  /** Complete metadata from the canonical projection, independent of the bounded Recent UI cache. */
  resourceRecencySnapshot(kind: WorkspaceResourceKind) {
    let snapshot = this.resourceRecencySnapshots.get(kind);
    if (!snapshot) {
      const entries = [...this.resourceRecency.values()].filter(row => row.kind === kind)
        .map(row => [row.resourceId, row.lastUsedAt] as const).sort(([a], [b]) => a.localeCompare(b));
      const json = JSON.stringify(entries);
      snapshot = { json, revision: createHash("sha256").update(json).digest("base64url") };
      this.resourceRecencySnapshots.set(kind, snapshot);
    }
    return snapshot;
  }

  listResourceRecency(limit?: number, include: (resource: WorkspaceResourceRecencyDto) => boolean = () => true): WorkspaceResourceRecencyListDto {
    const starred = new Set([
      ...(this.preferences.starredResourceIds ?? []),
      ...this.preferences.starredProjectIds.map(id => `project:${id}`),
    ]);
    const selected = new Map<string, WorkspaceResourceRecencyDto>();
    if (limit !== undefined) {
      for (const resourceKey of starred) {
        const resource = this.resourceRecency.get(resourceKey);
        if (resource && include(resource)) selected.set(resourceKey, resource);
      }
    }

    let unstarredCount = 0;
    let truncated = false;
    let resourceKey = this.newestResourceRecencyKey;
    while (resourceKey) {
      const resource = this.resourceRecency.get(resourceKey)!;
      if (!include(resource)) {
        resourceKey = this.resourceRecencyLinks.get(resourceKey)?.older;
        continue;
      }
      if (limit === undefined) {
        selected.set(resourceKey, resource);
      } else if (!starred.has(resourceKey)) {
        if (unstarredCount >= limit) {
          truncated = true;
          break;
        }
        selected.set(resourceKey, resource);
        unstarredCount += 1;
      }
      resourceKey = this.resourceRecencyLinks.get(resourceKey)?.older;
    }

    const resources = [...selected.values()].sort(
      (left, right) =>
        right.lastUsedAt.localeCompare(left.lastUsedAt)
        || left.resourceKey.localeCompare(right.resourceKey),
    );
    return {
      resources,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  markResourceUsed(
    kind: WorkspaceResourceKind,
    resourceId: string,
  ): WorkspaceResourceRecencyDto {
    const record = this.append({ type: "resource_used", kind, resourceId });
    return this.resourceRecency.get(`${kind}:${resourceId}`) ?? {
      resourceKey: `${kind}:${resourceId}`,
      kind,
      resourceId,
      lastUsedAt: record.ts,
    };
  }

  updatePreferences(patch: UpdateWorkspacePreferencesRequest): WorkspacePreferencesDto {
    if (patch.globalInstructions !== undefined && patch.globalInstructions.length > 100_000) {
      throw new Error("Global instructions must be at most 100,000 characters. Your saved instructions were not changed.");
    }
    const notifications = patch.notifications ? normalizeNotifications(patch.notifications) : this.preferences.notifications;
    const preferences: WorkspacePreferencesDto = {
      ...this.preferences,
      ...patch,
      revision: this.preferences.revision + 1,
      notifications,
      speech: normalizeSpeechPreferences(patch.speech ?? this.preferences.speech),
      projectOrder: patch.projectOrder ?? this.preferences.projectOrder,
      homeOrder: patch.homeOrder ?? this.preferences.homeOrder,
      homeSort: patch.homeSort ?? this.preferences.homeSort,
      chatOrder: patch.chatOrder ?? this.preferences.chatOrder,
      chatSort: patch.chatSort ?? this.preferences.chatSort,
      agentOrder: patch.agentOrder ?? this.preferences.agentOrder,
      agentSort: patch.agentSort ?? this.preferences.agentSort,
      branchOrder:patch.branchOrder??this.preferences.branchOrder,
      branchSort:patch.branchSort??this.preferences.branchSort,
      starredResourceIds: patch.starredResourceIds ?? this.preferences.starredResourceIds,
      starredProjectIds: patch.starredProjectIds ?? this.preferences.starredProjectIds,
      providerAvailability: patch.providerAvailability ?? this.preferences.providerAvailability,
      engineDefaults: patch.engineDefaults ?? this.preferences.engineDefaults,
      claudeModelOptions: patch.claudeModelOptions === undefined
        ? this.preferences.claudeModelOptions
        : normalizeClaudeModelOptions(patch.claudeModelOptions),
      globalInstructions: patch.globalInstructions ?? this.preferences.globalInstructions,
      maxConcurrentAgentRuns: patch.maxConcurrentAgentRuns ?? this.preferences.maxConcurrentAgentRuns,
      contextRolloverEnabled: patch.contextRolloverEnabled ?? this.preferences.contextRolloverEnabled,
      contextRolloverTokens: clampContextRolloverTokens(
        patch.contextRolloverTokens ?? this.preferences.contextRolloverTokens,
      ),
      contextRolloverWindowFraction: clampContextRolloverWindowFraction(
        patch.contextRolloverWindowFraction ?? this.preferences.contextRolloverWindowFraction,
      ),
      onboardingCompletedAt: patch.onboardingCompletedAt === undefined ? this.preferences.onboardingCompletedAt : patch.onboardingCompletedAt,
      profile: patch.profile ? normalizeProfile(patch.profile) : this.preferences.profile,
      sidebarWidth: Math.max(220, Math.min(520, Math.round(patch.sidebarWidth ?? this.preferences.sidebarWidth))),
      updatedAt: new Date().toISOString(),
    };
    this.append({ type: "preferences_updated", preferences });
    if (patch.notificationScopes !== undefined) {
      for (const delivery of this.pushDeliveries.values()) {
        const notification = this.notifications.get(delivery.notificationId);
        if (delivery.status === "pending" && notification && !this.notificationAllowed(notification)) {
          this.updatePushDelivery({ notificationId: delivery.notificationId, deviceId: delivery.deviceId, status: "abandoned", lastError: "Suppressed by notification setting" });
        }
      }
    }
    return preferences;
  }

  private applyDraft(draft: ConversationDraftDto): void {
    const key = this.draftKey(draft.conversationId, draft.ownerId);
    const previous = this.drafts.get(key);
    if (!sameDraftContent(previous ?? { text: "", attachmentIds: [] }, draft)) {
      this.draftContentRevisions.set(key, draft.revision);
    }
    this.drafts.set(key, draft);
  }

  getDraft(conversationId: string, ownerId = "legacy"): ConversationDraftDto {
    return structuredClone(this.drafts.get(this.draftKey(conversationId, ownerId)) ?? { conversationId, ownerId, text: "", attachmentIds: [], revision: 0, updatedAt: new Date(0).toISOString(), clientId: "" });
  }

  draftRecoveryInventory(): Array<{
    draftId: string;
    ownerId: string;
    attachmentIds: string[];
    pendingAttachmentIds: string[];
    pendingUploads: Array<{ agentId: string; attachmentIds: string[] }>;
  }> {
    const inventory = new Map<string, {
      attachmentIds: Set<string>;
      pendingAttachmentIds: Set<string>;
      pendingUploads: Map<string, Set<string>>;
    }>();
    const add = (
      draftId: string,
      ownerId: string,
      value?: Pick<ConversationDraftDto,
        "attachmentIds" | "pastedTextAttachmentId" | "pendingSubmission" | "pendingSubmissions">,
    ) => {
      const key = this.draftKey(draftId, ownerId);
      const item = inventory.get(key) ?? {
        attachmentIds: new Set<string>(),
        pendingAttachmentIds: new Set<string>(),
        pendingUploads: new Map<string, Set<string>>(),
      };
      for (const id of value?.attachmentIds ?? []) item.attachmentIds.add(id);
      if (value?.pastedTextAttachmentId) {
        item.attachmentIds.add(value.pastedTextAttachmentId);
      }
      const current = this.getDraft(draftId, ownerId);
      const pendingEntries = [ ...(value?.pendingSubmission ? [value.pendingSubmission] : []),
        ...(value?.pendingSubmissions ?? []).filter(pending => !draftPendingSubmissionRetired(current, pending)) ];
      for (const pending of pendingEntries) {
        for (const id of [...(pending.draftAttachmentIds ?? []), ...(pending.editableDraftAttachmentIds ?? [])]) item.pendingAttachmentIds.add(id);
        for (const id of [pending.pastedTextAttachmentId, pending.editablePastedTextAttachmentId]) if (id) item.pendingAttachmentIds.add(id);
        for (const upload of pending.uploads ?? []) {
          for (const recipient of upload.recipients) {
            const ids = item.pendingUploads.get(recipient.agentId) ?? new Set<string>();
            for (const id of recipient.attachmentIds) ids.add(id);
            item.pendingUploads.set(recipient.agentId, ids);
          }
        }
      }
      inventory.set(key, item);
    };
    for (const draft of this.drafts.values()) {
      add(draft.conversationId, draft.ownerId, draft);
    }
    for (const conflicts of this.draftConflicts.values()) {
      for (const conflict of conflicts) {
        add(conflict.current.conversationId, conflict.current.ownerId, conflict.current);
        add(conflict.current.conversationId, conflict.current.ownerId, conflict.displaced);
      }
    }
    for (const resolution of this.draftConflictResolutions.values()) {
      add(resolution.conversationId, resolution.ownerId);
    }
    return [...inventory.entries()]
      .map(([key, item]) => {
        const separator = key.indexOf("\u0000");
        return {
          draftId: key.slice(0, separator),
          ownerId: key.slice(separator + 1),
          attachmentIds: [...item.attachmentIds].sort(),
          pendingAttachmentIds: [...item.pendingAttachmentIds].sort(),
          pendingUploads: [...item.pendingUploads.entries()]
            .map(([agentId, attachmentIds]) => ({
              agentId,
              attachmentIds: [...attachmentIds].sort(),
            }))
            .sort((left, right) => left.agentId.localeCompare(right.agentId)),
        };
      })
      .sort((left, right) => left.draftId.localeCompare(right.draftId) ||
        left.ownerId.localeCompare(right.ownerId));
  }

  /** Recovery metadata only. The delivery endpoints retain all dispatch authority. */
  private mergeDraftSubmissions(conversationId: string, ownerId: string, input: Pick<PutConversationDraftRequest,
    "pendingSubmissions" | "pendingSubmission" | "retirePendingSubmissionIds" | "expectedRevision">): Pick<ConversationDraftDto,
      "pendingSubmissions" | "retiredPendingSubmissionIds" | "pendingSubmissionRevisionFloor" | "pendingSubmissionOlderActiveIds"> {
    const current = this.getDraft(conversationId, ownerId);
    const fail = (message: string): never => { throw Object.assign(new Error(message), { code: "DRAFT_SUBMISSION_INVALID" }); };
    if (input.pendingSubmissions !== undefined && (!Array.isArray(input.pendingSubmissions) || input.pendingSubmissions.length > 32)) fail("at most 32 captured submissions are allowed");
    if (input.retirePendingSubmissionIds !== undefined && (!Array.isArray(input.retirePendingSubmissionIds) || input.retirePendingSubmissionIds.length > 32 ||
      input.retirePendingSubmissionIds.some(id => typeof id !== "string" || !id.trim() || id.length > 200) ||
      new Set(input.retirePendingSubmissionIds).size !== input.retirePendingSubmissionIds.length)) fail("invalid captured retirement IDs");
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) fail("invalid draft expected revision");
    const known = new Map<string, NonNullable<ConversationDraftDto["pendingSubmissions"]>[number]>();
    for (const value of [current, ...this.listDraftConflicts(conversationId, ownerId).conflicts.flatMap(item => [item.current, item.displaced])]) {
      for (const pending of value.pendingSubmissions ?? []) {
        if (!draftPendingSubmissionRetired(current, pending) && !known.has(pending.idempotencyKey)) known.set(pending.idempotencyKey, pending);
      }
    }
    const incoming = input.pendingSubmissions ?? [];
    if (input.pendingSubmission && (known.has(input.pendingSubmission.idempotencyKey) || incoming.some(pending => pending?.idempotencyKey === input.pendingSubmission!.idempotencyKey))) fail("duplicate captured submission in legacy slot");
    if (incoming.some(item => !item || typeof item !== "object")) fail("invalid captured submission");
    if (new Set(incoming.map(item => item.idempotencyKey)).size !== incoming.length) fail("duplicate captured submission IDs");
    const merged = new Map(known);
    for (const pending of incoming) {
      const error = draftPendingSubmissionError(pending, 8, input.expectedRevision, true);
      if (error) fail(error);
      if (draftPendingSubmissionRetired(current, pending)) continue;
      const previous = known.get(pending.idempotencyKey);
      if (previous) {
        // Allow only the existing preparation helpers' monotonic transitions.
        // Captured routing/text/runtime/assets cannot be recaptured from live state.
        const initializesFingerprint = previous.fingerprint === "0".repeat(64) &&
          !previous.intentFingerprint && !previous.uploads && !previous.agentTitle && !previous.agentCreationCommitted &&
          pending.fingerprint !== previous.fingerprint && pending.intentFingerprint === pending.fingerprint;
        const bindsTitle = !previous.agentTitle && Boolean(pending.agentTitle) &&
          pending.intentFingerprint === (previous.intentFingerprint ?? previous.fingerprint) &&
          pending.fingerprint === createHash("sha256").update(JSON.stringify({
            intentFingerprint: previous.intentFingerprint ?? previous.fingerprint,
            agentTitle: pending.agentTitle,
          })).digest("hex");
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined || (pending as unknown as Record<string, unknown>)[key] === undefined) continue;
          if (key === "editableDraftAttachmentIds" || key === "editablePastedTextAttachmentId") continue;
          if (key === "fingerprint" && (initializesFingerprint || bindsTitle)) continue;
          if (key === "uploads") {
            if (previous.uploads?.some(upload => pending.uploads?.some(candidate =>
              candidate.scope === upload.scope && stableJson(candidate) !== stableJson(upload)))) fail("captured upload identity changed");
            continue;
          }
          if (stableJson(value) !== stableJson((pending as unknown as Record<string, unknown>)[key])) fail("captured submission identity changed");
        }
        if (!previous.agentTitle && pending.agentTitle && !bindsTitle) fail("captured title fingerprint is invalid");
      }
      const retained = previous ? {
        ...previous,
        ...Object.fromEntries(Object.entries(pending).filter(([key, value]) => value !== undefined || key === "editableDraftAttachmentIds" || key === "editablePastedTextAttachmentId")),
        ...(previous.uploads || pending.uploads ? { uploads: [...new Map([
          ...(previous.uploads ?? []), ...(pending.uploads ?? []),
        ].map(upload => [upload.scope, upload])).values()] } : {}),
      } as NonNullable<ConversationDraftDto["pendingSubmissions"]>[number] : pending;
      if (retained.editableDraftAttachmentIds === undefined) delete retained.editableDraftAttachmentIds;
      if (retained.editablePastedTextAttachmentId === undefined) delete retained.editablePastedTextAttachmentId;
      const retainedError = draftPendingSubmissionError(retained, 8, input.expectedRevision, true);
      if (retainedError) fail(retainedError);
      known.set(pending.idempotencyKey, retained);
      merged.set(pending.idempotencyKey, retained);
    }
    const tombstones = [...(current.retiredPendingSubmissionIds ?? [])];
    const retireIds = input.retirePendingSubmissionIds ?? [];
    for (const id of retireIds) {
      if (tombstones.some(item => item.idempotencyKey === id)) continue;
      const pending = known.get(id);
      if (!pending) fail("cannot retire an unknown captured submission");
      tombstones.push({ idempotencyKey: id, captureRevision: pending!.captureRevision! });
      known.delete(id);
      merged.delete(id);
    }
    if ([...known.values()].reduce((sum, item) => sum + [item.text, item.editorText, item.pastedText].reduce((bytes, text) => bytes + (text ? utf8ByteLength(text) : 0), 0), 0) > LONG_TEXT_MAX_UTF8_BYTES) fail("captured text aggregate exceeds 8 MiB");
    if (known.size > 32) fail("at most 32 live captured submissions across drafts and conflicts are allowed");
    let floor = current.pendingSubmissionRevisionFloor ?? 0;
    while (tombstones.length > 128) floor = Math.max(floor, tombstones.shift()!.captureRevision + 1);
    const olderActiveIds = [...known.values()].filter(item => item.captureRevision! < floor).map(item => item.idempotencyKey);
    return {
      pendingSubmissions: [...merged.values()],
      retiredPendingSubmissionIds: tombstones,
      pendingSubmissionRevisionFloor: floor,
      pendingSubmissionOlderActiveIds: olderActiveIds,
    };
  }

  wouldDisplaceDraft(current: ConversationDraftDto, input: PutConversationDraftRequest): boolean {
    if (input.captureMetadataOnly) return false;
    const contentRevision = this.draftContentRevisions.get(this.draftKey(current.conversationId, current.ownerId)) ?? 0;
    // Capture bookkeeping can advance the revision without invalidating an edit.
    return (input.expectedRevision < contentRevision || input.expectedRevision > current.revision) &&
      !sameDraftContent(current, { ...input, attachmentIds: [...new Set(input.attachmentIds)] });
  }

  putDraft(conversationId: string, input: PutConversationDraftRequest): ConversationDraftDto {
    const ownerId = input.ownerId ?? "legacy";
    const current = this.getDraft(conversationId, ownerId);
    if(input.captureMetadataOnly){
      // Capture bookkeeping cannot borrow the editable writer's revision bypass,
      // overwrite newer text, or manufacture a displaced editable conflict.
      if(current.revision!==input.expectedRevision)throw Object.assign(new Error('Captured message metadata changed; recheck the current draft.'),{code:'DRAFT_METADATA_CONFLICT'});
      input={...input,text:current.text,attachmentIds:current.attachmentIds,pastedTextAttachmentId:current.pastedTextAttachmentId,mentionBindings:current.mentionBindings,decisionAnswers:current.decisionAnswers,pendingSubmission:current.pendingSubmission&&!input.retirePendingSubmissionIds?.includes(current.pendingSubmission.idempotencyKey)?current.pendingSubmission:undefined,clientId:current.clientId||input.clientId};
    }
    if (input.decisionAnswers !== undefined) {
      const decision = this.getDecision(ownerId);
      const error = !decision?.questions || decision.status !== "pending" || conversationId !== `agent:${decision.agentId}`
        ? "Structured answer drafts require their exact pending Decision owner"
        : decisionAnswersError(decision.questions, input.decisionAnswers, true);
      if (error) throw Object.assign(new Error(error), { code: "DRAFT_SUBMISSION_INVALID" });
      const ids = input.decisionAnswers.flatMap(answer => answer.attachmentIds ?? []);
      if (stableJson([...ids].sort()) !== stableJson([...input.attachmentIds].sort())) throw Object.assign(new Error("Question files must match the staged draft files"), { code: "DRAFT_SUBMISSION_INVALID" });
    }
    const pendingSubmission = input.pendingSubmission &&
      !(current.retiredPendingSubmissionIds?.some(item => item.idempotencyKey === input.pendingSubmission!.idempotencyKey) ||
        (input.pendingSubmission.captureRevision !== undefined && draftPendingSubmissionRetired(current, input.pendingSubmission)))
      ? input.pendingSubmission : undefined;
    const captured = this.mergeDraftSubmissions(conversationId, ownerId, input);
    const attachmentIds = [...new Set(input.attachmentIds)];
    const mentionBindings = input.mentionBindings ?? [];
    const sameContent = sameDraftContent(current, { ...input, attachmentIds, mentionBindings });
    if (this.wouldDisplaceDraft(current, input)) {
      const displaced: ConversationDraftConflictDto["displaced"] = {
        conversationId,
        text: input.text,
        ...(input.decisionAnswers ? { decisionAnswers: structuredClone(input.decisionAnswers) } : {}),
        attachmentIds,
        ...(input.pastedTextAttachmentId ? { pastedTextAttachmentId: input.pastedTextAttachmentId } : {}),
        mentionBindings,
        ...(pendingSubmission ? { pendingSubmission } : {}),
        pendingSubmissions: captured.pendingSubmissions,
        clientId: input.clientId,
        capturedAt: new Date().toISOString(),
      };
      const id = `draft-conflict-${createHash("sha256").update(JSON.stringify({
        conversationId,
        ownerId,
        currentRevision: current.revision,
        expectedRevision: input.expectedRevision,
        text: displaced.text,
        decisionAnswers: displaced.decisionAnswers ?? null,
        attachmentIds: displaced.attachmentIds,
        pastedTextAttachmentId: displaced.pastedTextAttachmentId ?? null,
        mentionBindings: displaced.mentionBindings ?? [],
        pendingSubmission: displaced.pendingSubmission ?? null,
        pendingSubmissions: displaced.pendingSubmissions ?? [],
        clientId: displaced.clientId,
      })).digest("hex")}`;
      const existing = (this.draftConflicts.get(this.draftKey(conversationId, ownerId)) ?? [])
        .find(candidate => candidate.id === id);
      const conflict: ConversationDraftConflictDto = existing ?? { id, current, displaced };
      const supersededConflicts = existing
        ? this.supersededDraftConflicts.get(existing.id) ?? []
        : (this.draftConflicts.get(this.draftKey(conversationId, ownerId)) ?? [])
          .filter(candidate => candidate.displaced.clientId === input.clientId);
      if (!existing) {
        this.append(
          { type: "draft_conflict", conversationId, revision: current.revision },
          {
            kind: "draft_conflict",
            conflict: structuredClone(conflict),
            ...(supersededConflicts.length ? { superseded: supersededConflicts } : {}),
          },
        );
      }
      throw Object.assign(new Error("draft revision conflict"), {
        code: "DRAFT_CONFLICT",
        conflict,
        current,
        displaced: conflict.displaced,
        supersededConflicts,
      });
    }
    // A stale identical editor can acknowledge the body and merge durable
    // captures, but cannot roll back the current legacy pending submission.
    const savedPending = sameContent && current.revision !== input.expectedRevision
      ? current.pendingSubmission : pendingSubmission;
    if (sameContent &&
        JSON.stringify(current.pendingSubmission ?? null) === JSON.stringify(savedPending ?? null) &&
        stableJson(current.pendingSubmissions ?? []) === stableJson(captured.pendingSubmissions ?? []) &&
        stableJson(current.retiredPendingSubmissionIds ?? []) === stableJson(captured.retiredPendingSubmissionIds ?? [])) return current;
    const draft: ConversationDraftDto = { ...captured, conversationId, ownerId, text: input.text, ...(input.decisionAnswers ? { decisionAnswers: structuredClone(input.decisionAnswers) } : {}), attachmentIds, ...(input.pastedTextAttachmentId ? { pastedTextAttachmentId: input.pastedTextAttachmentId } : {}), mentionBindings, ...(savedPending ? { pendingSubmission: savedPending } : {}), revision: current.revision + 1, updatedAt: new Date().toISOString(), clientId: sameContent && current.clientId ? current.clientId : input.clientId };
    this.append({ type: "draft_changed", conversationId, revision: draft.revision, cleared: !draft.text && !draft.decisionAnswers?.length && draft.attachmentIds.length === 0 && !draft.pastedTextAttachmentId }, { kind: "draft", draft: structuredClone(draft) });
    return structuredClone(draft);
  }

  listDraftConflicts(conversationId: string, ownerId = "legacy"): ConversationDraftConflictListDto {
    return { conversationId, conflicts: structuredClone(this.draftConflicts.get(this.draftKey(conversationId, ownerId)) ?? []) };
  }

  draftConflictResolution(conflictId: string): DraftConflictResolution | undefined {
    const resolution = this.draftConflictResolutions.get(conflictId);
    return resolution ? structuredClone(resolution) : undefined;
  }

  restoreDraftConflict(input: {
    conversationId: string;
    ownerId: string;
    conflictId: string;
    expectedRevision: number;
    clientId: string;
    attachmentIds?: string[];
    pastedTextAttachmentId?: string | null;
    attachmentReplacements?: Array<{ fromId: string; toId: string }>;
    unavailableAttachmentIds?: string[];
  }): {
    draft: ConversationDraftDto;
    replayed: boolean;
    attachmentReplacements: Array<{ fromId: string; toId: string }>;
    unavailableAttachmentIds: string[];
  } {
    const prior = this.draftConflictResolutions.get(input.conflictId);
    if (prior) {
      if (prior.conversationId !== input.conversationId || prior.ownerId !== input.ownerId ||
          prior.action !== "restored" || !prior.draft) {
        throw Object.assign(new Error("draft conflict resolution conflicts"), {
          code: "DRAFT_CONFLICT_RESOLUTION_CONFLICT",
        });
      }
      return {
        draft: structuredClone(prior.draft),
        replayed: true,
        attachmentReplacements: [...(prior.attachmentReplacements ?? [])],
        unavailableAttachmentIds: [...(prior.unavailableAttachmentIds ?? [])],
      };
    }
    const key = this.draftKey(input.conversationId, input.ownerId);
    const conflict = (this.draftConflicts.get(key) ?? [])
      .find(candidate => candidate.id === input.conflictId);
    if (!conflict) {
      throw Object.assign(new Error("draft conflict not found"), {
        code: "DRAFT_CONFLICT_NOT_FOUND",
      });
    }
    const current = this.getDraft(input.conversationId, input.ownerId);
    if (current.revision !== input.expectedRevision) {
      throw Object.assign(new Error("draft changed before conflict restoration"), {
        code: "DRAFT_REVISION_CHANGED",
        current,
      });
    }
    const pastedTextAttachmentId = input.pastedTextAttachmentId === null
      ? undefined
      : input.pastedTextAttachmentId ?? conflict.displaced.pastedTextAttachmentId;
    const replacementById = new Map(
      (input.attachmentReplacements ?? []).map(item => [item.fromId, item.toId]),
    );
    const unavailableIds = new Set(input.unavailableAttachmentIds ?? []);
    const pendingSubmission = conflict.displaced.pendingSubmission;
    const restoredPendingSubmission = pendingSubmission ? {
      ...pendingSubmission,
      ...(pendingSubmission.editableDraftAttachmentIds ? {
        editableDraftAttachmentIds: pendingSubmission.editableDraftAttachmentIds
          .filter(id => !unavailableIds.has(id))
          .map(id => replacementById.get(id) ?? id),
      } : {}),
      ...(pendingSubmission.editablePastedTextAttachmentId
        ? unavailableIds.has(pendingSubmission.editablePastedTextAttachmentId)
          ? { editablePastedTextAttachmentId: undefined }
          : {
              editablePastedTextAttachmentId:
                replacementById.get(pendingSubmission.editablePastedTextAttachmentId) ??
                pendingSubmission.editablePastedTextAttachmentId,
            }
        : {}),
    } : undefined;
    const captured = this.mergeDraftSubmissions(input.conversationId, input.ownerId, {
      pendingSubmissions: conflict.displaced.pendingSubmissions?.map(pending => {
        const retained = current.pendingSubmissions?.find(item => item.idempotencyKey === pending.idempotencyKey) ?? pending;
        return {
          ...retained,
          ...(retained.editableDraftAttachmentIds ? { editableDraftAttachmentIds: retained.editableDraftAttachmentIds
            .filter(id => !unavailableIds.has(id)).map(id => replacementById.get(id) ?? id) } : {}),
          ...(retained.editablePastedTextAttachmentId ? { editablePastedTextAttachmentId: unavailableIds.has(retained.editablePastedTextAttachmentId)
            ? undefined : replacementById.get(retained.editablePastedTextAttachmentId) ?? retained.editablePastedTextAttachmentId } : {}),
        };
      }),
      expectedRevision: current.revision,
    });
    const draft: ConversationDraftDto = {
      ...captured,
      conversationId: input.conversationId,
      ownerId: input.ownerId,
      text: conflict.displaced.text,
      ...(conflict.displaced.decisionAnswers ? { decisionAnswers: conflict.displaced.decisionAnswers.map(answer => ({ ...answer,
        ...(answer.attachmentIds ? { attachmentIds: answer.attachmentIds.filter(id => !unavailableIds.has(id)).map(id => replacementById.get(id) ?? id) } : {}) })) } : {}),
      attachmentIds: [...(input.attachmentIds ?? conflict.displaced.attachmentIds)],
      ...(pastedTextAttachmentId ? { pastedTextAttachmentId } : {}),
      mentionBindings: [...(conflict.displaced.mentionBindings ?? [])],
      ...(restoredPendingSubmission
        ? { pendingSubmission: restoredPendingSubmission }
        : {}),
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      clientId: input.clientId,
    };
    const resolution: DraftConflictResolution = {
      conflictId: input.conflictId,
      conversationId: input.conversationId,
      ownerId: input.ownerId,
      action: "restored",
      draft,
      displaced: conflict.displaced,
      attachmentReplacements: [...(input.attachmentReplacements ?? [])],
      unavailableAttachmentIds: [...(input.unavailableAttachmentIds ?? [])],
    };
    this.append(
      {
        type: "draft_changed",
        conversationId: input.conversationId,
        revision: draft.revision,
        cleared: !draft.text && !draft.decisionAnswers?.length && draft.attachmentIds.length === 0 &&
          !draft.pastedTextAttachmentId,
      },
      { kind: "draft_conflict_resolved", resolution: structuredClone(resolution) },
    );
    return {
      draft,
      replayed: false,
      attachmentReplacements: [...(input.attachmentReplacements ?? [])],
      unavailableAttachmentIds: [...(input.unavailableAttachmentIds ?? [])],
    };
  }

  discardDraftConflict(input: {
    conversationId: string;
    ownerId: string;
    conflictId: string;
  }): { replayed: boolean } {
    const prior = this.draftConflictResolutions.get(input.conflictId);
    if (prior) {
      if (prior.conversationId !== input.conversationId || prior.ownerId !== input.ownerId ||
          prior.action !== "discarded") {
        throw Object.assign(new Error("draft conflict resolution conflicts"), {
          code: "DRAFT_CONFLICT_RESOLUTION_CONFLICT",
        });
      }
      return { replayed: true };
    }
    const key = this.draftKey(input.conversationId, input.ownerId);
    const conflict = (this.draftConflicts.get(key) ?? [])
      .find(candidate => candidate.id === input.conflictId);
    if (!conflict) {
      throw Object.assign(new Error("draft conflict not found"), {
        code: "DRAFT_CONFLICT_NOT_FOUND",
      });
    }
    const resolution: DraftConflictResolution = {
      conflictId: input.conflictId,
      conversationId: input.conversationId,
      ownerId: input.ownerId,
      action: "discarded",
      displaced: conflict.displaced,
    };
    this.append(
      {
        type: "draft_conflict",
        conversationId: input.conversationId,
        revision: this.getDraft(input.conversationId, input.ownerId).revision,
      },
      { kind: "draft_conflict_resolved", resolution: structuredClone(resolution) },
    );
    return { replayed: false };
  }

  deleteDraft(draftId: string): void {
    const prefix = `${draftId}\u0000`;
    const current = [...this.drafts.entries()].find(([key]) => key.startsWith(prefix))?.[1];
    const retainedProjection = current ||
      [...this.draftConflicts.keys()].some(key => key.startsWith(prefix)) ||
      [...this.draftConflictResolutions.values()].some(
        resolution => resolution.conversationId === draftId,
      );
    if (!retainedProjection) return;
    this.append({
      type: "draft_changed",
      conversationId: draftId,
      revision: (current?.revision ?? 0) + 1,
      cleared: true,
    }, { kind: "draft_deleted", draftId });
  }

  createNotification(input: Omit<WorkspaceNotificationDto, "id" | "createdAt">, queueWebPush = false, renewAfterRecovery = false): WorkspaceNotificationDto {
    let renewedFromNotificationId: string | undefined;
    // Operational notifications may point at the same Communication while
    // representing different retry attempts. Their explicit dedupe key is the
    // identity; communicationEventId remains navigation metadata. Ordinary
    // communication notifications have no dedupe key and retain event identity.
    if (!input.dedupeKey && input.communicationEventId) {
      const existing = [...this.notifications.values()].find((item) => item.communicationEventId === input.communicationEventId);
      if (existing) return existing;
    }
    if (input.dedupeKey) {
      const workKey = notificationWorkKey(input);
      const existing = (workKey ? this.notificationsByWork.get(workKey) : undefined) ?? this.notificationsByDedupeKey.get(input.dedupeKey);
      if (existing && renewAfterRecovery && (existing.status === "resolved" || existing.recoveredAt)) renewedFromNotificationId = existing.id;
      if (existing && !(renewAfterRecovery && (existing.status === "resolved" || existing.recoveredAt))) {
        if ((existing.status ?? "open") !== "open") {
          if (existing.status === "dismissed" && input.workContext?.activationIds) {
            const workContext = { ...input.workContext, ...existing.workContext,
              activationIds: [...new Set([...(existing.workContext?.activationIds ?? []), ...input.workContext.activationIds])] };
            const updated = { ...existing, workContext };
            if (JSON.stringify(updated) !== JSON.stringify(existing)) this.append(
              { type: "notification_changed", notificationId: existing.id, action: "updated" }, { kind: "notification", notification: updated });
            return this.notifications.get(existing.id)!;
          }
          return existing;
        }
        const updated: WorkspaceNotificationDto = {
          ...existing,
          ...input,
          id: existing.id,
          createdAt: existing.createdAt,
          dedupeKey: existing.dedupeKey ?? input.dedupeKey,
          ...(existing.readAt ? { readAt: existing.readAt } : {}),
        };
        // Affected Agents are membership, not a ranking. Preserve the saved
        // order when trace regrouping supplies the same members again.
        if (existing.agentIds && updated.agentIds) {
          const previous = new Set(existing.agentIds), next = new Set(updated.agentIds);
          if (previous.size === next.size && [...next].every(id => previous.has(id))) {
            updated.agentIds = existing.agentIds;
          }
        }
        const restoresAction = updated.kind === "operational" && existing.kind === "information";
        if (restoresAction) delete updated.actionPushWithdrawn;
        const pushTargets = restoresAction && queueWebPush && this.notificationAllowed(updated)
          ? [...this.pushSubscriptions.values()].map(({ deviceId, updatedAt }) => ({ deviceId, subscriptionUpdatedAt: updatedAt }))
          : undefined;
        if (JSON.stringify(updated) === JSON.stringify(existing)) return existing;
        this.append(
          {
            type: "notification_changed",
            notificationId: existing.id,
            conversationId: updated.conversationId,
            action: "updated",
          },
          { kind: "notification", notification: updated, ...(pushTargets?.length ? { pushTargets } : {}) },
        );
        return updated;
      }
    }
    const notification = {
      category: input.kind === "operational" ? "system" as const : "communication" as const,
      severity: "info" as const,
      status: "open" as const,
      ...input,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    const pushTargets = queueWebPush && this.notificationAllowed(notification, renewedFromNotificationId)
      ? [...this.pushSubscriptions.values()].map(({ deviceId, updatedAt }) => ({ deviceId, subscriptionUpdatedAt: updatedAt }))
      : undefined;
    this.append(
      { type: "notification_changed", notificationId: notification.id, conversationId: notification.conversationId, action: "created" },
      { kind: "notification", notification, ...(renewedFromNotificationId ? { renewedFromNotificationId } : {}), ...(pushTargets?.length ? { pushTargets } : {}) },
    );
    return this.notifications.get(notification.id)!;
  }

  /** Iterate operator notifications without materializing the complete
   * historical collection. Collaboration remains agent-only, and dismissed
   * rows remain outside every operator notification surface. */
  forEachNotification(visitor: (item: WorkspaceNotificationDto) => void, includeDismissed = false): void {
    for (const item of this.notifications.values()) {
      if (item.kind === "collaboration" || (!includeDismissed && (item.status ?? "open") === "dismissed")) continue;
      visitor(item);
    }
  }

  findNotification(
    predicate: (item: WorkspaceNotificationDto) => boolean,
    includeDismissed = false,
  ): WorkspaceNotificationDto | undefined {
    for (const item of this.notifications.values()) {
      if (item.kind === "collaboration" || (!includeDismissed && (item.status ?? "open") === "dismissed")) continue;
      if (predicate(item)) return item;
    }
    return undefined;
  }

  retargetHeldContextNotification(id: string, requestId: string): void {
    const current = this.notifications.get(id);
    if (!current || current.kind !== "operational" || (current.status ?? "open") !== "open" ||
        current.heldContextRequestId === requestId) return;
    this.append({ type: "notification_changed", notificationId: id, conversationId: current.conversationId, action: "updated" },
      { kind: "notification", notification: { ...current, heldContextRequestId: requestId } });
  }

  /** Preserve an open operational outcome as an inbox update. */
  classifyNotificationAsUpdate(id: string): void {
    const current = this.notifications.get(id);
    if (!current || current.kind !== "operational" || (current.status ?? "open") !== "open") return;
    const notification = { ...current, kind: "information" as const, severity: "info" as const, actionPushWithdrawn: true as const };
    delete notification.heldContextRequestId;
    if (notification.resolution?.retryAvailable) {
      notification.resolution = { ...notification.resolution, retryAvailable: false };
    }
    this.append({ type: "notification_changed", notificationId: id, conversationId: current.conversationId, action: "updated" }, { kind: "notification", notification });
    this.abandonNotificationPush(id, withdrawnActionPush);
  }

  private abandonNotificationPush(id: string, reason: string): void {
    for (const delivery of this.pushDeliveries.values()) if (delivery.notificationId === id && delivery.status === "pending") {
      this.updatePushDelivery({ notificationId: id, deviceId: delivery.deviceId, status: "abandoned", lastError: reason });
    }
  }

  /** Keep coordination evidence without presenting an internal repair as a human action. */
  classifyNotificationAsInternal(id: string): void {
    const current = this.notifications.get(id);
    if (!current || !["operational", "information"].includes(current.kind) || !["coordination", "communication"].includes(current.category ?? "") || (current.status ?? "open") !== "open") return;
    const notification = { ...current, kind: "information" as const, severity: "info" as const, readAt: current.createdAt };
    if (JSON.stringify(notification) !== JSON.stringify(current)) this.append({ type: "notification_changed", notificationId: id, conversationId: current.conversationId, action: "updated" }, { kind: "notification", notification });
    this.abandonNotificationPush(id, "Coordination repair is owned by an Agent");
  }

  coordinationNotificationProjectIds(): IterableIterator<string | undefined> {
    return this.openCoordinationAttentionByProject.keys();
  }

  *coordinationNotifications(projectId: string | undefined): IterableIterator<WorkspaceNotificationDto> {
    const project = this.openCoordinationAttentionByProject.get(projectId);
    if (!project) return;
    // An active iterator can see new inserts. Leave them for the next pass.
    let remaining = project.size;
    for (const item of project.values()) {
      if (remaining-- === 0) break;
      yield item;
    }
  }

  unkeyedOperationalNotifications(): IterableIterator<WorkspaceNotificationDto> {
    return this.openUnkeyedOperationalNotifications.values();
  }

  getNotificationByDedupeKey(key: string) { return this.notificationsByDedupeKey.get(key); }

  notificationForWork(item: Pick<WorkspaceNotificationDto, "category" | "projectId" | "workContext">) {
    const key = notificationWorkKey(item);
    return key ? this.notificationsByWork.get(key) : undefined;
  }

  /** Adopt retained notification aliases into their canonical work identity. */
  reconcileNotificationWork(id: string, workContext: NonNullable<WorkspaceNotificationDto["workContext"]>): void {
    const current = this.notifications.get(id);
    if (!current || JSON.stringify(current.workContext) === JSON.stringify(workContext)) return;
    this.append({ type: "notification_changed", notificationId: id, action: "updated" }, { kind: "notification", notification: { ...current, workContext } });
  }

  openOperationalNotification(dedupeKey: string): WorkspaceNotificationDto | undefined {
    return this.openOperationalNotificationsByDedupeKey.get(dedupeKey);
  }

  forEachOpenOperationalNotification(
    dedupeKeyPrefix: string,
    visitor: (item: WorkspaceNotificationDto) => void,
  ): void {
    for (const [dedupeKey, item] of this.openOperationalNotificationsByDedupeKey) {
      if (dedupeKey.startsWith(dedupeKeyPrefix)) visitor(item);
    }
  }

  /** Return a keyset-paginated live feed. The scan also produces exact badge
   * counts, while retaining at most one bounded page in memory. */
  listNotificationPage(input: {
    limit: number;
    before?: WorkspaceNotificationPageCursor;
    include?:(notification:WorkspaceNotificationDto)=>boolean;
    kind?: NotificationLiveKind;
  }): WorkspaceNotificationPage {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit)));
    let start = 0;
    if (input.before) {
      let low = 0;
      let high = this.activeNotifications.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (compareNotificationsNewestFirst(this.activeNotifications[middle]!, input.before) <= 0) low = middle + 1;
        else high = middle;
      }
      start = low;
    }
    if(input.include||input.kind){
      const items:WorkspaceNotificationDto[]=[];
      let openActionCount=0,unacknowledgedActionCount=0,unreadUpdateCount=0,hasMore=false;
      for(let index=0;index<this.activeNotifications.length;index++){
        const item=this.activeNotifications[index]!;if(input.include&&!input.include(item))continue;
        if(notificationLiveKind(item)==='attention'){openActionCount++;if(!item.acknowledgedAt)unacknowledgedActionCount++;}else unreadUpdateCount++;
        if(index<start||(input.kind&&notificationLiveKind(item)!==input.kind))continue;
        if(items.length<limit)items.push(item);else hasMore=true;
      }
      const last=items.at(-1);
      return {items,openActionCount,unacknowledgedActionCount,unreadUpdateCount,...(hasMore&&last?{nextCursor:{createdAt:last.createdAt,id:last.id}}:{})};
    }
    const items = this.activeNotifications.slice(start, start + limit);
    const last = items.at(-1);
    return {
      items,
      openActionCount: this.notificationOpenActionCount,
      unacknowledgedActionCount: this.notificationUnacknowledgedActionCount,
      unreadUpdateCount: this.notificationUnreadUpdateCount,
      ...(last && start + items.length < this.activeNotifications.length
        ? { nextCursor: { createdAt: last.createdAt, id: last.id } }
        : {}),
    };
  }

  activeNotificationIds(notificationIds: readonly string[]): string[] {
    return notificationIds.filter((id) => {
      const notification = this.notifications.get(id);
      return notification ? !notification.actionPushWithdrawn && this.notificationAllowed(notification) && Boolean(notificationLiveKind(notification)) : false;
    });
  }

  /** Unread Communication metadata is independent of opt-in notification alerts. */
  recordQuietActivity(item: WorkspaceNotificationDto): void {
    if (this.quietActivity.has(item.id)) return;
    this.append({ type: "notification_changed", action: "created" }, { kind: "quiet_activity", item });
  }

  notificationSearchState(input: {
    communicationEventIds: readonly string[];
    conversationIds: readonly string[];
  }): {
    unreadCommunicationEventIds: string[];
    unreadConversationCounts: Record<string, number>;
  } {
    const unreadCommunicationEventIds = [...new Set(input.communicationEventIds)]
      .filter((id) => this.quietActivity.has(id) || (this.unreadNotificationIdsByCommunication.get(id)?.size ?? 0) > 0);
    const unreadConversationCounts: Record<string, number> = {};
    for (const id of new Set(input.conversationIds)) {
      const identities = new Set(this.quietActivityByConversation.get(id));
      for (const notificationId of this.unreadNotificationIdsByConversation.get(id) ?? []) {
        const item = this.notifications.get(notificationId)!;
        identities.add(item.communicationEventId ?? item.id);
      }
      const count = identities.size;
      if (count > 0) unreadConversationCounts[id] = count;
    }
    return { unreadCommunicationEventIds, unreadConversationCounts };
  }

  /** Produce exact, identity-deduped unread projections without exposing the
   * underlying notification collection. The caller bounds which resource
   * scopes are returned; workspace and Inbox remain scalar summaries. */
  notificationProjection(input: {
    projectIds: readonly string[];
    conversationIds: readonly string[];
    chatFolders?: ReadonlyArray<{ id: string; conversationIds: readonly string[] }>;
    include?:(notification:WorkspaceNotificationDto)=>boolean;
  }): WorkspaceNotificationProjectionDto {
    const requestedProjectIds = new Set(input.projectIds);
    const requestedConversationIds = new Set(input.conversationIds);
    const workspace = emptyNotificationProjectionAccumulator();
    const inbox = emptyNotificationProjectionAccumulator();
    const projects = new Map<string, {
      total: NotificationProjectionAccumulator;
      chat: NotificationProjectionAccumulator;
      projectLevel: NotificationProjectionAccumulator;
      affectedConversationIds: Set<string>;
    }>();
    const conversations = new Map<string, NotificationProjectionAccumulator>();
    const chatFolders = new Map<string, NotificationProjectionAccumulator>();
    const folderIdsByConversation = new Map<string, Set<string>>();
    for (const folder of input.chatFolders ?? []) {
      chatFolders.set(folder.id, emptyNotificationProjectionAccumulator());
      for (const conversationId of folder.conversationIds) {
        requestedConversationIds.add(conversationId);
        const ids = folderIdsByConversation.get(conversationId) ?? new Set<string>();
        ids.add(folder.id);
        folderIdsByConversation.set(conversationId, ids);
      }
    }

    for (const projectId of requestedProjectIds) {
      projects.set(projectId, {
        total: emptyNotificationProjectionAccumulator(),
        chat: emptyNotificationProjectionAccumulator(),
        projectLevel: emptyNotificationProjectionAccumulator(),
        affectedConversationIds: new Set<string>(),
      });
    }
    for (const conversationId of requestedConversationIds) {
      conversations.set(conversationId, emptyNotificationProjectionAccumulator());
    }

    const alertedCommunicationIds = new Set<string>();
    for (const item of this.notifications.values()) {
      if (!this.notificationAllowed(item)||(input.include&&!input.include(item))) continue;
      const kind = unreadProjectionKind(item);
      if (!kind) continue;
      if (item.communicationEventId) alertedCommunicationIds.add(item.communicationEventId);
      const navigationConversationIds = new Set([
        ...(item.conversationId ? [item.conversationId] : []),
        ...(item.conversationIds ?? []),
      ]);
      // Communication notifications are Chat-scoped. An action is Chat-scoped
      // only when it names one canonical conversation; conversationIds on
      // operational notifications are navigation destinations, not ownership.
      const conversationIds = MESSAGE_NOTIFICATION_KINDS.has(item.kind)
        ? navigationConversationIds
        : new Set(item.conversationId ? [item.conversationId] : []);
      addNotificationProjection(workspace, item, kind);
      if (MESSAGE_NOTIFICATION_KINDS.has(item.kind) && conversationIds.size > 0) {
        addNotificationProjection(inbox, item, kind);
      }

      if (item.projectId) {
        const project = projects.get(item.projectId);
        if (project) {
          addNotificationProjection(project.total, item, kind);
          const scope = conversationIds.size > 0 ? project.chat : project.projectLevel;
          addNotificationProjection(scope, item, kind);
          if (conversationIds.size > 0) {
            for (const conversationId of conversationIds) {
              project.affectedConversationIds.add(conversationId);
            }
          }
        }
      }

      for (const conversationId of conversationIds) {
        const conversation = conversations.get(conversationId);
        if (conversation) addNotificationProjection(conversation, item, kind);
        for (const folderId of folderIdsByConversation.get(conversationId) ?? []) {
          addNotificationProjection(chatFolders.get(folderId)!, item, kind);
        }
      }
    }

    const quietCounts = new Map<string, number>();
    const quietFolderCounts = new Map<string, number>();
    for (const conversationId of requestedConversationIds) {
      let count = 0;
      for (const id of this.quietActivityByConversation?.get(conversationId) ?? []) {
        const item = this.quietActivity.get(id)!;
        if (!alertedCommunicationIds.has(id) && (!input.include || input.include(item))) count++;
      }
      if (!count) continue;
      quietCounts.set(conversationId, count);
      for (const folderId of folderIdsByConversation.get(conversationId) ?? []) quietFolderCounts.set(folderId, (quietFolderCounts.get(folderId) ?? 0) + count);
    }
    return {
      workspace: notificationProjectionCounts(workspace),
      inbox: notificationProjectionCounts(inbox),
      projects: Object.fromEntries([...projects].map(([projectId, project]) => {
        const projected: WorkspaceProjectNotificationProjectionDto = {
          ...notificationProjectionCounts(project.total),
          chat: {
            ...notificationProjectionCounts(project.chat),
            affectedConversationCount: project.affectedConversationIds.size,
          },
          projectLevel: notificationProjectionCounts(project.projectLevel),
        };
        return [projectId, projected];
      })),
      conversations: Object.fromEntries([...conversations].map(([conversationId, projection]) => [
        conversationId,
        { ...notificationProjectionCounts(projection), ...(quietCounts.has(conversationId) ? { quietUnreadCount: quietCounts.get(conversationId) } : {}) },
      ])),
      chatFolders: Object.fromEntries([...chatFolders].map(([folderId, projection]) => [
        folderId, { ...notificationProjectionCounts(projection), ...(quietFolderCounts.has(folderId) ? { quietUnreadCount: quietFolderCounts.get(folderId) } : {}) },
      ])),
    };
  }

  /** Resolve unread informational notifications by canonical Communication
   * identity, including notifications older than the bounded live-feed page. */
  readNotificationsForCommunicationEvents(communicationEventIds: readonly string[],include?:(notification:WorkspaceNotificationDto)=>boolean): number {
    const quietIds = [...new Set(communicationEventIds)].filter(id => {
      const item = this.quietActivity.get(id);
      return item && (!include || include(item));
    });
    if (quietIds.length) this.append({ type: "notification_changed", action: "read" }, { kind: "quiet_activity_read", communicationEventIds: quietIds });
    const notificationIds = new Set<string>();
    for (const communicationEventId of new Set(communicationEventIds)) {
      for (const notificationId of this.unreadNotificationIdsByCommunication.get(communicationEventId) ?? []) {
        const notification=this.notifications.get(notificationId);
        if(notification&&(!include||include(notification)))notificationIds.add(notificationId);
      }
    }
    if (!notificationIds.size) return quietIds.length;
    const readAt = new Date().toISOString();
    this.append(
      { type: "notification_changed", action: "read" },
      { kind: "notifications_read_ids", notificationIds: [...notificationIds], readAt },
    );
    return new Set([
      ...quietIds,
      ...[...notificationIds].map(id => this.notifications.get(id)!.communicationEventId ?? id),
    ]).size;
  }

  readNotification(notificationId: string): boolean {
    const current = this.notifications.get(notificationId);
    if (!current) return false;
    if (isOpenAttentionNotification(current)) return false;
    if (current.readAt) return true;
    const readAt = new Date().toISOString();
    this.append(
      { type: "notification_changed", notificationId, conversationId: current.conversationId, action: "read" },
      { kind: "notifications_read_ids", notificationIds: [notificationId], readAt },
    );
    return true;
  }

  acknowledgeNotifications(notificationIds: readonly string[]): number {
    const ids = [...new Set(notificationIds)].filter((notificationId) => {
      const current = this.notifications.get(notificationId);
      return Boolean(current && isOpenAttentionNotification(current) && !current.acknowledgedAt);
    });
    if (!ids.length) return 0;
    const acknowledgedAt = new Date().toISOString();
    this.append(
      { type: "notification_changed", action: "acknowledged" },
      { kind: "notifications_acknowledged_ids", notificationIds: ids, acknowledgedAt },
    );
    return ids.length;
  }

  putPushSubscription(input: Omit<WebPushSubscriptionDto, "updatedAt">): WebPushSubscriptionDto {
    const existing = this.pushSubscriptions.get(input.deviceId);
    if (existing && existing.endpoint === input.endpoint && existing.expirationTime === input.expirationTime &&
      existing.keys.p256dh === input.keys.p256dh && existing.keys.auth === input.keys.auth) return existing;
    const subscription = { ...input, updatedAt: new Date().toISOString() };
    // A browser subscription endpoint identifies one physical subscription. If
    // local storage was cleared, replace its stale device ID instead of sending
    // every notification twice to the same endpoint.
    const replacedDeviceIds = [...this.pushSubscriptions.values()]
      .filter((candidate) => candidate.deviceId !== input.deviceId && candidate.endpoint === input.endpoint)
      .map((candidate) => candidate.deviceId);
    this.append(
      { type: "push_subscription_changed", deviceId: input.deviceId, action: "upserted" },
      { kind: "push_subscription", deviceId: input.deviceId, subscription, ...(replacedDeviceIds.length ? { replacedDeviceIds } : {}) },
    );
    return subscription;
  }

  deletePushSubscription(deviceId: string): void {
    if (!this.pushSubscriptions.has(deviceId)) return;
    this.append({ type: "push_subscription_changed", deviceId, action: "deleted" }, { kind: "push_subscription", deviceId });
  }

  listPushSubscriptions(): WebPushSubscriptionDto[] { return [...this.pushSubscriptions.values()]; }

  hasPushSubscription(deviceId: string): boolean { return this.pushSubscriptions.has(deviceId); }

  getNotification(notificationId: string): WorkspaceNotificationDto | undefined {
    return this.notifications.get(notificationId);
  }

  setNotificationStatus(notificationId: string, status: "resolved" | "dismissed", confirmedRecovery = false): WorkspaceNotificationDto | undefined {
    const current = this.notifications.get(notificationId);
    if (!current || current.status === "resolved" ||
        current.status === "dismissed" && (!confirmedRecovery || status !== "resolved" || current.recoveredAt)) return current;
    if (current.decision && this.decisions.get(current.decision.id)?.status === "pending") return current;
    const at = new Date().toISOString();
    this.append(
      { type: "notification_changed", notificationId, conversationId: current.conversationId, action: "resolved" },
      { kind: "notification_status", notificationId, status, at, ...(confirmedRecovery ? { preserveDismissal: true as const } : {}) },
    );
    return this.notifications.get(notificationId);
  }

  dismissNotifications(kind: "attention" | "updates",include?:(notification:WorkspaceNotificationDto)=>boolean): number {
    const ids = this.activeNotifications
      .filter((item) => (!include||include(item))&&notificationLiveKind(item) === (kind === "attention" ? "attention" : "update"))
      .filter((item) => !item.decision || this.decisions.get(item.decision.id)?.status !== "pending")
      .map((item) => item.id);
    if (!ids.length) return 0;
    const at = new Date().toISOString();
    // Keep each durable event bounded even when an operator clears a long backlog.
    for (let index = 0; index < ids.length; index += 100) {
      this.append(
        { type: "notification_changed", action: "cleared" },
        { kind: "notifications_dismissed", notificationIds: ids.slice(index, index + 100), at },
      );
    }
    return ids.length;
  }

  decisionForIdempotency(agentId: string, idempotencyKey: string): DecisionDto | undefined {
    const id = this.decisionIdempotency.get(`${agentId}\u0000${idempotencyKey}`);
    return id ? this.decisions.get(id) : undefined;
  }

  createDecision(input: Omit<DecisionDto, "id" | "status" | "createdAt" | "updatedAt" | "appApproval"> & { idempotencyKey: string }): DecisionDto {
    const key = `${input.agentId}\u0000${input.idempotencyKey}`;
    const existingId = this.decisionIdempotency.get(key);
    if (existingId) {
      const existing = this.decisions.get(existingId)!;
      const { id: _id, status: _status, createdAt: _createdAt, updatedAt: _updatedAt,
        response: _response, appApproval: _appApproval, ...authored } = existing;
      const { idempotencyKey: _key, ...requested } = input;
      if (stableJson(authored) !== stableJson(requested)) {
        throw new Error("Decision idempotency key was reused with different input");
      }
      return existing;
    }
    const now = new Date().toISOString();
    const decision: DecisionDto = {
      ...input,
      id: randomUUID(),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    const { idempotencyKey: _idempotencyKey, ...stored } = decision as DecisionDto & { idempotencyKey?: string };
    this.append(
      { type: "notification_changed", decisionId: decision.id, projectId: decision.projectId, action: "created", conversationId: decision.conversationId },
      { kind: "decision", decision: stored, idempotencyKey: key },
    );
    return stored;
  }

  listDecisions(filter: { projectId?: string; conversationId?: string; agentId?: string; status?: DecisionDto["status"] } = {}): DecisionDto[] {
    return [...this.decisions.values()].filter((decision) =>
      (!filter.projectId || decision.projectId === filter.projectId) &&
      (!filter.conversationId || decision.conversationId === filter.conversationId) &&
      (!filter.agentId || decision.agentId === filter.agentId) &&
      (!filter.status || decision.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  listDecisionPage(input: {
    projectId: string;
    conversationId?: string;
    agentId?: string;
    limit: number;
    before?: { createdAt: string; id: string };
  }): { decisions: DecisionDto[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(input.limit, 500));
    const ids = input.conversationId && input.agentId
      ? this.decisionIdsByConversationAgent.get(`${input.conversationId}\u0000${input.agentId}`) ?? []
      : input.agentId
        ? this.decisionIdsByAgent.get(input.agentId) ?? []
        : input.conversationId
          ? this.decisionIdsByConversation.get(input.conversationId) ?? []
          : this.decisionIdsByProject.get(input.projectId) ?? [];
    const selected: DecisionDto[] = [];
    let hasMore = false;
    for (const id of ids) {
      const decision = this.decisions.get(id);
      if (!decision || decision.projectId !== input.projectId ||
          (input.conversationId && decision.conversationId !== input.conversationId) ||
          (input.agentId && decision.agentId !== input.agentId) ||
          (input.before && !(decision.createdAt < input.before.createdAt ||
            (decision.createdAt === input.before.createdAt && decision.id < input.before.id)))) continue;
      if (selected.length === limit) { hasMore = true; break; }
      selected.push(decision);
    }
    return { decisions: selected, hasMore };
  }

  listDecisionEventPage(input: {
    projectId?: string;
    conversationId?: string;
    agentId?: string;
    limit: number;
    visible?:(decision:DecisionDto)=>boolean;
    before?: { createdAt: string; id: string };
  }): { events: DecisionEventProjection[]; hasMore: boolean } {
    const limit = Math.max(1, Math.min(input.limit, 500));
    const ids = input.agentId
      ? this.decisionEventIdsByAgent.get(input.agentId) ?? []
      : input.conversationId
      ? this.decisionEventIdsByConversation.get(input.conversationId) ?? []
      : input.projectId
        ? this.decisionEventIdsByProject.get(input.projectId) ?? []
        : this.decisionEventIds;
    let start = 0;
    if (input.before) {
      let low = 0;
      let high = ids.length;
      while (low < high) {
        const middle = low + Math.floor((high - low) / 2);
        const event = this.decisionEventForId(ids[middle]!);
        const isOlder = Boolean(event && (
          event.createdAt < input.before.createdAt ||
          (event.createdAt === input.before.createdAt && event.id < input.before.id)
        ));
        if (isOlder) high = middle;
        else low = middle + 1;
      }
      start = low;
    }
    const selected: DecisionEventProjection[] = [];
    let hasMore = false;
    for (let index = start; index < ids.length; index += 1) {
      const event = this.decisionEventForId(ids[index]!);
      if (!event || (input.visible&&!input.visible(event.decision)) ||
          (input.projectId && event.decision.projectId !== input.projectId) ||
          (input.agentId && event.decision.agentId !== input.agentId) ||
          (input.conversationId && event.decision.conversationId !== input.conversationId)) continue;
      if (selected.length === limit) {
        hasMore = true;
        break;
      }
      selected.push(event);
    }
    return { events: selected, hasMore };
  }

  decisionsForRuns(runIds: ReadonlySet<string>): DecisionDto[] {
    const ids = new Set<string>();
    for (const runId of runIds) for (const decisionId of this.decisionIdsByRun.get(runId) ?? []) ids.add(decisionId);
    return [...ids].flatMap((id) => {
      const decision = this.decisions.get(id);
      return decision ? [decision] : [];
    }).sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
  }

  getDecision(id: string): DecisionDto | undefined { return this.decisions.get(id); }

  resolveDecision(id: string, response: NonNullable<DecisionDto["response"]>): DecisionDto | undefined {
    const current = this.decisions.get(id);
    if (!current || current.status !== "pending") return current;
    if (current.questions) {
      const error = decisionAnswersError(current.questions, response.answers);
      if (error) throw new Error(error);
      const ids = response.answers!.flatMap(answer => answer.attachmentIds ?? []);
      if (stableJson([...ids].sort()) !== stableJson((response.attachments ?? []).map(file => file.id).sort()) || response.optionId !== undefined || response.text !== undefined || response.skipped !== undefined) throw new Error("Question answers must reference exactly their canonical response files");
    }
    const next: DecisionDto = { ...current, status: "resolved", response, updatedAt: response.respondedAt };
    const key = [...this.decisionIdempotency.entries()].find(([, decisionId]) => decisionId === id)?.[0] ?? `decision:${id}`;
    this.append(
      { type: "notification_changed", decisionId: id, projectId: current.projectId, action: "resolved", conversationId: current.conversationId },
      { kind: "decision", decision: next, idempotencyKey: key },
    );
    return next;
  }

  reconcileAppApproval(id: string, appApproval: AppApprovalSettlement, at: string): DecisionDto | undefined {
    const current = this.decisions.get(id);
    if (!current || current.appApproval?.state === "superseded" ||
        (current.appApproval?.state === "resolved" && appApproval.state === "resolved")) return current;
    if (appApproval.state === "resolved" && current.status !== "pending" &&
        (current.status !== "resolved" || current.response?.optionId !== appApproval.optionId)) return current;
    const next: DecisionDto = {
      ...current,
      appApproval,
      ...(current.status !== "pending" ? {} : appApproval.state === "superseded"
        ? { status: "cancelled" as const }
        : { status: "resolved" as const, response: { optionId: appApproval.optionId, respondedAt: appApproval.receipt.approvedAt } }),
      updatedAt: at,
    };
    const key = [...this.decisionIdempotency.entries()].find(([, decisionId]) => decisionId === id)?.[0] ?? `decision:${id}`;
    this.append(
      { type: "notification_changed", decisionId: id, projectId: current.projectId, action: "resolved", conversationId: current.conversationId },
      { kind: "decision", decision: next, idempotencyKey: key },
    );
    return next;
  }

  cancelDecision(id: string, at = new Date().toISOString(), skipped = false): DecisionDto | undefined {
    const current = this.decisions.get(id);
    if (!current || current.status !== "pending") return current;
    const next: DecisionDto = { ...current, status: "cancelled", updatedAt: at,
      ...(skipped ? { response: { skipped: true as const, text: "The user skipped this question. No answer or approval was supplied. Continue only with work that does not require this answer or approval.", respondedAt: at } } : {}),
    };
    const key = [...this.decisionIdempotency.entries()].find(([, decisionId]) => decisionId === id)?.[0] ?? `decision:${id}`;
    this.append(
      { type: "notification_changed", decisionId: id, projectId: current.projectId, action: "resolved", conversationId: current.conversationId },
      { kind: "decision", decision: next, idempotencyKey: key },
    );
    return next;
  }

  cancelDecisionsForAgent(agentId: string, at = new Date().toISOString()): DecisionDto[] {
    const cancelled: DecisionDto[] = [];
    for (const current of this.listDecisions({ agentId, status: "pending" })) {
      const next = this.cancelDecision(current.id, at);
      if (next) cancelled.push(next);
    }
    return cancelled;
  }

  duePushDeliveries(now = new Date()): Array<{ delivery: PushDeliveryRecord; notification: WorkspaceNotificationDto; subscription: WebPushSubscriptionDto }> {
    const result: Array<{ delivery: PushDeliveryRecord; notification: WorkspaceNotificationDto; subscription: WebPushSubscriptionDto }> = [];
    for (const delivery of this.pushDeliveries.values()) {
      const current = this.eligiblePushDelivery(delivery.notificationId, delivery.deviceId, now);
      if (current) result.push(current);
    }
    return result;
  }

  /** Recheck canonical notification and device state at the send boundary. */
  eligiblePushDelivery(notificationId: string, deviceId: string, now?: Date) {
    const delivery = this.pushDeliveries.get(this.pushDeliveryKey(notificationId, deviceId));
    if (!delivery || delivery.status !== "pending" || (now && delivery.nextAttemptAt > now.toISOString())) return undefined;
    const notification = this.notifications.get(notificationId), subscription = this.pushSubscriptions.get(deviceId);
    if (!notification || notification.actionPushWithdrawn || !notificationLiveKind(notification) || !this.notificationAllowed(notification) || !subscription || subscription.updatedAt !== delivery.subscriptionUpdatedAt) return undefined;
    return { delivery, notification, subscription };
  }

  updatePushDelivery(input: {
    notificationId: string;
    deviceId: string;
    status: PushDeliveryRecord["status"];
    nextAttemptAt?: string;
    deliveredAt?: string;
    lastError?: string;
  }): PushDeliveryRecord | undefined {
    const key = this.pushDeliveryKey(input.notificationId, input.deviceId);
    const current = this.pushDeliveries.get(key);
    if (!current || (current.status !== "pending" && !(input.status === "delivered" &&
        current.status === "abandoned" && current.lastError === withdrawnActionPush))) return current;
    const delivery: PushDeliveryRecord = {
      ...current,
      status: input.status,
      attempts: current.attempts + 1,
      nextAttemptAt: input.nextAttemptAt ?? current.nextAttemptAt,
      ...(input.deliveredAt ? { deliveredAt: input.deliveredAt } : {}),
      ...(input.lastError ? { lastError: input.lastError.slice(0, 160) } : {}),
    };
    const action = input.status === "delivered" ? "delivered" : input.status === "abandoned" ? "abandoned" : "retry_scheduled";
    this.append(
      { type: "push_delivery_changed", notificationId: input.notificationId, deviceId: input.deviceId, action },
      { kind: "push_delivery", delivery },
    );
    return delivery;
  }

  listPushDeliveries(): PushDeliveryRecord[] { return [...this.pushDeliveries.values()]; }

  nextPushDeliveryAt(): string | undefined {
    return [...this.pushDeliveries.values()]
      .filter((delivery) => {
        if (delivery.status !== "pending") return false;
        return Boolean(this.eligiblePushDelivery(delivery.notificationId, delivery.deviceId));
      })
      .map((delivery) => delivery.nextAttemptAt)
      .sort()[0];
  }

  private pushDeliveryKey(notificationId: string, deviceId: string): string {
    return `${notificationId}\u0000${deviceId}`;
  }
}

function normalizeNotifications(input: unknown): NotificationPreferencesDto {
  if (input && typeof input === "object") {
    const value = input as Partial<NotificationPreferencesDto>;
    return {
      directResponses: value.directResponses ?? false,
      broadcasts: value.broadcasts ?? false,
    };
  }
  return { directResponses: false, broadcasts: false };
}

function clampContextRolloverTokens(value: number): number {
  return Math.max(75_000, Math.min(2_000_000, Math.round(value)));
}

function clampContextRolloverWindowFraction(value: number): number {
  return Math.max(0.3, Math.min(0.95, value));
}

function normalizeClaudeModelOptions(
  input: unknown,
): WorkspacePreferencesDto["claudeModelOptions"] {
  if (!Array.isArray(input)) return [];
  const models = new Map<string, WorkspacePreferencesDto["claudeModelOptions"][number]>();
  for (const candidate of input) {
    if (!candidate || typeof candidate !== "object") continue;
    const raw = candidate as {
      id?: unknown;
      label?: unknown;
      resolvedModel?: unknown;
      validatedAt?: unknown;
      availability?: unknown;
      unavailableReason?: unknown;
    };
    const id = typeof raw.id === "string" ? raw.id.trim().slice(0, 200) : "";
    if (!id) continue;
    const label = typeof raw.label === "string"
      ? raw.label.trim().slice(0, 200)
      : "";
    const resolvedModel = typeof raw.resolvedModel === "string"
      ? raw.resolvedModel.trim().slice(0, 200)
      : "";
    const validatedAt = typeof raw.validatedAt === "string" && Number.isFinite(Date.parse(raw.validatedAt))
      ? new Date(raw.validatedAt).toISOString()
      : undefined;
    const availability = raw.availability === "available" || raw.availability === "unavailable"
      ? raw.availability
      : undefined;
    const unavailableReason = typeof raw.unavailableReason === "string"
      ? raw.unavailableReason.trim().slice(0, 1_000)
      : "";
    models.set(id, {
      id,
      ...(label ? { label } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
      ...(validatedAt ? { validatedAt } : {}),
      ...(availability ? { availability } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
    });
    if (models.size >= 100) break;
  }
  return [...models.values()];
}

function normalizeProfile(input: unknown): WorkspacePreferencesDto["profile"] {
  const value = input && typeof input === "object" ? input as Partial<WorkspacePreferencesDto["profile"]> : {};
  const displayName = typeof value.displayName === "string" && value.displayName.trim() ? value.displayName.trim().slice(0, 80) : "User";
  const rawHandle = typeof value.handle === "string" ? value.handle.trim().replace(/^#/, "").toLowerCase() : "operator";
  const handle = /^[a-z][a-z0-9_-]{1,31}$/.test(rawHandle) && !["broadcast", "everyone", "user"].includes(rawHandle) ? rawHandle : "operator";
  const avatarId = typeof value.avatarId === "string" && (
    /^[a-z0-9_-]{1,64}$/i.test(value.avatarId) || /^uploaded:(?:png|jpeg|webp|gif|avif):[a-f0-9]{64}$/u.test(value.avatarId)
  ) ? value.avatarId : "default-user";
  return { displayName, handle, avatarId };
}
