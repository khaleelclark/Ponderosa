import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { processGroupAlive, terminateProcessGroup } from "@ponderosa/engines";
import { CdpConnection, findBrowserExecutable, spawnHostedDisplay } from "../chrome-cdp-driver.js";

interface Desktop {
  readonly width: number;
  readonly height: number;
  readonly lost: AbortSignal;
  frame(signal?: AbortSignal): Promise<Buffer>;
  input(input: unknown, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

const width = 1280;
const height = 800;
const run = promisify(execFile);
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

function mouseCoordinates(x: unknown, y: unknown): string[] {
  if (typeof x !== "number" || typeof y !== "number" || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
    throw new Error("Pointer coordinates are outside the private desktop.");
  }
  return ["mousemove", String(x), String(y)];
}

function keyChord(key: unknown): string {
  if (typeof key !== "string" || key.length > 64) throw new Error("Unsupported private desktop key.");
  const parts = key.split("+");
  const target = parts.pop()!;
  const chord = parts.map(part => part.toLowerCase().replace(/^control$/u, "ctrl"));
  if (!namedKeys.test(target) || new Set(chord).size !== chord.length || chord.some(part => !modifiers.has(part))) {
    throw new Error("Unsupported private desktop key.");
  }
  return [...chord, target === "Enter" ? "Return" : target].join("+");
}


const editor = `import tkinter as tk
window = tk.Tk(className="PonderosaEditor")
window.title("Ponderosa Editor")
window.geometry("${width}x${height}+0+0")
text = tk.Text(window, wrap="word", font=("Sans", 16), undo=True)
text.pack(fill="both", expand=True)
text.focus_set()
window.mainloop()
`;

export function linuxComputerUseAvailable(): boolean {
  return process.platform === "linux" && process.getuid?.() !== 0 &&
    ["/usr/bin/bwrap", "/usr/bin/Xvfb", "/usr/bin/xset", "/usr/bin/xdotool", "/usr/bin/python3"].every(existsSync);
}

/** The caller owns the exact profile lease. Launch aborts never fall back to a
 * host GUI, relaxed Chromium sandbox, or shared network namespace. */
export async function startLinuxComputerUse(options: {
  app: string;
  profileDir?: string;
  stateDir?: string;
  signal?: AbortSignal;
}): Promise<Desktop> {
  if (!linuxComputerUseAvailable()) throw new Error("Private Linux desktop dependencies are unavailable.");
  if (options.app !== "editor" && options.app !== "browser") throw new Error("Unsupported private desktop application.");
  options.signal?.throwIfAborted();
  if (options.stateDir) await assertPrivateDirectory(options.stateDir);
  const root = await mkdtemp(path.join(path.resolve(options.stateDir ?? tmpdir()), "ponderosa-computer-"));
  const authority = path.join(root, "Xauthority");
  const lost = new AbortController();
  let display: Awaited<ReturnType<typeof spawnHostedDisplay>> | undefined;
  let application: ChildProcess | undefined;
  let browser: CdpConnection | undefined;
  let closed = false;
  let draining: Promise<void> | undefined;
  let queue = Promise.resolve();

  const close = () => {
    closed = true;
    if (draining) return draining;
    draining = (async () => {
      await queue;
      if (application) {
        if (browser && processGroupAlive(application)) {
          void browser.send("Browser.close").catch(() => undefined);
          const deadline = Date.now() + 2000;
          while (processGroupAlive(application) && Date.now() < deadline) await delay(25);
        }
        await terminateProcessGroup(application, { label: "private computer application", termGraceMs: 2000, killConfirmationMs: 3000 });
        application = undefined;
      }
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
    const uid = process.getuid!(), gid = process.getgid!();
    const passwd = path.join(root, "passwd"), group = path.join(root, "group");
    await writeFile(passwd, `desktop:x:${uid}:${gid}:Private desktop:/home/desktop:/bin/false\n`, { mode: 0o600 });
    await writeFile(group, `desktop:x:${gid}:\n`, { mode: 0o600 });

    const chrome = options.app === "browser";
    const sandbox = [
      "--unshare-all", "--unshare-user", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/home/desktop", "--tmpfs", "/run",
      "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin",
      "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
      "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--ro-bind-try", "/usr/libexec", "/usr/libexec",
      "--ro-bind-try", "/usr/share/fonts", "/usr/share/fonts",
      "--ro-bind-try", "/usr/share/tcltk", "/usr/share/tcltk",
      "--ro-bind-try", "/usr/share/X11", "/usr/share/X11",
      "--ro-bind-try", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
      "--ro-bind", passwd, "/etc/passwd", "--ro-bind", group, "/etc/group",
      "--setenv", "HOME", "/home/desktop", "--setenv", "LANG", "C.UTF-8",
      "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "NO_AT_BRIDGE", "1",
      "--setenv", "XAUTHORITY", "/run/computer.Xauthority", "--setenv", "XAUTHLOCALHOSTNAME", hostname(),
      "--chdir", "/home/desktop",
    ];
    let command: string[];
    if (chrome) {
      const executable = findBrowserExecutable("");
      if (!executable) throw new Error("Chrome or Chromium is required for the private Browser app.");
      const browserBinary = await realpath(executable);
      if (browserBinary.startsWith("/opt/google/chrome/")) {
        sandbox.push("--ro-bind", "/opt/google/chrome", "/opt/google/chrome");
      } else if (!browserBinary.startsWith("/usr/bin/") && !browserBinary.startsWith("/usr/lib/")) {
        throw new Error("The browser binary is outside the supported system locations.");
      }
      const profile = options.profileDir ? path.resolve(options.profileDir) : path.join(root, "browser");
      await mkdir(profile, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
      await assertPrivateDirectory(profile);
      try {
        await lstat(path.join(profile, "SingletonLock"));
        throw new Error("The authorized browser profile is already in use or needs recovery.");
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      sandbox.push("--bind", profile, "/profile");
      command = [browserBinary, "--user-data-dir=/profile", "--ozone-platform=x11", "--remote-debugging-pipe",
        "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions",
        "--disable-dev-shm-usage", "--class=ponderosa-computer-browser", `--window-size=${width},${height}`,
        "--window-position=0,0", "about:blank"];
    } else {
      const script = path.join(root, "editor.py");
      await writeFile(script, editor, { mode: 0o600 });
      sandbox.push("--ro-bind", script, "/run/editor.py");
      command = ["/usr/bin/python3", "-I", "/run/editor.py"];
    }

    display = await spawnHostedDisplay("/usr/bin/Xvfb", undefined, { width, height }, options.signal, (binary, args, spawnOptions) => {
      writeFileSync(authority, xAuthority(args[0]!), { mode: 0o600 });
      return spawn(binary, [...args, "-auth", authority, "-fbdir", root], spawnOptions);
    });
    const socket = "/tmp/.X11-unix/X" + display.display.slice(1);
    sandbox.push("--ro-bind", socket, socket, "--ro-bind", authority, "/run/computer.Xauthority",
      "--setenv", "DISPLAY", display.display);
    const hostEnv = { DISPLAY: display.display, XAUTHORITY: authority, HOME: root, LANG: "C.UTF-8", PATH: "/usr/bin:/bin" };
    const xdo = (args: string[]) => run("/usr/bin/xdotool", args, { env: hostEnv, timeout: 3000, maxBuffer: 8192 });
    await run("/usr/bin/xset", ["q"], { env: hostEnv, timeout: 3000, maxBuffer: 8192 });
    options.signal?.throwIfAborted();

    const observeLoss = () => { if (!closed) lost.abort(Error("Private desktop process exited.")); };
    display.child.once("exit", observeLoss);
    application = spawn("/usr/bin/bwrap", [...sandbox, "--", ...command], {
      cwd: root, env: {}, detached: true, stdio: ["ignore", "ignore", "pipe", ...(chrome ? ["pipe", "pipe"] as const : [])],
    });
    application.once("error", observeLoss);
    application.once("exit", observeLoss);
    let stderr = "";
    application.stderr?.on("data", chunk => { if (stderr.length < 4096) stderr += String(chunk).slice(0, 4096 - stderr.length); });
    if (chrome) browser = new CdpConnection(application.stdio[3] as Writable, application.stdio[4] as Readable);
    const deadline = Date.now() + 8000;
    let windowId: string | undefined;
    while (!lost.signal.aborted && Date.now() < deadline) {
      options.signal?.throwIfAborted();
      const selector = chrome ? ["--class", "^ponderosa-computer-browser$"] : ["--name", "^Ponderosa Editor$"];
      const found = await xdo(["search", "--onlyvisible", ...selector]).catch(() => undefined);
      windowId = found?.stdout.trim().split("\n").at(-1);
      if (windowId && /^\d+$/u.test(windowId)) break;
      await delay(40);
    }
    if (!windowId || lost.signal.aborted) {
      if (chrome && /sandbox|namespace/i.test(stderr)) throw new Error("Chromium's normal sandbox could not start in the private desktop.");
      throw new Error("The application could not start in the private desktop sandbox.");
    }
    await xdo(["windowfocus", windowId]);
    options.signal?.throwIfAborted();
    lost.signal.throwIfAborted();

    function serialized<T>(work: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
      const task = queue.then(() => {
        signal?.throwIfAborted();
        if (closed || lost.signal.aborted) throw new Error("Private computer desktop is closed.");
        return work();
      });
      queue = task.then(() => {}, () => {});
      return task;
    }

    return {
      width, height, close, lost: lost.signal,
      frame: (signal?: AbortSignal) => serialized(async () => framebufferPng(await readFile(path.join(root, "Xvfb_screen0"), { signal })), signal),
      input: (value: unknown, signal?: AbortSignal) => serialized(async () => {
        if (!value || typeof value !== "object") throw new Error("Unsupported private desktop input.");
        const input = value as Record<string, unknown>;
        switch (input.kind) {
          case "click": await xdo([...mouseCoordinates(input.x, input.y), "click", "1"]); break;
          case "move": await xdo(mouseCoordinates(input.x, input.y)); break;
          case "key": await xdo(["key", "--clearmodifiers", keyChord(input.key)]); break;
          case "type": {
            const text = input.text;
            if (typeof text !== "string" || !text.length || Buffer.byteLength(text) > 1024 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text)) {
              throw new Error("Private desktop text must be at most 1024 bytes without control characters.");
            }
            await xdo(["type", "--clearmodifiers", "--delay", "0", "--", text]);
            break;
          }
          default: throw new Error("Unsupported private desktop input.");
        }
      }, signal),
    };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Private computer startup and teardown failed."); }
    throw error;
  }
}
