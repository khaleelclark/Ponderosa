import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, ComputerUseApp, ComputerUseClickReceipt, ComputerUseCursorState, ComputerUseInput, ComputerUseSession } from "@ponderosa/core";

export interface ComputerUseDesktop {
  width: number;
  height: number;
  mode?: ComputerUseSession["mode"];
  windowId?: string;
  windowTitle?: string;
  selectWindow?(windowId: string, signal: AbortSignal): Promise<void>;
  enterForeground?(signal: AbortSignal): Promise<void>;
  frame(signal: AbortSignal, passive?: boolean): Promise<Buffer>;
  input(input: ComputerUseInput, signal: AbortSignal): Promise<void | ComputerUseClickReceipt>;
  localReady?(target: "window" | "control", signal: AbortSignal): Promise<boolean>;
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
  onCursor?(x: number, y: number): void;
}

interface DesktopOwner {
  // The Run object is never used as serialized authority.
  run: { runId: string };
  agentName: string;
  signal: AbortSignal;
  authorized(app: ComputerUseApp): boolean;
  report?(phase: Extract<AgentEvent, { type: "computer_use_control" }>["phase"], app: ComputerUseApp): void;
}

type Observation = { png: Buffer; view: ComputerUseSession; epoch: number; viewerProof?: string };

function viewerFrameProof(id: string, revision: number, epoch: number, png: Buffer): string {
  return createHash("sha256").update(`${id}:${revision}:${epoch}:`).update(png).digest("hex");
}

interface MacDesktopClaim {
  windowId?: string;
  foreground: boolean;
}

interface Session {
  id: string;
  app: ComputerUseApp;
  target?: string;
  mac?: MacDesktopClaim;
  switchingWindow?: string;
  owner: DesktopOwner;
  started: Promise<ComputerUseDesktop>;
  desktop?: ComputerUseDesktop;
  controller: AbortController;
  operation?: { human: boolean; controller: AbortController; done: Promise<unknown> };
  closing?: Promise<void>;
  cleanupFailed?: boolean;
  retryStartupCleanup?: () => Promise<void>;
  capture?: Promise<Observation>;
  viewerCapture?: Promise<Observation>;
  handoffProbe?: Promise<void>;
  latestFrame?: Observation;
  authorizedFrame?: Buffer;
  revision: number;
  observation?: number;
  humanUntil: number;
  humanActions: number;
  observedHumanActions: number;
  waitingForOperator?: boolean;
  awaitingForeground?: boolean;
  epoch: number;
  cursor?: { x: number; y: number };
  cursorWatchers?: Set<(view: ComputerUseCursorState) => void>;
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
  const obj = value as Partial<Record<"kind" | "x" | "y" | "toX" | "toY" | "deltaX" | "deltaY" | "key" | "text" | "path", unknown>> | null;
  function within(value: unknown, limit: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < limit;
  }
  if (obj && within(obj.x, width) && within(obj.y, height)) {
    const { kind, x, y } = obj;
    if (kind === "click" || kind === "move") return { kind, x, y };
    if (app === "desktop" && kind === "drag" && within(obj.toX, width) && within(obj.toY, height)) {
      return { kind, x, y, toX: obj.toX, toY: obj.toY };
    }
    if (app === "desktop" && kind === "scroll") {
      const { deltaX, deltaY } = obj;
      const validDelta = (delta: unknown): delta is number => typeof delta === "number" && Number.isInteger(delta) && Math.abs(delta) <= 1000;
      if (validDelta(deltaX) && validDelta(deltaY) && (deltaX !== 0 || deltaY !== 0)) return { kind, x, y, deltaX, deltaY };
    }
  }
  if (app === "desktop" && obj?.kind === "focus") return { kind: "focus" };
  if (app === "desktop" && obj?.kind === "menu" && Array.isArray(obj.path) &&
      obj.path.length >= 2 && obj.path.length <= 4 &&
      obj.path.every(item => typeof item === "string" && item.length > 0 && item.length <= 100)) {
    return { kind: "menu", path: obj.path };
  }
  if (app === "desktop" && obj?.kind === "key" && typeof obj.key === "string" &&
      /^(?:(?:Command|Cmd|Control|Ctrl|Alt|Option|Shift)\+){0,4}[A-Za-z0-9]{1,24}$/iu.test(obj.key)) {
    return { kind: "key", key: obj.key };
  }
  if (app !== "desktop" && obj?.kind === "key" && typeof obj.key === "string" && /^(?:(?:Control|Ctrl|Alt|Shift|Super|control|ctrl|alt|shift|super)\+){0,3}[A-Za-z0-9_]{1,24}$/u.test(obj.key)) {
    return { kind: "key", key: obj.key };
  }
  if (obj?.kind === "type" && typeof obj.text === "string" && obj.text.length > 0 &&
      Buffer.byteLength(obj.text) <= 1024 && !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(obj.text)) {
    return { kind: "type", text: obj.text };
  }
  throw new ComputerUseError(400, "invalid_input", "Use a supported action within the current view.");
}

