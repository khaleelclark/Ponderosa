// Engine auth-status detection. Engine-specific, so it lives in packages/engines
// (AGENTS.md invariant 2). Ponderosa NEVER handles provider credentials directly
// (invariant 1); it asks the CLI for its auth mode so the UI can show an auth
// badge without Ponderosa reading token files (SPEC §8 /api/engines, §9).

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyProviderFailure,
  publicProviderFailure,
  type EngineAuthStatus,
  type EngineModelDiscoveryOptions,
  type EngineModelOption,
  type EngineAvailabilityStatus,
} from "@ponderosa/core";
import { spawnContainedCli } from "./contained-spawn.js";
import { runtimeProcessHandle } from "./process-termination.js";
import { antigravityHeadlessEnvironment, runtimeEnvironment } from "./runtime-environment.js";
import { CLAUDE_MODEL_ENVIRONMENT, CLAUDE_PROBE_MODELS } from "./claude-model-fidelity.js";
import { mapCodexEvent } from "./events.js";

type AuthCommandRunner = (
  bin: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; cwd?: string } & import("@ponderosa/core").EngineProbeOptions,
) => Promise<{ stdout: string; stderr: string }>;

async function containedAuthCommand(
  bin: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; cwd?: string; label?: string } & import("@ponderosa/core").EngineProbeOptions,
): Promise<{ stdout: string; stderr: string }> {
  const label = options.label ?? "provider authentication probe";
  options.signal?.throwIfAborted();
  const spawned = spawnContainedCli({
    bin,
    args,
    cwd: options.cwd ?? process.cwd(),
    env: options.env,
    stdin: "ignore",
  });
  const handle = runtimeProcessHandle(spawned.child, {
    label,
    termGraceMs: 1_000,
    killConfirmationMs: 2_000,
  }, spawned.authority);
  try { options.onRuntimeSpawned?.(handle); }
  catch (error) { await handle.close(); throw error; }
  let stdout = "";
  let stderr = "";
  let bytes = 0;
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      void finish(Object.assign(new Error(`${label} timed out after ${options.timeout}ms`), { probeReason: "timeout" }), true);
    }, options.timeout);
    const finish = async (error?: Error, terminate = false): Promise<void> => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      options.onRuntimeTeardown?.();
      const probeSucceeded = !error && !terminate;
      try {
        // close() is an observed no-op after natural exit and exact tree
        // teardown after timeout, output overflow, or spawn failure.
        await handle.close();
      } catch (closeError) {
        error = new Error(
          `${error?.message ?? `${label} failed`}; teardown: ` +
          `${closeError instanceof Error ? closeError.message : String(closeError)}`,
        );
        Object.assign(error, { probeReason: "cleanup_failed", probeSucceeded });
      }
      if (error || terminate) {
        const failure = error ?? new Error(`${label} failed`);
        Object.assign(failure, { stdout, stderr });
        reject(failure);
      } else {
        resolve({ stdout, stderr });
      }
    };
    const collect = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
      if (finished) return;
      const text = chunk.toString();
      bytes += Buffer.byteLength(text);
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (bytes > options.maxBuffer) {
        void finish(new Error(`${label} exceeded ${options.maxBuffer} output bytes`), true);
      }
    };
    spawned.child.stdout?.on("data", (chunk: Buffer | string) => collect("stdout", chunk));
    spawned.child.stderr?.on("data", (chunk: Buffer | string) => collect("stderr", chunk));
    spawned.child.once("error", (error) => void finish(error, true));
    spawned.child.once("close", (code, signal) => {
      if (code === 0) void finish();
      else void finish(Object.assign(new Error(
        `${label} exited with ${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}`,
      ), { probeExitCode: code }));
    });
    const abort = (): void => { void finish(Object.assign(new Error("Provider check was cancelled"), { probeReason: "probe_failed" }), true); };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}

