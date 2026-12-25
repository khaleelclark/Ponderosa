import { activeChatResourceOwner } from "../branch-resource-owner.js";
import { ModeratorFollowups } from "../moderator-followup.js";
import { assistantMemoryRetirements } from "../assistant-memory-retirement.js";
import { newlyRestrictedRuntimeAccess } from "../provider-access-restrictions.js";
import { restrictedInternalExceptionDiagnostic } from "../provider-exception-properties.js";
import { hasKnownRetainedMemory, returnSettingsContractClaim } from "../context-transition-admission.js";
import { pauseOwnedNativeGoal } from "../native-goal-stop.js";
import { requireCurrentRuntimeInputAccess } from "../runtime-input-files.js";
import { NativeHistoryAuthority } from "../native-history-authority.js";
import { committedTextReply } from "../text-reply-receipt.js";
import { VoiceReplyStream } from "../voice-reply-stream.js";
import { requiredReplyRequest } from "../required-reply-route.js";
import { replyStreamCommit } from "../reply-stream-publication.js";
import { canonicalProviderFailureEvent, redactKnownProviderValues } from "../provider-failure-event.js";
import {localMemoryFor} from "../local-memory.js";
import {canonicalTextReplyInput, canonicalVoiceReplyInput} from "../voice-reply-input.js";
import {
  type AgentDto,
  type AgentEvent,
  type ChatMessage,
  type ConversationMessageDto,
  type ProjectDto,
  type ProviderErrorCode,
  type ProviderFailureCategory,
  type ProviderInputSourceManifest,
  type RuntimeDynamicToolSpec,
  type RuntimeInputFile,
  type RuntimeCapabilityRestrictions,
  type RuntimeProcessHandle,
  type RuntimeTurnInput,
  unicodeCodePointLength,
  LONG_TEXT_MAX_UTF8_BYTES,
  runtimeRestrictions,
  publicProviderFailureSummary,
  safeProviderConnectionUrl,
} from "@ponderosa/core";
import { createHash, randomUUID } from "node:crypto";
import {
  AgentEventPersistenceError,
  CapabilityPolicyStore,
  MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES,
  type LogEvent,
  type ResolvedAgentWorkingCopy,
} from "@ponderosa/agents";
import {
  classifyProviderFailure,
  inheritedProviderCredentialValues,
  shouldRolloverEngineSession,
  CodexAppServerSession,
  ClaudeStreamSession,
} from "@ponderosa/engines";
import type { FastifyInstance } from "fastify";
import type {
  ActiveRun,
  EngineRegistration,
  OneShotRuntimeTeardown,
  OpeningPersistentRuntime,
  PersistentRuntime,
} from "../app-contracts.js";
import {
  evaluateContextRolloverPressure,
  shouldRequestAutomaticContextRollover,
} from "../context-rollover-pressure.js";
import type { ContextCursor } from "../context-cursors.js";
import { providerUnavailableNotificationBody } from "../provider-availability-detail.js";
import { readProviderSessionIdentifier } from "../provider-session-success.js";
import {
  isProviderRuntimeBoundaryError,
  providerEventStream,
  providerRuntimeOperation,
  providerRuntimeValue,
  providerProcessHandleFacade,
  providerSessionFacade,
  projectProviderRootExitDetail,
  takeProviderRuntimeCleanupFailure,
} from "../provider-session-facade.js";
import { cleanupRuntimeAttachments } from "../runtime-attachments.js";
import { runtimeObservation } from "../runtime-observation.js";
import type { AgentMessageRunContext } from "./agent-message-run.js";
import { PromptContractAdmissionChanged } from "./agent-run-preparation.js";
import { createProviderDynamicToolHandler } from "./provider-dynamic-tool-handler.js";

function humanizeProviderName(value: string): string {
  return value
    .replaceAll(/[_-]+/gu, " ")
    .replaceAll(/\b\p{L}/gu, (letter) => letter.toLocaleUpperCase());
}

export function contextRolloverHandoffValidationError(
  text: string,
): string | undefined {
  const handoff = text.trim();
  if (!handoff || !/[\p{L}\p{N}]/u.test(handoff)) {
    return "handoff must contain meaningful continuation content";
  }
  if (unicodeCodePointLength(handoff) > 20_000) {
    return "handoff must contain 20,000 Unicode characters or fewer";
  }
  return undefined;
}

export interface ProviderRunExecutionInput {
  nativeAction?: import("@ponderosa/core").NativeTurnAction;
  activeRun: ActiveRun;
  availableRuntimeTools: RuntimeDynamicToolSpec[];
  capabilityRestrictions:RuntimeCapabilityRestrictions;
  connectedToolApprovals:import("@ponderosa/core").ConnectedToolApproval[];
  agent: AgentDto;
  agentMessageUrl: string;
  broadcastCanonicalTipId: string | undefined;
  broadcastDeltaOmitted: boolean;
  broadcastIncremental: boolean;
  communicationEventId: string | undefined;
  continuationHandoff: {
    id: string;
    executionId: string;
    text: string;
    createdAt: string;
  } | undefined;
  controller: AbortController;
  cursorChannel: "main" | undefined;
  cursorConversationId: string | undefined;
  cursorModel: string;
  effectiveEffort: string | undefined;
  effectiveModel: string | undefined;
  effectiveSpeed: string;
  engine: EngineRegistration;
  freshExactProviderInput: string;
  freshPrompt: string;
  freshProviderInputManifest: ProviderInputSourceManifest;
  incremental: boolean;
  initialBroadcastContext: ConversationMessageDto[];
  manifestArtifactIds: string[];
  messageCapability: string;
  policySnapshotHash: string;
  pendingCommunicationV4NextRunDeliveryIds: string[];
  previousBroadcastCursor: ContextCursor | undefined;
  previousCursor: ContextCursor | undefined;
  project: ProjectDto;
  prompt: string;
  resumeSessionId: string | undefined;
  reusablePersistentRuntime: PersistentRuntime | undefined;
  roomCanonicalTipId: string | undefined;
  roomDeltaOmitted: boolean;
  roomMessages: ConversationMessageDto[];
  routingConversationId: string | undefined;
  routingHash: string;
  runId: string;
  runtimeEngineId: string;
  runtimeSessionContractHash: string;
  retainedVerifiedContext: boolean;
  assertOrdinaryResumeCurrent?: () => void;
  codexAccountBoundary?: RuntimeTurnInput["codexAccountBoundary"];
  assertRetainedContextPolicy?:()=>void;
  memoryRefreshSession?:string;
  assertBrowserRefresh?:(openedSessionId?:string)=>void;
  assertIndependentWorkflowRefresh?:(openedSessionId?:string)=>void;
  assertSettingsTransitionPolicy?:()=>void;
  validateSettingsTransitionSources?:()=>Promise<void>;
  workingCopy: ResolvedAgentWorkingCopy;
  assertAssistantAssignmentCurrent?: () => void;
  moderatorChallengeScope?: Record<string,string[]>;
  inputFiles?: RuntimeInputFile[];
  runtimeAttachmentDirectory: string | undefined;
  runtimeAttachmentCleanupAfterRun: boolean;
  seedHistory: ChatMessage[];
  sourceChannel: "main" | "individual";
  systemPrompt: string;
  v3FencingToken: number | undefined;
  v3InjectionId: string | undefined;
}

