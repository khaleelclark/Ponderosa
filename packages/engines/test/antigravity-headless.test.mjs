import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AntigravityAdapter, AntigravityHeadlessSession } from "../dist/index.js";

const executable = `#!${process.execPath}
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
const { writeSync } = require("node:fs");
assert.equal(process.env.PONDEROSA_AGENT_MESSAGE_TOKEN, undefined);
assert.ok(process.argv.includes("--no-server"));
assert.ok(process.argv.includes("--disable-slash-commands"));
assert.deepEqual(process.argv.slice(-4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
const session = "inert-conversation";
const send = event => process.stdout.write(JSON.stringify(event) + "\\n");
const step = (step_index, step_type, extra) => send({ event:"step_update", step_update:{
  conversation_id: session, step_index, state:"DONE", step_type, ...extra,
}});
send({ event:"init", conversation_id:session, init:{cwd:process.cwd()} });
let received = 0;
createInterface({ input: process.stdin }).on("line", line => {
  const turn = ++received, { event, message } = JSON.parse(line);
  assert.equal(event, "user");
  assert.equal(typeof message.content, "string");
  const result = (n, id = session) => send({ event:"result", result:{
    conversation_id:id, status:"SUCCESS", num_turns:n, response:"answer " + n,
  }});
  if (turn === 2) {
    step(0, "user_input");
    step(1, "agent_response", {text_delta:"stale"});
    result(1);
  }
  if (message.content === "no acceptance") { result(turn); return; }
  step((turn - 1) * 2, "user_input");
  step((turn - 1) * 2 + 1, "agent_response", {text_delta:"answer " + turn});
  if (message.content === "hold") return;
  if (message.content === "exit without result") process.exit(0);
  if (message.content === "exit after result") {
    writeSync(1, JSON.stringify({ event:"result", result:{
      conversation_id:session, status:"SUCCESS", num_turns:turn, response:"final before exit",
    }}) + "\\n");
    process.exit(0);
  }
  if (message.content === "tool activity") step(3, "tool");
  result(turn, message.content === "foreign" ? "foreign-conversation" : session);
});
`;

const fixtureOptions = { timeout: 8_000, skip: process.platform === "win32" || /\s/.test(process.execPath) };
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ponderosa-headless-fixture-")));
  const bin = join(root, "agy");
  writeFileSync(bin, executable, { mode: 0o700 });
  const handles = [];
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    rmSync(root, { recursive: true, force: true });
  });
  return { bin, handles, options: {
    cwd: root, agentId: "inert-agent", history: [], signal: new AbortController().signal,
    environment: { PONDEROSA_AGENT_MESSAGE_TOKEN: "inert-bearer" },
    onRuntimeSpawned: handle => handles.push(handle), onRuntimeRootExit() {},
  } };
}

async function throughTerminal(iterator) {
  const events = [];
  while (true) {
    const { value, done } = await iterator.next();
    assert.equal(done, false);
    events.push(value);
    if (["turn_done", "error"].includes(value.type)) return events;
  }
}

test("headless serial turns retain exact conversation and reject duplicate warm replay", fixtureOptions, async t => {
  const { bin, options, handles } = fixture(t);
  const adapter = new AntigravityAdapter({ bin, runtimeTransport: "headless" });
  const session = await adapter.openSession(options);
  assert.deepEqual(handles, [session]);
  const iterator = session.events[Symbol.asyncIterator]();
  const fences = [];
  for (let attempt = 0; !session.engineAgentId && attempt < 100; attempt++) await delay(10);
  assert.equal(session.engineAgentId, "inert-conversation");
  await assert.rejects(session.startTurn({ prompt: "denied", kind: "user_message",
    beforeSubmit() { throw Error("Denied by host"); } }), /Denied by host/);
  for (const number of [1, 2]) {
    const { turnId } = await session.startTurn({
      prompt: "turn " + number, kind: "user_message",
      beforeSubmit: () => fences.push("submit"), onVerifiedInput: () => fences.push("receipt"),
    });
    const events = await throughTerminal(iterator);
    assert.deepEqual(events.filter(event => event.type === "text").map(event => event.delta), ["answer " + number]);
    assert.equal(session.engineAgentId, "inert-conversation");
    assert.equal(events.find(event => event.type === "response_text").providerTurnId, turnId);
    assert.equal(events.at(-1).type, "turn_done");
  }
  assert.deepEqual(fences, ["submit", "receipt", "submit", "receipt"]);
  assert.equal((await session.steer()).status, "unsupported");
});