// Legacy desktops share one seat. Native Mac sessions reserve their window and
// foreground seat until cancellation cleanup has confirmed driver exit.
export class ComputerUseSessions {
  private readonly active = new Map<object, Session>();
  private readonly stopped = new WeakSet<object>();
  private readonly backgroundRuns = new WeakSet<object>();

  constructor(
    private readonly launch: (options: DesktopLaunch) => Promise<ComputerUseDesktop>,
    private readonly reportCleanupFailure: () => void,
  ) {}

  status(): ComputerUseSession | undefined {
    return this.statuses()[0];
  }

  statuses(): ComputerUseSession[] {
    const views: ComputerUseSession[] = [];
    for (const session of this.active.values()) {
      if (!session.owner.authorized(session.app)) this.invalidate(session);
      if (session.desktop && !session.controller.signal.aborted) views.push(this.dto(session));
    }
    return views;
  }

  authorityStatus(): { active: boolean; closing: boolean; failed: boolean } {
    const sessions = [...this.active.values()];
    return { active: sessions.length > 0, closing: sessions.some(session => session.controller.signal.aborted),
      failed: sessions.some(session => session.cleanupFailed) };
  }

  private dto(session: Session): ComputerUseSession {
    const { id, app, revision, cursor, owner, desktop } = session;
    return {
      id, app, revision, cursor, mode: desktop!.mode ?? "separate",
      width: desktop!.width, height: desktop!.height,
      agentName: owner.agentName,
      humanActive: Boolean(session.operation?.human || session.humanUntil > Date.now()),
      stopped: session.controller.signal.aborted,
      ...(session.mac ? { windowId: desktop!.windowId, windowTitle: desktop!.windowTitle, epoch: session.epoch, awaitingForeground: session.awaitingForeground } : {}),
    };
  }

  private isActive(session: Session): boolean {
    return this.active.get(session.owner.run) === session;
  }

  private checkMacClaim(target: string | undefined, claim: MacDesktopClaim, owner?: Session): void {
    for (const other of this.active.values()) {
      if (other === owner || !other.mac) continue;
      if (claim.foreground && other.mac.foreground) {
        throw new ComputerUseError(409, "mac_foreground_busy", "Another Run holds foreground control of this Mac.");
      }
      if (claim.windowId && other.mac.windowId ?
          claim.windowId === other.mac.windowId || claim.windowId === other.switchingWindow : other.target === target) {
        throw new ComputerUseError(409, "mac_window_busy", "Another Run controls this Mac window or is selecting a window in this app.");
      }
    }
  }

