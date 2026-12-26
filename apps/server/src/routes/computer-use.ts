import { Readable } from "node:stream";
import { CAPABILITY_IDS, PONDEROSA_COMPUTER_USE_TOOL, SAVED_BROWSER_SCOPE_ID, type AgentEvent, type ComputerUseApp, type ComputerUseCursorState, type ComputerUseStatus } from "@ponderosa/core";
import { CapabilityPolicyStore, type AgentStore, type WorkspaceStore } from "@ponderosa/agents";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ActiveRun, AgentMessageCapability } from "../app-contracts.js";
import type { BrowserProfileAuthority } from "../browser-profile-authority.js";
import { managedBrowserDisabled, validateBrowserUrl } from "../browser-security.js";
import { linuxBrowserBrokerAvailable, startLinuxBrokeredBrowser } from "../computer-use/linux-browser-client.js";
import { startMacBrowserComputerUse } from "../computer-use/mac-browser-driver.js";
import { discoverMacDesktopWindows, macDesktopAvailable, macDesktopDiagnostics, requestMacDesktopPermission, startMacDesktop } from "../computer-use/mac-desktop-driver.js";
import { ComputerUseError, type ComputerUseSessions, type DesktopLaunch } from "../computer-use/session.js";
import { findBrowserExecutable } from "../chrome-cdp-driver.js";

interface Context {
  store: AgentStore;
  workspace: WorkspaceStore;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  sessions: ComputerUseSessions;
  browserProfiles: BrowserProfileAuthority;
  browserProfileRoot: string;
  managedBrowserEnabled?: boolean;
  available(): boolean;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  liveOwner(projectId: string, agentId: string, conversationId: string): boolean;
  publishWorkspaceSince(cursor: number): void;
  notifyScheduler(): void;
  report(agentId: string, run: ActiveRun, event: Extract<AgentEvent, { type: "computer_use_control" }>): void;
}

export function computerUseBrowserAvailable(): boolean {
  return process.platform === "darwin" ? Boolean(findBrowserExecutable()) : linuxBrowserBrokerAvailable();
}

async function openSavedBrowser(context: Context, options: DesktopLaunch, profileId: string, allowed: () => boolean, initialUrl: string) {
  const { browserProfiles, browserProfileRoot } = context;
  const checkAccess = () => {
    options.signal.throwIfAborted();
    if (!allowed()) throw new ComputerUseError(403, "saved_browser_access_required", "This Run needs access to the current saved browser.");
    browserProfiles.retainedBrowsers.assertClear({ profileId });
  };
  checkAccess();
  const profile = browserProfiles.getProfile(SAVED_BROWSER_SCOPE_ID, profileId);
  if (!profile) throw new ComputerUseError(503, "saved_browser_unavailable", "The saved browser profile is unavailable.");
  const lease = await browserProfiles.acquire(options.sessionId, {
    profileMode: "trusted", profileId, profileName: profile.name,
  }, AbortSignal.any([options.signal, AbortSignal.timeout(6_000)]), () => {}).catch(error => {
    if (options.signal.aborted) throw error;
    throw new ComputerUseError(409, "saved_browser_occupied", "The saved browser is in use. Close it in the Browser panel before opening it here.");
  });
  try {
    checkAccess();
    const desktop = process.platform === "linux"
      ? await startLinuxBrokeredBrowser({ profileId: profile.id.replaceAll("-", ""), signal: options.signal, initialUrl })
      : await startMacBrowserComputerUse({
          sessionId: options.sessionId, lease, profileRoot: browserProfileRoot, signal: options.signal, initialUrl,
        });
    return { ...desktop, close: async () => {
      await desktop.close();
      lease.release();
    } };
  } catch (error) {
    if (error && typeof error === "object" && "retryCleanup" in error && typeof error.retryCleanup === "function") {
      const retry = error.retryCleanup as () => Promise<void>;
      throw Object.assign(new Error("Computer Use browser cleanup is pending."), {
        retryCleanup: async () => {
          await retry();
          lease.release();
        },
      });
    }
    lease.release();
    throw error;
  }
}

