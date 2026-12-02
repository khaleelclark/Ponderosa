import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import type { RuntimeProcessIdentity } from "@ponderosa/core";

type Scope = NonNullable<RuntimeProcessIdentity["scope"]>;
const run = promisify(execFile);

function scopeObservationError(stage: string, error?: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = typeof code === "number" || (typeof code === "string" && /^[A-Z0-9_]+$/u.test(code)) ? code : "unknown";
  return new Error(`provider scope observation failed at ${stage} (${detail})`, { cause: error });
}

const SCOPE_OBSERVATION_MS = 500;

export type LookupEvidence = {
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

export async function inspectScope(scope: Scope, report = logScopeObservation): Promise<boolean> {
  const lookups: LookupEvidence[] = [];
  let confirmed = false;
  try {
    const alive = await observation(scope, performance.now() + SCOPE_OBSERVATION_MS, lookups);
    confirmed = true;
    return alive;
  } finally {
    if (!confirmed || lookups.length > 1) {
      report({ confirmed, lookups });
    }
  }
}
export interface ScopeObservationLog {
  confirmed: boolean;
  lookups: LookupEvidence[];
}

export function logScopeObservation(evidence: ScopeObservationLog): void {
  // Passive callers may discard errors. Report only sanitized properties.
  console.warn(JSON.stringify({ event: "provider scope observation", ...evidence }));
}

interface ScopeObservationRequest {
  id: number;
  scope: Scope;
}

export type ScopeObservationReply = { id: number; log?: ScopeObservationLog } & (
  { alive: boolean; startedAt: bigint; observedAt: bigint } | { error: Error }
);

if (parentPort && workerData === "systemd-scope-observer") {
  const port = parentPort;
  port.on("message", async ({ id, scope }: ScopeObservationRequest) => {
    let log: ScopeObservationLog | undefined;
    const startedAt = process.hrtime.bigint();
    try {
      const alive = await inspectScope(scope, evidence => { log = evidence; });
      const reply: ScopeObservationReply = { id, alive, startedAt, observedAt: process.hrtime.bigint(), log };
      port.postMessage(reply);
    } catch (error) {
      const reply: ScopeObservationReply = { id, error: error as Error, log };
      port.postMessage(reply);
    }
  });
}
