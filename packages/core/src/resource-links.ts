const encode = encodeURIComponent;

export function projectChatPath(projectId: string, chatId: string): string {
  return `/projects/${encode(projectId)}/chats/${encode(chatId)}`;
}

export function projectAgentPath(projectId: string, agentId: string): string {
  return `/projects/${encode(projectId)}/agents/${encode(agentId)}`;
}

export function branchPagePath(query: URLSearchParams): string {
  return query.size ? `/branches?${query}` : "/branches";
}

export function branchExecutionPath(branchId: string, executionId: string, stepExecutionId?: string): string {
  const query = new URLSearchParams({ branch: branchId, execution: executionId, tab: "executions" });
  if (stepExecutionId) query.set("step", stepExecutionId);
  return branchPagePath(query);
}

type ChatOwner = {id: string; projectId: string; branchId?: string | null; executionId?: string | null};

export function ownedChatPath(chat: ChatOwner, workspace?: string): string {
  if (!chat.branchId) return workspace ?? projectChatPath(chat.projectId, chat.id);
  const query = new URLSearchParams({ branch: chat.branchId, tab: "chats", chat: chat.id });
  if (workspace) query.set("workspace", workspace);
  if (chat.executionId) query.set("execution", chat.executionId);
  return branchPagePath(query);
}

export const authoredResourceNavigationPath = "/api/workspace/open-resource";

/** Shared lexical boundary. Near matches stay in the application family so
 * invalid or absent IDs never become paths into the sending workspace. */
export function authoredResourceFamily(url: URL): "chat" | "agent" | "artifact" | "workflow" | undefined {
  const path = url.pathname;
  if (/^\/chat(?:\/|$)/u.test(path) || /^\/projects\/[^/]+\/?$/u.test(path) && url.searchParams.has("chat")) return "chat";
  if (/^\/branches\/?$/u.test(path) && ["branch", "execution", "step", "chat", "workspace"].some(key => url.searchParams.has(key))) return "workflow";
  if (/^\/projects\/[^/]+\/(?:artifacts|agents\/[^/]+\/(?:generated-artifacts|browser-artifacts))(?:\/|$)/u.test(path)) return "artifact";
  if (/^\/projects\/[^/]+\/chats(?:\/|$)/u.test(path)) return "chat";
  if (/^\/projects\/[^/]+\/(?:agents|reviews)(?:\/|$)/u.test(path)) return "agent";
  return undefined;
}
