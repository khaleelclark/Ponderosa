import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { CAPABILITY_IDS, parseConnectorCapabilityId } from "@ponderosa/core";
import type {
  AgentEvent, OpenRuntimeSessionOptions, RuntimeProcessHandle, RuntimeSession, RuntimeSteerResult, RuntimeTurnInput,
} from "@ponderosa/core";
import { spawnContainedCli } from "./contained-spawn.js";
import { AsyncQueue } from "./json-rpc-process.js";
import { LineBuffer } from "./jsonl.js";
import { runtimeProcessHandle } from "./process-termination.js";
import { antigravityRuntimeEnvironment } from "./runtime-environment.js";
import { renderSeedPrompt } from "./seed-history.js";

type NativeRecord = Record<string, unknown>;
function record(value: unknown): NativeRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as NativeRecord : undefined;
}

interface FreshTurnLifetime {
  openAfterOrderedInput(): void;
  revoke(): void;
}

export interface AntigravityHeadlessCheckpoint {
  sessionId: string;
  nextStep: number;
  completedTurns: number;
  inputStep: number;
  inputMessageId: string;
}

interface StagedRun {
  agent: string;
  lifetime: FreshTurnLifetime;
  settings: {
    agentMode?: "";
    toolPermission?: "request-review";
    allowNonWorkspaceAccess?: false;
    permissions: { allow: string[]; ask: string[]; deny: string[] };
  };
  checkpoint?: AntigravityHeadlessCheckpoint;
  assertSubmission(inputMessageId: string, content: string): void;
  verifyFreshConversation?(sessionId: string): void;
  onDrained(checkpoint?: AntigravityHeadlessCheckpoint): void | Promise<void>;
}

const stagedSessions = new WeakSet<object>();
const nativeSessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const startupTimeoutMs = 20_000;
const acceptedTurnTimeoutMs = 5 * 60_000;
const rootOutputDrainMs = 1_000;
const turnOutputLimit = 4 * 1024 * 1024;
const lockedSettings = {
  permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] },
};

const stagedCapabilityIds = new Set<string>(Object.values(CAPABILITY_IDS));

function stagedNativeDenies(restrictions: OpenRuntimeSessionOptions["capabilityRestrictions"]): string[] {
  const denies = ["read_url(*)", "execute_url(*)", "command(*)", "write_file(*)"];
  if (!restrictions) return denies;
  const { restrictedCapabilityIds, restrictedConnectorNames } = restrictions;
  if (restrictedCapabilityIds.some(id => !stagedCapabilityIds.has(id) && !parseConnectorCapabilityId(id))) {
    throw new Error("Antigravity staged Run cannot enforce a requested capability restriction");
  }
  const connectors = new Set(restrictedConnectorNames);
  for (const id of restrictedCapabilityIds) {
    const connector = parseConnectorCapabilityId(id);
    if (connector?.engineId === "antigravity") connectors.add(connector.connectorName);
  }
  for (const name of connectors) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(name)) {
      throw new Error("Antigravity staged Run cannot enforce a requested connector restriction");
    }
    denies.push(`mcp(${name}/*)`);
  }
  return denies;
}

