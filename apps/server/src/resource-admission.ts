import { open } from "@ponderosa/native-host/fs/promises";
import path from "node:path";
import type { ResourceAdmissionDto } from "@ponderosa/core";

const MiB = 1024 * 1024;
export const RESOURCE_ADMISSION_DEFAULTS = { enabled: true, strictDiskPressure: false, reserveBytes: 2048 * MiB, startupBytes: 256 * MiB,
  sampleMs: 2000, maxAgeMs: 10_000, deadlineMs: 500, recoverySamples: 2 } as const;
type Headroom = NonNullable<ResourceAdmissionDto["headroom"]>;
export interface ResourceSample { headroom?: Headroom; availableBytes: number; memoryFullPercent: number; ioFullPercent: number; source: "linux_host_and_cgroup" | "linux_host" }
export type ResourceAdmissionOptions = Partial<{ enabled: boolean; strictDiskPressure: boolean; reserveBytes: number; startupBytes: number }>;

/** Read small kernel counters only, never start a diagnostic process. */
async function boundedRead(filename: string): Promise<string> {
  const file = await open(filename, "r");
  try { const buffer = Buffer.alloc(16 * 1024); const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead === buffer.length) throw Error("resource counter exceeded its bound");
    return buffer.toString("utf8", 0, bytesRead);
  } finally { await file.close(); }
}
function pressure(text: string): number {
  const match = text.match(/^full avg10=([\d.]+) /mu);
  if (!match || !Number.isFinite(Number(match[1])) || Number(match[1]) > 100) throw Error("invalid pressure counter");
  return Number(match[1]);
}
const cacheCounters = ["inactive_file", "file_mapped", "file_dirty", "file_writeback", "shmem"];
const limitEvents = ["high", "max", "oom", "oom_kill"];

function counters(text: string, keys: string[]): number[] {
  return keys.map(key => {
    const lines = text.split("\n").filter(line => line.startsWith(key + " "));
    const raw = lines.length === 1 ? lines[0]!.slice(key.length + 1) : "";
    return /^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : NaN;
  });
}

