import { Readable } from "node:stream";
import type { AgentStore } from "@ponderosa/agents";
import { speakableCallText, speakableMessageText, speechPhrases, type VoiceReplyStatus } from "@ponderosa/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PocketBusy, PocketVoice } from "../pocket-voice.js";
import { requestProduct, resourceInProduct } from "../product-scope.js";

const preview = "Hello. This is Bria, the Pocket voice for your calls and messages.";
type ReadSource = { kind: "message"; conversationId: string; messageId: string; agentId?: string; collaboration?: boolean; fromPhrase?: number };
type CallSource = { kind: "call"; conversationId: string; messageId: string; agentId: string; runId: string; text: string; purpose: "answer" | "acknowledgement" };
type SpeechSource = ({ kind: "preview" } | ReadSource | CallSource) & { playbackId?: string; sequence?: number };

export function registerPocketSpeechRoutes(app: FastifyInstance, store: AgentStore,
  callStatus: (request: FastifyRequest, conversationId: string, messageId: string, agentId: string) => Promise<VoiceReplyStatus | undefined>,
  voice = new PocketVoice()): void {
  let streams = 0;
  type CallPlayback = { scope: string; next: number; expires: number; open: boolean; cursor: number; purpose?: CallSource["purpose"] };
  const calls = new Map<string, CallPlayback>();
  const active = new Set<AbortController>();
  app.addHook("preClose", async () => {
    for (const controller of active) controller.abort();
    await voice.close();
  });
  app.get("/api/speech/pocket", async (_request, reply) => {
    const status = voice.status;
    return reply.header("Cache-Control", "no-store").send({ available: status.state === "ready", status });
  });
  app.post("/api/speech/pocket/warm", async (_request, reply) => {
    try { await voice.verify(); await voice.warm(); return reply.code(204).send(); }
    catch { return reply.code(503).send({ error: "Pocket voice is unavailable." }); }
  });

  app.post<{ Body: SpeechSource }>("/api/speech/pocket/play", { bodyLimit: 8192 }, async (request, reply) => {
    const source = request.body;
    if (!source || !["preview", "message", "call"].includes(source.kind)) return reply.code(400).send({ error: "Invalid speech source." });
    if (source.kind !== "preview" && (![source.conversationId, source.messageId].every(id => typeof id === "string" && id.length > 0 && id.length <= 160) ||
        (source.agentId !== undefined && (typeof source.agentId !== "string" || !source.agentId || source.agentId.length > 160))))
      return reply.code(400).send({ error: "Invalid speech source." });
    if (source.kind === "call" && (!source.agentId || typeof source.runId !== "string" ||
        typeof source.text !== "string" || !source.text.trim() || source.text.length > 300 ||
        !["answer", "acknowledgement"].includes(source.purpose))) return reply.code(400).send({ error: "Invalid call phrase." });
    if (source.kind === "message" && source.fromPhrase !== undefined &&
        (!Number.isSafeInteger(source.fromPhrase) || source.fromPhrase < 0 || source.fromPhrase > 4000))
      return reply.code(400).send({ error: "Invalid speech position." });

    const product = requestProduct(request);
    const callScope = source.kind === "call"
      ? JSON.stringify([product, source.conversationId, source.messageId, source.agentId, source.runId]) : undefined;
    const callCandidate = source.kind === "call" && typeof source.playbackId === "string"
      ? calls.get(source.playbackId) : undefined;
    const priorOffset = callCandidate?.scope === callScope && callCandidate?.purpose === (source.kind === "call" && source.purpose)
      ? callCandidate?.cursor ?? 0 : 0;
    let phraseEnd: number | undefined;
    const visible = async () => {
      if (source.kind === "preview") return preview;
      if (!resourceInProduct(store, "conversation", source.conversationId, product) ||
          (source.agentId && !resourceInProduct(store, "agent", source.agentId, product))) return;
      const projected = (id: string) => {
        const message = source.agentId ? store.getProjectedAgentMessageById(source.agentId, id)
          : store.getProjectedConversationMessageById(source.conversationId,
              source.kind === "message" && source.collaboration ? "collaboration" : "main", id);
        if (!message || message.conversationId !== source.conversationId ||
            (message.role !== "assistant" && !message.authorAgentId)) return;
        return message;
      };
      if (source.kind === "message") {
        const message = projected(source.messageId);
        if (!message) return;
        const visibleText = message.document
          ? message.text.replace(/^(?:Full response|Full message):\s*ponderosa:\/\/artifact\/\S+\s*$/iu, "") : message.text;
        const text = message.communicationIntent === "broadcast"
          ? (visibleText.match(/^\s*#broadcast(?:[.,!?;:]?\s+)(\S[\s\S]*)$/iu)?.[1] ?? visibleText) : visibleText;
        return speakableMessageText(text);
      }
      const status = await callStatus(request, source.conversationId, source.messageId, source.agentId);
      if (!status || status.runId !== source.runId || !["valid", "disabled"].includes(status.memoryExposure?.state ?? "") ||
          ["failed", "cancelled", "outcome_unknown"].includes(status.runStatus ?? "")) return;
      const snapshot = status.reply;
      const draft = snapshot?.presentation === "voice" && snapshot.state !== "failed" &&
        snapshot.runId === source.runId && (snapshot.purpose ?? "answer") === source.purpose ? snapshot.text : undefined;
      const message = source.purpose === "answer" && status.canonicalReplyEventId ? projected(status.canonicalReplyEventId) : undefined;
      const canonical = message && !message.document && message.communicationIntent === "user_dm" &&
        message.authorAgentId === source.agentId && "executionId" in message && message.executionId === source.runId
        ? message.text : undefined;
      if (status.canonicalReplyEventId && source.purpose === "answer" && !canonical) return;
      const authorized = canonical ?? draft;
      if (!authorized || (callCandidate?.purpose === "answer" && source.purpose === "acknowledgement")) return;
      const phrase = source.text.trim();
      const normalized = ` ${speakableCallText(authorized)} `;
      const offset = normalized.indexOf(` ${phrase} `, priorOffset);
      if (offset < 0 || (phraseEnd !== undefined && offset + phrase.length + 1 !== phraseEnd)) return;
      phraseEnd = offset + phrase.length + 1;
      return phrase;
    };

    const text = await visible();
    if (!text || text.length > 128_000) return reply.code(404).send({ error: "Speech source is unavailable." });
    if (!voice.available) return reply.code(503).send({ error: "Pocket voice is unavailable." });
    if (streams >= 3) return reply.code(429).send({ error: "Pocket voice is busy. Try again shortly." });
    streams++;
    let call: CallPlayback | undefined;
    if (source.kind === "call") {
      const { playbackId, sequence } = source;
      if (typeof playbackId !== "string" || !/^[a-z0-9-]{12,64}$/u.test(playbackId) ||
          typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > 512) {
        streams--;
        return reply.code(400).send({ error: "Invalid call playback position." });
      }
      const now = Date.now();
      for (const [key, value] of calls) if (!value.open && value.expires <= now) calls.delete(key);
      const scope = callScope!;
      call = calls.get(playbackId);
      if (!call && sequence === 0 && calls.size < 64) {
        call = { scope, next: 0, expires: now + 120_000, open: false, cursor: 0 };
        calls.set(playbackId, call);
      }
      if (!call || call.scope !== scope || call.open || call.next !== sequence || (callCandidate !== undefined && call !== callCandidate)) {
        streams--;
        return reply.code(409).send({ error: "The call playback position changed." });
      }
      call.open = true;
      call.next++;
      call.purpose = source.purpose;
      call.cursor = phraseEnd!;
    }
    const controller = new AbortController();
    active.add(controller);
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    const release = () => {
      reply.raw.off("close", abort);
      active.delete(controller);
      streams--;
      if (call) { call.open = false; call.expires = Date.now() + 120_000; }
    };
    const phrases = source.kind === "call" ? [text].values() : speechPhrases(text);
    if (source.kind === "message") for (let i = 0; i < (source.fromPhrase ?? 0); i++) phrases.next();
    const first = phrases.next();
    try {
      if (first.done) { release(); return reply.code(416).send(); }
      await voice.verify();
      const initial = await voice.synthesize(first.value, controller.signal);
      if (await visible() !== text || controller.signal.aborted) {
        release();
        return reply.code(404).send({ error: "Speech source is unavailable." });
      }
      const chunks = async function* () {
        let audio = initial;
        try {
          let checkedAt = Date.now();
          for (;;) {
            for (let offset = 0; offset < audio.length; offset += 9_600) {
              controller.signal.throwIfAborted();
              if (Date.now() - checkedAt > 500) {
                if (await visible() !== text) return;
                checkedAt = Date.now();
              }
              const samples = audio.subarray(offset, offset + 9_600);
              const header = Buffer.alloc(4);
              header.writeUInt32LE(samples.length);
              yield Buffer.concat([header, samples]);
            }
            // 0 marks an audible phrase boundary. EOF without a terminal mark is a failure.
            yield Buffer.alloc(4);
            const next = phrases.next();
            if (next.done) break;
            if (await visible() !== text) return;
            audio = await voice.synthesize(next.value, controller.signal);
            if (await visible() !== text) return;
          }
          const end = Buffer.alloc(4);
          end.writeUInt32LE(0xffffffff);
          if (call) { call.open = false; call = undefined; }
          yield end;
        } catch { /* An incomplete framed stream is reported by the player. */ }
        finally { release(); }
      };
      return reply.type("application/octet-stream").header("Cache-Control", "no-store")
        .header("X-Accel-Buffering", "no").send(Readable.from(chunks(), { objectMode: false, highWaterMark: 16_384, signal: controller.signal }));
    } catch (error) {
      release();
      return reply.code(error instanceof PocketBusy ? 429 : 503).send({
        error: error instanceof PocketBusy ? "Pocket voice is busy. Try again shortly." : "Pocket voice is unavailable.",
      });
    }
  });
}
