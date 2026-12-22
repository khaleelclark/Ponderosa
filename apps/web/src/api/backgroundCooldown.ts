const STORAGE_KEY = "ponderosa.background-retry-after.v1";
const MAX_COOLDOWN_MS = 5 * 60_000;
let localUntil = 0;
let foregroundUntil = 0;
// Tabs share the admission deadline, but resume at different offsets.
const resumeOffsetMs = 100 + Math.floor(Math.random() * 600);

export function prioritizeForegroundWork(now = Date.now()): void {
  foregroundUntil = now + 250;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 1_000;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1_000
    : Date.parse(value) - now;
  return Number.isFinite(delay)
    ? Math.max(1_000, Math.min(MAX_COOLDOWN_MS, Math.ceil(delay)))
    : 1_000;
}

function backgroundCooldownDeadline(): number {
  let sharedUntil = 0;
  try {
    sharedUntil = Number(globalThis.localStorage?.getItem(STORAGE_KEY) ?? 0);
  } catch {
    // Private browsing may disallow storage; this tab still honors its cooldown.
  }
  return Math.max(localUntil, Number.isFinite(sharedUntil) ? sharedUntil : 0);
}

export function backgroundCooldownRemaining(now = Date.now()): number {
  return Math.max(0, Math.min(MAX_COOLDOWN_MS, backgroundCooldownDeadline() - now));
}

export function noteBackgroundRateLimit(retryAfter: string | null, now = Date.now()): number {
  localUntil = Math.max(localUntil, now + backgroundCooldownRemaining(now), now + parseRetryAfter(retryAfter, now));
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, String(localUntil));
  } catch {
    // A single tab still observes its in-memory deadline.
  }
  return localUntil - now;
}

export async function waitForBackgroundCooldown(signal?: AbortSignal, yieldToForeground = true): Promise<void> {
  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const now = Date.now();
    const deadline = backgroundCooldownDeadline();
    const remaining = Math.max(
      Math.min(MAX_COOLDOWN_MS, deadline - now) + (deadline ? resumeOffsetMs : 0),
      yieldToForeground ? foregroundUntil - now : 0,
    );
    if (remaining <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, remaining);
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}
