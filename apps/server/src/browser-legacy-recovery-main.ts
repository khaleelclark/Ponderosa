import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { recoverFrozenLegacyBrowserCustody } from "./browser-legacy-recovery.js";

function observeFrozenHost(dataDir: string) {
  const runtime = `/run/user/${process.getuid?.()}`;
  const properties = ["LoadState", "UnitFileState", "ActiveState", "SubState", "MainPID", "ControlPID", "NeedDaemonReload"];
  for (const unit of ["ponderosa-dev.service", "ponderosa-browser-dev.service"]) {
    const observed = execFileSync("/usr/bin/systemctl", ["--user", "show", ...properties.map(prop => `--property=${prop}`), unit], {
      encoding: "utf8", timeout: 3000, env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, LANG: "C" },
    });
    const values = new Set(observed.trim().split("\n"));
    if (!["LoadState=masked", "UnitFileState=masked", "ActiveState=inactive", "SubState=dead", "MainPID=0", "ControlPID=0", "NeedDaemonReload=no"].every(value => values.has(value))) {
      throw new Error("Both Pine Dev writer units must be persistently masked and stopped");
    }
  }
  const mount = execFileSync("/usr/bin/findmnt", ["--noheadings", "--raw", "--output", "FSTYPE,UUID", "--target", dataDir], {
    encoding: "utf8", timeout: 3000,
  }).trim().split(/\s+/u);
  if (mount.length !== 2 || mount[0] !== "ext4") throw new Error("Pine recovery requires the reviewed local ext4 volume");
  return {
    machineId: readFileSync("/etc/machine-id", "utf8").trim(),
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    volumeId: mount[1]!,
  };
}

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      "manifest-sha256": { type: "string" },
      "qualification": { type: "string" },
      "qualification-sha256": { type: "string" },
      "historical-machine-id": { type: "string" },
      "historical-boot-id": { type: "string" },
      "receipt-sha256": { type: "string", multiple: true },
      "approved-plan-sha256": { type: "string" },
    },
  });
  const [command] = positionals;
  const dataDir = values["data-dir"];
  const packageManifestSha256 = values["manifest-sha256"];
  const qualification = values.qualification;
  const qualificationSha256 = values["qualification-sha256"];
  const historicalMachineId = values["historical-machine-id"];
  const historicalBootId = values["historical-boot-id"];
  const receiptHashes = values["receipt-sha256"];
  const approvedPlanSha256 = values["approved-plan-sha256"];
  if (positionals.length !== 1 || !dataDir || !packageManifestSha256 || !qualification || !qualificationSha256 ||
      !(command === "freeze" && receiptHashes && historicalMachineId && historicalBootId && !approvedPlanSha256 ||
        command === "apply" && approvedPlanSha256 && !receiptHashes && !historicalMachineId && !historicalBootId)) {
    throw new Error("Expected freeze with exact receipt hashes, or apply with an approved freeze-plan digest, plus an exact package and qualification digest");
  }
  const bytes = readFileSync(new URL("../../../build-manifest.json", import.meta.url));
  const actualManifest = createHash("sha256").update(bytes).digest("hex");
  if (actualManifest !== packageManifestSha256) throw new Error("Installed package manifest does not match the reviewed digest");
  if (createHash("sha256").update(readFileSync(qualification)).digest("hex") !== qualificationSha256) {
    throw new Error("Independent provenance qualification does not match the reviewed digest");
  }
  const result = recoverFrozenLegacyBrowserCustody({ dataDir, packageManifestSha256, qualificationSha256, observeFrozenHost },
    command === "freeze" ? { kind: "freeze", receiptHashes: receiptHashes!, historicalMachineId: historicalMachineId!,
      historicalBootId: historicalBootId! } : { kind: "apply", approvedPlanSha256: approvedPlanSha256! });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Legacy browser recovery refused");
  process.exitCode = 1;
}
