import { hasAgentProviderEvidence, type RetainedAgentHealth } from "./agentHealthEvidence";
import { deliveryEvidence } from "./deliveryEligibility";
import { agentDisplayStatus, AGENT_DISPLAY_STATUS_LABELS, type AgentDisplayStatus } from "@ponderosa/core";
// Agent is the stable identity presented to the user. This module centralizes the
// user-facing status vocabulary so the Agents tab, sidebar, and detail view
// stay consistent. The underlying data model remains AgentDto/AgentDetailDto.

import type { AgentOperationalStatus, AgentDetailDto, AgentDto, AgentHealthDto, AgentOrganizationHealthDto } from "@ponderosa/core";

export interface AgentOrganizationRow {
  agent: AgentDto;
  depth: number;
}

/** Stable parent-first roster order. Missing/cyclic parentage fails closed to top level. */
export function orderedAgentOrganization(agents: AgentDto[]): AgentOrganizationRow[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const children = new Map<string, AgentDto[]>();
  const roots: AgentDto[] = [];
  const hasSafeParentChain = (agent: AgentDto): boolean => {
    const seen = new Set<string>([agent.id]);
    let parentId = agent.managerAgentId;
    while (parentId) {
      if (seen.has(parentId)) return false;
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) return false;
      parentId = parent.managerAgentId;
    }
    return Boolean(agent.managerAgentId);
  };
  for (const agent of agents) {
    const parentId = agent.managerAgentId;
    if (!parentId || !hasSafeParentChain(agent)) roots.push(agent);
    else children.set(parentId, [...(children.get(parentId) ?? []), agent]);
  }
  const sort = (items: AgentDto[]) => items.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const rows: AgentOrganizationRow[] = [];
  const visited = new Set<string>();
  const visit = (agent: AgentDto, depth: number) => {
    if (visited.has(agent.id)) return;
    visited.add(agent.id);
    rows.push({ agent, depth });
    for (const child of sort([...(children.get(agent.id) ?? [])])) visit(child, depth + 1);
  };
  for (const root of sort(roots)) visit(root, 0);
  for (const agent of sort(agents.filter((candidate) => !visited.has(candidate.id)))) visit(agent, 0);
  return rows;
}

export function agentBelongsToConversation(agent: AgentDto, conversationId: string): boolean {
  return agent.conversationId === conversationId;
}

export type AgentStatus = AgentOperationalStatus;

export interface AgentLiveHints {
  /** Live SSE run in progress for this agent. */
  running?: boolean;
  /** The last streamed event was an error. */
  error?: boolean;
}

/**
 * Derive the coarse agent status shown in lists and filters from the agent's
 * canonical runs plus any live-stream hints. Live hints win over projected state so
 * a running agent reads as running the instant the stream reports it.
 */
export function deriveAgentStatus(
  detail: AgentDetailDto | undefined,
  hints: AgentLiveHints = {},
): AgentStatus {
  if (hints.running) {
    return "running";
  }
  const runs = detail?.runs ?? [];
  if (runs.some((run) => run.status === "running")) {
    return "running";
  }
  if ((detail?.workItems ?? []).some((item) => item.status === "waiting_approval")) {
    return "needs_decision";
  }
  if (hints.error) {
    return "failed";
  }
  // Finished Runs are history, not the Agent's present availability. Current
  // problems come from the canonical health projection rather than a stale
  // terminal Run in a bounded detail payload.
  return "idle";
}

/**
 * Merge the canonical health projection with roster-backed detail. Health may
 * contain a just-created managed agent before the roster query refreshes, so it
 * must seed the map instead of merely decorating agents already in the roster.
 */
export function mergeAgentStatuses(
  agents: AgentDto[],
  health: AgentHealthDto[],
  detailByAgentId: Map<string, AgentDetailDto | undefined>,
): Map<string, AgentStatus> {
  const statuses = new Map<string, AgentStatus>(health.map((agent) => [agent.agentId, agent.status]));
  for (const agent of agents) {
    if (!statuses.has(agent.id)) statuses.set(agent.id, deriveAgentStatus(detailByAgentId.get(agent.id)));
  }
  return statuses;
}

export function agentStatusLabel(status: AgentStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "preparing":
      return "Preparing";
    case "stalled":
      return "Stalled";
    case "interrupted":
      return "Interrupted";
    case "waiting":
      return "Waiting";
    case "needs_decision":
      return "Needs Decision";
    case "completed":
      return "Completed";
    case "blocked":
      return "Blocked";
    case "compacting":
      return "Refreshing Context";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
    default:
      return "Idle";
  }
}

export type AgentStatusConnection =
  | "connecting"
  | "live"
  | "reconnecting"
  | "stale"
  | "unavailable";

