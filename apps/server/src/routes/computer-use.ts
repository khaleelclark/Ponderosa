import { CAPABILITY_IDS, PONDEROSA_COMPUTER_USE_TOOL, type AgentEvent, type ComputerUseApp, type ComputerUseStatus } from "@ponderosa/core";
import { CapabilityPolicyStore, type AgentStore, type WorkspaceStore } from "@ponderosa/agents";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ActiveRun, AgentMessageCapability } from "../app-contracts.js";
import { ComputerUseError, type ComputerUseSessions } from "../computer-use/session.js";

interface Context {
  store: AgentStore;
  workspace: WorkspaceStore;
  activeRuns: ReadonlyMap<string, ActiveRun>;
  capabilities: ReadonlyMap<string, AgentMessageCapability>;
  sessions: ComputerUseSessions;
  available(): boolean;
  ownsRun(capability: AgentMessageCapability, run: ActiveRun | undefined): boolean;
  liveOwner(projectId: string, agentId: string, conversationId: string): boolean;
  publishWorkspaceSince(cursor: number): void;
  notifyScheduler(): void;
  report(agentId: string, run: ActiveRun, event: Extract<AgentEvent, { type: "computer_use_control" }>): void;
}

function handleError(error: unknown, reply: FastifyReply) {
  if (error instanceof ComputerUseError) return reply.code(error.status).send({ code: error.code, error: error.message });
  return reply.code(503).send({ code: "desktop_unavailable", error: "The Engine desktop is unavailable." });
}

export function registerComputerUseRoutes(app: FastifyInstance, context: Context): void {
  const { store, workspace, sessions } = context;
  const policies = new CapabilityPolicyStore(store.sqlite);
  const enabled = () => workspace.getPreferences().computerUseEnabled === true;
  const status = (): ComputerUseStatus => ({ enabled: enabled(), available: context.available(), session: sessions.status() });

  app.get("/api/computer-use", async () => status());
  app.patch<{ Body: { enabled?: unknown } }>("/api/computer-use", async (request, reply) => {
    const next = request.body?.enabled;
    if (typeof next !== "boolean") return reply.code(400).send({ error: "Choose whether to enable Computer Use." });
    if (next && !context.available()) return reply.code(503).send({ error: "No supported desktop driver is available on this Engine." });
    if (next !== enabled()) {
      const cursor = workspace.cursor();
      workspace.updatePreferences({ computerUseEnabled: next });
      context.publishWorkspaceSince(cursor);
      context.notifyScheduler();
    }
    try {
      if (!next) await sessions.shutdown();
      return status();
    } catch (error) { return handleError(error, reply); }
  });

  app.get<{ Querystring: { sessionId?: string } }>("/api/computer-use/frame", async (request, reply) => {
    try {
      const { png, view } = await sessions.frame(sessions.byOperator(request.query.sessionId), true);
      return reply.type("image/png").header("x-ponderosa-frame-revision", String(view.revision)).send(png);
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { sessionId?: unknown; input?: unknown; revision?: unknown } }>("/api/computer-use/input", { bodyLimit: 8 * 1024 }, async (request, reply) => {
    try {
      const session = sessions.byOperator(request.body?.sessionId);
      return await sessions.input(session, true, request.body?.input, request.body?.revision);
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { sessionId?: unknown } }>("/api/computer-use/stop", async (request, reply) => {
    try {
      await sessions.stop(sessions.byOperator(request.body?.sessionId));
      return status();
    } catch (error) { return handleError(error, reply); }
  });

  app.post<{ Body: { operation?: unknown; app?: unknown; input?: unknown; revision?: unknown } }>(
    "/api/agent-computer-use", { bodyLimit: 8 * 1024 }, async (request, reply) => {
      const token = request.headers.authorization?.replace(/^Bearer\s+/iu, "");
      const capability = token ? context.capabilities.get(token) : undefined;
      const run = capability ? context.activeRuns.get(capability.agentId) : undefined;
      const agent = capability ? store.getAgent(capability.agentId) : undefined;
      if (!capability || !run || !agent || !context.ownsRun(capability, run) || run.messageCapability !== token) {
        return reply.code(401).send({ error: "Computer Use requires an authorized active Run." });
      }
      const authorized = (target: ComputerUseApp) => {
        if (!enabled() || capability.inputVerificationPending || context.capabilities.get(token!) !== capability ||
            context.activeRuns.get(agent.id) !== run || !context.ownsRun(capability, run) ||
            run.runtimeEngineId !== "codex" || !capability.availableToolNames.includes(PONDEROSA_COMPUTER_USE_TOOL.name)) return false;
        const current = store.getAgent(agent.id);
        const chat = store.getConversation(agent.conversationId);
        if (current?.conversationId !== agent.conversationId || current.projectId !== agent.projectId ||
            chat?.projectId !== agent.projectId || chat.deletedAt || run.conversationId !== chat.id ||
            capability.conversationId !== chat.id || !context.liveOwner(agent.projectId, agent.id, chat.id)) return false;
        try {
          const { restrictedCapabilityIds } = policies.resolveForAgent(agent.id, run.runId);
          return !restrictedCapabilityIds.includes(CAPABILITY_IDS.computerUse) &&
            !restrictedCapabilityIds.includes(CAPABILITY_IDS.filesystemWrite) &&
            (target !== "browser" || (!restrictedCapabilityIds.includes(CAPABILITY_IDS.browserRead) &&
              !restrictedCapabilityIds.includes(CAPABILITY_IDS.browserInteract)));
        } catch { return false; }
      };
      try {
        const { operation, app: target, input, revision } = request.body ?? {};
        if (operation === "open") {
          if (target === "browser") return reply.code(503).send({ code: "app_unavailable", error: "The desktop browser is unavailable. Use the existing Browser panel or tools." });
          if (target !== "editor") return reply.code(400).send({ error: "Choose editor." });
          if (!context.available()) return reply.code(503).send({ error: "Computer Use is unavailable on this Engine." });
          return await sessions.open({
            run, agentName: agent.title,
            signal: run.controller.signal, authorized,
            report: (phase, app) => context.report(agent.id, run, {
              type: "computer_use_control", executionId: run.executionId, phase, app,
            }),
          }, target);
        }
        const session = sessions.byAgent(run);
        if (operation === "inspect" || operation === "wait_for_operator") {
          const { png, view } = operation === "inspect"
            ? await sessions.frame(session, false) : await sessions.waitForOperator(session);
          // Keep the frame and view metadata on the same response. Only ASCII
          // coordinates and capability IDs travel in the internal HTTP header.
          const { agentName: _privateName, ...metadata } = view;
          return reply.type("image/png").header("x-ponderosa-computer-view", JSON.stringify(metadata)).send(png);
        }
        if (operation === "input") return await sessions.input(session, false, input, revision);
        if (operation === "close") {
          await sessions.close(session);
          return { closed: true };
        }
        return reply.code(400).send({ error: "Unknown Computer Use operation." });
      } catch (error) { return handleError(error, reply); }
    },
  );
}
