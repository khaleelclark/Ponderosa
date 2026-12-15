import type {
  AgentActivityDto,
  AgentEvent,
  AgentRunDto,
  FileChangeKind,
  MessageDto,
  RunOutputDto,
  ToolFailureCategory,
} from "@ponderosa/core";
import { classifyToolFailure, unifiedDiffLineTotals } from "@ponderosa/core";

export interface ActivityStreamInput {
  activity: AgentActivityDto[];
  runOutput: RunOutputDto[];
  runs: AgentRunDto[];
  messages?: MessageDto[];
  activeExecutionId?: string;
}

export interface ActivityStreamResult {
  activityId: string;
  agentId: string;
  seq: number;
  completedAt: string;
  output: string;
  isError: boolean;
  failureCategory?: ToolFailureCategory;
  retryable?: boolean;
  exitCode?: number;
  signal?: string;
  retryAfterMs?: number;
  retryState?: "retrying" | "retried" | "recovered";
  outputPreview?: AgentActivityDto["outputPreview"];
}

interface ActivityStreamBase {
  id: string;
  seq: number;
  createdAt: string;
}

export type ActivityStreamEntry =
  | (ActivityStreamBase & {
      kind: "run_header";
      run?: AgentRunDto;
      prompt?: MessageDto;
      executionId?: string;
      active: boolean;
    })
  | (ActivityStreamBase & { kind: "thinking"; segment: RunOutputDto })
  | (ActivityStreamBase & { kind: "response"; segment: RunOutputDto })
  | (ActivityStreamBase & {
      kind: "command";
      command: string;
      cwd: string;
      internal: boolean;
      result?: ActivityStreamResult;
    })
  | (ActivityStreamBase & {
      kind: "tool";
      name: string;
      input: unknown;
      result?: ActivityStreamResult;
    })
  | (ActivityStreamBase & {
      kind: "file";
      agentId: string;
      path: string;
      changeKind: FileChangeKind;
      artifactId: string;
      additions?: number;
      deletions?: number;
      result?: ActivityStreamResult;
    })
  | (ActivityStreamBase & {
      kind: "test";
      passed: boolean;
      summary: string;
    })
  | (ActivityStreamBase & {
      kind: "error";
      message: string;
    })
  | (ActivityStreamBase & {
      kind: "browser";
      event: Extract<AgentActivityDto["event"], {
        type: "browser_session" | "browser_action" | "browser_console" | "browser_screenshot";
      }>;
    })
  | (ActivityStreamBase & {
      kind: "notice";
      title: string;
      detail?: string;
      result?: ActivityStreamResult;
    });

interface Candidate {
  executionId?: string;
  entry: ActivityStreamEntry;
  callId?: string;
  operationAlias?: string;
  toolScope?: string;
}

const INTERNAL_COMMUNICATION_COMMAND =
  /PONDEROSA_(?:AGENT_MESSAGE|AGENT_SPAWN)|\/api\/agent-(?:messages|spawns)/u;

function activityResult(item: AgentActivityDto): ActivityStreamResult | undefined {
  if (item.event.type !== "tool_result") return undefined;
  const failure = item.event.failureCategory
    ? { category: item.event.failureCategory, retryable: item.event.retryable === true }
    : classifyToolFailure(item.event.output, item.event.isError === true);
  return {
    activityId: item.id,
    agentId: item.agentId,
    seq: item.seq,
    completedAt: item.createdAt,
    output: item.event.output,
    isError: item.event.isError === true,
    ...(item.event.exitCode === undefined ? {} : { exitCode: item.event.exitCode }),
    ...(item.event.signal === undefined ? {} : { signal: item.event.signal }),
    ...(item.event.retryAfterMs === undefined ? {} : { retryAfterMs: item.event.retryAfterMs }),
    ...(failure ? { failureCategory: failure.category, retryable: failure.retryable } : {}),
    ...(item.outputPreview ? { outputPreview: item.outputPreview } : {}),
  };
}

