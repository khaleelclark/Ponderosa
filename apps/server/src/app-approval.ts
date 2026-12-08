import type { AgentStore, WorkspaceStore } from "@ponderosa/agents";
import type { AppApproval, AppApprovalRevision, DecisionDto } from "@ponderosa/core";
import { activeChatResourceOwner } from "./branch-resource-owner.js";

export const unavailableAppApproval = { app: "Job Radar", state: "unavailable" } as const;

export function isAppApproval(store: AgentStore, decision: DecisionDto): boolean {
  if (decision.appApproval) return true;
  if (decision.mode !== "approval" || !decision.blocking || decision.approvalScope || decision.runtimeAction) return false;
  const branchId = process.env.PONDEROSA_JOB_RADAR_BRANCH_ID;
  if (!branchId) return false;
  const chatId = decision.conversationId ?? store.getAgent(decision.agentId)?.conversationId;
  const chat = chatId && store.getConversation(chatId, { includeDeleting: true });
  return Boolean(chat && chat.branchId === branchId && !chat.executionId && chat.projectId === decision.projectId);
}

export function appApprovalOwner(store: AgentStore, decision: DecisionDto) {
  if (!isAppApproval(store, decision)) return;
  const agent = store.getAgent(decision.agentId);
  const chatId = decision.conversationId ?? agent?.conversationId;
  const owner = activeChatResourceOwner(store, "agent", decision.agentId);
  if (!agent || !chatId || agent.conversationId !== chatId || agent.projectId !== decision.projectId ||
      !owner?.branchId || owner.projectId !== decision.projectId || owner.executionId ||
      owner.branchId !== process.env.PONDEROSA_JOB_RADAR_BRANCH_ID) return;
  return { branchId: owner.branchId, projectId: owner.projectId, chatId, agentId: agent.id, decisionId: decision.id };
}

export function appApprovalOption(decision: DecisionDto): string | undefined {
  // Match Job Radar's existing native approval option contract.
  const options = decision.options.filter(option => option.label.trim().toLowerCase() === "approve");
  return options.length === 1 ? options[0]!.id : undefined;
}

export function visibleAppApproval(store: AgentStore, workspace: WorkspaceStore, decision: DecisionDto, approval: AppApproval): AppApproval {
  if (approval.state !== "superseded" || !approval.currentDecisionId) return approval;
  const { currentDecisionId, ...retained } = approval;
  const successor = workspace.getDecision(currentDecisionId);
  const owner = appApprovalOwner(store, decision);
  const next = successor && appApprovalOwner(store, successor);
  return owner && next && next.chatId === owner.chatId && next.agentId === owner.agentId ? approval : retained;
}

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identity = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,200}$/.test(value);

export function isAppApprovalRevision(value: unknown): value is AppApprovalRevision {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { revision, reviewHash } = value as Partial<AppApprovalRevision>;
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 && hash(reviewHash);
}

function service() {
  const origin = process.env.PONDEROSA_JOB_RADAR_APPROVAL_ORIGIN;
  const token = process.env.PONDEROSA_JOB_RADAR_APPROVAL_TOKEN;
  if (!origin || !token) return;
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) &&
        url.port && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash) {
      return { url: new URL("/internal/branches/approval", url), token };
    }
  } catch {
    return;
  }
}

type Owner = NonNullable<ReturnType<typeof appApprovalOwner>>;

