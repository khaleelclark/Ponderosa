import { accessSync, constants, lstatSync, readdirSync, readlinkSync } from "node:fs";
import path from "node:path";

let availability: "available" | "unavailable" | undefined;

function protectedPath(file: string, type: "file" | "directory" | "link"): boolean {
  const info = lstatSync(file);
  if (type === "link") return info.isSymbolicLink() && info.uid === 0;
  return info.uid === 0 && !(info.mode & 0o022) &&
    (type === "file" ? info.isFile() : info.isDirectory());
}

function protectedTree(dir: string): boolean {
  return protectedPath(dir, "directory") && readdirSync(dir, { withFileTypes: true }).every(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? protectedTree(file) : protectedPath(file, "file");
  });
}

export function exposePackagedAgentPlaywright(serverDist: string): void {
  if (process.platform !== "linux" || process.arch !== "x64" || process.getuid?.() === 0) return;
  const installRoot = path.resolve(serverDist, "../../..");
  if (serverDist !== path.join(installRoot, "app/server/dist")) return;
  availability = "unavailable";

  const prefix = path.join(installRoot, "agent-playwright");
  const bin = path.join(prefix, "bin");
  const launcher = path.join(bin, "ponderosa-playwright");
  const runtime = path.join(prefix, "lib/ponderosa-agent-playwright");
  const nodeDir = path.join(installRoot, "runtime");
  const node = path.join(nodeDir, "node");

  try {
    for (let dir = bin; ; dir = path.dirname(dir)) {
      if (!protectedPath(dir, "directory")) return;
      if (dir === "/") break;
    }
    if (readdirSync(bin).length !== 1 || !protectedPath(launcher, "link") ||
        readlinkSync(launcher) !== "../lib/ponderosa-agent-playwright/run.sh" ||
        !protectedPath(path.dirname(runtime), "directory") || !protectedTree(runtime) ||
        !protectedPath(nodeDir, "directory") || !protectedPath(node, "file")) return;

    for (const file of ["package-manifest.json", "browser-selection.mjs", "task.mjs", "node_modules/playwright-core/index.mjs"]) {
      accessSync(path.join(runtime, file), constants.R_OK);
    }
    accessSync(path.join(runtime, "supervisor"), constants.X_OK);
    accessSync(launcher, constants.X_OK);
    accessSync(node, constants.X_OK);
  } catch {
    return;
  }

  const entries = (process.env.PATH ?? "").split(path.delimiter).filter(entry => entry && entry !== bin);
  process.env.PATH = [bin, ...entries].join(path.delimiter);
  availability = "available";
}

export function packagedAgentPlaywrightAvailability(): typeof availability {
  return availability;
}
