import { randomBytes } from "node:crypto";
import { mkdir, lstat, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import type { OpenRuntimeSessionOptions } from "@ponderosa/core";
import { AntigravityHeadlessSession, type AntigravityHeadlessCheckpoint } from "@ponderosa/engines";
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

// Staging seam for a dedicated, already isolated workspace. Process custody
// does not establish native policy, OAuth or filesystem isolation.
export function createAntigravityStagedRunLauncher(config: {
  bin: string;
  workspace: string;
  chatId: string;
  profileId: string;
  permissions: Permissions;
  verifyNativeInventory?(workspace: string): Promise<void>;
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
  let accepted: {
    agentId: string;
    workspace: string;
    workspaceIdentity: string;
    chatId: string;
    profileId: string;
    replyId: string;
    checkpoint: AntigravityHeadlessCheckpoint;
  } | undefined;
  return {
    checkpointFor(agentId: string) {
      return !occupied && !held && accepted?.agentId === agentId
        ? { ...accepted.checkpoint, replyId: accepted.replyId } : undefined;
    },
    sealedCheckpointFor(agentId: string) {
      return accepted?.agentId === agentId ? { ...accepted, checkpoint: { ...accepted.checkpoint } } : undefined;
    },
    async openSession(options: OpenRuntimeSessionOptions, cursor?: { inputId: string; replyId: string }) {
      const { agentId, assertRuntimeCurrent, providerRun, handleDynamicToolCall, systemPrompt } = options;
      if (occupied || held || options.cwd !== workspace || !providerRun || !assertRuntimeCurrent || !handleDynamicToolCall ||
          !systemPrompt?.trim() || Buffer.byteLength(systemPrompt) > bodyLimit ||
          options.resumeSessionId !== accepted?.checkpoint.sessionId ||
          (accepted ? accepted.agentId !== agentId || cursor?.replyId !== accepted.replyId ||
            cursor?.inputId !== accepted.checkpoint.inputMessageId : cursor !== undefined)) {
        throw new Error("Antigravity staged workspace or exact checkpoint unavailable");
      }
      options.signal.throwIfAborted();
      assertRuntimeCurrent();
      occupied = true;
      const checkpoint = accepted?.checkpoint;
      const binding = createFreshRunToolBinding({
        run: providerRun, chatId, tools: options.dynamicTools ?? [], assertCurrent: assertRuntimeCurrent, handle: handleDynamicToolCall,
      });
      const directory = join(workspace, ".agents");
      const rulesDir = join(directory, "rules");
      const agentsDir = join(directory, "agents");
      const rules = join(rulesDir, "ponderosa.md");
      const agentDefinition = join(agentsDir, nativeAgent + ".md");
      const mcp = join(directory, "mcp_config.json");
      let owned: Awaited<ReturnType<typeof lstat>> | undefined;
      const stageEntries = new Map<string, Awaited<ReturnType<typeof lstat>>>();
      let broker: Awaited<ReturnType<typeof openBroker>> | undefined;
      let spawned = false;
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
          held = !next || !replyId;
          if (next && replyId) accepted = { agentId, workspace, workspaceIdentity, chatId, profileId, replyId, checkpoint: next };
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
        if (accepted && workspaceIdentity !== accepted.workspaceIdentity) throw new Error("Antigravity checkpoint workspace changed");
        await mkdir(directory, { mode: 0o700 });
        owned = await lstat(directory);
        await mkdir(rulesDir, { mode: 0o700 });
        stageEntries.set(rulesDir, await lstat(rulesDir));
        await mkdir(agentsDir, { mode: 0o700 });
        stageEntries.set(agentsDir, await lstat(agentsDir));
        await writeFile(agentDefinition, [
          "---", "name: " + nativeAgent, "description: Read workspace files and use scoped Ponderosa tools",
          "tools:", "  - read_file", "excludeDefaultComponents: true", "mainAgent: true", "subagent: false",
          'commandExecutionPolicy: "off"', "---", "Follow the current Ponderosa workspace rule.", "",
        ].join("\n"), { flag: "wx", mode: 0o600 });
        stageEntries.set(agentDefinition, await lstat(agentDefinition));
        broker = await openBroker(binding);
        await writeFile(rules, "---\ntrigger: always_on\n---\n" + systemPrompt, { flag: "wx", mode: 0o600 });
        stageEntries.set(rules, await lstat(rules));
        await writeFile(mcp, JSON.stringify({ mcpServers: { [serverName]: { serverUrl: broker.url, eager: true } } }), { flag: "wx", mode: 0o600 });
        stageEntries.set(mcp, await lstat(mcp));
        assertRuntimeCurrent();
        const endpoint = broker;
        return AntigravityHeadlessSession.openStagedRun(bin, {
          ...options,
          onRuntimeSpawned(handle) {
            spawned = true;
            options.onRuntimeSpawned(handle);
          },
        }, {
          agent: nativeAgent,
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
          onDrained: clean,
        });
      } catch (error) {
        if (!spawned) await clean();
        throw error;
      }
    },
  };
}
