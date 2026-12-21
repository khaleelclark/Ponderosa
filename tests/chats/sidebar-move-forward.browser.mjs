// Build server and web first. Run with node --import ./tests/shared/workspace-resolution.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { fixture } from "../shared/fixture.mjs";

const { chromium, webkit } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("playwright-core");
const useWebKit = process.env.REVIEW_BROWSER === "webkit";
const f = await fixture({ webDist: fileURLToPath(new URL("../../apps/web/dist/", import.meta.url)) });
let browser;
try {
  const origin = await f.listen();
  const home = origin + "/manage/chats";
  const anchor = await f.createChat("Move history anchor");
  const item = await f.createChat("Move history item");
  const chat = origin + "/projects/" + anchor.projectId + "/chats/" + anchor.id;
  const prefs = f.ok(await f.api("GET", "/api/workspace/preferences"));
  f.ok(await f.api("PATCH", "/api/workspace/preferences", {
    chatFoldersRevision: prefs.revision,
    chatFolders: [{ id: "history-folder", name: "History folder", expanded: true, conversationIds: [item.id] }],
  }));
  browser = useWebKit
    ? await webkit.launch({ executablePath: process.env.PONDEROSA_WEBKIT_PATH })
    : await chromium.launch({
      executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE ?? "/usr/bin/google-chrome",
      ignoreDefaultArgs: ["--disable-back-forward-cache"],
    });

  for (const width of [320, 390]) {
    for (const capped of [false, true]) {
      if (useWebKit && capped) continue;
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      try {
        if (capped) await context.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const successor = capped ? home : origin.replace("127.0.0.1", "localhost") + "/successor";
        const heading = capped ? "Manage Chats" : "Isolated successor";
        if (!capped) await page.route(successor, route => route.fulfill({ contentType: "text/html", body: "<h1>Isolated successor</h1>" }));
        await page.goto(home);
        await page.goto(chat);
        await page.getByRole("button", { name: "Open Workspace Navigation", exact: true }).tap();
        if (capped) await page.evaluate(() => {
          for (let index = 0; index < 55; index++) history.pushState(null, "");
        });
        await page.getByRole("link", { name: "Open Chat Move history item", exact: true }).focus();
        await page.keyboard.press("Shift+F10");
        await page.getByRole("menuitem", { name: "Move To", exact: true }).tap();
        const picker = page.getByRole("dialog", { name: "Move To", exact: true });
        await picker.waitFor();
        const pickerLength = await page.evaluate(() => history.length);
        await page.goto(successor);
        await page.getByRole("heading", { name: heading, exact: true }).waitFor();
        if (capped) assert.equal(await page.evaluate(() => history.length), pickerLength, "the real successor must be added at the history cap");

        for (let repeat = 0; repeat < 2; repeat++) {
          await page.goBack({ waitUntil: "commit" });
          await page.waitForURL(chat, { waitUntil: "commit" });
          await page.waitForFunction(() => !history.state?.chatMovePicker && !history.state?.chatMoveAlias);
          await picker.waitFor({ state: "hidden" });
          await page.goForward({ waitUntil: "commit" });
          await page.waitForURL(successor, { waitUntil: "commit" });
          await page.getByRole("heading", { name: heading, exact: true }).waitFor();
        }
        console.log(`PASS ${browser.version()} ${width}px: ${capped ? "capped history without Navigation API" : "cross-origin Forward"}`);
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
