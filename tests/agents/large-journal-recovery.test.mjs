import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRepairableJsonl } from '../../packages/agents/dist/append-jsonl.js';
import { createOperationalNotifications } from '../../apps/server/dist/operational-notifications.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ponderosa-journal-repair-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return join(dir, 'events.jsonl');
}

test('read and preserve a journal beyond the runtime string limit', t => {
  const file = fixture(t);
  const block = Buffer.alloc(1024 * 1024, 32);
  block[block.length - 1] = 10;
  const fd = openSync(file, 'wx');
  try {
    writeFileSync(fd, '{"seq":1}\n');
    const count = Math.floor(constants.MAX_STRING_LENGTH / block.length) + 1;
    for (let i = 0; i < count; i++) assert.equal(writeSync(fd, block), block.length);
    writeFileSync(fd, '{"seq":2}\n');
  } finally {
    closeSync(fd);
  }
  const size = statSync(file).size;
  assert.ok(size > constants.MAX_STRING_LENGTH);
  assert.deepEqual(readRepairableJsonl(file, 'large fixture', true), [{seq:1}, {seq:2}]);
  assert.equal(statSync(file).size, size);
});

test('split UTF-8, exact repair offsets, and interior damage', t => {
  const file = fixture(t);
  const value = 'a'.repeat(1024 * 1024 - 2) + '🧰';
  const complete = JSON.stringify(value) + '\n';
  writeFileSync(file, complete + '{"partial":');
  assert.deepEqual(readRepairableJsonl(file, 'events', true), [value]);
  assert.equal(readFileSync(file, 'utf8'), complete);
  const broken = complete + 'bad\n{"seq":3}\n';
  writeFileSync(file, broken);
  assert.throws(() => readRepairableJsonl(file, 'events', true), /corruption/);
  assert.equal(readFileSync(file, 'utf8'), broken);
});

test('missing projection defers its notices and preserves later delivery', () => {
  const notices = [], warnings = [];
  const available = new Set(['healthy']);
  const failures = ['missing','missing','healthy'].map((projectId, i) => ({
    id: String(i), projectId, agentId: 'worker', kind: 'human_message',
    communicationEventId: String(i), state: 'failed'
  }));
  const store = {
    getProject: id => available.has(id) ? {id} : undefined,
    getAgent: () => undefined,
    getCommunicationEvent(id) {
      assert.ok(available.has(id));
      return {text: 'sample'};
    }
  };
  const handler = createOperationalNotifications({
    store,
    coordinationV3: {communicationAttentionActivations: () => failures},
    workspace: {
      cursor: () => 0,
      createNotification(note) { notices.push(note.projectId);return note; },
      forEachOpenOperationalNotification() {}
    },
    publishWorkspaceSince() {},
    logError(meta) {warnings.push(meta.projectId);}
  });
  handler.reconcileCommunicationFailureNotifications();
  assert.deepEqual(warnings, ['missing']);
  assert.deepEqual(notices, ['healthy']);
  available.add('missing');
  handler.reconcileCommunicationFailureNotifications();
  assert.deepEqual(notices, ['healthy','missing','missing','healthy']);
  store.getCommunicationEvent = () => {throw new Error('unexpected failure');};
  assert.throws(() => handler.reconcileCommunicationFailureNotifications(), /unexpected failure/);
});
