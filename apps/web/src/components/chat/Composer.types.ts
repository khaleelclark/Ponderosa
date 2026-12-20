import type { Ref } from "react";
import type { VoiceConversationContext } from "../speech/VoiceConversation";
import type { ChatComposerContract } from "./composerContracts";
import type { AgentMentionBindingDto } from "@ponderosa/core";

export interface ComposerDraftSnapshot {
  text: string;
  rawText: string;
  files: File[];
  pastedText?: string;
  ownerId: string;
}

export interface ComposerProps extends ChatComposerContract {
  /** Designated Assistant presentation and steering-only intake; ordinary Outputs omit this. */
  assistantMessages?: boolean;
  /** Ordinary Agent surface for reviewing retained Queue intents without rewriting them. */
  queueReviewHref?: string;
  /** Blocks submission while retaining editable text, selection and paste. */
  submissionDisabled?: boolean;
  /** Keep the composer available while other Agents in this shared chat are working. */
  allowSendWhileRunning?: boolean;
  placeholder?: string;
  projectId?: string;
  mentionHandles?: string[];
  /** Stable recipient identities corresponding to selectable Agent handles. */
  mentionBindings?: AgentMentionBindingDto[];
  /** False while the authoritative recipient roster is unavailable; never infer deletion from loading. */
  mentionBindingsReady?: boolean;
  mentionSuggestionHandles?: string[];
  ambiguousMentionHandles?: string[];
  onCapabilitiesOpen?(): Promise<unknown> | unknown;
  attachmentsEnabled?: boolean;
  /** Whether the resolved destination requires inline text. */
  plainTextOnly?(agentIds: string[], routingText: string, newAgentRequested: boolean): boolean;
  attachmentsUnavailableReason?: string;
  /** Expose browser dictation on a composer with structurally resolved routing. */
  enableVoiceDictation?: boolean;
  /** Canonical owner supplied by the workspace; absent when no call target is resolved. */
  voiceContext?: VoiceConversationContext;
  busyMentionHandles?: string[];
  allowUnmentionedSend?: boolean;
  /** Explains why a valid-looking draft cannot use the ordinary send path. */
  sendUnavailableReason?: string;
  agentResponding?: boolean;
  onCancel?(): void;
  cancelPending?: boolean;
  /** Canonical Assistant Run controls; editable steering remains independent. */
  runControl?: {paused:boolean;pending:boolean;resumeDisabled:boolean;onPauseResume():void};
  /** Capture the editable draft when a New Chat action needs a saved owner. */
  draftSnapshotRef?: Ref<() => ComposerDraftSnapshot>;
  /** Editable attachment bytes for an unsaved New Chat. Mounted after recovery. */
  localDraft?: {
    text: string;
    files: File[];
    pastedText?: string;
    onChange(files: File[], pastedText: string | undefined): void;
    onTextChange(text: string): void;
  };
  draftStorageKey?: string;
  conversationDraftId?: string;
  insertTextRequest?: { id: string; text: string };
  /** Project Chat exposes its deliberate fresh-agent default as a destination. */
  destinationMode?: "project-chat" | "fixed" | "target-required";
  requiredRecipient?: { handle: string; title: string; onClear(): void };
  recipientRequiredMessage?: string;
  removeTextRequest?: { id: string; text: string };
  /** Parent-owned epoch for explicit recipient/source changes. */
  submissionIntentKey?: string;
  /** Stable provider/runtime identity included in durable send authority. */
  submissionRuntimeKey?: string;
  /** Parent-owned epoch advanced only by an explicit runtime control edit. */
  submissionRuntimeIntentKey?: string;
  /** Abandons any parent-owned prepared operation after a local draft mutation. */
  onSubmissionIntentChange?(): void;
  onMentionedHandlesChange?(handles: string[]): void;
  /** User text input/explicit mention selection, never draft hydration. */
  onAuthoredMentionHandlesChange?(handles: string[]): void;
  /** Carry an unattached global draft into its first explicitly selected Chat. */
  preserveUntargetedDraft?: boolean;
  /** Reports the one exact visible Agent handle that may own provider commands. */
  onCommandTargetHandleChange?(handle?: string): void;
  /** Reports the stable identity of a structurally selected Agent destination. */
  onCommandTargetAgentIdChange?(agentId?: string): void;
  /** One shared visible destination used by Project, Agent, and Inbox composers. */
  defaultDestination?: {
    handle: string;
    /** Stable recipient identity; visible handle text is presentation only. */
    binding?: AgentMentionBindingDto;
    /** Changes when a newly committed destination should populate the draft. */
    selectionKey: string;
    /** Keep following this Agent when a new draft has no explicit destination. */
    continueWhenUnaddressed?: boolean;
  };
}
