import { randomUUID } from "node:crypto";
import {
  type Adapter,
  type ProviderUsage,
  type ProviderCreditObservationDto,
  type ProviderUsageAccountIdentity,
  type ProviderUsageReadOptions,
  PROVIDER_CREDIT_AUTHORITY_MS,
  ProviderUsageReadError,
  PROVIDER_USAGE_FRESH_MS,
  type ProviderUsageFailureCode,
  type ProviderUsageFailureDto,
  type ProviderUsageStateDto,
  type RuntimeProcessHandle,
} from "@ponderosa/core";
import { projectProviderUsage } from "./provider-success-projection.js";
import { providerProcessHandleFacade } from "./provider-session-facade.js";

interface ProviderUsageCacheEntry {
  provider: string;
  accountKey: string;
  reading?: ProviderUsage;
  failure?: ProviderUsageFailureDto;
  authority?: ProviderUsageAuthority;
}

interface ProviderUsageAuthority {
  provider: string;
  controller: AbortController;
  processes: Set<RuntimeProcessHandle>;
  cleanupReported?: boolean;
}

interface ProviderUsageOperation {
  generation: number;
  authority: ProviderUsageAuthority;
  promise: Promise<void>;
  observedAccountKey?: string;
}

interface CreditAccountCheck {
  order: number;
  usageGeneration: number | undefined;
  accountGeneration: number;
  startedAt: number;
  result: Promise<ProviderUsageAccountIdentity | undefined>;
}

const FAILURE_MESSAGES: Record<ProviderUsageFailureCode, string> = {
  provider_not_installed: "This provider is not installed on the Ponderosa host.",
  provider_not_authenticated: "Sign in to this provider on the Ponderosa host.",
  provider_disabled: "This provider is disabled in Ponderosa settings.",
  usage_not_supported: "This installed provider version does not expose provider usage.",
  command_timeout: "Subscription usage retrieval timed out.",
  invalid_provider_response: "The provider returned an unrecognized usage response.",
  provider_rate_limited: "The provider rate-limited the usage request.",
  provider_temporarily_unavailable: "Subscription usage is temporarily unavailable.",
  server_environment_invalid: "The Ponderosa host environment cannot retrieve provider usage.",
  unknown_failure: "Subscription usage could not be retrieved.",
};

export interface ProviderUsageFailureEvent {
  event: "provider_usage_retrieval_failed";
  provider: string;
  failureCode: ProviderUsageFailureCode;
  durationMs: number;
  runtimeVersion: string;
  exitCode?: number;
  timedOut: boolean;
  cachedReturned: boolean;
  correlationId: string;
}

function failureDto(
  code: ProviderUsageFailureCode,
  metadata: {
    durationMs?: number;
    exitCode?: number;
    timedOut?: boolean;
    runtimeVersion?: string;
    correlationId?: string;
  } = {},
): ProviderUsageFailureDto {
  return {
    code,
    message: FAILURE_MESSAGES[code],
    correlationId: metadata.correlationId ?? randomUUID(),
    occurredAt: new Date().toISOString(),
    ...(metadata.durationMs === undefined ? {} : { durationMs: metadata.durationMs }),
    ...(metadata.exitCode === undefined ? {} : { exitCode: metadata.exitCode }),
    ...(metadata.timedOut === undefined ? {} : { timedOut: metadata.timedOut }),
    ...(metadata.runtimeVersion ? { runtimeVersion: metadata.runtimeVersion } : {}),
  };
}

function classifiedFailure(error: unknown, durationMs: number): ProviderUsageFailureDto {
  if (error instanceof ProviderUsageReadError) {
    return failureDto(error.code, { durationMs, ...error.metadata });
  }
  return failureDto("unknown_failure", { durationMs });
}

export interface ProviderUsageTarget {
  adapter: Adapter;
  displayName: string;
  enabled: boolean;
  authenticated: boolean;
  /** Cache key for providers without an account identity from the usage snapshot. */
  accountKey: string;
  /** Human account identity used only when the provider result omits one. */
  accountLabel?: string;
}

