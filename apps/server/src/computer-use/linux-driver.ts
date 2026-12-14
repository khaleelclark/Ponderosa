import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { processGroupAlive, terminateProcessGroup } from "@ponderosa/engines";
import { CdpConnection, findBrowserExecutable, spawnHostedDisplay } from "../chrome-cdp-driver.js";

export type LinuxComputerApp = "browser" | "notes";
export type LinuxComputerMouseButton = "left" | "middle" | "right";

export interface LinuxComputerDriver {
  readonly width: number;
  readonly height: number;
  isAlive(): boolean;
  openApp(app: LinuxComputerApp): Promise<void>;
  screenshot(): Promise<Buffer>;
  pointer(x: number, y: number): Promise<void>;
  click(x: number, y: number, button?: LinuxComputerMouseButton): Promise<void>;
  type(text: string): Promise<void>;
  key(key: string): Promise<void>;
  close(): Promise<void>;
}

const width = 1280;
const height = 800;
const run = promisify(execFile);
const buttons = new Map<LinuxComputerMouseButton, string>([["left", "1"], ["middle", "2"], ["right", "3"]]);
const namedKeys = /^(?:[A-Za-z0-9]|Return|Enter|Escape|Tab|space|BackSpace|Delete|Insert|Home|End|Page_Up|Page_Down|Left|Right|Up|Down|F(?:[1-9]|1[0-2]))$/u;
const modifiers = new Set(["ctrl", "alt", "shift", "super"]);

async function assertPrivateDirectory(directory: string): Promise<void> {
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.uid !== process.getuid!() || entry.mode & 0o077) {
    throw new Error("Computer use requires a private directory owned by the Engine user.");
  }
}

