import type { RuntimeDynamicToolSpec } from "./adapter.js";

export const ASSISTANT_WORKSPACE_ACTION_FIELDS = {
  inspect_chat: [],
  chat_history: ["cursor"],
  list_artifacts: ["cursor"],
  inspect_artifact: ["artifactId"],
  inspect_agent: ["agentId"],
  list_runs: ["agentId", "cursor"],
  read_file: ["agentId", "path"],
  inspect_request: ["requestId"],
  create_chat_folder: ["name", "expectedRevision"],
  rename_chat_folder: ["folderId", "name", "expectedRevision"],
  move_chat_to_folder: ["folderId", "expectedRevision"],
  rename_chat: ["expectedTitle", "title"],
  archive_chat: [],
  restore_chat: [],
  rename_agent: ["agentId", "expectedTitle", "title"],
  move_agent: ["agentId", "managerAgentId", "expectedManagerAgentId", "sourceEventId"],
  update_agent_role: ["agentId", "expectedRole", "role"],
  update_agent_runtime: ["agentId", "expectedRuntimeSettings", "runtimeSettings", "sourceEventId"],
  stop_run: ["agentId", "targetRunId"],
  pause_run: ["agentId", "targetRunId"],
  resume_run: ["agentId", "pauseId"],
  cancel_request: ["requestId", "expectedVersion"],
  retry_request: ["requestId", "expectedVersion"],
  plan_agent_deletion: ["agentId"],
  apply_agent_deletion: ["planId"],
  change_task_state: ["taskId", "taskAction", "expectedRevision", "sourceEventId"],
  answer_decision: ["decisionId", "expectedUpdatedAt", "sourceEventId"],
} as const;

export type AssistantWorkspaceAction = keyof typeof ASSISTANT_WORKSPACE_ACTION_FIELDS;

const runtimeSettingsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["activeEngine", "model", "effort", "speed"],
  properties: {
    activeEngine: { type: "string" },
    model: { type: ["string", "null"] },
    effort: { type: ["string", "null"] },
    speed: { type: ["string", "null"] },
  },
};

export const PONDEROSA_WORKSPACE_MANAGE_TOOL: RuntimeDynamicToolSpec = {
  name: "ponderosa_workspace_manage",
  description: "Current Assistant only. Manage registered ordinary or persistent Branch Chats under current access settings. Inspect by exact IDs (artifactId for inspect_artifact). Pass the returned cursor to continue. Import your Run's deliverables with ponderosa_import_file. Move an Agent and its authorized subtree within the Chat using attached human input 'Move Agent <id> under Agent <managerId>'. Use expectedManagerAgentId:null for no current manager. Cancel/retry Assistant-originated Requests at the observed version. Mutations need idempotencyKey except apply_agent_deletion, keyed by the approved planId. For answer_decision use the current Decision ID, updatedAt and exact human source: 'Answer Decision <id>: <text>' or 'Choose <optionId> for Decision <id>'. Use plan_agent_deletion with the exact ordinary Chat and Agent. Apply the returned plan after the human Decision resumes you. For owned Task controls use exact revision and attached instruction, e.g. 'Cancel Task <id>'. For update_agent_runtime read runtimeSettings via inspect_agent. Attached 'Set next-Run settings for Agent <id>: <JSON>' must match both expectedRuntimeSettings and runtimeSettings in the call. Each contains activeEngine, model, effort and speed. Null clears an override. Use native controls for scoped approvals and provider forms, and workspace_delete_chats for permanent ordinary Chat deletion. Inspect failures, read back uncertain writes, reuse the key for supported retries, and report the exact missing action when blocked.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action", "chatId"],
    properties: {
      action: { type: "string", enum: Object.keys(ASSISTANT_WORKSPACE_ACTION_FIELDS) },
      chatId: { type: "string" },
      ...Object.fromEntries([...new Set(Object.values(ASSISTANT_WORKSPACE_ACTION_FIELDS).flat())]
        .filter(field => field !== "expectedRuntimeSettings" && field !== "runtimeSettings")
        .map(field => [field, { type: field === "expectedVersion" || field === "expectedRevision" ? "integer" : field === "role" || field === "expectedRole" || field === "folderId" || field === "expectedManagerAgentId" ? ["string", "null"] : "string" }])),
      expectedRuntimeSettings: runtimeSettingsSchema,
      runtimeSettings: runtimeSettingsSchema,
      idempotencyKey: { type: "string" },
      steeringInjectionId: { type: "string" },
    },
  },
};
