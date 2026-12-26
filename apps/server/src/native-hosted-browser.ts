import { desktopStartupDiagnostics } from "./desktop-startup-diagnostics.js";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, promises as fs } from "@ponderosa/native-host/fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { processGroupAlive, runtimeProcessIdentity, terminateProcessGroup } from "@ponderosa/engines";
import { ApprovedChromeConnection } from "./approved-chrome-connection.js";
import { CHILD_BROWSER_PROFILE_PATH, openBrowserProfileDescriptor } from "./browser-profile-launch.js";
import { BrowserLaunchNotStartedError, ChromeCdpDriver, spawnHostedDisplay, type BrowserDriver, type BrowserDriverFactory, type BrowserDriverLaunchOptions, type BrowserPagesInfo } from "./chrome-cdp-driver.js";

export async function createNativeHostedBrowser(executable: string, profileDir: string, onConsole: Parameters<BrowserDriverFactory>[1], publish: Parameters<BrowserDriverFactory>[2], onPageEvent: Parameters<BrowserDriverFactory>[3], launch: BrowserDriverLaunchOptions): Promise<BrowserDriver> {
  if (process.platform !== "linux") throw new Error("Native hosted desktop controls are available on Linux only; use the in-app browser on this host.");
  const diagnostics = desktopStartupDiagnostics("native-browser");
  const containment = launch.containment;
  const spawnOwned = containment ? containment.spawn.bind(containment) : spawn;
  const run = containment ? containment.execFile.bind(containment) : promisify(execFile);
  const wait = (milliseconds: number) => new Promise<void>((resolve, reject) => {
    if (launch.signal?.aborted) { reject(new Error("browser launch cancelled")); return; }
    const timer = setTimeout(finish, milliseconds);
    const cancel = () => { clearTimeout(timer); cleanup(); reject(new Error("browser launch cancelled")); };
    const cleanup = () => launch.signal?.removeEventListener("abort", cancel);
    function finish() { cleanup(); resolve(); }
    launch.signal?.addEventListener("abort", cancel, { once: true });
  });
  launch.signal?.throwIfAborted();
  if (!existsSync("/usr/bin/Xvfb") || !existsSync("/usr/bin/x11vnc")) throw new BrowserLaunchNotStartedError("Manual hosted browsing requires Xvfb and x11vnc on this host.");
  const root = await fs.mkdtemp(path.join(tmpdir(), "ponderosa-desktop-"));
  const socketPath = path.join(root, "desktop.sock");
  const readOnlySocketPath = path.join(root, "desktop-view.sock");
  const children: ChildProcess[] = [];
  const authority = {};
  let published = false, closed = false, revision = 0;
  let state: "manual" | "connecting" | "automation" = "manual";
  let connection: ApprovedChromeConnection | undefined, driver: ChromeCdpDriver | undefined;
  let approval: AbortController | undefined;
  let returnPage: ReturnType<ChromeCdpDriver["activePageIdentity"]>;
  let connectionFailure: string | undefined;
  let fixtureSealedAtDisconnect = false;
  let pages: BrowserPagesInfo = { activePageId: "manual", pages: [{ pageId: "manual", url: "about:blank", title: "Manual browser", active: true, isNew: false, closable: false }] };
  let display: Awaited<ReturnType<typeof spawnHostedDisplay>> | undefined;
  const pause = async () => {
    revision++; state = "manual";
    const previousApproval = approval; approval = undefined; previousApproval?.abort();
    const previousDriver = driver, previousConnection = connection;
    returnPage = previousDriver?.activePageIdentity() ?? returnPage;
    // The broker must still be able to check the seal while CDP is detached.
    fixtureSealedAtDisconnect ||= previousDriver?.fixturePreparationSealed() === true;
    driver = undefined; connection = undefined;
    previousDriver?.detachMechanics(); previousConnection?.disconnect();
  };
  const close = async () => {
    closed = true; await pause();
    const results = await Promise.allSettled(children.map(child => terminateProcessGroup(child, { label: "native browser", termGraceMs: 2000, killConfirmationMs: 2000 })));
    if (results.some(result => result.status === "rejected") || children.some(child => processGroupAlive(child))) throw new Error("Native browser process cleanup could not be confirmed.");
    await containment?.close();
    if (display) await fs.rm(display.reservationPath, { force: true });
    await fs.rm(root, { recursive: true, force: true });
    if (!launch.retainProfile) await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    diagnostics?.phase("cleanup-complete");
  };
  const verifyContainedTermination = () => containment?.verifyContainedTermination() === true;
  const track = (child: ChildProcess, complete = false) => {
    children.push(child);
    publish?.({ terminationAuthority: authority, processIdentity: runtimeProcessIdentity(child), isAlive: () => children.some(child => processGroupAlive(child)), close, verifyContainedTermination }, { complete, coversReturnedDriver: complete });
    if (publish) published = true;
  };
  let phase = "display-startup";
  try {
    await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
    display = await spawnHostedDisplay("/usr/bin/Xvfb", value => { display = value; diagnostics?.observe(value.child, "display"); track(value.child); return published; }, { width: 2560, height: 2560 }, launch.signal, spawnOwned);
    diagnostics?.phase("display-ready");
    phase = "chrome-spawn";
    const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "XDG_RUNTIME_DIR", "LANG", "LC_ALL"].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
    const profile = await openBrowserProfileDescriptor(profileDir);
    let chrome: ChildProcess;
    try {
      chrome = spawnOwned(executable, [`--user-data-dir=${CHILD_BROWSER_PROFILE_PATH}`, "--no-first-run", "--no-default-browser-check", ...(launch.connectOnOpen ? ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"] : []), "--force-device-scale-factor=2", "--window-size=1280,720", "--window-position=0,0", launch.initialUrl ?? "about:blank"], { env: { ...env, DISPLAY: display.display }, stdio: ["ignore", "ignore", diagnostics ? "pipe" : "ignore", "ignore", "ignore", profile!.fd], detached: true });
      diagnostics?.observe(chrome, "chrome");
      track(chrome);
    } finally {
      await profile?.close();
    }
    const displayEnv = { ...env, DISPLAY: display.display };
    phase = "window-search";
    let windowId = "";
    let searchError: object | undefined;
    const windowDeadline = Date.now() + 10_000;
    while (!windowId) {
      launch.signal?.throwIfAborted();
      const result = await run("/usr/bin/xdotool", ["search", "--onlyvisible", "--class", "google-chrome"], { env: displayEnv, timeout: 1000 }).catch(error => { searchError = diagnostics?.commandError(error); return undefined; });
      windowId = result?.stdout.trim().split(/\s+/)[0] ?? "";
      if (!/^\d+$/.test(windowId)) windowId = "";
      if (Date.now() > windowDeadline) {
        diagnostics?.phase("window-search-expired", { chromeAlive: processGroupAlive(chrome), searchError });
        throw new Error("Native browser window did not appear.");
      }
      if (!windowId) await wait(50);
    }
    diagnostics?.phase("window-found");
    phase = "vnc-readiness";
    // Capture the screen region occupied by Chrome, including native menus and
    // permission dialogs, rather than only its drawable or the whole desktop.
    const vncArgs = ["-display", display.display, "-sid", windowId, "-rfbport", "0", "-nopw", "-forever", "-shared", "-nosel", "-noxdamage", "-quiet"];
    const vnc = spawnOwned("/usr/bin/x11vnc", [...vncArgs, "-unixsock", socketPath], { env: displayEnv, stdio: diagnostics ? ["ignore", "ignore", "pipe"] : "ignore", detached: true });
    const viewer = spawnOwned("/usr/bin/x11vnc", [...vncArgs, "-viewonly", "-unixsock", readOnlySocketPath], { env: displayEnv, stdio: diagnostics ? ["ignore", "ignore", "pipe"] : "ignore", detached: true });
    diagnostics?.observe(vnc, "vnc");
    diagnostics?.observe(viewer, "vnc");
    track(viewer);
    let spawnFailed = false;
    chrome.on("error", () => { spawnFailed = true; }); vnc.on("error", () => { spawnFailed = true; }); viewer.on("error", () => { spawnFailed = true; });
    track(vnc, true);
    const deadline = Date.now() + 5000;
    while (!existsSync(socketPath) || !existsSync(readOnlySocketPath)) {
      launch.signal?.throwIfAborted();
      if (spawnFailed || !processGroupAlive(vnc) || !processGroupAlive(chrome) || Date.now() > deadline) throw new Error("Manual browser display failed to start.");
      await wait(25);
    }
    launch.signal?.throwIfAborted();
    await fs.chmod(socketPath, 0o600);
    await fs.chmod(readOnlySocketPath, 0o600);
    diagnostics?.phase("vnc-ready");
    phase = "browser-attachment";
    if (launch.connectOnOpen) {
      const endpointDeadline = Date.now() + 5_000;
      while (!existsSync(path.join(profileDir, "DevToolsActivePort"))) {
        launch.signal?.throwIfAborted();
        if (!processGroupAlive(chrome) || Date.now() > endpointDeadline) throw new Error("Ponderosa could not connect to its new browser. No replacement was opened.");
        await wait(50);
      }
      const connected = await ApprovedChromeConnection.connect(profileDir, { signal: launch.signal, approvalTimeoutMs: 5_000 });
      let attached: ChromeCdpDriver | undefined;
      try {
        attached = await ChromeCdpDriver.attachOwned(chrome, display, connected, profileDir, onConsole, onPageEvent, authority);
        launch.signal?.throwIfAborted();
        pages = await attached.pages();
        launch.signal?.throwIfAborted();
        connection = connected; driver = attached; state = "automation"; revision++;
        connected.onClose(() => { if (connection === connected && !closed) { connectionFailure = connected.failureReason(); void pause(); } });
      } catch (error) { attached?.detachMechanics(); connected.disconnect(); throw error; }
    }
    diagnostics?.finish("startup-complete");
    const own: Partial<BrowserDriver> = {
      verifyContainedTermination,
      fixturePreparationSealed: () => fixtureSealedAtDisconnect || driver?.fixturePreparationSealed() === true,
      terminationAuthority: authority, processIdentity: runtimeProcessIdentity(chrome),
      isAlive: () => processGroupAlive(chrome) && processGroupAlive(vnc) && processGroupAlive(viewer) && Boolean(display && processGroupAlive(display.child)), close,
      manualState: () => state,
      manualSocket: (readOnly = false) => { if (closed) throw new Error("Browser display is closed."); return readOnly ? readOnlySocketPath : socketPath; },
      resizeDesktop: async size => {
        if (closed || !Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width < 320 || size.width > 1280 || size.height < 200 || size.height > 1280) throw new Error("Invalid browser display size.");
        await run("/usr/bin/xdotool", ["windowsize", "--sync", windowId, String(size.width * 2), String(size.height * 2)], { env: displayEnv, timeout: 5000 });
      },
      controlRevision: () => revision,
      pauseAutomation: pause,
      openLink: async url => {
        if (closed || state === "connecting" || !processGroupAlive(chrome)) throw new Error("Browser is not ready to open a link.");
        if (state === "automation" && driver) { await driver.newPage(); await driver.navigate(url); return; }
        if (!existsSync("/usr/bin/xdotool")) throw new Error("Opening links in the native browser requires xdotool on the host.");
        const options = { env: { ...env, DISPLAY: display!.display }, timeout: 5000 };
        await run("/usr/bin/xdotool", ["key", "--clearmodifiers", "ctrl+t"], options);
        await new Promise(resolve => setTimeout(resolve, 150));
        await run("/usr/bin/xdotool", ["type", "--clearmodifiers", "--delay", "0", "--", url], options);
        await run("/usr/bin/xdotool", ["key", "--clearmodifiers", "Return"], options);
      },
      resumeAutomation: async () => {
        if (closed || state !== "manual") throw new Error("Manual browser state changed.");
        state = "connecting"; revision++;
        const controller = new AbortController(); approval = controller;
        let connected: ApprovedChromeConnection | undefined;
        try {
          connected = await ApprovedChromeConnection.connect(profileDir, { signal: controller.signal });
          if (closed || controller.signal.aborted) throw new Error("Browser resume cancelled.");
          connection = connected;
          const attached = await ChromeCdpDriver.attachOwned(chrome, display!, connected, profileDir, onConsole, onPageEvent, authority, returnPage);
          if (closed || controller.signal.aborted) { attached.detachMechanics(); throw new Error("Browser resume cancelled."); }
          const nextPages = await attached.pages();
          if (closed || controller.signal.aborted) { attached.detachMechanics(); throw new Error("Browser resume cancelled."); }
          driver = attached; pages = nextPages; returnPage = undefined;
          connectionFailure = undefined;
          state = "automation"; revision++;
          connected.onClose(() => { if (connection === connected && !closed) { connectionFailure = connected!.failureReason(); void pause(); } });
        } catch (error) { connected?.disconnect(); if (approval === controller) await pause(); throw error; }
        finally { if (approval === controller) approval = undefined; }
      },
      pages: async () => { if (state === "automation" && driver) pages = await driver.pages(); return pages; },
      recordingDiscard: async () => { await driver?.recordingDiscard(); },
      stopNetworkObservation: async () => { await driver?.stopNetworkObservation(); },
      cancelPendingFileChooser: async reason => { if (driver) await driver.cancelPendingFileChooser(reason); },
      viewport: pageId => driver?.viewport(pageId) ?? { width: 1280, height: 720 },
    };
    return new Proxy(own as BrowserDriver, { get(target, key) {
      if (key in target) return Reflect.get(target, key);
      if (typeof key !== "string" || typeof Reflect.get(ChromeCdpDriver.prototype, key) !== "function") return undefined;
      if (["activity", "resizeViewport", "newPage"].includes(key) && (!driver || typeof Reflect.get(driver, key) !== "function")) return undefined;
      return (...args: unknown[]) => {
        if (closed || state !== "automation" || !driver) throw new Error("Browser is in manual mode. Resume agent control explicitly before agent actions.");
        const method = Reflect.get(driver, key);
        if (typeof method !== "function") throw new Error("Browser operation is unavailable.");
        const result = method.apply(driver, args);
        return result instanceof Promise ? result.catch((error: unknown) => { throw connectionFailure ? new Error(connectionFailure) : error; }) : result;
      };
    } });
  } catch (error) {
    diagnostics?.finish("startup-failed", { phase, cleanupOwner: published ? "published" : "local" });
    if (!published) await close();
    throw error;
  }
}
