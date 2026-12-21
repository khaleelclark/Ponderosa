import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ASSET_LIMITS } from "./assets.js";
import { registerAttachmentUploadLifecycle, stopAttachmentUpload } from "./attachment-upload-lifecycle.js";
import {
  type AgentMessageCapability,
  type CreateServerOptions,
} from "./app-contracts.js";
import {
  MAX_OPERATOR_AVATAR_BYTES,
  OPERATOR_AVATAR_MEDIA_TYPES,
} from "./operator-profile-images.js";
import { isAgentToolRoute } from "./agent-tool-route-classification.js";
import { COMPUTER_USE_DISPATCH_HEADER, consumeComputerUseDispatch } from "./routes/provider-dynamic-tool-handler.js";
import { localBrowserTransportPath } from "./routes/local-browsers.js";

/** Purpose, not method, determines whether a user-authored action gets its
 * reserved admission budget. Read-like POSTs remain standard traffic. */
export function classifyOperatorRequest(method: string, url: string): "stop" | "critical" | "stream" | "monitor" | "standard" {
  const path = url.split("?", 1)[0] ?? "";
  if (method === "POST" && (path === "/api/computer-use/stop" || /^\/api\/agents\/[^/]+\/cancel$/u.test(path))) return "stop";
  if (method === "GET" && (path === "/api/health" || path === "/api/ready")) return "monitor";
  if (method === "GET" && (
    path === "/api/workspace/stream"
    || path === "/api/computer-use/cursor"
    || /^\/api\/agents\/[^/]+\/stream$/u.test(path)
    || /^\/api\/conversations\/[^/]+\/reply-streams\/[^/]+\/[^/]+\/live$/u.test(path)
    || path === "/api/streams/probe"
  )) return "stream";
  if (method === "PUT" && /^\/api\/conversations\/[^/]+\/draft$/u.test(path)) return "critical";
  if (method === "POST" && (
    /^\/api\/conversations\/[^/]+\/(?:messages|direct-messages|collaboration\/messages)$/u.test(path)
    || /^\/api\/agents\/[^/]+\/messages$/u.test(path)
    || /^\/api\/agents\/[^/]+\/queued-messages\/[^/]+\/steer$/u.test(path)
    || /^\/api\/projects\/[^/]+\/(?:agents|conversations)$/u.test(path)
    || /^\/api\/conversations\/[^/]+\/draft-attachments$/u.test(path)
    || /^\/api\/conversations\/[^/]+\/attachments$/u.test(path)
    || /^\/api\/agents\/[^/]+\/attachments$/u.test(path)
    || path === "/api/chats"
    || path === "/api/projects"
  )) return "critical";
  return "standard";
}

export function registerBodyParsers(
  app: FastifyInstance,
): () => Promise<void> {

  const drainAttachmentUploads = registerAttachmentUploadLifecycle(app, ASSET_LIMITS.maxFileBytes);
  for (const mediaType of OPERATOR_AVATAR_MEDIA_TYPES) {
    app.addContentTypeParser(mediaType, { parseAs: "buffer", bodyLimit: MAX_OPERATOR_AVATAR_BYTES }, (_request, body, done) => done(null, body));
  }
  for (const mediaType of ["application/pdf", "application/zip", "application/octet-stream"]) {
    app.addContentTypeParser(mediaType, { parseAs: "buffer", bodyLimit: ASSET_LIMITS.maxRequestBytes }, (_request, body, done) => done(null, body));
  }
  return drainAttachmentUploads;
}

interface RequestSecurityHooksContext {
  opts: CreateServerOptions;
  agentMessageCapabilities: Map<string, AgentMessageCapability>;
  deletingAgentIds: ReadonlySet<string>;
  artifactFilesystemError(): string | undefined;
  isArtifactDependentWorkIntake(method: string, url: string, body?: unknown): boolean;
}