function retryFingerprint(entry: Extract<ActivityStreamEntry, { kind: "tool" }>): string {
  try {
    if (entry.input && typeof entry.input === "object" && !Array.isArray(entry.input)) {
      const { link_id: _linkId, ...semanticInput } = entry.input as Record<string, unknown>;
      return `${entry.name}\0${JSON.stringify(semanticInput)}`;
    }
    return `${entry.name}\0${JSON.stringify(entry.input)}`;
  } catch {
    return entry.name;
  }
}

function markToolRetries(candidates: Candidate[]): Candidate[] {
  const result = [...candidates];
  const lastTemporaryFailure = new Map<string, number>();
  for (let index = 0; index < result.length; index += 1) {
    const candidate = result[index]!;
    if (candidate.entry.kind !== "tool") continue;
    const key = JSON.stringify([candidate.executionId, retryFingerprint(candidate.entry)]);
    const previousIndex = lastTemporaryFailure.get(key);
    if (previousIndex !== undefined) {
      const previous = result[previousIndex]!;
      if (previous.entry.kind === "tool" && previous.entry.result) {
        result[previousIndex] = {
          ...previous,
          entry: {
            ...previous.entry,
            result: {
              ...previous.entry.result,
              retryState: candidate.entry.result ? "retried" : "retrying",
            },
          },
        };
      }
      if (candidate.entry.result && !candidate.entry.result.isError) {
        result[index] = {
          ...candidate,
          entry: {
            ...candidate.entry,
            result: { ...candidate.entry.result, retryState: "recovered" },
          },
        };
      }
    }
    const current = result[index]!;
    if (current.entry.kind === "tool" && current.entry.result?.failureCategory === "temporary_connection_failure") {
      lastTemporaryFailure.set(key, index);
    } else {
      lastTemporaryFailure.delete(key);
    }
  }
  return result;
}

function toolScope(item: AgentActivityDto, providerTurnId?: string): string | undefined {
  if (!item.executionId) return undefined;
  return JSON.stringify([item.agentId, item.executionId, providerTurnId]);
}

function activityCandidate(item: AgentActivityDto): Candidate | undefined {
  const base = { id: item.id, seq: item.seq, createdAt: item.createdAt };
  const event = item.event;
  switch (event.type) {
    case "session_reset":
      return { executionId: item.executionId, entry: { ...base, kind: "notice", title: "Provider session changed",
        detail: "The next Run starts with saved Chat history." } };
    case "native_plan":
      return { executionId: item.executionId, entry: { ...base, kind: "notice", title: "Native Plan",
        detail: [event.explanation, ...event.steps.map(step => `${step.status}: ${step.step}`)].filter(Boolean).join("\n") } };
    case "native_diff":
      return { executionId: item.executionId, entry: { ...base, kind: "notice", title: "Turn Diff", detail: event.diff } };
    case "native_review":
      return { executionId: item.executionId, entry: { ...base, kind: "notice", title: `Native review ${event.phase}`, detail: event.text } };
    case "command":
      return {
        executionId: item.executionId,
        callId: event.callId,
        toolScope: toolScope(item, event.providerTurnId),
        operationAlias: event.operationAlias,
        entry: {
          ...base,
          kind: "command",
          command: event.command,
          cwd: event.cwd,
          internal: INTERNAL_COMMUNICATION_COMMAND.test(event.command),
        },
      };
    case "tool_call":
      return {
        executionId: item.executionId,
        callId: event.id,
        toolScope: toolScope(item, event.providerTurnId),
        operationAlias: event.operationAlias,
        entry: { ...base, kind: "tool", name: event.name, input: event.input },
      };
    case "file_change": {
      const totals = unifiedDiffLineTotals(event.diff);
      return {
        executionId: item.executionId,
        callId: event.callId,
        toolScope: toolScope(item, event.providerTurnId),
        operationAlias: event.operationAlias,
        entry: {
          ...base,
          kind: "file",
          agentId: item.agentId,
          path: event.path,
          changeKind: event.kind,
          artifactId: `${item.agentId}:a:${item.seq}:0`,
          ...(totals ?? {}),
        },
      };
    }
    case "test_result":
      return {
        executionId: item.executionId,
        entry: { ...base, kind: "test", passed: event.passed, summary: event.summary },
      };
    case "error":
      return {
        executionId: item.executionId,
        entry: { ...base, kind: "error", message: event.message },
      };
    case "computer_use_control": {
      const labels = {
        opened: "Desktop opened",
        operator: "Operator interacting",
        resumed: "Agent control resumed",
        waiting: "Waiting for operator input",
        stopped: "Computer Use stopped",
        closed: "Desktop closed",
      };
      return {
        executionId: item.executionId,
        entry: { ...base, kind: "notice", title: labels[event.phase], detail: event.app === "desktop" ? "Mac Desktop" : event.app === "editor" ? "Text editor" : "Browser" },
      };
    }
    case "browser_session":
    case "browser_action":
    case "browser_console":
    case "browser_screenshot":
      return {
        executionId: item.executionId,
        entry: { ...base, kind: "browser", event },
      };
    case "context_rollover_triggered":
      return {
        executionId: item.executionId,
        entry: {
          ...base,
          kind: "notice",
          title: "Context Rollover Scheduled",
          detail: `${event.usedTokens.toLocaleString()} context tokens used · threshold ${event.threshold.toLocaleString()}`,
        },
      };
    case "context_rollover_completed":
      return {
        executionId: item.executionId,
        entry: {
          ...base,
          kind: "notice",
          title: "Agent refreshed its working context and continued.",
          detail: `Fresh context started at ${event.startingOccupancy.toLocaleString()} tokens`,
        },
      };
    case "context_rollover_seed_overflow":
      return {
        executionId: item.executionId,
        entry: {
          ...base,
          kind: "error",
          message: `Fresh context remained too large (${event.usedTokens.toLocaleString()} tokens; required below ${event.lowWaterMark.toLocaleString()}). ${event.contextSections.map((section) => `${section.kind}: ${section.count}`).join(" · ")}`,
        },
      };
    case "tool_result":
      return undefined;
  }
}

