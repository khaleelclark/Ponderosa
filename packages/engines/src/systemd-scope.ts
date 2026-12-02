import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { RuntimeProcessIdentity } from "@ponderosa/core";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";

type Scope = NonNullable<RuntimeProcessIdentity["scope"]>;
const scopes = new WeakMap<ChildProcess, Scope>();
const observations = new Map<string, { at: number; alive: boolean; wasActive: boolean }>();
const closed = new Set<string>();
const pending = new Map<string, Promise<boolean>>();
const run = promisify(execFile);
let tail: Promise<unknown> = Promise.resolve();
export function registerSystemdScope(child: ChildProcess, scope: Scope): void { scopes.set(child, scope); }
export function processScope(child: ChildProcess): Scope | undefined { return scopes.get(child); }
export function validateSystemdScope(scope: Scope): void {
  if (process.platform !== "linux" || !/^ponderosa-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.scope$/u.test(scope.unit) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(scope.authorityId)) throw Error("invalid durable provider scope identity");
}
function scopeObservationError(stage: string, error?: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = typeof code === "number" || (typeof code === "string" && /^[A-Z0-9_]+$/u.test(code)) ? code : "unknown";
  return new Error(`provider scope observation failed at ${stage} (${detail})`, { cause: error });
}

const SCOPE_OBSERVATION_MS = 500;

type LookupEvidence = {
  attempt: number;
  exitCode: number | string | null;
  signal: string | null;
  timedOut: boolean;
  elapsedMs: number;
  loadState: string | null;
  activeState: string | null;
  subState: string | null;
  controlGroup: "missing" | "empty" | "path";
  outcome?: string;
};

function stateForLog(value: string | undefined): string | null {
  if (value === undefined) return null;
  return /^[a-z0-9-]{0,40}$/u.test(value) ? value : "<invalid>";
}

async function observation(scope: Scope, deadline: number, lookups: LookupEvidence[]): Promise<boolean> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw scopeObservationError("unit lookup deadline");
  let stdout: string;
  let failure: (NodeJS.ErrnoException & { stdout?: string; killed?: boolean; signal?: string }) | undefined;
  try {
    ({ stdout } = await run("systemctl", ["--user", "show", scope.unit, "--all",
      "--property=LoadState", "--property=ActiveState", "--property=SubState", "--property=Description", "--property=ControlGroup"],
    { encoding: "utf8", timeout: remaining, killSignal: "SIGKILL", maxBuffer: 8192 }));
  } catch (error) {
    failure = error as NonNullable<typeof failure>;
    stdout = failure.stdout ?? "";
  }
  const fields = new Map<string, string>();
  let duplicateField = false;
  for (const line of stdout.split("\n")) {
    const equals = line.indexOf("=");
    if (equals < 0) continue;
    const property = line.slice(0, equals);
    duplicateField ||= fields.has(property);
    fields.set(property, line.slice(equals + 1));
  }
  const load = fields.get("LoadState");
  const state = fields.get("ActiveState");
  const group = fields.get("ControlGroup");
  const description = fields.get("Description");
  const subState = fields.get("SubState");
  const lookup: LookupEvidence = {
    attempt: lookups.length + 1,
    exitCode: failure ? failure.code ?? null : 0,
    signal: failure?.signal ?? null,
    timedOut: failure?.killed === true && failure.code == null && failure.signal === "SIGKILL",
    elapsedMs: Math.round(performance.now() - (deadline - SCOPE_OBSERVATION_MS)),
    loadState: stateForLog(load),
    activeState: stateForLog(state),
    subState: stateForLog(subState),
    controlGroup: group === undefined ? "missing" : group === "" ? "empty" : "path",
  };
  lookups.push(lookup);

  const owned = description === `Ponderosa process authority ${scope.authorityId}`;
  const absent = !duplicateField && load === "not-found" && state === "inactive" &&
    (subState === undefined || subState === "dead") && group === "";
  const retry = (detail: string): Promise<boolean> => {
    lookup.outcome = detail;
    if (lookup.attempt === 1 && performance.now() < deadline) {
      return observation(scope, deadline, lookups).catch((error: Error) => {
        throw new Error(`${detail}; recheck: ${error.message}`, { cause: error });
      });
    }
    throw Error(detail);
  };

  try {
    if (failure) throw scopeObservationError("unit lookup", failure);
    if (performance.now() >= deadline) throw scopeObservationError("unit lookup deadline");
    if (absent) {
      lookup.outcome = "scope absent";
      return false;
    }
    const defaultDescription = state === "inactive" && !group && description === scope.unit;
    if ((load === "loaded" || group) && description && !owned && !defaultDescription) {
      throw Error("provider scope ownership cannot be confirmed");
    }
    if (state === "activating" || state === "reloading" || state === "refreshing") {
      throw Error("provider scope may still be registering");
    }
    if (duplicateField || load !== "loaded" || !owned || !group ||
        !state || !["active", "inactive", "failed", "deactivating"].includes(state)) {
      return retry("provider scope unit lookup inconclusive");
    }
    if (group.length > 4096 || !group.startsWith("/") || group.includes("..") || !group.endsWith(`/${scope.unit}`)) {
      throw Error("invalid provider scope cgroup");
    }
    try {
      const budget = Math.floor(deadline - performance.now());
      if (budget <= 0) throw scopeObservationError("cgroup.events deadline");
      const counters = await readFile(`/sys/fs/cgroup${group}/cgroup.events`, { encoding: "utf8", signal: AbortSignal.timeout(budget) });
      if (performance.now() >= deadline) throw scopeObservationError("cgroup.events deadline");
      if (counters.length > 1024 || !/^populated [01]$/mu.test(counters)) throw Error("invalid scope population observation");
      const alive = /^populated 1$/mu.test(counters);
      lookup.outcome = alive ? "scope populated" : "scope empty";
      return alive;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENODEV") {
        return retry(`provider scope cgroup.events disappeared (${code})`);
      }
      throw scopeObservationError("cgroup.events", error);
    }
  } catch (error) {
    lookup.outcome ??= (error as Error).message;
    throw error;
  }
}

