import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { MacDesktopPermission, MacDesktopPermissionStatus } from "@ponderosa/core";
import { ComputerUseError, ComputerUseInputRefusal, type ComputerUseDesktop, type DesktopLaunch } from "./session.js";

type Child = ChildProcessByStdio<Writable, Readable, null>;
type Packet = Record<string, unknown>;
type Operation = "frame" | "preview" | "handoff" | "input" | "close";
const maxDimension = 1920;
const maxPixels = 950_000;
const maxFrameBytes = 4 * 1024 * 1024;
const maxLineBytes = Math.ceil(maxFrameBytes / 3) * 4 + 1024;
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");
const run = promisify(execFile);

function installedHelper(): string | undefined {
  if (process.platform !== "darwin" || process.arch !== "arm64") return undefined;
  try {
    const directory = realpathSync(path.dirname(fileURLToPath(import.meta.url)));
    const contents = path.resolve(directory, "../../../../../..");
    const root = path.join(contents, "Resources", "Ponderosa");
    if (path.basename(contents) !== "Contents" || !path.dirname(contents).endsWith(".app") ||
        directory !== path.join(root, "app", "server", "dist", "computer-use") ||
        realpathSync(process.execPath) !== path.join(root, "runtime", "node")) return undefined;
    const helper = path.join(contents, "Helpers", "Ponderosa Computer Use Desktop.app", "Contents", "MacOS",
      "ponderosa-computer-use-desktop");
    if (realpathSync(helper) !== helper || !statSync(helper).isFile()) return undefined;
    accessSync(helper, constants.X_OK);
    return helper;
  } catch {
    return undefined;
  }
}

export function macDesktopAvailable(): boolean {
  return installedHelper() !== undefined;
}

export async function requestMacDesktopPermission(permission: MacDesktopPermission): Promise<void> {
  const helper = installedHelper();
  if (!helper) throw nativeError("missingHelper");
  // Request in the same installed Engine launch context that uses the permission.
  await run(helper, ["--request-permission", permission],
    { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 2048 });
}

export async function macDesktopDiagnostics(): Promise<MacDesktopPermissionStatus> {
  const helper = installedHelper();
  if (!helper) return { code: "helperUnavailable" };
  try {
    const { stdout } = await run(helper, ["--preflight"], { timeout: 3000, killSignal: "SIGKILL", maxBuffer: 2048 });
    const status = JSON.parse(stdout);
    if (status?.code === "graphicalSession") return { code: "graphicalSession" };
    if (status?.code === "available" && typeof status.screenRecording === "boolean" && typeof status.accessibility === "boolean") {
      return { code: "available", screenRecording: status.screenRecording, accessibility: status.accessibility };
    }
  } catch { /* A failed preflight cannot confirm either permission. */ }
  return { code: "preflightFailed" };
}

export class MacDesktopStartupCleanupError extends AggregateError {
  constructor(startup: unknown, cleanup: unknown, readonly retryCleanup: () => Promise<void>) {
    super([startup, cleanup], "Mac Desktop startup cleanup is pending.");
  }
}

function protocolError(): ComputerUseError {
  return new ComputerUseError(503, "mac_desktop_protocol", "The Mac Desktop helper returned an invalid response.");
}