function withResult(entry: ActivityStreamEntry, result: ActivityStreamResult): ActivityStreamEntry {
  if (entry.kind !== "command" && entry.kind !== "tool" && entry.kind !== "file") return entry;
  return { ...entry, result };
}

function pairResults(activity: AgentActivityDto[], candidates: Candidate[], activeExecutionId?: string): Candidate[] {
  const results = activity
    .filter((item): item is AgentActivityDto & {
      event: Extract<AgentEvent, { type: "tool_result" }>;
    } => item.event.type === "tool_result");
  const byId = new Map<string, Candidate>();
  const byAlias = new Map<string, Candidate | null>();
  const key = (scope: string, id: string) => `${scope}\0${id}`;
  const projectedCalls = new Set<string>();
  const distinctCandidates = candidates.filter(candidate => {
    const { toolScope: scope, callId, operationAlias, entry } = candidate;
    if (!scope || !callId) return true;
    // A multi-file operation still has one row per changed file.
    const row = JSON.stringify([scope, callId, entry.kind, entry.kind === "file" ? entry.path : null]);
    const operation = key(scope, callId);
    const canonical = byId.get(operation) ?? candidate;
    byId.set(operation, canonical);
    if (operationAlias) {
      const alias = key(scope, operationAlias);
      const previous = byAlias.get(alias);
      byAlias.set(alias, previous === undefined || previous === canonical ? canonical : null);
    }
    if (projectedCalls.has(row)) return false;
    projectedCalls.add(row);
    return true;
  });
  const pairedByCandidate = new Map<Candidate, ActivityStreamResult>();
  const unmatched: Candidate[] = [];
  const seenResults = new Set<string>();
  for (const result of results) {
    const scope = toolScope(result, result.event.providerTurnId);
    const exact = scope && result.event.id ? key(scope, result.event.id) : undefined;
    const alias = scope && result.event.operationAlias ? key(scope, result.event.operationAlias) : undefined;
    const candidate = (exact && byId.get(exact)) || (alias && byId.get(alias)) ||
      (exact && byAlias.get(exact)) || (alias && byAlias.get(alias));
    const identity = exact ?? result.id;
    if (seenResults.has(identity)) continue;
    seenResults.add(identity);
    const paired = activityResult(result);
    if (!paired) continue;
    if (candidate) {
      if (!pairedByCandidate.has(candidate)) pairedByCandidate.set(candidate, paired);
      continue;
    }
    // A later provider event can still supply the call while the Run is active.
    if (activeExecutionId && result.executionId === activeExecutionId) continue;
    unmatched.push({
      executionId: result.executionId,
      entry: {
        id: result.id,
        seq: result.seq,
        createdAt: result.createdAt,
        kind: "notice",
        title: result.event.isError ? "Unmatched tool error" : "Unmatched tool result",
        detail: result.event.id ? `Call ${result.event.id}` : undefined,
        result: paired,
      },
    });
  }
  return markToolRetries([
    ...distinctCandidates.map(candidate => {
      const result = pairedByCandidate.get(candidate);
      return result ? { ...candidate, entry: withResult(candidate.entry, result) } : candidate;
    }),
    ...unmatched,
  ]);
}

