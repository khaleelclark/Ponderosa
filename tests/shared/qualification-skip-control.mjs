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
} finally {
  rmSync(root, { recursive: true, force: true });
}
