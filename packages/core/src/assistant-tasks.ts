const taskTitleGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A presentation label. The Task outcome and ID remain the authored record. */
export function assistantTaskTitle(outcome: string): string {
  const line = outcome.trim().split(/\r?\n/u, 1)[0]!.replace(/^#+\s+/u, "");
  const graphemes = [...taskTitleGraphemes.segment(line)];
  if (graphemes.length <= 96) return line;

  // Keep the project lead-in and enough of the ending to distinguish common prefixes.
  let headEnd = graphemes[58]!.index;
  let tailStart = graphemes[graphemes.length - 35]!.index;
  for (const word of line.matchAll(/\S+/gu)) {
    const start = word.index;
    const end = start + word[0].length;
    const hasNumber = /\p{Nd}/u.test(word[0]);
    if (start < headEnd && headEnd < end && (start > 0 || hasNumber)) headEnd = start;
    if (start < tailStart && tailStart < end) {
      if (end < line.length) tailStart = end;
      else if (start > 0 || hasNumber) tailStart = start;
    }
  }

  const head = line.slice(0, headEnd).trimEnd();
  const tail = line.slice(tailStart).trimStart();
  // Keep a final identifier whole even when it alone exceeds the ending budget.
  const ending = tail || line.match(/\S+$/u)![0];
  return ending === line ? line : `${head}…${ending}`;
}

export interface AssistantTaskOwner {
  projectId: string;
  conversationId: string;
  agentId: string;
}
export type AssistantTaskState = "open" | "waiting" | "paused" | "cancelled" | "completed";
export type AssistantTaskWatchTarget =
  | { kind: "gmail_arrival"; id: string; mailboxId: string; query: string }
  | { kind: "request"; id: string; checkpoint?: { dueAt: string; policy: "observe" | "retry_unstarted" } }
  | { kind: "decision"; id: string }
  | { kind: "execution"; id: string; branchId: string; versionId: string }
  | { kind: "external"; id: string; nextCheckAt: string } & (
    { cadenceMs: number; recurrence?: never } |
    { cadenceMs?: never; recurrence: { expression: string; timezone: string } }
  );

export interface AssistantTaskCreate {
  communicationEventId: string;
  outcome: string;
  acceptanceCriteria: string[];
  constraints?: string[];
  nextAction?: string;
}
export type AssistantTaskLink =
  | { kind: "branch_version"; branchId: string; versionId: string }
  | { kind: "artifact"; id: string; projectId: string };

export interface AssistantCorrectionReceipt {
  sourceId: string;
  resolution?: {questionId: string; answerId: string};
  previousRevision: number;
  revision: number;
  requestId?: string;
  status: "queued_for_handoff" | "delivered_to_worker" | "worker_acknowledged" | "not_applied";
  reason?: string;
  resultVersion?: number;
  reviewRequestId?: string;
  reviewRequired?: boolean;
  reviewState?: "pending" | "accepted" | "changes_required";
}

export interface AssistantTaskAssignment {
  requestId: string;
  workspaceActionId: string;
  destinationProjectId: string;
  destinationChatId: string;
  workerAgentId: string;
  role: "builder" | "reviewer" | "support";
  instructionRevision: number;
  supersedesRequestId?: string;
  temporary?: true;
}

export interface AssistantTaskPatch {
  outcome?: string;
  acceptanceCriteria?: string[];
  constraints?: string[];
  nextAction?: string | null;
  progress?: string;
  waitingOn?: string | null;
  result?: string;
  resultEvidence?: {requestId: string; version: number};
  state?: AssistantTaskState;
  feedbackEventId?: string;
  links?: AssistantTaskLink[];
}
export interface AssistantTaskWatchInput {
  target: AssistantTaskWatchTarget;
  event: "terminal" | "attention" | "poll" | "arrival";
  commitment: "notify" | "follow_through" | "needs_user";
}
export interface AssistantTaskWatch extends AssistantTaskWatchInput {
  id: string;
  createdAt: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  needsConnection?: boolean;
}
export interface AssistantTaskWatchEvidence {
  id: string;
  watchId: string;
  state: string;
  referenceId: string;
  recordedAt: string;
}
export interface AssistantTask extends AssistantTaskCreate, AssistantTaskOwner {
  id: string;
  revision: number;
  state: AssistantTaskState;
  progress?: string;
  waitingOn?: string;
  result?: string;
  resultRevision?: number;
  resultEvidence?: {requestId: string; version: number};
  resultVerification?: {revision: number; sources: string[]; receiptId?: string; instructionRevision?: number};
  instructionRevision?: number;
  reviewConfirmation?: {sourceEventId:string; instructionRevision:number};
  assignments?: AssistantTaskAssignment[];
  feedbackEventIds: string[];
  corrections?: AssistantCorrectionReceipt[];
  links: AssistantTaskLink[];
  watches: AssistantTaskWatch[];
  evidence: AssistantTaskWatchEvidence[];
  createdAt: string;
  updatedAt: string;
}