export function startProviderRunExecution(
  app: FastifyInstance,
  context: AgentMessageRunContext,
  input: ProviderRunExecutionInput,
): void {
  const {
    store,
    workspace,
    coordinationV3,
    engines,
    engineAvailability,
    contextCursors,
    activeRuns,
    agentMessageCapabilities,
    organizationEnvelopeStates,
    scheduledSessionRollovers,
    contextRolloverPending,
    engineModelCatalogCache,
    deletingProjectIds,
    deletingAgentIds,
    coordinationV3WorkerId,
    deploymentDraining,
    isClosed,
    providerEnabled,
    reusableRuntime,
    closingRuntime,
    oneShotRuntime,
    runtimeAuthority,
    pruneRuntimeAuthority,
    notifyManagerOfChildFailure,
    notifyScheduler,
    reconcileProjectWorkspace,
    drainDeploymentIdleAuthorities,
    discoverEngineModelCatalog,
    markEngineModelUnavailable,
    reportRuntimeCapabilitiesChanged,
    reportProviderAccountChanged,
    refreshProviderUsageAfterRun,
    ownsActiveRunForAuditDrain,
    ownsActiveRun,
    persistentRootExited,
    reconcileAgentRuntimeAuthority,
    retireCompletedContextRolloverSession,
    scheduleRuntimeIdleClose,
    teardownOneShotRuntime,
    teardownOpeningRuntime,
    teardownPersistentRuntime,
    teardownPersistentRuntimeInBackground,
    persistRuntimeEvent,
    receiveRuntimeEvent,
    releaseActiveRun,
    renewExecutionLease,
    scheduleRuntimeLivenessHeartbeat,
    publish,
    publishMessageDeliveryChanged,
    publishWorkspaceSince,
    runtimeElicitations,
    createOperationalNotification,
    resolveOperationalNotification,
    providerProcessAuthority,
  } = context;
  const {
    activeRun,
    availableRuntimeTools,
    capabilityRestrictions,
    connectedToolApprovals,
    agent,
    agentMessageUrl,
    broadcastCanonicalTipId,
    broadcastDeltaOmitted,
    broadcastIncremental,
    communicationEventId,
    continuationHandoff,
    controller,
    cursorChannel,
    cursorConversationId,
    cursorModel,
    effectiveEffort,
    effectiveModel,
    effectiveSpeed,
    engine,
    freshExactProviderInput,
    freshPrompt,
    freshProviderInputManifest,
    incremental,
    initialBroadcastContext,
    manifestArtifactIds,
    messageCapability,
    policySnapshotHash,
    pendingCommunicationV4NextRunDeliveryIds,
    previousBroadcastCursor,
    previousCursor,
    project,
    prompt,
    resumeSessionId,
    reusablePersistentRuntime,
    roomCanonicalTipId,
    roomDeltaOmitted,
    roomMessages,
    routingConversationId,
    routingHash,
    runId,
    runtimeEngineId,
    runtimeSessionContractHash,
    retainedVerifiedContext,
    assertOrdinaryResumeCurrent,
    codexAccountBoundary,
    assertRetainedContextPolicy,
    assertIndependentWorkflowRefresh,
    assertBrowserRefresh,
    memoryRefreshSession,
    assertSettingsTransitionPolicy,
    validateSettingsTransitionSources,
    workingCopy,
    assertAssistantAssignmentCurrent,
    moderatorChallengeScope,
    inputFiles = [],
    runtimeAttachmentDirectory,
    runtimeAttachmentCleanupAfterRun,
    seedHistory,
    sourceChannel,
    systemPrompt,
    v3FencingToken,
    v3InjectionId,
  } = input;

  // Values are scoped to this Run and are never persisted as a credential inventory.
  const knownProviderSecrets = [messageCapability, ...inheritedProviderCredentialValues()];
  const redactRunDiagnostic = (text: string) => redactKnownProviderValues(text, knownProviderSecrets);

  // Capability belongs to the engine selected for this exact Run, which may
  // differ from the Agent's saved engine preference.
  activeRun.voiceReplyStreamSupported = engine.adapter.supportsVoiceReplyStream === true;

  let terminalLifecycle: ReturnType<typeof store.appendEvent> | undefined;
  let terminalLifecyclePublished = false;
  const publishTerminalLifecycle = (): void => {
    if (!terminalLifecycle || terminalLifecyclePublished) return;
    terminalLifecyclePublished = true;
    publish(agent.id, terminalLifecycle);
  };

  const execution = (async () => {
    // Consolidate ordinary response deltas into one durable, execution-scoped
    // Work log entry. Preserve provider-confirmed final text separately.
    let runError: string | undefined;
    let providerAcknowledgementUnconfirmed = false;
    let providerHttpStatusCode: number | undefined;
    let providerRetryAfterMs: number | undefined;
    let providerQuotaResetAt: string | undefined;
    let providerQuotaLimit: import("@ponderosa/core").ProviderQuotaLimit | undefined;
    let runFailureClassification:
      | ProviderErrorCode
      | ProviderFailureCategory
      | undefined;
    let internalFailureCode: "run_orchestration" | "context_rollover_conflict"
      | "context_rollover_boundary" | undefined;
    let finalText = "";
    let nativeTurnId: string | undefined;
    let finalResultSnapshot: {text:string;providerTurnId:string;injectionId:string} | undefined;
    let firstTextSeq: number | undefined;
    let lastTextSeq: number | undefined;
    let v3PromptInjected = false;
    let ordinaryResumeRejected = false;
    let ordinaryResumeSubmitted = false;
    const checkOrdinaryResume = (): void => {
      if (ordinaryResumeSubmitted) return;
      try { assertOrdinaryResumeCurrent?.(); }
      catch (error) {
        // Native adapter facades may wrap the failure. Only this host check
        // can establish that the Run was rejected before native submission.
        ordinaryResumeRejected = error instanceof PromptContractAdmissionChanged;
        throw error;
      }
    };
    const independentWorkflowMarker = store.sqlite.prepare(`
      SELECT 1 FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id
      WHERE attached.run_id=? AND source.source_kind='independent_workflow_refresh' LIMIT 1
    `).get(runId);
    let continuationHandoffConsumed = false;
    let providerWorkObserved = false;
    let projectedProviderNonExecutionEvidence = false;
    let providerStreamBoundaryFailure: {
      kind: "turn_submission_rejection" | "iterator_rejection" | "event_projection";
      providerAccepted: boolean;
    } | undefined;
    let schedulerCancelled = false;
    let moderatorDeferred = false;
    let projectWorkspaceUnavailable = false;
    let voiceContextInvalid = false;
    let voiceContextNotice: Promise<unknown> | undefined;
    // Recheck the canonical memory packet even while the model is silent.
    // A bounded watchdog covers store mutations, grant/policy changes and expiry;
    // Candidate/final boundaries await the same validation; canonical commit also
    // rechecks synchronous host authority after the asynchronous storage read.
    let retainedMemoryInputProof: (() => boolean) | undefined;
    let checkingVoice: {stream:VoiceReplyStream; promise:Promise<boolean>} | undefined;
    type VoiceCheckStage = "watchdog" | "streaming" | "publication" | "commit";
    type VoiceContextCheck = "settings_sources" | "settings_policy" | "retained_session_policy" |
      "retained_memory_proof" | "speech_exposure" | "native_text_exposure";
    const reportVoiceContextFailure = (check: VoiceContextCheck, stage: VoiceCheckStage,
      snapshot = activeRun.voiceReply?.snapshot) => {
      if (!snapshot) return;
      app.log.warn({
        check, stage, runId, agentId: agent.id, messageId: snapshot.messageId,
        streamId: snapshot.streamId, steeringInjectionId: snapshot.steeringInjectionId,
      }, snapshot.presentation === "text" ? "text reply context validation failed" : "voice reply context validation failed");
    };
    const validateVoiceReplyContext = (stage: VoiceCheckStage = "streaming"): Promise<boolean> => {
      if (voiceContextInvalid) return Promise.resolve(false);
      const stream = activeRun.voiceReply;
      if (!stream) return Promise.resolve(true);
      if (checkingVoice?.stream === stream) return checkingVoice.promise;
      const promise = (async () => {
        let check: VoiceContextCheck = "settings_sources";
        try {
          await validateSettingsTransitionSources?.();
          check = "settings_policy";
          assertSettingsTransitionPolicy?.();
          check = "retained_session_policy";
          assertRetainedContextPolicy?.();
          check = "retained_memory_proof";
          if (retainedMemoryInputProof && !retainedMemoryInputProof()) throw new Error();
          check = stream.nativeSource ? "native_text_exposure" : "speech_exposure";
          const memory = localMemoryFor(app);
          if (memory && !await (stream.nativeSource ? memory.validateNativeText(runId) : memory.validateSpeech(runId))) throw new Error();
          if (activeRun.voiceReply !== stream) return false;
          return true;
        } catch {
          if (activeRun.voiceReply !== stream) return false;
          reportVoiceContextFailure(check, stage, stream.snapshot);
          voiceContextInvalid = true;
          if (activeRun.voiceReply?.invalidate("context_changed") && ownsActiveRun(agent.id, activeRun) && !controller.signal.aborted) {
            voiceContextNotice = persistRuntimeEvent(agent.id, activeRun,
              { type: "voice_reply", reply: { ...activeRun.voiceReply.snapshot } })
              .catch(error => app.log.error({ err: error, runId }, "voice context invalidation notice failed"));
          }
          return false;
        }
      })().finally(() => { if (checkingVoice?.promise === promise) checkingVoice = undefined; });
      checkingVoice = {stream,promise};
      return promise;
    };
    activeRun.validateVoiceReplyContext = validateVoiceReplyContext;
    activeRun.validateVoiceReplyCommit = () => {
      let check: VoiceContextCheck = "settings_policy";
      try {
        assertSettingsTransitionPolicy?.();
        check = "retained_session_policy";
        assertRetainedContextPolicy?.();
        if (voiceContextInvalid) return false;
        check = "retained_memory_proof";
        if (retainedMemoryInputProof && !retainedMemoryInputProof()) throw new Error();
        check = activeRun.voiceReply?.nativeSource ? "native_text_exposure" : "speech_exposure";
        const memory = localMemoryFor(app);
        if (memory && !(activeRun.voiceReply?.nativeSource ? memory.nativeTextCommitValid(runId) : memory.speechCommitValid(runId))) throw new Error();
        return true;
      } catch {
        reportVoiceContextFailure(check, "commit");
        return false;
      }
    };
    const nativeTextSource = () => {
      const capability = agentMessageCapabilities.get(messageCapability);
      const route = capability?.defaultReply;
      if (!capability || capability.inputVerificationPending || !capability.availableToolNames.includes("ponderosa_message") ||
          !route || (route.intent !== "direct_to_user" && route.intent !== "broadcast") ||
          !v3PromptInjected || input.nativeAction || controller.signal.aborted || voiceContextInvalid ||
          !ownsActiveRun(agent.id, activeRun) || coordinationV3.requestIdsAttachedToRun(runId, agent.id).length ||
          (route.intent === "broadcast" && store.getAgent(agent.id)?.managerAgentId)) return;
      const injection = coordinationV3.latestAcknowledgedPromptInjection(runId);
      if (injection?.kind !== "turn" || injection.id !== v3InjectionId ||
          coordinationV3.latestAcknowledgedSteeringInjection(runId)) return;
      const ids = coordinationV3.activationIdsForInjection(injection.id, runId);
      if (ids.length !== 1) return;
      const activation = coordinationV3.activationPayloads(agent.id, ids, runId)[0];
      if (activation?.kind !== "human_message" ||
          (activation.payload as {assistantCorrectionNeedsTarget?: unknown} | undefined)?.assistantCorrectionNeedsTarget === 1) return;
      const source = canonicalTextReplyInput(store, coordinationV3, capability);
      const required = requiredReplyRequest(coordinationV3, runId, route);
      if (!source || source.activationId !== ids[0] || required.sourceActivationIds.length !== 1 ||
          required.sourceActivationIds[0] !== source.activationId ||
          !coordinationV3.requiredReplyObligationsForRun(runId).some(o => o.sourceActivationId === source.activationId &&
            o.state === "pending" && o.deliveryPhase === "initial")) return;
      return { ...source, injectionId: injection.id, publication: { kind:"message" as const, ...route } };
    };
    activeRun.nativeTextReplyCurrent = () => {
      const stream = activeRun.voiceReply;
      if (!stream?.nativeSource || stream.snapshot.state === "failed") return false;
      const source = nativeTextSource();
      return source?.activationId === stream.nativeSource.activationId && source.injectionId === stream.nativeSource.injectionId &&
        source.input.eventId === stream.snapshot.messageId;
    };
    let nativeTextAdmissionDenied = false;
    const openNativeTextReply = async () => {
      if (nativeTextAdmissionDenied || activeRun.voiceReply) return;
      const source = nativeTextSource();
      if (!source || !source.input.conversationId || activeRun.v3FencingToken === undefined) return;
      const timing = coordinationV3.voiceReplyRunTiming(source.input.eventId, agent.id, "text");
      if (timing?.runId !== runId || timing.sourceActivationId !== source.activationId) return;
      try { localMemoryFor(app)?.beginNativeText(messageCapability); }
      catch {
        nativeTextAdmissionDenied = true;
        app.log.warn({runId,stage:"memory_admission"},"Native text publication unavailable");
        return;
      }
      const stream = new VoiceReplyStream({
        presentation:"text",purpose:"answer",publication:source.publication,replyIntent:source.publication.intent,
        projectId:source.input.projectId,conversationId:source.input.conversationId,agentId:agent.id,messageId:source.input.eventId,
        runId,fence:activeRun.v3FencingToken,streamId:randomUUID(),sequence:0,text:"",state:"open",acceptedAt:source.input.createdAt,
        leasedAt:timing.leasedAt,runStartedAt:timing.runStartedAt,...activeRun.voiceReplyTiming,
      },coordinationV3.steeringInjectionIds(runId),undefined,undefined,{
        activationId:source.activationId,injectionId:source.injectionId,
        redactPreview:text=>redactKnownProviderValues(text,knownProviderSecrets,true),
      });
      activeRun.voiceReply = stream;
      if (await validateVoiceReplyContext() && activeRun.voiceReply === stream && activeRun.nativeTextReplyCurrent?.()) {
        await persistRuntimeEvent(agent.id,activeRun,{type:"voice_reply",reply:{...stream.snapshot}});
      }
    };
    const voiceContextTimer = activeRun.voiceReplyStreamSupported
      ? setInterval(() => {
          if (ownsActiveRun(agent.id, activeRun) && !controller.signal.aborted && activeRun.voiceReply?.snapshot.state !== "completed") void validateVoiceReplyContext("watchdog");
        }, 250) : undefined;
    try {
      const scopeKey = coordinationV3.runScopeKey(runId, agent.id);
      const assertCanonicalRefreshCurrent = () => coordinationV3.assertCanonicalRefreshDispatch({
        agentId: agent.id, projectId: project.id, scopeKey: scopeKey ?? "",
        activationIds: v3InjectionId ? coordinationV3.activationIdsForInjection(v3InjectionId, runId) : [],
        runId, engineId: runtimeEngineId,
      });
      const assertRefreshCurrent = () => {
        if (memoryRefreshSession) {
          if (!assertOrdinaryResumeCurrent) throw new Error("Memory retirement has no submission guard.");
          checkOrdinaryResume();
          return true;
        }
        if (assertBrowserRefresh) {
          assertBrowserRefresh();
          return true;
        }
        if (!independentWorkflowMarker && !assertIndependentWorkflowRefresh) return assertCanonicalRefreshCurrent();
        if (!assertIndependentWorkflowRefresh)
          throw new Error("Independent workflow refresh has no submission guard.");
        assertIndependentWorkflowRefresh();
        return true;
      };
      const guardedRefresh = assertRefreshCurrent();
      let guardedRefreshSubmitted = false;
      if (guardedRefresh && (resumeSessionId || continuationHandoff || input.nativeAction ||
          !engine.adapter.openSession || !["codex", "claude"].includes(runtimeEngineId))) {
        throw new Error("The reviewed continuation requires an exact fresh native turn.");
      }
      const nativeHistory = new NativeHistoryAuthority(store);
      // Do not consume a pending transcript-fork reservation for the reviewed
      // continuation. takeSeed still checks and reports conflicting holds.
      const reviewedSteeringRun = Boolean(activeRun.v3SchedulerRunId && coordinationV3?.isReviewedSteeringRun(activeRun.v3SchedulerRunId));
      const nativeSeed = nativeHistory.takeSeed(agent.id,runId,v3FencingToken!,resumeSessionId,!guardedRefresh && !reviewedSteeringRun && Boolean(communicationEventId && store.getCommunicationEvent(agent.projectId,communicationEventId)?.sender.kind==='user'));
      if (guardedRefresh && nativeSeed) throw new Error("A transcript fork cannot own the reviewed continuation.");
      let nativeForkOpened=false;
      const runCapability = agentMessageCapabilities.get(messageCapability);
      if (!runCapability || runCapability.agentId !== agent.id || runCapability.runId !== runId) {
        throw new Error("provider Run lost its exact message capability before session creation");
      }
      // Fallback speech needs the same live authority even when this engine
      // cannot stream or never calls the voice tool. Never rebuild it after completion.
      const memory = localMemoryFor(app);
      memory?.beginUnusedMemoryWitness(messageCapability);
      if (memory && canonicalVoiceReplyInput(store, coordinationV3, runCapability)) {
        try { memory.beginSpeech(messageCapability); }
        catch (error) {
          // Speech fails closed; ordinary canonical text must remain available.
          app.log.warn({ err: error, runId }, "Voice speech authorization unavailable");
        }
      }
      const replacementCandidate = coordinationV3.contextRolloverCandidateForRun(runId, agent.id);
      const pendingHandoff = coordinationV3.activeContextRollover(agent.id);
      const frozenHandoffSessionId = pendingHandoff?.state === "requested" &&
        pendingHandoff.oldProviderSessionId === resumeSessionId &&
        coordinationV3.activationPayloads(agent.id, coordinationV3.activationIdsAttachedToRun(runId, agent.id), runId)
          .some((activation) => activation.kind === "context_rollover_handoff" &&
            activation.payload && typeof activation.payload === "object" &&
            (activation.payload as { rolloverId?: unknown }).rolloverId === pendingHandoff.id)
        ? resumeSessionId : undefined;
      const environment = {
        PONDEROSA_AGENT_MESSAGE_URL: agentMessageUrl,
        PONDEROSA_AGENT_HISTORY_URL: agentMessageUrl.replace(/\/api\/agent-messages$/, "/api/agent-history"),
        PONDEROSA_DOCUMENT_URL: agentMessageUrl.replace(/\/api\/agent-messages$/, "/api/agent-documents"),
        PONDEROSA_AGENT_DIRECTORY_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-directory`,
        PONDEROSA_AGENT_COORDINATE_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-coordinate`,
        PONDEROSA_AGENT_UPDATE_REQUEST_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-request-updates`,
        ...(availableRuntimeTools.some(tool => tool.name.startsWith("ponderosa_browser_")) ? { PONDEROSA_AGENT_BROWSER_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-browser` } : {}),
        PONDEROSA_AGENT_IMPORT_FILE_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-import-file`,
        PONDEROSA_AGENT_SPAWN_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-spawn`,
        PONDEROSA_AGENT_DECISION_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-decisions`,
        PONDEROSA_AGENT_MANAGE_URL: `${agentMessageUrl.replace(/\/api\/agent-messages$/, "")}/api/agent-management`,
        PONDEROSA_AGENT_MESSAGE_TOKEN: messageCapability,
        PONDEROSA_AGENT_TOOL_NAMES: JSON.stringify(availableRuntimeTools.map((tool) => tool.name)),
        PONDEROSA_INTERNAL_SUBAGENTS_DISABLED: "1",
      };
      // The scheduler preflight may have yielded before the Run was claimed.
      // Revalidate the exact previously disclosed sources immediately before
      // reusing an ordinary retained session.
      if (resumeSessionId && !assertSettingsTransitionPolicy && !nativeSeed) {
        const accepted = store.resumeSessionState(agent.id);
        const origin = store.providerSessionOriginRunId(agent.id, resumeSessionId);
        const scope = coordinationV3.runScopeKey(runId, agent.id);
        const source = scope ? store.sqlite.prepare(`
          SELECT id FROM scheduler_runs
          WHERE agent_id=? AND scope_key=? AND provider_session_id=? AND id<>?
            AND status='completed' AND prompt_injection_state='injected'
          ORDER BY fencing_token DESC LIMIT 1
        `).get(agent.id, scope, resumeSessionId, runId) as {id:string}|undefined : undefined;
        const known = scope && store.sqlite.prepare(`
          SELECT 1 FROM scheduler_runs r JOIN memory_exposure_runs e ON e.run_id=r.id
          WHERE r.agent_id=? AND r.scope_key=? AND r.provider_session_id=?
            AND (e.pending<>0 OR e.uncertain<>0 OR e.unverified<>0 OR EXISTS(
              SELECT 1 FROM memory_exposure_sources s WHERE s.run_id=e.run_id))
          LIMIT 1
        `).get(agent.id, scope, resumeSessionId);
        if (accepted?.sessionId !== resumeSessionId) throw new Error("The retained session changed. The original work remains available for review.");
        if (!origin || !source || !memory) {
          // A managed handoff can inherit disclosed sources from an older
          // session even when this replacement has no exposure rows itself.
          const possibleOrigins = origin ? [origin] : (store.sqlite.prepare(`
            SELECT DISTINCT replacement_run_id AS id FROM context_rollovers
            WHERE agent_id=? AND replacement_session_id=? AND state='completed'
              AND replacement_run_id IS NOT NULL
          `).all(agent.id, resumeSessionId) as Array<{id:string}>).map(row => row.id);
          const inherited = possibleOrigins.some(id =>
            hasKnownRetainedMemory(store, agent.id, id, source?.id ?? id, resumeSessionId));
          if (known || inherited) throw new Error("Earlier memory exposure cannot be verified. The original work remains available for review.");
        } else {
          const proof = await memory.prepareRetainedInputProof({
            agentId:agent.id, chatId:agent.conversationId, sessionId:resumeSessionId,
            originRunId:origin, sourceRunId:source.id, currentRunId:runId,
          });
          if (proof.status === "changed" || proof.status === "unavailable" || !proof.isCurrent())
            throw new Error("A previously used memory source or its access changed. The original work remains available for review.");
          retainedMemoryInputProof = proof.isCurrent;
        }
      }
      const assertCurrentRuntimeAccess = (): void => {
        assertAssistantAssignmentCurrent?.();
        if (guardedRefresh && !guardedRefreshSubmitted && !assertRefreshCurrent())
          throw new Error("The reviewed continuation lost its durable reservation.");
        assertRetainedContextPolicy?.();
        if (retainedMemoryInputProof && !retainedMemoryInputProof())
          throw new Error("A previously used memory source or its access changed. The original work remains available for review.");
        const current = runtimeRestrictions(
          new CapabilityPolicyStore(store.sqlite).resolveForAgent(agent.id, runId), runtimeEngineId,
        );
        const currentApprovals = runtimeEngineId === "codex"
          ? (workspace.getPreferences().connectedToolApprovals ?? []).filter(rule => !capabilityRestrictions.restrictedConnectorNames.includes(rule.server))
          : [];
        if (JSON.stringify(currentApprovals) !== JSON.stringify(connectedToolApprovals))
          throw new Error("Connected tool approvals changed before provider input. Work remains available for review.");
        if ((guardedRefresh && !guardedRefreshSubmitted && JSON.stringify(current) !== JSON.stringify(capabilityRestrictions)) ||
            newlyRestrictedRuntimeAccess(capabilityRestrictions.restrictedCapabilityIds, current.restrictedCapabilityIds, runtimeEngineId))
          throw new Error("Access was restricted before provider input. The original work remains available for review.");
      };
      const openPersistentRuntime = async (
        sessionResumeId: string | undefined,
        onRuntimeSpawned: (handle: RuntimeProcessHandle) => void,
        identity: object,
      ): Promise<PersistentRuntime> => {
        if (v3FencingToken !== undefined) coordinationV3.assertRunReviewedSteeringLease(agent.projectId,runId,v3FencingToken);
        if (controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id) || !ownsActiveRun(agent.id, activeRun) || !renewExecutionLease(agent.id, activeRun)) throw new Error("Native session lost current Run authority");
        checkOrdinaryResume();
        assertCurrentRuntimeAccess();
        assertSettingsTransitionPolicy?.();
        const rawSession = await providerRuntimeOperation("open provider session", () => engine.adapter.openSession!({
          agentId: agent.id,
          codexAccountBoundary,
          ...(v3FencingToken !== undefined ? {providerRun:{runId,fence:v3FencingToken}} : {}),
          assertRuntimeCurrent: () => {
            if (controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) ||
                deletingProjectIds.has(project.id) || !ownsActiveRun(agent.id, activeRun) || !renewExecutionLease(agent.id, activeRun))
              throw new Error("Native session lost current Run authority");
            checkOrdinaryResume();
            assertCurrentRuntimeAccess();
            assertSettingsTransitionPolicy?.();
          },
          cwd: workingCopy.rootPath,
          resumeSessionId: sessionResumeId,
          fileCheckpointTracking: nativeHistory.tracking(agent.id).enabled,
          ...(nativeSeed ? {transcriptFork:nativeSeed.seed,assertHistoryCurrent:nativeSeed.assertCurrent,onTranscriptForkObserved:nativeSeed.observed} : {}),
          history: sessionResumeId ? [] : seedHistory,
          systemPrompt,
          model: effectiveModel,
          effort: effectiveEffort,
          speed: effectiveSpeed,
          environment,
          dynamicTools: availableRuntimeTools,
          capabilityRestrictions,
          connectedToolApprovals,
          handleDynamicToolCall: createProviderDynamicToolHandler(
            app,
            availableRuntimeTools,
            messageCapability,
            () => agentMessageCapabilities.get(messageCapability),
            context.opts.managedBrowserPolicy?.mode === "off",
          ),
          handleElicitation: async (request, requestSignal) => {
            // Persistent provider sessions outlive the Run that opened them,
            // so resolve authority from the current Run instead of this
            // callback's original closure.
            const currentRun = activeRuns.get(agent.id);
            if (!currentRun || currentRun.persistentRuntimeIdentity !== identity || !ownsActiveRun(agent.id, currentRun) || currentRun.controller.signal.aborted) {
              return { action: "cancel" };
            }
            const nativeApproval = request.mode !== "url" ? request.nativeApproval : undefined;
            if (nativeApproval && currentRun.runtimeSession?.engineAgentId !== nativeApproval.sessionId) return { action: "cancel" };
            const connectionUrl = request.mode === "url"
              ? safeProviderConnectionUrl(request.url)
              : undefined;
            if (request.mode === "url" && !connectionUrl) {
              return { action: "cancel" };
            }
            const connectionKind = connectionUrl && new URL(connectionUrl).protocol === "https:"
              ? "secure"
              : "local";
            const browsingChat = runtimeEngineId === "codex" && runtimeElicitations.canApproveBrowsing(request) &&
              currentRun.conversationId === agent.conversationId &&
              !capabilityRestrictions.restrictedConnectorNames.includes("playwright") &&
              activeChatResourceOwner(store, "chat", agent.conversationId)?.executionId === null
                ? agent.conversationId : undefined;
            if (runtimeElicitations.allowsForRun(currentRun.runId, request) ||
                (browsingChat && workspace.getPreferences().playwrightBrowsingChats?.includes(browsingChat))) {
              return { action: "accept", content: {} };
            }
            const rememberableConfirmation = runtimeElicitations.canRememberForRun(request);
            const awaitingApproval = request.mode !== "url" && request.blocking !== false &&
              (rememberableConfirmation || Boolean(nativeApproval && nativeApproval.kind !== "question"));
            const cursor = workspace.cursor();
            const providerName = humanizeProviderName(request.serverName);
            const decision = workspace.createDecision({
              idempotencyKey: `runtime-elicitation:${currentRun.runId}:${request.mode === "url" ? request.elicitationId ?? randomUUID() : randomUUID()}`,
              projectId: agent.projectId,
              ...(currentRun.conversationId ? { conversationId: currentRun.conversationId } : {}),
              agentId: agent.id,
              runId: currentRun.runId,
              ...(currentRun.v3SchedulerRunId ? { coordinationRunId: currentRun.v3SchedulerRunId } : {}),
              mode: "choice",
              question: nativeApproval?.kind === "question"
                ? `${agent.title} has a question for you.`
                : nativeApproval
                ? `${agent.title} needs your approval for a native ${nativeApproval.kind} operation.`
                : request.mode === "url"
                ? `${agent.title} needs a ${connectionKind} ${providerName} connection before it can continue.`
                : rememberableConfirmation
                  ? `${agent.title} needs permission for ${providerName} before it can continue.`
                : `${agent.title} needs information for ${providerName} before it can continue.`,
              context: nativeApproval?.kind === "question"
                ? "Your answer goes directly to the waiting provider."
                : nativeApproval
                ? nativeApproval.kind === "permissions"
                  ? "Review the requested native permissions below. A grant lasts for this native turn and cannot change saved access rules."
                  : "Review the exact native operation below. Approval applies once to this waiting request; it cannot change saved access rules."
                : request.mode === "url"
                ? `Open the ${connectionKind} ${providerName} connection page, then return here to confirm.`
                : rememberableConfirmation
                  ? `${providerName} requested confirmation. You can allow it once or for the rest of this Agent run.`
                : `${providerName} needs this information to continue. Submitted values are sent directly to the provider and are not saved in Ponderosa.`,
              options: request.mode === "url"
                ? [
                    { id: "accept", label: "I've Connected" },
                    { id: "decline", label: "Not Now" },
                  ]
                : rememberableConfirmation
                  ? [
                      { id: "submit", label: "Allow once" },
                      { id: "allow_run", label: "Allow for this run" },
                      ...(browsingChat ? [{ id: "allow_chat_browsing", label: "Always allow browsing in this Chat" }] : []),
                      { id: "decline", label: "Not Now" },
                    ]
                : [
                    { id: "submit", label: "Submit" },
                    { id: "decline", label: "Not Now" },
                  ],
              allowOther: true,
              blocking: request.mode === "url" || request.blocking !== false,
              runtimeAction: {
                kind: "mcp_elicitation",
                ...(awaitingApproval ? { approval: true } : {}),
                mode: request.mode,
                serverName: request.serverName,
              },
            });
            // A provider may reuse an elicitation ID after its durable Decision
            // has already resolved. Never attach a fresh live request to that
            // unreachable historical prompt.
            if (decision.status !== "pending") {
              runtimeElicitations.cancel(decision.id);
              return { action: "cancel" };
            }
            if (nativeApproval) await persistRuntimeEvent(agent.id, currentRun, { type: "tool_call",
              id: `native-approval:${nativeApproval.sessionId}:${nativeApproval.requestId}`, name: nativeApproval.kind === "question" ? "native_question" : "native_approval", input: nativeApproval });
            const waiting = runtimeElicitations.wait(decision.id, request, requestSignal
              ? AbortSignal.any([currentRun.controller.signal, requestSignal]) : currentRun.controller.signal);
            if (awaitingApproval) {
              (currentRun.pendingRuntimeApprovals ??= new Set()).add(decision.id);
              if (currentRun.ownershipState === "stalled") {
                currentRun.ownershipState = "running";
                try { resolveOperationalNotification(`provider-silence:${currentRun.executionId}`, true); }
                catch { app.log.warn({ agentId: agent.id }, "Could not resolve provider silence notice"); }
              }
              void waiting.finally(() => {
                currentRun.pendingRuntimeApprovals?.delete(decision.id);
                currentRun.lastEventReceivedAt = new Date().toISOString();
              });
            }
            workspace.createNotification({
              projectId: decision.projectId,
              conversationId: decision.conversationId,
              conversationIds: [agent.conversationId],
              agentId: decision.agentId,
              agentIds: [decision.agentId],
              kind: "decision",
              category: "decision",
              severity: "urgent",
              status: "open",
              dedupeKey: `decision:${decision.id}`,
              action: { kind: "open_decision", targetId: decision.id },
              title: request.mode === "url"
                ? `${agent.title} Needs You To Connect ${providerName}`
                : rememberableConfirmation
                  ? `${agent.title} Needs Permission For ${providerName}`
                : `${agent.title} Needs Information For ${providerName}`,
              body: decision.question,
              decision: {
                id: decision.id,
                mode: decision.mode,
                options: decision.options,
                allowOther: decision.allowOther,
                status: decision.status,
                runtimeAction: decision.runtimeAction,
              },
            }, true);
            publishWorkspaceSince(cursor);
            const response = await waiting;
            if ((currentRun.controller.signal.aborted || requestSignal?.aborted) && !isClosed()) {
              const cancelCursor = workspace.cursor();
              runtimeElicitations.cancel(decision.id);
              workspace.cancelDecision(decision.id);
              publishWorkspaceSince(cancelCursor);
            }
            if (activeRuns.get(agent.id) !== currentRun || !ownsActiveRun(agent.id, currentRun) ||
                currentRun.controller.signal.aborted || requestSignal?.aborted || currentRun.persistentRuntimeIdentity !== identity ||
                nativeApproval && currentRun.runtimeSession?.engineAgentId !== nativeApproval.sessionId) return { action: "cancel" };
            if (nativeApproval) await persistRuntimeEvent(agent.id, currentRun, { type: "tool_result",
              id: `native-approval:${nativeApproval.sessionId}:${nativeApproval.requestId}`, output: nativeApproval.kind === "question"
                ? response.action === "accept" ? "Human answered the native question" : "Native question declined"
                : response.action === "accept" && response.content &&
                typeof response.content === "object" && (response.content as {approve?:unknown}).approve === true
                ? "Human allowed this native request once" : "Native request declined" });
            if (activeRuns.get(agent.id) !== currentRun || !ownsActiveRun(agent.id, currentRun) || currentRun.controller.signal.aborted || requestSignal?.aborted) return { action: "cancel" };
            return response;
          },
          onRuntimeSpawned,
          onRuntimeRootExit: (detail) => {
            let observation;
            try {
              observation = projectProviderRootExitDetail(detail);
              if (observation?.stderr !== undefined) observation.stderr = redactRunDiagnostic(observation.stderr);
              if (observation?.terminalEvent) observation.terminalEvent.message = redactRunDiagnostic(observation.terminalEvent.message);
            }
            catch { app.log.warn({ agentId: agent.id }, "invalid provider root-exit detail; using generic failure"); }
            persistentRootExited(agent.id, identity, observation);
          },
          onCapabilitiesChanged: () => reportRuntimeCapabilitiesChanged(project.id, engine.adapter.id),
          onProviderAccountChanged: () => reportProviderAccountChanged(engine.adapter.id),
          signal: controller.signal,
        }));
        const session = providerSessionFacade(rawSession);
        // These built-in persistent transports register before user input
        // and check the host fence immediately before their synchronous write.
        const qualifiedReviewedTransport =
          (Object.getPrototypeOf(rawSession)===CodexAppServerSession.prototype &&
            rawSession.startTurn===CodexAppServerSession.prototype.startTurn) ||
          (Object.getPrototypeOf(rawSession)===ClaudeStreamSession.prototype &&
            rawSession.startTurn===ClaudeStreamSession.prototype.startTurn);
        if ((reviewedSteeringRun || guardedRefresh) && !qualifiedReviewedTransport) {
          await session.close();
          throw new Error("This provider cannot safely start a reviewed continuation; the original delivery remains unknown.");
        }
        return {
          identity,
          session,
          nativeCodexModelChange:Object.getPrototypeOf(rawSession)===CodexAppServerSession.prototype && rawSession.startTurn===CodexAppServerSession.prototype.startTurn,
          nativeCodexGoal:Object.getPrototypeOf(rawSession)===CodexAppServerSession.prototype &&
            rawSession.startTurn===CodexAppServerSession.prototype.startTurn &&
            rawSession.startNativeGoal===CodexAppServerSession.prototype.startNativeGoal &&
            rawSession.pauseNativeGoal===CodexAppServerSession.prototype.pauseNativeGoal,
          nativeClaudeVerifiedInput:Object.getPrototypeOf(rawSession)===ClaudeStreamSession.prototype && rawSession.startTurn===ClaudeStreamSession.prototype.startTurn,
          iterator: session.events[Symbol.asyncIterator](),
          messageCapability,
        };
      };
      const openRegisteredPersistentRuntime = (sessionResumeId?: string): Promise<PersistentRuntime> => {
        const authority = runtimeAuthority(agent.id, true)!;
        if (authority.opening) {
          throw new Error(`provider runtime is already opening for ${agent.id}`);
        }
        const identity = {};
        const state = { identity, projectId: project.id } as OpeningPersistentRuntime;
        activeRun.persistentRuntimeIdentity = identity;
        // Defer the adapter call by one microtask so the opening operation
        // is visible to Project deletion and shutdown before openSession()
        // can spawn or await anything.
        const operation = Promise.resolve()
          .then(() => openPersistentRuntime(sessionResumeId, (handle) => {
            handle = providerProcessHandleFacade(handle);
            if (state.handle && state.handle !== handle) {
              // Retain a distinct duplicate root under its own handle; it must
              // never replace the lifetime that already owns this opening.
              providerProcessAuthority.register(handle, { purpose: "duplicate provider readiness", projectId: project.id, agentId: agent.id, runId, runFence:v3FencingToken });
              void handle.close().catch((error) => {
                app.log.error({ err: error, agentId: agent.id }, "duplicate opening provider handle failed to terminate");
              });
              throw new Error(`provider adapter registered multiple opening handles for ${agent.id}`);
            }
            providerProcessAuthority.register(handle, {
              purpose: "persistent provider runtime", projectId: project.id, agentId: agent.id, runId, runFence:v3FencingToken,
            }, identity);
            state.handle = handle;
          }, identity))
          .then(async (runtime) => {
            const currentAgent = store.getAgent(agent.id);
            const currentAuthority = runtimeAuthority(agent.id);
            const stillAuthoritative = !isClosed() && !deletingProjectIds.has(project.id) && !deletingAgentIds.has(agent.id) &&
              !controller.signal.aborted && currentAgent?.projectId === project.id &&
              activeRuns.get(agent.id) === activeRun && ownsActiveRun(agent.id, activeRun) &&
              currentAuthority?.opening === state && !currentAuthority.closing;
            if (!stillAuthoritative) {
              await teardownPersistentRuntime(agent.id, runtime, "provider open lost Run authority", project.id);
              throw new Error(`provider runtime open lost authority for ${agent.id}`);
            }
            currentAuthority.reusable = runtime;
            return runtime;
          })
          .catch(async (error: unknown) => {
            // Adapter readiness can reject after the provider has spawned.
            // Retain and close that spawn-time handle before propagating the
            // open failure; a failed close leaves the state retryable.
            if (state.handle && !state.terminationConfirmed && !closingRuntime(agent.id)) {
              try {
                await teardownOpeningRuntime(agent.id, state, "provider readiness failed");
              } catch (closeError) {
                if (isProviderRuntimeBoundaryError(error)) {
                  app.log.error(
                    { agentId: agent.id, runId },
                    "provider readiness cleanup remains pending after provider rejection",
                  );
                  throw error;
                }
                throw new AggregateError(
                  [error, closeError],
                  `provider runtime readiness and cleanup failed for ${agent.id}`,
                );
              }
            }
            throw error;
          })
          .finally(() => {
            state.settled = true;
            const currentAuthority = runtimeAuthority(agent.id);
            if (currentAuthority?.opening === state &&
                (!state.handle || state.terminationConfirmed || currentAuthority.reusable || currentAuthority.closing)) {
              currentAuthority.opening = undefined;
              pruneRuntimeAuthority(agent.id, currentAuthority);
            }
          });
        state.operation = operation;
        authority.opening = state;
        return operation;
      };
      let persistentRuntime = reusablePersistentRuntime;
      if ((reviewedSteeringRun || guardedRefresh) && persistentRuntime) throw new Error("A reviewed continuation requires a fresh provider process.");
      if(nativeSeed && persistentRuntime)throw new Error("Fresh transcript context cannot adopt an existing runtime");
      if (persistentRuntime) {
        let alive = false;
        try { alive = persistentRuntime.session.isAlive(); } catch { /* fail closed */ }
        if (reusableRuntime(agent.id) !== persistentRuntime || !alive) {
          await reconcileAgentRuntimeAuthority(agent.id);
          persistentRuntime = undefined;
        }
      }
      if (reviewedSteeringRun && !engine.adapter.openSession)
        throw new Error("This provider cannot safely start a reviewed continuation; the original delivery remains unknown.");
      if (engine.adapter.openSession && !persistentRuntime) {
        persistentRuntime = await openRegisteredPersistentRuntime(resumeSessionId);
      }
      if (retainedVerifiedContext && (!(persistentRuntime?.nativeCodexModelChange || persistentRuntime?.nativeClaudeVerifiedInput) ||
          !persistentRuntime.session.isAlive() ||
          readProviderSessionIdentifier(persistentRuntime.session)!==resumeSessionId)) {
        if (persistentRuntime) await teardownPersistentRuntime(agent.id,persistentRuntime,"unqualified saved-thread continuation",project.id);
        throw new Error("The saved provider session could not be verified. The original context remains retained.");
      }
      if (persistentRuntime) {
        providerProcessAuthority.register(persistentRuntime.session, {
          purpose: "persistent provider runtime",
          projectId: project.id,
          agentId: agent.id,
          runId,
          runFence:v3FencingToken,
        }, persistentRuntime.identity);
        activeRun.persistentRuntimeIdentity = persistentRuntime.identity;
        activeRun.runtimeSession = persistentRuntime.session;
        scheduleRuntimeLivenessHeartbeat(agent.id, activeRun);
      }
      let persistentTurnStarted = false;
      const registerOneShotRuntime = (handle: RuntimeProcessHandle): void => {
        handle = providerProcessHandleFacade(handle);
        providerProcessAuthority.register(handle, {
          purpose: "provider Run",
          projectId: project.id,
          agentId: agent.id,
          runId,
          runFence:v3FencingToken,
        });
        const authority = runtimeAuthority(agent.id, true)!;
        const existing = authority.oneShots.get(runId);
        if (existing && existing.handle !== handle) {
          void handle.close().catch((error) => app.log.error({ err: error, runId }, "duplicate one-shot runtime failed to terminate"));
          throw new Error(`provider adapter registered multiple one-shot handles for ${runId}`);
        }
        if (existing) return;
        const state: OneShotRuntimeTeardown = { agentId: agent.id, projectId: project.id, runId, handle };
        authority.oneShots.set(runId, state);
        if (isClosed() || deletingProjectIds.has(project.id) || deletingAgentIds.has(agent.id) ||
            controller.signal.aborted || !ownsActiveRun(agent.id, activeRun)) {
          void teardownOneShotRuntime(state, "spawn lost Run authority").catch((error) => {
            app.log.error({ err: error, agentId: agent.id, runId }, "late one-shot runtime termination remains pending");
          });
        }
      };
      const projectProviderStream = async function* (
        source: AsyncIterable<AgentEvent>,
      ): AsyncIterable<AgentEvent> {
        try {
          for await (const event of source) {
            providerStreamBoundaryFailure = undefined;
            yield event;
          }
        } catch (error) {
          providerStreamBoundaryFailure ??= {
            kind: isProviderRuntimeBoundaryError(error) &&
              error.operation === "project provider event"
              ? "event_projection"
              : "iterator_rejection",
            providerAccepted: v3PromptInjected,
          };
          throw error;
        }
      };
      const openVerifiedInputCapability=():void=>{
        const cap=agentMessageCapabilities.get(messageCapability);
        if(!cap||!cap.inputVerificationPending||cap.agentId!==agent.id||cap.runId!==runId||
           cap.v3SchedulerRunId!==activeRun.v3SchedulerRunId||cap.v3FencingToken!==activeRun.v3FencingToken||
           activeRuns.get(agent.id)!==activeRun||activeRun.controller.signal.aborted||!ownsActiveRun(agent.id,activeRun))
          throw new Error("The verified provider input lost its exact Run capability.");
        assertSettingsTransitionPolicy?.();
        cap.inputVerificationPending=false;
      };
      const acknowledgeInput=(providerSessionId?:string):void=>{
        if(!activeRun.v3SchedulerRunId||activeRun.v3FencingToken===undefined||v3PromptInjected)return;
        if(controller.signal.aborted||isClosed()||!ownsActiveRun(agent.id,activeRun))throw new Error("Provider acknowledgement lost its exact Run authority.");
        assertSettingsTransitionPolicy?.();
        coordinationV3!.acknowledgePromptInjection({injectionId:v3InjectionId!,runId:activeRun.v3SchedulerRunId,
          fencingToken:activeRun.v3FencingToken,providerSessionId});
        v3PromptInjected=true;publishMessageDeliveryChanged(agent.id);
        notifyScheduler();
        if(continuationHandoff&&!continuationHandoffConsumed&&!replacementCandidate)
          continuationHandoffConsumed=store.consumeContinuationHandoff(agent.id,continuationHandoff.id,runId);
      };
      const consumePersistentEvents = async function* (): AsyncIterable<AgentEvent> {
        while (true) {
          let next: IteratorResult<AgentEvent>;
          try {
            next = await persistentRuntime!.iterator.next();
          } catch (error) {
            providerStreamBoundaryFailure = {
              kind: isProviderRuntimeBoundaryError(error) &&
                error.operation === "project provider event"
                ? "event_projection"
                : "iterator_rejection",
              providerAccepted: v3PromptInjected,
            };
            throw error;
          }
          if (next.done) {
            teardownPersistentRuntimeInBackground(agent.id, persistentRuntime!, "provider stream ended");
            yield activeRun.observedProviderFailure ?? { type: "error", message: "persistent engine session stopped" };
            return;
          }
          const event = next.value;
          providerStreamBoundaryFailure = undefined;
          yield event;
          if (event.type === "turn_done" || event.type === "error") return;
        }
      };
      const submitInput = (providerSessionId?: string): void => {
        if (moderatorChallengeScope) {
          if (controller.signal.aborted || isClosed() || !ownsActiveRun(agent.id, activeRun) ||
              !renewExecutionLease(agent.id, activeRun)) throw new Error("The moderator reminder lost current Run authority.");
          assertCurrentRuntimeAccess();
          const blocked = context.moderatorDispatchBlocked;
          if (!blocked) throw new Error("The moderator readiness check is unavailable.");
          if (new ModeratorFollowups(store,coordinationV3).deferChangedSubmission(runId,v3FencingToken!,
              coordinationV3WorkerId,moderatorChallengeScope,plan=>blocked(plan.moderator_id,plan.respondent_id))) {
            moderatorDeferred = true;
            agentMessageCapabilities.delete(messageCapability);
            publishMessageDeliveryChanged(agent.id);
            throw new Error("The moderator reminder was deferred before provider submission.");
          }
        }
        coordinationV3.markPromptSubmitted({
          injectionId: v3InjectionId!, runId: activeRun.v3SchedulerRunId!,
          fencingToken: activeRun.v3FencingToken!, providerSessionId,
        });
        publishMessageDeliveryChanged(agent.id);
      };
      const guardedCodexTurn = codexAccountBoundary && persistentRuntime?.nativeCodexModelChange &&
        input.nativeAction?.kind !== "goal-create" && input.nativeAction?.kind !== "goal-resume";
      const scheduledInputUnsubmitted = () =>
        Boolean(activeRun.v3SchedulerRunId && activeRun.v3FencingToken !== undefined && !v3PromptInjected);
      const startOrdinaryTurn = async (runtimeInput: RuntimeTurnInput): Promise<void> => {
        if (guardedCodexTurn) {
          if (scheduledInputUnsubmitted() && !v3InjectionId)
            throw new Error("Prepared Codex input is missing its exact scheduler submission");
          runtimeInput = { ...runtimeInput, codexAccountBoundary };
        }
        if ((moderatorChallengeScope || guardedCodexTurn && scheduledInputUnsubmitted()) && !runtimeInput.beforeSubmit) {
          const beforeSubmit = () => submitInput(readProviderSessionIdentifier(persistentRuntime!.session));
          if (persistentRuntime!.nativeCodexModelChange || persistentRuntime!.nativeClaudeVerifiedInput)
            runtimeInput = {...runtimeInput,beforeSubmit};
          else beforeSubmit();
        }
        const {turnId} = await persistentRuntime!.session.startTurn(runtimeInput);
        if (!runtimeInput.nativeAction && v3InjectionId && activeRun.v3SchedulerRunId === runId &&
            activeRun.v3FencingToken !== undefined && ownsActiveRun(agent.id, activeRun) &&
            coordinationV3.bindNativeTurnIdentity({injectionId:v3InjectionId,runId,
              fencingToken:activeRun.v3FencingToken,workerId:coordinationV3WorkerId,providerTurnId:turnId})) {
          nativeTurnId = turnId;
          if (v3PromptInjected) notifyScheduler();
        }
      };
      const startStream = (sessionId?: string): AsyncIterable<AgentEvent> => sessionId
        ? persistentRuntime
          ? {
              async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
                if (!persistentTurnStarted) {
                  try {
                    const runtimeInput: RuntimeTurnInput = {
                      prompt,
                      inputFiles,
                      kind: "collaboration",
                      model: effectiveModel,
                      effort: effectiveEffort,
                      speed: effectiveSpeed,
                      clientMessageId: communicationEventId,
                      ...(assertSettingsTransitionPolicy && runtimeEngineId==='claude' ? {requireVerifiedInput:true} : {}),
                      onVerifiedInput:()=>{if(assertSettingsTransitionPolicy&&runtimeEngineId==='claude')openVerifiedInputCapability();acknowledgeInput(sessionId??readProviderSessionIdentifier(persistentRuntime!.session));},
                      nativeAction: input.nativeAction,
                      ...(assertOrdinaryResumeCurrent ? { beforeSubmit: () => {
                        checkOrdinaryResume();
                        submitInput(sessionId);
                        ordinaryResumeSubmitted = true;
                      } } : {}),
                      assertCurrent: () => {
                        if (controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id) || !ownsActiveRun(agent.id, activeRun) || !renewExecutionLease(agent.id, activeRun)) throw new Error("Native turn lost current Run authority");
                        checkOrdinaryResume();
                        assertSettingsTransitionPolicy?.();
                        assertCurrentRuntimeAccess();
                        if(v3InjectionId && activeRun.v3SchedulerRunId)coordinationV3!.assertBranchGuidanceSubmission(v3InjectionId,activeRun.v3SchedulerRunId);
                        if (retainedVerifiedContext && (!persistentRuntime || reusableRuntime(agent.id)!==persistentRuntime ||
                            activeRun.persistentRuntimeIdentity!==persistentRuntime.identity || !persistentRuntime.session.isAlive() ||
                            readProviderSessionIdentifier(persistentRuntime.session)!==resumeSessionId))
                          throw new Error("Saved provider session changed before saved-thread continuation; original context remains retained.");
                        if(retainedVerifiedContext){
                          if(!assertRetainedContextPolicy)throw new Error("Saved provider policy proof is unavailable.");
                          assertRetainedContextPolicy();
                        }
                        if (reviewedSteeringRun) {
                          if (!persistentRuntime || reusableRuntime(agent.id)!==persistentRuntime ||
                              activeRun.persistentRuntimeIdentity!==persistentRuntime.identity || !persistentRuntime.session.isAlive())
                            throw new Error("Reviewed continuation provider is no longer the exact live runtime.");
                          coordinationV3!.assertRunReviewedSteeringSubmission(agent.projectId,runId,v3FencingToken!);
                        }
                      },
                    };
                    if (input.nativeAction?.kind === "goal-resume" || input.nativeAction?.kind === "goal-create") {
                      if (!persistentRuntime!.nativeCodexGoal || !persistentRuntime!.session.startNativeGoal)
                        throw new Error("This provider cannot own a native goal Run.");
                      activeRun.nativeGoalActive = true;
                      await persistentRuntime!.session.startNativeGoal(runtimeInput);
                    } else {
                      await startOrdinaryTurn(runtimeInput);
                    }
                  } catch (error) {
                    providerStreamBoundaryFailure = {
                      kind: "turn_submission_rejection",
                      providerAccepted: v3PromptInjected,
                    };
                    throw error;
                  }
                  persistentTurnStarted = true;
                }
                yield* consumePersistentEvents();
              },
            }
          : projectProviderStream(providerEventStream(providerRuntimeValue(
              "continue provider session",
              () => {
                if (v3FencingToken !== undefined) coordinationV3.assertRunReviewedSteeringLease(agent.projectId,runId,v3FencingToken);
                if(v3InjectionId && activeRun.v3SchedulerRunId)coordinationV3!.assertBranchGuidanceSubmission(v3InjectionId,activeRun.v3SchedulerRunId);
                if (moderatorChallengeScope) submitInput(sessionId);
                return engine.adapter.continue({
              agentId: agent.id,
              ...(v3FencingToken !== undefined ? {providerRun:{runId,fence:v3FencingToken}} : {}),
              cwd: workingCopy.rootPath,
              prompt,
              systemPrompt,
              resumeSessionId: sessionId,
              model: effectiveModel,
              effort: effectiveEffort,
              speed: effectiveSpeed,
              environment,
              signal: controller.signal,
              onRuntimeRootExit: () => agentMessageCapabilities.delete(messageCapability),
              onRuntimeSpawned: registerOneShotRuntime,
              }); },
            ), "read continued provider event stream"))
        : persistentRuntime
          ? {
              async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
                if (!persistentTurnStarted) {
                  try {
                    const runtimeInput: RuntimeTurnInput = {
                      prompt: freshPrompt,
                      inputFiles,
                      kind: "collaboration",
                      model: effectiveModel,
                      effort: effectiveEffort,
                      speed: effectiveSpeed,
                      clientMessageId: communicationEventId,
                      ...((assertSettingsTransitionPolicy || memoryRefreshSession || assertBrowserRefresh) && runtimeEngineId==='claude' ? {requireVerifiedInput:true} : {}),
                      onVerifiedInput:()=>{if((assertSettingsTransitionPolicy||memoryRefreshSession||assertBrowserRefresh)&&runtimeEngineId==='claude')openVerifiedInputCapability();acknowledgeInput(sessionId??readProviderSessionIdentifier(persistentRuntime!.session));},
                      nativeAction: input.nativeAction,
                      ...(guardedRefresh ? { beforeSubmit: () => {
                        if (guardedRefreshSubmitted || controller.signal.aborted || isClosed() || !ownsActiveRun(agent.id, activeRun) ||
                            !renewExecutionLease(agent.id, activeRun) || reusableRuntime(agent.id) !== persistentRuntime)
                          throw new Error("The reviewed continuation lost its exact fresh Run authority.");
                        assertCurrentRuntimeAccess();
                        requireCurrentRuntimeInputAccess({ files: inputFiles, runId, projectId: agent.projectId, agentId: agent.id, store, assets: context.assets });
                        const session = readProviderSessionIdentifier(persistentRuntime!.session);
                        assertIndependentWorkflowRefresh?.(session);
                        assertBrowserRefresh?.(session);
                        if (memoryRefreshSession && (!session || session===memoryRefreshSession))
                          throw new Error("Memory retirement requires a distinct native session.");
                        submitInput(session);
                        guardedRefreshSubmitted = true;
                        if (memoryRefreshSession) ordinaryResumeSubmitted = true;
                      } } : {}),
                      assertCurrent: () => {
                        if (controller.signal.aborted || isClosed() || deletingAgentIds.has(agent.id) || deletingProjectIds.has(project.id) || !ownsActiveRun(agent.id, activeRun) || !renewExecutionLease(agent.id, activeRun)) throw new Error("Native turn lost current Run authority");
                        assertSettingsTransitionPolicy?.();
                        assertCurrentRuntimeAccess();
                        if(v3InjectionId && activeRun.v3SchedulerRunId)coordinationV3!.assertBranchGuidanceSubmission(v3InjectionId,activeRun.v3SchedulerRunId);
                        if (reviewedSteeringRun) {
                          if (!persistentRuntime || reusableRuntime(agent.id)!==persistentRuntime ||
                              activeRun.persistentRuntimeIdentity!==persistentRuntime.identity || !persistentRuntime.session.isAlive())
                            throw new Error("Reviewed continuation provider is no longer the exact live runtime.");
                          coordinationV3!.assertRunReviewedSteeringSubmission(agent.projectId,runId,v3FencingToken!);
                        }
                      },
                    };
                    if (input.nativeAction?.kind === "goal-create") {
                      if (!persistentRuntime!.nativeCodexGoal || !persistentRuntime!.session.startNativeGoal)
                        throw new Error("This provider cannot own a native goal Run.");
                      activeRun.nativeGoalActive = true;
                      await persistentRuntime!.session.startNativeGoal(runtimeInput);
                    } else {
                      await startOrdinaryTurn(runtimeInput);
                    }
                  } catch (error) {
                    providerStreamBoundaryFailure = {
                      kind: "turn_submission_rejection",
                      providerAccepted: v3PromptInjected,
                    };
                    throw error;
                  }
                  persistentTurnStarted = true;
                }
                yield* consumePersistentEvents();
              },
            }
          : projectProviderStream(providerEventStream(providerRuntimeValue(
              "seed provider session",
              () => {
                if (v3FencingToken !== undefined) coordinationV3.assertRunReviewedSteeringLease(agent.projectId,runId,v3FencingToken);
                if(v3InjectionId && activeRun.v3SchedulerRunId)coordinationV3!.assertBranchGuidanceSubmission(v3InjectionId,activeRun.v3SchedulerRunId);
                if (moderatorChallengeScope) submitInput();
                return engine.adapter.seed({
              agentId: agent.id,
              ...(v3FencingToken !== undefined ? {providerRun:{runId,fence:v3FencingToken}} : {}),
              cwd: workingCopy.rootPath,
              prompt: freshPrompt,
              history: seedHistory,
              systemPrompt,
              model: effectiveModel,
              effort: effectiveEffort,
              speed: effectiveSpeed,
              environment,
              signal: controller.signal,
              onRuntimeRootExit: () => agentMessageCapabilities.delete(messageCapability),
              onRuntimeSpawned: registerOneShotRuntime,
              }); },
            ), "read seeded provider event stream"));

      const persistAcceptedSessionSnapshot = (acceptedSessionId: string): void => {
        // A handoff may read only the frozen original generation. It cannot
        // replace or expand accepted fallback state before verification.
        if (frozenHandoffSessionId) {
          if (acceptedSessionId !== frozenHandoffSessionId) throw new Error("context rollover handoff changed provider session identity");
          return;
        }
        const artifactIds = [...manifestArtifactIds].sort();
        const current = store.resumeSessionState(agent.id);
        const pendingRollover = contextRolloverPending.get(agent.id);
        if (pendingRollover && pendingRollover.sessionId !== acceptedSessionId) {
          contextRolloverPending.delete(agent.id);
        }
        if (
          current?.sessionId === acceptedSessionId
          && current.toolContractHash === runtimeSessionContractHash
          && current.artifactIds.length === artifactIds.length
          && current.artifactIds.every((id, index) => id === artifactIds[index])
        ) return;
        const sessionSnapshot = store.appendEvent(agent.id, {
          type: "session_snapshot",
          sessionId: acceptedSessionId,
          executionId: runId,
          toolContractHash: runtimeSessionContractHash,
          artifactIds,
        });
        publish(agent.id, sessionSnapshot);
      };
      const acceptVerifiedRolloverSession = (input: {
        rolloverId: string;
        acceptedSessionId: string;
        handoffId: string;
      }): void => {
        const accepted = store.appendEvent(agent.id, {
          type: "context_rollover_session_accepted",
          rolloverId: input.rolloverId,
          sessionId: input.acceptedSessionId,
          toolContractHash: runtimeSessionContractHash,
          artifactIds: [...manifestArtifactIds].sort(),
          handoffId: input.handoffId,
          executionId: runId,
        });
        publish(agent.id, accepted);
        continuationHandoffConsumed = true;
      };

      const sessionId = resumeSessionId;
      {
        const bufferedSessionEvents: Extract<AgentEvent, { type: "session" }>[] = [];
        assertAssistantAssignmentCurrent?.();
        if (inputFiles.length && !persistentRuntime) throw new Error("This engine has no typed-file session transport; input was not submitted");
        requireCurrentRuntimeInputAccess({ files: inputFiles, runId, projectId: agent.projectId, agentId: agent.id, store, assets: context.assets });
        await validateSettingsTransitionSources?.();
        if (guardedRefresh && !persistentRuntime)
          throw new Error("The reviewed continuation has no guarded provider submission transport.");
        if (assertOrdinaryResumeCurrent && !(persistentRuntime?.nativeCodexModelChange || persistentRuntime?.nativeClaudeVerifiedInput))
          throw new Error("Retained prompt admission requires a guarded provider submission transport.");
        checkOrdinaryResume();
        if (!moderatorChallengeScope && !guardedRefresh && !assertOrdinaryResumeCurrent && !guardedCodexTurn && scheduledInputUnsubmitted()) {
          submitInput(sessionId ?? (persistentRuntime
            ? readProviderSessionIdentifier(persistentRuntime.session)
            : undefined));
        }
        activeRun.voiceReplyTiming ??= {};
        activeRun.voiceReplyTiming.submittedAt ??= new Date().toISOString();
        for await (const event of startStream(sessionId)) {
          if (event.type === "error") event.message = redactRunDiagnostic(event.message);
          try { assertSettingsTransitionPolicy?.(); }
          catch (error) {
            if (activeRun.voiceReply) await validateVoiceReplyContext();
            throw error;
          }
          if(nativeSeed && !nativeForkOpened) {
            if(event.type==='session') {
              if(event.sessionId!==persistentRuntime?.session.engineAgentId)throw new Error("Native fork identity changed");
              nativeSeed.opened(event.sessionId);nativeForkOpened=true;
            } else if(['text','response_text','tool_call','tool_result','command','file_change'].includes(event.type)) {
              throw new Error("Native fork has not confirmed its fresh session identity");
            }
          }
          if ((event.type === "response_text" && event.text || event.type === "text" && event.delta) && !activeRun.voiceReplyTiming.firstModelTextAt) {
            activeRun.voiceReplyTiming.firstModelTextAt = new Date().toISOString();
          }
          if (activeRun.voiceReply && (activeRun.voiceReply.snapshot.presentation === "text" ||
              !activeRun.voiceReply.snapshot.steeringInjectionId)) {
            Object.assign(activeRun.voiceReply.snapshot, activeRun.voiceReplyTiming);
          }
          if (event.type === "session" && frozenHandoffSessionId && event.sessionId !== frozenHandoffSessionId) {
            throw new Error("context rollover handoff changed provider session identity");
          }
          if (event.type === "error" &&
              (event.code === "invalid_model" || event.code === "model_not_found") &&
              effectiveModel &&
              !providerWorkObserved) {
            const isPinned = workspace.getPreferences().claudeModelOptions.some((model) => model.id === effectiveModel) ||
              [...engineModelCatalogCache.values()].some((entry) =>
                entry.projectId === project.id &&
                entry.engineId === runtimeEngineId &&
                entry.value.models.some((model) => model.id === effectiveModel && model.kind === "exact"));
            if (isPinned) {
              const reason = `pinned model ${effectiveModel} is no longer available — update it in Workspace Settings.`;
              event.message = reason;
              markEngineModelUnavailable(project, engine.adapter, effectiveModel, reason);
            }
            void discoverEngineModelCatalog(project, engine.adapter, true).catch((error) => {
              app.log.warn({ err: error, projectId: project.id, engineId: runtimeEngineId }, "model-start rejection refresh failed");
            });
          }
          if (event.type !== "error" && event.type !== "session" && event.type !== "context_usage") {
            providerWorkObserved = true;
          }
          if(event.type!=="error")acknowledgeInput(sessionId??(event.type==="session"?event.sessionId:persistentRuntime?readProviderSessionIdentifier(persistentRuntime.session):undefined));
          if (deletingAgentIds.has(agent.id) || isClosed() || controller.signal.aborted || !renewExecutionLease(agent.id, activeRun)) break;
          if (!receiveRuntimeEvent(agent.id, activeRun)) break;
          if (event.type === "context_usage" && event.providerSessionGeneration !== undefined) {
            activeRun.observedProviderSessionGeneration = event.providerSessionGeneration;
          }
          if (persistentRuntime?.nativeCodexGoal && event.type === "work_item_update" &&
              event.workItemId === `native-goal:${persistentRuntime.session.engineAgentId}`) {
            activeRun.nativeGoalActive = event.status === "running";
          }
          if (event.type === "turn_done") {
            activeRun.observedProviderTerminalStatus = "completed";
            const final = event.nativeFinalResult;
            const injection = final && v3PromptInjected ? coordinationV3.latestAcknowledgedPromptInjection(runId) : undefined;
            if (final && final.providerTurnId === nativeTurnId && injection?.id === v3InjectionId &&
                injection?.kind === "turn" && Buffer.byteLength(final.text) <= LONG_TEXT_MAX_UTF8_BYTES) {
              finalResultSnapshot = {...final,injectionId:injection.id};
            }
          }
          if (event.type === "error" && event.terminalStatus !== undefined) activeRun.observedProviderTerminalStatus = event.terminalStatus;
          if(event.type==='error')activeRun.observedProviderFailure=event;
          if (event.type === "error" && !input.nativeAction && !nativeSeed && sessionId && !frozenHandoffSessionId &&
              !providerWorkObserved && shouldRolloverEngineSession(runtimeEngineId, event)) {
            // Failure before this attempt samples is not proof that prior native
            // work exists in canonical history. Keep the accepted generation and
            // input; ordinary failure settlement owns the visible error and hold.
            bufferedSessionEvents.length = 0;
          }
          // Codex can emit a session id immediately before a resume-time
          // compaction failure. Keep the prior accepted snapshot until this
          // attempt supplies evidence beyond its initial session event.
          if (sessionId && event.type === "session") {
            bufferedSessionEvents.push(event);
            continue;
          }
          for (const buffered of bufferedSessionEvents.splice(0)) {
            await persistRuntimeEvent(agent.id, activeRun, buffered);
          }
          if (event.type === "response_text") {
            const receivedAt = new Date().toISOString();
            if (!activeRun.voiceReply && event.phase !== "commentary" && event.kind === "start") await openNativeTextReply();
            if (!await validateVoiceReplyContext()) continue;
            if (activeRun.voiceReply && coordinationV3.latestAcknowledgedSteeringInjection(runId) !== activeRun.voiceReply.snapshot.steeringInjectionId && activeRun.voiceReply.invalidate()) {
              await persistRuntimeEvent(agent.id, activeRun, { type: "voice_reply", reply: { ...activeRun.voiceReply.snapshot } });
            }
            const stream = activeRun.voiceReply;
            if (stream && (!stream.nativeSource || activeRun.nativeTextReplyCurrent?.() === true) && ownsActiveRun(agent.id, activeRun) && !controller.signal.aborted && stream.accept(event, receivedAt, new Date().toISOString(),
              () => activeRun.voiceReply === stream && ownsActiveRun(agent.id, activeRun) && !controller.signal.aborted &&
                coordinationV3.latestAcknowledgedSteeringInjection(runId) === stream.snapshot.steeringInjectionId &&
                (!stream.nativeSource || activeRun.nativeTextReplyCurrent?.() === true) && activeRun.validateVoiceReplyCommit?.() === true)) {
              await persistRuntimeEvent(agent.id, activeRun, { type: "voice_reply", reply: { ...stream.snapshot } });
            }
            continue;
          }
          // The early acknowledgement crosses the same memory/fence boundary as final speech.
          if(activeRun.voiceReply?.snapshot.purpose === "acknowledgement"){
            await validateVoiceReplyContext();
            if(coordinationV3.latestAcknowledgedSteeringInjection(runId)!==activeRun.voiceReply.snapshot.steeringInjectionId && activeRun.voiceReply.invalidate())
              await persistRuntimeEvent(agent.id,activeRun,{type:"voice_reply",reply:{...activeRun.voiceReply.snapshot}});
          }
          const interruptedStream = activeRun.voiceReply;
          if (interruptedStream?.observeWork(event)) {
            await persistRuntimeEvent(agent.id, activeRun, { type: "voice_reply", reply: { ...interruptedStream.snapshot } });
          }
          // Retain payload-free native-work evidence for context accounting in
          // the internal audit only; it is not Chat or ordinary activity output.
          if (event.type === "work_start") {
            if (!await persistRuntimeEvent(agent.id, activeRun, { ...event, executionId: runId })) break;
            continue;
          }
          const logEvent: LogEvent = event.type === "turn_done"
            ? { type:"turn_done", executionId:runId, usage:event.usage, providerRequestUsage:event.providerRequestUsage }
            : event.type === "text" || event.type === "reasoning" || event.type === "work_item_update"
            ? { ...event, executionId: runId,
                ...(event.type === "text" && event.presentation === "progress" && activeRun.v3SchedulerRunId
                  ? { progressInjectionId: coordinationV3.latestAcknowledgedPromptInjection(activeRun.v3SchedulerRunId)?.id ?? v3InjectionId }
                  : {}) }
            : event;
          const stored = await persistRuntimeEvent(agent.id, activeRun, logEvent);
          if (!stored) break;
          // Once provider acceptance is fenced and durable, preserve the
          // compatible session's expanded artifact roots even if the
          // operator later cancels the turn. Fresh providers reveal their
          // opaque id through the session event; continuations retain it.
          if (event.type === "session") {
            coordinationV3.recordContextRolloverReplacementSessionForRun(
              runId,
              agent.id,
              event.sessionId,
            );
          }
          const acceptedSessionId = event.type === "session"
            ? event.sessionId
            : event.type !== "error"
              ? sessionId
              : undefined;
          const pendingReplacement = acceptedSessionId
            ? coordinationV3.contextRolloverForReplacementSession(agent.id, acceptedSessionId)
            : undefined;
          if (acceptedSessionId && !replacementCandidate &&
              pendingReplacement?.state !== "continuation_ready") {
            persistAcceptedSessionSnapshot(acceptedSessionId);
          }
          if (event.type === "text") {
            finalText += event.delta;
            firstTextSeq ??= stored.seq;
            lastTextSeq = stored.seq;
          }
          if (event.type === "context_usage" && ownsActiveRun(agent.id, activeRun)) {
            const recoveredHeadroom = coordinationV3.retireContextRolloverAfterHeadroomRecovery({
              agentId: agent.id,
              providerSessionGeneration: event.providerSessionGeneration,
              providerSessionId: event.providerSessionId,
              usedTokens: event.usedTokens,
            });
            if (recoveredHeadroom) {
              app.log.info({
                agentId: agent.id,
                rolloverId: recoveredHeadroom.id,
                providerSessionId: event.providerSessionId,
                usedTokens: event.usedTokens,
              }, "new provider request restored headroom; automatic rollover is redundant");
              notifyScheduler();
            }
            const replacementRollover = coordinationV3.contextRolloverForReplacementSession(
              agent.id,
              event.providerSessionId,
            );
            let suppressPressureForSeedOverflow = false;
            if (replacementRollover?.state === "continuation_ready") {
              const observed = coordinationV3.observeContextRolloverReplacementOccupancy(
                replacementRollover.id,
                event.providerSessionId,
                event.usedTokens,
              );
              if (observed.state === "failed") {
                suppressPressureForSeedOverflow = true;
                const sourceCounts = new Map<string, number>();
                for (const source of freshProviderInputManifest.sources) {
                  sourceCounts.set(source.kind, (sourceCounts.get(source.kind) ?? 0) + 1);
                }
                await persistRuntimeEvent(agent.id, activeRun, {
                  type: "context_rollover_seed_overflow",
                  executionId: runId,
                  rolloverId: observed.id,
                  usedTokens: event.usedTokens,
                  lowWaterMark: observed.lowWaterMark,
                  seedPromptUtf8Bytes: Buffer.byteLength(freshExactProviderInput, "utf8"),
                  contextSections: [...sourceCounts]
                    .map(([kind, count]) => ({ kind, count }))
                    .sort((left, right) => right.count - left.count || left.kind.localeCompare(right.kind)),
                });
                createOperationalNotification({
                  dedupeKey: `context-rollover:${observed.id}:seed-overflow`,
                  category: "coordination",
                  severity: "attention",
                  title: `${agent.title} Could Not Refresh Context Safely`,
                  body: observed.lastError ?? "Fresh context did not restore enough headroom.",
                  projectId: agent.projectId,
                  conversationId: routingConversationId,
                  agentId: agent.id,
                  action: { kind: "open_agent", targetId: agent.id },
                });
                runError = observed.lastError ?? "replacement context remained above the rollover low-water mark";
                break;
              } else if (observed.replacementVerifiedAt) {
                if (!observed.handoffEventId) {
                  throw new Error("verified context rollover has no durable handoff");
                }
                // This single canonical event atomically switches the accepted
                // provider snapshot and consumes the exact handoff. Every
                // candidate fault before this point leaves both untouched.
                acceptVerifiedRolloverSession({
                  rolloverId: observed.id,
                  acceptedSessionId: event.providerSessionId,
                  handoffId: observed.handoffEventId,
                });
                const completed = coordinationV3.completeVerifiedContextRolloverReplacement(
                  observed.id,
                  event.providerSessionId,
                );
                await persistRuntimeEvent(agent.id, activeRun, {
                  type: "context_rollover_completed",
                  executionId: runId,
                  rolloverId: completed.id,
                  previousProviderSessionId: completed.oldProviderSessionId,
                  replacementProviderSessionId: event.providerSessionId,
                  startingOccupancy: event.usedTokens,
                });
              }
            } else if (replacementRollover?.state === "failed" &&
                replacementRollover.failureSignal === "seed_overflow") {
              // A seed already above the low-water mark needs operator action.
              // Do not manufacture an infinite succession of fresh sessions.
              suppressPressureForSeedOverflow = true;
            }
            if (!suppressPressureForSeedOverflow &&
                replacementRollover?.state !== "continuation_ready") {
              const preferences = workspace.getPreferences();
              if (preferences.contextRolloverEnabled &&
                  !store.continuationHandoffForRun(agent.id, runId)) {
                const pressure = evaluateContextRolloverPressure(event, preferences);
                if (shouldRequestAutomaticContextRollover(
                  pressure,
                  coordinationV3.activeContextRollover(agent.id),
                ) && !assistantMemoryRetirements(store,agent.id,event.providerSessionId).length) {
                  let rolloverBoundary: ReturnType<typeof store.bindContextRolloverBoundary>;
                  try {
                    const acceptedSessionTail =
                      store.acceptedProviderSessionCommunicationEventIds(agent.id);
                    if (!acceptedSessionTail) {
                      throw new Error(
                        "the accepted provider session has no exact input boundary; native compaction remains authoritative",
                      );
                    }
                    rolloverBoundary = store.bindContextRolloverBoundary({
                      agentId: agent.id,
                      ...(routingConversationId ? { currentConversationId: routingConversationId } : {}),
                      submittedCommunicationEventIds: [...new Set([
                        ...acceptedSessionTail,
                        ...runCapability.historyRetrievalExcludedCommunicationEventIds,
                      ])],
                      maxUtf8Bytes: Math.min(pressure.lowWaterMark, MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES),
                    });
                  } catch (error) {
                    createOperationalNotification({
                      dedupeKey: `context-rollover:${agent.id}:boundary-invalid`,
                      category: "coordination",
                      severity: "attention",
                      title: `${agent.title} Could Not Freeze A Safe Context Boundary`,
                      body: error instanceof Error ? error.message : "The canonical rollover boundary was unavailable.",
                      projectId: agent.projectId,
                      conversationId: routingConversationId,
                      agentId: agent.id,
                      action: { kind: "open_agent", targetId: agent.id },
                    });
                    continue;
                  }
                  const requested = coordinationV3.requestContextRollover({
                    projectId: project.id,
                    agentId: agent.id,
                    oldProviderSessionId: event.providerSessionId,
                    providerSessionGeneration: event.providerSessionGeneration,
                    detectedOccupancy: event.usedTokens,
                    ...(event.aggregateTokens !== undefined ? { aggregateTokens: event.aggregateTokens } : {}),
                    threshold: pressure.threshold,
                    ...(event.windowTokens !== undefined ? { contextWindow: event.windowTokens } : {}),
                    lowWaterMark: pressure.lowWaterMark,
                    compactionCutoffOrdinal: rolloverBoundary.canonicalOrdinal,
                    compactionCutoffEventId: rolloverBoundary.communicationEventId,
                    recentTail: rolloverBoundary.recentTail,
                    sourceRunId: runId,
                    sourceActivationIds: coordinationV3.activationIdsAttachedToRun(runId, agent.id),
                    scopeKey: coordinationV3.runScopeKey(runId, agent.id),
                    ...(routingConversationId ? { conversationId: routingConversationId } : {}),
                    ...(runCapability.defaultReply ? { replyAuthority: runCapability.defaultReply } : {}),
                    visibleResponseCommitted: Boolean(runCapability.inferredReplyCommunicationEventId),
                  });
                  if (requested.created) {
                    await persistRuntimeEvent(agent.id, activeRun, {
                      type: "context_rollover_triggered",
                      executionId: runId,
                      usedTokens: event.usedTokens,
                      threshold: pressure.threshold,
                    });
                    app.log.info({
                      agentId: agent.id,
                      runId,
                      providerSessionId: event.providerSessionId,
                      aggregateTokens: event.aggregateTokens,
                      usedTokens: event.usedTokens,
                      threshold: pressure.threshold,
                    }, "provider context rollover requested during active work");
                    notifyScheduler();
                  }
                }
              }
            }
          }
          if (event.type === "error") {
            runError = event.message;
            providerHttpStatusCode = event.httpStatusCode;
            providerRetryAfterMs = event.retryAfterMs;
            providerQuotaResetAt = event.quotaResetAt;
            providerQuotaLimit = event.quotaLimit;
            runFailureClassification = event.category ?? event.code;
            projectedProviderNonExecutionEvidence = !providerWorkObserved &&
              !v3PromptInjected &&
              (runFailureClassification === "capacity" ||
                runFailureClassification === "rate_limit" || runFailureClassification === "quota_exhausted" || runFailureClassification === "throttled");
          }
        }
      }
      if(runError&&persistentRuntime&&activeRun.observedProviderFailure){
        try{await teardownPersistentRuntime(agent.id,persistentRuntime,'provider terminal failure',project.id);}
        catch(error){
          // Keep the typed failure; the existing retained cleanup authority
          // remains visible and blocks replacement until observed exit.
          app.log.error({err:error,agentId:agent.id,runId},'provider failure cleanup remains pending');
        }
      }
      if (finalResultSnapshot?.text.trim() && !runError && !activeRun.voiceReply) await openNativeTextReply();
      if (activeRun.voiceReply && activeRun.voiceReply.snapshot.purpose !== "acknowledgement" && ownsActiveRun(agent.id, activeRun) && !controller.signal.aborted && !runError &&
          activeRun.observedProviderTerminalStatus === "completed") {
        const committingStream=activeRun.voiceReply;
        const native = committingStream.nativeSource;
        const sourceReceipt = () => native && coordinationV3.requiredReplyObligationsForRun(runId)
          .find(o => o.sourceActivationId === native.activationId && o.deliveryPhase === "initial" && o.state === "satisfied");
        const existing = sourceReceipt()?.satisfiedCommunicationId;
        const nativeFinal = native && finalResultSnapshot?.injectionId === native.injectionId ? finalResultSnapshot.text : undefined;
        const answer = !existing && await validateVoiceReplyContext("publication") &&
          activeRun.voiceReply === committingStream &&
          coordinationV3.latestAcknowledgedSteeringInjection(runId) === committingStream.snapshot.steeringInjectionId &&
          (!native || activeRun.nativeTextReplyCurrent?.())
          ? native ? nativeFinal && redactRunDiagnostic(nativeFinal).trim() : committingStream.finalText() : undefined;
        if (native && !answer && !existing) app.log.warn({runId,
          stage: !nativeFinal ? "terminal_attestation" : !activeRun.nativeTextReplyCurrent?.() ? "source_authority" : "context_validation",
        },"Native text publication unavailable");
        if (answer) {
          const fence = coordinationV3.latestAcknowledgedSteeringInjection(runId);
          const publication=committingStream.snapshot.publication;
          const commit=publication?replyStreamCommit(publication,answer,fence):{url:"/api/agent-messages",payload:{text:answer,...(fence?{steeringInjectionId:fence}:{})}};
          const correlation=committingStream.snapshot.presentation==='text'?{token:randomUUID(),streamId:committingStream.snapshot.streamId,sourceId:committingStream.snapshot.messageId}:undefined;
          if(correlation)activeRun.textReplyPublication=correlation;
          let result: { eventId?: string } | undefined;
          try {
            const response = await app.inject({ method: "POST", url: commit.url,
              headers: { authorization: 'Bearer ' + messageCapability, ...(correlation ? { 'x-ponderosa-text-publication': correlation.token } : {}) },
              payload: commit.payload });
            if (!correlation && response.statusCode >= 200 && response.statusCode < 300) result = response.json();
          } catch (error) {
            if (!correlation) throw error;
          } finally {
            if (activeRun.textReplyPublication === correlation) activeRun.textReplyPublication = undefined;
          }
          const committed = correlation
            ? committedTextReply(store, coordinationV3, committingStream.snapshot)
            : result?.eventId ? coordinationV3.runtimeCommunication(result.eventId) : undefined;
          if (committed && activeRun.voiceReply === committingStream && await validateVoiceReplyContext("publication") &&
              activeRun.voiceReply === committingStream) {
            if ("at" in committed) committingStream.complete(committed.at, committed);
            else committingStream.complete(committed.createdAt);
          } else {
            if (native && !sourceReceipt()) app.log.warn({runId,stage:"canonical_receipt"},"Native text publication unconfirmed");
            committingStream.invalidate();
          }
        } else if (existing) {
          const receipt = coordinationV3.runtimeCommunication(existing);
          if (receipt) committingStream.complete(receipt.createdAt,{eventId:existing});
          else committingStream.invalidate();
        } else committingStream.invalidate();
        await persistRuntimeEvent(agent.id, activeRun, { type: "voice_reply", reply: { ...committingStream.snapshot } });
      }
      if (activeRun.v3SchedulerRunId && !v3PromptInjected && !runError) {
        runError = "The provider ended before Ponderosa could confirm it received the prompt. Review this Run before retrying.";
      }

    } catch (err) {
      const cleanupFailure = takeProviderRuntimeCleanupFailure(err);
      if (cleanupFailure) {
        app.log.error({
          runId,
          agentId: agent.id,
          operation: cleanupFailure.operation,
          category: cleanupFailure.category,
          ...(cleanupFailure.code ? { code: redactRunDiagnostic(cleanupFailure.code) } : {}),
          restrictedDetail: redactRunDiagnostic(cleanupFailure.restrictedDetail),
        }, "provider event stream cleanup failed after primary provider failure");
      }
      if (isClosed() || controller.signal.aborted || !ownsActiveRunForAuditDrain(agent.id, activeRun)) return;
      schedulerCancelled = Boolean(activeRun.v3SchedulerRunId && coordinationV3?.isSchedulerRunCancelled(activeRun.v3SchedulerRunId));
      if (schedulerCancelled) return;
      if ((ordinaryResumeRejected || memoryRefreshSession) && !ordinaryResumeSubmitted && !v3PromptInjected &&
          activeRun.v3SchedulerRunId && activeRun.v3FencingToken !== undefined) {
        try {
          // A failed fresh open can be retried only after the exact process exits.
          // The scheduler also verifies the committed packet and absence of a write.
          if (memoryRefreshSession)
            await context.providerProcessAuthority.terminateRun(runId);
          const returned = returnSettingsContractClaim({ app, store, workspace, coordinationV3 }, {
            projectId: project.id, agentId: agent.id, runId, fencingToken: activeRun.v3FencingToken,
            continuationWorkerId: coordinationV3WorkerId,
          });
          schedulerCancelled = true;
          agentMessageCapabilities.delete(messageCapability);
          publishMessageDeliveryChanged(agent.id);
          app.log.info({ runId, agentId: agent.id }, returned
            ? memoryRefreshSession ? "Memory replacement deferred before native submission" : "Retained prompt admission changed before native submission"
            : "Scheduler claim ownership changed before the native continuation return");
          return;
        } catch {
          if (coordinationV3.isSchedulerRunCancelled(runId)) { schedulerCancelled = true; return; }
          app.log.warn({ runId, agentId: agent.id }, "Could not verify exact uninjected continuation return");
        }
      }
      // Only exceptions crossing an explicit provider operation/session/event
      // boundary may become canonical provider failures. Scheduler, lease,
      // persistence, workspace, and rollover exceptions remain internal.
      const providerFailure = isProviderRuntimeBoundaryError(err)
        ? err
        : undefined;
      providerAcknowledgementUnconfirmed = providerFailure?.code === "provider_ack_deadline";
      const message = providerFailure ? redactRunDiagnostic(providerFailure.restrictedDetail)
        : "Agent execution failed due to an internal runtime error.";
      const failureEvent = providerFailure
        ? canonicalProviderFailureEvent({
            type: "error",
            message,
            ...(providerFailure.code ? { code: providerFailure.code } : {}),
            category: providerFailure.category,
          })
        : { type: "error" as const, message };
      failureEvent.message = redactRunDiagnostic(failureEvent.message);
      runFailureClassification ??= providerFailure?.category;
      const workspaceIssue = await reconcileProjectWorkspace(project, agent);
      projectWorkspaceUnavailable = Boolean(workspaceIssue);
      if (workspaceIssue) runFailureClassification = undefined;
      runError = workspaceIssue ?? runError ?? (providerAcknowledgementUnconfirmed ? failureEvent.message : message);
      if (!providerFailure && !workspaceIssue) {
        const conflict = err instanceof Error &&
          err.message === "context rollover provider generation replay conflicts with its durable owner";
        const exactBoundary = err instanceof Error &&
          err.message.startsWith("context rollover requires an exact positive canonical boundary");
        internalFailureCode = conflict ? "context_rollover_conflict"
          : exactBoundary ? "context_rollover_boundary" : "run_orchestration";
        app.log.error({
          runId, agentId: agent.id,
          category: conflict ? "context_rollover_conflict" : exactBoundary ? "context_rollover_boundary" : "run_orchestration",
          ...(err instanceof AgentEventPersistenceError ? { persistenceFailure: err.diagnostic } : {}),
          exception: restrictedInternalExceptionDiagnostic(err),
          caughtAt: "provider-run-executor:execution",
          runtimeOwnershipState: activeRun.ownershipState,
          diagnostic: conflict ? "generation cycle rejected a changed canonical boundary"
            : exactBoundary ? "exact canonical boundary unavailable"
              : "unclassified internal exception",
        }, "internal provider Run orchestration failed");
      }
      await persistRuntimeEvent(
        agent.id,
        activeRun,
        workspaceIssue
          ? { type: "error", message: workspaceIssue }
          : failureEvent,
      );
    } finally {
      clearInterval(voiceContextTimer);
      if (activeRun.voiceReply?.snapshot.presentation === "text" && activeRun.voiceReply.snapshot.state !== "completed") activeRun.voiceReply.invalidate();
      await checkingVoice?.promise;
      localMemoryFor(app)?.endNativeText(runId);
      await voiceContextNotice;
      runtimeElicitations.clearRun(runId);
      if (moderatorDeferred && !resumeSessionId) {
        const runtime = reusableRuntime(agent.id);
        if (runtime && runtime.identity === activeRun.persistentRuntimeIdentity) {
          // A fresh adapter may already have staged seed history locally for the refused packet.
          try { await teardownPersistentRuntime(agent.id,runtime,"moderator reminder deferred before input",project.id); }
          catch (error) { app.log.warn({err:error,runId}, "Moderator provider cleanup remains pending"); }
        }
      }
      const owned = ownsActiveRunForAuditDrain(agent.id, activeRun);
      schedulerCancelled ||= Boolean(!isClosed() && activeRun.v3SchedulerRunId && coordinationV3?.isSchedulerRunCancelled(activeRun.v3SchedulerRunId));
      const localRolloverRequested = scheduledSessionRollovers.delete(agent.id);
      const durableRollover = coordinationV3.activeContextRollover(agent.id);
      const attachedActivationPayloads = coordinationV3.activationPayloads(
        agent.id,
        coordinationV3.activationIdsAttachedToRun(runId, agent.id),
        runId,
      );
      const attachedHandoffActivation = attachedActivationPayloads.find((activation) =>
        activation.kind === "context_rollover_handoff" &&
        Boolean(activation.payload && typeof activation.payload === "object" &&
          typeof (activation.payload as { rolloverId?: unknown }).rolloverId === "string"));
      const attachedRolloverId = attachedHandoffActivation &&
        typeof attachedHandoffActivation.payload === "object" && attachedHandoffActivation.payload
        ? (attachedHandoffActivation.payload as { rolloverId: string }).rolloverId
        : undefined;
      const attachedRollover = attachedRolloverId
        ? coordinationV3.contextRollover(attachedRolloverId)
        : undefined;
      let runRollover = attachedRollover?.agentId === agent.id && attachedRollover.state === "requested"
        ? attachedRollover
        : durableRollover?.sourceRunId === runId ? durableRollover : undefined;
      let handoffActivationAcknowledged = false;
      let handoffValidationError: string | undefined;
      let suppressRolloverHandoffOutput = false;
      if (owned && runRollover?.state === "requested" && !runError &&
          !isClosed() && !controller.signal.aborted && !schedulerCancelled) {
        const handoffActivation = attachedActivationPayloads.find((activation) => {
          if (activation.kind !== "context_rollover_handoff" ||
              !activation.payload || typeof activation.payload !== "object") return false;
          return (activation.payload as { rolloverId?: unknown }).rolloverId === runRollover?.id;
        });
        const handoffInjection = handoffActivation
          ? coordinationV3.promptInjectionForActivation(runId, handoffActivation.id)
          : undefined;
        handoffActivationAcknowledged = handoffInjection?.state === "acknowledged";
        if (handoffActivationAcknowledged) {
          suppressRolloverHandoffOutput = true;
          const handoff = finalText.trim();
          try { await validateSettingsTransitionSources?.(); assertSettingsTransitionPolicy?.(); }
          catch {
            runError = "Access, memory or settings changed during context transition; the original context remains retained.";
            handoffValidationError = runError;
            coordinationV3.failContextRollover(runRollover.id, "failed", runError, "internal");
            await persistRuntimeEvent(agent.id, activeRun, {type:"error",message:runError});
          }
          if (!handoffValidationError) handoffValidationError = contextRolloverHandoffValidationError(handoff);
          if (!handoffValidationError) {
            const existing = store.continuationHandoffForRun(agent.id, runId);
            const handoffId = existing?.id ?? randomUUID();
            if (!existing) {
              const event = store.appendEvent(agent.id, {
                type: "continuation_handoff",
                handoffId,
                executionId: runId,
                text: handoff,
              });
              publish(agent.id, event);
            }
            coordinationV3.commitContextRolloverHandoff(runRollover.id, handoffId);
            scheduledSessionRollovers.set(agent.id, new Date().toISOString());
            runRollover = coordinationV3.activeContextRollover(agent.id);
          } else if (!runError) {
            const retry = coordinationV3.retryContextRolloverHandoff(
              runRollover.id,
              handoffValidationError,
            );
            if (retry.scheduled) {
              app.log.warn({
                agentId: agent.id,
                runId,
                rolloverId: runRollover.id,
                validationError: handoffValidationError,
              }, "context rollover handoff was unusable; scheduled one corrective retry");
              notifyScheduler();
            } else {
              coordinationV3.failContextRollover(
                runRollover.id,
                "failed",
                `continuation handoff remained unusable after one corrective retry: ${handoffValidationError}`,
                "internal",
              );
              app.log.error({
                agentId: agent.id,
                runId,
                rolloverId: runRollover.id,
                validationError: handoffValidationError,
              }, "context rollover handoff remained unusable after its corrective retry; retained the old context");
            }
            resolveOperationalNotification(`context-rollover:${runRollover.id}:handoff-missing`);
            runRollover = coordinationV3.activeContextRollover(agent.id);
          }
        } else if (handoffInjection &&
            ["pending", "submitted"].includes(handoffInjection.state)) {
          // The provider did not acknowledge this exact handoff instruction.
          // Preserve the ordinary answer and retry the durable handoff at the
          // next safe scheduler boundary instead of reclassifying finalText.
          coordinationV3.deferSteering({
            injectionId: handoffInjection.id,
            runId,
            fencingToken: v3FencingToken!,
            preserveSteering: false,
          });
        }
      }
      const replacementRunRollover = coordinationV3.contextRolloverCandidateForRun(runId, agent.id);
      const rolloverRequested = owned && Boolean(localRolloverRequested || runRollover);
      const rolloverSucceeded = Boolean(
        rolloverRequested && runRollover?.state === "handoff_committed" &&
        !isClosed() && !controller.signal.aborted && !schedulerCancelled && !runError,
      );
      const policyRefreshSucceeded = Boolean(
        owned && localRolloverRequested && !runRollover &&
        !isClosed() && !controller.signal.aborted && !schedulerCancelled && !runError,
      );
      if (owned && handoffActivationAcknowledged && runRollover?.state === "requested" &&
          !handoffValidationError && !isClosed() && !controller.signal.aborted &&
          !schedulerCancelled && !runError) {
        runError = "context rollover failed: provider ended before committing the required bounded handoff";
        await persistRuntimeEvent(agent.id, activeRun, {
          type: "error",
          message: runError,
        });
      }
      const replacementCancelled = Boolean(
        replacementRunRollover && schedulerCancelled && !coordinationV3.runPause(runId) && !isClosed(),
      );
      const replacementFailed = Boolean(
        replacementRunRollover?.state === "failed" && !isClosed(),
      );
      const replacementMissingConfirmation = Boolean(
        owned && replacementRunRollover?.state === "continuation_ready" &&
        !isClosed() && !controller.signal.aborted && !schedulerCancelled,
      );
      if (replacementRunRollover &&
          (replacementCancelled || replacementMissingConfirmation || replacementFailed)) {
        const currentReplacement = coordinationV3.contextRollover(replacementRunRollover.id);
        if (replacementCancelled && currentReplacement?.state === "continuation_ready") {
          coordinationV3.failContextRollover(
            replacementRunRollover.id,
            "outcome_unknown",
            "replacement Run was cancelled before low-water context confirmation",
            "internal",
            undefined,
            "replacement_cancelled",
          );
        } else if (replacementMissingConfirmation) {
          const missingObservation = replacementRunRollover.replacementSessionId
            ? "replacement provider session ended before reporting the required low-water context observation"
            : "replacement Run ended before identifying and confirming a low-water provider session";
          coordinationV3.failContextRollover(
            replacementRunRollover.id,
            runError ? "outcome_unknown" : "failed",
            missingObservation,
            "internal",
          );
        }
        // The last accepted snapshot still identifies the old provider
        // generation. Discard only this unverified replacement runtime.
        organizationEnvelopeStates.delete(agent.id);
        const unconfirmedRuntime = reusableRuntime(agent.id);
        if (unconfirmedRuntime) {
          activeRun.persistentRuntimeIdentity = undefined;
          try {
            await teardownPersistentRuntime(
              agent.id,
              unconfirmedRuntime,
              "context rollover replacement lacked low-water confirmation",
              project.id,
            );
          } catch (error) {
            app.log.error(
              { err: error, agentId: agent.id, runId },
              "unconfirmed rollover replacement teardown remains pending",
            );
          }
        }
        createOperationalNotification({
          dedupeKey: `context-rollover:${replacementRunRollover.id}:confirmation-missing`,
          category: "coordination",
          severity: "attention",
          title: `${agent.title} Could Not Confirm Refreshed Context`,
          body: replacementFailed
            ? "The replacement context remained above the safe threshold. Ponderosa retained the old provider session and stopped automatic rollover instead of looping."
            : replacementCancelled
            ? "The replacement Run was cancelled before refreshed context could be confirmed. Its bounded handoff is reserved for one authorized Retry Assignment and will not leak into unrelated work."
            : runError
              ? "The replacement Run ended before confirming safe context headroom. Its exact bounded handoff is reserved for one authorized Retry Assignment."
              : "The replacement Run completed its task but did not report the required context headroom. Ponderosa discarded that provider session; the next task will start from canonical context.",
          projectId: agent.projectId,
          conversationId: routingConversationId,
          agentId: agent.id,
          action: { kind: "open_agent", targetId: agent.id },
        });
      }
      if (schedulerCancelled && !owned && !isClosed() && store.getRunStatus(agent.id, runId) === "running") {
        const cancelled = store.appendEvent(agent.id, {
          type: "agent_lifecycle",
          status: "cancelled",
          reason: "agent_cancelled",
          executionId: runId,
          runtimeObservation: runtimeObservation(activeRun,
            activeRun.runtimeSession?.processIdentity ?? oneShotRuntime(agent.id, runId)?.handle.processIdentity,
            activeRun.observedRootExit, schedulerCancelled ? "scheduler cancellation" : controller.signal.aborted ? "Run abort observed" : undefined),
        });
        publish(agent.id, cancelled);
      }
      if (owned && ownsActiveRunForAuditDrain(agent.id, activeRun) && !coordinationV3.runPause(runId) && !isClosed() && !controller.signal.aborted) {
        if (!rolloverSucceeded && !suppressRolloverHandoffOutput && !schedulerCancelled &&
            !runError && finalText.trim() &&
            firstTextSeq !== undefined && lastTextSeq !== undefined) {
          const output = store.appendEvent(agent.id, {
            type: "agent_output",
            executionId: runId,
            text: finalText.trimEnd(),
            sourceSeqStart: firstTextSeq,
            sourceSeqEnd: lastTextSeq,
          });
          publish(agent.id, output);
        }
        if (!rolloverSucceeded && !suppressRolloverHandoffOutput && !schedulerCancelled && !runError &&
            finalResultSnapshot?.text.trim() && activeRun.observedProviderTerminalStatus === "completed" &&
            activeRun.v3SchedulerRunId === runId && activeRun.v3FencingToken !== undefined &&
            coordinationV3.latestAcknowledgedPromptInjection(runId)?.id === finalResultSnapshot.injectionId &&
            store.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
              JOIN activation_sources source ON source.activation_id=attached.activation_id AND source.source_kind='request'
              JOIN branch_attempts attempt ON attempt.request_id=source.source_id
              WHERE attached.run_id=? AND attempt.state='waiting' AND attempt.cancel_requested=0`).get(runId)) {
          store.appendEvent(agent.id, {
            type:"provider_final_result",executionId:runId,fencingToken:activeRun.v3FencingToken,workerId:coordinationV3WorkerId,
            ...finalResultSnapshot,outputHash:createHash("sha256").update(finalResultSnapshot.text).digest("hex"),
          });
        }
        terminalLifecycle = store.appendEvent(agent.id, {
          type: "agent_lifecycle",
          status: schedulerCancelled ? "cancelled" : runError ? "failed" : "completed",
          reason: schedulerCancelled ? "agent_cancelled" : runError ? "runtime_error" : "turn_completed",
          executionId: runId,
          runtimeObservation: runtimeObservation(activeRun,
            activeRun.runtimeSession?.processIdentity ?? oneShotRuntime(agent.id, runId)?.handle.processIdentity,
            activeRun.observedRootExit, schedulerCancelled ? "scheduler cancellation" : undefined),
        });
        refreshProviderUsageAfterRun(runtimeEngineId);
        if (rolloverSucceeded) {
          try {
            coordinationV3.beginContextRolloverRetirement(runRollover!.id);
            const retiringRollover = coordinationV3.contextRollover(runRollover!.id);
            if (retiringRollover?.state === "session_retiring") {
              const continued = coordinationV3.prepareContextRolloverContinuation({
                id: retiringRollover.id,
              });
              if (continued.state === "continuation_ready") {
                notifyScheduler();
              } else if (continued.completionReason === "no_continuation_required") {
                await retireCompletedContextRolloverSession({
                  agentId: agent.id,
                  projectId: project.id,
                  rolloverId: continued.id,
                  providerSessionGeneration: continued.providerSessionGeneration,
                });
                app.log.info({
                  agentId: agent.id,
                  rolloverId: continued.id,
                  retiredSessionId: continued.oldProviderSessionId,
                }, "retired completed context rollover provider session");
              }
            }
          } catch (error) {
            // Rollover retirement is durable and retried by the centralized
            // admission guard. It must never prevent mandatory Run release
            // and scheduler settlement after terminal lifecycle is recorded.
            app.log.error({
              err: error,
              classification: "context_rollover_session_retirement_failed",
              agentId: agent.id,
              runId,
              rolloverId: runRollover!.id,
            }, "context rollover retirement remains pending after Run finalization");
          }
        } else if (policyRefreshSucceeded) {
          // A clean progress Run need not finish the whole objective. Retain
          // its accepted context for the next pre-admission prompt handoff.
          organizationEnvelopeStates.delete(agent.id);
        } else if (rolloverRequested && !coordinationV3.runPause(runId) &&
            (runError || controller.signal.aborted || schedulerCancelled || handoffActivationAcknowledged)) {
          const abandonedHandoff = store.continuationHandoffForRun(agent.id, runId);
          if (abandonedHandoff && !abandonedHandoff.consumedAt) {
            store.consumeContinuationHandoff(agent.id, abandonedHandoff.id, runId);
          }
          // Scheduler Run failure/cancellation owns the rollover transition in
          // the same fenced SQLite transaction. This executor only cleans up a
          // handoff that never became canonical; it must not race or overwrite
          // that terminal outcome.
        }
        // Teardown above may yield while cancellation advances the scheduler
        // fence. Re-read canonical status and exact Run ownership before any
        // successful provider side effect can escape this terminalization.
        schedulerCancelled ||= Boolean(
          activeRun.v3SchedulerRunId && coordinationV3?.isSchedulerRunCancelled(activeRun.v3SchedulerRunId),
        );
        const successfulRunStillAuthoritative = !isClosed() && !controller.signal.aborted &&
          !schedulerCancelled && ownsActiveRun(agent.id, activeRun);
        const acceptedSessionId = !runError && !schedulerCancelled ? store.resumeSessionId(agent.id) : undefined;
        if (acceptedSessionId) {
          organizationEnvelopeStates.set(agent.id, {
            sessionId: acceptedSessionId,
            hash: policySnapshotHash,
          });
        }
        const runFailureKind = runError && runFailureClassification
          ? classifyProviderFailure(runError, runFailureClassification)
          : undefined;
        const publicRunError = runError
          ? runFailureKind
            ? publicProviderFailureSummary(runError, runFailureKind) ?? "Provider execution failed."
            : "Agent execution failed due to an internal runtime error."
          : undefined;
        if (runError && publicRunError && !schedulerCancelled) {
          if (runFailureKind === "authentication") {
            engineAvailability.record({
              engineId: runtimeEngineId,
              available: false,
              failureCategory: runFailureKind,
              detail: runError,
              source: "provider_run",
            });
            if (providerEnabled(runtimeEngineId)) createOperationalNotification({
              dedupeKey: `provider:${runtimeEngineId}:unavailable`,
              category: "provider",
              severity: "attention",
              title: `${engines.get(runtimeEngineId)?.adapter.displayName ?? runtimeEngineId} Stopped Accepting Work`,
              body: providerUnavailableNotificationBody(runError, runFailureKind),
              projectId: agent.projectId,
              conversationId: agent.conversationId,
              action: { kind: "open_settings", targetId: runtimeEngineId },
            });
          }
          notifyManagerOfChildFailure(agent.id, runId, publicRunError);
        } else if (successfulRunStillAuthoritative) {
          const recoveryEvidence = engineAvailability.record({
            engineId: runtimeEngineId,
            available: true,
            operationStartedAt: activeRun.startedAt,
            detail: "provider Run completed successfully",
            source: "provider_run",
          });
          if (recoveryEvidence.available) resolveOperationalNotification(`provider:${runtimeEngineId}:unavailable`);
        }
      }
      if (schedulerCancelled && activeRun.nativeGoalActive) {
        await pauseOwnedNativeGoal(activeRun, () => {
          try { createOperationalNotification({
            dedupeKey: `native-goal-pause-unknown:${runId}`,
            category: "provider", severity: "attention",
            title: "Native Goal Pause Needs Review",
            body: "The provider did not confirm whether the native goal paused. Its process is being stopped; earlier work may have completed. Review the goal before resuming it.",
            projectId: agent.projectId, conversationId: agent.conversationId, agentId: agent.id,
          }); } catch (error) {
            app.log.error({ err: error, agentId: agent.id, runId }, "Native goal pause uncertainty could not be published");
          }
        });
      }
      const released = releaseActiveRun(agent.id, activeRun, controller.signal.aborted || schedulerCancelled ? "cancelled" : runError ? "failed" : "completed");
      if (released || activeRuns.get(agent.id) !== activeRun) {
        // The lifecycle event drives workspace refetches. Delay it until this
        // Run is no longer the authoritative active Run so a fast refetch
        // cannot preserve a phantom active state after completion.
        publishTerminalLifecycle();
      }
      if (released && activeRun.v3SchedulerRunId && activeRun.v3FencingToken !== undefined) {
        try {
          if (schedulerCancelled) {
            // Cancellation already terminalized and fenced this
            // uninjected Run atomically. Do not reinterpret it as failure.
          } else if (controller.signal.aborted) coordinationV3!.cancelAgentRun({
            agentId: agent.id,
            idempotencyKey: `runtime-abort:${activeRun.v3SchedulerRunId}`,
          });
          else if (runError) {
            const failureKind = runFailureClassification
              ? classifyProviderFailure(runError, runFailureClassification)
              : undefined;
            const confirmedNotExecuted = projectedProviderNonExecutionEvidence &&
              failureKind !== undefined && !providerWorkObserved &&
              !v3PromptInjected &&
              (failureKind === "capacity" || failureKind === "rate_limit" || failureKind === "quota_exhausted" || failureKind === "throttled");
            coordinationV3!.failRun({
            runId: activeRun.v3SchedulerRunId,
            fencingToken: activeRun.v3FencingToken,
            workerId: coordinationV3WorkerId,
            sameRunResumable: false,
            ...(failureKind ? { failureKind } : {}),
            ...(!failureKind && internalFailureCode ? { internalFailureCode } : {}),
            ...(confirmedNotExecuted ? { confirmedNotExecuted: true } : {}),
            retryable: !projectWorkspaceUnavailable && !providerAcknowledgementUnconfirmed && failureKind !== "authentication",
            error: failureKind
              ? publicProviderFailureSummary(runError, failureKind) ?? "Provider execution failed."
              : runError,
            ...(failureKind ? {
              failureDetail: {
                phase: providerStreamBoundaryFailure
                  ? `${providerStreamBoundaryFailure.kind}_${providerStreamBoundaryFailure.providerAccepted ? "after" : "before"}_acceptance`
                  : v3PromptInjected ? "provider_execution" : "prompt_submission",
                promptInjectionState: coordinationV3!.agentSnapshot(agent.id).activeRun?.promptInjectionState
                  ?? (v3PromptInjected ? "injected" : "not_injected"),
                message: runError,
                engineId: runtimeEngineId,
                model: effectiveModel,
                ...(providerQuotaResetAt ? { quotaResetAt: providerQuotaResetAt } : {}),
                ...(providerQuotaLimit ? { quotaLimit: providerQuotaLimit } : {}),
                ...(providerHttpStatusCode !== undefined ? { httpStatusCode: providerHttpStatusCode } : {}),
                ...(providerRetryAfterMs !== undefined ? { retryAfterMs: providerRetryAfterMs } : {}),
              },
            } : {}),
          });
          }
          else {
            // Canonical Decision wait repair is shared by all terminal paths
            // in CoordinationV3Store, including provider failure and lease recovery.
            coordinationV3!.completeRun(activeRun.v3SchedulerRunId, activeRun.v3FencingToken);
            if (routingConversationId && pendingCommunicationV4NextRunDeliveryIds.length > 0) {
              // runId identifies the exact provider-input manifest used as
              // proof. Delivery authority persists provider.scheduler_run_id as
              // delivered_run_id, so operator links always target scheduler
              // Run authority rather than a provider execution identifier.
              coordinationV3!.markCommunicationV4NextRunDeliveriesDelivered({
                projectId: project.id,
                conversationId: routingConversationId,
                agentId: agent.id,
                runId,
                deliveryIds: pendingCommunicationV4NextRunDeliveryIds,
              });
            }
          }
        } catch (error) {
          app.log.error({ err: error, runId }, "Communication V3 terminal transition failed");
        }
        notifyScheduler();
        publishMessageDeliveryChanged(agent.id);
      }
      if (released) {
        agentMessageCapabilities.delete(messageCapability);
      }
      if (released && !isClosed() && !controller.signal.aborted && !schedulerCancelled && !runError) {
        const acceptedSessionId = store.resumeSessionId(agent.id);
        if (acceptedSessionId && cursorConversationId && cursorChannel) {
          contextCursors.commit({
            agentId: agent.id,
            engine: runtimeEngineId,
            model: cursorModel,
            sessionId: acceptedSessionId,
            conversationId: cursorConversationId,
            channel: cursorChannel,
            // A continued session advances only through the FIFO page that
            // was actually submitted. A fresh/reseeded session deliberately
            // accepts the newest bounded tail and records the canonical tip.
            lastMessageId: incremental && roomDeltaOmitted
              ? roomMessages.at(-1)?.id ?? previousCursor?.lastMessageId
              : roomCanonicalTipId,
            routingHash,
          });
        }
        if (acceptedSessionId && routingConversationId && sourceChannel !== "main") {
          contextCursors.commit({
            agentId: agent.id,
            engine: runtimeEngineId,
            model: cursorModel,
            sessionId: acceptedSessionId,
            conversationId: routingConversationId,
            channel: "broadcast",
            lastMessageId: broadcastIncremental && broadcastDeltaOmitted
              ? initialBroadcastContext.at(-1)?.id ?? previousBroadcastCursor?.lastMessageId
              : broadcastCanonicalTipId,
            routingHash,
          });
        }
      }
      const retainedRuntime = reusableRuntime(agent.id);
      const pendingRolloverRetainsRuntime = coordinationV3.activeContextRollover(agent.id)?.state === "requested";
      if (released && retainedRuntime && !isClosed() && !controller.signal.aborted &&
          !pendingRolloverRetainsRuntime && !deploymentDraining() && !deletingAgentIds.has(agent.id) &&
          store.getAgent(agent.id)?.projectId === project.id) {
        scheduleRuntimeIdleClose(agent.id, retainedRuntime);
      } else if (released && retainedRuntime && (isClosed() || deploymentDraining() || controller.signal.aborted || deletingAgentIds.has(agent.id))) {
        teardownPersistentRuntimeInBackground(agent.id, retainedRuntime, "Run authority ended during teardown");
      }
      if (released) notifyScheduler();
    }
  })().catch(async (error: unknown) => {
    if (!(error instanceof AgentEventPersistenceError)) throw error;
    app.log.error({ runId, agentId: agent.id, persistenceFailure: error.diagnostic },
      "Agent persistence failed; settling exact scheduler Run without another audit append");
    if (!activeRun.v3SchedulerRunId || activeRun.v3FencingToken === undefined ||
        !coordinationV3.ownsRunForCleanup(activeRun.v3SchedulerRunId, activeRun.v3FencingToken, coordinationV3WorkerId)) return;
    // Close provider-facing authority synchronously before any asynchronous
    // cleanup. Host settlement keeps the original fence; accepted inputs remain
    // uncertain, never reclassified as undelivered or automatically resubmitted.
    coordinationV3.fenceRunSideEffects(activeRun.v3SchedulerRunId, activeRun.v3FencingToken, coordinationV3WorkerId);
    activeRun.ownershipState = "interrupted";
    agentMessageCapabilities.delete(messageCapability);
    organizationEnvelopeStates.delete(agent.id);
    scheduledSessionRollovers.delete(agent.id);
    const runtime = reusableRuntime(agent.id);
    const shot = oneShotRuntime(agent.id, runId);
    const cleanupOperations = [
      ...(runtime ? [teardownPersistentRuntime(agent.id, runtime, "Agent persistence failure", project.id)] : []),
      ...(shot ? [teardownOneShotRuntime(shot, "Agent persistence failure")] : []),
    ];
    // Observe rejection immediately; the existing teardown owner retains its
    // handle, durable process identity, retry timer and admission blocker.
    const cleanup = Promise.allSettled(cleanupOperations);
    const released = releaseActiveRun(agent.id, activeRun, "failed");
    coordinationV3.failRun({
      runId: activeRun.v3SchedulerRunId, fencingToken: activeRun.v3FencingToken,
      workerId: coordinationV3WorkerId, sameRunResumable: false, retryable: false,
      internalFailureCode: "internal_runtime_error",
      error: `Agent event persistence failed (${error.diagnostic.code}, sequence ${error.diagnostic.seq}).`,
    });
    publishMessageDeliveryChanged(agent.id);
    notifyScheduler();
    for (const result of await cleanup) if (result.status === "rejected") {
      app.log.error({ agentId: agent.id, runId, category: "provider_cleanup_pending" },
        "provider teardown after Agent persistence failure remains pending");
    }
    if (released) notifyScheduler();
  });
  activeRun.completion = execution;
  // A provider root-exit fence removes scheduler ownership immediately but
  // retains this exact local Run as a completion barrier. Release it only
  // after the event loop unwinds; identity equality prevents a stale
  // generation from deleting a successor.
  void execution.finally(() => {
    if (activeRuns.get(agent.id) === activeRun && !ownsActiveRun(agent.id, activeRun)) {
      activeRuns.delete(agent.id);
      drainDeploymentIdleAuthorities();
      notifyScheduler();
    }
    if (activeRuns.get(agent.id) !== activeRun) publishTerminalLifecycle();
  }).catch(() => undefined);
  const cleanup = execution.finally(async () => {
    const oneShot = oneShotRuntime(agent.id, runId);
    try {
      if (oneShot) await teardownOneShotRuntime(oneShot, "Run completion");
    } finally {
      if (runtimeAttachmentCleanupAfterRun) {
        await cleanupRuntimeAttachments(runtimeAttachmentDirectory);
      }
    }
  });
  void cleanup.catch((error) => app.log.error({ err: error, agentId: agent.id, runId }, "provider Run cleanup remains pending"));

}
