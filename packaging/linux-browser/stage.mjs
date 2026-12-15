import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function stageLinuxBrowser(debianRoot) {
  const source = path.dirname(fileURLToPath(import.meta.url));
  const lib = path.join(debianRoot, "usr", "lib");
  const runtime = path.join(lib, "ponderosa-linux-browser");
  const copy = (source, target) => {
    copyFileSync(source, target);
    chmodSync(target, 0o644);
  };
  for (const directory of [runtime, path.join(lib, "systemd", "system"), path.join(lib, "sysusers.d")]) {
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o755);
  }
  for (const filename of ["broker.py", "worker.py", "relay.mjs"]) {
    copy(path.join(source, filename), path.join(runtime, filename));
  }
  const server = path.join(debianRoot, "opt", "ponderosa-engine", "resources", "Ponderosa", "app", "server", "dist");
  copy(path.join(server, "computer-use", "linux-browser-relay.js"), path.join(runtime, "linux-browser-relay.mjs"));
  for (const suffix of ["socket", "service"]) {
    const filename = "ponderosa-linux-browser." + suffix;
    copy(path.join(source, filename), path.join(lib, "systemd", "system", filename));
  }
  copy(path.join(source, "ponderosa-linux-browser.conf"), path.join(lib, "sysusers.d", "ponderosa-linux-browser.conf"));
  const root = path.join(runtime, "root");
  for (const directory of ["usr", "opt/google/chrome", "profile", "etc/fonts", "proc", "dev", "sys", "run", "tmp", "root", "var"]) {
    mkdirSync(path.join(root, directory), { recursive: true });
  }
  for (const directory of ["bin", "lib", "lib64"]) symlinkSync("usr/" + directory, path.join(root, directory));
  for (const filename of ["etc/ld.so.cache", "worker.py", "https.sock"]) writeFileSync(path.join(root, filename), "");
}
