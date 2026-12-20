import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentStore } from "@ponderosa/agents";
import type { Adapter, EngineRegistration } from "@ponderosa/core";
import { antigravityHeadlessModels, resolveAntigravityBinary } from "@ponderosa/engines";
import { createAntigravityCheckpointStore } from "./antigravity-checkpoint.js";
import { createAntigravityStagedRunLauncher } from "./routes/antigravity-staged-run.js";

// Installed Darwin 1.6.1 Aqua qualification with the packaged Swarm inventory.
const qualifiedBinary = "dac8e7543ff4327494157505beac2f0ceb9f4f36c8a2040a7508da451c3c202f";
// Pine agy 1.6.1, with an overlay profile and native Swarm disabled.
const pineBinary = "93a2c733b736b700109b4efe9455e553fd97727d69f3dd3974cda0229b899a57";
const pineConfig = "95ce9cffb7ef853121c038ac5ea4d4674c6dcc37c2923173565105ba00f8df3e";
const qualifiedBuiltins = "646e9e9e258f701e7da6077a101fe2841c32f9fb0b9b1901c92fc47501e71b77";
const qualifiedModel = "gemini-4-hydrogen-medium";
const pineExplicitModel = "gemini-4-carbon-medium";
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

export async function pineOverlayIdentity(
  profile: string, root: string | undefined, lowerIdentity: string | undefined,
): Promise<string> {
  const invalid = () => new Error("Antigravity on Linux requires the enrolled private overlay profile.");
  // The trusted launcher captures the source identity before bwrap hides it.
  if (!lowerIdentity || !/^\d{1,20}:[1-9]\d{0,19}:\d{1,20}$/u.test(lowerIdentity) ||
      !root || !root.startsWith("/") || /[\s,:\\]/u.test(root + profile) ||
      await realpath(root) !== root || await realpath(profile) !== profile) throw invalid();
  const upper = join(root, "upper");
  const work = join(root, "overlay-work");
  const layers = await Promise.all([lstat(root, { bigint: true }), lstat(upper, { bigint: true }), lstat(work, { bigint: true })]);
  if (layers.some(stat => !stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o022n) !== 0n) ||
      (layers[0].mode & 0o077n) !== 0n) throw invalid();

  const directory = await open(profile, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const [fdinfo, mounts] = await Promise.all([
      readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8"),
      readFile("/proc/self/mountinfo", "utf8"),
    ]);
    const mountId = /^mnt_id:\s+(\d+)$/mu.exec(fdinfo)?.[1];
    const rows = mounts.trimEnd().split("\n").map(row => row.split(" "));
    const visible = rows.find(row => row[0] === mountId);
    const separator = visible?.indexOf("-");
    if (!visible || separator === undefined || separator < 6 || visible[3] !== "/" || visible[4] !== profile ||
        visible[separator + 1] !== "overlay" ||
        rows.some(row => (row[4] === profile && row[0] !== mountId) ||
          row[4]?.startsWith(profile + "/") || row[4]?.startsWith(root + "/"))) throw invalid();
    const options = visible[separator + 3]?.split(",") ?? [];
    for (const [key, path] of [["lowerdir", profile], ["upperdir", upper], ["workdir", work]]) {
      if (options.filter(option => option.startsWith(key + "=")).join("") !== `${key}=/oldroot${path}`) throw invalid();
    }
  } finally {
    await directory.close();
  }
  return JSON.stringify([profile, lowerIdentity, root, ...layers.map(stat => `${stat.dev}:${stat.ino}`)]);
}