function handleError(error: unknown, reply: FastifyReply) {
  if (error instanceof ComputerUseError) return reply.code(error.status).send({ code: error.code, error: error.message });
  return reply.code(503).send({ code: "desktop_unavailable", error: "The Engine desktop is unavailable." });
}

function isMacBundleId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(value);
}

function isMacWindowId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

async function measure<T>(
  request: FastifyRequest, fields: { stage: string; runId?: string; sessionId?: string; revision?: number },
  action: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let outcome = "ok";
  try {
    return await action();
  } catch (error) {
    outcome = error instanceof ComputerUseError ? error.code : "desktop_unavailable";
    throw error;
  } finally {
    // This record deliberately omits input, URLs, and frame contents.
    request.log.info({ ...fields, outcome, durationMs: performance.now() - start }, "Computer Use operation");
  }
}

export function registerComputerUseRoutes(app: FastifyInstance, context: Context): void {
  const { store, workspace, sessions } = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const assertManagedTarget = (target: ComputerUseApp) => {
    if (target === "browser" && context.managedBrowserEnabled === false) {
      throw new ComputerUseError(503, managedBrowserDisabled.code, managedBrowserDisabled.error);
    }
  };
  const enabled = () => workspace.getPreferences().computerUseEnabled === true;
  const macDesktopAllowed = () => workspace.getPreferences().computerUseMacDesktopAllowed === true;
  const status = (): ComputerUseStatus => {
    const active = sessions.statuses();
    return {
      enabled: enabled(), available: context.available(), session: active[0],
      ...(macDesktopAvailable() ? { macDesktop: { allowed: macDesktopAllowed() }, sessions: active } : {}),
    };
  };

  app.get("/api/computer-use", async () => status());
  app.get("/api/computer-use/mac-desktop/permission", async () => macDesktopDiagnostics());
  app.post<{ Body: { permission?: unknown } }>("/api/computer-use/mac-desktop/permission", async (request, reply) => {
    if (!enabled() || !macDesktopAllowed()) {
      return reply.code(409).send({ error: "Allow Mac Desktop control in Computer Use settings first." });
    }
    const permission = request.body?.permission;
    if (permission !== "screenRecording" && permission !== "accessibility") {
      return reply.code(400).send({ error: "Choose Screen Recording or Accessibility." });
    }
    try {
      await requestMacDesktopPermission(permission);
      return macDesktopDiagnostics();
    } catch (error) { return handleError(error, reply); }
  });
  app.patch<{ Body: { enabled?: unknown; allowMacDesktop?: unknown } }>("/api/computer-use", async (request, reply) => {
    const next = request.body?.enabled;
    const allowDesktop = request.body?.allowMacDesktop;
    if (typeof next !== "boolean") return reply.code(400).send({ error: "Choose whether to enable Computer Use." });
    if (allowDesktop !== undefined && (typeof allowDesktop !== "boolean" || (allowDesktop && (!next || !macDesktopAvailable())))) {
      return reply.code(400).send({ error: "Mac Desktop control requires the installed macOS package." });
    }
    if (next && !context.available()) return reply.code(503).send({ error: "No supported desktop driver is available on this Engine." });
    const nextDesktop = next && (allowDesktop ?? macDesktopAllowed());
    if (next !== enabled() || nextDesktop !== macDesktopAllowed()) {
      const cursor = workspace.cursor();
      workspace.updatePreferences({ computerUseEnabled: next, computerUseMacDesktopAllowed: nextDesktop });
      context.publishWorkspaceSince(cursor);
      context.notifyScheduler();
    }
    try {
      if (!next) await sessions.shutdown();
      else if (!nextDesktop) await sessions.shutdown("desktop");
      return status();
    } catch (error) { return handleError(error, reply); }
  });

  app.get<{ Querystring: { sessionId?: string } }>("/api/computer-use/frame", async (request, reply) => {
    try {
      const session = sessions.byOperator(request.query.sessionId);
      assertManagedTarget(session.app);
      const { png, view, epoch, viewerProof } = await measure(request, { stage: "viewer_preview", sessionId: session.id, revision: session.revision },
        () => sessions.frame(session, true));
      if (viewerProof) reply.header("x-ponderosa-frame-proof", viewerProof);
      return reply.type("image/png").header("cache-control", "private, no-store")
        .header("x-ponderosa-frame-revision", String(view.revision))
        .header("x-ponderosa-frame-epoch", String(epoch)).send(png);
    } catch (error) { return handleError(error, reply); }
  });

  app.get<{ Querystring: { sessionId?: string; stream?: string } }>("/api/computer-use/cursor", async (request, reply) => {
    try {
      const session = sessions.byOperator(request.query.sessionId);
      assertManagedTarget(session.app);
      reply.header("cache-control", "private, no-store");
      if (request.query.stream !== "1") return reply.send(sessions.cursor(session));
      let pending: ComputerUseCursorState | undefined;
      let canWrite = false;
      const writePending = () => {
        if (!canWrite || !pending || cursorEvents.destroyed) return;
        const view = pending;
        pending = undefined;
        canWrite = cursorEvents.push(`event: cursor\ndata: ${JSON.stringify(view)}\n\n`);
      };
      const cursorEvents = new Readable({
        highWaterMark: 1,
        read() {
          canWrite = true;
          writePending();
        },
      });
      const unsubscribe = sessions.watchCursor(session, view => {
        // A slow viewer needs the current position, not a backlog of mouse moves.
        pending = view;
        writePending();
      });
      const finish = () => {
        clearTimeout(timeout);
        session.controller.signal.removeEventListener("abort", finish);
        unsubscribe();
        cursorEvents.push(null);
      };
      const timeout = setTimeout(finish, 30_000).unref();
      session.controller.signal.addEventListener("abort", finish, { once: true });
      cursorEvents.once("close", () => {
        clearTimeout(timeout);
        unsubscribe();
        session.controller.signal.removeEventListener("abort", finish);
      });
      reply.raw.once("close", () => cursorEvents.destroy());
      return reply.type("text/event-stream; charset=utf-8").header("x-accel-buffering", "no").send(cursorEvents);
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { sessionId?: unknown; epoch?: unknown } }>("/api/computer-use/foreground", async (request, reply) => {
    try {
      const session = sessions.byOperator(request.body?.sessionId);
      assertManagedTarget(session.app);
      await sessions.approveForeground(session, request.body?.epoch);
      return status();
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { sessionId?: unknown; input?: unknown; revision?: unknown; viewerProof?: unknown } }>("/api/computer-use/input", { bodyLimit: 8 * 1024 }, async (request, reply) => {
    try {
      const session = sessions.byOperator(request.body?.sessionId);
      assertManagedTarget(session.app);
      return await measure(request, { stage: "operator_input", sessionId: session.id, revision: session.revision },
        () => sessions.input(session, true, request.body?.input, request.body?.revision, request.body?.viewerProof));
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { sessionId?: unknown } }>("/api/computer-use/stop", async (request, reply) => {
    try {
      await sessions.stop(sessions.byOperator(request.body?.sessionId));
      return status();
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { operation?: unknown; app?: unknown; input?: unknown; revision?: unknown; url?: unknown; bundleId?: unknown; windowId?: unknown; observe?: unknown; foreground?: unknown; waitFor?: unknown } }>(
    "/api/agent-computer-use", { bodyLimit: 8 * 1024 }, async (request, reply) => {
      const token = request.headers.authorization?.replace(/^Bearer\s+/iu, "");
      const capability = token ? context.capabilities.get(token) : undefined;
      const run = capability ? context.activeRuns.get(capability.agentId) : undefined;
      const agent = capability ? store.getAgent(capability.agentId) : undefined;
      if (!capability || !run || !agent || !context.ownsRun(capability, run) || run.messageCapability !== token) {
        return reply.code(401).send({ error: "Computer Use requires an authorized active Run." });
      }
      let savedProfileId: string | undefined;
      const savedBrowserAllowed = () => Boolean(savedProfileId &&
        context.browserProfiles.savedBrowser()?.profileId === savedProfileId &&
        context.browserProfiles.hasSavedBrowserAccess(agent.projectId, agent.id));
      const authorized = (target: ComputerUseApp) => {
        if (!enabled() || capability.inputVerificationPending || context.capabilities.get(token!) !== capability ||
            context.activeRuns.get(agent.id) !== run || !context.ownsRun(capability, run) ||
            run.runtimeEngineId !== "codex" || !capability.availableToolNames.includes(PONDEROSA_COMPUTER_USE_TOOL.name)) return false;
        if (target === "desktop" && !macDesktopAllowed()) return false;
        if (target === "browser" && context.managedBrowserEnabled === false) return false;
        const current = store.getAgent(agent.id);
        const chat = store.getConversation(agent.conversationId);
        if (current?.conversationId !== agent.conversationId || current.projectId !== agent.projectId ||
            chat?.projectId !== agent.projectId || chat.deletedAt || run.conversationId !== chat.id ||
            capability.conversationId !== chat.id || !context.liveOwner(agent.projectId, agent.id, chat.id)) return false;
        try {
          const { restrictedCapabilityIds } = policies.resolveForAgent(agent.id, run.runId);
          return !restrictedCapabilityIds.includes(CAPABILITY_IDS.computerUse) &&
            !restrictedCapabilityIds.includes(CAPABILITY_IDS.filesystemWrite) &&
            (target === "editor" || (!restrictedCapabilityIds.includes(CAPABILITY_IDS.browserRead) &&
              !restrictedCapabilityIds.includes(CAPABILITY_IDS.browserInteract))) &&
            (target !== "browser" || savedBrowserAllowed());
        } catch { return false; }
      };
      const sendObservation = ({ png, view }: Awaited<ReturnType<ComputerUseSessions["frame"]>>) => {
        const { agentName: _privateName, ...metadata } = view;
        return reply.type("image/png").header("x-ponderosa-computer-view", JSON.stringify(metadata)).send(png);
      };
      try {
        const { operation, app: target, input, revision, url, bundleId, windowId, observe, foreground, waitFor } = request.body ?? {};
        if (target === "browser" && operation !== "close") assertManagedTarget(target);
        const observeCompleted = async (view: NonNullable<ComputerUseStatus["session"]>, before?: Buffer) => {
          if (observe !== true) return view;
          try {
            const current = sessions.byAgent(run);
            if (current.id === view.id) {
              const frame = await measure(request, {
                stage: "post_action_observation", runId: run.runId, sessionId: current.id, revision: current.revision,
              }, () => sessions.frame(current, false));
              if (view.clickReceipt) {
                frame.view = { ...frame.view, clickReceipt: {
                  ...view.clickReceipt, visualChange: before ? (frame.png.equals(before) ? "unchanged" : "changed") : undefined,
                } };
              }
              return sendObservation(frame);
            }
          } catch {
            // The open or input succeeded. A failed capture must never invite replay.
          }
          return { ...view, observationError: "The action completed. Inspect again before the next input." };
        };
        if (operation === "list_windows") {
          if (target !== "desktop" || !isMacBundleId(bundleId)) {
            return reply.code(400).send({ code: "mac_app_required", error: "List Mac windows with the target app’s bundle ID." });
          }
          if (!authorized("desktop")) return reply.code(403).send({ code: "desktop_restricted", error: "Desktop access is restricted for this Run." });
          const windows = await discoverMacDesktopWindows(bundleId, run.controller.signal);
          if (!authorized("desktop")) return reply.code(403).send({ code: "desktop_restricted", error: "Desktop access is restricted for this Run." });
          return reply.header("cache-control", "no-store").send({ windows });
        }
        if (operation === "open") {
          if (target !== "editor" && target !== "browser" && target !== "desktop") {
            return reply.code(400).send({ error: "Choose desktop, editor, or browser." });
          }
          if (!context.available()) return reply.code(503).send({ error: "Computer Use is unavailable on this Engine." });
          if (target === "editor" && process.platform !== "linux") {
            return reply.code(400).send({ code: "app_unavailable", error: "Editor is available on Linux. Use Desktop for Mac apps." });
          }
          let launch: ((options: DesktopLaunch) => ReturnType<typeof openSavedBrowser>) | undefined;
          if (target === "desktop") {
            if (!macDesktopAvailable()) return reply.code(503).send({ code: "app_unavailable", error: "The Mac Desktop requires the installed Ponderosa Engine package." });
            if (!macDesktopAllowed()) return reply.code(403).send({ code: "mac_desktop_consent_required", error: "Ask the operator to allow Mac Desktop control in Computer Use settings." });
            if (!isMacBundleId(bundleId)) {
              return reply.code(400).send({ code: "mac_app_required", error: "Open Mac Desktop with the target app’s bundle ID." });
            }
            if (windowId !== undefined && !isMacWindowId(windowId)) {
              return reply.code(400).send({ code: "invalid_window", error: "Select a window ID from the Mac window list." });
            }
            let browserUrl: string | undefined;
            if (url !== undefined) {
              if (!["com.google.chrome", "com.apple.safari"].includes(bundleId.toLowerCase()) || typeof url !== "string") {
                return reply.code(400).send({ code: "invalid_url", error: "Native URL open requires a Safari or Google Chrome target." });
              }
              try { browserUrl = validateBrowserUrl(url); }
              catch { return reply.code(400).send({ code: "invalid_url", error: "Open the browser with an HTTP or HTTPS URL." }); }
            }
            launch = options => startMacDesktop(options, bundleId, foreground === true, browserUrl, waitFor === "window", windowId as string | undefined);
          }
          if (target === "browser") {
            if (!computerUseBrowserAvailable()) return reply.code(503).send({ code: "app_unavailable", error: "The Computer Use browser is unavailable. Use the existing Browser panel or tools." });
            const profileId = savedProfileId = context.browserProfiles.savedBrowser()?.profileId;
            if (!profileId || !savedBrowserAllowed()) return reply.code(403).send({ code: "saved_browser_access_required", error: "Ask the operator to grant this Agent access to the saved browser in Browser settings." });
            let initialUrl: string;
            try { initialUrl = validateBrowserUrl(typeof url === "string" ? url : ""); }
            catch { return reply.code(400).send({ code: "invalid_url", error: "Open Browser with a valid HTTP or HTTPS URL." }); }
            const parsed = new URL(initialUrl);
            if (process.platform === "linux" && (parsed.protocol !== "https:" || parsed.port)) {
              return reply.code(400).send({ code: "invalid_url", error: "Open Browser with an approved HTTPS origin on port 443." });
            }
            launch = options => openSavedBrowser(context, options, profileId, () => authorized("browser"), initialUrl);
          }
          return await observeCompleted(await sessions.open({
            run, agentName: agent.title,
            signal: run.controller.signal, authorized,
            report: (phase, app) => context.report(agent.id, run, {
              type: "computer_use_control", executionId: run.executionId, phase, app,
            }),
          }, target, launch, target === "desktop" ? (bundleId as string).toLowerCase() : undefined,
          target === "desktop" ? { foreground: foreground === true, windowId: windowId as string | undefined } : undefined));
        }
        const session = sessions.byAgent(run);
        if (operation !== "close") assertManagedTarget(session.app);
        if (operation === "select_window") {
          if (!isMacWindowId(windowId)) return reply.code(400).send({ code: "invalid_window", error: "Select a window ID from the Mac window list." });
          return await observeCompleted(await sessions.selectWindow(session, windowId));
        }
        if (operation === "inspect" || operation === "wait_for_operator") {
          return sendObservation(await measure(request, {
            stage: operation, runId: run.runId, sessionId: session.id, revision: session.revision,
          }, () => operation === "inspect" ? sessions.frame(session, false) :
            sessions.waitForOperator(session, waitFor === "window" || waitFor === "control" || waitFor === "foreground" ? waitFor : undefined)));
        }
        if (operation === "input") {
          const before = session.authorizedFrame;
          const view = await measure(request, {
            stage: "agent_input", runId: run.runId, sessionId: session.id,
            revision: typeof revision === "number" && Number.isSafeInteger(revision) ? revision : undefined,
          }, () => sessions.input(session, false, input, revision));
          if (view.clickReceipt) request.log.info({
            runId: run.runId, sessionId: session.id, revision: view.revision, method: view.clickReceipt.method,
          }, "Computer Use click dispatched");
          return await observeCompleted(view, before);
        }
        if (operation === "close") {
          await sessions.close(session);
          return { closed: true };
        }
        return reply.code(400).send({ error: "Unknown Computer Use operation." });
      } catch (error) { return handleError(error, reply); }
    },
  );
}
