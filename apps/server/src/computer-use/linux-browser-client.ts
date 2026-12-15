import { accessSync, constants, lstatSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import type { ComputerUseInput } from "@ponderosa/core";
import { validateBrowserUrl } from "../browser-security.js";
import { ComputerUseError, type ComputerUseDesktop } from "./session.js";

const endpoint = "/run/ponderosa-linux-browser/broker.sock";
const profilePattern = /^[a-z0-9]{32,64}$/u;
const maxReply = 6 * 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function linuxBrowserBrokerAvailable(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const parent = lstatSync("/run/ponderosa-linux-browser");
    const socket = lstatSync(endpoint);
    accessSync(endpoint, constants.W_OK);
    return parent.isDirectory() && parent.uid === 0 &&
      !(parent.mode & 0o022) && socket.isSocket() && socket.uid === 0;
  } catch {
    return false;
  }
}

async function connect(): Promise<Socket> {
  if (!linuxBrowserBrokerAvailable()) throw new Error("The Linux Browser broker has not been provisioned.");
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    const timeout = setTimeout(() => socket.destroy(new Error("Linux Browser broker connection timed out.")), 3000);
    socket.on("error", reject);
    socket.once("close", () => clearTimeout(timeout));
    socket.once("connect", () => {
      clearTimeout(timeout);
      resolve(socket);
    });
  });
}

function exchange(socket: Socket, request: object, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error("Linux Browser connection is closed."));
    const chunks: Buffer[] = [];
    let size = 0;
    const close = () => finish(new Error("Linux Browser connection was lost."));
    const timeout = setTimeout(() => {
      finish(new Error("Linux Browser broker reply timed out."));
      socket.destroy();
    }, timeoutMs);
    function finish(error?: Error, result?: Record<string, unknown>): void {
      clearTimeout(timeout);
      socket.off("data", receive);
      socket.off("close", close);
      if (error) reject(error);
      else resolve(result!);
    }
    function receive(chunk: Buffer): void {
      size += chunk.length;
      chunks.push(chunk);
      if (size > maxReply) {
        finish(new Error("Linux Browser reply exceeded its limit."));
        socket.destroy();
        return;
      }
      const end = chunk.indexOf(10);
      if (end < 0) return;
      try {
        if (end !== chunk.length - 1) throw new Error();
        const parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        finish(undefined, parsed as Record<string, unknown>);
      } catch {
        finish(new Error("Invalid Linux Browser broker reply."));
        socket.destroy();
      }
    }
    socket.on("data", receive);
    socket.once("close", close);
    socket.write(JSON.stringify(request) + "\n");
  });
}

async function idle(profileId: string): Promise<void> {
  const socket = await connect();
  try {
    const result = await exchange(socket, { op: "idle", profileId }, 25_000);
    if (result.closed !== true) throw new Error("Linux Browser seat teardown has not been confirmed.");
  } finally {
    socket.destroy();
  }
}

