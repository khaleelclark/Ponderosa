import { accessSync, chmodSync, constants, cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));

export function stageAgentPlaywright(prefix, coreDirectory, browserCache) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Agent Playwright staging requires an x64 Linux build host.');
  }
  const core = realpathSync(coreDirectory);
  const manifest = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8'));
  const version = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8')).version;
  const shell = 'chromium_headless_shell-1243';
  if (version !== '1.63.0' || !manifest.browsers.some(entry =>
    entry.name === 'chromium-headless-shell' && entry.revision === '1243')) {
    throw new Error('Agent Playwright staging requires playwright-core 1.63.0 and its revision 1243 headless shell.');
  }
  const browser = join(browserCache, shell);
  accessSync(join(browser, 'chrome-headless-shell-linux64/chrome-headless-shell'), constants.X_OK);

  const lib = join(prefix, 'lib/ponderosa-agent-playwright');
  mkdirSync(lib, { recursive: true });
  mkdirSync(join(lib, 'node_modules'));
  mkdirSync(join(lib, 'browsers'));
  cpSync(core, join(lib, 'node_modules/playwright-core'), { recursive: true });
  cpSync(browser, join(lib, 'browsers', shell), { recursive: true });
  cpSync(join(source, 'task.mjs'), join(lib, 'task.mjs'));
  cpSync(join(source, 'run.sh'), join(lib, 'run.sh'));
  chmodSync(join(lib, 'run.sh'), 0o755);
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
    '-DPONDEROSA_QUALIFICATION_EMBEDDED', join(source, '../../tests/shared/qualification-process.c'),
    join(source, 'supervisor.c'), '-o', join(lib, 'supervisor')]);
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  symlinkSync('../lib/ponderosa-agent-playwright/run.sh', join(prefix, 'bin/ponderosa-playwright'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.length !== 5) throw new Error('Usage: node stage.mjs PREFIX PLAYWRIGHT_CORE BROWSER_CACHE');
  stageAgentPlaywright(...process.argv.slice(2));
}
