import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, ComputerUseApp, ComputerUseInput, ComputerUseSession } from "@ponderosa/core";

export interface ComputerUseDesktop {
  width: number;
  height: number;
  mode?: ComputerUseSession["mode"];
  frame(signal: AbortSignal): Promise<Buffer>;
  input(input: ComputerUseInput, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
  lost?: AbortSignal;
}

export interface DesktopLaunch {
  app: ComputerUseApp;
  sessionId: string;
  signal: AbortSignal;
  // The driver fences input locally before reporting an intervention.
  onOperatorInput(): void;
  onScreenChange(): void;
}

interface DesktopOwner {
  // The Run object is never used as serialized authority.
  run: { runId: string };
  agentName: string;
  signal: AbortSignal;
  authorized(app: ComputerUseApp): boolean;
  report?(phase: Extract<AgentEvent, { type: "computer_use_control" }>["phase"], app: ComputerUseApp): void;
}

interface Session {
  id: string;
  app: ComputerUseApp;
  owner: DesktopOwner;
  started: Promise<ComputerUseDesktop>;
  desktop?: ComputerUseDesktop;
  controller: AbortController;
  operation?: { human: boolean; controller: AbortController; done: Promise<unknown> };
  closing?: Promise<void>;
  cleanupFailed?: boolean;
  retryStartupCleanup?: () => Promise<void>;
  capture?: { revision: number; done: Promise<Buffer> };
  revision: number;
  observation?: number;
  humanUntil: number;
  humanActions: number;
  observedHumanActions: number;
  waitingForOperator?: boolean;
  cursor?: { x: number; y: number };
}

export class ComputerUseError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

// Only a driver that can prove no input was applied may use this error.
export class ComputerUseInputRefusal extends ComputerUseError {}

const humanQuietMs = 1800;
const maxFrameBytes = 4 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function lost(): ComputerUseError {
  return new ComputerUseError(409, "desktop_lost", "This desktop is no longer available.");
}

export function parseComputerInput(value: unknown, width: number, height: number, app?: ComputerUseApp): ComputerUseInput {
  const obj = value as Partial<Record<"kind" | "x" | "y" | "toX" | "toY" | "dx" | "dy" | "key" | "text", unknown>> | null;
  function within(value: unknown, limit: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < limit;
  }
  if (obj && within(obj.x, width) && within(obj.y, height)) {
    const { kind, x, y } = obj;
    if (kind === "click" || kind === "move") return { kind, x, y };
    if (app === "desktop") {
      if (kind === "right_click" || kind === "double_click") return { kind, x, y };
      if (kind === "drag" && within(obj.toX, width) && within(obj.toY, height)) {
        return { kind, x, y, toX: obj.toX, toY: obj.toY };
      }
      if (kind === "scroll" && typeof obj.dx === "number" && typeof obj.dy === "number" &&
          within(obj.dx + 1200, 2401) && within(obj.dy + 1200, 2401) && (obj.dx !== 0 || obj.dy !== 0)) {
        return { kind, x, y, dx: obj.dx, dy: obj.dy };
      }
    }
  }
  if (obj?.kind === "key" && typeof obj.key === "string" && /^(?:(?:Control|Ctrl|Alt|Shift|Super|control|ctrl|alt|shift|super)\+){0,3}[A-Za-z0-9_]{1,24}$/u.test(obj.key)) {
    return { kind: "key", key: obj.key };
  }
  if (obj?.kind === "type" && typeof obj.text === "string" && obj.text.length > 0 &&
      Buffer.byteLength(obj.text) <= 1024 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(obj.text)) {
    return { kind: "type", text: obj.text };
  }
  throw new ComputerUseError(400, "invalid_input", "Use a supported key, bounded text, or a position within the current screen.");
}

// A single private desktop seat per Engine. Cancellation invalidates observations
// immediately and cleanup retains the seat until process exit is confirmed.
export class ComputerUseSessions {
  private current?: Session;
  private readonly stopped = new WeakSet<object>();

  constructor(
    private readonly launch: (options: DesktopLaunch) => Promise<ComputerUseDesktop>,
    private readonly reportCleanupFailure: () => void,
  ) {}

  status(): ComputerUseSession | undefined {
    const session = this.current;
    if (!session?.desktop) return undefined;
    if (!session.owner.authorized(session.app)) this.invalidate(session);
    if (session.controller.signal.aborted) return undefined;
    return this.dto(session);
  }

  authorityStatus(): { active: boolean; closing: boolean; failed: boolean } {
    return {
      active: Boolean(this.current),
      closing: this.current?.controller.signal.aborted ?? false,
      failed: this.current?.cleanupFailed ?? false,
    };
  }

  private dto(session: Session): ComputerUseSession {
    const { id, app, revision, cursor, owner, desktop } = session;
    return {
      id, app, revision, cursor, mode: desktop!.mode ?? "separate",
      width: desktop!.width, height: desktop!.height,
      agentName: owner.agentName,
      humanActive: Boolean(session.operation?.human || session.humanUntil > Date.now()),
      stopped: session.controller.signal.aborted,
    };
  }