export async function startLinuxBrokeredBrowser(options: {
  profileId: string;
  signal: AbortSignal;
  initialUrl?: string;
}): Promise<ComputerUseDesktop> {
  const { profileId, signal } = options;
  if (!profilePattern.test(profileId)) throw new Error("Linux Browser requires a provisioned profile ID.");
  const initialUrl = options.initialUrl ? new URL(validateBrowserUrl(options.initialUrl)) : undefined;
  if (initialUrl && (initialUrl.protocol !== "https:" || initialUrl.port)) {
    throw new Error("Linux Browser requires an approved HTTPS origin on port 443.");
  }
  signal.throwIfAborted();
  const socket = await connect();
  if (signal.aborted) {
    socket.destroy();
    signal.throwIfAborted();
  }
  let admitted: Record<string, unknown> | undefined;
  try {
    admitted = await exchange(socket, { op: "open", profileId }, 30_000);
    if (admitted.error === "private_pids_unavailable") {
      throw new ComputerUseError(503, "private_pids_unavailable",
        "Linux Browser requires a running systemd 257 or later with private PID namespaces. Use the offline Editor on Ubuntu 24.04.");
    }
    if (admitted.ready !== true) throw new Error("The Linux Browser broker denied this profile.");
    if (initialUrl) {
      const navigation = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const location = initialUrl.href;
      const startupInput = async (input: ComputerUseInput) => {
        navigation.throwIfAborted();
        const result = await exchange(socket, { op: "input", input }, 5000);
        if (result.ok !== true) throw new Error("Linux Browser navigation was refused.");
      };
      await startupInput({ kind: "key", key: "Control+l" });
      // The normal browser input remains bounded to 1 KiB. The launch URL has
      // its own bound and is typed in the private seat before publishing a view.
      for (let offset = 0; offset < location.length; offset += 32) {
        await startupInput({ kind: "type", text: location.slice(offset, offset + 32) });
      }
      await startupInput({ kind: "key", key: "Enter" });
      navigation.throwIfAborted();
    }
    signal.throwIfAborted();
  } catch (failure) {
    socket.destroy();
    if (!admitted?.error) {
      try { await idle(profileId); }
      catch (cleanup) {
        throw Object.assign(new AggregateError([failure, cleanup], "Linux Browser startup cleanup is pending."), {
          retryCleanup: () => idle(profileId),
        });
      }
    }
    throw failure;
  }

  const lost = new AbortController();
  let closing: Promise<void> | undefined;
  let closed = false;
  let queue = Promise.resolve();
  socket.once("close", () => {
    if (!closed) lost.abort(new Error("Linux Browser seat disconnected."));
  });
  function assertCurrent(actionSignal: AbortSignal): void {
    signal.throwIfAborted();
    actionSignal.throwIfAborted();
    lost.signal.throwIfAborted();
    if (closed) throw new Error("The Linux Browser seat is closed.");
  }
  function serialized<T>(actionSignal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const next = queue.then(async () => {
      assertCurrent(actionSignal);
      const result = await operation();
      assertCurrent(actionSignal);
      return result;
    });
    queue = next.then(() => {}, () => {});
    return next;
  }
  const close = () => {
    if (closing) return closing;
    closed = true;
    signal.removeEventListener("abort", abort);
    closing = (async () => {
      await queue;
      try {
        const result = await exchange(socket, { op: "close" }, 28_000);
        if (result.closed !== true) throw new Error();
      } catch {
        socket.destroy();
        await idle(profileId);
      } finally {
        socket.destroy();
      }
    })().catch(error => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
  const abort = () => { void close().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();

  const inputPart = async (input: ComputerUseInput, actionSignal: AbortSignal) => {
    assertCurrent(actionSignal);
    const result = await exchange(socket, { op: "input", input }, 5000);
    if (result.ok !== true) throw new Error("Linux Browser input was refused.");
  };
  return {
    width: 1280, height: 800, close, lost: lost.signal,
    frame: actionSignal => serialized(actionSignal, async () => {
      const result = await exchange(socket, { op: "frame" }, 8000);
      if (typeof result.frame !== "string") throw new Error("Linux Browser frame is unavailable.");
      const png = Buffer.from(result.frame, "base64");
      if (png.length > 4 * 1024 * 1024 || !png.subarray(0, 8).equals(signature)) {
        throw new Error("Invalid Linux Browser frame.");
      }
      return png;
    }),
    input: (input, actionSignal) => serialized(actionSignal, async () => {
      if (input.kind !== "type") return inputPart(input, actionSignal);
      if (!input.text || Buffer.byteLength(input.text) > 1024 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(input.text)) {
        throw new Error("Unsupported Linux Browser text.");
      }
      const characters = Array.from(input.text);
      for (let offset = 0; offset < characters.length; offset += 32) {
        await inputPart({ kind: "type", text: characters.slice(offset, offset + 32).join("") }, actionSignal);
      }
    }),
  };
}
