import type {
  AgentStore,
  CoordinationV3Store,
  WorkspaceStore,
} from "@ponderosa/agents";
import type {
  AgentWorkInspectorDto,
  AgentWorkItemDetailsDto,
  AgentWorkItemDto,
} from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import { redactProviderDiagnostic } from "../provider-failure-event.js";
import {redactKnownDiagnosticValues} from "../working-copy-diagnostic.js";
import { requestSteeringEvidence } from "../request-steering-evidence.js";
import { sendInspectorJson } from "../inspector-response.js";

export class AgentWorkProjection {
  constructor(
    private readonly store: Pick<
      AgentStore,
      "sqlite" | "listAgents" | "getProjectArtifact" | "operatorCanReadProjectArtifact" | "agentCreationPending" | "pendingAgentCreationIds" | "getAgent" | "getConversation"
    >,
    private readonly coordination: Pick<
      CoordinationV3Store,
      "agentWorkItems" | "agentWorkItemDetails" | "requestLifecycleDetails" | "requestRetryStatus" | "settingsTransitionRequestHold"
    >,
    private readonly workspace: Pick<
      WorkspaceStore,
      "listDecisionPage" | "getDecision" | "decisionsForRuns" | "listConversationChanges"
    >,
  ) {}

  private failureDetails(projectId: string, recordId: string): AgentWorkItemDto["details"] {
    const failure = this.store.sqlite.prepare(`
      SELECT event.payload_json FROM scheduler_runs scheduler
      JOIN provider_inputs input ON input.scheduler_run_id = scheduler.id
      JOIN (SELECT * FROM events WHERE agent_id = (
        SELECT agent_id FROM scheduler_runs WHERE project_id = ? AND id = ?
      ) ORDER BY seq DESC LIMIT 128) event ON event.agent_id = scheduler.agent_id
      LEFT JOIN activity_projection activity ON activity.agent_id = event.agent_id AND activity.seq = event.seq
      WHERE scheduler.project_id = ? AND scheduler.id = ? AND event.type = 'error'
        AND COALESCE(activity.execution_id, json_extract(event.payload_json, '$.executionId')) = input.execution_id
      ORDER BY event.seq DESC LIMIT 1
    `).get(projectId, recordId, projectId, recordId) as { payload_json: string } | undefined;
    if (!failure) return [];
    const message: unknown = JSON.parse(failure.payload_json).message;
    return typeof message === "string"
      ? [{ label: "Provider failure detail", value: redactProviderDiagnostic(message).slice(0, 4000) }]
      : [];
  }

