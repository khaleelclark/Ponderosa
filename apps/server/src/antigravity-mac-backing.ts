import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** Backing inventory observed on the installed Aqua 1.6.1 exact-ID path.
 * Call only against a caller-owned, quiescent profile. This resolves paths
 * and confers no custody over the profile once the provider opens them. */
export async function resolveAntigravityMacBacking(root: string, sessionId: string) {
  if (!isAbsolute(root) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(sessionId)) {
    throw new Error("Antigravity native backing requires an exact profile and conversation ID");
  }
  for (const path of [root, join(root, "conversations"), join(root, "presence")]) {
    const directory = await lstat(path);
    if (await realpath(path) !== path || !directory.isDirectory() ||
        directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0) {
      throw new Error("Antigravity native backing directory changed");
    }
  }
  const databases = [join(root, "conversations", sessionId + ".db"), join(root, "conversation_summaries.db")];
  return {
    // The provider opened the lock and its metadata stayed stable across the
    // observed resume. Include its bytes until its role is independently known.
    files: [...databases, join(root, "presence", sessionId + ".lock")],
    absent: databases.flatMap(path => ["-wal", "-shm", "-journal"].map(suffix => path + suffix)),
  };
}
