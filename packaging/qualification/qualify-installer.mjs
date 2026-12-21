#!/usr/bin/env node

import { parseArgs } from "node:util";

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditPortableSymlinkTree } from "./symlink-portability.mjs";
import { assertMacosBundleIdentity } from "./macos-bundle-metadata.mjs";
import { verifyMacosApplication } from "./macos-code-signing.mjs";

const { values } = parseArgs({
  options: {
    "artifact": { type: "string" },
    "report": { type: "string" },
    "skip-provider-qualification": { type: "boolean", default: false },
  },
  strict: true,
  allowPositionals: false,
});
for (const [name, value] of Object.entries(values)) {
  if (typeof value === "string" && !value.trim()) throw new Error(`--${name} requires a nonempty value`);
}

function option(name, fallback) {
  const value = values[name] ?? fallback;
  if (typeof value === "string" && !value.trim()) throw new Error(`--${name} requires a nonempty value`);
  return value;
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: "inherit",
    ...options,
  });
}

function capture(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: "pipe",
  }).trim();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function defaultDataDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Ponderosa");
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local"),
      "Ponderosa",
    );
  }
  return path.join(
    process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share"),
    "ponderosa",
  );
}

const artifact = path.resolve(option("artifact", ""));
if (!artifact || !existsSync(artifact)) throw new Error(`Installer artifact is missing: ${artifact}`);
const skipProviderQualification = values["skip-provider-qualification"];
const reportPath = path.resolve(option(
  "report",
  path.join("dist", "qualification", `${process.platform}-${process.arch}-installer.json`),
));
const disposable = mkdtempSync(path.join(os.tmpdir(), "ponderosa-installer-qualification-"));
const project = path.join(disposable, "selected-project");
const projectSentinel = path.join(project, "PONDEROSA_MUST_NOT_DELETE.txt");
const dataSentinelDirectory = path.join(defaultDataDir(), `qualification-${process.pid}-${Date.now()}`);
const dataSentinel = path.join(dataSentinelDirectory, "PONDEROSA_MUST_NOT_DELETE.txt");
mkdirSync(project, { recursive: true, mode: 0o700 });
mkdirSync(dataSentinelDirectory, { recursive: true, mode: 0o700 });
writeFileSync(projectSentinel, "selected Project source folders survive uninstall\n");
writeFileSync(dataSentinel, "Ponderosa user data survives uninstall\n");

