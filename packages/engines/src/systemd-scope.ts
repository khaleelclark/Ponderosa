import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { RuntimeProcessIdentity } from "@ponderosa/core";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { SHARE_ENV, Worker } from "node:worker_threads";
import { logScopeObservation, type ScopeObservationReply } from "./systemd-scope-worker.js";

type Scope = NonNullable<RuntimeProcessIdentity["scope"]>;
const scopes = new WeakMap<ChildProcess, Scope>();
const observations = new Map<string, { at: bigint; alive: boolean; wasActive: boolean }>();
const closed = new Set<string>();
type ScopeObservation = Extract<ScopeObservationReply, { alive: boolean }>;
const pending = new Map<string, Promise<ScopeObservation>>();
let observer: Worker | undefined;
let requestId = 0;
let activeRequest: {
  id: number;
  resolve: (result: ScopeObservation) => void;
  reject: (error: unknown) => void;
} | undefined;
const run = promisify(execFile);
let tail: Promise<unknown> = Promise.resolve();
export function registerSystemdScope(child: ChildProcess, scope: Scope): void { scopes.set(child, scope); }
export function processScope(child: ChildProcess): Scope | undefined { return scopes.get(child); }
export function validateSystemdScope(scope: Scope): void {
  if (process.platform !== "linux" || !/^ponderosa-agent-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.scope$/u.test(scope.unit) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(scope.authorityId)) throw Error("invalid durable provider scope identity");
}
function scopeObserver(): Worker {
  if (observer) return observer;
  const worker = new Worker(new URL("./systemd-scope-worker.js", import.meta.url), {
    env: SHARE_ENV,
    workerData: "systemd-scope-observer",
  });
  let failure: Error | undefined;
  worker.on("error", error => { failure = error; });
  worker.on("messageerror", error => {
    failure = error;
    void worker.terminate();
  });
  worker.once("exit", code => {
    observer = undefined;
    const request = activeRequest;
    activeRequest = undefined;
    request?.reject(failure ?? Error(`provider scope observer exited without proof (code ${code})`));
  });
  worker.on("message", (reply: ScopeObservationReply) => {
    const request = activeRequest;
    if (observer !== worker || !request || reply.id !== request.id || failure) return;
    activeRequest = undefined;
    worker.unref();
    if (reply.log) logScopeObservation(reply.log);
    if ("error" in reply) request.reject(reply.error);
    else request.resolve(reply);
  });
  observer = worker;
  return worker;
}

function inspectOnWorker(scope: Scope): Promise<ScopeObservation> {
  const worker = scopeObserver();
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    activeRequest = { id, resolve, reject };
    worker.ref();
    try { worker.postMessage({ id, scope }); }
    catch (error) {
      activeRequest = undefined;
      worker.unref();
      reject(error);
    }
  });
}

function queueScopeObservation(scope: Scope): Promise<ScopeObservation> {
  validateSystemdScope(scope);
  const key = `${scope.unit}:${scope.authorityId}`;
  const current = pending.get(key); if (current) return current;
  if (pending.size >= 64) return Promise.reject(Error("provider scope observation capacity reached; authority retained"));
  // One process-control observation at a time, shared across status reads and
  // cleanup. The slot remains owned until execFile observes actual exit.
  const operation = tail.then(() => inspectOnWorker(scope)).then(result => {
    if (observations.size >= 256) observations.delete(observations.keys().next().value!);
    const { alive, observedAt } = result;
    observations.set(key, { at: observedAt, alive, wasActive: alive || observations.get(key)?.wasActive === true });
    return result;
  }).finally(() => { if (pending.get(key) === operation) pending.delete(key); });
  pending.set(key, operation); tail = operation.catch(() => undefined); return operation;
}
export async function observeSystemdScope(scope: Scope, after?: bigint): Promise<boolean> {
  const result = await queueScopeObservation(scope);
  // A passive check that predates launcher exit cannot prove the scope stayed absent.
  if (!result.alive && after !== undefined && result.startedAt < after) {
    const fresh = await queueScopeObservation(scope);
    if (fresh.startedAt < after) throw Error("provider scope observation predates launcher exit");
    return fresh.alive;
  }
  return result.alive;
}

export function systemdScopeAlive(scope: Scope): boolean {
  validateSystemdScope(scope);
  const key = `${scope.unit}:${scope.authorityId}`;
  if (closed.has(key)) return false;
  const cached = observations.get(key);
  if (cached && process.hrtime.bigint() - cached.at < 2_000_000_000n && (cached.alive || cached.wasActive)) return cached.alive;
  void observeSystemdScope(scope).catch(() => undefined);
  return true; // Unknown is retained authority, never proof of teardown.
}
export async function closeSystemdScope(scope: Scope): Promise<void> {
  const key = `${scope.unit}:${scope.authorityId}`;
  const markClosed = () => { if (closed.size >= 256) closed.delete(closed.values().next().value!); closed.add(key); };
  if (!await observeSystemdScope(scope, process.hrtime.bigint())) { markClosed(); return; }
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
