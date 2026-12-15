import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { listSecureDirectory, writeSecureFileAtomic } from '@ponderosa/native-host';
import type { AgentStore } from '@ponderosa/agents';
import { exactObjectFields, validatedObject } from './object-validation.js';
import { readWorkspaceArtifactFileAsync } from './project-file-access.js';

type FileGrant = { root: string; create: boolean };
type SshGrant = { alias: string; workingDirectory: string; configFile?: string };
type GmailArrivalGrant = {
  id: string; mailboxId: string; email: string; topic: string; subscription: string;
  gmailCredentialFile: string; pubsubCredentialFile: string;
};
type HostGrants = { gmailArrival?: GmailArrivalGrant; files: Map<string, FileGrant>; ssh: Map<string, SshGrant>; external: Map<string, string> };
type ActionInput = {
  taskId: string;
  agentId: string;
  runId: string;
  signal: AbortSignal;
  canWrite: boolean;
  canSsh: boolean;
  stillAuthorized(): boolean;
};
type ActionState = 'succeeded' | 'failed' | 'outcome_unknown';
type Receipt = { key: string; runId: string; requestHash: string; state: ActionState; evidence: string; createdAt: string };

const maxBytes = 32 * 1024;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function bounded(value: unknown, maximum: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maximum || value.includes('\0')) {
    throw fail('Invalid ' + label);
  }
  return value;
}

function key(value: unknown, label: string): string {
  const result = bounded(value, 80, label);
  if (!namePattern.test(result)) throw fail('Invalid ' + label);
  return result;
}

function localRoot(value: unknown): string {
  const root = bounded(value, 2048, 'file grant root');
  if (!path.isAbsolute(root) || path.resolve(root) !== root) throw fail('File grant root must be a canonical absolute path');
  return root;
}

function relativeFile(value: unknown): string {
  const relative = bounded(value, 2048, 'relative path');
  if (relative.includes('\\') || relative.includes(':') ||
      relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw fail('Use a path relative to the granted location');
  }
  return relative;
}

function entries(value: unknown, label: string): [string, unknown][] {
  if (value === undefined) return [];
  const items = Object.entries(validatedObject(value, label));
  if (items.length > 32) throw fail('Too many ' + label);
  for (const [name] of items) key(name, 'grant name');
  return items;
}

export function readAssistantHostFile(filename: string, privateFile = false): Record<string, unknown> | undefined {
  if (!path.isAbsolute(filename)) throw fail('Assistant host configuration must use an absolute path', 503);
  let fd: number;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw fail('Assistant host configuration is unavailable', 503);
  }
  let body: Record<string, unknown>;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || (stat.mode & (privateFile ? (process.getuid ? 0o077 : 0) : 0o022)) ||
        (process.getuid && stat.uid !== process.getuid() && stat.uid !== 0)) {
      throw fail('Assistant host configuration must be a trusted regular file', 503);
    }
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxBytes || length !== stat.size) throw fail('Assistant host configuration changed during read', 503);
    body = validatedObject(JSON.parse(bytes.subarray(0, length).toString('utf8')), 'Assistant host configuration');
  } catch {
    throw fail('Assistant host configuration is invalid', 503);
  } finally {
    closeSync(fd);
  }
  return body;
}

function readGrants(agentId: string): HostGrants {
  const grants: HostGrants = { files: new Map(), ssh: new Map(), external: new Map() };
  const filename = process.env.PONDEROSA_ASSISTANT_HOST_CONFIG;
  const body = filename && readAssistantHostFile(filename);
  if (!body || body.agentId !== agentId) return grants;
  exactObjectFields(body, ['agentId', 'files', 'ssh', 'external', 'gmailArrival'], 'Assistant host configuration');
  if (body.gmailArrival !== undefined) {
    const grant = validatedObject(body.gmailArrival, 'Gmail arrival grant');
    exactObjectFields(grant, ['id','mailboxId','email','topic','subscription','gmailCredentialFile','pubsubCredentialFile'], 'Gmail arrival grant');
    const email = bounded(grant.email, 254, 'Gmail address').toLowerCase();
    const topic = bounded(grant.topic, 512, 'Gmail topic');
    const subscription = bounded(grant.subscription, 512, 'Gmail subscription');
    const project = /^projects\/([a-z][a-z0-9-]+)\/topics\/[A-Za-z][A-Za-z0-9._~+%-]+$/.exec(topic)?.[1];
    if (!project || !/^projects\/[a-z][a-z0-9-]+\/subscriptions\/[A-Za-z][A-Za-z0-9._~+%-]+$/.test(subscription) ||
        subscription.split('/')[1] !== project || !/^[^\s@]+@[^\s@]+$/.test(email)) throw fail('Invalid Gmail arrival grant', 503);
    grants.gmailArrival = {id:key(grant.id,'grant ID'),mailboxId:key(grant.mailboxId,'mailbox ID'),email,topic,subscription,
      gmailCredentialFile:localRoot(grant.gmailCredentialFile),pubsubCredentialFile:localRoot(grant.pubsubCredentialFile)};
  }
  for (const [name, value] of entries(body.files, 'file grants')) {
    const grant = validatedObject(value, 'File grant');
    exactObjectFields(grant, ['root', 'create'], 'File grant');
    if (grant.create !== undefined && typeof grant.create !== 'boolean') throw fail('Invalid file creation grant', 503);
    grants.files.set(name, { root: localRoot(grant.root), create: grant.create === true });
  }
  for (const [name, value] of entries(body.ssh, 'SSH grants')) {
    const grant = validatedObject(value, 'SSH grant');
    exactObjectFields(grant, ['alias', 'workingDirectory', 'configFile'], 'SSH grant');
    const workingDirectory = bounded(grant.workingDirectory, 2048, 'remote working directory');
    if (!workingDirectory.startsWith('/')) throw fail('Configure an absolute remote working directory', 503);
    grants.ssh.set(name, { alias: key(grant.alias, 'SSH alias'), workingDirectory,
      configFile: grant.configFile === undefined ? undefined : localRoot(grant.configFile) });
  }
  for (const [name, value] of entries(body.external, 'external targets')) {
    grants.external.set(name, bounded(value, 500, 'external target description'));
  }
  return grants;
}

