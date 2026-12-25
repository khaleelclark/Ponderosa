import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [launcher, supervisor, variant = 'candidate'] = process.argv.slice(2);
const baseline = variant === 'baseline';
assert.ok(baseline || variant === 'candidate');
const root = await mkdtemp(join(tmpdir(), 'pwc.'));
try {
  await cp(resolve(launcher), join(root, 'run.sh'));
  await cp(resolve(supervisor), join(root, 'supervisor'));
  await writeFile(join(root, 'task.mjs'), `
    import { spawn } from 'node:child_process';
    import { mkdir, rename, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const { cwd, env } = process;
    const mode = cwd().split('/').at(-1);
    const profile = env.TMPDIR;
    await writeFile(join(profile, 'marker'), 'owned');
    if (mode === 'replaced') {
      await rename(profile, profile + '-moved');
      await mkdir(profile);
      await writeFile(join(profile, 'replacement'), 'preserve');
    } else {
      const detached = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true, stdio: 'ignore',
      });
      detached.unref();
      console.log(detached.pid);
      if (mode !== 'success') setInterval(() => {}, 1000);
    }
  `);

  for (const [mode, signal, expected] of [
    ['success', undefined, 0], ['term', 'SIGTERM', 137], ['kill', 'SIGKILL', null],
    ...(!baseline ? [['replaced', undefined, 125]] : []),
  ]) {
    const cwd = join(root, mode);
    await mkdir(cwd);
    const script = join(cwd, 'input.mjs');
    await writeFile(script, '');
    const child = spawn('/bin/bash', [join(root, 'run.sh'), script], {
      cwd, env: { PATH: process.env.PATH, TMPDIR: cwd }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (signal && /^\d+\n$/.test(stdout)) child.kill(signal);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, exitSignal] = await once(child, 'close');
    assert.equal(code, expected);
    assert.equal(exitSignal, mode === 'kill' ? 'SIGKILL' : null);
    const profiles = (await readdir(cwd)).filter(file => file.startsWith('pwp.'));
    if (mode === 'replaced') {
      const replacement = profiles.find(file => !file.endsWith('-moved'));
      assert.equal(await readFile(join(cwd, replacement, 'replacement'), 'utf8'), 'preserve');
      assert.match(stderr, /could not remove its temporary directory/);
      assert.equal(profiles.length, 2);
    } else {
      assert.match(stdout, /^\d+\n$/);
      await assert.rejects(readFile('/proc/' + stdout.trim() + '/stat'), { code: 'ENOENT' });
      assert.equal(profiles.length, baseline && mode === 'kill' ? 1 : 0);
    }
    console.log(JSON.stringify({ variant, mode, code, exitSignal, remainingProfiles: profiles.length }));
  }
} finally {
  await rm(root, { recursive: true });
}
