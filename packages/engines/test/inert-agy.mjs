#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (["PONDEROSA_AGENT_MESSAGE_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some(key => process.env[key] !== undefined)) process.exit(3);
if (process.env.ACP_EXPECT_GOOGLE_TEST_KEYS &&
    (process.env.GEMINI_API_KEY !== "fixture-gemini" || process.env.GOOGLE_API_KEY !== "fixture-google")) process.exit(6);

const mode = process.env.ACP_TEST_MODE;
const vendorMode = mode?.startsWith("append-");
const log = value => appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify(value) + "\n");
if (process.argv[2] === "login" && process.argv[3] === "--status") {
  log({ method: "login --status" });
  if (mode === "native-signed-out") {
    console.error("Error: not signed in; run 'agy login' to sign in");
    process.exit(1);
  }
  if (mode === "native-failed") process.exit(1);
  if (mode === "native-unsupported") {
    console.error("unknown flag: --status");
    process.exit(1);
  }
  console.log("Signed in as fixture@example.invalid (Google OAuth).");
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(2);
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = (update, sessionId = "exact-session") => send({ method: "session/update", params: { sessionId, update } });
const chunk = (text, sessionId) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, sessionId);
let model = "first";
let effort = "low";
let waiting;
const catalog = () => ({
  configOptions: [
    { type: "select", id: "model", currentValue: model, options: [
      { value: "first", name: "First" }, { value: "second", name: "Second" },
    ] },
    { type: "select", id: "thought_level", currentValue: effort, options: [
      { value: "low", name: "Low" }, ...(model === "second" ? [{ value: "high", name: "High" }] : []),
    ] },
  ],
});
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { jsonrpc, method, id, params, result } = JSON.parse(line);
  if (jsonrpc !== "2.0") process.exit(4);
  log({ method, id, params, result });
  const reply = result => send({ id, result });
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: mode === "bad-wire" ? 2 : 1,
        agentInfo: { version: vendorMode ? (mode === "append-unverified-version" ? "1.6.1" : "1.6.0") : "synthetic" },
        agentCapabilities: {
          loadSession: true,
          _meta: { antigravity: { systemPrompt: { append: mode === "vendor-true" || (vendorMode && mode !== "append-nonboolean") ? true : "true" } } },
          promptCapabilities: { image: mode !== "no-image" },
          sessionCapabilities: {
            ...(mode === "auth-no-close" ? {} : { close: {} }),
            ...(mode === "load" || mode === "append-load-only" ? {} : { resume: {} }),
            ...(mode === "no-system" || vendorMode ? {} : { systemPrompt: {} }),
          },
        },
      });
      break;
    case "session/load":
      chunk("duplicated prior response");
      chunk("duplicated prior response");
      reply(catalog());
      break;
    case "session/resume":
      if (mode === "failed-resume") send({ id, error: { code: -32002, message: "session unavailable" } });
      else if (mode === "foreign-resume") reply({ sessionId: "foreign-session" });
      else if (vendorMode) reply({ ...catalog(), sessionId: "exact-session" });
      else reply(catalog());
      break;
    case "session/new":
      if (mode === "auth-required" || mode === "auth-ambiguous" || mode === "auth-wrong-code") {
        send({ id, error: {
          code: mode === "auth-wrong-code" ? -32001 : -32000,
          message: mode === "auth-ambiguous" ? "Authentication required: private account" : "Authentication required",
          data: { private: "never publish" },
        } });
      } else if (mode === "auth-malformed") reply({ sessionId: "bad\nidentifier" });
      else if (mode === "auth-ok") reply({
        sessionId: "native-probe-session", internal: "fixture account email",
        configOptions: [{ type: "select", id: "model", currentValue: "gemini-fixture", options: [
          { value: "gemini-fixture", name: "private-user@example.invalid" },
          { value: "malicious\x1b[31m", name: "discard" },
        ] }, { type: "select", id: "thought_level", currentValue: "low", options: [
          { value: "low", name: "private label" }, { value: "high", name: "High" },
        ] }],
      });
      else reply({ sessionId: "exact-session", ...catalog() });
      break;
    case "session/close":
      if (mode === "auth-close-error") send({ id, error: { code: -32001, message: "fixture close error" } });
      else reply({});
      break;
    case "session/set_config_option":
      if (params.configId === "model") model = params.value;
      if (params.configId === "thought_level") effort = params.value;
      reply(catalog());
      break;
    case "session/prompt":
      if (mode === "transport") process.exit(5);
      if (mode === "reject-prompt") {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        break;
      }
      if (["cancel", "cancel-unconfirmed", "cancel-no-reply"].includes(mode)) {
        waiting = id;
        chunk("began");
        break;
      }
      waiting = id;
      chunk("foreign answer", "foreign-session");
      chunk("live answer");
      update({ sessionUpdate: "usage_update", used: 32, size: 1024 });
      update({ sessionUpdate: "tool_call", toolCallId: "reused-id", title: "Fixture", status: "pending" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "reused-id", status: "completed" });
      update({ sessionUpdate: "tool_call_update", toolCallId: "reused-id", status: "completed" });
      send({ id: "permission-1", method: "session/request_permission", params: {
        sessionId: "exact-session", options: [{ kind: "allow_always", optionId: "persist" }],
      } });
      break;
    case "session/cancel":
      chunk("late cancelled output");
      if (mode !== "cancel-no-reply") send({ id: waiting, result: { stopReason: mode === "cancel" ? "cancelled" : "end_turn" } });
      break;
    default:
      if (id === "permission-1") {
        // Same stdout write tests ordering at the actual terminal RPC boundary.
        process.stdout.write([
          { jsonrpc: "2.0", id: waiting, result: { stopReason: "end_turn" } },
          { jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "exact-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late after response" } },
          } },
        ].map(value => JSON.stringify(value) + "\n").join(""));
      }
  }
}