export function assistantGmailArrivalGrant(agentId: string): GmailArrivalGrant | undefined {
  try { return readGrants(agentId).gmailArrival; }
  catch { return undefined; }
}

export function assistantExternalTargetGranted(agentId: string, target: string): boolean {
  try {
    return readGrants(agentId).external.has(target);
  } catch {
    return false;
  }
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const shellArg = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

function sshAction(grant: SshGrant, argv: string[], signal: AbortSignal) {
  const command = 'cd ' + shellArg(grant.workingDirectory) + ' && exec ' + argv.map(shellArg).join(' ');
  return new Promise<{ state: ActionState; result: object }>(resolve => {
    execFile('/usr/bin/ssh', [
      ...(grant.configFile ? ['-F', grant.configFile] : []), '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=8', '--', grant.alias, command,
    ], { signal, timeout: 25_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, LANG: 'C' },
    }, (error, stdout, stderr) => {
      if (!error) resolve({ state: 'succeeded', result: { exitCode: 0, stdout, stderr } });
      else if (typeof error.code === 'number' && error.code > 0 && error.code < 255) {
        resolve({ state: 'failed', result: { exitCode: error.code, stdout, stderr } });
      } else {
        resolve({ state: 'outcome_unknown', result: { stdout, stderr, detail: 'SSH did not return a confirmed remote exit. Reconcile before retrying.' } });
      }
    }).stdin?.end();
  });
}

