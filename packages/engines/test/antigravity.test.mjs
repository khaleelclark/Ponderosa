import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { AntigravityAdapter, AntigravitySession, inheritedProviderCredentialValues, probeAntigravityAvailability, probeAntigravityAuthentication, resolveAntigravityBinary } from "../dist/index.js";

function fixture(t, mode = "") {
  const directory = mkdtempSync(join(tmpdir(), "ponderosa-acp-test-"));
  const log = join(directory, "wire.jsonl");
  const handles = [];
  const exits = [];
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    adapter: new AntigravityAdapter({ bin: fileURLToPath(new URL("./inert-agy.mjs", import.meta.url)) }),
    options: {
      agentId: "fixture-agent",
      cwd: directory,
      signal: new AbortController().signal,
      history: [],
      environment: {
        ACP_TEST_LOG: log, ACP_TEST_MODE: mode, PONDEROSA_AGENT_MESSAGE_TOKEN: "fixture-only-bearer",
        OPENAI_API_KEY: "fixture-codex-key", ANTHROPIC_API_KEY: "fixture-claude-key",
        GEMINI_API_KEY: "fixture-gemini", GOOGLE_API_KEY: "fixture-google", ACP_EXPECT_GOOGLE_TEST_KEYS: "1",
      },
      onRuntimeSpawned(handle) { handles.push(handle); },
      onRuntimeRootExit(detail) { exits.push(detail); },
    },
    trace: () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    handles,
    exits,
  };
}

async function terminal(iterator) {
  const events = [];
  while (true) {
    const next = await iterator.next();
    assert.equal(next.done, false, "transport closed before terminal evidence");
    events.push(next.value);
    if (["turn_done", "error"].includes(next.value.type)) return events;
  }
}

const input = { prompt: "synthetic request", kind: "user_message" };

test("load reply separates duplicate replay from live output and never resubmits seed history", { timeout: 5_000 }, async t => {
  const { adapter, options, trace } = fixture(t, "load");
  const session = await adapter.openSession({ ...options, resumeSessionId: "exact-session", history: [
    { role: "user", text: "redundant canonical history" },
  ] });
  const events = session.events[Symbol.asyncIterator]();
  let verified = 0;
  const first = await session.startTurn({ ...input, onVerifiedInput() { verified++; } });
  assert.equal((await session.steer(input)).status, "unsupported");
  const seen = await terminal(events);
  assert.deepEqual(seen.map(event => event.type), ["session", "text", "context_usage", "tool_call", "tool_result", "turn_done"]);
  assert.equal(seen[1].delta, "live answer");
  assert.equal(seen[3].providerTurnId, first.turnId);
  assert.equal(seen[4].providerTurnId, first.turnId);
  assert.equal(verified, 1);
  const second = await session.startTurn(input);
  const next = await terminal(events);
  assert.deepEqual(next.map(event => event.type), ["text", "context_usage", "tool_call", "tool_result", "turn_done"]);
  assert.notEqual(second.turnId, first.turnId);
  assert.equal(next[2].providerTurnId, second.turnId);
  assert.deepEqual(trace().map(value => value.method ?? value.id), [
    "initialize", "session/load", "session/prompt", "permission-1", "session/prompt", "permission-1",
  ]);
  assert(trace().filter(value => value.method === "session/prompt").every(value =>
    value.params.prompt[0].text === input.prompt));
  assert.deepEqual(trace().find(value => value.id === "permission-1").result, { outcome: { outcome: "cancelled" } });
});

test("advertised exact resume wins over load and sends only the saved session ID", { timeout: 5_000 }, async t => {
  const { adapter, options, trace } = fixture(t);
  const session = await adapter.openSession({ ...options, resumeSessionId: "exact-session" });
  assert.equal(session.engineAgentId, "exact-session");
  assert.deepEqual(trace().map(value => value.method), ["initialize", "session/resume"]);
  assert.deepEqual(trace()[1].params, { cwd: options.cwd, sessionId: "exact-session", mcpServers: [] });
});

test("failed or foreign native resume never loads, creates, or prompts", { timeout: 5_000 }, async t => {
  for (const [mode, error] of [["failed-resume", /session unavailable/], ["foreign-resume", /requested session/]]) {
    const { adapter, options, trace, handles } = fixture(t, mode);
    await assert.rejects(adapter.openSession({ ...options, resumeSessionId: "exact-session" }), error);
    assert.deepEqual(trace().map(value => value.method), ["initialize", "session/resume"]);
    assert.equal(handles[0].isAlive(), false);
  }
});