/** List exact headless model IDs without opening ACP or submitting a turn. */
export async function antigravityHeadlessModels(
  bin: string, cwd: string, context: EngineModelDiscoveryOptions,
  qualifiedIds: ReadonlySet<string>, defaultId: string,
): Promise<EngineModelOption[]> {
  const env = antigravityHeadlessEnvironment();
  const { stdout } = await containedAuthCommand(bin, ["models"], {
    ...context, cwd, env, timeout: 5_000, maxBuffer: 32 * 1024, label: "Antigravity model discovery",
  }).catch(() => {
    context.signal.throwIfAborted();
    throw new Error("Antigravity native model discovery failed");
  });
  context.signal.throwIfAborted();
  const models = new Map<string, EngineModelOption>();
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^([a-z0-9][a-z0-9._-]{0,127})\t([^\p{Cc}]{1,160})$/iu.exec(line);
    const id = match?.[1];
    const label = match?.[2];
    if (!id || !label || !qualifiedIds.has(id)) continue;
    if (!label.trim() || models.has(id)) throw new Error("Ambiguous Antigravity native model catalog");
    models.set(id, { id, label: label.trim(), kind: "exact", source: "provider-probe",
      ...(id === defaultId ? { isDefault: true } : {}), efforts: [] });
  }
  if (!models.has(defaultId)) throw new Error("Antigravity native model catalog is missing the enrolled default");
  return [...models.values()];
}

