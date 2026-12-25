import { PRIORITY } from "./coordination-v3-activation.js";
import { backfillPromptInjectionMembership } from "./prompt-injection-membership.js";
import { assertCanonicalRefreshDispatch } from "./coordination-v3-canonical-refresh.js";
import { requireBranchGuidanceSubmission } from "./branch-guidance-authority.js";
import type { RuntimeInputFile } from "@ponderosa/core";
import {payloadHash} from './coordination-v3-canonical-json.js';
import { REQUEST_SOURCE_LINEAGE_CTE, currentRequestAttachmentSql } from "./coordination-v3-request-lineage.js";
import {CoordinationV3DestinationReconciliation,groupReconciliationAuthority,type CoordinationDestinationGroupReconciliationAuthority,type CoordinationDestinationReconciliationAuthority} from './coordination-v3-destination-reconciliation.js';
import {CoordinationV3DestinationAdmissionAuthority,groupDestinationAuthority,type CoordinationDestinationGroupAuthority,type CoordinationDestinationAuthority} from './coordination-v3-destination-admission-authority.js';
import {CoordinationV3CutRestorationAuthority} from './coordination-v3-cut-restoration-authority.js';
import type {HostArtifactGrant} from './branch-host-adoption.js';
import { CoordinationV3ContextRecoveryAuthority } from "./coordination-v3-context-recovery-authority.js";
import { requireAdmittedDatabase } from "./state-admission.js";
import { MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES } from "@ponderosa/core/seed-history";
import type Database from "better-sqlite3";
import { interruptedProviderSwitchSourceIds, runOwnsAwaitedDelegation, taskOriginRunIds, wakesInterruptedProviderWork } from "./coordination-v3-task-lineage.js";
import type { RunAuthorizationV3 } from "./coordination-v3-types.js";
import {
  type MessageDeliveryReceiptDto,
  type CommunicationEvent,
  type RetryMessageDeliveryResponse,
  type DerivedAgentAvailability,
  type CoordinationReplyAuthority,
  type ProviderFailureCategory,
} from "@ponderosa/core";
import { CoordinationV3ReadModel } from "./coordination-v3-read-model.js";
import { CoordinationV3RequestReadModel } from "./coordination-v3-request-read-model.js";
import { CoordinationV3ActivationReadModel } from "./coordination-v3-activation-read-model.js";
import { CoordinationV3ActivationCommandAuthority } from "./coordination-v3-activation-command-authority.js";
import { CoordinationV3RuntimeAttachmentAuthority } from "./coordination-v3-runtime-attachment-authority.js";
import { CoordinationV3RuntimeArtifactAuthority } from "./coordination-v3-runtime-artifact-authority.js";
import { CoordinationV3RuntimeCommunicationReadModel } from "./coordination-v3-runtime-communication-read-model.js";
import { CoordinationV3RuntimeScopeAuthority } from "./coordination-v3-runtime-scope-authority.js";
import { CoordinationV3RunContextReadModel } from "./coordination-v3-run-context-read-model.js";
import { CoordinationV3SchedulerStatusReadModel } from "./coordination-v3-scheduler-status-read-model.js";
import { CoordinationV3OperationalOutboxAuthority } from "./coordination-v3-operational-outbox-authority.js";
import {
  CoordinationV3RuntimeCommunicationAuthority,
  type CreateActivationV3Input,
} from "./coordination-v3-runtime-communication-authority.js";
import { CoordinationV3ActivationFactory } from "./coordination-v3-activation-factory.js";
import { CoordinationV3ContextRolloverAuthority } from "./coordination-v3-context-rollover-authority.js";
import { CoordinationV3ActivationLifecycleAuthority } from "./coordination-v3-activation-lifecycle-authority.js";
import { CoordinationV3StoreSupport } from "./coordination-v3-store-support.js";
import { CoordinationV3DeletionAuthority } from "./coordination-v3-deletion-authority.js";
import { CoordinationV3CoordinateAuthority } from "./coordination-v3-coordinate-authority.js";
import { CoordinationV3RequestRecoveryAuthority } from "./coordination-v3-request-recovery-authority.js";
import { CoordinationV3QuestionAuthority } from "./coordination-v3-question-authority.js";
import { CoordinationV3SteeringAuthority } from "./coordination-v3-steering-authority.js";
import { ReviewedSteeringAuthority } from "./coordination-v3-reviewed-steering.js";
import { CoordinationV3SchedulerLeaseAuthority, readSchedulerDeliveryEligibility, type AssistantForegroundPreference, type AssistantForegroundCapacity } from "./coordination-v3-scheduler-lease-authority.js";
import { CoordinationV3RequestAuthority } from "./coordination-v3-request-authority.js";
import { CoordinationV3RunLifecycleAuthority } from "./coordination-v3-run-lifecycle-authority.js";
import {
  CoordinationV3RequiredReplyAuthority,
  type RequiredReplyObligation,
} from "./coordination-v3-required-reply-authority.js";
import {
  CommunicationV4NextRunDeliveryAuthority,
  type CommunicationV4NextRunDelivery,
  type NextRunDeliveryMaintenanceResult,
  type OperatorNextRunDeliveryReceipt,
  type PublishAgentNextRunDeliveryInput,
  type PublishNextRunDeliveryResult,
  type PublishOperatorNextRunDeliveryInput,
  type ReplayAgentNextRunDeliveryInput,
} from "./communication-v4-next-run-delivery-authority.js";
import type {
  CoordinateV3Input,
  CoordinateV3Result,
  UpdateRequestV3Input,
  RequestUpdateV3Result,
  CoordinationRequestV3View,
  CoordinationRequestDeliveryView,
  SchedulerLease,
  ActivationPromptClass,
  ActivationTerminalOutcome,
  RuntimeCommunicationV3Input,
  RuntimeCommunicationV3Result,
  RuntimeCommunicationV3View,
  RuntimeArtifactInputV3,
  RuntimeArtifactV3,
  PendingActivationV3View,
  TerminalActivationV3View,
  CommunicationAttentionActivationCursor,
  CommunicationAttentionActivationV3View,
  CoordinationAttentionCandidateV3View,
  SettleUnavailableActivationResult,
  CoordinationWaitCycleV3,
  SteeringLease,
  SteeringOpening,
  CancellationResult,
  SteeringRecoveryDecisionResult,
  ProviderOperation,
  OutboxItem,
  EnqueueMessageActivationInput,
  CoordinationV3StoreOptions,
  ContextRolloverV3,
} from "./coordination-v3-types.js";
export type {
  CommunicationV4NextRunDelivery,
  NextRunDeliveryMaintenanceResult,
  OperatorNextRunDeliveryReceipt,
  PublishAgentNextRunDeliveryInput,
  PublishNextRunDeliveryResult,
  PublishOperatorNextRunDeliveryInput,
  ReplayAgentNextRunDeliveryInput,
} from "./communication-v4-next-run-delivery-authority.js";
export type {
  RunAuthorizationV3,
  CoordinateV3Input,
  CoordinateV3Result,
  UpdateRequestV3Input,
  RequestUpdateV3Result,
  CoordinationRequestV3View,
  CoordinationRequestDeliveryView,
  SchedulerLease,
  ActivationDispatchPolicy,
  ActivationPromptClass,
  ActivationTerminalOutcome,
  RuntimeCommunicationV3Input,
  RuntimeCommunicationV3Result,
  RuntimeCommunicationV3View,
  RuntimeArtifactInputV3,
  RuntimeArtifactV3,
  RuntimeManagedArtifactAttachmentAuthorizationV3,
  RuntimeAttachmentAuthorityV3,
  RuntimeAttachmentAuthorityProviderV3,
  RuntimeArtifactAuthorityV3,
  PendingActivationV3View,
  TerminalActivationV3View,
  CommunicationAttentionActivationCursor,
  CommunicationAttentionActivationV3View,
  CoordinationAttentionCandidateKind,
  CoordinationAttentionCandidateV3View,
  SettleUnavailableActivationResult,
  CoordinationWaitCycleV3,
  SteeringLease,
  SteeringOpening,
  CancellationResult,
  SteeringRecoveryDecisionResult,
  ProviderOperation,
  OutboxItem,
  EnqueueMessageActivationInput,
  CoordinationV3StoreOptions,
  ContextRolloverState,
  ContextRolloverV3,
} from "./coordination-v3-types.js";

export { MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES } from "@ponderosa/core/seed-history";

/** Transactional authority for Communication V3. Runtime telemetry may mirror
 * these transitions, but scheduler decisions must read this store. */
export class CoordinationV3Store {
  assertCanonicalRefreshDispatch(input: Parameters<typeof assertCanonicalRefreshDispatch>[2]): boolean {
    return assertCanonicalRefreshDispatch(this.sqlite, this.runtimeScopeAuthority, input);
  }

