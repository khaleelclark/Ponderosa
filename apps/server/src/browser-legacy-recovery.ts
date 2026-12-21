import { inspectCurrentState } from "@ponderosa/agents";
import { browserOwnerId, type BrowserOwner } from "@ponderosa/core";
import { physicalDirectoryIdentity } from "@ponderosa/native-host";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeJsonAtomic } from "@ponderosa/native-host/fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync as readHostFile } from "node:fs";
import path from "node:path";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const machineId = /^[a-f0-9]{32}$/u;
const writerUnits = ["ponderosa-dev.service", "ponderosa-browser-dev.service"];
const cleanId = /^[a-zA-Z0-9_:-]{1,160}$/u;

interface HostFence {
  machineId: string;
  bootId: string;
  volumeId: string;
  previousBootId?: string;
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
  qualificationFile: string;
  qualificationSha256: string;
}

type Phase =
  | { kind: "freeze"; receiptHashes: readonly string[]; historicalMachineId: string; historicalBootId: string }
  | { kind: "apply"; approvedPlanSha256: string; approvedPostbootId: string };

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

function observeFrozenHost(dataDir: string, verifyPreviousBoot: boolean): HostFence {
  const runtime = `/run/user/${process.getuid?.()}`;
  const properties = ["LoadState", "UnitFileState", "ActiveState", "SubState", "MainPID", "ControlPID", "NeedDaemonReload"];
  for (const unit of writerUnits) {
    const observed = execFileSync("/usr/bin/systemctl", ["--user", "show", ...properties.map(prop => `--property=${prop}`), unit], {
      encoding: "utf8", timeout: 3000, env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, LANG: "C" },
    });
    const values = new Set(observed.trim().split("\n"));
    if (!["LoadState=masked", "UnitFileState=masked", "ActiveState=inactive", "SubState=dead", "MainPID=0", "ControlPID=0", "NeedDaemonReload=no"].every(value => values.has(value))) {
      refuse("both Pine Dev writer units must be persistently masked and stopped");
    }
  }
  const mount = execFileSync("/usr/bin/findmnt", ["--noheadings", "--raw", "--output", "FSTYPE,UUID", "--target", dataDir], {
    encoding: "utf8", timeout: 3000,
  }).trim().split(/\s+/u);
  if (mount.length !== 2 || mount[0] !== "ext4") refuse("Pine recovery requires the reviewed local ext4 volume");
  const host: HostFence = {
    machineId: readHostFile("/etc/machine-id", "utf8").trim(),
    bootId: readHostFile("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    volumeId: mount[1]!,
  };
  if (verifyPreviousBoot) {
    const history = JSON.parse(execFileSync("/usr/bin/journalctl", ["--list-boots", "-n", "2", "-o", "json", "--no-pager"], {
      encoding: "utf8", timeout: 3000,
    })) as Array<{ index: number; boot_id: string }>;
    if (history.length !== 2 || history[1]?.index !== 0 || history[0]?.index !== -1 ||
        history[1].boot_id !== host.bootId.replaceAll("-", "") || !machineId.test(history[0].boot_id)) {
      refuse("the host journal does not corroborate adjacent kernel boots");
    }
    host.previousBootId = history[0].boot_id;
  }
  return host;
}

function verifyWriterHistory(plan: FrozenPlan, host: HostFence): void {
  if (!Number.isFinite(Date.parse(plan.frozenAt))) refuse("invalid writer freeze time");
  const units = writerUnits.map(unit => `--user-unit=${unit}`);
  for (const [bootId, timeFilter] of [
    [plan.host.bootId, [`--since=@${Math.floor(Date.parse(plan.frozenAt) / 1000)}`]],
    [host.bootId, []],
  ] as const) {
    const entries = execFileSync("/usr/bin/journalctl", [
      "--user", `--boot=${bootId.replaceAll("-", "")}`, ...timeFilter, ...units,
      "--quiet", "--no-pager", "--output=json", "--lines=1",
    ], { encoding: "utf8", timeout: 3000 });
    if (entries.trim()) refuse("a Pine Dev writer journal entry occurred during the maintenance hold");
  }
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
      (phase.kind === "apply" && (!sha256.test(phase.approvedPlanSha256) || !uuid.test(phase.approvedPostbootId)))) refuse("missing exact Linux maintenance identity");
  if (digest(readHostFile(new URL("../../../build-manifest.json", import.meta.url))) !== context.packageManifestSha256) {
    refuse("installed package manifest does not match the reviewed digest");
  }
  if (digest(readHostFile(context.qualificationFile)) !== context.qualificationSha256) {
    refuse("independent provenance qualification does not match the reviewed digest");
  }
  const state = inspectCurrentState(context.dataDir);
  try {
    const dataDir = realpathSync(state.dataDir);
    if (dataDir !== context.dataDir) refuse("data root is not its exact physical path");
    const rootIdentity = physicalDirectoryIdentity(dataDir);
    const host = observeFrozenHost(dataDir, phase.kind === "apply");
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
    // A device-mapper minor can change across boots. The ext4 UUID and inode bind the root across that change.
    if (plan.version !== 1 || plan.kind !== "pine_legacy_browser_custody" || plan.dataDir !== dataDir ||
        !/^\d+:\d+$/u.test(plan.rootIdentity) || plan.rootIdentity.split(":")[1] !== rootIdentity.split(":")[1] ||
        plan.stateGeneration !== state.generationId ||
        plan.packageManifestSha256 !== context.packageManifestSha256 || plan.qualificationSha256 !== context.qualificationSha256 ||
        plan.host?.machineId !== host.machineId || plan.host.volumeId !== host.volumeId ||
        !uuid.test(plan.host.bootId) || plan.host.bootId === host.bootId ||
        plan.host.bootId.replaceAll("-", "") !== host.previousBootId || host.bootId !== phase.approvedPostbootId) refuse("host, root, release, or boot transition does not match");
    verifyWriterHistory(plan, host);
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
    const recheckedHost = observeFrozenHost(dataDir, true);
    if (JSON.stringify(host) !== JSON.stringify(recheckedHost) || realpathSync(state.dataDir) !== dataDir ||
        physicalDirectoryIdentity(dataDir) !== rootIdentity) {
      refuse("writer freeze or host identity changed before disposition");
    }
    verifyWriterHistory(plan, recheckedHost);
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