function nativeError(code: unknown): ComputerUseError {
  switch (code) {
    case "screenRecording":
      return new ComputerUseError(403, "mac_desktop_screen_recording", "Grant Screen Recording in Computer Use settings.");
    case "accessibility":
      return new ComputerUseError(403, "mac_desktop_accessibility", "Grant Accessibility in Computer Use settings.");
    case "targetAmbiguous":
      return new ComputerUseError(409, "mac_app_window_ambiguous", "Choose the intended window in the Mac app and reopen Computer Use.");
    case "targetNotCapturable":
      return new ComputerUseError(409, "mac_app_window_not_capturable", "Bring the target window into the current stage or Space, then inspect again.");
    case "targetUnavailable":
      return new ComputerUseError(409, "mac_app_unavailable", "The selected Mac app or window is unavailable.");
    case "actionUncertain":
      return new ComputerUseInputRefusal(409, "input_uncertain", "The action was attempted. Inspect the target to reconcile its effect before considering another input.");
    case "activationFailed":
      return new ComputerUseInputRefusal(409, "mac_app_activation_failed", "macOS could not bring the exact window forward. Select that window and wait for local window focus.");
    case "foregroundRequired":
      return new ComputerUseInputRefusal(409, "mac_app_foreground_required", "Bring the target Mac app to the foreground and inspect a fresh frame before retrying.");
    case "unsupportedAction":
      return new ComputerUseInputRefusal(400, "mac_app_action_unsupported", "This control does not support background interaction. Inspect the app and choose another supported action.");
    case "graphicalSession":
      return new ComputerUseError(503, "mac_desktop_graphical_session", "Start the Engine in a signed-in Mac desktop session.");
    case "desktopLocked":
      return new ComputerUseInputRefusal(409, "mac_desktop_locked", "Unlock the Mac and reopen Computer Use.");
    case "secureInput":
      return new ComputerUseInputRefusal(409, "mac_desktop_secure_input", "The Mac is accepting protected input. Enter it yourself, then inspect a fresh frame.");
    case "displayChanged":
      return new ComputerUseError(409, "mac_desktop_display_changed", "The Mac display layout changed. Close and reopen Computer Use.");
    case "humanActive":
      return new ComputerUseInputRefusal(409, "operator_active", "Recent local input takes priority. Wait briefly and inspect again. The target app can stay in front.");
    case "editableTargetRequired":
      return new ComputerUseInputRefusal(409, "mac_editable_target_required", "Click the intended editable control and verify focus before typing or pressing Return.");
    case "focusUnavailable":
      return new ComputerUseInputRefusal(409, "mac_app_focus_unavailable", "macOS could not identify the focused control. Focus the target control and inspect again.");
    case "focusChanged":
      return new ComputerUseInputRefusal(409, "mac_app_focus_changed", "The target window or control lost focus. Inspect the app again before entering input.");
    case "observationMismatch":
      return new ComputerUseInputRefusal(409, "mac_observation_mismatch", "The native observation was missing or already consumed. Inspect the same window again.");
    case "localInputSinceObservation":
      return new ComputerUseInputRefusal(409, "mac_local_input_since_observation", "Local input occurred after observation. Wait for it to finish and inspect again.");
    case "clickHitUnavailable":
      return new ComputerUseInputRefusal(409, "mac_click_hit_unavailable", "macOS could not resolve a control at this point. Inspect the window and choose another point.");
    case "clickTargetMismatch":
      return new ComputerUseInputRefusal(409, "mac_click_target_mismatch", "The point resolves outside the pinned app window. Inspect the same window or bring it forward.");
    case "clickTargetChanged":
      return new ComputerUseInputRefusal(409, "mac_click_target_changed", "The control at this point changed before dispatch. Inspect again.");
    case "geometryChanged":
      return new ComputerUseInputRefusal(409, "mac_app_geometry_changed", "The target window moved or resized. Inspect a fresh frame.");
    case "staleFrame":
      return new ComputerUseInputRefusal(409, "fresh_screen_required", "Inspect a fresh Mac Desktop frame before acting.");
    case "unsupportedInput":
    case "invalidInput":
      return new ComputerUseInputRefusal(400, "invalid_input", "Use a supported action in the selected Mac app.");
    default:
      return new ComputerUseError(503, "mac_desktop_unavailable", "The Mac Desktop could not complete the operation.");
  }
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// The bounded wait keeps the underlying child request alive after the caller cancels.
function bounded<T>(promise: Promise<T>, timeout: number, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout;
  let abort: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal?.reason);
    timer = setTimeout(() => reject(new Error("Mac Desktop helper timed out.")), timeout);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    promise.then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  });
}

function decodeFrame(value: unknown, width: number, height: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maxFrameBytes / 3) * 4) throw protocolError();
  const png = Buffer.from(value, "base64");
  if (png.length < 45 || png.length > maxFrameBytes || png.toString("base64") !== value ||
      !png.subarray(0, 16).equals(pngHeader) || !png.subarray(-12).equals(pngEnd) ||
      png.readUInt32BE(16) !== width ||
      png.readUInt32BE(20) !== height) throw protocolError();
  return png;
}

interface Timeouts { startup: number; response: number; graceful: number; kill: number }

