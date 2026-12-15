import type { RuntimeDynamicToolSpec } from './adapter.js';

export const PONDEROSA_BRANCHES_TOOL: RuntimeDynamicToolSpec = {
  name: 'ponderosa_branches',
  description: 'Manage authorized Branches workflows for the current Assistant. List workflows; inspect exact definitions; create a draft; validate or save a definition with local bindings; start an exact saved version and binding revision; inspect exact execution evidence. For create, save and start, reuse one idempotencyKey per intended action across retries and Runs. Save with configureTrigger only when the user requested an automatic trigger change. Start requires the active owned taskId. It saves the exact execution watch in the same transaction and returns its watchId. Create an Assistant task first if the workflow has no task yet.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation'],
    properties: {
      operation: { type: 'string', enum: ['list', 'inspect', 'create', 'validate', 'save', 'start', 'execution'] },
      search: { type: 'string', description: 'Optional workflow name search for list.' },
      cursor: { type: 'string', description: 'Continuation from list or execution.' },
      branchId: { type: 'string' },
      versionId: { type: 'string', description: 'Exact saved version for inspect or start. On save/validate, use the current version, or the empty string for a draft.' },
      bindingRevisionId: { type: 'string', description: 'The saved version’s exact binding revision for an exact start; optional with explicit version on inspect.' },
      executionId: { type: 'string', description: 'Exact execution ID for execution, together with its branchId.' },
      name: { type: 'string', description: 'Draft workflow name for create.' },
      definition: { type: 'object', description: 'Complete ponderosa.branch.v1 definition for validate or save.' },
      bindings: { type: 'object', description: 'Complete Branches local bindings for validate or save, including agents and directories.' },
      configureTrigger: { type: 'boolean', description: 'Explicitly authorize this save or validation to change automatic trigger settings.' },
      input: { type: 'string', description: 'Workflow input text for exact start.' },
      taskId: { type: 'string', description: 'Required on start. Active Assistant task for the exact execution watch.' },
      idempotencyKey: { type: 'string' },
      steeringInjectionId: { type: 'string' },
    },
  },
};
