import { createClientId } from "../../clientId";
import { productApiPath } from "../../api/productScope";
import type { SpeechPreferencesDto } from "@ponderosa/core";

export type PocketSource = { kind: "preview" } |
  { kind: "message"; conversationId: string; messageId: string; agentId?: string; collaboration?: boolean; fromPhrase?: number } |
  { kind: "call"; conversationId: string; messageId: string; agentId: string; runId: string; text: string; purpose: "answer" | "acknowledgement" };

let context: AudioContext | undefined;
export function preparePocketFromGesture(): void {
  try {
    context ??= new AudioContext();
    if (context.state !== "running") void context.resume().catch(() => {});
  } catch { /* The visible Play control can request a new gesture. */ }
}
let warmRequestedAt = 0;
export function warmPocket(): void {
  if (Date.now() - warmRequestedAt < 5_000) return;
  warmRequestedAt = Date.now();
  void fetch(productApiPath("/api/speech/pocket/warm"), { method: "POST", cache: "no-store" }).catch(() => {});
}

export function usePocketVoice(preferences: SpeechPreferencesDto, available: boolean): boolean {
  return preferences.voice === "pocket-bria" || (preferences.voice === undefined && available);
}

export class PocketPlayer {
  private readonly abort = new AbortController();
  private readonly nodes = new Set<AudioBufferSourceNode>();
  private readonly marks: number[] = [];
  private next = 0;
  private heard = 0;
  private paused = false;
  private gestureRequired = false;
  private readonly playbackId = createClientId();
  private sequence = 0;
  private audio?: AudioContext;

  get completedPhrases(): number {
    while (this.marks.length && this.audio && this.marks[0]! <= this.audio.currentTime) {
      this.marks.shift();
      this.heard++;
    }
    return this.heard;
  }
  stop(): void {
    this.abort.abort();
    for (const source of this.nodes) { source.onended = null; try { source.stop(); } catch { /* Already ended. */ } source.disconnect(); }
    this.nodes.clear();
  }
  pause(): void {
    this.paused = true;
    if (this.audio) void this.audio.suspend().catch(() => {});
  }
  resume(): void {
    this.paused = false;
    preparePocketFromGesture();
  }
  private async wait(test: () => boolean): Promise<void> {
    while (!test()) {
      this.abort.signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    this.abort.signal.throwIfAborted();
  }

  async drain(): Promise<void> {
    if (this.audio) await this.wait(() => this.audio!.currentTime >= this.next);
    this.completedPhrases;
  }

  async play(source: PocketSource, rate: number, onStart: () => void, onGesture: () => void): Promise<void> {
    if (typeof AudioContext !== "function") throw new Error("Pocket audio is unavailable in this browser.");
    this.audio = context;
    const audio = this.audio;
    const signal = this.abort.signal;
    if (!audio || audio.state !== "running") {
      this.gestureRequired = true;
      onGesture();
      await this.wait(() => Boolean(context?.state === "running") && !this.paused);
    }
    const current = this.audio = context!;
    this.gestureRequired = false;
    const response = await fetch(productApiPath("/api/speech/pocket/play"), {
      method: "POST", signal, cache: "no-store",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...source, playbackId: this.playbackId, sequence: this.sequence++ }),
    });
    if (!response.ok || !response.body) {
      throw new Error(response.status === 429 ? "Pocket voice is busy. Try again shortly." : "Pocket voice could not play this reply.");
    }
    const reader = response.body.getReader();
    let bytes = new Uint8Array(0);
    let done = false;
    let onset: number | undefined;
    try {
      while (!done) {
        const received = await reader.read();
        signal.throwIfAborted();
        if (received.done) throw new Error("Pocket audio was interrupted.");
        const data = new Uint8Array(bytes.length + received.value.length);
        data.set(bytes); data.set(received.value, bytes.length);
        const view = new DataView(data.buffer);
        let offset = 0;
        while (offset + 4 <= data.length) {
          const size = view.getUint32(offset, true);
          if (size === 0xffffffff) { done = true; break; }
          if (size > 9600 || size % 2) throw new Error("Pocket audio was interrupted.");
          if (offset + 4 + size > data.length) break;
          offset += 4;
          if (!size) { this.marks.push(this.next); this.completedPhrases; continue; }
          await this.wait(() => !this.paused && this.next - current.currentTime < 2);
          if (current.state !== "running" && !this.gestureRequired) {
            this.gestureRequired = true;
            onGesture();
            await this.wait(() => current.state === "running");
            this.gestureRequired = false;
          }
          const buffer = current.createBuffer(1, size / 2, 24_000);
          const samples = buffer.getChannelData(0);
          for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(offset + i * 2, true) / 32768;
          const node = current.createBufferSource();
          node.buffer = buffer; node.playbackRate.value = rate;
          node.connect(current.destination);
          node.onended = () => { node.disconnect(); this.nodes.delete(node); };
          this.nodes.add(node);
          const start = Math.max(this.next, current.currentTime + .025);
          node.start(start);
          this.next = start + buffer.duration / rate;
          offset += size;
          if (onset === undefined) {
            onset = start;
            await this.wait(() => current.currentTime >= start);
            onStart();
          }
        }
        bytes = data.slice(offset);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (source.kind !== "call") await this.drain();
  }
}
