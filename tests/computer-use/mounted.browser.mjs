import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { fixture, until } from "../shared/fixture.mjs";

const { chromium } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("playwright-core");
const webDist = fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
const tool = "ponderosa_computer_use";
const f = await fixture({ webDist });
let browser;
try {
  const origin = await f.listen();
  browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || "/usr/bin/google-chrome" });
  const desktop = await browser.newPage({ viewport: {width: 1200, height: 850}, serviceWorkers: "block" });
  const phone = await browser.newPage({ viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, serviceWorkers: "block" });
  f.ok(await f.api("PATCH", "/api/workspace/preferences", {onboardingCompletedAt: new Date().toISOString()}));
  desktop.setDefaultTimeout(8_000);
  phone.setDefaultTimeout(8_000);
  const setting = origin + "/settings/general";
  await desktop.goto(setting);
  await desktop.getByRole("checkbox", {name:"Allow Computer Use"}).click();
  await desktop.getByRole("button", {name:"Open Computer Use Viewer"}).waitFor();
  const chat = await f.createChat("Computer Use mounted fixture");
  const agent = await f.createIdleAgent(chat, "Desktop fixture Agent");
  const provider = await f.hold(agent.id);
  const opened = f.ok(await f.tool(provider, tool, {operation:"open",app:"editor"}));
  const oldFrame = await provider.tool(tool, {operation:"inspect"});
  assert.equal(oldFrame.success, true, oldFrame.text);
  const oldRevision = JSON.parse(oldFrame.text).revision;
  assert.match(oldFrame.imageUrl, /^data:image\/png;base64,/);
  assert.equal(Buffer.from(oldFrame.imageUrl.split(",")[1], "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  await phone.goto(setting);
  await phone.getByRole("button", {name:"Open Computer Use Viewer"}).tap();
  const screen = phone.getByLabel("Desktop screen. Focus to send keyboard input.");
  await until(async () => await screen.getAttribute("tabindex") === "0", "mounted phone received a frame");
  const waiting = provider.tool(tool, {operation:"wait_for_operator"});
  await screen.tap({position:{x:48,y:38}});
  await until(async () => f.ok(await f.api("GET", "/api/computer-use")).session?.humanActive, "operator owns input");
  const fresh = await waiting;
  assert.equal(fresh.success, true, fresh.text);
  assert.ok(JSON.parse(fresh.text).revision > oldRevision);
  await phone.getByLabel("Desktop cursor", {exact: true}).waitFor();
  const stale = await f.tool(provider, tool, {
    operation: "input", revision: oldRevision, input: {kind:"type", text:"Stale input must be refused"},
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "fresh_screen_required");
  await phone.getByRole("button", {name:"Close Viewer"}).tap();
  await phone.getByRole("dialog", {name:"Computer Use Viewer"}).waitFor({state:"hidden"});
  assert.equal(f.ok(await f.api("GET", "/api/computer-use")).session?.id, opened.id);

  f.ok(await f.tool(provider, tool, {operation:"input",revision:JSON.parse(fresh.text).revision,input:{kind:"type",text:"Agent resumed on the same mounted desktop"}}));
  await desktop.getByRole("button", {name:"Open Computer Use Viewer"}).click();
  await desktop.getByRole("button", {name:"Stop Desktop"}).click();
  await until(async () => !f.ok(await f.api("GET", "/api/computer-use")).session, "operator stopped desktop");
  assert.equal((await f.tool(provider, tool, {operation:"open",app:"editor"})).status, 409);
  provider.finish();
  await f.settled(agent.id);
  console.log("Mounted desktop and touch viewers rendered a private Linux desktop, fenced stale Agent input, resumed it and stopped the seat.");
} finally {
  await browser?.close();
  await f.dispose();
}
