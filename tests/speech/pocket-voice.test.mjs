import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { PocketVoice, PocketUnavailable } from "../../apps/server/dist/pocket-voice.js";
import { registerPocketSpeechRoutes } from "../../apps/server/dist/routes/pocket-speech.js";
import { speechPhrases, normalizeSpeechPreferences, validSpeechPreferences } from "../../packages/core/dist/index.js";

test("Pocket speech keeps account settings and bounds the first natural phrase", () => {
  assert.deepEqual(normalizeSpeechPreferences({ speed: 1.1, voice: "device" }), { speed: 1.1, voice: "device" });
  assert.equal(validSpeechPreferences({ speed: 1, voice: "custom" }), false);
  assert.equal(validSpeechPreferences({ speed: 1, voice: "pocket-bria" }), true);
  const text = "Dr. Smith is here. " + "Try a phrase with a long opening ".repeat(15);
  const phrases = [...speechPhrases(text)];
  assert.equal(phrases[0], "Dr. Smith is here.");
  assert.ok(phrases.every(phrase => phrase.length <= 150));
  assert.equal(phrases.join(" "), text.trim());
});

function frames(response) {
  assert.equal(response.statusCode, 200, response.body.slice(0, 100));
  const bytes = response.rawPayload;
  let cursor = 0;
  let phrases = 0;
  let audio = 0;
  while (cursor + 4 <= bytes.length) {
    const size = bytes.readUInt32LE(cursor);
    cursor += 4;
    if (size === 0xffffffff) {
      assert.equal(cursor, bytes.length);
      return { phrases, audio };
    }
    if (!size) phrases++;
    else {
      assert.ok(size <= 9600 && size % 2 === 0 && cursor + size <= bytes.length);
      audio += size;
    }
    cursor += size;
  }
  assert.fail("PCM stream was incomplete");
}

test("Pocket streams authorized sources only, preserves phrase order, and returns busy promptly", { timeout: 40_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pocket-voice-fixture-"));
  const previous = process.env.PONDEROSA_POCKET_ASSETS;
  const real = Boolean(previous);
  if (!real) {
    process.env.PONDEROSA_POCKET_ASSETS = root;
    await mkdir(join(root, "model", "test_wavs"), { recursive: true });
    await writeFile(join(root, "model", "test_wavs", "bria.wav"), "fixture");
    const addon = join(root, "node_modules", "sherpa-onnx-node");
    await mkdir(addon, { recursive: true });
    await writeFile(join(addon, "index.js"), `
      exports.readWave = () => ({samples: new Float32Array(8), sampleRate: 24000});
      exports.GenerationConfig = class {};
      exports.OfflineTts = class { generate({text}) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
        return {samples: new Float32Array(6000).fill(.2), sampleRate: 24000};
      } };
    `);
  }
  const app = Fastify();
  t.after(async () => {
    await app.close();
    if (previous === undefined) delete process.env.PONDEROSA_POCKET_ASSETS;
    else process.env.PONDEROSA_POCKET_ASSETS = previous;
    await rm(root, { recursive: true, force: true });
  });
  let visible = true;
  let exposure = "disabled";
  let message = { id: "reply", conversationId: "chat", authorAgentId: "agent", role: "assistant",
    executionId: "run", communicationIntent: "user_dm", text: "Here is the first sentence. This is the second." };
  const store = {
    sqlite: { prepare: () => ({ get: id => visible && ["chat", "agent"].includes(id) ? { project_id: "project" } : undefined }) },
    getProjectedConversationMessageById: (chat, channel, id) => visible && channel === "main" && chat === "chat" && id === "reply" ? message : undefined,
    getProjectedAgentMessageById: (agent, id) => visible && agent === "agent" && id === "reply" ? message : undefined,
  };
  registerPocketSpeechRoutes(app, store, async (_request, chat, input, agent) => {
    if (chat !== "chat" || input !== "question" || agent !== "agent") return;
    return { messageId: input, runId: "run", runStatus: "running", memoryExposure: { state: exposure },
      reply: { presentation: "voice", purpose: "answer", state: "streaming", runId: "run", text: message.text } };
  });
  const play = payload => app.inject({ method: "POST", url: "/api/speech/pocket/play", payload });
  const read = { kind: "message", conversationId: "chat", messageId: "reply" };
  const call = { kind: "call", conversationId: "chat", messageId: "question", agentId: "agent",
    runId: "run", purpose: "answer", playbackId: randomUUID(), sequence: 0, text: "Here is the first sentence." };
  assert.deepEqual((await app.inject("/api/speech/pocket")).json(), { available: false, status: { state: "checking" } });
  const start = performance.now();
  assert.equal((await app.inject({ method: "POST", url: "/api/speech/pocket/warm" })).statusCode, 204);
  if (real) t.diagnostic(`Linux Pocket worker verified synthesis in ${Math.round(performance.now() - start)} ms`);
  assert.deepEqual((await app.inject("/api/speech/pocket")).json(), { available: true, status: { state: "ready" } });
  assert.equal((await play({ ...read, conversationId: "other" })).statusCode, 404);
  assert.equal((await play({ ...call, runId: "another" })).statusCode, 404);
  assert.equal((await play({ ...call, text: "Unpublished secret." })).statusCode, 404);
  assert.equal((await play({ ...call, sequence: 1 })).statusCode, 409);
  assert.ok(frames(await play(call)).audio > 0);
  assert.equal((await play(call)).statusCode, 404);
  assert.equal((await play({ ...call, sequence: 1 })).statusCode, 404);
  assert.equal(frames(await play({ ...call, sequence: 1, text: "This is the second." })).phrases, 1);
  exposure = "invalid";
  assert.equal((await play({ ...call, playbackId: randomUUID() })).statusCode, 404);
  assert.equal(frames(await play(read)).phrases, 2);
  assert.equal(frames(await play({ ...read, fromPhrase: 1 })).phrases, 1);
  if (!real) {
    const statuses = (await Promise.all(Array.from({ length: 4 }, () => play(read)))).map(value => value.statusCode).sort();
    assert.deepEqual(statuses, [200, 200, 200, 429]);
  }
  visible = false;
  assert.equal((await play(read)).statusCode, 404);
  assert.ok(frames(await play({ kind: "preview", text: "client text is ignored" })).audio > 0);
});

test("Pocket reports absent assets separately from a broken native worker", async t => {
  const root = await mkdtemp(join(tmpdir(), "pocket-voice-broken-"));
  const voice = new PocketVoice(root);
  t.after(async () => {
    await voice.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.deepEqual(voice.status, { state: "unavailable", reason: "missing_assets" });
  await mkdir(join(root, "model", "test_wavs"), { recursive: true });
  await writeFile(join(root, "model", "test_wavs", "bria.wav"), "fixture");
  assert.deepEqual(voice.status, { state: "checking" });
  await assert.rejects(voice.verify(), PocketUnavailable);
  assert.deepEqual(voice.status, { state: "unavailable", reason: "worker_failed" });
});
