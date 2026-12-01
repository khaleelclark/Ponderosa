import { inspectCurrentState } from "@ponderosa/agents";
import { browserOwnerId, type BrowserOwner } from "@ponderosa/core";
import { physicalDirectoryIdentity } from "@ponderosa/native-host";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeJsonAtomic } from "@ponderosa/native-host/fs";
import { createHash } from "node:crypto";
import path from "node:path";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const machineId = /^[a-f0-9]{32}$/u;
const cleanId = /^[a-zA-Z0-9_:-]{1,160}$/u;

interface HostFence {
  machineId: string;
  bootId: string;
  volumeId: string;
}

interface ReceiptScope {
  id: string;
  sha256: string;
  projectId: string;
  agentId: string;
  runId: string;
  conversationId: string;
  ownerId: string;
  openedAt: string;
  controlEpoch: number;
}

interface RecoveryContext {
  dataDir: string;
  packageManifestSha256: string;
  qualificationSha256: string;
  observeFrozenHost(dataDir: string): HostFence;
}

type Phase =
  | { kind: "freeze"; receiptHashes: readonly string[]; historicalMachineId: string; historicalBootId: string }
  | { kind: "apply"; approvedPlanSha256: string };

interface FrozenPlan {
  version: 1;
  kind: "pine_legacy_browser_custody";
  dataDir: string;
  rootIdentity: string;
  stateGeneration: string;
  packageManifestSha256: string;
  qualificationSha256: string;
  host: HostFence;
  receipts: ReceiptScope[];
  frozenAt: string;
}

function refuse(reason: string): never {
  throw new Error(`Legacy browser custody remains held: ${reason}`);
}

function digest(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function exists(filename: string): boolean {
  return lstatSync(filename, { throwIfNoEntry: false }) !== undefined;
}

function privateDirectory(filename: string): void {
  const stat = lstatSync(filename);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) refuse("unsafe custody directory");
}

