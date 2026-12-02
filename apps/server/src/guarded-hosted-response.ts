import type { BrowserProtocolConnection } from "./approved-chrome-connection.js";

const byteLimit = 64 * 1024;
const windowMs = 12_000;
const forbidden = new Set(["__proto__", "prototype", "constructor"]);
type Scalar = string | number | boolean | null;
type Projection = { [key: string]: Scalar | Projection };
type Presence = "missing" | "null" | "present";

export interface HostedResponsePolicy {
  url: string;
  method: string;
  requestEquals: Record<string, Scalar>;
  requestPaths: string[];
  responsePaths: string[];
  responsePresencePaths: string[];
}

export interface HostedResponseObservation {
  attemptId: string;
  packetSha256: string;
  pageId: string;
  documentUrl: string;
  requestId: string;
  url: string;
  status: number;
  receivedAt: string;
  request: Projection;
  response: Projection;
  responsePresence: Record<string, Presence>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 256 && path.split(".").every(
    part => /^[\w$-]+$/u.test(part) && !forbidden.has(part));
}

function paths(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 16 || !value.every(validPath) || new Set(value).size !== value.length) return;
  return value;
}

function scalar(value: unknown): value is Scalar {
  return value === null || typeof value === "boolean" || typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

export function parseHostedResponse(value: unknown, documentUrl: string): HostedResponsePolicy | undefined {
  const p = record(value);
  if (!p || typeof p.url !== "string" || p.url.length > 4096 || typeof p.method !== "string" ||
      !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(p.method)) return;
  const target = URL.parse(p.url);
  if (!target || target.protocol !== "https:" || target.href !== p.url || target.username || target.password ||
      target.hash || target.origin !== new URL(documentUrl).origin) return;
  const requestEquals = record(p.requestEquals ?? {});
  const requestPaths = paths(p.requestPaths ?? []);
  const responsePaths = paths(p.responsePaths ?? []);
  const responsePresencePaths = paths(p.responsePresencePaths ?? []);
  if (!requestEquals || !requestPaths || !responsePaths || !responsePresencePaths ||
      responsePaths.length + responsePresencePaths.length === 0 || Object.keys(requestEquals).length > 16) return;
  for (const [path, match] of Object.entries(requestEquals)) {
    if (!validPath(path) || !scalar(match) || (typeof match === "string" && Buffer.byteLength(match) > 1024)) return;
  }
  if ([requestPaths, responsePaths].some(list => list.some(path =>
      list.some(peer => peer.startsWith(path + "."))))) return;
  return { url: p.url, method: p.method, requestEquals: requestEquals as Record<string, Scalar>,
    requestPaths, responsePaths, responsePresencePaths };
}

function read(value: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function project(value: unknown, paths: string[]): Projection | undefined {
  const result: Projection = Object.create(null);
  for (const path of paths) {
    const item = read(value, path);
    if (item === undefined) continue;
    if (!scalar(item) || (typeof item === "string" && Buffer.byteLength(item) > 1024)) return;
    const parts = path.split(".");
    const last = parts.pop()!;
    let target = result;
    for (const part of parts) target = (target[part] ??= Object.create(null)) as Projection;
    target[last] = item;
  }
  return result;
}

function jsonType(headers: unknown): boolean {
  const contentType = Object.entries(record(headers) ?? {}).find(([key]) => key.toLowerCase() === "content-type")?.[1];
  return typeof contentType === "string" &&
    /^application\/(?:json|[\w.+-]+\+json)(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?\s*$/iu.test(contentType);
}

function parseBody(body: unknown, base64 = false): Record<string, unknown> | undefined {
  if (typeof body !== "string" || body.length > (base64 ? Math.ceil(byteLimit / 3) * 4 : byteLimit)) return;
  try {
    const decoded = Buffer.from(body, base64 ? "base64" : "utf8");
    if (decoded.length > byteLimit || decoded.toString(base64 ? "base64" : "utf8") !== body) return;
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded)));
  } catch { return; }
}

type Context = Pick<HostedResponseObservation, "attemptId" | "packetSha256" | "pageId" | "documentUrl"> & {
  sessionId: string;
  frameId: string;
  loaderId: string;
  contextId: number;
};

type Candidate = {
  startedAt: number;
  request?: Projection;
  status?: number;
  receivedAt?: string;
  bytes: number;
  invalid?: boolean;
};