export function createAssistantHostAccess(store: AgentStore) {
  const receipts = store.sqlite.prepare(`SELECT operation_key key, state,
    json_extract(evidence_json,'$.operation') operation, json_extract(evidence_json,'$.target') target
    FROM assistant_host_actions WHERE task_id=? ORDER BY created_at DESC, operation_key LIMIT 100`);
  const receipt = store.sqlite.prepare(`SELECT operation_key key, run_id runId, request_hash requestHash, state, evidence_json evidence, created_at createdAt
    FROM assistant_host_actions WHERE task_id=? AND operation_key=?`);
  const insert = store.sqlite.prepare(`INSERT INTO assistant_host_actions VALUES(?,?,?,?,'outcome_unknown',?,?)`);
  const finish = store.sqlite.prepare('UPDATE assistant_host_actions SET state=?,evidence_json=? WHERE task_id=? AND operation_key=?');
  const project = (row: Receipt) => {
    const { grantHash: _, ...evidence } = JSON.parse(row.evidence);
    return { key: row.key, runId: row.runId, state: row.state, createdAt: row.createdAt, ...evidence };
  };
  const get = (taskId: string, operationKey: string) => receipt.get(taskId, operationKey) as Receipt | undefined;

  return {
    evidence(taskId: string) {
      return receipts.all(taskId) as { key: string; state: ActionState; operation: 'create' | 'ssh'; target: string }[];
    },
    operatorEvidence(taskId: string, operationKey: string) {
      const row = get(taskId, operationKey);
      return row && project(row);
    },
    async run(input: ActionInput, value: unknown) {
      const body = validatedObject(value, 'Host action');
      const action = typeof body.action === 'string' ? body.action : '';
      const fields = {
        grants: [], list: ['target', 'path'], read: ['target', 'path'], create: ['target', 'path', 'text', 'key'],
        ssh: ['target', 'argv', 'key'], receipt: ['key'],
      };
      if (!Object.hasOwn(fields, action)) throw fail('Unknown host action');
      exactObjectFields(body, ['action', ...fields[action as keyof typeof fields]], 'Host action');
      const grants = readGrants(input.agentId);
      if (action === 'grants') {
        return { host: hostname(), files: [...grants.files].map(([name, grant]) => ({ name, ...grant, create: grant.create && input.canWrite })),
          ssh: input.canSsh ? [...grants.ssh].map(([name, grant]) => ({ name, workingDirectory: grant.workingDirectory })) : [],
          external: Object.fromEntries(grants.external),
          ...(grants.gmailArrival ? {gmailArrival:{id:grants.gmailArrival.id,mailboxId:grants.gmailArrival.mailboxId}} : {}) };
      }
      if (action === 'receipt') {
        const row = get(input.taskId, key(body.key, 'operation key'));
        if (!row) throw fail('Host action receipt unavailable', 404);
        const evidence = JSON.parse(row.evidence);
        const grant = evidence.operation === 'ssh'
          ? input.canSsh && grants.ssh.get(evidence.target) : grants.files.get(evidence.target);
        if (!grant || digest(grant) !== evidence.grantHash) {
          throw fail('Host grant is unavailable or revoked', 403);
        }
        return project(row);
      }

      const target = key(body.target, 'target name');
      const file = grants.files.get(target);
      const ssh = grants.ssh.get(target);
      const relative = action === 'ssh' || (action === 'list' && body.path === undefined) ? undefined : relativeFile(body.path);
      if (action === 'ssh' ? !ssh || !input.canSsh : !file || (action === 'create' && (!file.create || !input.canWrite))) {
        throw fail('Host grant is unavailable or revoked', 403);
      }
      if (!input.stillAuthorized()) throw fail('Assistant authorization changed', 409);
      if (action === 'list') {
        const files = listSecureDirectory({ root: file!.root, relativePath: relative });
        if (!files) throw fail('Granted directory is unavailable', 404);
        return { files: files.slice(0, 200).map(({ name, kind, size }) => ({ name, kind, size })), truncated: files.length > 200 };
      }
      if (action === 'read') {
        const found = await readWorkspaceArtifactFileAsync({ rootPath: file!.root, requestedPath: relative!,
          purpose: 'host_import', maxBytes, signal: input.signal });
        if (!input.stillAuthorized() || readGrants(input.agentId).files.get(target)?.root !== file!.root) {
          throw fail('Host grant is unavailable or revoked', 403);
        }
        if (!found) throw fail('File unavailable, outside the grant, or larger than 32 KiB', 404);
        return { path: found.relativePath, text: new TextDecoder('utf-8', { fatal: true }).decode(found.body) };
      }
      const operationKey = key(body.key, 'operation key');
      const argv = action === 'ssh' && Array.isArray(body.argv) && body.argv.length > 0 && body.argv.length <= 32
        ? body.argv.map(arg => arg === '' ? '' : bounded(arg, 2048, 'command argument')) : undefined;
      if (action === 'ssh' && (!argv || !argv[0] || argv[0].startsWith('-'))) throw fail('Use an executable followed by command arguments');
      const content = action === 'create' ? body.text : undefined;
      if (action === 'create' && (typeof content !== 'string' || content.length < 1 || Buffer.byteLength(content) > maxBytes)) {
        throw fail('Provide 1 to 32 KiB of file text');
      }
      const evidence = action === 'ssh'
        ? { operation: action, target, workingDirectory: ssh!.workingDirectory, argv }
        : { operation: action, target, path: relative };
      const grantHash = digest(action === 'ssh' ? ssh : file);
      const durableEvidence = { ...evidence, host: hostname(), grantHash };
      const requestHash = digest({ evidence, grantHash, content });
      const previous = get(input.taskId, operationKey);
      if (previous) {
        if (previous.requestHash !== requestHash) throw fail('Host action key already refers to another action', 409);
        return { ...project(previous), replayed: true };
      }
      insert.run(input.taskId, operationKey, input.runId, requestHash, JSON.stringify(durableEvidence), new Date().toISOString());
      let outcome: { state: ActionState; result: object };
      if (action === 'ssh') {
        outcome = await sshAction(ssh!, argv!, input.signal);
      } else {
        try {
          writeSecureFileAtomic({ root: file!.root, relativeDirectory: path.posix.dirname(relative!) === '.' ? undefined : path.posix.dirname(relative!),
            leaf: path.posix.basename(relative!), temporaryLeaf: '.ponderosa-' + randomUUID(), body: Buffer.from(content as string) });
          outcome = { state: 'succeeded', result: { created: true } };
        } catch {
          outcome = { state: 'outcome_unknown', result: { detail: 'File creation could not be confirmed. Inspect the path before retrying.' } };
        }
      }
      finish.run(outcome.state, JSON.stringify({ ...durableEvidence, result: outcome.result }), input.taskId, operationKey);
      if (!input.stillAuthorized()) throw fail('Assistant authorization changed. Use the saved receipt to reconcile.', 409);
      if (action === 'ssh') {
        const current = readGrants(input.agentId).ssh.get(target);
        if (!current || digest(current) !== grantHash) {
          throw fail('Host grant is unavailable or revoked', 403);
        }
      }
      return project(get(input.taskId, operationKey)!);
    },
  };
}