async function nativeSettingsBytes(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error("Invalid Antigravity native settings file.");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function registerReadOnlyAntigravity(
  registration: EngineRegistration, store: AgentStore, workspace: string, pineProfileRoot?: string, pineLowerIdentity?: string,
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
  const overlay = linux ? await pineOverlayIdentity(gemini, pineProfileRoot, pineLowerIdentity).catch(() => undefined) : undefined;
  const settingsBytes = await nativeSettingsBytes(settingsPath).catch(() => undefined);
  const baseHash = settingsBytes && createHash("sha256").update(settingsBytes).digest("hex");
  const verifyNativeInventory = async () => {
    if (linux && (!overlay || await pineOverlayIdentity(gemini, pineProfileRoot, pineLowerIdentity) !== overlay)) {
      throw new Error("Antigravity on Linux requires the qualified overlay profile.");
    }
    if (linux && (await Promise.all([cli, config, join(config, "projects"), join(cli, "builtin")].map(path =>
      lstat(path)))).some(stat => !stat.isDirectory())) {
      throw new Error("Antigravity profile policy directories must be local to the overlay.");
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
    if (!settingsBytes) throw new Error("Antigravity requires operator onboarding in the exact native profile.");
    if (!(await nativeSettingsBytes(settingsPath)).equals(settingsBytes)) throw new Error("Antigravity native settings changed.");
  };
  try {
    await verifyNativeInventory();
    const settings = JSON.parse(settingsBytes!.toString("utf8"));
    if (!settings || Object.keys(settings).some(key => !["colorScheme", "model", "permissions", "trustedWorkspaces"].includes(key)) ||
        !Array.isArray(settings.trustedWorkspaces) || !settings.trustedWorkspaces.includes(workspace)) {
      return unavailable("Antigravity needs the exact operator-trusted workspace and supported native settings.");
    }
    const configured = settings.permissions;
    if (linux && (!configured || typeof configured !== "object" ||
        Object.keys(configured).sort().join(",") !== "allow,ask,deny" ||
        ![configured.allow, configured.ask, configured.deny].every(rules => Array.isArray(rules) &&
          rules.length <= 1000 && rules.every((rule: unknown) => typeof rule === "string" && rule.trim() && rule.length <= 2048)))) {
      return unavailable("Antigravity requires complete explicit native permissions.");
    }
    const native = configured ?? { allow: [], ask: [], deny: [] };
    const permissions = linux ? {
      ...native,
      deny: [...new Set([...native.deny, "write_file(*)", "command(*)"])],
    } : native;
    const profileId = overlay ? createHash("sha256").update(JSON.stringify([overlay, baseHash])).digest("hex") : baseHash!;
    const qualifiedModels = new Set(linux ? [qualifiedModel, pineExplicitModel] : [qualifiedModel]);
    const modelCatalogKey = JSON.stringify(["headless-models", bin, profileId, ...qualifiedModels]);
    let scoped: { chatId: string; launcher: ReturnType<typeof createAntigravityStagedRunLauncher> } | undefined;
    const adapter: Adapter = {
      id: "antigravity", displayName: "Antigravity", trustedSystemPromptChannel: "system",
      canonicalFreshChatProfile: profileId,
      modelSpecificEfforts: true,
      listModels: () => [{ id: qualifiedModel, label: "Gemini Hydrogen (Medium)", isDefault: true }],
      listEfforts: () => [],
      modelCatalogConfigurationKey: () => modelCatalogKey,
      async discoverModelCatalog(cwd, context) {
        if (cwd !== workspace) throw new Error("Antigravity model discovery requires the enrolled working folder.");
        context.signal.throwIfAborted();
        await verifyNativeInventory();
        return {
          models: await antigravityHeadlessModels(bin, cwd, context, qualifiedModels, qualifiedModel),
          cliVersion: "1.6.1",
          configurationKey: modelCatalogKey,
        };
      },
      async *seed() { throw new Error("Antigravity requires a managed read-only Run."); },
      async *continue() { throw new Error("Antigravity requires a managed read-only Run."); },
      async openSession(options) {
        const agent = store.getAgent(options.agentId);
        if (!agent || options.cwd !== workspace || !options.model || !qualifiedModels.has(options.model) || options.effort ||
            !options.providerRun || !options.capabilityRestrictions?.filesystemWriteRestricted ||
            (scoped && scoped.chatId !== agent.conversationId)) {
          throw new Error("Antigravity requires the qualified read-only Chat and working folder.");
        }
        if (!scoped) scoped = { chatId: agent.conversationId, launcher: createAntigravityStagedRunLauncher({
          bin: bin!, workspace, chatId: agent.conversationId, profileId, permissions, verifyNativeInventory,
          durableCheckpoint: createAntigravityCheckpointStore(store),
          canonicalFreshChat: true,
          requiresModelEcho: model => model === pineExplicitModel,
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
