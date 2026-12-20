import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, lstat, open, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { isAbsolute, join } from "node:path";
import type { OpenRuntimeSessionOptions, RuntimeProcessIdentity } from "@ponderosa/core";
import { AntigravityHeadlessSession, type AntigravityHeadlessCheckpoint } from "@ponderosa/engines";
import type { AntigravitySeal, createAntigravityCheckpointStore } from "../antigravity-checkpoint.js";
import { createFreshRunToolBinding } from "./fresh-run-tool-binding.js";

type Binding = ReturnType<typeof createFreshRunToolBinding>;
type Permissions = { allow: string[]; ask: string[]; deny: string[] };
const serverName = "ponderosa_run";
const nativeAgent = "ponderosa-read-only";
const bodyLimit = 64 * 1024;
const protocolVersions = ["2025-06-18", "2025-03-26", "2024-11-05"];

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readRequest(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > bodyLimit) throw new Error("MCP request too large");
    chunks.push(bytes);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

async function openBroker(binding: Binding) {
  const path = "/" + randomBytes(32).toString("hex");
  let host = "";
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, async (request, response) => {
    const end = (status: number) => response.writeHead(status).end();
    if (request.headers.origin !== undefined || request.headers.host !== host) return end(403);
    if (request.url !== path) return end(404);
    if (request.method !== "POST") return end(405);
    if (request.headers["content-type"]?.split(";")[0] !== "application/json") return end(415);
    try {
      const message = await readRequest(request);
      if (message?.jsonrpc !== "2.0") return end(400);
      const { id, method } = message;
      if (id === undefined) return end(method === "notifications/initialized" ? 202 : 400);
      if (typeof id !== "string" && !Number.isSafeInteger(id)) return end(400);
      const params = object(message.params);
      let result: unknown;
      if (method === "initialize") {
        const version = protocolVersions.find(value => value === params?.protocolVersion) ?? protocolVersions[0];
        result = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1" } };
      } else if (method === "tools/list") {
        result = { tools: binding.tools };
      } else if (method === "tools/call" && typeof params?.name === "string") {
        const reply = await binding.handle({ id: String(id), name: params.name, arguments: params.arguments ?? {} });
        if (binding.isRevoked() || response.destroyed) return response.destroy();
        result = { isError: !reply.success, content: [{ type: "text", text: reply.text }] };
      } else if (method === "server/discover" || method === "ping") {
        result = {};
      }
      const frame = result === undefined ? { error: { code: -32601, message: "Unsupported broker method" } } : { result };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...frame }));
    } catch {
      end(400);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback broker address unavailable");
  host = "127.0.0.1:" + address.port;
  let closing: Promise<void> | undefined;
  return {
    url: "http://" + host + path,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

// The qualified layout must enumerate every file used by exact native resume.
async function nativeBackingDigest({ files: paths, absent }: {
  files: readonly string[]; absent: readonly string[];
}): Promise<string> {
  if (!paths.length || paths.length > 16 || new Set(paths).size !== paths.length) {
    throw new Error("Antigravity native checkpoint inventory is incomplete");
  }
  const assertQuiescent = async () => {
    for (const path of absent) {
      if (!isAbsolute(path)) throw new Error("Antigravity native checkpoint sidecar path is not exact");
      const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) throw new Error("Antigravity native checkpoint has a live database sidecar");
    }
  };
  await assertQuiescent();
  const digest = createHash("sha256");
  digest.update(JSON.stringify([...absent].sort()));
  const observed = new Map<string, BigIntStats>();
  let size = 0n;
  for (const path of [...paths].sort()) {
    if (!isAbsolute(path) || await realpath(path) !== path) throw new Error("Antigravity native checkpoint path changed");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      size += before.size;
      if (!before.isFile() || before.uid !== BigInt(process.getuid!()) ||
          (before.mode & 0o022n) !== 0n || before.nlink !== 1n || size > 512n * 1024n * 1024n) {
        throw new Error("Antigravity native checkpoint file is outside the qualified inventory");
      }
      const hash = createHash("sha256");
      if (before.size) {
        for await (const bytes of file.createReadStream({ autoClose: false, start: 0, end: Number(before.size) - 1 })) {
          hash.update(bytes);
        }
      }
      observed.set(path, before);
      digest.update(JSON.stringify([path, hash.digest("hex")]));
    } finally {
      await file.close();
    }
  }
  for (const [path, before] of observed) {
    const after = await lstat(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Antigravity native checkpoint changed while reading");
    }
  }
  await assertQuiescent();
  return digest.digest("hex");
}

