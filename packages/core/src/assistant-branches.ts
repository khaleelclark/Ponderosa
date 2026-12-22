import type { RuntimeDynamicToolSpec } from './adapter.js';

export const PONDEROSA_BRANCHES_TOOL: RuntimeDynamicToolSpec = {
  name: 'ponderosa_branches',
  description: 'List and inspect authorized workflows. Inspect the current version, binding and trigger before changing ownership or creating resources. Use list_chats and list_residents to reuse existing persistent resources in the exact workflow. Create_chat and create_resident require current version and binding pins. They create an empty managed Chat or an idle Agent, respectively. Create makes an inactive draft. Stage prepares an already disabled workflow for Assistant draft edits without changing its published version or enabling anything. Save its definition and intended bindings with the exact draftRevision, then publish that saved draft without enabling it. Test runs the exact published version and binding once while disabled and requires an active owned taskId. Review_enable shows the current consent summary and opens the workflow for the operator to enable. Start runs an already enabled workflow and requires an active owned taskId. Test and start save the exact execution watch in the same transaction. Reuse the same idempotencyKey for a retry. Existing enabled workflows retain their ordinary save behavior.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation'],
    properties: {
      operation: { type: 'string', enum: ['list', 'inspect', 'list_chats', 'create_chat', 'list_residents', 'create_resident', 'stage', 'create', 'validate', 'save', 'publish', 'test', 'review_enable', 'start', 'execution'] },
      search: { type: 'string', description: 'Optional workflow name search for list.' },
      chatId: { type: 'string', description: 'Exact persistent Chat owned by this Branch for list_residents or create_resident.' },
      label: { type: 'string', description: 'Label for a new persistent Branch Chat.' },
      engine: { type: 'string', description: 'Configured engine for a new Chat or resident.' },
      instructions: { type: 'string', description: 'Standing role instructions for a new resident.' },
      cursor: { type: 'string', description: 'Continuation from list, list_chats, list_residents or execution.' },
      branchId: { type: 'string' },
      versionId: { type: 'string', description: 'Exact version for inspection and preflight. For unpublished drafts use the empty string on write operations.' },
      draftRevision: { type: 'integer', minimum: 0, description: 'Exact revision from create, inspect or save for an inactive draft.' },
      bindingRevisionId: { type: 'string', description: 'Exact binding revision for resource creation, stage, test and start. Include the current binding on validate, save or publish to fence binding changes. Use the empty string for an unpublished draft.' },
      executionId: { type: 'string', description: 'Exact execution ID for execution, together with its branchId.' },
      name: { type: 'string', description: 'Draft workflow name for create, or Agent name for create_resident.' },
      definition: { type: 'object', description: 'Complete ponderosa.branch.v1 definition for validate or save.' },
      bindings: { type: 'object', description: 'Complete Branches local bindings for validate or save, including agents and directories.' },
      configureTrigger: { type: 'boolean', description: 'Explicitly authorize this save or validation to change automatic trigger settings.' },
      input: { type: 'string', description: 'Workflow input text for test or start.' },
      taskId: { type: 'string', description: 'Required on test or start. Active Assistant task for the exact execution watch.' },
      idempotencyKey: { type: 'string' },
      steeringInjectionId: { type: 'string' },
    },
  },
};
