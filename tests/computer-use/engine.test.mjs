import assert from "node:assert/strict";
import test from "node:test";
import { CAPABILITY_IDS, PONDEROSA_COMPUTER_USE_TOOL } from "@ponderosa/core";
import { fixtureTestOptions, until, withFixture } from "../shared/fixture.mjs";
import { linuxComputerUseAvailable } from "../../apps/server/dist/computer-use/linux-driver.js";

test("the real host desktop is opt-in and images reach only the admitted tool route", {
  ...fixtureTestOptions,
  skip: process.env.PONDEROSA_REGRESSION_COMPUTER_USE !== "1" || !linuxComputerUseAvailable(),
}, async t => {
  await withFixture(t, async f => {
    const tool = PONDEROSA_COMPUTER_USE_TOOL.name;
    const endpoint = "/api/computer-use";
    const chat = await f.createChat("Desktop fixture");
    const blocked = await f.createIdleAgent(chat, "Tool off");
    const off = await f.hold(blocked.id);
    assert.match((await off.tool(tool, {operation:"open",app:"editor"})).text, /Unavailable Ponderosa tool/);
    assert.equal((await f.api("POST", "/api/agent-computer-use", { operation:"open", app:"editor" })).status, 401);
    off.finish();
    await f.settled(blocked.id);

    assert.equal(f.ok(await f.api("PATCH", endpoint, { enabled: true })).enabled, true);
    const subject = await f.createIdleAgent(chat, "Desktop owner");
    const guest = await f.createIdleAgent(chat, "Other run");
    const first = await f.hold(subject.id);
    const second = await f.hold(guest.id);
    assert.equal((await f.tool(first, tool, { operation:"open",app:"browser",url:"https://example.test/" })).status, 503);
    const inspected = await first.tool(tool, { operation:"open",app:"editor",observe:true });
    assert.equal(inspected.success, true, inspected.text);
    assert.match(inspected.imageUrl, /^data:image\/png;base64,iVBORw0KGgo/u);
    const lease = JSON.parse(inspected.text);
    assert.equal(lease.mode, "separate");
    assert.equal((await f.tool(second, tool, { operation:"open",app:"editor" })).status, 409);
    assert.equal((await f.tool(second, tool, { operation:"inspect" })).status, 409);
    const screenshot = await f.api("GET", endpoint + "/frame?sessionId=" + lease.id);
    const { revision } = JSON.parse(inspected.text);
    assert.equal(screenshot.headers["x-ponderosa-frame-revision"], String(revision));
    assert.equal(screenshot.headers["cache-control"], "private, no-store");

    const waiting = first.tool(tool, { operation:"wait_for_operator" });
    f.ok(await f.api("POST", endpoint + "/input", { sessionId:lease.id, input:{kind:"type",text:"Viewer typed fixture text"} }));
    assert.equal((await f.tool(first, tool, { operation:"input", revision, input:{kind:"key",key:"Enter"} })).status, 409);
    const fresh = await waiting;
    assert.equal(fresh.success, true, fresh.text);
    assert.notEqual(fresh.imageUrl, inspected.imageUrl);
    const continued = await first.tool(tool, { operation:"input", observe:true, revision:JSON.parse(fresh.text).revision, input:{kind:"type",text:" Agent continued"} });
    assert.equal(continued.success, true, continued.text);
    assert.match(continued.imageUrl, /^data:image\/png;base64,iVBORw0KGgo/u);
    assert.equal(JSON.parse(continued.text).revision, JSON.parse(fresh.text).revision + 1);

    f.ok(await f.api("POST", endpoint + "/stop", {sessionId:lease.id}));
    assert.equal((await f.tool(first, tool, { operation:"open",app:"editor" })).status, 409);
    const next = f.ok(await f.tool(second, tool, { operation:"open",app:"editor" }));
    f.ok(await f.api("PUT", `/api/agents/${guest.id}/capabilities`, {revision:0,restrictedCapabilityIds:[CAPABILITY_IDS.computerUse]}));
    await until(async () => !f.ok(await f.api("GET", endpoint)).session, "revoked desktop to close");
    assert.equal((await f.api("GET", endpoint + "/frame?sessionId=" + next.id)).status, 409);
    first.finish();
    second.finish();
    await f.reopen();
    assert.equal(f.ok(await f.api("GET", endpoint)).enabled, true);
    assert.equal(f.ok(await f.api("GET", endpoint)).session, undefined);
  });
});
