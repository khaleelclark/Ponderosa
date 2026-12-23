import type Database from "better-sqlite3";
import {randomUUID} from 'node:crypto';

/** Optimistic source cut. Retain bytes first, validate synchronously, then publish.
 * This is not a provider checkpoint or a lock on user working folders. */
export interface SourceCaptureToken { readonly kind: "source_capture";readonly boundaryId:string }
type Stamp = { changes: bigint; data: bigint; schema: bigint };
type Cut = { epoch: bigint; projectId?: string; databases: Array<{ db: Database.Database; stamp: Stamp }> };
const cuts = new WeakMap<SourceCaptureToken, Cut>();
const activeCaptures=new Set<SourceCaptureToken>();
let epoch = 0n;
let asyncEpoch = 0n;
const writers = new Set<object>();
const uncertain = new Set<string>();

export class SourceCaptureChangedError extends Error {
  constructor() { super("Checkpoint source changed or has an unsettled writer; discard staged capture and retry"); this.name = "SourceCaptureChangedError"; }
}

function stamp(db: Database.Database, allowTransaction = false): Stamp {
  if (!db.open || db.inTransaction && !allowTransaction) throw new SourceCaptureChangedError();
  const changes = db.prepare("SELECT total_changes() AS n").safeIntegers().get() as { n: bigint };
  const data = db.prepare("PRAGMA data_version").safeIntegers().get() as { data_version: bigint };
  const schema = db.prepare("PRAGMA schema_version").safeIntegers().get() as { schema_version: bigint };
  return { changes: changes.n, data: data.data_version, schema: schema.schema_version };
}

/** Start BEFORE the first asynchronous external effect; finish only after it settles.
 * Unknown remote outcomes remain fenced for this process lifetime. */
export function beginSourceMutation(): (unknownOutcome?: string) => void {
  const writer = {};
  writers.add(writer);
  asyncEpoch++;
  epoch++;
  let finished = false;
  return (unknownOutcome?: string) => {
    if (finished) return;
    finished = true;
    if (unknownOutcome) uncertain.add(unknownOutcome);
    writers.delete(writer);
    epoch++;
  };
}

export async function withSourceMutation<T>(work: () => Promise<T>): Promise<T> {
  const finish = beginSourceMutation();
  try { return await work(); } finally { finish(); }
}

/** Synchronous writers cannot interleave with capture reads in this isolate.
 * Invalidate even if a subsequent disk/SQL operation fails or rolls back. */
export function touchSourceMutation(): void { epoch++; }

export function beginSourceCapture(...databases: Database.Database[]): SourceCaptureToken {
  return beginCapture(databases);
}

export function beginProjectSourceCapture(projectId: string, ...databases: Database.Database[]): SourceCaptureToken {
  if (!projectId) throw new SourceCaptureChangedError();
  return beginCapture(databases, projectId);
}

function beginCapture(databases: Database.Database[], projectId?: string): SourceCaptureToken {
  if (!databases.length || writers.size || uncertain.size) throw new SourceCaptureChangedError();
  const token: SourceCaptureToken = Object.freeze({ kind: "source_capture",boundaryId:randomUUID() });
  cuts.set(token, { epoch, projectId, databases: [...new Set(databases)].map(db => ({ db, stamp: stamp(db) })) });
  activeCaptures.add(token);
  return token;
}

/**
 * Credit an audited synchronous effect on one exact connection. Calling this
 * requires proof that all canonical and derived effects belong to projectId,
 * or are transient bookkeeping with no capture inputs when projectId is null.
 * Only continuously valid cuts are advanced. A rollback, async writer, foreign
 * connection commit, or unclassified gap cannot be credited by a later write.
 */
export function observeIndependentSourceWrite<T>(db: Database.Database, projectId: string | null, write: () => T): T {
  if (!activeCaptures.size || writers.size || uncertain.size || db.inTransaction) return write();
  const witnessed = [...activeCaptures].flatMap(token => {
    const cut = cuts.get(token);
    if (!cut?.projectId || cut.projectId === projectId || !cut.databases.some(entry => entry.db === db)) return [];
    try { validate(token); } catch { return []; }
    return [cut];
  });
  const beforeAsync = asyncEpoch;
  const result = write();
  if (beforeAsync !== asyncEpoch || writers.size || uncertain.size ||
      result && typeof (result as {then?: unknown}).then === 'function') return result;
  for (const cut of witnessed) {
    try {
      const observed = cut.databases.map(entry => {
        const after = stamp(entry.db);
        if (after.data !== entry.stamp.data || after.schema !== entry.stamp.schema ||
            entry.db !== db && after.changes !== entry.stamp.changes) throw new SourceCaptureChangedError();
        return { db: entry.db, stamp: after };
      });
      cut.databases = observed;
      cut.epoch = epoch;
    } catch { /* Preserve the original stamps so publication fails closed. */ }
  }
  return result;
}

/** Call after fsync of every independently retained byte, without an await
 * between this assertion and the synchronous publication of the captured cut.
 * Reads must use these exact connections, outside any long-lived SQL snapshot. */
export function assertSourceCapture(token: SourceCaptureToken): void {
  validate(token);
}

function validate(token: SourceCaptureToken, locked:ReadonlySet<Database.Database>=new Set()): void {
  const cut = cuts.get(token);
  if (!cut || writers.size || uncertain.size || cut.epoch !== epoch) throw new SourceCaptureChangedError();
  for (const { db, stamp: before } of cut.databases) {
    const after = stamp(db, locked.has(db));
    if (before.changes !== after.changes || before.data !== after.data || before.schema !== after.schema) throw new SourceCaptureChangedError();
  }
}

/** Lock every source database through synchronous final validation/publication. */
export function commitSourceCapture<T>(token: SourceCaptureToken, publish: () => T): T {
  const databases=cuts.get(token)?.databases.map(entry=>entry.db);
  if (!databases?.length || databases.some(db=>db.inTransaction)) throw new SourceCaptureChangedError();
  try {
    const locked=new Set<Database.Database>();
    const commit=(index:number):T=>{
      const db=databases[index];
      if(db)return db.transaction(()=>{locked.add(db);try{return commit(index+1);}finally{locked.delete(db);}}).immediate();
      validate(token,locked);
      const result = publish();
      if (result && (typeof result === "object" || typeof result === "function") && "then" in result) {
        throw new Error("Source capture receipt publication must be synchronous");
      }
      return result;
    };
    return commit(0);
  } finally { releaseSourceCapture(token); }
}

export function releaseSourceCapture(token: SourceCaptureToken): void { cuts.delete(token);activeCaptures.delete(token); }

/** Operator reconciliation must retain backend/effect evidence before removing one exact hold. */
export function sourceMutationState(){return {epoch:epoch.toString(),activeWriters:writers.size,activeCaptures:activeCaptures.size,uncertainWriters:uncertain.size};}
export function reconcileSourceMutation(reason:string,expectedEpoch:string,publish:()=>void):void {
  if(writers.size||activeCaptures.size||epoch.toString()!==expectedEpoch)throw new SourceCaptureChangedError();
  const result:unknown=publish();if(result&&typeof result==='object'&&'then'in result)throw Error('Source reconciliation publication must be synchronous');
  uncertain.delete(reason);epoch++;
}
