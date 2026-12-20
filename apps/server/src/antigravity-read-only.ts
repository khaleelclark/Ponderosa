import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentStore } from "@ponderosa/agents";
import type { Adapter, EngineRegistration } from "@ponderosa/core";
import { resolveAntigravityBinary } from "@ponderosa/engines";
import { createAntigravityCheckpointStore } from "./antigravity-checkpoint.js";
import { createAntigravityStagedRunLauncher } from "./routes/antigravity-staged-run.js";

// Installed Darwin 1.6.1 Aqua qualification with the packaged Swarm inventory.
const qualifiedBinary = "dac8e7543ff4327494157505beac2f0ceb9f4f36c8a2040a7508da451c3c202f";
// Pine agy 1.6.1, with an overlay profile and native Swarm disabled.
const pineBinary = "93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57";
const pineConfig = "95ce9cffb7ef853121c038ac5ea4d4674c6dcc37c2923173565105ba00f8df3e";
const qualifiedBuiltins = "646e9e9e258f701e7da6077a101fe2841c32f9fb0b9b1901c92fc47501e71b77";
const qualifiedModel = "gemini-4-hydrogen-medium";
const nativeRoots = [".agents", ".agent", "_agents", "_agent", "AGENTS.md", "GEMINI.md", ".gemini"];

function absent(path: string) {
  return lstat(path).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return true;
    throw error;
  });
}

async function digest(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 512 * 1024 * 1024) throw new Error("Unexpected Antigravity inventory file");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

