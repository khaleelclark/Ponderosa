import { randomUUID } from "node:crypto";
import {
  PONDEROSA_COMPUTER_USE_TOOL,
  PONDEROSA_BRANCHES_TOOL,
  PONDEROSA_ASSISTANT_TASK_TOOL,
  PONDEROSA_COORDINATE_TOOL,
  PONDEROSA_CREATE_MANAGED_AGENT_TOOL,
  PONDEROSA_DECISION_TOOL,
  PONDEROSA_HISTORY_TOOL,
  PONDEROSA_IMPORT_FILE_TOOL,
  PONDEROSA_MANAGE_TOOL,
  PONDEROSA_MESSAGE_TOOL,
  PONDEROSA_VOICE_REPLY_TOOL,
  PONDEROSA_REPLY_STREAM_TOOL,
  PONDEROSA_TEAM_DIRECTORY_TOOL,
  PONDEROSA_UPDATE_REQUEST_TOOL,
  type RuntimeDynamicToolHandler,
  type RuntimeDynamicToolSpec,
} from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import type { AgentMessageCapability } from "../app-contracts.js";
import { managedBrowserDisabled } from "../browser-security.js";

export const COMPUTER_USE_DISPATCH_HEADER = "x-ponderosa-computer-use-dispatch";
const computerUseDispatches = new Map<string, AgentMessageCapability>();

export function consumeComputerUseDispatch(
  ticket: unknown, capability: AgentMessageCapability | undefined,
): boolean {
  return typeof ticket === "string" && capability !== undefined &&
    computerUseDispatches.get(ticket) === capability && computerUseDispatches.delete(ticket);
}

