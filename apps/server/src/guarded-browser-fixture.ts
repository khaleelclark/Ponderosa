import { managedBrowserDisabled } from "./browser-security.js";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, writeJsonAtomic } from "@ponderosa/native-host/fs";
import path from "node:path";
import type { BrowserScope, BrowserSessionManager } from "./browser-session-manager.js";

const id = /^[a-zA-Z0-9_-]{1,120}$/u;
const hex = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
export const FIXTURE_ARTIFACT_LIMIT = 64 * 1024;

export function guardedFixtureOrigin(value: string | undefined): string | undefined {
  return value && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/u.test(value) &&
    Number(value.split(":").at(-1)) <= 65535 ? value : undefined;
}

export function guardedFixtureScope() {
  const [projectId, chatId, agentId, extraScope] = process.env.PONDEROSA_GUARDED_FIXTURE_SCOPE?.split(":") ?? [];
  if (!projectId || !chatId || !agentId || extraScope !== undefined ||
      ![projectId, chatId, agentId].every(part => id.test(part))) return;
  return { projectId, chatId, agentId };
}

export function isGuardedFixtureOpen(scope: BrowserScope, url: string | undefined): boolean {
  const allowed = guardedFixtureScope();
  const origin = guardedFixtureOrigin(process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN);
  return Boolean(allowed && origin && hex.test(process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256 ?? "") &&
    process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT === "native" && scope.projectId === allowed.projectId &&
    scope.owner?.kind === "chat" && scope.owner.conversationId === allowed.chatId &&
    url?.startsWith(origin + "/postings/") && id.test(url.slice((origin + "/postings/").length)));
}

export interface GuardedFixtureTarget {
  postingUrl: string;
  destination: string;
  postingId: string;
  transport?: "native";
}

export interface GuardedFixtureBinding {
  id: string;
  pageId: string;
}

export interface GuardedFixtureDispatch extends GuardedFixtureTarget {
  binding: GuardedFixtureBinding;
  attemptId: string;
  packetSha256: string;
  fields: Record<string, string>;
  artifact: { sha256: string; base64: string };
  prepareOnly?: true;
}

export type GuardedFixtureResult =
  | { status: "blocked" | "uncertain" | "prepared" }
  | { status: "observed"; evidenceId: string; fixtureReceiptId: string; attemptId: string; packetSha256: string; postingId: string };

