// Verifies the test page only. Run with the normal server workspace dependencies.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../apps/server/package.json", import.meta.url))("playwright-core");
const fixture = new URL("./fixtures/shared-mac-window.html", import.meta.url);
const browser = await chromium.launch({ executablePath: process.env.PONDEROSA_BROWSER_EXECUTABLE || "/usr/bin/google-chrome" });
try {
  const pages = await Promise.all(["A", "B", "SAFARI", "OPERATOR"].map(async id => {
    const page = await browser.newPage();
    await page.goto(new URL("?window=" + id, fixture).href);
    assert.equal(await page.title(), "Mac Desktop fixture " + id);
    return page;
  }));
  const [a, b] = pages;
  const evidence = async page => JSON.parse(await page.locator("#evidence").textContent());
  await a.getByLabel("Target text").fill("AUDIT-A-01");
  await a.getByRole("button", { name: "Record target text" }).click();
  assert.equal(await a.locator("#receipt").textContent(), "A receipt 1 · AUDIT-A-01");
  await a.getByLabel("Synthetic protected field").fill("SYNTHETIC-SECRET");
  assert.doesNotMatch(await a.locator("#evidence").textContent(), /SYNTHETIC-SECRET/);
  await a.getByRole("button", { name: "Move action after 700 ms" }).click();
  await a.getByText("Action moved", { exact: true }).waitFor();
  await a.getByRole("button", { name: "Old position · decoy click" }).click();
  await a.getByRole("button", { name: "Record action click" }).click();
  assert.deepEqual((await evidence(a)).counts, { target: 1, decoy: 1, protected: 1, commit: 1, action: 1 });
  for (const page of pages.slice(1)) {
    assert.deepEqual((await evidence(page)).counts, { target: 0, decoy: 0, protected: 0, commit: 0, action: 0 });
  }
  await b.reload();
  assert.equal((await evidence(b)).window, "B");
  console.log("Fixture verified isolated window markers, delayed action and decoy counts, receipts and protected value redaction.");
} finally {
  await browser.close();
}
