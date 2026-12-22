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
  description: "Current Assistant only. Manage a registered ordinary or persistent Branch Chat by exact IDs and current access settings. Inspect Chat/Agent state, shared Chat history, Run history, exact Requests, visible artifact links (inspect_artifact uses an exact artifactId) or a workspace file. Import a deliverable from your own Run with ponderosa_import_file. Pass the returned cursor for later pages. Rename Chats or Agents, create a navigation folder for a Chat, rename an authorized folder, or move a Chat between folders, edit standing Agent roles, archive/restore ordinary Chats, and stop/pause/resume exact Runs. Move an Agent and its authorized reporting subtree within the same Chat; use null for expectedManagerAgentId when the Agent has no manager. Move only with an attached human message in the form 'Move Agent <id> under Agent <managerId>'. Cancel or retry an exact Request originated through this Assistant, using its observed version. Mutations require idempotencyKey except apply_agent_deletion, which uses the approved planId alone as its apply key. To relay a Decision answer, supply the current Decision ID, updatedAt and its exact current human source event. The human message must say 'Answer Decision <id>: <text>' or 'Choose <optionId> for Decision <id>'. Use plan_agent_deletion with an exact ordinary Chat and Agent ID to ask for native approval. Apply only the returned exact plan after the human Decision resumes the Assistant. For an owned Task, pause, resume, or cancel using the exact revision and attached human instruction, for example 'Cancel Task <id>'. Use update_agent_runtime for an existing Agent's next Run. Read runtimeSettings with inspect_agent, then use the attached human instruction 'Set next-Run settings for Agent <id>: <JSON>'. That JSON must contain expectedRuntimeSettings and runtimeSettings matching the call. Each includes activeEngine, model, effort and speed. Null clears an override. Scoped approvals and provider forms use their own native controls. Use workspace_delete_chats for permanent ordinary Chat deletion. On failure, inspect the exact resource and error before escalating. Read back an uncertain result and use the same mutation key when the native operation can be retried. Report the precise missing action if the available native tools cannot perform it.",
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
