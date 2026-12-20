import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type {
  Adapter, AgentEvent, ContinueOptions, EffortOption, EngineModelCatalog,
  EngineModelDiscoveryOptions, EngineModelOption, OpenRuntimeSessionOptions, RuntimeContextUsage,
  RuntimeSession, RuntimeSteerResult, RuntimeTurnInput, SeedOptions,
} from "@ponderosa/core";
import { AsyncQueue, JsonRpcProcess, type JsonRpcNotification } from "./json-rpc-process.js";
import { antigravityRuntimeEnvironment } from "./runtime-environment.js";
import { executablePath } from "./contained-spawn.js";
import { renderSeedPrompt } from "./seed-history.js";
import { acpTurnContent } from "./typed-input.js";
import { AntigravityHeadlessSession } from "./antigravity-headless.js";

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function identity(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 1024;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type AcpConfig = { id: string; currentValue: string; options: EffortOption[] };

function configOptions(value: unknown): AcpConfig[] {
  const result: AcpConfig[] = [];
  if (!Array.isArray(value)) return result;
  for (const item of value) {
    const setting = object(item);
    if (setting?.type !== "select" || !identity(setting.id) || !identity(setting.currentValue) || !Array.isArray(setting.options)) continue;
    const options: EffortOption[] = [];
    for (const raw of setting.options.flatMap((entry: unknown) => {
      const group = object(entry)?.options;
      return Array.isArray(group) ? group : [entry];
    })) {
      const option = object(raw);
      if (identity(option?.value) && identity(option.name)) options.push({ id: option.value, label: option.name });
    }
    result.push({ id: setting.id, currentValue: setting.currentValue, options });
  }
  return result;
}

class UnsupportedAcpVersion extends Error {}

async function initializeAcp(rpc: JsonRpcProcess, timeoutMs?: number): Promise<RecordValue> {
  const result = object(await rpc.request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "ponderosa", version: "1.0.0" },
    clientCapabilities: {},
  }, timeoutMs));
  if (result?.protocolVersion !== 1) throw new UnsupportedAcpVersion("Antigravity did not negotiate ACP v1");
  return result;
}

export type AntigravityProbeOptions = EngineModelDiscoveryOptions & {
  bin?: string;
  environment?: NodeJS.ProcessEnv;
};

type AntigravityWireStatus = {
  installed: boolean;
  wireAvailable: boolean;
  wireIncompatible?: true;
  cliVersion?: string;
  capabilities?: {
    resume: boolean;
    load: boolean;
    image: boolean;
    standardSystemPrompt: boolean;
    vendorSystemPromptAppendAdvertised: boolean;
  };
};

type AntigravityAuthenticationStatus = "authenticated" | "authentication_required" | "unknown";

export interface AntigravityAuthenticationProbeResult extends AntigravityWireStatus {
  authenticatedReadiness: AntigravityAuthenticationStatus;
  reason?: "profile_configuration" | "profile_customizations" | "alternate_credentials" | "unsupported_feature" | "session_unconfirmed" | "probe_failed";
  models?: EngineModelOption[];
}

