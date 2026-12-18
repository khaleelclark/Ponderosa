import type Database from "better-sqlite3";

const BATCH_SIZE = 128;

/** The cursor and its projected rows commit together. Writers maintain all
 * packets touched after migration, including rows behind the cursor. */
export function backfillPromptInjectionMembership(db: Database.Database): number {
  const readProgress = db.prepare("SELECT after_rowid,complete FROM prompt_injection_backfill WHERE singleton=1").safeIntegers();
  type Progress = { after_rowid: bigint | null; complete: bigint };
  if ((readProgress.get() as Progress).complete) return 0;
  return db.transaction(() => {
    const progress = readProgress.get() as Progress;
    if (progress.complete) return 0;
    const rows = (progress.after_rowid === null
      ? db.prepare("SELECT rowid FROM scheduler_prompt_injections ORDER BY rowid LIMIT ?").safeIntegers().all(BATCH_SIZE)
      : db.prepare("SELECT rowid FROM scheduler_prompt_injections WHERE rowid>? ORDER BY rowid LIMIT ?")
        .safeIntegers().all(progress.after_rowid, BATCH_SIZE)) as { rowid: bigint }[];
    const project = db.prepare(`INSERT OR IGNORE INTO prompt_injection_members
      SELECT member.value,injection.id FROM scheduler_prompt_injections injection,
        json_each(injection.activation_ids_json) member WHERE injection.rowid=? AND member.type='text'`);
    for (const { rowid } of rows) project.run(rowid);
    db.prepare("UPDATE prompt_injection_backfill SET after_rowid=?,complete=? WHERE singleton=1")
      .run(rows.at(-1)?.rowid ?? progress.after_rowid, Number(rows.length < BATCH_SIZE));
    return rows.length;
  }).immediate();
}

