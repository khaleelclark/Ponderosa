import { voicePlainPrefix, voiceSentenceBoundary, type VoiceReplySnapshot } from "@ponderosa/core";
import { speakableMessageText } from "./speechText.js";

/** Ordered cumulative snapshots make reconnect gaps repairable without token replay. */
export class VoicePhraseBuffer {
  private sequence = -1;
  private identity?: string;
  private text = "";
  private consumed = 0;
  private closed = false;
  private changedAt = 0;
  private startedOffset = 0;
  private queuedOffsets: number[] = [];
  started(): void { this.startedOffset = this.queuedOffsets.shift() ?? this.startedOffset; }
  discardQueued(): void { this.queuedOffsets.length = 0; this.consumed = this.startedOffset; }
  get spokenPrefix(): string { return this.text.slice(0, this.consumed); }
  accept(reply: VoiceReplySnapshot, now = performance.now()): string[] {
    if (reply.presentation === "text") return [];
    if (this.closed || reply.sequence <= this.sequence) return [];
    const identity = JSON.stringify([reply.messageId, reply.agentId, reply.runId, reply.fence, reply.streamId, reply.itemId, reply.providerTurnId]);
    if (this.identity && this.identity !== identity) throw new Error("The response stream changed. Continue in Chat.");
    // The open snapshot has no item yet; only bind once actual text is qualified.
    if (!reply.itemId || !reply.text) return [];
    if (reply.text.length > 10_000 || !reply.text.startsWith(this.spokenPrefix)) throw new Error("The completed reply changed after speech. Read it in Chat.");
    this.identity = identity; this.sequence = reply.sequence;
    if (this.text !== reply.text) this.changedAt = now;
    this.text = reply.text;
    if (reply.state === "failed") { this.closed = true; return []; }
    return this.phrases(false);
  }
  flush(now = performance.now()): string[] { return this.closed ? [] : this.phrases(false, true, now - this.changedAt >= 300); }
  finish(canonicalText: string): string[] {
    if (!canonicalText.startsWith(this.spokenPrefix)) throw new Error("The canonical reply differs from the spoken response. Read it in Chat.");
    this.text = canonicalText;
    const phrases = this.phrases(true); this.closed = true; return phrases;
  }
  private phrases(final: boolean, timed = false, stable = false): string[] {
    const out: string[] = [];
    while (this.consumed < this.text.length) {
      const tail = this.text.slice(this.consumed);
      // An unresolved Markdown token cannot retroactively change a completed
      // plain sentence before it. Scan only that safe prefix.
      const plain = voicePlainPrefix(tail);
      let end = final ? tail.length : 0;
      if (!final) {
        // A trailing punctuation mark needs the existing stability window.
        end = voiceSentenceBoundary(plain, stable && plain.length === tail.length);
        if (!end && (plain.length >= 240 || timed && plain.length >= 80)) {
          const bounded = plain.slice(0, 240);
          const comma = bounded.lastIndexOf(", ");
          end = comma >= 60 ? comma + 1 : bounded.lastIndexOf(" ");
          if (end < 60) end = 0;
        }
      }
      if (!end) break;
      const raw = tail.slice(0, end);
      this.consumed += end;
      // Avoid reading fenced code and raw URLs; keep their actual content in Chat.
      const clean = speakableMessageText(raw.replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, " ").replace(/`[^`]*`/gu, " ")).replace(/https?:\/\/\S+/gu, "").replace(/\s+/gu, " ").trim();
      if (clean) { out.push(clean); this.queuedOffsets.push(this.consumed); }
      if (final) break;
    }
    return out;
  }
}
/** One accepted input, with a native-receipted acknowledgement before its answer. */
export class VoiceReplyBuffers {
  readonly answer = new VoicePhraseBuffer();
  readonly acknowledgement = new VoicePhraseBuffer();
  private scope?: string;
  private acknowledgementId?: string;
  private answerId?: string;
  private acknowledgementText?: string;
  private acknowledgementReceipt?: string;
  private acknowledgementSequence = -1;
  accept(reply: VoiceReplySnapshot): { purpose: "answer" | "acknowledgement"; phrases: string[] } {
    const purpose = reply.purpose ?? "answer";
    const scope = JSON.stringify([reply.projectId, reply.conversationId, reply.messageId, reply.agentId,
      reply.runId, reply.fence, reply.steeringInjectionId, reply.publication]);
    if (this.scope && this.scope !== scope) throw new Error("The response scope changed. Continue in Chat.");
    this.scope = scope;
    if (purpose === "acknowledgement") {
      if (this.acknowledgementId && this.acknowledgementId !== reply.streamId) throw new Error("The acknowledgement stream changed. Continue in Chat.");
      this.acknowledgementId = reply.streamId;
      // Late events from the old stream cannot replace the answer or replay speech.
      if (this.answerId || reply.sequence <= this.acknowledgementSequence) return { purpose, phrases: [] };
      this.acknowledgementSequence = reply.sequence;
      if (reply.state === "failed") throw new Error("The acknowledgement stopped. Continue in Chat.");
      if (reply.state === "open" || !reply.itemId || !reply.text) return { purpose, phrases: [] };
      const receipt = JSON.stringify([reply.itemId, reply.providerTurnId]);
      if (this.acknowledgementReceipt && this.acknowledgementReceipt !== receipt) throw new Error("The acknowledgement receipt changed. Continue in Chat.");
      this.acknowledgementReceipt = receipt;
      if (this.acknowledgementText !== undefined && this.acknowledgementText !== reply.text) throw new Error("The acknowledgement changed. Continue in Chat.");
      if (this.acknowledgementText !== undefined) return { purpose, phrases: [] };
      this.acknowledgementText = reply.text;
      // The receipt carries the complete provider-authored acknowledgement, not deltas.
      return { purpose, phrases: [...this.acknowledgement.accept(reply), ...this.acknowledgement.finish(reply.text)] };
    }
    if (this.answerId && this.answerId !== reply.streamId || this.acknowledgementId === reply.streamId)
      throw new Error("The answer stream changed. Continue in Chat.");
    this.answerId = reply.streamId;
    return { purpose, phrases: this.answer.accept(reply) };
  }
}
export interface VoiceTiming {
  acceptedAt?: string; runStartedAt?: string; leasedAt?: string; firstTextAt?: string; completedAt?: string;
  submittedAt?: string; firstModelTextAt?: string;
  firstSentenceAt?: string; firstSentencePublishedAt?: string;
  steeringSubmittedAt?: string; steeringAcknowledgedAt?: string;
  firstSentenceReceived?: number; authorizationWait?: number;
  acknowledgementReceived?: number; acknowledgementAudio?: number;
  captureRequested?: number; recognitionReady?: number; permissionMs?: number; speechEnded?: number; transcriptFinal?: number;
  settled?: number; firstPhraseStart?: number; firstSpeakable?: number; firstQueued?: number;
  firstReceived?: number; firstCommitted?: number; firstAudio?: number; sentObserved?: number; acceptedObserved?: number;
}
const paired = (a?: string, b?: string) => {
  const ms = a && b ? Date.parse(b) - Date.parse(a) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? `${Math.round(ms)} ms` : "unavailable";
};
/** Never subtract a browser monotonic clock from a server timestamp. */
export function voiceTimingText(t: VoiceTiming): string {
  const localPair = (start?: number) => start !== undefined && t.firstAudio !== undefined &&
    Number.isFinite(start) && Number.isFinite(t.firstAudio) && start <= t.firstAudio
    ? `${Math.round(t.firstAudio - start)} ms` : "unavailable";
  const local = localPair(t.firstCommitted);
  const receipt = localPair(t.firstReceived);
  const browserTotal = t.acceptedObserved !== undefined && t.firstAudio !== undefined ? `${Math.round(t.firstAudio - t.acceptedObserved)} ms` : "unavailable";
  const window = t.sentObserved !== undefined && t.acceptedObserved !== undefined && t.firstAudio !== undefined &&
    t.firstAudio >= t.acceptedObserved && t.acceptedObserved >= t.sentObserved
    ? `${Math.round(t.firstAudio - t.acceptedObserved)}–${Math.round(t.firstAudio - t.sentObserved)} ms` : "unavailable";
  const browserStage = (end?: number, start = t.firstReceived) => start !== undefined && end !== undefined && end >= start ? `${Math.round(end-start)} ms` : "unavailable";
  const permission = t.permissionMs===undefined?"unavailable":`${Math.round(t.permissionMs)} ms`;
  const intake = t.steeringSubmittedAt
    ? `acceptance → steering submission ${paired(t.acceptedAt, t.steeringSubmittedAt)} · steering submission → acknowledgement ${paired(t.steeringSubmittedAt, t.steeringAcknowledgedAt)}`
    : `acceptance → prompt submission ${paired(t.acceptedAt, t.submittedAt)}`;
  const timingSummary = [
    `Tap or capture request → recognition ready ${browserStage(t.recognitionReady, t.captureRequested ?? NaN)} · first-time permission window ${permission} · end of speech → final transcript ${browserStage(t.transcriptFinal, t.speechEnded ?? NaN)}`,
    `${t.transcriptFinal === undefined ? "Typed send" : "Final transcript"} → observed acceptance ${browserStage(t.acceptedObserved, t.transcriptFinal ?? t.sentObserved ?? NaN)} · ${intake}`,
    `Acceptance → first eligible answer text ${paired(t.acceptedAt, t.firstTextAt)} · first answer text → speakable sentence ${paired(t.firstTextAt, t.firstSentenceAt)} · sentence → published snapshot ${paired(t.firstSentenceAt, t.firstSentencePublishedAt)}`,
    `Sentence snapshot receipt → phrase ready ${browserStage(t.firstSpeakable, t.firstSentenceReceived ?? NaN)} · answer authorization wait ${t.authorizationWait === undefined ? "unavailable" : `${Math.round(t.authorizationWait)} ms`} · phrase ready → browser speech start ${browserStage(t.firstAudio, t.firstSpeakable ?? NaN)} · actual audible onset unavailable`,
    `Acknowledgement receipt → browser speech start ${browserStage(t.acknowledgementAudio, t.acknowledgementReceived ?? NaN)}`,
  ];
  const detail = t.steeringSubmittedAt
    ? "Run startup occurred separately from this steering turn"
    : `Acceptance → Run start ${paired(t.acceptedAt, t.runStartedAt)} · Run start → first reply text ${paired(t.runStartedAt, t.firstTextAt)}`;
  return `${timingSummary.join(". ")}. ${detail} · visible reply DOM commit → browser audio start ${local} · first reply text receipt → browser audio start ${receipt} · acceptance → canonical completion ${paired(t.acceptedAt, t.completedAt)}. Acceptance → browser audio start ${window} (HTTP acceptance window). Observed acceptance → browser audio start ${browserTotal}.`;
}