/** This native account check does not start an ACP session or submit a model turn. */
export async function antigravityNativeSignInStatus(
  bin: string,
  env: NodeJS.ProcessEnv,
  options: import("@ponderosa/core").EngineProbeOptions,
): Promise<EngineAuthStatus> {
  // The native status subcommand needs no workspace or disposable files.
  const cwd = path.parse(bin).root;
  const source = "cli_status" as const;
  try {
    await containedAuthCommand(bin, ["login", "--status"], { ...options, cwd, env, timeout: 5_000, maxBuffer: 32 * 1024 });
    return { authenticated: true, source };
  } catch (error) {
    options.signal?.throwIfAborted();
    const failure = error as Error & { probeExitCode?: number; probeReason?: EngineAuthStatus["reason"]; probeSucceeded?: boolean; code?: string; stderr?: string; stdout?: string };
    if (failure.probeReason === "cleanup_failed" && failure.probeSucceeded) {
      return { authenticated: true, source, diagnosticFailure: "cleanup_failed" };
    }
    const unsupported = /(?:unknown|unrecognized|unsupported) (?:flag|option|command)|flag provided but not defined/i
      .test(`${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    const signedOut = /^(?:error:[ \t]*)?(?:you are )?not (?:currently )?signed in\b/im.test(`${failure.stdout ?? ""}\n${failure.stderr ?? ""}`);
    if (!failure.probeReason && !unsupported && failure.probeExitCode === 1 && signedOut) return { authenticated: false, source };
    return { authenticated: false, status: "unknown", source,
      reason: failure.probeReason ?? (unsupported ? "unsupported_feature" : failure.code === "ENOENT" ? "spawn_failed" : "probe_failed") };
  }
}

const API_AUTH_DETAIL = "Codex API-key/token login present";
const LOGIN_DETAIL = "run `codex login` on the host to configure native harness authentication";

/** Resolve the Codex home dir (honors CODEX_HOME, else ~/.codex). */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME && env.CODEX_HOME.trim() !== ""
    ? env.CODEX_HOME
    : path.join(os.homedir(), ".codex");
}

/** Report the configured native Codex login mode without returning CLI output. */
export async function codexAuthStatus(
  env: NodeJS.ProcessEnv = process.env,
  options: import("@ponderosa/core").EngineProbeOptions = {},
): Promise<EngineAuthStatus> {
  const bin = env.PONDEROSA_CODEX_BIN?.trim() || "codex";
  try {
    const { stdout, stderr } = await containedAuthCommand(bin, ["login", "status"], {
      env: runtimeEnvironment(env),
      timeout: 5000,
      maxBuffer: 256 * 1024,
      ...options,
    });
    const output = `${stdout}\n${stderr}`.trim();
    return parseCodexLoginStatus(output);
  } catch (err) {
    const failed = err as Error & { stdout?: string; stderr?: string; probeReason?: EngineAuthStatus["reason"]; code?: string; probeExitCode?: number; probeSucceeded?: boolean };
    const output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
    if(failed.probeReason==='cleanup_failed'&&failed.probeSucceeded&&output.length<=256*1024){
      const observed=parseCodexLoginStatus(output);
      if(observed.status!=='unknown')return {...observed,diagnosticFailure:'cleanup_failed'};
    }
    if (!failed.probeReason && failed.probeExitCode === 1 && output.length <= 256 * 1024) {
      const observed = parseCodexLoginStatus(output);
      if (!observed.authenticated && observed.status !== "unknown") return observed;
    }
    return {
      authenticated: false,
      status: "unknown",
      reason: failed.probeReason ?? (failed.code === "ENOENT" ? "spawn_failed" : "probe_failed"), source: "cli_status",
      detail: "Codex authentication could not be checked; the probe failed or timed out.",
    };
  }
}

/** One bounded, read-only provider round trip from the installed Codex CLI.
 * Login status is not reachability evidence, and this probe never starts a
 * Ponderosa Run or grants the model tool or workspace authority. */
export async function codexAvailabilityStatus(
  env: NodeJS.ProcessEnv = process.env,
  run: AuthCommandRunner = containedAuthCommand,
  readAuth: (() => Promise<EngineAuthStatus>) | undefined = undefined,
  options: import("@ponderosa/core").EngineProbeOptions & { model?: string } = {},
): Promise<EngineAvailabilityStatus> {
  options.signal?.throwIfAborted();
  const auth = await (readAuth ? readAuth() : codexAuthStatus(env, options));
  options.signal?.throwIfAborted();
  if (auth.diagnosticFailure) return { available: false, failureCategory: "unavailable", detail: "Codex authentication probe cleanup is unconfirmed; no test request was started." };
  if (auth.status === "unknown") return { available: false, failureCategory: "unavailable", detail: "Provider authentication could not be checked." };
  if (!auth.authenticated) {
    return { available: false, failureCategory: "authentication", detail: auth.detail };
  }
  const bin = env.PONDEROSA_CODEX_BIN?.trim() || "codex";
  const marker = "PONDEROSA_RUNTIME_READY";
  const cwd = mkdtempSync(path.join(os.tmpdir(), "ponderosa-codex-probe-"));
  try {
    const { stdout } = await run(bin, [
      "exec", "--json", "--ephemeral", "--sandbox", "read-only",
      "--ignore-user-config", "--skip-git-repo-check",
      ...(options.model ? ["--model", options.model] : []),
      `Reply exactly ${marker}. Do not use tools or inspect the environment.`,
    ], {
      env: runtimeEnvironment(env),
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
      cwd,
      ...options,
    });
    let completed = false;
    let answer: string | undefined;
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      let event: unknown;
      try { event = JSON.parse(line); }
      catch { return { available: false, failureCategory: "unavailable", detail: "Codex returned invalid probe events" }; }
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        return { available: false, failureCategory: "unavailable", detail: "Codex returned invalid probe events" };
      }
      const item = (event as { item?: { type?: unknown; text?: unknown } }).item;
      // A successful qualification must be tool-free, even if a future CLI
      // version adds tools to a nominally read-only invocation.
      if (item && item.type !== "agent_message" && item.type !== "reasoning") {
        return { available: false, failureCategory: "unavailable", detail: "Codex probe attempted a tool" };
      }
      if ((event as { type?: unknown }).type === "item.completed" &&
          item?.type === "agent_message" && typeof item.text === "string") answer = item.text;
      if ((event as { type?: unknown }).type === "turn.completed") completed = true;
      if ((event as { type?: unknown }).type === "turn.failed") {
        return codexProbeFailure(stdout) ?? { available: false, failureCategory: "unavailable", detail: "Codex did not complete the test request" };
      }
    }
    return completed && answer?.trim() === marker
      ? { available: true, detail: "Codex accepted a harness-backed test request" }
      : { available: false, failureCategory: "unavailable", detail: "Codex did not return the test marker" };
  } catch (error) {
    const failure = error as Error & { stderr?: string; stdout?: string; probeReason?: string };
    if (!failure.probeReason && failure.stdout) {
      const providerFailure = codexProbeFailure(failure.stdout);
      if (providerFailure) return providerFailure;
    }
    const detail = failure.stderr?.trim() || failure.stdout?.trim() || failure.message || String(error);
    return {
      available: false,
      failureCategory: failure.probeReason ? "unavailable" : classifyProviderFailure(detail),
      detail: detail.slice(0, 1_000),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function codexProbeFailure(stdout: string): EngineAvailabilityStatus | undefined {
  if (stdout.length > 2 * 1024 * 1024) return;
  for (const line of stdout.split("\n")) {
    try {
      const failure = mapCodexEvent(JSON.parse(line)).find(event => event.type === "error");
      if (failure?.type !== "error") continue;
      const projected = publicProviderFailure({ detail: failure.message, code: failure.code, category: failure.category });
      return { available: false, failureCategory: projected.category, detail: projected.summary };
    } catch { /* Unknown/malformed records do not establish a provider cause. */ }
  }
}

/** Let the native CLI resolve its own profile, helper and environment precedence. */
export async function claudeAuthStatus(
  env: NodeJS.ProcessEnv = process.env,
  options: import("@ponderosa/core").EngineProbeOptions = {},
): Promise<EngineAuthStatus> {
  const bin = env.PONDEROSA_CLAUDE_BIN?.trim() || "claude";
  try {
    const { stdout } = await containedAuthCommand(bin, ["auth", "status"], {
      env: runtimeEnvironment(env), timeout: 5000, maxBuffer: 256 * 1024, ...options,
    });
    return parseClaudeLoginStatus(stdout, 0);
  } catch (error) {
    const failed = error as Error & { stdout?: string; probeReason?: EngineAuthStatus["reason"]; code?: string; probeExitCode?: number; probeSucceeded?: boolean };
    if (failed.stdout && Buffer.byteLength(failed.stdout) <= 256 * 1024) {
      if (failed.probeReason === "cleanup_failed" && failed.probeSucceeded) {
        const observed = parseClaudeLoginStatus(failed.stdout, 0);
        if (observed.status !== "unknown") return { ...observed, diagnosticFailure: "cleanup_failed" };
      }
      if (!failed.probeReason && failed.probeExitCode === 1) return parseClaudeLoginStatus(failed.stdout, 1);
    }
    return { authenticated: false, status: "unknown", source: "cli_status",
      reason: failed.probeReason ?? (failed.code === "ENOENT" ? "spawn_failed" : "probe_failed"),
      detail: "Claude authentication could not be checked; the native status command failed or timed out." };
  }
}

function parseClaudeLoginStatus(stdout: string, exitCode: 0 | 1): EngineAuthStatus {
  const unknown: EngineAuthStatus = { authenticated: false, status: "unknown", reason: "malformed", source: "cli_status",
    detail: "Claude returned an unsupported or inconsistent native authentication status." };
  try {
    const value: unknown = JSON.parse(stdout);
    if (!value || typeof value !== "object" || Array.isArray(value)) return unknown;
    const status = value as { authMethod?: unknown; loggedIn?: unknown };
    if (status.loggedIn !== undefined && status.loggedIn !== (exitCode === 0)) return unknown;
    if (exitCode === 1) return status.authMethod === "none"
      ? { authenticated: false, source: "cli_status", detail: "Run `claude auth login` on the host to sign in." } : unknown;
    const billingMode = status.authMethod === "claude.ai" || status.authMethod === "oauth_token" ? "subscription"
      : status.authMethod === "api_key" || status.authMethod === "api_key_helper" ? "api" : undefined;
    return billingMode ? { authenticated: true, billingMode, source: "cli_status",
      detail: billingMode === "subscription" ? "Claude subscription login present" : "Claude native API authentication present" } : unknown;
  } catch { return unknown; }
}

/**
 * Make one explicit, tool-free Claude request to prove current subscription
 * entitlement. This is intentionally separate from auth polling: credential
 * presence alone cannot prove that a lapsed subscription will accept work.
 */
export async function claudeAvailabilityStatus(
  env: NodeJS.ProcessEnv = process.env,
  run: AuthCommandRunner = containedAuthCommand,
  readAuth: (() => Promise<EngineAuthStatus>) | undefined = undefined,
  options: import("@ponderosa/core").EngineProbeOptions = {},
): Promise<EngineAvailabilityStatus> {
  options.signal?.throwIfAborted();
  const auth = await (readAuth ? readAuth() : claudeAuthStatus(env, options));
  options.signal?.throwIfAborted();
  if (auth.diagnosticFailure) return { available: false, failureCategory: "unavailable", detail: "Claude authentication probe cleanup is unconfirmed; no test request was started." };
  if (auth.status === "unknown") return { available: false, failureCategory: "unavailable", detail: "Provider authentication could not be checked." };
  if (!auth.authenticated) {
    return { available: false, failureCategory: "authentication", detail: auth.detail };
  }
  const bin = env.PONDEROSA_CLAUDE_BIN?.trim() || "claude";
  const marker = "PONDEROSA_RUNTIME_READY";
  const failureHint = (output: string | undefined): string | undefined => {
    if (!output || output.length > 2 * 1024 * 1024) return undefined;
    try {
      const parsed = JSON.parse(output) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      const result = parsed as { type?: unknown; is_error?: unknown; result?: unknown; error?: unknown };
      if (result.type !== "result" || result.is_error !== true) return undefined;
      const hint = typeof result.error === "string" ? result.error : result.result;
      return typeof hint === "string" ? hint.slice(0, 1_000) : undefined;
    } catch { return undefined; }
  };
  const attempt = async (model: string): Promise<EngineAvailabilityStatus> => {
    try {
      const { stdout } = await run(bin, [
        "--print",
        "--output-format", "json",
        "--permission-mode", "dontAsk",
        "--tools", "",
        "--safe-mode",
        "--no-session-persistence",
        "--model", model,
        `Reply exactly ${marker} and do nothing else.`,
      ], {
        env: runtimeEnvironment({ ...env, ...CLAUDE_MODEL_ENVIRONMENT }),
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        ...options,
      });
      let parsed: unknown;
      try { parsed = JSON.parse(stdout); }
      catch {
        return { available: false, failureCategory: "unavailable", detail: "Claude returned an invalid entitlement-test result" };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { available: false, failureCategory: "unavailable", detail: "Claude returned an invalid entitlement-test result" };
      }
      const result = parsed as {
        type?: unknown; subtype?: unknown; is_error?: unknown;
        result?: unknown; error?: unknown;
      };
      if (result.type !== "result" || result.subtype !== "success" || result.is_error !== false) {
        const hint = failureHint(stdout) ?? "";
        const failureCategory = classifyProviderFailure(hint);
        return {
          available: false,
          failureCategory,
          detail: failureCategory === "invalid_request"
            ? publicProviderFailure({ detail: hint, category: failureCategory }).summary
            : failureCategory === "authentication"
            ? "Claude sign-in has expired or was rejected. Sign in to Claude again."
            : "Claude did not complete the harness-backed test request",
        };
      }
      if (typeof result.result !== "string" || result.result.trim() !== marker) {
        return { available: false, failureCategory: "unavailable", detail: "Claude did not return the entitlement-test marker" };
      }
      return { available: true, detail: "Claude accepted a harness-backed test request" };
    } catch (error) {
      const failure = error as Error & { stderr?: string; stdout?: string; probeReason?: string };
      const detail = failureHint(failure.stdout)
        || failure.stderr?.trim()
        || failure.message
        || String(error);
      const failureCategory = failure.probeReason ? "unavailable" : classifyProviderFailure(detail);
      return {
        available: false,
        failureCategory,
        detail: failureCategory === "invalid_request"
          ? publicProviderFailure({ detail, category: failureCategory }).summary
          : detail.slice(0, 1_000),
      };
    }
  };
  // Test models agents use, not whatever the CLI defaults to. A usage limit
  // can belong to one model: Claude accepts work while any offered model
  // does, and a Run on a limited model reports its own usage limit.
  let limited: EngineAvailabilityStatus | undefined;
  for (const model of CLAUDE_PROBE_MODELS) {
    options.signal?.throwIfAborted();
    const result = await attempt(model);
    if (result.failureCategory !== "quota_exhausted") return result;
    limited = result;
  }
  return { ...limited!, detail: "Claude usage limits are reached for every model Ponderosa offers." };
}

export function parseCodexLoginStatus(output: string): EngineAuthStatus {
  const detail = output.trim();
  const normalized = detail.toLowerCase();

  if (/^(?:logged in|authenticated) (?:using|with) (?:an? )?(?:api[ -]key|access token)(?:[\s:—-].*)?$/iu.test(detail)) {
    return { authenticated: true, billingMode: "api", source: "cli_status", detail: API_AUTH_DETAIL };
  }

  if (/^(?:logged in|authenticated) (?:using|with) (?:an? )?chatgpt[.]?$/iu.test(detail)) {
    return { authenticated: true, billingMode: "subscription", source: "cli_status", detail: "Codex subscription login present" };
  }

  if (/^not (?:logged in|authenticated)\.?$/iu.test(normalized)) {
    return { authenticated: false, source: "cli_status", detail: LOGIN_DETAIL };
  }
  return { authenticated: false, status: "unknown", reason: "malformed", source: "cli_status", detail: "Codex returned an unrecognized authentication status." };
}