export async function sampleLinuxResources(
  creditLimit = RESOURCE_ADMISSION_DEFAULTS.reserveBytes + RESOURCE_ADMISSION_DEFAULTS.startupBytes,
  previousEvents = new Map<string, number[]>(),
  read = boundedRead,
): Promise<ResourceSample> {
  const observedEvents = new Map<string, number[]>();
  const [memory, memoryPressure, ioPressure, group] = await Promise.all([
    read("/proc/meminfo"), read("/proc/pressure/memory"), read("/proc/pressure/io"), read("/proc/self/cgroup")]);
  const available = memory.match(/^MemAvailable:\s+(\d+) kB$/mu);
  if (!available) throw Error("memory availability counter missing");
  const hostAvailable = Number(available[1]) * 1024;
  if (!Number.isSafeInteger(hostAvailable)) throw Error("invalid memory measurement");
  let headroom: Headroom = { limit: "host_available", rawBytes: hostAvailable, cacheCreditBytes: 0, effectiveBytes: hostAvailable };
  const bound = (limit: Headroom["limit"], raw: number, credit = 0, cgroup?: string, localLimitEvents?: boolean) => {
    const effectiveBytes = Math.max(0, raw + credit);
    if (effectiveBytes < headroom.effectiveBytes) {
      headroom = { limit, rawBytes: raw, cacheCreditBytes: credit, effectiveBytes,
        ...(cgroup ? { cgroup } : {}), ...(localLimitEvents ? { localLimitEvents } : {}) };
    }
  };
  let memoryFullPercent = pressure(memoryPressure), ioFullPercent = pressure(ioPressure);
  const relative = group.match(/^0::(\/[^\n]*)$/mu)?.[1];
  if (relative?.split("/").includes("..")) throw Error("unsupported cgroup namespace path");
  let hasCgroup = false;
  const slice = process.env.PONDEROSA_AGENT_WORKLOAD_SLICE ?? "ponderosa-agent-workloads.slice";
  if (slice.length > 255 || !/^[a-zA-Z0-9_.-]+\.slice$/u.test(slice)) throw Error("invalid workload slice");
  const names = slice.slice(0, -6).split("-");
  const slicePath = names.map((_, index) => `${names.slice(0, index + 1).join("-")}.slice`).join("/");
  const roots = relative ? [path.resolve("/sys/fs/cgroup", `.${relative}`), `/sys/fs/cgroup/user.slice/user-${process.getuid!()}.slice/user@${process.getuid!()}.service/${slicePath}`] : [];
  const seen = new Set<string>();
  for (const root of roots) {
    let current = root;
    for (let depth = 0; depth < 16 && (current === "/sys/fs/cgroup" || current.startsWith("/sys/fs/cgroup/")); depth++, current = path.dirname(current)) {
      if (seen.has(current)) continue; seen.add(current);
      try {
        const [maximum, high, used, mp, ip] = await Promise.all([read(`${current}/memory.max`), read(`${current}/memory.high`), read(`${current}/memory.current`), read(`${current}/memory.pressure`), read(`${current}/io.pressure`)]);
        const usage = Number(used.trim()); if (!Number.isSafeInteger(usage) || usage < 0) throw Error("invalid cgroup usage");
        const cgroup = current.slice("/sys/fs/cgroup".length) || "/";
        for (const [kind, ceiling] of [["memory.max", maximum.trim()], ["memory.high", high.trim()]] as const) {
          if (ceiling === "max") continue;
          const limit = Number(ceiling);
          if (!Number.isSafeInteger(limit) || limit <= 0) throw Error("invalid cgroup ceiling");
          let credit = 0;
          let freshEvents = false;
          if (kind === "memory.high") {
            const [stat, events] = await Promise.all([
              read(`${current}/memory.stat`).catch(() => ""),
              read(`${current}/memory.events.local`).catch(() => ""),
            ]);
            const currentEvents = counters(events, limitEvents);
            const previous = previousEvents.get(current);
            if (currentEvents.every(Number.isSafeInteger)) {
              observedEvents.set(current, currentEvents);
              freshEvents = !!previous && currentEvents.some((count, index) => count > previous[index]!);
              if (previous?.every((count, index) => count === currentEvents[index])) {
                const [inactive, ...excluded] = counters(stat, cacheCounters);
                if (inactive !== undefined && [inactive, ...excluded].every(Number.isSafeInteger)) {
                  credit = Math.min(creditLimit, Math.max(0, inactive - excluded.reduce((sum, bytes) => sum + bytes, 0)));
                }
              }
            }
          }
          bound(kind, limit - usage, credit, cgroup, freshEvents);
        }
        memoryFullPercent = Math.max(memoryFullPercent, pressure(mp)); ioFullPercent = Math.max(ioFullPercent, pressure(ip)); hasCgroup = true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
  previousEvents.clear();
  for (const [cgroup, events] of observedEvents) previousEvents.set(cgroup, events);
  return { availableBytes: headroom.effectiveBytes, headroom, memoryFullPercent, ioFullPercent,
    source: hasCgroup ? "linux_host_and_cgroup" : "linux_host" };
}

/** One shared, coalesced observation. Unknown protection fails open explicitly;
 * an unresolved sampler cannot create a new sampler or strand accepted work. */
export class ResourceAdmission {
  private pending?: Promise<void>;
  private readonly limitEvents = new Map<string, number[]>();
  private lastStarted = -Infinity;
  private held = false;
  private recovery = 0;
  private sample?: ResourceSample;
  private sampledAt?: number;
  private value: ResourceAdmissionDto;
  readonly config: { enabled: boolean; strictDiskPressure: boolean; reserveBytes: number; startupBytes: number; sampleMs: number; maxAgeMs: number; deadlineMs: number; recoverySamples: number };
  constructor(options: ResourceAdmissionOptions = {}, private readonly load?: () => Promise<ResourceSample>,
    private readonly now = Date.now, private readonly platform = process.platform,
    private readonly changed: () => void = () => {}) {
    this.config = { ...RESOURCE_ADMISSION_DEFAULTS, ...options };
    for (const key of ["reserveBytes", "startupBytes"] as const) if (!Number.isSafeInteger(this.config[key]) || this.config[key] < MiB || this.config[key] > 1024 ** 4) throw Error(`invalid resource admission ${key}`);
    this.value = { state: !this.config.enabled ? "disabled" : platform === "linux" ? "unavailable" : "unsupported", reason: this.config.enabled ? "measurement_unavailable" : "operator_disabled", protected: false };
  }
  snapshot(activeRuns = 0): ResourceAdmissionDto {
    if (this.sampledAt !== undefined && this.now() - this.sampledAt > this.config.maxAgeMs) return { state: "unavailable", reason: "measurement_stale", protected: false, observedAt: new Date(this.sampledAt).toISOString() };
    if (this.value.state === "ready" && this.sample && activeRuns >= Math.max(0, Math.floor((this.sample.availableBytes - this.config.reserveBytes) / this.config.startupBytes))) {
      return { ...this.value, state: "held", reason: "host_resource_pressure", holdSignal: this.sample.headroom?.limit };
    }
    return { ...this.value };
  }
  capacity(): number {
    if (!this.snapshot().protected || !this.sample) return Infinity;
    return this.held ? 0 : Math.max(0, Math.floor((this.sample.availableBytes - this.config.reserveBytes) / this.config.startupBytes));
  }
  async observe(): Promise<ResourceAdmissionDto> {
    if (!this.config.enabled || this.platform !== "linux") return this.snapshot();
    if (!this.pending && this.now() - this.lastStarted >= this.config.sampleMs) {
      this.lastStarted = this.now();
      const sampleStartedAt = this.lastStarted;
      const operation = Promise.resolve().then(() => this.load ? this.load() : sampleLinuxResources(
        this.config.reserveBytes + this.config.startupBytes, this.limitEvents)).then(sample => {
        if (!Number.isSafeInteger(sample.availableBytes) || sample.availableBytes < 0 ||
            ![sample.memoryFullPercent, sample.ioFullPercent].every(value => Number.isFinite(value) && value >= 0 && value <= 100)) throw Error("invalid resource observation");
        const previousCapacity = this.capacity();
        if (this.now() - sampleStartedAt > this.config.maxAgeMs) {
          const old = this.value.state;
          this.sample = undefined; this.sampledAt = sampleStartedAt; this.recovery = 0;
          this.value = { state: "unavailable", reason: "measurement_stale", protected: false, observedAt: new Date(sampleStartedAt).toISOString() };
          // Retain the last confirmed hold, but advertise no current protection.
          // Expired counters cannot count toward its healthy-sample recovery.
          if (old !== this.value.state || previousCapacity !== this.capacity()) this.changed();
          return;
        }
        this.sample = sample; this.sampledAt = sampleStartedAt;
        const minimum = this.config.reserveBytes + this.config.startupBytes;
        const diskPressure = sample.ioFullPercent >= 10;
        const pressured = sample.availableBytes < minimum || sample.memoryFullPercent >= 5 || (this.config.strictDiskPressure && diskPressure);
        const recovered = sample.availableBytes >= minimum * 1.25 && sample.memoryFullPercent <= 1 &&
          (!this.config.strictDiskPressure || sample.ioFullPercent <= 2);
        if (pressured) { this.held = true; this.recovery = 0; }
        else if (this.held) { this.recovery = recovered ? this.recovery + 1 : 0; if (this.recovery >= this.config.recoverySamples) this.held = false; }
        const old = this.value;
        const holdSignal = !this.held ? undefined : (pressured ? sample.memoryFullPercent >= 5 : sample.memoryFullPercent > 1)
          ? "memory_pressure" : this.config.strictDiskPressure && (pressured ? diskPressure : sample.ioFullPercent > 2)
            ? "disk_pressure" : sample.availableBytes < minimum * (pressured ? 1 : 1.25)
              ? sample.headroom?.limit : "recovering";
        this.value = { state: this.held ? "held" : "ready", protected: true,
          reason: this.held ? "host_resource_pressure" : diskPressure ? "disk_pressure_advisory" : "within_budget",
          observedAt: new Date(this.sampledAt).toISOString(), source: sample.source, availableBytes: sample.availableBytes,
          headroom: sample.headroom, holdSignal,
          reserveBytes: this.config.reserveBytes, startupBytes: this.config.startupBytes, memoryFullPercent: sample.memoryFullPercent, ioFullPercent: sample.ioFullPercent };
        if (old.state !== this.value.state || old.reason !== this.value.reason || old.holdSignal !== holdSignal || previousCapacity !== this.capacity()) this.changed();
      }).catch(() => { const old = this.value.state; this.sample = undefined; this.held = false; this.recovery = 0;
        this.value = { state: "unavailable", protected: false, reason: "measurement_unavailable" }; if (old !== this.value.state) this.changed();
      }).finally(() => { if (this.pending === operation) this.pending = undefined; });
      this.pending = operation;
    }
    if (this.pending) { let timer: NodeJS.Timeout | undefined; await Promise.race([this.pending, new Promise<void>(resolve => { timer = setTimeout(resolve, this.config.deadlineMs); })]); if (timer) clearTimeout(timer); }
    return this.snapshot();
  }
}
