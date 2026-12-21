import { PocketPlayer, type PocketSource } from "./pocketPlayer";
import type { SpeechPreferencesDto } from "@ponderosa/core";
import { abandonPageCapture, ownsPageCapture } from "./captureCoordinator";
import { monitorSpeechSurfaceAccessibility } from "./speechSurfaceAccessibility";

export type PlaybackStatus = "idle" | "loading" | "speaking" | "paused" | "gesture" | "stopped" | "error";
interface Snapshot { ownerId?: string; status: PlaybackStatus; error?: string; lastPhraseEndedAt?: number; completedPhrases?: number }
interface Owner {
  id: string;
  utterance?: SpeechSynthesisUtterance;
  pocket?: PocketPlayer;
  pump?: () => Promise<void>;
  cleanup?: () => void;
  startTimer?: ReturnType<typeof setTimeout>;
  started?: boolean;
  audioUsed?: boolean;
  queue?: string[];
  finished?: boolean;
  checking?: boolean;
  captureOwner?: object;
  lastPhraseEndedAt?: number;
}
let active: Owner | undefined;
let snapshot: Snapshot = { status: "idle" };
const listeners = new Set<() => void>();
const publish = (next: Snapshot) => { snapshot = next; for (const listener of listeners) listener(); };
export const subscribeSpeech = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const speechSnapshot = () => snapshot;
export const speechSharesCapture = (owner: object): boolean => active?.captureOwner === owner && ownsPageCapture(owner);

