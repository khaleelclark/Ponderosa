import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, writeFileSync, renameSync, rmSync, statfsSync } from 'node:fs';
import { availableParallelism, freemem, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { plan, root } from './qualification-plan.mjs';

const { values, positionals } = parseArgs({
  options: { matrix: { type: 'boolean' }, scale: { type: 'boolean' }, file: { type: 'string' }, timeout: { type: 'string' } },
  allowPositionals: true,
});
if (values.matrix) {
  console.log(JSON.stringify([...plan.keys()].filter(name => name.startsWith('scale-') === Boolean(values.scale))));
  process.exit(0);
}
// These previously registered tests lacked terminal outcomes in the audited run.
const requiredCases = JSON.parse(readFileSync(new URL('./qualification-required-cases.json', import.meta.url), 'utf8'));
if (platform() !== 'linux') throw new Error('Qualification requires the Linux owned-process supervisor; use the native platform checks on other hosts');
const [shard, output] = positionals;
if (positionals.length !== 2 || !plan.has(shard)) throw new Error('Usage: qualify-tests.mjs <shard> <new receipt directory>');
const evidence = path.resolve(output);
const scale = shard.startsWith('scale-');
const files = plan.get(shard).filter(entry => !values.file || entry.path === values.file);
if (!files.length) throw new Error('Selected file does not belong to the shard');
const timeout = Number(values.timeout ?? (scale ? 20 * 60_000 : 5 * 60_000));
if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 20 * 60_000) throw new Error('File timeout must be 100–1200000 ms');
const budget = Number(process.env.PONDEROSA_QUALIFICATION_SHARD_MS ?? (scale ? 22 * 60_000 : 30 * 60_000));
if (!Number.isSafeInteger(budget) || budget < timeout) throw new Error('Shard budget must cover one file timeout');
const deadline = Date.now() + budget;
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
mkdirSync(evidence);
const receipt = {
  commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
  clean: !git('status', '--porcelain', '--untracked-files=no'), node: process.version,
  os: platform(), kernel: release(), arch: process.arch, cpus: availableParallelism(), budget,
  totalMemory: totalmem(), freeMemory: freemem(), timeout, shard,
  files: files.map(entry => ({
    file: entry.path, status: 'not_executed',
    cases: missingCases(requiredCases[entry.path] ?? [], entry.path, []),
  })),
};
const persist = () => {
  const target = path.join(evidence, 'results.json');
  writeFileSync(target + '.next', JSON.stringify(receipt, null, 2) + '\n');
  renameSync(target + '.next', target);
};
const gib = 1024 ** 3;
const disk = statfsSync(evidence);
receipt.availableDisk = disk.bavail * disk.bsize;
receipt.processAvailableMemory = process.availableMemory();
receipt.processConstrainedMemory = process.constrainedMemory();
if (platform() === 'linux') {
  const available = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'));
  if (available) receipt.availableMemory = Number(available[1]) * 1024;
}
persist();
const available = Math.min(receipt.processAvailableMemory,
  receipt.processConstrainedMemory || Infinity, receipt.availableMemory ?? receipt.freeMemory);
if (scale && (available < 12 * gib || receipt.availableDisk < 20 * gib)) {
  throw new Error('Scale requires 12 GiB available to Node within its resource boundary and 20 GiB free disk; see results.json');
}

// Qualification uses fresh accounts/state roots and no inherited service or provider credentials.
const fixtureVariables = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL', 'TZ', 'CI',
  'CHROME_BIN', 'CHROME_PATH', 'PLAYWRIGHT_BROWSERS_PATH', 'PONDEROSA_BROWSER_EXECUTABLE',
  'PONDEROSA_UPGRADE_BASE_AGENTS',
]);
const fixtureEnvironment = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => fixtureVariables.has(key.toUpperCase()) || key.startsWith('PONDEROSA_TEST_')));
let child;
let interrupted;
const supervisor = path.join(evidence, '.qualification-process');
execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror',
  'tests/shared/qualification-process.c', '-o', supervisor], { cwd: root, stdio: 'inherit' });
