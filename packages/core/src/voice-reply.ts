/** First plain sentence boundary whose following bytes cannot change its reading. */
export function voiceSentenceBoundary(plain: string, stable = false): number {
  const sentence = stable ? /[.!?;]["”']?(?=\s|$)/gu : /[.!?;]["”']?(?=\s)/gu;
  for (const match of plain.matchAll(sentence)) {
    const prefix = plain.slice(0, match.index);
    if (/\b(?:Mr|Mrs|Dr|Ms|Prof|e\.g|i\.e)$/iu.test(prefix) || /(?:^|\s)[A-Z]$/u.test(prefix)) continue;
    if (/[\p{L}\p{N}]/u.test(prefix)) return match.index! + match[0].length;
  }
  return 0;
}

export function voicePlainPrefix(text: string): string {
  const markup = text.search(/[`\[\]<>*_#|~]|https?:\/\//u);
  return markup < 0 ? text : text.slice(0, markup);
}

/** Host-authored link between a text stream and its exact canonical publication.
 * Presentation metadata only; never a delivery receipt or publication grant. */
export interface ReplyStreamCorrelation { streamId:string;sourceId:string;runId:string;fence:number;steeringInjectionId?:string }
export function isReplyStreamCorrelation(value:unknown):value is ReplyStreamCorrelation {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const v=value as Record<string,unknown>;
 return Object.keys(v).every(k=>['streamId','sourceId','runId','fence','steeringInjectionId'].includes(k))&&(v.steeringInjectionId===undefined||typeof v.steeringInjectionId==='string'&&v.steeringInjectionId.length>0&&v.steeringInjectionId.length<=512)&&['streamId','sourceId','runId'].every(k=>typeof v[k]==='string'&&v[k].length>0&&v[k].length<=512)&&Number.isSafeInteger(v.fence)&&Number(v.fence)>0;
}
/** Exact publication selected by an explicit native tool, never by generated prose. */
export type ReplyStreamPublication =
  | { kind: "message"; intent: "broadcast" | "direct_to_user" | "collaboration";
      recipientAgentIds?: string[]; documentTitle?: string; taskDelivery?: "final" | "blocked" }
  | { kind: "request_update"; requestId: string; updateKind: "completed" | "blocked" | "failed" };
export interface ReplyStreamArguments {
  steeringInjectionId?: string;
  publication?: ReplyStreamPublication;
  /** A short provider-authored acknowledgement; only eligible voice inputs accept it. */
  acknowledgement?: string;
}
/** Provisional, explicitly authorized call reply. Never a Communication or context source. */
export interface VoiceReplySnapshot {
  /** Missing means voice for existing persisted snapshots. */
  presentation?: "text" | "voice";
  purpose?: "answer" | "acknowledgement";
  publication?: ReplyStreamPublication;
  /** Canonical route selected by the host; never infer a Chat scope from text. */
  replyIntent?: "broadcast" | "direct_to_user" | "collaboration";
  recipientAgentIds?: string[];
  projectId: string; conversationId: string; agentId: string; messageId: string;
  runId: string; fence: number; streamId: string; itemId?: string; providerTurnId?: string;
  steeringInjectionId?: string;
  sequence: number; text: string;
  state: "open" | "streaming" | "completed" | "failed";
  acceptedAt: string; leasedAt?: string; runStartedAt?: string; firstTextAt?: string;
  completedAt?: string;
  /** Set only after the exact canonical publication is committed. */
  canonicalReplyEventId?: string;
  canonicalRequestUpdateId?: string;
  /** Host receipt clocks, never browser monotonic timestamps. */
  submittedAt?: string; firstModelTextAt?: string;
  firstSentenceAt?: string; firstSentencePublishedAt?: string;
  steeringSubmittedAt?: string; steeringAcknowledgedAt?: string;
  /** Memory authority changed; automatic canonical fallback must stay silent. */
  failureReason?: "context_changed";
}
/** Host-only invalidation hint, never memory content or an authority grant. */
export interface MemoryChangedEvent { type: "memory_changed"; projectId: string; scope: "project" | "chat" | "global"; generation?: number; conversationId?: string; runId?: string }
export interface VoiceReplyEvent { type: "voice_reply"; reply: VoiceReplySnapshot }
export interface VoiceReplyStatus {
  messageId: string; acceptedAt: string;
  runId?: string; leasedAt?: string; runStartedAt?: string; runStatus?: string;
  steeringSubmittedAt?: string; steeringAcknowledgedAt?: string;
  /** Exact canonical reply bound to this source obligation, including shared Runs. */
  canonicalReplyEventId?: string;
  recoveryState?: "recovering" | "recovered";
  memoryExposure?: { state: "disabled" | "pending" | "valid" | "invalid"; runId?: string; sessionResetSeq?: number; projectGeneration?: number; globalGeneration?: number };
  reply?: VoiceReplySnapshot;
}

/** Live scoped updates are cumulative on connect and may append to a known sequence. */
export type TextReplyFrame = VoiceReplyStatus & { appendAfter?: number };