  async open(owner: DesktopOwner, app: ComputerUseApp, launch = this.launch, target?: string, macClaim?: MacDesktopClaim): Promise<ComputerUseSession> {
    if (this.stopped.has(owner.run)) throw new ComputerUseError(409, "desktop_stopped", "The operator stopped control for this Run.");
    if (!owner.authorized(app) || owner.signal.aborted) throw new ComputerUseError(403, "desktop_restricted", "Desktop access is restricted for this Run.");
    const existing = this.active.get(owner.run);
    if (existing) {
      if (existing.app !== app || existing.target !== target || existing.closing ||
          (macClaim?.windowId !== undefined && existing.mac?.windowId !== macClaim.windowId) ||
          (macClaim?.foreground === true && existing.mac?.foreground !== true)) {
        throw new ComputerUseError(409, "desktop_busy", "The Engine desktop is already in use or closing.");
      }
      await existing.started;
      this.assertCurrent(existing);
      return this.dto(existing);
    }
    if (macClaim) {
      if (macClaim.foreground && this.backgroundRuns.has(owner.run)) {
        throw new ComputerUseInputRefusal(409, "mac_app_foreground_required",
          "Open the selected window in background mode and request the operator’s foreground handoff in the viewer.");
      }
      this.checkMacClaim(target, macClaim);
      if (!macClaim.foreground) this.backgroundRuns.add(owner.run);
    }
    else if ([...this.active.values()].some(session => !session.mac)) {
      throw new ComputerUseError(409, "desktop_busy", "The Engine desktop is already in use or closing.");
    }
    const controller = new AbortController();
    const sessionId = randomUUID();
    const started = Promise.resolve().then(
      () => launch({ app, sessionId, signal: controller.signal, onOperatorInput: () => {
        if (!this.isActive(session) || controller.signal.aborted) return;
        session.revision++;
        session.observation = undefined;
        session.cursor = undefined;
        this.publishCursor(session);
        session.operation?.controller.abort();
        this.recordOperatorInput(session);
      }, onScreenChange: () => {
        if (this.isActive(session) && !controller.signal.aborted) this.invalidateFrame(session);
      }, onCursor: (x, y) => {
        const desktop = session.desktop;
        if (desktop && session.operation && !session.operation.human && !session.operation.controller.signal.aborted &&
            this.isActive(session) && !controller.signal.aborted && owner.authorized(app) &&
            Number.isFinite(x) && x >= 0 && x < desktop.width && Number.isFinite(y) && y >= 0 && y < desktop.height) {
          session.cursor = { x, y };
          this.publishCursor(session);
        }
      } }),
    ).catch((error: unknown) => {
      if (error && typeof error === "object" && "retryCleanup" in error && typeof error.retryCleanup === "function") {
        session.retryStartupCleanup = error.retryCleanup as () => Promise<void>;
        session.cleanupFailed = true;
      }
      throw error;
    });
    const session: Session = {
      id: sessionId, app, target, owner, started, controller, mac: macClaim && { ...macClaim }, revision: 1, epoch: 1, humanUntil: 0,
      humanActions: 0, observedHumanActions: 0,
    };
    this.active.set(owner.run, session);
    const abort = () => this.invalidate(session);
    owner.signal.addEventListener("abort", abort, { once: true });
    controller.signal.addEventListener("abort", () => owner.signal.removeEventListener("abort", abort), { once: true });
    try {
      session.desktop = await started;
      if (session.mac && session.desktop.windowId) {
        if (session.mac.windowId && session.mac.windowId !== session.desktop.windowId) throw this.refresh();
        this.checkMacClaim(target, { ...session.mac, windowId: session.desktop.windowId }, session);
        session.mac.windowId = session.desktop.windowId;
      }
      session.desktop.lost?.addEventListener("abort", abort, { once: true, signal: controller.signal });
      this.assertCurrent(session);
      owner.report?.("opened", app);
      return this.dto(session);
    } catch (error) {
      // The driver's launch contract requires reaping partial startups before
      // rejecting. A started desktop still needs confirmed cleanup.
      if (!session.desktop && this.isActive(session) && !session.closing && !session.retryStartupCleanup) {
        controller.abort();
        this.active.delete(owner.run);
      } else this.invalidate(session);
      if (error instanceof ComputerUseError) throw error;
      throw new ComputerUseError(503, "desktop_unavailable", "The desktop could not be started. Check the host and try again.");
    }
  }

  byAgent(run: object): Session {
    const session = this.active.get(run);
    if (!session) throw lost();
    this.assertCurrent(session);
    return session;
  }

  byOperator(id: unknown): Session {
    const session = [...this.active.values()].find(item => item.id === id);
    if (!session) throw lost();
    this.assertCurrent(session);
    return session;
  }

  cursor(session: Session): ComputerUseCursorState {
    this.assertCurrent(session);
    return this.cursorState(session);
  }

  watchCursor(session: Session, publish: (view: ComputerUseCursorState) => void): () => void {
    this.assertCurrent(session);
    const watchers = session.cursorWatchers ??= new Set();
    watchers.add(publish);
    publish(this.cursorState(session));
    return () => { watchers.delete(publish); };
  }

  private cursorState(session: Session): ComputerUseCursorState {
    const { cursor, epoch, desktop } = session;
    return { epoch, ...(cursor && { cursor: { ...cursor, width: desktop!.width, height: desktop!.height, epoch } }) };
  }

  private publishCursor(session: Session): void {
    if (session.cursorWatchers?.size) {
      const view = this.cursorState(session);
      for (const publish of session.cursorWatchers) publish(view);
    }
  }