function xAuthority(display: string): Buffer {
  const fields = [hostname(), display.slice(1), "MIT-MAGIC-COOKIE-1"].map(value => Buffer.from(value));
  const familyLocal = Buffer.from([1, 0]);
  return Buffer.concat([familyLocal, ...[...fields, randomBytes(16)].flatMap(value => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return [length, value];
  })]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

// Xvfb's framebuffer is a native XWD dump. Admit only the fixed 24-depth,
// 32-bit RGB format launched by this driver.
function framebufferPng(frame: Buffer): Buffer {
  if (frame.length < 100) throw new Error("Incomplete private desktop frame.");
  const header = frame.readUInt32BE(0);
  const pixelOrder = frame.readUInt32BE(28);
  const stride = frame.readUInt32BE(48);
  const colors = frame.readUInt32BE(76);
  const start = header + colors * 12;
  if (header < 100 || frame.readUInt32BE(4) !== 7 || frame.readUInt32BE(8) !== 2 ||
      frame.readUInt32BE(12) !== 24 || frame.readUInt32BE(16) !== width || frame.readUInt32BE(20) !== height ||
      pixelOrder > 1 || frame.readUInt32BE(44) !== 32 || stride !== width * 4 ||
      frame.readUInt32BE(56) !== 0xff0000 || frame.readUInt32BE(60) !== 0x00ff00 ||
      frame.readUInt32BE(64) !== 0x0000ff || start + stride * height > frame.length) {
    throw new Error("Unsupported private desktop frame format.");
  }

  const scanline = width * 3 + 1;
  const rgb = Buffer.alloc(scanline * height);
  for (let y = 0; y < height; y++) {
    let input = start + y * stride;
    let output = y * scanline + 1;
    for (let x = 0; x < width; x++, input += 4) {
      rgb[output++] = frame[input + (pixelOrder ? 1 : 2)]!;
      rgb[output++] = frame[input + (pixelOrder ? 2 : 1)]!;
      rgb[output++] = frame[input + (pixelOrder ? 3 : 0)]!;
    }
  }
  const metadata = Buffer.alloc(13);
  metadata.writeUInt32BE(width);
  metadata.writeUInt32BE(height, 4);
  metadata[8] = 8;
  metadata[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", metadata), pngChunk("IDAT", deflateSync(rgb, { level: 1 })), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function mouseCoordinates(x: number, y: number): string[] {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error("Pointer coordinates are outside the private desktop.");
  }
  return ["mousemove", String(x), String(y)];
}

function keyChord(key: string): string {
  if (typeof key !== "string" || key.length > 64) throw new Error("Unsupported private desktop key.");
  const parts = key.split("+");
  const target = parts.pop()!;
  if (!namedKeys.test(target) || new Set(parts).size !== parts.length || parts.some(part => !modifiers.has(part))) {
    throw new Error("Unsupported private desktop key.");
  }
  return [...parts, target === "Enter" ? "Return" : target].join("+");
}

/** The caller owns the state root and exact profile lease. The launch signal
 * bounds startup, then session teardown must explicitly await close(). */
export async function createLinuxComputerDriver(options: {
  stateDir: string;
  browserProfileDir?: string;
  signal?: AbortSignal;
}): Promise<LinuxComputerDriver> {
  if (process.platform !== "linux" || process.getuid?.() === 0) throw new Error("Computer use requires a non-root Linux Engine.");
  options.signal?.throwIfAborted();
  await assertPrivateDirectory(options.stateDir);
  const root = await mkdtemp(path.join(path.resolve(options.stateDir), "computer-"));
  const authority = path.join(root, "Xauthority");
  const processes = new Map<ChildProcess, CdpConnection>();
  const applications = new Map<LinuxComputerApp, ChildProcess>();
  let display: Awaited<ReturnType<typeof spawnHostedDisplay>> | undefined;
  let closed = false;
  let draining: Promise<void> | undefined;
  let queue = Promise.resolve();

  const close = () => {
    closed = true;
    if (draining) return draining;
    draining = (async () => {
      await queue;
      const results = await Promise.allSettled([...processes].map(async ([child, connection]) => {
        if (processGroupAlive(child)) {
          void connection.send("Browser.close").catch(() => undefined);
          // Let Chrome flush its profile and remove its singleton lock.
          const deadline = Date.now() + 2000;
          while (processGroupAlive(child) && Date.now() < deadline) await delay(25);
        }
        await terminateProcessGroup(child, { label: "private computer application", termGraceMs: 2000, killConfirmationMs: 3000 });
        processes.delete(child);
      }));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Private computer application teardown failed.");
      if (display) {
        await terminateProcessGroup(display.child, { label: "private computer display", termGraceMs: 2000, killConfirmationMs: 3000 });
        await rm(display.reservationPath, { force: true });
        display = undefined;
      }
      await rm(root, { force: true, recursive: true });
    })().catch(error => { draining = undefined; throw error; });
    return draining;
  };

  try {
    const profile = options.browserProfileDir ? path.resolve(options.browserProfileDir) : path.join(root, "browser");
    const home = path.join(root, "home"), runtime = path.join(root, "runtime");
    for (const directory of [home, runtime, path.join(root, "notes")]) await mkdir(directory, { mode: 0o700 });
    await mkdir(profile, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    await assertPrivateDirectory(profile);
    const notes = path.join(root, "notes.html");
    await writeFile(notes, '<!doctype html><meta charset="utf-8"><title>Notes</title><textarea aria-label="Notes" autofocus style="box-sizing:border-box;width:100%;height:95vh;font:20px sans-serif"></textarea>', { mode: 0o600 });
    display = await spawnHostedDisplay("/usr/bin/Xvfb", undefined, { width, height }, options.signal, (binary, args, spawnOptions) => {
      writeFileSync(authority, xAuthority(args[0]!), { mode: 0o600 });
      return spawn(binary, [...args, "-auth", authority, "-fbdir", root], spawnOptions);
    });
    const env = { DISPLAY: display.display, XAUTHORITY: authority, HOME: home, XDG_RUNTIME_DIR: runtime,
      LANG: "C.UTF-8", PATH: "/usr/bin:/bin", NO_AT_BRIDGE: "1" };
    const xdo = (args: string[]) => run("/usr/bin/xdotool", args, { env, timeout: 3000, maxBuffer: 8192 });
    await run("/usr/bin/xset", ["q"], { env, timeout: 3000, maxBuffer: 8192 });
    options.signal?.throwIfAborted();

    const isAlive = () => !closed && display !== undefined && processGroupAlive(display.child);
    function serialized<T>(work: () => T | Promise<T>): Promise<T> {
      const task = queue.then(() => {
        if (!isAlive()) throw new Error("Private computer desktop is closed.");
        return work();
      });
      queue = task.then(() => {}, () => {});
      return task;
    }

    async function openApp(app: LinuxComputerApp): Promise<void> {
      if (app !== "browser" && app !== "notes") throw new Error("Unsupported private desktop application.");
      let child = applications.get(app);
      if (!child || !processGroupAlive(child)) {
        const appProfile = app === "browser" ? profile : path.join(root, "notes");
        // Chrome forwards launches into a running profile. Never let a private
        // launch reuse an already-running desktop outside this driver.
        try {
          await lstat(path.join(appProfile, "SingletonLock"));
          throw new Error("The authorized browser profile is already in use or needs recovery.");
        } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        }
        if (closed) throw new Error("Private computer desktop is closed.");
        const url = app === "browser" ? "about:blank" : `--app=${pathToFileURL(notes).href}`;
        const executable = findBrowserExecutable("");
        if (!executable) throw new Error("Chrome or Chromium is required for private desktop applications.");
        child = spawn(executable, [
          `--user-data-dir=${appProfile}`, "--ozone-platform=x11", "--remote-debugging-pipe",
          "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions",
          `--window-size=${width},${height}`, "--window-position=0,0", url,
        ], { cwd: root, env, detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
        child.on("error", () => {});
        const connection = new CdpConnection(child.stdio[3] as Writable, child.stdio[4] as Readable);
        processes.set(child, connection);
        applications.set(app, child);
      }
      const deadline = Date.now() + 8000;
      while (!closed && processGroupAlive(child) && Date.now() < deadline) {
        const found = await xdo(["search", "--onlyvisible", "--pid", String(child.pid)]).catch(() => undefined);
        const windowId = found?.stdout.trim().split("\n").at(-1);
        if (windowId && /^\d+$/u.test(windowId)) {
          await xdo(["windowraise", windowId, "windowfocus", windowId]);
          return;
        }
        await delay(40);
      }
      throw new Error("Private desktop application did not open.");
    }

    return {
      width, height, isAlive, close,
      openApp: app => serialized(() => openApp(app)),
      screenshot: () => serialized(async () => framebufferPng(await readFile(path.join(root, "Xvfb_screen0")))),
      pointer: (x, y) => serialized(async () => { await xdo(mouseCoordinates(x, y)); }),
      click: (x, y, button = "left") => serialized(async () => {
        const code = buttons.get(button);
        if (!code) throw new Error("Unsupported private desktop mouse button.");
        await xdo([...mouseCoordinates(x, y), "click", code]);
      }),
      type: text => serialized(async () => {
        if (typeof text !== "string" || !text.length || [...text].length > 1000 || /[\u0000-\u001f\u007f]/u.test(text)) {
          throw new Error("Private desktop text must be one line of at most 1000 characters.");
        }
        await xdo(["type", "--clearmodifiers", "--delay", "0", "--", text]);
      }),
      key: key => serialized(async () => { await xdo(["key", "--clearmodifiers", keyChord(key)]); }),
    };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Private computer startup and teardown failed."); }
    throw error;
  }
}