function privateFile(filename: string): Buffer {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1 || stat.size > 16_384) {
      refuse("unsafe custody file");
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function syncDirectory(filename: string): void {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function parseCustodyJson(body: Buffer) {
  try { return JSON.parse(body.toString("utf8")); }
  catch { refuse("malformed custody evidence"); }
}

function readReceipts(directory: string): ReceiptScope[] {
  privateDirectory(directory);
  const filenames = readdirSync(directory).sort();
  if (filenames.length !== 3) refuse("custody set is not exactly three checkpoints");
  const receipts = filenames.map(filename => {
    const id = filename.slice(0, -5);
    if (!uuid.test(id) || filename !== `${id}.json`) refuse("unexpected checkpoint name");
    const bytes = privateFile(path.join(directory, filename));
    const record = parseCustodyJson(bytes);
    const owner = record?.owner as BrowserOwner | undefined;
    if (record?.checkpointVersion !== 2 || record.id !== id || record.launchGeneration !== undefined ||
        record.profileMode !== "disposable" || record.profileId !== undefined ||
        owner?.kind !== "chat" || owner.conversationId !== record.conversationId ||
        ![record.projectId, record.agentId, record.runId].every(value => typeof value === "string" && cleanId.test(value)) ||
        typeof record.openedAt !== "string" || !Number.isFinite(Date.parse(record.openedAt)) ||
        !Number.isSafeInteger(record.controlEpoch) || record.controlEpoch < 1) {
      refuse("checkpoint is not disposable version-2 custody for its exact Chat owner");
    }
    return {
      id, sha256: digest(bytes), projectId: record.projectId, agentId: record.agentId, runId: record.runId,
      conversationId: owner.conversationId, ownerId: browserOwnerId(owner),
      openedAt: record.openedAt, controlEpoch: record.controlEpoch,
    };
  });
  if (new Set(receipts.map(receipt => receipt.ownerId)).size !== 3) refuse("custody owners are not distinct");
  return receipts;
}

/** A one-time offline disposition. Runtime inventory never consumes these audit records as witnesses. */
export function recoverFrozenLegacyBrowserCustody(context: RecoveryContext, phase: Phase): {
  status: "frozen" | "retired" | "already-retired";
  planSha256: string;
} {
  if (process.platform !== "linux" || !path.isAbsolute(context.dataDir) || !sha256.test(context.packageManifestSha256) ||
      !sha256.test(context.qualificationSha256) ||
      (phase.kind === "apply" && !sha256.test(phase.approvedPlanSha256))) refuse("missing exact Linux maintenance identity");
  const state = inspectCurrentState(context.dataDir);
  try {
    const dataDir = realpathSync(state.dataDir);
    if (dataDir !== context.dataDir) refuse("data root is not its exact physical path");
    const rootIdentity = physicalDirectoryIdentity(dataDir);
    const host = context.observeFrozenHost(dataDir);
    if (!machineId.test(host.machineId) || !uuid.test(host.bootId) || !uuid.test(host.volumeId)) refuse("invalid kernel or host identity");
    const source = path.join(state.dataDir, "retained-browser-sessions");
    const audit = path.join(state.dataDir, "retained-browser-legacy-cutover");
    const planFile = path.join(audit, "plan.json");
    const transitionFile = path.join(audit, "transition.json");
    const originals = path.join(audit, "originals");
    if (phase.kind === "freeze") {
      if (phase.historicalMachineId !== host.machineId || phase.historicalBootId !== host.bootId) {
        refuse("current kernel is not the independently reviewed historical Pine boot");
      }
      const receipts = readReceipts(source);
      const requested = [...phase.receiptHashes].sort();
      if (requested.length !== 3 || !requested.every(hash => sha256.test(hash)) ||
          JSON.stringify(receipts.map(receipt => receipt.sha256).sort()) !== JSON.stringify(requested)) refuse("approved checkpoint hashes differ");
      if (exists(audit)) privateDirectory(audit);
      else { mkdirSync(audit, { mode: 0o700 }); syncDirectory(`${state.dataDir}/.`); }
      if (exists(transitionFile) || exists(originals)) refuse("a transition already exists");
      const plan: FrozenPlan = {
        version: 1, kind: "pine_legacy_browser_custody", dataDir, rootIdentity, stateGeneration: state.generationId,
        packageManifestSha256: context.packageManifestSha256, qualificationSha256: context.qualificationSha256,
        host, receipts, frozenAt: new Date().toISOString(),
      };
      if (exists(planFile)) {
        const prior = parseCustodyJson(privateFile(planFile)) as FrozenPlan;
        if (JSON.stringify(prior) !== JSON.stringify({ ...plan, frozenAt: prior.frozenAt })) refuse("existing freeze differs");
      } else {
        writeJsonAtomic(planFile, plan);
      }
      return { status: "frozen", planSha256: digest(privateFile(planFile)) };
    }

    privateDirectory(audit);
    const rawPlan = privateFile(planFile);
    if (digest(rawPlan) !== phase.approvedPlanSha256) refuse("freeze plan lacks exact approval");
    const plan = parseCustodyJson(rawPlan) as FrozenPlan;
    if (plan.version !== 1 || plan.kind !== "pine_legacy_browser_custody" || plan.dataDir !== dataDir ||
        plan.rootIdentity !== rootIdentity || plan.stateGeneration !== state.generationId ||
        plan.packageManifestSha256 !== context.packageManifestSha256 || plan.qualificationSha256 !== context.qualificationSha256 ||
        plan.host?.machineId !== host.machineId || plan.host.volumeId !== host.volumeId ||
        !uuid.test(plan.host.bootId) || plan.host.bootId === host.bootId) refuse("host, root, release, or boot transition does not match");
    const alreadyRetired = exists(originals);
    if (alreadyRetired === exists(source)) refuse("ambiguous checkpoint and archive locations");
    const receipts = readReceipts(alreadyRetired ? originals : source);
    if (JSON.stringify(plan.receipts) !== JSON.stringify(receipts)) refuse("checkpoint bytes or owner scope changed");
    const transition = {
      version: 1, kind: "old_kernel_fenced", planSha256: phase.approvedPlanSha256,
      machineId: host.machineId, oldBootId: plan.host.bootId, newBootId: host.bootId,
    };
    if (exists(transitionFile)) {
      if (JSON.stringify(parseCustodyJson(privateFile(transitionFile))) !== JSON.stringify(transition)) refuse("the observed postboot transition changed");
    } else {
      if (alreadyRetired) refuse("archive lacks its prior transition");
      writeJsonAtomic(transitionFile, transition);
    }
    const recheckedHost = context.observeFrozenHost(dataDir);
    if (JSON.stringify(host) !== JSON.stringify(recheckedHost) || realpathSync(state.dataDir) !== dataDir ||
        physicalDirectoryIdentity(dataDir) !== rootIdentity) {
      refuse("writer freeze or host identity changed before disposition");
    }
    if (!alreadyRetired) {
      if (JSON.stringify(receipts) !== JSON.stringify(readReceipts(source))) refuse("checkpoint bytes changed before disposition");
      renameSync(source, originals);
    }
    syncDirectory(audit);
    syncDirectory(`${state.dataDir}/.`);
    return { status: alreadyRetired ? "already-retired" : "retired", planSha256: phase.approvedPlanSha256 };
  } finally {
    state.close();
  }
}
