import type { AssistantTask } from './assistant-tasks.js';
import type { RuntimeDynamicToolSpec } from './adapter.js';

export type AssistantTaskAction = 'pause' | 'resume' | 'cancel';
export type AssistantTaskSummary = Pick<AssistantTask,
  'id' | 'revision' | 'state' | 'outcome' | 'acceptanceCriteria' | 'progress' | 'waitingOn' | 'nextAction' | 'result' | 'resultRevision' | 'corrections'
> & {
  dispatch?: 'queued' | 'working';
  phase?: 'saved' | 'capacity' | 'waiting' | 'running' | 'review' | 'decision' | 'result_ready' | 'delivered';
  workerAgentId?: string;
  workerRunIds?: string[];
  ownerLabel?: string;
  projectStatus?: string;
  publishedAt?: string;
  scheduledWatches?: Array<{id:string;nextCheckAt:string;timezone?:string}>;
  watchDetails?: Array<{id:string; label:string; lastCheckedAt?:string; lastNotificationAt?:string}>;
  evidenceLinks: Array<{label: string; href: string}>;
};

export interface AssistantTaskListDto {
  tasks: AssistantTaskSummary[];
  environment: {host: string; workingDirectory?: string};
}

export const PONDEROSA_ASSISTANT_TASK_TOOL: RuntimeDynamicToolSpec = {
  name: 'ponderosa_assistant_task',
  description: 'Own durable assignments for the current Assistant. Create one task from the exact human communication ID of the original request. Use list or get on a continuation to load the current revision, criteria and evidence. Get includes exact terminal Request results for watched workers. Use bindAssignment with an exact workspace start_work actionId, task revision and assignmentRole to bind one primary builder and any independent reviewer or supporting work. Watching alone cannot authorize a correction or retirement. Review the worker result before closing a task or reporting it. Use reviewAssignment to request an independent review of an initial workspace result from the bound reviewer. Use confirmReview for the exact foreground operator message explicitly confirming review for the named task. Confirmation does not replace independent worker evidence. Use reviewCorrection to assign an independent reviewer for the latest corrected result. Use reworkCorrection when that review requests changes, then review the newly verified result again before completing. For a clear non-destructive correction explicitly requested by the current human message, use correct with its saved sourceEventId and the exact taskId and revision from list or get. Read the original instruction and task evidence yourself. Never use correct for a question, status check, stop, cancellation, Decision answer, quoted instruction, or materially ambiguous request. Ask one focused question when unsure. When you asked which task an unresolved correction meant using ponderosa_message with assistantCorrectionSourceEventId and assistantCorrectionChoices and the immediately following human answer solely identifies an offered choice, use correct with the original instruction’s sourceEventId and the resolved task’s current ID and revision. The server binds the adjacent answer to the saved options and their revisions. When a selection is unusable or ambiguous among the offered choices, or its selected revision is stale, ask again with refreshed choices, the original instruction ID and assistantCorrectionAnswerEventId set to the exact current saved answer. Update records progress and verified evidence. Register a watch on exact asynchronous work before promising follow-up. On native_check_due, use checkpoint with the exact evidence ID from the wake. Reconcile active or uncertain work and never start parallel replacements. A replacement receipt identifies the only Request eligible to supply the result. A watch receipt means the Engine can wake you without an open provider turn. Do not describe Gmail search as an arrival subscription. For Gmail on arrival, check watch with target kind gmail_arrival; if unavailable, record the blocker and ask before switching to a scheduled mode. Use checked with exact check_due evidence after verifying a successful scheduled check, even when there is nothing to notify. Use notify with exact watch evidence when a meaningful result, blocker, decision or handoff changes the project. Say what changed and what you verified. Keep assignments and routine worker chatter in the trace. For a final report covering one or more Tasks, get each Task and copy its taskResultRef unchanged into ponderosa_message taskResults. Include the current human report request ID as taskResultsReplySourceEventId. For a private acknowledgment before the report, set messagePurpose to progress. Use terminalResults for exact Request results. Save the verified result first. For a correction, use resultEvidence from the current reviewed Request. Notify can publish the exact saved result with current terminal watch evidence. After publication, check deliveries, close eligible requested Tasks, and read back their states. Internal worker handoffs and workflow settlement are evidence, not delivery to the operator. Use host with an owned task to discover current file grants, SSH targets and external watch targets. Use named grants for additional locations or remote work. A saved unknown outcome needs reconciliation before any new attempt. Use retireWorker to retire an idle Assistant-owned worker without deleting its history or results. For a workspace worker pass the completed taskId and its exact temporary workerAgentId.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation'],
    properties: {
      operation: {type: 'string', enum: ['list', 'get', 'create', 'delegate', 'update', 'correct', 'watch', 'bindAssignment', 'reviewAssignment', 'confirmReview', 'checkpoint', 'notify', 'checked', 'host', 'retireWorker', 'reviewCorrection', 'reworkCorrection']},
      taskId: {type: 'string'},
      workspaceActionId: {type: 'string', description: 'Exact actionId returned by the workspace start_work operation for this assignment.'},
      assignmentRole: {type: 'string', enum: ['builder','reviewer','support']},
      temporary: {type: 'boolean', description: 'True only for an exact disposable worker created by this workspace action.'},
      sourceEventId: {type: 'string', description: 'Exact saved human instruction for correct or confirmReview, from the current input or the immediately clarified correction exchange.'},
      reviewRequestId: {type: 'string', description: 'Exact completed review requesting changes for reworkCorrection.'},
      reviewerAgentId: {type: 'string', description: 'Exact independent Assistant-owned reviewer for reviewCorrection.'},
      workerAgentId: {type: 'string', description: 'Exact idle Assistant-owned worker ID for retireWorker.'},
      revision: {type: 'integer', minimum: 0},
      assignment: {type: 'object', description: 'For create or delegate: communicationEventId, outcome, acceptanceCriteria, optional constraints and nextAction. Delegate queues a worker for an unanswered new assignment in the current foreground input.'},
      patch: {type: 'object', description: 'progress, waitingOn, nextAction, result, resultEvidence (exact current worker requestId and version, which saves the exact worker result when sent on its own), links, or state open/waiting/completed. Use null to clear waitingOn or nextAction. Links are exact branch_version (branchId, versionId) or artifact (projectId, id) references.'},
      watch: {type: 'object', description: 'target (kind request or decision with id, execution with id, branchId and versionId, or external with an authorized target id and either cadenceMs and nextCheckAt or recurrence {expression, timezone?} with a five-field cron expression. If timezone is omitted the saved operator zone is used). For an authorized Gmail arrival watch use kind gmail_arrival with the exact subscription id, mailboxId and query, and event arrival. Use terminal or attention for a native target and poll for scheduled external. A terminal Request target can include checkpoint {dueAt, policy: observe or retry_unstarted}. The retry policy requires follow_through and a replaceable managed Request. Set commitment to notify, follow_through or needs_user.'},
      host: {type: 'object', description: 'Use action grants to discover access. list uses target and optional relative path. read uses target and relative path for text. create uses target, relative path, text and a stable key to create a new file. ssh uses target, argv array and a stable key. receipt uses the original key to reconcile a prior attempt.'},
      evidenceId: {type: 'string', description: 'Exact watch evidence ID for a notification or successful scheduled check.'},
      text: {type: 'string', description: 'The user-facing watch update, with a link to the result or blocker.'},
      steeringInjectionId: {type: 'string'},
    },
  },
};
