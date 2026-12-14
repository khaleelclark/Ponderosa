import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { linuxComputerUseAvailable, startLinuxComputerUse } from '../../apps/server/dist/computer-use/linux-driver.js';

const run = promisify(execFile);
const skip = !linuxComputerUseAvailable();

async function appProcesses(root) {
  const { stdout } = await run('/usr/bin/ps', ['-eo', 'pid=,ppid=,args=']);
  const entries = stdout.trim().split('\n').map(line => {
    const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? [];
    return { pid: Number(pid), parent: Number(parent), command: command ?? '' };
  });
  const wrapper = entries.find(item => item.parent === process.pid &&
    item.command.startsWith('/usr/bin/bwrap ') && item.command.includes(root + '/Xauthority'));
  assert.ok(wrapper);
  const descendants = [wrapper];
  for (const { pid } of descendants) descendants.push(...entries.filter(item => item.parent === pid));
  return descendants;
}

test('isolated Editor has private mounts and X11, accepts bounded input, and cleans up', { skip, timeout: 25000 }, async t => {
  const sandboxDir = await mkdtemp(path.join(tmpdir(), 'ponderosa-namespace-test-'));
  const stateDir = path.join(sandboxDir, 'state');
  const unapproved = path.join(sandboxDir, 'unapproved.txt');
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(unapproved, 'synthetic protected file');
  let desktop;
  t.after(async () => {
    await desktop?.close();
    await rm(sandboxDir, { recursive: true, force: true });
  });
  await assert.rejects(startLinuxComputerUse({ app: 'shell', stateDir }), /Unsupported/);
  desktop = await startLinuxComputerUse({ app: 'editor', stateDir });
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
  const lock = '/tmp/.X' + display.slice(1) + '-lock';
  const serverPid = Number((await readFile(lock, 'utf8')).trim());
  const command = (await readFile('/proc/' + serverPid + '/cmdline', 'utf8')).split('\0');
  assert.ok(command.some((arg, i) => arg === '-nolisten' && command[i + 1] === 'tcp'));
  assert.ok(command.some((arg, i) => arg === '-auth' && command[i + 1] === authPath));

  const processes = await appProcesses(root);
  const editor = processes.find(item => item.command === '/usr/bin/python3 -I /run/editor.py');
  assert.ok(editor);
  const proc = '/proc/' + editor.pid;
  for (const ns of ['mnt', 'net', 'pid']) assert.notEqual(await readlink(proc + '/ns/' + ns), await readlink('/proc/self/ns/' + ns));
  assert.equal((await readFile(proc + '/net/route', 'utf8')).trim().split('\n').length, 1);
  assert.equal(existsSync(proc + '/root' + unapproved), false);
  assert.equal(existsSync(proc + '/root' + process.env.HOME), false);
  assert.equal(existsSync(proc + '/root/run/user'), false);
  assert.equal(existsSync(proc + '/root' + socket), true);
  assert.deepEqual(await readdir(proc + '/root/tmp/.X11-unix'), [path.basename(socket)]);
  const mountinfo = (await readFile(proc + '/mountinfo', 'utf8')).split('\n');
  for (const mount of ['/usr/bin', '/usr/lib', socket, '/run/computer.Xauthority']) {
    assert.ok(mountinfo.some(line => line.split(' ')[4] === mount && line.split(' ')[5].split(',').includes('ro')), mount);
  }

  const before = await desktop.frame();
  assert.equal(before.subarray(1, 4).toString(), 'PNG');
  assert.equal(before.readUInt32BE(16), desktop.width);
  assert.equal(before.readUInt32BE(20), desktop.height);
  await assert.rejects(desktop.input({ kind: 'click', x: desktop.width, y: 0 }), /outside/);
  await assert.rejects(desktop.input({ kind: 'key', key: 'ctrl+Return+Return' }), /Unsupported/);
  await assert.rejects(desktop.input({ kind: 'type', text: 'a\0b' }), /control characters/);
  await assert.rejects(desktop.input({ kind: 'key', key: 'Return' }, AbortSignal.abort()), { name: 'AbortError' });
  await desktop.input({ kind: 'move', x: 100, y: 100 });
  await Promise.all([
    desktop.input({ kind: 'click', x: 100, y: 100 }),
    desktop.input({ kind: 'type', text: 'Disposable fixture notes' }),
    desktop.input({ kind: 'key', key: 'Control+Home' }),
  ]);
  assert.notDeepEqual(await desktop.frame(), before);
  await Promise.all([desktop.close(), desktop.close()]);
  await assert.rejects(desktop.frame(), /closed/);
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(lock), false);
  for (const { pid } of processes) {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    assert.ok(!stat || stat.split(') ').at(-1).startsWith('Z '), 'live sandbox process after close');
  }
  assert.deepEqual(await readdir(stateDir), []);
});

test('Browser uses a leased profile and either starts contained or fails closed', { skip, timeout: 20000 }, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'ponderosa-computer-profile-'));
  const profileDir = path.join(stateDir, 'authorized');
  let desktop;
  t.after(async () => {
    await desktop?.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  await mkdir(profileDir, { mode: 0o700 });
  const diskLock = path.join(profileDir, 'SingletonLock');
  await symlink('fixture-is-owned-elsewhere', diskLock);
  const options = { app: 'browser', stateDir, profileDir };
  if (!['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable'].some(existsSync)) {
    await assert.rejects(startLinuxComputerUse(options), /required/);
    return;
  }
  await assert.rejects(startLinuxComputerUse(options), /already in use/);
  await rm(diskLock);
  try {
    desktop = await startLinuxComputerUse(options);
    assert.equal((await desktop.frame()).subarray(1, 4).toString(), 'PNG');
  } catch (error) {
    assert.match(error.message, /normal sandbox could not start/);
    t.diagnostic(error.message);
  } finally {
    await desktop?.close();
  }
  assert.deepEqual(await readdir(stateDir), ['authorized']);
});
