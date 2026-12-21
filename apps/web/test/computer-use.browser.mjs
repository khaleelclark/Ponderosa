import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const web = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { createRsbuild } = require("@rsbuild/core");
const { pluginReact } = require("@rsbuild/plugin-react");
const { chromium } = createRequire(new URL("../../server/package.json", import.meta.url))("playwright-core");

test("Computer Use setting and desktop controls on desktop and phone", { timeout: 45_000 }, async t => {
  const root = await mkdtemp(web + "node_modules/computer-use-test-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = root + "/entry.tsx";
  await writeFile(entry, `
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { ComputerUseSettings } from ${JSON.stringify(web + "src/components/ComputerUse")};
    createRoot(document.getElementById("root")!).render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { staleTime: 15_000 } } })}><ComputerUseSettings /></QueryClientProvider>
    );
  `);
  const app = await createRsbuild({
    cwd: web,
    rsbuildConfig: {
      plugins: [pluginReact()],
      source: { entry: { index: entry } },
      output: { distPath: { root: root + "/dist" } },
      server: { host: "127.0.0.1", port: 38438 },
    },
  });
  await app.build();
  const preview = await app.preview();
  t.after(() => preview.server.close());
  const browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || "/usr/bin/google-chrome" });
  t.after(() => browser.close());

  for (const mobile of [false, true]) {
    const context = await browser.newContext({ viewport: { width: mobile ? 390 : 1200, height: 800 }, hasTouch: mobile, isMobile: mobile });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const hit = locator => mobile ? locator.tap() : locator.click();
    const png = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 640; canvas.height = 360;
      const context = canvas.getContext("2d");
      context.fillStyle = "#ccd8e5";
      context.fillRect(0, 0, 640, 360);
      return canvas.toDataURL().split(",")[1];
    }), "base64");
    // Use a real EventTarget so open, error, and cursor delivery can be ordered independently of frames.
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor(url) {
          super();
          this.url = url;
          window.cursorStream = this;
        }
        close() { this.closed = true; }
      };
    });
    let session = { id: "desk", app: "editor", mode: "separate", agentName: "Fixture Agent",
      width: 640, height: 360, revision: 7, humanActive: false, stopped: false, cursor: { x: 32, y: 36 } };
    let enabled = false, stops = 0, frames = 0, rejectInput = false;
    let macAllowed = false, rejectFrame = false, frameEpoch;
    let macSessions;
    const approvals = [];
    let approvalEpoch;
    const permissions = { code: "available", screenRecording: false, accessibility: false };
    const requests = [];
    const inputs = [];
    let heldFrame, frameRequested;
    await page.route("**/api/computer-use**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const status = () => ({ enabled, available: true, session: enabled && !session.stopped ? session : undefined,
        macDesktop: mobile ? undefined : { allowed: macAllowed },
        ...(macSessions && { sessions: macSessions.filter(item => !item.stopped) }) });
      if (url.pathname.endsWith("/mac-desktop/permission")) {
        assert.equal(macAllowed, true);
        if (request.method() === "POST") {
          const { permission } = request.postDataJSON();
          requests.push(permission);
          permissions[permission] = true;
        }
        return route.fulfill({ json: permissions });
      }
      if (url.pathname.endsWith("/frame")) {
        frames++;
        frameRequested?.();
        await heldFrame;
        const id = url.searchParams.get("sessionId");
        assert.ok(id === session.id || macSessions?.some(item => item.id === id && !item.stopped));
        if (rejectFrame) return route.fulfill({ status: 409 });
        return route.fulfill({ contentType: "image/png", body: png,
          headers: {
            "x-ponderosa-frame-revision": String(session.revision),
            ...(frameEpoch === undefined ? {} : {
              "x-ponderosa-frame-epoch": String(frameEpoch),
              "x-ponderosa-frame-proof": "a".repeat(64),
            }),
          } });
      }
      if (url.pathname.endsWith("/input")) {
        const body = request.postDataJSON();
        inputs.push(body);
        assert.equal(body.sessionId, session.id);
        assert.equal(body.revision, session.revision);
        if (rejectInput) return route.fulfill({ status: 409, json: { error: "Inspect the current screen before retrying." } });
        session.revision++;
        return route.fulfill({ json: session });
      }
      if (url.pathname.endsWith("/foreground")) {
        const approval = request.postDataJSON();
        const target = macSessions.find(item => item.id === approval.sessionId);
        assert.equal(target?.awaitingForeground, true);
        approvals.push(approval);
        if (approval.epoch !== approvalEpoch) {
          target.epoch = approvalEpoch;
          return route.fulfill({ status: 409, json: { error: "The pending foreground request changed." } });
        }
        target.awaitingForeground = false;
        target.mode = "foreground";
      }
      if (url.pathname.endsWith("/stop")) {
        const target = (macSessions ?? [session]).find(item => item.id === request.postDataJSON().sessionId);
        assert.ok(target && !target.stopped);
        stops++;
        target.stopped = true;
      }
      if (request.method() === "PATCH") {
        const patch = request.postDataJSON();
        enabled = patch.enabled;
        macAllowed = patch.allowMacDesktop ?? macAllowed;
      }
      return route.fulfill({ json: status() });
    });
    await page.goto(`http://127.0.0.1:${preview.port}`);
    await hit(page.getByRole("checkbox", { name: "Allow Computer Use" }));
    if (!mobile) {
      await hit(page.getByRole("checkbox", { name: "Allow Mac Desktop Control" }));
      const screenRecording = page.getByRole("button", { name: "Request Screen Recording", exact: true });
      const accessibility = page.getByRole("button", { name: "Request Accessibility", exact: true });
      await accessibility.waitFor();
      assert.equal(await screenRecording.isEnabled(), true);
      await hit(accessibility);
      await page.getByText("Lets agents click and type in supported apps. Granted.").waitFor();
      await hit(screenRecording);
      await page.getByText(/Mac Desktop is ready/).waitFor();
      assert.deepEqual(requests, ["accessibility", "screenRecording"]);
      assert.equal(await screenRecording.isDisabled(), true);
      assert.equal(await accessibility.isDisabled(), true);
      permissions.screenRecording = false;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.getByText("Lets agents see supported app windows. Required.").waitFor();
      assert.equal(await screenRecording.isEnabled(), true);
      assert.equal(await accessibility.isDisabled(), true);
    }
    const open = page.getByRole("button", { name: "Open Computer Use Viewer" });
    await hit(open);
    await page.getByText("Editor · Fixture Agent", { exact: true }).waitFor();
    await page.getByLabel("Desktop cursor", { exact: true }).waitFor();
    const screen = page.getByLabel("Desktop screen. Focus to send keyboard input.", { exact: true });
    const box = await screen.boundingBox();
    const position = { x: box.width / 2, y: box.height / 2 };
    rejectFrame = true;
    await page.getByText("Waiting for a desktop frame…").waitFor();
    assert.equal(await screen.getAttribute("tabindex"), "-1");
    assert.equal(await page.getByLabel("Desktop cursor", { exact: true }).count(), 0);
    await (mobile ? screen.tap({ position }) : screen.click({ position }));
    await screen.focus();
    await page.keyboard.press("Enter");
    rejectFrame = false;
    await page.getByLabel("Desktop cursor", { exact: true }).waitFor();
    assert.deepEqual(inputs, []);
    const clicked = page.waitForResponse(response => response.url().endsWith("/input"));
    await (mobile ? screen.tap({ position }) : screen.click({ position }));
    await clicked;
    assert.equal(inputs[0].input.kind, "click");
    assert.ok(Math.abs(inputs[0].input.x - 320) <= 2 && Math.abs(inputs[0].input.y - 180) <= 2);
    const typed = page.waitForResponse(response => response.url().endsWith("/input"));
    if (mobile) {
      await hit(page.getByRole("button", { name: "Keyboard", exact: true }));
      await page.getByLabel("Desktop keyboard", { exact: true }).fill("hello");
    } else await page.keyboard.press("ArrowLeft");
    await typed;
    assert.deepEqual(inputs[1].input, mobile ? { kind: "type", text: "hello" } : { kind: "key", key: "Left" });
    rejectInput = true;
    if (!mobile) {
      await screen.focus();
      await page.keyboard.press("ArrowUp");
      await page.getByText("Inspect the current screen before retrying.").waitFor();
    }
    await hit(page.getByRole("button", { name: "Close Viewer" }));
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(stops, 0);
    const lastFrameCount = frames;
    await hit(open);
    await page.getByLabel("Desktop cursor", { exact: true }).waitFor();
    assert.ok(frames > lastFrameCount);
    await hit(page.getByRole("button", { name: "Stop Desktop" }));
    await page.getByText("Desktop stopped.").waitFor();
    assert.equal(stops, 1);
    await hit(page.getByRole("button", { name: "Close Viewer" }));

    rejectInput = false;
    session = { ...session, id: "mac window", app: "desktop", mode: "background", stopped: false,
      windowId: "1", windowTitle: "Draft window", awaitingForeground: true };
    const second = { ...session, id: "other window", windowId: "2", windowTitle: "Other window", awaitingForeground: false };
    macSessions = [session, second];
    frameEpoch = 10;
    approvalEpoch = 10;
    await hit(open);
    await page.waitForFunction(() => window.cursorStream);
    const streamUrl = new URL(await page.evaluate(() => window.cursorStream.url), page.url());
    assert.equal(streamUrl.pathname, "/api/computer-use/cursor");
    assert.equal(streamUrl.searchParams.get("sessionId"), session.id);
    assert.equal(streamUrl.searchParams.get("stream"), "1");
    const emitCursor = (epoch, x) => page.evaluate(({ epoch, x }) => {
      window.cursorStream.dispatchEvent(new MessageEvent("cursor", {
        data: JSON.stringify({ epoch, cursor: { epoch, x, y: 36, width: 640, height: 360 } }),
      }));
    }, { epoch, x });
    const streamEvent = kind => page.evaluate(kind => {
      window.cursorStream["on" + kind]();
    }, kind);
    const cursor = page.getByLabel("Desktop cursor", { exact: true });
    await streamEvent("open");
    await emitCursor(10, 64);
    await cursor.waitFor();
    const firstPosition = await cursor.evaluate(node => node.getBoundingClientRect().x);
    const beforeMacInput = inputs.length;
    const [macClick] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/computer-use/input")),
      mobile ? screen.tap({ position }) : screen.click({ position }),
    ]);
    assert.equal(macClick.status(), 200);
    assert.equal(inputs.length, beforeMacInput + 1);
    assert.equal(inputs.at(-1).viewerProof, "a".repeat(64));

    // Revision remains fixed while the next frame request is held.
    let releaseFrame;
    heldFrame = new Promise(resolve => { releaseFrame = resolve; });
    await new Promise(resolve => { frameRequested = resolve; });
    frameRequested = undefined;
    await emitCursor(10, 320);
    await cursor.waitFor();
    await page.waitForFunction(first => {
      const dot = document.querySelector('[aria-label="Desktop cursor"]');
      return dot && dot.getBoundingClientRect().x > first + 40;
    }, firstPosition);

    await emitCursor(11, 400);
    await cursor.waitFor({ state: "detached" });
    await emitCursor(10, 64);
    assert.equal(await cursor.count(), 0);
    frameEpoch = 11;
    releaseFrame();
    heldFrame = undefined;
    await cursor.waitFor();
    await streamEvent("error");
    await cursor.waitFor({ state: "detached" });
    await streamEvent("open");
    assert.equal(await cursor.count(), 0);
    await emitCursor(11, 160);
    await cursor.waitFor();
    const target = page.getByRole("combobox", { name: "Desktop session" });
    const approve = page.getByRole("button", { name: "Allow Foreground Control" });
    await approve.waitFor();
    assert.equal(await approve.isDisabled(), true);
    session.epoch = 10;
    await page.waitForFunction(() => {
      const button = [...document.querySelectorAll("button")].find(item => item.textContent === "Allow Foreground Control");
      return button && !button.disabled;
    });
    assert.deepEqual(approvals, []);
    await target.selectOption(second.id);
    await page.getByText("Background control · Other window", { exact: true }).waitFor();
    await cursor.waitFor({ state: "detached" });
    assert.equal(await approve.count(), 0);
    await page.waitForFunction(() => window.cursorStream.url.includes("other%20window"));
    await target.selectOption(session.id);
    await approve.waitFor();
    approvalEpoch = 11;
    await hit(approve);
    await page.getByText("The pending foreground request changed.", { exact: true }).waitFor();
    assert.deepEqual(approvals, [{ sessionId: session.id, epoch: 10 }]);
    await page.getByText("Background control · Draft window", { exact: true }).waitFor();
    await hit(approve);
    await page.getByText("Foreground control · Draft window", { exact: true }).waitFor();
    assert.deepEqual(approvals, [{ sessionId: session.id, epoch: 10 }, { sessionId: session.id, epoch: 11 }]);
    await approve.waitFor({ state: "detached" });
    await hit(page.getByRole("button", { name: "Take Over" }));
    await page.getByText("Background control · Other window", { exact: true }).waitFor();
    assert.equal(stops, 2);
    assert.equal(second.stopped, false);
    await hit(page.getByRole("button", { name: "Close Viewer" }));
    await page.waitForFunction(() => window.cursorStream.closed);
    assert.equal(stops, 2);
    assert.deepEqual(errors, []);
    await context.close();
  }
});
