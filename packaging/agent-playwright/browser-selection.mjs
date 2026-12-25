import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, readFile, readlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const systemChrome = Object.freeze({
  source: 'system',
  platform: 'linux-x64',
  package: 'google-chrome-stable',
  packageVersion: '159.0.8154.112-1',
  version: '159.0.8154.112',
  path: '/opt/google/chrome/chrome',
  archiveSha256: '41145cd1d7b45a1e6138cb5dd57af3ceadd500693c011638c9befc8be8cede84',
  executableSha256: '7df67a50442c15712d49a3d39bb9425d9c634cd1cb3f507546de3177807e85c7',
});

export class BrowserSelectionError extends Error {}

export async function fileSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function protectedPath(file, owner) {
  const identity = [];
  for (let path = file; ; path = dirname(path)) {
    const info = await lstat(path, { bigint: true });
    const expectedType = path === file ? info.isFile() : info.isDirectory();
    if (!expectedType || info.uid !== owner || (info.mode & 0o022n) !== 0n) {
      throw new BrowserSelectionError('Agent Playwright found an unprotected browser or launcher path.');
    }
    identity.push([String(info.dev), String(info.ino)]);
    if (path === '/') return identity;
  }
}

export function verifyReadOnlyView(mountInfo, protectedTrees) {
  const mounts = mountInfo.trim().split('\n').map(line => {
    const [, , , root, target, options] = line.split(' ');
    return { root, target: target?.replace(/\\([0-7]{3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8))), options };
  });
  const roots = mounts.filter(mount => mount.target === '/');
  if (mounts.some(({ target, options }) => !target?.startsWith('/') || !options) || roots.length !== 1 || roots[0].root !== '/' ||
      !roots[0].options.split(',').includes('ro') ||
      mounts.some(({ target }) => target !== '/' && protectedTrees.some(tree =>
        target === tree || target.startsWith(tree + '/') || tree.startsWith(target + '/')))) {
    throw new BrowserSelectionError('Agent Playwright requires an unshadowed read-only system and launcher view in this namespace.');
  }
}

async function launchOwner(runtime) {
  const install = resolve(runtime, '../../..');
  if (resolve(runtime) !== join(install, 'agent-playwright/lib/ponderosa-agent-playwright')) {
    throw new BrowserSelectionError('System Chrome requires the standard installed Agent Playwright layout.');
  }
  const uid = BigInt(process.getuid());
  if (uid === 0n) throw new BrowserSelectionError('System Chrome requires an unprivileged launcher.');
  const map = (await readFile('/proc/self/uid_map', 'utf8')).trim().split(/\s+/);
  const sameHostView = isDeepStrictEqual(map, ['0', '0', '4294967295']);
  let owner = 0n;
  if (!sameHostView) {
    if (!isDeepStrictEqual(map, [String(uid), '0', '1'])) {
      throw new BrowserSelectionError('Agent Playwright cannot verify ownership in this user namespace.');
    }
    const overflow = (await readFile('/proc/sys/kernel/overflowuid', 'utf8')).trim();
    if (!/^[0-9]+$/.test(overflow) || BigInt(overflow) === uid || BigInt(overflow) === 0n) {
      throw new BrowserSelectionError('Agent Playwright cannot verify namespace ownership.');
    }
    owner = BigInt(overflow);
    verifyReadOnlyView(await readFile('/proc/self/mountinfo', 'utf8'), [
      install, dirname(systemChrome.path), '/usr/bin', '/bin', '/lib', '/lib64', '/usr/lib', '/usr/lib64',
    ]);
  }
  for (const file of [
    join(install, 'runtime/node'), join(runtime, 'run.sh'), join(runtime, 'supervisor'),
    join(runtime, 'task.mjs'), join(runtime, 'browser-selection.mjs'), join(runtime, 'package-manifest.json'),
    join(runtime, 'node_modules/playwright-core/index.mjs'),
  ]) await protectedPath(file, owner);
  const launcher = join(install, 'agent-playwright/bin/ponderosa-playwright');
  const link = await lstat(launcher, { bigint: true });
  if (!link.isSymbolicLink() || link.uid !== owner ||
      await readlink(launcher) !== '../lib/ponderosa-agent-playwright/run.sh') {
    throw new BrowserSelectionError('Agent Playwright installed launcher link changed.');
  }
  const bin = await lstat(dirname(launcher), { bigint: true });
  if (!bin.isDirectory() || bin.uid !== owner || (bin.mode & 0o022n) !== 0n) {
    throw new BrowserSelectionError('Agent Playwright installed launcher directory changed.');
  }
  return owner;
}

export async function verifySystemChrome(runtime, expectedIdentity) {
  try {
    const owner = runtime ? await launchOwner(runtime) : 0n;
    const identity = await protectedPath(systemChrome.path, owner);
    if (runtime && !isDeepStrictEqual(identity, expectedIdentity)) {
      throw new BrowserSelectionError('Installed system Chrome path identity changed. Restage on the destination host.');
    }
    await access(systemChrome.path, constants.X_OK);
    const installed = execFileSync('/usr/bin/dpkg-query', ['-W', '-f=${Status} ${Version}', systemChrome.package], {
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (installed !== 'install ok installed ' + systemChrome.packageVersion) {
      throw new BrowserSelectionError('Installed system Chrome package version does not match the approved pin.');
    }
    if (await fileSha256(systemChrome.path) !== systemChrome.executableSha256) {
      throw new BrowserSelectionError('Pinned system Chrome digest changed. Install the approved browser package or rebuild and qualify the Agent package for the new browser.');
    }
    return identity;
  } catch (error) {
    if (error instanceof BrowserSelectionError) throw error;
    throw new BrowserSelectionError('Pinned system Chrome is missing or inaccessible. Install the approved browser package.');
  }
}

export async function selectBrowser(runtime) {
  const { chromium, systemPathIdentity } = JSON.parse(await readFile(join(runtime, 'package-manifest.json'),
    join(runtime, 'node_modules/playwright-core/index.mjs'), 'utf8'));
  if (chromium?.source === 'system') {
    if (!isDeepStrictEqual(chromium, systemChrome)) {
      throw new BrowserSelectionError('Agent Playwright system Chrome selection does not match the approved pin.');
    }
    await verifySystemChrome(runtime, systemPathIdentity);
    return { executablePath: systemChrome.path, channel: 'chrome' };
  }
  const bundledPath = 'browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64';
  if (chromium?.source !== undefined || chromium?.path !== bundledPath ||
      chromium.revision !== '1243' || chromium.platform !== 'linux-x64' ||
      chromium.executableSha256 !== 'ded93a9c9a53a1ae040f08124badcca95c938e9d5015ff340c3b5538c41bf39e') {
    throw new BrowserSelectionError('Agent Playwright browser selection is invalid.');
  }
  const executablePath = join(runtime, bundledPath, 'chrome-headless-shell');
  await access(executablePath, constants.X_OK);
  if (await fileSha256(executablePath) !== chromium.executableSha256) {
    throw new BrowserSelectionError('Bundled Chromium digest changed. Restore the approved Agent package.');
  }
  return { executablePath };
}
