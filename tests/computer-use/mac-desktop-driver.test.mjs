import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
  createMacDesktopLauncher, macDesktopAvailable, macDesktopDiagnostics,
  MacDesktopStartupCleanupError, startMacDesktop,
} from "../../apps/server/dist/computer-use/mac-desktop-driver.js";

const ready = { event: "ready", revision: 0, mode: "separate", width: 640, height: 360 };
const header = Buffer.from("89504e470d0a1a0a0000000d4948445200000280000001680802000000000000000000000049454e44ae426082", "hex");
const png = header.toString("base64");
const limits = { startup: 200, response: 250, graceful: 30, kill: 25 };
const desktopOptions = (onOperatorInput = () => {}, onScreenChange = () => {}) => ({
  app: "desktop", signal: new AbortController().signal, onOperatorInput, onScreenChange,
});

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
  return { child, requests, kills, finish, reply, launch: createMacDesktopLauncher(() => child, limits) };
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
  const options = desktopOptions();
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

test("a protected Mac input refusal reports that input did not apply", async () => {
  const f = fixture();
  const options = desktopOptions();
  const desktop = await f.launch(options);
  await takeFrame(f, desktop);
  const input = desktop.input({ kind: "type", text: "fixture" }, options.signal);
  const id = f.requests.at(-1).id;
  f.reply({ id, ok: false, code: "secureInput" });
  await assert.rejects(input, { code: "mac_desktop_secure_input" });
  assert.equal(desktop.lost.aborted, false);
  await desktop.close();
});

test("local input invalidates both an old frame and a newer in-flight capture", async () => {
  let interventions = 0;
  const f = fixture();
  const options = desktopOptions(() => { interventions++; });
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
  const desktop = await f.launch(desktopOptions());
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
  const denied = fixture({ startup: { event: "unavailable", code: "screenRecording" } });
  await assert.rejects(denied.launch(desktopOptions()), { code: "mac_desktop_screen_recording" });
  const stuck = fixture({ autoExit: false, startup: null });
  const launch = createMacDesktopLauncher(() => stuck.child, { ...limits, startup: 25 });
  let error;
  await assert.rejects(launch(desktopOptions()), value => {
    error = value;
    return value instanceof MacDesktopStartupCleanupError;
  });
  assert.deepEqual(stuck.kills, ["SIGTERM", "SIGKILL"]);
  stuck.finish();
  await error.retryCleanup();

  const f = fixture({ autoExit: false });
  const desktop = await f.launch(desktopOptions());
  await assert.rejects(desktop.close(), /timed out/);
  await assert.rejects(desktop.frame(new AbortController().signal), /complete/);
  assert.equal(f.requests.filter(r => r.op === "close").length, 1);
  f.finish();
  await desktop.close();
});

test("malformed frames and out-of-order replies fail closed", async () => {
  const f = fixture();
  const desktop = await f.launch(desktopOptions());
  const capture = desktop.frame(new AbortController().signal);
  responds(f, "frame", { png: "AAAA", revision: 0 });
  await assert.rejects(capture, { code: "mac_desktop_protocol" });
  assert.equal(desktop.lost.aborted, true);
  await desktop.close();

  const wrongId = fixture();
  const next = await wrongId.launch(desktopOptions());
  const pending = next.frame(new AbortController().signal);
  wrongId.reply({ id: 999, ok: true, png, revision: 0 });
  await assert.rejects(pending, { code: "mac_desktop_protocol" });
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
  const launch = createMacDesktopLauncher(() => spawn(process.execPath, ["-e", script],
    { stdio: ["pipe", "pipe", "ignore"] }));
  const desktop = await launch(desktopOptions());
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(desktop.frame(cancelled.signal), { name: "AbortError" });
  assert.deepEqual(await desktop.frame(new AbortController().signal), header);
  await desktop.close();
  await desktop.close();
});

