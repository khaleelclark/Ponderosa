import type { StreamSubscription } from "./types.js";

const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 5_000;
// The server sends a heartbeat every five seconds. A half-open proxy response
// must not leave a mounted Chat silently stale forever.
const MAX_SILENCE_MS = 45_000;
const STABLE_CONNECTION_MS = 10_000;

interface ResilientEventSourceOptions {
  createSource(): EventSource;
  configure(source: EventSource, isCurrent: () => boolean): void;
  onOpen?(event: Event): void;
  onError?(event: Event): void;
  /** EventSource hides HTTP error headers. A bounded read-only probe can observe
   * a shared 429 Retry-After before reconnecting. */
  probeRateLimit?(signal: AbortSignal): Promise<void>;
  reconnectCooldownMs?(): number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxSilenceMs?: number;
}

/**
 * EventSource does not reconnect after every HTTP failure (notably a 502 from
 * the local reverse proxy while the daemon is restarting). Own the retry loop
 * so a transient startup window cannot leave a mounted tab stale forever.
 */
export function createResilientEventSource(
  options: ResilientEventSourceOptions,
): StreamSubscription {
  const initialDelay = Math.max(1, options.initialReconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS);
  const maxDelay = Math.max(initialDelay, options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS);
  const maxSilence = Math.max(1, options.maxSilenceMs ?? MAX_SILENCE_MS);
  let stopped = false;
  let source: EventSource | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectDelay = initialDelay;
  let openedAt: number | undefined;
  let probe: AbortController | undefined;
  const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
  const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

  const clearSilenceTimer = () => {
    if (silenceTimer) clearTimeout(silenceTimer);
    silenceTimer = undefined;
  };

  const disconnect = (current: EventSource, event: Event): void => {
    if (stopped || source !== current) return;
    clearSilenceTimer();
    source = undefined;
    current.close();
    options.onError?.(event);
    if (stopped) return;
    if (offline() || !options.probeRateLimit) {
      scheduleReconnect();
      return;
    }
    const request = new AbortController();
    probe = request;
    void options.probeRateLimit(request.signal).catch(() => undefined).then(() => {
      if (probe !== request) return;
      probe = undefined;
      scheduleReconnect();
    });
  };

  const scheduleReconnect = (): void => {
    if (stopped || source || probe || reconnectTimer || offline()) return;
    const delay = Math.max(reconnectDelay, options.reconnectCooldownMs?.() ?? 0);
    reconnectDelay = Math.min(reconnectDelay * 2, maxDelay);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  const noteActivity = (current: EventSource): void => {
    if (stopped || source !== current) return;
    clearSilenceTimer();
    if (!visible()) return;
    // Opening headers (or the initial heartbeat) is not proof of recovery.
    // A repeatedly opened-and-closed stream must retain its bounded backoff.
    if (openedAt !== undefined && Date.now() - openedAt >= STABLE_CONNECTION_MS) {
      reconnectDelay = initialDelay;
    }
    silenceTimer = setTimeout(() => disconnect(current, new Event("error")), maxSilence);
  };

  const connect = (): void => {
    if (stopped || source || offline()) return;
    if ((options.reconnectCooldownMs?.() ?? 0) > 0) {
      scheduleReconnect();
      return;
    }
    const nextSource = options.createSource();
    openedAt = undefined;
    source = nextSource;
    noteActivity(nextSource);
    nextSource.addEventListener("heartbeat", () => noteActivity(nextSource));
    nextSource.addEventListener("message", () => noteActivity(nextSource));
    nextSource.onopen = (event) => {
      if (stopped || source !== nextSource) return;
      openedAt = Date.now();
      noteActivity(nextSource);
      options.onOpen?.(event);
    };
    nextSource.onerror = (event) => disconnect(nextSource, event);
    options.configure(nextSource, () => !stopped && source === nextSource);
  };

  let wasVisible = visible();
  const resume = () => {
    const isVisible = visible();
    if (wasVisible === isVisible) return;
    wasVisible = isVisible;
    if (!isVisible) { clearSilenceTimer(); openedAt = undefined; return; }
    // Keep useful hidden streams running. On return, a new status/replay from
    // the saved cursor validates transport continuity instead of trusting a
    // socket that the OS may have suspended. The existing loop owns retries.
    if (source) disconnect(source, new Event("error"));
    else scheduleReconnect();
  };
  const wentOffline = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    probe?.abort();
    probe = undefined;
    if (source) disconnect(source, new Event("error"));
  };
  const wentOnline = () => scheduleReconnect();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", resume);
  if (typeof window !== "undefined") {
    window.addEventListener("offline", wentOffline);
    window.addEventListener("online", wentOnline);
  }

  connect();
  return {
    close() {
      stopped = true;
      clearSilenceTimer();
      probe?.abort();
      probe = undefined;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      source?.close();
      source = undefined;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", resume);
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", wentOffline);
        window.removeEventListener("online", wentOnline);
      }
    },
  };
}
