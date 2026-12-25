import { createHash } from 'node:crypto';
import {
  accessSync, chmodSync, constants, cpSync, createReadStream, lstatSync, mkdirSync, readFileSync,
  readdirSync, realpathSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));

const manifestBytes = readFileSync(join(source, 'package-manifest.json'));
const approved = JSON.parse(manifestBytes);

async function fileSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function treeSha256(root) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const directory = join(root, relative);
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        hash.update(JSON.stringify([path, 'directory']) + '\n');
        await visit(path);
      } else if (entry.isFile()) {
        hash.update(JSON.stringify([path, await fileSha256(join(root, path))]) + '\n');
      } else {
        throw new Error('Agent Playwright payload may only contain regular files and directories.');
      }
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error('Agent Playwright payload root must be a directory.');
  await visit('');
  return hash.digest('hex');
}

async function verifyPayload(core, browser) {
  const shell = join(browser, 'chrome-headless-shell');
  accessSync(shell, constants.X_OK);
  if (await treeSha256(core) !== approved.core.treeSha256) {
    throw new Error('Agent Playwright Core payload does not match the approved package manifest.');
  }
  if (await treeSha256(browser) !== approved.chromium.treeSha256 ||
      await fileSha256(shell) !== approved.chromium.executableSha256) {
    throw new Error('Agent Playwright Chromium payload does not match the approved package manifest.');
  }
}

async function verifyInstallation(prefix) {
  const lib = join(prefix, 'lib/ponderosa-agent-playwright');
  if (!readFileSync(join(lib, 'package-manifest.json')).equals(manifestBytes)) {
    throw new Error('Agent Playwright installed manifest does not match the approved package manifest.');
  }
  await verifyPayload(join(lib, approved.core.path), join(lib, approved.chromium.path));
}

export async function stageAgentPlaywright(prefix, coreDirectory, browserCache) {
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
  const browser = join(browserCache, shell, 'chrome-headless-shell-linux64');
  await verifyPayload(core, browser);

  const lib = join(prefix, 'lib/ponderosa-agent-playwright');
  mkdirSync(lib, { recursive: true });
  mkdirSync(join(lib, 'node_modules'));
  mkdirSync(join(lib, 'browsers', shell), { recursive: true });
  cpSync(core, join(lib, approved.core.path), { recursive: true });
  cpSync(browser, join(lib, approved.chromium.path), { recursive: true });
  await verifyPayload(join(lib, approved.core.path), join(lib, approved.chromium.path));
  writeFileSync(join(lib, 'package-manifest.json'), manifestBytes, { flag: 'wx' });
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
  if (process.argv.length === 4 && process.argv[2] === '--verify') {
    await verifyInstallation(process.argv[3]);
  } else {
    if (process.argv.length !== 5) throw new Error('Usage: node stage.mjs PREFIX PLAYWRIGHT_CORE BROWSER_CACHE');
    await stageAgentPlaywright(...process.argv.slice(2));
  }
}