  private async changeDesktop(session: Session, human: boolean, change: (signal: AbortSignal) => Promise<void>): Promise<void> {
    this.assertCurrent(session);
    if (session.operation || session.capture || session.handoffProbe) throw this.refresh();
    const controller = new AbortController();
    this.invalidateFrame(session);
    const done = Promise.resolve().then(async () => {
      await session.viewerCapture?.catch(() => {});
      this.assertCurrent(session);
      const signal = AbortSignal.any([session.controller.signal, controller.signal]);
      signal.throwIfAborted();
      await change(signal);
      this.assertCurrent(session);
      signal.throwIfAborted();
    });
    const operation = { human, controller, done };
    session.operation = operation;
    try {
      await done;
    } finally {
      if (session.operation === operation) session.operation = undefined;
    }
  }

  async selectWindow(session: Session, windowId: string): Promise<ComputerUseSession> {
    const { desktop, mac } = session;
    if (!mac || !desktop?.selectWindow) throw new ComputerUseError(400, "window_selection_unavailable", "Open the desired Mac window by its ID.");
    if (mac.windowId === windowId && !session.switchingWindow) return this.dto(session);
    if (session.switchingWindow) throw this.refresh();
    this.checkMacClaim(session.target, { ...mac, windowId }, session);
    session.switchingWindow = windowId;
    try {
      await this.changeDesktop(session, false, signal => desktop.selectWindow!(windowId, signal));
      if (desktop.windowId !== windowId) {
        this.invalidate(session);
        throw lost();
      }
      mac.windowId = windowId;
      session.awaitingForeground = false;
      return this.dto(session);
    } catch (error) {
      // Retain or release only a window identity that the driver can confirm.
      if (desktop.windowId !== mac.windowId) this.invalidate(session);
      throw error;
    } finally {
      if (!session.controller.signal.aborted) session.switchingWindow = undefined;
    }
  }

  async approveForeground(session: Session, epoch: unknown): Promise<void> {
    this.assertCurrent(session);
    const { desktop, mac } = session;
    if (!mac || !desktop?.enterForeground || !session.awaitingForeground || mac.foreground) {
      throw new ComputerUseError(409, "mac_foreground_not_requested", "This Run has no pending foreground handoff.");
    }
    if (epoch !== session.epoch || session.operation || session.capture || session.handoffProbe) throw this.refresh();
    this.checkMacClaim(session.target, { ...mac, foreground: true }, session);
    mac.foreground = true;
    try {
      await this.changeDesktop(session, true, signal => desktop.enterForeground!(signal));
      if (desktop.mode !== "foreground") {
        this.invalidate(session);
        throw lost();
      }
      session.awaitingForeground = false;
    } catch (error) {
      if (error instanceof ComputerUseInputRefusal && desktop.mode === "background" && !session.controller.signal.aborted) mac.foreground = false;
      else this.invalidate(session);
      throw error;
    }
  }

  private requestForeground(session: Session): void {
    if (session.awaitingForeground) return;
    session.awaitingForeground = true;
    this.invalidateFrame(session);
  }

  async waitForOperator(session: Session, target?: "window" | "control" | "foreground"): Promise<Observation> {
    this.assertCurrent(session);
    if (session.waitingForOperator) throw new ComputerUseError(409, "operator_wait_pending", "This desktop is already waiting for operator input.");
    session.waitingForOperator = true;
    try {
      session.owner.report?.("waiting", session.app);
      const deadline = Date.now() + 25_000;
      if (target === "foreground" && session.desktop!.mode !== "foreground") {
        if (!session.desktop!.enterForeground) throw new ComputerUseError(400, "invalid_input", "Foreground handoff requires a Mac Desktop session.");
        this.requestForeground(session);
      }
      while (target || session.humanActions === session.observedHumanActions) {
        this.assertCurrent(session);
        if (target === "foreground") {
          if (!session.awaitingForeground && !session.operation && session.desktop!.mode === "foreground") break;
        } else if (target) {
          if (!session.desktop!.localReady) throw new ComputerUseError(400, "invalid_input", "A local target requires a Mac Desktop session.");
          if (!session.operation && !session.capture && !session.viewerCapture) {
            // Reserve the same capture slot so a viewer cannot start a concurrent native command.
            const probe = session.desktop!.localReady(target, session.controller.signal);
            const reservation = probe.then(() => undefined);
            session.handoffProbe = reservation;
            try {
              if (await probe) {
                this.recordOperatorInput(session);
                break;
              }
            } finally {
              session.handoffProbe = undefined;
              await reservation.catch(() => {});
            }
          }
        }
        if (Date.now() >= deadline) throw new ComputerUseError(408, "operator_input_unobserved", "No operator input arrived. Ask if you still need help.");
        await delay(200, undefined, { signal: session.controller.signal }).catch(() => { throw lost(); });
      }
      return await this.frame(session, false);
    } finally {
      session.waitingForOperator = false;
    }
  }

