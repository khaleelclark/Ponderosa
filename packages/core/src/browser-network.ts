export interface BrowserNetworkQuery {
  pageId: string;
  cursor?: string;
  limit?: number;
}

const phases = ["started", "redirected", "response", "finished", "failed", "resource_timing"] as const;
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
type NetworkPhase = typeof phases[number];
type NetworkMethod = typeof methods[number];
export interface BrowserNetworkEntry {
  sequence: number;
  request: number;
  at: number;
  phase: NetworkPhase;
  method?: NetworkMethod;
  status?: number;
  servedBy?: "cache" | "service_worker";
}
export interface BrowserNetworkResult {
  coverage: "lifecycle" | "partial" | "unavailable";
  source?: "cdp" | "resource_timing";
  state: "active" | "expired" | "interrupted" | "unsupported" | "cursor_lost";
  cursor?: string;
  entries: BrowserNetworkEntry[];
  truncated: boolean;
  more: boolean;
}
export const noNetworkEvidence = (state: "unsupported" | "cursor_lost" | "interrupted"): BrowserNetworkResult =>
  ({ coverage: "unavailable", state, entries: [], truncated: false, more: false });

export const networkCursorPattern = /^[0-9a-f-]{36}:[0-9]{1,12}$/u;
const allowedMethod = (value: unknown) => methods.find(method => method === value);
const statusCode = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Only this projected metadata enters memory or crosses the transport. */
export class BrowserNetworkBuffer {
  readonly startedAt = Date.now();
  readonly endsAt = this.startedAt + 210_000;
  readonly id = crypto.randomUUID();
  private sequence = 0;
  private request = 0;
  private entries: BrowserNetworkEntry[] = [];
  private readonly requests = new Map<string, { id: number; method?: NetworkMethod }>();
  private dropped = false;
  private interrupted = false;
  constructor(readonly source: "cdp" | "resource_timing") {}

  interrupt(): void {
    this.interrupted = true;
    this.requests.clear();
  }
  get active(): boolean { return !this.interrupted && Date.now() < this.endsAt; }
  get readable(): boolean { return Date.now() < this.endsAt + 30_000; }

  private append(request: number, phase: NetworkPhase, at: number, method?: NetworkMethod, status?: number, servedBy?: BrowserNetworkEntry["servedBy"]) {
    this.entries.push({ sequence: ++this.sequence, request, at, phase,
      ...(method ? { method } : {}), ...(status ? { status } : {}), ...(servedBy ? { servedBy } : {}) });
    if (this.entries.length > 600) this.entries.shift();
  }

  cdp(event: string, payload: unknown, frameId: string, origin: string): void {
    const p = record(payload);
    if (!this.active || !p || typeof p.requestId !== "string" || p.requestId.length > 128) return;
    const key = p.requestId;
    const current = this.requests.get(key);
    const now = Date.now();
    if (event === "Network.requestWillBeSent") {
      if (current) {
        this.append(current.id, "redirected", now, current.method, statusCode(record(p.redirectResponse)?.status));
        this.requests.delete(key);
      }
      const request = record(p.request);
      if (p.frameId !== frameId || !["Document", "XHR", "Fetch"].includes(String(p.type)) || typeof request?.url !== "string" ||
          URL.parse(request.url)?.origin !== origin || typeof p.documentURL !== "string" || URL.parse(p.documentURL)?.origin !== origin) return;
      const started = { id: ++this.request, method: allowedMethod(request.method) };
      if (this.requests.size >= 256) {
        this.requests.delete(this.requests.keys().next().value!);
        this.dropped = true;
      }
      this.requests.set(key, started);
      this.append(started.id, "started", now, started.method);
    } else if (current && event === "Network.responseReceived") {
      const response = record(p.response);
      this.append(current.id, "response", now, current.method, statusCode(response?.status),
        response?.fromServiceWorker === true ? "service_worker" :
          response?.fromDiskCache === true || response?.fromPrefetchCache === true ? "cache" : undefined);
    } else if (current && (event === "Network.loadingFinished" || event === "Network.loadingFailed")) {
      this.append(current.id, event === "Network.loadingFinished" ? "finished" : "failed", now, current.method);
      this.requests.delete(key);
    }
  }

  timing(at: number, status: unknown): void {
    if (this.active && Number.isFinite(at) && at >= this.startedAt) {
      this.append(++this.request, "resource_timing", at, undefined, statusCode(status));
    }
  }

  read(cursor?: string, limit = 40): BrowserNetworkResult {
    if (!this.readable || cursor && !cursor.startsWith(this.id + ":")) return noNetworkEvidence("cursor_lost");
    const after = cursor ? Number(cursor.slice(this.id.length + 1)) : 0;
    if (!Number.isSafeInteger(after) || after < 0 || after > this.sequence) return noNetworkEvidence("cursor_lost");
    const available = this.entries.filter(entry => entry.sequence > after);
    const entries = available.slice(0, limit);
    return {
      coverage: this.source === "resource_timing" || this.interrupted || this.dropped ? "partial" : "lifecycle",
      source: this.source, state: this.interrupted ? "interrupted" : this.active ? "active" : "expired", entries,
      cursor: this.id + ":" + (entries.at(-1)?.sequence ?? after),
      truncated: this.dropped || after < (this.entries[0]?.sequence ?? 1) - 1, more: available.length > entries.length,
    };
  }
}

/** The local client is a separate trust boundary. Reject unexpected data before returning it to an Agent. */
export function readLocalNetworkResult(value: unknown): BrowserNetworkResult {
  const result = record(value);
  if (!result || !["active", "expired", "interrupted", "unsupported", "cursor_lost"].includes(String(result.state))) return noNetworkEvidence("interrupted");
  if (result.coverage === "unavailable") {
    return noNetworkEvidence(result.state === "cursor_lost" || result.state === "unsupported" ? result.state : "interrupted");
  }
  if (!["lifecycle", "partial"].includes(String(result.coverage)) || !["cdp", "resource_timing"].includes(String(result.source)) ||
      typeof result.cursor !== "string" || !networkCursorPattern.test(result.cursor) ||
      !Array.isArray(result.entries) || result.entries.length > 100) return noNetworkEvidence("interrupted");
  const entries: BrowserNetworkEntry[] = [];
  for (const value of result.entries) {
    const e = record(value);
    const phase = phases.find(phase => phase === e?.phase);
    if (!e || !phase || typeof e.sequence !== "number" || !Number.isSafeInteger(e.sequence) ||
        typeof e.request !== "number" || !Number.isSafeInteger(e.request) || typeof e.at !== "number" || !Number.isSafeInteger(e.at)) {
      return noNetworkEvidence("interrupted");
    }
    const status = statusCode(e.status), method = allowedMethod(e.method);
    entries.push({sequence:e.sequence, request:e.request, at:e.at, phase,
      ...(method ? {method} : {}), ...(status ? {status} : {}), ...(e.servedBy === "cache" || e.servedBy === "service_worker" ? {servedBy:e.servedBy} : {})});
  }
  return { coverage: result.source === "resource_timing" || result.coverage === "partial" ? "partial" : "lifecycle",
    source: result.source as BrowserNetworkResult["source"], state: result.state as BrowserNetworkResult["state"],
    cursor: result.cursor, entries, truncated: result.truncated === true, more: result.more === true };
}