export class ProviderUsageCache {
  private readonly entries = new Map<string, ProviderUsageCacheEntry>();
  private readonly operations = new Map<string, ProviderUsageOperation>();
  private readonly activeAccounts = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly lastStartedAt = new Map<string, number>();
  private readonly liveAuthorities = new Set<ProviderUsageAuthority>();
  private readonly cleanupTimers = new Map<ProviderUsageAuthority, NodeJS.Timeout>();
  private readonly cleanupInFlight = new Map<ProviderUsageAuthority, Promise<void>>();
  private readonly identityChecks = new Set<Promise<ProviderUsageAccountIdentity | undefined>>();
  private creditCheck?: CreditAccountCheck;
  private creditAccountGeneration = 0;
  private readonly creditObservationScope = randomUUID();
  private creditObservationOrder = 0;
  private latestCreditProof = 0;
  private revokedCreditThrough = 0;
  private creditsExposed = false;
  private closed = false;

  constructor(
    private readonly cwd: string,
    private readonly staleMs = PROVIDER_USAGE_FRESH_MS,
    private readonly timeoutMs = 15_000,
    private readonly registerProcess?: (handle: RuntimeProcessHandle, providerId: string) => void,
    private readonly reportFailure?: (event: ProviderUsageFailureEvent) => void,
    private readonly reportCreditInvalidation?: (through: ProviderCreditObservationDto) => void,
  ) {}

  async read(
    target: ProviderUsageTarget,
    refresh: "none" | "stale" | "force" = "none",
  ): Promise<ProviderUsageStateDto> {
    if (refresh !== "none") this.refresh(target, refresh === "force");
    const key = target.adapter.id;
    const entry = this.activeEntry(key);
    if (key !== "codex" || !entry?.reading?.credits || !target.adapter.readProviderUsageAccountIdentity
      || !target.enabled || !target.authenticated || this.closed || this.operations.has(key)) {
      return this.state(target);
    }

    const check = this.checkCreditAccount(target);
    const identity = await check.result;
    if (this.closed || check.accountGeneration !== this.creditAccountGeneration
      || check.order <= this.revokedCreditThrough
      || check.usageGeneration !== this.generations.get(key) || entry !== this.activeEntry(key)) {
      return this.state(target);
    }
    if (identity?.fingerprint !== entry.accountKey || Date.now() - check.startedAt >= PROVIDER_CREDIT_AUTHORITY_MS) {
      this.invalidateCreditAuthority();
      return this.state(target);
    }
    this.creditsExposed = true;
    this.latestCreditProof = Math.max(this.latestCreditProof, check.order);
    return this.state(target, { accountKey: entry.accountKey, verifiedAt: check.startedAt, order: check.order });
  }

  private checkCreditAccount(target: ProviderUsageTarget): CreditAccountCheck {
    const usageGeneration = this.generations.get(target.adapter.id);
    const accountGeneration = this.creditAccountGeneration;
    const pending = this.creditCheck;
    if (pending && pending.order > this.revokedCreditThrough
      && pending.usageGeneration === usageGeneration && pending.accountGeneration === accountGeneration) {
      return pending;
    }

    // Share only an in-flight observation. A later request must check the
    // account again even while the cached quota itself is still fresh.
    const startedAt = Date.now();
    const order = ++this.creditObservationOrder;
    const result = this.readAccountIdentity(target, () =>
      usageGeneration === this.generations.get(target.adapter.id) && accountGeneration === this.creditAccountGeneration
      && order > this.revokedCreditThrough);
    const check = { order, usageGeneration, accountGeneration, startedAt, result };
    this.creditCheck = check;
    this.identityChecks.add(result);
    const settled = () => {
      this.identityChecks.delete(result);
      if (this.creditCheck === check) this.creditCheck = undefined;
    };
    void result.then(settled, settled);
    return check;
  }

