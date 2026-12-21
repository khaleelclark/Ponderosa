import { canonicalizeProviderText, voicePlainPrefix, voiceSentenceBoundary, LONG_TEXT_MAX_UTF8_BYTES, INLINE_TEXT_MAX_CODE_POINTS, utf8ByteLength, type AgentEvent, type VoiceReplySnapshot } from "@ponderosa/core";

/** The tool chooses the reply route before any candidate bytes can be exposed.
 * Candidate events alone never authorize publication. State belongs to one ActiveRun. */
export class VoiceReplyStream {
  readonly snapshot: VoiceReplySnapshot;
  private completeText?: string;
  private emittedLength = 0;
  private items = 0;
  private broken = false;
  private acknowledged = false;
  private rawText = "";
  private textPreviewFrozen = false;
  private firstSentenceEnd = 0;
  private firstSentenceConfirmed = false;
  constructor(initial: VoiceReplySnapshot, private readonly steeringIds: readonly string[] = [], private readonly authorizingOperationId?: string, private readonly acknowledgementText?: string) { this.snapshot = initial; }
  receiptAccepted(): boolean { return this.acknowledged && !this.broken; }
  matchesAuthorization(operationId: string | undefined, acknowledgement: string | undefined): boolean {
    return this.authorizingOperationId === operationId && this.acknowledgementText === acknowledgement;
  }
  authorizationResult(): { authorized: true; streamId: string; operationId?: string; instruction: string } | { authorized: false; error: string } {
    if (this.broken) return { authorized: false, error: "reply stream authority invalidated; use ordinary ponderosa_message" };
    return { authorized: true, streamId: this.snapshot.streamId,
      ...(this.authorizingOperationId ? { operationId: this.authorizingOperationId } : {}),
      instruction: this.snapshot.purpose === "acknowledgement"
        ? "The host will expose only the exact acknowledgement text after this native tool receipt is observed. Continue the actual workflow now. This is provisional speech, not a final Communication or Request result. Finish work, then authorize a separate final voice answer or publish through the ordinary canonical route. Do not repeat the acknowledgement."
        : "Write one final answer now. Its explicitly authorized bytes will stream only to the selected destination. Successful completion invokes the selected canonical message or Request-update publication API. Do not publish a duplicate or call any other tool. Missing phase/deltas use completed-text fallback." };
  }
  observeWork(event: AgentEvent, now = new Date().toISOString()): boolean {
    if (this.broken) return false;
    // Only the exact operation that armed this stream and its successful acknowledgement
    // are exempt. Tool names/suffixes and arbitrary result prose confer no exemption.
    if (event.type === "tool_call" && event.id === this.authorizingOperationId && event.name === (this.snapshot.presentation === "text" ? "ponderosa_reply_stream" : "ponderosa_voice_reply")) return false;
    if (event.type === "tool_result" && this.authorizingOperationId !== undefined &&
        (event.id === this.authorizingOperationId || event.voiceReplyOperationId === this.authorizingOperationId) && event.isError === false &&
        event.voiceReplyStreamId === this.snapshot.streamId) {
      if(this.acknowledged)return false;
      this.acknowledged = true;
      if(this.snapshot.purpose === "acknowledgement" && this.acknowledgementText){
        Object.assign(this.snapshot,{text:this.acknowledgementText,state:"streaming",firstTextAt:now,
          itemId:this.authorizingOperationId,providerTurnId:this.snapshot.runId});
        this.snapshot.sequence++;return true;
      }
      return false;
    }
    if(this.snapshot.purpose === "acknowledgement"){
      const authorizingResult=event.type === "tool_result" && this.authorizingOperationId !== undefined &&
        (event.id === this.authorizingOperationId || event.voiceReplyOperationId === this.authorizingOperationId);
      return (event.type === "error" || authorizingResult) && this.invalidate();
    }
    return ["work_start", "command", "file_change", "tool_call", "tool_result", "error"].includes(event.type) && this.invalidate();
  }
  accept(event: Extract<AgentEvent, { type: "response_text" }>, now: string, publishingAt = now): boolean {
    const s = this.snapshot;
    if (this.snapshot.purpose === "acknowledgement" || event.phase === "commentary" || this.broken) return false;
    if (!this.acknowledged) return this.invalidate();
    if (event.kind === "start") {
      if (++this.items !== 1) { this.invalidate(); return true; }
      s.itemId = event.itemId; s.providerTurnId = event.providerTurnId;
    }
    if (s.itemId !== event.itemId || s.providerTurnId !== event.providerTurnId) return false;
    if (s.presentation === "text") return this.acceptTextPreview(event, now);
    if (event.kind === "delta") {
      if (s.state === "failed") return false;
      if (this.completeText !== undefined) return false;
      if (this.rawText.length + event.text.length > 10_000) { this.failTransport(); return true; }
      // Unknown phase cannot start speech; its completed snapshot is the fallback.
      if (event.phase !== "final_answer") return false;
      this.rawText += event.text;
      const text = canonicalizeProviderText(this.rawText, this.steeringIds).trimStart();
      if (text && !s.firstTextAt) s.firstTextAt = now;
      const plain = this.firstSentenceConfirmed ? "" : voicePlainPrefix(text);
      const sentence = voiceSentenceBoundary(plain);
      const candidate = sentence || (plain.length === text.length ? voiceSentenceBoundary(plain, true) : 0);
      const firstSentenceReady = Boolean(sentence && !this.firstSentenceConfirmed);
      if (!firstSentenceReady && text.length - this.emittedLength < 80 && !/[.!?;]["”']?\s*$/u.test(text) && this.emittedLength) return false;
      // Terminal punctuation is a candidate until a later token confirms it.
      // An extending decimal or abbreviation must not suppress the first actual boundary.
      if (!this.firstSentenceConfirmed) {
        if (candidate !== this.firstSentenceEnd) {
          s.firstSentenceAt = candidate ? now : undefined;
          s.firstSentencePublishedAt = candidate ? publishingAt : undefined;
          this.firstSentenceEnd = candidate;
        }
        this.firstSentenceConfirmed = Boolean(sentence);
      }
      s.text = text;
      s.state = "streaming";
    } else if (event.kind === "complete") {
      if (utf8ByteLength(event.text) > LONG_TEXT_MAX_UTF8_BYTES || !event.text.trim()) { this.invalidate(); return true; }
      this.completeText = canonicalizeProviderText(event.text, this.steeringIds).trim();
      if (!s.firstTextAt) s.firstTextAt = now;
      // Reconcile the authoritative completion; clients check any spoken prefix.
      if (s.state === "failed") return false; // Canonical fallback still owns the complete item.
      if (this.completeText.length > 10_000) { this.failTransport(); return true; }
      const plain = voicePlainPrefix(this.completeText);
      if (!this.firstSentenceConfirmed) {
        const boundary = voiceSentenceBoundary(plain, plain === this.completeText);
        if (boundary !== this.firstSentenceEnd) {
          s.firstSentenceAt = boundary ? now : undefined;
          s.firstSentencePublishedAt = boundary ? publishingAt : undefined;
        }
      }
      s.text = this.completeText;
    } else return false;
    if (s.sequence >= 255) { this.failTransport(); return true; }
    this.emittedLength = s.text.length; s.sequence++; return true;
  }
  private acceptTextPreview(event: Extract<AgentEvent, { type: "response_text" }>, now: string): boolean {
    if (this.completeText !== undefined || event.kind === "start") return false;
    if (event.kind === "complete") {
      if (utf8ByteLength(event.text) > LONG_TEXT_MAX_UTF8_BYTES) return this.invalidate();
      const final = canonicalizeProviderText(event.text, this.steeringIds).trim();
      if (!final || utf8ByteLength(final) > LONG_TEXT_MAX_UTF8_BYTES) return this.invalidate();
      this.completeText = final;
    }

    // Preview exhaustion is a presentation limit. Only the complete native
    // item supplies the canonical answer, and its authority can still be revoked.
    if (this.textPreviewFrozen || event.phase !== "final_answer") return false;
    const s = this.snapshot;
    let text: string;
    if (event.kind === "delta") {
      // Two UTF-16 units fit one code point. Bound retained raw input even
      // when normalization or leading whitespace produces a smaller preview.
      const remaining = INLINE_TEXT_MAX_CODE_POINTS * 2 - this.rawText.length;
      this.rawText += event.text.slice(0, remaining);
      const completeScalars = this.rawText.replace(/[\uD800-\uDBFF]$/u, "");
      text = canonicalizeProviderText(completeScalars, this.steeringIds).trimStart();
      this.textPreviewFrozen = event.text.length >= remaining;
    } else {
      text = this.completeText!;
    }
    let units = 0, points = 0;
    for (const point of text) {
      units += point.length;
      if (++points === INLINE_TEXT_MAX_CODE_POINTS) break;
    }
    this.textPreviewFrozen ||= points === INLINE_TEXT_MAX_CODE_POINTS;
    const capped = text.slice(0, units);
    if (!this.textPreviewFrozen && event.kind === "delta" && this.emittedLength &&
        text.length - this.emittedLength < 80 && !/[.!?;]["”']?\s*$/u.test(text)) return false;
    if (!capped || capped === s.text || s.sequence >= 255) return false;
    Object.assign(s, { text: capped, state: "streaming", firstTextAt: s.firstTextAt ?? now });
    this.emittedLength = capped.length;
    s.sequence++;
    if (s.sequence === 255 || this.textPreviewFrozen) {
      this.textPreviewFrozen = true;
      this.rawText = "";
    }
    return true;
  }
  private failTransport(): void { this.snapshot.state = "failed"; this.snapshot.sequence++; this.rawText = ""; }
  invalidate(reason?: "context_changed"): boolean {
    if (this.broken && (!reason || this.snapshot.failureReason === reason)) return false;
    this.broken = true; this.snapshot.state = "failed";
    if (reason) this.snapshot.failureReason = reason;
    this.snapshot.sequence++; return true;
  }
  finalText(): string | undefined { return this.broken ? undefined : this.completeText?.trim(); }
  complete(at: string, publication?: {eventId?:string;updateId?:string}): void { if (this.broken) return; if(publication?.eventId)this.snapshot.canonicalReplyEventId=publication.eventId;if(publication?.updateId)this.snapshot.canonicalRequestUpdateId=publication.updateId;this.snapshot.state = "completed"; this.snapshot.completedAt = at; this.snapshot.sequence++; }
}