  async open(owner: DesktopOwner, app: ComputerUseApp, launch = this.launch): Promise<ComputerUseSession> {
    if (this.stopped.has(owner.run)) throw new ComputerUseError(409, "desktop_stopped", "The operator stopped control for this Run.");
    if (!owner.authorized(app) || owner.signal.aborted) throw new ComputerUseError(403, "desktop_restricted", "Desktop access is restricted for this Run.");
    if (this.current) {
      const session = this.current;
      if (session.owner.run !== owner.run || session.app !== app || session.closing) {
        throw new ComputerUseError(409, "desktop_busy", "The Engine desktop is already in use or closing.");
      }
      await session.started;
      this.assertCurrent(session);
      return this.dto(session);
    }
    const controller = new AbortController();
    const sessionId = randomUUID();
    const started = Promise.resolve().then(
      () => launch({ app, sessionId, signal: controller.signal, onOperatorInput: () => {
        if (this.current !== session || controller.signal.aborted) return;
        session.revision++;
        session.observation = undefined;
        session.operation?.controller.abort();
        this.recordOperatorInput(session);
      }, onScreenChange: () => {
        if (this.current !== session || controller.signal.aborted) return;
        session.revision++;
        session.observation = undefined;
      } }),
    ).catch((error: unknown) => {
      if (error && typeof error === "object" && "retryCleanup" in error && typeof error.retryCleanup === "function") {
        session.retryStartupCleanup = error.retryCleanup as () => Promise<void>;
        session.cleanupFailed = true;
      }
      throw error;
    });
    const session: Session = {
      id: sessionId, app, owner, started, controller, revision: 1, humanUntil: 0,
      humanActions: 0, observedHumanActions: 0,
    };
    this.current = session;
    const abort = () => this.invalidate(session);
    owner.signal.addEventListener("abort", abort, { once: true });
    controller.signal.addEventListener("abort", () => owner.signal.removeEventListener("abort", abort), { once: true });
    try {
      session.desktop = await started;
      session.desktop.lost?.addEventListener("abort", abort, { once: true, signal: controller.signal });
      this.assertCurrent(session);
      owner.report?.("opened", app);
      return this.dto(session);
    } catch (error) {
      // The driver's launch contract requires reaping partial startups before
      // rejecting. A started desktop still needs confirmed cleanup.
      if (!session.desktop && this.current === session && !session.closing && !session.retryStartupCleanup) {
        controller.abort();
        this.current = undefined;
      } else this.invalidate(session);
      if (error instanceof ComputerUseError) throw error;
      throw new ComputerUseError(503, "desktop_unavailable", "The desktop could not be started. Check the host and try again.");
    }
  }

  byAgent(run: object): Session {
    const session = this.current;
    if (!session || session.owner.run !== run) throw lost();
    this.assertCurrent(session);
    return session;
  }

  byOperator(id: unknown): Session {
    const session = this.current;
    if (!session || session.id !== id) throw lost();
    this.assertCurrent(session);
    return session;
  }

  async waitForOperator(session: Session): Promise<{ png: Buffer; view: ComputerUseSession }> {
    if (session.waitingForOperator) throw new ComputerUseError(409, "operator_wait_pending", "This desktop is already waiting for operator input.");
    session.waitingForOperator = true;
    try {
      session.owner.report?.("waiting", session.app);
      const deadline = Date.now() + 25_000;
      while (session.humanActions === session.observedHumanActions) {
        this.assertCurrent(session);
        if (Date.now() >= deadline) throw new ComputerUseError(408, "operator_input_unobserved", "No operator input arrived. Ask if you still need help.");
        await delay(200, undefined, { signal: session.controller.signal }).catch(() => { throw lost(); });
      }
      return await this.frame(session, false);
    } finally {
      session.waitingForOperator = false;
    }
  }

  async frame(session: Session, human: boolean): Promise<{ png: Buffer; view: ComputerUseSession }> {
    this.assertCurrent(session);
    if (!human) {
      // Agent snapshots wait briefly for the user to finish. A viewer snapshot
      // stays live during intervention and never authorizes Agent input.
      const deadline = Date.now() + 6_000;
      while (session.operation?.human || session.humanUntil > Date.now()) {
        if (Date.now() >= deadline) throw new ComputerUseError(409, "operator_active", "The operator is interacting. Wait for a fresh screen before acting.");
        await delay(200, undefined, { signal: session.controller.signal }).catch(() => { throw lost(); });
        this.assertCurrent(session);
      }
    }
    const revision = session.revision;
    // Capture is read-only and independent of input. Revalidate after it returns.
    if ((session.operation && (!human || session.desktop!.mode === "foreground")) ||
        (session.capture && session.capture.revision !== revision)) throw this.refresh();
    session.capture ??= {
      revision,
      done: session.desktop!.frame(session.controller.signal).finally(() => { session.capture = undefined; }),
    };
    const png = await session.capture.done.catch(error => {
      if (error instanceof ComputerUseError) throw error;
      throw new ComputerUseError(503, "frame_unavailable", "The current screen could not be captured.");
    });
    this.assertCurrent(session);
    if (revision !== session.revision || (!human && session.operation)) throw this.refresh();
    if (png.length > maxFrameBytes || !png.subarray(0, 8).equals(pngSignature)) {
      throw new ComputerUseError(503, "invalid_frame", "The host returned an invalid screen image.");
    }
    if (!human) {
      session.observation = revision;
      if (session.observedHumanActions !== session.humanActions) session.owner.report?.("resumed", session.app);
      session.observedHumanActions = session.humanActions;
    }
    return { png, view: this.dto(session) };
  }

