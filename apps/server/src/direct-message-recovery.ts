import { createHash } from "node:crypto";
import { isAbsolute, normalize, sep } from "node:path";
import { managedArtifactStorageFilenames, retainedDirectMessageHistory, stableJson, type AgentStore, type CoordinationV3Store } from "@ponderosa/agents";
import type { AgentDto, RuntimeInputFile } from "@ponderosa/core";
import type { AssetStore } from "./assets.js";
import { readableArtifactReferencesHeader } from "./communication-artifacts.js";
import { currentArtifactInputFiles, runtimeInputFilesHeader } from "./runtime-input-files.js";

// Resolve the original packet as evidence. Only the fresh, currently authorized
// material returned here is eligible for a replacement input.
export function verifyDirectMessageRecovery(
  { store, coordinationV3, assets }: { store: AgentStore; coordinationV3: CoordinationV3Store; assets: AssetStore },
  agent: AgentDto, runId: string, sessionId: string,
) {
  let file: RuntimeInputFile | undefined;
  const result = retainedDirectMessageHistory(store, agent, runId, sessionId, (event, packet, suffix) => {
    const document = event.document!;
    const id = document.artifactId;
    const ledger = coordinationV3.runtimeArtifact(id);
    const access = store.getProjectArtifactAccess(agent.projectId, id);
    if (!ledger || ledger.projectId !== agent.projectId || ledger.ownerKind !== "communication" ||
        ledger.ownerId !== event.eventId || ledger.title !== document.title || ledger.mediaType !== document.mediaType ||
        ledger.byteLength !== document.byteLength || ledger.blobPath !== id || ledger.originAgentId || ledger.executionId ||
        ledger.createdAt !== document.createdAt || document.createdAt !== event.createdAt ||
        id !== document.id || document.authorUserId !== "local-operator" || document.authorAgentId || document.executionId ||
        id !== "text-" + createHash("sha256").update(event.eventId + "\0" + ledger.role).digest("hex") ||
        access?.ownerKind !== "communication" || access.ownerId !== event.eventId ||
        stableJson(access.audience) !== stableJson(event.audience) ||
        !packet.artifactIds.includes(id) ||
        packet.sources.filter(source => source.kind === "artifact" && source.ref === id && source.delivery === "submitted").length !== 1) return;

    try {
      const [current, ...other] = currentArtifactInputFiles({
        projectId: agent.projectId, agentId: agent.id, communications: [event], store, assets,
      });
      if (!current || other.length || current.id !== id || current.original.sha256 !== ledger.blobHash ||
          current.original.byteLength !== ledger.byteLength || current.original.mediaType !== ledger.mediaType) return;
      const length = current.original.byteLength, sha256 = current.original.sha256;
      const referenceStart = suffix.indexOf(readableArtifactReferencesHeader);
      const typed = referenceStart === -1 ? suffix : suffix.slice(0, referenceStart);
      const refs = referenceStart === -1 ? "" : suffix.slice(referenceStart + readableArtifactReferencesHeader.length);
      let acceptedPath: string | undefined;
      if (typed.startsWith(runtimeInputFilesHeader)) {
        const files = JSON.parse(typed.slice(runtimeInputFilesHeader.length));
        if (!Array.isArray(files) || files.length !== 1 || stableJson(files) !== stableJson(packet.inputFiles)) return;
        acceptedPath = files[0]?.original?.localPath;
        if (stableJson(files[0]) !== stableJson({ ...current, original: { ...current.original, localPath: acceptedPath } })) return;
      } else if (typed || packet.inputFiles?.length) return;
      if (referenceStart !== -1) {
        const reference = JSON.parse(refs);
        acceptedPath ??= reference?.localPath;
        if (stableJson(reference) !== stableJson({ artifactId: id, localPath: acceptedPath, byteLength: length, sha256 })) return;
      }
      // The data root can move between installations. The project and managed
      // leaf must still be exact, and the old path never reaches the new Run.
      if (typeof acceptedPath !== "string" || !isAbsolute(acceptedPath) || normalize(acceptedPath) !== acceptedPath ||
          !managedArtifactStorageFilenames(id).some(name =>
            acceptedPath!.endsWith(["", "projects", agent.projectId, "artifacts", "content", name].join(sep)))) return;
      file = current;
      return { artifactId: id, byteLength: length, sha256 };
    } catch {
      return;
    }
  });
  return { result, file: "proof" in result && result.proof.document ? file : undefined };
}