process.once('exit', () => rmSync(supervisor, { force: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = signal;
  child?.kill('SIGTERM');
});

for (const [index, entry] of files.entries()) {
  if (interrupted || Date.now() >= deadline) break;
  const row = receipt.files[index];
  const basename = String(index + 1).padStart(3, '0');
  const events = path.join(evidence, basename + '.ndjson');
  row.events = basename + '.ndjson';
  row.log = basename + '.tap';
  const log = openSync(path.join(evidence, row.log), 'wx');
  writeFileSync(events, '', { flag: 'wx' });
  const owned = mkdtempSync(path.join(evidence, 'state-'));
  const args = ['--max-old-space-size=' + (scale ? 8192 : 3072)];
  if (entry.lane === 'web') args.push('--experimental-transform-types', '--import', './tests/shared/resolve-typescript.mjs');
  args.push('--import', './tests/shared/workspace-resolution.mjs', '--test', '--test-concurrency=1',
    '--test-reporter=./tests/shared/qualification-reporter.mjs', entry.path);
  let timedOut = false;
  let cleaned = false;
  const start = Date.now();
  try {
    child = spawn(supervisor, [String(process.pid), process.execPath, ...args], {
      cwd: root, stdio: ['ignore', log, log], detached: true,
      env: { ...fixtureEnvironment, HOME: owned, USERPROFILE: owned, LOCALAPPDATA: owned,
        APPDATA: owned, TMPDIR: owned, TEMP: owned, TMP: owned, GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', PONDEROSA_TEST_EVENTS: events },
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, Math.max(1, Math.min(timeout, deadline - Date.now())));
    try {
      await new Promise(resolve => {
        child.once('error', error => { row.error = error.message; });
        child.once('close', (code, signal) => { row.exitCode = code; row.signal = signal; resolve(); });
      });
    } finally {
      clearTimeout(timer);
    }
    cleaned = Number.isInteger(row.exitCode) && row.exitCode !== 125 && !row.signal && !row.error;
    row.cleanup = cleaned ? 'verified' : 'unverified';
    if (!cleaned) {
      row.retainedState = owned;
      receipt.stopReason = 'owned process exit unverified';
    }
    row.durationMs = Date.now() - start;
    const observed = entries(events);
    readCases(observed, row, entry);
    row.cases.push(...missingCases(requiredCases[entry.path] ?? [], entry.path, row.cases));
    const missingRequired = row.cases.some(test => test.required && test.status !== 'passed');
    row.summary = observed.findLast(event => event.type === 'test:summary' && !event.data.file)?.data;
    row.remainingRegistrationsUnknown = !row.summary;
    const complete = row.summary?.success && row.cases.length === row.summary.counts.tests + row.summary.counts.suites;
    row.status = !cleaned ? 'failed' : timedOut ? 'timed_out' : interrupted ? 'not_executed' :
      row.exitCode !== 0 || !complete || missingRequired || !row.cases.length || row.cases.some(test => !['passed', 'skipped'].includes(test.status)) ?
        'failed' : 'passed';
    if (timedOut) for (const test of row.cases) if (test.status === 'running') test.status = 'timed_out';
    for (const test of row.cases) if (test.status === 'running') test.status = 'not_executed';
    console.log(`${row.status} ${entry.path} (${row.durationMs} ms) ${row.log}`);
  } finally {
    child = undefined;
    closeSync(log);
    if (cleaned) rmSync(owned, { recursive: true, force: true });
    persist();
  }
  if (!cleaned) break;
}
if (interrupted || Date.now() >= deadline) {
  receipt.stopReason ??= interrupted ?? 'shard deadline';
  persist();
}
process.exitCode = receipt.files.every(row => row.status === 'passed') ? 0 : 1;

function entries(file) {
  const content = readFileSync(file, 'utf8');
  // A killed writer can leave a partial final event. Retain it in the raw receipt.
  return content.slice(0, content.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function readCases(events, row, entry) {
  const cases = new Map();
  const occurrences = new Map();
  for (const { type, data } of events) {
    if (!data.file || !data.testId || path.resolve(root, data.name) === data.file) continue;
    const file = path.relative(root, data.file).split(path.sep).join('/');
    const id = JSON.stringify([file, data.testId, data.nesting, data.line, data.column]);
    if (type === 'test:enqueue') {
      if (cases.has(id)) continue;
      const key = JSON.stringify([file, data.nesting, data.name]);
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      cases.set(id, { file, name: data.name, occurrence, nesting: data.nesting, line: data.line,
        column: data.column, status: 'not_executed' });
    } else if (type === 'test:dequeue' && cases.has(id)) {
      cases.get(id).status = 'running';
    } else if (type === 'test:complete') {
      const test = cases.get(id);
      if (!test) throw new Error(`Completion without registration: ${data.name}`);
      test.durationMs = data.details.duration_ms;
      test.status = data.skip ? 'skipped' : data.todo ? 'failed' : data.details.passed ? 'passed' :
        data.details.error?.failureType === 'testTimeoutFailure' ? 'timed_out' :
        ['cancelledByParent', 'parentAlreadyFinished'].includes(data.details.error?.failureType) ? 'not_executed' : 'failed';
      if (data.skip) test.reason = typeof data.skip === 'string' ? data.skip : entry.requirements;
      if (data.todo || data.details.error) test.failure = data.todo || data.details.error;
    }
  }
  row.cases = [...cases.values()];
}

function missingCases(names, file, observed) {
  const occurrences = new Map();
  return names.flatMap(name => {
    const occurrence = (occurrences.get(name) ?? 0) + 1;
    occurrences.set(name, occurrence);
    const actual = observed.find(test => test.file === file && test.name === name
      && test.nesting === 0 && test.occurrence === occurrence);
    if (actual) {
      actual.required = true;
      return [];
    }
    return [{ file, name, occurrence, nesting: 0, status: 'not_executed', required: true }];
  });
}