let installedRoot;
let installedApplication;
let uninstall = () => undefined;
let mounted;
let installed = false;
let removed = false;
const installerChecks = [];
try {
  if (process.platform === "linux") {
    if (!artifact.endsWith(".deb")) throw new Error("Linux installer qualification requires a .deb.");
    installedApplication = "/opt/ponderosa-engine";
    installedRoot = path.join(installedApplication, "resources", "Ponderosa");
    if (existsSync(installedApplication)) {
      throw new Error(`${installedApplication} already exists; refusing to replace it.`);
    }
    run("sudo", ["apt-get", "install", "--yes", "--no-install-recommends", artifact]);
    uninstall = () => run("sudo", ["dpkg", "--remove", "ponderosa-beta"]);
    installed = true;
  } else if (process.platform === "darwin") {
    if (!artifact.endsWith(".dmg")) throw new Error("macOS installer qualification requires a .dmg.");
    mounted = path.join(disposable, "mounted");
    mkdirSync(mounted);
    run("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mounted, artifact]);
    const sourceApp = path.join(mounted, "Ponderosa Engine.app");
    verifyMacosApplication(sourceApp);
    const installedApp = path.join(disposable, "Applications", "Ponderosa Engine.app");
    mkdirSync(path.dirname(installedApp), { recursive: true });
    run("ditto", [sourceApp, installedApp]);
    verifyMacosApplication(installedApp);
    installerChecks.push({
      id: "macos-bundle-signature",
      status: "pass",
      detail: "strict deep codesign verification passed on mounted and copied applications; trust/notarization require separate acceptance",
    });
    run("hdiutil", ["detach", mounted]);
    mounted = undefined;
    installedRoot = path.join(installedApp, "Contents", "Resources", "Ponderosa");
    installedApplication = installedApp;
    uninstall = () => rmSync(installedApp, { recursive: true, force: true });
    installed = true;
  } else if (process.platform === "win32") {
    if (!artifact.endsWith(".exe")) throw new Error("Windows installer qualification requires an .exe.");
    const installDirectory = path.join(disposable, "Programs", "Ponderosa");
    run(artifact, ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/DIR=${installDirectory}`]);
    installedApplication = installDirectory;
    installedRoot = path.join(installDirectory, "resources", "Ponderosa");
    uninstall = () => {
      const uninstaller = readdirSync(installDirectory)
        .find((name) => /^unins\d+\.exe$/iu.test(name));
      if (!uninstaller) throw new Error("Inno Setup uninstaller was not installed.");
      run(path.join(installDirectory, uninstaller), ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]);
    };
    installed = true;
  } else {
    throw new Error(`Unsupported installer qualification host: ${process.platform}/${process.arch}`);
  }

  if (process.platform === "darwin") {
    const manifest = JSON.parse(readFileSync(
      path.join(installedRoot, "build-manifest.json"),
      "utf8",
    ));
    const infoPlist = path.join(installedApplication, "Contents", "Info.plist");
    const plistValue = (key) => capture(
      "plutil",
      ["-extract", key, "raw", "-o", "-", infoPlist],
    );
    const identity = assertMacosBundleIdentity(manifest, {
      bundleVersion: plistValue("CFBundleVersion"),
      shortVersion: plistValue("CFBundleShortVersionString"),
      exactVersion: plistValue("PonderosaBuildVersion"),
      exactCommit: plistValue("PonderosaBuildCommit"),
      infoString: plistValue("CFBundleGetInfoString"),
    });
    installerChecks.push({
      id: "macos-beta-identity",
      status: "pass",
      detail: `${identity.exactVersion} (${identity.bundleVersion}) ${identity.exactCommit}`,
    });
    const desktopApp = path.join(installedApplication, "Contents", "Helpers", "Ponderosa Computer Use Desktop.app");
    assert(capture("plutil", [
      "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(desktopApp, "Contents", "Info.plist"),
    ]).trim() === "app.ponderosa.computer-use.desktop", "Unexpected Computer Use Desktop bundle identity.");
    verifyMacosApplication(desktopApp);
    const desktopExecutable = path.join(desktopApp, "Contents", "MacOS", "ponderosa-computer-use-desktop");
    run(desktopExecutable, ["--self-test"]);
    installerChecks.push({
      id: "macos-computer-use-desktop",
      status: "pass",
      detail: "Signed nested Desktop helper and deterministic window coordinate, protected field and transport checks passed without capturing or sending input",
    });

  }

  const installedSymlinks = auditPortableSymlinkTree(installedRoot, {
    label: "installed application root",
  });
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const nativeReport = path.join(disposable, "native-bundle-report.json");
  run(path.join(installedRoot, "runtime", nodeName), [
    path.join(installedRoot, "qualification", "verify-installed-bundle.mjs"),
    "--install-root", installedRoot,
    "--report", nativeReport,
  ]);
  const nativeQualification = JSON.parse(readFileSync(nativeReport, "utf8"));
  let guiQualification = { checks: [] };
  if (process.platform === "darwin") {
    const guiReportPath = path.join(disposable, "macos-gui-launch-report.json");
    const guiQualificationArgs = [
      path.join(installedRoot, "qualification", "qualify-macos-gui-launch.mjs"),
      "--application", installedApplication,
      "--install-root", installedRoot,
      "--data-dir", path.join(disposable, "Ponderosa GUI Data"),
      "--report", guiReportPath,
    ];
    if (skipProviderQualification) guiQualificationArgs.push("--skip-provider-qualification");
    run(path.join(installedRoot, "runtime", nodeName), guiQualificationArgs);
    guiQualification = JSON.parse(readFileSync(guiReportPath, "utf8"));
  }
  const lifecycleReportPath = path.join(disposable, "launcher-lifecycle-report.json");
  run(path.join(installedRoot, "runtime", nodeName), [
    fileURLToPath(new URL("./qualify-launcher-lifecycle.mjs", import.meta.url)),
    "--install-root", installedRoot,
    "--data-dir", path.join(disposable, "Ponderosa Data"),
    "--report", lifecycleReportPath,
  ]);
  const lifecycleQualification = JSON.parse(readFileSync(lifecycleReportPath, "utf8"));
  uninstall();
  removed = true;
  if (!existsSync(projectSentinel)) throw new Error("Installer removal deleted the selected Project source folder.");
  if (!existsSync(dataSentinel)) throw new Error("Installer removal deleted Ponderosa user data.");

  const releaseBlockers = [
    ...(guiQualification.releaseBlockers ?? []),
    ...(lifecycleQualification.releaseBlockers ?? []),
  ];
  const report = {
    ...nativeQualification,
    qualification: "native-installed-artifact",
    artifact: path.basename(artifact),
    checks: [
      ...nativeQualification.checks,
      ...installerChecks,
      ...guiQualification.checks,
      ...lifecycleQualification.checks,
      {
        id: "installed-symlink-portability",
        status: "pass",
        detail: `${installedSymlinks.symlinkCount} relative in-root symlinks passed after installation`,
      },
      {
        id: "install-without-checkout",
        status: "pass",
        detail: "qualified runtime and application bytes from the platform installer staging location",
      },
      {
        id: "uninstall-preserves-data",
        status: "pass",
        detail: "uninstall preserved a disposable Ponderosa data sentinel and selected Project source folder",
      },
    ],
    releaseQualified: releaseBlockers.length === 0,
    releaseBlockers,
  };
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`Installed-artifact qualification passed; report=${reportPath}\n`);
} finally {
  if (installed && !removed) {
    try { uninstall(); } catch { /* preserve the primary qualification failure */ }
  }
  if (mounted) {
    try { run("hdiutil", ["detach", mounted]); } catch { /* preserve the primary qualification failure */ }
  }
  rmSync(dataSentinelDirectory, { recursive: true, force: true });
  rmSync(disposable, { recursive: true, force: true });
}