function release(owner: Owner): boolean {
  let failed = false;
  const wasActive = active === owner;
  if (wasActive) active = undefined;
  clearTimeout(owner.startTimer);
  owner.pocket?.stop();
  if (owner.queue) owner.queue.length = 0;
  try { owner.cleanup?.(); } catch { /* Ownership is already fenced. */ }
  if (owner.utterance) {
    owner.utterance.onend = null; owner.utterance.onerror = null; owner.utterance.onstart = null;

  }
  try { if (wasActive && owner.audioUsed) window.speechSynthesis.cancel(); } catch { failed = true; }
  return failed;
}
export function stopSpeech(ownerId?: string): boolean {
  if (!active || (ownerId && active.id !== ownerId)) return true;
  const owner = active;
  if(owner.started&&(owner.utterance || owner.pocket))owner.lastPhraseEndedAt=Date.now();
  const failed = release(owner);
  publish({ ownerId: owner.id, status: "stopped", lastPhraseEndedAt: owner.lastPhraseEndedAt, ...(failed ? { error: "Browser audio cleanup could not be confirmed. Check browser audio controls." } : {}) });
  return !failed;
}
export function releaseSpeechSurface(ownerId: string): void {
  if (active?.id === ownerId) stopSpeech(ownerId);
}
export function pauseSpeech(): void {
  const owner = active;
  if (!owner) return;
  clearTimeout(owner.startTimer);
  try {
    owner.pocket?.pause();
    if (owner.utterance) window.speechSynthesis.pause();
    if (active === owner) publish({ ...snapshot, status: "paused" });
  } catch { fail(owner); }
}
export async function resumeSpeech(): Promise<void> {
  const owner = active;
  if (!owner) return;
  try {
    owner.pocket?.resume();
    if (owner.utterance) window.speechSynthesis.resume();
    if (active === owner) {
      if (!owner.started && !owner.pocket) owner.startTimer = setTimeout(() => fail(owner), 3_000);
      publish({ ...snapshot, status: owner.started ? "speaking" : "loading" });
      void owner.pump?.();
    }
  } catch { fail(owner); }
}
function fail(owner: Owner): void {
  if (active !== owner) return;
  try { release(owner); } finally { publish({ ownerId: owner.id, status: "error", error: "The browser could not read this message aloud." }); }
}
export function primeSpeechFromUserGesture(): void {
  if (active) return;
  try {
    const utterance = new SpeechSynthesisUtterance(" ");
    utterance.volume = 0;
    window.speechSynthesis.speak(utterance);
  } catch { /* Playback can still be requested from the transcript. */ }
}
export interface SpeechQueue { append(text: string): boolean; finish(): void; stop(): void; skipUnstarted?(): void }
/** One owner across all phrases, including gaps; capture never resumes between them. */
export function startSpeechQueue(id: string, preferences: SpeechPreferencesDto, surface: () => HTMLElement | null, onComplete?: () => void, onStart?: (text: string) => void, beforePhrase?: () => Promise<boolean | "skip">, onSkipped?: () => void, captureOwner?: object, canSkipAudioError?: () => boolean, pocketSource?: (text: string) => PocketSource | undefined): SpeechQueue {
  if (captureOwner && !ownsPageCapture(captureOwner)) return { append: () => false, finish() {}, stop() {} };
  abandonPageCapture(captureOwner); stopSpeech();
  if (active) return { append: () => false, finish() {}, stop() {} };
  const owner: Owner = { id, queue: [], finished: false, captureOwner };
  active = owner; publish({ ownerId: id, status: "loading" });
  const pump = async () => {
    if (active !== owner || owner.utterance || owner.checking || snapshot.status === "paused" || snapshot.status === "gesture") return;
    if (captureOwner && !ownsPageCapture(captureOwner)) { stopSpeech(id); return; }
    const text = owner.queue!.shift();
    if (!text) {
      if (owner.finished) {
        if (owner.pocket) { try { await owner.pocket.drain(); } catch { return; } }
        if (active !== owner) return;
        const settled = stopSpeech(id);
        if (settled) onComplete?.();
      }
      else publish({ ownerId: id, status: "loading",lastPhraseEndedAt:owner.lastPhraseEndedAt });
      return;
    }
    let optional = false;
    const audioFailed = () => {
      if (active !== owner) return;
      if (!optional) { fail(owner); return; }
      clearTimeout(owner.startTimer);
      if (owner.utterance) {
        owner.utterance.onstart = null; owner.utterance.onend = null; owner.utterance.onerror = null;
        owner.utterance = undefined;
        try { window.speechSynthesis.cancel(); } catch { fail(owner); return; }
      }
      if (!owner.started) onSkipped?.();
      owner.started = false;
      void pump();
    };
    try {
      if (beforePhrase) {
        owner.checking = true;
        let permitted: boolean | "skip" = false;
        try { permitted = await beforePhrase(); } finally { owner.checking = false; }
        // A stopped/replaced owner never gains authority from a delayed response.
        if (active !== owner) return;
        if (captureOwner && !ownsPageCapture(captureOwner)) { stopSpeech(id); return; }
        if (permitted === "skip") { onSkipped?.(); void pump(); return; }
        if (!permitted) { fail(owner); return; }
      }
      if (active !== owner) return;
      optional = canSkipAudioError?.() ?? false;
      if (pocketSource) {
        const source = pocketSource(text);
        if (!source) throw new Error("The authorized Pocket speech source is unavailable.");
        const player = owner.pocket ??= new PocketPlayer();
        owner.checking = true;
        try {
          await player.play(source, preferences.speed, () => {
            if (active !== owner) return;
            owner.started = true; onStart?.(text);
            if (speechSnapshot().status !== "paused") publish({ ownerId: id, status: "speaking" });
          }, () => {
            if (active === owner) publish({ ownerId: id, status: "gesture" });
          });
        } catch (error) {
          if (active === owner) {
            const completedPhrases = player.completedPhrases;
            release(owner);
            publish({ ownerId: id, status: "error", completedPhrases,
              error: error instanceof Error ? error.message : "Pocket audio was interrupted." });
          }
          return;
        } finally { owner.checking = false; }
        if (active !== owner) return;
        owner.lastPhraseEndedAt = Date.now();
        if (source.kind !== "call") {
          owner.started = false;
          publish({ ownerId: id, status: "loading", lastPhraseEndedAt: owner.lastPhraseEndedAt });
        }
        void pump();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text); owner.utterance = utterance; owner.started = false; owner.audioUsed = true;
      utterance.lang = navigator.language || "en-US"; utterance.rate = preferences.speed;
      const current = () => active === owner && owner.utterance === utterance;
      utterance.onstart = () => { if (!current()) return; owner.started = true; clearTimeout(owner.startTimer); onStart?.(text); if (current() && snapshot.status !== "paused") publish({ ownerId: id, status: "speaking" }); };
      utterance.onend = () => {
        if (!current()) return;
        if (!owner.started) { audioFailed(); return; }
        clearTimeout(owner.startTimer);
        utterance.onstart = null; utterance.onend = null; utterance.onerror = null;
        owner.lastPhraseEndedAt=Date.now();owner.utterance = undefined;owner.started=false;
        publish({ownerId:id,status:"loading",lastPhraseEndedAt:owner.lastPhraseEndedAt});pump();
      };
      utterance.onerror = () => { if (current()) audioFailed(); };
      owner.startTimer = setTimeout(audioFailed, 3_000);
      if (!current()) return;
      // cancel() preserves the browser paused state across owners.
      if (window.speechSynthesis.paused) window.speechSynthesis.resume();
      if (!current()) return;
      window.speechSynthesis.speak(utterance);
    } catch { audioFailed(); }
  };
  owner.pump = pump;
  try { if (active === owner) owner.cleanup = monitorSpeechSurfaceAccessibility(surface, () => stopSpeech(id)); } catch { fail(owner); }
  return {
    append(text) {
      if (active !== owner || owner.finished || !text.trim()) return false;
      if (owner.queue!.length >= 64) { fail(owner); return false; }
      owner.queue!.push(text); pump(); return active === owner;
    },
    skipUnstarted() {
      const utterance = owner.utterance;
      if (active !== owner || !utterance || owner.started) return;
      clearTimeout(owner.startTimer);
      owner.utterance = undefined;
      utterance.onstart = null; utterance.onend = null; utterance.onerror = null;
      try { window.speechSynthesis.cancel(); } catch { fail(owner); return; }
      onSkipped?.();
      void pump();
    },
    finish() { if (active === owner) { owner.finished = true; pump(); } },
    stop() { if (active === owner) stopSpeech(id); },
  };
}
export function startSpeech(id: string, text: string, preferences: SpeechPreferencesDto, surface: () => HTMLElement | null, onComplete?: () => void, onStart?: () => void, captureOwner?: object): void {
  const queue = startSpeechQueue(id, preferences, surface, onComplete, onStart, undefined, undefined, captureOwner);
  queue.append(text); queue.finish();
}

export function startPocketSpeech(id: string, source: PocketSource, preferences: SpeechPreferencesDto,
  surface: () => HTMLElement | null, onComplete?: () => void, onStart?: () => void, captureOwner?: object): void {
  const queue = startSpeechQueue(id, preferences, surface, onComplete, onStart, undefined, undefined,
    captureOwner, undefined, () => source);
  queue.append("Pocket speech");
  queue.finish();
}
