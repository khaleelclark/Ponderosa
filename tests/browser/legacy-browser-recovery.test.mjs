import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentStore } from '../../packages/agents/dist/index.js';
import { recoverFrozenLegacyBrowserCustody } from '../../apps/server/dist/browser-legacy-recovery.js';

const options = { skip: process.platform !== 'linux', timeout: 30_000 };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const oldBoot = randomUUID();
const newBoot = randomUUID();

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'pbr-legacy-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  new AgentStore(dataDir).close();
  const source = path.join(dataDir, 'retained-browser-sessions');
  const audit = path.join(dataDir, 'retained-browser-legacy-cutover');
  await mkdir(source, { mode: 0o700 });
  const receipts = [];
  for (let index = 0; index < 3; index++) {
    const id = randomUUID();
    const conversationId = randomUUID();
    const record = {
      checkpointVersion: 2, id, owner: { version: 1, kind: 'chat', conversationId }, conversationId,
      projectId: randomUUID(), agentId: `project-browser:${randomUUID()}`, runId: `browser:${randomUUID()}`,
      profileMode: 'disposable', openedAt: '2026-11-30T21:00:00.000Z', controlEpoch: index + 1,
    };
    const filename = `${id}.json`;
    const bytes = Buffer.from(JSON.stringify(record));
    await writeFile(path.join(source, filename), bytes, { mode: 0o600 });
    receipts.push({ filename, bytes, record });
  }

  const historicalMachineId = 'a'.repeat(32);
  const host = { machineId: historicalMachineId, bootId: oldBoot, volumeId: randomUUID(), previousBootId: oldBoot };
  const qualification = 'Synthetic deployment record under test.';
  const manifest = Buffer.from('Synthetic exact package manifest under test.');
  const qualificationFile = path.join(dataDir, 'qualification.txt');
  await writeFile(qualificationFile, qualification, { mode: 0o600 });
  let observations = 0;
  let interruption = -1;
  const ctx = {
    dataDir, packageManifestSha256: sha(manifest), qualificationSha256: sha(qualification), qualificationFile,
  };
  const run = phase => {
    const realRead = fs.readFileSync;
    const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file instanceof URL && file.pathname.endsWith('/build-manifest.json')) return manifest;
      if (file === '/etc/machine-id') return host.machineId;
      if (file === '/proc/sys/kernel/random/boot_id') {
        if (++observations === interruption) throw new Error('fixture writer fence became unavailable');
        return host.bootId;
      }
      return realRead(file, ...args);
    });
    const execute = t.mock.method(childProcess, 'execFileSync', (executable, args) => {
      if (executable === '/usr/bin/findmnt') {
        assert.equal(args.at(-1), dataDir);
        return `ext4 ${host.volumeId}\n`;
      }
      if (executable === '/usr/bin/journalctl') {
        if (args.includes('--user')) {
          const boot = args.find(arg => arg.startsWith('--boot=')).slice(7);
          const preboot = args.some(arg => arg.startsWith('--since=@'));
          assert.equal(boot, (preboot ? oldBoot : host.bootId).replaceAll('-', ''));
          assert.ok(args.includes('--user-unit=ponderosa-dev.service'));
          assert.ok(args.includes('--user-unit=ponderosa-browser-dev.service'));
          return host.writerLogged === (preboot ? 'before-reboot' : 'after-reboot') ? '{"MESSAGE":"writer started"}\n' : '';
        }
        return JSON.stringify([
          { index: -1, boot_id: host.previousBootId.replaceAll('-', '') },
          { index: 0, boot_id: host.bootId.replaceAll('-', '') },
        ]);
      }
      assert.equal(executable, '/usr/bin/systemctl');
      return [
        'LoadState=masked', `UnitFileState=${host.runtimeMask ? 'masked-runtime' : 'masked'}`,
        'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'NeedDaemonReload=no',
      ].join('\n');
    });
    syncBuiltinESMExports();
    try { return recoverFrozenLegacyBrowserCustody(ctx, phase); }
    finally { read.mock.restore(); execute.mock.restore(); syncBuiltinESMExports(); }
  };
  const freeze = {
    kind: 'freeze', receiptHashes: receipts.map(receipt => sha(receipt.bytes)),
    historicalMachineId, historicalBootId: oldBoot,
  };
  return { dataDir, source, audit, receipts, host, ctx, run, freeze, failFinalObservation: () => { interruption = observations + 2; } };
}