/** Resolve only from an absolute operator path, absolute host PATH entries, or the host user bin. */
export function resolveAntigravityBinary(options: Pick<AntigravityProbeOptions, "bin" | "environment"> = {}): string | undefined {
  const env = antigravityRuntimeEnvironment(options.environment);
  const bin = (options.bin ?? env.PONDEROSA_ANTIGRAVITY_BIN)?.trim() || "agy";
  if (!isAbsolute(bin) && /[/\\]/u.test(bin)) return undefined;
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
  const safePath = (path ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  // Empty PATH entries are relative to the cwd in the shared executable resolver.
  const resolved = isAbsolute(bin) || safePath ? executablePath({
    bin, cwd: homedir(), env: { PATH: safePath, PATHEXT: env.PATHEXT },
  }) : undefined;
  return resolved ?? (bin === "agy" && isAbsolute(homedir()) ? executablePath({
    bin: join(homedir(), ".local", "bin", "agy"), cwd: homedir(), env,
  }) : undefined);
}

/** Initialization is diagnostic only. It never opens a session or inspects auth state. */
export async function probeAntigravityAvailability(options: AntigravityProbeOptions):
Promise<AntigravityWireStatus & { authenticatedReadiness: "unknown" }> {
  return { ...await probeAntigravity(options, false), authenticatedReadiness: "unknown" };
}

/** Explicit native-account diagnostic. This can create an empty provider-owned session. */
export function probeAntigravityAuthentication(options: AntigravityProbeOptions): Promise<AntigravityAuthenticationProbeResult> {
  return probeAntigravity(options, true);
}

async function probeAntigravity(options: AntigravityProbeOptions, verifyAuth: boolean): Promise<AntigravityAuthenticationProbeResult> {
  options.signal.throwIfAborted();
  const environment = antigravityRuntimeEnvironment(options.environment);
  const bin = resolveAntigravityBinary(options);
  const result: AntigravityAuthenticationProbeResult = {
    installed: bin !== undefined, wireAvailable: false, authenticatedReadiness: "unknown",
  };
  if (!bin) return result;
  if (verifyAuth) {
    if (Object.entries(environment).some(([key, value]) => value?.trim() &&
      /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|AGY_ADC_AUTH|GOOGLE_APPLICATION_CREDENTIALS|GEMINI_CLI_HOME|AGY_HOME)$/iu.test(key))) {
      return { ...result, reason: "alternate_credentials" };
    }
    const reason = await acpProfileRestriction(environment);
    if (reason) return { ...result, reason };
  }

  const scratch = verifyAuth && process.platform !== "win32" ? "/tmp" : tmpdir();
  const cwd = await mkdtemp(join(scratch, "ponderosa-agy-probe-"));
  let rpc: JsonRpcProcess | undefined;
  try {
    options.signal.throwIfAborted();
    if (verifyAuth && !await plainProbeWorkspace(cwd)) return { ...result, reason: "profile_configuration" };
    options.signal.throwIfAborted();
    rpc = new JsonRpcProcess({
      bin, args: verifyAuth ? ["acp", "--log-file", join(cwd, "acp.log"), "--disable-telemetry"] : ["acp"],
      protocolVersion: "2.0", cwd, environment, signal: options.signal, maxOutputBytes: 512 * 1024,
      onRuntimeSpawned: options.onRuntimeSpawned,
      onRuntimeRootExit() {},
      onNotification: () => false,
    });
    const init = await initializeAcp(rpc, 5_000);
    const agent = object(init.agentCapabilities);
    const session = object(agent?.sessionCapabilities);
    const vendor = object(object(agent?._meta)?.antigravity);
    const version = object(init.agentInfo)?.version;
    result.wireAvailable = true;
    if (identity(version) && (!verifyAuth || /^[0-9][0-9A-Za-z.+-]{0,63}$/u.test(version))) result.cliVersion = version;
    result.capabilities = {
      resume: !!object(session?.resume), load: agent?.loadSession === true,
      image: object(agent?.promptCapabilities)?.image === true,
      standardSystemPrompt: !!object(session?.systemPrompt),
      vendorSystemPromptAppendAdvertised: object(vendor?.systemPrompt)?.append === true,
    };
    if (!verifyAuth) return result;
    if (!object(session?.close)) return { ...result, reason: "unsupported_feature" };

    options.signal.throwIfAborted();
    let opened: RecordValue | undefined;
    try {
      opened = object(await rpc.request("session/new", { cwd, mcpServers: [] }, 8_000));
    } catch (error) {
      options.signal.throwIfAborted();
      const rpcError = object(object(error)?.rpcError);
      if (rpcError?.code === -32000 && rpcError.message === "Authentication required") {
        return { ...result, authenticatedReadiness: "authentication_required" };
      }
      return { ...result, reason: "session_unconfirmed" };
    }
    const sessionId = opened?.sessionId;
    if (!identity(sessionId) || /[\p{Cc}\p{Cf}]/u.test(sessionId)) {
      return { ...result, reason: "session_unconfirmed" };
    }
    if (!object(await rpc.request("session/close", { sessionId }, 3_000))) {
      return { ...result, reason: "session_unconfirmed" };
    }
    options.signal.throwIfAborted();
    const models = diagnosticModels(opened?.configOptions);
    return { ...result, authenticatedReadiness: "authenticated", ...(models.length ? { models } : {}) };
  } catch (error) {
    options.signal.throwIfAborted();
    if (error instanceof UnsupportedAcpVersion) return { ...result, wireIncompatible: true, reason: "unsupported_feature" };
    return { ...result, reason: result.wireAvailable ? "session_unconfirmed" : "probe_failed" };
  } finally {
    await rpc?.close();
    await rm(cwd, { recursive: true });
  }
}

