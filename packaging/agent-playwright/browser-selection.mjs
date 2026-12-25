import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const systemChrome = Object.freeze({
  source: 'system',
  platform: 'linux-x64',
  package: 'google-chrome-stable',
  packageVersion: '159.0.8154.58-1',
  version: '159.0.8154.58',
  path: '/opt/google/chrome/chrome',
  executableSha256: '092687bd554ab5982cee5f63fb2c3b447463591401fa182a7e31b4a130013c99',
});

export class BrowserSelectionError extends Error {}

export async function fileSha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifySystemChrome() {
  try {
    for (let path = systemChrome.path; ; path = dirname(path)) {
      const info = await lstat(path);
      const expectedType = path === systemChrome.path ? info.isFile() : info.isDirectory();
      if (!expectedType || info.uid !== 0 || (info.mode & 0o022) !== 0) {
        throw new BrowserSelectionError('Pinned system Chrome must be a root-owned executable on a root-owned path without group or world write access.');
      }
      if (path === '/') break;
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
  } catch (error) {
    if (error instanceof BrowserSelectionError) throw error;
    throw new BrowserSelectionError('Pinned system Chrome is missing or inaccessible. Install the approved browser package.');
  }
}

export async function selectBrowser(runtime) {
  const { chromium } = JSON.parse(await readFile(join(runtime, 'package-manifest.json'), 'utf8'));
  if (chromium?.source === 'system') {
    if (!isDeepStrictEqual(chromium, systemChrome)) {
      throw new BrowserSelectionError('Agent Playwright system Chrome selection does not match the approved pin.');
    }
    await verifySystemChrome();
    return { executablePath: systemChrome.path, channel: 'chrome' };
  }
  const bundledPath = 'browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64';
  if (chromium?.source !== undefined || chromium?.path !== bundledPath ||
      chromium.revision !== '1243' || chromium.platform !== 'linux-x64') {
    throw new BrowserSelectionError('Agent Playwright browser selection is invalid.');
  }
  const executablePath = join(runtime, bundledPath, 'chrome-headless-shell');
  await access(executablePath, constants.X_OK);
  if (await fileSha256(executablePath) !== chromium.executableSha256) {
    throw new BrowserSelectionError('Bundled Chromium digest changed. Restore the approved Agent package.');
  }
  return { executablePath };
}
