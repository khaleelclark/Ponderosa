import type { RuntimeDynamicToolSpec } from './adapter.js';

export const PONDEROSA_BRANCHES_TOOL: RuntimeDynamicToolSpec = {
  name: 'ponderosa_branches',
  description: 'List and inspect authorized workflows. Create makes an inactive draft. Save its definition and intended bindings with the exact draftRevision, then publish that saved draft without enabling it. Test runs the exact published version and binding once while disabled and requires an active owned taskId. Review_enable shows the current consent summary and opens the workflow for the operator to enable. Start runs an already enabled workflow and requires an active owned taskId. Test and start save the exact execution watch in the same transaction. Reuse the same idempotencyKey for a retry. Existing enabled workflows retain their ordinary save behavior.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation'],
    properties: {
      operation: { type: 'string', enum: ['list', 'inspect', 'create', 'validate', 'save', 'publish', 'test', 'review_enable', 'start', 'execution'] },
      search: { type: 'string', description: 'Optional workflow name search for list.' },
      cursor: { type: 'string', description: 'Continuation from list or execution.' },
      branchId: { type: 'string' },
      versionId: { type: 'string', description: 'Exact saved version for inspect or start. On save/validate, use the current version, or the empty string for a draft.' },
      draftRevision: { type: 'integer', minimum: 0, description: 'Exact revision from create, inspect or save for an inactive draft.' },
      bindingRevisionId: { type: 'string', description: 'The saved version’s exact binding revision for an exact start; optional with explicit version on inspect.' },
      executionId: { type: 'string', description: 'Exact execution ID for execution, together with its branchId.' },
      name: { type: 'string', description: 'Draft workflow name for create.' },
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