async function requestApproval(owner: Owner, optionId: string, expected?: AppApprovalRevision): Promise<AppApproval> {
  const authority = service();
  if (!authority) return unavailableAppApproval;
  const { url, token } = authority;
  if (!expected) url.search = new URLSearchParams(owner).toString();
  try {
    const response = await fetch(url, {
      method: expected ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(expected ? { "content-type": "application/json" } : {}) },
      ...(expected ? { body: JSON.stringify({ ...owner, ...expected, optionId }) } : {}),
      signal: AbortSignal.timeout(4000),
      redirect: "error",
    });
    if (response.status !== 200 && response.status !== 409) {
      await response.body?.cancel();
      return unavailableAppApproval;
    }
    if (!response.body) return unavailableAppApproval;
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 64 * 1024) return unavailableAppApproval;
      chunks.push(Buffer.from(chunk));
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> | null;
    if (!value || Object.entries(owner).some(([key, id]) => value[key] !== id)) return unavailableAppApproval;
    const revision = { revision: value.revision, reviewHash: value.reviewHash };
    if (!isAppApprovalRevision(revision) || !Array.isArray(value.artifacts) ||
        !value.artifacts.length || value.artifacts.length > 30) return unavailableAppApproval;
    const artifacts: Array<{name:string;sha256:string}> = [];
    for (const artifact of value.artifacts as Array<{ name?: unknown; sha256?: unknown } | null>) {
      if (!artifact || typeof artifact.name !== "string" || !artifact.name.trim() || artifact.name.length > 255 ||
          !hash(artifact.sha256)) return unavailableAppApproval;
      artifacts.push({ name: artifact.name, sha256: artifact.sha256 });
    }
    const reviewed = { app: "Job Radar" as const, ...revision, optionId, artifacts };
    const suppliedReceipt = value.receipt as { id?: unknown; optionId?: unknown; approvedAt?: unknown } | undefined;
    const approvedAt = typeof suppliedReceipt?.approvedAt === "string" ? Date.parse(suppliedReceipt.approvedAt) : NaN;
    const receipt = identity(suppliedReceipt?.id) && suppliedReceipt.optionId === optionId && Number.isFinite(approvedAt)
      ? { id: suppliedReceipt.id, approvedAt: new Date(approvedAt).toISOString() } : undefined;
    if (value.state === "superseded") return { ...reviewed, state: "superseded",
      ...(identity(value.currentDecisionId) && value.currentDecisionId !== owner.decisionId
        ? { currentDecisionId: value.currentDecisionId } : {}),
      ...(receipt ? { receipt } : {}) };
    if (value.state === "current" && response.status === (expected ? 409 : 200)) return { ...reviewed, state: "current" };
    if (response.status === 200 && value.state === "resolved" && receipt &&
        (!expected || (reviewed.revision === expected.revision && reviewed.reviewHash === expected.reviewHash))) {
      return { ...reviewed, state: "resolved", receipt };
    }
    return unavailableAppApproval;
  } catch {
    return unavailableAppApproval;
  }
}

type Context = {
  store: AgentStore;
  workspace: WorkspaceStore;
  ownerDeleting(decision: DecisionDto): boolean;
  publishWorkspaceSince(cursor: number): void;
  wake(decision: DecisionDto): void;
};

export function readAppApproval(context: Context, decision: DecisionDto, expected?: AppApprovalRevision): Promise<DecisionDto> {
  if (decision.appApproval?.state === "superseded") return Promise.resolve(decision);
  const owner = appApprovalOwner(context.store, decision);
  if (!owner) return Promise.resolve(decision);
  return reconcile(context, decision, owner, expected);
}

async function reconcile(context: Context, decision: DecisionDto, owner: Owner, expected?: AppApprovalRevision): Promise<DecisionDto> {
  const optionId = appApprovalOption(decision);
  if (!optionId || context.ownerDeleting(decision)) return { ...decision, appApproval: unavailableAppApproval };
  const observed = await requestApproval(owner, optionId, expected);
  const current = context.workspace.getDecision(decision.id);
  const latestOwner = current && appApprovalOwner(context.store, current);
  if (!current || !latestOwner || appApprovalOption(current) !== optionId || context.ownerDeleting(current) ||
      Object.entries(owner).some(([key, value]) => latestOwner[key as keyof Owner] !== value)) {
    return { ...decision, appApproval: unavailableAppApproval };
  }
  // Never let late readbacks replace terminal evidence. A newer revision can supersede an approved one.
  if (current.appApproval?.state === "superseded") return current;
  if (observed.state === "unavailable") return expected ? { ...current, appApproval: observed } :
    { ...current, appApproval: current.appApproval ?? observed };
  if (observed.state === "current") return { ...current, appApproval: current.appApproval ??
    (current.status === "pending" ? observed : unavailableAppApproval) };
  if (current.appApproval?.state === "resolved" &&
      (current.appApproval.optionId !== observed.optionId || current.appApproval.revision !== observed.revision || current.appApproval.reviewHash !== observed.reviewHash ||
        (observed.receipt && current.appApproval.receipt.id !== observed.receipt.id))) {
    return { ...current, appApproval: unavailableAppApproval };
  }
  if (observed.state === "superseded" && current.appApproval?.state === "resolved") {
    observed.receipt = current.appApproval.receipt;
  }
  const cursor = context.workspace.cursor();
  const saved = context.workspace.reconcileAppApproval(current.id, observed, new Date().toISOString()) ?? current;
  if (saved !== current) context.publishWorkspaceSince(cursor);
  if (observed.state === "resolved" && saved.appApproval?.state === "resolved") context.wake(saved);
  return saved.appApproval ? saved : { ...saved, appApproval: unavailableAppApproval };
}