  /** Host-only: immutable retained selection, never provider-supplied rows or actors. */
  reviewHostCoordinationCut(branchId:string,executionId:string,input:{checkpointId:number;expectedHash:string},grant:HostArtifactGrant):import('@ponderosa/core').BranchHostGraphReviewDto {
    return new CoordinationV3CutRestorationAuthority(this.sqlite,input=>this.createActivation(input)).review(branchId,executionId,input,grant);
  }
  restoreHostCoordinationCut(branchId:string,executionId:string,input:import('@ponderosa/core').BranchHostGraphRestoreInput,grant:HostArtifactGrant,now:string):import('@ponderosa/core').BranchHostGraphRestoreDto {
    return new CoordinationV3CutRestorationAuthority(this.sqlite,input=>this.createActivation(input)).restore(branchId,executionId,input,grant,now);
  }
  /** Host-only destination admission; every mutation requires the caller's owner transaction. */
  reserveCoordinationDestination(input:import('@ponderosa/core').CoordinationDestinationReservation,authority:CoordinationDestinationAuthority,now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).reserve(input,authority,now);
  }
  stageCoordinationDestination(id:string,input:import('@ponderosa/core').CoordinationDestinationStage,now=new Date().toISOString()):void {
    new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).stage(id,input,now);
  }
  inspectCoordinationDestinationDisclosure(id:string,requireCustodyAndOwner:CoordinationDestinationAuthority['requireCustodyAndOwner'],now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).inspectDisclosure(id,requireCustodyAndOwner,now);
  }
  reviewCoordinationDestination(id:string,authority:CoordinationDestinationAuthority,now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).review(id,authority,now);
  }
  admitCoordinationDestination(id:string,reviewHash:string,authority:CoordinationDestinationAuthority,compose:(graph:import('@ponderosa/core').BranchHostGraphRestoreDto)=>import('@ponderosa/core').CoordinationDestinationOwnerReceipt,now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).admit(id,reviewHash,authority,compose,now);
  }
  readRetainedFinalDestinationAudit(id:string,reservationHash:string,authorize:(reservation:import('@ponderosa/core').CoordinationDestinationReservation)=>string) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,()=>{throw Error('Audit read cannot deliver');}).readRetainedFinalAudit(id,reservationHash,authorize);
  }
  readCoordinationDestination(id:string,reservationHash:string,authority:CoordinationDestinationAuthority) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input)).read(id,reservationHash,authority);
  }
  /** One whole-cut group admission. Never composes independent singular admits. */
  reserveCoordinationDestinationGroup(input:import('@ponderosa/core').CoordinationDestinationGroupReservation,authority:CoordinationDestinationGroupAuthority,now=new Date().toISOString()) {
    const first=input.resources?.[0];if(!first)throw Error('Group resources required');
    const normalized={...input,custody:first.custody,destination:first.destination};
    const result=new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).reserve(normalized,groupDestinationAuthority(authority),now);
    return {...result,reservationHash:payloadHash(normalized)};
  }
  stageCoordinationDestinationGroup(id:string,input:import('@ponderosa/core').CoordinationDestinationGroupStage,now=new Date().toISOString()):void {
    const row=this.sqlite.prepare('SELECT reservation_json FROM coordination_destination_admissions WHERE id=?').get(id) as {reservation_json:string}|undefined;
    if(!row)throw Error('Group reservation missing');const reservation=JSON.parse(row.reservation_json);
    const plan=input.imports?.[reservation.custody.sourceChatId];if(!plan)throw Error('Group import plans required');
    new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).stage(id,{...input,importPlan:plan},now);
  }
  stageCoordinationDestinationGroupResource(id:string,sourceChatId:string,input:import('@ponderosa/core').CoordinationDestinationStage,now=new Date().toISOString()):void {
    new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).stageGroupResource(id,sourceChatId,input,now);
  }
  inspectCoordinationDestinationGroupDisclosure(id:string,authority:CoordinationDestinationGroupAuthority,now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).inspectDisclosure(id,groupDestinationAuthority(authority).requireCustodyAndOwner,now);
  }
  reviewCoordinationDestinationGroup(id:string,authority:CoordinationDestinationGroupAuthority,now=new Date().toISOString()) {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).review(id,groupDestinationAuthority(authority),now);
  }
  admitCoordinationDestinationGroup(id:string,reviewHash:string,authority:CoordinationDestinationGroupAuthority,compose:(graph:import('@ponderosa/core').BranchHostGraphRestoreDto)=>import('@ponderosa/core').CoordinationDestinationOwnerReceipt[],now=new Date().toISOString()):import('@ponderosa/core').CoordinationDestinationGroupReceipt {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).admit(id,reviewHash,groupDestinationAuthority(authority),compose,now) as import('@ponderosa/core').CoordinationDestinationGroupReceipt;
  }
  /** Host operator audit only: historical evidence, no disclosure/admission authority callback. */
  inspectCoordinationDestinationGroupAudit(id:string){
    return this.sqlite.transaction(()=>new CoordinationV3DestinationAdmissionAuthority(this.sqlite,()=>{throw Error('Audit read cannot deliver');},true).inspectGroupAudit(id))();
  }
  readCoordinationDestinationGroup(id:string,reservationHash:string,authority:CoordinationDestinationGroupAuthority):import('@ponderosa/core').CoordinationDestinationGroupReceipt {
    return new CoordinationV3DestinationAdmissionAuthority(this.sqlite,input=>this.createActivation(input),true).read(id,reservationHash,groupDestinationAuthority(authority)) as import('@ponderosa/core').CoordinationDestinationGroupReceipt;
  }
  reviewCoordinationDestinationReconciliation(id:string,operatorId:string,authority:CoordinationDestinationReconciliationAuthority) {
    return new CoordinationV3DestinationReconciliation(this.sqlite).review(id,operatorId,authority);
  }
  retireCoordinationDestination(input:import('@ponderosa/core').CoordinationDestinationReconciliationInput,authority:CoordinationDestinationReconciliationAuthority,now=new Date().toISOString()) {
    return new CoordinationV3DestinationReconciliation(this.sqlite).retire(input,authority,now);
  }
  reviewCoordinationDestinationGroupReconciliation(id:string,operatorId:string,authority:CoordinationDestinationGroupReconciliationAuthority):import('@ponderosa/core').CoordinationDestinationGroupReconciliationReview {
    return new CoordinationV3DestinationReconciliation(this.sqlite,true).review(id,operatorId,groupReconciliationAuthority(authority)) as import('@ponderosa/core').CoordinationDestinationGroupReconciliationReview;
  }
  retireCoordinationDestinationGroup(input:import('@ponderosa/core').CoordinationDestinationReconciliationInput,authority:CoordinationDestinationGroupReconciliationAuthority,now=new Date().toISOString()):import('@ponderosa/core').CoordinationDestinationGroupReconciliationReceipt {
    return new CoordinationV3DestinationReconciliation(this.sqlite,true).retire(input,groupReconciliationAuthority(authority),now) as import('@ponderosa/core').CoordinationDestinationGroupReconciliationReceipt;
  }
  readCoordinationDestinationGroupRetirement(id:string):import('@ponderosa/core').CoordinationDestinationGroupReconciliationReceipt|null {
    return new CoordinationV3DestinationReconciliation(this.sqlite,true).read(id) as import('@ponderosa/core').CoordinationDestinationGroupReconciliationReceipt|null;
  }
  readCoordinationDestinationRetirement(id:string) {
    return new CoordinationV3DestinationReconciliation(this.sqlite).read(id);
  }
  private readonly sqlite: Database.Database;
  private readonly activationReadModel: CoordinationV3ActivationReadModel;
  private readonly activationCommandAuthority: CoordinationV3ActivationCommandAuthority;
  private readonly readModel: CoordinationV3ReadModel;
  private readonly requestReadModel: CoordinationV3RequestReadModel;
  private readonly runtimeAttachmentAuthority: CoordinationV3RuntimeAttachmentAuthority;
  private readonly runtimeArtifactAuthority: CoordinationV3RuntimeArtifactAuthority;
  private readonly runtimeCommunicationReadModel: CoordinationV3RuntimeCommunicationReadModel;
  private readonly runtimeCommunicationAuthority: CoordinationV3RuntimeCommunicationAuthority;
  private readonly runtimeScopeAuthority: CoordinationV3RuntimeScopeAuthority;
  private readonly runContextReadModel: CoordinationV3RunContextReadModel;
  private readonly schedulerStatusReadModel: CoordinationV3SchedulerStatusReadModel;
  private readonly operationalOutboxAuthority: CoordinationV3OperationalOutboxAuthority;
  private readonly activationFactory: CoordinationV3ActivationFactory;
  private readonly activationLifecycle: CoordinationV3ActivationLifecycleAuthority;
  private readonly support: CoordinationV3StoreSupport;
  private readonly deletionAuthority: CoordinationV3DeletionAuthority;
  private readonly coordinateAuthority: CoordinationV3CoordinateAuthority;
  private readonly requestRecoveryAuthority: CoordinationV3RequestRecoveryAuthority;
  private readonly questionAuthority: CoordinationV3QuestionAuthority;
  private readonly steeringAuthority: CoordinationV3SteeringAuthority;
  private readonly schedulerLeaseAuthority: CoordinationV3SchedulerLeaseAuthority;
  private readonly requestAuthority: CoordinationV3RequestAuthority;
  private readonly runLifecycleAuthority: CoordinationV3RunLifecycleAuthority;
  private readonly requiredReplyAuthority: CoordinationV3RequiredReplyAuthority;
  readonly contextRecovery: CoordinationV3ContextRecoveryAuthority;
  private readonly contextRolloverAuthority: CoordinationV3ContextRolloverAuthority;
  private readonly communicationV4NextRunDeliveries: CommunicationV4NextRunDeliveryAuthority;

  constructor(
    sqlite: Database.Database,
    private readonly options: CoordinationV3StoreOptions = {},
  ) {
    requireAdmittedDatabase(sqlite);
    this.sqlite = sqlite;
    this.activationReadModel = new CoordinationV3ActivationReadModel(sqlite);
    this.activationFactory = new CoordinationV3ActivationFactory(sqlite, options);
    this.requiredReplyAuthority = new CoordinationV3RequiredReplyAuthority(
      sqlite,
      input => this.createActivation(input),
      (activationId, now) => this.contextRolloverAuthority.bindWaitingWake(activationId, now),
      options.canonicalTaskDecisions,
    );
    this.contextRolloverAuthority = new CoordinationV3ContextRolloverAuthority(
      sqlite,
      input => this.createActivation(input),
      () => this.contextRecovery,
      options.canonicalTaskDecisions,
    );
    this.support = new CoordinationV3StoreSupport(sqlite);
    this.requestRecoveryAuthority = new CoordinationV3RequestRecoveryAuthority(sqlite);
    this.communicationV4NextRunDeliveries = new CommunicationV4NextRunDeliveryAuthority(
      sqlite,
      (authorization, expectedScopeKey) =>
        this.support.requireAuthorizedRun(authorization, expectedScopeKey),
      (authorization, injectionId) =>
        this.steeringAuthority.requireCurrentPromptInjection(authorization, injectionId),
    );
    this.readModel = new CoordinationV3ReadModel(sqlite);
    this.requestReadModel = new CoordinationV3RequestReadModel(sqlite);
    this.runtimeAttachmentAuthority = new CoordinationV3RuntimeAttachmentAuthority(sqlite, options);
    this.runtimeArtifactAuthority = new CoordinationV3RuntimeArtifactAuthority(sqlite, options);
    this.runtimeScopeAuthority = new CoordinationV3RuntimeScopeAuthority(sqlite);
    this.contextRecovery = new CoordinationV3ContextRecoveryAuthority(sqlite,this.runtimeScopeAuthority);
    this.activationLifecycle = new CoordinationV3ActivationLifecycleAuthority(
      sqlite,
      this.runtimeScopeAuthority,
      input => this.updateRequest(input),
      (activationIds, now) =>
        this.questionAuthority.settleQuestionsForFailedActivations(activationIds, now),
      (id,error,now)=>this.runLifecycleAuthority.rejectPausedActivation(id,error,now),
    );
    this.activationCommandAuthority = new CoordinationV3ActivationCommandAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      this.runtimeArtifactAuthority,
      input => this.createActivation(input),
      (activationIds, now) =>
        this.activationLifecycle.settleRequestsForFailedActivations(
          activationIds,
          now,
        ),
    );
    this.runContextReadModel = new CoordinationV3RunContextReadModel(sqlite);
    this.schedulerStatusReadModel = new CoordinationV3SchedulerStatusReadModel(sqlite);
    this.operationalOutboxAuthority = new CoordinationV3OperationalOutboxAuthority(sqlite, options);
    this.runtimeCommunicationReadModel = new CoordinationV3RuntimeCommunicationReadModel(
      sqlite,
      this.runtimeScopeAuthority,
    );
    this.runtimeCommunicationAuthority = new CoordinationV3RuntimeCommunicationAuthority(
      sqlite,
      options,
      this.runtimeAttachmentAuthority,
      this.runtimeArtifactAuthority,
      this.runtimeScopeAuthority,
      (authorization, expectedScopeKey) =>
        this.support.requireAuthorizedRun(authorization, expectedScopeKey),
      projectId => this.support.requireProject(projectId),
      input => this.createActivation(input),
      input => { this.requiredReplyAuthority.markSatisfied(input); },
      (authorization, injectionId) =>
        this.steeringAuthority.requireCurrentPromptInjection(authorization, injectionId),
    );
    this.questionAuthority = new CoordinationV3QuestionAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      (runId, agentId) => this.requestIdsAttachedToRun(runId, agentId),
      (runId, agentId) =>
        this.outboundAwaitingQuestionRequestIdsAttachedToRun(
          runId,
          agentId,
        ),
      input => this.updateRequest(input),
      input => this.createActivation(input),
    );
    this.requestAuthority = new CoordinationV3RequestAuthority(
      sqlite,
      this.support,
      this.runtimeArtifactAuthority,
      this.runtimeScopeAuthority,
      this.questionAuthority,
      (runId, agentId) => this.requestIdsAttachedToRun(runId, agentId),
      (runId, agentId, requestId) => this.requestSteeringAdmission(runId, agentId, requestId),
      (authorization, injectionId) => this.steeringAuthority.requireCurrentPromptInjection(authorization, injectionId),
      input => this.createActivation(input),
    );
    this.runLifecycleAuthority = new CoordinationV3RunLifecycleAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      this.questionAuthority,
      this.activationLifecycle,
      input => this.updateRequest(input),
      (runId, now) => { this.requiredReplyAuthority.recoverPending(runId, now); },
      (runId, now) => { this.requiredReplyAuthority.settleRetried(runId, now); },
      (runId, now) => { this.requiredReplyAuthority.settleForRun(runId, "cancelled", now); },
      (runId, now) => { this.requiredReplyAuthority.restoreUninjectedDecisionRoots(runId, now); },
      options.canonicalTaskDecisions,
      input => this.createActivation(input),
      (id, now) => {
        let rollover=this.contextRolloverAuthority.get(id);
        if(rollover?.state==='handoff_committed')rollover=this.contextRolloverAuthority.beginRetiring(id,now);
        if(rollover?.state==='session_retiring')rollover=this.contextRolloverAuthority.prepareContinuation({id,now});
        if(rollover?.state!=='continuation_ready'||!rollover.continuationActivationId||rollover.replacementRunId)
          throw new Error('Committed handoff has no exclusively owned continuation; work remains paused');
        return rollover.continuationActivationId;
      },
    );
    this.deletionAuthority = new CoordinationV3DeletionAuthority(
      sqlite,
      this.support,
      input => this.cancelAgentRun(input),
      input => this.updateRequest(input),
    );
    this.coordinateAuthority = new CoordinationV3CoordinateAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      this.runtimeAttachmentAuthority,
      this.requestRecoveryAuthority,
      input => this.createActivation(input),
      (requestIds, ownerAgentId, dependencyKind, dependencyId, now) =>
        this.questionAuthority.insertQuestionSuspensions(
          requestIds,
          ownerAgentId,
          dependencyKind,
          dependencyId,
          now,
        ),
      input => this.updateRequest(input),
      (requestId, now) => this.requestAuthority.reevaluateRequestJoins(requestId, now),
      (dependencyKind, dependencyId) =>
        this.questionAuthority.questionDependencyContinuations(
          dependencyKind,
          dependencyId,
        ),
      (activationId, dependencyKind, dependencyId, now, resolve) =>
        this.questionAuthority.attachQuestionDependencyToActivation(
          activationId,
          dependencyKind,
          dependencyId,
          now,
          resolve,
        ),
    );
    this.steeringAuthority = new CoordinationV3SteeringAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      this.activationLifecycle,
      this.questionAuthority,
      input => this.createActivation(input),
      options.canonicalTaskDecisions,
    );
    this.schedulerLeaseAuthority = new CoordinationV3SchedulerLeaseAuthority(
      sqlite,
      this.support,
      this.runtimeScopeAuthority,
      this.activationLifecycle,
      (runId, now, reason, eligibleStates, incidentId) =>
        this.runLifecycleAuthority.markRelatedRequestsOutcomeUnknown(
          runId,
          now,
          reason,
          eligibleStates,
          eligibleStates,
          true,
          incidentId,
        ),
      input => { this.requiredReplyAuthority.registerForRun(input); },
      (runId, now) => { this.requiredReplyAuthority.recoverPending(runId, now); },
      (runId, now) => { this.requiredReplyAuthority.settleRetried(runId, now); },
      (runId, now) => { this.requiredReplyAuthority.restoreUninjectedDecisionRoots(runId, now); },
      (runId,error) => {
        const run=this.sqlite.prepare('SELECT fencing_token FROM scheduler_runs WHERE id=?').get(runId) as {fencing_token:number}|undefined;
        return Boolean(run&&this.runLifecycleAuthority.containPauseRecoveryFailure(runId,run.fencing_token,error));
      },
    );
    this.contextRolloverAuthority.reconcileRetainedContinuity(new Date().toISOString());
  }

  recordRuntimeCommunication(input: RuntimeCommunicationV3Input): RuntimeCommunicationV3Result {
    return this.runtimeCommunicationAuthority.recordRuntimeCommunication(input);
  }

  publishAgentNextRunDelivery(
    input: PublishAgentNextRunDeliveryInput,
  ): PublishNextRunDeliveryResult {
    return this.communicationV4NextRunDeliveries.publishAgent(input);
  }

  replayAgentNextRunDelivery(
    input: ReplayAgentNextRunDeliveryInput,
  ): PublishNextRunDeliveryResult | undefined {
    return this.communicationV4NextRunDeliveries.replayAgent(input);
  }

  publishOperatorNextRunDelivery(
    input: PublishOperatorNextRunDeliveryInput,
  ): PublishNextRunDeliveryResult {
    return this.communicationV4NextRunDeliveries.publishOperator(input);
  }

  operatorNextRunDeliveryReceipts(input: {
    projectId: string;
    conversationId: string;
    publisherUserId: string;
    limit?: number;
    now?: string;
  }): OperatorNextRunDeliveryReceipt[] {
    return this.communicationV4NextRunDeliveries.listOperatorReceipts(input);
  }

  communicationV4NextRunDelivery(
    deliveryId: string,
  ): CommunicationV4NextRunDelivery | undefined {
    return this.communicationV4NextRunDeliveries.get(deliveryId);
  }

  pendingCommunicationV4NextRunDeliveries(input: {
    projectId: string;
    conversationId: string;
    agentId: string;
    limit?: number;
    now?: string;
    excludePreviouslySubmittedRunIds?: readonly string[];
  }): CommunicationV4NextRunDelivery[] {
    return this.communicationV4NextRunDeliveries.pendingForNextRun(input);
  }

  interruptedProviderSwitchSourceIds(agentId:string,projectId:string,scopeKey:string):string[] {
    return interruptedProviderSwitchSourceIds(this.sqlite,agentId,projectId,scopeKey);
  }

  wakesInterruptedProviderWork(activationId:string,sourceRunIds:ReadonlySet<string>):boolean {
    return wakesInterruptedProviderWork(this.sqlite,activationId,sourceRunIds);
  }

  markCommunicationV4NextRunDeliveriesDelivered(input: {
    projectId: string;
    conversationId: string;
    agentId: string;
    runId: string;
    deliveryIds: string[];
    now?: string;
  }): number {
    return this.communicationV4NextRunDeliveries.markDelivered(input);
  }

  maintainCommunicationV4NextRunDeliveries(
    now?: string,
  ): NextRunDeliveryMaintenanceResult {
    return this.communicationV4NextRunDeliveries.maintain(now);
  }

  runtimeCommunications(projectId?: string): RuntimeCommunicationV3View[] {
    return this.runtimeCommunicationReadModel.runtimeCommunications(projectId);
  }

  requestCommunicationsNeedingProjection(projectId?: string, communicationEventId?: string): RuntimeCommunicationV3View[] {
    return this.runtimeCommunicationReadModel.requestCommunicationsNeedingProjection(projectId, communicationEventId);
  }

  runtimeCommunication(id: string): RuntimeCommunicationV3View | undefined {
    return this.runtimeCommunicationReadModel.runtimeCommunication(id);
  }

  /** Message event IDs are distinct from the exact Agent-specific dispatch
   * identity used by direct Agent requests. Resolve only its owned activation. */
  runtimeCommunicationForEvent(eventId: string, agentId: string): RuntimeCommunicationV3View | undefined {
    const canonical = this.runtimeCommunication(eventId);
    if (canonical) return canonical;
    const dispatched = this.runtimeCommunication('dispatch:' + eventId + ':' + agentId);
    const payload = dispatched?.payload as {communication?:{eventId?:unknown}} | undefined;
    if (payload?.communication?.eventId !== eventId ||
        !dispatched?.activations?.some(activation => activation.agentId === agentId)) return undefined;
    return dispatched;
  }

  runtimeArtifacts(ownerKind?: RuntimeArtifactV3["ownerKind"], ownerId?: string): RuntimeArtifactV3[] {
    return this.runtimeCommunicationReadModel.runtimeArtifacts(ownerKind, ownerId);
  }

  runtimeArtifact(id: string): RuntimeArtifactV3 | undefined {
    return this.runtimeCommunicationReadModel.runtimeArtifact(id);
  }

  requestForUpdate(updateId: string): CoordinationRequestV3View | undefined {
    return this.requestReadModel.requestForUpdate(updateId);
  }

  /** Project immutable authored messages onto mutable, per-recipient delivery
   * evidence without rewriting the Communication or its chat projection. */
  deliveryReceiptsForCommunication(projectId: string, communicationEventId: string): MessageDeliveryReceiptDto[] {
    return this.runtimeCommunicationReadModel.deliveryReceiptsForCommunication(
      projectId, communicationEventId,
    );
  }

  deliveryReceiptsForCommunications(
    projectId: string,
    communicationEventIds: readonly string[],
  ): Map<string, MessageDeliveryReceiptDto[]> {
    return this.runtimeCommunicationReadModel.deliveryReceiptsForCommunications(
      projectId, communicationEventIds,
    );
  }

  /** Create a new delivery attempt without duplicating the canonical user message. */
  settingsTransitionRequestHold(input: Parameters<CoordinationV3ActivationCommandAuthority["settingsTransitionRequestHold"]>[0]) {
    return this.activationCommandAuthority.settingsTransitionRequestHold(input);
  }

  retryHeldSettingsTransitionRequest(input: Parameters<CoordinationV3ActivationCommandAuthority["retryHeldSettingsTransitionRequest"]>[0]) {
    return this.activationCommandAuthority.retryHeldSettingsTransitionRequest(input);
  }

  retryMessageDelivery(input: Parameters<CoordinationV3ActivationCommandAuthority["retryMessageDelivery"]>[0]): RetryMessageDeliveryResponse {
    return this.activationCommandAuthority.retryMessageDelivery(input);
  }

  replayRetryMessageDelivery(
    input: Parameters<CoordinationV3ActivationCommandAuthority["replayRetryMessageDelivery"]>[0],
  ): ReturnType<CoordinationV3ActivationCommandAuthority["replayRetryMessageDelivery"]> {
    return this.activationCommandAuthority.replayRetryMessageDelivery(input);
  }

  cancelTerminalMessageDelivery(input: {
    projectId: string;
    activationId: string;
    idempotencyKey: string;
    now?: string;
  }): { cancelled: boolean; replayed: boolean; state: "cancelled" | "not_cancellable"; targetAgentId?: string } {
    return this.activationCommandAuthority.cancelTerminalMessageDelivery(input);
  }

  pendingActivations(projectId?: string): PendingActivationV3View[] {
    return this.activationReadModel.pendingActivations(projectId);
  }

  activation(
    activationId: string,
    projectId: string,
  ): ReturnType<CoordinationV3ActivationReadModel["activation"]> {
    return this.activationReadModel.activation(activationId, projectId);
  }

  activationProjectId(activationId: string): string | undefined {
    return this.activationReadModel.activationProjectId(activationId);
  }

  terminalActivationDisposition(activationId: string): {
    id: string;
    state: TerminalActivationV3View["state"];
    supersededByRetry: boolean;
  } | undefined {
    return this.activationReadModel.terminalActivationDisposition(activationId);
  }

  terminalActivations(projectId?: string, limit = 100): TerminalActivationV3View[] {
    return this.activationReadModel.terminalActivations(projectId, limit);
  }

  communicationAttentionActivations(
    projectId?: string,
    limit = 100,
    cursor?: CommunicationAttentionActivationCursor,
  ): CommunicationAttentionActivationV3View[] {
    return this.activationReadModel.communicationAttentionActivations(projectId, limit, cursor);
  }

  settleUnavailableActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    reason?: string;
    now?: string;
  }): SettleUnavailableActivationResult {
    return this.activationCommandAuthority.settleUnavailableActivation(input);
  }

  reconcileUnavailableActivationRecipients(now = new Date().toISOString()): { settled: number } {
    return this.activationCommandAuthority.reconcileUnavailableActivationRecipients(now);
  }

  communicationRecipientAgentIds(projectId: string, communicationId: string): string[] {
    return this.runtimeCommunicationReadModel.communicationRecipientAgentIds(
      projectId, communicationId,
    );
  }

  cancelPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    now?: string;
  }): { cancelled: boolean; replayed: boolean; status: "cancelled" | "delivery_started" } {
    return this.activationCommandAuthority.cancelPendingActivation(input);
  }

  replayCancelPendingActivation(
    input: Parameters<CoordinationV3ActivationCommandAuthority["replayCancelPendingActivation"]>[0],
  ): ReturnType<CoordinationV3ActivationCommandAuthority["replayCancelPendingActivation"]> {
    return this.activationCommandAuthority.replayCancelPendingActivation(input);
  }

  queuedOperatorMessage(activationId: string, projectId: string) {
    return this.activationCommandAuthority.queuedOperatorMessage(activationId, projectId);
  }

  queuedMessageCancellationChange(
    activationId: string,
  ): ReturnType<CoordinationV3ActivationCommandAuthority["queuedMessageCancellationChange"]> {
    return this.activationCommandAuthority.queuedMessageCancellationChange(activationId);
  }

  editPendingActivationText(input: {
    activationId: string;
    projectId: string;
    requestText: string;
    text: string;
    document?: Record<string, unknown>;
    artifactId?: string;
    resultRef?: string;
    revisionOwnerId: string;
    artifact?: RuntimeArtifactInputV3;
    revisionOutboxPayload: unknown;
    idempotencyKey: string;
    now?: string;
  }): { edited: boolean; replayed: boolean; status: "edited" | "delivery_started" } {
    return this.activationCommandAuthority.editPendingActivationText(input);
  }

  replayEditPendingActivationText(
    input: Parameters<CoordinationV3ActivationCommandAuthority["replayEditPendingActivationText"]>[0],
  ): ReturnType<CoordinationV3ActivationCommandAuthority["replayEditPendingActivationText"]> {
    return this.activationCommandAuthority.replayEditPendingActivationText(input);
  }

  steerPendingActivation(input: {
    activationId: string;
    projectId: string;
    idempotencyKey: string;
    now?: string;
  }): { steered: boolean; replayed: boolean; status: "steered" | "delivery_started" } {
    return this.activationCommandAuthority.steerPendingActivation(input);
  }

  replaySteerPendingActivation(
    input: Parameters<CoordinationV3ActivationCommandAuthority["replaySteerPendingActivation"]>[0],
  ): ReturnType<CoordinationV3ActivationCommandAuthority["replaySteerPendingActivation"]> {
    return this.activationCommandAuthority.replaySteerPendingActivation(input);
  }

  activationPayloads(agentId: string, activationIds: string[], runId?: string): Array<{
    id: string; kind: string; promptClass: ActivationPromptClass; payload: unknown;
  }> {
    return this.activationReadModel.activationPayloads(agentId, activationIds, runId);
  }

  activationIdsAttachedToRun(runId: string, agentId: string): string[] {
    return this.activationReadModel.activationIdsAttachedToRun(runId, agentId);
  }

  decisionResponseAttachedToRun(decisionId: string, runId: string, agentId: string): boolean {
    return this.activationReadModel.decisionResponseAttachedToRun(decisionId, runId, agentId);
  }

  runScopeKey(runId: string, agentId: string): string {
    return this.runContextReadModel.scopeKey(runId, agentId);
  }

  requestIdsAttachedToRun(runId: string, agentId: string): string[] {
    return this.runContextReadModel.requestIdsAttachedToRun(runId, agentId);
  }

  requestSteeringAdmission(runId: string, agentId: string, requestId: string) {
    return this.runContextReadModel.requestSteeringAdmission(runId, agentId, requestId);
  }

  runHasSteeredPeerWork(runId: string): boolean {
    return this.runContextReadModel.runHasSteeredPeerWork(runId);
  }

  outboundAwaitingQuestionRequestIdsAttachedToRun(runId: string, agentId: string): string[] {
    return this.runContextReadModel.outboundAwaitingQuestionRequestIdsAttachedToRun(
      runId, agentId,
    );
  }

  suspendQuestionsForDecision(input: {
    runId: string;
    agentId: string;
    decisionId: string;
    requestIds?: string[];
    strict?: boolean;
    now?: string;
  }): string[] {
    return this.questionAuthority.suspendQuestionsForDecision(input);
  }

  releaseDecisionQuestionSuspensions(decisionId: string, now = new Date().toISOString()): void {
    this.questionAuthority.releaseDecisionQuestionSuspensions(decisionId, now);
  }

  /** Ordinary recipient-to-requester messages during correlated work are
   * audit copies regardless of provider tool order. */
  requesterIdsForRun(runId: string, agentId: string): string[] {
    return this.runContextReadModel.requesterIdsForRun(runId, agentId);
  }

  runStartsNewRecipientRequest(runId: string, agentId: string): boolean {
    return this.runContextReadModel.runStartsNewRecipientRequest(runId, agentId);
  }

  runChangesScope(runId: string, agentId: string): boolean {
    return this.runContextReadModel.runChangesScope(runId, agentId);
  }

  coordinate(input: CoordinateV3Input, now = new Date().toISOString()): CoordinateV3Result {
    return this.sqlite.transaction(() => {
      const result = this.coordinateAuthority.coordinate(input, now);
      if (!result.replayed && input.runAuthorization && runOwnsAwaitedDelegation(this.sqlite, input.runAuthorization.runId)) {
        this.requiredReplyAuthority.retainForDelegation(input.runAuthorization.runId, now);
      }
      return result;
    })();
  }

  replayCoordinate(input: CoordinateV3Input): CoordinateV3Result | undefined {
    return this.coordinateAuthority.replayCoordinate(input);
  }

  enqueueMessageActivation(input: EnqueueMessageActivationInput): string {
    return this.coordinateAuthority.enqueueMessageActivation(input);
  }

  protectMessageAttachments(input: Pick<EnqueueMessageActivationInput, "projectId" | "agentId" | "messageId" | "payload">): unknown {
    return this.coordinateAuthority.protectMessageAttachments(input);
  }

  settleVerifiedAssistantReply(input: {
    runAuthorization: RunAuthorizationV3; steeringInjectionId: string | null;
    projectId: string; conversationId: string; sourceEventId: string; communicationId: string; currentRunOnly?: boolean;
  }, now = new Date().toISOString()): boolean {
    if (!this.sqlite.inTransaction) throw Error("Verified reply settlement requires the publication transaction");
    const scopeKey = `conversation:${input.conversationId}`;
    this.support.requireAuthorizedRun(input.runAuthorization, scopeKey);
    this.requireCurrentPromptInjection(input.runAuthorization, input.steeringInjectionId);
    const saved = this.runtimeCommunication(input.communicationId);
    const communication = (saved?.payload as {communication?: CommunicationEvent} | undefined)?.communication;
    const {agentId,runId} = input.runAuthorization;
    if (saved?.projectId !== input.projectId || communication?.conversationId !== input.conversationId ||
        communication.eventId !== input.communicationId || communication.projectId !== input.projectId ||
        communication.sender.kind !== 'agent' || communication.sender.agentId !== agentId ||
        communication.intent !== 'user_dm' || communication.audience.kind !== 'user_agent' ||
        communication.audience.userId !== 'local-operator' || communication.audience.agentId !== agentId) {
      throw Error("Verified reply publication has different communication authority");
    }
    return this.requiredReplyAuthority.settleVerifiedAssistantReply({
      runId,agentId,scopeKey,projectId:input.projectId,sourceEventId:input.sourceEventId,
      communicationId:input.communicationId,now,currentRunOnly:input.currentRunOnly,
    });
  }

  waitForTaskDecision(input: { runAuthorization: RunAuthorizationV3; decisionId: string; scopeKey: string }, now = new Date().toISOString()): void {
    this.sqlite.transaction(() => {
      this.support.requireAuthorizedRun(input.runAuthorization, input.scopeKey);
      this.requiredReplyAuthority.waitForDecision(input.runAuthorization.runId, input.decisionId, now);
    })();
  }

  attachTaskDecisionWake(decisionId: string, activationId: string, now = new Date().toISOString(), canonicalRunId?: string): void {
    this.sqlite.transaction(() => {
      if (canonicalRunId && !this.requiredReplyAuthority.repairCanonicalDecisionWait(canonicalRunId, now) &&
          this.requiredReplyAuthority.holdDecisionWakeForRepair(canonicalRunId, decisionId, activationId)) return;
      this.requiredReplyAuthority.attachDecisionWake(decisionId, activationId);
      this.contextRolloverAuthority.bindWaitingWake(activationId, now);
    })();
  }

  /** Startup reconciliation from canonical Workspace Decisions only. Never
   * called with model text or operator-supplied routing/ownership metadata. */
  reconcileTaskDecision(input: Parameters<CoordinationV3RequiredReplyAuthority['reconcileDecision']>[0], now = new Date().toISOString()): void {
    this.sqlite.transaction(() => this.requiredReplyAuthority.reconcileDecision(input, now))();
  }

  repairCanonicalTaskDecisionWait(runId: string, now = new Date().toISOString()): boolean {
    return this.sqlite.transaction(() => this.requiredReplyAuthority.repairCanonicalDecisionWait(runId, now))();
  }

  taskDecisionOwnsDelivery(decisionId: string): boolean {
    return this.requiredReplyAuthority.ownsDecision(decisionId);
  }

  taskOriginRunIds(runId: string): string[] {
    return taskOriginRunIds(this.sqlite, runId);
  }

  isSchedulerRunCancelled(runId: string): boolean {
    return this.schedulerStatusReadModel.isSchedulerRunCancelled(runId);
  }

  getAgentAvailability(agentId: string, hasReadyActivation?: boolean): DerivedAgentAvailability {
    return this.schedulerStatusReadModel.getAgentAvailability(agentId, hasReadyActivation);
  }

  activationDeliveryEligibility(input: Parameters<typeof readSchedulerDeliveryEligibility>[1]) {
    return readSchedulerDeliveryEligibility(this.sqlite, input);
  }

  /** Exact paired server clocks for voice latency; this read grants no authority. */
  voiceReplyRunTiming(communicationId: string, agentId: string, presentation: "voice" | "text" = "voice"): {
    runId: string; leasedAt: string; runStartedAt?: string; runStatus: string; sourceActivationId?: string;
    steeringSubmittedAt?: string; steeringAcknowledgedAt?: string;
  } | undefined {
    const communication = this.runtimeCommunicationForEvent(communicationId, agentId);
    const activation = communication?.activations?.find(a => a.agentId === agentId);
    if (!communication || !activation) return undefined;
    if (presentation === "text") {
      const receipt = this.deliveryReceiptsForCommunication(communication.projectId, communicationId)
        .find(item => item.targetAgentId === agentId);
      const recovering = receipt?.state === "recovering" || receipt?.state === "recovered";
      const executionId = recovering ? receipt.recoveryExecutionId : receipt?.executionId;
      const sourceActivationId = recovering ? receipt.recoveryActivationId : receipt?.activationId;
      if (!executionId || !sourceActivationId) return undefined;
      // ponytail: reply capabilities use Run IDs; execution aliases need an explicit DTO mapping before previewing.
      const current = this.sqlite.prepare(`SELECT r.id, r.created_at, r.started_at, r.status
        FROM provider_inputs p JOIN scheduler_runs r ON r.id=p.scheduler_run_id
        JOIN scheduler_run_activations attached ON attached.run_id=r.id
        JOIN agent_activations a ON a.id=attached.activation_id
        WHERE p.execution_id=? AND p.execution_id=r.id AND p.agent_id=? AND p.project_id=?
          AND r.agent_id=? AND r.project_id=? AND a.id=? AND a.agent_id=r.agent_id AND a.project_id=r.project_id
          AND r.scope_key=a.scope_key AND a.scope_key=(SELECT scope_key FROM agent_activations WHERE id=?)
        LIMIT 1`).get(executionId, agentId, communication.projectId,
          agentId, communication.projectId, sourceActivationId, activation.id) as
        {id:string;created_at:string;started_at:string|null;status:string}|undefined;
      return current ? {runId:current.id,leasedAt:current.created_at,sourceActivationId,
        ...(current.started_at?{runStartedAt:current.started_at}:{}),runStatus:current.status} : undefined;
    }
    const row = this.sqlite.prepare(`SELECT r.id, r.created_at, r.started_at, r.status
      FROM scheduler_runs r JOIN scheduler_run_activations a ON a.run_id=r.id
      WHERE a.activation_id=? AND r.agent_id=? ORDER BY r.created_at DESC LIMIT 1`)
      .get(activation.id, agentId) as { id: string; created_at: string; started_at: string | null; status: string } | undefined;
    if (!row) return undefined;
    const steering = this.sqlite.prepare(`SELECT submitted_at, acknowledged_at
      FROM scheduler_prompt_injections AS injection
      WHERE run_id=? AND kind='steer'
        AND EXISTS (SELECT 1 FROM json_each(injection.activation_ids_json) WHERE value=?)
      ORDER BY sequence DESC LIMIT 1`).get(row.id, activation.id) as
      { submitted_at: string | null; acknowledged_at: string | null } | undefined;
    return { runId: row.id, leasedAt: row.created_at,
      ...(row.started_at ? { runStartedAt: row.started_at } : {}), runStatus: row.status,
      ...(steering?.submitted_at ? { steeringSubmittedAt: steering.submitted_at } : {}),
      ...(steering?.acknowledged_at ? { steeringAcknowledgedAt: steering.acknowledged_at } : {}) };
  }

  /** Follow only recovery obligations descended from this exact authored turn. */
  voiceRequiredReplyRecovery(runId: string, activationId: string): {
    state: "recovering" | "recovered"; canonicalReplyEventId?: string;
  } | undefined {
    const row = this.sqlite.prepare(`
      WITH RECURSIVE lineage AS (
        SELECT source_activation_id, recovery_activation_id, run_id, project_id, agent_id,
          scope_key, reply_authority_json, attempt_count, state, satisfied_communication_id
        FROM required_reply_obligations WHERE run_id=? AND source_activation_id=?
        UNION ALL
        SELECT child.source_activation_id, child.recovery_activation_id, child.run_id, child.project_id,
          child.agent_id, child.scope_key, child.reply_authority_json, child.attempt_count,
          child.state, child.satisfied_communication_id
        FROM lineage parent JOIN required_reply_obligations child
          ON child.source_activation_id=parent.recovery_activation_id AND child.project_id=parent.project_id
          AND child.agent_id=parent.agent_id AND child.scope_key=parent.scope_key
          AND child.reply_authority_json=parent.reply_authority_json AND child.attempt_count=parent.attempt_count+1
      )
      SELECT state, satisfied_communication_id, run_id FROM lineage
      ORDER BY attempt_count DESC, run_id DESC LIMIT 1
    `).get(runId, activationId) as { state: string; satisfied_communication_id: string | null; run_id: string } | undefined;
    if (!row) return undefined;
    if (row.run_id !== runId && row.state === "satisfied" && row.satisfied_communication_id) {
      return { state: "recovered", canonicalReplyEventId: row.satisfied_communication_id };
    }
    if (row.state === "recovery_pending" || row.run_id !== runId && row.state === "pending") {
      return { state: "recovering" };
    }
    return undefined;
  }

  /** Same canonical activation lineage as Request update authorization. */
  requestReplyRunTiming(requestId: string, agentId: string): {
    runId: string; leasedAt: string; runStartedAt?: string; runStatus: string;
  } | undefined {
    const request=this.getRequest(requestId);
    if(!request || request.recipientAgentId!==agentId)return undefined;
    const row=this.sqlite.prepare(`${REQUEST_SOURCE_LINEAGE_CTE}
      SELECT r.id,r.created_at,r.started_at,r.status FROM scheduler_runs r
      JOIN scheduler_run_activations a ON a.run_id=r.id
      JOIN request_source_lineage lineage ON lineage.activation_id=a.activation_id
      WHERE lineage.request_id=? AND r.agent_id=? AND r.project_id=?
        AND ${currentRequestAttachmentSql("a")}
      ORDER BY r.created_at DESC,r.id DESC LIMIT 1`).get(requestId,agentId,request.projectId) as
      {id:string;created_at:string;started_at:string|null;status:string}|undefined;
    return row?{runId:row.id,leasedAt:row.created_at,...(row.started_at?{runStartedAt:row.started_at}:{}),runStatus:row.status}:undefined;
  }

  activeAgentRun(agentId: string): import("@ponderosa/core").AgentCoordinationV3Dto["activeRun"] {
    return this.schedulerStatusReadModel.activeAgentRun(agentId);
  }

  activeWaitDependency(
    agentId: string,
    scope: import("@ponderosa/core").AgentHealthProjectionDto["scope"],
  ): Extract<
    import("@ponderosa/core").AgentPhaseDto,
    { kind: "waiting_on_request" | "waiting_on_join" }
  > | undefined {
    return this.schedulerStatusReadModel.activeWaitDependency(agentId, scope);
  }

  providerBlockedState(agentId: string): import("@ponderosa/core").ProviderBlockedWorkDto | undefined {
    return this.schedulerStatusReadModel.providerBlockedState(agentId);
  }

  activeRunCount(): number {
    return this.schedulerStatusReadModel.activeRunCount();
  }

  ownsRun(runId: string, fencingToken: number, workerId?: string): boolean {
    return this.schedulerStatusReadModel.ownsRun(runId, fencingToken, workerId);
  }

  ownsRunForCleanup(runId: string, fencingToken: number, workerId?: string): boolean {
    return this.schedulerStatusReadModel.ownsRunForCleanup(runId, fencingToken, workerId);
  }

  ownsOutcomeUnknownRun(runId: string, fencingToken: number, workerId?: string): boolean {
    return this.schedulerStatusReadModel.ownsOutcomeUnknownRun(runId, fencingToken, workerId);
  }

  schedulerMetrics(): {
    pendingActivations: number;
    activeRuns: number;
    completedRuns: number;
    failedRuns: number;
    outcomeUnknownRuns: number;
    pendingActivationOutbox: number;
    deadLetteredActivationOutbox: number;
    pendingProviderOperations: number;
    deadLetteredProviderOperations: number;
    recipientUnavailableActivations: number;
    permanentFailureActivations: number;
    retryExhaustedActivations: number;
  } {
    return this.readModel.schedulerMetrics();
  }

  /** Diagnose long-lived indefinite wait cycles without rejecting flexible
   * organization shapes. Consumers may surface these as operational warnings. */
  waitGraphCycles(
    now = new Date().toISOString(),
    minimumAgeMs = 5 * 60_000,
  ): CoordinationWaitCycleV3[] {
    return this.readModel.waitGraphCycles(now, minimumAgeMs);
  }

  /** Read-only projection of the authoritative coordination graph. Relationships
   * come from foreign-key/link tables, never from prompt or chat text. */
  requestSummariesForCommunications(
    projectId: string,
    communicationEventIds: string[],
  ): Map<string, import("@ponderosa/core").CoordinationRequestSummaryDto[]> {
    return this.readModel.requestSummariesForCommunications(projectId, communicationEventIds);
  }

  /** Read-only projection of the authoritative coordination graph. Relationships
   * come from foreign-key/link tables, never from prompt or chat text. */
  teamOperationalRecords(input: {
    projectId: string;
    conversationId: string;
    limit: number;
    before?: { createdAt: string; id: string };
  }): Array<{
    id: string;
    kind: "run" | "activation" | "request" | "join";
    operationGroupId: string;
    state: string;
    primaryAgentId: string;
    secondaryAgentId?: string;
    subtype?: string;
    completed?: number;
    total?: number;
    requesterAgentId?: string;
    recipientAgentId?: string;
    communicationEventId?: string;
    requestPreview?: string;
    hasUpdates?: boolean;
    latestUpdateKind?: import("@ponderosa/core").CoordinationStoredRequestUpdateKind;
    latestUpdateAt?: string;
    hasResult?: boolean;
    createdAt: string;
    updatedAt: string;
  }> {
    return this.readModel.teamOperationalRecords(input);
  }

  /** Read-only projection of the authoritative coordination graph. Relationships
   * come from foreign-key/link tables, never from prompt or chat text. */
  agentWorkItems(input: {
    projectId: string;
    conversationId?: string;
    agentId?: string;
    focusId?: string;
    limit?: number;
  }): { items: import("@ponderosa/core").AgentWorkItemDto[]; truncated: boolean } {
    return this.readModel.agentWorkItems(input);
  }

  directoryWork(input: Parameters<CoordinationV3RequestReadModel["directoryWork"]>[0]) {
    return this.requestReadModel.directoryWork(input);
  }

  coordinationAttentionCandidatePages(projectId: string, limit: number, conversationId?: string): Generator<CoordinationAttentionCandidateV3View[]> {
    return this.readModel.coordinationAttentionCandidatePages(projectId, limit, conversationId);
  }

  coordinationAttentionCandidate(...args: Parameters<CoordinationV3ReadModel["coordinationAttentionCandidate"]>) {
    return this.readModel.coordinationAttentionCandidate(...args);
  }

  coordinationAttentionOwnerPages(...args: Parameters<CoordinationV3ReadModel["coordinationAttentionOwnerPages"]>) {
    return this.readModel.coordinationAttentionOwnerPages(...args);
  }

  enqueueCoordinationAttentionChat(projectId: string, chatId: string): void {
    this.sqlite.prepare(`INSERT OR REPLACE INTO coordination_attention_changes(project_id,kind,target_id)
      VALUES (?,'chat',?)`).run(projectId, chatId);
  }

  coordinationAttentionPendingProjects(): string[] {
    const rows = this.sqlite.prepare("SELECT project_id AS projectId FROM coordination_attention_changes ORDER BY sequence LIMIT 200")
      .all() as Array<{ projectId: string }>;
    return [...new Set(rows.map(row => row.projectId))];
  }

  coordinationAttentionChanges(projectId: string, after: number, limit: number) {
    return this.sqlite.prepare(`SELECT sequence, kind, target_id AS targetId
      FROM coordination_attention_changes WHERE project_id=? AND sequence>? ORDER BY sequence LIMIT ?`)
      .all(projectId, after, limit) as Array<{ sequence: number; kind: "request" | "join" | "owner" | "chat"; targetId: string }>;
  }

  acknowledgeCoordinationAttentionChange(projectId: string, sequence: number): void {
    this.sqlite.prepare("DELETE FROM coordination_attention_changes WHERE project_id=? AND sequence=?")
      .run(projectId, sequence);
  }

  coordinationAttentionSourceStatus(...input: Parameters<CoordinationV3ReadModel["coordinationAttentionSourceStatus"]>) {
    return this.readModel.coordinationAttentionSourceStatus(...input);
  }

  /** Loads one scoped Request and its canonical update history on demand. */
  requestLifecycleDetails(input: {
    projectId: string;
    conversationId?: string;
    recordId: string;
  }): import("@ponderosa/core").CoordinationRequestLifecycleDto | undefined {
    return this.readModel.requestLifecycleDetails(input);
  }

  /** Loads the technical fields for one canonical inspector record without
   * materializing payloads for the rest of the graph. */
  agentWorkItemDetails(input: {
    projectId: string;
    conversationId?: string;
    kind: "request" | "join" | "activation" | "run";
    recordId: string;
  }): Array<{ label: string; value: string }> | undefined {
    return this.readModel.agentWorkItemDetails(input);
  }

  agentSnapshot(agentId: string): import("@ponderosa/core").AgentCoordinationV3Dto {
    return this.schedulerStatusReadModel.agentSnapshot(agentId);
  }

  recordReviewedBranchResult(input: Parameters<CoordinationV3RequestAuthority["recordReviewedBranchResult"]>[0]): RequestUpdateV3Result {
    return this.requestAuthority.recordReviewedBranchResult(input);
  }

  recordExactBranchResult(input: Parameters<CoordinationV3RequestAuthority["recordExactBranchResult"]>[0]): RequestUpdateV3Result {
    return this.requestAuthority.recordExactBranchResult(input);
  }

  updateRequest(input: UpdateRequestV3Input): RequestUpdateV3Result {
    return this.requestAuthority.updateRequest(input);
  }

  replayRequestUpdate(input: UpdateRequestV3Input): RequestUpdateV3Result | undefined {
    return this.requestAuthority.replayRequestUpdate(input);
  }

  getRequest(requestId: string): CoordinationRequestV3View | undefined {
    return this.requestReadModel.getRequest(requestId);
  }

  requestDelivery(requestId: string): CoordinationRequestDeliveryView | undefined {
    return this.requestReadModel.requestDelivery(requestId);
  }

  requestIsOperatorRecovery(id: string) { return this.requestReadModel.requestIsOperatorRecovery(id); }

  getJoin(id: string) { return this.requestReadModel.getJoin(id); }

  requestRetryStatus(requestId: string): {
    successorRequestId?: string;
    successorState?: import("@ponderosa/core").CoordinationRequestState;
    recoveryState?: import("@ponderosa/core").CoordinationRequestState;
  } {
    return this.requestReadModel.requestRetryStatus(requestId);
  }

  attachRequestCommunication(requestId: string, communicationEventId: string, projectId: string): void {
    this.requestAuthority.attachRequestCommunication(requestId, communicationEventId, projectId);
  }

  expireDue(now = new Date().toISOString()): { requests: number; joins: number } {
    return this.requestAuthority.expireDue(now);
  }

  /** Existing no-submission proof also closes historical cancellation claims
   * that were deferred or recovered before provider work could begin. */
  canRetryUninjectedRun(runId: string): boolean {
    return this.schedulerLeaseAuthority.canRetryUninjectedRun(runId);
  }

  /** On single-host startup every active lease owned by another server process
   * is orphaned. Pre-submission work is retryable; submitted or acknowledged
   * injections fail closed until an adapter can prove provider reconciliation. */
  recoverOrphanedRuns(workerId: string, now = new Date().toISOString()): { retried: number; outcomeUnknown: number } {
    return this.schedulerLeaseAuthority.recoverOrphanedRuns(workerId, now);
  }

  /** Fence expired live leases before the daemon applies its concurrency
   * budget. This is transactional and does not lease replacement work. */
  recoverExpiredRuns(now = new Date().toISOString()): { retried: number; outcomeUnknown: number } {
    const result = this.schedulerLeaseAuthority.recoverExpiredRuns(now);
    if (result.retried || result.outcomeUnknown) this.notifyRunSettlement();
    return result;
  }

  cancelJoin(joinId: string, ownerAgentId: string, now = new Date().toISOString()): boolean {
    return this.requestAuthority.cancelJoin(joinId, ownerAgentId, now);
  }

  handleAgentDeletion(agentId: string, now = new Date().toISOString()): void {
    this.deletionAuthority.handleAgentDeletion(agentId, now);
  }

  /** Fence and settle a whole project before any provider process is stopped.
   * The canonical project still exists during this phase, so a crash leaves a
   * retryable deletion with no live scheduler ownership. */
  purgeAgentExecutionHistory(agentId: string): void {
    this.deletionAuthority.purgeAgentExecutionHistory(agentId);
  }

  prepareProjectDeletion(projectId: string, now = new Date().toISOString()): void {
    this.deletionAuthority.prepareProjectDeletion(projectId, now);
  }

  /** Remove every authoritative V3 row for a project. Call from the same
   * SQLite transaction that deletes the canonical project projections. */
  purgeProject(projectId: string): void {
    this.deletionAuthority.purgeProject(projectId);
  }

  purgeCommunicationV4Conversation(conversationId: string): void {
    this.deletionAuthority.purgeCommunicationV4Conversation(conversationId);
  }

  setAssistantForegroundPreference(preference: AssistantForegroundPreference): void {
    this.schedulerLeaseAuthority.preferAssistantQuestion = preference;
  }

  setAssistantForegroundCapacity(capacity: AssistantForegroundCapacity): void {
    this.schedulerLeaseAuthority.assistantForegroundCapacity = capacity;
  }

  assistantForegroundReservationOwner(): string | undefined {
    return this.schedulerLeaseAuthority.foregroundCapacity().reservedFor?.agentId;
  }

  peekNextRunnable(input: Parameters<CoordinationV3SchedulerLeaseAuthority["peekNextRunnable"]>[0] = {}) {
    return this.schedulerLeaseAuthority.peekNextRunnable(input);
  }

  private repairRunAdmissionDecisions(now: string): void {
    this.sqlite.transaction(() => {
      this.requiredReplyAuthority.recoverInterruptedDecisionAnswers(now);
      for (const runId of this.requiredReplyAuthority.retryDecisionWaitRepairs(now)) {
        const rollovers = this.sqlite.prepare("SELECT id FROM context_rollovers WHERE source_run_id=? AND state='session_retiring'")
          .all(runId) as Array<{ id: string }>;
        for (const rollover of rollovers) this.prepareContextRolloverContinuation({ id: rollover.id, now });
      }
    })();
  }

  /** Settle queued ownership and Decision repair before testing for a candidate. */
  maintainRunAdmission(now = new Date().toISOString()): void {
    backfillPromptInjectionMembership(this.sqlite);
    this.repairRunAdmissionDecisions(now);
    this.sqlite.transaction(() => this.activationLifecycle.settleUnauthorizedPendingActivations(now))();
    // Pending task wakes cannot lease during retirement, so use the admission
    // maintenance pass even when no activation for this owner is runnable.
    const retiring = this.sqlite.prepare(`SELECT rollover.id FROM agents owner
      CROSS JOIN context_rollovers rollover ON rollover.agent_id = owner.id
      WHERE owner.deleted_at IS NULL AND rollover.state = 'session_retiring' AND EXISTS (
        SELECT 1 FROM activation_sources source JOIN agent_activations handoff ON handoff.id = source.activation_id
        WHERE source.source_kind = 'context_rollover' AND source.source_id = rollover.id
          AND handoff.kind = 'context_rollover_handoff' AND json_type(handoff.payload_json, '$.settingsTransition') = 'object'
      ) AND NOT EXISTS (SELECT 1 FROM scheduler_runs run
        WHERE run.agent_id = rollover.agent_id AND run.status IN ('leased','running'))`).all() as Array<{ id: string }>;
    for (const rollover of retiring) this.prepareContextRolloverContinuation({ id: rollover.id, now });
  }

  leaseNextRun(input: {
    workerId: string;
    now?: string;
    leaseMs?: number;
    coalesceLimit?: number;
    excludedAgentIds?: readonly string[];
    expectedActivationId?: string | null;
  }): SchedulerLease | undefined {
    this.repairRunAdmissionDecisions(input.now ?? new Date().toISOString());
    return this.schedulerLeaseAuthority.leaseNextRun(input);
  }

  branchScheduleUpdateTarget(branchId:string,now?:string) { return this.steeringAuthority.branchScheduleUpdateTarget(branchId,now); }
  queueBranchScheduleUpdate(input:{occurrenceId:string;runId:string;attemptId:string;fence:number;now?:string}) { return this.steeringAuthority.queueBranchScheduleUpdate(input); }
  branchScheduleUpdateStatus(occurrenceId:string,now?:string) { return this.steeringAuthority.branchScheduleUpdateStatus(occurrenceId,now); }
  cancelUndeliveredBranchScheduleUpdate(occurrenceId:string,now?:string):boolean { return this.steeringAuthority.cancelUndeliveredBranchScheduleUpdate(occurrenceId,now); }

  leaseNextSteering(input: { workerId: string; now?: string; coalesceLimit?: number; openings?: readonly SteeringOpening[] }): SteeringLease | undefined {
    return this.steeringAuthority.leaseNextSteering(input);
  }

  ownsSteeringOpening(lease: SteeringLease, workerId: string, now = new Date().toISOString()): boolean {
    return this.steeringAuthority.ownsSteeringOpening(lease, workerId, now);
  }

  markSteeringSubmitted(lease: SteeringLease, workerId: string, now = new Date().toISOString()): void {
    this.sqlite.transaction(() => {
      if (!this.ownsSteeringOpening(lease, workerId, now)) throw new Error("Steering lost the exact opening");
      this.markPromptSubmitted({ ...lease, now });
    }).immediate();
  }

  acknowledgeSteering(lease: SteeringLease, workerId: string, receipt: {
    turnId: string; kind: "opening_turn" | "stream_input";
  }, now = new Date().toISOString()): void {
    this.sqlite.transaction(() => {
      const expected = receipt.kind === "stream_input" ? lease.injectionId : lease.openingTurnId;
      if (!expected || receipt.turnId !== expected) throw new Error("Steering receipt does not match its claimed turn");
      if (!this.ownsSteeringOpening(lease, workerId, now)) throw new Error("Steering receipt lost the exact opening");
      this.acknowledgePromptInjection({ ...lease, providerTurnId: receipt.turnId, now });
    }).immediate();
  }

  deferSteering(input: {
    injectionId: string; runId: string; fencingToken: number; retryDelayMs?: number;
    preserveSteering?: boolean; now?: string;
    activeTurnRefusedSteering?: boolean;
    providerTurnEnded?: boolean;
    deliveryEvidence?: "not_written" | "rejected";
    waitReason?: "provider_not_ready" | "provider_unsupported" | "preparation_retry";
  }): void {
    this.steeringAuthority.deferSteering(input);
  }

  markSteeringOutcomeUnknown(input: {
    injectionId: string; runId: string; fencingToken: number; now?: string;
    error?: string;
  }): void {
    this.steeringAuthority.markSteeringOutcomeUnknown(input);
  }

  recordedReviewedSteering(projectId:string, activationId:string) {
    return new ReviewedSteeringAuthority(this.sqlite,input=>this.createActivation(input)).recorded(projectId,activationId);
  }
  assertReviewedSteeringClaim(projectId:string, activationId:string) {
    return new ReviewedSteeringAuthority(this.sqlite,input=>this.createActivation(input)).assertClaim(projectId,activationId);
  }
  isReviewedSteeringRun(runId:string):boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM scheduler_run_activations attached
      JOIN activation_sources source ON source.activation_id=attached.activation_id
      WHERE attached.run_id=? AND source.source_kind='reviewed_steering' LIMIT 1`).get(runId));
  }

  assertRunReviewedSteeringLease(projectId:string,runId:string,fence:number) {
    return this.sqlite.transaction(() => {
      const rows=this.sqlite.prepare(`SELECT attached.activation_id FROM scheduler_run_activations attached
        JOIN activation_sources source ON source.activation_id=attached.activation_id
        JOIN scheduler_runs run ON run.id=attached.run_id
        WHERE run.id=? AND run.project_id=? AND run.fencing_token=?
          AND run.status IN ('leased','running') AND run.side_effects_fenced_at IS NULL
          AND source.source_kind='reviewed_steering'`).all(runId,projectId,fence) as Array<{activation_id:string}>;
      if (!rows.length) {
        if (this.isReviewedSteeringRun(runId)) throw new Error("Reviewed continuation lost its Run fence.");
        return;
      }
      const count=(this.sqlite.prepare("SELECT COUNT(*) AS n FROM scheduler_run_activations WHERE run_id=?").get(runId) as {n:number}).n;
      if(rows.length!==1 || count!==1) throw new Error("Reviewed continuation is not isolated.");
      new ReviewedSteeringAuthority(this.sqlite, () => { throw new Error("Unexpected activation creation"); })
        .assertLease(projectId,rows[0]!.activation_id,runId);
    })();
  }

  assertRunReviewedSteeringSubmission(projectId:string,runId:string,fence:number):void {
    this.sqlite.transaction(()=>{
      const rows=this.sqlite.prepare(`SELECT attached.activation_id FROM scheduler_run_activations attached
        JOIN activation_sources source ON source.activation_id=attached.activation_id
        WHERE attached.run_id=? AND source.source_kind='reviewed_steering'`).all(runId) as Array<{activation_id:string}>;
      if(!rows.length)return;
      const n=(this.sqlite.prepare("SELECT COUNT(*) n FROM scheduler_run_activations WHERE run_id=?").get(runId) as {n:number}).n;
      if(rows.length!==1 || n!==1)throw Error("Reviewed continuation is not isolated.");
      new ReviewedSteeringAuthority(this.sqlite,()=>{throw new Error("Unexpected activation creation");})
        .assertSubmission(projectId,rows[0]!.activation_id,runId,fence);
    })();
  }

  reviewedSteeringDrainTarget(projectId:string,activationId:string) {
    return new ReviewedSteeringAuthority(this.sqlite,input=>this.createActivation(input)).drainTarget(projectId,activationId);
  }

  reviewedSteeringSourceRetirementNeeded(projectId:string,activationId:string):boolean {
    const target=this.reviewedSteeringDrainTarget(projectId,activationId);
    return Boolean(this.sqlite.prepare("SELECT 1 FROM provider_process_authority WHERE agent_id=? AND project_id=? AND run_id=? LIMIT 1")
      .get(target.agentId,projectId,target.runId));
  }

  previewReviewedSteering(projectId:string, activationId:string) {
    return new ReviewedSteeringAuthority(this.sqlite,input=>this.createActivation(input)).preview(projectId,activationId);
  }
  continueReviewedSteering(input:{projectId:string;activationId:string;reviewSha256:string;effectsReviewed:boolean;reviewNote?:string;idempotencyKey:string}) {
    return new ReviewedSteeringAuthority(this.sqlite,value=>this.createActivation(value)).continue(input);
  }

  letCurrentRunFinish(input: {
    injectionId: string; idempotencyKey: string; now?: string;
  }): SteeringRecoveryDecisionResult {
    return this.steeringAuthority.letCurrentRunFinish(input);
  }

  requireCurrentPromptInjection(authorization: RunAuthorizationV3, injectionId: string | null): void {
    this.steeringAuthority.requireCurrentPromptInjection(authorization, injectionId);
  }

  latestAcknowledgedPromptInjection(runId: string): { id: string; kind: "turn" | "steer" } | undefined {
    return this.steeringAuthority.latestAcknowledgedPromptInjection(runId);
  }

  latestAcknowledgedSteeringInjection(runId: string): string | undefined {
    return this.steeringAuthority.latestAcknowledgedSteeringInjection(runId);
  }

  steeringInjectionIds(runId: string): string[] {
    return this.steeringAuthority.steeringInjectionIds(runId);
  }

  markRunStarted(runId: string, fence: number, now = new Date().toISOString()): void {
    this.runLifecycleAuthority.markRunStarted(runId, fence, now);
  }

  deferUninjectedRun(runId: string, fence: number, now = new Date().toISOString()): void {
    this.runLifecycleAuthority.deferUninjectedRun(runId, fence, now);
  }

  deferAssetMaintenanceRun(input: Parameters<CoordinationV3RunLifecycleAuthority["deferAssetMaintenanceRun"]>[0]) {
    return this.runLifecycleAuthority.deferAssetMaintenanceRun(input);
  }

  releaseAssetMaintenanceWaits(projectId: string, agentId: string, activationIds: ReadonlySet<string>): void {
    this.runLifecycleAuthority.releaseAssetMaintenanceWaits(projectId, agentId, activationIds);
  }

  deferUnsubmittedContinuation(runId: string, fence: number, workerId: string): void {
    this.runLifecycleAuthority.deferUninjectedRun(runId, fence, new Date().toISOString(), workerId);
  }

  deferUnsubmittedModeratorRun(runId: string, fence: number, workerId: string): void {
    this.runLifecycleAuthority.deferUninjectedRun(runId, fence, new Date().toISOString(), workerId, true);
  }

  setRunContextDisposition(
    runId: string,
    fence: number,
    disposition: "fresh_task" | "continued_session" | "reseeded",
    now = new Date().toISOString(),
  ): void {
    this.runLifecycleAuthority.setRunContextDisposition(runId, fence, disposition, now);
  }

  recordProviderInput(input: {
    executionId: string;
    schedulerRunId: string;
    fencingToken: number;
    agentId: string;
    projectId: string;
    prompt: string;
    systemPrompt?: string;
    sourceManifest: import("@ponderosa/core").ProviderInputSourceManifest;
    now?: string;
  }): void {
    this.runLifecycleAuthority.recordProviderInput(input);
  }

  /** Persist the exact provider packet and bind it to an attached rollover in
   * one SQLite transaction. Production must use this before starting a
   * replacement provider session; a non-rollover Run simply records its input. */
  recordProviderInputAndCommitContextRolloverReplacement(input: {
    executionId: string;
    schedulerRunId: string;
    fencingToken: number;
    agentId: string;
    projectId: string;
    prompt: string;
    systemPrompt?: string;
    sourceManifest: import("@ponderosa/core").ProviderInputSourceManifest;
    now?: string;
  }): ContextRolloverV3 | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.sqlite.transaction(() => {
      const candidate = this.contextRolloverAuthority.candidateForRun(input.schedulerRunId, input.agentId);
      if (candidate &&
          Buffer.byteLength(input.prompt, "utf8") + Buffer.byteLength(input.systemPrompt ?? "", "utf8") >
            MAX_CONTEXT_ROLLOVER_REPLACEMENT_PROVIDER_INPUT_UTF8_BYTES) {
        throw new Error("context rollover replacement provider input exceeds the aggregate prompt and system-prompt bound");
      }
      this.runLifecycleAuthority.recordProviderInput({ ...input, now });
      const committed = this.contextRolloverAuthority.commitReplacementInputForRun(
        input.schedulerRunId,
        input.agentId,
        now,
      );
      if (candidate && !committed) {
        throw new Error("attached context rollover candidate was not durably bound to its provider input");
      }
      return committed;
    })();
  }

  failSteeringForActivationCompilation(input: {
    injectionId: string;
    runId: string;
    fencingToken: number;
    activationId: string;
    errorCode: string;
    errorDetail?: string;
    now?: string;
  }): void {
    this.steeringAuthority.failSteeringForActivationCompilation(input);
  }

  preparePromptInjection(input: {
    injectionId: string; runId: string; fencingToken: number; prompt: string; inputFiles?: RuntimeInputFile[]; now?: string;
  }): void {
    this.runLifecycleAuthority.preparePromptInjection(input);
  }

  activationIdsForInjection(injectionId: string, runId: string): string[] {
    return this.runLifecycleAuthority.activationIdsForInjection(injectionId, runId);
  }

  promptInjectionForActivation(runId: string, activationId: string): {
    id: string;
    kind: "turn" | "steer";
    state: string;
  } | undefined {
    return this.runLifecycleAuthority.promptInjectionForActivation(runId, activationId);
  }

  assertBranchGuidanceSubmission(injectionId:string,runId:string):void {
    requireBranchGuidanceSubmission(this.sqlite,injectionId,runId);
  }

  markPromptSubmitted(input: {
    injectionId: string; runId: string; fencingToken: number; providerSessionId?: string; now?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    this.sqlite.transaction(() => {
      const run = this.sqlite.prepare(`
        SELECT project_id, agent_id, scope_key FROM scheduler_runs
        WHERE id=? AND fencing_token=? AND status IN ('leased','running')
          AND side_effects_fenced_at IS NULL AND lease_expires_at>?
      `).get(input.runId, input.fencingToken, now) as {
        project_id: string; agent_id: string; scope_key: string;
      } | undefined;
      if (!run || !this.runtimeScopeAuthority.recipientAuthorizedForActivationScope(run.project_id, run.agent_id, run.scope_key))
        throw new Error("Provider input is no longer authorized for this Run and scope.");
      this.runLifecycleAuthority.markPromptSubmitted({ ...input, now });
    })();
  }

  acknowledgePromptInjection(input: {
    injectionId: string; runId: string; fencingToken: number;
    providerTurnId?: string; providerSessionId?: string; now?: string;
  }): void {
    const now = input.now ?? new Date().toISOString();
    this.sqlite.transaction(() => {
      this.runLifecycleAuthority.acknowledgePromptInjection({ ...input, now });
      this.requiredReplyAuthority.acknowledgeDecisionSteering(input.injectionId, input.runId, now);
      this.requiredReplyAuthority.registerAcknowledgedSteering(input.injectionId, input.runId, now);
    })();
  }

  /** Bind an ordinary turn to its adapter-returned identity without acknowledging input or steering. */
  bindNativeTurnIdentity(input: {
    injectionId: string; runId: string; fencingToken: number; workerId: string; providerTurnId: string;
  }): boolean {
    if (typeof input.providerTurnId !== "string" || input.providerTurnId.length > 512 ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(input.providerTurnId)) return false;
    return this.sqlite.prepare(`
      UPDATE scheduler_prompt_injections SET provider_turn_id=?
      WHERE id=? AND run_id=? AND kind='turn' AND sequence=0 AND submitted_at IS NOT NULL
        AND state IN ('submitted','acknowledged') AND (provider_turn_id IS NULL OR provider_turn_id=?)
        AND EXISTS (SELECT 1 FROM scheduler_runs
          WHERE id=? AND fencing_token=? AND lease_owner=? AND status='running' AND side_effects_fenced_at IS NULL)
    `).run(input.providerTurnId,input.injectionId,input.runId,input.providerTurnId,
      input.runId,input.fencingToken,input.workerId).changes === 1;
  }

  renewLease(runId: string, fence: number, workerId: string, leaseMs = 30_000, now = new Date().toISOString()): string {
    return this.runLifecycleAuthority.renewLease(runId, fence, workerId, leaseMs, now);
  }

  completeRun(runId: string, fence: number, now = new Date().toISOString()): void {
    this.sqlite.transaction(() => {
      this.support.getFencedRun(runId, fence);
      this.steeringAuthority.settleAtRunCompletion(runId, fence, now);
      this.runLifecycleAuthority.completeRun(runId, fence, now);
    }).immediate();
    this.notifyRunSettlement(runId);
  }

  private notifyRunSettlement(runId?: string): void {
    const notify = this.options.onRunSettled;
    if (!notify) return;
    const owner = runId ? this.sqlite.prepare("SELECT agent_id FROM scheduler_runs WHERE id=? AND status NOT IN ('leased','running')")
      .get(runId) as {agent_id: string} | undefined : undefined;
    if (runId && !owner) return;
    // Callers can enclose a settlement in a larger synchronous transaction.
    queueMicrotask(() => notify(owner?.agent_id));
  }

  requiredReplyObligationForRun(runId: string): RequiredReplyObligation | undefined {
    return this.requiredReplyAuthority.unambiguousForRun(runId);
  }

  requiredReplyObligationsForRun(runId: string): RequiredReplyObligation[] {
    return this.requiredReplyAuthority.forRun(runId);
  }

  unfinishedHumanSourceActivationIds(runId: string): string[] {
    return this.requiredReplyAuthority.unfinishedHumanSourceActivationIds(runId);
  }

  requiredReplyAuthoritiesForRun(runId: string): CoordinationReplyAuthority[] {
    return this.requiredReplyAuthority.authoritiesForRun(runId);
  }

  failRunForActivationCompilation(input: {
    runId: string;
    fencingToken: number;
    workerId: string;
    activationId: string;
    errorCode: string;
    errorDetail?: string;
    now?: string;
  }): void {
    this.runLifecycleAuthority.failRunForActivationCompilation(input);
    this.notifyRunSettlement(input.runId);
  }

  fenceRunSideEffects(runId: string, fencingToken: number, workerId: string): void {
    this.runLifecycleAuthority.fenceRunSideEffects(runId, fencingToken, workerId);
  }

  failRun(input: {
    runId: string;
    fencingToken: number;
    workerId: string;
    sameRunResumable: boolean;
    now?: string;
    retryDelayMs?: number;
    leaseMs?: number;
    retryable?: boolean;
    terminalOutcome?: Exclude<ActivationTerminalOutcome, "retry_exhausted">;
    error?: string;
    maxDeliveryFailures?: number;
    confirmedNotExecuted?: boolean;
    failureKind?: ProviderFailureCategory;
    internalFailureCode?: import("@ponderosa/core").OutcomeInternalFailureCode;
    failureDetail?: {
      phase: string;
      promptInjectionState: "not_injected" | "injecting" | "injected";
      httpStatusCode?: number;
      retryAfterMs?: number;
      quotaResetAt?: string;
      quotaLimit?: import("@ponderosa/core").ProviderQuotaLimit;
      engineId?: string;
      model?: string;
      exitCode?: number | null;
      signal?: string | null;
      stderr?: string;
      message?: string;
    };
  }): "retry" | "terminal" | "resume_same_run" | "outcome_unknown" {
    const result = this.runLifecycleAuthority.failRun(input);
    if (result !== "resume_same_run") this.notifyRunSettlement(input.runId);
    return result;
  }

  resumeProviderBlockedAgent(
    agentId: string,
    runtimeSelection: {
      activeEngine: string;
      model?: string;
      effort?: string;
    },
    now = new Date().toISOString(),
  ): { activationIds: string[]; resumed: number } {
    return this.runLifecycleAuthority.resumeProviderBlockedAgent(agentId, runtimeSelection, now);
  }

  pauseAgentRun(input: {agentId:string;runId:string;idempotencyKey:string;now?:string;accessRevocationHold?:true}) {
    return this.runLifecycleAuthority.pauseAgentRun(input);
  }
  resumeAgentRun(input: {agentId:string;pauseId:string;idempotencyKey:string}) {
    return this.runLifecycleAuthority.resumeAgentRun(input);
  }
  pauseRecoveryForRun(runId:string,agentId:string) {
    return this.sqlite.prepare(`SELECT pause.id,pause.run_id,pause.phase,pause.rollover_id,pause.checkpoint_json,recovery.state
      FROM agent_pause_recoveries recovery JOIN agent_run_pauses pause ON pause.id=recovery.pause_id
      WHERE recovery.run_id=? AND pause.agent_id=? AND pause.state<>'stopped'`).get(runId,agentId) as
      {id:string;run_id:string;phase:string;rollover_id:string|null;checkpoint_json:string;state:string}|undefined;
  }
  runPause(runId:string) {
    return this.sqlite.prepare("SELECT id,state FROM agent_run_pauses WHERE run_id=? AND state IN ('paused','resume_requested')").get(runId) as {id:string;state:string}|undefined;
  }

  cancelAgentRun(input: { agentId: string; idempotencyKey: string; expectedRunId?: string; now?: string }): CancellationResult {
    const result = this.runLifecycleAuthority.cancelAgentRun(input);
    this.contextRolloverAuthority.reconcileRetainedContinuity(input.now ?? new Date().toISOString());
    if (result.cancelled && !result.replayed) this.notifyRunSettlement(result.runId);
    return result;
  }

  cancellationReceipt(agentId: string, idempotencyKey: string): CancellationResult | undefined {
    return this.runLifecycleAuthority.cancellationReceipt(agentId, idempotencyKey);
  }

  claimProviderOperations(workerId: string, limit = 20, now = new Date().toISOString(), staleMs = 30_000): ProviderOperation[] {
    return this.operationalOutboxAuthority.claimProviderOperations(workerId, limit, now, staleMs);
  }

  completeProviderOperation(id: number, workerId: string, now = new Date().toISOString()): void {
    this.operationalOutboxAuthority.completeProviderOperation(id, workerId, now);
  }

  failProviderOperation(id: number, workerId: string, error: string, retryDelayMs = 1_000, now = new Date().toISOString()): void {
    this.operationalOutboxAuthority.failProviderOperation(id, workerId, error, retryDelayMs, now);
  }

  deadLetterProviderOperation(id: number, workerId: string, error: string, now = new Date().toISOString()): void {
    this.operationalOutboxAuthority.deadLetterProviderOperation(id, workerId, error, now);
  }

  claimOutbox(workerId: string, limit = 50, now = new Date().toISOString(), staleMs = 30_000): OutboxItem[] {
    return this.operationalOutboxAuthority.claimOutbox(workerId, limit, now, staleMs);
  }

  completeOutbox(id: number, workerId: string, now = new Date().toISOString()): void {
    this.operationalOutboxAuthority.completeOutbox(id, workerId, now);
  }

  failOutbox(id: number, workerId: string, error: string, now?: string): void {
    this.operationalOutboxAuthority.failOutbox(id, workerId, error, now);
  }

  deadLetterOutbox(id: number, workerId: string, error: string, now?: string): void {
    this.operationalOutboxAuthority.deadLetterOutbox(id, workerId, error, now);
  }

  requeueDeadLetteredRevision(id: number, activationId: string, expectedLastError: string, payload: unknown, canonicalSource: CommunicationEvent, reason: string, now?: string): void {
    this.operationalOutboxAuthority.requeueDeadLetteredRevision(id, activationId, expectedLastError, payload, canonicalSource, reason, now);
  }

  pruneSettledOutboxes(retain = 10_000): { activationOutbox: number; providerOperations: number } {
    return this.operationalOutboxAuthority.pruneSettledOutboxes(retain);
  }

  settingsTransitionUnsubmittedActivation(input: Parameters<CoordinationV3ContextRolloverAuthority["settingsTransitionUnsubmittedActivation"]>[0]): boolean {
    return this.contextRolloverAuthority.settingsTransitionUnsubmittedActivation(input);
  }

  holdSettingsTransitionReservation(input: Parameters<CoordinationV3ContextRolloverAuthority["holdSettingsTransitionReservation"]>[0]): boolean {
    return this.contextRolloverAuthority.holdSettingsTransitionReservation(input);
  }

  holdUncertainSettingsTransitionReservation(input: Parameters<CoordinationV3ContextRolloverAuthority["holdUncertainSettingsTransitionReservation"]>[0]): boolean {
    return this.contextRolloverAuthority.holdUncertainSettingsTransitionReservation(input);
  }

  settingsTransitionReservationHeld(input: Parameters<CoordinationV3ContextRolloverAuthority["settingsTransitionReservationHeld"]>[0]): boolean {
    return this.contextRolloverAuthority.settingsTransitionReservationHeld(input);
  }

  releaseUnstartedFailedSettingsTransition(input: Parameters<CoordinationV3ContextRolloverAuthority["releaseUnstartedFailedSettingsTransition"]>[0]): boolean {
    return this.contextRolloverAuthority.releaseUnstartedFailedSettingsTransition(input);
  }

  workingCopyTransition(id:string) { return this.contextRolloverAuthority.workingCopyTransition(id); }
  workingCopyTransitionForAgent(agentId:string) { return this.contextRolloverAuthority.workingCopyTransitionForAgent(agentId); }
  retryWorkingCopyTransition(id:string) { return this.contextRolloverAuthority.retryWorkingCopyTransition(id); }
  recordWorkingCopyTransitionCopy(input:Parameters<CoordinationV3ContextRolloverAuthority['recordWorkingCopyTransitionCopy']>[0]) { return this.contextRolloverAuthority.recordWorkingCopyTransitionCopy(input); }
  updateWorkingCopyTransition(...args:Parameters<CoordinationV3ContextRolloverAuthority['updateWorkingCopyTransition']>) { return this.contextRolloverAuthority.updateWorkingCopyTransition(...args); }
  canKeepWorkingCopyTransition(id:string,freshContext=false) { return this.contextRolloverAuthority.canKeepWorkingCopyTransition(id,freshContext); }
  keepWorkingCopyTransition(id:string,freshContext=false) { return this.contextRolloverAuthority.keepWorkingCopyTransition(id,freshContext); }



  requestContextRollover(input: Parameters<CoordinationV3ContextRolloverAuthority["request"]>[0]): ReturnType<CoordinationV3ContextRolloverAuthority["request"]> {
    return this.contextRolloverAuthority.request(input);
  }

  rebindContextRolloverHandoffBoundary(input: Parameters<CoordinationV3ContextRolloverAuthority["rebindHandoffBoundary"]>[0]): ContextRolloverV3 {
    return this.contextRolloverAuthority.rebindHandoffBoundary(input);
  }

  contextRollover(id: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.get(id);
  }

  contextRolloverOwnerForGeneration(
    agentId: string,
    providerSessionGeneration: string,
  ): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.ownerForGeneration(agentId, providerSessionGeneration);
  }

  contextRolloverOwnerForOldSession(
    agentId: string,
    oldProviderSessionId: string,
  ): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.ownerForOldSession(agentId, oldProviderSessionId);
  }

  activeContextRollover(agentId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.activeForAgent(agentId);
  }

  rolloverOwnsContinuationHandoff(agentId: string, handoffId: string): boolean {
    return Boolean(this.sqlite.prepare(`SELECT 1 FROM context_rollovers
      WHERE agent_id = ? AND handoff_event_id = ? LIMIT 1`).get(agentId, handoffId));
  }

  hasViableContextRolloverHandoffActivation(id: string): boolean {
    return this.contextRolloverAuthority.hasViableHandoffActivation(id);
  }

  retryContextRolloverHandoff(
    id: string,
    validationError: string,
    now?: string,
  ): ReturnType<CoordinationV3ContextRolloverAuthority["retryHandoff"]> {
    return this.contextRolloverAuthority.retryHandoff(id, validationError, now);
  }

  contextRolloverForReplacementSession(agentId: string, replacementSessionId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.forReplacementSession(agentId, replacementSessionId);
  }

  contextRolloverForContinuationRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.forContinuationRun(runId, agentId);
  }

  contextRolloverCandidateForRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.candidateForRun(runId, agentId);
  }

  contextRolloverRecoveryForRun(runId: string, agentId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.recoveryForRun(runId, agentId);
  }

  contextRolloverSettingsTransition(id: string) {
    return this.contextRolloverAuthority.settingsTransition(id);
  }

  contextRolloverRecoveryForRequest(requestId: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.recoveryForRequest(requestId);
  }

  activeContextRollovers(projectId?: string): ContextRolloverV3[] {
    return this.contextRolloverAuthority.active(projectId);
  }

  cancelledContextRolloverReplacements(): ContextRolloverV3[] {
    return this.contextRolloverAuthority.cancelledReplacements();
  }

  contextRolloverCanonicalAcceptanceCandidates(): ContextRolloverV3[] {
    return this.contextRolloverAuthority.canonicalAcceptanceCandidates();
  }

  reconcileContextRolloverCanonicalAcceptance(input: Parameters<
    CoordinationV3ContextRolloverAuthority["reconcileCanonicalAcceptance"]
  >[0]): ContextRolloverV3 {
    return this.contextRolloverAuthority.reconcileCanonicalAcceptance(input);
  }

  failUnidentifiedContextRolloverReplacementAfterRestart(id: string, now?: string): ContextRolloverV3 {
    return this.contextRolloverAuthority.failUnidentifiedReplacementAfterRestart(id, now);
  }

  commitContextRolloverHandoff(id: string, handoffEventId: string, now?: string): ContextRolloverV3 {
    return this.contextRolloverAuthority.commitHandoff(id, handoffEventId, now);
  }

  beginContextRolloverRetirement(id: string, now?: string): ContextRolloverV3 {
    return this.contextRolloverAuthority.beginRetiring(id, now);
  }

  markContextRolloverVisibleResponseCommitted(agentId: string, sourceRunId: string, now?: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.markVisibleResponseCommitted(agentId, sourceRunId, now);
  }

  prepareContextRolloverContinuation(input: { id: string; now?: string }): ContextRolloverV3 {
    return this.sqlite.transaction(() => {
      const current = this.contextRolloverAuthority.get(input.id);
      if (current?.state === 'session_retiring' &&
          !this.requiredReplyAuthority.repairCanonicalDecisionWait(current.sourceRunId, input.now ?? new Date().toISOString()) &&
          this.requiredReplyAuthority.forRun(current.sourceRunId).some(root => root.decisionWaitRepairPending)) {
        // Do not certify completion or consume a bounded handoff while its
        // source task accounting is uncertain. Bounded repair maintenance
        // resumes this exact retirement after the canonical reader recovers.
        return current;
      }
      return this.contextRolloverAuthority.prepareContinuation(input);
    })();
  }

  recordContextRolloverReplacementSessionForRun(runId: string, agentId: string, replacementSessionId: string, now?: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.recordReplacementSessionForRun(runId, agentId, replacementSessionId, now);
  }

  commitContextRolloverReplacementInputForRun(runId: string, agentId: string, now?: string): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.commitReplacementInputForRun(runId, agentId, now);
  }

  observeContextRolloverReplacementOccupancy(id: string, replacementSessionId: string, usedTokens: number, now?: string): ContextRolloverV3 {
    return this.contextRolloverAuthority.observeReplacementOccupancy(id, replacementSessionId, usedTokens, now);
  }

  completeVerifiedContextRolloverReplacement(id: string, replacementSessionId: string, now?: string): ContextRolloverV3 {
    return this.contextRolloverAuthority.completeVerifiedReplacement(id, replacementSessionId, now);
  }

  retireContextRolloverAfterHeadroomRecovery(input: Parameters<CoordinationV3ContextRolloverAuthority["retireAfterHeadroomRecovery"]>[0]): ContextRolloverV3 | undefined {
    return this.contextRolloverAuthority.retireAfterHeadroomRecovery(input);
  }

  failContextRollover(
    id: string,
    state: "failed" | "outcome_unknown",
    error: string,
    provenance: ContextRolloverV3["failureProvenance"],
    now?: string,
    failureSignal?: ContextRolloverV3["failureSignal"],
  ): ContextRolloverV3 {
    return this.contextRolloverAuthority.fail(
      id,
      state,
      error,
      provenance,
      now,
      failureSignal,
    );
  }

  enqueueAssistantTaskWake(input: { projectId: string; agentId: string; conversationId: string; taskId: string; taskRevision: number; sequence: number; now: string }): string {
    return this.createActivation({
      projectId: input.projectId, agentId: input.agentId, scopeKey: `conversation:${input.conversationId}`,
      kind: "assistant_task_watch", promptClass: "ordinary", dispatchPolicy: "next_run", priority: PRIORITY.satisfied,
      dedupeKey: `assistant-task:${input.taskId}:${input.sequence}`, sourceKind: "assistant_task", sourceId: input.taskId,
      payload: { taskId: input.taskId, taskRevision: input.taskRevision, instruction: "Read this Assistant task and its native watch evidence using the task tool. Follow through under current permissions only while the task remains open or waiting. Check existing attempts before retrying an effect." },
      now: input.now, externalIntake: true,
    });
  }

  private createActivation(input: CreateActivationV3Input): string {
    const id = this.activationFactory.create(input);
    if (input.kind.startsWith("coordination_") || input.kind === "required_reply_recovery") {
      this.contextRolloverAuthority.bindWaitingWake(id, input.now);
    }
    return id;
  }

}