/** Staged headless transport. Default registration stays on the gated ACP adapter. */
export class AntigravityHeadlessSession implements RuntimeSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private readonly lines = new LineBuffer();
  private readonly handle: RuntimeProcessHandle;
  private readonly child: ChildProcess;
  private readonly capture: string;
  engineAgentId = "";
  readonly processIdentity: RuntimeProcessHandle["processIdentity"];
  private step = -1;
  private turns = 0;
  private closed = false;
  private freshOnly = false;
  private rootDrain?: Promise<void>;
  private transportClose?: Promise<void>;
  private finishRootDrain?: () => void;
  private initialized = false;
  private stagedInit?: (ready: boolean) => void;
  private cleanRootExit = false;
  private lastStepTerminal = false;
  private terminalCheckpoint?: AntigravityHeadlessCheckpoint;
  private terminalExit?: Promise<void>;
  private finishTerminalExit?: () => void;
  private active?: {
    id: string;
    input: RuntimeTurnInput;
    inputStep?: number;
    outputBytes: number;
    lifetime?: FreshTurnLifetime;
    timeout?: ReturnType<typeof setTimeout>;
  };

  static open(bin: string, options: OpenRuntimeSessionOptions): AntigravityHeadlessSession {
    // Submitting a Run would require enforcement on the exact native launch
    // and an exact per-turn broker. This transport never asserts either.
    if (options.providerRun || options.handleDynamicToolCall || options.dynamicTools?.length ||
        options.connectedToolApprovals?.length || options.capabilityRestrictions?.restrictedCapabilityIds.length ||
        options.capabilityRestrictions?.restrictedConnectorNames.length || options.capabilityRestrictions?.filesystemWriteRestricted ||
        options.resumeSessionId || options.systemPrompt || options.expectedBillingMode || options.model || options.effort || options.history.length ||
        options.transcriptFork || options.fileCheckpointTracking || (options.speed && options.speed !== "standard")) {
      throw new Error("Antigravity headless cannot attest the requested native session contract");
    }
    return new AntigravityHeadlessSession(bin, options);
  }

  // The caller owns the staged workspace and the effective native policy.
  // Default adapter registration continues to refuse managed headless Runs.
  static openStagedRun(bin: string, options: OpenRuntimeSessionOptions, staged: StagedRun): AntigravityHeadlessSession {
    const checkpoint = staged.checkpoint;
    if (!options.providerRun || options.resumeSessionId !== checkpoint?.sessionId ||
        (checkpoint && (!nativeSessionId.test(checkpoint.sessionId) ||
          !Number.isSafeInteger(checkpoint.nextStep) || checkpoint.nextStep < 1 ||
          !Number.isSafeInteger(checkpoint.completedTurns) || checkpoint.completedTurns < 1 ||
          !Number.isSafeInteger(checkpoint.inputStep) || checkpoint.inputStep < 0 ||
          checkpoint.inputStep >= checkpoint.nextStep || !checkpoint.inputMessageId)) ||
        (checkpoint && options.history.length > 0) || options.expectedBillingMode ||
        (options.model !== undefined && !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(options.model)) ||
        (options.effort !== undefined && !/^(low|medium|high|xhigh|max)$/u.test(options.effort)) ||
        options.fileCheckpointTracking || options.transcriptFork || options.connectedToolApprovals?.length ||
        (options.speed && options.speed !== "standard")) {
      throw new Error("Antigravity staged Run cannot satisfy the requested session contract");
    }
    const { permissions } = staged.settings;
    const deny = [...new Set([...permissions.deny, ...stagedNativeDenies(options.capabilityRestrictions)])];
    const session = new AntigravityHeadlessSession(bin, options, {
      ...staged,
      settings: {
        agentMode: "", toolPermission: "request-review", allowNonWorkspaceAccess: false,
        permissions: { ...permissions, deny },
      },
    });
    stagedSessions.add(session);
    return session;
  }

  static isStagedRun(value: object): boolean {
    return stagedSessions.has(value);
  }

  private constructor(bin: string, private readonly options: OpenRuntimeSessionOptions, private readonly staged?: StagedRun) {
    if (!isAbsolute(bin) || !isAbsolute(options.cwd) || realpathSync(options.cwd) !== options.cwd) {
      throw new Error("Antigravity headless requires exact absolute executable and workspace paths");
    }
    const checkpoint = staged?.checkpoint;
    if (checkpoint) {
      this.engineAgentId = checkpoint.sessionId;
      this.step = checkpoint.nextStep - 1;
      this.turns = checkpoint.completedTurns;
    }
    const env = antigravityRuntimeEnvironment(options.environment);
    if (Object.entries(env).some(([key, value]) => value &&
        /^(?:GOOGLE_API_KEY|GEMINI_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|AGY_ADC_AUTH|AGY_HOME|GEMINI_CLI_HOME)$/iu.test(key))) {
      throw new Error("Antigravity headless requires native sign-in with the default profile");
    }
    this.capture = mkdtempSync(join(tmpdir(), "ponderosa-agy-headless-"));
    let contained;
    try {
      contained = spawnContainedCli({
        bin, cwd: options.cwd,
        args: ["--no-server", "--sandbox", "--disable-slash-commands",
          "--log-file", join(this.capture, "native.log"), "--settings", JSON.stringify(staged?.settings ?? lockedSettings),
          "--input-format", "stream-json", "--output-format", "stream-json",
          ...(staged ? ["--agent", staged.agent] : []),
          ...(checkpoint ? ["--conversation", checkpoint.sessionId] : []),
          ...(staged && options.model ? ["--model", options.model] : []),
          ...(staged && options.effort ? ["--effort", options.effort] : [])],
        env, stdin: "pipe",
        beforeRuntimeSpawn: () => {
          options.signal.throwIfAborted();
          options.assertRuntimeCurrent?.();
        },
      });
    } catch (error) {
      rmSync(this.capture, { recursive: true, force: true });
      throw error;
    }

    this.child = contained.child;
    this.handle = runtimeProcessHandle(this.child, { label: "Antigravity headless", termGraceMs: 1_000 }, contained.authority);
    this.processIdentity = this.handle.processIdentity;
    this.child.stderr?.resume();
    this.child.stdout?.on("data", (chunk: Buffer) => this.consume(chunk));
    this.child.stdout?.on("error", () => this.fail("Antigravity headless output transport failed"));
    this.child.stdin?.on("error", () => {
      if (!this.rootDrain) this.fail("Antigravity headless input transport failed");
    });
    const rootExit = (exitCode?: number | null, signal?: string | null) => {
      if (this.closed || this.rootDrain) return;
      this.cleanRootExit = exitCode === 0 && !signal;
      this.finishTerminalExit?.();
      const stdout = this.child.stdout;
      this.rootDrain = new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          stdout?.off("end", finish);
          this.finishRootDrain = undefined;
          resolve();
        };
        const timer = setTimeout(finish, rootOutputDrainMs);
        this.finishRootDrain = finish;
        stdout?.once("end", finish);
        if (!stdout || stdout.readableEnded) finish();
      });
      // Host teardown can start immediately. Retain only the bounded output drain.
      this.revokeTurnLifetime();
      this.staged?.lifetime.revoke();
      try {
        options.onRuntimeRootExit({ exitCode, signal, outputDraining: true });
      } finally {
        void this.close().catch(() => undefined);
      }
    };
    this.child.once("error", () => rootExit());
    this.child.once("exit", rootExit);
    options.signal.addEventListener("abort", this.abort, { once: true });
    try {
      options.onRuntimeSpawned(this);
    } catch (error) {
      void this.close().catch(() => undefined);
      throw error;
    }
  }

  private readonly abort = () => { void this.interrupt().catch(() => undefined); };

  isAlive() { return this.handle.isAlive(); }

  async close(): Promise<void> {
    if (this.terminalExit) await this.terminalExit;
    if (this.rootDrain) {
      await this.rootDrain;
      if (this.active) {
        this.events.push({ type: "error", terminalStatus: "unknown",
          message: "Antigravity headless exited before its outcome was confirmed" });
      }
    }
    await this.closeTransport();
  }

  private closeTransport(): Promise<void> {
    return this.transportClose ??= this.drainTransport().catch(error => {
      this.transportClose = undefined;
      throw error;
    });
  }

  private async drainTransport(): Promise<void> {
    this.closed = true;
    this.stagedInit?.(false);
    this.clearTurn();
    this.staged?.lifetime.revoke();
    this.finishTerminalExit?.();
    this.events.end();
    this.finishRootDrain?.();
    this.child.stdout?.destroy();
    this.options.signal.removeEventListener("abort", this.abort);
    await this.handle.close();
    rmSync(this.capture, { recursive: true, force: true });
    await this.staged?.onDrained(this.cleanRootExit && !this.options.signal.aborted ? this.terminalCheckpoint : undefined);
  }

  async startFreshTurn(input: RuntimeTurnInput, lifetime: FreshTurnLifetime): Promise<{ turnId: string }> {
    try {
      return await this.submit(input, lifetime);
    } catch (error) {
      lifetime.revoke();
      await this.close();
      throw error;
    }
  }

  async startTurn(input: RuntimeTurnInput): Promise<{ turnId: string }> {
    if (!this.staged) return this.submit(input);
    if (!this.initialized && !this.closed && !this.rootDrain && !this.stagedInit) {
      const ready = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => this.stagedInit?.(false), startupTimeoutMs);
        this.stagedInit = value => {
          this.stagedInit = undefined;
          clearTimeout(timer);
          resolve(value);
        };
      });
      if (!ready) {
        await this.close();
        throw new Error("Antigravity did not confirm the staged working directory");
      }
    }
    if (!this.initialized) throw new Error("Antigravity staged setup is unavailable");
    return this.startFreshTurn(input, this.staged.lifetime);
  }

  private async submit(input: RuntimeTurnInput, lifetime?: FreshTurnLifetime): Promise<{ turnId: string }> {
    if (this.freshOnly || (lifetime && !this.staged && this.turns !== 0) || this.closed || this.rootDrain || this.active || !this.child.stdin?.writable) {
      throw new Error("Antigravity headless requires an idle, live process");
    }
    if ((this.staged && !input.clientMessageId) || input.requireVerifiedInput || input.nativeAction || input.inputFiles?.length ||
        (input.speed && input.speed !== "standard") ||
        (this.staged ? input.model !== this.options.model || input.effort !== this.options.effort : input.model || input.effort)) {
      throw new Error("Antigravity headless does not support the requested native turn controls");
    }

    const content = this.staged && !this.staged.checkpoint ? renderSeedPrompt(this.options.history, input.prompt) : input.prompt;
    const frame = JSON.stringify({ event: "user", message: { content } }) + "\n";
    if (Buffer.byteLength(frame) > turnOutputLimit) throw new Error("Antigravity headless input is too large");
    this.options.signal.throwIfAborted();
    input.assertCurrent?.();
    this.staged?.assertSubmission(input.clientMessageId!, content);
    input.beforeSubmit?.();
    const turn = { id: randomUUID(), input, outputBytes: 0, lifetime,
      timeout: setTimeout(() => this.fail("Antigravity headless did not observe native input"), startupTimeoutMs) };
    this.active = turn;
    this.freshOnly = !!lifetime;
    try {
      this.child.stdin.write(frame);
    } catch (error) {
      this.fail("Antigravity headless input transport failed");
      throw error;
    }
    return { turnId: turn.id };
  }

  async steer(): Promise<RuntimeSteerResult> {
    return { status: "unsupported", reason: "Antigravity headless accepts serial turns only" };
  }

  async interrupt(): Promise<void> {
    this.terminalCheckpoint = undefined;
    if (this.active) {
      this.events.push({ type: "error", terminalStatus: "unknown",
        message: "Antigravity headless was stopped without a native cancellation receipt" });
    }
    await this.closeTransport();
  }

  private revokeTurnLifetime(): void {
    const turn = this.active;
    if (turn?.lifetime) {
      const lifetime = turn.lifetime;
      turn.lifetime = undefined;
      lifetime.revoke();
    }
  }

  private clearTurn(): void {
    clearTimeout(this.active?.timeout);
    this.revokeTurnLifetime();
    this.active = undefined;
  }

  private fail(message: string): void {
    if (this.closed) return;
    this.terminalCheckpoint = undefined;
    this.events.push({ type: "error", terminalStatus: "unknown", message });
    void this.closeTransport().catch(() => undefined);
  }

  private consume(chunk: Buffer): void {
    if (this.closed) return;
    try {
      for (const line of this.lines.push(chunk)) {
        if (this.closed) break;
        if (!line.trim()) continue;
        if (this.active) {
          this.active.outputBytes += Buffer.byteLength(line);
          if (this.active.outputBytes > turnOutputLimit) throw new Error("Turn exceeds its output budget");
        }
        this.update(record(JSON.parse(line)));
      }
    } catch {
      this.fail("Antigravity headless output was invalid");
    }
  }

  private update(value: NativeRecord | undefined): void {
    if (value?.event === "init") {
      const init = record(value.init);
      const id = value.conversation_id ?? init?.conversation_id;
      if (this.initialized || init?.cwd !== this.options.cwd ||
          (this.staged && (init.permission_mode !== "request-review" || init.agent !== this.staged.agent ||
            (this.options.model !== undefined && init.model !== undefined && init.model !== this.options.model))) || (!this.staged &&
          (typeof id !== "string" || !id.trim() || id.length > 128)) ||
          (this.staged && id !== undefined && (typeof id !== "string" || !nativeSessionId.test(id) ||
            (this.engineAgentId && this.engineAgentId !== id)))) {
        throw new Error("Unverified conversation setup");
      }
      this.initialized = true;
      if (typeof id === "string") this.engineAgentId = id;
      this.stagedInit?.(true);
      return;
    }
    const turn = this.active;
    if (!turn) {
      if ((value?.event === "result" && (this.staged || record(value.result)?.status === "ERROR")) ||
          (this.staged && value?.event === "step_update")) {
        throw new Error("Headless process reported an idle failure");
      }
      return;
    }
    turn.input.assertCurrent?.();
    if (value?.event === "step_update") {
      const step = record(value.step_update);
      const index = step?.step_index;
      const id = step?.conversation_id;
      if (this.staged && this.initialized && !this.engineAgentId && step?.step_type === "user_input" &&
          typeof id === "string" && nativeSessionId.test(id)) this.engineAgentId = id;
      if (!step || !this.initialized || !this.engineAgentId || id !== this.engineAgentId ||
          typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
        throw new Error("Unverified conversation activity");
      }
      if (step.step_type === "tool" && (!this.staged || turn.inputStep === undefined)) {
        throw new Error("Unexpected headless tool activity");
      }
      if (step.step_type === "user_input") {
        if (index <= this.step && !this.staged) return;
        if (turn.inputStep !== undefined || step.state !== "DONE" ||
            (this.freshOnly && index !== (this.staged?.checkpoint?.nextStep ?? 0))) throw new Error("Ambiguous user input");
        this.step = index;
        turn.inputStep = index;
        clearTimeout(turn.timeout);
        turn.timeout = setTimeout(() => this.fail("Antigravity headless timed out after native input"), acceptedTurnTimeoutMs);
        this.lastStepTerminal = true;
        this.staged?.verifyFreshConversation?.(this.engineAgentId);
        if (this.staged && turn.lifetime) turn.input.onVerifiedInput?.();
        turn.lifetime?.openAfterOrderedInput();
      } else if (turn.inputStep !== undefined && index > turn.inputStep && index >= this.step) {
        if (this.staged && index > this.step + 1) throw new Error("Missing headless conversation step");
        this.step = index;
        this.lastStepTerminal = step.state === "DONE" || step.state === "ERROR";
        if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
          this.events.push({ type: "text", delta: step.text_delta });
        }
      } else if (this.staged) {
        throw new Error("Unexpected replay or out-of-order activity");
      }
      return;
    }
    if (value?.event !== "result") throw new Error("Unknown headless record");
    const result = record(value.result);
    if (!this.engineAgentId || result?.conversation_id !== this.engineAgentId) throw new Error("Foreign conversation receipt");
    if (!this.staged && result.status === "SUCCESS" && typeof result.num_turns === "number" && result.num_turns <= this.turns) return;
    if (turn.inputStep === undefined || result.num_turns !== this.turns + 1 || result.status !== "SUCCESS" ||
        typeof result.response !== "string") {
      throw new Error("Unconfirmed turn result");
    }
    // The terminal receipt qualifies ordinary serial input only. Guarded
    // handoffs would need a provider acknowledgement of the exact input.
    this.clearTurn();
    if (!this.staged) turn.input.onVerifiedInput?.();
    this.turns++;
    if (this.staged && this.lastStepTerminal) {
      this.terminalCheckpoint = { sessionId: this.engineAgentId, nextStep: this.step + 1, completedTurns: this.turns,
        inputStep: turn.inputStep, inputMessageId: turn.input.clientMessageId! };
    }
    if (this.turns === 1 || this.staged) this.events.push({ type: "session", sessionId: this.engineAgentId });
    this.events.push({ type: "response_text", providerTurnId: turn.id, itemId: turn.id,
      kind: "complete", phase: "final_answer", text: result.response });
    this.events.push({ type: "turn_done" });
    if (this.staged && !this.rootDrain) {
      // EOF lets the native client finish persisting the checkpoint.
      this.terminalExit = new Promise<void>(resolve => {
        const timer = setTimeout(() => this.finishTerminalExit?.(), 5_000);
        this.finishTerminalExit = () => {
          clearTimeout(timer);
          this.finishTerminalExit = undefined;
          resolve();
        };
      });
      this.child.stdin?.end();
      void this.close().catch(() => undefined);
    }
  }
}