  async input(session: Session, human: boolean, value: unknown, revision: unknown): Promise<ComputerUseSession> {
    this.assertCurrent(session);
    const input = parseComputerInput(value, session.desktop!.width, session.desktop!.height, session.app);
    if (!human && (session.operation || session.waitingForOperator || session.humanUntil > Date.now() ||
        revision !== session.revision || session.observation !== session.revision)) throw this.refresh();
    const staleHumanFrame = human && revision !== undefined && revision !== session.revision;

    if (session.operation?.human) throw new ComputerUseError(409, "operator_busy", "The previous operator input is still finishing.");
    // Invalidate before awaiting earlier input. An Agent cannot queue any more
    // input based on the pre-intervention frame.
    const nextRevision = ++session.revision;
    session.observation = undefined;
    const preceding = session.operation;
    if (human) {
      session.humanUntil = Date.now() + humanQuietMs;
      preceding?.controller.abort();
      if (staleHumanFrame) throw this.refresh();
    }
    const controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      if (preceding) await preceding.done.catch(() => {});
      this.assertCurrent(session);
      const signal = AbortSignal.any([session.controller.signal, controller.signal]);
      signal.throwIfAborted();
      if (human && session.desktop!.mode === "foreground") {
        // A queued keyboard command needs a fresh native observation. It can
        // never reuse a view consumed by the preceding command.
        await session.capture?.done.catch(() => {});
        signal.throwIfAborted();
        await session.desktop!.frame(signal);
        this.assertCurrent(session);
        signal.throwIfAborted();
      }
      await session.desktop!.input(input, signal);
      this.assertCurrent(session);
      signal.throwIfAborted();
      if (input.kind === "drag") session.cursor = { x: input.toX, y: input.toY };
      else if ("x" in input) session.cursor = { x: input.x, y: input.y };
    });
    const operation = { human, controller, done };
    session.operation = operation;
    try {
      await done;
      if (nextRevision !== session.revision) throw this.refresh();
      if (human) this.recordOperatorInput(session);
      return this.dto(session);
    } catch (error) {
      if (error instanceof ComputerUseInputRefusal) throw error;
      throw new ComputerUseError(409, "input_uncertain", "The input may have taken effect. Inspect the current screen before retrying.");
    } finally {
      if (session.operation === operation) {
        session.operation = undefined;
        if (human) session.humanUntil = Date.now() + humanQuietMs;
      }
    }
  }

  private recordOperatorInput(session: Session): void {
    if (session.humanActions === session.observedHumanActions) session.owner.report?.("operator", session.app);
    session.humanActions++;
    session.humanUntil = Date.now() + humanQuietMs;
  }

  invalidateIfRestricted(): void {
    const session = this.current;
    if (session && !session.owner.authorized(session.app)) this.invalidate(session);
  }

  async stop(session: Session): Promise<void> {
    this.stopped.add(session.owner.run);
    session.owner.report?.("stopped", session.app);
    await this.close(session);
  }

  async closeForRun(runId: string): Promise<void> {
    const session = this.current;
    if (session?.owner.run.runId === runId) await this.close(session);
  }

  async shutdown(app?: ComputerUseApp): Promise<void> {
    if (this.current && (!app || this.current.app === app)) await this.close(this.current);
  }

  close(session: Session): Promise<void> {
    if (this.current !== session) return Promise.resolve();
    session.controller.abort();
    if (!session.closing) {
      session.closing = (async () => {
        await Promise.allSettled([session.operation?.done, session.capture?.done]);
        const desktop = await session.started.catch(() => undefined);
        if (desktop) await desktop.close();
        else await session.retryStartupCleanup?.();
        if (this.current === session) this.current = undefined;
        if (desktop && !this.stopped.has(session.owner.run)) session.owner.report?.("closed", session.app);
      })().catch(error => {
        session.cleanupFailed = true;
        throw error;
      }).finally(() => { session.closing = undefined; });
    }
    return session.closing;
  }

  private refresh(): ComputerUseError {
    return new ComputerUseError(409, "fresh_screen_required", "The desktop changed or the operator is interacting. Inspect a fresh screen before acting.");
  }

  private assertCurrent(session: Session): void {
    if (this.current !== session || session.controller.signal.aborted) throw lost();
    if (!session.owner.authorized(session.app) || session.owner.signal.aborted || session.desktop?.lost?.aborted) {
      this.invalidate(session);
      throw lost();
    }
    if (!session.desktop) throw new ComputerUseError(409, "desktop_starting", "The desktop is starting.");
  }

  private invalidate(session: Session): void {
    void this.close(session).catch(this.reportCleanupFailure);
  }
}
