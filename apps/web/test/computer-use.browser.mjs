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
    const session = { id: "desk", app: "editor", mode: "separate", agentName: "Fixture Agent",
      width: 640, height: 360, revision: 7, humanActive: false, stopped: false, cursor: { x: 32, y: 36 } };
    let enabled = false, stops = 0, frames = 0, rejectInput = false;
    let macAllowed = false;
    const permissions = { code: "available", screenRecording: false, accessibility: false };
    const requests = [];
    const inputs = [];
    await page.route("**/api/computer-use**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const status = () => ({ enabled, available: true, session: enabled && !session.stopped ? session : undefined,
        macDesktop: mobile ? undefined : { allowed: macAllowed } });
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
        assert.equal(url.searchParams.get("sessionId"), session.id);
        return route.fulfill({ contentType: "image/png", body: png,
          headers: { "x-ponderosa-frame-revision": String(session.revision) } });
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
      if (url.pathname.endsWith("/stop")) {
        assert.deepEqual(request.postDataJSON(), { sessionId: session.id });
        stops++;
        session.stopped = true;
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
    const clicked = page.waitForResponse(response => response.url().endsWith("/input"));
    const position = { x: box.width / 2, y: box.height / 2 };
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
    assert.deepEqual(errors, []);
    await context.close();
  }
});
