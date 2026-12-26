import type { EngineAuthStatus } from "@ponderosa/core";
import { projectProviderAuthStatus } from "./provider-success-projection.js";

export const AUTH_RETRY_BACKOFF_MS = 5_000;

interface CachedStatus {
  expiresAt: number;
  value?: EngineAuthStatus;
  pending?: Promise<EngineAuthStatus>;
  observationFenced?: true;
  error?: unknown;
  observedAt?: number;
  refreshAttempted?: boolean;
  lastKnown?: { authenticated: boolean; observedAt: number };
}

type PublishAuthProbe = (authenticated: boolean, billingMode?: EngineAuthStatus["billingMode"]) => void;

/**
 * Bounds expensive CLI-backed authentication probes and coalesces concurrent
 * readiness/API requests. A short TTL keeps login changes visible without
 * spawning a new CLI process for every health poll.
 */
export class EngineAuthStatusCache {
  private codexRechecks = 0;
  private readonly entries = new Map<string, CachedStatus>();
  private readonly authentication = new Map<string, { authenticated: boolean; billingMode?: EngineAuthStatus["billingMode"] }>();
  constructor(
    private readonly changed: (id: string) => void = () => {},
    private readonly prepareProbePublication?: (id: string) => PublishAuthProbe | undefined,
  ) {}

  get(id: string, load: () => Promise<EngineAuthStatus>): Promise<EngineAuthStatus> {
    return this.load(id, load);
  }

  refreshBeforeExpiry(id: string, load: () => Promise<EngineAuthStatus>): void {
    const current = this.entries.get(id);
    if (!current?.value?.authenticated || current.value.diagnosticFailure || current.refreshAttempted || current.pending) return;
    const remaining = current.expiresAt - Date.now();
    if (remaining > 0 && remaining <= 5_000) void this.load(id, load, true).catch(() => undefined);
  }

  private load(id: string, load: () => Promise<EngineAuthStatus>, proactive = false): Promise<EngineAuthStatus> {
    const current = this.entries.get(id);
    const now = Date.now();
    if (!proactive && current?.value && current.expiresAt > now) return Promise.resolve(current.value);
    if (current?.pending) return current.pending;
    if (current?.error && current.expiresAt > now) return Promise.reject(current.error);

    const lastKnown = current?.lastKnown;
    const entry: CachedStatus = proactive && current
      ? { ...current, refreshAttempted: true }
      : { expiresAt: now, ...(lastKnown ? { lastKnown } : {}) };
    const publishProbe = this.prepareProbePublication?.(id);
    const publish = (outcome?: EngineAuthStatus): void => {
      if (publishProbe) publishProbe(outcome?.authenticated === true && outcome.status !== "unknown", outcome?.billingMode);
      else this.changed(id);
    };
    const settleFenced = (): EngineAuthStatus => {
      this.entries.set(id, { expiresAt: 0, lastKnown });
      this.changed(id);
      return { status: "unknown", authenticated: false, reason: "probe_pending" };
    };
    const failed = (error: unknown): EngineAuthStatus => {
      if (entry.observationFenced) return settleFenced();
      if (this.entries.get(id) === entry) {
        const failedAt = Date.now();
        this.entries.set(id, entry.value && entry.expiresAt > failedAt
          ? { ...entry, pending: undefined }
          : { error, observedAt: failedAt, expiresAt: failedAt + AUTH_RETRY_BACKOFF_MS, lastKnown });
        publish();
      }
      throw error;
    };
    const pending = Promise.resolve().then(load).then(
      (rawValue) => {
        if (entry.observationFenced) return settleFenced();
        let value: EngineAuthStatus;
        try {
          value = projectProviderAuthStatus(rawValue);
        } catch (error) {
          return failed(error);
        }
        if (this.entries.get(id) === entry) {
          if (value.status === "unknown" && value.reason !== "cleanup_failed" && entry.value && entry.expiresAt > Date.now()) {
            this.entries.set(id, { ...entry, pending: undefined });
            publish(value);
            return value;
          }
          if (value.status !== "unknown") {
            const prior = this.authentication.get(id);
            if (!prior || prior.authenticated !== value.authenticated || prior.billingMode !== value.billingMode) {
              this.authentication.set(id, { authenticated: value.authenticated, billingMode: value.billingMode });
            }
          }
          const observedAt = Date.now();
          this.entries.set(id, { value, observedAt, expiresAt: observedAt + (value.status === "unknown" ? AUTH_RETRY_BACKOFF_MS : 30_000),
            ...(value.status === "unknown" ? lastKnown ? { lastKnown } : {} : { lastKnown: { authenticated: value.authenticated, observedAt } }) });
          publish(value);
        }
        return value;
      },
      failed,
    );
    entry.pending = pending;
    this.entries.set(id, entry);
    return pending;
  }

