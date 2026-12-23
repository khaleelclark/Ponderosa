import {redactProviderDiagnostic} from "./provider-failure-event.js";
import {redactKnownDiagnosticValues} from "./working-copy-diagnostic.js";
import type { CommunicationEvent, CommunicationReconciliationReport } from "@ponderosa/core";
import { notificationPreviewText } from "@ponderosa/core";
import type { AgentStore, WorkspaceStore } from "@ponderosa/agents";
import { semanticConversationTitle } from "./conversation-titles.js";
import {
  notificationKindForCommunication,
  notificationPreferenceMatches,
} from "./notification-routing.js";
import type { WebPushDeliveryManager } from "./web-push-delivery.js";

interface CommunicationJournalContext {
  store: AgentStore;
  workspace: WorkspaceStore;
  webPushConfigured: boolean;
  webPushDelivery?: WebPushDeliveryManager;
  publishWorkspaceSince(cursor: number): void;
  appendWorkspace(event: Parameters<WorkspaceStore["append"]>[0]): unknown;
  logReconciliationError(projectId: string, error: unknown): void;
}

const reconciliationIntervalMs = 100;
const maxReconciliationRetryMs = 30_000;

export function createCommunicationJournal(context: CommunicationJournalContext) {
  const {
    store,
    workspace,
    webPushConfigured,
    webPushDelivery,
    publishWorkspaceSince,
    appendWorkspace,
  } = context;

  const communicationReconciliation = new Map<string,
    { state: "pending" } | { state: "verified"; report: CommunicationReconciliationReport }>();
  const dirtyCommunicationProjects = new Map<string, { dueAt: number; failures: number }>();
  let reconciliationLifetime: object | undefined;
  let activeVerification: Promise<"verified" | "pending" | "removed"> | undefined;
  let reconciliationTimer: NodeJS.Timeout | undefined;
  let reconciliationWakeAt = Infinity;

  const armReconciliation = (dueAt: number): void => {
    if (!reconciliationLifetime || activeVerification || dueAt >= reconciliationWakeAt) return;
    if (reconciliationTimer) clearTimeout(reconciliationTimer);
    reconciliationWakeAt = dueAt;
    reconciliationTimer = setTimeout(() => {
      reconciliationTimer = undefined;
      reconciliationWakeAt = Infinity;
      if (activeVerification) return;
      const now = performance.now();
      for (const [projectId, work] of dirtyCommunicationProjects) {
        if (work.dueAt > now) continue;
        void refreshCommunicationReconciliation(projectId);
        return;
      }
      armNextReconciliation();
    }, Math.max(1, Math.ceil(dueAt - performance.now())));
    reconciliationTimer.unref();
  };

  const armNextReconciliation = (): void => {
    let earliest = Infinity;
    for (const work of dirtyCommunicationProjects.values()) earliest = Math.min(earliest, work.dueAt);
    armReconciliation(Math.max(earliest, performance.now() + reconciliationIntervalMs));
  };

  const refreshCommunicationReconciliation = async (
    projectId: string,
  ): Promise<"verified" | "pending" | "removed"> => {
    const lifetime = reconciliationLifetime;
    while (activeVerification) await activeVerification;
    if (!lifetime || reconciliationLifetime !== lifetime) return "pending";
    const failures = dirtyCommunicationProjects.get(projectId)?.failures ?? 0;
    dirtyCommunicationProjects.delete(projectId);
    const generation = { state: "pending" } as const;
    communicationReconciliation.set(projectId, generation);
    // A new invalidation, a deletion, an explicit diagnostic refresh, or
    // stopping this lifecycle supersedes the in-flight evidence.
    const isCurrent = () => reconciliationLifetime === lifetime &&
      communicationReconciliation.get(projectId) === generation;
    const operation = Promise.resolve().then(async (): Promise<"verified" | "pending" | "removed"> => {
      try {
        if (!isCurrent()) return "pending";
        if (!store.getProject(projectId)) {
          communicationReconciliation.delete(projectId);
          return "removed";
        }
        const report = await store.reconcileCommunicationEventsCooperatively(projectId, isCurrent);
        if (!report || !isCurrent()) return "pending";
        if (!store.getProject(projectId)) {
          communicationReconciliation.delete(projectId);
          return "removed";
        }
        communicationReconciliation.set(projectId, { state: "verified", report });
        return "verified";
      } catch (error) {
        if (isCurrent()) {
          const delay = Math.min(reconciliationIntervalMs * 2 ** (failures + 1), maxReconciliationRetryMs);
          dirtyCommunicationProjects.set(projectId, {
            dueAt: performance.now() + delay, failures: failures + 1,
          });
          context.logReconciliationError(projectId, error);
        }
        return "pending";
      }
    }).finally(() => {
      if (reconciliationLifetime !== lifetime && communicationReconciliation.get(projectId) === generation) {
        dirtyCommunicationProjects.set(projectId, { dueAt: performance.now(), failures });
      }
      activeVerification = undefined;
      armNextReconciliation();
    });
    activeVerification = operation;
    return operation;
  };
  const scheduleCommunicationReconciliation = (projectId: string): void => {
    communicationReconciliation.set(projectId, { state: "pending" });
    if (dirtyCommunicationProjects.has(projectId)) return;
    const dueAt = performance.now() + reconciliationIntervalMs;
    dirtyCommunicationProjects.set(projectId, { dueAt, failures: 0 });
    armReconciliation(dueAt);
  };
  const startCommunicationReconciliation = (): void => {
    reconciliationLifetime ??= {};
    armNextReconciliation();
  };
  const stopCommunicationReconciliation = (): void => {
    reconciliationLifetime = undefined;
    if (reconciliationTimer) clearTimeout(reconciliationTimer);
    reconciliationTimer = undefined;
    reconciliationWakeAt = Infinity;
  };
  const withSendTimeIdentity = (event: CommunicationEvent): CommunicationEvent => {
    const recipientAgentIds: string[] = event.intent === "collaboration"
      ? event.audience.agentIds
      : event.intent === "user_dm"
        ? event.audience.kind === "user_agent"
          ? [event.audience.agentId]
          : event.audience.kind === "user_agents" ? event.audience.agentIds : []
        : [];
    const recipientAgents = new Map(recipientAgentIds.flatMap(agentId => {
      const agent = store.getAgent(agentId);
      return agent ? [[agentId, agent] as const] : [];
    }));
    const recipientLabels = Object.fromEntries(
      [...recipientAgents].map(([agentId, agent]) => [agentId, agent.title]),
    );
    const recipientHandles = Object.fromEntries(
      [...recipientAgents].map(([agentId, agent]) => [agentId, agent.handle]),
    );
    const mergedRecipientLabels = {
      ...recipientLabels,
      ...event.identity?.recipientLabels,
    };
    const mergedRecipientHandles = {
      ...recipientHandles,
      ...event.identity?.recipientHandles,
    };
    const senderLabel = event.identity?.senderLabel ?? (
      event.sender.kind === "agent"
        ? store.getAgent(event.sender.agentId)?.title ?? "Agent"
        : event.sender.kind === "user"
          ? workspace.getPreferences().profile.displayName
          : "Ponderosa"
    );
    const conversationLabel = event.identity?.conversationLabel
      ?? (event.conversationId ? store.getConversation(event.conversationId)?.title : undefined);
    return {
      ...event,
      identity: {
        ...event.identity,
        senderLabel,
        ...(Object.keys(mergedRecipientLabels).length
          ? { recipientLabels: mergedRecipientLabels }
          : {}),
        ...(Object.keys(mergedRecipientHandles).length
          ? { recipientHandles: mergedRecipientHandles }
          : {}),
        ...(conversationLabel ? { conversationLabel } : {}),
      },
    };
  };
  const recordCommunication = (event: CommunicationEvent): CommunicationEvent => {
    const stored = store.appendCommunicationEvent(withSendTimeIdentity(event));
    if (!stored.replayed) scheduleCommunicationReconciliation(stored.event.projectId);
    if (!stored.replayed && stored.event.sender.kind === "agent") {
      const preference = workspace.getPreferences().notifications;
      const kind = notificationKindForCommunication(stored.event);
      // Team Chat is agent-only collaboration. Keep its structural kind for
      // policy and audit, but never materialize an operator notification.
      if (kind && stored.event.intent !== "collaboration" && notificationPreferenceMatches(preference, kind)) {
        const cursor = workspace.cursor();
        workspace.createNotification({
          projectId: stored.event.projectId,
          ...(stored.event.conversationId ? { conversationId: stored.event.conversationId } : {}),
          sourceAgentId: stored.event.sender.agentId,
          ...(stored.event.intent === "user_dm" && stored.event.sender.kind === "agent"
            ? { agentId: stored.event.sender.agentId }
            : {}),
          communicationEventId: stored.event.eventId,
          kind,
          title: store.getAgent(stored.event.sender.agentId)?.title ?? "Agent Response",
          body: notificationPreviewText(stored.event.text),
        }, webPushConfigured);
        publishWorkspaceSince(cursor);
        webPushDelivery?.notify();
      }
      if (kind && stored.event.intent !== "collaboration") {
        const cursor = workspace.cursor();
        workspace.recordQuietActivity({
          id: stored.event.eventId, createdAt: stored.event.createdAt,
          projectId: stored.event.projectId, conversationId: stored.event.conversationId,
          sourceAgentId: stored.event.sender.agentId,
          communicationEventId: stored.event.eventId, kind, title: "Unread activity", body: "",
        });
        publishWorkspaceSince(cursor);
      }
      if (stored.event.conversationId) appendWorkspace({ type: "conversation_changed", projectId: stored.event.projectId, conversationId: stored.event.conversationId, action: "message" });
    }
    return stored.event;
  };

  const generateConversationTitle = async (conversationId: string): Promise<{ title: string; generated: boolean }> => {
    const conversation = store.getConversation(conversationId);
    if (!conversation || !/^New Chat$/i.test(conversation.title)) return { title: conversation?.title ?? "New Chat", generated: false };
    const messages = store.getConversationMessages(conversationId, "main");
    const firstOperatorMessage = messages
      .find((message) => message.role === "user" && !message.authorAgentId);
    // The first operator message owns the automatic title. Manual edits remain
    // authoritative because only the placeholder title is eligible.
    const title = firstOperatorMessage
      ? semanticConversationTitle(firstOperatorMessage.text) ?? "Initial Conversation"
      : undefined;
    if (!title) return { title: conversation.title, generated: false };
    const latest = store.getConversation(conversationId);
    if (!latest || !/^New Chat$/i.test(latest.title)) return { title: latest?.title ?? conversation.title, generated: false };
    const updated = store.updateConversation(conversationId, { title });
    if (!updated) return { title: conversation.title, generated: false };
    if (updated.title !== latest.title) appendWorkspace({ type: "conversation_changed", projectId: updated.projectId, conversationId, action: "updated", titleChange: {
      previousTitle: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(latest.title))), title: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(updated.title))),
      actor: { kind: "system" }, origin: "automatic_title",
    } });
    return { title: updated.title, generated: updated.title !== latest.title };
  };

  return {
    communicationReconciliation,
    dirtyCommunicationProjects,
    generateConversationTitle,
    recordCommunication,
    refreshCommunicationReconciliation,
    scheduleCommunicationReconciliation,
    startCommunicationReconciliation,
    stopCommunicationReconciliation,
  };
}
