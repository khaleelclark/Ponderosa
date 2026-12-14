import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComputerUseSessions, parseComputerInput } from "../../apps/server/dist/computer-use/session.js";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const click = { kind: "click", x: 5, y: 8 };

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "ponderosa-desktop-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const actions = [];
  const launched = [];
  const failures = [];
  const desktop = {
    width: 100, height: 60,
    frame: async () => png,
    input: async (action, signal) => { signal.throwIfAborted(); actions.push(action); },
    close: async () => {},
  };
  const sessions = new ComputerUseSessions(dir, async opts => {
    launched.push(opts);
    return desktop;
  }, () => failures.push("cleanup"));
  const owner = (runId, agentId = "agent", conversationId = "chat") => {
    const controller = new AbortController();
    return {
      run: { runId }, agentId, agentName: "Fixture",
      conversationId, controller, signal: controller.signal, authorized: () => true,
    };
  };
  return { sessions, desktop, actions, launched, failures, owner };
}

test("the same Run owns the seat, a profile stays within its Chat and Agent, and Stop fences the Run", async t => {
  const { sessions, owner, launched } = fixture(t);
  const a = owner("run-a");
  const b = owner("run-b");
  const desktop = await sessions.open(a, "browser");
  assert.equal((await sessions.open(a, "browser")).id, desktop.id);
  assert.equal(launched.length, 1);
  assert.throws(() => sessions.byAgent(b.run), { code: "desktop_lost" });
  await assert.rejects(sessions.open(b, "browser"), { code: "desktop_busy" });
  await sessions.stop(sessions.byOperator(desktop.id));
  await assert.rejects(sessions.open(a, "browser"), { code: "desktop_stopped" });
  assert.throws(() => sessions.byOperator(desktop.id), { code: "desktop_lost" });
  await sessions.open(b, "browser");
  assert.equal(launched[1].profileDir, launched[0].profileDir);
  await sessions.closeForRun("run-a");
  assert.ok(sessions.status());
  await sessions.closeForRun("run-b");
  await sessions.open(owner("run-c", "agent", "other-chat"), "browser");
  assert.notEqual(launched[2].profileDir, launched[1].profileDir);
  await sessions.shutdown();
});

test("human input preempts an outstanding Agent operation and discards the old observation", async t => {
  const { sessions, owner, desktop, actions } = fixture(t);
  const a = owner("run");
  await sessions.open(a, "editor");
  const session = sessions.byAgent(a.run);
  const { view } = await sessions.frame(session, false);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  desktop.input = async (action, signal) => {
    if (action.kind === "click") {
      started();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    actions.push(action);
  };
  const interrupted = assert.rejects(sessions.input(session, false, click, view.revision), { code: "input_uncertain" });
  await ready;
  // The displayed click predates the Agent's action. It must still yield
  // control, but the stale coordinates must never reach the desktop.
  await assert.rejects(sessions.input(session, true, click, view.revision), { code: "fresh_screen_required" });
  await sessions.input(session, true, { kind: "type", text: "operator text" });
  await interrupted;
  assert.deepEqual(actions, [{ kind: "type", text: "operator text" }]);
  assert.equal(sessions.status().humanActive, true);
  await assert.rejects(sessions.input(session, false, click, view.revision), { code: "fresh_screen_required" });
  const fresh = await sessions.frame(session, false);
  const reply = await sessions.input(session, false, { kind: "key", key: "Enter" }, fresh.view.revision);
  assert.equal(reply.humanActive, false);
  assert.deepEqual(actions[1], { kind: "key", key: "Enter" });
  await sessions.shutdown();
});

test("revocation fences a late screenshot and cleanup failure retains the desktop seat", async t => {
  const { sessions, owner, desktop, failures } = fixture(t);
  const a = owner("run");
  let grant = true;
  a.authorized = () => grant;
  await sessions.open(a, "editor");
  let returnFrame;
  desktop.frame = () => new Promise(resolve => { returnFrame = resolve; });
  desktop.close = async () => { throw new Error("fixture cleanup failure"); };
  const session = sessions.byAgent(a.run);
  const capture = assert.rejects(sessions.frame(session, false), { code: "desktop_lost" });
  grant = false;
  sessions.invalidateIfRestricted();
  returnFrame(png);
  await capture;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(failures, ["cleanup"]);
  assert.equal(sessions.status(), undefined);
  await assert.rejects(sessions.open(owner("other"), "editor"), { code: "desktop_busy" });
  desktop.close = async () => {};
  await sessions.shutdown();
  await assert.rejects(sessions.open(a, "editor"), { code: "desktop_restricted" });
});

test("input validation refuses out-of-bounds coordinates and unexpected key or text specifications", () => {
  for (const invalid of [null, {kind:"click",x:100,y:0}, {kind:"click",x:1.1,y:1},
    {kind:"key",key:"--arbitrary-argument"}, {kind:"key",key:"Control+x;whoami"}, {kind:"type",text:"abc\0def"},
    {kind:"type",text:"🌲".repeat(257)}]) {
    assert.throws(() => parseComputerInput(invalid, 100, 60), { code: "invalid_input" });
  }
});

test("a failed partial launch holds the seat until the driver confirms cleanup", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "ponderosa-desktop-cleanup-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let canClean = false;
  const sessions = new ComputerUseSessions(dir, async () => {
    throw Object.assign(new Error("fixture partial launch"), { retryCleanup: async () => {
      if (!canClean) throw new Error("fixture display remains");
    } });
  }, () => {});
  const owner = {
    run: {runId:"partial"}, agentId:"agent", agentName:"Fixture", conversationId:"chat",
    signal: new AbortController().signal, authorized: () => true,
  };
  await assert.rejects(sessions.open(owner, "editor"), {code:"desktop_unavailable"});
  await assert.rejects(sessions.shutdown(), /fixture display remains/);
  assert.deepEqual(sessions.authorityStatus(), {active:true,closing:true,failed:true});
  await assert.rejects(sessions.open({ ...owner, run:{runId:"other"} }, "editor"), {code:"desktop_busy"});
  canClean = true;
  await sessions.shutdown();
  assert.deepEqual(sessions.authorityStatus(), {active:false,closing:false,failed:false});
});
