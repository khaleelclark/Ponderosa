import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "@ponderosa/native-host/fs";
import path from "node:path";
import {
  publishManagedArtifactContentAsync,
  type AgentStore,
  type CoordinationV3Store,
  type LogEvent,
  type StoredLogEvent,
} from "@ponderosa/agents";
import type { createOperationalNotifications } from "./operational-notifications.js";
import type { AssetStore } from "./assets.js";
import type {
  ActiveRun,
  AgentMessageCapability,
  CreateServerOptions,
  PersistentRuntime,
  RuntimeOwnershipState,
} from "./app-contracts.js";
import { readWorkspaceArtifactFileAsync } from "./project-file-access.js";

interface RuntimeEventAuthorityContext {
  createOperationalNotification: ReturnType<typeof createOperationalNotifications>["createOperationalNotification"];
  resolveOperationalNotification: ReturnType<typeof createOperationalNotifications>["resolveOperationalNotification"];
  onRunClaimed?(agentId: string, run: ActiveRun): void;
  opts: CreateServerOptions;
  activeRuns: Map<string, ActiveRun>;
  store: AgentStore;
  coordinationV3: CoordinationV3Store;
  coordinationV3WorkerId: string;
  assets: AssetStore;
  executionLeaseNow(): number;
  executionHeartbeatMs: number;
  executionLeaseMs: number;
  setExecutionLeaseTimer(callback: () => void, delayMs: number): NodeJS.Timeout;
  clearExecutionLeaseTimer(timer: NodeJS.Timeout): void;
  leaseExpiry(): string;
  ownsActiveRunForAuditDrain(agentId: string, run: ActiveRun): boolean;
  closeRunBrowser(agentId: string, run: ActiveRun, reason: string): Promise<void>;
  closeLinkPreviewsForAgent(agentId: string, reason: string): void;
  publish(agentId: string, stored: StoredLogEvent): void;
  publishMessageDeliveryChanged(agentId: string): void;
  notifyManagerOfChildFailure(agentId: string, executionId: string, failure: string): void;
  notifyScheduler(): void;
  isClosed(): boolean;
  logWarn(meta: Record<string, unknown>, message: string): void;
  drainDeploymentIdleAuthorities(): void;
  agentMessageCapabilities: Map<string, AgentMessageCapability>;
  scheduledSessionRollovers: Map<string, string>;
  persistentRuntimeForTermination(agentId: string): PersistentRuntime | undefined;
  teardownPersistentRuntimeInBackground(
    agentId: string,
    runtime: PersistentRuntime,
    reason: string,
  ): void;
  coordinationV3LeaseMs: number;
}

export function backgroundTasksPending(run: ActiveRun, now: number): boolean {
  try {
    const observedAt = run.runtimeSession?.backgroundTasksObservedAt?.();
    return observedAt !== undefined && observedAt <= now && now - observedAt < 15_000;
  } catch {
    return false;
  }
}

