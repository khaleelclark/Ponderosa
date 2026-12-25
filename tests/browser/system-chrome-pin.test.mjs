import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { selectBrowser, systemChrome, verifyReadOnlyView } from '../../packaging/agent-playwright/browser-selection.mjs';

const install = '/opt/disposable/Ponderosa';
const runtime = install + '/agent-playwright/lib/ponderosa-agent-playwright';
const launcher = install + '/agent-playwright/bin/ponderosa-playwright';
const browserPaths = [systemChrome.path, '/opt/google/chrome', '/opt/google', '/opt', '/'];
const readOnly = '42 1 252:0 / / ro,nosuid,nodev - ext4 disk rw';
const identity = browserPaths.map((_, index) => ['1', String(index + 1)]);

test('reads both browser selections from a real manifest file', async t => {
  const prefix = await files.mkdtemp(join(tmpdir(), 'ponderosa-chrome-manifest-'));
  t.after(() => files.rm(prefix, { force: true, recursive: true }));
  const manifest = join(prefix, 'package-manifest.json');

  // Each selection must reach its mode-specific check without launching anything.
  await files.writeFile(manifest, JSON.stringify({
    chromium: { ...systemChrome, version: '159.0.8154.58' },
  }));
  await assert.rejects(selectBrowser(prefix), /system Chrome selection does not match the approved pin/);

  const bundled = await files.readFile(new URL('../../packaging/agent-playwright/package-manifest.json', import.meta.url));
  await files.writeFile(manifest, bundled);
  await assert.rejects(selectBrowser(prefix), {
    code: 'ENOENT',
    path: join(prefix, JSON.parse(bundled).chromium.path, 'chrome-headless-shell'),
  });
});

function mockInstall(t, {
  writable, replaced, redirected, manifest = { chromium: systemChrome, systemPathIdentity: identity },
  namespace = true, mounts = readOnly, digest = systemChrome.executableSha256,
} = {}) {
  const regular = new Set([
    systemChrome.path, install + '/runtime/node', ...[
      'run.sh', 'supervisor', 'task.mjs', 'browser-selection.mjs', 'package-manifest.json',
      'node_modules/playwright-core/index.mjs',
    ].map(name => runtime + '/' + name),
  ]);
  t.mock.method(process, 'getuid', () => 1000);
  t.mock.method(files, 'lstat', async path => ({
    uid: namespace ? 65534n : 0n,
    mode: path === writable ? 0o775n : 0o755n,
    dev: 1n,
    ino: path === replaced ? 99n : BigInt(browserPaths.indexOf(path) + 1),
    isFile: () => regular.has(path),
    isDirectory: () => !regular.has(path) && path !== launcher,
    isSymbolicLink: () => path === launcher,
  }));
  t.mock.method(files, 'readlink', async () => redirected ?? '../lib/ponderosa-agent-playwright/run.sh');
  t.mock.method(files, 'readFile', async (path, encoding, ...extra) => {
    assert.equal(encoding, 'utf8');
    assert.equal(extra.length, 0);
    switch (path) {
      case '/proc/self/uid_map': return namespace ? '1000 0 1\n' : '0 0 4294967295\n';
      case '/proc/sys/kernel/overflowuid': return '65534\n';
      case '/proc/self/mountinfo': return mounts;
      default:
        assert.equal(path, runtime + '/package-manifest.json');
        return JSON.stringify(manifest);
    }
  });
  t.mock.method(files, 'access', async () => {});
  t.mock.method(childProcess, 'execFileSync', () => 'install ok installed ' + systemChrome.packageVersion);
  t.mock.method(fs, 'createReadStream', async function* () { yield Buffer.alloc(0); });
  t.mock.method(crypto, 'createHash', () => ({ update() {}, digest: () => digest }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const namespace of [true, false]) {
  test(`selects only the staged path in the ${namespace ? 'stock namespace' : 'host view'}`, async t => {
    mockInstall(t, { namespace });
    assert.deepEqual(await selectBrowser(runtime), { executablePath: systemChrome.path, channel: 'chrome' });
  });
}

for (const [label, options, error] of [
  ['executable replacement', { replaced: systemChrome.path }, /identity changed/],
  ['parent replacement', { replaced: '/opt/google' }, /identity changed/],
  ['mutable evidence', { writable: runtime + '/package-manifest.json' }, /unprotected/],
  ['mutable launcher', { writable: runtime + '/run.sh' }, /unprotected/],
  ['redirected launcher', { redirected: '/tmp/run.sh' }, /launcher link changed/],
  ['stale evidence', { manifest: { chromium: systemChrome } }, /identity changed/],
  ['mismatched manifest', { manifest: { chromium: { ...systemChrome, packageVersion: '159.0.8154.58-1' } } }, /approved pin/],
  ['digest mismatch', { digest: 'changed' }, /digest changed/],
  ['mutable namespace root', { mounts: readOnly.replace('ro,nosuid', 'rw,nosuid') }, /read-only/],
  ['shadowed executable', { mounts: readOnly + '\n43 42 0:12 / /opt/google/chrome/chrome ro - tmpfs tmpfs ro' }, /read-only/],
  ['shadowed package parent', { mounts: readOnly + '\n43 42 0:12 / /opt/disposable ro - tmpfs tmpfs ro' }, /read-only/],
]) {
  test(`refuses ${label}`, async t => {
    mockInstall(t, options);
    await assert.rejects(selectBrowser(runtime), error);
  });
}

test('retains unrelated stock workspace mounts', () => {
  verifyReadOnlyView(readOnly + '\n43 42 0:12 / /tmp/work rw - tmpfs tmpfs rw', [install, '/opt/google/chrome']);
});
