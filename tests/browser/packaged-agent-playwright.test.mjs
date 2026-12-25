import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  exposePackagedAgentPlaywright, packagedAgentPlaywrightAvailability,
} from '../../apps/server/dist/packaged-agent-playwright.js';
import { communicationV3SessionPrompt } from '../../apps/server/dist/runtime-selection.js';

test('off-mode harness advertises only a verified installed browser launcher', (t) => {
  if (process.platform !== 'linux' || process.arch !== 'x64') return;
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
