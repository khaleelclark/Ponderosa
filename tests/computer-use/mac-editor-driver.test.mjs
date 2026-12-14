import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
  createMacEditorLauncher, macEditorAvailable, macEditorDiagnostics,
  MacEditorStartupCleanupError, startMacEditor,
} from "../../apps/server/dist/computer-use/mac-editor-driver.js";

const ready = { event: "ready", revision: 0, mode: "foreground", width: 640, height: 360 };
const header = Buffer.from("89504e470d0a1a0a0000000d4948445200000280000001680802000000000000000000000049454e44ae426082", "hex");
const png = header.toString("base64");
const limits = { startup: 200, response: 250, graceful: 30, kill: 25 };
const editor = (onOperatorInput = () => {}) => ({ app: "editor", signal: new AbortController().signal, onOperatorInput });

function fixture({ autoExit = true, startup = ready } = {}) {
  const child = new EventEmitter();
  const requests = [];
  const kills = [];
  child.pid = 123;
  child.stdout = new PassThrough();
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      requests.push(JSON.parse(chunk.toString()));
      callback();
    },
  });
  const finish = () => { child.emit("exit", 0, null); child.stdout.end(); child.emit("close", 0, null); };
  child.kill = signal => { kills.push(signal); if (autoExit) queueMicrotask(finish); return true; };
  const reply = packet => child.stdout.write(JSON.stringify(packet) + "\n");
  queueMicrotask(() => { if (startup) reply(startup); });
  return { child, requests, kills, finish, reply, launch: createMacEditorLauncher(() => child, limits) };
}

function responds(f, op, response) {
  const request = f.requests.at(-1);
  assert.equal(request.op, op);
  f.reply({ id: request.id, ok: true, ...response });
  return request;
}

async function takeFrame(f, desktop, revision = 0) {
  const frame = desktop.frame(new AbortController().signal);
  responds(f, "frame", { revision, png });
  assert.deepEqual(await frame, header);
}

test("a native frame is consumed once and close waits for a confirmed exit", async () => {
  const f = fixture({ autoExit: false });
  const options = editor();
  const desktop = await f.launch(options);
  await assert.rejects(desktop.input({ kind: "type", text: "before frame" }, options.signal), /fresh/);
  await takeFrame(f, desktop);
  const input = desktop.input({ kind: "type", text: "once" }, options.signal);
  assert.equal(responds(f, "input", { revision: 1 }).revision, 0);
  await input;
  await assert.rejects(desktop.input({ kind: "type", text: "again" }, options.signal), /fresh/);
  let confirmed = false;
  const closing = desktop.close().then(() => { confirmed = true; });
  responds(f, "close", {});
  await Promise.resolve();
  assert.equal(confirmed, false);
  f.finish();
  await closing;
  await desktop.close();
  assert.deepEqual(f.requests.map(r => r.op), ["frame", "input", "close"]);
  assert.deepEqual(f.kills, []);
});

test("a native focus refusal reports that input did not apply", async () => {
  const f = fixture();
  const options = editor();
  const desktop = await f.launch(options);
  await takeFrame(f, desktop);
  const input = desktop.input({ kind: "type", text: "fixture" }, options.signal);
  const id = f.requests.at(-1).id;
  f.reply({ id, ok: false, code: "focusRequired" });
  await assert.rejects(input, { code: "mac_editor_focus_required" });
  assert.equal(desktop.lost.aborted, false);
  await desktop.close();
});

test("local input invalidates both an old frame and a newer in-flight capture", async () => {
  let interventions = 0;
  const f = fixture();
  const options = editor(() => { interventions++; });
  const desktop = await f.launch(options);
  await takeFrame(f, desktop);
  f.reply({ event: "localInput", revision: 1 });
  await assert.rejects(desktop.input({ kind: "type", text: "old" }, options.signal), /fresh/);
  const frame = desktop.frame(options.signal);
  f.reply({ event: "localInput", revision: 2 });
  responds(f, "frame", { revision: 2, png });
  await assert.rejects(frame, /fresh/);
  await assert.rejects(desktop.input({ kind: "type", text: "borrow newer" }, options.signal), /fresh/);
  assert.equal(interventions, 2);
  await takeFrame(f, desktop, 2);
  f.reply({ event: "localInput", revision: 2 });
  assert.equal(interventions, 2);
  assert.equal(desktop.lost.aborted, true);
  await desktop.close();
});

