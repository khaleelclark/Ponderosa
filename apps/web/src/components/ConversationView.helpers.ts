import type {
  EngineCommand,
  EngineDto,
  ConversationMessageDto,
  ProjectEngineCapabilitiesDto,
  TeamOperationalEventDto,
  ConversationDecisionEventDto,
  QueuedConversationMessageDto,
} from "@ponderosa/core";
import { uniqueBy } from "../collections";
import { engineIsAvailable } from "../conversationEngine";
import { messageHiddenByQueue } from "./messageDeliveryReceipts";

/** Reserved response identity for a server-applied provider permission. */
const AUTO_ALLOWED_DECISION_OPTION_ID = "auto_allowed";

function mergeConversationMessages(
  ...groups: ConversationMessageDto[][]
): ConversationMessageDto[] {
  return uniqueBy(
    groups.flat(),
    message => message.id,
    (a, b) =>
      (a.canonicalOrderKey ?? a.createdAt).localeCompare(
        b.canonicalOrderKey ?? b.createdAt,
      ) || a.id.localeCompare(b.id),
  );
}

type MainTimelineEntry =
  | { kind: "message"; id: string; at: string; message: ConversationMessageDto }
  | { kind: "decision"; id: string; at: string; event: ConversationDecisionEventDto }
  | { kind: "decision-response"; id: string; at: string; event: ConversationDecisionEventDto; choice: string };

/** Only the operator's messages belong in the editable queue. Exact receipts
 * cover the interval before its query arrives; never invent their position. */
export function reconcileQueuedMessages(
  canonicalMessages: Array<Pick<ConversationMessageDto, "id" | "communicationEventId" | "communicationSender" | "text" | "createdAt" | "deliveryReceipts"> & { conversationId?: string }>,
  queuedMessages: QueuedConversationMessageDto[],
): QueuedConversationMessageDto[] {
  const canonicalByIdentity = new Map(canonicalMessages.flatMap(message => [
    [message.id, message] as const,
    ...(message.communicationEventId ? [[message.communicationEventId, message] as const] : []),
  ]));
  const current = queuedMessages.filter(queued => {
    const message = canonicalByIdentity.get(queued.messageId);
    // The queue API already checks ownership. Keep its rows if the timeline
    // has not arrived, but never override known canonical sender metadata.
    if (message?.communicationSender && !(message.communicationSender.kind === "user" &&
        message.communicationSender.userId === "local-operator")) return false;
    if (message && messageHiddenByQueue(message)) return false;
    const receipt = message?.deliveryReceipts?.find(value => value.activationId === queued.deliveryId);
    return !receipt || receipt.queuedForNextRun;
  });
  const ids = new Set(current.map(message => message.deliveryId));
  return [...current, ...canonicalMessages.flatMap(message =>
    (message.communicationSender?.kind === "user" && message.communicationSender.userId === "local-operator"
      ? message.deliveryReceipts ?? [] : []).filter(receipt => {
      if (!receipt.queuedForNextRun || ids.has(receipt.activationId)) return false;
      ids.add(receipt.activationId);
      return true;
    })
      .map(receipt => ({
        deliveryId: receipt.activationId,
        messageId: message.communicationEventId ?? message.id,
        conversationId: message.conversationId ?? "",
        targetAgentId: receipt.targetAgentId,
        text: message.text,
        createdAt: message.createdAt,
        status: "queued" as const,
      })))];
}

function reconcileQueuedProjectMessages(
  timeline: MainTimelineEntry[],
  queuedMessages: QueuedConversationMessageDto[],
): {
  queuedMessages: QueuedConversationMessageDto[];
  timeline: MainTimelineEntry[];
} {
  const canonicalMessages = timeline.flatMap(entry =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const currentQueuedMessages = reconcileQueuedMessages(canonicalMessages, queuedMessages);
  const queuedMessageIds = new Set(
    currentQueuedMessages.map(message => message.messageId),
  );
  return {
    queuedMessages: currentQueuedMessages,
    timeline: timeline.filter(
      entry =>
        entry.kind !== "message" ||
        !messageHiddenByQueue(entry.message, queuedMessageIds),
    ),
  };
}

function decisionChoice(decision: ConversationDecisionEventDto["decision"]): string | undefined {
  if (decision.response?.answers?.length) return "Submitted question answers";
  if (
    decision.response?.optionId === AUTO_ALLOWED_DECISION_OPTION_ID
  ) {
    return decision.response.text;
  }
  return decision.response?.optionId
    ? decision.options.find((option) => option.id === decision.response?.optionId)?.label
    : decision.response?.text ?? (decision.response?.attachments?.length ? "Attached evidence" : undefined);
}

function mergeDecisionEvents(
  ...groups: ConversationDecisionEventDto[][]
): ConversationDecisionEventDto[] {
  return uniqueBy(
    groups.flat(),
    event => event.id,
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.id.localeCompare(right.id),
  );
}

function mergeOperationalEvents(
  ...groups: TeamOperationalEventDto[][]
): TeamOperationalEventDto[] {
  return uniqueBy(
    groups.flat(),
    event => event.id,
    (a, b) =>
      a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id),
  );
}

function conversationComposerRuntime(
  engine:
    | (Pick<EngineDto, "id" | "authentication" | "intakeReady"> & {
        enabled?: boolean;
      })
    | undefined,
  engineCapabilities: ProjectEngineCapabilitiesDto[],
  model?: string,
): {
  commands: EngineCommand[];
  capabilities: ProjectEngineCapabilitiesDto["composerCapabilities"];
} {
  const discovered = engineCapabilities.find(
    item => item.engineId === engine?.id && (!model || !item.selectedModel || item.selectedModel === model),
  );
  return {
    commands: discovered?.commands ?? [],
    capabilities: engineIsAvailable(engine)
      ? (discovered?.composerCapabilities ?? [])
      : [],
  };
}

export {
  AUTO_ALLOWED_DECISION_OPTION_ID,
  conversationComposerRuntime,
  decisionChoice,
  mergeConversationMessages,
  mergeDecisionEvents,
  mergeOperationalEvents,
  reconcileQueuedProjectMessages,
};
export type { MainTimelineEntry };


export interface MainHistoryState {
  messages: ConversationMessageDto[];
  decisionEvents: ConversationDecisionEventDto[];
  cursor?: string;
  hasMore: boolean;
  historical?: boolean;
}

export function mergeMainHistoryPage(
  page: { messages: ConversationMessageDto[]; decisionEvents?: ConversationDecisionEventDto[]; history?: { cursor?: string; hasMore?: boolean } },
  current: MainHistoryState | undefined,
  live: { messages?: ConversationMessageDto[]; decisionEvents?: ConversationDecisionEventDto[] } | undefined,
  focus = false,
): MainHistoryState {
  const previousMessages = [...(current?.messages ?? []), ...(current?.historical ? [] : live?.messages ?? [])];
  const visibleIds = new Set(previousMessages.map(message => message?.id));
  const detached = focus && !page.messages.some(message => visibleIds.has(message.id));
  const historical = detached || current?.historical;
  return {
    messages: mergeConversationMessages(page.messages, detached ? [] : previousMessages),
    decisionEvents: mergeDecisionEvents(page.decisionEvents ?? [], detached ? [] : current?.decisionEvents ?? [], historical ? [] : live?.decisionEvents ?? []),
    ...(historical ? { historical: true } : {}),
    cursor: page.history?.cursor,
    hasMore: page.history?.hasMore ?? false,
  };
}