test("permission status from a real child survives native exit and cannot enable an unpackaged helper", async () => {
  const script = 'process.stdout.write(JSON.stringify({event:"unavailable",code:"screenRecording"})+"\\n");';
  const launch = createMacDesktopLauncher(() => spawn(process.execPath, ["-e", script],
    { stdio: ["pipe", "pipe", "ignore"] }), limits);
  await assert.rejects(launch(desktopOptions()), { code: "mac_desktop_screen_recording" });
  assert.equal(macDesktopAvailable(), false);
  assert.deepEqual(await macDesktopDiagnostics(), { code: "helperUnavailable" });
  await assert.rejects(startMacDesktop(desktopOptions(), "com.apple.TextEdit"), /could not complete/);
  let children = 0;
  await assert.rejects(createMacDesktopLauncher(() => { children++; throw Error("unexpected spawn"); })(
    { ...desktopOptions(), app: "browser" }), { code: "invalid_input" });
  assert.equal(children, 0);
});

test("an app switch fences a displayed frame without recording an operator action", async () => {
  let interventions = 0;
  let changes = 0;
  const f = fixture();
  const options = desktopOptions(() => { interventions++; }, () => { changes++; });
  const desktop = await f.launch(options);
  await takeFrame(f, desktop);
  f.reply({ event: "screenChanged", revision: 1 });
  await assert.rejects(desktop.input({ kind: "click", x: 10, y: 10 }, options.signal), /fresh/);
  assert.equal(changes, 1);
  assert.equal(interventions, 0);
  const closing = desktop.close();
  responds(f, "close", {});
  f.finish();
  await closing;
});

test("Stop terminates the Mac helper even while a native action is waiting", async () => {
  const f = fixture({ autoExit: false });
  const controller = new AbortController();
  const desktop = await f.launch({ ...desktopOptions(), signal: controller.signal });
  await takeFrame(f, desktop);
  const input = desktop.input({ kind: "click", x: 10, y: 10 }, controller.signal);
  const rejected = assert.rejects(input, { name: "AbortError" });
  controller.abort();
  assert.deepEqual(f.kills, ["SIGTERM"]);
  await rejected;
  await assert.rejects(desktop.frame(controller.signal), { name: "AbortError" });
  let stopped = false;
  const closing = desktop.close().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  f.finish();
  await closing;
  assert.deepEqual(f.requests.map(r => r.op), ["frame", "input"]);
});

test("rejects oversized dimensions before accepting Mac screen frames", async () => {
  const f = fixture({ startup: { ...ready, width: 1920, height: 900 } });
  await assert.rejects(f.launch(desktopOptions()), { code: "mac_desktop_protocol" });
});

test("Mac preview uses a distinct command and cannot grant or consume the native observation", async () => {
  const f = fixture();
  const options = desktopOptions();
  const desktop = await f.launch(options);
  const preview = async () => {
    const frame = desktop.frame(options.signal, true);
    responds(f, "preview", { revision: 0, png });
    await frame;
  };
  await preview();
  await assert.rejects(desktop.input({ kind: "key", key: "Enter" }, options.signal), { code: "fresh_screen_required" });
  await takeFrame(f, desktop);
  await preview();
  const failing = desktop.frame(options.signal, true);
  const previewId = f.requests.at(-1).id;
  f.reply({ id: previewId, ok: false, code: "imageFailed" });
  await assert.rejects(failing, { code: "mac_desktop_unavailable" });
  const input = desktop.input({ kind: "key", key: "Enter" }, options.signal);
  assert.equal(responds(f, "input", { revision: 1 }).revision, 0);
  await input;
  const close = desktop.close();
  responds(f, "close", {});
  f.finish();
  await close;
});

test("local handoff reports readiness without granting input authority", async () => {
  const f = fixture();
  const { signal } = desktopOptions();
  const desktop = await f.launch(desktopOptions());
  const handoff = desktop.localReady("control", signal);
  assert.equal(responds(f, "handoff", { ready: true }).target, "control");
  assert.equal(await handoff, true);
  await assert.rejects(desktop.input({ kind: "focus" }, signal), { code: "fresh_screen_required" });
  await takeFrame(f, desktop);
  const focus = desktop.input({ kind: "focus" }, signal);
  assert.equal(responds(f, "input", { revision: 1 }).input.kind, "focus");
  await focus;
  await assert.rejects(desktop.input({ kind: "type", text: "after focus" }, signal), { code: "fresh_screen_required" });
  const close = desktop.close();
  responds(f, "close", {});
  f.finish();
  await close;
});

