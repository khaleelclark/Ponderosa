import type { AssistantTask } from './assistant-tasks.js';
import type { RuntimeDynamicToolSpec } from './adapter.js';

export type AssistantTaskAction = 'pause' | 'resume' | 'cancel';
export type AssistantTaskSummary = Pick<AssistantTask,
  'id' | 'revision' | 'state' | 'outcome' | 'acceptanceCriteria' | 'progress' | 'waitingOn' | 'nextAction' | 'result'
> & { evidenceLinks: Array<{label: string; href: string}> };

export interface AssistantTaskListDto {
  tasks: AssistantTaskSummary[];
  environment: {host: string; workingDirectory?: string};
}

export const PONDEROSA_ASSISTANT_TASK_TOOL: RuntimeDynamicToolSpec = {
  name: 'ponderosa_assistant_task',
  description: 'Own durable assignments for the current Assistant. Create one task from the exact human communication ID of the original request. Use list or get on a continuation to load the current revision, criteria and evidence. Update the same task with exact feedback and evidence. Register a watch on exact asynchronous work before promising follow-up. A watch receipt means the Engine can wake you without an open provider turn. Use notify with exact watch evidence and a concise result or blocker and link when you owe a watch update. The receipt deduplicates publication across Runs. Close a task only after checking its acceptance criteria and recording its result.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation'],
    properties: {
      operation: {type: 'string', enum: ['list', 'get', 'create', 'update', 'watch', 'notify']},
      taskId: {type: 'string'},
      revision: {type: 'integer', minimum: 0},
      assignment: {type: 'object', description: 'communicationEventId, outcome, acceptanceCriteria, optional constraints and nextAction.'},
      patch: {type: 'object', description: 'outcome, acceptanceCriteria, constraints, progress, waitingOn, nextAction, result, feedbackEventId, links, or state open/waiting/completed. Use null to clear waitingOn or nextAction. Links are exact branch_version (branchId, versionId) or artifact (projectId, id) references.'},
      watch: {type: 'object', description: 'target (kind request or decision with id, execution with id, branchId and versionId, or external with an authorized target id, cadenceMs and nextCheckAt). Use terminal or attention for a native target and poll for external. Set commitment to notify, follow_through or needs_user.'},
      evidenceId: {type: 'string', description: 'Exact evidence ID from the task for a promised notification.'},
      text: {type: 'string', description: 'The user-facing watch update, with a link to the result or blocker.'},
      steeringInjectionId: {type: 'string'},
    },
  },
};
