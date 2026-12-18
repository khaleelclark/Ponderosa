import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceAdmission, sampleLinuxResources } from '../../apps/server/dist/resource-admission.js';
import { withFixture, until } from '../shared/fixture.mjs';

const GiB = 1024 ** 3;
const budget = 2.25 * GiB;
const group = '/sys/fs/cgroup/fixture';
const sharedGroup = `/sys/fs/cgroup/user.slice/user-${process.getuid?.()}.slice/user@${process.getuid?.()}.service/ponderosa.slice/ponderosa-agent.slice/ponderosa-agent-workloads.slice`;
const psi = value => `full avg10=${value} avg60=0.00 avg300=0.00 total=0`;

function counters(cgroup = group) {
  const files = {
    '/proc/meminfo': 'MemAvailable: 26948403 kB',
    '/proc/pressure/memory': psi(0),
    '/proc/pressure/io': psi(0),
    '/proc/self/cgroup': '0::/fixture',
    [cgroup + '/memory.max']: String(24 * GiB),
    [cgroup + '/memory.high']: String(16 * GiB),
    [cgroup + '/memory.current']: String(14.25 * GiB),
    [cgroup + '/memory.pressure']: psi(0),
    [cgroup + '/io.pressure']: psi(0),
    [cgroup + '/memory.stat']: `inactive_file ${8 * GiB}\nfile_mapped ${GiB}\nfile_dirty 0\nfile_writeback 0\nshmem 0`,
    [cgroup + '/memory.events.local']: 'high 103\nmax 11\noom 2\noom_kill 1',
  };
  const read = async filename => {
    if (!(filename in files)) throw Object.assign(Error('fixture file absent'), { code: 'ENOENT' });
    return files[filename];
  };
  const last = new Map();
  return { files, read, load: () => sampleLinuxResources(budget, last, read) };
}

test('single cgroup and shared workload use cold file credit only under memory.high', async () => {
  for (const dir of [group, sharedGroup]) {
    const { files, load } = counters(dir);
    const withoutCredit = await load();
    assert.equal(withoutCredit.availableBytes, 1.75 * GiB);
    assert.equal(withoutCredit.headroom.cacheCreditBytes, 0);
    const withCredit = await load();
    assert.equal(withCredit.availableBytes, 4 * GiB);
    assert.equal(withCredit.headroom.cacheCreditBytes, budget);
    assert.equal(withCredit.headroom.cgroup, dir.slice('/sys/fs/cgroup'.length));
    files[dir + '/memory.stat'] = `inactive_file ${3 * GiB}\nfile_mapped ${GiB}\nfile_dirty ${GiB / 4}\nfile_writeback ${GiB / 4}\nshmem ${GiB / 2}`;
    assert.equal((await load()).headroom.cacheCreditBytes, GiB);
    for (const [key, value] of [['high', 104], ['max', 12], ['oom', 3], ['oom_kill', 2]]) {
      files[dir + '/memory.events.local'] = files[dir + '/memory.events.local'].replace(new RegExp(`^${key} \\d+`, 'm'), `${key} ${value}`);
      const fresh = await load();
      assert.equal(fresh.availableBytes, 1.75 * GiB);
      assert.equal(fresh.headroom.localLimitEvents, true);
      assert.equal((await load()).availableBytes, 2.75 * GiB);
    }
    files[dir + '/memory.stat'] = 'inactive_file invalid';
    assert.equal((await load()).availableBytes, 1.75 * GiB);
    files[dir + '/memory.stat'] = `inactive_file ${8 * GiB}\nfile_mapped 0\nfile_dirty 0\nfile_writeback 0\nshmem 0`;
    files[dir + '/memory.max'] = String(15 * GiB);
    assert.deepEqual((await load()).headroom, { limit: 'memory.max', cgroup: dir.slice('/sys/fs/cgroup'.length), rawBytes: 0.75 * GiB, cacheCreditBytes: 0, effectiveBytes: 0.75 * GiB });
    files[dir + '/memory.max'] = 'max';
    files['/proc/meminfo'] = 'MemAvailable: 1048576 kB';
    assert.equal((await load()).headroom.limit, 'host_available');
    files['/proc/meminfo'] = 'MemAvailable: 26948403 kB';
    delete files[dir + '/memory.events.local'];
    assert.equal((await load()).headroom.cacheCreditBytes, 0);
  }
});

test('memory pressure and strict disk pressure still hold and require two healthy samples', async () => {
  for (const strictDiskPressure of [false, true]) {
    const { files, load } = counters();
    await load();
    files[group + '/io.pressure'] = psi(10);
    let now = 0;
    const admission = new ResourceAdmission({ strictDiskPressure }, load, () => now, 'linux');
    const observe = () => { now += 2000; return admission.observe(); };
    assert.equal((await observe()).state, strictDiskPressure ? 'held' : 'ready');
    if (strictDiskPressure) assert.equal(admission.snapshot().holdSignal, 'disk_pressure');
    files[group + '/memory.pressure'] = psi(5);
    assert.equal((await observe()).holdSignal, 'memory_pressure');
    files[group + '/memory.pressure'] = files[group + '/io.pressure'] = psi(0);
    assert.equal((await observe()).holdSignal, 'recovering');
    assert.equal((await observe()).state, 'ready');
  }
});

test('the same queued delivery dispatches once after two healthy cold-cache observations', { timeout: 30_000 }, async t => {
  const { files, read, load } = counters();
  let corrected = false, healthy = 0;
  await withFixture(t, async f => {
    const chat = await f.createChat('Cold cache fixture');
    const agent = await f.createIdleAgent(chat, 'Cold cache queued worker');
    await until(async () => f.ok(await f.api('POST', '/api/engines/codex/recheck')).resourceAdmission?.state === 'held', 'raw headroom hold');
    const accepted = await f.send(agent.id, 'Acknowledge this disposable fixture.');
    assert.ok(accepted.communicationEventId);
    assert.equal(f.turns.length, 0);
    corrected = true;
    await f.settled(agent.id);
    assert.ok(healthy >= 2);
    assert.equal(f.turns.length, 1);
    assert.match(JSON.stringify(f.turns[0]), /Acknowledge this disposable fixture/);
    assert.ok(files[group + '/memory.stat'].includes(String(8 * GiB)));
  }, { resourceAdmissionObservation: { platform: 'linux', sample: async () => {
    if (!corrected) return sampleLinuxResources(0, new Map(), read);
    const sample = await load();
    if (sample.availableBytes >= budget * 1.25) healthy++;
    return sample;
  } } });
});
