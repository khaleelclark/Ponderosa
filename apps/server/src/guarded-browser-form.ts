import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeJsonAtomic, lstatSync, readFileSync } from "@ponderosa/native-host/fs";
import { chatBrowserOwnerId, type BrowserSessionDto } from "@ponderosa/core";
import type { FastifyInstance } from "fastify";
import { guardedAttemptConsumer, guardedFixtureScope, readGuardedFixtureAttempt } from "./guarded-browser-fixture.js";
import { managedBrowserDisabled } from "./browser-security.js";
import { BrowserSessionError, type BrowserSessionManager, type BrowserScope } from "./browser-session-manager.js";
import { formHash, formId, formObject, parseRuntimeFormMapping, parseRuntimeFormPacket, runtimeFormAvailable,
  runtimeFormEnrollment, runtimeFormJson, runtimeFormMultipart, runtimeFormRequest, runtimeFormTarget, type RuntimeFormPacket } from "./runtime-form-contract.js";

import { enrollmentAuthorityMatches, inspectRuntimeForm } from "./runtime-form-enrollment.js";

import { guardedHttpsAvailable } from "./runtime-form-https.js";

const directory = "guarded-form-attempts";
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
type Owner = { projectId: string; chatId: string; agentId: string; decisionId: string };
type VerifyApproval = (owner: Owner, packet: RuntimeFormPacket, packetHash: string) => Promise<(() => boolean) | undefined>;

