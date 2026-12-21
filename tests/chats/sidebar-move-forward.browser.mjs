// Build server and web first. Run with node --import ./tests/shared/workspace-resolution.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { fixture, until } from "../shared/fixture.mjs";

const { chromium, webkit } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("playwright-core");
const useWebKit = process.env.REVIEW_BROWSER === "webkit";
const f = await fixture({ webDist: fileURLToPath(new URL("../../apps/web/dist/", import.meta.url)) });
const moveDialog = page => page.getByRole("dialog", { name: "Move To", exact: true });

async function openPicker(page, agentView = false) {
  const navigation = page.getByRole("button", { name: "Open Workspace Navigation", exact: true });
  await navigation.tap();
  const row = page.getByRole("link", { name: "Open Chat Move history item", exact: true });
  if (agentView && !await row.isVisible()) {
    await page.locator('aside[aria-label="Workspace Navigation"]:visible')
      .getByRole("button", { name: "Chats", exact: true }).first().tap();
  }
  await row.focus();
  await page.keyboard.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Move To", exact: true }).tap();
  await moveDialog(page).waitFor();
}

let browser;
try {
  const origin = await f.listen();
  const home = origin + "/manage/chats";
  const anchor = await f.createChat("Move history anchor");
  const item = await f.createChat("Move history item");
  const chat = origin + "/projects/" + anchor.projectId + "/chats/" + anchor.id;
  const agent = await f.createIdleAgent(anchor, "Move history Agent");
  const agentPage = origin + "/projects/" + anchor.projectId + "/agents/" + agent.id;
  const filesPage = agentPage + "?view=artifacts";
  const otherOrigin = origin.replace("127.0.0.1", "localhost") + "/successor";
  const widths = process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [320, 390];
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

  for (const width of widths) {
    for (const capped of [false, true]) {
      if (useWebKit && capped) continue;
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      try {
        if (capped) await context.addInitScript(() => Object.defineProperty(window, "navigation", { value: undefined }));
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const successor = capped ? home : otherOrigin;
        const heading = capped ? "Manage Chats" : "Isolated successor";
        if (!capped) await page.route(successor, route => route.fulfill({ contentType: "text/html", body: "<h1>Isolated successor</h1>" }));
        await page.goto(home);
        await page.goto(chat);
        if (capped) await page.evaluate(() => {
          for (let index = 0; index < 55; index++) history.pushState(null, "");
        });
        await openPicker(page);
        const picker = moveDialog(page);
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
    for (const { successor, withPicker, replaceOnTail, denySession } of [
      { successor: home, withPicker: true },
      { successor: otherOrigin, withPicker: true },
      { successor: home, withPicker: false },
      { successor: otherOrigin, withPicker: false },
      { successor: null, withPicker: true },
      { successor: null, withPicker: true, replaceOnTail: true },
      { successor: null, withPicker: false, replaceOnTail: true },
      { successor: null, withPicker: true, denySession: true },
    ]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
      if (denySession) await context.addInitScript(() => {
        Object.defineProperty(window, "sessionStorage", {
          get() { throw new DOMException("Controlled denial", "SecurityError"); },
        });
      });
      const page = await context.newPage();
      const scenario = replaceOnTail ? "replace at Forward tail"
        : denySession ? "reload without session storage"
        : !successor ? "reload at Forward tail"
        : successor === home ? "same-origin" : "cross-origin";
      const label = `${browser.version()} ${width}px: Agent Files & Results replacement, ${scenario}${withPicker ? "" : " control without picker"}`;
      try {
        page.setDefaultTimeout(10000);
        await page.route(otherOrigin, route => route.fulfill({ contentType: "text/html", body: "<h1>Isolated successor</h1>" }));
        const picker = moveDialog(page);
        const manage = page.getByRole("heading", { name: "Manage Chats", exact: true });
        const destination = successor === otherOrigin ? page.getByRole("heading", { name: "Isolated successor", exact: true }) : manage;
        await page.goto(home);
        await manage.waitFor();
        await page.goto(agentPage);
        await page.getByRole("heading", { name: "Move history Agent", exact: true, includeHidden: true }).waitFor({ state: "attached" });
        if (withPicker) await openPicker(page, true);
        if (successor) {
          await page.goto(successor);
          await destination.waitFor();
          await page.goBack({ waitUntil: "commit" });
          await page.waitForURL(agentPage, { waitUntil: "commit" });
        } else {
          await page.keyboard.press("Escape");
        }
        await picker.waitFor({ state: "hidden" });
        const waitForBase = () => page.waitForFunction(() => Boolean(history.state?.chatMoveBase));
        if (withPicker) await waitForBase();

        if (replaceOnTail && withPicker) {
          await page.goForward({ waitUntil: "commit" });
          await page.waitForFunction(() => Boolean(history.state?.chatMoveAlias));
          await page.waitForURL(agentPage, { waitUntil: "commit" });
        }
        // Change the view through the same control on a base, alias, or ordinary entry.
        await page.keyboard.press("Escape");
        const closeNavigation = page.getByRole("button", { name: "Close Workspace Navigation", exact: true });
        if (await closeNavigation.isVisible()) await closeNavigation.click();
        await page.getByRole("tabpanel", { name: "Chat Panel", exact: true }).waitFor();
        const views = page.getByRole("button", { name: "Agent Details: Chat", exact: true });
        const files = { name: "Files & Results", exact: true };
        const filesMenuItem = page.getByRole("menuitem", files);
        const viewControl = views.or(page.getByRole("tab", files));
        // A restored document can remount its compact header during readback.
        await until(async () => {
          if (await page.evaluate(href => location.href === href, filesPage)) return true;
          const control = await filesMenuItem.isVisible() ? filesMenuItem : viewControl;
          await control.evaluateAll(elements => elements[0]?.click());
          return false;
        }, "Agent Files & Results route replacement");
        const filesPanel = page.getByRole("tabpanel", { name: "Files & Results Panel", exact: true });
        await filesPanel.waitFor();
        if (successor) {
          await page.goForward({ waitUntil: "commit" });
          await page.waitForURL(successor, { waitUntil: "commit" });
          await destination.waitFor();
          await page.goBack({ waitUntil: "commit" });
        } else if (!replaceOnTail) {
          // Reload the surviving entry before Forward to prove the view is read from the normalized URL.
          await page.reload({ waitUntil: "domcontentloaded" });
          await waitForBase();
          await filesPanel.waitFor();
          await page.goForward({ waitUntil: "commit" });
          if (!denySession) await page.waitForFunction(() => Boolean(history.state?.chatMoveAlias));
          await page.waitForURL(filesPage, { waitUntil: "commit" });
          await filesPanel.waitFor();
          await page.reload({ waitUntil: "domcontentloaded" });
        }
        if (withPicker && !replaceOnTail) await waitForBase();
        await page.waitForURL(filesPage, { waitUntil: "commit" });
        await filesPanel.waitFor();
        await picker.waitFor({ state: "hidden" });
        await page.goBack({ waitUntil: "commit" });
        await page.waitForURL(home, { waitUntil: "commit" });
        await manage.waitFor();
        if (replaceOnTail) {
          await page.goForward({ waitUntil: "commit" });
          await page.waitForURL(filesPage, { waitUntil: "commit" });
          await filesPanel.waitFor();
          await picker.waitFor({ state: "hidden" });
        }
        console.log(`PASS ${label}`);
      } catch (error) {
        throw new Error(`${label} failed at ${page.url()}`, { cause: error });
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser?.close();
  await f.dispose();
}