export function createRuntimeEventAuthority(context: RuntimeEventAuthorityContext) {
  const {
    opts,
    activeRuns,
    store,
    coordinationV3,
    coordinationV3WorkerId,
    assets,
    executionLeaseNow,
    executionHeartbeatMs,
    executionLeaseMs,
    setExecutionLeaseTimer,
    clearExecutionLeaseTimer,
    leaseExpiry,
    ownsActiveRunForAuditDrain,
    closeRunBrowser,
    closeLinkPreviewsForAgent,
    publish,
    publishMessageDeliveryChanged,
    notifyManagerOfChildFailure,
    notifyScheduler,
    isClosed,
    logWarn,
    drainDeploymentIdleAuthorities,
    agentMessageCapabilities,
    scheduledSessionRollovers,
    persistentRuntimeForTermination,
    teardownPersistentRuntimeInBackground,
    coordinationV3LeaseMs,
  } = context;

  function transitionRun(agentId: string, run: ActiveRun, state: RuntimeOwnershipState): boolean {
    if (!ownsActiveRunForAuditDrain(agentId, run)) return false;
    run.ownershipState = state;
    return true;
  }

  function receiveRuntimeEvent(agentId: string, run: ActiveRun): boolean {
    if (!ownsActiveRunForAuditDrain(agentId, run) || run.ownershipState === "cancelling") return false;
    const at = new Date().toISOString();
    run.lastEventReceivedAt = at;
    return true;
  }

  async function persistRuntimeEvent(
    agentId: string,
    run: ActiveRun,
    event: LogEvent,
  ): Promise<StoredLogEvent | undefined> {
    if (!ownsActiveRunForAuditDrain(agentId, run) || run.ownershipState === "cancelling") return undefined;
    const canonicalEvent = normalizeRuntimeFileChange(agentId, run, event);
    const stored = store.appendEvent(agentId, canonicalEvent);
    const at = new Date().toISOString();
    run.lastEventPersistedAt = at;
    if (["text", "computer_use_control", "tool_call", "tool_result", "file_change", "command", "usage", "native_plan", "native_diff", "native_review"].includes(canonicalEvent.type)) {
      run.lastMeaningfulActivityAt = at;
    }
    const recovered = run.ownershipState === "stalled";
    if (recovered) {
      run.ownershipState = "running";
      resolveSilenceNotice(run);
    }
    publish(agentId, stored);
    if (canonicalEvent.type === "file_change" && canonicalEvent.kind !== "delete") {
      const agent = store.getAgent(agentId);
      const mediaType = generatedArtifactMediaType(canonicalEvent.path, canonicalEvent.kind);
      if (agent && mediaType) {
        try {
          const source = await readWorkspaceArtifactFileAsync({
            rootPath: run.workingCopy.rootPath,
            requestedPath: canonicalEvent.path,
            purpose: "generated_capture",
            maxBytes: 64 * 1024 * 1024,
            requireNonEmpty: true,
            signal: run.controller.signal,
          });
          if (!source) throw new Error("generated artifact is unavailable through retained file authority");
          const body = source.body;
          const artifactId = randomUUID();
          const managedPath = `generated/${artifactId}${path.extname(source.name).toLowerCase()}`;
          const publishedArtifact = await publishManagedArtifactContentAsync(
            opts.dataDir,
            agent.projectId,
            artifactId,
            body,
            run.controller.signal,
          );
          if (!ownsActiveRunForAuditDrain(agentId, run) ||
              ["cancelling"].includes(run.ownershipState)) {
            throw new Error("generated artifact capture lost exact Run authority");
          }
          const contentHash = publishedArtifact.sha256;
          const captured = store.appendEvent(agent.id, {
            type: "generated_artifact", artifactId, executionId: run.executionId, path: managedPath,
            sourcePath: canonicalEvent.path, name: source.name, mediaType, size: body.length,
            sha256: contentHash, visibility: "project",
          });
          const catalogArtifact = {
            id: artifactId, projectId: agent.projectId, agentId: agent.id, originAgentId: agent.id,
            executionId: run.executionId, kind: "generated_file", path: managedPath,
            sourcePath: canonicalEvent.path, summary: source.name, createdAt: captured.ts,
            mediaType, size: body.length, sha256: contentHash, visibility: "project" as const, pinned: false,
          } as const;
          assets.registerPublishedGeneratedArtifact(
            catalogArtifact,
            publishedArtifact,
          );
          store.recordProjectArtifact(catalogArtifact);
          publish(agent.id, captured);
        } catch (error) {
          logWarn({ err: error, agentId, path: canonicalEvent.path }, "generated artifact capture skipped");
        }
      }
    }
    return stored;
  }

  function normalizeRuntimeFileChange(_agentId: string, run: ActiveRun, event: LogEvent): LogEvent {
    if (event.type !== "file_change") return event;
    let kind = event.kind;
    let canonicalPath = event.path;
    try {
      const root = realpathSync(run.workingCopy.rootPath);
      const nominalCandidate = path.isAbsolute(event.path)
        ? path.resolve(event.path)
        : path.resolve(root, event.path);
      const nominalRelative = path.relative(root, nominalCandidate);
      const nominalInWorkingCopy = nominalRelative && !path.isAbsolute(nominalRelative) &&
        nominalRelative !== ".." && !nominalRelative.startsWith(`..${path.sep}`);
      if (nominalInWorkingCopy) canonicalPath = nominalRelative.split(path.sep).join("/");
      if (kind !== "delete") {
        const candidate = realpathSync(nominalCandidate);
        const relative = path.relative(root, candidate);
        const inWorkingCopy = relative && !path.isAbsolute(relative) && relative !== ".." &&
          !relative.startsWith(`..${path.sep}`);
        if (inWorkingCopy) canonicalPath = relative.split(path.sep).join("/");
        const info = statSync(candidate);
        const runStartedAt = Date.parse(run.startedAt);
        if (kind === "edit" && info.birthtimeMs > 0 && Number.isFinite(runStartedAt) && info.birthtimeMs >= runStartedAt - 1_000) {
          kind = "create";
        }
      }
    } catch {
      // The canonical event remains useful even when the path disappeared or
      // cannot be inspected. Workspace confinement is enforced again during
      // managed-artifact capture.
    }
    const diff = normalizeProviderFileDiff(event.diff, kind, canonicalPath);
    return {
      ...event,
      path: canonicalPath,
      kind,
      ...(diff ? { diff } : {}),
    };
  }

  function normalizeProviderFileDiff(diff: string | undefined, kind: "create" | "edit" | "delete", file: string): string | undefined {
    if (!diff || kind !== "create" || /^(?:diff --git|--- |\+\+\+ |@@ )/mu.test(diff)) return diff;
    const content = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
    const lines = content ? content.split(/\r?\n/u) : [];
    const displayPath = file.replaceAll("\\", "/");
    return [
      "--- /dev/null",
      `+++ b/${displayPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((line) => `+${line}`),
    ].join("\n");
  }

  function generatedArtifactMediaType(file: string, changeKind: "create" | "edit" | "delete"): string | undefined {
    const extension = path.extname(file).toLowerCase();
    const durableMedia = ({
      ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
      ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ".jar": "application/java-archive",
    } as Record<string, string>)[extension];
    if (durableMedia) return durableMedia;
    // Edits to source/config files should not continually republish the whole
    // repository into Project files. Newly created files, however, are durable
    // outputs regardless of extension; unknown formats remain download-only.
    if (changeKind !== "create") return undefined;
    return ({
      ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv",
      ".json": "application/json", ".html": "text/html", ".zip": "application/zip",
    } as Record<string, string>)[extension] ?? "application/octet-stream";
  }

  function clearRunLeaseTimer(run: ActiveRun): void {
    if (!run.leaseTimer) return;
    clearExecutionLeaseTimer(run.leaseTimer);
    run.leaseTimer = undefined;
  }

  function clearRunLivenessTimer(run: ActiveRun): void {
    if (!run.livenessTimer) return;
    clearExecutionLeaseTimer(run.livenessTimer);
    run.livenessTimer = undefined;
  }

  function resolveSilenceNotice(run: ActiveRun): void {
    try {
      context.resolveOperationalNotification(`provider-silence:${run.executionId}`, true);
    } catch (error) {
      logWarn({ err: error }, "Could not resolve provider silence notice");
    }
  }

  function scheduleRuntimeLivenessHeartbeat(agentId: string, run: ActiveRun): void {
    clearRunLivenessTimer(run);
    if (!run.runtimeSession) return;
    run.livenessTimer = setExecutionLeaseTimer(() => {
      run.livenessTimer = undefined;
      if (isClosed() || !ownsActiveRunForAuditDrain(agentId, run)) return;
      let alive = false;
      try { alive = run.runtimeSession?.isAlive() === true; } catch { /* failed liveness checks do not renew */ }
      if (!alive) return;
      const now = executionLeaseNow();
      if (run.pendingRuntimeApprovals?.size || backgroundTasksPending(run, now)) {
        if (run.ownershipState === "stalled") {
          transitionRun(agentId, run, "running");
          resolveSilenceNotice(run);
        }
      } else if (run.ownershipState === "running" &&
          now - Date.parse(run.lastEventReceivedAt ?? run.startedAt) >= executionLeaseMs) {
        try {
          const agent = store.getAgent(agentId);
          context.createOperationalNotification({
            dedupeKey: `provider-silence:${run.executionId}`,
            category: "provider", severity: "attention", agentId, projectId: agent?.projectId,
            conversationId: run.conversationId,
            title: "Provider has been quiet",
            body: "The provider is still running and has sent no updates recently. Open the Agent to inspect the Run or stop it.",
            action: { kind: "open_agent", targetId: agentId },
          });
          transitionRun(agentId, run, "stalled");
        } catch (error) {
          logWarn({ err: error }, "Could not record provider silence notice");
        }
      }
      if (renewExecutionLease(agentId, run)) scheduleRuntimeLivenessHeartbeat(agentId, run);
    }, executionHeartbeatMs);
    run.livenessTimer.unref?.();
  }

  function expireExecutionLease(agentId: string, run: ActiveRun): void {
    if (isClosed() || activeRuns.get(agentId) !== run) return;
    const remaining = Date.parse(run.leaseExpiresAt) - executionLeaseNow();
    if (remaining > 0) {
      run.leaseTimer = setExecutionLeaseTimer(() => expireExecutionLease(agentId, run), remaining);
      run.leaseTimer.unref?.();
      return;
    }

    // Scheduler settlement fences work, not teardown of this exact local Run.
    if (!ownsActiveRunForAuditDrain(agentId, run)) {
      void closeRunBrowser(agentId, run, "scheduler_fenced_lease_expired");
      closeLinkPreviewsForAgent(agentId, "scheduler fenced lease expired");
      clearRunLeaseTimer(run);
      clearRunLivenessTimer(run);
      agentMessageCapabilities.delete(run.messageCapability);
      const runtime = persistentRuntimeForTermination(agentId);
      if (runtime) teardownPersistentRuntimeInBackground(agentId, runtime, "scheduler fenced lease expiry");
      run.controller.abort();
      notifyScheduler();
      return;
    }
    // Delete the claim and revoke capabilities before aborting. Any synchronous
    // or late async continuation from this generation therefore fails its CAS.
    void closeRunBrowser(agentId, run, "run_lease_expired");
    activeRuns.delete(agentId);
    resolveSilenceNotice(run);
    drainDeploymentIdleAuthorities();
    closeLinkPreviewsForAgent(agentId, "run lease expired");
    clearRunLeaseTimer(run);
    clearRunLivenessTimer(run);
    agentMessageCapabilities.delete(run.messageCapability);
    if (scheduledSessionRollovers.delete(agentId)) {
      const abandonedHandoff = store.continuationHandoffForRun(agentId, run.runId);
      if (abandonedHandoff && !abandonedHandoff.consumedAt) {
        store.consumeContinuationHandoff(agentId, abandonedHandoff.id, run.runId);
      }
    }
    try {
      coordinationV3.failRun({
        runId: run.v3SchedulerRunId!,
        fencingToken: run.v3FencingToken!,
        workerId: coordinationV3WorkerId,
        sameRunResumable: Boolean(run.runtimeSession?.isAlive()),
      });
    } catch { /* the advanced fence already rejects late runtime output */ }
    const lifecycle = store.appendEvent(agentId, {
      type: "agent_lifecycle", status: "failed", reason: "execution_lease_expired", executionId: run.executionId,
    });
    publish(agentId, lifecycle);
    publishMessageDeliveryChanged(agentId);
    notifyManagerOfChildFailure(agentId, run.executionId, "execution lease expired");
    const persistentRuntime = persistentRuntimeForTermination(agentId);
    if (persistentRuntime) {
      teardownPersistentRuntimeInBackground(agentId, persistentRuntime, "execution lease expiry");
    }
    run.controller.abort();
    notifyScheduler();
  }

  function renewExecutionLease(agentId: string, run: ActiveRun): boolean {
    if (!ownsActiveRunForAuditDrain(agentId, run)) return false;
    clearRunLeaseTimer(run);
    run.leaseExpiresAt = leaseExpiry();
    run.leaseTimer = setExecutionLeaseTimer(() => expireExecutionLease(agentId, run), executionLeaseMs);
    run.leaseTimer.unref?.();
    if (run.v3SchedulerRunId && run.v3FencingToken !== undefined) {
      coordinationV3.renewLease(
        run.v3SchedulerRunId,
        run.v3FencingToken,
        coordinationV3WorkerId,
        coordinationV3LeaseMs,
      );
    }
    return true;
  }

  function claimActiveRun(agentId: string, run: ActiveRun): void {
    activeRuns.set(agentId, run);
    context.onRunClaimed?.(agentId, run);
    renewExecutionLease(agentId, run);
  }

  function releaseActiveRun(agentId: string, run: ActiveRun, state: "completed" | "failed" | "cancelled"): boolean {
    if (activeRuns.get(agentId) !== run) return false;
    void closeRunBrowser(agentId, run, `run_${state}`);
    if (!run.v3SchedulerRunId || run.v3FencingToken === undefined ||
        !coordinationV3.ownsRunForCleanup(run.v3SchedulerRunId, run.v3FencingToken, coordinationV3WorkerId)) return false;
    activeRuns.delete(agentId);
    resolveSilenceNotice(run);
    drainDeploymentIdleAuthorities();
    closeLinkPreviewsForAgent(agentId, `run ${state}`);
    clearRunLeaseTimer(run);
    clearRunLivenessTimer(run);
    return true;
  }

  return {
    claimActiveRun,
    clearRunLeaseTimer,
    clearRunLivenessTimer,
    generatedArtifactMediaType,
    normalizeProviderFileDiff,
    normalizeRuntimeFileChange,
    persistRuntimeEvent,
    receiveRuntimeEvent,
    releaseActiveRun,
    renewExecutionLease,
    scheduleRuntimeLivenessHeartbeat,
    transitionRun,
  };
}
