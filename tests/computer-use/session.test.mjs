import assert from "node:assert/strict";
import test from "node:test";
import { ComputerUseInputRefusal, ComputerUseSessions, parseComputerInput } from "../../apps/server/dist/computer-use/session.js";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const click = { kind: "click", x: 5, y: 8 };

function fixture() {
  const actions = [];
  const launched = [];
  const failures = [];
  const desktop = {
    width: 100, height: 60,
    frame: async () => png,
    input: async (action, signal) => { signal.throwIfAborted(); actions.push(action); },
    close: async () => {},
  };
  const sessions = new ComputerUseSessions(async opts => {
    launched.push(opts);
    return desktop;
  }, () => failures.push("cleanup"));
  const owner = runId => {
    const controller = new AbortController();
    return {
      run: { runId }, agentName: "Fixture",
      controller, signal: controller.signal, authorized: () => true,
    };
  };
  return { sessions, desktop, actions, launched, failures, owner };
}

test("the same Run owns the seat and Stop fences the Run", async () => {
  const { sessions, owner, launched } = fixture();
  const a = owner("run-a");
  const b = owner("run-b");
  const desktop = await sessions.open(a, "editor");
  assert.equal((await sessions.open(a, "editor")).id, desktop.id);
  assert.equal(launched.length, 1);
  assert.throws(() => sessions.byAgent(b.run), { code: "desktop_lost" });
  await assert.rejects(sessions.open(b, "editor"), { code: "desktop_busy" });
  await sessions.stop(sessions.byOperator(desktop.id));
  await assert.rejects(sessions.open(a, "editor"), { code: "desktop_stopped" });
  assert.throws(() => sessions.byOperator(desktop.id), { code: "desktop_lost" });
  await sessions.open(b, "editor");
  await sessions.closeForRun("run-a");
  assert.ok(sessions.status());
  await sessions.closeForRun("run-b");
  await sessions.shutdown();
});