  async frame(session: Session, human: boolean): Promise<Observation> {
    this.assertCurrent(session);
    if (human) return this.viewerFrame(session);

    const deadline = Date.now() + 6_000;
    while (session.operation?.human || session.humanUntil > Date.now()) {
      if (Date.now() >= deadline) throw new ComputerUseError(409, "operator_active", "The operator is interacting. Wait for a fresh screen before acting.");
      await delay(200, undefined, { signal: session.controller.signal }).catch(() => { throw lost(); });
      this.assertCurrent(session);
    }
    if (session.operation) throw this.refresh();
    if (!session.capture) {
      if (session.observation === session.revision) session.revision++;
      session.observation = undefined;
      const revision = session.revision;
      const done = async () => {
        if (session.handoffProbe) await session.handoffProbe.catch(() => {});
        if (session.viewerCapture) await session.viewerCapture.catch(() => {});
        this.assertCurrent(session);
        if (session.revision !== revision || session.operation) throw this.refresh();
        const frame = await this.captureFrame(session, false);
        if (session.operation || session.revision !== revision) throw this.refresh();
        session.observation = revision;
        session.authorizedFrame = frame.png;
        session.latestFrame = frame;
        if (session.observedHumanActions !== session.humanActions) session.owner.report?.("resumed", session.app);
        session.observedHumanActions = session.humanActions;
        return frame;
      };
      session.capture = done().finally(() => { session.capture = undefined; });
    }
    return session.capture;
  }

  private viewerFrame(session: Session): Promise<Observation> {
    if (session.operation || session.capture || session.handoffProbe) {
      if (session.latestFrame) return Promise.resolve(session.latestFrame);
      throw new ComputerUseError(409, "capture_busy", "Computer Use is busy. Wait for the next preview.");
    }
    if (session.viewerCapture) {
      return session.latestFrame ? Promise.resolve(session.latestFrame) : session.viewerCapture;
    }
    session.viewerCapture = this.captureFrame(session, true)
      .then(frame => {
        if (frame.epoch !== session.epoch) throw this.refresh();
        session.latestFrame = frame;
        return frame;
      })
      .finally(() => { session.viewerCapture = undefined; });
    return session.viewerCapture;
  }

  private async captureFrame(session: Session, passive: boolean): Promise<Observation> {
    const revision = session.revision;
    const epoch = session.epoch;
    let png: Buffer;
    try {
      png = await session.desktop!.frame(session.controller.signal, passive);
    } catch (error) {
      this.assertCurrent(session);
      if (error instanceof ComputerUseError) throw error;
      throw new ComputerUseError(503, "frame_unavailable", "The current screen could not be captured.");
    }
    this.assertCurrent(session);
    if (png.length > maxFrameBytes || !png.subarray(0, 8).equals(pngSignature)) {
      throw new ComputerUseError(503, "invalid_frame", "The host returned an invalid screen image.");
    }
    return {
      png, view: { ...this.dto(session), revision }, epoch,
      ...(passive && session.mac && { viewerProof: viewerFrameProof(session.id, revision, epoch, png) }),
    };
  }