export function registerRequestSecurityHooks(
  app: FastifyInstance,
  context: RequestSecurityHooksContext,
): void {
  const {
    opts,
    agentMessageCapabilities,
    deletingAgentIds,
    artifactFilesystemError,
    isArtifactDependentWorkIntake,
  } = context;

  const normalizedHostname = (value: string): string =>
    value.toLowerCase().replace(/^\[|\]$/gu, "");
  const allowedHostnames = new Set(["localhost", "127.0.0.1", "::1"]);
  if (opts.networkSecurity?.bindHost) allowedHostnames.add(normalizedHostname(opts.networkSecurity.bindHost));
  const allowedOrigins = new Set<string>();
  const allowedProxyHosts = new Set<string>();
  for (const rawOrigin of opts.operatorOrigins ?? []) {
    const origin = new URL(rawOrigin);
    allowedOrigins.add(origin.origin.toLowerCase());
    allowedProxyHosts.add(origin.host.toLowerCase());
  }
  const requestBuckets = new Map<string, { startedAt: number; count: number; rejected: number }>();
  const operatorLogKey = randomBytes(32);
  let inflight = 0;
  const admitted = new WeakSet<IncomingMessage>();
  const activeHandlers = new WeakSet<IncomingMessage>();
  const deadlineResponses = new WeakSet<IncomingMessage>();
  const handlerDeadlines = new WeakMap<IncomingMessage, ReturnType<typeof setTimeout>>();

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    // The reverse proxy must preserve the public Host; forwarded headers are
    // client claims here. An interface IP also supports direct LAN listeners.
    const host = request.headers.host?.toLowerCase();
    if (!host || !/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/u.test(host)) {
      return reply.code(403).send({ error: "API host forbidden" });
    }
    const hostNameOnly = normalizedHostname(host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":", 1)[0]!);
    const localAddress = request.raw.socket.localAddress?.replace(/^::ffff:/u, "");
    if (!allowedHostnames.has(hostNameOnly) && !allowedProxyHosts.has(host) &&
        !(isIP(hostNameOnly) && hostNameOnly === localAddress)) {
      return reply.code(403).send({ error: "API host forbidden" });
    }
    const fetchSite = request.headers["sec-fetch-site"];
    const previewAsset = (request.method === "GET" || request.method === "HEAD") &&
      /^\/api\/link-previews\/[0-9a-f-]{36}\//u.test(request.url);
    if (fetchSite === "cross-site" && !previewAsset) {
      return reply.code(403).send({ error: "cross-site API request forbidden" });
    }
  });
  const releaseAdmission = (request: { raw: IncomingMessage }): void => {
    const deadline = handlerDeadlines.get(request.raw);
    if (deadline) {
      clearTimeout(deadline);
      handlerDeadlines.delete(request.raw);
    }
    if (!admitted.delete(request.raw)) return;
    inflight = Math.max(0, inflight - 1);
  };
  // A 504 closes the client response, not the underlying handler. Hold its
  // admission slot until the handler actually settles so timed-out work cannot
  // accumulate outside the concurrency limit. Fastify awaits streamed replies.
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    route.handler = async function(request, reply) {
      // Mutations may still commit after body reception. Keep their reply alive
      // through processing; read/stream routes retain their own idle policy.
      if (request.method !== "GET" && request.method !== "HEAD") {
        request.raw.socket.setTimeout?.((request.routeOptions.config as {agentPackageOperation?:boolean}).agentPackageOperation ? 0 : app.server.requestTimeout || 120_000);
      }
      activeHandlers.add(request.raw);
      try {
        const result = await handler.call(this, request, reply);
        // Fastify must not implicitly send a late return after the deadline.
        return deadlineResponses.has(request.raw) ? reply : result;
      } catch (error) {
        if (!deadlineResponses.has(request.raw)) throw error;
        // The handler has genuinely settled. Retain diagnostic evidence without
        // asking Fastify to send a second error response to the closed client.
        request.log.error({ err: error }, "request handler failed after deadline response");
        return reply;
      }
      finally {
        activeHandlers.delete(request.raw);
        releaseAdmission(request);
      }
    };
  });
  for (const hook of ["onResponse", "onError", "onTimeout", "onRequestAbort"] as const) {
    app.addHook(hook, async (request: FastifyRequest) => {
      if (!activeHandlers.has(request.raw)) releaseAdmission(request);
    });
  }

  app.addHook("onRequest", async (request, reply) => {
    const provided = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = provided ? agentMessageCapabilities.get(provided) : undefined;
    if (capability && !isAgentToolRoute(request.url)) {
      return reply.code(401).send({ error: "Agent capability is not operator authority" });
    }
    if (capability?.inputVerificationPending && isAgentToolRoute(request.url)) {
      return reply.code(409).send({ error: "The current provider input is not yet confirmed." });
    }
    if (capability && deletingAgentIds.has(capability.agentId)) {
      return reply.code(409).send({ error: "Agent deletion is already in progress" });
    }
  });

  app.addHook("preHandler", async (request, reply) => {
    if (request.routeOptions.url !== "/api/agent-computer-use") return;
    const token = request.headers.authorization?.replace(/^Bearer\s+/iu, "");
    if (!consumeComputerUseDispatch(request.headers[COMPUTER_USE_DISPATCH_HEADER],
      token ? agentMessageCapabilities.get(token) : undefined)) {
      return reply.code(401).send({ error: "Computer Use requires the current Run's provider tool." });
    }
  });

  // Resource admission protects server capacity independently of network identity.
  app.addHook("onRequest", async (request, reply) => {
    if (!opts.requestLimits) return;
    const now = Date.now();
    const provided = request.headers.authorization?.replace(/^Bearer\s+/i, "");
    const capability = provided ? agentMessageCapabilities.get(provided) : undefined;
    const source = capability ? `agent:${capability.agentId}` : "operator";
    const requestClass = capability ? "standard" : classifyOperatorRequest(request.method, request.url);
    const bucketKey = `${source}\0${requestClass}`;
    const current = requestBuckets.get(bucketKey);
    const operatorId = source.startsWith("operator")
      ? createHmac("sha256", operatorLogKey).update(source).digest("hex").slice(0, 24)
      : undefined;
    if (current && now - current.startedAt >= 60_000 && operatorId) {
      app.log.info({ event: "operator_request_window", operatorId, requestClass,
        requestCount: current.count, rateLimitedCount: current.rejected },
      "operator request admission window completed");
    }
    const bucket = !current || now - current.startedAt >= 60_000
      ? { startedAt: now, count: 0, rejected: 0 }
      : current;
    bucket.count += 1;
    requestBuckets.set(bucketKey, bucket);
    if (requestBuckets.size > 10_000) {
      for (const [key, value] of requestBuckets) {
        if (now - value.startedAt >= 60_000) requestBuckets.delete(key);
      }
    }
    const limit = requestClass === "stop" ? 120 : requestClass === "critical"
      ? opts.requestLimits.maxCriticalRequestsPerMinute ?? opts.requestLimits.maxRequestsPerMinute
      : requestClass === "stream"
        ? opts.requestLimits.maxStreamRequestsPerMinute ?? 120
        : requestClass === "monitor"
          ? opts.requestLimits.maxMonitorRequestsPerMinute ?? 120
        : opts.requestLimits.maxRequestsPerMinute;
    if (bucket.count > limit) {
      bucket.rejected += 1;
      if (operatorId && (bucket.rejected === 1 || bucket.rejected % 100 === 0)) {
        app.log.warn({ event: "operator_request_rate_limited", operatorId, requestClass,
          requestCount: bucket.count, rateLimitedCount: bucket.rejected },
        "operator request admission limit reached");
      }
      reply.header("Retry-After", Math.max(1, Math.ceil((bucket.startedAt + 60_000 - now) / 1_000)));
      return reply.code(429).send({ error: "request rate limit exceeded" });
    }
    const reservedCriticalSlots = opts.requestLimits.maxCriticalRequestsPerMinute && opts.requestLimits.maxInflight > 1
      ? Math.min(16, Math.max(1, Math.floor(opts.requestLimits.maxInflight / 8)))
      : 0;
    const reservedStreamSlots = opts.requestLimits.maxStreamRequestsPerMinute && opts.requestLimits.maxInflight > 2
      ? Math.min(8, Math.max(1, Math.floor(opts.requestLimits.maxInflight / 16)))
      : 0;
    const ordinaryLimit = Math.max(1, opts.requestLimits.maxInflight - 1);
    const classInflightLimit = requestClass === "stop" ? opts.requestLimits.maxInflight
      : requestClass === "critical" ? ordinaryLimit
        : requestClass === "stream" ? Math.max(1, ordinaryLimit - reservedCriticalSlots)
          : Math.max(1, ordinaryLimit - reservedCriticalSlots - reservedStreamSlots);
    if (inflight >= classInflightLimit) {
      reply.header("Retry-After", "1");
      return reply.code(503).send({ error: "server request concurrency limit reached" });
    }
    inflight += 1;
    admitted.add(request.raw);
    if (!/^\/api\/(?:workspace\/stream|agents\/[^/?]+\/stream|conversations\/[^/?]+\/reply-streams\/[^/?]+\/[^/?]+\/live)(?:\?|$)/u.test(request.url)) {
      const packageOperation=(request.routeOptions.config as {agentPackageOperation?:boolean}).agentPackageOperation===true;
      const deadlineMs=packageOperation?Math.min(20*60_000,Math.max(1,opts.requestLimits.packageHandlerDeadlineMs??20*60_000)):opts.requestLimits.handlerDeadlineMs??60_000;
      handlerDeadlines.set(request.raw, setTimeout(() => {
        if (!reply.sent) {
          deadlineResponses.add(request.raw);
          const send = reply.send;
          void send.call(reply.code(504), packageOperation?{
            error:'Agent package response deadline exceeded. Its durable operation may still be processing. Do not start a new copy/import; retry with the same idempotency key to resolve the final result.',
            outcome:'unknown',idempotencyKey:request.headers['idempotency-key']??null,
          }:{ error: "request handler deadline exceeded" });
          // Explicit late sends receive the settled reply, not another send.
          // Apply only to deadline responses; ordinary double-send bugs remain
          // observable, and streams are not subject to this deadline.
          reply.send = () => reply;
          stopAttachmentUpload(request, "deadline");
        }
      }, deadlineMs).unref());
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const error = artifactFilesystemError();
    if (error && isArtifactDependentWorkIntake(request.method, request.url)) {
      return reply.code(503).send({ error });
    }
  });

  app.addHook("preValidation", async (request, reply) => {
    const error = artifactFilesystemError();
    if (error && isArtifactDependentWorkIntake(request.method, request.url, request.body)) {
      return reply.code(503).send({ error });
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/") || !["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
    const origin = request.headers.origin;
    if (localBrowserTransportPath(request.url) && origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return;
    if (!origin) return; // Non-browser clients and host-local runtime bridges.
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return reply.code(403).send({ error: "cross-origin mutation forbidden" });
    }
    const requestHost = request.headers.host?.toLowerCase();
    const exactOriginAllowed = allowedOrigins.has(parsedOrigin.origin.toLowerCase());
    const originHostname = normalizedHostname(parsedOrigin.hostname);
    const loopbackOriginAllowed = allowedHostnames.has(originHostname) &&
      ["localhost", "127.0.0.1", "::1"].includes(originHostname);
    if ((!exactOriginAllowed && !loopbackOriginAllowed) || !requestHost ||
        parsedOrigin.host.toLowerCase() !== requestHost) {
      return reply.code(403).send({ error: "cross-origin mutation forbidden" });
    }
  });

  app.addHook("onSend", async (request, reply, payload) => {
    // Restore the ordinary outbound idle limit before sending a buffered or streamed reply.
    request.raw.socket.setTimeout?.(app.server.timeout);
    if (request.url.startsWith("/api/") && !reply.hasHeader("Cache-Control")) {
      reply.header("Cache-Control", "private, no-store");
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    if (opts.operatorOrigins?.some((origin) => origin.startsWith("https://"))) {
      reply.header("Strict-Transport-Security", "max-age=31536000");
    }
    if (!reply.hasHeader("X-Frame-Options")) reply.header("X-Frame-Options", "DENY");
    if (!reply.hasHeader("Content-Security-Policy")) {
      reply.header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    }
    if (request.url.startsWith("/api/link-previews/")) {
      // Local dev apps are untrusted content. A unique sandbox origin prevents
      // their scripts from inheriting the operator's authenticated API origin.
      reply.header("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'");
    }
    return payload;
  });
}
