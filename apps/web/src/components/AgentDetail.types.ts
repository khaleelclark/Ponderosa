import type { ReactNode } from "react";
import type {
  AgentDto,
  AgentHealthDto,
  AgentMessageChannel,
  ConversationDto,
  EngineDto,
  ProjectEngineCapabilitiesDto,
} from "@ponderosa/core";
import type { AgentStatus } from "../agents";
import type { AgentDetailView, AgentTelemetryFocus } from "../routing";

export interface AgentDetailProps {
  standalone?:boolean;
  agentId: string;
  projectId: string;
  focusMessageId?: string;
  focusTelemetry?: AgentTelemetryFocus;
  technicalFocusId?: string;
  initialView?: AgentDetailView;
  onViewChange?(view: AgentDetailView): boolean | void;
  onOpenTechnicalDetails(focusId?: string): boolean | void;
  decisionReviewAction?: ReactNode;
  engines: EngineDto[];
  modelCatalogLoading?: boolean;
  engineCapabilities: ProjectEngineCapabilitiesDto[];
  onRefreshCapabilities(context?: {
    engineId?: string;
    model?: string;
    agentId?: string;
  }): Promise<unknown> | unknown;
  projectedStatus?: AgentStatus;
  statusLoading?: boolean;
  projectedHealth?: AgentHealthDto;
  healthConfirmedAt?: string;
  statusByAgentId: ReadonlyMap<string, AgentStatus>;
  healthByAgentId: ReadonlyMap<string, AgentHealthDto>;
  agents: AgentDto[];
  conversations: ConversationDto[];
  onOpenProject(): void;
  onOpenAgent(agentId: string): void;
  onOpenAgentSettings(agentId: string): void;
  onOpenVoiceReply?(agentId: string, messageId?: string, draft?: { id: string; text: string }): boolean | void;
  voiceDraft?: { id: string; text: string };
  onOpenCommunicationSource(
    conversationId: string,
    communicationEventId: string,
    channel: Extract<AgentMessageChannel, "main" | "collaboration">,
  ): void;
  onOpenMaster(conversationId: string): void;
  onOpenArtifact(artifactId: string): void;
  onOpenReview(path?: string, executionId?: string): void;
  onOpenBrowser?(runId: string): void;
  onNewSubagent(managerAgentId: string): void;
  onDeleted(deletedAgentIds: string[]): void;
  onAgentsDeleted(agentIds: string[]): void;
}