test("cancellation after dispatch drains the exact reply and cannot replay input", async () => {
  const f = fixture();
  const desktop = await f.launch(editor());
  const signal = new AbortController();
  await takeFrame(f, desktop);
  const cancelled = desktop.input({ kind: "type", text: "once" }, signal.signal);
  signal.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  await assert.rejects(desktop.input({ kind: "type", text: "retry" }, new AbortController().signal), /fresh/);
  responds(f, "input", { revision: 1 });
  await takeFrame(f, desktop, 1);
  assert.equal(f.requests.filter(r => r.op === "input").length, 1);
  const close = desktop.close();
  responds(f, "close", {});
  f.finish();
  await close;
});

test("startup denial reports the permission, and uncertain teardown retains cleanup authority", async () => {
  const denied = fixture({ startup: { event: "unavailable", code: "permission" } });
  await assert.rejects(denied.launch(editor()), { code: "mac_editor_permission" });
  const stuck = fixture({ autoExit: false, startup: null });
  const launch = createMacEditorLauncher(() => stuck.child, { ...limits, startup: 25 });
  let error;
  await assert.rejects(launch(editor()), value => {
    error = value;
    return value instanceof MacEditorStartupCleanupError;
  });
  assert.deepEqual(stuck.kills, ["SIGTERM", "SIGKILL"]);
  stuck.finish();
  await error.retryCleanup();

  const f = fixture({ autoExit: false });
  const desktop = await f.launch(editor());
  await assert.rejects(desktop.close(), /timed out/);
  await assert.rejects(desktop.frame(new AbortController().signal), /complete/);
  assert.equal(f.requests.filter(r => r.op === "close").length, 1);
  f.finish();
  await desktop.close();
});

test("malformed frames and out-of-order replies fail closed", async () => {
  const f = fixture();
  const desktop = await f.launch(editor());
  const capture = desktop.frame(new AbortController().signal);
  responds(f, "frame", { png: "AAAA", revision: 0 });
  await assert.rejects(capture, { code: "mac_editor_protocol" });
  assert.equal(desktop.lost.aborted, true);
  await desktop.close();

  const wrongId = fixture();
  const next = await wrongId.launch(editor());
  const pending = next.frame(new AbortController().signal);
  wrongId.reply({ id: 999, ok: true, png, revision: 0 });
  await assert.rejects(pending, { code: "mac_editor_protocol" });
  await next.close();
});

test("a real piped helper fragments ready and confirms native close", async () => {
  const script = `
    const { createInterface } = require("node:readline");
    const ready = JSON.stringify(${JSON.stringify(ready)});
    process.stdout.write(ready.slice(0, 5));
    setImmediate(() => { process.stdout.write(ready.slice(5) + "\\n"); });
    createInterface({ input: process.stdin }).on("line", line => {
      const { id, op } = JSON.parse(line);
      if (op === "frame") {
        process.stdout.write(JSON.stringify({id, ok:true, revision:0, png:${JSON.stringify(png)}}) + "\\n");
      } else if (op === "close") {
        process.stdout.write(JSON.stringify({id, ok:true}) + "\\n", () => process.exit(0));
      } else process.exit(1);
    });
  `;
  const launch = createMacEditorLauncher(() => spawn(process.execPath, ["-e", script],
    { stdio: ["pipe", "pipe", "ignore"] }));
  const desktop = await launch(editor());
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(desktop.frame(cancelled.signal), { name: "AbortError" });
  assert.deepEqual(await desktop.frame(new AbortController().signal), header);
  await desktop.close();
  await desktop.close();
});

test("permission status from a real child survives native exit and cannot enable an unpackaged helper", async () => {
  const script = 'process.stdout.write(JSON.stringify({event:"unavailable",code:"permission"})+"\\n");';
  const launch = createMacEditorLauncher(() => spawn(process.execPath, ["-e", script],
    { stdio: ["pipe", "pipe", "ignore"] }), limits);
  await assert.rejects(launch(editor()), { code: "mac_editor_permission" });
  assert.equal(macEditorAvailable(), false);
  assert.deepEqual(await macEditorDiagnostics(), {
    installed: false, graphicalSession: false, screenRecording: false, code: "helperUnavailable",
  });
  await assert.rejects(startMacEditor(editor()), /could not complete/);
  let children = 0;
  await assert.rejects(createMacEditorLauncher(() => { children++; throw Error("unexpected spawn"); })(
    { ...editor(), app: "browser" }), { code: "invalid_input" });
  assert.equal(children, 0);
});
