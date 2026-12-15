import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startMacBrowserComputerUse } from "../../apps/server/dist/computer-use/mac-browser-driver.js";
import { ComputerUseSessions } from "../../apps/server/dist/computer-use/session.js";

const chrome = process.env.PONDEROSA_MAC_BROWSER_TEST_CHROME;
test("Mac Browser keeps the exact viewer tab through synthetic MFA and reopens its leased profile", {
  skip: process.platform !== "darwin" || !chrome ? "requires authorized disposable Chrome on macOS" : false,
  timeout: 45000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "ponderosa-mac-browser-test-"));
  const profileRoot = join(root, "browser-profiles");
  const profileId = randomUUID();
  const profileDir = join(profileRoot, profileId);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const executable = join(root, "chrome-fixture");
  // Only this synthetic test bypasses the interactive keychain. Production
  // never receives this switch or a test profile.
  assert.ok(!chrome.includes("'"));
  await writeFile(executable, `#!/bin/sh\nexec '${chrome}' --use-mock-keychain --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' "$@"\n`, { mode: 0o700 });
  const lease = {
    profileId, profileMode: "trusted", driver: { profileDir, retainProfile: true },
    release: () => assert.fail("Engine owns profile lease release"),
  };
  let attempts = 0;
  let laterSignedIn = false;
  let decoyEffects = 0;
  const site = createServer((req, res) => {
    if (req.url === "/confirm" && req.method === "POST") {
      let body = "";
      req.on("data", data => { body += data; });
      req.on("end", () => {
        attempts++;
        const match = body === "mfa=381942";
        res.writeHead(303, { Location: "/receipt",
          ...(match && { "Set-Cookie": "synthetic=verified; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict" }) });
        res.end();
      });
      return;
    }
    if (req.url === "/decoy-effect") decoyEffects++;
    if (req.url === "/later") laterSignedIn ||= req.headers.cookie === "synthetic=verified";
    res.setHeader("Content-Type", "text/html");
    res.end(req.url === "/" ? `<!doctype html><title>Disposable sign-in</title>
      <a style="position:absolute;left:20px;top:20px;width:160px;height:30px" href="/decoy" target="_blank">Open decoy</a>
      <form method=post action="/confirm"><input name=mfa aria-label="Synthetic MFA code"
      style="position:absolute;left:20px;top:100px;width:160px;height:30px">
      <button style="position:absolute;left:20px;top:160px;width:160px;height:30px">Confirm</button></form>`
      : req.url === "/decoy" ? '<form action="/decoy-effect"><button style="position:absolute;left:20px;top:160px">Decoy</button></form>'
        : '<p>Synthetic receipt</p>');
  });
  await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
  const start = `http://127.0.0.1:${site.address().port}`;
  let url = start + "/";
  const sessions = new ComputerUseSessions(({ signal }) => startMacBrowserComputerUse({
    sessionId: randomUUID(), lease, profileRoot, signal, executable, initialUrl: url,
  }).catch(error => { t.diagnostic(String(error)); throw error; }), () => assert.fail("unexpected cleanup failure"));
  const owner = () => ({ run: { runId: randomUUID() }, agentName: "Synthetic", authorized: () => true,
    signal: new AbortController().signal });
  try {
    const wrongId = randomUUID();
    await symlink(profileDir, join(profileRoot, wrongId));
    await assert.rejects(startMacBrowserComputerUse({ sessionId: randomUUID(), profileRoot,
      executable, signal: AbortSignal.timeout(1000), lease: { ...lease, profileId: wrongId,
        driver: { ...lease.driver, profileDir: join(profileRoot, wrongId) } } }), /outside/);
    const first = owner();
    const opened = await sessions.open(first, "browser");
    const operator = sessions.byOperator(opened.id);
    const agent = sessions.byAgent(first.run);
    await delay(350);
    const before = await sessions.frame(agent, false);
    assert.deepEqual([before.png.readUInt32BE(16), before.png.readUInt32BE(20)], [1024, 640]);
    const viewerInput = async (input, revision) => sessions.input(operator, true, input, revision);
    await viewerInput({ kind: "click", x: 45, y: 26 }, before.view.revision);
    await assert.rejects(sessions.input(agent, false, { kind: "click", x: 45, y: 175 }, before.view.revision), /operator/i);
    const afterPopup = await sessions.frame(operator, true);
    let view = await viewerInput({ kind: "click", x: 45, y: 112 }, afterPopup.view.revision);
    view = await viewerInput({ kind: "type", text: "381" }, view.revision);
    view = await viewerInput({ kind: "type", text: "942" }, view.revision);
    view = await viewerInput({ kind: "key", key: "Tab" }, view.revision);
    await viewerInput({ kind: "click", x: 45, y: 175 }, view.revision);
    const after = await sessions.waitForOperator(agent);
    assert.notDeepEqual(after.png, before.png);
    assert.equal(attempts, 1);
    assert.equal(decoyEffects, 0);
    await sessions.stop(operator);

    url = start + "/later";
    const second = owner();
    const reopened = await sessions.open(second, "browser");
    assert.notEqual(reopened.id, opened.id);
    for (let i = 0; i < 50 && !laterSignedIn; i++) await delay(20);
    assert.equal(laterSignedIn, true);
    assert.throws(() => sessions.byOperator(opened.id), /no longer available/);
    await sessions.stop(sessions.byOperator(reopened.id));
  } finally {
    await sessions.shutdown();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("a detached target invalidates the seat and never retargets pending input", {
  skip: process.platform !== "darwin" ? "requires macOS launcher" : false,
  timeout: 10000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "ponderosa-mac-cdp-test-"));
  const profileId = randomUUID();
  const profileDir = join(root, profileId);
  const executable = join(root, "chrome-transport-fixture");
  await mkdir(profileDir);
  await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
let input = "";
const send = object => fs.writeSync(4, JSON.stringify(object) + "\0");
const frame = Buffer.alloc(24);
Buffer.from("89504e470d0a1a0a", "hex").copy(frame);
frame.writeUInt32BE(1024, 16);
frame.writeUInt32BE(640, 20);
fs.createReadStream("", {fd: 3, encoding: "utf8"}).on("data", chunk => {
  input += chunk;
  for (let end; (end = input.indexOf("\0")) >= 0;) {
    const command = JSON.parse(input.slice(0, end));
    input = input.slice(end + 1);
    const {id, method, sessionId, params} = command;
    let result = {};
    if (method === "Target.createTarget") result = {targetId: "exact"};
    if (method === "Target.attachToTarget") result = {sessionId: "attached"};
    if (method === "Page.getLayoutMetrics") {
      if (sessionId !== "attached") process.exit(2);
      result = {cssVisualViewport: {clientWidth: 1024, clientHeight: 640, pageX: 0, pageY: 0}};
    }
    if (method === "Page.captureScreenshot") result = {data: frame.toString("base64")};
    if (method === "Input.dispatchMouseEvent") {
      if (sessionId !== "attached" || params.type !== "mouseMoved") process.exit(2);
      send({method: "Target.detachedFromTarget", params: {sessionId: "attached"}});
      continue;
    }
    send({id, result});
    if (method === "Browser.close") process.exit(0);
  }
});
`, { mode: 0o700 });
  const signal = new AbortController().signal;
  let desktop;
  try {
    desktop = await startMacBrowserComputerUse({ sessionId: randomUUID(), profileRoot: root, signal, executable,
      lease: { profileMode: "trusted", profileId, driver: { profileDir, retainProfile: true }, release() {} } });
    await desktop.frame(signal);
    await assert.rejects(desktop.input({ kind: "click", x: 12, y: 12 }, signal), /exact Browser tab/);
    assert.equal(desktop.lost.aborted, true);
    await assert.rejects(desktop.frame(signal), /closing|exact Browser tab/);
  } finally {
    await desktop?.close();
    await rm(root, { recursive: true, force: true });
  }
});
