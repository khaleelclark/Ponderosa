import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
test('off-mode harness advertises only a verified installed browser launcher', async (t) => {
  if (process.platform !== 'linux' || process.arch !== 'x64') return;
  const { exposePackagedAgentPlaywright, packagedAgentPlaywrightAvailability } =
    await import('../../apps/server/dist/packaged-agent-playwright.js');
  const { communicationV3SessionPrompt } = await import('../../apps/server/dist/runtime-selection.js');
  const path = process.env.PATH;
  const install = '/opt/ponderosa/Ponderosa';
  const prefix = install + '/agent-playwright';
  const bin = prefix + '/bin';
  const launcher = bin + '/ponderosa-playwright';
  const runtime = prefix + '/lib/ponderosa-agent-playwright';
  const node = install + '/runtime/node';
  let writable;
  let link = '../lib/ponderosa-agent-playwright/run.sh';
  let binCount = 1;
  const regular = new Set([node, runtime + '/run.sh']);

  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(process, 'getuid', () => 1000);
  t.mock.method(fs, 'lstatSync', (file) => ({
    uid: 0,
    mode: writable === file ? 0o775 : 0o755,
    isDirectory: () => file !== launcher && !regular.has(file),
    isSymbolicLink: () => file === launcher,
    isFile: () => regular.has(file),
  }));
  t.mock.method(fs, 'readlinkSync', () => link);
  t.mock.method(fs, 'readdirSync', (file) => file === bin
    ? Array.from({ length: binCount }, (_, index) => String(index))
    : [{ name: 'run.sh', isDirectory: () => false }]);
  t.mock.method(fs, 'accessSync', () => {});
  syncBuiltinESMExports();
  const serverDist = install + '/app/server/dist';
  const ordinaryPath = '/usr/bin:/bin';

  for (const change of ['writable ancestor', 'writable task runtime', 'redirected launcher', 'multiple executables']) {
    writable = change === 'writable ancestor' ? install :
      change === 'writable task runtime' ? runtime + '/run.sh' : undefined;
    link = change === 'redirected launcher' ? '/tmp/replacement.sh' : '../lib/ponderosa-agent-playwright/run.sh';
    binCount = change === 'multiple executables' ? 2 : 1;
    process.env.PATH = ordinaryPath;
    exposePackagedAgentPlaywright(serverDist);
    assert.equal(process.env.PATH, ordinaryPath, change);
    assert.equal(packagedAgentPlaywrightAvailability(), 'unavailable', change);
    assert.match(communicationV3SessionPrompt(true).join('\n'), /installed browser launcher is unavailable/);
  }

  binCount = 1;
  exposePackagedAgentPlaywright(serverDist);
  exposePackagedAgentPlaywright(serverDist);
  assert.equal(process.env.PATH, bin + ':' + ordinaryPath);
  assert.equal(packagedAgentPlaywrightAvailability(), 'available');
  assert.match(communicationV3SessionPrompt(true).join('\n'), /use the installed ponderosa-playwright on PATH/);
  assert.doesNotMatch(communicationV3SessionPrompt(false).join('\n'), /ponderosa-playwright/);
});

test('packaged launcher requires its own Node and standalone launcher uses PATH', { skip: process.platform !== 'linux' }, (t) => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'agent-playwright-node-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = path.join(root, 'Ponderosa/agent-playwright/lib/ponderosa-agent-playwright');
  const standalone = path.join(root, 'standalone');
  const node = path.join(root, 'Ponderosa/runtime/node');
  const shim = path.join(root, 'shim/node');
  const script = path.join(root, 'task.mjs');
  for (const directory of [installed, standalone, path.dirname(node), path.dirname(shim)]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.writeFileSync(script, '');
  fs.writeFileSync(shim, '#!/bin/sh\nprintf "PATH node\\n"\n', { mode: 0o755 });
  for (const runtime of [installed, standalone]) {
    fs.copyFileSync(new URL('../../packaging/agent-playwright/run.sh', import.meta.url), path.join(runtime, 'run.sh'));
    fs.writeFileSync(path.join(runtime, 'supervisor'), '#!/bin/sh\nexec "$2"\n', { mode: 0o755 });
  }
  const launch = runtime => spawnSync('/bin/bash', [path.join(runtime, 'run.sh'), script], {
    env: { PATH: path.dirname(shim) + ':/usr/bin:/bin' }, encoding: 'utf8',
  });
  for (const unavailable of ['missing', 'non-executable']) {
    if (unavailable === 'non-executable') fs.writeFileSync(node, '', { mode: 0o644 });
    const result = launch(installed);
    assert.equal(result.status, 1, unavailable);
    assert.equal(result.stdout, '', unavailable);
    assert.match(result.stderr, /needs the installed package Node executable/, unavailable);
  }
  fs.writeFileSync(node, '#!/bin/sh\nprintf "installed node\\n"\n');
  fs.chmodSync(node, 0o755);
  const packagedResult = launch(installed);
  assert.equal(packagedResult.status, 0);
  assert.equal(packagedResult.stdout, 'installed node\n');
  const standaloneResult = launch(standalone);
  assert.equal(standaloneResult.status, 0);
  assert.equal(standaloneResult.stdout, 'PATH node\n');
});
