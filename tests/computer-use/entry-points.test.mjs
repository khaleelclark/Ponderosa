import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { CAPABILITY_IDS, PONDEROSA_COMPUTER_USE_TOOL, chatBrowserOwnerId } from "@ponderosa/core";
import { BrowserProfileAuthority } from "../../apps/server/dist/browser-profile-authority.js";
import { launches, windows } from "./fixtures/inert-desktop.mjs";

// Replace only the two platform driver imports. The Engine scheduler, policy,
// provider dispatch, Fastify handlers, profile leases and seat are production code.
const drivers = new Set(["mac-desktop-driver.js", "linux-browser-client.js"].map(file =>
  new URL("../../apps/server/dist/computer-use/" + file, import.meta.url).href));
const inertDriver = new URL("./fixtures/inert-desktop.mjs", import.meta.url).href;
const hook = registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  return drivers.has(resolved.url) ? { url: inertDriver, shortCircuit: true } : resolved;
} });
const { fixtureTestOptions, until, withFixture } = await import("../shared/fixture.mjs");
hook.deregister();

const tool = PONDEROSA_COMPUTER_USE_TOOL.name;
const endpoint = "/api/computer-use";
const desktop = { operation: "open", app: "desktop", bundleId: "com.google.Chrome",
  url: "https://fixture.invalid/", foreground: true, observe: true };
const browser = { operation: "open", app: "browser", url: "https://fixture.invalid/", observe: true };
const unavailable = /Unavailable Ponderosa tool for this Run/;