test("trusted instructions, model then effort, and immutable typed media use distinct native inputs", { timeout: 5_000 }, async t => {
  const { adapter, directory, options, trace } = fixture(t);
  const session = await adapter.openSession({ ...options, systemPrompt: "trusted fixture", model: "second", effort: "high" });
  const image = Buffer.from("synthetic PNG bytes");
  function attachment(name, body, mediaType) {
    const localPath = join(directory, name);
    writeFileSync(localPath, body);
    return { id: name, kind: "attachment", source: { kind: "communication", id: "synthetic" },
      original: { localPath, mediaType, sha256: createHash("sha256").update(body).digest("hex"), byteLength: body.length } };
  }
  const file = attachment("article #1.txt", Buffer.from("synthetic file"), "text/plain");
  await session.startTurn({ ...input, inputFiles: [attachment("image.png", image, "image/png"), file] });
  await terminal(session.events[Symbol.asyncIterator]());
  const requests = trace();
  assert.deepEqual(requests[1].params.systemPrompt, { mode: "append", content: [{ type: "text", text: "trusted fixture" }] });
  assert.deepEqual(requests.slice(2, 4).map(value => [value.params.configId, value.params.value]), [
    ["model", "second"], ["thought_level", "high"],
  ]);
  assert.deepEqual(requests[4].params.prompt, [
    { type: "text", text: input.prompt },
    { type: "image", mimeType: "image/png", data: image.toString("base64") },
    { type: "resource_link", mimeType: "text/plain", name: "article #1.txt", uri: pathToFileURL(file.original.localPath).href },
  ]);
  writeFileSync(file.original.localPath, "changed");
  await assert.rejects(session.startTurn({ ...input, inputFiles: [file] }), /changed/);
  assert.equal(trace().filter(value => value.method === "session/prompt").length, 1);
});

test("unsupported managed scope, billing, native tools and trusted channels refuse before work", { timeout: 5_000 }, async t => {
  const { adapter, options, trace, handles } = fixture(t, "no-system");
  await assert.rejects(adapter.openSession({ ...options, expectedBillingMode: "subscription" }), /billing mode/);
  await assert.rejects(adapter.openSession({ ...options, providerRun: { runId: "r", fence: 1 } }), /managed Runs/);
  await assert.rejects(adapter.openSession({ ...options, dynamicTools: [{ name: "fixture" }] }), /scoped tool contract/);
  assert.equal(handles.length, 0);
  await assert.rejects(adapter.openSession({ ...options, systemPrompt: "trusted fixture" }), /trusted system prompt channel/);
  assert.deepEqual(trace().map(value => value.method), ["initialize"]);
});

test("cancellation is exact and late output stays out, with no successful receipt for contradictory evidence", { timeout: 8_000 }, async t => {
  for (const mode of ["cancel", "cancel-unconfirmed", "cancel-no-reply"]) {
    const { adapter, options, trace } = fixture(t, mode);
    const session = await adapter.openSession(options);
    await session.startTurn({ ...input, onVerifiedInput() { assert.fail("unexpected input receipt"); } });
    const iterator = session.events[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value.type, "session");
    assert.equal((await iterator.next()).value.delta, "began");
    if (mode === "cancel") await session.interrupt();
    else {
      await assert.rejects(session.interrupt(), /not confirmed/);
      assert.equal(session.isAlive(), false);
    }
    const seen = await terminal(iterator);
    assert.deepEqual(seen.map(event => event.terminalStatus), [mode === "cancel" ? "interrupted" : "unknown"]);
    assert.deepEqual(trace().filter(value => value.method === "session/cancel").map(value => value.params), [
      { sessionId: "exact-session" },
    ]);
  }
});

test("degraded transport reports unknown and never repeats the submitted input", { timeout: 5_000 }, async t => {
  const { adapter, options, trace, exits } = fixture(t, "transport");
  const session = await adapter.openSession(options);
  await session.startTurn(input);
  const seen = await terminal(session.events[Symbol.asyncIterator]());
  assert.equal(seen.at(-1).terminalStatus, "unknown");
  assert.equal(exits.length, 1);
  assert.equal(trace().filter(value => value.method === "session/prompt").length, 1);
  await assert.rejects(session.startTurn(input), /idle, live/);
});

test("a rejected prompt cannot turn a setup event into an input receipt", { timeout: 5_000 }, async t => {
  const { adapter, options } = fixture(t, "reject-prompt");
  const session = await adapter.openSession(options);
  await session.startTurn({ ...input, onVerifiedInput() { assert.fail("unexpected input receipt"); } });
  const seen = await terminal(session.events[Symbol.asyncIterator]());
  assert.deepEqual(seen.map(event => event.type), ["error"]);
  assert.equal(seen[0].terminalStatus, "unknown");
});