  /** Read promptly, retaining the shared probe/cleanup slot until settlement. */
  async read(id: string, load: () => Promise<EngineAuthStatus>, allowProbe = true): Promise<EngineAuthStatus> {
    if (!allowProbe) {
      const current = this.entries.get(id);
      return current?.value && current.expiresAt > Date.now() ? current.value
        : { authenticated: false, status: "unknown", reason: "probe_pending" };
    }
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([this.get(id, load), new Promise<EngineAuthStatus>(resolve => {
      timer = setTimeout(() => resolve({ authenticated: false, status: "unknown", reason: "probe_pending" }), 250);
    })]); } finally { if (timer) clearTimeout(timer); }
  }

  /** Read-only scheduling/read-model observation; never launches a probe. */
  snapshot(id: string): { billingMode?: EngineAuthStatus["billingMode"]; diagnosticFailure?:EngineAuthStatus["diagnosticFailure"]; state: "known" | "unknown"; reason?: EngineAuthStatus["reason"]; nextAttemptAt?: string; authenticated?: boolean; observedAt?: string; lastKnown?: { authenticated: boolean; observedAt: string } } {
    const current = this.entries.get(id);
    const now = Date.now();
    if (current?.value && current.value.status !== "unknown" && current.expiresAt > now) {
      return { state: "known", ...(current.value.billingMode ? { billingMode: current.value.billingMode } : {}), ...(current.value.diagnosticFailure?{diagnosticFailure:current.value.diagnosticFailure}:{}), authenticated: current.value.authenticated, observedAt: new Date(current.observedAt!).toISOString() };
    }
    const known = current?.lastKnown;
    return { state: "unknown", reason: current?.pending || !current || current.expiresAt === 0 ? "probe_pending" : current.value?.reason,
      ...(current && !current.pending && current.expiresAt > now ? { nextAttemptAt: new Date(current.expiresAt).toISOString() } : {}),
      ...(current?.observedAt ? { observedAt: new Date(current.observedAt).toISOString() } : {}), ...(known && now - known.observedAt <= 300_000
      ? { lastKnown: { authenticated: known.authenticated, observedAt: new Date(known.observedAt).toISOString() } } : {}) };
  }

  /** Fence an admitted Run on an observed authentication change, not diagnostic
   * cache expiry or a pending/failed refresh. This never authorizes new intake. */
  captureAuthentication(id: string): () => boolean {
    const initial = this.authentication.get(id);
    return () => this.authentication.get(id) === initial;
  }

  refresh(id: string, load: () => Promise<EngineAuthStatus>): Promise<EngineAuthStatus> {
    const current = this.entries.get(id);
    if (current) current.expiresAt = 0;
    return this.get(id, load);
  }

  codexAccountBoundary(): import("@ponderosa/core").CodexAccountBoundary {
    return { prepared: this.codexRechecks, current: () => this.codexRechecks };
  }

  recheck(id: string, load: () => Promise<EngineAuthStatus>): Promise<EngineAuthStatus> {
    if (id === "codex") this.codexRechecks++;
    const current = this.entries.get(id);
    // Collect a fresh result without expiring still-valid sign-in proof. The
    // Recheck caller receives the probe result itself, not the fallback.
    if (current?.value?.authenticated && !current.value.diagnosticFailure && current.expiresAt > Date.now()) {
      return this.load(id, load, true);
    }
    return this.refresh(id, load);
  }

  confirmDiagnosticExit(id: string, observedAt: string): boolean {
    const current = this.entries.get(id);
    if (!current?.value?.diagnosticFailure || current.pending || current.expiresAt <= Date.now() ||
        current.observedAt !== Date.parse(observedAt)) return false;
    const { diagnosticFailure: _resolved, ...value } = current.value;
    this.entries.set(id, { ...current, value });
    this.changed(id);
    return true;
  }

  /** Re-enable requires a new observation. A pre-enable diagnostic still
   * owns its slot until it settles, and its result cannot authorize intake. */
  resetObservation(id: string): void {
    const current = this.entries.get(id);
    if (!current) return;
    if (current.pending) {
      current.observationFenced = true;
      current.expiresAt = 0;
    } else {
      this.entries.set(id, { expiresAt: 0, lastKnown: current.lastKnown });
    }
  }

  invalidate(id: string): void {
    // Recheck cannot release a diagnostic/cleanup slot that is still owned.
    const current = this.entries.get(id);
    if (current?.pending) current.expiresAt = 0;
    else this.entries.delete(id);
    this.authentication.delete(id);
  }
}
