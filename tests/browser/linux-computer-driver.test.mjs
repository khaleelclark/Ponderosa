import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createLinuxComputerDriver } from '../../apps/server/dist/computer-use/linux-driver.js';

const run = promisify(execFile);
const skip = process.platform !== 'linux' || process.getuid?.() === 0 ||
  ['/usr/bin/Xvfb', '/usr/bin/xset', '/usr/bin/xdotool', '/usr/bin/google-chrome'].some(file => !existsSync(file));

test('private Linux desktop authenticates X11, renders and accepts bounded input, and cleans up', { skip, timeout: 25000 }, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'ponderosa-computer-test-'));
  const driver = await createLinuxComputerDriver({ stateDir });
  t.after(async () => {
    await driver.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  assert.equal(driver.isAlive(), true);
  const [name] = await readdir(stateDir);
  const root = path.join(stateDir, name), authPath = path.join(root, 'Xauthority');
  const auth = await readFile(authPath);
  const displayOffset = 4 + auth.readUInt16BE(2);
  const display = ':' + auth.toString('ascii', displayOffset + 2, displayOffset + 2 + auth.readUInt16BE(displayOffset));
  assert.match(display, /^:\d+$/);
  assert.equal((await lstat(root)).mode & 0o777, 0o700);
  assert.equal((await lstat(authPath)).mode & 0o777, 0o600);
  await assert.rejects(run('/usr/bin/xset', ['q'], { env: { DISPLAY: display, XAUTHORITY: '/dev/null' }, timeout: 2000 }));
  const socket = '/tmp/.X11-unix/X' + display.slice(1);
  assert.equal(existsSync(socket), true);
  const lock = '/tmp/.X' + display.slice(1) + '-lock';
  const serverPid = Number((await readFile(lock, 'utf8')).trim());
  const command = (await readFile('/proc/' + serverPid + '/cmdline', 'utf8')).split('\0');
  assert.ok(command.some((arg, i) => arg === '-nolisten' && command[i + 1] === 'tcp'));
  assert.ok(command.some((arg, i) => arg === '-auth' && command[i + 1] === authPath));

  const blank = await driver.screenshot();
  assert.equal(blank.subarray(1, 4).toString(), 'PNG');
  assert.equal(blank.readUInt32BE(16), driver.width);
  assert.equal(blank.readUInt32BE(20), driver.height);
  await assert.rejects(driver.openApp('shell'), /Unsupported/);
  await assert.rejects(driver.click(driver.width, 0), /outside/);
  await assert.rejects(driver.click(0, 0, 'invalid'), /Unsupported/);
  await assert.rejects(driver.key('ctrl+Return+Return'), /Unsupported/);
  await assert.rejects(driver.type('a\nb'), /one line/);
  await driver.openApp('notes');
  const fresh = await driver.screenshot();
  assert.notDeepEqual(fresh, blank);
  await driver.pointer(100, 100);
  await Promise.all([driver.click(100, 100), driver.type('Disposable fixture notes'), driver.key('Home')]);
  const filled = await driver.screenshot();
  assert.notDeepEqual(filled, fresh);
  await Promise.all([driver.close(), driver.close()]);
  assert.equal(driver.isAlive(), false);
  await assert.rejects(driver.key('Return'), /closed/);
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(await readdir(stateDir), []);
});

test('private desktop opens an authorized browser profile and retains it across display teardown', { skip, timeout: 35000 }, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'ponderosa-computer-profile-'));
  const profile = path.join(stateDir, 'authorized');
  let driver;
  let sawPersistentCookie = false;
  const fixture = createServer((request, response) => {
    if (request.url === '/seed') {
      response.setHeader('Set-Cookie', 'owned=synthetic; Max-Age=3600; Path=/');
      fixture.emit('seeded');
    } else if (request.url === '/verify') {
      sawPersistentCookie = request.headers.cookie === 'owned=synthetic';
      fixture.emit('verified');
    }
    response.end('Disposable browser profile fixture');
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    await driver?.close();
    await new Promise(resolve => fixture.close(resolve));
    await rm(stateDir, { recursive: true, force: true });
  });
  await once(fixture, 'listening');
  async function visit(page, expectedEvent) {
    const seen = once(fixture, expectedEvent, { signal: AbortSignal.timeout(5000) });
    await driver.key('ctrl+l');
    await driver.type(`http://127.0.0.1:${fixture.address().port}/${page}`);
    await driver.key('Return');
    await seen;
  }

  await mkdir(profile, { mode: 0o700 });
  const diskLock = path.join(profile, 'SingletonLock');
  await symlink('fixture-is-owned-elsewhere', diskLock);
  driver = await createLinuxComputerDriver({ stateDir, browserProfileDir: profile });
  await assert.rejects(driver.openApp('browser'), /already in use/);
  await rm(diskLock);
  await driver.openApp('browser');
  await visit('seed', 'seeded');
  await driver.close();
  const preferences = await readFile(path.join(profile, 'Default', 'Preferences'), 'utf8');
  assert.ok(JSON.parse(preferences).profile);
  driver = await createLinuxComputerDriver({ stateDir, browserProfileDir: profile });
  await driver.openApp('browser');
  await visit('verify', 'verified');
  assert.equal(sawPersistentCookie, true);
  await driver.close();
  assert.deepEqual(await readdir(stateDir), ['authorized']);
});
