import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromeBrowserDriverFactory, findBrowserExecutable } from '../../apps/server/dist/chrome-cdp-driver.js';

const executable = findBrowserExecutable();
test('a hosted text-only application button retains its inspected node and refuses ambiguity, disabledness and replacement',
  { skip: !executable, timeout: 60_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'application-button-'));
    let sends = 0;
    const accepted = Promise.withResolvers();
    const site = createServer((req, res) => {
      if (req.url === '/clicked' && req.method === 'POST') { sends++; res.end('accepted'); accepted.resolve(); return; }
      const label = req.url === '/send' ? 'Send application' : 'Submit Application';
      const button = `<button ${req.url === '/disabled' ? 'disabled' : ''}>${label}</button>`;
      res.writeHead(200, { 'content-type': 'text/html' });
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
