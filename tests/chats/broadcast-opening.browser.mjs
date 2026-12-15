// Built product, disposable Engine and Chromium.
import '../shared/workspace-resolution.mjs';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {AgentStore} from '../../packages/agents/dist/index.js';
import {fixture, until} from '../shared/fixture.mjs';

const {chromium} = createRequire(new URL('../../apps/server/package.json', import.meta.url))('playwright-core');
let store, browser, desktop;
const f = await fixture({
  webDist: fileURLToPath(new URL('../../apps/web/dist/', import.meta.url)),
  storeFactory: dir => store = new AgentStore(dir),
});
try {
  const origin = await f.listen();
  browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', headless: true});
  desktop = await browser.newPage({viewport: {width: 1328, height: 900}, serviceWorkers: 'block'});
  desktop.setDefaultTimeout(12_000);
  const editor = page => page.getByRole('textbox', {name: 'Message', exact: true});
  const send = page => page.getByRole('button', {name: 'Send Message', exact: true});
  const attach = async (page, name) => {
    await page.locator('.ponderosa-composer input[type=file]').first()
      .setInputFiles({name, mimeType: 'text/plain', buffer: Buffer.from('A saved context attachment')});
    await page.getByRole('button', {name: 'Remove ' + name, exact: true}).waitFor();
  };
  const activate = (_page, button) => button.click();
  const enter = async page => {
    await page.goto(origin + '/create/chat?surface=workspace&attempt=' + randomUUID());
    await editor(page).waitFor();
  };
  const resultingChat = async page => {
    await page.waitForURL(/\/projects\/[^/]+\/chats\/[^/]+/u);
    return new URL(page.url()).pathname.split('/').at(-1);
  };
  const broadcastBodies = [];
  let openingBroadcast;
  await desktop.route(url => /\/api\/conversations\/[^/]+\/messages$/u.test(url.pathname), async route => {
    if (route.request().method() !== "POST") return route.continue();
    broadcastBodies.push(route.request().postDataJSON());
    const response = await route.fetch({ maxRetries: 0 });
    assert.ok(response.ok(), await response.text());
    const receipt = await response.json();
    if (broadcastBodies.length === 1) {
      openingBroadcast = receipt;
      return route.abort("connectionreset");
    }
    assert.equal(receipt.id, openingBroadcast.id, "Retry returns the original message");
    return route.fulfill({ response });
  });
  const turnsBeforeBroadcast = f.turns.length;
  await enter(desktop);
  await editor(desktop).fill("#broadcast Opening context fixture");
  await attach(desktop, "saved-context.txt");
  await activate(desktop, send(desktop));
  await desktop.getByText(/Retry the same opening message/u).waitFor();
  await desktop.reload();
  const broadcastChatId = await resultingChat(desktop);
  assert.equal(broadcastBodies.length, 2);
  assert.deepEqual(broadcastBodies[0], broadcastBodies[1], "Reload retries the exact authored opening");
  assert.equal(broadcastBodies[0].recipientAgentMentions, undefined);
  assert.equal(broadcastBodies[0].attachments[0].conversationId, broadcastChatId);
  await desktop.unrouteAll();

  const readBroadcastChat = async () => f.ok(await f.api("GET", "/api/conversations/" + broadcastChatId));
  const emptyWithContext = await readBroadcastChat();
  assert.equal(store.listAgents(emptyWithContext.conversation.projectId).length, 0, "First broadcast does not create an Agent");
  assert.equal(f.turns.length, turnsBeforeBroadcast);
  const noDelivery = message => {
    const receipt = store.sqlite.prepare("SELECT actionable FROM runtime_communications WHERE id=?").get(message.communicationEventId ?? message.id);
    assert.equal(receipt?.actionable, 0, "Saved Broadcast has no runtime delivery obligation");
  };
  const [openingSaved] = emptyWithContext.messages.filter(message => message.communicationIntent === "broadcast");
  assert.equal(openingSaved.id, openingBroadcast.id);
  assert.equal(openingSaved.role, "user");
  noDelivery(openingSaved);
  assert.equal(emptyWithContext.messages.length, 1, "Only the authored broadcast appears");

  const agent = await f.createIdleAgent(emptyWithContext.conversation, "Broadcast context reader");
  const turnsBeforePopulated = f.turns.length;
  await editor(desktop).fill("#broadcast Populated context fixture");
  await activate(desktop, send(desktop));
  const [secondSaved] = await until(async () => {
    const {messages} = await readBroadcastChat();
    const found = messages.filter(message => message.authoredText?.includes("Populated context fixture"));
    return found.length && found;
  }, "populated broadcast persisted");
  await desktop.reload();
  await editor(desktop).waitFor();
  const reloaded = await readBroadcastChat();
  assert.deepEqual(reloaded.messages.filter(message => message.role === "user").map(message => message.id),
    [openingSaved.id, secondSaved.id], "Both broadcast identities survive reload once each");
  assert.equal(secondSaved.communicationIntent, "broadcast");
  noDelivery(secondSaved);
  assert.equal(store.listAgents(emptyWithContext.conversation.projectId).length, 1);
  assert.equal(f.turns.length, turnsBeforePopulated);

  await editor(desktop).fill(`#${agent.handle} Read the saved context`);
  await activate(desktop, send(desktop));
  await until(() => f.turns.length > turnsBeforePopulated, "explicit run received saved context");
  const turn = JSON.stringify(f.turns.at(-1));
  assert.match(turn, /Opening context fixture/u);
  assert.match(turn, /Populated context fixture/u);
  console.log("Passed unaddressed broadcasts in empty and populated Chats, exact lost-ack replay, reload, and later Agent context.");
} catch (error) {
  if (desktop) console.error((await desktop.locator('body').innerText()).slice(-2500));
  throw error;
} finally {
  await browser?.close();
  await f.dispose();
}