test("headless failure and Stop withhold a success receipt and drain the owned process", fixtureOptions, async t => {
  for (const prompt of ["no acceptance", "foreign", "hold", "tool activity", "exit without result"]) {
    const { bin, options } = fixture(t);
    const session = AntigravityHeadlessSession.open(bin, options);
    const iterator = session.events[Symbol.asyncIterator]();
    let acknowledged = false;
    await session.startTurn({ prompt, kind: "user_message", onVerifiedInput: () => { acknowledged = true; } });
    if (prompt === "hold") {
      assert.equal((await iterator.next()).value.type, "text");
      await session.interrupt();
    }
    const events = await throughTerminal(iterator);
    assert.equal(events.at(-1).terminalStatus, "unknown");
    assert.equal(acknowledged, false);
    await session.close();
    assert.equal(session.isAlive(), false);
  }
});

test("headless cannot admit managed tools, trusted instructions or cold resume", fixtureOptions, async t => {
  const { bin, options, handles } = fixture(t);
  const adapter = new AntigravityAdapter({ bin, runtimeTransport: "headless" });
  for (const blocked of [
    { providerRun: { runId: "inert", fence: 1 } },
    { dynamicTools: [{ name: "ponderosa_message" }] },
    { systemPrompt: "host instructions" },
    { resumeSessionId: "old-conversation" },
    { model: "unpinned" },
    { environment: { GEMINI_API_KEY: "inert-key" } },
  ]) await assert.rejects(adapter.openSession({ ...options, ...blocked }), /cannot attest|requires native sign-in/);
  assert.deepEqual(handles, []);
});


test("fresh headless binding opens only on ordered input, revokes on Stop and never accepts another frame", fixtureOptions, async t => {
  const { bin, options } = fixture(t);
  const session = AntigravityHeadlessSession.open(bin, options);
  const iterator = session.events[Symbol.asyncIterator]();
  const lifetime = [];
  await session.startFreshTurn({ prompt: "hold", kind: "user_message", beforeSubmit: () => lifetime.push("write") }, {
    openAfterOrderedInput: () => lifetime.push("open"),
    revoke: () => lifetime.push("revoke"),
  });
  assert.deepEqual(lifetime, ["write"]);
  assert.equal((await iterator.next()).value.type, "text");
  assert.deepEqual(lifetime, ["write", "open"]);
  await session.interrupt();
  assert.deepEqual(lifetime, ["write", "open", "revoke"]);
  assert.equal(session.isAlive(), false);
  await assert.rejects(session.startTurn({ prompt: "second", kind: "user_message" }), /idle, live process/);
});

test("headless observes immediate root exit before draining its final frame", fixtureOptions, async t => {
  const { bin, options } = fixture(t);
  const observed = [];
  let closing;
  const session = AntigravityHeadlessSession.open(bin, {
    ...options,
    onRuntimeRootExit(detail) {
      observed.push(detail);
      // The host immediately detaches and begins teardown on root exit.
      closing = session.close();
    },
  });
  const iterator = session.events[Symbol.asyncIterator]();
  // Hold reads until Node's exit handling flushes the pipe.
  session.child.stdout.pause();
  await session.startFreshTurn({
    prompt: "exit after result", kind: "user_message",
    onVerifiedInput() { assert.equal(observed[0]?.outputDraining, true); },
  }, {
    openAfterOrderedInput() { assert.fail("An exited root must not release the broker"); },
    revoke() {},
  });
  const events = await throughTerminal(iterator);
  assert.equal(events.at(-1).type, "turn_done");
  assert.equal(events.find(event => event.type === "response_text").text, "final before exit");
  assert.equal(observed[0].exitCode, 0);
  await closing;
  assert.equal(session.isAlive(), false);
  assert.equal((await iterator.next()).done, true);
});

test("headless acceptance deadline revokes the fresh broker and leaves the outcome unknown", fixtureOptions, async t => {
  const { bin, options } = fixture(t);
  const session = AntigravityHeadlessSession.open(bin, options);
  const iterator = session.events[Symbol.asyncIterator]();
  const lifetime = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await session.startFreshTurn({
      prompt: "hold", kind: "user_message",
      onVerifiedInput() { assert.fail("An input step alone is no terminal receipt"); },
    }, {
      openAfterOrderedInput: () => lifetime.push("open"),
      revoke: () => lifetime.push("revoke"),
    });
    assert.equal((await iterator.next()).value.type, "text");
    assert.deepEqual(lifetime, ["open"]);
    t.mock.timers.tick(5 * 60_000);
    assert.deepEqual(lifetime, ["open", "revoke"]);
  } finally {
    t.mock.timers.reset();
  }
  const events = await throughTerminal(iterator);
  assert.equal(events.at(-1).terminalStatus, "unknown");
  assert.match(events.at(-1).message, /timed out after native input/);
  await session.close();
  assert.equal(session.isAlive(), false);
});
