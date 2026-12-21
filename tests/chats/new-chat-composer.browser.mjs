// Run with --import ./tests/shared/workspace-resolution.mjs against built web and server.
import assert from 'node:assert/strict';
import { mkdir, readFile, rmdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { fixture, until } from '../shared/fixture.mjs';

const { chromium, webkit } = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
const webDist = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
let store;
const f = await fixture({
  webDist,
  storeFactory: dir => store = new AgentStore(dir),
  modelCatalog: async () => ({
    models: ["fixture", "alternative"].map(id => ({
      id, label: id === "fixture" ? "Fixture model" : "Alternative model",
      kind: "alias", source: "provider-probe",
      efforts: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }],
      defaultEffort: "medium",
    })),
    cliVersion: "controlled", configurationKey: "controlled",
  }),
});
const chatUrl = /\/projects\/[^/]+\/chats\/[^/]+/u;
let browser;
try {
  const origin = await f.listen();
  browser = process.env.PONDEROSA_BROWSER_ENGINE === 'webkit'
    ? await webkit.launch({ headless: true })
    : await chromium.launch({
      executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
      headless: true,
    });
  const desktop = await browser.newPage({ viewport: { width: 1328, height: 900 }, serviceWorkers: 'block' });
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block',
  });
  desktop.setDefaultTimeout(10000);
  phone.setDefaultTimeout(10000);
  const editor = page => page.getByRole('textbox', { name: 'Message', exact: true });
  const folderButton = page => page.getByRole("button", { name: /^Choose working folder:/u });
  const send = page => page.getByRole('button', { name: 'Send Message', exact: true });
  const runtimeButton = page => page.getByRole("button", { name: /choose engine, model, reasoning, and speed/iu });
  const plus = page => page.getByRole("button", { name: "Add Attachment Or Capability", exact: true });
  const activate = (page, element) => page === phone ? element.tap() : element.click();
  const enter = async page => {
    await page.goto(origin + '/create/chat?surface=workspace&attempt=' + randomUUID());
    await editor(page).waitFor();
    assert.equal(await folderButton(page).textContent(), 'Automatic working folder');
    await page.getByRole("heading", { name: "New Chat", exact: true }).waitFor();
    await page.getByText("No messages yet. Send a message or mention an Agent to start this Chat.").waitFor();
    const tabs = page.getByRole("tablist", { name: "Chat Views" }).getByRole("tab");
    await tabs.last().waitFor();
    assert.deepEqual(await tabs.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label") || node.textContent.trim())),
      ["Chat", "Team Chat", "Files & Results", "Agents"]);
    await page.getByRole("button", { name: /Chat Settings And Actions/u }).waitFor();
    await runtimeButton(page).waitFor();
    const voice = page.getByRole("button", { name: "Voice Options", exact: true });
    await activate(page, voice);
    await page.getByRole("menuitem", { name: "Record Voice Message", exact: true }).waitFor();
    await page.getByRole("menuitem", { name: /Dictation/u }).waitFor();
    await page.keyboard.press("Escape");
    const [bar, composer] = await Promise.all([folderButton(page).boundingBox(), page.locator(".ponderosa-composer").boundingBox()]);
    assert.ok(bar.y + bar.height <= composer.y, "Folder control is directly above the composer");
    assert.ok(Math.abs(bar.x + bar.width / 2 - composer.x - composer.width / 2) < 2, "Folder and composer share a center");
    assert.equal(composer.width, page === phone ? 374 : 1000, "Composer width matches the current workspace layout");
    assert.ok(Math.abs(composer.y + composer.height - (page.viewportSize().height - (page === phone ? 8 : 12))) < 2,
      "Composer bottom edge matches the PROD reference");
  };
  const resultingChat = async page => {
    await page.waitForURL(chatUrl);
    return new URL(page.url()).pathname.split('/').at(-1);
  };
  const postOpening = url => /\/api\/projects\/[^/]+\/agents$/u.test(url.pathname);
  const openingBodies = [];
  const chatBodies = [];
  let loseCreation = true;
  let loseOpening = true;
  await desktop.route(url => url.pathname === '/api/chats', async route => {
    if (route.request().method() !== "POST") return route.continue();
    chatBodies.push({ payload: route.request().postDataJSON(), key: route.request().headers()["idempotency-key"] });
    if (!loseCreation) return route.continue();
    const response = await route.fetch({ maxRetries: 0 });
    assert.ok(response.ok());
    loseCreation = false;
    await route.abort("connectionreset");
  });
  await desktop.route(postOpening, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    openingBodies.push(body);
    const response = await route.fetch({ maxRetries: 0 });
    assert.ok(response.ok());
    if (loseOpening) {
      loseOpening = false;
      return route.abort('connectionreset');
    }
    await route.fulfill({ response });
  });

  const folderName = "chosen-folder-" + "long-".repeat(32);
  const folder = path.join(f.root, folderName);
  await mkdir(folder);
  const useChosenFolder = async page => {
    await activate(page, folderButton(page));
    await activate(page, page.getByRole("button", { name: folderName, exact: true }));
    await page.getByText(folder, { exact: true }).waitFor();
    await activate(page, page.getByRole("button", { name: "Use this folder" }));
    await page.getByRole("dialog", { name: "Choose working folder" }).waitFor({ state: "hidden" });
    assert.equal(await folderButton(page).getAttribute("title"), folder);
    assert.equal(await folderButton(page).textContent(), folder);
    assert.ok((await folderButton(page).boundingBox()).width <= (await page.locator(".ponderosa-composer").boundingBox()).width);
  };
  const attach = async (page, name, buffer = Buffer.from("Fixture attachment"), mimeType = "text/plain") => {
    await activate(page, plus(page));
    await page.getByRole("menuitem", { name: /^Photos/u }).waitFor();
    const image = mimeType.startsWith("image/");
    if (!image) await activate(page, page.getByRole("menuitem", { name: /^Files/u }));
    const chooser = page.waitForEvent("filechooser");
    await activate(page, page.getByRole("menuitem", { name: image ? /^Photos/u : /^Choose files$/iu }));
    await (await chooser).setFiles({ name, mimeType, buffer });
    await page.getByRole("button", { name: "Remove " + name, exact: true }).waitFor();
  };
  const stagedUrl = (opening, id) => `/api/conversations/${opening.conversationId}/draft-attachments/${id}?ownerId=${opening.draftOwnerId}`;
  const expireStagedFiles = async opening => {
    const { conversationId, draftOwnerId, draftAttachmentIds } = opening;
    for (const id of draftAttachmentIds) {
      assert.equal((await f.api("GET", stagedUrl(opening, id))).status, 200);
      assert.equal(store.sqlite.prepare(
        "UPDATE draft_attachment_cleanups SET eligible_at = 0 WHERE draft_id = ? AND owner_id = ? AND asset_id = ?",
      ).run(conversationId, draftOwnerId, id).changes, 1);
    }
    // Deleting a separate staged file runs the normal reconciliation pass.
    const trigger = f.ok(await f.api("POST", `/api/conversations/${conversationId}/draft-attachments?ownerId=${draftOwnerId}`,
      Buffer.from("Cleanup trigger"), { "content-type": "application/octet-stream", "x-ponderosa-filename": "cleanup-trigger.txt",
        "x-ponderosa-media-type": "text/plain", "x-ponderosa-draft-owner": draftOwnerId }));
    assert.equal((await f.api("DELETE", stagedUrl(opening, trigger.id))).status, 204);
    for (const id of draftAttachmentIds) assert.equal((await f.api("GET", stagedUrl(opening, id))).status, 404);
  };
  const opening = "Start typing before choosing a folder";
  await enter(desktop);
  await desktop.getByRole("button", { name: "Open Browser", exact: true }).waitFor();
  await folderButton(desktop).press("Enter");
  const picker = desktop.getByRole("dialog", { name: "Choose working folder" });
  await picker.waitFor();
  await desktop.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  await desktop.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Choose working folder: Automatic working folder");
  await desktop.keyboard.insertText(opening);
  await attach(desktop, "opening.txt");
  await runtimeButton(desktop).click();
  await desktop.getByRole("button", { name: /^Model:/u }).click();
  await desktop.getByRole("menuitem", { name: /Alternative model/u }).click();
  await desktop.getByRole("slider", { name: "Reasoning Effort" }).press("End");
  await desktop.getByRole("button", { name: /Alternative model.+High.*Choose engine/iu }).waitFor();
  await desktop.keyboard.press("Escape");
  await useChosenFolder(desktop);
  assert.ok((await editor(desktop).textContent()).includes(opening));
  await desktop.getByRole("button", { name: "Remove opening.txt", exact: true }).waitFor();
  await desktop.getByRole("button", { name: /Alternative model.+High.*Choose engine/iu }).waitFor();
  assert.equal(chatBodies.length, 0, "Drafting and selecting a folder leave the Chat unsaved");
  const projectsBefore = f.ok(await f.api("GET", "/api/projects")).length;
  await send(desktop).click();
  await desktop.getByText(/Creation is unconfirmed/u).waitFor();
  await desktop.reload();
  await desktop.getByText(/Retry the same opening message/u).waitFor();
  await expireStagedFiles(openingBodies[0]);
  await desktop.reload();
  const defaultChat = await resultingChat(desktop);
  const first = f.ok(await f.api("GET", "/api/conversations/" + defaultChat));
  const messages = first.messages.filter(message => message.authoredText === opening);
  assert.equal(messages.length, 1);
  assert.ok(JSON.stringify(messages[0]).includes("opening.txt"));
  assert.equal(first.conversation.workingDirectory, folder);
  assert.equal(first.conversation.defaultModel, "alternative");
  assert.equal(first.conversation.defaultEffort, "high");
  assert.equal(f.ok(await f.api("GET", "/api/projects")).length, projectsBefore + 1);
  assert.equal(chatBodies.length, 3);
  assert.deepEqual(chatBodies, Array(3).fill(chatBodies[0]));
  assert.equal(chatBodies[0].payload.hostPath, folder);
  assert.equal(openingBodies.length, 2);
  assert.deepEqual(openingBodies[0], openingBodies[1]);
  assert.equal(openingBodies[0].model, "alternative");
  assert.equal(openingBodies[0].effort, "high");
  assert.equal(openingBodies[0].draftAttachmentIds.length, 1);
  await until(() => f.turns.length === 1, "single opening provider turn");
  assert.ok(f.turns[0].input.prompt.includes(opening));
  assert.equal(f.turns[0].input.model, "alternative");
  assert.equal(f.turns[0].input.effort, "high");
  assert.equal(f.turns[0].input.inputFiles?.length, 1);
  assert.equal(await readFile(f.turns[0].input.inputFiles[0].original.localPath, "utf8"), "Fixture attachment");

  await enter(phone);
  const customOpening = "Keep this draft when selecting a folder";
  await editor(phone).fill(customOpening);
  await useChosenFolder(phone);
  assert.equal(await editor(phone).textContent(), customOpening);
  await folderButton(phone).tap();
  await phone.getByRole("button", { name: "Use automatic folder" }).tap();
  assert.equal(await folderButton(phone).textContent(), "Automatic working folder");
  await send(phone).tap();
  const custom = f.ok(await f.api("GET", "/api/conversations/" + await resultingChat(phone)));
  assert.notEqual(custom.conversation.workingDirectory, folder);
  assert.equal(custom.messages.filter(message => message.authoredText === customOpening).length, 1);

  await enter(phone);
  await useChosenFolder(phone);
  await phone.getByRole("tab", { name: "Files & Results", exact: true }).tap();
  const filesChat = await resultingChat(phone);
  assert.equal(new URL(phone.url()).searchParams.get("view"), "files");
  assert.equal(f.ok(await f.api("GET", "/api/conversations/" + filesChat)).conversation.workingDirectory, folder);
  await phone.getByRole("tabpanel", { name: "Files & Results", exact: true }).waitFor();

  const disappearing = path.join(f.root, "disappearing-folder");
  await mkdir(disappearing);
  await enter(phone);
  await editor(phone).fill("Retain this draft after folder validation");
  await folderButton(phone).tap();
  await phone.getByRole("button", { name: "disappearing-folder", exact: true }).tap();
  await phone.getByRole("button", { name: "Use this folder" }).tap();
  await rmdir(disappearing);
  const countBeforeRejection = f.ok(await f.api("GET", "/api/projects")).length;
  await send(phone).tap();
  await phone.getByText(/hostPath does not exist.+Correct the settings/u).waitFor();
  assert.equal(await editor(phone).textContent(), "Retain this draft after folder validation");
  assert.equal(f.ok(await f.api("GET", "/api/projects")).length, countBeforeRejection);
  await folderButton(phone).tap();
  await phone.getByRole("button", { name: "Use automatic folder" }).tap();
  await send(phone).tap();
  await resultingChat(phone);

  const defaultConversation = f.ok(await f.api('GET', '/api/conversations/' + defaultChat)).conversation;
  const root = f.turns[0].agentId;
  await f.createIdleAgent(defaultConversation, 'Imported helper', root);
  const pkg = f.ok(await f.api('GET', `/api/agents/${root}/export?mode=template&organization=true`));
  await enter(desktop);
  const unsent = 'Keep my draft after import';
  await editor(desktop).fill(unsent);
  await attach(desktop, "unsent.txt");
  await useChosenFolder(desktop);
  let loseDraft = true;
  await desktop.route(url => /^\/api\/conversations\/[^/]+\/draft$/u.test(url.pathname), async route => {
    if (route.request().method() !== "PUT" || !loseDraft) return route.continue();
    const response = await route.fetch({ maxRetries: 0 });
    assert.ok(response.ok());
    loseDraft = false;
    await route.abort("connectionreset");
  });
  await desktop.getByRole("button", { name: /Chat Settings And Actions/u }).click();
  await desktop.getByRole("menuitem", { name: "Add Agents…", exact: true }).click();
  await desktop.getByText(/Retry to continue the same action/u).waitFor();
  await desktop.reload();
  await desktop.getByRole("button", { name: "Import Agent Package", exact: true }).click();
  const dialog = desktop.getByRole('dialog', { name: 'Import Agent Package' });
  await dialog.getByText('Choose or paste Agent / organization package').waitFor();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'organization.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(pkg)),
  });
  await dialog.getByRole('combobox', { name: 'Default Engine' }).click();
  await desktop.getByRole('option', { name: 'Controlled regression adapter', exact: true }).click();
  await dialog.getByRole('button', { name: 'Review Access Settings', exact: true }).click();
  await dialog.getByRole('combobox', { name: 'Restrictions For Imported Agents' }).click();
  await desktop.getByRole('option', { name: 'Keep Destination Restrictions', exact: true }).click();
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  const importDestination = await resultingChat(desktop);
  assert.equal(f.ok(await f.api("GET", "/api/conversations/" + importDestination)).conversation.workingDirectory, folder);
  const imported = f.ok(await f.api('GET', `/api/conversations/${importDestination}/members`));
  assert.equal(imported.length, 2);
  const helper = imported.find(agent => agent.title === 'Imported helper');
  assert.ok(helper?.managerAgentId && imported.some(agent => agent.id === helper.managerAgentId));
  await editor(desktop).waitFor();
  assert.equal(await editor(desktop).textContent(), unsent);
  assert.equal(openingBodies.length, 2, 'Import never submits the draft');
  await desktop.getByRole("button", { name: "Remove unsent.txt", exact: true }).waitFor();
  await desktop.unrouteAll();
  const paste = async (page, text) => {
    await editor(page).focus();
    await editor(page).evaluate((node, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, text);
  };
  for (const [page, action] of [[desktop, "Retry"], [phone, "Open Chat With Draft"]]) {
    const text = `Recover expired attachments using ${action}`;
    const name = action === "Retry" ? "retry-expired.txt" : "draft-expired.txt";
    const expiredPaste = action === "Open Chat With Draft" ? "Keep this document.\n".repeat(1600).trim() : undefined;
    const captured = [];
    let unavailable = false;
    await page.route(postOpening, async route => {
      if (route.request().method() !== "POST") return route.continue();
      captured.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
      if (captured.length === 1) return route.abort("connectionreset");
      if (captured.length === 2) return route.fulfill({ status: 429, json: { error: "Try again shortly." } });
      const response = await route.fetch({ maxRetries: 0 });
      if (captured.length === 3) unavailable = response.status() === 400;
      if (action === "Retry" && captured.length === 4) {
        assert.ok(response.ok());
        return route.abort("connectionreset");
      }
      await route.fulfill({ response });
    });
    const projectsBefore = f.ok(await f.api("GET", "/api/projects")).length;
    const turnCount = f.turns.length;
    await enter(page);
    await editor(page).fill(text);
    await attach(page, name);
    if (expiredPaste) await paste(page, expiredPaste);
    await activate(page, send(page));
    await page.getByText(/Retry the same opening message/u).waitFor();
    await expireStagedFiles(captured[0].body);
    await page.reload();
    await page.getByText(/Try again shortly/u).waitFor();
    assert.deepEqual(captured[1], captured[0], "Uncertainty replays the original payload after expiry");
    assert.equal(await page.getByRole("button", { name: "Open Chat With Draft" }).count(), 0);
    await activate(page, page.getByRole("button", { name: "Retry", exact: true }));
    await page.getByRole("button", { name: "Open Chat With Draft" }).waitFor();
    assert.equal(unavailable, true);
    assert.deepEqual(captured[2], captured[0], "Check the original idempotent payload before replacing it");
    const { conversationId, draftOwnerId } = captured[0].body;
    const browserFileKey = await page.evaluate(() => JSON.parse(sessionStorage.getItem("ponderosa.new-chat-attempts.v2"))
      .find(entry => entry.key === new URL(location.href).searchParams.get("attempt")).draft.files.key);
    assert.ok(browserFileKey);

    if (action === "Open Chat With Draft") {
      let expireHandoff = true;
      await page.route(url => url.pathname === `/api/conversations/${conversationId}/draft`, async route => {
        if (route.request().method() !== "PUT") return route.continue();
        if (expireHandoff) {
          expireHandoff = false;
          const { attachmentIds, pastedTextAttachmentId } = route.request().postDataJSON();
          assert.ok(pastedTextAttachmentId);
          await expireStagedFiles({ ...captured[0].body, draftAttachmentIds: [...attachmentIds, pastedTextAttachmentId] });
          return route.continue();
        }
        const response = await route.fetch({ maxRetries: 0 });
        assert.ok(response.ok());
        await route.abort("connectionreset");
      });
    }
    await activate(page, page.getByRole("button", { name: action, exact: true }));
    if (action === "Open Chat With Draft") {
      await page.getByText(/draft conflict attachment is unavailable/u).waitFor();
      await activate(page, page.getByRole("button", { name: "Retry", exact: true }));
      await page.getByText(/Failed to fetch/u).waitFor();
    } else {
      await page.getByText(/Retry the same opening message/u).waitFor();
    }
    await page.reload();
    assert.equal(await resultingChat(page), conversationId);
    assert.equal(f.ok(await f.api("GET", "/api/projects")).length, projectsBefore + 1);
    const conversation = f.ok(await f.api("GET", "/api/conversations/" + conversationId));
    if (action === "Retry") {
      assert.equal(captured.length, 5);
      assert.deepEqual(captured[4], captured[3], "Lost replacement response replays the same new payload");
      const replacement = captured[3].body;
      assert.notEqual(replacement.idempotencyKey, captured[0].body.idempotencyKey);
      assert.notDeepEqual(replacement.draftAttachmentIds, captured[0].body.draftAttachmentIds);
      assert.deepEqual({ ...replacement, idempotencyKey: captured[0].body.idempotencyKey, draftAttachmentIds: captured[0].body.draftAttachmentIds }, captured[0].body);
      const messages = conversation.messages.filter(message => message.authoredText === text);
      assert.equal(messages.length, 1);
      assert.ok(JSON.stringify(messages[0]).includes(name));
      await until(() => f.turns.length === turnCount + 1, "single recovered opening provider turn");
    } else {
      assert.equal(captured.length, 3, "Reload after a lost draft-save response must never send the opening");
      assert.equal(f.turns.length, turnCount);
      assert.equal(conversation.messages.filter(message => message.authoredText === text).length, 0);
      await page.getByRole("button", { name: "Remove " + name, exact: true }).waitFor();
      assert.equal(await editor(page).textContent(), text);
      const saved = f.ok(await f.api("GET", `/api/conversations/${conversationId}/draft?ownerId=${draftOwnerId}`));
      assert.equal(saved.attachmentIds.length, 1);
      assert.ok(saved.pastedTextAttachmentId);
      assert.equal((await f.api("GET", stagedUrl(captured[0].body, saved.pastedTextAttachmentId))).rawBody.toString(), expiredPaste);
      await activate(page, page.getByRole("button", { name: "View Or Edit", exact: true }));
      const pasteDialog = page.getByRole("dialog", { name: "View Or Edit Pasted Text" });
      assert.equal(await pasteDialog.getByRole("textbox").inputValue(), expiredPaste);
      await activate(page, pasteDialog.getByRole("button", { name: "Save", exact: true }));
      assert.equal((await f.api("GET", stagedUrl(captured[0].body, saved.attachmentIds[0]))).rawBody.toString(), "Fixture attachment");
      assert.equal((await f.api("DELETE", stagedUrl(captured[0].body, saved.attachmentIds[0]))).status, 409);
    }
    const oldReplay = await f.api("POST", captured[0].url, captured[0].body);
    assert.equal(oldReplay.status, 400);
    assert.equal(oldReplay.body.code, "AGENT_CREATION_DRAFT_ATTACHMENTS_EXPIRED");
    assert.equal(store.findAgentCreationOperation({ projectId: conversation.conversation.projectId,
      actorScope: "user:local-operator", kind: "human", idempotencyKey: captured[0].body.idempotencyKey }).status, "rolled_back");
    await page.waitForFunction(key => new Promise((resolve, reject) => {
      const request = indexedDB.open("ponderosa-chat-creation-files", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction("files").objectStore("files").get(key);
        read.onsuccess = () => { db.close(); resolve(read.result === undefined); };
        read.onerror = () => { db.close(); reject(read.error); };
      };
    }), browserFileKey);
    await page.unrouteAll();
    console.log(`Passed ${action} after staged upload expiry, including exact replay and one Chat.`);
  }
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const documentBytes = Buffer.from("Full document bytes: 東京 🪴");
  const longPaste = "BEGIN\nExample directive: #broadcast\n" + "e\u0301 🪴 東京\n".repeat(2200) + "END";
  const boundary = "🪴".repeat(14_999);
  const verifyTurn = async (chatId, since, expectedText, expectedFiles, expectImage, expectedPaste) => {
    const members = f.ok(await f.api("GET", `/api/conversations/${chatId}/members`));
    assert.equal(members.length, 1, "Single opening Agent");
    const targetTurns = () => f.turns.slice(since).filter(turn => turn.agentId === members[0].id);
    await until(() => targetTurns().length > 0, "opening reached the controlled provider");
    await f.settled(members[0].id);
    assert.equal(targetTurns().length, 1, "Exactly one provider turn");
    const { input } = targetTurns()[0];
    const inputFiles = input.inputFiles ?? [];
    const files = await Promise.all(inputFiles.map(file => readFile(file.original.localPath)));
    if (expectImage) {
      const image = inputFiles[files.findIndex(file => file.equals(png))];
      assert.equal((image?.image ?? image?.original)?.mediaType, "image/png", "Image retains its native delivery modality");
    }
    assert.ok(!input.prompt.includes("removed.txt"), "Removed attachment is absent from delivery");
    assert.ok(!input.prompt.includes(longPaste.normalize("NFC")), "Pasted document is absent from inline text");
    if (expectedPaste) {
      assert.equal(files.filter(file => file.toString() === expectedPaste).length, 1, "Exact pasted document delivered once");
    } else {
      assert.ok(!files.some(file => file.toString() === longPaste), "No removed pasted document reached the provider");
    }
    for (const bytes of expectedFiles) {
      assert.equal(files.filter(file => file.equals(bytes)).length, 1, "Exact original attachment bytes delivered once");
    }
    let delivered = 0;
    if (expectedText) {
      const inline = input.prompt.split(expectedText).length - 1;
      delivered = files.filter(file => file.toString() === expectedText).length;
      assert.equal(inline + delivered, 1, "Complete text reached the provider exactly once");
    }
    assert.equal(files.length, expectedFiles.length + delivered + (expectedPaste ? 1 : 0), "Only retained files reached the provider");
  };
  const failures = [];
  for (const example of [
    { name: "text at the inline Unicode boundary", text: boundary },
    { name: "file only", file: documentBytes },
    { name: "image only", image: png },
    { name: "paste only after reload", pasted: longPaste, restore: "reload" },
    { name: "mixed edited paste and attachments after navigation", text: "Edited opening", pasted: longPaste, file: documentBytes, image: png, edit: true, restore: "navigation" },
    { name: "removed paste stays removed after reload", text: "Keep these instructions", pasted: longPaste, removePaste: true, restore: "reload" },
    { name: "interrupted upload followed by navigation", text: "Opening after upload retry", file: documentBytes, interrupt: true },
  ]) {
    for (const page of [desktop, phone]) {
      const label = `${example.name}, ${page.viewportSize().width}px`;
      try {
        await enter(page);
        const initialUrl = page.url();
        const projects = f.ok(await f.api("GET", "/api/projects")).length;
        const since = f.turns.length;
        if (example.text) await editor(page).fill(example.text);
        if (example.pasted) {
          await paste(page, example.pasted);
          await page.getByRole("button", { name: "View Or Edit", exact: true }).waitFor();
        }
        let expectedPaste = example.pasted;
        if (example.edit) {
          const dialog = page.getByRole("dialog", { name: "View Or Edit Pasted Text" });
          await activate(page, page.getByRole("button", { name: "View Or Edit", exact: true }));
          const box = dialog.getByRole("textbox");
          assert.equal(await box.inputValue(), longPaste);
          expectedPaste = longPaste + "\nEDITED";
          await box.press("Control+End");
          await box.press("Enter");
          await page.keyboard.insertText("EDITED");
          assert.equal(await box.inputValue(), expectedPaste);
          await activate(page, dialog.getByRole("button", { name: "Save", exact: true }));
          await attach(page, "removed.txt");
          await activate(page, page.getByRole("button", { name: "Remove removed.txt" }));
        }
        if (example.file) await attach(page, "sample.txt", example.file);
        if (example.image) await attach(page, "sample.png", example.image, "image/png");
        if (example.removePaste) {
          await activate(page, page.getByRole("button", { name: "Remove Pasted Text", exact: true }));
          expectedPaste = undefined;
        }
        if (example.restore) await send(page).click({ trial: true });
        if (example.restore === "reload") await page.reload();
        if (example.restore === "navigation") {
          await page.goto(origin);
          assert.notEqual(page.url(), initialUrl);
          await page.goto(initialUrl);
        }
        if (example.restore) {
          assert.equal(page.url(), initialUrl);
          await editor(page).waitFor();
          if (example.text) assert.equal(await editor(page).textContent(), example.text);
          if (example.file) await page.getByRole("button", { name: "Remove sample.txt" }).waitFor();
          if (example.image) await page.getByRole("button", { name: "Remove sample.png" }).waitFor();
          const viewPaste = page.getByRole("button", { name: "View Or Edit", exact: true });
          if (expectedPaste) {
            await activate(page, viewPaste);
            const dialog = page.getByRole("dialog", { name: "View Or Edit Pasted Text" });
            assert.equal(await dialog.getByRole("textbox").inputValue(), expectedPaste);
            await activate(page, dialog.getByRole("button", { name: "Save", exact: true }));
          } else {
            assert.equal(await viewPaste.count(), 0);
          }
        }
        let uploadInterrupted = false;
        let openingRequests = 0;
        await page.route(postOpening, async route => {
          if (route.request().method() === "POST") openingRequests++;
          await route.continue();
        });
        if (example.interrupt) {
          await page.route(url => url.pathname.endsWith("/draft-attachments"), async route => {
            if (route.request().method() !== "POST" || uploadInterrupted) return route.continue();
            uploadInterrupted = true;
            await route.abort("connectionreset");
          });
        }
        await activate(page, send(page));
        if (example.interrupt) {
          await until(() => uploadInterrupted, "upload request intercepted");
          await page.getByRole("alert").filter({ hasText: /Failed to fetch|Load failed/u }).waitFor();
          assert.equal(openingRequests, 0, "Opening waits until files are staged");
          assert.equal(page.url(), initialUrl);
          await page.goto(origin);
          await page.goBack();
        }
        const id = await resultingChat(page);
        assert.equal(openingRequests, 1);
        assert.equal(f.ok(await f.api("GET", "/api/projects")).length, projects + 1);
        const expectedText = example.text?.normalize("NFC");
        await verifyTurn(id, since, expectedText, [example.file, example.image].filter(Boolean), Boolean(example.image), expectedPaste);
        console.log(`Passed ${label}`);
      } catch (error) {
        const alerts = await page.getByRole("alert").allTextContents();
        if (alerts.length) console.error("Fixture UI alerts:", alerts);
        failures.push(new Error(label, { cause: error }));
        console.error(`Failed ${label}: ${error.message}`);
      } finally {
        await page.unrouteAll({ behavior: "wait" });
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, "New Chat opening delivery");
  console.log("Passed workspace-width composer and standard controls on desktop and phone, working-folder selection and reset, exact creation/opening replay with attachment and runtime, Files & Results, and standard Agent Package import with draft handoff.");
} finally {
  await browser?.close();
  await f.dispose();
}