async function builtinDigest(root: string): Promise<string> {
  const paths = (await readdir(root, { recursive: true, withFileTypes: true })).map(entry => {
    if (!entry.isDirectory() && !entry.isFile()) throw new Error("Unexpected Antigravity built-in entry");
    return entry.isFile() ? join(entry.parentPath, entry.name).slice(root.length + 1) : "";
  }).filter(Boolean).sort();
  if (paths.length !== 56) throw new Error("Antigravity built-in inventory changed");
  const entries = await Promise.all(paths.map(async path => [path, await digest(join(root, path))]));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

async function isPrivateOverlay(path: string): Promise<boolean> {
  const info = await readFile("/proc/self/mountinfo", "utf8");
  const mountSeparators = String.fromCharCode(9, 10, 32, 92);
  const encodedPath = Array.from(path, char => mountSeparators.includes(char)
    ? String.fromCharCode(92) + char.charCodeAt(0).toString(8).padStart(3, "0") : char).join("");
  return info.split("\n").some(line => {
    const [mount, filesystem] = line.split(" - ", 2);
    return mount?.split(" ")[4] === encodedPath && filesystem?.split(" ")[0] === "overlay";
  });
}

export async function registerReadOnlyAntigravity(
  registration: EngineRegistration, store: AgentStore, workspace: string,
): Promise<EngineRegistration> {
  const unavailable = (detail: string) => ({ ...registration, managedRuntimeUnavailableReason: detail });
  const bin = resolveAntigravityBinary({});
  const linux = process.platform === "linux";
  if ((!linux && process.platform !== "darwin") || !bin) return unavailable("No qualified installed Antigravity read-only runtime on this host.");
  const home = homedir();
  const gemini = join(home, ".gemini");
  const cli = join(gemini, "antigravity-cli");
  const config = join(gemini, "config");
  const settingsPath = join(cli, "settings.json");
  const baseHash = await digest(settingsPath).catch(() => undefined);
  const verifyNativeInventory = async () => {
    if (linux && (!(await isPrivateOverlay(gemini)) ||
        !(await lstat(gemini)).isDirectory())) {
      throw new Error("Antigravity on Linux requires the qualified overlay profile.");
    }
    if (await realpath(workspace) !== workspace || !(await lstat(join(workspace, ".git"))).isDirectory() ||
        (!(await Promise.all(nativeRoots.map(name => absent(join(workspace, name))))).every(Boolean)) ||
        (!(await Promise.all([
          ".gemini/AGENTS.md", ".gemini/GEMINI.md", ".agents/skills", ".gemini/skills",
          ...["skills", "plugins", "agents", "rules", "hooks.json", "mcp_config.json", "workflows"].map(name => ".gemini/antigravity-cli/" + name),
        ].map(name => absent(join(home, name))))).every(Boolean))) {
      throw new Error("Antigravity workspace or personal customizations are outside the qualified inventory.");
    }
    const globalEntries = (await readdir(config)).sort().join(",");
    if (globalEntries !== ".migrated,config.json,mcp_config.json,projects" ||
        (await readdir(join(config, "projects"))).join(",") !== "default-cli-project.json" ||
        await digest(join(config, "projects/default-cli-project.json")) !== "66c15b284796ca599d42b844c2870fa40abd8d41be2422b30b372b198c8d135d" ||
        await digest(join(config, "config.json")) !== (linux ? pineConfig : "7d2ed9f26a1d21f4d6c4f2b085cabd550d50127ca0596ef94b8a0ee24d98ca75") ||
        !(await lstat(join(config, "mcp_config.json"))).isFile() ||
        (await lstat(join(config, "mcp_config.json"))).size !== 0) {
      throw new Error("Antigravity global project, plugin or MCP inventory changed.");
    }
    if (await digest(bin) !== (linux ? pineBinary : qualifiedBinary) || await builtinDigest(join(cli, "builtin")) !== qualifiedBuiltins) {
      throw new Error("Antigravity installed runtime changed.");
    }
    if (!baseHash) throw new Error("Antigravity requires operator onboarding in the exact native profile.");
    if (await digest(settingsPath) !== baseHash) throw new Error("Antigravity native settings changed.");
  };
  try {
    await verifyNativeInventory();
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    if (!settings || Object.keys(settings).some(key => !["colorScheme", "model", "permissions", "trustedWorkspaces"].includes(key)) ||
        !Array.isArray(settings.trustedWorkspaces) || !settings.trustedWorkspaces.includes(workspace)) {
      return unavailable("Antigravity needs the exact operator-trusted workspace and supported native settings.");
    }
    const native = settings.permissions ?? { allow: [], ask: [], deny: [] };
    if (linux && (Object.keys(native).sort().join(",") !== "allow,ask,deny" ||
        ![native.allow, native.ask, native.deny].every(Array.isArray))) {
      return unavailable("Antigravity requires complete explicit native permissions.");
    }
    const permissions = linux ? {
      ...native,
      deny: [...new Set([...native.deny, "write_file(*)", "command(*)"])],
    } : native;
    let scoped: { chatId: string; launcher: ReturnType<typeof createAntigravityStagedRunLauncher> } | undefined;
    const adapter: Adapter = {
      id: "antigravity", displayName: "Antigravity", trustedSystemPromptChannel: "system",
      canonicalFreshChatProfile: baseHash,
      modelSpecificEfforts: true,
      listModels: () => [{ id: qualifiedModel, label: "Gemini Hydrogen (Medium)", isDefault: true }],
      listEfforts: () => [],
      async *seed() { throw new Error("Antigravity requires a managed read-only Run."); },
      async *continue() { throw new Error("Antigravity requires a managed read-only Run."); },
      async openSession(options) {
        const agent = store.getAgent(options.agentId);
        if (!agent || options.cwd !== workspace || options.model !== qualifiedModel || options.effort ||
            !options.providerRun || !options.capabilityRestrictions?.filesystemWriteRestricted ||
            (scoped && scoped.chatId !== agent.conversationId)) {
          throw new Error("Antigravity requires the qualified read-only Chat and working folder.");
        }
        if (!scoped) scoped = { chatId: agent.conversationId, launcher: createAntigravityStagedRunLauncher({
          bin: bin!, workspace, chatId: agent.conversationId, profileId: baseHash!, permissions, verifyNativeInventory,
          durableCheckpoint: createAntigravityCheckpointStore(store),
          canonicalFreshChat: true,
        }) };
        return scoped.launcher.openSession(options);
      },
    };
    return {
      adapter,
      isInstalled: registration.isInstalled,
      authStatus: registration.authStatus ? options => registration.authStatus!({ ...options, verifyAcpSession: false }) : undefined,
    };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : "Antigravity native inventory could not be verified.");
  }
}
