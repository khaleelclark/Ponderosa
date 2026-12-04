import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const extensionDist = path.join(root, "apps/browser-extension/dist");
// Chrome uses the public manifest key to keep the unpacked ID independent of its path.
const developmentKey = readFileSync(path.join(root, "packaging/native-build/local-browser-development-key.txt"), "utf8").trim();
export const developmentExtensionId = createHash("sha256")
  .update(Buffer.from(developmentKey, "base64")).digest("hex").slice(0, 32)
  .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + Number.parseInt(digit, 16)));

export function stageDevelopmentExtension(unpacked) {
  mkdirSync(unpacked);
  for (const file of ["worker.js", "policy.js", "uploads.js", "pair.js", "pair.html", "popup.html", "popup.js", "popup.css", "icon-128.png", "notices"]) {
    cpSync(path.join(extensionDist, file), path.join(unpacked, file), { recursive: true });
  }
  cpSync(path.join(root, "LICENSE"), path.join(unpacked, "LICENSE"));
  const manifest = JSON.parse(readFileSync(path.join(extensionDist, "manifest.json"), "utf8"));
  manifest.key = developmentKey;
  manifest.name = "Ponderosa Local Browser Development";
  manifest.permissions = manifest.permissions.filter(permission => permission !== "activeTab");
  writeFileSync(path.join(unpacked, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}
