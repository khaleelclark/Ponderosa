// After server and web builds: node --import ./tests/shared/workspace-resolution.mjs tests/chats/sidebar-bulk-qualification.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { AgentStore } from "../../packages/agents/dist/index.js";
import { fixture, until } from "../shared/fixture.mjs";

const { chromium } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("playwright-core");
const builtWeb = fileURLToPath(new URL("../../apps/web/dist/", import.meta.url));
const batchPath = "/api/workspace/chat-deletion-batches";
const reviewPath = "/api/workspace/chat-deletion-review";
const endpoint = chat => "/api/conversations/" + chat.id;
const chatPath = chat => "/projects/" + chat.projectId + "/chats/" + chat.id;
const receipt = (store, chat) => store.getConversationDeletionReceipt(chat.id);

let browser, store, delayedChat;
const f = await fixture({
  webDist: process.env.BASELINE_WEB_DIST ?? builtWeb,
  storeFactory: dir => {
    store = new AgentStore(dir);
    const commit = store.commitConversationDeletion.bind(store);
    store.commitConversationDeletion = (id, ...args) => {
      // Keep a real admitted receipt pending during reload. The native
      // maintenance sweep recovers the same receipt after the fault clears.
      if (id === delayedChat) throw new Error("Controlled transient commit failure");
      return commit(id, ...args);
    };
    return store;
  },
});
try {
  const origin = await f.listen();
  browser = await chromium.launch({
    executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE ?? "/usr/bin/google-chrome",
    headless: true,
  });
  const anchor = await f.createChat("Unrelated open Chat");
  const notices = () => f.api("GET", "/api/notifications").then(f.ok);
  const pages = process.env.TEST_WIDTH ? [Number(process.env.TEST_WIDTH)] : [1440, 390, 320];
  for (const width of pages) {
    const phone = width < 600;
    const context = await browser.newContext({
      viewport: { width, height: phone ? 844 : 900 },
      isMobile: phone, hasTouch: phone, serviceWorkers: "block",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const traffic = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/")) traffic.push([request.method(), path]);
    });
    const sample = suffix => f.createChat(`${width} ${suffix}`);
    const confirm = (dialog, label) => dialog.getByRole("button", { name: label, exact: true }).click();
    const manage = async () => {
      await page.goto(origin + "/manage/chats");
      await page.getByRole("heading", { name: "Manage Chats", exact: true }).waitFor();
    };
    const measureNormal = async () => {
      const start = traffic.length;
      await page.goto(origin + chatPath(anchor));
      await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
      await page.waitForTimeout(2500);
      return traffic.slice(start).filter(([, path]) => !path.includes("/stream")).length;
    };
    const measured = [await sample("Manage control A"), await sample("Manage control B"), await sample("Manage control C")];
    const normal = await measureNormal();
    await manage();
    for (const chat of measured) await page.getByRole("checkbox", { name: "Select " + chat.title, exact: true }).check();
    const before = traffic.length;
    await page.getByRole("button", { name: /Delete Selected \(3\)|Delete 3 Selected Chats/ }).filter({ visible: true }).click();
    const manageReview = page.getByRole("dialog", { name: "Delete 3 selected Chats?" });
    await manageReview.getByText(/Manage control A/).waitFor();
    await confirm(manageReview, "Delete 3 Chats");
    await manageReview.waitFor({ state: "hidden" });
    await until(() => measured.every(chat => receipt(store, chat)?.serverCleanupCompleted), "Manage Chats receipts");
    const effects = traffic.slice(before).filter(([method, path]) => method === "DELETE" || path.endsWith("/members") || path === batchPath || path === reviewPath);
    console.log(JSON.stringify({ width, baseline: Boolean(process.env.BASELINE_WEB_DIST), normalRequests: normal, managementRequests: effects.length, methods: effects.map(([method]) => method) }));
    assert.equal(effects.length, process.env.BASELINE_WEB_DIST ? 6 : 2);
    if (process.env.BASELINE_WEB_DIST || process.env.MEASURE_ONLY) { await context.close(); continue; }
    assert.deepEqual(errors, []);

    const folderChat = await sample("Scoped 00");
    const sourceKeeper = await sample("Source folder keeper");
    const scoped = [folderChat];
    for (let number = 1; number < 28; number += 1) scoped.push(await sample(`Scoped ${String(number).padStart(2, "0")}`));
    const preferences = f.ok(await f.api("GET", "/api/workspace/preferences"));
    const keepFolders = (preferences.chatFolders ?? []).filter(folder => !folder.id.startsWith("fixture-"));
    f.ok(await f.api("PATCH", "/api/workspace/preferences", {
      chatFoldersRevision: preferences.revision,
      chatFolders: [...keepFolders, { id: "fixture-source", name: "Source folder", expanded: true, conversationIds: [folderChat.id, sourceKeeper.id] },
        { id: "fixture-target", name: "Target folder", expanded: true, conversationIds: [anchor.id] }],
    }));
    await page.goto(origin + chatPath(anchor));
    if (phone) await page.getByRole("button", { name: "Open Workspace Navigation", exact: true }).click();
    const sidebar = page.locator('aside[aria-label="Workspace Navigation"]:visible');
    const folderState = async () => f.ok(await f.api("GET", "/api/workspace/preferences")).chatFolders
      .find(folder => folder.id === "fixture-source");
    const sourceFolder = sidebar.getByRole("button", { name: /Source folder/ }).first();
    await sourceFolder.click();
    await until(async () => !(await folderState()).expanded, "persisted folder collapse");
    await page.reload();
    if (phone) await page.getByRole("button", { name: "Open Workspace Navigation", exact: true }).click();
    assert.equal(await sourceFolder.getAttribute("aria-expanded"), "false");
    await sourceFolder.click();
    await until(async () => (await folderState()).expanded, "persisted folder expansion");
    assert.equal(await page.locator(".MuiSnackbar-root").filter({hasText:"Settings Saved"}).count(),0);
    const failFolder = async route => route.request().method() === "PATCH" && route.request().postDataJSON().chatFolders
      ? route.fulfill({status:503,json:{error:"Controlled folder save failure"}}) : route.continue();
    await page.route("**/api/workspace/preferences",failFolder);
    await sourceFolder.click();
    const error = page.locator(".MuiSnackbar-root").filter({hasText:"Settings Not Saved"});
    await error.waitFor();
    assert.equal((await folderState()).expanded,true);
    await error.getByRole("button",{name:"Close",exact:true}).click();
    await page.unroute("**/api/workspace/preferences",failFolder);

    const openActions = async row => {
      await row.waitFor();
      if (!phone) {
        await row.focus();
        await page.keyboard.press("Shift+F10");
        return;
      }
      const cdp = await context.newCDPSession(page);
      await row.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
      await row.scrollIntoViewIfNeeded();
      const { x, y, width: rowWidth, height } = await row.boundingBox();
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{ x:x+rowWidth/2,y:y+height/2 }]});
      await page.getByRole("menuitem",{name:"Move To",exact:true}).waitFor();
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await cdp.detach();
      await page.getByRole("menuitem", { name: "Move To", exact: true }).waitFor();
    };
    const single = sidebar.getByRole("link",{name:`Open Chat ${folderChat.title}`,exact:true});
    const moveItem = page.getByRole("menuitem", { name: "Move To", exact: true });
    const singlePicker = page.getByRole("dialog", { name: "Move To", exact: true });
    const pickerSearch = singlePicker.getByRole("textbox", { name: "Search Folders" });
    const anchorUrl = origin + chatPath(anchor);
    const waitFocus = selector => page.waitForFunction(selector => document.activeElement?.matches(selector), selector);
    const chatFocus = `[data-chat-folder-row="${folderChat.id}"] a[data-resource-id]`;
    const openSingle = async () => {
      await openActions(single);
      if (phone) await moveItem.tap();
      else await moveItem.press("ArrowRight");
      await singlePicker.waitFor();
      await waitFocus("#move-folder-search");
    };
    const returnToChat = async () => {
      await page.goForward();
      await page.waitForURL(anchorUrl);
      await page.getByRole("textbox", {name:"Message",exact:true}).waitFor();
      if (phone) await page.getByRole("button", {name:"Open Workspace Navigation",exact:true}).click();
    };
    const backToManage = async () => {
      await page.goBack();
      await page.waitForURL(origin + "/manage/chats");
      await page.getByRole("heading", {name:"Manage Chats",exact:true}).waitFor();
    };

    await openSingle();
    assert.equal(await singlePicker.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
    await pickerSearch.fill("Target");
    await singlePicker.getByText("Target folder", { exact: true }).waitFor();
    for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      assert.equal(await singlePicker.evaluate(node => node.contains(document.activeElement)), true);
    }
    await page.keyboard.press("Escape");
    await singlePicker.waitFor({ state: "hidden" });
    if (!phone) {
      assert.equal(await moveItem.evaluate(node => document.activeElement === node), true);
      await page.keyboard.press("Escape");
    }
    await waitFocus(chatFocus);
    assert.deepEqual((await folderState()).conversationIds, [folderChat.id, sourceKeeper.id]);
    if (phone) {
      await backToManage();
      await returnToChat();
      await page.goForward();
      await page.waitForFunction(() => !history.state?.chatMovePicker);
      assert.equal(page.url(), anchorUrl);
      assert.equal(await singlePicker.isVisible(), false);
      await backToManage();
      await returnToChat();

      await page.goForward();
      await page.waitForFunction(() => !history.state?.chatMovePicker);
      await openSingle();
      await page.keyboard.press("Escape");
      await singlePicker.waitFor({ state: "hidden" });
      await waitFocus(chatFocus);
      await backToManage();
      await returnToChat();

      await openSingle();
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => !history.state?.chatMovePicker);
      assert.equal(page.url(), anchorUrl);
      assert.equal(await singlePicker.isVisible(), false);
      await backToManage();
      await returnToChat();
      await openSingle();
      await manage();
      await page.goBack();
      await page.waitForURL(anchorUrl);
      await page.waitForFunction(() => !history.state?.chatMovePicker);
      await page.goForward();
      await page.waitForURL(origin + "/manage/chats");
      await page.getByRole("heading", {name:"Manage Chats",exact:true}).waitFor();
      await page.goto(anchorUrl);
      await page.getByRole("button", {name:"Open Workspace Navigation",exact:true}).click();
      console.log(JSON.stringify({ width, staleForwardSkipped: true, reloadRetiredPicker: true, realForwardReached: true }));
    } else {
      await single.click({ button: "right" });
      await moveItem.hover();
      await singlePicker.waitFor();
      await pickerSearch.click();
      await page.keyboard.press("Escape");
      await singlePicker.waitFor({ state: "hidden" });
      await page.keyboard.press("Escape");
    }

    await openSingle();
    if (phone) await page.touchscreen.tap(width - 2, 5);
    else await page.mouse.click(width - 2, 5);
    await singlePicker.waitFor({ state: "hidden" });
    await waitFocus(chatFocus);
    if (phone) {
      await backToManage();
      await returnToChat();
      await openSingle();
      await page.goBack();
      await singlePicker.waitFor({ state: "hidden" });
      assert.equal(page.url(), anchorUrl);
      await waitFocus(chatFocus);
      await backToManage();
      await returnToChat();
    }

    await openSingle();
    await singlePicker.getByText("Target folder", { exact: true }).click();
    await singlePicker.waitFor({ state: "hidden" });
    await waitFocus(`[data-chat-folder="fixture-target"] ${chatFocus}`);
    await until(async () => !(await folderState()).conversationIds.includes(folderChat.id), "single move persistence");
    if (phone) {
      await backToManage();
      await returnToChat();
    }

    await sourceFolder.click();
    await until(async () => !(await folderState()).expanded, "collapsed destination persisted");
    await openSingle();
    await singlePicker.getByText("Source folder", { exact: true }).click();
    await singlePicker.waitFor({ state: "hidden" });
    await waitFocus('[data-chat-folder="fixture-source"] [aria-expanded="false"]');
    await until(async () => (await folderState()).conversationIds.includes(folderChat.id), "move to collapsed destination");
    await sourceFolder.click();
    console.log(JSON.stringify({ width, singleMove: "keyboard, dismissal, remount and collapsed destination", narrowBack: phone }));
    if (process.env.MOVE_ONLY) { await context.close(); continue; }
    const search = sidebar.getByRole("textbox", { name: "Search Chats", exact: true });
    const chatRow = sidebar.getByRole("link", { name: `Open Chat ${scoped.at(-1).title}`, exact: true });
    const toolbar = sidebar.getByRole("group", { name: "Chat selection" });
    const move = toolbar.getByRole("button", { name: "Move", exact: true });
    const selectOne = async () => {
      await search.fill(`${width} Scoped`);
      await openActions(chatRow);
      await page.getByRole("menuitem", { name: "Select", exact: true }).click();
      await toolbar.getByText("1 selected", { exact: true }).waitFor();
    };
    await selectOne();
    if (phone) {
      await move.tap();
      await singlePicker.waitFor();
      await page.goBack();
      await singlePicker.waitFor({ state: "hidden" });
      assert.equal(page.url(), anchorUrl);
      await toolbar.getByText("1 selected", { exact: true }).waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Move");
      await backToManage();
      await returnToChat();
      await selectOne();
      console.log(JSON.stringify({ width, bulkBackKeptSelectionAndFocus: true }));
    }
    await search.fill(scoped.at(-1).title);
    await toolbar.getByRole("button", { name: "Clear All", exact: true }).waitFor();
    await search.fill(`${width} Scoped`);
    assert.equal(await toolbar.evaluate(element => {
      const profile = element.nextElementSibling;
      return profile?.hasAttribute("data-workspace-sidebar-profile") &&
        element.getBoundingClientRect().bottom <= profile.getBoundingClientRect().top + 1;
    }), true);
    await toolbar.getByRole("button", { name: "Select All", exact: true }).click();
    await toolbar.getByText("28 selected", { exact: true }).waitFor();
    await toolbar.getByRole("button", { name: "Clear All", exact: true }).click();
    await toolbar.getByText("0 selected", { exact: true }).waitFor();
    await toolbar.getByRole("button", { name: "Select All", exact: true }).click();
    await toolbar.getByText("28 selected", { exact: true }).waitFor();
    const picker = singlePicker;
    await move.click();
    await picker.waitFor();
    assert.equal(await picker.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
    await picker.getByRole("textbox", { name: "Search Folders" }).fill("Target");
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert.equal(await move.evaluate(element => document.activeElement === element), true);
    await move.click();
    await picker.getByText("Target folder", { exact: true }).click();
    await until(async () => {
      const state = f.ok(await f.api("GET", "/api/workspace/preferences"));
      const target = state.chatFolders.find(folder => folder.id === "fixture-target");
      return target?.conversationIds.length === 29 && scoped.every(chat => target.conversationIds.includes(chat.id));
    }, "bulk move, including the off-page member");
    await toolbar.getByRole("button", { name: "Move", exact: true }).click();
    await picker.getByText("Remove From Folders", { exact: true }).click();
    await until(async () => {
      const state = f.ok(await f.api("GET", "/api/workspace/preferences"));
      const target = state.chatFolders.find(folder => folder.id === "fixture-target");
      return target?.conversationIds.length === 1 && target.conversationIds[0] === anchor.id;
    }, "bulk remove from folders");
    assert.equal(await page.locator(".MuiSnackbar-root").filter({hasText:"Settings Saved"}).count(),0);
    await toolbar.getByRole("button", { name: "Delete", exact: true }).click();
    const cancelReview = page.getByRole("dialog", { name: "Delete 28 selected Chats?" });
    await cancelReview.getByText(folderChat.title, { exact: false }).first().waitFor();
    await confirm(cancelReview, "Cancel");
    assert.ok(scoped.every(chat => !receipt(store, chat)));
    await toolbar.getByRole("button", { name: "Done", exact: true }).click();

    const selected = [scoped.at(-1), scoped.at(-2), scoped.at(-3)];
    await f.createIdleAgent(selected[0], "Reviewed Agent");
    delayedChat = selected[0].id;
    const first = sidebar.getByRole("link", { name: `Open Chat ${selected[0].title}`, exact: true });
    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Select", exact: true }).click();
    for (const chat of selected.slice(1)) await sidebar.getByRole("checkbox", { name: `Select ${chat.title}`, exact: true }).check();
    await toolbar.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Delete 3 selected Chats?" });
    await dialog.getByText("Reviewed Agent", { exact: false }).waitFor();
    await dialog.getByText(selected[2].title, { exact: false }).first().waitFor();
    const lateAgent = await f.createIdleAgent(selected[2], "Unreviewed Agent");
    let attempts = 0, batchId, serializedReview, recoveryReads = 0, rateLimitedAt;
    const recovery = [];
    const throttle = route => {
      rateLimitedAt = Date.now();
      return route.fulfill({ status: 429, headers: { "retry-after": "1" }, json: { error: "Controlled rate limit" } });
    };
    await context.route(url => url.pathname === batchPath || url.pathname.startsWith(batchPath + "/"), async route => {
      const request = route.request();
      if (request.method() === "GET") {
        recoveryReads += 1;
        assert.equal(new URL(request.url()).pathname, batchPath + "/" + batchId);
        assert.ok(Date.now() - rateLimitedAt >= 1000, "exact readback respected Retry-After");
        if (recoveryReads === 1 || recoveryReads === 3) {
          recovery.push(429);
          return throttle(route);
        }
        const response = await route.fetch({ maxRetries: 0 });
        recovery.push(response.status());
        return route.fulfill({ response });
      }
      attempts += 1;
      const key = request.headers()["idempotency-key"];
      batchId ??= key;
      serializedReview ??= request.postData();
      assert.equal(key, batchId);
      assert.equal(request.postData(), serializedReview);
      if (attempts === 1) return throttle(route);
      assert.deepEqual(recovery, [429, 404], "replay followed authoritative missing-batch readback");
      const response = await route.fetch({ maxRetries: 0 });
      assert.equal(response.status(), 202);
      await route.abort();
    });
    await confirm(dialog, "Delete 3 Chats");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(attempts, 2);
    assert.deepEqual(recovery, [429, 404, 429, 200]);
    console.log(JSON.stringify({ width, admissionPosts: attempts, exactReadbackStatuses: recovery }));
    assert.ok(batchId);
    if (phone) await page.getByRole("button", { name: "Close Workspace Navigation", exact: true }).click();
    await page.reload();
    await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    const duringCleanup = f.ok(await f.api("GET", batchPath + "/" + batchId));
    assert.equal(duringCleanup.items.find(item => item.id === selected[0].id).state, "pending");
    delayedChat = undefined;
    await until(() => selected.slice(0, 2).every(chat => receipt(store, chat)?.serverCleanupCompleted), "exact selected Chat receipts", 38_000);
    const batch = f.ok(await f.api("GET", batchPath + "/" + batchId));
    assert.equal(batch.items.find(item => item.id === selected[2].id).state, "refused");
    assert.match(batch.items.find(item => item.id === selected[2].id).refusal, /Assigned Agents changed/);
    assert.ok(store.getAgent(lateAgent.id));
    assert.ok(!receipt(store, anchor) && !receipt(store, selected[2]));
    assert.ok(scoped.filter(chat => !selected.includes(chat)).every(chat => !receipt(store, chat)));
    const notification = await until(async () => {
      const result = await notices();
      const list = Array.isArray(result) ? result : result.items ?? result.notifications;
      return list?.filter(item => item.dedupeKey === `chat-deletion-batch:${batchId}`).length === 1
        ? list.find(item => item.dedupeKey === `chat-deletion-batch:${batchId}`) : undefined;
    }, "single batch completion notification");
    assert.match(notification.body, /2 of 3 Chats removed/);
    assert.match(notification.body, /Assigned Agents changed/);
    if (!phone) {
      for (const surface of ["sidebar", "detail", "archive"]) {
        const chat = await sample("Response loss " + surface);
        let reads = 0, deletes = 0;
        await page.route(url => [endpoint(chat), endpoint(chat) + "/deletion"].includes(url.pathname), async route => {
          if (route.request().method() !== "DELETE") {
            if (new URL(route.request().url()).pathname.endsWith("/deletion")) reads += 1;
            return route.continue();
          }
          deletes += 1;
          const response = await route.fetch({ maxRetries: 0 });
          assert.equal(response.status(), 200);
          await route.abort();
        });
        if (surface === "archive") {
          f.ok(await f.api("POST", endpoint(chat) + "/archive", { stopRunIds: [] }));
          await manage();
          await page.getByRole("button", { name: "Archived Chats", exact: true }).click();
          const archived = page.getByRole("dialog", { name: "Archived Chats", exact: true });
          await archived.getByRole("button", { name: "Delete permanently", exact: true }).click();
        } else if (surface === "detail") {
          await page.goto(origin + chatPath(chat));
          await page.getByRole("button", { name: "Chat Settings And Actions", exact: true }).click();
          await page.getByRole("menuitem", { name: "Delete permanently", exact: true }).click();
        } else {
          await page.goto(origin + chatPath(chat));
          await sidebar.getByRole("link", { name: "Open Chat " + chat.title, exact: true }).click({ button: "right" });
          await page.getByRole("menuitem", { name: "Select", exact: true }).click();
          await sidebar.getByRole("link", { name: "Toggle selection for " + chat.title, exact: true }).click({ button: "right" });
          await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
        }
        const single = page.getByRole("dialog", { name: `Delete Chat “${chat.title}”?`, exact: true });
        await confirm(single, "Delete permanently");
        await single.waitFor({ state: "hidden" });
        assert.equal(deletes, 1);
        await until(() => reads === 1, `receipt readback from ${surface}`);
        assert.ok(receipt(store, chat)?.serverCleanupCompleted);
        if (surface === "archive") await page.getByText("No archived Chats.", { exact: true }).waitFor();
        else await page.waitForURL(url => url.pathname === "/home" || url.pathname === "/");
        if (surface === "sidebar") {
          await toolbar.getByText("0 selected", { exact: true }).waitFor();
          await toolbar.getByRole("button", { name: "Done", exact: true }).click();
        }
        console.log(`PASS interrupted single deletion through ${surface}`);
      }
    }
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`PASS ${width}: selection, exact scope and movement, cancellation, 429, lost admission, and blocked member`);
  }
} finally {
  await browser?.close();
  await f.dispose();
}
