import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeDynamicToolHandler, RuntimeDynamicToolSpec } from "@ponderosa/core";
import type { AgentMessageCapability } from "../app-contracts.js";

type Run = { runId: string; fence: number };
type Binding = { run: Run; isCurrent: () => boolean };
const dispatch = new AsyncLocalStorage<Binding>();
const scopedTools = new Set(["ponderosa_workspace_chat_status", "ponderosa_message"]);

export function matchesFreshRunToolBinding(capability: AgentMessageCapability, replyIntent?: string): boolean {
  const binding = dispatch.getStore();
  return !binding || (binding.run.runId === capability.runId &&
    binding.run.runId === capability.v3SchedulerRunId && binding.run.fence === capability.v3FencingToken &&
    (replyIntent === undefined || replyIntent === "direct_to_user") && binding.isCurrent());
}

/** One endpoint owns one binding. Its caller owns the process and observes the
 * ordered input before opening it. Neither the native client nor the MCP
 * request supplies Run authority. */
export function createFreshRunToolBinding(options: {
  run: Run;
  tools: RuntimeDynamicToolSpec[];
  assertCurrent: () => void;
  handle: RuntimeDynamicToolHandler;
}) {
  const run = { ...options.run };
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
    const result = await dispatch.run({ run, isCurrent }, () => options.handle(call));
    return isCurrent() ? result : unavailable();
  };
  return {
    tools, handle,
    openAfterOrderedInput() {
      if (state !== "pending") throw new Error("Fresh provider Run binding cannot reopen");
      options.assertCurrent();
      state = "active";
    },
    revoke() { state = "revoked"; },
  };
}