export function createMacDesktopLauncher(
  spawnHelper: () => Child,
  times: Timeouts = { startup: 13_000, response: 13_000, graceful: 1100, kill: 1000 },
): (options: DesktopLaunch) => Promise<ComputerUseDesktop> {
  return async options => {
    if (options.app !== "desktop") throw nativeError("unsupportedInput");
    options.signal.throwIfAborted();
    const child = spawnHelper();
    const ready = deferred<void>();
    const exited = deferred<void>();
    const lost = new AbortController();
    let didExit = false;
    let started = false;
    let width = 0;
    let height = 0;
    let healthy = true;
    let closing: Promise<void> | undefined;
    let closedForCommands = false;
    let closeSent = false;
    let terminationSent = false;
    let nextId = 0;
    let revision = 0;
    let observation: number | undefined;
    let pending: (ReturnType<typeof deferred<Packet>> & {
      id: number; op: Operation; revision: number; timer: NodeJS.Timeout;
    }) | undefined;

    function fail(error: unknown) {
      healthy = false;
      observation = undefined;
      ready.reject(error);
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(error);
        pending = undefined;
      }
      lost.abort(error);
    }

    function finishExit() {
      didExit = true;
      options.signal.removeEventListener("abort", terminate);
      exited.resolve();
    }

    child.once("exit", finishExit);
    child.once("close", () => {
      if (!child.pid && !didExit) finishExit(); // Spawn failed without owning a process.
      fail(nativeError("closed"));
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("end", () => {
      if (!didExit && !closeSent) fail(nativeError("closed"));
    });

    function terminate() {
      if (didExit || terminationSent) return;
      terminationSent = true;
      closedForCommands = true;
      child.kill("SIGTERM");
    }
    options.signal.addEventListener("abort", terminate, { once: true });
    if (options.signal.aborted) terminate();

    function notify(packet: Packet) {
      switch (packet.event) {
        case "ready": {
          const { width: w, height: h } = packet;
          if (started || closedForCommands || packet.revision !== 0 || packet.mode !== "separate" ||
              typeof w !== "number" || typeof h !== "number" || !Number.isInteger(w) || !Number.isInteger(h) ||
              w < 1 || h < 1 || w > maxDimension || h > maxDimension || w * h > maxPixels) throw protocolError();
          width = w;
          height = h;
          started = true;
          ready.resolve();
          break;
        }
        case "unavailable":
          if (started || typeof packet.code !== "string") throw protocolError();
          fail(nativeError(packet.code));
          break;
        case "screenChanged":
        case "localInput":
          if (!started || packet.revision !== revision + 1) throw protocolError();
          revision++;
          observation = undefined;
          if (!closedForCommands && !options.signal.aborted) {
            if (packet.event === "localInput") options.onOperatorInput();
            else options.onScreenChange();
          }
          break;
        case "closed":
          if (!started) throw protocolError();
          fail(nativeError("closed"));
          break;
        default:
          throw protocolError();
      }
    }

    function accept(packet: Packet) {
      if (typeof packet.event === "string" && packet.id === undefined) { notify(packet); return; }
      if (!pending || packet.id !== pending.id || typeof packet.ok !== "boolean" ||
          (!packet.ok && typeof packet.code !== "string")) throw protocolError();
      if ((pending.op === "frame" || pending.op === "preview") && packet.ok &&
          (typeof packet.revision !== "number" || !Number.isSafeInteger(packet.revision) ||
            packet.revision < pending.revision || packet.revision > revision)) throw protocolError();
      if (pending.op === "input" && packet.ok) {
        if (packet.revision !== pending.revision + 1 || pending.revision !== revision) throw protocolError();
        revision++;
      }
      const request = pending;
      pending = undefined;
      clearTimeout(request.timer);
      request.resolve(packet);
    }

    let fragments: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (!healthy) return;
      try {
        let start = 0;
        while (start < chunk.length && healthy) {
          const newline = chunk.indexOf(10, start);
          const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
          bytes += part.length;
          if (bytes > maxLineBytes || fragments.length >= 1024) throw protocolError();
          fragments.push(part);
          if (newline === -1) break;
          const packet = JSON.parse(Buffer.concat(fragments, bytes).toString("utf8")) as Packet;
          fragments = [];
          bytes = 0;
          if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw protocolError();
          accept(packet);
          start = newline + 1;
        }
      } catch {
        fail(protocolError());
      }
    });

    function send(op: Operation, data: Packet = {}): Promise<Packet> {
      if (!healthy || didExit || pending) return Promise.reject(nativeError("closed"));
      const id = ++nextId;
      const line = JSON.stringify({ id, op, ...data }) + "\n";
      if (Buffer.byteLength(line) > 8192) return Promise.reject(nativeError("invalidInput"));
      const result = deferred<Packet>();
      const timer = setTimeout(() => fail(protocolError()), times.response);
      pending = { ...result, id, op, revision, timer };
      child.stdin.write(line, error => { if (error) fail(error); });
      return result.promise;
    }

    function close(): Promise<void> {
      if (closing) return closing;
      observation = undefined;
      closedForCommands = true;
      closing = (async () => {
        if (didExit) return;
        if (started && healthy && !closeSent && !terminationSent) {
          try {
            if (pending) await bounded(pending.promise, times.graceful);
            closeSent = true; // At most one native close, even if its acknowledgment is lost.
            await bounded(send("close"), times.graceful);
            await bounded(exited.promise, times.graceful);
            return;
          } catch { /* Confirm process exit through the fallback below. */ }
        }
        if (didExit) return;
        terminate();
        try { await bounded(exited.promise, times.kill); }
        catch {
          child.kill("SIGKILL");
          await bounded(exited.promise, times.kill);
        }
      })().finally(() => { closing = undefined; });
      return closing;
    }

    try {
      await bounded(ready.promise, times.startup, options.signal);
      options.signal.throwIfAborted();
      if (!healthy || didExit) throw nativeError("closed");
    } catch (error) {
      try { await close(); }
      catch (cleanup) { throw new MacDesktopStartupCleanupError(error, cleanup, close); }
      throw error;
    }

    function assertOperation(signal: AbortSignal) {
      options.signal.throwIfAborted();
      signal.throwIfAborted();
      if (closedForCommands || didExit || !healthy) throw nativeError("closed");
    }

    return {
      width, height, mode: "separate", lost: lost.signal, close,
      async frame(signal, passive) {
        assertOperation(signal);
        if (!passive) observation = undefined;
        const before = revision;
        const response = await bounded(send(passive ? "preview" : "frame"), times.response, AbortSignal.any([options.signal, signal]));
        assertOperation(signal);
        if (!response.ok) throw nativeError(response.code);
        if (response.revision !== before || revision !== before) throw nativeError("staleFrame");
        let png: Buffer;
        try { png = decodeFrame(response.png, width, height); }
        catch (error) { fail(error); throw error; }
        if (!passive) observation = revision;
        return png;
      },
      async localReady(target, signal) {
        assertOperation(signal);
        const reply = await bounded(send("handoff", { target }), times.response, signal);
        assertOperation(signal);
        if (!reply.ok) throw nativeError(reply.code);
        if (typeof reply.ready !== "boolean") throw protocolError();
        return reply.ready;
      },
      async input(input, signal) {
        assertOperation(signal);
        if (observation !== revision) throw nativeError("staleFrame");
        const frame = observation;
        observation = undefined;
        const response = await bounded(send("input", { revision: frame, input }), times.response,
          AbortSignal.any([options.signal, signal]));
        assertOperation(signal);
        if (!response.ok) {
          if (response.code === "humanActive" || response.code === "localInputSinceObservation") options.onOperatorInput();
          throw nativeError(response.code);
        }
        if (response.dispatch === "accessibility" || response.dispatch === "process_targeted" || response.dispatch === "foreground") {
          return { method: response.dispatch };
        }
      },
    };
  };
}

export function startMacDesktop(options: DesktopLaunch, bundleId: string, foreground = false, url?: string, waitForWindow = false): Promise<ComputerUseDesktop> {
  const helper = installedHelper();
  if (!helper) return Promise.reject(nativeError("missingHelper"));
  return createMacDesktopLauncher(() => spawn(helper, ["--serve", bundleId, foreground ? "foreground" : waitForWindow ? "wait" : "background", ...(url ? [url] : [])], { stdio: ["pipe", "pipe", "ignore"] }))(options);
}