test("human input preempts an outstanding Agent operation and discards the old observation", async () => {
  const { sessions, owner, desktop, actions } = fixture();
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

test("local desktop intervention invalidates the frame and cancels Agent input", async () => {
  const { sessions, owner, desktop, launched, actions } = fixture();
  const a = owner("run");
  const reports = [];
  a.report = phase => reports.push(phase);
  desktop.mode = "foreground";
  assert.equal((await sessions.open(a, "editor")).mode, "foreground");
  const session = sessions.byAgent(a.run);
  const { view } = await sessions.frame(session, false);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const originalInput = desktop.input;
  desktop.input = async (action, signal) => {
    started();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const interrupted = assert.rejects(sessions.input(session, false, click, view.revision), { code: "input_uncertain" });
  await ready;
  launched[0].onOperatorInput();
  await interrupted;
  desktop.input = originalInput;
  assert.deepEqual(actions, []);
  assert.equal(sessions.status().humanActive, true);
  await assert.rejects(sessions.input(session, false, click, view.revision), { code: "fresh_screen_required" });
  const fresh = await sessions.waitForOperator(session);
  await sessions.input(session, false, click, fresh.view.revision);
  assert.deepEqual(actions, [click]);
  assert.deepEqual(reports, ["opened", "operator", "waiting", "resumed"]);
  await sessions.shutdown();
  launched[0].onOperatorInput();
  assert.deepEqual(reports, ["opened", "operator", "waiting", "resumed", "closed"]);
});

test("foreground viewer typing refreshes the native observation for every input", async () => {
  const { sessions, owner, desktop, actions } = fixture();
  const a = owner("run");
  desktop.mode = "foreground";
  let fresh = false;
  desktop.frame = async () => { fresh = true; return png; };
  desktop.input = async input => {
    assert.equal(fresh, true);
    fresh = false;
    actions.push(input.text);
  };
  const view = await sessions.open(a, "editor");
  const session = sessions.byOperator(view.id);
  const next = await sessions.input(session, true, { kind: "type", text: "first" }, view.revision);
  await sessions.input(session, true, { kind: "type", text: "second" }, next.revision);
  assert.deepEqual(actions, ["first", "second"]);
  await sessions.shutdown();
});

test("confirmed foreground refusal fences the frame without reporting an operator action", async () => {
  const { sessions, owner, desktop } = fixture();
  const a = owner("run");
  const reports = [];
  a.report = phase => reports.push(phase);
  desktop.mode = "foreground";
  desktop.input = async () => {
    throw new ComputerUseInputRefusal(409, "mac_editor_focus_required", "Select the Editor.");
  };
  const view = await sessions.open(a, "editor");
  const session = sessions.byOperator(view.id);
  const { view: frame } = await sessions.frame(session, false);
  const input = { kind: "type", text: "fixture" };
  await assert.rejects(sessions.input(session, false, input, frame.revision), { code: "mac_editor_focus_required" });
  await assert.rejects(sessions.input(session, true, input, frame.revision), { code: "fresh_screen_required" });
  await assert.rejects(sessions.input(session, true, input, sessions.status().revision), { code: "mac_editor_focus_required" });
  assert.equal(sessions.status().humanActive, true);
  await sessions.frame(session, false);
  assert.deepEqual(reports, ["opened"]);
  await sessions.shutdown();
});

test("revocation fences a late screenshot and cleanup failure retains the desktop seat", async () => {
  const { sessions, owner, desktop, failures } = fixture();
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

test("a failed partial launch holds the seat until the driver confirms cleanup", async () => {
  let canClean = false;
  const sessions = new ComputerUseSessions(async () => {
    throw Object.assign(new Error("fixture partial launch"), { retryCleanup: async () => {
      if (!canClean) throw new Error("fixture display remains");
    } });
  }, () => {});
  const owner = {
    run: {runId:"partial"}, agentName:"Fixture",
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

test("Mac app menu paths are bounded and unavailable to other drivers", () => {
  const menu = { kind: "menu", path: ["File", "New"] };
  assert.deepEqual(parseComputerInput(menu, 100, 60, "desktop"), menu);
  assert.throws(() => parseComputerInput(menu, 100, 60, "browser"), { code: "invalid_input" });
  assert.throws(() => parseComputerInput({ kind: "menu", path: ["File", ""] }, 100, 60, "desktop"), { code: "invalid_input" });
});

test("a second Mac target requires a new seat even for the same Run", async () => {
  const { sessions, owner } = fixture();
  const run = owner("background-app");
  const first = await sessions.open(run, "desktop", undefined, "com.apple.calculator");
  assert.equal((await sessions.open(run, "desktop", undefined, "com.apple.calculator")).id, first.id);
  await assert.rejects(sessions.open(run, "desktop", undefined, "com.apple.TextEdit"), { code: "desktop_busy" });
  await sessions.shutdown();
});

test("Mac Desktop validates keys and pointer gestures before dispatch", () => {
  for (const key of ["Return", "Enter", "Shift+Return", "Shift+Enter", "Tab", "Command+A", "Control+A"]) {
    assert.deepEqual(parseComputerInput({ kind: "key", key }, 100, 60, "desktop"), { kind: "key", key });
  }
  for (const key of ["Super+Return", "Return\n", "Command+X;whoami"]) {
    assert.throws(() => parseComputerInput({ kind: "key", key }, 100, 60, "desktop"), { code: "invalid_input" });
  }
  const drag = { kind: "drag", x: 10, y: 10, toX: 30, toY: 35 };
  const scroll = { kind: "scroll", x: 10, y: 10, deltaX: 0, deltaY: -250 };
  for (const gesture of [drag, scroll]) {
    assert.deepEqual(parseComputerInput(gesture, 100, 60, "desktop"), gesture);
    assert.throws(() => parseComputerInput(gesture, 100, 60, "browser"), { code: "invalid_input" });
  }
  assert.throws(() => parseComputerInput({ ...drag, toX: 100 }, 100, 60, "desktop"), { code: "invalid_input" });
  assert.throws(() => parseComputerInput({ ...scroll, deltaY: 1001 }, 100, 60, "desktop"), { code: "invalid_input" });
});

test("Mac windows can run in parallel while exact windows and foreground stay exclusive", async () => {
  const { sessions, owner, desktop } = fixture();
  const a = owner("window-a");
  const b = owner("window-b");
  const conflict = owner("conflict");
  const make = (windowId, mode) => async () => ({ ...desktop, windowId, mode });
  const chrome = "com.google.chrome";
  await sessions.open(a, "desktop", make("pid:10", "foreground"), chrome, { windowId: "pid:10", foreground: true });
  await assert.rejects(sessions.open(conflict, "desktop", make("pid:20", "foreground"), chrome,
    { windowId: "pid:20", foreground: true }), { code: "mac_foreground_busy" });
  await assert.rejects(sessions.open(conflict, "desktop", make("pid:10", "background"), chrome,
    { windowId: "pid:10", foreground: false }), { code: "mac_window_busy" });
  await sessions.open(b, "desktop", make("pid:20", "background"), chrome, { windowId: "pid:20", foreground: false });
  assert.equal(sessions.statuses().length, 2);
  await sessions.stop(sessions.byAgent(a.run));
  assert.deepEqual(sessions.statuses().map(view => view.windowId), ["pid:20"]);
  await sessions.shutdown();
});

test("Mac viewer coordinates require the painted frame, even when the revision did not change", async () => {
  const { sessions, owner, desktop, actions } = fixture();
  const operator = owner("viewer-proof");
  await sessions.open(operator, "desktop", undefined, "com.google.Chrome", { foreground: false });
  const session = sessions.byAgent(operator.run);
  let screen = Buffer.concat([png, Buffer.from("target")]);
  desktop.frame = async () => screen;
  const original = await sessions.frame(session, true);
  screen = Buffer.concat([png, Buffer.from("decoy!")]);
  const changed = await sessions.frame(session, true);
  assert.equal(changed.view.revision, original.view.revision);
  await assert.rejects(sessions.input(session, true, click, original.view.revision, original.viewerProof),
    { code: "fresh_screen_required" });
  assert.deepEqual(actions, []);
  const refreshed = await sessions.frame(session, true);
  await sessions.input(session, true, click, refreshed.view.revision, refreshed.viewerProof);
  assert.deepEqual(actions, [click]);
  await sessions.shutdown();
});

test("foreground handoff is explicit and cursor moves before an input receipt", async () => {
  const { sessions, owner, desktop, launched } = fixture();
  const a = owner("handoff");
  desktop.windowId = "pid:10";
  desktop.mode = "background";
  desktop.enterForeground = async () => { desktop.mode = "foreground"; };
  await sessions.open(a, "desktop", undefined, "com.apple.Safari", { windowId: desktop.windowId, foreground: false });
  const session = sessions.byAgent(a.run);
  const first = await sessions.frame(session, false);
  await assert.rejects(sessions.approveForeground(session, first.epoch), { code: "mac_foreground_not_requested" });
  desktop.input = async () => {
    throw new ComputerUseInputRefusal(409, "mac_app_foreground_required", "Foreground required.");
  };
  await assert.rejects(sessions.input(session, false, click, first.view.revision), { code: "mac_app_foreground_required" });
  assert.equal(sessions.status().awaitingForeground, true);
  await assert.rejects(sessions.approveForeground(session, first.epoch), { code: "fresh_screen_required" });
  await sessions.approveForeground(session, sessions.status().epoch);
  const fresh = await sessions.frame(session, false);
  assert.equal(fresh.view.mode, "foreground");
  assert.notEqual(fresh.epoch, first.epoch);
  const updates = [];
  const unwatch = sessions.watchCursor(session, view => updates.push(view));
  const posted = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  desktop.input = async () => {
    launched[0].onCursor(5, 8);
    posted.resolve();
    await receipt.promise;
  };
  const input = sessions.input(session, false, click, fresh.view.revision);
  await posted.promise;
  assert.deepEqual(sessions.cursor(session), { epoch: fresh.epoch, cursor: { x: 5, y: 8, width: 100, height: 60, epoch: fresh.epoch } });
  assert.deepEqual(updates.at(-1), sessions.cursor(session));
  receipt.resolve();
  await input;
  launched[0].onScreenChange();
  assert.deepEqual(sessions.cursor(session), { epoch: fresh.epoch + 1 });
  assert.deepEqual(updates.at(-1), { epoch: fresh.epoch + 1 });
  unwatch();
  await sessions.close(session);
  await assert.rejects(sessions.open(a, "desktop", undefined, "com.apple.Safari",
    { windowId: desktop.windowId, foreground: true }), { code: "mac_app_foreground_required" });
  await sessions.shutdown();
});

for (const order of ["input before preview finishes", "input after preview finishes", "preview fails", "preview is canceled"]) {
  test(`passive Mac viewing preserves the Agent observation when ${order}`, async () => {
    const { sessions, owner, desktop, actions } = fixture();
    const a = owner("observed-mac");
    const view = await sessions.open(a, "desktop");
    const session = sessions.byAgent(a.run);
    let capturedFocus = 0, previewCount = 0;
    const preview = Promise.withResolvers();
    desktop.frame = async (_signal, passive) => {
      if (passive) {
        previewCount++;
        return preview.promise;
      }
      capturedFocus++;
      return png;
    };
    desktop.input = async action => {
      assert.equal(capturedFocus, 1);
      actions.push(action);
    };
    const observed = await sessions.frame(session, false);
    const polling = sessions.frame(sessions.byOperator(view.id), true);
    assert.equal(previewCount, 1);
    const otherViewer = await sessions.frame(sessions.byOperator(view.id), true);
    assert.equal(otherViewer.view.revision, observed.view.revision);
    assert.equal(previewCount, 1);
    let action;
    if (order === "input before preview finishes") {
      action = sessions.input(session, false, click, observed.view.revision);
      await Promise.resolve();
      assert.equal(actions.length, 0);
      assert.equal((await sessions.frame(session, true)).view.revision, observed.view.revision);
      assert.equal(previewCount, 1);
    }
    if (order === "preview fails" || order === "preview is canceled") {
      preview.reject(order === "preview is canceled" ? new DOMException("Canceled", "AbortError") : new Error("capture refused"));
      await assert.rejects(polling, { code: "frame_unavailable" });
    } else {
      preview.resolve(png);
      assert.equal((await polling).view.revision, observed.view.revision);
    }
    await (action ?? sessions.input(session, false, click, observed.view.revision));
    assert.deepEqual(actions, [click]);
    await assert.rejects(sessions.input(session, false, click, observed.view.revision), { code: "fresh_screen_required" });
    await sessions.shutdown();
  });
}

test("a second Agent observation supersedes the first under a new revision", async () => {
  const { sessions, owner, actions } = fixture();
  const a = owner("run");
  await sessions.open(a, "desktop");
  const session = sessions.byAgent(a.run);
  const first = await sessions.frame(session, false);
  const second = await sessions.frame(session, false);
  assert.notEqual(first.view.revision, second.view.revision);
  await assert.rejects(sessions.input(session, false, click, first.view.revision), { code: "fresh_screen_required" });
  await sessions.input(session, false, click, second.view.revision);
  assert.deepEqual(actions, [click]);
  await sessions.shutdown();
});

for (const interrupt of ["Stop", "operator input"]) {
  test(`${interrupt} fences an Agent action waiting for a passive Mac frame`, async () => {
    const { sessions, owner, desktop, actions } = fixture();
    const a = owner("run");
    await sessions.open(a, "desktop");
    const session = sessions.byAgent(a.run);
    const preview = Promise.withResolvers();
    desktop.frame = async (_signal, passive) => passive ? preview.promise : png;
    const { view } = await sessions.frame(session, false);
    const polling = sessions.frame(session, true);
    if (interrupt === "Stop") polling.catch(() => {});
    const agent = assert.rejects(sessions.input(session, false, click, view.revision), {
      code: interrupt === "Stop" ? "desktop_lost" : "fresh_screen_required",
    });
    const operatorAction = { kind: "type", text: "operator fixture" };
    const control = interrupt === "Stop"
      ? sessions.stop(session)
      : sessions.input(session, true, operatorAction, sessions.status().revision);
    preview.resolve(png);
    if (interrupt === "Stop") await assert.rejects(polling, { code: "desktop_lost" });
    else await polling;
    await control;
    await agent;
    assert.deepEqual(actions, interrupt === "Stop" ? [] : [operatorAction]);
    await sessions.shutdown();
  });
}

test("native local focus resumes the same Run and grants a fresh observation", async () => {
  const { sessions, owner, desktop, actions } = fixture();
  const a = owner("native-handoff");
  const reports = [];
  a.report = phase => reports.push(phase);
  const view = await sessions.open(a, "desktop");
  const session = sessions.byAgent(a.run);
  const first = await sessions.frame(session, false);
  const probe = Promise.withResolvers();
  desktop.localReady = async target => {
    assert.equal(target, "control");
    return probe.promise;
  };
  const waiting = sessions.waitForOperator(session, "control");
  assert.equal((await sessions.frame(session, true)).view.id, view.id);
  await assert.rejects(sessions.input(session, false, click, first.view.revision), { code: "fresh_screen_required" });
  probe.resolve(true);
  const next = await waiting;
  assert.equal(next.view.id, view.id);
  assert.notEqual(next.view.revision, first.view.revision);
  await sessions.input(session, false, { kind: "focus" }, next.view.revision);
  assert.deepEqual(actions, [{ kind: "focus" }]);
  assert.deepEqual(reports, ["opened", "waiting", "operator", "resumed"]);
  await sessions.shutdown();
});

test("a Mac window transition clears the previous cursor and observation without taking control", async () => {
  const { sessions, owner, launched, actions } = fixture();
  const agent = owner("window-transition");
  const opened = await sessions.open(agent, "desktop");
  const session = sessions.byAgent(agent.run);
  const { view } = await sessions.frame(session, false);
  const clicked = await sessions.input(session, false, click, view.revision);
  assert.deepEqual(clicked.cursor, { x: click.x, y: click.y });

  launched[0].onScreenChange();
  assert.equal(sessions.status().cursor, undefined);
  assert.equal(sessions.status().humanActive, false);
  assert.equal(sessions.status().id, opened.id);
  await assert.rejects(sessions.input(session, false, click, clicked.revision), { code: "fresh_screen_required" });
  const fresh = await sessions.frame(session, false);
  await sessions.input(session, false, click, fresh.view.revision);
  assert.deepEqual(actions, [click, click]);
  await sessions.shutdown();
});