export function registerGuardedFormRoute(app: FastifyInstance, dataDir: string, manager: BrowserSessionManager,
  resolveScope: (agent: string, run: string, chat: string, discovery: boolean) => BrowserScope | undefined,
  verifyApproval: VerifyApproval,
  claimBrowser?: (scope: BrowserScope, session: BrowserSessionDto) => Promise<BrowserSessionDto>,
): void {
  const scopePin = guardedFixtureScope();
  const tokenHash = process.env.PONDEROSA_GUARDED_FIXTURE_TOKEN_SHA256;
  if (!scopePin || !tokenHash || !formHash.test(tokenHash) || !runtimeFormAvailable()) return;
  const { projectId, chatId, agentId } = scopePin;
  const expectedToken = Buffer.from(tokenHash, "hex");
  const consume = guardedAttemptConsumer(dataDir, directory);
  const pending = new Set<string>();
  let openingBrowser = false;
  const isLoopback = (request: import("fastify").FastifyRequest) => request.raw.socket.remoteAddress === "127.0.0.1" &&
    request.headers.host === `127.0.0.1:${request.raw.socket.localPort}`;
  app.post("/internal/guarded-browser-form-admission", async (request, reply) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(request.headers.authorization ?? "")?.[1];
    if (!isLoopback(request) || !token) return reply.code(404).send();
    if (manager.managedBrowserEnabled === false) return reply.code(503).send(managedBrowserDisabled);
    const admitted = manager.admitRuntimeFormPreparation({ agentId: chatBrowserOwnerId(chatId), projectId, runId: "", conversationId: chatId }, token);
    const scope = admitted && resolveScope(agentId, admitted.runId, chatId, admitted.opening);
    if (!scope || scope.projectId !== projectId || scope.conversationId !== chatId ||
        scope.actorAgentId !== agentId || scope.actorRunId !== admitted.runId) return reply.code(404).send();
    return reply.code(204).header("Cache-Control", "no-store").send();
  });
  app.post<{ Body: unknown }>("/internal/guarded-browser-form", {
    bodyLimit: 32 * 1024,
    onRequest: async (request, reply) => {
      const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/u.exec(request.headers.authorization ?? "")?.[1];
      if (!isLoopback(request) || !token ||
          !timingSafeEqual(createHash("sha256").update(token).digest(), expectedToken)) {
        return reply.code(404).send({ status: "blocked" });
      }
      reply.header("Cache-Control", "no-store");
    },
  }, async (request, reply) => {
    const body = formObject(request.body);
    if (manager.managedBrowserEnabled === false && body?.kind !== "read_attempt" && body?.kind !== "close") {
      return reply.code(503).send(managedBrowserDisabled);
    }
    const hold = (reason: string) => ({ status: "blocked", reason });
    if (!body || body.agentId !== agentId || body.conversationId !== chatId) return hold("wrong_browser_owner");
    if (body.kind === "capabilities") return { preparation: "runtime-form-v1", scope: "disposable-origin-allowlist",
      release: "one-shot-multipart", releaseEncodings: ["multipart", "json"],
      jsonValueSources: ["radio-label", "document-reference"], uploadEncodings: ["multipart", "raw"],
      approvedPacketReplacement: "exact-pre-dispatch",
      ...(runtimeFormEnrollment() && { enrollment: "scoped-native-multipart-v1" }),
      ...(guardedHttpsAvailable() && { httpsEnrollment: "pinned-static-multipart-v1" }), liveEmployerForms: false };
    const runId = body.runId;
    const scopedRun = (discovery = false) => {
      const scope = typeof runId === "string" && formId.test(runId) && resolveScope(agentId, runId, chatId, discovery);
      return scope && scope.projectId === projectId && scope.actorAgentId === agentId && scope.actorRunId === runId &&
        scope.conversationId === chatId ? scope : undefined;
    };
    if (body.kind === "inspect") {
      const { applicationId, listingId, entryUrl } = body;
      if (!runtimeFormEnrollment() || typeof runId !== "string" || !scopedRun(true) ||
          typeof applicationId !== "string" || !formId.test(applicationId) ||
          typeof listingId !== "string" || !formId.test(listingId) || typeof entryUrl !== "string") {
        return hold("scoped_enrollment_required");
      }
      try {
        return await inspectRuntimeForm({ projectId, chatId, agentId, runId, applicationId, listingId, entryUrl },
          () => Boolean(scopedRun(true)));
      } catch {
        return hold("native_multipart_form_unverified");
      }
    }
    const packet = parseRuntimeFormPacket(body.packet);
    if (!packet || JSON.stringify(packet).length > 28 * 1024) return hold("unsupported_packet_or_network_manifest");
    const packetHash = sha(packet);
    // Durable across a Run, browser replacement and approval replay. Revision
    // changes do not reopen an application after any possible dispatch.
    const attemptId = sha([projectId, chatId, agentId, packet.applicationId]);
    const prior = () => readGuardedFixtureAttempt(dataDir, attemptId, directory);
    const receiptPath = path.join(dataDir, directory, `${attemptId}.receipt.json`);
    const evidence = () => {
      const fence = prior();
      if (fence !== undefined) {
        if (fence === packetHash) {
          const stat = lstatSync(receiptPath, { throwIfNoEntry: false });
          if (stat?.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
              !(stat.mode & 0o077) && stat.size <= 2048) {
            const receipt = formObject(JSON.parse(readFileSync(receiptPath, "utf8")));
            if (receipt?.attemptId === attemptId && receipt.packetHash === packetHash) return receipt;
          }
        }
        return { status: "released_or_unknown", attemptId };
      }
      return pending.has(attemptId) ? { status: "pending", attemptId } : { status: "not_released", attemptId };
    };
    if (body.kind === "read_attempt") {
      try { return evidence(); } catch { return { status: "released_or_unknown", attemptId }; }
    }
    if (typeof runId !== "string" || !formId.test(runId)) return hold("active_run_required");
    const opening = body.kind === "open";
    const replace = opening ? formObject(body.replace) : undefined;
    if (opening && body.replace !== undefined && (typeof replace?.sessionId !== "string" || !uuid.test(replace.sessionId) ||
        !Number.isSafeInteger(replace.controlEpoch) || Number(replace.controlEpoch) < 1)) {
      return hold("exact_browser_epoch_required");
    }
    const replacement = replace && { sessionId: replace.sessionId as string, controlEpoch: Number(replace.controlEpoch) };
    if (opening && openingBrowser) return { status: "pending", attemptId };
    if (opening) openingBrowser = true;
    const enrollment = packet.network.enrollment && { projectId, chatId, agentId, runId,
      applicationId: packet.applicationId, listingId: packet.network.enrollment.listingId, entryUrl: packet.network.entry };
    let ownsRelease = false;
    let claimStarted = false;
    try {
      if (body.kind === "release" && prior() !== undefined) return evidence();
      const scope = scopedRun(opening || body.kind === "close");
      if (!scope) return hold("active_browser_grant_required");
      if (body.kind === "close") {
        if (typeof body.sessionId !== "string" || !uuid.test(body.sessionId) ||
            !Number.isSafeInteger(body.controlEpoch)) return hold("exact_browser_epoch_required");
        await manager.closeRuntimeForm(scope, { sessionId: body.sessionId, controlEpoch: Number(body.controlEpoch) }, packetHash);
        return { status: "closed" };
      }
      if (body.kind === "release") {
        if (pending.has(attemptId)) return { status: "pending", attemptId };
        pending.add(attemptId);
        ownsRelease = true;
      }
      if (prior() !== undefined || (replacement && pending.has(attemptId))) return evidence();
      const approved = await verifyApproval({ projectId, chatId, agentId, decisionId: packet.decisionId }, packet, packetHash);
      const recheck = () => Boolean(approved?.() && scopedRun(opening));
      if (!recheck()) return hold("native_approval_or_run_changed");
      if (opening) {
        if (enrollment) {
          const observation = await inspectRuntimeForm(enrollment, recheck);
          if (observation.status !== "proposed_for_review" || !isDeepStrictEqual(observation.network, packet.network)) {
            return hold("reviewed_form_enrollment_changed");
          }
        }
        const canOpen = replacement
          ? () => recheck() && !pending.has(attemptId) && prior() === undefined
          : recheck;
        if (replacement && (prior() !== undefined || pending.has(attemptId))) return evidence();
        let session = await manager.openRuntimeForm(scope, packet, packetHash, canOpen, {
          url: `http://127.0.0.1:${request.raw.socket.localPort}/internal/guarded-browser-form-admission`,
          token: randomBytes(32).toString("base64url"),
        }, approved!, replacement);
        if (claimBrowser) session = await claimBrowser(scope, session);
        return { status: "open", sessionId: session.id, controlEpoch: session.controlEpoch, pageId: session.activePageId };
      }
      if (typeof body.sessionId !== "string" || !uuid.test(body.sessionId) ||
          !Number.isSafeInteger(body.controlEpoch)) return hold("exact_browser_epoch_required");
      const owner = { sessionId: body.sessionId, controlEpoch: Number(body.controlEpoch) };
      if (body.kind === "state") return await manager.runtimeFormAction(scope, owner, packetHash, async driver =>
        driver.runtimeFormState?.() ?? hold("guarded_broker_required"));
      if (body.kind === "attach") {
        const selector = body.selector;
        if (typeof selector !== "string" || !selector.trim() || selector.length > 500) return hold("exact_file_input_required");
        return await manager.runtimeFormAction(scope, owner, packetHash, async driver =>
          driver.runtimeFormAttach?.(selector) ?? hold("guarded_broker_required"));
      }
      if (body.kind === "bind") {
        const mapping = parseRuntimeFormMapping(body.mapping, packet);
        if (!mapping) return hold("mapping_does_not_cover_the_reviewed_packet");
        return await manager.bindRuntimeForm(scope, owner, packetHash, mapping) ?? hold("guarded_broker_required");
      }
      const binding = formObject(body.binding);
      if (body.kind !== "release" || typeof binding?.id !== "string" || !uuid.test(binding.id) ||
          typeof binding.pageId !== "string" || !uuid.test(binding.pageId)) return hold("exact_form_binding_required");
      return await manager.verifyRuntimeForm(scope, owner, packetHash, { id: binding.id, pageId: binding.pageId },
        async ({ mapping, uploadReceipt, evidence: jsonEvidence, artifact }, check) => {
          const fields = Object.fromEntries(Object.entries(mapping.parts ?? {}).map(([id, name]) => [name, packet.answers[id]!]));
          const upload = packet.network.upload;
          if (upload) {
            if (!uploadReceipt) return hold("approved_upload_unverified");
            fields[upload.finalPart] = uploadReceipt;
          }
          const bytes = Buffer.from(artifact.base64, "base64");
          if (createHash("sha256").update(bytes).digest("hex") !== packet.artifact.sha256) return hold("reviewed_attachment_changed");
          const form = packet.network.jsonRelease
            ? runtimeFormJson(packet, uploadReceipt!, jsonEvidence)
            : await runtimeFormMultipart(fields, mapping.filePart ? { ...artifact, bytes, part: mapping.filePart } : undefined);
          const fresh = await verifyApproval({ projectId, chatId, agentId, decisionId: packet.decisionId }, packet, packetHash);
          if (enrollment && !await enrollmentAuthorityMatches(enrollment, packet.network)) {
            return hold("reviewed_form_enrollment_changed");
          }
          const target = await runtimeFormTarget(packet.network.destination, packet.network.enrollment?.address);
          check();
          if (!fresh?.() || !recheck()) return hold("native_approval_or_run_changed");
          claimStarted = true;
          if (!consume(attemptId, packetHash)) return evidence();
          const result = await runtimeFormRequest(target, form, undefined, { attemptId, reviewHash: packet.reviewHash });
          const acceptance = packet.network.acceptance;
          if (acceptance && result.status === acceptance.status && /^application\/json(?:\s*;|$)/iu.test(result.contentType ?? "")) {
            const receipt = formObject(JSON.parse(result.body.toString("utf8")))?.[acceptance.receiptProperty];
            if (typeof receipt === "string" && formId.test(receipt)) {
              const observed = { status: "acceptance_observed", attemptId, packetHash, receipt, httpStatus: result.status };
              writeJsonAtomic(receiptPath, observed);
              return observed;
            }
          }
          return { status: "released_or_unknown", attemptId, httpStatus: result.status };
        });
    } catch (error) {
      if (claimStarted) return { status: "released_or_unknown", attemptId };
      if (error instanceof BrowserSessionError && error.code === "guarded_form_replacement_conflict") {
        return hold(error.code);
      }
      if (error instanceof Error && error.message.startsWith("The page did not allow the final form request.")) {
        return { status: "blocked", code: "user_check_required", reason: error.message };
      }
      if (error instanceof Error && error.message === "The reviewed suggestion could not be verified.") {
        return { status: "blocked", code: "reviewed_suggestion_unverified", reason: error.message };
      }
      if (error instanceof Error && error.message.startsWith("The scripted application request did not match")) {
        return { status: "blocked", code: "scripted_release_payload_unverified", reason: error.message };
      }
      if (error instanceof Error && /Form values, required controls|reviewed file input|approved upload receipt|bound document, form/.test(error.message)) {
        return hold(error.message);
      }
      return hold("guarded_session_or_form_unavailable");
    } finally {
      if (ownsRelease) pending.delete(attemptId);
      if (opening) openingBrowser = false;
    }
  });
}
