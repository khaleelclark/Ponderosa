import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { writeJsonAtomic } from "@ponderosa/native-host/fs";
import type { FastifyInstance } from "fastify";
import type { BrowserScope, BrowserSessionManager } from "./browser-session-manager.js";
import { guardedAttemptConsumer, readGuardedFixtureAttempt, type GuardedFixtureBinding } from "./guarded-browser-fixture.js";

const id = /^[a-zA-Z0-9_-]{1,120}$/u;
const sha256 = /^[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface HostedSubmitPlan {
  url: string;
  container: string;
  submit: string;
  fields: Array<{ selector: string; value: string; checked?: boolean }>;
  artifact: { selector: string; id: string; sha256: string };
  ready?: string;
}

export interface HostedSubmitDispatch {
  binding: GuardedFixtureBinding;
  attemptId: string;
  packetSha256: string;
  expiresAt: number;
  plan: HostedSubmitPlan;
  file: { name: string; size: number; mediaType: string };
}

export type HostedSubmitResult = { status: "blocked" | "uncertain" | "dispatched" };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function selector(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 500;
}

function parsePlan(value: unknown): HostedSubmitPlan | undefined {
  const p = object(value), artifact = object(p?.artifact);
  if (!p || !artifact || typeof p.url !== "string" || p.url.length > 4096 ||
      !selector(p.container) || !selector(p.submit) || (p.ready !== undefined && !selector(p.ready)) ||
      !selector(artifact.selector) || typeof artifact.id !== "string" || !id.test(artifact.id) ||
      typeof artifact.sha256 !== "string" || !sha256.test(artifact.sha256) ||
      !Array.isArray(p.fields) || p.fields.length > 50) return;
  const url = new URL(p.url);
  if (url.href !== p.url || url.username || url.password ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) return;
  const fields: HostedSubmitPlan["fields"] = [];
  for (const value of p.fields) {
    const field = object(value);
    if (!field || !selector(field.selector) || typeof field.value !== "string" || field.value.length > 8000 ||
        (field.checked !== undefined && typeof field.checked !== "boolean")) return;
    fields.push({ selector: field.selector, value: field.value, ...(field.checked === undefined ? {} : { checked: field.checked }) });
  }
  return { url: p.url, container: p.container, submit: p.submit, fields,
    artifact: { selector: artifact.selector, id: artifact.id, sha256: artifact.sha256 },
    ...(p.ready === undefined ? {} : { ready: p.ready }) };
}

export function registerGuardedHostedSubmit(
  app: FastifyInstance,
  dataDir: string,
  manager: BrowserSessionManager,
  resolveScope: (agentId: string, runId: string, conversationId: string) => BrowserScope | undefined,
): void {
  const tokenHash = process.env.PONDEROSA_GUARDED_HOSTED_SUBMIT_TOKEN_SHA256;
  if (!tokenHash || !sha256.test(tokenHash)) return;
  const expectedToken = Buffer.from(tokenHash, "hex");
  const consume = guardedAttemptConsumer(dataDir);
  app.post<{ Body: unknown }>("/internal/guarded-hosted-submit", {
    bodyLimit: 64 * 1024,
    onRequest: async (request, reply) => {
      const bearer = /^Bearer ([A-Za-z0-9_-]{43,128})$/u.exec(request.headers.authorization ?? "")?.[1];
      if (request.raw.socket.remoteAddress !== "127.0.0.1" ||
          request.headers.host !== `127.0.0.1:${request.raw.socket.localPort}` || !bearer ||
          !timingSafeEqual(createHash("sha256").update(bearer).digest(), expectedToken)) {
        return reply.code(404).send({ status: "blocked" });
      }
    },
  }, async (request, reply) => {
    const body = object(request.body);
    if (!body || (body.kind !== "bind" && body.kind !== "submit") ||
        typeof body.agentId !== "string" || !id.test(body.agentId) ||
        typeof body.runId !== "string" || !id.test(body.runId) ||
        typeof body.conversationId !== "string" || !id.test(body.conversationId) ||
        typeof body.sessionId !== "string" || !uuid.test(body.sessionId) ||
        typeof body.controlEpoch !== "number" || !Number.isSafeInteger(body.controlEpoch) || body.controlEpoch < 1) {
      return reply.code(400).send({ status: "blocked" });
    }
    let claimStarted = false;
    try {
      if (body.kind === "submit" && typeof body.attemptId === "string" && sha256.test(body.attemptId) &&
          readGuardedFixtureAttempt(dataDir, body.attemptId) !== undefined) return { status: "uncertain" };
      const owner = { sessionId: body.sessionId, controlEpoch: body.controlEpoch };
      const plan = parsePlan(body.plan);
      const scope = resolveScope(body.agentId, body.runId, body.conversationId);
      if (!scope || !plan) return reply.code(409).send({ status: "blocked" });
      if (body.kind === "bind") return await manager.bindGuardedHostedSubmit(scope, owner, plan) ?? reply.code(409).send({ status: "blocked" });
      const binding = object(body.binding);
      const { attemptId, approvalSha256, expiresAt } = body;
      if (!binding || typeof binding.id !== "string" || !uuid.test(binding.id) ||
          typeof binding.pageId !== "string" || !uuid.test(binding.pageId) ||
          typeof attemptId !== "string" || !sha256.test(attemptId) ||
          typeof approvalSha256 !== "string" || !sha256.test(approvalSha256) ||
          typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
        return reply.code(400).send({ status: "blocked" });
      }
      const packet = { v: "hosted-submit-v1", projectId: scope.projectId, agentId: body.agentId, runId: body.runId,
        conversationId: body.conversationId, ...owner, binding: { id: binding.id, pageId: binding.pageId },
        attemptId, approvalSha256, expiresAt, plan };
      const packetSha256 = digest(packet);
      const result = await manager.submitGuardedHosted(scope, owner, { ...packet, packetSha256 }, () => {
        if (!resolveScope(packet.agentId, packet.runId, packet.conversationId)) return false;
        claimStarted = true;
        return consume(attemptId, packetSha256);
      });
      if (result.status !== "dispatched") return claimStarted || readGuardedFixtureAttempt(dataDir, attemptId) !== undefined ? { status: "uncertain" } : result;
      const evidence = { status: "dispatched", attemptId, packetSha256 };
      writeJsonAtomic(path.join(dataDir, "guarded-browser-attempts", `${attemptId}.observed.json`), evidence);
      return evidence;
    } catch {
      return claimStarted ? { status: "uncertain" } : reply.code(409).send({ status: "blocked" });
    }
  });
}
