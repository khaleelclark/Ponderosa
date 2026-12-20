import { canonicalizeProviderText, shouldBackTextWithArtifact } from "@ponderosa/core";
import type { AgentStore } from "@ponderosa/agents";

export const ANTIGRAVITY_PLAIN_TEXT_REQUIRED = {
  code: "antigravity_plain_text_required",
  error: "Antigravity accepts only inline plain text without attachments, documents, or voice replies.",
};

export function requiresRichMessageIntake(text: string, hasExtraContent: boolean): boolean {
  return hasExtraContent || shouldBackTextWithArtifact(canonicalizeProviderText(text).trim());
}

export function pinnedIntakeEngine(store: AgentStore, agentId: string): string | undefined {
  const latest = store.getLatestRun(agentId);
  return latest?.status === "running" ? latest.engine : undefined;
}