export function createProviderDynamicToolHandler(
  app: FastifyInstance,
  availableRuntimeTools: RuntimeDynamicToolSpec[],
  messageCapability: string,
  currentCapability?: () => AgentMessageCapability | undefined,
  managedBrowserOff = false,
): RuntimeDynamicToolHandler {
  return async (call) => {
    if (managedBrowserOff && call.name.startsWith("ponderosa_browser_")) {
      return { success: false, text: JSON.stringify({ statusCode: 503, ...managedBrowserDisabled }) };
    }
    if (!availableRuntimeTools.some((tool) => tool.name === call.name)) {
      return { success: false, text: `Unavailable Ponderosa tool for this Run: ${call.name}` };
    }
    const localMemoryOperation=call.name.startsWith("ponderosa_local_memory_")?call.name.slice("ponderosa_local_memory_".length):undefined;
    const browserOperation = call.name.startsWith("ponderosa_browser_")
      ? call.name.slice("ponderosa_browser_".length)
      : undefined;
    const directoryArguments = call.arguments && typeof call.arguments === "object"
      ? call.arguments as { agentId?: unknown }
      : {};
    const isDirectory = call.name === PONDEROSA_TEAM_DIRECTORY_TOOL.name;
    const workspaceOperation=call.name.startsWith('ponderosa_workspace_')?call.name.slice('ponderosa_workspace_'.length):call.name==='ponderosa_assistant_check'?'check':undefined;
    const replyStream = call.name === PONDEROSA_VOICE_REPLY_TOOL.name || call.name === PONDEROSA_REPLY_STREAM_TOOL.name;
    const computerUse = call.name === PONDEROSA_COMPUTER_USE_TOOL.name;
    const url = call.name === PONDEROSA_ASSISTANT_TASK_TOOL.name ? "/api/agent-assistant-task"
      : call.name === PONDEROSA_BRANCHES_TOOL.name ? "/api/agent-branches" : computerUse ? "/api/agent-computer-use" : call.name === PONDEROSA_REPLY_STREAM_TOOL.name ? "/api/agent-reply-stream" : workspaceOperation ? '/api/agent-workspace' : localMemoryOperation ? "/api/agent-local-memory" : call.name === PONDEROSA_VOICE_REPLY_TOOL.name ? "/api/agent-voice-reply" : call.name === PONDEROSA_CREATE_MANAGED_AGENT_TOOL.name
      ? "/api/agent-spawn"
      : call.name === PONDEROSA_DECISION_TOOL.name
        ? "/api/agent-decisions"
        : call.name === PONDEROSA_MANAGE_TOOL.name
          ? "/api/agent-management"
          : call.name === PONDEROSA_COORDINATE_TOOL.name
            ? "/api/agent-coordinate"
            : call.name === PONDEROSA_UPDATE_REQUEST_TOOL.name
              ? "/api/agent-request-updates"
              : call.name === PONDEROSA_MESSAGE_TOOL.name
                ? "/api/agent-messages"
                : call.name === PONDEROSA_HISTORY_TOOL.name
                  ? "/api/agent-history"
                  : call.name === PONDEROSA_IMPORT_FILE_TOOL.name
                    ? "/api/agent-import-file"
                    : isDirectory
                      ? `/api/agent-directory${typeof directoryArguments.agentId === "string" && directoryArguments.agentId.trim() ? `/${encodeURIComponent(directoryArguments.agentId.trim())}` : ""}`
                      : browserOperation
                        ? "/api/agent-browser"
                        : undefined;
    if (!url) {
      return { success: false, text: `Unknown Ponderosa tool: ${call.name}` };
    }
    // The persistent process bearer is shared by other tools. Desktop requests
    // additionally receive a one-use ticket bound to the current Run object.
    const capability = computerUse ? currentCapability?.() : undefined;
    if (computerUse && !capability) {
      return { success: false, text: JSON.stringify({
        statusCode: 401, error: "Computer Use requires an authorized active Run.",
      }) };
    }
    const dispatchTicket = capability && randomUUID();
    const inject = () => app.inject({
      method: isDirectory ? "GET" : "POST",
      url,
      headers: {
        authorization: `Bearer ${messageCapability}`,
        "content-type": "application/json",
        ...(dispatchTicket ? { [COMPUTER_USE_DISPATCH_HEADER]: dispatchTicket } : {}),
        ...(browserOperation === "screenshot" ? {accept: "image/png"} : {}),
        ...(replyStream ? {"x-ponderosa-voice-operation-id":call.operationId ?? call.id} : {}),
      },
      ...(!isDirectory ? { payload: JSON.stringify(workspaceOperation ? {...(call.arguments&&typeof call.arguments==='object'?call.arguments:{}),operation:workspaceOperation} : localMemoryOperation ? {...(call.arguments&&typeof call.arguments==="object"?call.arguments:{}),operation:localMemoryOperation} : browserOperation
        ? { ...(call.arguments && typeof call.arguments === "object" ? call.arguments : {}), operation: browserOperation }
        : call.name === PONDEROSA_IMPORT_FILE_TOOL.name
          ? { ...(call.arguments && typeof call.arguments === "object" ? call.arguments : {}), toolCallId: call.id }
          : call.arguments ?? {}) } : {}),
    });
    if (dispatchTicket && capability) computerUseDispatches.set(dispatchTicket, capability);
    let response;
    try {
      response = await inject();
    } finally {
      if (dispatchTicket) computerUseDispatches.delete(dispatchTicket);
    }
    const success = response.statusCode >= 200 && response.statusCode < 300;
    if (success && (computerUse || browserOperation === "screenshot") && response.headers["content-type"] === "image/png") {
      return {
        success,
        text: response.headers[computerUse ? "x-ponderosa-computer-view" : "x-ponderosa-browser-artifact"] as string,
        imageUrl: `data:image/png;base64,${response.rawPayload.toString("base64")}`,
      };
    }
    let text = response.body;
    if (!success) {
      try {
        const body: unknown = response.json();
        text = JSON.stringify(body && typeof body === "object" && !Array.isArray(body)
          ? { ...body, statusCode: response.statusCode }
          : { statusCode: response.statusCode, body });
      } catch {
        text = `HTTP ${response.statusCode}\n${response.body}`;
      }
    }
    return { success, text };
  };
}
