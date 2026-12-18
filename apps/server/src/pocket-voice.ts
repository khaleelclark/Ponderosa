import type { PocketVoiceStatus } from "@ponderosa/core";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export class PocketUnavailable extends Error {}
export class PocketBusy extends Error {}

const maxWaiting = 3;
const assetDirectory = () => process.env.PONDEROSA_POCKET_ASSETS ?? fileURLToPath(new URL("./pocket-assets", import.meta.url));
export function pocketAssetsAvailable(assets = assetDirectory()): boolean {
  return existsSync(join(assets, "model", "test_wavs", "bria.wav"));
}
export class PocketVoice {
  private child?: ChildProcess;
  private ready?: Promise<void>;
  private idle?: ReturnType<typeof setTimeout>;
  private waiting = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  private verified = false;
  private probe?: Promise<void>;
  private retryAt = 0;

  constructor(private readonly assets = assetDirectory()) {}

  get available(): boolean {
    return !this.closed && pocketAssetsAvailable(this.assets);
  }
  get status(): PocketVoiceStatus {
    if (!this.available) return { state: "unavailable", reason: "missing_assets" };
    if (this.verified) return { state: "ready" };
    if (Date.now() < this.retryAt) return { state: "unavailable", reason: "worker_failed" };
    void this.verify().catch(() => {});
    return { state: "checking" };
  }

  async verify(): Promise<void> {
    if (!this.available || Date.now() < this.retryAt) throw new PocketUnavailable();
    if (this.verified) return;
    this.probe ??= this.synthesize("Voice ready.", new AbortController().signal)
      .then(audio => {
        if (!audio.some(byte => byte !== 0)) throw new PocketUnavailable();
        this.verified = true;
      })
      .catch(error => {
        this.retryAt = Date.now() + 30_000;
        throw error;
      })
      .finally(() => { this.probe = undefined; });
    await this.probe;
  }

  private retire(child = this.child): void {
    if (!child || child !== this.child) return;
    // Keep the slot until the OS reports exit.
    child.kill();
  }
  private armIdle(): void {
    clearTimeout(this.idle);
    if (!this.waiting) {
      this.idle = setTimeout(() => this.retire(), 45_000);
      this.idle.unref();
    }
  }
  async warm(): Promise<void> {
    if (!this.available) throw new PocketUnavailable();
    if (!this.ready) {
      const child = fork(fileURLToPath(new URL("./pocket-worker.js", import.meta.url)), [this.assets], {
        execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      this.child = child;
      const reset = () => {
        if (this.child === child) { this.child = undefined; this.ready = undefined; }
      };
      child.once("exit", reset);
      child.once("error", () => { if (!child.pid) reset(); });
      this.ready = this.receive(child, undefined, 15_000).then(value => {
        if (value !== "ready") throw new PocketUnavailable();
      });
    }
    try { await this.ready; } finally { this.armIdle(); }
  }
  private receive(child: ChildProcess, text: string | undefined, ms: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const finish = (value?: unknown) => {
        clearTimeout(timer);
        child.off("message", receive);
        child.off("exit", failed);
        child.off("error", failed);
        signal?.removeEventListener("abort", aborted);
        if (value === undefined) reject(new PocketUnavailable());
        else resolve(value);
      };
      const receive = (value: unknown) => finish(value);
      const failed = () => finish();
      const aborted = () => { finish(); this.retire(child); };
      const timer = setTimeout(aborted, ms);
      child.once("message", receive);
      child.once("exit", failed);
      child.once("error", failed);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) { aborted(); return; }
      if (text !== undefined) child.send({ text }, error => { if (error) failed(); });
    });
  }
  synthesize(text: string, signal: AbortSignal): Promise<Buffer> {
    if (this.waiting >= maxWaiting) return Promise.reject(new PocketBusy());
    this.waiting++;
    clearTimeout(this.idle);
    const job = this.tail.then(async () => {
      signal.throwIfAborted();
      await this.warm();
      signal.throwIfAborted();
      if (!this.child || this.child.killed) throw new PocketUnavailable();
      const audio = await this.receive(this.child, text, 20_000, signal);
      if (!Buffer.isBuffer(audio) || audio.length > 1_440_000 || !audio.length || audio.length % 2)
        throw new PocketUnavailable();
      return audio;
    });
    this.tail = job.catch(() => {});
    return job.catch((error: unknown) => {
      if (!signal.aborted && error instanceof PocketUnavailable) {
        this.verified = false;
        this.retryAt = Date.now() + 30_000;
      }
      throw error;
    }).finally(() => { this.waiting--; this.armIdle(); });
  }
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idle);
    const child = this.child;
    if (!child?.pid) return;
    await new Promise<void>((resolve, reject) => {
      const settled = () => { clearTimeout(force); clearTimeout(deadline); resolve(); };
      const force = setTimeout(() => child.kill("SIGKILL"), 700);
      const deadline = setTimeout(() => {
        child.off("exit", settled);
        reject(new PocketUnavailable("Pocket worker exit could not be verified."));
      }, 3_000);
      child.once("exit", settled);
      this.retire(child);
    });
  }
}
