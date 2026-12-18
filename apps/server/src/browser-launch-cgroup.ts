import { spawn, execFile, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const shell = "/bin/sh";
// Move before exec, so even an immediately forked descendant inherits the cgroup.
const joinAndExec = 'printf "%s\\n" "$$" > "$1/cgroup.procs" || exit 125; shift; exec "$@"';

export class BrowserLaunchCgroup {
  private readonly directory: string;
  private sealed = false;

  constructor() {
    const group = process.platform === "linux" && /^0::(\/[^\n]+)$/mu.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    if (!group || path.normalize(group) !== group) throw new Error("An isolated delegated Linux cgroup is required for this browser supervisor.");
    this.directory = path.join("/sys/fs/cgroup", group, `browser-${randomUUID()}`);
    mkdirSync(this.directory);
    try {
      accessSync(path.join(this.directory, "cgroup.procs"), constants.W_OK);
      accessSync(path.join(this.directory, "cgroup.kill"), constants.W_OK);
    } catch (error) {
      rmdirSync(this.directory);
      throw error;
    }
  }

  private invocation(executable: string, args: string[]): string[] {
    return ["-c", joinAndExec, "browser-cgroup", this.directory, executable, ...args];
  }

  spawn(executable: string, args: string[], options: SpawnOptions) {
    return spawn(shell, this.invocation(executable, args), options);
  }

  execFile(executable: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) {
    return run(shell, this.invocation(executable, args), options);
  }

  async close(): Promise<void> {
    const deadline = Date.now() + 2_000;
    do {
      if (this.sealed) return;
      writeFileSync(path.join(this.directory, "cgroup.kill"), "1");
      const events = readFileSync(path.join(this.directory, "cgroup.events"), "utf8");
      if (/^populated 0$/mu.test(events)) {
        try {
          // Removal seals the launch against a racing bootstrap. A populated
          // group cannot be removed and this random path is never reused.
          rmdirSync(this.directory);
          this.sealed = true;
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
        }
      }
      await delay(25);
    } while (Date.now() < deadline);
    throw new Error("The browser launch cgroup could not be sealed empty.");
  }

  verifyContainedTermination(): boolean {
    return this.sealed;
  }
}
