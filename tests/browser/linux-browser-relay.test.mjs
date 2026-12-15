import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { startLinuxBrowserRelay } from "../../apps/server/dist/computer-use/linux-browser-relay.js";

const skip = process.platform !== "linux";
const request = (socketPath, bytes) => new Promise((resolve, reject) => {
  const socket = createConnection(socketPath, () => socket.write(bytes));
  let body = "";
  socket.setEncoding("ascii").on("data", chunk => { body += chunk; });
  socket.once("error", reject);
  socket.once("end", () => resolve(body));
  socket.setTimeout(2_000, () => socket.destroy(Error("Missing relay refusal.")));
});

test("Linux Browser relay rejects malformed, foreign and revoked CONNECTs and drains on abort", { skip, timeout: 15_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "browser-relay-"));
  const socketPath = path.join(directory, "browser.sock");
  const controller = new AbortController();
  let revoked = false;
  let checks = 0;
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = {
    socketPath, signal: controller.signal, blockedAddresses: ["11.22.33.45"],
    assertCurrent() {
      checks++;
      if (revoked) throw Error("Lease revoked.");
    },
  };
  for (const address of ["127.0.0.1", "100.100.100.100", "169.254.169.254", "192.0.2.1", "11.22.33.45", "::ffff:11.22.33.44"]) {
    await assert.rejects(startLinuxBrowserRelay({ ...options, destinations: [{ hostname: "fixture.test", address }] }), /Invalid/);
  }
  await mkdir(path.join(directory, "nonprivate"), { mode: 0o755 });
  await chmod(path.join(directory, "nonprivate"), 0o755);
  const destinations = [{ hostname: "fixture.test", address: "11.22.33.44" }];
  await assert.rejects(startLinuxBrowserRelay({ ...options, destinations, blockedAddresses: [] }), /IPv4 exclusions/);
  await assert.rejects(startLinuxBrowserRelay({ ...options, destinations, socketPath: path.join(directory, "nonprivate", "socket") }), /private socket/);
  const relay = await startLinuxBrowserRelay({ ...options, destinations });
  t.after(async () => { controller.abort(); await relay.close(); });
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
  revoked = true;
  const setupChecks = checks;
  const approve = "CONNECT fixture.test:443 HTTP/1.1\r\nHost: fixture.test:443\r\n";
  for (const bytes of [
    approve + "Host: wrong.test:443\r\n\r\n",
    approve + "Content-Length: 0\r\n\r\n",
    approve.replace("Host: fixture.test", "Host: engine.test") + "\r\n",
    approve.replaceAll("fixture.test", "engine.test") + "\r\n",
    approve.replaceAll(":443", ":8443") + "\r\n",
    approve + "X-Oversized: " + "a".repeat(8192) + "\r\n\r\n",
  ]) assert.match(await request(socketPath, bytes), /^HTTP\/1\.1 403/u);
  assert.equal(checks, setupChecks);
  const pendingClient = createConnection(socketPath);
  await new Promise((resolve, reject) => pendingClient.once("connect", resolve).once("error", reject));
  t.after(() => pendingClient.destroy());
  const disconnected = new Promise(resolve => pendingClient.once("close", resolve));
  assert.match(await request(socketPath, approve + "\r\n"), /^HTTP\/1\.1 403/u);
  assert.equal(checks, setupChecks + 1);
  controller.abort();
  await relay.close();
  await disconnected;
  await assert.rejects(lstat(socketPath), { code: "ENOENT" });
});