  /** Revoke observations started no later than the authentication probe. */
  captureCreditRevocation(): (publish?: boolean) => boolean {
    const generation = this.creditAccountGeneration;
    const order = ++this.creditObservationOrder;
    return (publish = true) => {
      if (this.closed || generation !== this.creditAccountGeneration || order <= this.revokedCreditThrough) return false;
      this.revokedCreditThrough = order;
      return this.latestCreditProof <= order && this.clearExposedCredits(publish);
    };
  }

  creditRevocationCursor(): ProviderCreditObservationDto {
    return { scope: this.creditObservationScope, order: this.revokedCreditThrough };
  }

  invalidateCreditAuthority(publish = true): boolean {
    this.creditAccountGeneration++;
    this.revokedCreditThrough = this.creditObservationOrder;
    return this.clearExposedCredits(publish);
  }

  private clearExposedCredits(publish = true): boolean {
    if (!this.creditsExposed) return false;
    this.creditsExposed = false;
    this.revokedCreditThrough = Math.max(this.revokedCreditThrough, this.latestCreditProof);
    if (publish) this.reportCreditInvalidation?.(this.creditRevocationCursor());
    return true;
  }

  private state(
    target: ProviderUsageTarget,
    verifiedAccount?: { accountKey: string; verifiedAt: number; order: number },
  ): ProviderUsageStateDto {
    const staticFailureCode: ProviderUsageFailureCode | undefined = !target.enabled
      ? "provider_disabled"
      : !target.authenticated
      ? "provider_not_authenticated"
      : !target.adapter.readProviderUsage && !target.adapter.readProviderUsageSnapshot
      ? "usage_not_supported"
      : undefined;
    const key = target.adapter.id;
    const operation = this.operations.get(key);
    const base = {
      provider: target.adapter.id,
      displayName: target.displayName,
      authenticated: target.authenticated,
      refreshing: Boolean(operation),
    };
    if (staticFailureCode) {
      return {
        ...base,
        refreshing: false,
        status: "unavailable",
        failure: failureDto(staticFailureCode),
      };
    }
    const entry = target.adapter.readProviderUsageSnapshot
      ? operation && !operation.observedAccountKey
        ? undefined
        : this.activeEntry(target.adapter.id)
      : this.entryFor(target);
    let invalidReading = false;
    let projectedReading: ProviderUsage | undefined;
    if (entry?.reading) {
      try {
        projectedReading = projectProviderUsage(entry.reading, target.adapter.id);
        if (key === "codex" && projectedReading.credits
          && verifiedAccount?.accountKey !== entry.accountKey) {
          delete projectedReading.credits;
          delete projectedReading.rateLimitReachedType;
          delete projectedReading.accountLabel;
        }
      } catch {
        invalidReading = true;
      }
    }
    if (invalidReading && entry) {
      entry.failure = failureDto("invalid_provider_response");
    }
    const data = projectedReading
      ? {
          ...projectedReading,
          ...(!projectedReading.accountLabel && target.accountLabel
            ? { accountLabel: target.accountLabel }
            : {}),
        }
      : undefined;
    const creditProof = data?.credits && verifiedAccount ? {
      creditsVerifiedAt: verifiedAccount.verifiedAt,
      creditsObservation: { scope: this.creditObservationScope, order: verifiedAccount.order },
    } : {};
    if (data && entry?.failure) {
      return {
        ...base,
        ...creditProof,
        status: "stale",
        data: { ...data, stale: true },
        retrievedAt: data.fetchedAt,
        failure: entry.failure,
      };
    }
    if (data) {
      return {
        ...base,
        ...creditProof,
        status: "fresh", data, retrievedAt: data.fetchedAt,
      };
    }
    if (!entry?.failure) return { ...base, status: "loading" };
    return {
      ...base,
      status: "unavailable",
      failure: entry.failure,
    };
  }

