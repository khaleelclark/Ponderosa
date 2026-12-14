import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signMacosApplication } from "../qualification/macos-code-signing.mjs";

export function packageMacosEditor(application, bundleVersion, signingIdentity) {
  if (process.platform !== "darwin" || process.arch !== "arm64" ||
    !/^\d+(\.\d+){0,2}$/u.test(bundleVersion)) {
    throw new Error("The Computer Use Editor requires a native arm64 Mac build and numeric bundle version.");
  }
  const contents = path.join(application, "Contents", "Helpers", "Ponderosa Computer Use Editor.app", "Contents");
  const binaries = path.join(contents, "MacOS");
  mkdirSync(binaries, { recursive: true });
  writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>app.ponderosa.computer-use.editor</string>
<key>CFBundleName</key><string>Ponderosa Computer Use Editor</string>
<key>CFBundleDisplayName</key><string>Ponderosa Computer Use Editor</string>
<key>CFBundleExecutable</key><string>ponderosa-computer-use-editor</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${bundleVersion}</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSScreenCaptureUsageDescription</key><string>Show the Ponderosa Computer Use Editor window during an authorized session.</string>
</dict></plist>
`);
  execFileSync("xcrun", [
    "swiftc", "-parse-as-library", "-swift-version", "6", "-warnings-as-errors",
    "-target", "arm64-apple-macos14.0",
    fileURLToPath(new URL("./editor.swift", import.meta.url)),
    "-o", path.join(binaries, "ponderosa-computer-use-editor"),
  ], { stdio: "inherit" });
  signMacosApplication(path.dirname(contents), signingIdentity);
}