function readFixtureObservation(filename: string, attemptId: string, packetSha256: string, postingId: string): GuardedFixtureResult | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) ||
        stat.nlink !== 1 || stat.size > 1024) return undefined;
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (data?.status !== "observed" || typeof data.evidenceId !== "string" || !uuid.test(data.evidenceId) ||
        typeof data.fixtureReceiptId !== "string" || !uuid.test(data.fixtureReceiptId) ||
        data.attemptId !== attemptId || data.packetSha256 !== packetSha256 || data.postingId !== postingId) return undefined;
    return { status: "observed", evidenceId: data.evidenceId, fixtureReceiptId: data.fixtureReceiptId, attemptId, packetSha256, postingId };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function readGuardedFixtureAttempt(dataDir: string, attemptId: string, directoryName = "guarded-browser-attempts"): string | undefined {
  if (!hex.test(attemptId)) return undefined;
  const attempts = path.join(dataDir, directoryName);
  const directory = lstatSync(attempts, { throwIfNoEntry: false });
  if (!directory) return undefined;
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) {
    throw new Error("Invalid guarded attempt directory.");
  }
  const filename = path.join(attempts, attemptId);
  if (!lstatSync(filename, { throwIfNoEntry: false })) return undefined;
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size !== 64) return "";
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export function guardedAttemptConsumer(dataDir: string, directoryName = "guarded-browser-attempts"): (attemptId: string, packetSha256: string) => boolean {
  const attempts = path.join(dataDir, directoryName);
  const ensureAttempts = () => {
    mkdirSync(attempts, { mode: 0o700, recursive: true });
    const stat = lstatSync(attempts);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Invalid guarded attempt directory.");
  };
  const syncDirectory = (directory: string) => {
    const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  return (attemptId: string, packetSha256: string): boolean => {
    ensureAttempts();
    let fd: number;
    try { fd = openSync(path.join(attempts, attemptId), "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try { writeFileSync(fd, packetSha256); fsyncSync(fd); }
    finally { closeSync(fd); }
    syncDirectory(attempts);
    syncDirectory(`${dataDir}/.`);
    return true;
  };
}

export function registerGuardedFixtureRoute(
  app: FastifyInstance,
  dataDir: string,
  manager: BrowserSessionManager,
  resolveScope: (agentId: string, runId: string, conversationId: string, discovery: boolean) => BrowserScope | undefined,
): void {
  const origin = guardedFixtureOrigin(process.env.PONDEROSA_GUARDED_FIXTURE_ORIGIN);
  const tokenHash = process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
  const allowed = guardedFixtureScope();
  if (process.platform !== "linux" || !origin || !tokenHash || !hex.test(tokenHash) || !allowed) return;
  const { projectId, chatId, agentId } = allowed;
  const expectedToken = Buffer.from(tokenHash, "hex");
  const attempts = path.join(dataDir, "guarded-browser-attempts");
  const consume = guardedAttemptConsumer(dataDir);
  app.post<{ Body: unknown }>("/internal/guarded-browser-fixture", {
    bodyLimit: 24 * 1024,
    onRequest: async (request, reply) => {
      const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/u.exec(request.headers.authorization ?? "")?.[1];
      if (request.raw.socket.remoteAddress !== "127.0.0.1" ||
          request.headers.host !== `127.0.0.1:${request.raw.socket.localPort}` || !bearer ||
          !timingSafeEqual(createHash("sha256").update(bearer).digest(), expectedToken)) {
        return reply.code(404).send({ status: "blocked" });
      }
    },
  }, async (request, reply) => {
    const body = request.body as Record<string, unknown> | null;
    if (manager.managedBrowserEnabled === false && body?.kind !== "read_attempt" && body?.kind !== "close") {
      return reply.code(503).send(managedBrowserDisabled);
    }
    if (!body || !["capabilities", "bind", "prepare", "submit", "read_attempt", "close"].includes(body.kind as string) ||
        ![body.agentId, body.runId, body.conversationId].every(value => typeof value === "string" && id.test(value))) {
      return reply.code(400).send({ status: "blocked" });
    }
    let claimStarted = false;
    try {
      if (body.agentId !== agentId || body.conversationId !== chatId) {
        return reply.code(409).send({ status: "blocked" });
      }
      const scope = resolveScope(agentId, body.runId as string, chatId, body.kind === "capabilities");
      if (!scope || scope.projectId !== projectId || scope.conversationId !== chatId ||
          scope.actorAgentId !== agentId || scope.actorRunId !== body.runId) {
        return reply.code(409).send({ status: "blocked" });
      }
      const native = process.env.PONDEROSA_GUARDED_FIXTURE_TRANSPORT === "native";
      if (body.kind === "capabilities") return {
        preparation: native ? "guarded-loopback-preparation-v1" : "unsupported",
        scope: "disposable-loopback-static-multipart",
        liveEmployerForms: false,
        attemptEvidence: "guarded-fixture-attempt-v1",
      };
      if (typeof body.postingId !== "string" || !id.test(body.postingId) ||
          typeof body.sessionId !== "string" || !uuid.test(body.sessionId) ||
          !Number.isSafeInteger(body.controlEpoch) || Number(body.controlEpoch) < 1) {
        return reply.code(400).send({ status: "blocked" });
      }
      const owner = { sessionId: body.sessionId, controlEpoch: body.controlEpoch as number };
      const { postingId } = body;
      const target: GuardedFixtureTarget = { postingId, postingUrl: `${origin}/postings/${postingId}`, destination: `${origin}/postings/${postingId}/submit`,
        ...(native ? { transport: "native" } : {}) };
      if (body.kind === "bind") return await manager.bindGuardedFixture(scope, owner, target) ?? reply.code(409).send({ status: "blocked" });
      if (body.kind === "close") {
        const session = manager.get(scope.agentId);
        if (!session || session.id !== owner.sessionId || session.controlEpoch !== owner.controlEpoch ||
            session.controlOwner !== "agent" || session.location !== "hosted" || session.profileMode !== "disposable" ||
            session.privateSignIn || !session.pages.some(page => page.id === session.activePageId &&
              (page.url === target.postingUrl || page.url === "about:blank"))) {
          return reply.code(409).send({ status: "blocked" });
        }
        await manager.close(scope);
        return { status: "closed" };
      }
      const prepareOnly = body.kind === "prepare";
      if (prepareOnly && target.transport !== "native") return reply.code(409).send({ status: "blocked" });
      const binding = body.binding as Partial<GuardedFixtureBinding> | undefined;
      const fields = body.fields;
      if (!binding || typeof binding.id !== "string" || !uuid.test(binding.id) ||
          typeof binding.pageId !== "string" || !uuid.test(binding.pageId) ||
          typeof body.attemptId !== "string" || !hex.test(body.attemptId) ||
          !Number.isSafeInteger(body.revision) || Number(body.revision) < 1 ||
          typeof body.artifactId !== "string" || !id.test(body.artifactId) || typeof body.artifactSha256 !== "string" || !hex.test(body.artifactSha256) ||
          typeof body.packetSha256 !== "string" || !hex.test(body.packetSha256) || !fields || typeof fields !== "object" || Array.isArray(fields)) {
        return reply.code(400).send({ status: "blocked" });
      }
      const entries = Object.entries(fields);
      if (!entries.length || entries.length > 16 || entries.some(([key, value]) => !id.test(key) ||
          (target.transport === "native" && ["artifact", "attemptId", "packetSha256", "postingId"].includes(key)) || typeof value !== "string" || value.length > 1024)) {
        return reply.code(400).send({ status: "blocked" });
      }
      const normalizedFields = Object.fromEntries(entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) as Record<string, string>;
      const packet = {
        attemptId: body.attemptId, projectId: scope.projectId, agentId: body.agentId, runId: body.runId, conversationId: body.conversationId,
        sessionId: owner.sessionId, controlEpoch: owner.controlEpoch, bindingId: binding.id, pageId: binding.pageId,
        ...target, revision: body.revision, fields: normalizedFields, artifactId: body.artifactId, artifactSha256: body.artifactSha256,
      };
      if (createHash("sha256").update(JSON.stringify(packet)).digest("hex") !== body.packetSha256) {
        return reply.code(409).send({ status: "blocked" });
      }
      const { attemptId, packetSha256 } = body;
      const prior = readGuardedFixtureAttempt(dataDir, attemptId);
      if (body.kind === "read_attempt") {
        if (prior === undefined) return { status: "unfenced" };
        if (hex.test(prior) && prior !== packetSha256) return reply.code(409).send({ status: "blocked" });
        const observation = prior === packetSha256
          ? readFixtureObservation(path.join(attempts, `${attemptId}.observed.json`), attemptId, packetSha256, postingId)
          : undefined;
        return { status: "fenced", ...(observation && { observation }) };
      }
      if (prior !== undefined) return { status: !hex.test(prior) || prior === packetSha256 ? "uncertain" : "blocked" };
      const result = await manager.submitGuardedFixture(scope, owner, {
        ...target, binding: { id: binding.id, pageId: binding.pageId }, attemptId,
        packetSha256, fields: normalizedFields, artifactId: body.artifactId, artifactSha256: body.artifactSha256,
        ...(prepareOnly && { prepareOnly: true as const }),
      }, () => {
        claimStarted = true;
        return consume(attemptId, packetSha256);
      });
      if (result.status === "blocked" && (claimStarted || readGuardedFixtureAttempt(dataDir, attemptId) === packetSha256)) {
        return { status: "uncertain" };
      }
      if (result.status === "observed") {
        try { writeJsonAtomic(path.join(attempts, `${attemptId}.observed.json`), result); }
        catch { return { status: "uncertain" }; }
      }
      return result;
    } catch {
      if (claimStarted) return { status: "uncertain" };
      return reply.code(409).send({ status: "blocked" });
    }
  });
}