/** Pure chronological projection for the read-only Agent Activity inspection surface. */
export function buildActivityStream(input: ActivityStreamInput): ActivityStreamEntry[] {
  const activity = [...new Map(input.activity.map(item => [item.id, item])).values()]
    .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  const activityCandidates = activity.flatMap((item) => {
    const candidate = activityCandidate(item);
    return candidate ? [candidate] : [];
  });
  const candidates: Candidate[] = [
    ...pairResults(activity, activityCandidates, input.activeExecutionId),
    ...input.runOutput.map((segment): Candidate => ({
      executionId: segment.executionId,
      entry: {
        id: segment.id,
        seq: segment.seq,
        createdAt: segment.createdAt,
        kind: segment.kind === "reasoning" ? "thinking" : "response",
        segment,
      },
    })),
  ].sort((a, b) => a.entry.seq - b.entry.seq || a.entry.id.localeCompare(b.entry.id));

  const runById = new Map(input.runs.map((run) => [run.id, run]));
  const messageByCommunicationId = new Map(
    (input.messages ?? []).flatMap(message =>
      message.communicationEventId
        ? [[message.communicationEventId, message] as const]
        : []),
  );
  const emittedHeaders = new Set<string>();
  const entries: ActivityStreamEntry[] = [];
  for (const candidate of candidates) {
    const headerKey = candidate.executionId ?? "unscoped";
    if (!emittedHeaders.has(headerKey)) {
      const run = candidate.executionId ? runById.get(candidate.executionId) : undefined;
      entries.push({
        kind: "run_header",
        id: candidate.executionId ? `run:${candidate.executionId}` : "run:unscoped",
        seq: candidate.entry.seq,
        createdAt: run?.startedAt ?? candidate.entry.createdAt,
        ...(run ? { run } : {}),
        ...(run?.communicationEventId && messageByCommunicationId.has(run.communicationEventId)
          ? { prompt: messageByCommunicationId.get(run.communicationEventId)! }
          : {}),
        ...(candidate.executionId ? { executionId: candidate.executionId } : {}),
        active: candidate.executionId !== undefined &&
          candidate.executionId === input.activeExecutionId,
      });
      emittedHeaders.add(headerKey);
    }
    entries.push(candidate.entry);
  }

  const emptyRuns = input.runs
    .filter((run) => !emittedHeaders.has(run.id))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  for (const [index, run] of emptyRuns.entries()) {
    entries.push({
      kind: "run_header",
      id: `run:${run.id}`,
      seq: Number.MAX_SAFE_INTEGER - emptyRuns.length + index,
      createdAt: run.startedAt,
      run,
      ...(run.communicationEventId && messageByCommunicationId.has(run.communicationEventId)
        ? { prompt: messageByCommunicationId.get(run.communicationEventId)! }
        : {}),
      executionId: run.id,
      active: run.id === input.activeExecutionId,
    });
  }
  return entries;
}

export function groupActivityByRun(activity: ActivityStreamEntry[]): Map<string, ActivityStreamEntry[]> {
  const groups = new Map<string, ActivityStreamEntry[]>();
  let current: ActivityStreamEntry[] | undefined;
  for (const entry of activity) {
    if (entry.kind === "run_header") {
      const key = entry.executionId ?? "unscoped";
      current = groups.get(key) ?? [];
      groups.set(key, current);
    } else current?.push(entry);
  }
  return groups;
}
