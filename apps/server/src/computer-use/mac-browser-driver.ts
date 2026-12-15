import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promises as fs } from "@ponderosa/native-host/fs";
import { processGroupAlive, terminateProcessGroup } from "@ponderosa/engines";
import type { BrowserLaunchLease } from "../browser-profile-authority.js";
import { validateBrowserKey, validateBrowserUrl } from "../browser-security.js";
import { CdpConnection, findBrowserExecutable } from "../chrome-cdp-driver.js";
import { parseComputerInput, type ComputerUseDesktop } from "./session.js";

const size = { width: 1024, height: 640 };
const maxFrameBytes = 4 * 1024 * 1024;
const profileIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const aliases: Record<string, string> = {
  BackSpace: "Backspace", space: " ", Up: "ArrowUp", Down: "ArrowDown",
  Left: "ArrowLeft", Right: "ArrowRight", Page_Up: "PageUp", Page_Down: "PageDown",
};
const modifiers: Record<string, number> = { ctrl: 4, control: 4, super: 4, alt: 1, shift: 8 };
const keyCodes: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, " ": 32, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
};

export interface MacBrowserDesktopOptions {
  /** The exact Engine session that owns the supplied saved-profile lease. */
  sessionId: string;
  lease: BrowserLaunchLease;
  /** Engine-owned browser-profiles directory. Do not pass a client path. */
  profileRoot: string;
  signal: AbortSignal;
  /** Set by the Engine, outside the provider/viewer input surface. */
  initialUrl?: string;
  executable?: string;
}

