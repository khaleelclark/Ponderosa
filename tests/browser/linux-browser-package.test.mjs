import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { stageLinuxBrowser } from "../../packaging/linux-browser/stage.mjs";
import { startLinuxBrokeredBrowser } from "../../apps/server/dist/computer-use/linux-browser-client.js";

test("Debian Browser stages a fixed broker, desktop worker, pinned relay and sandbox root", {
  skip: process.platform !== "linux",
}, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "browser-debian-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = path.join(directory, "opt/ponderosa-engine/resources/Ponderosa/app/server/dist/computer-use");
  await mkdir(server, { recursive: true });
  await copyFile(new URL("../../apps/server/dist/computer-use/linux-browser-relay.js", import.meta.url),
    path.join(server, "linux-browser-relay.js"));

  stageLinuxBrowser(directory);
  const lib = path.join(directory, "usr/lib");
  const broker = path.join(lib, "ponderosa-linux-browser");
  const units = path.join(lib, "systemd/system");
  const socket = await readFile(path.join(units, "ponderosa-linux-browser.socket"), "utf8");
  const service = await readFile(path.join(units, "ponderosa-linux-browser.service"), "utf8");
  assert.match(socket, /^SocketGroup=ponderosa-browser-client$/mu);
  assert.match(socket, /^SocketMode=0660$/mu);
  assert.match(service, /^ExecStart=\/usr\/bin\/python3 -I \/usr\/lib\/ponderosa-linux-browser\/broker\.py$/mu);
  assert.equal(await readlink(path.join(broker, "root/bin")), "usr/bin");
  for (const filename of ["broker.py", "worker.py", "relay.mjs", "linux-browser-relay.mjs"]) {
    assert.equal((await lstat(path.join(broker, filename))).mode & 0o777, 0o644);
  }
  const parser = spawnSync("/usr/bin/python3", ["-I", "-c",
    "import ast, pathlib, sys; [ast.parse(pathlib.Path(filename).read_bytes()) for filename in sys.argv[1:]]",
    path.join(broker, "broker.py"), path.join(broker, "worker.py")], { encoding: "utf8" });
  assert.equal(parser.status, 0, parser.stderr);

  const isolation = spawnSync("/usr/bin/python3", ["-I",
    fileURLToPath(new URL("./linux-browser-private-pids.py", import.meta.url)), broker],
  { encoding: "utf8", timeout: 20_000 });
  assert.equal(isolation.status, 0, isolation.stderr);

  await assert.rejects(startLinuxBrokeredBrowser({ profileId: "../host", signal: new AbortController().signal }),
    /provisioned profile ID/);
});
