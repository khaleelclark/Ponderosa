import type { AgentStore } from "@ponderosa/agents";
import { authoredResourceFamily, authoredResourceNavigationPath, ownedChatPath, projectChatPath } from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import { activeChatResourceOwner, artifactInProduct, resourceInProduct } from "../product-scope.js";

const base = "https://ponderosa.invalid";
function localUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 4096 || !/^\/(?!\/)/u.test(value) || /[\\\u0000-\u0020]/u.test(value)) return;
  const url = new URL(value, base);
  if (url.origin === base) return url;
}

function decoded(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const id = decodeURIComponent(value);
    if (id.length <= 256 && !/[\/\\?#\u0000-\u0020]/u.test(id)) return id;
  } catch { /* Invalid route segment. */ }
}

function chatOwner(store: AgentStore, id: string) {
  const owner = activeChatResourceOwner(store, "chat", id);
  if (owner) return { id, ...owner };
}

function agentOwner(store: AgentStore, id: string) {
  const owner = activeChatResourceOwner(store, "agent", id);
  const agent = owner && store.getAgent(id);
  if (owner && agent?.conversationId) return { id: agent.conversationId, ...owner };
}

function nestedOwner(store: AgentStore, url: URL) {
  const parts = url.pathname.replace(/\/$/u, "").split("/");
  const [, root, rawProject, kind, rawId, ...suffix] = parts;
  if (root !== "projects") return;
  const projectId = decoded(rawProject), id = decoded(rawId);
  if (!projectId || !id) return;
  const owner = kind === "chats" && !suffix.length ? chatOwner(store, id)
    : (kind === "agents" || kind === "reviews") && !suffix.length ||
      kind === "agents" && suffix.length === 3 && suffix[0] === "runs" && decoded(suffix[1]) && suffix[2] === "browser"
      ? agentOwner(store, id) : undefined;
  if (owner?.projectId === projectId) return owner;
}

function workflowPath(store: AgentStore, url: URL): string | undefined {
  const query = url.searchParams;
  const keys = ["branch", "execution", "step", "chat", "workspace"];
  if (query.has("diagnostic") || keys.some(key => query.getAll(key).length > 1 || query.has(key) && !query.get(key))) return;
  const executionId = query.get("execution"), stepId = query.get("step"), chatId = query.get("chat");
  let branchId = query.get("branch");
  if (executionId) {
    const execution = store.sqlite.prepare("SELECT branch_id FROM branch_executions WHERE id=?").get(executionId) as { branch_id: string } | undefined;
    if (!execution || branchId && execution.branch_id !== branchId) return;
    branchId = execution.branch_id;
  }
  const chat = chatId ? chatOwner(store, chatId) : undefined;
  if (chatId) {
    if (!chat?.branchId || branchId && chat.branchId !== branchId || chat.executionId !== executionId) return;
    branchId = chat.branchId;
  }
  if (!branchId || !resourceInProduct(store, "branch", branchId, "branches")) return;
  if (stepId && (!executionId || (query.has("tab") && query.get("tab") !== "executions") || !store.sqlite.prepare("SELECT 1 FROM branch_step_executions WHERE id=? AND execution_id=?").get(stepId, executionId))) return;

  if (query.has("workspace")) {
    const nested = localUrl(query.get("workspace"));
    if (!nested || !chat) return;
    const owner = nestedOwner(store, nested);
    // Explicit nested File, Work, and Browser links keep the existing Chat UI
    // and its data access checks. They still need to name this exact Project.
    const alreadyScoped = nested.pathname === `/projects/${encodeURIComponent(chat.projectId)}/files/view`
      || nested.pathname === `/projects/${encodeURIComponent(chat.projectId)}/work`
      || nested.pathname === `/projects/${encodeURIComponent(chat.projectId)}/browser`;
    if (owner?.id !== chat.id && !alreadyScoped) return;
    const nestedChat = nested.searchParams.get("chat") ?? nested.searchParams.get("conversationId");
    const nestedAgent = nested.searchParams.get("agentId");
    if (nestedChat && nestedChat !== chat.id || nestedAgent && agentOwner(store, nestedAgent)?.id !== chat.id) return;
  }
  if (!query.has("branch")) query.set("branch", branchId);
  if (chat && !stepId && !query.has("tab")) query.set("tab", "chats");
  return url.pathname + url.search + url.hash;
}

function artifactPath(store: AgentStore, url: URL): string | undefined {
  const match = /^\/projects\/([^/]+)\/(?:(?:agents\/([^/]+)\/(generated-artifacts|browser-artifacts))|artifacts)\/([^/]+)(?:\/(preview|download))?\/?$/u.exec(url.pathname);
  if (!match) return;
  const project = decoded(match[1]), agent = decoded(match[2]), id = decoded(match[4]);
  if (!project || !id || match[2] && !agent) return;
  const scope = artifactInProduct(store, project, id, "dev") ? "/api"
    : artifactInProduct(store, project, id, "branches") ? "/api/branches/engine" : undefined;
  if (!scope) return;
  if (agent) {
    const artifact = store.getProjectArtifact(project, id);
    if ((artifact?.originAgentId ?? artifact?.agentId) !== agent) return;
  }
  const projectPath = scope + "/projects/" + encodeURIComponent(project);
  if (agent && match[3] === "browser-artifacts") {
    if (match[5]) return;
    return projectPath + "/agents/" + encodeURIComponent(agent) + "/browser-artifacts/" + encodeURIComponent(id) + url.search + url.hash;
  }
  return projectPath + "/artifacts/" + encodeURIComponent(id) + "/" + (match[5] ?? "preview") + url.search + url.hash;
}

/** Operator navigation resolves identifiers only. Canonical destination APIs
 * still enforce resource access and never accept the source Chat as authority. */
export function registerResourceNavigation(app: FastifyInstance, store: AgentStore): void {
  app.get<{ Querystring: { path?: string } }>(authoredResourceNavigationPath, (request, reply) => {
    const url = localUrl(request.query.path);
    const family = url && authoredResourceFamily(url);
    reply.header("Cache-Control", "private, no-store");
    if (!url || !family) return reply.code(404).type("text/plain").send("Destination unavailable.");

    let destination: string | undefined;
    if (family === "workflow") destination = workflowPath(store, url);
    else if (family === "artifact") destination = artifactPath(store, url);
    else {
      const shorthand = /^\/chat\/([^/]+)\/?$/u.exec(url.pathname);
      const legacyProject = /^\/projects\/([^/]+)\/?$/u.exec(url.pathname);
      if (family === "chat" && (shorthand || legacyProject)) {
        const id = shorthand ? decoded(shorthand[1]) : url.searchParams.getAll("chat").length === 1 ? url.searchParams.get("chat") : undefined;
        const owner = id && chatOwner(store, id);
        if (owner && (!legacyProject || owner.projectId === decoded(legacyProject[1]))) {
          if (legacyProject) url.searchParams.delete("chat");
          destination = ownedChatPath(owner, projectChatPath(owner.projectId, owner.id) + url.search + url.hash);
        }
      } else {
        const owner = nestedOwner(store, url);
        if (owner) destination = ownedChatPath(owner, url.pathname + url.search + url.hash);
      }
    }
    if (destination) return reply.code(302).header("Location", destination).send();
    const label = family === "chat" ? "Chat" : family === "agent" ? "Agent" : family === "workflow" ? "Workflow" : "Artifact";
    return reply.code(404).type("text/plain").send(label + " unavailable.");
  });
}