test("click refusals identify the native guard and a dispatch returns only its method", async () => {
  const f = fixture();
  const options = desktopOptions();
  const desktop = await f.launch(options);
  const click = { kind: "click", x: 50, y: 50 };
  for (const [native, code] of [
    ["observationMismatch", "mac_observation_mismatch"],
    ["localInputSinceObservation", "mac_local_input_since_observation"],
    ["geometryChanged", "mac_app_geometry_changed"],
    ["clickHitUnavailable", "mac_click_hit_unavailable"],
    ["clickTargetMismatch", "mac_click_target_mismatch"],
    ["clickTargetChanged", "mac_click_target_changed"],
  ]) {
    await takeFrame(f, desktop);
    const input = desktop.input(click, options.signal);
    f.reply({ id: f.requests.at(-1).id, ok: false, code: native });
    await assert.rejects(input, { code });
  }
  for (const [index, method] of ["accessibility", "foreground"].entries()) {
    await takeFrame(f, desktop, index);
    const input = desktop.input(click, options.signal);
    responds(f, "input", { revision: index + 1, dispatch: method });
    assert.deepEqual(await input, { method });
  }
  const closing = desktop.close();
  responds(f, "close", {});
  f.finish();
  await closing;
});

test("typing refusals distinguish an unbound field from uncertain delivery", async () => {
  const f = fixture();
  const options = desktopOptions();
  const desktop = await f.launch(options);
  for (const [native, code] of [
    ["editableTargetRequired", "mac_editable_target_required"],
    ["focusChanged", "mac_app_focus_changed"],
    ["actionUncertain", "input_uncertain"],
  ]) {
    await takeFrame(f, desktop);
    const input = desktop.input({kind: "type", text: "marker"}, options.signal);
    f.reply({ id: f.requests.at(-1).id, ok: false, code: native });
    await assert.rejects(input, { code });
    await assert.rejects(desktop.input({kind: "type", text: "marker"}, options.signal), { code: "fresh_screen_required" });
  }
  const closing = desktop.close();
  responds(f, "close", {});
  f.finish();
  await closing;
});

test("a successor invalidates the transitioning preview and still requires an active frame", async () => {
  let changes = 0;
  const f = fixture();
  const options = desktopOptions(undefined, () => { changes++; });
  const desktop = await f.launch(options);
  await takeFrame(f, desktop);
  const input = desktop.input({kind: "menu", path: ["File", "New"]}, options.signal);
  const attempted = f.requests.at(-1);
  f.reply({ id: attempted.id, ok: false, code: "actionUncertain" });
  await assert.rejects(input, { code: "input_uncertain" });

  const transitioning = desktop.frame(options.signal, true);
  f.reply({ event: "screenChanged", revision: 1 });
  responds(f, "preview", { revision: 1, png });
  await assert.rejects(transitioning, { code: "fresh_screen_required" });
  const display = desktop.frame(options.signal, true);
  responds(f, "preview", { revision: 1, png });
  await display;
  await assert.rejects(desktop.input({kind: "type", text: "marker"}, options.signal),
    { code: "fresh_screen_required" });
  await takeFrame(f, desktop, 1);
  const fresh = desktop.input({kind: "click", x: 50, y: 50}, options.signal);
  responds(f, "input", { revision: 2, dispatch: "accessibility" });
  await fresh;
  assert.equal(changes, 1);
  assert.deepEqual(f.requests.filter(r => r.op === "input").map(r => r.input.kind), ["menu", "click"]);

  const closing = desktop.close();
  responds(f, "close", {});
  f.finish();
  await closing;
});