/** Engine retains the lease until close, or retryCleanup, proves process exit. */
export async function startMacBrowserComputerUse(options: MacBrowserDesktopOptions): Promise<ComputerUseDesktop> {
  const { sessionId, lease, profileRoot, signal } = options;
  signal.throwIfAborted();
  if (process.platform !== "darwin" || !sessionId || !isAbsolute(profileRoot) ||
      lease.profileMode !== "trusted" || !lease.profileId || !profileIdPattern.test(lease.profileId) ||
      lease.driver.retainProfile !== true) throw new Error("An exact saved Browser lease is required.");
  const root = await fs.realpath(profileRoot);
  const profile = join(root, lease.profileId);
  if (resolve(lease.driver.profileDir ?? "") !== join(resolve(profileRoot), lease.profileId) ||
      !(await fs.lstat(profile)).isDirectory() || await fs.realpath(profile) !== profile) {
    throw new Error("The saved Browser profile is outside the Engine profile root.");
  }
  const executable = options.executable ?? findBrowserExecutable();
  if (!executable || !isAbsolute(executable)) throw new Error("Chrome is unavailable.");
  const initialUrl = options.initialUrl === undefined ? undefined : validateBrowserUrl(options.initialUrl);
  signal.throwIfAborted();

  // Reuse the ordinary Chrome sandbox and pipe transport. The multi-tab Chrome
  // driver intentionally selects fallback tabs on close; this seat never does.
  const child = spawn(executable, [
    "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--disable-features=Translate,OptimizationHints", "about:blank",
  ], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: Object.fromEntries(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]
      .flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  });
  const lost = new AbortController();
  child.once("error", error => lost.abort(error));
  child.once("exit", () => lost.abort(new Error("Chrome exited.")));
  const pipe = new CdpConnection(child.stdio[3] as Writable, child.stdio[4] as Readable);
  pipe.onClose(() => lost.abort(new Error("Chrome disconnected.")));

  let closing: Promise<void> | undefined;
  let closed = false;
  function close(): Promise<void> {
    if (closed) return Promise.resolve();
    return closing ??= (async () => {
      if (processGroupAlive(child)) {
        await Promise.race([pipe.send("Browser.close").catch(() => undefined), delay(250)]);
        const deadline = Date.now() + 2_000;
        while (processGroupAlive(child) && Date.now() < deadline) await delay(25);
        if (processGroupAlive(child)) {
          await terminateProcessGroup(child, { label: "Computer Use Chrome", termGraceMs: 2_000, killConfirmationMs: 2_000 });
        }
      }
      if (processGroupAlive(child)) throw new Error("Chrome process exit was not confirmed.");
      closed = true;
    })().finally(() => { closing = undefined; });
  }

  async function command(boundary: AbortSignal, method: string, params = {}, targetSession?: string) {
    boundary.throwIfAborted();
    // Do not dispatch after rotation. Abort may win after dispatch, in which
    // case the caller treats the outcome as uncertain and requires a new frame.
    let stop: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(boundary.reason);
      boundary.addEventListener("abort", stop, { once: true });
    });
    try {
      const result = await Promise.race([pipe.send(method, params, targetSession), cancelled]);
      boundary.throwIfAborted();
      return result;
    } finally { if (stop) boundary.removeEventListener("abort", stop); }
  }

  try {
    const startup = AbortSignal.any([signal, lost.signal, AbortSignal.timeout(12_000)]);
    const { targetId } = await command(startup, "Target.createTarget", { url: "about:blank" });
    if (typeof targetId !== "string") throw new Error("Chrome did not open the exact target.");
    let targetSession: string | undefined;
    let observed = false;
    let revision = 0;
    pipe.onEvent(event => {
      if (event.method === "Target.detachedFromTarget" && event.params?.sessionId === targetSession ||
          event.method === "Target.targetDestroyed" && event.params?.targetId === targetId ||
          event.method === "Inspector.detached" && event.sessionId === targetSession ||
          event.method === "Inspector.targetCrashed" && event.sessionId === targetSession) {
        lost.abort(new Error("The exact Browser tab was lost."));
      }
      if (event.sessionId === targetSession && (event.method === "Page.frameNavigated" ||
          event.method === "Page.navigatedWithinDocument")) {
        revision++;
        observed = false;
      }
    });
    await command(startup, "Target.setDiscoverTargets", { discover: true });
    const attached = await command(startup, "Target.attachToTarget", { targetId, flatten: true });
    if (typeof attached.sessionId !== "string") throw new Error("Chrome did not attach the exact target.");
    targetSession = attached.sessionId;
    await command(startup, "Browser.setDownloadBehavior", { behavior: "deny" });
    await command(startup, "Page.enable", {}, targetSession);
    await command(startup, "Page.bringToFront", {}, targetSession);
    await command(startup, "Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1, mobile: false }, targetSession);
    await command(startup, "Emulation.setScrollbarsHidden", { hidden: true }, targetSession);
    if (initialUrl) {
      const navigation = await command(startup, "Page.navigate", { url: initialUrl }, targetSession);
      if (navigation.errorText || navigation.isDownload) throw new Error("The Browser could not open the starting page.");
    }

    let inputPending = false;
    const lifetime = AbortSignal.any([signal, lost.signal]);
    const end = () => { void close().catch(() => {}); };
    lifetime.addEventListener("abort", end, { once: true });
    lifetime.throwIfAborted();

    return {
      ...size, lost: lost.signal,
      async frame(operationSignal, passive) {
        if (closed || closing) throw new Error("Browser is closing.");
        const captureRevision = revision;
        const boundary = AbortSignal.any([lifetime, operationSignal]);
        const { cssVisualViewport } = await command(boundary, "Page.getLayoutMetrics", {}, targetSession);
        const viewport = cssVisualViewport as { clientWidth?: number; clientHeight?: number; pageX?: number; pageY?: number } | undefined;
        if (viewport?.clientWidth !== size.width || viewport.clientHeight !== size.height ||
            !Number.isFinite(viewport.pageX) || !Number.isFinite(viewport.pageY)) {
          throw new Error("The Browser viewport changed.");
        }
        const { data } = await command(boundary, "Page.captureScreenshot", {
          format: "png", fromSurface: true, captureBeyondViewport: false,
          clip: { x: viewport.pageX, y: viewport.pageY, ...size, scale: 1 },
        }, targetSession);
        if (typeof data !== "string" || data.length > Math.ceil(maxFrameBytes / 3) * 4) throw new Error("Browser frame exceeds its bound.");
        const png = Buffer.from(data, "base64");
        if (png.length < 24 || png.length > maxFrameBytes || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
            png.readUInt32BE(16) !== size.width || png.readUInt32BE(20) !== size.height) throw new Error("Invalid Browser frame.");
        // A simultaneous capture can paint the viewer but cannot authorize input
        // across a dispatch. ComputerUseSessions owns viewer/Agent authority.
        if (!passive && captureRevision === revision && !inputPending) observed = true;
        return png;
      },
      async input(value, operationSignal) {
        if (closed || closing || !observed || inputPending) throw new Error("Inspect a fresh Browser frame before input.");
        const input = parseComputerInput(value, size.width, size.height);
        const boundary = AbortSignal.any([lifetime, operationSignal]);
        boundary.throwIfAborted();
        inputPending = true;
        revision++;
        const dispatch = (method: string, params: object) => command(boundary, method, params, targetSession);
        try {
          await dispatch("Page.bringToFront", {});
          if (input.kind === "type") {
            await dispatch("Input.insertText", { text: input.text });
          } else if (input.kind === "key") {
            const parts = input.key.split("+");
            const token = parts.pop()!;
            const key = validateBrowserKey(aliases[token] ?? token);
            const flags = parts.reduce((mask, part) => mask | modifiers[part.toLowerCase()]!, 0);
            const code = keyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
            const text = key.length === 1 && !(flags & 7) ? key : undefined;
            const selectAll = (flags & 4) && !(flags & 9) && key.toLowerCase() === "a";
            const params = { key, modifiers: flags, windowsVirtualKeyCode: code };
            boundary.throwIfAborted();
            await command(lifetime, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...params,
              ...(text ? { text } : {}), ...(selectAll ? { code: "KeyA", commands: ["selectAll"] } : {}) }, targetSession);
            await command(lifetime, "Input.dispatchKeyEvent", { type: "keyUp", ...params }, targetSession);
          } else if ("x" in input) {
            const point = { x: input.x, y: input.y };
            await dispatch("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
            if (input.kind === "click") {
              const button = { ...point, button: "left", clickCount: 1 };
              boundary.throwIfAborted();
              await command(lifetime, "Input.dispatchMouseEvent", { type: "mousePressed", ...button }, targetSession);
              await command(lifetime, "Input.dispatchMouseEvent", { type: "mouseReleased", ...button }, targetSession);
            }
          }
          boundary.throwIfAborted();
        } catch (error) {
          observed = false;
          throw error;
        } finally { inputPending = false; }
      },
      close() { lifetime.removeEventListener("abort", end); return close(); },
    };
  } catch (error) {
    try { await close(); } catch (cleanupError) {
      throw Object.assign(new AggregateError([error, cleanupError], "Chrome startup cleanup failed."), { retryCleanup: close });
    }
    throw error;
  }
}
