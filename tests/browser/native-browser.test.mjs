import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromeBrowserDriverFactory } from '../../apps/server/dist/chrome-cdp-driver.js';
import { until } from '../shared/fixture.mjs';

const enabled = process.env.PONDEROSA_REGRESSION_NATIVE_BROWSER === '1';
test('checks 103, 104 (4 on Linux): host Chrome acts, reads the selected upload and shuts down safely', {
  timeout: 120000,
  skip: !enabled ? 'Set PONDEROSA_REGRESSION_NATIVE_BROWSER=1 with an existing host browser' : false,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-native-browser-'));
  const marker = `upload-${randomUUID()}`, uploaded = path.join(root, 'selected.txt'), survivor = path.join(root, 'user-file.txt');
  await writeFile(uploaded, marker); await writeFile(survivor, 'Preserved user working bytes');
  let submissions = 0, driver, passed = false;
  const handles = [];
  const server = createServer((request, response) => {
    if (request.url === '/submit') { submissions++; response.end('Submission received'); return; }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Owned browser qualification</title>
      <main><label>Message <input id="message"></label><button id="apply" onclick="console.log('Owned browser fixture applied');document.getElementById('result').textContent=document.getElementById('message').value">Apply</button><output id="result"></output>
      <form action="/submit" method="post"><label>Selected File <input id="chosen" type="file" accept="text/plain"></label><label>Other file <input id="other" type="file"></label><output id="upload-result"></output><button type="submit">Submit</button></form></main>
      <script>document.getElementById('chosen').onchange=async e=>{const f=e.target.files[0];document.getElementById('upload-result').textContent=f?await f.text():''};</script>`);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    driver = await chromeBrowserDriverFactory(root)(randomUUID(), () => {}, handle => handles.push(handle), undefined,
      { owner: { version: 1, kind: 'chat', conversationId: randomUUID() }, nativeManual: process.platform === 'linux', connectOnOpen: true, initialUrl: url });
    await driver.navigate(url);
    if (process.env.PONDEROSA_BROWSER_MULTI_PAGE === '1' || process.env.NODE_ENV === 'development') {
      const original = (await driver.pages()).activePageId;
      const added = await driver.newPage();
      assert.equal(added.pages.length, 2);assert.notEqual(added.activePageId, original);
      await driver.activatePage(original);await driver.closePage(added.activePageId);
      assert.equal((await driver.pages()).activePageId, original);
      assert.equal((await driver.pages()).pages.length, 1);
    }
    const recording = await driver.recordingStart((await driver.pages()).activePageId);
    await driver.fill('#message', 'Harmless typed value'); await driver.click('#apply');
    await until(async()=> (await driver.consoleQuery({})).entries.some(e=>e.text.includes('Owned browser fixture applied')), 'real Runtime.consoleAPICalled was retained');
    const recorded = await driver.recordingStop(recording.id);
    assert.ok(recorded.frames.length > 0, 'real Page.screencastFrame did not produce recording bytes');
    assert.equal(recorded.format, 'ponderosa.browser-recording.v1');
    const firstFrame = Buffer.from(recorded.frames[0].jpeg, 'base64');
    assert.deepEqual([...firstFrame.subarray(0, 2)], [0xff, 0xd8]);
    await driver.recordingDiscard();
    assert.match(await driver.inspect('#result'), /Harmless typed value/);
    if (process.platform === 'linux') {
      const original = (await driver.pages()).activePageId;
      const multiPage = process.env.PONDEROSA_BROWSER_MULTI_PAGE === '1' || process.env.NODE_ENV === 'development';
      const alternate = new URL('/alternate', url).href;
      if (multiPage) {
        await driver.newPage();
        await driver.navigate(alternate);
        await driver.activatePage(original);
      }
      const processBefore = { ...driver.processIdentity };
      assert.ok(processBefore.pid, 'Native pause has no observed browser process identity');
      await driver.pauseAutomation(); assert.equal(driver.manualState(), 'manual');
      await assert.rejects(async () => driver.click('#apply'), 'Automation continued while manual control owned the browser');
      await driver.resumeAutomation(); assert.equal(driver.manualState(), 'automation');
      assert.deepEqual(driver.processIdentity, processBefore, 'Resume replaced the browser process');
      assert.equal((await driver.pages()).activePageId, original, 'Resume replaced the original page identity');
      assert.match(await driver.inspect('#message'), /Harmless typed value/, 'Resume lost the existing page state');
      if (multiPage) {
        const resumed = await driver.pages();
        assert.equal(resumed.pages.length, 2);
        const other = resumed.pages.find(page => page.url === alternate);
        assert.ok(other && !other.active);
        await driver.activatePage(other.pageId);
        await driver.fill('#message', 'Alternate tab state');
        await driver.pauseAutomation();
        await driver.resumeAutomation();
        const returned = await driver.pages();
        assert.equal(returned.pages.find(page => page.active)?.url, alternate);
        assert.equal(returned.activePageId, other.pageId, 'Second return lost the selected page identity');
        assert.match(await driver.inspect('#message'), /Alternate tab state/);
      }
    } else t.diagnostic(`${process.platform} uses actual isolated headless Chrome; native manual desktop control is Linux-only. Native UI/manual control remains unqualified.`);
    assert.equal(driver.isAlive(), true);
    await driver.fill('#message', 'Resumed value'); await driver.click('#apply');
    assert.match(await driver.inspect('#result'), /Resumed value/);
    const result = await driver.upload({ uploadId: randomUUID(), selector: '#chosen', stagedPath: uploaded, expectedName: 'selected.txt', expectedSize: Buffer.byteLength(marker), expectedMediaType: 'text/plain' });
    assert.equal(result.input.name, 'selected.txt'); assert.equal(result.input.count, 1); assert.equal(result.input.size, Buffer.byteLength(marker));
    await until(async () => (await driver.inspect('#upload-result')).includes(marker), 'selected file bytes reached actual browser input');
    const other = JSON.parse(await driver.inspect('#other'));
    assert.ok(!JSON.stringify(other).includes('selected.txt'), 'The unselected input received the fixture file');
    assert.equal(submissions, 0, 'Setting a file unexpectedly submitted the website form');
    const pixels = await driver.capture(); assert.deepEqual([...pixels.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    if (process.env.PONDEROSA_REGRESSION_EVIDENCE_DIR) {
      await mkdir(process.env.PONDEROSA_REGRESSION_EVIDENCE_DIR, { recursive: true });
      await writeFile(path.join(process.env.PONDEROSA_REGRESSION_EVIDENCE_DIR, `native-browser-${process.platform}.png`), pixels);
    }
    await driver.close(); assert.equal(driver.isAlive(), false); assert.ok(handles.every(handle => !handle.isAlive()), 'Owned native process authority remains alive');
    assert.equal(await readFile(survivor, 'utf8'), 'Preserved user working bytes');
    t.diagnostic(`Native ${process.platform}/${process.arch} browser: navigation, selector actions, selected upload, PNG capture and observed owned shutdown`);
    passed = true;
  } catch (error) { t.diagnostic(`Assertion before cleanup: ${error.stack ?? error}`); throw error; }
  finally {
    try {
      if (driver?.isAlive()) await driver.close();
      else if (!driver) await Promise.all(handles.map(handle => handle.close()));
    } finally {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (passed) await rm(root, { recursive: true, force: true }); else t.diagnostic(`Failed native browser fixture retained: ${root}`);
    }
  }
});

test('unattended hosted navigation waits for the destination form and fills its unique control', {
  timeout: 30_000,
  skip: !enabled && process.env.PONDEROSA_TEST_NATIVE_BROWSER_HEADLESS !== '1' ? 'Set PONDEROSA_REGRESSION_NATIVE_BROWSER=1 with an existing host browser' : false,
}, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ponderosa-hosted-form-'));
  let releaseScript;
  const scriptReady = new Promise(resolve => { releaseScript = resolve; });
  let driver, navigation;
  const site = createServer(async (request, response) => {
    if (request.url === '/start') {
      response.writeHead(302, { location: '/form' }).end();
    } else if (request.url === '/form') {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Hosted form</title><script defer src="/controls.js"></script>');
    } else if (request.url === '/controls.js') {
      await scriptReady;
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(
        'document.body.innerHTML = \'<label>Answer <input id="answer"></label><input class="ambiguous"><input class="ambiguous">\'',
      );
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => { site.once('error', reject); site.listen(0, '127.0.0.1', resolve); });
  let timer;
  try {
    driver = await chromeBrowserDriverFactory(root)(randomUUID(), () => {}, undefined, undefined, { hostedHeaded: false });
    const origin = `http://127.0.0.1:${site.address().port}`;
    timer = setTimeout(releaseScript, 1_000);
    navigation = driver.navigate(`${origin}/start`);
    assert.equal((await navigation).url, `${origin}/form`);
    assert.match(await driver.inspect(), /Answer/);
    await assert.rejects(driver.fill('.ambiguous', 'do not enter'), { reason: 'selector_ambiguous' });
    await driver.fill('#answer', 'Prepared in hosted Chrome');
    assert.match(await driver.inspect('#answer'), /Prepared in hosted Chrome/);
  } finally {
    if (timer) clearTimeout(timer);
    releaseScript();
    await navigation?.catch(() => {});
    try { await driver?.close(); }
    finally {
      site.closeAllConnections();
      await new Promise((resolve, reject) => site.close(error => error ? reject(error) : resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
});