function diagnosticModels(value: unknown): EngineModelOption[] {
  const settings = configOptions(value);
  const setting = settings.find(option => option.id === "model");
  const thinking = settings.find(option => option.id === "thought_level");
  const efforts = thinking?.options.filter(({ id }) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id))
    .map(({ id }) => ({ id, label: id })) ?? [];
  const models = new Map<string, EngineModelOption>();
  for (const { id } of setting?.options.slice(0, 128) ?? []) {
    if (/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,95}$/u.test(id) && id === id.trim()) {
      const isDefault = id === setting?.currentValue;
      models.set(id, {
        id, label: id, kind: "exact", source: "provider-probe", isDefault,
        ...(isDefault && efforts.length ? { efforts } : {}),
        ...(isDefault && efforts.some(option => option.id === thinking?.currentValue)
          ? { defaultEffort: thinking?.currentValue } : {}),
      });
    }
  }
  return [...models.values()];
}

function missing(error: unknown): boolean { return object(error)?.code === "ENOENT"; }

async function plainProbeWorkspace(cwd: string): Promise<boolean> {
  let directory = await realpath(cwd);
  while (true) {
    for (const entry of [".git", ".agents", ".gemini"]) {
      try { await lstat(join(directory, entry)); return false; }
      catch (error) { if (!missing(error)) return false; }
    }
    const parent = dirname(directory);
    if (directory === parent) return true;
    directory = parent;
  }
}

async function acpProfileRestriction(environment: NodeJS.ProcessEnv): Promise<"profile_configuration" | "profile_customizations" | undefined> {
  // Session setup may activate native global hooks/connectors even with mcpServers: [].
  // This is a diagnostic preflight for the host-owned profile, not a runtime sandbox.
  const homes = new Set([environment.HOME, environment.USERPROFILE].filter((path): path is string => !!path));
  if (!homes.size) homes.add(homedir());
  try {
    for (const home of homes) {
      if (!isAbsolute(home)) return "profile_configuration";
      const config = join(await realpath(home), ".gemini", "config");
      for (const dir of [join(config, ".."), config]) {
        const info = await lstat(dir).catch(error => { if (!missing(error)) throw error; });
        if (info && !info.isDirectory()) return "profile_configuration";
      }
      for (const name of ["hooks.json", "plugins.json", "agents.json", "agents", "plugins"]) {
        const path = join(config, name);
        const info = await lstat(path).catch(error => { if (!missing(error)) throw error; });
        if (info && (!(name === "agents" || name === "plugins") || !info.isDirectory() || (await readdir(path)).length)) return "profile_customizations";
      }
      const path = join(config, "mcp_config.json");
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(error => { if (!missing(error)) throw error; });
      if (!handle) continue;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 8192) return "profile_configuration";
        const buffer = Buffer.alloc(8193);
        const { bytesRead } = await handle.read(buffer);
        // The installed CLI treats a zero-byte MCP config as having no servers.
        if (stat.size === 0 && bytesRead === 0) continue;
        const config = object(JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")));
        const servers = object(config?.mcpServers);
        if (bytesRead > 8192 || !config || Object.keys(config).some(key => key !== "$schema" && key !== "mcpServers") ||
          (Object.hasOwn(config, "mcpServers") && !servers)) return "profile_configuration";
        if (servers && Object.keys(servers).length) return "profile_customizations";
      } finally { await handle.close(); }
    }
    return undefined;
  } catch { return "profile_configuration"; }
}