test("interruption during asynchronous setup prevents prompt submission", { timeout: 5_000 }, async t => {
  const { adapter, options, trace } = fixture(t);
  const session = await adapter.openSession(options);
  const starting = session.startTurn({ ...input, model: "second" });
  await session.interrupt();
  await assert.rejects(starting, /stopped before submission/);
  assert.deepEqual(trace().map(value => value.method), ["initialize", "session/new", "session/set_config_option"]);
});

test("bounded availability sends only initialize and distinguishes real booleans from metadata strings", { timeout: 8_000 }, async t => {
  const bin = fileURLToPath(new URL("./inert-agy.mjs", import.meta.url));
  for (const mode of ["vendor-true", "bad-wire", "non-boolean"]) {
    const { options, trace, handles } = fixture(t, mode);
    const { environment } = options;
    const result = await probeAntigravityAvailability({ ...options, bin });
    assert.equal(result.installed, true);
    assert.equal(result.wireAvailable, mode !== "bad-wire");
    assert.equal(result.authenticatedReadiness, "unknown");
    assert.equal(result.capabilities?.vendorSystemPromptAppendAdvertised, mode === "bad-wire" ? undefined : mode === "vendor-true");
    assert.deepEqual(trace().map(value => value.method), ["initialize"]);
    assert.equal(handles[0].isAlive(), false);
    assert(inheritedProviderCredentialValues(environment).includes(environment.GEMINI_API_KEY));
    assert(inheritedProviderCredentialValues(environment).includes(environment.GOOGLE_API_KEY));
  }
});

test("exported session factory preserves managed admission checks", async t => {
  const { directory, options, handles } = fixture(t);
  await assert.rejects(AntigravitySession.open(join(directory, "unavailable"), {
    ...options, providerRun: { runId: "run", fence: 1 },
  }), /managed Runs/);
  assert.equal(handles.length, 0);
});

test("native auth setup is contained and publishes only sanitized evidence from a closed session", { timeout: 10_000 }, async t => {
  const bin = fileURLToPath(new URL("./inert-agy.mjs", import.meta.url));
  for (const [mode, readiness, calls] of [
    ["auth-ok", "authenticated", ["session/new", "session/close"]],
    ["auth-required", "authentication_required", ["session/new"]],
    ["auth-ambiguous", "unknown", ["session/new"]],
    ["auth-wrong-code", "unknown", ["session/new"]],
    ["auth-malformed", "unknown", ["session/new"]],
    ["auth-close-error", "unknown", ["session/new", "session/close"]],
    ["auth-no-close", "unknown", []],
  ]) {
    const { directory, options, trace, handles } = fixture(t, mode);
    const environment = { ...options.environment, HOME: directory, USERPROFILE: directory,
      GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, AGY_ADC_AUTH: undefined, ACP_EXPECT_GOOGLE_TEST_KEYS: undefined };
    const result = await probeAntigravityAuthentication({ ...options, bin, environment });
    assert.equal(result.wireAvailable, true);
    assert.equal(result.authenticatedReadiness, readiness);
    const wire = trace();
    assert.deepEqual(wire.map(value => value.method), ["initialize", ...calls]);
    if (calls.length) {
      assert.deepEqual(wire[1].params.mcpServers, []);
      assert.notEqual(wire[1].params.cwd, directory);
      assert.equal(existsSync(wire[1].params.cwd), false);
    }
    assert.equal(handles[0].isAlive(), false);
    if (mode === "auth-ok") {
      assert.deepEqual(wire[2].params, { sessionId: "native-probe-session" });
      assert.deepEqual(result.models, [{
        id: "gemini-fixture", label: "gemini-fixture", isDefault: true, kind: "exact", source: "provider-probe",
        efforts: [{ id: "low", label: "low" }, { id: "high", label: "high" }], defaultEffort: "low",
      }]);
    } else {
      assert.equal(result.models, undefined);
    }
    assert(!JSON.stringify(result).includes("private"));
    assert(!JSON.stringify(result).includes("native-probe-session"));
  }
});

