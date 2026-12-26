import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../../', import.meta.url));
const { tests } = JSON.parse(readFileSync(new URL('./inventory.json', import.meta.url), 'utf8'));
const discovered = readdirSync(path.join(root, 'tests'), { recursive: true })
  .filter(file => file.endsWith('.test.mjs'))
  .map(file => 'tests/' + file.split(path.sep).join('/')).sort();
assert.deepEqual(tests.map(entry => entry.path).sort(), discovered, 'Every test file must have exactly one inventory entry');

const scaleFiles = new Set([
  'tests/branches/branch-map.test.mjs',
  'tests/branches/historical-checkpoint-rewind.test.mjs',
  'tests/files-results/portable-artifact-count.test.mjs',
  'tests/organizations/portability.test.mjs',
  'tests/organizations/portable-working-files.test.mjs',
]);
const shardCounts = { server: 12, web: 4, engines: 1, tooling: 1 };
export const plan = new Map();
for (const [lane, count] of Object.entries(shardCounts)) {
  const files = tests.filter(entry => entry.lane === lane && !scaleFiles.has(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path, 'en'));
  for (let index = 0; index < count; index++) {
    const shard = files.filter((_, position) => position % count === index);
    assert.ok(shard.length, `Empty shard: ${lane}-${index + 1}`);
    plan.set(count === 1 ? lane : `${lane}-${index + 1}`, shard);
  }
}
for (const [index, file] of [...scaleFiles].entries()) {
  const entry = tests.find(entry => entry.path === file);
  assert.ok(entry, `Unregistered scale file: ${file}`);
  plan.set(`scale-${index + 1}`, [entry]);
}
assert.deepEqual([...plan.values()].flat().map(entry => entry.path).sort(), discovered, 'Shards must cover the complete inventory without overlap');
