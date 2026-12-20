import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeDynamicToolHandler, RuntimeDynamicToolSpec } from "@ponderosa/core";
import type { AgentMessageCapability } from "../app-contracts.js";

type Run = { runId: string; fence: number };
type Binding = { run: Run; chatId: string; isCurrent: () => boolean; committed(eventId: string): void };
const dispatch = new AsyncLocalStorage<Binding>();
const scopedTools = new Set(["ponderosa_workspace_chat_status", "ponderosa_message"]);

function ownsBinding(binding: Binding, capability: AgentMessageCapability): boolean {
  return binding.chatId === capability.conversationId && binding.run.runId === capability.runId &&
    binding.run.runId === capability.v3SchedulerRunId && binding.run.fence === capability.v3FencingToken;
}

export function matchesFreshRunToolBinding(capability: AgentMessageCapability, replyIntent?: string): boolean {
  const binding = dispatch.getStore();
  return !binding || (ownsBinding(binding, capability) &&
    (replyIntent === undefined ||
      ((replyIntent === "direct_to_user" || replyIntent === "broadcast") && replyIntent === capability.defaultReply?.intent)) &&
    binding.isCurrent());
}

// A scoped Broadcast can be the only reply even without a required-reply obligation.
export function freshRunBroadcastKey(capability: AgentMessageCapability, intent: string): string | undefined {
  const binding = dispatch.getStore();
  if (intent === "broadcast" && binding && ownsBinding(binding, capability)) return "fresh-run-broadcast";
}

/** Capture the durable receipt at the route's commit boundary, before any
 * projection or transport await. It stays in host custody after revocation. */
export function recordFreshRunReply(capability: AgentMessageCapability, eventId: string): void {
  const binding = dispatch.getStore();
  if (binding && ownsBinding(binding, capability)) binding.committed(eventId);
}

export function allowsFreshRunChatStatus(chatId: unknown, title: unknown): boolean {
  const binding = dispatch.getStore();
  return !binding || (title === undefined && chatId === binding.chatId);
}

/** One endpoint owns one binding. Its caller owns the process and observes the
 * ordered input before opening it. Neither the native client nor the MCP
 * request supplies Run authority. */
export function createFreshRunToolBinding(options: {
  run: Run;
  chatId: string;
  tools: RuntimeDynamicToolSpec[];
  assertCurrent: () => void;
  handle: RuntimeDynamicToolHandler;
}) {
  const run = { ...options.run };
  const { chatId } = options;
  const replyIds = new Set<string>();
  const tools = options.tools.filter(tool => scopedTools.has(tool.name));
  const names = new Set(tools.map(tool => tool.name));
  const unavailable = () => ({
    success: false, text: JSON.stringify({ statusCode: 401, error: "Fresh provider Run is unavailable." }),
  });
  let state: "pending" | "active" | "revoked" = "pending";
  const isCurrent = () => {
    if (state !== "active") return false;
    try { options.assertCurrent(); return true; }
    catch { return false; }
  };
  const handle: RuntimeDynamicToolHandler = async call => {
    if (!isCurrent()) return unavailable();
    if (!names.has(call.name)) {
      return { success: false, text: "Unavailable Ponderosa tool for this Run." };
    }
    if (call.name === "ponderosa_message" && (!call.arguments || typeof call.arguments !== "object" ||
        Array.isArray(call.arguments) || Object.keys(call.arguments).some(key => key !== "text" && key !== "idempotencyKey"))) {
      return { success: false, text: "Fresh provider replies use the active Run's canonical reply route." };
    }
    const result = await dispatch.run({ run, chatId, isCurrent, committed: eventId => { replyIds.add(eventId); } }, () => options.handle(call));
    return isCurrent() ? result : unavailable();
  };
  return {
    tools, handle,
    committedReplyId: () => replyIds.size === 1 ? replyIds.values().next().value : undefined,
    isRevoked: () => state === "revoked",
    openAfterOrderedInput() {
      if (state !== "pending") throw new Error("Fresh provider Run binding cannot reopen");
      options.assertCurrent();
      state = "active";
    },
    revoke() { state = "revoked"; },
  };
}