  async input(session: Session, human: boolean, value: unknown, revision: unknown, viewerProof?: unknown): Promise<ComputerUseSession> {
    this.assertCurrent(session);
    const input = parseComputerInput(value, session.desktop!.width, session.desktop!.height, session.app);
    if (!human && (session.operation || session.waitingForOperator || session.humanUntil > Date.now() ||
        revision !== session.revision || session.observation !== session.revision)) throw this.refresh();
    const macViewerPointer = human && Boolean(session.mac) && "x" in input;
    const paintedRevision = session.revision;
    const paintedEpoch = session.epoch;
    const staleHumanFrame = human && ((revision !== undefined && revision !== paintedRevision) ||
      (macViewerPointer && (revision !== paintedRevision || typeof viewerProof !== "string" || !/^[0-9a-f]{64}$/u.test(viewerProof))));

    if (session.operation?.human) throw new ComputerUseError(409, "operator_busy", "The previous operator input is still finishing.");
    // Invalidate before awaiting earlier input. An Agent cannot queue any more
    // input based on the pre-intervention frame.
    const nextRevision = ++session.revision;
    session.observation = undefined;
    const preceding = session.operation;
    if (human) {
      session.humanUntil = Date.now() + humanQuietMs;
      if (session.mac) {
        session.cursor = undefined;
        this.publishCursor(session);
      }
      preceding?.controller.abort();
      if (staleHumanFrame) throw this.refresh();
    }
    const controller = new AbortController();
    let dispatched = false;
    const done = Promise.resolve().then(async () => {
      if (preceding) await preceding.done.catch(() => {});
      if (session.handoffProbe) await session.handoffProbe.catch(() => {});
      if (session.viewerCapture) await session.viewerCapture.catch(() => {});
      if (human) await session.capture?.catch(() => {});
      this.assertCurrent(session);
      const signal = AbortSignal.any([session.controller.signal, controller.signal]);
      signal.throwIfAborted();
      if (human && (session.app !== "editor" || session.desktop!.mode === "foreground")) {
        // A passive preview never arms the native driver. Take an active
        // observation and compare positional input to the pixels the Viewer painted.
        const png = await session.desktop!.frame(signal);
        this.assertCurrent(session);
        signal.throwIfAborted();
        if (macViewerPointer && (session.revision !== nextRevision || session.epoch !== paintedEpoch ||
            viewerFrameProof(session.id, paintedRevision, paintedEpoch, png) !== viewerProof)) throw this.refresh();
      }
      dispatched = true;
      const receipt = await session.desktop!.input(input, signal);
      this.assertCurrent(session);
      signal.throwIfAborted();
      if (!session.mac && "x" in input) {
        session.cursor = { x: input.x, y: input.y };
        this.publishCursor(session);
      }
      return receipt;
    });
    const operation = { human, controller, done };
    session.operation = operation;
    try {
      const clickReceipt = await done;
      if (nextRevision !== session.revision) throw this.refresh();
      if (human) this.recordOperatorInput(session);
      return { ...this.dto(session), ...(clickReceipt ? { clickReceipt } : {}) };
    } catch (error) {
      if (error instanceof ComputerUseInputRefusal) {
        if (!human && error.code === "mac_app_foreground_required" && session.desktop?.enterForeground && !session.mac?.foreground) {
          this.requestForeground(session);
        }
        throw error;
      }
      if (!dispatched) {
        if (session.controller.signal.aborted) throw lost();
        if (controller.signal.aborted) throw this.refresh();
        if (error instanceof ComputerUseError) throw error;
        throw new ComputerUseError(503, "frame_unavailable", "The current screen could not be captured before input.");
      }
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

  private invalidateFrame(session: Session): void {
    session.revision++;
    session.epoch++;
    session.observation = undefined;
    session.cursor = undefined;
    session.authorizedFrame = undefined;
    session.latestFrame = undefined;
    this.publishCursor(session);
  }

  invalidateIfRestricted(): void {
    for (const session of this.active.values()) {
      if (!session.owner.authorized(session.app)) this.invalidate(session);
    }
  }

  async stop(session: Session): Promise<void> {
    this.stopped.add(session.owner.run);
    session.owner.report?.("stopped", session.app);
    await this.close(session);
  }

  async closeForRun(runId: string): Promise<void> {
    const session = [...this.active.values()].find(item => item.owner.run.runId === runId);
    if (session) await this.close(session);
  }

  async shutdown(app?: ComputerUseApp): Promise<void> {
    await Promise.all([...this.active.values()].filter(session => !app || session.app === app).map(session => this.close(session)));
  }

  close(session: Session): Promise<void> {
    if (!this.isActive(session)) return Promise.resolve();
    if (!session.controller.signal.aborted) this.invalidateFrame(session);
    session.controller.abort();
    if (!session.closing) {
      session.closing = (async () => {
        await Promise.allSettled([session.operation?.done, session.capture, session.viewerCapture, session.handoffProbe]);
        const desktop = await session.started.catch(() => undefined);
        if (desktop) await desktop.close();
        else await session.retryStartupCleanup?.();
        if (this.isActive(session)) this.active.delete(session.owner.run);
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
    if (!this.isActive(session) || session.controller.signal.aborted) throw lost();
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
