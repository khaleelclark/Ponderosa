import { browserOwnerId, type BrowserOwner, type BrowserSessionDto } from "@ponderosa/core";
import type { StateAdmission } from "@ponderosa/agents";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeJsonAtomic } from "@ponderosa/native-host/fs";
import path from "node:path";
import { BrowserSessionError } from "./browser-security.js";

export interface RetainedBrowserScope {
  projectId: string;
  agentId: string;
  runId: string;
  conversationId?: string;
  owner?: BrowserOwner;
}
interface RetainedBrowserRecord extends RetainedBrowserScope {
  checkpointVersion: 2 | 3;
  id: string;
  profileId?: string;
  profileMode: BrowserSessionDto["profileMode"];
  launchGeneration?: string;
}
interface RetainedEntry {
  filename: string;
  body?: Buffer;
  record?: RetainedBrowserRecord;
  conflict?: boolean;
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function fingerprint(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

function readRegularFile(filename: string): Buffer {
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384) pending();
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function terminationPath(dataDir: string, id: string, generation: string): string {
  return path.join(dataDir, "retained-browser-terminations", `${id}-${generation}.json`);
}

/** Only the supervisor holding the exact native handles may prepare this witness. */
export function prepareBrowserTermination(
  dataDir: string, id: string, owner: BrowserOwner, profileId: string | undefined, generation: string,
): ((currentOwner: BrowserOwner) => boolean) | undefined {
  if (!uuid.test(id) || !uuid.test(generation)) return;
  const filename = `${id}.json`;
  const checkpoint = path.join(dataDir, "retained-browser-sessions", filename);
  let body: Buffer;
  try { body = readRegularFile(checkpoint); } catch { return; }
  const record = parseRecord(filename, body);
  if (!record || record.launchGeneration !== generation || record.profileId !== profileId ||
      browserOwnerId(record.owner!) !== browserOwnerId(owner)) return;
  return currentOwner => {
    if (browserOwnerId(currentOwner) !== browserOwnerId(owner)) return false;
    let current: Buffer;
    try { current = readRegularFile(checkpoint); } catch { return false; }
    if (!current.equals(body)) return false;
    const evidence = terminationPath(dataDir, id, generation);
    mkdirSync(path.dirname(evidence), { mode: 0o700, recursive: true });
    writeJsonAtomic(evidence, {
      version: 2, kind: "supervisor_contained_termination", id, generation,
      owner, projectId: record.projectId, agentId: record.agentId, runId: record.runId,
      conversationId: record.conversationId, profileId, checkpointSha256: fingerprint(body),
      observedAt: new Date().toISOString(),
    });
    // The witness directory itself may be new.
    syncDirectory(dataDir);
    return true;
  };
}

export type RetainedBrowserTarget = { projectId: string } | { conversationId: string } | { profileId: string };

function pending(): never {
  throw new BrowserSessionError("Retained browser custody or observed cleanup remains unresolved. Explicit reconciliation is required before removal.", 409, "browser_recovery_required");
}
function validScope(value: RetainedBrowserScope): boolean {
  if (!value || !value.owner || typeof value.projectId !== "string" || !value.projectId || typeof value.agentId !== "string" || !value.agentId || typeof value.runId !== "string" || !value.runId) return false;
  try { browserOwnerId(value.owner); } catch { return false; }
  return value.owner.kind === "chat"
    ? value.conversationId === value.owner.conversationId
    : value.conversationId === undefined;
}
function sameRetainedScope(left: RetainedBrowserScope, right: RetainedBrowserScope): boolean {
  return validScope(left) && validScope(right) && left.projectId === right.projectId &&
    left.agentId === right.agentId && left.runId === right.runId &&
    left.conversationId === right.conversationId && browserOwnerId(left.owner!) === browserOwnerId(right.owner!);
}
function parseRecord(filename: string, body: Buffer): RetainedBrowserRecord | undefined {
  try {
    const record = JSON.parse(body.toString("utf8")) as RetainedBrowserRecord;
    if (!/^[a-f0-9-]{36}\.json$/u.test(filename) || ![2, 3].includes(record.checkpointVersion) ||
        record.id !== filename.slice(0, -5) || !validScope(record) ||
        (record.checkpointVersion === 3 ? typeof record.launchGeneration !== "string" || !uuid.test(record.launchGeneration) : record.launchGeneration !== undefined) ||
        (record.profileMode !== "trusted" && record.profileMode !== "disposable") ||
        (record.profileMode === "trusted" ? !/^[a-f0-9-]{36}$/u.test(record.profileId ?? "") : record.profileId !== undefined)) return undefined;
    return record;
  } catch { return undefined; }
}
function applies(entry: RetainedEntry, target: RetainedBrowserTarget): boolean {
  const record = entry.record;
  // Unreadable/missing/incompatible custody cannot be assigned to an unrelated scope.
  if (!record || entry.conflict) return true;
  if ("profileId" in target) return record.profileId === target.profileId;
  return "projectId" in target ? record.projectId === target.projectId :
    record.owner?.kind === "chat" && record.owner.conversationId === target.conversationId;
}

/** One authority shared by the profile catalog and both session managers.
 * Missing files never settle observed broker IDs or previously seen metadata.
 * Only exact observed termination may retire a retained reference. */
export class BrowserRetainedInventory {
  private readonly directory: string;
  private readonly entries = new Map<string, RetainedEntry>();
  private readonly settled = new WeakSet<RetainedEntry>();
  constructor(private readonly dataDir: string, private readonly admission?: StateAdmission) { this.directory = path.join(dataDir, "retained-browser-sessions"); }

  recordBrokerClaim(ids: string[]): void {
    for (const id of ids) {
      if (!/^[a-f0-9-]{36}$/u.test(id)) pending();
      const filename = `${id}.json`;
      if (!this.entries.has(filename)) this.entries.set(filename, { filename });
    }
    this.refresh();
  }

  quarantine(id: string): void {
    const entry = this.entries.get(`${id}.json`);
    if (entry) entry.conflict = true;
  }

  private refresh(): void {
    let filenames: string[];
    try { filenames = readdirSync(this.directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      pending();
    }
    for (const filename of filenames) {
      // Interrupted atomic writes are evidence too; normal writes finish synchronously.
      let body: Buffer | undefined;
      try { body = readRegularFile(path.join(this.directory, filename)); } catch { /* retained unknown */ }
      const previous = this.entries.get(filename);
      if (previous?.body !== undefined && (!body || !body.equals(previous.body))) {
        previous.conflict = true;
        continue;
      }
      if (!previous || previous.body === undefined) this.entries.set(filename, {
        filename, body, record: body === undefined ? undefined : parseRecord(filename, body),
        conflict: previous?.conflict,
      });
    }
  }

  snapshot(target?: RetainedBrowserTarget): RetainedEntry[] {
    this.refresh();
    return [...this.entries.values()].filter(entry => !target || applies(entry, target));
  }

  /** A fresh supervisor cannot infer teardown from its empty registry. */
  reconcileTermination(dto: BrowserSessionDto): boolean {
    const entry = this.beginCleanup(dto);
    if (!entry?.record?.launchGeneration) return false;
    try {
      this.finishCleanup(entry, true);
      return true;
    } catch { return false; }
  }

  private matchingTermination(entry: RetainedEntry): boolean {
    const record = entry.record;
    if (!entry.body || !record?.launchGeneration) return false;
    try {
      const proof = JSON.parse(readRegularFile(terminationPath(this.dataDir, record.id, record.launchGeneration)).toString("utf8"));
      return proof.version === 2 && proof.kind === "supervisor_contained_termination" &&
        proof.id === record.id && proof.generation === record.launchGeneration &&
        sameRetainedScope(record, proof) && proof.profileId === record.profileId &&
        proof.checkpointSha256 === fingerprint(entry.body);
    } catch { return false; }
  }

  private requireExclusiveWriter(create = false): void {
    // Supported checkpoint mutations share the live native data-root lock.
    // The supervisor reads checkpoints and writes only the separate witness directory.
    if (!this.admission || this.admission.withDirectoryAuthority(authority => authority.rootPath) !== this.dataDir) pending();
    if (create && mkdirSync(this.directory, { recursive: true, mode: 0o700 })) syncDirectory(this.dataDir);
    const directory = lstatSync(this.directory);
    if (!directory.isDirectory() || (directory.mode & 0o022) !== 0) pending();
  }

  assertClear(target: RetainedBrowserTarget): void {
    if (this.snapshot(target).length) pending();
  }

  matches(entry: RetainedEntry, dto: BrowserSessionDto): boolean {
    const record = entry.record;
    return !entry.conflict && Boolean(record && record.id === dto.id &&
      sameRetainedScope(record, dto) && record.profileId === dto.profileId && record.profileMode === dto.profileMode);
  }

  beforeWrite(dto: BrowserSessionDto, cleanupSource?: RetainedBrowserScope): void {
    this.refresh();
    const entry = this.entries.get(`${dto.id}.json`);
    if (!entry) return;
    if (this.matches(entry, dto)) return;
    // Only the synchronous source-to-saved promotion may change checkpoint custody.
    if (!entry.conflict && entry.record && cleanupSource?.owner?.kind === "chat" && sameRetainedScope(entry.record, cleanupSource) &&
        dto.owner?.kind === "saved" && entry.record.profileId === dto.profileId && entry.record.profileMode === dto.profileMode) return;
    pending();
  }

  write(dto: BrowserSessionDto, text: string, cleanupSource?: RetainedBrowserScope): void {
    this.requireExclusiveWriter(true);
    this.beforeWrite(dto, cleanupSource);
    const filename = `${dto.id}.json`;
    const target = path.join(this.directory, filename);
    const body = Buffer.from(text);
    const fd = openSync(`${target}.next`, "wx", 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(`${target}.next`, target);
    syncDirectory(this.directory);
    this.entries.set(filename, { filename, body, record: parseRecord(filename, body) });
  }

  beginCleanup(dto: BrowserSessionDto): RetainedEntry | undefined {
    this.refresh();
    const entry = this.entries.get(`${dto.id}.json`);
    if (entry && !this.matches(entry, dto)) pending();
    return entry;
  }

  finishCleanup(entry: RetainedEntry | undefined, observedTermination: boolean): void {
    if (!entry || this.settled.has(entry)) return;
    if (!observedTermination || this.entries.get(entry.filename) !== entry || entry.conflict) pending();
    this.requireExclusiveWriter();
    if (!this.matchingTermination(entry)) pending();
    let body: Buffer;
    try { body = readRegularFile(path.join(this.directory, entry.filename)); } catch { pending(); }
    if (!entry.body || !body.equals(entry.body)) { entry.conflict = true; pending(); }
    rmSync(path.join(this.directory, entry.filename));
    syncDirectory(this.directory);
    this.entries.delete(entry.filename);
    this.settled.add(entry);
  }
}
