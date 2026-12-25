import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [launcher, supervisor, variant = 'candidate', duration = '60000'] = process.argv.slice(2);
const baseline = variant === 'baseline';
assert.ok(baseline || variant === 'candidate');
const root = await mkdtemp(join(tmpdir(), 'pwc.'));
try {
  await cp(resolve(launcher), join(root, 'run.sh'));
  await cp(resolve(supervisor), join(root, 'supervisor'));
  await writeFile(join(root, 'task.mjs'), `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { mkdir, rename, writeFile } from 'node:fs/promises';
    import { dirname, join } from 'node:path';
    const { cwd, env } = process;
    const mode = cwd().split('/').at(-1);
    const profile = env.TMPDIR;
    if (dirname(profile) !== cwd()) throw new Error('Profile escaped fixture scratch.');
    await writeFile(join(profile, 'marker'), 'owned');
    if (mode === 'rename-only' || mode === 'replaced') {
      await rename(profile, profile + '-moved');
      if (mode === 'replaced') {
        await mkdir(profile);
        await writeFile(join(profile, 'replacement'), 'preserve');
      }
    } else {
      const detached = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true, stdio: 'ignore',
      });
      await once(detached, 'spawn');
      detached.unref();
      await new Promise(resolve => process.stdout.write(JSON.stringify({
        worker: process.pid, descendant: detached.pid, supervisor: process.ppid,
      }) + '\\n', resolve));
      if (mode === 'stall') {
        if (${baseline}) setTimeout(() => process.exit(124), ${Number(duration)});
        while (true) {}
      }
      if (mode === 'worker-crash') process.kill(process.pid, 'SIGKILL');
      if (mode !== 'success') setInterval(() => {}, 1000);
    }
  `);

  for (const mode of ['rename-only', 'success', 'term', 'kill', 'worker-crash', 'supervisor-lost', 'stall', 'replaced']) {
    const cwd = join(root, mode);
    await mkdir(cwd);
    const script = join(cwd, 'input.mjs');
    await writeFile(script, '');
    const child = spawn('/bin/bash', [join(root, 'run.sh'), script], {
      cwd, env: { PATH: process.env.PATH, TMPDIR: cwd }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let ids;
    let observedAlive;
    let retainedBeforeRecovery;
    let guard;
    let watchdogFired = false;
    const start = performance.now();
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (ids || !stdout.endsWith('\n')) return;
      ids = JSON.parse(stdout);
      if (mode === 'term' || mode === 'kill') child.kill(mode === 'term' ? 'SIGTERM' : 'SIGKILL');
      if (mode === 'supervisor-lost') process.kill(ids.supervisor, 'SIGKILL');
      if (mode === 'stall' && baseline) guard = setTimeout(() => {
        watchdogFired = true;
        child.kill('SIGTERM');
      }, Number(duration) + 400);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = once(child, 'close');
    const [code, exitSignal] = await once(child, 'exit');
    if (mode === 'supervisor-lost') {
      // The orphaned synthetic worker still holds the launcher pipe open.
      // Record custody before this fixture stops its own known processes.
      try {
        observedAlive = (await readFile('/proc/' + ids.worker + '/stat', 'utf8')).length > 0;
        retainedBeforeRecovery = (await readdir(cwd)).filter(file => file.startsWith('pwp.')).length;
      } finally {
        process.kill(ids.descendant, 'SIGKILL');
        process.kill(ids.worker, 'SIGKILL');
      }
    }
    await closed;
    clearTimeout(guard);
    const profiles = (await readdir(cwd)).filter(file => file.startsWith('pwp.'));
    const expected = {
      success: 0, term: baseline ? 137 : 126, kill: null,
      'worker-crash': baseline ? 137 : 126, 'supervisor-lost': baseline ? 137 : 125,
      stall: baseline ? 137 : 124, replaced: 125, 'rename-only': baseline ? 0 : 125,
    };
    assert.equal(code, expected[mode]);
    assert.equal(exitSignal, mode === 'kill' ? 'SIGKILL' : null);
    if (mode === 'rename-only') {
      assert.equal(profiles.length, 1);
      assert.match(profiles[0], /^pwp\..+-moved$/);
      assert.deepEqual((await readdir(cwd)).sort(), ['input.mjs', profiles[0]]);
      assert.deepEqual(await readdir(join(cwd, profiles[0])), ['marker']);
      assert.equal(await readFile(join(cwd, profiles[0], 'marker'), 'utf8'), 'owned');
      if (baseline) assert.equal(stderr, '');
      else assert.match(stderr, /Temporary profile custody is unresolved/);
    } else if (mode === 'replaced') {
      const replacement = profiles.find(file => !file.endsWith('-moved'));
      assert.equal(await readFile(join(cwd, replacement, 'replacement'), 'utf8'), 'preserve');
      assert.match(stderr, /could not remove its temporary directory/);
      assert.equal(profiles.length, 2);
    } else if (mode === 'supervisor-lost') {
      assert.equal(observedAlive, true);
      assert.equal(retainedBeforeRecovery, 1);
      assert.equal(profiles.length, 1);
      if (baseline) assert.doesNotMatch(stderr, /Process custody is unresolved/);
      else assert.match(stderr, /Process custody is unresolved/);
    } else {
      await assert.rejects(readFile('/proc/' + ids.worker + '/stat'), { code: 'ENOENT' });
      await assert.rejects(readFile('/proc/' + ids.descendant + '/stat'), { code: 'ENOENT' });
      assert.equal(profiles.length, 0);
      if (mode === 'stall') {
        assert.equal(watchdogFired, baseline);
        if (!baseline) assert.match(stderr, /deadline and verified process teardown/);
      }
      if (mode === 'worker-crash' && !baseline) assert.match(stderr, /137\. Process teardown was verified/);
    }
    console.log(JSON.stringify({ variant, mode, code, exitSignal, elapsedMs: Math.round(performance.now() - start),
      watchdogFired, remainingProfiles: profiles.length, observedAlive, retainedBeforeRecovery,
      ...(mode === 'rename-only' && { stderr: stderr.trim(), ownedMarkerPreserved: true }) }));
  }
} finally {
  await rm(root, { recursive: true });
}