  inspect(input: {
    projectId: string;
    conversationId?: string;
    agentId?: string;
    focusId?: string;
    limit?: number;
    /** Host-only: enabled by the operator inspector route, never by Agent tools. */
    includeChatChanges?: true;
    omitRunFailureDetails?: true;
  }): AgentWorkInspectorDto {
    const projectAgents = this.store.listAgents(input.projectId);
    const names = new Map(projectAgents.map((agent) => [agent.id, agent.title]));
    const agentName = (id: string | undefined): string =>
      id ? names.get(id) ?? "Deleted Agent" : "You";
    const projection = this.coordination.agentWorkItems(input);
    const pendingAgents = new Set(this.store.pendingAgentCreationIds());
    const items = projection.items.filter((item) =>
      !item.agentIds.some((agentId) => pendingAgents.has(agentId)));
    for (const item of items) {
      if (item.kind === "request") {
        item.title = `${agentName(item.requesterAgentId)} asked ${agentName(item.recipientAgentId)} to work`;
      } else if (item.kind === "join") {
        item.title = item.state === "open"
          ? `${agentName(item.agentIds[0])} is waiting for results`
          : item.state === "satisfied"
            ? `${agentName(item.agentIds[0])} received the required results`
            : `${agentName(item.agentIds[0])}'s wait ended ${item.state.replaceAll("_", " ")}`;
      } else if (item.kind === "activation") {
        item.title = item.providerRecovery
          ? `${agentName(item.agentIds[0])} is provider-blocked`
          : ["pending", "retry_pending"].includes(item.state)
          ? `${agentName(item.agentIds[0])} has queued work input`
          : ["leased", "attached"].includes(item.state)
            ? `${agentName(item.agentIds[0])}'s work input is being assigned to a Run`
            : item.state === "consumed"
              ? `${agentName(item.agentIds[0])}'s work input was assigned to a Run`
              : `${agentName(item.agentIds[0])}'s work input ended ${item.state.replaceAll("_", " ")}`;
      } else if (item.kind === "run") {
        item.title = `${agentName(item.agentIds[0])} Run`;
        const details = input.omitRunFailureDetails ? undefined : this.failureDetails(input.projectId, item.recordId);
        if (details?.length) item.details = [
          ...(this.coordination.agentWorkItemDetails({ ...input, kind: "run", recordId: item.recordId }) ?? []),
          ...details,
        ];
      }
    }

    const decisionLimit = input.limit ?? 300;
    const recentDecisionPage = this.workspace.listDecisionPage({
      projectId: input.projectId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      limit: decisionLimit + 1,
    });
    const relatedRunIds = new Set(
      items.flatMap((item) => item.kind === "run" ? [item.recordId] : []),
    );
    const relatedDecisionIds = new Set(items.flatMap((item) =>
      item.kind === "activation"
        ? item.referenceIds.flatMap((reference) =>
          /^decision:([^:]+):response$/u.exec(reference)?.[1] ?? [])
        : []));
    const decisionCandidates = new Map<
      string,
      NonNullable<ReturnType<WorkspaceStore["getDecision"]>>
    >();
    for (const decision of recentDecisionPage.decisions) {
      decisionCandidates.set(decision.id, decision);
    }
    const focusRecordId = input.focusId?.includes(":")
      ? input.focusId.slice(input.focusId.indexOf(":") + 1)
      : input.focusId;
    if (focusRecordId) {
      const focusedDecision = this.workspace.getDecision(focusRecordId);
      if (
        focusedDecision?.projectId === input.projectId
        && (!input.conversationId || focusedDecision.conversationId === input.conversationId)
        && (!input.agentId || focusedDecision.agentId === input.agentId)
      ) decisionCandidates.set(focusedDecision.id, focusedDecision);
    }
    for (const decision of this.workspace.decisionsForRuns(relatedRunIds)) {
      if (
        decision.projectId === input.projectId
        && (!input.conversationId || decision.conversationId === input.conversationId)
      ) decisionCandidates.set(decision.id, decision);
    }
    for (const decisionId of relatedDecisionIds) {
      const decision = this.workspace.getDecision(decisionId);
      if (
        decision?.projectId === input.projectId
        && (!input.conversationId || decision.conversationId === input.conversationId)
      ) decisionCandidates.set(decision.id, decision);
    }
    const orderedDecisions = [...decisionCandidates.values()].sort((left, right) =>
      right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    const decisionsTruncated = recentDecisionPage.hasMore
      || orderedDecisions.length > decisionLimit;
    const decisions = orderedDecisions.slice(0, decisionLimit);
    for (const decision of decisions) {
      if (pendingAgents.has(decision.agentId)) continue;
      const runItem = items.find((item) =>
        item.kind === "run" && item.referenceIds.includes(decision.runId));
      const responseActivation = items.find((item) =>
        item.kind === "activation"
        && item.referenceIds.includes(`decision:${decision.id}:response`));
      const relatedItemIds = [runItem?.id, responseActivation?.id]
        .filter((id): id is string => Boolean(id));
      const item: AgentWorkItemDto = {
        id: `decision:${decision.id}`,
        recordId: decision.id,
        referenceIds: [decision.id],
        kind: "decision",
        state: decision.status,
        title: `${agentName(decision.agentId)} asked for your decision`,
        summary: decision.status === "pending" ? decision.question : `Decision ${decision.status}.`,
        agentIds: [decision.agentId],
        relatedItemIds,
        createdAt: decision.createdAt,
        updatedAt: decision.updatedAt,
      };
      items.push(item);
      if (runItem && !runItem.relatedItemIds.includes(item.id)) {
        runItem.relatedItemIds.push(item.id);
      }
      if (responseActivation && !responseActivation.relatedItemIds.includes(item.id)) {
        responseActivation.relatedItemIds.push(item.id);
      }
    }

    const byId = new Map(items.map((item) => [item.id, item]));
    const visited = new Set<string>();
    const traces: AgentWorkInspectorDto["traces"] = [];
    const activeStates = new Set([
      "open",
      "in_progress",
      "waiting_dependency",
      "awaiting_answer",
      "pending",
      "retry_pending",
      "attached",
      "leased",
      "running",
    ]);
    const kindOrder: AgentWorkItemDto["kind"][] = [
      "request",
      "decision",
      "join",
      "activation",
      "run",
    ];
    for (
      const root of [...items].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
    ) {
      if (visited.has(root.id)) continue;
      const component: AgentWorkItemDto[] = [];
      const queue = [root.id];
      while (queue.length) {
        const id = queue.shift()!;
        if (visited.has(id)) continue;
        const current = byId.get(id);
        if (!current) continue;
        visited.add(id);
        component.push(current);
        queue.push(...current.relatedItemIds);
      }
      const ordered = component.sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
      const headline = [...ordered]
        .sort((left, right) => kindOrder.indexOf(left.kind) - kindOrder.indexOf(right.kind))[0]!;
      const componentById = new Map(ordered.map((item) => [item.id, item]));
      const needsAttention = (item: AgentWorkItemDto): boolean => {
        if (item.kind === "request") {
          return ["blocked", "failed", "outcome_unknown", "expired", "recipient_unavailable"]
            .includes(item.state);
        }
        if (item.kind === "join") return ["impossible", "expired"].includes(item.state);
        if (item.kind === "activation") {
          if (!["failed", "outcome_unknown"].includes(item.state)) return false;
          return !item.relatedItemIds.some((id) => {
            const related = componentById.get(id);
            return related?.kind === "request" && related.state === "completed";
          });
        }
        if (item.kind === "run" && ["failed", "outcome_unknown"].includes(item.state)) {
          return !item.relatedItemIds.some((id) => {
            const related = componentById.get(id);
            return related?.kind === "activation"
              && ["retry_pending", "pending", "attached", "consumed"].includes(related.state);
          });
        }
        return false;
      };
      const completedRecoveryFor = (failure: AgentWorkItemDto): boolean => {
        if (
          failure.kind === "request"
          && failure.relatedItemIds.some((id) => {
            const related = componentById.get(id);
            return related?.kind === "request"
              && [
                "open",
                "in_progress",
                "waiting_dependency",
                "awaiting_answer",
                "completed",
              ].includes(related.state)
              && related.updatedAt >= failure.updatedAt;
          })
        ) return true;
        const activationIds = new Set<string>();
        const addLaterActivation = (id: string): void => {
          const candidate = componentById.get(id);
          if (candidate?.kind === "activation" && candidate.createdAt >= failure.updatedAt) {
            activationIds.add(candidate.id);
          }
        };
        for (const relatedId of failure.relatedItemIds) {
          const related = componentById.get(relatedId);
          if (!related) continue;
          addLaterActivation(related.id);
          if (failure.kind === "request" && related.kind === "join") {
            related.relatedItemIds.forEach(addLaterActivation);
          }
          if (failure.kind === "run" && related.kind === "activation") {
            related.relatedItemIds
              .filter((id) => id !== failure.id)
              .forEach(addLaterActivation);
          }
        }
        const queue = [...activationIds];
        const visitedActivations = new Set<string>();
        while (queue.length) {
          const activationId = queue.shift()!;
          if (visitedActivations.has(activationId)) continue;
          visitedActivations.add(activationId);
          const activation = componentById.get(activationId);
          if (!activation) continue;
          for (const relatedId of activation.relatedItemIds) {
            const related = componentById.get(relatedId);
            if (
              related?.kind === "run"
              && related.id !== failure.id
              && related.state === "completed"
              && related.updatedAt >= failure.updatedAt
            ) return true;
            if (
              related?.kind === "activation"
              && related.createdAt >= failure.updatedAt
              && !visitedActivations.has(related.id)
            ) queue.push(related.id);
          }
        }
        return false;
      };
      const attentionItems = ordered
        .filter(needsAttention)
        .filter((item) => !completedRecoveryFor(item));
      const active = ordered.some((item) => activeStates.has(item.state));
      const pendingDecision = ordered.some((item) =>
        item.kind === "decision" && item.state === "pending");
      const state = pendingDecision || attentionItems.length > 0
        ? "attention"
        : active ? "active" : "finished";
      const counts = new Map<AgentWorkItemDto["kind"], number>();
      for (const item of ordered) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
      const providerBlockedActivations = ordered.filter((item) => item.kind === "activation" && item.providerRecovery);
      const blockedJoinIds = new Set(providerBlockedActivations.flatMap((activation) =>
        activation.relatedItemIds.filter((id) => componentById.get(id)?.kind === "join")));
      const joins = ordered.filter((item) => item.kind === "join" && blockedJoinIds.has(item.id));
      const joinMemberRequestIds = new Set(joins.flatMap((join) => join.joinMemberRequestIds ?? []));
      const joinRequests = ordered.filter((item) =>
        item.kind === "request" && joinMemberRequestIds.has(item.recordId));
      const completedRequests = joinRequests.filter((item) => item.state === "completed");
      const blockedRecovery = providerBlockedActivations[0]?.providerRecovery;
      const synthesisPending = Boolean(blockedRecovery && joins.length > 0 && completedRequests.length > 0);
      const countSummary = kindOrder.flatMap((kind) => {
        const count = counts.get(kind);
        return count
          ? [`${count} ${kind === "activation" ? "wake-up" : kind}${count === 1 ? "" : "s"}`]
          : [];
      }).join(" · ");
      const summary = blockedRecovery
        ? synthesisPending
          ? `${completedRequests.length} child result${completedRequests.length === 1 ? " is" : "s are"} ready. ${agentName(providerBlockedActivations[0]?.agentIds[0])} synthesis is pending because the provider is unavailable.`
          : `${agentName(providerBlockedActivations[0]?.agentIds[0])} is provider-blocked. The same wake-up remains eligible for retry.`
        : countSummary;
      traces.push({
        id: `trace:${headline.id}`,
        state,
        title: headline.title,
        summary,
        agentIds: [...new Set(ordered.flatMap((item) => item.agentIds))],
        itemIds: ordered.map((item) => item.id),
        ...(blockedRecovery ? { coordinationRecovery: {
          state: synthesisPending ? "synthesis_pending" as const : "provider_blocked" as const,
          classification: blockedRecovery.classification,
          retryEligible: blockedRecovery.retryEligible,
          nextRetryAt: blockedRecovery.nextRetryAt,
          activationIds: providerBlockedActivations.map((item) => item.recordId),
          requestIds: joinRequests.map((item) => item.recordId),
          joinIds: joins.map((item) => item.recordId),
          completedChildResults: completedRequests.length,
        } } : {}),
        createdAt: ordered[0]!.createdAt,
        updatedAt: ordered.reduce(
          (latest, item) => item.updatedAt > latest ? item.updatedAt : latest,
          ordered[0]!.updatedAt,
        ),
      });
    }
    const traceRank = { attention: 0, active: 1, finished: 2 } as const;
    traces.sort((left, right) =>
      traceRank[left.state] - traceRank[right.state]
      || right.updatedAt.localeCompare(left.updatedAt)
      || left.id.localeCompare(right.id));
    items.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    const itemBudget = input.limit ?? 300;
    const selectedTraces: typeof traces = [];
    const selectedItemIds = new Set<string>();
    const itemMatchesFocus = (item: AgentWorkItemDto): boolean => Boolean(
      input.focusId && (
        item.id === input.focusId
        || item.recordId === input.focusId
        || item.referenceIds.includes(input.focusId)
        || item.recordId === focusRecordId
        || Boolean(focusRecordId && item.referenceIds.includes(focusRecordId))
      ),
    );
    const focusedTrace = input.focusId
      ? traces.find((trace) => trace.itemIds.some((id) => {
        const item = byId.get(id);
        return item ? itemMatchesFocus(item) : false;
      }))
      : undefined;
    if (focusedTrace) {
      selectedTraces.push(focusedTrace);
      focusedTrace.itemIds.forEach((id) => selectedItemIds.add(id));
    }
    for (const trace of traces) {
      if (trace.id === focusedTrace?.id) continue;
      const additions = trace.itemIds.filter((id) => !selectedItemIds.has(id));
      if (
        selectedTraces.length > 0
        && selectedItemIds.size + additions.length > itemBudget
        && trace.state === "finished"
      ) continue;
      selectedTraces.push(trace);
      additions.forEach((id) => selectedItemIds.add(id));
    }
    selectedTraces.sort((left, right) =>
      traceRank[left.state] - traceRank[right.state]
      || right.updatedAt.localeCompare(left.updatedAt)
      || left.id.localeCompare(right.id));
    const selectedItems = items.filter((item) => selectedItemIds.has(item.id));
    const responseTruncated = selectedTraces.length < traces.length;
    const scopedAgent = input.includeChatChanges && input.agentId ? this.store.getAgent(input.agentId) : undefined;
    const chatId = input.includeChatChanges ? input.conversationId ?? scopedAgent?.conversationId : undefined;
    const chat = chatId ? this.store.getConversation(chatId) : undefined;
    const chatChanges = chat && chat.projectId === input.projectId
      && (!input.agentId || scopedAgent?.projectId === input.projectId && scopedAgent.conversationId === chat.id)
      ? this.workspace.listConversationChanges({ projectId: input.projectId, conversationId: chat.id, limit: Math.min(input.limit ?? 50, 100) }) : undefined;
    if (chatChanges) chatChanges.items = chatChanges.items.map(change => ({ ...change,
      ...(change.titleChange ? { titleChange: { ...change.titleChange,
        previousTitle: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(change.titleChange.previousTitle))), title: redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(change.titleChange.title))),
      } } : {}) }));
    return {
      projectId: input.projectId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      generatedAt: new Date().toISOString(),
      ...(projection.truncated || decisionsTruncated || responseTruncated
        ? { truncated: true }
        : {}),
      agents: projectAgents.map((agent) => ({ id: agent.id, title: agent.title })),
      ...(chatChanges ? { chatChanges } : {}),
      traces: selectedTraces,
      items: selectedItems,
    };
  }

  itemDetails(input: {
    projectId: string;
    conversationId?: string;
    kind: AgentWorkItemDto["kind"];
    recordId: string;
    /** Host-only: never enabled by an Agent inspector call. */
    includeMessageTrace?: true;
  }): AgentWorkItemDetailsDto | undefined {
    const focused = this.coordination.agentWorkItems({
      projectId: input.projectId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      focusId: `${input.kind}:${input.recordId}`,
      limit: 1,
    }).items.find((item) => item.kind === input.kind && item.recordId === input.recordId);
    if (focused?.agentIds.some((agentId) => this.store.agentCreationPending(agentId))) {
      return undefined;
    }
    let details: AgentWorkItemDetailsDto["details"] | undefined;
    let requestLifecycle: AgentWorkItemDetailsDto["requestLifecycle"];
    if (input.kind === "decision") {
      const decision = this.workspace.getDecision(input.recordId);
      if (
        !decision
        || decision.projectId !== input.projectId
        || this.store.agentCreationPending(decision.agentId)
        || (input.conversationId && decision.conversationId !== input.conversationId)
      ) return undefined;
      details = [
        { label: "Decision ID", value: decision.id },
        { label: "Run ID", value: decision.runId },
        { label: "Mode", value: decision.mode },
        { label: "Blocking", value: decision.blocking ? "yes" : "no" },
        ...(decision.context ? [{ label: "Context", value: decision.context }] : []),
        ...(decision.response
          ? [{ label: "Response", value: JSON.stringify(decision.response) }]
          : []),
      ];
    } else {
      details = this.coordination.agentWorkItemDetails({
        ...input,
        kind: input.kind as Exclude<AgentWorkItemDto["kind"], "decision">,
      });
      if (input.kind === "run" && details) details = [...details, ...(this.failureDetails(input.projectId, input.recordId) ?? [])];
      if (input.kind === "request") {
        const lifecycle = this.coordination.requestLifecycleDetails({
          projectId: input.projectId,
          ...(input.conversationId
            ? { conversationId: input.conversationId }
            : {}),
          recordId: input.recordId,
        });
        if (lifecycle) {
          const settingsHold=this.coordination.settingsTransitionRequestHold({projectId:input.projectId,requestId:input.recordId});
          requestLifecycle = {
            ...lifecycle,
            request: { ...lifecycle.request,
              ...(settingsHold ? {settingsTransitionHold:settingsHold.retryable &&
                (!lifecycle.request.requesterAgentId || this.store.getAgent(lifecycle.request.requesterAgentId)) &&
                this.store.getAgent(lifecycle.request.recipientAgentId)
                ? "retry_available" as const : "review_required" as const} : {}),
              retryAvailable: Boolean(
              ["blocked", "expired", "outcome_unknown", "failed", "recipient_unavailable"].includes(lifecycle.request.state)
              && !this.coordination.requestRetryStatus(input.recordId).successorRequestId
              && lifecycle.request.requesterAgentId
              && this.store.getAgent(lifecycle.request.requesterAgentId)
              && this.store.getAgent(lifecycle.request.recipientAgentId)
            ) },
            updates: lifecycle.updates.map((update) => ({
              ...update,
              ...(input.includeMessageTrace && lifecycle.request.requesterAgentId &&
                update.actorKind === "agent" && ["completed", "blocked", "failed"].includes(update.kind)
                ? requestSteeringEvidence(this.store.sqlite, input.projectId, input.recordId, update.id) : {}),
              artifacts: update.artifacts.map((artifact) => {
                const available = this.store.getProjectArtifact(
                  input.projectId,
                  artifact.id,
                );
                const operatorAuthorized = available
                  && this.store.operatorCanReadProjectArtifact(
                    input.projectId,
                    artifact.id,
                  );
                return operatorAuthorized
                  ? {
                      ...artifact,
                      ...(available.previewUrl
                        ? { previewUrl: available.previewUrl }
                        : {}),
                      ...(available.downloadUrl
                        ? { downloadUrl: available.downloadUrl }
                        : {}),
                    }
                  : artifact;
              }),
            })),
          };
        }
      }
    }
    return details
      ? {
        projectId: input.projectId,
        itemId: `${input.kind}:${input.recordId}`,
        recordId: input.recordId,
        details,
        ...(input.includeMessageTrace ? { messageTrace: this.messageTrace(input, input) } : {}),
        ...(requestLifecycle ? { requestLifecycle } : {}),
      }
      : undefined;
  }

  private messageTrace(input: {projectId: string; conversationId?: string}, item: Pick<AgentWorkItemDto, "kind" | "recordId">): AgentWorkItemDetailsDto["messageTrace"] {
    if (item.kind !== "activation" && item.kind !== "run") return;
    const scopeKey = input.conversationId ? `conversation:${input.conversationId}` : null;
    const visibleAgent = (id: string) => this.store.getAgent(id)?.projectId === input.projectId && !this.store.agentCreationPending(id);
    if (item.kind === "activation") {
      const target = this.store.sqlite.prepare("SELECT agent_id FROM agent_activations WHERE id = ? AND project_id = ? AND (? IS NULL OR scope_key = ?)")
        .get(item.recordId, input.projectId, scopeKey, scopeKey) as {agent_id: string} | undefined;
      if (!target || !visibleAgent(target.agent_id)) return;
    }
    // ponytail: one explicit Details read, at most 128 associations/publications;
    // larger histories remain canonical and need explicit paging, not eager Chat work.
    const limit = 128;
    const runRows = this.store.sqlite.prepare(`
      SELECT DISTINCT scheduler.id, scheduler.agent_id, scheduler.started_at, scheduler.created_at,
        scheduler.terminal_at, provider.execution_id
      FROM scheduler_runs scheduler
      LEFT JOIN provider_inputs provider ON provider.scheduler_run_id = scheduler.id
      WHERE scheduler.project_id = ? AND (? IS NULL OR scheduler.scope_key = ?) AND ${item.kind === "run"
        ? "(scheduler.id = ? OR provider.execution_id = ?)"
        : "EXISTS (SELECT 1 FROM scheduler_run_activations attached WHERE attached.run_id = scheduler.id AND attached.activation_id = ?)"}
      ORDER BY scheduler.created_at, scheduler.id LIMIT 129
    `).all(input.projectId, scopeKey, scopeKey, item.recordId, ...(item.kind === "run" ? [item.recordId] : [])) as Array<{
      id: string; agent_id: string; started_at: string | null; created_at: string; terminal_at: string | null; execution_id: string | null;
    }>;
    if (runRows.some(run => !visibleAgent(run.agent_id)) || item.kind === "run" && runRows.length === 0) return;
    const runIds = [...new Set(runRows.slice(0, limit).flatMap(run => [run.id, ...(run.execution_id ? [run.execution_id] : [])]))];
    const activationIds = new Set(item.kind === "activation" ? [item.recordId] : []);
    for (const run of runRows.slice(0, limit)) {
      const rows = this.store.sqlite.prepare("SELECT activation_id FROM scheduler_run_activations WHERE run_id = ? ORDER BY activation_id LIMIT 129").all(run.id) as Array<{activation_id: string}>;
      for (const row of rows) activationIds.add(row.activation_id);
    }
    const safe = (text: string) => redactKnownDiagnosticValues(redactProviderDiagnostic(redactKnownDiagnosticValues(text)));
    const excerpt = (text: string) => ({text: safe(text).slice(0, 4000), ...(safe(text).length > 4000 ? {textTruncated: true as const} : {})});
    const inputs: NonNullable<AgentWorkItemDetailsDto["messageTrace"]>["inputs"] = [];
    for (const activationId of [...activationIds].slice(0, limit)) {
      const fields = this.coordination.agentWorkItemDetails({...input, kind: "activation", recordId: activationId});
      if (fields?.find(field => field.label === "Kind")?.value !== "human_message") continue;
      let payload: unknown;
      try { payload = JSON.parse(fields.find(field => field.label === "Payload")?.value ?? "null"); } catch { continue; }
      const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
      const communication = object(object(payload)?.communication), sender = object(communication?.sender);
      if (!communication || !sender || typeof communication.eventId !== "string" || typeof communication.text !== "string") continue;
      const intake = this.store.sqlite.prepare(`SELECT activation.agent_id FROM runtime_communication_activation_intake intake
        JOIN agent_activations activation ON activation.id = intake.activation_id
        JOIN runtime_communications delivery ON delivery.id = intake.communication_id AND delivery.project_id = activation.project_id
        WHERE intake.activation_id = ? AND (delivery.id = ? OR json_extract(delivery.payload_json, '$.communication.eventId') = ?) AND activation.project_id = ?
          AND intake.agent_id = activation.agent_id`).get(activationId, communication.eventId, communication.eventId, input.projectId) as {agent_id: string} | undefined;
      if (!intake) continue;
      const senderLabel = sender.kind === "user" ? sender.userId === "local-operator" ? "You (local operator)" : "User"
        : sender.kind === "agent" ? "Agent" : sender.kind === "system" ? "Ponderosa (system)" : "Not recorded";
      inputs.push({activationId, communicationEventId: communication.eventId, sender: senderLabel,
        ...(typeof communication.createdAt === "string" && Number.isFinite(Date.parse(communication.createdAt)) ? {createdAt: communication.createdAt} : {}),
        recipient: safe(this.store.getAgent(intake.agent_id)?.title ?? "Deleted Agent"), ...excerpt(communication.text)});
    }
    const replies: NonNullable<AgentWorkItemDetailsDto["messageTrace"]>["replies"] = [];
    let truncated = runRows.length > limit || activationIds.size > limit;
    for (const run of runRows.slice(0, limit)) {
      const remaining = limit - replies.length;
      const rows = this.store.sqlite.prepare(`SELECT DISTINCT communication.id, communication.created_at,
        message.id AS message_id, message.text, json_extract(communication.sender_json, '$.executionId') AS run_id
        FROM runtime_communications communication JOIN messages message ON message.communication_event_id = communication.id
          AND message.agent_id = ? AND message.role = 'assistant'
        WHERE communication.project_id = ? AND communication.intent IN ('broadcast', 'user_dm')
          AND json_extract(communication.sender_json, '$.agentId') = ?
          AND json_extract(communication.sender_json, '$.executionId') IN (?, ?)
          AND communication.created_at >= ? AND communication.created_at <= ?
        ORDER BY communication.created_at, communication.id LIMIT ?
      `).all(run.agent_id, input.projectId, run.agent_id, run.execution_id, run.id, run.started_at ?? run.created_at,
        run.terminal_at ?? new Date().toISOString(), remaining + 1) as Array<{id: string; created_at: string; message_id: string; text: string; run_id: string}>;
      for (const row of rows.slice(0, remaining)) replies.push({communicationEventId: row.id, messageId: row.message_id,
        runId: row.run_id, sender: safe(this.store.getAgent(run.agent_id)?.title ?? "Deleted Agent"), createdAt: row.created_at, ...excerpt(row.text)});
      if (rows.length > remaining) truncated = true;
      if (replies.length === limit) { truncated = true; break; }
    }
    return {inputs, runIds, replies, ...(truncated ? {truncated: true} : {})};
  }
}