export interface AntigravityAdapterOptions {
  /** Explicit transport selection by a host caller. Managed admission is independent. */
  runtimeTransport?: "headless";
  bin?: string;
  environment?: NodeJS.ProcessEnv;
}

export class AntigravityAdapter implements Adapter {
  readonly id = "antigravity";
  readonly displayName = "Antigravity";
  readonly trustedSystemPromptChannel = "system";
  readonly modelSpecificEfforts = true;

  constructor(private readonly options: AntigravityAdapterOptions = {}) {}

  listModels(): EngineModelOption[] { return []; }
  listEfforts(): EffortOption[] { return []; }

  async discoverModelCatalog(cwd: string, context: EngineModelDiscoveryOptions): Promise<EngineModelCatalog> {
    const session = await this.open({ ...context, agentId: "", cwd, history: [], onRuntimeRootExit() {} });
    try {
      return { models: session.models(), cliVersion: session.cliVersion, configurationKey: this.modelCatalogConfigurationKey() };
    } finally {
      await session.close();
    }
  }

  modelCatalogConfigurationKey(): string { return resolveAntigravityBinary(this.options) ?? "agy"; }

  async openSession(options: OpenRuntimeSessionOptions): Promise<RuntimeSession> {
    if (this.options.runtimeTransport === "headless") {
      const bin = resolveAntigravityBinary(this.options);
      if (!bin) throw new Error("Antigravity CLI is unavailable");
      return AntigravityHeadlessSession.open(bin, options);
    }
    return this.open(options);
  }

  private open(options: OpenRuntimeSessionOptions): Promise<AntigravitySession> {
    const bin = resolveAntigravityBinary(this.options);
    if (!bin) return Promise.reject(new Error("Antigravity CLI is unavailable"));
    return AntigravitySession.open(bin, options);
  }

  seed(options: SeedOptions): AsyncIterable<AgentEvent> { return this.run(options, options.history); }
  continue(options: ContinueOptions): AsyncIterable<AgentEvent> { return this.run(options, [], options.resumeSessionId); }

  private async *run(options: SeedOptions | ContinueOptions, history: SeedOptions["history"], resumeSessionId?: string) {
    const session = await this.openSession({ ...options, history, resumeSessionId });
    try {
      await session.startTurn({ prompt: options.prompt, kind: "collaboration" });
      for await (const event of session.events) {
        yield event;
        if (event.type === "error" || event.type === "turn_done") break;
      }
    } finally {
      await session.close();
    }
  }
}

export class AntigravitySession implements RuntimeSession {
  readonly validatesResumeBeforeTurn = true;
  readonly events = new AsyncQueue<AgentEvent>();
  readonly rpc: JsonRpcProcess;
  engineAgentId = "";
  cliVersion = "unknown";
  private config: AcpConfig[] = [];
  private imageInput = false;
  private history: SeedOptions["history"];
  private context?: RuntimeContextUsage;
  private starting?: { cancelled: boolean };
  private closed = false;
  private sessionAnnounced = false;
  private active?: {
    id: string;
    input: RuntimeTurnInput;
    updates: boolean;
    cancelled: boolean;
    result?: Promise<boolean>;
    tools: Map<string, boolean>;
  };

