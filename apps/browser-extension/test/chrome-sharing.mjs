import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = process.env.SHARING_PLAYWRIGHT
  ? await import(pathToFileURL(process.env.SHARING_PLAYWRIGHT).href)
  : createRequire(new URL("../../server/package.json", import.meta.url))("playwright-core");
const directory = await mkdtemp(join(tmpdir(), "chrome-sharing-test-"));
const code = "Synthetic_pairing_code_123456789";
const token = "synthetic-token";
const id = "00000000-0000-0000-0000-000000000001";
const changes = [];
const results = new Map();
const releases = [];
let claim;
let submissions = 0;
let pending;
let poll;
let holdResult = false;
let context;
let server;

try {
  const key = join(directory, "key.pem");
  const cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
    "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    if (req.method === "POST" && req.url === "/fixture-navigate") {
      submissions++;
      res.setHeader("Content-Type", "text/html");
      res.end("<h1>Application received</h1>");
      return;
    }
    if (req.method === "POST" && req.url === "/fixture-accept") {
      submissions++;
      res.writeHead(204).end();
      return;
    }
    if (!req.url.startsWith("/api/")) {
      res.setHeader("Content-Type", "text/html");
      res.end(req.url === "/login" ? '<input type="password">' :
        '<title>Synthetic site</title><button id="target" onclick="this.dataset.clicked=Number(this.dataset.clicked||0)+1">Click</button><input id="field">');
      return;
    }
    const send = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "X-Ponderosa-Local-Browser-Token, Content-Type" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "OPTIONS") { send(null); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url.endsWith("/claim")) { claim = body; send({ token, connection: { id } }); return; }
    if (req.headers["x-ponderosa-local-browser-token"] !== token) { send(null, 401); return; }
    if (req.url.endsWith("/state")) {
      changes.push(body);
      if (!body.shareAllWindows || body.paused) { pending = undefined; poll?.(); }
      send({});
    } else if (req.url.endsWith("/detached")) { releases.push(body); send({}); }
    else if (req.url.endsWith("/poll")) {
      const deliver = () => {
        clearTimeout(timer);
        poll = undefined;
        send(pending ?? null);
        pending = undefined;
      };
      const timer = setTimeout(deliver, 250);
      poll = deliver;
      if (pending) deliver();
    } else if (req.url.endsWith("/result")) {
      results.set(body.id, body);
      if (holdResult) await delay(500);
      send({});
    } else send(null, 404);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `https://127.0.0.1:${server.address().port}`;
  const extension = fileURLToPath(new URL("../dist/", import.meta.url));
  context = await chromium.launchPersistentContext(join(directory, "profile"), {
    headless: false, ...(process.env.SHARING_CHROME && { executablePath: process.env.SHARING_CHROME }),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--ignore-certificate-errors"],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 8_000 });
  const extensionOrigin = `chrome-extension://${new URL(worker.url()).hostname}`;
  const popup = await context.newPage();
  await popup.goto(`${extensionOrigin}/popup.html`);
  await popup.evaluate(() => chrome.action.openPopup());
  const popupSize = await until(() => popup.evaluate(() => {
    const view = chrome.extension.getViews({ type: "popup" })[0];
    if (view?.document.readyState !== "complete") return null;
    const form = view.document.querySelector("#connect").getBoundingClientRect();
    const size = { width: view.innerWidth, buttonWidth: form.width, buttonHeight: form.height };
    view.close();
    return size;
  }));
  assert.ok(popupSize.width >= 350 && popupSize.buttonWidth >= 310 && popupSize.buttonHeight <= 45,
    `Native toolbar popup should fit the pairing form: ${JSON.stringify(popupSize)}`);
  const send = message => popup.evaluate(message => chrome.runtime.sendMessage(message), message);
  const tabs = () => worker.evaluate(() => chrome.tabs.query({}));
  const openWindow = url => worker.evaluate(url => chrome.windows.create({ url, focused: false }), url);
  const tabAt = async path => await until(async () => (await tabs()).find(tab => tab.url?.startsWith(origin + path)));
  async function until(value) {
    const deadline = Date.now() + 6000;
    do {
      const result = await value();
      if (result) return result;
      await delay(25);
    } while (Date.now() < deadline);
    throw new Error("Timed out waiting for Chrome Sharing");
  }
  let commandCount = 0;
  const enqueue = (action, args, epoch = changes.at(-1).epoch, expiresAt = Date.now() + 5000) => {
    const id = String(++commandCount);
    pending = { id, action, args, expiresAt, connectionEpoch: epoch };
    poll?.();
    return id;
  };
  const command = async (action, args = {}) => {
    const id = enqueue(action, args);
    const result = await until(() => results.get(id));
    assert.equal(result.failed, false, JSON.stringify(result));
    return result.value;
  };

  const firstWindow = await openWindow(origin + "/first?secret=synthetic");
  const first = await tabAt("/first");
  const secondWindow = await openWindow(origin + "/second");
  const second = await tabAt("/second");
  await openWindow("chrome://settings");
  await openWindow(origin + "/login");
  assert.equal((await send({ action: "connect", server: origin, code })).sharing, false);
  assert.deepEqual(claim, { code, protocolVersion: 5, instanceId: claim.instanceId, submissionClick: true, boundSubmissionClick: true, exactSubmissionTarget: true, paused: true, url: "about:blank", title: "Chrome" });
  assert.equal(changes.length, 0);
  assert.equal((await send({ action: "share", enabled: true })).sharing, true);
  const firstId = String(first.id);
  const secondId = String(second.id);
  const inventory = await command("pages");
  assert.deepEqual(inventory.pages.map(tab => [tab.pageId, tab.windowId, tab.url]).sort(), [
    [firstId, String(firstWindow.id), origin + "/first"], [secondId, String(secondWindow.id), origin + "/second"],
  ].sort());

  const moving = await worker.evaluate(async ({ id, windowId }) => {
    const active = (await chrome.tabs.query({ windowId, active: true }))[0]?.id;
    await chrome.tabs.move(id, { windowId, index: -1 });
    return active;
  }, { id: first.id, windowId: secondWindow.id });
  const staleWindow = enqueue("click", { pageId: firstId, windowId: String(firstWindow.id), selector: "#target" });
  const staleResult = await until(() => results.get(staleWindow));
  assert.equal(staleResult.failed, true);
  assert.deepEqual(staleResult.value, { targetMovedBeforeDispatch: true });
  const firstPage = context.pages().find(page => page.url().startsWith(origin + "/first"));
  assert.equal(await firstPage.locator("#target").getAttribute("data-clicked"), null);
  assert.equal((await command("pages")).pages.find(tab => tab.pageId === firstId).windowId, String(secondWindow.id));
  await command("activatePage", { pageId: firstId, windowId: String(secondWindow.id) });
  assert.equal((await tabs()).find(tab => tab.windowId === secondWindow.id && tab.active).id, moving);
  const target = { pageId: firstId, windowId: String(secondWindow.id) };
  assert.match(await command("inspect", target), /Synthetic site/);
  const filled = await command("fill", { ...target, selector: "#field", text: "synthetic text" });
  assert.equal(filled.activity.pageId, firstId);
  const clicked = await command("click", { ...target, selector: "#target" });
  assert.equal(await firstPage.locator("#field").inputValue(), "synthetic text");
  assert.equal(await firstPage.locator("#target").getAttribute("data-clicked"), "1");
  const box = await firstPage.locator("#target").boundingBox();
  assert.deepEqual(clicked.activity, { pageId: firstId, x: box.x + box.width / 2, y: box.y + box.height / 2 });
  assert.equal(await firstPage.locator("[data-ponderosa-agent-cursor]").count(), 0);
  const hidden = enqueue("capture", target);
  assert.deepEqual((await until(() => results.get(hidden))).value, { captureUnavailable: true });
  assert.equal((await send({ action: "status" })).sharing, true);
  await firstPage.bringToFront();
  assert.match(await command("capture", target), /^iVBOR/);
  assert.equal(await command("submissionClick", { ...target, selector: "#target" }), true);
  assert.equal(await firstPage.locator("#target").getAttribute("data-clicked"), "2");
  const final = { ...target, selector: "#final", expectedUrl: firstPage.url() };
  await firstPage.evaluate(() => {
    const fixture = document.createElement("div");
    fixture.innerHTML = '<iframe name="confirmation" hidden></iframe>' +
      '<form method="post" action="/fixture-accept" target="confirmation"><button id="final">Submit fixture</button></form>';
    document.body.append(fixture);
    fixture.addEventListener("click", event => {
      fixture.dataset.clickTrust = String(event.isTrusted);
      fixture.dataset.clicks = String(Number(fixture.dataset.clicks || 0) + 1);
    });
    fixture.id = "final-fixture";
  });
  function changeFixture(change) {
    const control = document.querySelector("#final");
    if (change === "moved") control.style.transform = "translateX(180px)";
    if (change === "covered") {
      const cover = document.createElement("button");
      cover.id = "cover";
      cover.type = "button";
      const box = control.getBoundingClientRect();
      Object.assign(cover.style, { position: "fixed", left: box.left + "px", top: box.top + "px",
        width: box.width + "px", height: box.height + "px", zIndex: "1000" });
      control.after(cover);
    }
    if (change === "replaced") control.replaceWith(control.cloneNode(true));
    if (change === "disabled") control.disabled = true;
  }
  // Change the fixture after the worker has finished all asynchronous checks.
  await worker.evaluate(() => {
    const send = chrome.debugger.sendCommand.bind(chrome.debugger);
    chrome.debugger.sendCommand = async (tab, method, params) => {
      if (globalThis.finalFixtureChange && method === "Runtime.callFunctionOn" &&
          params.functionDeclaration === "function(){return this();}") {
        const expression = globalThis.finalFixtureChange;
        delete globalThis.finalFixtureChange;
        const result = await send(tab, "Runtime.evaluate", { expression });
        if (result.exceptionDetails) throw new Error("Fixture control change failed.");
      }
      return send(tab, method, params);
    };
  });
  for (const change of ["moved", "covered", "replaced", "disabled"]) {
    await worker.evaluate(expression => { globalThis.finalFixtureChange = expression; },
      `(${changeFixture.toString()})(${JSON.stringify(change)})`);
    const attempt = enqueue("submissionClick", final);
    assert.equal((await until(() => results.get(attempt))).failed, true, change);
    assert.equal(await worker.evaluate(() => typeof globalThis.finalFixtureChange), "undefined", change);
    assert.equal(await firstPage.locator("#final-fixture").getAttribute("data-clicks"), null, change);
    assert.equal(submissions, 0, change);
    await until(() => changes.at(-1)?.shareAllWindows === false);
    assert.equal((await send({ action: "share", enabled: true })).sharing, true);
    await command("activatePage", target);
    await firstPage.evaluate(() => {
      document.querySelector("#cover")?.remove();
      const control = document.querySelector("#final");
      control.style.transform = "";
      control.disabled = false;
    });
  }
  assert.equal(await command("submissionClick", final), true);
  await until(() => submissions === 1);
  assert.equal(await firstPage.locator("#final-fixture").getAttribute("data-clicks"), "1");
  assert.equal(await firstPage.locator("#final-fixture").getAttribute("data-click-trust"), "false");
  await firstPage.locator("#final").evaluate(control => {
    control.form.action = "/fixture-navigate";
    control.form.removeAttribute("target");
  });
  assert.equal(await command("submissionClick", final), true);
  await firstPage.getByText("Application received").waitFor();
  assert.equal(submissions, 2);

  const secondPage = context.pages().find(page => page.url().startsWith(origin + "/second"));
  assert.equal(await secondPage.locator("#target").getAttribute("data-clicked"), null);

  const newPage = await command("newPage");
  assert.equal(newPage.pages.find(page => page.pageId === newPage.activePageId).url, "about:blank");
  assert.equal((await tabs()).find(tab => String(tab.id) === newPage.activePageId).active, false);
  await openWindow(origin + "/third");
  const third = await tabAt("/third");
  assert.ok((await command("pages")).pages.some(tab => tab.pageId === String(third.id)));

  const oldEpoch = changes.at(-1).epoch;
  const stale = enqueue("click", { ...target, selector: "#target" }, oldEpoch - 1);
  await delay(350);
  assert.equal(results.has(stale), false);
  holdResult = true;
  const inFlight = enqueue("type", { ...target, text: "one action" });
  await until(() => results.get(inFlight));
  assert.equal((await send({ action: "share", enabled: false })).sharing, false);
  assert.deepEqual(changes.at(-1), { paused: true, epoch: oldEpoch + 1, shareAllWindows: false });
  await assert.rejects(worker.evaluate(id => chrome.debugger.sendCommand({ tabId: id }, "Page.getFrameTree"), first.id), /not attached/i);
  assert.equal((await send({ action: "share", enabled: true })).sharing, true);
  holdResult = false;
  await command("inspect", target);
  assert.equal((await send({ action: "pause" })).paused, true);
  assert.equal(changes.at(-1).shareAllWindows, true);
  assert.equal((await send({ action: "resume" })).paused, false);
  await command("inspect", target);
  await firstPage.goto(origin + "/login");
  await until(async () => { const state = await send({ action: "status" }); return state.sharing && state.paused; });
  assert.equal(changes.at(-1).shareAllWindows, true);
  enqueue("disconnect", {});
  await until(() => changes.at(-1).shareAllWindows === false);
  const stopped = await send({ action: "status" });
  assert.equal(stopped.site, origin);
  assert.equal(stopped.offline, false);
  assert.equal((await send({ action: "forget" })).site, undefined);
  assert.equal(releases.at(-1).reason, "stopped");
  console.log("Chrome Sharing extension passed in disposable Chromium");
} finally {
  await context?.close();
  server?.closeAllConnections();
  await new Promise(resolve => server ? server.close(resolve) : resolve());
  await rm(directory, { recursive: true, force: true });
}
