import { chmod, lstat, realpath } from "node:fs/promises";
import { BlockList, createConnection, createServer, isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(address, prefix);

const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const maxHeaderBytes = 8192;
const idleMs = 30_000;

interface Destination {
  hostname: string;
  address: string;
}

interface RelayOptions {
  socketPath: string;
  destinations: readonly Destination[];
  /** The provisioner supplies external ingress addresses as well as local Engine addresses. */
  blockedAddresses: readonly string[];
  assertCurrent(): void;
  signal: AbortSignal;
}

function hostAddress(address: string): boolean {
  return Object.values(networkInterfaces()).some(entries => entries?.some(entry => entry.address === address));
}

function approvedHostname(header: string): string | undefined {
  const [line, ...fields] = header.split("\r\n");
  const authority = /^CONNECT ([a-z0-9.-]+:443) HTTP\/1\.1$/u.exec(line ?? "")?.[1];
  if (!authority || !hostnamePattern.test(authority.slice(0, -4)) || fields.length > 32) return;
  const headers = new Map<string, string>();
  for (const field of fields) {
    const match = /^([A-Za-z0-9-]+):[ \t]*([\x20-\x7e]+)$/u.exec(field);
    if (!match) return;
    const key = match[1]!.toLowerCase();
    if (headers.has(key) || key === "content-length" || key === "transfer-encoding" || key === "upgrade") return;
    headers.set(key, match[2]!.trim());
  }
  if (headers.get("host") === authority) return authority.slice(0, -4);
}

/** Per-lease relay for a private Browser namespace. Provisioned IPv4 pins avoid a
 * second DNS lookup or a fallback path to the pinned hostname. */
export async function startLinuxBrowserRelay(options: RelayOptions): Promise<{ close(): Promise<void> }> {
  const parent = path.dirname(options.socketPath);
  const directory = await lstat(parent);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) ||
      parent !== await realpath(parent)) throw new Error("Browser relay requires a private socket directory.");
  const blocked = new Set(options.blockedAddresses);
  if (!blocked.size || [...blocked].some(address => !isIPv4(address))) {
    throw new Error("Browser relay requires the provisioned Engine IPv4 exclusions.");
  }
  const usable = (address: string) => isIPv4(address) && !nonPublic.check(address) && !blocked.has(address) && !hostAddress(address);
  const destinations = new Map<string, string>();
  for (const { hostname, address } of options.destinations) {
    if (!hostnamePattern.test(hostname) || !usable(address) || destinations.has(hostname)) {
      throw new Error("Invalid Browser relay destination.");
    }
    destinations.set(hostname, address);
  }
  if (!destinations.size) throw new Error("Browser relay requires an approved destination.");
  options.signal.throwIfAborted();
  options.assertCurrent();

  const clients = new Set<Socket>();
  const server = createServer(client => {
    clients.add(client);
    const headerDeadline = setTimeout(() => client.destroy(), 5_000);
    headerDeadline.unref();
    client.on("error", () => client.destroy());
    client.on("close", () => {
      clearTimeout(headerDeadline);
      clients.delete(client);
    });
    client.setTimeout(5_000, () => client.destroy());
    const decline = () => {
      client.removeListener("data", read);
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    const current = () => {
      try {
        options.signal.throwIfAborted();
        options.assertCurrent();
        return true;
      } catch {
        return false;
      }
    };
    let header = Buffer.alloc(0);
    function read(chunk: Buffer): void {
      if (header.length + chunk.length > maxHeaderBytes) return decline();
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.removeListener("data", read);
      client.pause();
      clearTimeout(headerDeadline);
      if (end + 4 !== header.length || header.some(byte => byte > 127)) return decline();
      const hostname = approvedHostname(header.subarray(0, end).toString("ascii"));
      const destination = hostname && destinations.get(hostname);
      if (!destination || !usable(destination) || !current()) return decline();

      const upstream = createConnection({ host: destination, family: 4, port: 443 });
      client.once("close", () => upstream.destroy());
      upstream.once("error", () => client.destroy());
      upstream.setTimeout(5_000, () => upstream.destroy());
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        if (!usable(destination) || !current()) {
          decline();
          return;
        }
        client.setTimeout(idleMs);
        upstream.setTimeout(idleMs);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        client.pipe(upstream);
        upstream.pipe(client);
      });
    }
    client.on("data", read);
  });
  server.maxConnections = 24;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    options.signal.removeEventListener("abort", abort);
    for (const client of clients) client.destroy();
    closing = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return closing;
  }
  const abort = () => { void close().catch(() => undefined); };
  server.on("error", abort);
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    await chmod(options.socketPath, 0o600);
    options.signal.throwIfAborted();
    options.assertCurrent();
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
