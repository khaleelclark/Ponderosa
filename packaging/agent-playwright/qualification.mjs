import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const prefix = resolve(process.argv[2]);
const launcher = join(prefix, 'bin/ponderosa-playwright');
const runtime = join(prefix, 'lib/ponderosa-agent-playwright');
const manifest = JSON.parse(await readFile(join(runtime, 'package-manifest.json'), 'utf8'));
const workspace = await mkdtemp(join(tmpdir(), 'pwf.'));
const hits = [];
const postBodies = [];
const barrier = [];
const server = createServer(async (request, response) => {
  hits.push(request.method);
  if (request.url === '/barrier') {
    barrier.push(response);
    if (barrier.length === 2) for (const waiting of barrier) waiting.end('Both workers are active');
    return;
  }
  if (request.method === 'POST') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    postBodies.push(Buffer.concat(chunks).toString());
  }
  response.setHeader('Content-Type', 'text/html');
  response.end(request.url === '/second' ? 'Fictional second page'
    : '<form method="post" enctype="multipart/form-data"><label>Marker<input name="marker"></label><label>Dummy document<input name="document" type="file"></label><button>Send fixture</button></form>');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const active = new Set();

async function run(marker, mode, { limit = false, command = launcher } = {}) {
  const cwd = join(workspace, marker);
  await mkdir(cwd);
  await writeFile(join(cwd, 'dummy.txt'), 'dummy document ' + marker);
  await writeFile(join(cwd, 'task.mjs'), `
    import assert from 'node:assert/strict';
    export default async context => {
      const marker = ${JSON.stringify(marker)};
      const origin = ${JSON.stringify(origin)};
      assert.deepEqual(await context.cookies(), []);
      const page = await context.newPage();
      await page.goto(origin);
      await context.addCookies([{ name: 'marker', value: marker, url: origin }]);
      await page.getByLabel('Marker').fill(marker);
      await page.getByLabel('Dummy document').setInputFiles('dummy.txt');
      await page.getByRole('button', { name: 'Send fixture' }).click();
      await page.goto(origin + '/second');
      assert.equal(await page.locator('body').innerText(), 'Fictional second page');
      assert.deepEqual((await context.cookies()).map(cookie => cookie.value), [marker]);
      await page.screenshot({ path: 'fixture.png' });
      if (${manifest.chromium.source === 'system'} && ${JSON.stringify(mode)} === 'success') {
        await page.goto('chrome://sandbox/');
        const status = await page.locator('body').innerText();
        assert.match(status, /Layer 1 Sandbox\\s+Namespace/);
        assert.match(status, /Seccomp-BPF sandbox\\s+Yes/);
        console.log('Verified namespace and Seccomp-BPF sandbox');
      }
      if (${JSON.stringify(mode)} !== 'success') await fetch(origin + '/barrier');
      console.log('ready');
      if (${JSON.stringify(mode)} === 'crash') process.kill(process.pid, 'SIGKILL');
      if (${JSON.stringify(mode)} === 'hold') await new Promise(() => {});
    };
  `);
  const child = spawn(limit ? '/usr/bin/prlimit' : command,
    limit ? ['--nproc=1', '--', command, 'task.mjs'] : ['task.mjs'],
    { cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  active.add(child);
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk;
    if (stdout.includes('ready') && mode === 'hold') child.kill('SIGTERM');
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'close');
  active.delete(child);
  assert.equal(signal, null);
  assert.equal((await readdir(cwd)).filter(file => file.startsWith('pwp.')).length, 0);
  const screenshot = (await readdir(cwd)).includes('fixture.png');
  if (screenshot) assert.equal((await readFile(join(cwd, 'fixture.png'))).subarray(1, 4).toString(), 'PNG');
  return { marker, code, ready: stdout.includes('ready'), screenshot, stderr: stderr.trim(),
    sandboxVerified: stdout.includes('Verified namespace and Seccomp-BPF sandbox') };
}

try {
  const results = await Promise.all([run('crash-worker', 'crash'), run('cancel-worker', 'hold')]);
  console.log(JSON.stringify({ parallel: results, posts: postBodies.length }));
  for (const item of results) {
    assert.equal(item.code, 126);
    assert.ok(item.ready && item.screenshot);
  }
  assert.equal(postBodies.length, 2);
  for (const item of results) {
    assert.equal(postBodies.filter(body => body.includes('dummy document ' + item.marker)).length, 1);
  }
  const missingRuntime = join(workspace, 'missing-runtime');
  await mkdir(missingRuntime);
  for (const file of ['run.sh', 'task.mjs', 'browser-selection.mjs', 'supervisor']) {
    await cp(join(runtime, file), join(missingRuntime, file));
  }
  await symlink(join(runtime, 'node_modules'), join(missingRuntime, 'node_modules'));
  await cp(new URL('./package-manifest.json', import.meta.url), join(missingRuntime, 'package-manifest.json'));
  const missing = await run('missing', 'success', { command: join(missingRuntime, 'run.sh') });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^Agent Playwright or its pinned headless Chromium is unavailable in this harness\.$/);
  assert.ok(!missing.ready && !missing.screenshot);
  let drift;
  if (manifest.chromium.source === 'system') {
    await writeFile(join(missingRuntime, 'package-manifest.json'),
      JSON.stringify({ ...manifest, chromium: { ...manifest.chromium, version: '0.0.0.0' } }));
    drift = await run('wrong-system-pin', 'success', { command: join(missingRuntime, 'run.sh') });
    assert.equal(drift.code, 1);
    assert.match(drift.stderr, /^Agent Playwright system Chrome selection does not match the approved pin\.$/);
    assert.ok(!drift.ready && !drift.screenshot);
  }
  // The kernel limit applies to this command and its descendants only.
  const [capacity, unrelated] = await Promise.all([
    run('capacity', 'success', { limit: true }),
    readFile(join(workspace, 'crash-worker', 'dummy.txt'), 'utf8'),
  ]);
  assert.equal(unrelated, 'dummy document crash-worker');
  assert.ok(capacity.code !== 0 && !capacity.ready && !capacity.screenshot);
  assert.equal(postBodies.length, 2);
  const restarted = await run('fresh-runtime', 'success');
  assert.equal(restarted.code, 0);
  assert.ok(restarted.ready && restarted.screenshot);
  if (manifest.chromium.source === 'system') assert.equal(restarted.sandboxVerified, true);
  assert.equal(postBodies.length, 3);
  console.log(JSON.stringify({ missing, drift, capacity: { code: capacity.code }, restarted, posts: postBodies.length, requests: hits.length }));
} finally {
  for (const child of active) {
    const done = once(child, 'close');
    child.kill('SIGTERM');
    await done;
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(workspace, { recursive: true });
}