export interface AgentStatusPresentation {
  status: AgentDisplayStatus | "unknown";
  /** Compact visible label. */
  label: string;
  /** Full non-truncated label for controls and assistive technology. */
  accessibleLabel: string;
  /** Recorded progress, independent of current runtime ownership. */
  lastProgress?: string;
  lastSeenWorking?: boolean;
  /** Evidence detail suitable for a title or tooltip. */
  detail: string;
}

export function agentStatusPresentation(
  health: AgentHealthDto | AgentOrganizationHealthDto | undefined,
  options: {
    status?: AgentStatus;
    connectionStatus?: AgentStatusConnection;
    phaseEvidenceFresh?: boolean;
    confirmedAt?: string;
    now?: number;
    agentNameForId?: (agentId: string) => string | undefined;
  } = {},
): AgentStatusPresentation {
  if (!health) return { status: "unknown", label: "Unknown", accessibleLabel: "Agent Status: Unknown", detail: "Canonical current Agent health is unavailable." };
  const status = health.status;
  const displayStatus = agentDisplayStatus(health);
  const blocker = health && "admissionBlocker" in health ? health.admissionBlocker : undefined;
  const fresh = options.connectionStatus === "live" && options.phaseEvidenceFresh === true;
  const detailed = options.connectionStatus !== undefined;
  const lease = Date.parse(health.leaseExpiresAt ?? "");
  const hasProviderEvidence = hasAgentProviderEvidence(health);
  const connected = status === "running" && hasProviderEvidence && lease > (options.now ?? Date.now());
  const lastSeenWorking = detailed && status === "running" && !connected && health.runtimeOwnership !== "cancelling";
  const retainedConfirmation = (health as RetainedAgentHealth).lastVerifiedWorkingAt;
  const confirmedTime = new Date(hasProviderEvidence
    ? options.confirmedAt ?? health.statusTimestamp ?? ""
    : retainedConfirmation ?? "");
  const hasConfirmationTime = Number.isFinite(confirmedTime.valueOf());
  const progressAt = ("runtimeActivity" in health ? health.runtimeActivity?.lastActivityAt : undefined)
    ?? health.lastMeaningfulActivityAt;
  const progressTime = progressAt ? new Date(progressAt) : undefined;
  const lastProgress = detailed && progressTime && Number.isFinite(progressTime.valueOf())
    ? `Last progress ${progressTime.toLocaleString()}` : undefined;
  const queue = "deliveryQueue" in health ? health.deliveryQueue : undefined;
  const idleDeliveryLabel = status !== "idle" ? undefined
    : queue?.ready ? "Queued delivery"
    : health.reason === "held_for_recovery" || queue?.holds?.some(hold => hold.reason === "scheduler_hold") ? "Held for recovery"
    : health.reason === "delivery_waiting" ? "Waiting for delivery"
    : undefined;
  const queueDetail = queue ? [
    queue.ready ? `${queue.ready} ready` : undefined,
    queue.timed ? `${queue.timed} timed${queue.nextAt ? ` · next at ${new Date(queue.nextAt).toLocaleString()}` : ""}` : undefined,
    queue.attached ? `${queue.attached} attached` : undefined,
    queue.held ? `${queue.held} held` : undefined,
    ...(queue.holds ?? []).map(hold => `${hold.count} · ${deliveryEvidence(hold.reason, hold.since)}`),
    queue.held ? "See message delivery for any available recovery action." : undefined,
  ].filter(Boolean).join(". ") : "";
  const coarseLabel = health.reason === "context_recovery_required" ? "Cannot Respond Yet"
    : ["context_recovery_cleanup", "context_recovery_running"].includes(health.reason ?? "") ? "Connecting"
    : detailed && status === "stalled" ? "Stalled"
    : detailed && status === "interrupted" ? "Interrupted"
    : detailed && health.reason === "awaiting_reports" ? "Waiting for reports"
    : detailed && health.reason === "provider_capacity_unavailable" ? "Waiting for provider capacity"
    : detailed && health.reason === "provider_admission_blocked" ? "Waiting for admission"
    : detailed && status === "running" && health.runtimeOwnership === "cancelling" ? "Stopping"
    : lastSeenWorking ? hasConfirmationTime
      ? `Last seen working · ${confirmedTime.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
      : "Status unavailable"
    : idleDeliveryLabel ?? AGENT_DISPLAY_STATUS_LABELS[displayStatus];
  const backgroundWork = health.reason === "waiting_on_background_tasks" && displayStatus === "working";
  const runtimeDetail = connected ? "Provider connected"
    : !detailed ? undefined
    : status === "stalled" ? "Runtime events are not being processed."
    : status === "interrupted" ? "The Run was interrupted. See Activity for the current recovery state."
    : health.reason === "execution_lease_expired" ? "Runtime ownership expired."
    : health.reason === "context_recovery_cleanup" ? "Waiting for the previous session to close."
    : health.reason === "context_recovery_running" ? "Restoring the provider session."
    : health.reason === "context_recovery_required" ? "Session recovery needs review."
    : lastSeenWorking && Number.isFinite(lease) && lease <= (options.now ?? Date.now()) ? "Runtime ownership expired."
    : lastSeenWorking ? "Current provider ownership is unavailable."
    : undefined;
  const statusEvidence = [
    backgroundWork ? "Background command still running" : undefined,
    runtimeDetail, lastProgress,
  ].filter(Boolean);
  const accessibleLabel = [`Agent Status: ${coarseLabel}`, ...statusEvidence].join(detailed ? " · " : "; ");
  const admissionDetail = blocker && status === "blocked"
    ? `Held for ${blocker.kind === "host_resource_pressure" ? "host resources" : `${blocker.providerId}: ${blocker.kind.replaceAll("_", " ")}`}. Last observation: ${blocker.observedAt ? new Date(blocker.observedAt).toLocaleString() : "unavailable"}.`
    : undefined;
  const detailEvidence = [
    lastSeenWorking && hasConfirmationTime ? `Last confirmed ${confirmedTime.toLocaleString()}` : undefined,
    admissionDetail,
    queueDetail,
  ].filter(Boolean);
  const coarse = {
    status: lastSeenWorking ? "idle" as const : displayStatus,
    lastSeenWorking,
    label: coarseLabel,
    accessibleLabel,
    lastProgress,
    detail: [accessibleLabel, ...detailEvidence].join(" · "),
  };
  const phase = health?.phase;
  if (
    !phase
    || !(connected || fresh)
  ) {
    return coarse;
  }

  if (phase.kind === "running_command" || phase.kind === "using_tool") {
    if (!connected || health.executionId !== phase.executionId) return coarse;
    const label = phase.kind === "running_command" ? "Running command" : "Using tool";
    const identities = [
      `Execution ${phase.executionId}`,
      phase.schedulerRunId ? `Run ${phase.schedulerRunId}` : undefined,
      `Call ${phase.callId}`,
    ].filter(Boolean).join("; ");
    return {
      ...coarse,
      detail: `${coarse.detail}; ${label}; ${identities}`,
    };
  }

  if (phase.kind === "stopping") {
    if (
      status !== "running"
      || health.runtimeOwnership !== "cancelling"
      || (phase.executionId && health.executionId !== phase.executionId)
    ) return coarse;
    const identities = [
      phase.executionId ? `Execution ${phase.executionId}` : undefined,
      phase.schedulerRunId ? `Run ${phase.schedulerRunId}` : undefined,
    ].filter(Boolean).join("; ");
    return {
      ...coarse,
      detail: identities ? `${coarse.detail}; ${identities}` : coarse.detail,
    };
  }

  if (phase.kind !== "waiting_on_request" && phase.kind !== "waiting_on_join") {
    return coarse;
  }
  if (
    status !== "waiting"
    || phase.dependencyCount < 1
    || phase.additionalDependencyCount < 0
  ) return coarse;
  const label = phase.dependencyCount > 1
    ? "Waiting on requests"
    : phase.counterpartyAgentIds.length
      ? "Waiting on Agent"
      : "Waiting on request";
  const identity = phase.kind === "waiting_on_join"
    ? [
        `Join ${phase.joinId}`,
        phase.requestIds.length ? `Requests ${phase.requestIds.join(", ")}` : undefined,
      ].filter(Boolean).join("; ")
    : `Request ${phase.requestId}`;
  const counterparties = phase.counterpartyAgentIds.length
    ? `Agents ${phase.counterpartyAgentIds.map((agentId) => {
        const name = options.agentNameForId?.(agentId);
        return name ? `${name} (${agentId})` : agentId;
      }).join(", ")}`
    : undefined;
  const phaseLabel = `Agent Status: ${label}`;
  const dependencyDetail = [
    counterparties,
    identity,
    `${phase.dependencyCount} unresolved ${phase.dependencyCount === 1 ? "request" : "requests"}`,
  ].filter(Boolean).join("; ");
  return {
    ...coarse,
    label,
    accessibleLabel: phaseLabel,
    detail: [phaseLabel, ...statusEvidence, ...detailEvidence, dependencyDetail].join(" · "),
  };
}

export function relativeTime(iso: string | undefined): string {
  if (!iso) {
    return "";
  }
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return "";
  }
  const diffMs = Date.now() - then;
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}
