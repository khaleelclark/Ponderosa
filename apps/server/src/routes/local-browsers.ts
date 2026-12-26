import { createPublicKey, verify } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { managedBrowserDisabled } from "../browser-security.js";
import { LocalBrowserHub } from "../local-browser-hub.js";
import { BrowserSessionError, type BrowserSessionManager, type BrowserScope } from "../browser-session-manager.js";

export const localBrowserTransportPath = (path: string): boolean => /^\/api\/local-browser\/(?:claim|connections\/[a-f0-9-]+\/(?:poll|result|detached|state))$/.test(path);
export function registerLocalBrowserRoutes(app: FastifyInstance, context: {
  /** Host-supplied retained transport; never accepted from an HTTP request. */
  localBrowserHub?: LocalBrowserHub;
  projectBrowserSessions: BrowserSessionManager;
  projectBrowserScope(projectId: string): BrowserScope;
  projectExists(projectId: string): boolean;
  projectDeletionInProgress(projectId: string): boolean;
  deleteProjectBrowserGrant(projectId: string): void;
}): void {
  const enabled = context.projectBrowserSessions.managedBrowserEnabled !== false;
  const hub = enabled ? context.localBrowserHub ?? new LocalBrowserHub() : undefined;
  const origin = process.env.PONDEROSA_LOCAL_BROWSER_ORIGIN;
  const wholeChromeOrigin = process.env.PONDEROSA_CHROME_SHARING_EXTENSION_ORIGIN;
  if (enabled && wholeChromeOrigin && !/^chrome-extension:\/\/[a-p]{32}$/u.test(wholeChromeOrigin)) {
    throw new Error("Chrome Sharing requires an exact extension origin.");
  }
  const desktop = process.env.PONDEROSA_LOCAL_BROWSER_MACOS === "1";
  const singleTab = process.env.PONDEROSA_LOCAL_BROWSER_SINGLE_TAB === "1";
  const encodedKey = process.env.PONDEROSA_LOCAL_BROWSER_PUBLIC_KEY;
  if (enabled && (encodedKey || singleTab) && (!origin?.startsWith("https://") || URL.parse(origin)?.origin !== origin)) {
    throw new Error("Local browser pairing requires an exact HTTPS origin.");
  }
  if (enabled && origin && !singleTab && !encodedKey) throw new Error("Isolated browser pairing requires a device key.");
  const key = enabled && encodedKey && origin ? createPublicKey({ key: Buffer.from(encodedKey, "base64url"), format: "der", type: "spki" }) : undefined;
  if (key && key.asymmetricKeyType !== "ed25519") {
    throw new Error("Local browser pairing requires an Ed25519 public key and an exact HTTPS origin.");
  }
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.includes("/local-browser")) reply.header("Cache-Control", "private, no-store");
    return payload;
  });
  const check = (projectId: string) => {
    if (!context.projectExists(projectId) || context.projectDeletionInProgress(projectId)) throw new BrowserSessionError("Chat browser is unavailable.", 404);
  };
  const token = (headers: import("node:http").IncomingHttpHeaders) => {
    const transportToken = headers["x-ponderosa-local-browser-token"];
    return typeof transportToken === "string" ? transportToken : headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
  };
  const safe = async <T>(reply: import("fastify").FastifyReply, work: (hub: LocalBrowserHub) => Promise<T> | T) => {
    if (!hub) return reply.code(503).send(managedBrowserDisabled);
    try { return await work(hub); }
    catch (error) { if (error instanceof BrowserSessionError) return reply.code(error.statusCode).send({ error: error.message }); throw error; }
  };
  app.get<{ Params: { projectId: string } }>("/api/projects/:projectId/local-browser/pair", (request, reply) => !enabled ? { enabled: false } : safe(reply, () => {
    check(request.params.projectId);
    const chat = context.projectBrowserScope(request.params.projectId).owner?.kind === "chat";
    return { enabled: Boolean((key || singleTab) && chat), ...(wholeChromeOrigin && chat ? { wholeChrome: true } : {}), ...(desktop && key ? { desktop: "macos" } : {}), ...(singleTab ? { singleTab: true } : {}) };
  }));
  app.post<{ Params: { projectId: string }; Body: { tabUrl?: unknown; mode?: unknown } }>("/api/projects/:projectId/local-browser/pair", (request, reply) => safe(reply, hub => {
    check(request.params.projectId);
    const scope = context.projectBrowserScope(request.params.projectId);
    if (request.body?.mode === "chrome") {
      if (!wholeChromeOrigin || scope.owner?.kind !== "chat" || request.body?.tabUrl !== undefined) {
        throw new BrowserSessionError("Chrome Sharing is unavailable for this Chat.", 409);
      }
      return hub.pairing(scope.agentId, undefined, undefined, true);
    }
    if (scope?.owner?.kind === "chat" && request.body?.tabUrl !== undefined) {
      const raw = request.body.tabUrl;
      const url = typeof raw === "string" && raw.length <= 2048 ? URL.parse(raw) : null;
      if (!singleTab || !url || url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new BrowserSessionError("Single-tab pairing requires a valid HTTPS application destination.", 409);
      }
      return hub.pairing(scope.agentId, undefined, url.href);
    }
    if (key && scope?.owner?.kind === "chat") return hub.pairing(scope.agentId, desktop ? origin : undefined);
    return reply.code(409).send({ code: "browser_profile_isolation_required", error: "Local window pairing cannot verify a separate sign-in profile for this Chat. Use its hosted browser, or the explicitly shared saved browser." });
  }));
  app.get<{ Params: { projectId: string } }>("/api/projects/:projectId/local-browser", (request, reply) => safe(reply, hub => {
    check(request.params.projectId); return hub.list(context.projectBrowserScope(request.params.projectId).agentId);
  }));
  app.post<{ Params: { projectId: string; connectionId: string } }>("/api/projects/:projectId/local-browser/:connectionId/connect", (request, reply) => safe(reply, async hub => {
    const { projectId, connectionId } = request.params;
    check(projectId);
    const scope = context.projectBrowserScope(projectId);
    const existing = context.projectBrowserSessions.get(scope.agentId);
    if (existing && existing.status !== "closed" && existing.status !== "failed") throw new BrowserSessionError("End the current browser session before switching to the connected tab.", 409);
    await context.projectBrowserSessions.open(scope, undefined, "operator", hub.factory(scope.agentId, connectionId));
    return { ok: true };
  }));
  app.post<{ Body: { code?: unknown; url?: unknown; title?: unknown; protocolVersion?: unknown; paused?: unknown; proof?: unknown; desktopChat?: unknown; singleTab?: boolean; submissionClick?: unknown; boundSubmissionClick?: unknown; exactSubmissionTarget?: unknown; networkObservation?: unknown; instanceId?: unknown } }>("/api/local-browser/claim", (request, reply) => safe(reply, hub => {
    const body = request.body;
    if (body?.protocolVersion !== 5 || typeof body.paused !== "boolean") throw new BrowserSessionError("Use the isolated-profile Ponderosa browser extension.", 409);
    if (typeof body?.code !== "string" || body.code.length !== 32 || typeof body.url !== "string" || body.url.length > 4096 || typeof body.title !== "string" || body.title.length > 512) throw new BrowserSessionError("Invalid pairing request.");
    if (body.instanceId !== undefined) {
      if (!wholeChromeOrigin || request.headers.origin !== wholeChromeOrigin ||
          typeof body.instanceId !== "string" || body.singleTab || body.desktopChat !== undefined || body.proof !== undefined) {
        throw new BrowserSessionError("Use the configured Chrome Sharing extension.", 403);
      }
      const grant = hub.claim(body.code, { url: body.url, title: body.title, paused: body.paused, instanceId: body.instanceId },
        projectId => context.projectExists(projectId) && !context.projectDeletionInProgress(projectId),
        undefined, false, body.submissionClick === true, false, body.boundSubmissionClick === true && body.exactSubmissionTarget === true);
      return { token: grant.token, connection: { id: grant.connection.id } };
    }
    if (body.singleTab === true) {
      if (!singleTab || !/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? "")) {
        throw new BrowserSessionError("Single-tab pairing must be approved in the extension.", 403);
      }
      const issued = hub.claim(body.code, { url: body.url, title: body.title, paused: body.paused },
        projectId => context.projectExists(projectId) && !context.projectDeletionInProgress(projectId), undefined, true, body.submissionClick === true, body.networkObservation === true);
      return { token: issued.token, connection: { id: issued.connection.id } };
    }
    const desktopChat = body.desktopChat;
    if (desktop !== (typeof desktopChat === "string") || (typeof desktopChat === "string" && desktopChat.length > 160)) {
      throw new BrowserSessionError("Pairing requires the configured desktop helper.", 403);
    }
    const proofPacket = desktop
      ? ["ponderosa-local-browser-desktop-v1", origin, desktopChat, body.code]
      : ["ponderosa-local-browser-v1", origin, body.code];
    if (!key || !/^[A-Za-z0-9_-]{32}$/.test(body.code) || typeof body.proof !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(body.proof) ||
        !verify(null, Buffer.from(JSON.stringify(proofPacket)), key, Buffer.from(body.proof, "base64url"))) {
      throw new BrowserSessionError("Could not verify an isolated Chrome launch.", 403);
    }
    const issued = hub.claim(body.code, { url: body.url, title: body.title, paused: body.paused },
      projectId => context.projectExists(projectId) && !context.projectDeletionInProgress(projectId),
      typeof desktopChat === "string" ? desktopChat : undefined, false, body.submissionClick === true, body.networkObservation === true);
    // The extension uses the opaque grant. The Chat-owned connection list serves metadata.
    return { token: issued.token, connection: { id: issued.connection.id } };
  }));
  app.post<{ Params: { id: string }; Body: { paused?: unknown; epoch?: unknown; shareAllWindows?: boolean } }>("/api/local-browser/connections/:id/state", (request, reply) => safe(reply, hub => {
    if (typeof request.body?.paused !== "boolean" || typeof request.body.epoch !== "number") throw new BrowserSessionError("Invalid browser state.");
    const owner = hub.state(request.params.id, token(request.headers), request.body.paused, request.body.epoch, request.body.shareAllWindows);
    if (owner) context.deleteProjectBrowserGrant(owner);
    return { ok: true };
  }));
  app.post<{ Params: { id: string } }>("/api/local-browser/connections/:id/poll", (request, reply) => safe(reply, async hub => {
    const abort = new AbortController();
    const closed = () => abort.abort();
    reply.raw.once("close", closed);
    try { return await hub.poll(request.params.id, token(request.headers), abort.signal); }
    finally { reply.raw.removeListener("close", closed); }
  }));
  app.post<{ Params: { id: string }; Body: { id?: unknown; value?: unknown; failed?: unknown; reinspect?: boolean } }>("/api/local-browser/connections/:id/result", { bodyLimit: 24 * 1024 * 1024 }, (request, reply) => safe(reply, hub => {
    if (typeof request.body?.id !== "string" || typeof request.body.failed !== "boolean") throw new BrowserSessionError("Invalid browser result.");
    hub.result(request.params.id, token(request.headers), request.body.id, request.body.value, request.body.failed, request.body.reinspect === true);
    return { ok: true };
  }));
  app.post<{ Params: { id: string }; Body: { reason?: "offline" | "stopped" } }>("/api/local-browser/connections/:id/detached", (request, reply) => safe(reply, hub => {
    const reason = request.body?.reason;
    if (reason !== undefined && reason !== "offline" && reason !== "stopped") throw new BrowserSessionError("Invalid Chrome disconnect reason.");
    hub.detached(request.params.id, token(request.headers), reason);
    return { ok: true };
  }));
}
