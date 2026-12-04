import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { developmentExtensionId, stageDevelopmentExtension } from "./local-browser-development-extension.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const origin = process.env.PONDEROSA_LOCAL_BROWSER_ORIGIN;
if (!origin?.startsWith("https://") || new URL(origin).origin !== origin) {
  throw new Error("Set PONDEROSA_LOCAL_BROWSER_ORIGIN to the exact Engine HTTPS origin.");
}
const development = process.env.PONDEROSA_LOCAL_BROWSER_DEVELOPMENT === "1";
const id = development ? developmentExtensionId : process.env.PONDEROSA_CHROME_WEB_STORE_EXTENSION_ID;
if (!/^[a-p]{32}$/.test(id ?? "")) throw new Error("Set PONDEROSA_CHROME_WEB_STORE_EXTENSION_ID to the Store item ID.");
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Build this installer on Apple Silicon macOS.");
const runtime = path.join(root, "dist/node-runtime/darwin-arm64");
if (!existsSync(path.join(runtime, "node"))) throw new Error("Prepare the checksummed Node runtime using packaging/prepare-node-runtime.mjs.");
const run = (binary, args) => execFileSync(binary, args, { stdio: "inherit" });
const stage = mkdtempSync(path.join(tmpdir(), "ponderosa-local-browser-"));
const output = path.join(root, "dist/installers");
const app = path.join(stage, "Ponderosa Local Browser.app");
const plist = path.join(app, "Contents/Info.plist");
const resources = path.join(app, "Contents/Resources");
const developmentZip = path.join(output, "Ponderosa-Local-Browser-macOS-arm64-Development.zip");
const dmg = path.join(output, "Ponderosa-Local-Browser-macOS-arm64.dmg");
try {
  run("/usr/bin/osacompile", ["-o", app, path.join(root, "packaging/native-build/local-browser.applescript")]);
  for (const [key, value] of [["CFBundleIdentifier", development ? "app.ponderosa.local-browser.development" : "app.ponderosa.local-browser"], ["CFBundleName", "Ponderosa Local Browser"]]) {
    run("/usr/bin/plutil", ["-replace", key, "-string", value, plist]);
  }
  run("/usr/bin/plutil", ["-insert", "CFBundleURLTypes", "-json", JSON.stringify([
    { CFBundleURLName: "app.ponderosa.local-browser", CFBundleURLSchemes: ["ponderosa-local"], CFBundleTypeRole: "Viewer" },
  ]), plist]);
  mkdirSync(resources, { recursive: true });
  cpSync(runtime, path.join(resources, "runtime"), { recursive: true });
  cpSync(path.join(root, "apps/browser-extension/macos-host.mjs"), path.join(resources, "macos-host.mjs"));
  writeFileSync(path.join(resources, "extension-id"), id + "\n");
  writeFileSync(path.join(resources, "engine-origin"), origin + "\n");
  if (development) writeFileSync(path.join(resources, "development"), "1\n");
  writeFileSync(path.join(resources, "native-host"), '#!/bin/sh\nset -eu\nroot=$(cd "$(dirname "$0")" && pwd)\nexec "$root/runtime/node" "$root/macos-host.mjs" "$@"\n', { mode: 0o755 });
  const identity = process.env.PONDEROSA_MACOS_SIGN_IDENTITY;
  const notary = process.env.PONDEROSA_MACOS_NOTARY_PROFILE;
  if (development && notary) throw new Error("Notarization is available only for the Store installer.");
  if (notary && !identity) throw new Error("Notarization requires a signing identity.");
  if (identity) {
    const entitlements = path.join(stage, "node-entitlements.plist");
    writeFileSync(entitlements, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>');
    run("/usr/bin/codesign", ["--force", "--sign", identity, "--options", "runtime", "--entitlements", entitlements, path.join(resources, "runtime/node")]);
    rmSync(entitlements);
    run("/usr/bin/codesign", ["--force", "--sign", identity, "--options", "runtime", app]);
  } else {
    run("/usr/bin/codesign", ["--force", "--sign", "-", app]);
  }
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  run(path.join(resources, "runtime/node"), ["--check", path.join(resources, "macos-host.mjs")]);
  mkdirSync(output, { recursive: true });
  if (development) {
    const unpacked = path.join(stage, "Unpacked Extension");
    stageDevelopmentExtension(unpacked);
    cpSync(path.join(root, "docs/local-browser-macos-development.md"), path.join(stage, "Setup.md"));
    run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", stage, developmentZip]);
  } else {
    symlinkSync("/Applications", path.join(stage, "Applications"));
    run("/usr/bin/hdiutil", ["create", "-volname", "Ponderosa Local Browser", "-srcfolder", stage, "-ov", "-format", "UDZO", dmg]);
    if (notary) {
      run("/usr/bin/codesign", ["--force", "--sign", identity, dmg]);
      run("/usr/bin/xcrun", ["notarytool", "submit", dmg, "--keychain-profile", notary, "--wait"]);
      run("/usr/bin/xcrun", ["stapler", "staple", dmg]);
    }
  }
} finally { rmSync(stage, { recursive: true, force: true }); }