test("Josh, regular, managed and Branch Runs share the exact authorized Computer Use tool", {
  ...fixtureTestOptions,
  skip: process.platform !== "linux" && process.platform !== "darwin",
}, async t => {
  const providerOptions = new Map();
  await withFixture(t, async f => {
    const chat = await f.createChat("Regular Chat fixture");
    const agent = await f.createIdleAgent(chat, "Regular Agent");
    const disabled = await f.hold(agent.id);
    assert.match((await disabled.tool(tool, desktop)).text, unavailable);
    disabled.finish();
    const firstRun = (await f.settled(agent.id)).runs[0].id;
    assert.equal(launches.length, 0);

    f.ok(await f.api("PATCH", endpoint, { enabled: true, allowMacDesktop: false }));
    const regular = await f.hold(agent.id);
    assert.equal((await f.tool(regular, tool, desktop)).body.code, "mac_desktop_consent_required");
    f.ok(await f.api("PATCH", endpoint, { enabled: true, allowMacDesktop: true }));
    const auth = providerOptions.get(agent.id).environment.PONDEROSA_AGENT_MESSAGE_TOKEN;
    const direct = await f.api("POST", "/api/agent-computer-use", desktop, {
      authorization: "Bearer " + auth,
      "x-ponderosa-computer-use-dispatch": randomUUID(),
    });
    assert.equal(direct.status, 401, "a raw provider bearer and a supplied ticket cannot bypass the tool");
    const missingMode = await f.tool(regular, tool, { operation: "open", bundleId: desktop.bundleId });
    assert.equal(missingMode.status, 400, JSON.stringify(missingMode.body));
    assert.equal(launches.length, 0, "missing mode cannot launch a desktop");

    const exercise = async session => {
      const listed = f.ok(await f.tool(session, tool, { operation: "list_windows", app: "desktop", bundleId: desktop.bundleId }));
      assert.deepEqual(listed.windows, windows);
      const { url, ...select } = desktop;
      const observed = await session.tool(tool, { ...select, windowId: listed.windows[0].id });
      assert.equal(observed.success, true, observed.text);
      const view = JSON.parse(observed.text);
      assert.equal(view.app, "desktop");
      assert.equal(view.mode, "foreground");
      assert.match(observed.imageUrl, /^data:image\/png;base64,iVBORw0KGgo/u);
      const launched = launches.at(-1);
      assert.deepEqual(
        [launched.options.bundleId, launched.options.foreground, launched.options.initialUrl, launched.options.waitForWindow, view.windowId],
        [desktop.bundleId, true, undefined, false, windows[0].id],
      );
      const updated = f.ok(await f.tool(session, tool, { operation: "input", revision: view.revision,
        input: { kind: "menu", path: ["File", "New"] } }));
      assert.equal(updated.revision, view.revision + 1);
      assert.deepEqual(launched.actions, [{ kind: "menu", path: ["File", "New"] }]);
      f.ok(await f.tool(session, tool, { operation: "close" }));
      assert.equal(launched.closed, true);
    };

    await exercise(regular);

    const speaker = f.ok(await f.api("POST", "/api/branches/assistant", { initialize: true })).app;
    const branchRoot = "/api/branches/engine";
    const waitForTurn = id => until(() => f.turns.some(turn => turn.agentId === id) && f.sessions.get(id), "controlled Run entry");
    f.plans.set(speaker.agentId, [{ hold: true }]);
    f.ok(await f.api("POST", `${branchRoot}/agents/${speaker.agentId}/messages`,
      { text: "@Computer Open the fixture in Desktop", idempotencyKey: randomUUID() }));
    const josh = await waitForTurn(speaker.agentId);
    assert.match(JSON.stringify(f.turns.find(turn => turn.agentId === speaker.agentId).input), /@Computer/u);
    await exercise(josh);
    josh.finish();
    await f.settled(speaker.agentId, [], branchRoot);

    const spawn = (parent, title) => f.tool(parent, "ponderosa_create_managed_agent", {
      title, engine: "codex", text: "Open the fixture in Desktop", idempotencyKey: randomUUID(),
      lifetime: { kind: "indefinite" }, awaitResult: false,
    }).then(f.ok);

    let savedGrant;
    if (process.platform === "linux") {
      const authority = new BrowserProfileAuthority(f.dataDir);
      try {
        const owner = chatBrowserOwnerId(chat.id);
        const profile = authority.createProfile(owner, "Synthetic saved profile", chat.projectId);
        authority.promoteSavedBrowser(owner, profile.id);
      } finally { authority.close(); }
      savedGrant = `/api/projects/${chat.projectId}/saved-browser-access`;
      f.ok(await f.api("PUT", `${savedGrant}/${agent.id}`, { allowed: true }));
    }
    const managed = (await spawn(regular, "Managed Desktop fixture")).agent;
    assert.equal(managed.managerAgentId, agent.id);
    const worker = await waitForTurn(managed.id);
    assert.ok(providerOptions.get(managed.id).dynamicTools.some(spec => spec.name === tool));
    if (savedGrant) {
      assert.deepEqual(f.ok(await f.api("GET", savedGrant)).agentIds, [agent.id]);
      const denied = await f.tool(worker, tool, browser);
      assert.equal(denied.body.code, "saved_browser_access_required", JSON.stringify(denied.body));
      const opened = await regular.tool(tool, browser);
      assert.equal(opened.success, true, opened.text);
      assert.equal(JSON.parse(opened.text).app, "browser");
      const browserLaunch = launches.at(-1);
      assert.equal(browserLaunch.options.initialUrl, browser.url);
      f.ok(await f.api("PUT", `${savedGrant}/${agent.id}`, { allowed: false }));
      await until(() => browserLaunch.closed, "revoked saved profile closes its desktop");
      assert.equal((await f.tool(regular, tool, browser)).body.code, "saved_browser_access_required");
    }
    await exercise(worker);

    const branch = f.ok(await f.api("POST", "/api/branches", { name: "Computer Use Branch", idempotencyKey: randomUUID() }));
    const ownedChat = f.ok(await f.api("POST", `/api/branches/${branch.id}/chats`,
      { label: "Branch Chat fixture", defaultEngine: "codex" }, { "idempotency-key": randomUUID() }));
    const branchAgent = f.ok(await f.api("POST", `${branchRoot}/projects/${ownedChat.projectId}/agents`, {
      title: "Branch Agent fixture", engine: "codex", conversationId: ownedChat.id, idempotencyKey: randomUUID(),
    }));
    const deployed = f.ok(await f.api("POST", "/api/branches/deploy", {
      branchId: branch.id, expectedVersionId: "", chatId: "", idempotencyKey: randomUUID(),
      definition: { schema: "ponderosa.branch.v1", name: branch.name, trigger: { kind: "manual" }, entry: "work",
        steps: [{ id: "work", kind: "agent", target: { kind: "persistent_agent", ref: "operator" },
          instructions: "Open the fixture in Desktop" }], edges: [], controls: [],
        policy: { maxConcurrentExecutions: 1, failure: { action: "stop" } } },
      bindings: { agents: { operator: branchAgent.id }, directories: {} },
    }));
    const execution = f.ok(await f.api("POST", `/api/branches/${deployed.id}/executions`,
      { occurrenceKey: randomUUID(), input: "Controlled Desktop workflow input" }));
    const workflow = await waitForTurn(branchAgent.id);
    await exercise(workflow);
    f.ok(await f.tool(workflow, "ponderosa_update_request", { text: "Completed the controlled Desktop step" }));
    workflow.finish();
    await until(async () => f.ok(await f.api("GET", `/api/branch-executions/${execution.id}`)).execution.state === "completed",
      "Branch recorded its exact step result");

    const active = await worker.tool(tool, desktop);
    assert.equal(active.success, true, active.text);
    const view = JSON.parse(active.text);
    const launched = launches.at(-1);
    const inUse = await f.tool(regular, tool, { operation: "inspect" });
    assert.equal(inUse.status, 409);
    launched.options.onOperatorInput();
    const stale = await f.tool(worker, tool, {
      operation: "input", revision: view.revision, input: { kind: "type", text: "stale input" },
    });
    assert.equal(stale.body.code, "fresh_screen_required");
    assert.deepEqual(launched.actions, []);
    f.ok(await f.api("PUT", `/api/agents/${agent.id}/capabilities`,
      { revision: 0, restrictedCapabilityIds: [CAPABILITY_IDS.filesystemWrite] }));
    await until(() => launched.closed, "inherited write restriction closes the managed seat");
    await f.settled(agent.id, [firstRun]);
    await f.settled(managed.id);
    const afterRevoke = await f.tool(worker, tool, desktop);
    assert.equal(afterRevoke.status, 401);
    assert.equal((await f.tool(regular, tool, desktop)).status, 401);

    const newParent = await f.createIdleAgent(chat, "Write-restricted manager");
    f.ok(await f.api("PUT", `/api/agents/${newParent.id}/capabilities`,
      { revision: 0, restrictedCapabilityIds: [CAPABILITY_IDS.filesystemWrite] }));
    const restrictedParent = await f.hold(newParent.id);
    assert.match((await restrictedParent.tool(tool, desktop)).text, unavailable);
    const restricted = (await spawn(restrictedParent, "Restricted managed fixture")).agent;
    const restrictedWorker = await waitForTurn(restricted.id);
    assert.equal(providerOptions.get(restricted.id).dynamicTools.some(spec => spec.name === tool), false);
    assert.match((await restrictedWorker.tool(tool, desktop)).text, unavailable);
    f.ok(await f.tool(restrictedWorker, "ponderosa_update_request", { text: "Desktop unavailable under inherited policy" }));
    restrictedWorker.finish();
    restrictedParent.finish();
    await f.settled(newParent.id);
    await f.settled(restricted.id);
    assert.equal(launches.every(launch => launch.closed), true);
  }, {
    onProviderOpen: options => providerOptions.set(options.agentId, options),
    providerRunPlan: () => ({ hold: true }),
  });
});
