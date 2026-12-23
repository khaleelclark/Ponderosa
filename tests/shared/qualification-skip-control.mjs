import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'qualification-skip-control-'));
const shared = path.join(root, 'tests/shared');
const fixture = 'tests/control.test.mjs';
const rules = {
  [fixture]: [['reviewed', 0, 1, 'flag:PONDEROSA_TEST_SKIP_CONTROL', 'prerequisite absent'],
    ['reviewed', 0, 2, 'flag:PONDEROSA_TEST_SKIP_CONTROL', 'prerequisite absent']],
};
try {
  mkdirSync(shared, { recursive: true });
  for (const file of ['qualify-tests.mjs', 'qualification-process.c', 'qualification-reporter.mjs']) {
    cpSync(new URL(file, import.meta.url), path.join(shared, file));
  }
  writeFileSync(path.join(shared, 'qualification-required-cases.json'), '{}');
  writeFileSync(path.join(shared, 'qualification-reviewed-skips.json'), JSON.stringify(rules));
  writeFileSync(path.join(shared, 'workspace-resolution.mjs'), '');
  writeFileSync(path.join(shared, 'qualification-plan.mjs'), `
    export const root = ${JSON.stringify(root)};
    export const plan = new Map([['engines', [{ path: ${JSON.stringify(fixture)}, requirements: 'control' }]]]);
  `);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--allow-empty'], { cwd: root });

  const skip = "test('reviewed', { skip: 'prerequisite absent' }, () => {});";
  const run = "test('reviewed', () => {});";
  const unexpected = "test('unexpected', { skip: true }, () => {});";
  for (const [label, body, enabled, expected, issue] of [
    ['reviewed', skip + skip, '0', 0],
    ['applicable', run + run, '1', 0],
    ['unexpected-all-skipped', skip + skip + unexpected, '0', 1, 'Unexpected skip'],
    ['unexpected-mixed', run + run + unexpected, '1', 1, 'Unexpected skip'],
    ['changed-prerequisite', skip + skip, '1', 1, 'Applicable test skipped'],
    ['changed-reason', skip + skip.replace('prerequisite absent', 'unreviewed reason'), '0', 1, 'Changed skip reason'],
    ['missing-occurrence', skip, '0', 1, 'Missing terminal reviewed registration'],
  ]) {
    writeFileSync(path.join(root, fixture), "import test from 'node:test';\n" + body);
    const output = path.join(root, label);
    const result = spawnSync(process.execPath, [path.join(shared, 'qualify-tests.mjs'), 'engines', output],
      { env: { ...process.env, PONDEROSA_TEST_SKIP_CONTROL: enabled }, encoding: 'utf8' });
    assert.equal(result.status, expected, `${label}\n${result.stdout}\n${result.stderr}`);
    const [record] = JSON.parse(readFileSync(path.join(output, 'results.json'), 'utf8')).files;
    if (issue) assert.ok(record.skipIssues.some(message => message.includes(issue)), label);
    else assert.deepEqual(record.skipIssues, [], label);
    assert.equal(record.cleanup, 'verified');
    console.log(`${label}: exit ${result.status}, cleanup verified`);
  }

  const packageFile = 'tests/organizations/portability.test.mjs';
  const wireFile = 'tests/files-results/portable-artifact-count.test.mjs';
  const required = JSON.parse(readFileSync(new URL('./qualification-required-cases.json', import.meta.url)));
  const reviewed = JSON.parse(readFileSync(new URL('./qualification-reviewed-skips.json', import.meta.url)));
  const [packageCase] = required[packageFile];
  const [pressureCase, wireCase] = required[wireFile];
  const [[rootCase]] = reviewed[packageFile];
  for (const file of [wireFile, packageFile]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  }
  const scalePlan = [['scale-3', [{ path: wireFile, lane: 'server' }]],
    ['scale-4', [{ path: packageFile, lane: 'server' }]]];
  writeFileSync(path.join(shared, 'qualification-plan.mjs'), `
    export const root = ${JSON.stringify(root)};
    export const plan = new Map(${JSON.stringify(scalePlan)});
  `);
  writeFileSync(path.join(shared, 'qualification-required-cases.json'), JSON.stringify(required));
  writeFileSync(path.join(shared, 'qualification-reviewed-skips.json'), JSON.stringify(reviewed));
  const preload = path.join(root, 'synthetic-scale-capacity.mjs');
  // Only the inert runner parent sees these synthetic host facts.
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    process.availableMemory = process.constrainedMemory = () => 16 * 1024 ** 3;
    fs.statfsSync = () => ({ bavail: 24 * 1024 ** 2, bsize: 1024 });
    syncBuiltinESMExports();
    process.getuid = () => Number(process.env.SYNTHETIC_FIXTURE_UID);
  `);
  const testCase = (name, options = {}) =>
    `test(${JSON.stringify(name)}, ${JSON.stringify(options)}, () => {});
`;
  for (const [shard, file, name, defaultCases] of [
    ['scale-3', wireFile, wireCase, testCase(pressureCase)],
    ['scale-4', packageFile, packageCase, testCase(rootCase)],
  ]) {
    const cases = [
      ['matching', defaultCases + testCase(name), '1000', 0, 'passed'],
      ['required-skipped', defaultCases + testCase(name, { skip: true }), '1000', 1, 'skipped', 'Unexpected skip'],
      ['required-absent', defaultCases, '1000', 1, 'not_executed'],
      ['unreviewed-skip', defaultCases + testCase(name) + unexpected, '1000', 1, 'passed', 'Unexpected skip'],
    ];
    if (shard === 'scale-3') {
      cases.push(
        ['pressure-skipped', testCase(name) + testCase(pressureCase, { skip: true }), '1000', 1, 'passed', 'Unexpected skip'],
        ['pressure-absent', testCase(name), '1000', 1, 'passed'],
      );
    } else {
      const rootSkip = testCase(name) + testCase(rootCase, { skip: true });
      cases.push(
        ['root-disposition', rootSkip, '0', 0, 'passed'],
        ['applicable-owner-skip', rootSkip, '1000', 1, 'passed', 'Applicable test skipped'],
        ['reviewed-registration-absent', testCase(name), '1000', 1, 'passed', 'Missing terminal reviewed registration'],
      );
    }
    for (const [label, body, uid, expected, requiredStatus, issue] of cases) {
      writeFileSync(path.join(root, file), "import test from 'node:test';\n" + testCase('ordinary control') + body);
      const output = path.join(root, `${shard}-${label}`);
      const result = spawnSync(process.execPath, ['--import', preload, path.join(shared, 'qualify-tests.mjs'), shard, output],
        { env: { ...process.env, SYNTHETIC_FIXTURE_UID: uid, PONDEROSA_TEST_AGENT_PACKAGE_SCALE: '1' }, encoding: 'utf8' });
      assert.equal(result.status, expected, `${shard} ${label}\n${result.stdout}\n${result.stderr}`);
      const [record] = JSON.parse(readFileSync(path.join(output, 'results.json'), 'utf8')).files;
      const requiredCase = record.cases.find(test => test.name === name);
      assert.equal(requiredCase?.required, true, label);
      assert.equal(requiredCase.status, requiredStatus, label);
      if (issue) assert.ok(record.skipIssues.some(message => message.includes(issue)), label);
      else assert.deepEqual(record.skipIssues, [], label);
      if (label === 'root-disposition') {
        assert.equal(record.cases.find(test => test.name === rootCase)?.skipDisposition, 'root');
      }
      assert.equal(record.cleanup, 'verified');
      console.log(`${shard} ${label}: exit ${result.status}, required case ${requiredStatus}, cleanup verified`);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