test("native auth does not launch with alternate credentials or global hooks/MCP", async t => {
  const bin = fileURLToPath(new URL("./inert-agy.mjs", import.meta.url));
  const { directory, options, handles } = fixture(t);
  const environment = { ...options.environment, HOME: directory, USERPROFILE: directory };
  const probe = overrides => probeAntigravityAuthentication({ ...options, bin, environment: { ...environment, ...overrides } });
  assert.equal((await probe({ GEMINI_API_KEY: "fixture-only" })).reason, "alternate_credentials");
  const config = join(directory, ".gemini", "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "hooks.json"), "{}");
  const nativeEnvironment = { GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, AGY_ADC_AUTH: undefined, ACP_EXPECT_GOOGLE_TEST_KEYS: undefined };
  assert.equal((await probe(nativeEnvironment)).reason, "profile_customizations");
  rmSync(join(config, "hooks.json"));
  writeFileSync(join(config, "mcp_config.json"), '{"mcpServers":{"fixture":{"command":"should-not-run"}}}');
  assert.equal((await probe(nativeEnvironment)).reason, "profile_customizations");
  writeFileSync(join(config, "mcp_config.json"), "{");
  assert.equal((await probe(nativeEnvironment)).reason, "profile_configuration");
  assert.equal(handles.length, 0);
  for (const contents of ["", "{}", '{"mcpServers":{}}']) {
    writeFileSync(join(config, "mcp_config.json"), contents);
    assert.equal((await probe(nativeEnvironment)).authenticatedReadiness, "authenticated");
  }
});

test("binary lookup honors explicit absolute paths and rejects relative resolution", () => {
  const bin = fileURLToPath(new URL("./inert-agy.mjs", import.meta.url));
  assert.equal(resolveAntigravityBinary({ bin }), bin);
  assert.equal(resolveAntigravityBinary({ bin: "./inert-agy.mjs" }), undefined);
  assert.equal(resolveAntigravityBinary({ bin: "inert-agy.mjs", environment: { PATH: "packages/engines/test:." } }), undefined);
});

test("implicit lookup uses host PATH before the host user fallback and explicit absences stay absent", t => {
  const { directory } = fixture(t);
  const fallback = join(directory, ".local", "bin");
  const primary = join(directory, "path-bin");
  const binary = process.platform === "win32" ? "agy.cmd" : "agy";
  for (const root of [fallback, primary]) {
    mkdirSync(root, { recursive: true });
    copyFileSync(fileURLToPath(new URL("./inert-agy.mjs", import.meta.url)), join(root, binary));
  }
  const module = new URL("../dist/index.js", import.meta.url).href;
  const lookup = (path, explicit) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { resolveAntigravityBinary } from ${JSON.stringify(module)};
    console.log(resolveAntigravityBinary(${JSON.stringify(explicit ? { bin: explicit } : {})}) ?? "missing");
  `], {
    cwd: directory, encoding: "utf8",
    env: { HOME: directory, USERPROFILE: directory, PATH: path, PATHEXT: ".CMD" },
  }).trim();
  assert.equal(lookup(primary), join(primary, binary));
  assert.equal(lookup("."), join(fallback, binary));
  assert.equal(lookup(primary, join(directory, "missing-agy")), "missing");
});

test("Pine vendor append uses fresh setup metadata, never the user prompt", { timeout: 5_000 }, async t => {
  const { adapter, options, trace, handles } = fixture(t, "append-supported");
  const systemPrompt = "trusted fixture marker";
  const first = await adapter.openSession({ ...options, systemPrompt });
  await first.startTurn(input);
  await terminal(first.events[Symbol.asyncIterator]());
  await first.close();
  assert.equal(handles[0].isAlive(), false);

  const second = await adapter.openSession({
    ...options, resumeSessionId: first.engineAgentId, model: "second", effort: "high",
    history: [{ role: "assistant", text: "discarded replay" }],
  });
  await second.startTurn(input);
  await terminal(second.events[Symbol.asyncIterator]());

  const wire = trace();
  const append = { antigravity: { systemPrompt: { append: systemPrompt } } };
  assert.deepEqual(wire.find(event => event.method === "session/new").params, {
    cwd: options.cwd, mcpServers: [], _meta: append,
  });
  const resume = wire.findIndex(event => event.method === "session/resume");
  assert.deepEqual(wire[resume].params, {
    cwd: options.cwd, mcpServers: [], sessionId: "exact-session",
  });
  assert.deepEqual(wire.slice(resume + 1, resume + 3).map(event => [event.params.configId, event.params.value]), [
    ["model", "second"], ["thought_level", "high"],
  ]);
  for (const event of wire.filter(event => event.method === "session/prompt")) {
    assert.deepEqual(event.params, { sessionId: "exact-session", prompt: [{ type: "text", text: input.prompt }] });
  }
});

test("vendor trusted append refuses unverified versions, capabilities and reattachment", { timeout: 5_000 }, async t => {
  for (const [mode, resumeSessionId, error] of [
    ["append-unverified-version", undefined, /trusted system prompt/],
    ["append-nonboolean", undefined, /trusted system prompt/],
    ["append-load-only", "exact-session", /unverified for reattachment/],
    ["append-supported", "exact-session", /unverified for reattachment/],
  ]) {
    const { adapter, options, trace, handles } = fixture(t, mode);
    await assert.rejects(adapter.openSession({
      ...options, resumeSessionId, systemPrompt: "trusted fixture",
    }), error);
    assert.deepEqual(trace().map(event => event.method), ["initialize"]);
    assert.equal(handles[0].isAlive(), false);
  }
});