async function inspectScope(scope: Scope): Promise<boolean> {
  const lookups: LookupEvidence[] = [];
  let confirmed = false;
  try {
    const alive = await observation(scope, performance.now() + SCOPE_OBSERVATION_MS, lookups);
    confirmed = true;
    return alive;
  } finally {
    if (!confirmed || lookups.length > 1) {
      // The observer is shared with passive status callers that can discard errors.
      // Capture only the requested states, never the unit description, path or command output.
      console.warn(JSON.stringify({ event: "provider scope observation", confirmed, lookups }));
    }
  }
}
export function observeSystemdScope(scope: Scope): Promise<boolean> {
  validateSystemdScope(scope);
  const key = `${scope.unit}:${scope.authorityId}`;
  const current = pending.get(key); if (current) return current;
  if (pending.size >= 64) return Promise.reject(Error("provider scope observation capacity reached; authority retained"));
  // One process-control observation at a time, shared across status reads and
  // cleanup. The slot remains owned until execFile observes actual exit.
  const operation = tail.then(() => inspectScope(scope)).then(alive => {
    if (observations.size >= 256) observations.delete(observations.keys().next().value!);
    observations.set(key, { at: Date.now(), alive, wasActive: alive || observations.get(key)?.wasActive === true }); return alive;
  }).finally(() => { if (pending.get(key) === operation) pending.delete(key); });
  pending.set(key, operation); tail = operation.catch(() => undefined); return operation;
}
export function systemdScopeAlive(scope: Scope): boolean {
  validateSystemdScope(scope);
  const key = `${scope.unit}:${scope.authorityId}`;
  if (closed.has(key)) return false;
  const cached = observations.get(key);
  if (cached && Date.now() - cached.at < 2000 && (cached.alive || cached.wasActive)) return cached.alive;
  void observeSystemdScope(scope).catch(() => undefined);
  return true; // Unknown is retained authority, never proof of teardown.
}
export async function closeSystemdScope(scope: Scope): Promise<void> {
  const key = `${scope.unit}:${scope.authorityId}`;
  const markClosed = () => { if (closed.size >= 256) closed.delete(closed.values().next().value!); closed.add(key); };
  if (!await observeSystemdScope(scope)) { markClosed(); return; }
  // Observation verifies the random ownership tag before targeting this exact
  // unit. No process names, descendant PID guesses or shared slice are killed.
  await run("systemctl", ["--user", "stop", "--no-block", scope.unit], { timeout: 500, killSignal: "SIGKILL", maxBuffer: 8192 });
  const deadline = Date.now() + 4000;
  while (await observeSystemdScope(scope)) {
    if (Date.now() >= deadline) throw Error("provider scope remained active after stop; cleanup authority retained");
    await delay(50);
  }
  // Preserve the observed terminal state for read-only process projections.
  markClosed();
}