// Staging seam for a dedicated, already isolated workspace. Process custody
// does not establish native policy, OAuth or filesystem isolation.
export function createAntigravityStagedRunLauncher(config: {
  bin: string;
  workspace: string;
  chatId: string;
  profileId: string;
  permissions: Permissions;
  durableCheckpoint: ReturnType<typeof createAntigravityCheckpointStore>;
  verifyNativeInventory?(workspace: string): Promise<void>;
  canonicalFreshChat?: boolean;
  requiresModelEcho?(model: string): boolean;
  nativeBackingFiles?(sessionId: string): Promise<{ files: readonly string[]; absent: readonly string[] }>;
}) {
  const permissions = config.permissions;
  if (Object.keys(permissions).sort().join(",") !== "allow,ask,deny" ||
      [permissions.allow, permissions.ask, permissions.deny].some(rules => !Array.isArray(rules) ||
        rules.length > 1000 || rules.some(rule => typeof rule !== "string" || !rule.trim() || rule.length > 2048))) {
    throw new Error("Antigravity requires complete explicit native permissions");
  }
  const allow = [...permissions.allow];
  const ask = [...permissions.ask];
  const deny = [...permissions.deny];
  const { bin, workspace, chatId, profileId } = config;
  if (!chatId || !profileId) throw new Error("Antigravity requires an exact Chat and native profile scope");
  let occupied = false;
  let held = false;
  let accepted: AntigravitySeal | undefined;
  return {
    checkpointFor(agentId: string) {
      return !occupied && !held && accepted?.agentId === agentId
        ? { ...accepted.checkpoint, replyId: accepted.replyId } : undefined;
    },
    sealedCheckpointFor(agentId: string) {
      return accepted?.agentId === agentId ? { ...accepted, checkpoint: { ...accepted.checkpoint } } : undefined;
    },
    async openSession(options: OpenRuntimeSessionOptions) {
      const { agentId, assertRuntimeCurrent, providerRun, handleDynamicToolCall, systemPrompt } = options;
      if (occupied || held || options.cwd !== workspace || !providerRun || !assertRuntimeCurrent || !handleDynamicToolCall ||
          !systemPrompt?.trim() || Buffer.byteLength(systemPrompt) > bodyLimit) {
        throw new Error("Antigravity staged workspace or exact checkpoint unavailable");
      }
      options.signal.throwIfAborted();
      assertRuntimeCurrent();
      if (options.capabilityRestrictions?.restrictedConnectorNames.includes(serverName)) {
        throw new Error("Antigravity Run broker is restricted by capability policy");
      }
      if (config.canonicalFreshChat && options.resumeSessionId !== undefined) {
        throw new Error("Antigravity canonical Chat requires a fresh native conversation");
      }
      const restored = config.canonicalFreshChat ? undefined : config.durableCheckpoint.restore(
        providerRun, { agentId, workspace, chatId, profileId }, options.resumeSessionId,
      );
      occupied = true;
      const checkpoint = restored?.checkpoint;
      const binding = createFreshRunToolBinding({
        run: providerRun, chatId, tools: options.dynamicTools ?? [], assertCurrent: assertRuntimeCurrent, handle: handleDynamicToolCall,
      });
      const directory = join(workspace, ".agents");
      const agentsDir = join(directory, "agents");
      const agentDefinition = join(agentsDir, nativeAgent + ".md");
      const mcp = join(directory, "mcp_config.json");
      let owned: Awaited<ReturnType<typeof lstat>> | undefined;
      const stageEntries = new Map<string, Awaited<ReturnType<typeof lstat>>>();
      let broker: Awaited<ReturnType<typeof openBroker>> | undefined;
      let spawned = false;
      let processIdentity: RuntimeProcessIdentity | undefined;
      let workspaceIdentity = "";
      let cleanup: Promise<void> | undefined;
      const clean = (next?: AntigravityHeadlessCheckpoint) => cleanup ??= (async () => {
        binding.revoke();
        await broker?.close();
        if (owned) {
          const now = await lstat(directory);
          if (now.dev !== owned.dev || now.ino !== owned.ino) throw new Error("Staged Antigravity configuration changed");
          for (const [path, original] of stageEntries) {
            const entry = await lstat(path);
            if (entry.dev !== original.dev || entry.ino !== original.ino) throw new Error("Staged Antigravity entry changed");
          }
          for (const [path, original] of [...stageEntries].reverse()) {
            if (original.isDirectory()) await rmdir(path);
            else await unlink(path);
          }
          await rmdir(directory);
        }
        if (spawned) {
          const replyId = binding.committedReplyId();
          held = true;
          if (next && replyId && config.canonicalFreshChat) {
            config.durableCheckpoint.recordDrain(providerRun, {
              agentId, workspace, workspaceIdentity, chatId, profileId, replyId, checkpoint: next,
            }, processIdentity);
            held = false;
          } else if (next && replyId && config.nativeBackingFiles) {
            const nativeBacking = await config.nativeBackingFiles(next.sessionId).then(nativeBackingDigest).catch(() => undefined);
            if (nativeBacking) {
              const seal = { agentId, workspace, workspaceIdentity, chatId, profileId, replyId, checkpoint: next, nativeBacking };
              config.durableCheckpoint.recordDrain(providerRun, seal, processIdentity);
              accepted = seal;
              held = false;
            }
          }
        }
        occupied = false;
      })();
      try {
        await config.verifyNativeInventory?.(workspace);
        const workspaceStat = await lstat(workspace);
        if (await realpath(workspace) !== workspace || !workspaceStat.isDirectory() ||
            workspaceStat.uid !== process.getuid?.() || (workspaceStat.mode & 0o022) !== 0) {
          throw new Error("Antigravity staged cwd is not an exact private directory");
        }
        workspaceIdentity = `${workspaceStat.dev}:${workspaceStat.ino}`;
        if (restored && workspaceIdentity !== restored.workspaceIdentity) throw new Error("Antigravity checkpoint workspace changed");
        await mkdir(directory, { mode: 0o700 });
        owned = await lstat(directory);
        await mkdir(agentsDir, { mode: 0o700 });
        stageEntries.set(agentsDir, await lstat(agentsDir));
        await writeFile(agentDefinition, [
          "---", "name: " + nativeAgent, "description: Read workspace files and use scoped Ponderosa tools",
          "tools:", "  - read_file", "excludeDefaultComponents: true", "mainAgent: true", "subagent: false",
          'commandExecutionPolicy: "off"', "---", systemPrompt,
          "The Ponderosa MCP server for this Run is ponderosa_run. To publish the user-facing answer, call its ponderosa_message tool (mcp_ponderosa_run_ponderosa_message when exposed directly). Pass text and omit intent to use the current Run's default reply route.", "",
        ].join("\n"), { flag: "wx", mode: 0o600 });
        stageEntries.set(agentDefinition, await lstat(agentDefinition));
        broker = await openBroker(binding);
        await writeFile(mcp, JSON.stringify({ mcpServers: { [serverName]: { serverUrl: broker.url, eager: true } } }), { flag: "wx", mode: 0o600 });
        stageEntries.set(mcp, await lstat(mcp));
        if (restored) {
          const nativeBacking = await config.nativeBackingFiles?.(restored.checkpoint.sessionId)
            .then(nativeBackingDigest).catch(() => undefined);
          if (nativeBacking !== restored.nativeBacking) {
            throw new Error("Antigravity native checkpoint backing is missing or changed. The prior context remains held.");
          }
        }
        options.signal.throwIfAborted();
        assertRuntimeCurrent();
        const endpoint = broker;
        return AntigravityHeadlessSession.openStagedRun(bin, {
          ...options,
          onRuntimeSpawned(handle) {
            spawned = true;
            processIdentity = handle.processIdentity;
            options.onRuntimeSpawned(handle);
          },
        }, {
          agent: nativeAgent,
          requireModelEcho: !!options.model && config.requiresModelEcho?.(options.model),
          checkpoint,
          settings: { permissions: {
            allow: [...new Set([...allow, ...binding.tools.map(tool => `mcp(${serverName}/${tool.name})`)])],
            ask, deny,
          } },
          lifetime: {
            openAfterOrderedInput: binding.openAfterOrderedInput,
            revoke() {
              binding.revoke();
              void endpoint.close().catch(() => undefined);
            },
          },
          assertSubmission(inputMessageId, content) {
            config.durableCheckpoint.assertSubmission(providerRun, { agentId, chatId, workspace }, inputMessageId, content, config.canonicalFreshChat);
          },
          verifyFreshConversation: config.canonicalFreshChat
            ? sessionId => config.durableCheckpoint.assertFreshConversation(providerRun, sessionId) : undefined,
          onDrained: clean,
        });
      } catch (error) {
        if (!spawned) await clean();
        throw error;
      }
    },
  };
}
