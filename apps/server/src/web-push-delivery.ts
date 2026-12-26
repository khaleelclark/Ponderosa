import type { WorkspaceNotificationDto } from "@ponderosa/core";
import { branchPagePath, notificationPreviewText, projectAgentPath, projectChatPath } from "@ponderosa/core";
import type { AgentStore, PushDeliveryRecord, WorkspaceStore } from "@ponderosa/agents";

export interface PushSendError extends Error {
  statusCode?: number;
}

export interface WebPushSender {
  send(subscription: { endpoint: string; expirationTime?: number | null; keys: { p256dh: string; auth: string } }, payload: string, options: { TTL: number; urgency: "normal"; topic: string; timeout: number }): Promise<void>;
}

export type NotificationPushEligibility = boolean | "suppress" | "defer";

export interface WebPushDeliveryOptions {
  store: WorkspaceStore;
  sender: WebPushSender;
  owners?: Pick<AgentStore,"getConversation"|"getAgent">;
  reconcileNotifications?(): void;
  // Deferral leaves the queue entry unchanged until the source is available again.
  notificationPushEligibility?(notification: WorkspaceNotificationDto): NotificationPushEligibility;
  onReconciliationError?(error: unknown): void;
  onWorkspaceEvents(cursor: number): void;
}

const DEFAULT_RETRY_DELAYS_MS = [2_000, 10_000, 60_000, 5 * 60_000] as const;
const DEFAULT_WEB_PUSH_SEND_TIMEOUT_MS = 4_000;

/**
 * Drains canonical per-device delivery records. Web Push acknowledgements are
 * persisted before a delivery leaves the retry set, and the service worker also
 * deduplicates notification IDs to cover an ambiguous network acknowledgement.
 */
export class WebPushDeliveryManager {
  private readonly inFlight = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private drainPromise?: Promise<void>;
  private stopped = false;

  constructor(private readonly options: WebPushDeliveryOptions) {}

  start(): void {
    this.stopped = false;
    void this.drain();
  }

  notify(): void {
    if (!this.stopped) void this.drain();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.drainPromise;
  }

  async drain(): Promise<void> {
    if (this.stopped) return;
    if (this.drainPromise) return this.drainPromise;
    // Reconciliation can publish events and notify us again. Establish the
    // in-progress drain before it runs so that publication cannot recurse.
    const running = Promise.resolve().then(() => this.drainOnce());
    this.drainPromise = running;
    try {
      await running;
    } finally {
      if (this.drainPromise === running) this.drainPromise = undefined;
    }
  }

  private async drainOnce(): Promise<void> {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    try {
      this.options.reconcileNotifications?.();
    } catch (error) {
      this.options.onReconciliationError?.(error);
      this.scheduleNext(DEFAULT_RETRY_DELAYS_MS[0]);
      return;
    }
    const due = this.options.store.duePushDeliveries(new Date());
    let deferred = false;
    const defer = () => { deferred = true; };
    await Promise.allSettled(due.map(async ({ delivery }) => {
      const key = `${delivery.notificationId}\u0000${delivery.deviceId}`;
      if (this.inFlight.has(key)) return;
      this.inFlight.add(key);
      try {
        if (this.stopped) return;
        const current = this.options.store.eligiblePushDelivery(delivery.notificationId, delivery.deviceId, new Date());
        if (!current) return;
        const { notification, subscription } = current;
        if (!this.actionCurrent(notification, delivery.deviceId, defer)) return;
        const verified = this.options.store.getNotification(notification.id);
        if (!verified) return;
        await this.options.sender.send(subscription, JSON.stringify(pushPayload(verified,this.options.owners)), {
          TTL: 60 * 60,
          urgency: "normal",
          topic: pushTopic(notification.id),
          timeout: DEFAULT_WEB_PUSH_SEND_TIMEOUT_MS,
        });
        const cursor = this.options.store.cursor();
        this.options.store.updatePushDelivery({
          notificationId: delivery.notificationId,
          deviceId: delivery.deviceId,
          status: "delivered",
          deliveredAt: new Date().toISOString(),
        });
        this.options.onWorkspaceEvents(cursor);
        this.actionCurrent(notification, delivery.deviceId, defer);
      } catch (error) {
        const notification = this.options.store.getNotification(delivery.notificationId);
        if (notification && this.actionCurrent(notification, delivery.deviceId, defer)) this.recordFailure(delivery, error as PushSendError);
      } finally {
        this.inFlight.delete(key);
      }
    }));
    this.scheduleNext(deferred ? DEFAULT_RETRY_DELAYS_MS[0] : undefined);
  }

