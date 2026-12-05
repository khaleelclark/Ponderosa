import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(new URL("../../server/package.json", import.meta.url));
const { chromium } = require(process.env.PONDEROSA_PLAYWRIGHT_PATH ?? "playwright-core");
const root = await mkdtemp(join(tmpdir(), "ponderosa-page-controls-"));
const extension = join(root, "ponderosa");
const other = join(root, "other");
const origin = "https://application.test";
let browser;

try {
  await cp(new URL("../dist", import.meta.url), extension, { recursive: true });
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  // Model Chrome's temporary host authorization. The real extension uses activeTab.
  manifest.host_permissions = [origin + "/*"];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const workerPath = join(extension, "worker.js");
  const worker = await readFile(workerPath, "utf8");
  // Exercise the production worker and Chrome APIs with a local connection and stubbed Engine state publications.
  await writeFile(workerPath, worker + `
globalThis.fetch = async () => new Response('{}');
globalThis.fixtureConnect = async (tabId, windowId, tabOrigin) => {
  await initialized;
  connection = { id: "test", server: "https://engine.test", token: "", tabId, windowId, tabOrigin, attached: [], paused: true, epoch: 0 };
  await resume(connection);
  return pageMode.has(connection);
};
globalThis.fixtureAction = (action, args) => execute(connection, { action, args, connectionEpoch: connection.epoch, expiresAt: Date.now() + 5000 });
globalThis.fixturePause = () => pause(connection);
globalThis.fixtureResume = () => resume(connection);
`);
  await mkdir(other);
  await writeFile(join(other, "manifest.json"), JSON.stringify({
    manifest_version: 3, version: "1.0", name: "Overlay fixture", background: { service_worker: "worker.js" },
    web_accessible_resources: [{ resources: ["frame.html"], matches: [origin + "/*"] }],
  }));
  await writeFile(join(other, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});");
  await writeFile(join(other, "frame.html"), '<p id="private">Extension content</p>');
  browser = await chromium.launchPersistentContext(join(root, "profile"), {
    channel: "chromium", executablePath: process.env.PONDEROSA_CHROME_PATH, headless: true,
    args: ["--disable-extensions-except=" + extension + "," + other, "--load-extension=" + extension + "," + other],
  });
  const workers = new Map();
  for (let attempt = 0; attempt < 50 && workers.size < 2; attempt++) {
    for (const serviceWorker of browser.serviceWorkers()) {
      workers.set(await serviceWorker.evaluate(() => chrome.runtime.getManifest().name), serviceWorker);
    }
    if (workers.size < 2) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(workers.size, 2);
  const sw = workers.get(manifest.name);
  const overlay = new URL(workers.get("Overlay fixture").url()).hostname;
  await browser.route("https://**/*", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/confirmation") {
      await route.fulfill({ contentType: "text/html", body: "<title>Confirmation</title><p>Application fixture confirmation</p>" });
      return;
    }
    const frame = url.pathname.startsWith("/blocked") ? `<iframe src="chrome-extension://${overlay}/frame.html"></iframe>` : "";
    await route.fulfill({ contentType: "text/html", body: `<title>Application fixture</title>${frame}
      <form onsubmit="sessionStorage.setItem('clicks', Number(sessionStorage.getItem('clicks') || 0) + 1);location.href='/confirmation';return false">
      <input id="draft"><select id="options"><option value="1">One</option><option value="2">Two</option></select>
      <input type="checkbox" id="agree"><input type="file" accept="application/pdf" id="resume"><button id="submit">Submit</button></form>` });
  });
  const approved = await browser.newPage();
  const unrelated = await browser.newPage();
  await unrelated.goto(origin + "/unrelated");
  await approved.goto(origin + "/clean");
  const tab = await sw.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url), approved.url());
  assert.equal(await sw.evaluate(async id => {
    await chrome.debugger.attach({ tabId: id }, "1.3");
    await chrome.debugger.detach({ tabId: id });
    return true;
  }, tab.id), true);
  await approved.goto(origin + "/blocked");
  assert.equal(await approved.frameLocator("iframe").locator("#private").textContent(), "Extension content");
  await approved.locator("#draft").fill("in-progress draft");
  assert.equal(await sw.evaluate(({ id, windowId, origin }) => globalThis.fixtureConnect(id, windowId, origin),
    { ...tab, origin }), true);
  assert.equal(await approved.locator("#draft").inputValue(), "in-progress draft");
  const action = (name, args = {}) => sw.evaluate(([name, args]) => globalThis.fixtureAction(name, args), [name, args]);
  assert.match(await action("inspect"), /in-progress draft/);
  assert.doesNotMatch(await action("inspect"), /Extension content/);
  await action("fill", { selector: "#draft", text: "Updated draft" });
  await action("fill", { selector: "#options", text: "2" });
  await action("click", { selector: "#agree" });
  assert.equal(await approved.locator("#draft").inputValue(), "Updated draft");
  assert.equal(await approved.locator("#options").inputValue(), "2");
  assert.equal(await approved.locator("#agree").isChecked(), true);
  await assert.rejects(action("click", { selector: "#submit" }), /Use the local tab/);
  await assert.rejects(action("key", { key: "Enter" }), /requires debugger/);
  assert.equal(await approved.evaluate(() => sessionStorage.getItem("clicks")), null);
  const pdf = Buffer.from("%PDF-1.4\n% synthetic fixture\n%%EOF");
  const upload = { uploadId: "one", name: "resume.pdf", type: "application/pdf", size: pdf.length, base64: pdf.toString("base64"), selector: "#resume" };
  const receipt = await action("upload", upload);
  assert.deepEqual(receipt.input, { name: upload.name, type: upload.type, size: upload.size, count: 1 });
  const received = await approved.locator("#resume").evaluate(async input => Array.from(new Uint8Array(await input.files[0].arrayBuffer())));
  assert.equal(createHash("sha256").update(Buffer.from(received)).digest("hex"), createHash("sha256").update(pdf).digest("hex"));
  await sw.evaluate(() => globalThis.fixturePause());
  await assert.rejects(action("fill", { selector: "#draft", text: "during pause" }), /paused/);
  await sw.evaluate(() => globalThis.fixtureResume());
  await action("clearUploads", { uploadId: "one" });
  assert.equal(await approved.locator("#resume").evaluate(input => input.files.length), 0);
  const unrelatedId = await sw.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, unrelated.url());
  await assert.rejects(action("fill", { pageId: unrelatedId, selector: "#draft", text: "other tab" }), /Only the approved/);
  await assert.rejects(action("navigate", { url: "https://outside.test/" }), /Only approved/);
  await action("navigate", { url: origin + "/blocked-next" });
  await approved.waitForURL(origin + "/blocked-next");
  await action("fill", { selector: "#draft", text: "new document" });
  assert.equal(await approved.locator("#draft").inputValue(), "new document");
  assert.equal(await unrelated.locator("#draft").inputValue(), "");
  await assert.rejects(action("submissionClick", { selector: "#submit", pageId: String(unrelatedId) }), /Only the approved/);
  await assert.rejects(action("submissionClick", { selector: "#draft", pageId: String(tab.id) }), /Use the local tab/);
  for (const path of ["/blocked-next", "/clean"]) {
    if (path === "/clean") {
      await sw.evaluate(() => globalThis.fixturePause());
      await approved.goto(origin + path);
      assert.equal(await sw.evaluate(({ id, windowId, origin }) => globalThis.fixtureConnect(id, windowId, origin), { ...tab, origin }), false);
    }
    await action("upload", { ...upload, uploadId: path === "/clean" ? "two" : "three" });
    const bytes = await approved.locator("#resume").evaluate(async input => Array.from(new Uint8Array(await input.files[0].arrayBuffer())));
    assert.deepEqual(Buffer.from(bytes), pdf);
    assert.equal(await action("submissionClick", { selector: "#submit", pageId: String(tab.id) }), true);
    await approved.waitForURL(origin + "/confirmation");
    assert.match(await action("inspect"), /Application fixture confirmation/);
    assert.equal(await approved.evaluate(() => Number(sessionStorage.getItem("clicks"))), path === "/clean" ? 2 : 1);
  }
  assert.equal(await unrelated.evaluate(() => sessionStorage.getItem("clicks")), null);
  console.log("Page controls passed with the debugger blocked: existing draft, ordinary form input, PDF digest, pause and resume, cleanup, navigation, tab isolation, and single-click confirmation in both modes.");
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
