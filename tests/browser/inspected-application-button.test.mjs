import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromeBrowserDriverFactory, findBrowserExecutable } from '../../apps/server/dist/chrome-cdp-driver.js';
import { boundBrowserSnapshot } from '../../apps/server/dist/browser-security.js';

const executable = findBrowserExecutable();
test('a hosted text-only application button retains its inspected node and refuses ambiguity, disabledness and replacement',
  { skip: !executable, timeout: 60_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'application-button-'));
    let sends = 0;
    const accepted = Promise.withResolvers();
    const site = createServer((req, res) => {
      if (req.url === '/clicked' && req.method === 'POST') { sends++; res.end('accepted'); accepted.resolve(); return; }
      if (req.url === '/article') {
        res.setHeader('Content-Type','text/html');
        res.end('<!doctype html><title>Fixture article</title><main><section style="height:4000px"><h1>Overview</h1></section>'+
          '<h2 id="deep-heading">Exact heading</h2><p class="same">First</p><p class="same">Second</p>'+
          '<p id="hidden" hidden>Hidden text</p><div style="height:2000px"></div></main>');
        return;
      }
      const label = req.url === '/send' ? 'Send application' : 'Submit Application';
      const button = `<button ${req.url === '/disabled' ? 'disabled' : ''}>${label}</button>`;
      res.writeHead(200, { 'content-type': 'text/html' });
      if (req.url === '/scoped') {
        res.end('<!doctype html><section id="review"><button type="button" role="link">Submit Application</button></section>' +
          '<section id="other"><button type="button">Submit Application</button></section>');
        return;
      }
      res.end(`<!doctype html><form method="post" action="/clicked">${button}${req.url === '/ambiguous' ? button : ''}</form>
        <button id="replace" type="button" onclick="const b=document.querySelector('form button');b.replaceWith(b.cloneNode(true));">Replace</button>`);
    });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    let driver;
    t.after(async () => {
      try { await driver?.close(); } finally {
        await new Promise(resolve => site.close(resolve));
        await rm(directory, { force: true, recursive: true });
      }
    });
    driver = await chromeBrowserDriverFactory(directory, executable)(randomUUID(), () => {}, undefined, undefined, { hostedHeaded: false });
    const origin = `http://127.0.0.1:${site.address().port}`;
    const inspect = async path => {
      await driver.navigate(origin + path);
      return JSON.parse(await driver.inspect()).controls.filter(control => /^(Submit Application|Send application)$/.test(control.text));
    };
    await driver.navigate(origin + '/article');
    const readRegion = async selector => JSON.parse(boundBrowserSnapshot(await driver.inspect(selector), 16_000));
    const missing = await readRegion('h3');
    assert.equal(missing.requestedRegion.error, 'selector_not_found');
    assert.ok(missing.changedRegions.some(region => region.text === 'Overview'));
    assert.ok(missing.changedRegions.every(region => !region.text.includes('Exact heading')));
    const overview = await readRegion('h1');
    assert.equal(overview.requestedRegion.error, null);
    assert.equal(overview.changedRegions[0].text, 'Overview');
    for (let attempt=0; attempt<2; attempt++) {
      const heading=await readRegion('#deep-heading');
      assert.equal(heading.changedRegions[0].text,'Exact heading');
      assert.equal(heading.viewport.scrollY,0,'an offscreen selector read does not move the page');
    }
    assert.equal((await readRegion('.same')).requestedRegion.error,'selector_ambiguous');
    assert.equal((await readRegion('#hidden')).requestedRegion.error,'selector_not_visible');
    assert.equal((await readRegion('[')).requestedRegion.error, 'invalid_selector');
    await driver.navigate(origin + '/article#deep-heading');
    const anchored=await readRegion('#deep-heading');
    assert.equal(anchored.url,origin+'/article');
    assert.equal(anchored.fragmentTargetPresent, true);
    assert.equal(anchored.changedRegions[0].text, 'Exact heading');
    assert(anchored.viewport.scrollY>3000,'the actual navigation retains the anchor while URLs keep fragment redaction');
    await driver.navigate(origin + '/scoped');
    const scoped = JSON.parse(await driver.inspect('#review')).controls;
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].addressable, false, 'a match outside the requested region cannot become its target');
    assert.equal(scoped[0].selector, null);
    const [actual] = JSON.parse(await driver.inspect('#other')).controls;
    assert.match(actual.selector, /^inspected:/);
    const [submit] = await inspect('/submit');
    assert.equal(submit.addressable, true);
    assert.match(submit.selector, /^inspected:/);
    await driver.click('#replace');
    await assert.rejects(driver.click(submit.selector), { reason: 'selector_not_found' });
    assert.equal(sends, 0);
    for (const path of ['/ambiguous', '/disabled']) {
      const controls = await inspect(path);
      assert.ok(controls.length);
      assert.ok(controls.every(control => control.addressable === false && control.selector === null));
    }
    const [send] = await inspect('/send');
    assert.equal(send.addressable, true);
    await driver.click(send.selector);
    await accepted.promise;
    assert.equal(sends, 1);
    await assert.rejects(driver.click(send.selector), { reason: 'selector_not_found' });
    assert.equal(sends, 1);
  });