  /** Start a refresh without waiting. Automatic callers respect the
   * five-minute floor; explicit manual refreshes may bypass it. */
  refresh(target: ProviderUsageTarget, force = false): void {
    if (
      this.closed
      || !target.enabled
      || !target.authenticated
      || (!target.adapter.readProviderUsage && !target.adapter.readProviderUsageSnapshot)
    ) return;
    const key = target.adapter.id;
    const existing = this.operations.get(key);
    // Manual refresh bypasses the freshness floor, not the single-flight
    // contract. Every concurrent caller joins the authoritative operation.
    if (existing) return;
    if (!force && !this.isStale(key)) return;

    const authority = this.openAuthority(key);
    this.lastStartedAt.set(key, Date.now());
    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    const creditAccountGeneration = this.creditAccountGeneration;
    const creditObservationOrder = key === "codex" ? ++this.creditObservationOrder : 0;
    const startedAt = Date.now();
    let observedIdentity: { fingerprint: string; accountLabel?: string } | undefined;
    const observeIdentity = (
      identity: { fingerprint: string; accountLabel?: string } | undefined,
    ): void => {
      if (
        this.generations.get(key) !== generation
        || this.operations.get(key)?.generation !== generation
      ) return;
      if (key === "codex" && identity?.fingerprint !== this.activeAccounts.get(key)) {
        this.clearExposedCredits();
      }
      const currentOperation = this.operations.get(key);
      if (!identity) {
        observedIdentity = undefined;
        if (currentOperation) currentOperation.observedAccountKey = undefined;
        this.bindAccount(key, target.accountKey);
        this.entryForAccount(key, target.accountKey);
        this.activeAccounts.set(key, target.accountKey);
        return;
      }
      observedIdentity = identity;
      if (currentOperation) currentOperation.observedAccountKey = identity.fingerprint;
      this.bindAccount(key, identity.fingerprint);
      this.entryForAccount(key, identity.fingerprint);
      this.activeAccounts.set(key, identity.fingerprint);
    };
    const operation = Promise.resolve()
      .then(async () => {
        const options = {
          ...this.readOptions(authority, () => this.generations.get(key) === generation),
          onAccountIdentity: observeIdentity,
        };
        if (target.adapter.readProviderUsageSnapshot) {
          return target.adapter.readProviderUsageSnapshot(options);
        }
        return {
          identity: {
            fingerprint: target.accountKey,
            ...(target.accountLabel ? { accountLabel: target.accountLabel } : {}),
          },
          usage: await target.adapter.readProviderUsage!(options),
        };
      })
      .then(({ identity, usage }) => {
        if (
          this.generations.get(key) !== generation
          || this.operations.get(key)?.generation !== generation
        ) return;
        observeIdentity(identity);
        const committedEntry = this.entryForAccount(key, identity.fingerprint);
        committedEntry.authority = authority;
        this.activeAccounts.set(key, identity.fingerprint);
        const reading = usage;
        const projected = projectProviderUsage(reading, target.adapter.id);
        if (key === "codex" && (creditAccountGeneration !== this.creditAccountGeneration
          || creditObservationOrder <= this.revokedCreditThrough)) {
          delete projected.credits;
          delete projected.rateLimitReachedType;
        }
        committedEntry.reading = {
          ...projected,
          ...(!projected.accountLabel && identity.accountLabel
            ? { accountLabel: identity.accountLabel }
            : {}),
        };
        committedEntry.failure = undefined;
      })
      .catch((error: unknown) => {
        if (
          !this.closed
          && this.generations.get(key) === generation
          && this.operations.get(key)?.generation === generation
        ) {
          const durationMs = Date.now() - startedAt;
          const failure = classifiedFailure(error, durationMs);
          if (target.adapter.readProviderUsageSnapshot && !observedIdentity) {
            // If account ownership could not be established, fence the prior
            // provider-owned reading instead of risking cross-account reuse.
            this.bindAccount(key, target.accountKey);
            this.entryForAccount(key, target.accountKey);
            this.activeAccounts.set(key, target.accountKey);
            if (key === "codex") this.clearExposedCredits();
          }
          const failedEntry = observedIdentity
            ? this.entryForAccount(key, observedIdentity.fingerprint)
            : this.activeEntry(key) ?? this.entryFor(target);
          failedEntry.failure = failure;
          this.reportFailure?.({
            event: "provider_usage_retrieval_failed",
            provider: target.adapter.id,
            failureCode: failure.code,
            durationMs,
            runtimeVersion: failure.runtimeVersion ?? "unknown",
            ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
            timedOut: failure.timedOut ?? false,
            cachedReturned: Boolean(failedEntry.reading),
            correlationId: failure.correlationId,
          });
        }
      })
      .finally(async () => {
        authority.controller.abort();
        await this.cleanupAuthority(authority, true, startedAt);
        for (const cachedEntry of this.entries.values()) {
          if (cachedEntry.authority === authority && !authority.processes.size) {
            cachedEntry.authority = undefined;
          }
        }
        if (this.operations.get(key)?.promise === operation) this.operations.delete(key);
      });
    this.operations.set(key, { generation, authority, promise: operation });
  }