export function registerAgentWorkRoutes(
  app: FastifyInstance,
  context: {
    store: Pick<AgentStore, "getProject" | "getConversation" | "getAgent" | "agentCreationPending">;
    projection: AgentWorkProjection;
  },
): void {
  const { store, projection } = context;
  app.get<{
    Params: { id: string };
    Querystring: { conversationId?: string; agentId?: string; focusId?: string; limit?: string };
  }>("/api/projects/:id/agent-work", async (request, reply) => {
    const project = store.getProject(request.params.id);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (request.query.conversationId) {
      const conversation = store.getConversation(request.query.conversationId);
      if (!conversation || conversation.projectId !== project.id) {
        return reply.code(404).send({ error: "conversation not found in project" });
      }
    }
    if (request.query.agentId) {
      const agent = store.getAgent(request.query.agentId);
      if (!agent || agent.projectId !== project.id || store.agentCreationPending(agent.id)) {
        return reply.code(404).send({ error: "agent not found in project" });
      }
    }
    const parsedLimit = request.query.limit === undefined
      ? undefined
      : Number(request.query.limit);
    if (
      parsedLimit !== undefined
      && (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1_000)
    ) {
      return reply.code(400).send({ error: "limit must be an integer between 1 and 1000" });
    }
    const focusId = request.query.focusId?.trim();
    if (request.query.focusId !== undefined && (!focusId || focusId.length > 500)) {
      return reply.code(400).send({ error: "focusId must be between 1 and 500 characters" });
    }
    const result = projection.inspect({
      projectId: project.id,
      includeChatChanges: true,
      ...(request.query.conversationId
        ? { conversationId: request.query.conversationId }
        : {}),
      ...(request.query.agentId ? { agentId: request.query.agentId } : {}),
      ...(focusId ? { focusId } : {}),
      ...(parsedLimit ? { limit: parsedLimit } : {}),
    });
    return sendInspectorJson(reply, request.headers["accept-encoding"], result);
  });

  app.get<{
    Params: { id: string; kind: string; recordId: string };
    Querystring: { conversationId?: string };
  }>("/api/projects/:id/agent-work/items/:kind/:recordId", async (request, reply) => {
    const project = store.getProject(request.params.id);
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (request.query.conversationId) {
      const conversation = store.getConversation(request.query.conversationId);
      if (!conversation || conversation.projectId !== project.id) {
        return reply.code(404).send({ error: "conversation not found in project" });
      }
    }
    const kinds = new Set<AgentWorkItemDto["kind"]>([
      "request",
      "join",
      "activation",
      "run",
      "decision",
    ]);
    if (!kinds.has(request.params.kind as AgentWorkItemDto["kind"])) {
      return reply.code(400).send({ error: "invalid Agent work item kind" });
    }
    const result = projection.itemDetails({
      projectId: project.id,
      includeMessageTrace: true,
      ...(request.query.conversationId
        ? { conversationId: request.query.conversationId }
        : {}),
      kind: request.params.kind as AgentWorkItemDto["kind"],
      recordId: request.params.recordId,
    });
    if (!result) {
      return reply.code(404).send({ error: "Agent work item not found in scope" });
    }
    return sendInspectorJson(reply, request.headers["accept-encoding"], result);
  });
}