  private actionCurrent(sent: WorkspaceNotificationDto, deviceId: string, defer: () => void): boolean {
    const current = this.options.store.getNotification(sent.id);
    const eligibility = current && this.options.notificationPushEligibility?.(current);
    if (eligibility === "defer") {
      defer();
      return false;
    }
    if (current && eligibility !== false && eligibility !== "suppress") return true;
    const cursor = this.options.store.cursor();
    if (current?.kind === "operational" && eligibility !== "suppress") this.options.store.classifyNotificationAsUpdate(current.id);
    else this.options.store.updatePushDelivery({
      notificationId: sent.id, deviceId, status: "abandoned",
      lastError: eligibility === "suppress" ? "Notification source is being retired" : "Notification action is no longer current",
    });
    this.options.onWorkspaceEvents(cursor);
    return false;
  }

  private recordFailure(delivery: PushDeliveryRecord, error: PushSendError): void {
    const statusCode = error.statusCode;
    const expired = statusCode === 404 || statusCode === 410;
    const nextDelay = DEFAULT_RETRY_DELAYS_MS[delivery.attempts];
    const cursor = this.options.store.cursor();
    if (expired) this.options.store.deletePushSubscription(delivery.deviceId);
    this.options.store.updatePushDelivery({
      notificationId: delivery.notificationId,
      deviceId: delivery.deviceId,
      status: expired || nextDelay === undefined ? "abandoned" : "pending",
      ...(nextDelay === undefined ? {} : { nextAttemptAt: new Date(Date.now() + nextDelay).toISOString() }),
      lastError: statusCode ? `push service returned ${statusCode}` : "push delivery failed",
    });
    this.options.onWorkspaceEvents(cursor);
  }

  private scheduleNext(minimumDelay = 50): void {
    if (this.stopped) return;
    const nextAt = this.options.store.nextPushDeliveryAt();
    if (!nextAt) return;
    const next = Date.parse(nextAt);
    if (!Number.isFinite(next)) return;
    const delay = Math.max(minimumDelay, next - Date.now());
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
    this.timer.unref?.();
  }
}

export function pushPayload(notification: WorkspaceNotificationDto, owners?: Pick<AgentStore,"getConversation"|"getAgent">): Record<string, unknown> {
  const chatId=notification.conversationId??(notification.agentId?owners?.getAgent(notification.agentId)?.conversationId:undefined);
  const chat=chatId?owners?.getConversation(chatId):undefined;
  const branchId=notification.branchId??chat?.branchId;
  const executionId=notification.branchExecutionId??chat?.executionId;
  const message = notification.communicationEventId
    ? `?message=${encodeURIComponent(notification.communicationEventId)}`
    : "";
  const recovery = notification.kind === "operational" && notification.action?.kind === "open_agent" && notification.action.targetId;
  const recoveryQuery = new URLSearchParams({ view: "technical", ...(notification.workContext ? { focus: notification.heldContextRequestId ? `request:${notification.heldContextRequestId}` : `${notification.workContext.kind}:${notification.workContext.recordId}` } : {}) });
  const recoveryUrl = recovery && notification.projectId ? projectAgentPath(notification.projectId,recovery) + "?" + recoveryQuery : undefined;
  const workspace=recoveryUrl ?? (notification.projectId&&chatId
    ?projectChatPath(notification.projectId,chatId) + message
    :notification.projectId&&notification.agentId?projectAgentPath(notification.projectId,notification.agentId) + message:undefined);
  const branchQuery=branchId?new URLSearchParams({branch:branchId,tab:workspace?'chats':'executions',...(executionId?{execution:executionId}:{}),...(chatId?{chat:chatId}:{}),...(workspace?{workspace}:{})}):undefined;
  // Preserve individual receipts and inbox entries, but replace the visible OS
  // notification for ordinary activity of the same kind across Chats.
  // Assistant reports, decisions, and operational notices remain distinct.
  const activityTag = notification.projectId && notification.conversationId &&
    notification.communicationEventId &&
    !notification.communicationEventId.startsWith("assistant-report:") &&
    ["direct_responses", "broadcasts", "everyone"].includes(notification.kind)
      ? `ponderosa-chat-activity:${notification.kind}`
      : undefined;
  return {
    notificationId: notification.id,
    ...(activityTag ? { displayTag: activityTag } : {}),
    title: notification.title,
    body: notificationPreviewText(notification.body),
    projectId: notification.projectId,
    conversationId: notification.conversationId,
    agentId: notification.agentId,
    url: branchQuery?branchPagePath(branchQuery):recoveryUrl ?? (notification.projectId && notification.conversationId
      ? projectChatPath(notification.projectId,notification.conversationId) + message
      : notification.projectId && notification.agentId
      ? projectAgentPath(notification.projectId,notification.agentId) + message
      : notification.projectId ? `/projects/${encodeURIComponent(notification.projectId)}` : "/"),
  };
}

function pushTopic(notificationId: string): string {
  return notificationId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "ponderosa";
}
