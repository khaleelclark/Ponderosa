import type { WorkspaceNotificationDto } from "@ponderosa/core";
import { markdownPreviewText } from "./markdownPreviewText.js";

/** Presentation of retained evidence only; never decide a work outcome here. */
export function attentionPresentation(item: WorkspaceNotificationDto) {
  const work = item.workContext;
  const resolution = item.resolution;
  const agent = item.agentTitle ?? resolution?.recipientTitle;
  const state = work?.state ?? resolution?.outcome;
  const task = work?.assignment ?? resolution?.assignment ?? item.contextPreview;
  const knownTask = task && !["coordinated assignment", "assignment description unavailable"].includes(task.toLowerCase())
    ? markdownPreviewText(task).slice(0, 800) : undefined;
  const genericTitle = item.title === "A coordinated assignment needs a decision";
  const title = genericTitle ? `${agent ?? "Assigned Work"} Needs Review` : item.title;
  const uncertainty = state === "outcome_unknown"
    ? "Ponderosa cannot confirm whether this work finished or what changes it made. Check its activity before retrying; retrying may duplicate changes."
    : work?.kind === "join"
      ? "This wait ended without the required results. That does not mean every related assignment failed."
      : resolution || work?.kind === "request"
          ? "This assignment needs review. Its earlier changes may still exist; check its activity before trying again."
          : item.kind === "decision"
            ? "This question is still open. Answer it to tell the Agent how to proceed."
            : work || item.category === "coordination" || item.category === "communication" || genericTitle
              ? "This notice does not establish whether the work finished or whether it made changes. Check the related activity before trying again."
              : undefined;
  const explanation = markdownPreviewText([item.body, work?.detail].filter(Boolean).join(" ")) || "No explanation was retained for this notice.";
  // A single state-backed warning replaces overlapping generic cause/safety prose.
  // Retain the full evidence separately for Details and the support report.
  const summary = state === "outcome_unknown"
    ? "Result unconfirmed. Check activity before retrying; retrying may duplicate changes."
    : explanation;
  const compactScope = item.conversationId
    ? `Chat: ${item.conversationTitle ?? `Name unavailable (${item.conversationId.slice(-8)})`}`
    : item.projectId ? `Project: ${item.projectLabel ?? `Name unavailable (${item.projectId.slice(-8)})`}` : "Ponderosa Workspace";
  return {
    title,
    explanation,
    summary,
    compactScope,
    task: knownTask,
    taskUnavailableLabel: item.category === "coordination" || resolution
      ? "Assignment description unavailable." : undefined,
    uncertainty,
    detailWarning: state === "outcome_unknown" ? undefined : uncertainty,
    scopes: [
      item.projectId ? `Project: ${item.projectLabel ?? `Name unavailable (${item.projectId.slice(-8)})`}` : "Ponderosa Workspace",
      item.conversationId ? `Chat: ${item.conversationTitle ?? `Name unavailable (${item.conversationId.slice(-8)})`}` : undefined,
      agent ? `Agent: ${agent}` : item.agentId ? `Agent: Name unavailable (${item.agentId.slice(-8)})` : undefined,
    ].filter((label): label is string => Boolean(label)),
    occurredAt: work?.occurredAt ?? item.createdAt,
    reference: `${work?.kind === "join" ? "Wait" : work?.kind === "activation" ? "Message Delivery" : work?.kind === "request" || resolution ? "Assignment" : "Notice"} ${
      (work?.recordId ?? resolution?.requestId ?? item.id).slice(-12)}`,
    evidenceUnavailable: !work && !resolution && item.kind !== "decision"
      && (item.category === "coordination" || item.category === "communication" || genericTitle),
  };
}

export function isOpenAttention(item: WorkspaceNotificationDto): boolean {
  return (item.status ?? "open") === "open" && (
    item.kind === "decision" || item.kind === "operational" || item.severity === "attention" || item.severity === "urgent"
  );
}

export function isUnacknowledgedAction(item: WorkspaceNotificationDto): boolean {
  return isOpenAttention(item) && !item.acknowledgedAt;
}

export function visibleNotification(item: WorkspaceNotificationDto): boolean {
  return (item.status ?? "open") === "open";
}

export function isUnreadNotificationUpdate(item: WorkspaceNotificationDto): boolean {
  return visibleNotification(item) && !isOpenAttention(item) && !item.readAt;
}

export function notificationSummary(notifications: WorkspaceNotificationDto[]): {
  openActionCount: number;
  unacknowledgedActionCount: number;
  unreadUpdateCount: number;
} {
  return notifications.reduce((summary, item) => {
    if (isOpenAttention(item)) {
      summary.openActionCount += 1;
      if (!item.acknowledgedAt) summary.unacknowledgedActionCount += 1;
    }
    else if (isUnreadNotificationUpdate(item)) summary.unreadUpdateCount += 1;
    return summary;
  }, { openActionCount: 0, unacknowledgedActionCount: 0, unreadUpdateCount: 0 });
}

export function notificationOpenActionCount(
  notifications: WorkspaceNotificationDto[],
  summary?: { openActionCount: number },
): number {
  return summary?.openActionCount ?? notificationSummary(notifications).openActionCount;
}

/** A Project-scoped notification has no actionable destination after its
 * Project leaves the canonical Project collection. */
export function notificationsForAvailableProjects(
  notifications: WorkspaceNotificationDto[],
  projectIds: ReadonlySet<string>,
): WorkspaceNotificationDto[] {
  return notifications.filter(item =>
    !item.projectId || projectIds.has(item.projectId)
  );
}


export function branchAttentionPresentation(item: WorkspaceNotificationDto, workflowName?:string) {
  const presentation = attentionPresentation(item);
  const delivery = item.category === 'communication' && item.workContext?.kind === 'activation';
  const context = item.category === 'coordination' && item.workContext?.kind === 'activation';
  const gate = item.category === 'decision' && Boolean(item.branchExecutionId);
  return {
    title: delivery ? 'Review message delivery'
      : context ? 'Review Agent context'
      : gate ? (item.title.endsWith('needs a recovery decision') ? 'Review failed step' : 'Review workflow approval')
      : item.kind === 'decision' ? 'Answer Agent question' : presentation.title,
    action: delivery ? 'Open delivery review' : context ? 'Open context review'
      : gate ? 'Open run and step' : item.kind === 'decision' ? 'Open decision' : 'Open activity',
    scope: [item.agentTitle, item.conversationTitle].filter(Boolean).join(' · ')
      || [item.workflowName ?? workflowName, item.stepName].filter(Boolean).join(' · ') || presentation.compactScope,
    summary: presentation.explanation.match(/^.*?[.!?](?=\s|$)/u)?.[0] ?? presentation.explanation,
    reference: item.branchExecutionId ? `Run ${item.branchExecutionId}` : presentation.reference,
  };
}