export async function armHostedResponse(
  connection: BrowserProtocolConnection, policy: HostedResponsePolicy, context: Context, expiresAt: number, check: () => void,
): Promise<{ finish(clickAt: number): Promise<HostedResponseObservation | undefined>; close(): void } | undefined> {
  const { sessionId, frameId, loaderId, contextId, ...binding } = context;
  const candidates = new Map<string, Candidate>();
  let inspected = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let authority: ReturnType<typeof setInterval> | undefined;
  let cancel!: () => void;
  const cancelled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
  let settle!: () => void;
  const ended = new Promise<void>(resolve => { settle = resolve; });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(authority);
    cancel();
    unsubscribe();
    onClose();
    settle();
    void connection.send("Network.disable", {}, sessionId).catch(() => undefined);
  };
  const onClose = connection.onClose(close);
  const unsubscribe = connection.onEvent(event => {
    if (event.sessionId !== sessionId || !event.params || closed) return;
    const p = event.params;
    if ((event.method === "Page.frameNavigated" && record(p.frame)?.id === frameId) ||
        (["Page.navigatedWithinDocument", "Page.frameDetached", "Page.frameStartedNavigating"].includes(event.method ?? "") &&
          p.frameId === frameId) ||
        event.method === "Runtime.executionContextsCleared" ||
        (event.method === "Runtime.executionContextDestroyed" && p.executionContextId === contextId)) {
      close();
      return;
    }
    if (typeof p.requestId !== "string" || p.requestId.length > 128) return;
    const prior = candidates.get(p.requestId);
    switch (event.method) {
      case "Network.requestWillBeSent": {
        if (prior) prior.invalid = true;
        if (p.frameId !== frameId || p.loaderId !== loaderId || p.documentURL !== binding.documentUrl) return;
        const request = record(p.request);
        if (request?.url !== policy.url || request.method !== policy.method) return;
        if (typeof p.wallTime !== "number" || !Number.isFinite(p.wallTime) || ++inspected > 16 || candidates.size >= 8) return close();
        const candidate: Candidate = { startedAt: p.wallTime * 1000, bytes: 0, invalid: Boolean(prior || p.redirectResponse) };
        const needsJson = Object.keys(policy.requestEquals).length > 0 || policy.requestPaths.length > 0;
        const body = needsJson && jsonType(request.headers) ? parseBody(request.postData) : undefined;
        // Missing or truncated request data could belong to a second matching call.
        if (needsJson && !body) candidate.invalid = true;
        if (body && Object.entries(policy.requestEquals).some(([path, expected]) => read(body, path) !== expected)) return;
        candidate.request = project(body, policy.requestPaths);
        candidates.set(p.requestId, candidate);
        return;
      }
      case "Network.responseReceived": {
        if (!prior) return;
        const response = record(p.response);
        if (prior.status !== undefined || p.frameId !== frameId || p.loaderId !== loaderId ||
            response?.url !== policy.url || !jsonType(response.headers) || response.fromServiceWorker ||
            response.fromDiskCache || response.fromPrefetchCache || typeof response.status !== "number" ||
            !Number.isInteger(response.status) || response.status < 100 || response.status > 599) prior.invalid = true;
        else prior.status = response.status;
        return;
      }
      case "Network.dataReceived":
        if (prior && (typeof p.dataLength !== "number" || (prior.bytes += p.dataLength) > byteLimit)) prior.invalid = true;
        return;
      case "Network.loadingFailed":
        if (prior) prior.invalid = true;
        return;
      case "Network.loadingFinished":
        if (prior) {
          if (typeof p.encodedDataLength !== "number" || p.encodedDataLength > byteLimit) prior.invalid = true;
          prior.receivedAt = new Date().toISOString();
        }
    }
  });

  try {
    const enabled = await Promise.race([
      connection.send("Network.enable", { maxTotalBufferSize: 2 * byteLimit,
        maxResourceBufferSize: byteLimit, maxPostDataSize: byteLimit }, sessionId).then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, Math.min(1000, expiresAt - Date.now()))); }),
    ]);
    if (!enabled || closed) { close(); return; }
    clearTimeout(timer);
  } catch { close(); return; }

  return {
    close,
    async finish(clickAt) {
      const deadline = Math.min(clickAt + windowMs, expiresAt);
      // Keep listening through the entire window so a later duplicate cannot
      // turn a provisional match into positive evidence.
      timer = setTimeout(settle, Math.max(0, deadline - Date.now() - 250));
      authority = setInterval(() => {
        try { check(); } catch { close(); }
      }, 100);
      try {
        await ended;
        if (closed || Date.now() >= expiresAt) return;
        check();
        const matches = [...candidates].filter(([, item]) => item.startedAt >= clickAt && item.startedAt <= deadline);
        const match = matches[0];
        if (matches.length !== 1 || !match) return;
        const [requestId, item] = match;
        if (item.invalid || !item.request || item.status === undefined || !item.receivedAt) return;
        const body = await Promise.race([
          connection.send("Network.getResponseBody", { requestId }, sessionId),
          cancelled,
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now())); }),
        ]);
        check();
        if (!body || closed || item.invalid || Date.now() > deadline ||
            [...candidates.values()].filter(item => item.startedAt >= clickAt && item.startedAt <= deadline).length !== 1 ||
            typeof body.base64Encoded !== "boolean") return;
        const decoded = parseBody(body.body, body.base64Encoded);
        if (!decoded) return;
        const response = project(decoded, policy.responsePaths);
        if (!response) return;
        const responsePresence = Object.fromEntries(policy.responsePresencePaths.map(path => {
          const value = read(decoded, path);
          return [path, value === undefined ? "missing" : value === null ? "null" : "present"] as const;
        }));
        return { ...binding, requestId, url: policy.url, status: item.status, receivedAt: item.receivedAt,
          request: item.request, response, responsePresence };
      } catch { return; }
      finally { close(); }
    },
  };
}
