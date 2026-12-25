import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { tmpdir } from 'node:os';
import { chromeBrowserDriverFactory, findBrowserExecutable } from '../../apps/server/dist/chrome-cdp-driver.js';
import { startLinuxComputerUse } from '../../apps/server/dist/computer-use/linux-driver.js';

const shard = process.argv[2];
if (process.platform !== 'linux' || process.getuid() === 0 || !['server-2', 'server-7'].includes(shard)) {
  throw new Error('Desktop qualification requires the selected Linux shard and an unprivileged account.');
}

const start = performance.now();
const report = (stage, result, details = {}) => console.log(JSON.stringify({
  shard, stage, result, elapsedMs: Math.round(performance.now() - start), ...details,
}));

const signal = AbortSignal.timeout(25_000);
let stage = 'prerequisites';
let desktop;
try {
  if (shard === 'server-2') {
    const executable = findBrowserExecutable();
    if (!executable) throw new Error('Browser unavailable');
    const version = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 3000 });
    const label = /^(?:Google Chrome|Chromium) [\d.]+/.exec(version.stdout ?? '')?.[0];
    report(stage, label ? 'identified' : 'version-unavailable', { executable: basename(executable), version: label });
    if (version.status !== 0 || !label) throw new Error('Browser version unavailable');

    stage = 'native-browser-startup';
    desktop = await chromeBrowserDriverFactory(tmpdir(), executable)('preflight', undefined, undefined, undefined, {
      nativeManual: true, initialUrl: 'about:blank', connectOnOpen: true, signal,
    });
    if (!desktop.isAlive()) throw new Error('Browser exited during startup');
  } else {
    stage = 'private-editor-startup';
    desktop = await startLinuxComputerUse({ app: 'editor', stateDir: tmpdir(), signal });
    if (desktop.lost.aborted) throw new Error('Editor exited during startup');
  }
  report(stage, 'ready');
} catch {
  // The runtime's startup diagnostics report categorized child failures without raw stderr.
  report(stage, 'failed');
  process.exitCode = 1;
} finally {
  if (desktop) {
    try {
      await desktop.close();
      report('driver-cleanup', 'confirmed');
    } catch {
      report('driver-cleanup', 'unconfirmed');
      process.exitCode = 1;
    }
  }
}