  static async open(bin: string, options: OpenRuntimeSessionOptions): Promise<AntigravitySession> {
    options.signal.throwIfAborted();
    options.assertRuntimeCurrent?.();
    if (options.transcriptFork || options.fileCheckpointTracking || (options.speed && options.speed !== "standard")) {
      throw new Error("Antigravity does not support the requested native session controls");
    }
    if (options.capabilityRestrictions?.filesystemWriteRestricted || options.capabilityRestrictions?.restrictedConnectorNames.length ||
        options.capabilityRestrictions?.restrictedCapabilityIds.length ||
        options.connectedToolApprovals?.length || options.dynamicTools?.length) {
      throw new Error("Antigravity cannot enforce the requested scoped tool contract");
    }
    // Stock agy can act on inherited native grants without issuing an ACP callback.
    if (options.providerRun) {
      throw new Error("Antigravity managed Runs require a verified native permission and MCP boundary");
    }
    if (options.expectedBillingMode) {
      throw new Error("Antigravity ACP does not verify the selected billing mode");
    }
    const environment = antigravityRuntimeEnvironment(options.environment);
    const session = new AntigravitySession(bin, options, environment);
    try {
      await session.initialize();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  private constructor(bin: string, private readonly options: OpenRuntimeSessionOptions, environment: NodeJS.ProcessEnv) {
    this.history = options.resumeSessionId ? [] : options.history;
    this.rpc = new JsonRpcProcess({
      bin, args: ["acp"], protocolVersion: "2.0", cwd: options.cwd, environment, signal: options.signal,
      onRuntimeSpawned: options.onRuntimeSpawned,
      onRuntimeRootExit: detail => {
        options.onRuntimeRootExit(detail);
        if (!this.active) this.events.end();
      },
      onNotification: notification => {
        this.update(notification);
        return false;
      },
      handleServerRequest: async (_id, method) => {
        if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
        throw new Error("Antigravity requested an unsupported client capability");
      },
    });
  }

  get processIdentity() { return this.rpc.processIdentity; }
  isAlive() { return !this.closed && this.rpc.isAlive(); }
  close(): Promise<void> {
    this.closed = true;
    this.events.end();
    return this.rpc.close();
  }

  async initialize(): Promise<void> {
    const result = await initializeAcp(this.rpc);
    const capabilities = object(result.agentCapabilities);
    const sessionCapabilities = object(capabilities?.sessionCapabilities);
    this.imageInput = object(capabilities?.promptCapabilities)?.image === true;
    const version = object(result.agentInfo)?.version;
    if (identity(version)) this.cliVersion = version;

    const resume = this.options.resumeSessionId;
    if (resume !== undefined && !identity(resume)) throw new Error("Invalid Antigravity resume session identity");
    const method = resume === undefined ? "session/new" :
      object(sessionCapabilities?.resume) ? "session/resume" :
      capabilities?.loadSession === true ? "session/load" : undefined;
    if (!method) throw new Error("Antigravity does not advertise exact session resume");
    const params: RecordValue = { cwd: this.options.cwd, mcpServers: [] };
    if (this.options.systemPrompt) {
      const vendor = object(object(capabilities?._meta)?.antigravity);
      if (object(sessionCapabilities?.systemPrompt)) {
        params.systemPrompt = { mode: "append", content: [{ type: "text", text: this.options.systemPrompt }] };
      } else if (version === "1.6.0" && object(vendor?.systemPrompt)?.append === true) {
        // Retained context can repeat a marker even if resume ignores the append.
        if (method !== "session/new") throw new Error("Antigravity vendor system prompt is unverified for reattachment");
        params._meta = { antigravity: { systemPrompt: { append: this.options.systemPrompt } } };
      } else {
        throw new Error("Antigravity does not advertise a trusted system prompt channel");
      }
    }
    if (resume) params.sessionId = resume;
    this.options.signal.throwIfAborted();
    this.options.assertRuntimeCurrent?.();
    // ACP load replays history before its reply. Updates are discarded until the
    // first live prompt, including setup and any load notifications in that window.
    const session = object(await this.rpc.request(method, params));
    const sessionId = resume ?? session?.sessionId;
    if (!session || !identity(sessionId) || (resume && session.sessionId !== undefined && session.sessionId !== resume)) {
      throw new Error("Antigravity did not return the requested session");
    }
    this.engineAgentId = sessionId;
    this.config = configOptions(session.configOptions);
    await this.configure(this.options.model, this.options.effort);
    this.options.signal.throwIfAborted();
    this.options.assertRuntimeCurrent?.();
  }

  models(): EngineModelOption[] {
    const model = this.config.find(option => option.id === "model");
    const effort = this.config.find(option => option.id === "thought_level");
    return model?.options.map(option => ({
      ...option, kind: "exact", source: "provider-probe", isDefault: option.id === model.currentValue,
      ...(option.id === model.currentValue && effort ? { efforts: effort.options, defaultEffort: effort.currentValue } : {}),
    })) ?? [];
  }

  private async configure(model?: string, effort?: string): Promise<void> {
    for (const [configId, value] of [["model", model], ["thought_level", effort]]) {
      if (value === undefined) continue;
      const setting = this.config.find(option => option.id === configId);
      if (!setting?.options.some(option => option.id === value)) {
        throw new Error(`Antigravity did not advertise the requested ${configId}`);
      }
      if (setting.currentValue === value) continue;
      const response = object(await this.rpc.request("session/set_config_option", {
        sessionId: this.engineAgentId, configId, value,
      }));
      const config = configOptions(response?.configOptions);
      if (config.find(option => option.id === configId)?.currentValue !== value) {
        throw new Error(`Antigravity did not confirm the requested ${configId}`);
      }
      this.config = config;
    }
  }

  async startTurn(input: RuntimeTurnInput): Promise<{ turnId: string }> {
    if (!this.isAlive() || this.active || this.starting) throw new Error("Antigravity requires an idle, live session");
    if (input.nativeAction || input.requireVerifiedInput || (input.speed && input.speed !== "standard")) {
      throw new Error("Antigravity does not support the requested native turn controls");
    }
    const starting = { cancelled: false };
    this.starting = starting;
    try {
      input.assertCurrent?.();
      await this.configure(input.model, input.effort);
      const prompt = acpTurnContent(input, renderSeedPrompt(this.history, input.prompt), this.imageInput);
      this.options.signal.throwIfAborted();
      if (starting.cancelled || !this.isAlive()) throw new Error("Antigravity turn stopped before submission");
      input.assertCurrent?.();
      input.beforeSubmit?.();
      const turn = { id: randomUUID(), input, updates: true, cancelled: false, tools: new Map<string, boolean>() };
      this.active = turn;
      this.history = [];
      this.active.result = this.rpc.request("session/prompt", {
        sessionId: this.engineAgentId, prompt,
      }, null, () => { turn.updates = false; }).then(
        result => this.finishTurn(turn, object(result)), () => this.finishTurn(turn),
      );
      return { turnId: turn.id };
    } finally {
      this.starting = undefined;
    }
  }

  private finishTurn(turn: NonNullable<AntigravitySession["active"]>, result?: RecordValue): boolean {
    if (this.active !== turn) return false;
    this.active = undefined;
    if (this.closed) return false;
    const reason = result?.stopReason;
    let terminal: AgentEvent;
    if (reason === "cancelled") {
      terminal = { type: "error", terminalStatus: "interrupted", message: "Antigravity confirmed cancellation" };
    } else if (turn.cancelled || (reason !== "end_turn" && reason !== "max_tokens" && reason !== "max_turn_requests" && reason !== "refusal")) {
      terminal = { type: "error", terminalStatus: "unknown", message: "Antigravity did not confirm the turn outcome" };
      void this.closeAfterTerminal(terminal);
      return false;
    } else {
      try {
        turn.input.assertCurrent?.();
        turn.input.onVerifiedInput?.();
      } catch {
        void this.closeAfterTerminal({ type: "error", terminalStatus: "unknown", message: "Antigravity turn acknowledgement lost its Run authority" });
        return false;
      }
      terminal = reason === "end_turn" ? { type: "turn_done" } :
        { type: "error", terminalStatus: "failed", message: `Antigravity stopped the turn: ${reason}` };
    }
    if (reason === "cancelled") this.events.push(terminal);
    else this.emitLiveEvent(terminal);
    return reason === "cancelled";
  }

  private async closeAfterTerminal(terminal: AgentEvent): Promise<void> {
    this.events.push(terminal);
    try { await this.close(); } catch { /* host retains exact teardown authority */ }
  }

  async steer(): Promise<RuntimeSteerResult> {
    return { status: "unsupported", reason: "Antigravity ACP does not provide a separate verified steering receipt" };
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!turn) {
      if (this.starting) this.starting.cancelled = true;
      return;
    }
    if (!turn.cancelled) {
      turn.cancelled = true;
      this.rpc.notify("session/cancel", { sessionId: this.engineAgentId });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const confirmed = await Promise.race([
        turn.result,
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 3_000); }),
      ]);
      if (confirmed) return;
      if (this.active === turn) {
        this.active = undefined;
        this.events.push({ type: "error", terminalStatus: "unknown", message: "Antigravity cancellation was not confirmed" });
      }
      await this.close();
      throw new Error("Antigravity cancellation was not confirmed");
    } finally { clearTimeout(timer); }
  }

  contextUsage() { return this.context; }

  private emitLiveEvent(event: AgentEvent): void {
    // Session setup is not evidence that the current prompt was accepted.
    if (!this.sessionAnnounced) {
      this.sessionAnnounced = true;
      this.events.push({ type: "session", sessionId: this.engineAgentId });
    }
    this.events.push(event);
  }

  private update(notification: JsonRpcNotification): void {
    const params = object(notification.params);
    const update = object(params?.update);
    const turn = this.active;
    if (notification.method !== "session/update" || params?.sessionId !== this.engineAgentId || !update) return;
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.config = configOptions(update.configOptions);
      this.options.onCapabilitiesChanged?.();
    }
    if (!turn?.updates || turn.cancelled) return;
    const providerTurnId = turn.id;
    const content = object(update.content);
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          this.emitLiveEvent(update.sessionUpdate === "agent_thought_chunk"
            ? { type: "reasoning", delta: content.text }
            : { type: "text", delta: content.text });
        }
        break;
      case "tool_call":
      case "tool_call_update": {
        const id = update.toolCallId;
        if (!identity(id)) break;
        if (update.sessionUpdate === "tool_call" && !turn.tools.has(id)) {
          turn.tools.set(id, false);
          this.emitLiveEvent({
            type: "tool_call", providerTurnId, id, name: identity(update.title) ? update.title : "Antigravity tool",
            input: update.rawInput ?? {},
          });
        }
        if ((update.status === "completed" || update.status === "failed") && turn.tools.get(id) !== true) {
          turn.tools.set(id, true);
          this.emitLiveEvent({
            type: "tool_result", providerTurnId, id, output: identity(update.title) ? update.title : update.status,
            isError: update.status === "failed",
          });
        }
        break;
      }
      case "usage_update":
        if (count(update.used) && count(update.size) && update.size > 0 && update.used <= update.size) {
          this.context = { usedTokens: update.used, windowTokens: update.size, providerSessionGeneration: this.engineAgentId };
          this.emitLiveEvent({
            type: "context_usage", ...this.context,
            providerSessionId: this.engineAgentId, providerSessionGeneration: this.engineAgentId,
          });
        }
        break;
    }
  }
}
