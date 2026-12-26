import type { AgentHealthDto, AgentHealthProjectionDto, AgentOrganizationHealthDto, WorkspaceAgentDirectoryItemDto, WorkspaceDirectoryItemDto, WorkspaceDirectoryPageDto } from "@ponderosa/core";

export type RetainedAgentHealth = AgentHealthDto & { lastVerifiedWorkingAt?: string };

export function hasAgentProviderEvidence(health: AgentHealthDto | AgentOrganizationHealthDto): boolean {
  return health.runtimeOwnership === "running" && Boolean(health.executionId && health.providerSessionLive)
    && (!("runtimeActivity" in health) || !health.runtimeActivity
      || health.runtimeActivity.executionId === health.executionId);
}

function withRetainedWorkingEvidence(
  row: AgentHealthDto,
  prior: RetainedAgentHealth | undefined,
  confirmedAt: string | undefined,
): RetainedAgentHealth {
  if (row.status !== "running" || !row.executionId || prior?.executionId !== row.executionId
    || prior.status !== "running" || hasAgentProviderEvidence(row)) return row;
  const lastVerifiedWorkingAt = hasAgentProviderEvidence(prior)
    && Date.parse(prior.leaseExpiresAt ?? "") > Date.parse(confirmedAt ?? "")
    ? confirmedAt : prior.lastVerifiedWorkingAt;
  return lastVerifiedWorkingAt ? { ...row, lastVerifiedWorkingAt } : row;
}

export function agentDirectoryHealth(
  row: WorkspaceAgentDirectoryItemDto,
  projection: AgentHealthProjectionDto | undefined,
) {
  if (projection?.scope.type === "project" && projection.scope.id === row.project.id
    && Date.parse(projection.generatedAt) >= (Date.parse(row.healthConfirmedAt ?? "") || 0)) {
    const health = projection.agents.find(agent => agent.agentId === row.agent.id);
    if (health) return { health, confirmedAt: projection.generatedAt };
  }
  return { health: row.health, confirmedAt: row.healthConfirmedAt };
}

export function currentAgentHealthProjection(
  projectId: string,
  previous: AgentHealthProjectionDto | undefined,
  next: AgentHealthProjectionDto,
): AgentHealthProjectionDto {
  if (next.scope.type !== "project" || next.scope.id !== projectId) {
    throw new Error("Agent status response belongs to a different project.");
  }
  // The server samples generatedAt before responding. Network completion order
  // cannot supersede a newer observation of this exact query.
  const priorTime = Date.parse(previous?.generatedAt ?? "");
  const nextTime = Date.parse(next.generatedAt);
  if (previous && previous.scope.id === projectId && previous.scope.type === "project"
    && priorTime > nextTime) return previous;
  if (!previous || previous.scope.type !== "project" || previous.scope.id !== projectId) return next;
  const previousById = new Map(previous.agents.map(row => [row.agentId, row as RetainedAgentHealth]));
  return {
    ...next,
    agents: next.agents.map(row => withRetainedWorkingEvidence(row, previousById.get(row.agentId), previous.generatedAt)),
  };
}

export function currentAgentDirectoryPage<T extends WorkspaceDirectoryItemDto>(
  previous: WorkspaceDirectoryPageDto<T>[],
  next: WorkspaceDirectoryPageDto<T>,
): WorkspaceDirectoryPageDto<T> {
  if (next.kind !== "agent" || !previous.length || next.reset) return next;
  const previousByAgent = new Map<string, WorkspaceAgentDirectoryItemDto>();
  const key = (row: WorkspaceAgentDirectoryItemDto) => JSON.stringify([row.project.id, row.agent.id]);
  for (const page of previous) {
    for (const row of [...page.items, ...page.starredItems]) {
      if (row.kind !== "agent") continue;
      const id = key(row);
      const saved = previousByAgent.get(id);
      if (!saved || Date.parse(row.healthConfirmedAt ?? "") > Date.parse(saved.healthConfirmedAt ?? "")) {
        previousByAgent.set(id, row);
      }
    }
  }
  const useCurrentHealth = (row: T): T => {
    if (row.kind !== "agent") return row;
    const prior = previousByAgent.get(key(row));
    if (prior && Date.parse(prior.healthConfirmedAt ?? "") > Date.parse(row.healthConfirmedAt ?? "")) {
      return { ...row, health: prior.health, healthConfirmedAt: prior.healthConfirmedAt };
    }
    const health = withRetainedWorkingEvidence(row.health, prior?.health, prior?.healthConfirmedAt);
    return health === row.health ? row : { ...row, health };
  };
  return { ...next, items: next.items.map(useCurrentHealth), starredItems: next.starredItems.map(useCurrentHealth) };
}
