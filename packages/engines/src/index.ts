export { AntigravityAdapter, AntigravitySession, probeAntigravityAvailability, probeAntigravityAuthentication, resolveAntigravityBinary,
  type AntigravityAdapterOptions, type AntigravityProbeOptions, type AntigravityAuthenticationProbeResult } from "./antigravity.js";
// @ponderosa/engines — Adapter interface (re-exported from core) + engine adapters
// + event mappers. The ONLY package that knows engine-specific event shapes
// (AGENTS.md invariant 2). apps/server depends on this; nothing here calls a
// provider HTTP API or stores credentials — engines are driven as
// already-authenticated CLIs (subscription or configured API-key mode).

export { CodexAdapter, renderSeedPrompt } from "./codex.js";
export { CodexAppServerSession, mapCodexAppServerNotification } from "./codex-app-server.js";
export type { CodexAdapterOptions } from "./codex.js";
export { ClaudeAdapter } from "./claude.js";
export { ClaudeModelCatalogProbe, claudeModelDisplayName, normalizeClaudeProviderModels } from "./claude-models.js";
export { ClaudeStreamSession } from "./claude-stream-session.js";
export type { ClaudeAdapterOptions } from "./claude.js";
export { mapCodexEvent, mapFileChangeKind } from "./events.js";
export { AgentEventProjectionError, projectAgentEvent, projectReplyToolEvent } from "./agent-event-projection.js";
export { mapClaudeEvent } from "./claude-events.js";
export type { CodexMapContext } from "./events.js";
export { streamProcess } from "./process.js";
export { observeRetainedDiagnosticExit, processBirthMarker, processGroupAlive, recoveredRuntimeProcessHandle, runtimeProcessHandle, runtimeProcessIdentity, terminateProcessGroup } from "./process-termination.js";
export { spawnWindowsContainedProcess } from "./windows-job-process.js";
export type { NativeProcessTreeAuthority } from "./process-termination.js";
export { JSONL_MAX_RECORD_BYTES, JsonlRecordLimitError, LineBuffer, parseJsonLine, parseJsonlChunks } from "./jsonl.js";
export { codexAuthStatus, codexAvailabilityStatus, codexHome, claudeAuthStatus, claudeAvailabilityStatus } from "./auth.js";
export { shouldRolloverEngineSession, preserveEngineSessionRecoverySignal, classifyProviderFailure } from "./session-recovery.js";
export type { ProviderFailureKind } from "./session-recovery.js";
export {
  normalizeCodexProviderUsage,
  parseClaudeUsageText,
  readClaudeProviderUsage,
  readCodexProviderUsage,
} from "./provider-usage.js";
export { composerCapabilities, parseClaudeMcpList, parseCodexMcpList } from "./capabilities.js";

// Re-export the Adapter contract from core so consumers import engines in one place.
export type { Adapter, AgentEvent, EngineAuthStatus, EngineAvailabilityStatus, EngineRegistration } from "@ponderosa/core";

import { executableAvailable } from "./contained-spawn.js";
import { antigravityRuntimeEnvironment, runtimeEnvironment } from "./runtime-environment.js";
import type { EngineModelOption, EngineRegistration } from "@ponderosa/core";
import { antigravityNativeSignInStatus, claudeAuthStatus, claudeAvailabilityStatus, codexAuthStatus, codexAvailabilityStatus } from "./auth.js";
import { CodexAdapter } from "./codex.js";
import { ClaudeAdapter } from "./claude.js";
import { AntigravityAdapter, probeAntigravityAuthentication, resolveAntigravityBinary } from "./antigravity.js";

function configuredProviderBinary(
  env: NodeJS.ProcessEnv,
  key: "PONDEROSA_CODEX_BIN" | "PONDEROSA_CLAUDE_BIN" | "PONDEROSA_ANTIGRAVITY_BIN",
  fallback: "codex" | "claude" | "agy",
): string {
  return env[key]?.trim() || fallback;
}

export function defaultEngineRegistrations(
  env: NodeJS.ProcessEnv = process.env,
): EngineRegistration[] {
  env = runtimeEnvironment(env);
  const codexBin = configuredProviderBinary(env, "PONDEROSA_CODEX_BIN", "codex");
  const claudeBin = configuredProviderBinary(env, "PONDEROSA_CLAUDE_BIN", "claude");
  const antigravity = { environment: env };
  let antigravityModels: EngineModelOption[] = [];
  const installed = (bin: string): boolean => executableAvailable({ bin, cwd: process.cwd(), env });
  return [
    {
      adapter: new CodexAdapter({ bin: codexBin }),
      isInstalled: () => installed(codexBin),
      authStatus: options => installed(codexBin)
        ? codexAuthStatus(env, options) : Promise.resolve({ authenticated: false }),
      availabilityProbe: options => codexAvailabilityStatus(env, undefined, () => options?.authObservation ? Promise.resolve(options.authObservation) : codexAuthStatus(env, options), options),
    },
    {
      adapter: new ClaudeAdapter({
        bin: claudeBin,
        modelEnvironment: env,
      }),
      isInstalled: () => installed(claudeBin),
      authStatus: options => installed(claudeBin)
        ? claudeAuthStatus(env, options) : Promise.resolve({ authenticated: false }),
      availabilityProbe: options => claudeAvailabilityStatus(env, undefined, () => options?.authObservation ? Promise.resolve(options.authObservation) : claudeAuthStatus(env, options), options),
    },
    {
      adapter: new AntigravityAdapter({ ...antigravity, diagnosticModels: () => antigravityModels }),
      isInstalled: () => {
        const present = Boolean(resolveAntigravityBinary(antigravity));
        if (!present) antigravityModels = [];
        return present;
      },
      authStatus: async options => {
        antigravityModels = [];
        const bin = resolveAntigravityBinary(antigravity);
        if (!bin) return { authenticated: false };
        if (!options?.onRuntimeSpawned) return { authenticated: false, status: "unknown", reason: "probe_failed" };
        const signal = options.signal ?? AbortSignal.timeout(24_000);
        const native = await antigravityNativeSignInStatus(bin, antigravityRuntimeEnvironment(antigravity.environment), { ...options, signal });
        if (!native.authenticated || native.diagnosticFailure || !options.verifyAcpSession) return native;
        let status;
        try {
          status = await probeAntigravityAuthentication({ ...antigravity, bin, onRuntimeSpawned: options.onRuntimeSpawned, signal });
        } catch {
          options.signal?.throwIfAborted();
          return { ...native, acp: { wire: "unverified", session: "unverified", reason: "probe_failed" } };
        }
        if (status.authenticatedReadiness === "authenticated") antigravityModels = status.models ?? [];
        return { ...native, acp: {
          wire: status.wireAvailable ? "compatible" : status.wireIncompatible ? "incompatible" : "unverified",
          session: status.authenticatedReadiness === "authenticated" ? "authenticated"
            : status.authenticatedReadiness === "authentication_required" ? "authentication_unavailable" : "unverified",
          ...(status.reason ? { reason: status.reason } : {}),
        } };
      },
      // An ACP handshake alone cannot establish the effective native tool policy.
      managedRuntimeUnavailableReason: "Antigravity requires verified host instruction, permission, and MCP handling before it can run managed work.",
    },
  ];
}

export { spawnContainedCli } from "./contained-spawn.js";
export { runtimeEnvironment, inheritedProviderCredentialValues } from "./runtime-environment.js";

export {CodexResponseText} from "./codex-response-text.js";

export { SteeringAuthorityChangedError } from "./steering-preflight.js";
