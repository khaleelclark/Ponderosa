import { parseArgs } from "node:util";
import { recoverFrozenLegacyBrowserCustody } from "./browser-legacy-recovery.js";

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
      "approved-postboot-id": { type: "string" },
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
  const approvedPostbootId = values["approved-postboot-id"];
  if (positionals.length !== 1 || !dataDir || !packageManifestSha256 || !qualification || !qualificationSha256 ||
      !(command === "freeze" && receiptHashes && historicalMachineId && historicalBootId && !approvedPlanSha256 && !approvedPostbootId ||
        command === "apply" && approvedPlanSha256 && approvedPostbootId && !receiptHashes && !historicalMachineId && !historicalBootId)) {
    throw new Error("Expected freeze with exact receipt hashes, or apply with an approved freeze-plan digest and exact first postboot ID, plus an exact package and qualification digest");
  }
  const result = recoverFrozenLegacyBrowserCustody({ dataDir, packageManifestSha256, qualificationFile: qualification, qualificationSha256 },
    command === "freeze" ? { kind: "freeze", receiptHashes: receiptHashes!, historicalMachineId: historicalMachineId!,
      historicalBootId: historicalBootId! } : { kind: "apply", approvedPlanSha256: approvedPlanSha256!, approvedPostbootId: approvedPostbootId! });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Legacy browser recovery refused");
  process.exitCode = 1;
}
