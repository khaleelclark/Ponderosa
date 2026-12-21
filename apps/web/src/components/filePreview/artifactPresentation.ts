import type { ArtifactDto } from "@ponderosa/core";
import { presentedFileIdentity } from "../../projectPathPresentation.js";

type PresentedArtifact = Pick<ArtifactDto, "kind" | "path" | "sourcePath" | "summary" | "requestResult">;

/** Resolve the workspace path represented by an immutable file-change artifact. */
export function artifactSourcePath(
  artifact: Pick<ArtifactDto, "path" | "sourcePath">,
): string {
  return artifact.sourcePath || artifact.path;
}

export function artifactDisplayPath(
  artifact: Pick<ArtifactDto, "path" | "sourcePath">,
  projectRoot?: string,
): string {
  return presentedFileIdentity(
    projectRoot ?? "",
    artifactSourcePath(artifact),
  );
}

/**
 * Artifact summaries are provider-authored and may contain host paths. Ordinary
 * UI therefore derives labels only from the artifact kind and a path that has
 * already passed through project-path presentation. Raw summaries remain
 * available to explicit technical/diagnostic surfaces.
 */
export function artifactDisplayLabel(
  artifact: PresentedArtifact,
  displayPath = artifactDisplayPath(artifact),
): string {
  if (artifact.requestResult) return "Request result";
  const action = artifact.summary?.trim().match(/^(create|edit|delete)(?:\s|$)/iu)?.[1];
  const actionLabel = action
    ? action[0]!.toLocaleUpperCase() + action.slice(1).toLocaleLowerCase()
    : undefined;

  switch (artifact.kind) {
    case "diff":
      return `${actionLabel ?? "Change"} · ${displayPath}`;
    case "document":
    case "generated_file":
      return displayPath;
    case "screenshot":
      return "Browser Screenshot";
    case "test_report":
      return "Test Report";
    case "pr_summary":
      return "Pull Request Summary";
    case "log":
      return "Command Output";
  }
}

/** Ordinary filtering must use only values already safe for presentation. */
export function artifactSearchText(
  artifact: PresentedArtifact,
  projectRoot?: string,
): string {
  const displayPath = artifactDisplayPath(artifact, projectRoot);
  return [artifactDisplayLabel(artifact, displayPath), displayPath, artifact.kind]
    .join(" ")
    .toLocaleLowerCase();
}