  bindAccount(provider: string, accountKey: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.provider === provider && entry.accountKey !== accountKey) {
        entry.authority?.controller.abort();
        this.entries.delete(key);
      }
    }
  }

  invalidateUnavailable(provider: string): void {
    if (provider === "codex") this.invalidateCreditAuthority();
    for (const [key, entry] of this.entries) {
      if (entry.provider === provider) {
        entry.authority?.controller.abort();
        this.entries.delete(key);
      }
    }
    const operation = this.operations.get(provider);
    operation?.authority.controller.abort();
    this.activeAccounts.delete(provider);
    this.lastStartedAt.delete(provider);
    this.generations.set(provider, (this.generations.get(provider) ?? 0) + 1);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const timer of this.cleanupTimers.values()) clearTimeout(timer);
    this.cleanupTimers.clear();
    for (const authority of this.liveAuthorities) authority.controller.abort();
    await Promise.allSettled([
      ...[...this.operations.values()].map((operation) => operation.promise),
      ...this.identityChecks,
    ]);
    for (let attempt = 0; attempt < 3 && this.liveAuthorities.size; attempt += 1) {
      await Promise.all([...this.liveAuthorities].map((authority) =>
        this.cleanupAuthority(authority, false, Date.now())
      ));
    }
    if (this.liveAuthorities.size) {
      throw new AggregateError(
        [...this.liveAuthorities].flatMap((authority) =>
          [...authority.processes].filter((handle) => handle.isAlive()),
        ),
        "Provider usage processes did not terminate",
      );
    }
  }

  pendingCount(): number {
    const providers = new Set(this.operations.keys());
    for (const authority of this.liveAuthorities) {
      if (authority.processes.size) providers.add(authority.provider);
    }
    return providers.size;
  }

  unavailableState(
    target: ProviderUsageTarget,
    code: ProviderUsageFailureCode = "unknown_failure",
  ): ProviderUsageStateDto {
    return {
      provider: target.adapter.id,
      displayName: target.displayName,
      authenticated: target.authenticated,
      refreshing: false,
      status: "unavailable",
      failure: failureDto(code),
    };
  }

  private entryFor(target: ProviderUsageTarget): ProviderUsageCacheEntry {
    return this.entryForAccount(target.adapter.id, target.accountKey);
  }

  private entryForAccount(provider: string, accountKey: string): ProviderUsageCacheEntry {
    const key = `${provider}\0${accountKey}`;
    const entry = this.entries.get(key) ?? {
      provider,
      accountKey,
    };
    this.entries.set(key, entry);
    return entry;
  }

  private activeEntry(provider: string): ProviderUsageCacheEntry | undefined {
    const accountKey = this.activeAccounts.get(provider);
    return accountKey ? this.entries.get(`${provider}\0${accountKey}`) : undefined;
  }

  private isStale(provider: string): boolean {
    const startedAt = this.lastStartedAt.get(provider);
    if (!startedAt) return true;
    return Date.now() - startedAt >= this.staleMs;
  }

  private openAuthority(provider: string): ProviderUsageAuthority {
    const authority = { provider, controller: new AbortController(), processes: new Set<RuntimeProcessHandle>() };
    this.liveAuthorities.add(authority);
    return authority;
  }

  private readOptions(authority: ProviderUsageAuthority, isCurrent: () => boolean): ProviderUsageReadOptions {
    return {
      cwd: this.cwd,
      signal: authority.controller.signal,
      timeoutMs: this.timeoutMs,
      onRuntimeSpawned: (runtimeHandle) => {
        const handle = providerProcessHandleFacade(runtimeHandle);
        authority.processes.add(handle);
        this.registerProcess?.(handle, authority.provider);
        if (this.closed || authority.controller.signal.aborted) {
          void handle.close().catch(() => undefined);
        }
      },
      onProviderAccountChanged: () => {
        if (authority.provider === "codex" && !this.closed && !authority.controller.signal.aborted && isCurrent()) {
          this.invalidateCreditAuthority();
        }
      },
    };
  }

  private async readAccountIdentity(
    target: ProviderUsageTarget,
    isCurrent: () => boolean,
  ): Promise<ProviderUsageAccountIdentity | undefined> {
    const startedAt = Date.now();
    const authority = this.openAuthority(target.adapter.id);
    try {
      return await target.adapter.readProviderUsageAccountIdentity!(this.readOptions(authority, isCurrent));
    } catch {
      return undefined;
    } finally {
      authority.controller.abort();
      await this.cleanupAuthority(authority, true, startedAt);
    }
  }

  private cleanupAuthority(
    authority: ProviderUsageAuthority,
    scheduleRetry: boolean,
    startedAt: number,
  ): Promise<void> {
    const existing = this.cleanupInFlight.get(authority);
    if (existing) return existing;
    const handles = [...authority.processes];
    const cleanup = Promise.allSettled(
      handles.map((handle) => handle.close()),
    ).then((results) => {
      let firstFailure: unknown;
      results.forEach((result, index) => {
        const handle = handles[index];
        if (!handle) return;
        if (result.status === "fulfilled" || !handle.isAlive()) {
          authority.processes.delete(handle);
        } else if (firstFailure === undefined) {
          firstFailure = result.reason;
        }
      });
      if (!authority.processes.size) {
        this.liveAuthorities.delete(authority);
        const timer = this.cleanupTimers.get(authority);
        if (timer) clearTimeout(timer);
        this.cleanupTimers.delete(authority);
        return;
      }
      if (!authority.cleanupReported) {
        authority.cleanupReported = true;
        const durationMs = Date.now() - startedAt;
        const failure = classifiedFailure(firstFailure, durationMs);
        this.reportFailure?.({
          event: "provider_usage_retrieval_failed",
          provider: authority.provider,
          failureCode: failure.code,
          durationMs,
          runtimeVersion: failure.runtimeVersion ?? "unknown",
          ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
          timedOut: failure.timedOut ?? false,
          cachedReturned: Boolean(this.activeEntry(authority.provider)?.reading),
          correlationId: failure.correlationId,
        });
      }
      if (scheduleRetry && !this.closed && !this.cleanupTimers.has(authority)) {
        const timer = setTimeout(() => {
          this.cleanupTimers.delete(authority);
          void this.cleanupAuthority(authority, true, startedAt);
        }, 1_000);
        timer.unref();
        this.cleanupTimers.set(authority, timer);
      }
    }).finally(() => {
      this.cleanupInFlight.delete(authority);
    });
    this.cleanupInFlight.set(authority, cleanup);
    return cleanup;
  }
}