test('a new Pine boot archives exact original bytes and can replay an interrupted disposition', options, async t => {
  const f = await fixture(t);
  const frozen = f.run(f.freeze);
  assert.deepEqual(f.run(f.freeze), frozen);
  const apply = { kind: 'apply', approvedPlanSha256: frozen.planSha256, approvedPostbootId: newBoot };
  const rawPlan = await readFile(path.join(f.audit, 'plan.json'));
  assert.equal(sha(rawPlan), frozen.planSha256);
  const plan = JSON.parse(rawPlan);
  assert.equal(plan.qualificationSha256, f.ctx.qualificationSha256);
  assert.deepEqual(plan.receipts.map(item => item.ownerId).sort(), f.receipts.map(item => `chat-browser:v1:${item.record.conversationId}`).sort());
  assert.throws(() => f.run(apply), /boot transition does not match/);

  f.host.bootId = newBoot;
  f.host.previousBootId = randomUUID();
  assert.throws(() => f.run(apply), /boot transition does not match/);
  f.host.previousBootId = oldBoot;
  f.host.bootId = randomUUID();
  assert.throws(() => f.run(apply), /boot transition does not match/);
  f.host.bootId = newBoot;
  for (const phase of ['before-reboot', 'after-reboot']) {
    f.host.writerLogged = phase;
    assert.throws(() => f.run(apply), /writer journal entry/);
    assert.deepEqual(await readdir(f.audit), ['plan.json']);
  }
  delete f.host.writerLogged;
  f.failFinalObservation();
  assert.throws(() => f.run(apply), /writer fence became unavailable/);
  assert.equal((await readdir(f.source)).length, 3);
  const transitionFile = path.join(f.audit, 'transition.json');
  const transition = await readFile(transitionFile);
  assert.equal(JSON.parse(transition).newBootId, newBoot);

  f.host.bootId = randomUUID();
  assert.throws(() => f.run({ ...apply, approvedPostbootId: f.host.bootId }), /observed postboot transition changed/);
  f.host.bootId = newBoot;
  assert.equal(f.run(apply).status, 'retired');
  assert.equal(f.run(apply).status, 'already-retired');
  await assert.rejects(readdir(f.source), { code: 'ENOENT' });
  for (const receipt of f.receipts) {
    assert.deepEqual(await readFile(path.join(f.audit, 'originals', receipt.filename)), receipt.bytes);
  }
  assert.deepEqual(await readFile(transitionFile), transition);
});

test('wrong approvals, host, package, active writers and receipt drift keep all checkpoints', options, async t => {
  const f = await fixture(t);
  assert.throws(() => f.run({ ...f.freeze, historicalBootId: newBoot }), /historical Pine boot/);
  f.host.runtimeMask = true;
  assert.throws(() => f.run(f.freeze), /persistently masked and stopped/);
  f.host.runtimeMask = false;
  assert.throws(() => f.run({ ...f.freeze, receiptHashes: ['d'.repeat(64), ...f.freeze.receiptHashes.slice(1)] }), /approved checkpoint hashes differ/);
  const writer = new AgentStore(f.dataDir);
  try { assert.throws(() => f.run(f.freeze)); }
  finally { writer.close(); }

  const { planSha256 } = f.run(f.freeze);
  const apply = { kind: 'apply', approvedPlanSha256: planSha256, approvedPostbootId: newBoot };
  f.host.bootId = newBoot;
  assert.throws(() => f.run({ ...apply, approvedPlanSha256: 'd'.repeat(64) }), /lacks exact approval/);
  const originalHost = { ...f.host };
  f.host.machineId = 'd'.repeat(32);
  assert.throws(() => f.run(apply), /host, root, release, or boot/);
  Object.assign(f.host, originalHost, { volumeId: randomUUID() });
  assert.throws(() => f.run(apply), /host, root, release, or boot/);
  Object.assign(f.host, originalHost);
  const exactPackage = f.ctx.packageManifestSha256;
  f.ctx.packageManifestSha256 = 'd'.repeat(64);
  assert.throws(() => f.run(apply), /installed package manifest/);
  f.ctx.packageManifestSha256 = exactPackage;

  const [receipt] = f.receipts;
  const file = path.join(f.source, receipt.filename);
  await writeFile(file, Buffer.concat([receipt.bytes, Buffer.from('\n')]));
  assert.throws(() => f.run(apply), /bytes or owner scope changed/);
  const replacement = { ...receipt.record, checkpointVersion: 3, launchGeneration: randomUUID() };
  await writeFile(file, JSON.stringify(replacement));
  assert.throws(() => f.run(apply), /version-2 custody/);
  assert.equal((await readdir(f.source)).length, 3);
  assert.deepEqual(await readdir(f.audit), ['plan.json']);
});


test('an ext4 mapper renumber can retire the same root while a different inode remains held', options, async t => {
  const f = await fixture(t);
  f.run(f.freeze);
  f.host.bootId = newBoot;
  const planFile = path.join(f.audit, 'plan.json');
  const plan = JSON.parse(await readFile(planFile));
  const [device, inode] = plan.rootIdentity.split(':');
  const previousDevice = BigInt(device) + 1n;
  for (const frozenInode of [BigInt(inode) + 1n, inode]) {
    const rawPlan = JSON.stringify({ ...plan, rootIdentity: `${previousDevice}:${frozenInode}` });
    await writeFile(planFile, rawPlan);
    const apply = { kind: 'apply', approvedPlanSha256: sha(rawPlan), approvedPostbootId: newBoot };
    if (frozenInode === inode) assert.equal(f.run(apply).status, 'retired');
    else assert.throws(() => f.run(apply), /host, root, release, or boot/);
  }
});
