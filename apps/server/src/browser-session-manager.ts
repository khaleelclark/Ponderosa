import type { RuntimeFormBinding, RuntimeFormBrowserInput, RuntimeFormJsonEvidence, RuntimeFormMapping, RuntimeFormPacket } from "./runtime-form-contract.js";
import { NATIVE_PREPARATION_WINDOW_MS } from "./native-guarded-fixture.js";
import {networkCursorPattern, noNetworkEvidence, type BrowserNetworkResult} from "@ponderosa/core";
import type { HostedSubmitDispatch, HostedSubmitPlan, HostedSubmitResult } from "./guarded-hosted-submit.js";
import { FIXTURE_ARTIFACT_LIMIT, guardedAttemptConsumer, readGuardedFixtureAttempt, type GuardedFixtureBinding, type GuardedFixtureDispatch, type GuardedFixtureResult, type GuardedFixtureTarget } from "./guarded-browser-fixture.js";
import type {BrowserConsoleQuery, BrowserConsoleResult, BrowserRecordingStatus, BrowserRecordingArtifact, BrowserOperatorObservationContext, BrowserOperatorRecordingState, BrowserRecordingDestination} from "@ponderosa/core";
import type {LogEvent} from "@ponderosa/agents";
import { browserOwnerId, type BrowserOwner } from "@ponderosa/core";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "@ponderosa/native-host/fs";
import path from "node:path";
import type {
  AgentEvent,
  ArtifactDto,
  BrowserControlOwner,
  ChromeBrowserGrantMode,
  FinalBrowserSubmissionGrant,
  BrowserOperatorInputRequest,
  BrowserUploadResponseDto,
  BrowserSessionDto,
  BrowserFrameMetadata,
  BrowserViewportSize,
  BrowserActivityDto,
} from "@ponderosa/core";
import { publishManagedArtifactContentAsync, type ManagedArtifactContentHandle } from "@ponderosa/agents";
import { assetExtensionsForMediaType } from "./assets.js";
import type {
  BrowserDriver,
  BrowserDriverFactory,
  BrowserPageEvent,
  BrowserPageInfo,
  BrowserPagesInfo,
  BrowserUploadResult,
  BrowserSpawnPublicationOptions,
  BrowserTerminationHandle,
} from "./chrome-cdp-driver.js";
import { browserRuntimeCapabilities, BrowserDriverActionError } from "./chrome-cdp-driver.js";
import {
  BrowserProfileError,
  type BrowserProfileAuthority,
  type BrowserLaunchDescription,
  type BrowserLaunchLease,
} from "./browser-profile-authority.js";
import {
  boundBrowserSnapshot,
  BrowserSessionError,
  managedBrowserDisabled,
  redactBrowserText,
  redactPageInfo,
  validateBrowserUrl,
  validateBrowserKey,
} from "./browser-security.js";
import { BrowserRetainedInventory, type RetainedBrowserScope, type RetainedBrowserTarget } from "./browser-retained-inventory.js";
import { recoverBrowserResidue } from "./browser-session-residue.js";

export { BrowserSessionError, redactBrowserUrl, validateBrowserUrl } from "./browser-security.js";
export type { RedactedBrowserUrl } from "./browser-security.js";

const VIEWPORT = { width: 1280, height: 720 } as const;
const MAX_CONSOLE_TEXT = 4_000;
const MAX_SNAPSHOT_TEXT = 16_000;
const MAX_SELECTOR_TEXT = 500;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const PDF_MEDIA_TYPE = "application/pdf";
const DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
function uploadDisplayName(artifact: ArtifactDto): string {
  const original = path.basename(artifact.path).normalize("NFC");
  const cleaned = original
    .replace(/[<>:"/\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, "_")
    .replace(/[. ]+$/gu, "");
  const extension = path.extname(cleaned);
  const extensionLength = Array.from(extension).length;
  const stem = extension ? cleaned.slice(0, -extension.length) : cleaned;
  const boundedStem = Array.from(stem).slice(0, Math.max(1, 160 - extensionLength)).join("");
  let bounded = (boundedStem + extension) || "upload";
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(bounded)) bounded = "_" + bounded;
  return bounded;
}

function validateUploadArtifactName(artifact: ArtifactDto): void {
  const mediaType = artifact.mediaType?.toLowerCase().split(";", 1)[0]!.trim();
  const extension = path.extname(uploadDisplayName(artifact)).toLowerCase();
  const expectedExtensions = mediaType === PDF_MEDIA_TYPE
    ? assetExtensionsForMediaType("application/pdf")
    : mediaType === DOCX_MEDIA_TYPE
      ? [".docx"]
      : mediaType === "text/plain"
        ? assetExtensionsForMediaType("text/plain")
        : undefined;
  if (!expectedExtensions?.includes(extension)) {
    throw new BrowserSessionError(
      "The artifact filename extension does not match its supported media type.",
      415,
      "unsupported_upload_type",
    );
  }
}

function validateUploadArtifact(artifact: ArtifactDto, body: Buffer): void {
  if (!artifact.size || !artifact.sha256 || !artifact.mediaType) {
    throw new BrowserSessionError("Managed artifact metadata is incomplete.", 409, "artifact_content_changed");
  }
  if (artifact.size > MAX_UPLOAD_BYTES || body.length > MAX_UPLOAD_BYTES) {
    throw new BrowserSessionError("This artifact exceeds the 10 MiB browser upload limit.", 413, "upload_too_large");
  }
  if (body.length !== artifact.size ||
      createHash("sha256").update(body).digest("hex") !== artifact.sha256) {
    throw new BrowserSessionError("The managed artifact no longer matches its immutable catalog entry.", 409, "artifact_content_changed");
  }
  const mediaType = artifact.mediaType.toLowerCase().split(";", 1)[0]!.trim();
  if (mediaType === PDF_MEDIA_TYPE) {
    if (!body.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
      throw new BrowserSessionError("The artifact does not contain a valid PDF signature.", 415, "unsupported_upload_type");
    }
    return;
  }
  if (mediaType === DOCX_MEDIA_TYPE) {
    const hasZipSignature = body.length >= 4 && body[0] === 0x50 && body[1] === 0x4b &&
      (body[2] === 0x03 || body[2] === 0x05 || body[2] === 0x07) &&
      (body[3] === 0x04 || body[3] === 0x06 || body[3] === 0x08);
    if (!hasZipSignature || !body.includes(Buffer.from("[Content_Types].xml")) ||
        !body.includes(Buffer.from("word/"))) {
      throw new BrowserSessionError("The artifact does not contain a valid DOCX container.", 415, "unsupported_upload_type");
    }
    return;
  }
  if (mediaType === "text/plain") {
    if (body.includes(0)) {
      throw new BrowserSessionError("The artifact is not valid plain text.", 415, "unsupported_upload_type");
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      throw new BrowserSessionError("The artifact is not valid UTF-8 plain text.", 415, "unsupported_upload_type");
    }
    return;
  }
  throw new BrowserSessionError("Only PDF, DOCX, and plain-text artifacts can be attached.", 415, "unsupported_upload_type");
}
export function browserUploadEligibility(
  artifact: ArtifactDto,
  body: Buffer,
): { eligible: true } | { eligible: false; reason: string; code: string } {
  try {
    validateUploadArtifactName(artifact);
    validateUploadArtifact(artifact, body);
    return { eligible: true };
  } catch (error) {
    if (error instanceof BrowserSessionError) {
      return { eligible: false, reason: error.message, code: error.code ?? "unsupported_upload" };
    }
    throw error;
  }
}


export interface BrowserUploadArtifact {
  artifact: ArtifactDto;
  content: ManagedArtifactContentHandle;
}

export type BrowserUploadArtifactResolver = (
  scope: BrowserScope,
  owner: BrowserControlOwner,
  artifactId: string,
) => Promise<BrowserUploadArtifact | undefined>;

export interface BrowserOperatorRecordingAuthority {
  destination(scope: BrowserScope, conversationId?: string): BrowserRecordingDestination;
  publish(scope: BrowserScope, destination: BrowserRecordingDestination, artifact: {
    id: string; path: string; createdAt: string; size: number; sha256: string;
  }): void;
}

export interface BrowserScope {
  owner?: BrowserOwner;
  /** Host-only bounded handoff/cleanup; never accepted from a request body. */
  hostCleanup?: boolean;
  artifactProjectId?: string;
  projectId: string;
  agentId: string;
  runId: string;
  conversationId?: string;
  /** Optional real Run receiving audit/artifact records for a borrowed browser. */
  actorAgentId?: string;
  actorRunId?: string;
}

type BrowserAuditEvent = Extract<AgentEvent, {
  type: "browser_session" | "browser_action" | "browser_console" | "browser_screenshot";
}> | Extract<LogEvent, {type: "generated_artifact"}>;

export function validBrowserActionSelector(selector: unknown): selector is string {
  return typeof selector === "string" && selector.length <= MAX_SELECTOR_TEXT && Boolean(selector.trim());
}

// Keep existing reservations usable when the same attempt moves between transports.
const finalSubmissionDirectory = "hosted-browser-submission-attempts";

function finalSubmissionKey(chatId: string, attemptId: string): string {
  return createHash("sha256").update(JSON.stringify([chatId, attemptId])).digest("hex");
}

function submissionAttemptConsumed(): BrowserSessionError {
  return new BrowserSessionError(
    "Submission attempt was already used. Inspect the result without clicking again.", 409, "submission_attempt_consumed",
  );
}

interface ManagedSession {
  finalSubmission?: FinalBrowserSubmissionGrant & { epoch: number; agentId: string; consumed?: true };
  preflightGrant?: { agentId: string; runId: string; epoch: number; effectPossible: boolean };
  networkGrant?: {pageId: string; runId: string; epoch: number};
  guardedHostedBinding?: { id: string; lifecycleEpoch: number; controlEpoch: number; runId: string | undefined };
  runtimeForm?: { packetHash: string; actorAgentId: string; actorRunId: string;
    applicationId: string; revision: number; entry: string; destination: string;
    admissionToken: string; checkApproval: () => boolean;
    binding?: { id: string; epoch: number; expiresAt: number } };
  guardedFixtureBinding?: {
    id: string; controlEpoch: number; lifecycleEpoch: number; actorRunId: string | undefined; actorAgentId: string | undefined;
    preparedPacket?: { sha256: string; expiresAt: number };
  };
  recording?: {status: BrowserRecordingStatus; destination?: BrowserRecordingDestination; owner: BrowserControlOwner; runId: string; epoch: number; artifact?: BrowserRecordingArtifact};
  cleanupSource?: RetainedBrowserScope;
  observedTermination?: boolean;
  retainedLaunchGeneration?: string;
  safeForRestart?: boolean;
  /** Changes when browser work is admitted or observed during a drain. */
  activityGeneration?: number;
  /** A failed Agent-to-operator handoff keeps the browser alive and fenced
   * until chooser/native-control cleanup can be retried. */
  controlRevocationPending?: boolean;
  controlRevocationError?: string;
  detaching?: Promise<void>;
  nextRun?: { agentId: string; epoch: number; browser?: ChromeBrowserGrantMode; runId?: string; conversationId?: string; claim?: Promise<boolean> };
  localRevision?: number;
  dto: BrowserSessionDto;
  driver?: BrowserDriver;
  /** Retained until driver shutdown succeeds so a timed-out Project deletion
   * can retry without losing the browser authority handle. */
  closingDriver?: BrowserDriver;
  /** Registered synchronously by the factory when a browser process spawns,
   * before CDP readiness can succeed or fail. A Set preserves every late or
   * duplicate publication until whole-process shutdown is observed. */
  spawnHandles: Set<BrowserTerminationHandle>;
  cleanupError?: string;
  /** A lost adoption response supplies no proven termination handle. Keep its
   * profile lease until an independently verified broker recovery settles it. */
  retainedAdoptionUnconfirmed?: boolean;
  cleanup?: Promise<void>;
  /** Authority-specific cleanup started by a distinct callback after the
   * factory has already produced a healthy ready driver. */
  lateCleanups: Set<Promise<void>>;
  stagedUploadDirs: Map<string, { pageId: string; uploadId: string }>;
  queue: Promise<unknown>;
  lifecycleEpoch: number;
  opening?: Promise<BrowserSessionDto>;
  spawnPublication?: SpawnPublication;
  /** A URL is replayable only when it contains no credential-bearing query. */
  replayUrl?: string;
  lastFrame?: { body: Buffer; revision: number; capturedAt: number; metadata: BrowserFrameMetadata };
  frameCapture?: Promise<{ body: Buffer; revision: number; metadata: BrowserFrameMetadata }>;
  framePageId?: string;
  /** A navigation may await a slow document while its current pixels remain viewable. */
  navigationInProgress?: { driver: BrowserDriver; pageId: string };
  agentActivity?: BrowserActivityDto;
  launchAbort: AbortController;
  launchLease?: BrowserLaunchLease;
  /** True only while an acquired launch lease can still produce process
   * authority that has not yet been returned or synchronously sealed. */
  launchFactoryPending: boolean;
}

interface SpawnPublication {
  promise: Promise<void>;
  readonly sealed: boolean;
  readonly coversReturnedDriver: boolean;
  finish(coversReturnedDriver?: boolean): void;
}

function spawnPublication(): SpawnPublication {
  let finishPromise!: () => void;
  let complete = false;
  let coversReturnedDriver = false;
  const promise = new Promise<void>((resolve) => { finishPromise = resolve; });
  return {
    promise,
    get sealed() { return complete; },
    get coversReturnedDriver() { return coversReturnedDriver; },
    finish(coversDriver = false) {
      if (complete) return;
      complete = true;
      coversReturnedDriver = coversDriver;
      finishPromise();
    },
  };
}

function publicDto(session: ManagedSession): BrowserSessionDto {
  return { ...session.dto };
}

function sameScope(dto: BrowserSessionDto, scope: BrowserScope): boolean {
  return dto.projectId === scope.projectId && dto.agentId === scope.agentId && dto.runId === scope.runId &&
    (dto.conversationId ?? "") === (scope.conversationId ?? "") &&
    JSON.stringify(dto.owner ?? null) === JSON.stringify(scope.owner ?? null);
}

export class BrowserSessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly retainedBrowsers: BrowserRetainedInventory;
  private readonly closingAuthorities = new WeakMap<object, Promise<void>>();

  constructor(
    private readonly dataDir: string,
    private readonly createDriver: BrowserDriverFactory,
    private readonly emit: (scope: BrowserScope, event: BrowserAuditEvent) => void | Promise<void>,
    private readonly resolveUploadArtifact?: BrowserUploadArtifactResolver,
    private readonly launchAuthority?: Pick<BrowserProfileAuthority, "description" | "acquire"> & Partial<Pick<BrowserProfileAuthority, "retainedBrowsers">>,
    private readonly admissionAllowed: (scope: BrowserScope) => boolean = () => true,
    private readonly retainShared = false,
    private readonly operatorRecordingAuthority?: BrowserOperatorRecordingAuthority,
    private readonly assertRecoveredBeforeOpen?: () => void,
    private readonly verifyManagedOpen?: () => Promise<void>,
    readonly managedBrowserEnabled = true,
  ) {
    this.retainedBrowsers = launchAuthority?.retainedBrowsers ?? new BrowserRetainedInventory(dataDir);
  }

  private launchDescription(scope: BrowserScope): BrowserLaunchDescription {
    try {
      return this.launchAuthority?.description(scope) ?? { profileMode: "disposable" };
    } catch (error) {
      if (error instanceof BrowserProfileError) {
        throw new BrowserSessionError(error.message, error.statusCode);
      }
      throw error;
    }
  }

  private assertManagedBrowserEnabled(): void {
    if (!this.managedBrowserEnabled) {
      throw new BrowserSessionError(managedBrowserDisabled.error, 503, managedBrowserDisabled.code);
    }
  }

  private assertAdmission(scope: BrowserScope): void {
    this.assertManagedBrowserEnabled();
    if (!this.admissionAllowed(scope)) {
      throw new BrowserSessionError(
        "browser admission is unavailable while its Project or Agent is being deleted",
        409,
        "browser_owner_deleting",
      );
    }
  }

  private async acquireLaunch(
    scope: BrowserScope,
    session: ManagedSession,
    description: BrowserLaunchDescription,
  ): Promise<BrowserLaunchLease | undefined> {
    if (!this.launchAuthority) return undefined;
    const lease = await this.launchAuthority.acquire(
      session.dto.id,
      description,
      session.launchAbort.signal,
      (queuePosition, queueReason) => {
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") return;
        session.dto = {
          ...session.dto,
          queuePosition,
          queueReason,
          updatedAt: new Date().toISOString(),
        };
      },
    );
    session.launchLease = lease;
    session.dto = {
      ...session.dto,
      profileMode: lease.profileMode,
      ...(lease.profileId ? { profileId: lease.profileId } : { profileId: undefined }),
      ...(lease.profileName ? { profileName: lease.profileName } : { profileName: undefined }),
      queuePosition: undefined,
      queueReason: undefined,
      updatedAt: new Date().toISOString(),
    };
    return { ...lease, driver: { ...lease.driver, owner: scope.owner } };
  }

  get(agentId: string): BrowserSessionDto | undefined {
    const session = this.sessions.get(agentId);
    if (session && this.managedBrowserEnabled) this.syncLocalState(session);
    return session ? publicDto(session) : undefined;
  }

  async promote(scope: BrowserScope, destination: BrowserScope, sessionId: string, expectedControlEpoch: number, persist: (profileId: string) => void): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    return this.serialized(session, async () => {
      this.assertAdmission(scope);
      if (this.ready(scope) !== session || session.dto.id !== sessionId) throw new BrowserSessionError("The browser changed before promotion.", 409);
      if (session.dto.controlOwner !== "operator" || session.dto.controlEpoch !== expectedControlEpoch) throw new BrowserSessionError("Take control of the current browser before saving it.", 409);
      if (session.dto.manualControl === "connecting") throw new BrowserSessionError("Finish or cancel the browser connection before saving it.", 409);
      if (session.dto.nextRunAgentId) throw new BrowserSessionError("Cancel pending agent access before saving this browser.", 409);
      if (session.dto.profileMode !== "trusted" || !session.dto.profileId || !session.dto.manualControl) throw new BrowserSessionError("This first saved-browser experiment requires a hosted browser opened with Remember sign-ins enabled. This browser has not been changed.", 409);
      if (this.sessions.has(destination.agentId)) throw new BrowserSessionError("A saved browser session already exists.", 409);
      // Move the projection out of Chat access synchronously with metadata.
      // A failed broker transition retains a fenced saved recovery obligation.
      this.retainedBrowsers.beforeWrite(session.dto);
      const cleanupSource: RetainedBrowserScope = { projectId: session.dto.projectId, agentId: session.dto.agentId, runId: session.dto.runId, conversationId: session.dto.conversationId, owner: session.dto.owner };
      persist(session.dto.profileId);
      session.cleanupSource = cleanupSource;
      this.sessions.delete(scope.agentId);
      session.dto = { ...session.dto, ...destination, conversationId: destination.conversationId,
        status: "opening", controlOwner: "operator", controlEpoch: session.dto.controlEpoch + 1 };
      this.sessions.set(destination.agentId, session);
      this.lifecycle(session, "saved_owner_committed");
      try {
        if (destination.owner && session.driver?.setOwner) await session.driver.setOwner(destination.owner);
        session.dto = { ...session.dto, status: "ready" };
        this.lifecycle(session, "promoted_to_saved_browser");
        session.cleanupSource = undefined;
      } catch (error) {
        session.dto = { ...session.dto, status: "failed", failure: "Saved browser custody committed, but the broker handoff is unconfirmed. Its resources remain retained; explicit recovery is required." };
        this.lifecycle(session, "saved_owner_handoff_pending");
        throw error;
      }
      return publicDto(session);
    });
  }

  listActive(projectId: string, conversationId?: string): BrowserSessionDto[] {
    return [...this.sessions.values()]
      .map(publicDto)
      .filter((session) =>
        session.projectId === projectId
        && (conversationId === undefined || session.conversationId === conversationId)
        && (session.status === "opening" || session.status === "ready"),
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  authorityStatus(allowRetained = false): { openings: number; active: number; pendingCleanup: number; retainedFailures: number } {
    const sessions = [...this.sessions.values()];
    return {
      openings: sessions.filter((session) => Boolean(session.opening)).length,
      active: sessions.filter((session) => Boolean(session.driver) && !(allowRetained && session.driver?.suspend && session.safeForRestart)).length,
      pendingCleanup: sessions.filter((session) => Boolean(
        session.closingDriver || session.cleanup || session.lateCleanups.size || session.cleanupError ||
        session.controlRevocationPending ||
        ((session.dto.status === "closed" || session.dto.status === "failed") &&
          (session.spawnHandles.size || (session.launchLease && session.launchFactoryPending))),
      )).length,
      retainedFailures: sessions.filter((session) => Boolean(session.cleanupError || session.controlRevocationError)).length,
    };
  }

  unresolvedRetainedCustody(peer: BrowserSessionManager, brokerGenerations?: ReadonlyMap<string, string>): number {
    const sessions = [...this.sessions.values(), ...peer.sessions.values()];
    try {
      return this.retainedBrowsers.snapshot().filter(entry => !sessions.some(session =>
        this.retainedBrowsers.matches(entry, session.dto) &&
        Boolean(entry.record?.launchGeneration) &&
        entry.record?.launchGeneration === session.retainedLaunchGeneration &&
        (!brokerGenerations || brokerGenerations.get(session.dto.id) === session.retainedLaunchGeneration) &&
        !session.retainedAdoptionUnconfirmed &&
        !session.closingDriver && !session.cleanup && !session.cleanupError &&
        (session.dto.status === "ready" && session.driver?.isAlive() ||
          session.dto.status === "opening" && (session.opening || session.spawnHandles.size)),
      )).length;
    } catch {
      // Unreadable inventory must also block resuming leases.
      return 1;
    }
  }

  authorityBlockers(kind: "run_browser" | "project_browser", allowRetained = false): Array<{
    kind: "run_browser" | "project_browser";
    reason: string;
    projectId: string;
    agentId: string;
    runId: string;
    sessionId: string;
    status: string;
  }> {
    return [...this.sessions.values()].flatMap((session) => {
      const reasons = [
        session.opening ? "launch opening" : undefined,
        session.driver && !(allowRetained && session.driver.suspend && session.safeForRestart) ? "live browser authority" : undefined,
        session.closingDriver || session.cleanup || session.lateCleanups.size ? "cleanup pending" : undefined,
        session.cleanupError ? `cleanup failed: ${session.cleanupError}` : undefined,
        session.controlRevocationPending ? "operator handoff cleanup pending" : undefined,
        session.controlRevocationError ? session.controlRevocationError : undefined,
        (session.dto.status === "closed" || session.dto.status === "failed") &&
          (session.spawnHandles.size || (session.launchLease && session.launchFactoryPending))
          ? "published launch authority pending cleanup"
          : undefined,
      ].filter((reason): reason is string => Boolean(reason));
      if (reasons.length === 0) return [];
      return [{
        kind,
        reason: reasons.join("; "),
        projectId: session.dto.projectId,
        agentId: session.dto.agentId,
        runId: session.dto.runId,
        sessionId: session.dto.id,
        status: session.dto.status,
      }];
    });
  }

  private owned(scope: BrowserScope): ManagedSession {
    const session = this.sessions.get(scope.agentId);
    if (!session || !sameScope(session.dto, scope)) {
      throw new BrowserSessionError("browser session does not belong to this project, agent, conversation, and run", 404);
    }
    return session;
  }

  private syncLocalState(session: ManagedSession): void {
    const localDisconnectReason = session.driver?.localDisconnectReason?.();
    if (session.dto.status === "failed" && localDisconnectReason && session.dto.localDisconnectReason) {
      session.dto = { ...session.dto, localDisconnectReason, localFallbackEligible: session.driver?.localFallbackEligible?.(),
        localActionUncertain: session.driver?.localActionUncertain?.() };
      return;
    }
    if (session.dto.status === "ready" && localDisconnectReason) {
      session.nextRun = undefined;
      session.lastFrame = undefined;
      session.agentActivity = undefined;
      session.dto = { ...session.dto, status: "failed", localDisconnectReason, localPaused: true,
        localFallbackEligible: session.driver?.localFallbackEligible?.(), localActionUncertain: session.driver?.localActionUncertain?.(),
        controlOwner: "operator", controlEpoch: session.dto.controlEpoch + 1, nextRunAgentId: undefined,
        activePageId: undefined, pages: [], url: undefined, title: undefined, pendingFileChooser: undefined,
        pageRevision: session.dto.pageRevision + 1, frameRevision: session.dto.frameRevision + 1,
        failure: localDisconnectReason === "stopped" ? "Chrome sharing stopped." : "Chrome is offline. Check its last action before continuing." };
      this.lifecycle(session, `local_browser_${localDisconnectReason}`);
      return;
    }
    if (session.dto.status === "ready" && session.driver?.suspend && !session.driver.isAlive()) {
      session.nextRun = undefined;
      session.dto = { ...session.dto, status: "failed", controlOwner: "operator", controlEpoch: session.dto.controlEpoch + 1, nextRunAgentId: undefined,
        failure: "The browser or its display is unavailable. This can happen if Chrome exits or the browser service cannot be reached. No replacement was opened. Reopening does not guarantee recovery of unsaved forms." };
      this.lifecycle(session, "browser_service_unavailable");
      return;
    }
    const revision = session.driver?.controlRevision?.();
    if (revision === undefined || session.dto.status !== "ready") return;
    const changed = session.localRevision !== undefined && session.localRevision !== revision;
    session.localRevision = revision;
    const manualControl = session.driver?.manualState?.();
    session.dto = { ...session.dto, localPaused: session.driver?.paused?.(), manualControl,
      localActionUncertain: session.driver?.localActionUncertain?.(),
      controlOwner: (manualControl && manualControl !== "automation") || (changed && session.dto.location === "local") ||
        (session.driver?.localDisconnectReason && session.driver.paused?.()) ? "operator" : session.dto.controlOwner,
      controlEpoch: session.dto.controlEpoch + (changed ? 1 : 0) };
    if (changed) {
      session.nextRun = undefined;
      session.dto = { ...session.dto, nextRunAgentId: undefined };
      session.lastFrame = undefined;
      session.agentActivity = undefined;
      this.lifecycle(session, session.dto.manualControl ? `hosted_${session.dto.manualControl}` : session.dto.localPaused ? "local_manual_pause" : "local_explicit_resume");
    }
  }

  private ready(scope: BrowserScope): ManagedSession & { driver: BrowserDriver } {
    this.assertManagedBrowserEnabled();
    const session = this.owned(scope);
    this.syncLocalState(session);
    if (session.dto.status !== "ready" || !session.driver) {
      const status = session.dto.status;
      const failure = session.dto.failure ? ` ${redactBrowserText(session.dto.failure).slice(0, 2_000)}` : "";
      const guidance = status === "opening"
        ? "Launch is still pending. Inspect again after it completes; no action was applied."
        : status === "failed"
          ? "Inspect launcher/browser diagnostics, then explicitly reopen when safe; no action was applied by this request."
          : "Explicitly open a browser before acting; no action was applied.";
      throw new BrowserSessionError(`Browser session is ${status}.${failure} ${guidance}`, 409, `browser_${status}`);
    }
    return session as ManagedSession & { driver: BrowserDriver };
  }

  private lifecycle(session: ManagedSession, reason?: string): void {
    if (reason !== "prepared_for_application_restart" && reason !== "application_detached") this.markActivity(session);
    if ((session.driver?.suspend || this.retainShared) && session.dto.location === "hosted" && (session.dto.status === "opening" || session.dto.status === "ready") &&
        (!session.cleanupSource || reason === "promoted_to_saved_browser")) {
      // Checkpoint identity, not page content, credentials, or outstanding grants.
      const { id, projectId, agentId, runId, profileId, profileMode, controlEpoch, openedAt, privateSignIn, owner, conversationId } = session.dto;
      const body = JSON.stringify({ ...(session.runtimeForm && { guardedRuntimeForm: true }), checkpointVersion: session.retainedLaunchGeneration ? 3 : 2, id, projectId, agentId, runId, profileId, profileMode, controlEpoch, openedAt, privateSignIn, owner, conversationId, launchGeneration: session.retainedLaunchGeneration });
      this.retainedBrowsers.write(session.dto, body, session.cleanupSource);
    }
    this.emit(session.dto, {
      type: "browser_session",
      sessionId: session.dto.id,
      executionId: session.dto.runId,
      status: session.dto.status,
      controlOwner: session.dto.controlOwner,
      controlEpoch: session.dto.controlEpoch,
      ...(session.dto.url ? { url: session.dto.url } : {}),
      ...(session.dto.title ? { title: session.dto.title } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  private async serialized<T>(session: ManagedSession, work: () => Promise<T>, affectsRestartReadiness = true): Promise<T> {
    if (affectsRestartReadiness) this.markActivity(session);
    const result = session.queue.then(work, work);
    session.queue = result.catch(() => undefined);
    return result;
  }

  private markActivity(session: ManagedSession): void {
    session.safeForRestart = false;
    session.activityGeneration = (session.activityGeneration ?? 0) + 1;
  }

  private authority(handle: BrowserTerminationHandle): object {
    return handle.terminationAuthority ?? handle;
  }

  private async closeHandle(handle: BrowserTerminationHandle | undefined): Promise<void> {
    if (!handle) return;
    const authority = this.authority(handle);
    const inProgress = this.closingAuthorities.get(authority);
    if (inProgress) return inProgress;
    const closing = handle.close().catch((error) => {
      this.closingAuthorities.delete(authority);
      throw error;
    });
    this.closingAuthorities.set(authority, closing);
    await closing;
  }

  private retainedHandles(session: ManagedSession): BrowserTerminationHandle[] {
    const byAuthority = new Map<object, BrowserTerminationHandle>();
    // Prefer a ready/closing driver over its spawn-time fallback handle so an
    // ordinary close performs the driver's complete protocol exactly once.
    for (const handle of [session.driver, session.closingDriver, ...session.spawnHandles]) {
      if (handle) byAuthority.set(this.authority(handle), byAuthority.get(this.authority(handle)) ?? handle);
    }
    return [...byAuthority.values()];
  }

  private hasAuthority(session: ManagedSession, authority: object): boolean {
    return this.retainedHandles(session).some((handle) => this.authority(handle) === authority);
  }

  private discardSpawnAuthority(session: ManagedSession, authority: object): void {
    for (const published of session.spawnHandles) {
      if (this.authority(published) === authority) session.spawnHandles.delete(published);
    }
  }

  /** A factory callback after readiness cannot expand the ready driver's
   * process authority. Contain only the newly published distinct authority so
   * the canonical ready session remains usable and truthful. */
  private closeLateSpawnAuthority(session: ManagedSession, handle: BrowserTerminationHandle): void {
    const authority = this.authority(handle);
    const cleanup = this.closeHandle(handle).then(
      () => this.discardSpawnAuthority(session, authority),
      (error: unknown) => {
        session.cleanupError = error instanceof Error ? error.message : String(error);
        this.lifecycle(session, `late browser authority cleanup did not complete: ${session.cleanupError}`);
        throw error;
      },
    );
    session.lateCleanups.add(cleanup);
    void cleanup.finally(() => session.lateCleanups.delete(cleanup)).catch(() => undefined);
  }

  /** Close every process authority retained by a session, clearing only handles
   * whose whole-process shutdown was observed. Failed handles remain attached
   * to the session so later cleanup and readiness checks cannot lose them. */
  private async performRetainedCleanup(session: ManagedSession): Promise<void> {
    while (true) {
      // A full lifecycle close joins any authority-specific late cleanup first.
      // If it failed, closeHandle released its coalescing entry and this pass
      // retries that exact retained authority alongside the session driver.
      const lateCleanups = [...session.lateCleanups];
      if (lateCleanups.length) await Promise.allSettled(lateCleanups);
      const handles = this.retainedHandles(session);
      if (!handles.length) {
        if (session.retainedAdoptionUnconfirmed) {
          throw new BrowserSessionError("Retained browser adoption is unconfirmed. Broker recovery must prove cleanup before replacement.", 409, "browser_recovery_required");
        }
        const uploadDirs = [...session.stagedUploadDirs.keys()];
        const uploadResults = await Promise.allSettled(
          uploadDirs.map((directory) => fs.rm(directory, { recursive: true, force: true })),
        );
        const uploadFailures = uploadResults.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        uploadResults.forEach((result, index) => {
          if (result.status === "fulfilled") session.stagedUploadDirs.delete(uploadDirs[index]!);
        });
        if (uploadFailures.length) {
          session.cleanupError = uploadFailures
            .map((error) => error instanceof Error ? error.message : String(error))
            .join("; ");
          throw new AggregateError(uploadFailures, "browser upload cleanup did not complete");
        }
        const publication = session.spawnPublication;
        if (session.launchLease && session.launchFactoryPending &&
            !(publication?.sealed && publication.coversReturnedDriver)) {
          // Cancellation may arrive before a delayed factory publishes a
          // process. Retain the exclusive trusted-profile lease until that
          // factory settles, or until a final published authority proves it
          // covers every process the factory can still return.
          return;
        }
        session.cleanupError = undefined;
        session.launchLease?.release();
        session.launchLease = undefined;
        return;
      }
      const results = await Promise.allSettled(handles.map((handle) => this.closeHandle(handle)));
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      results.forEach((result, index) => {
        if (result.status !== "fulfilled") return;
        session.observedTermination = true;
        const handle = handles[index]!;
        const authority = this.authority(handle);
        if (session.driver && this.authority(session.driver) === authority) session.driver = undefined;
        if (session.closingDriver && this.authority(session.closingDriver) === authority) session.closingDriver = undefined;
        this.discardSpawnAuthority(session, authority);
      });
      if (failures.length) {
        session.cleanupError = failures.map((error) => error instanceof Error ? error.message : String(error)).join("; ");
        throw new AggregateError(failures, `browser cleanup did not complete: ${session.cleanupError}`);
      }
      // A spawn callback can publish another handle while an earlier close is
      // in flight. Loop until one pass observes the retained set empty.
    }
  }

  private closeRetainedHandles(session: ManagedSession): Promise<void> {
    if (session.cleanup) return session.cleanup;
    const cleanup = this.performRetainedCleanup(session);
    session.cleanup = cleanup;
    cleanup.then(
      () => { if (session.cleanup === cleanup) session.cleanup = undefined; },
      () => { if (session.cleanup === cleanup) session.cleanup = undefined; },
    );
    return cleanup;
  }

  private registerSpawnHandle(
    scope: BrowserScope,
    session: ManagedSession,
    lifecycleEpoch: number,
    publication: SpawnPublication,
    handle: BrowserTerminationHandle,
    options: BrowserSpawnPublicationOptions = {},
  ): void {
    const wasSealed = publication.sealed;
    if (options.complete) publication.finish(options.coversReturnedDriver);
    const authority = this.authority(handle);
    // Duplicate callbacks and spawn/driver handles sharing one explicit
    // termination authority never create another close obligation.
    if (this.hasAuthority(session, authority)) return;
    session.spawnHandles.add(handle);
    if (this.sessions.get(scope.agentId) === session &&
        (wasSealed || session.dto.status === "ready" ||
          (session.dto.status === "opening" && session.lifecycleEpoch !== lifecycleEpoch))) {
      this.closeLateSpawnAuthority(session, handle);
      return;
    }
    if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening" ||
        session.lifecycleEpoch !== lifecycleEpoch) {
      // Cleanup has already fenced this opening. Start closing immediately;
      // close() observes the same coalesced authority attempt.
      void this.closeRetainedHandles(session).catch(() => undefined);
    }
  }

  private assertLifecycle(
    scope: BrowserScope,
    session: ManagedSession,
    driver: BrowserDriver,
    lifecycleEpoch: number,
  ): void {
    if (!scope.hostCleanup) this.assertAdmission(scope);
    if (this.sessions.get(scope.agentId) !== session || session.driver !== driver ||
        session.dto.status !== "ready" || session.lifecycleEpoch !== lifecycleEpoch) {
      throw new BrowserSessionError("browser session changed while the action was running", 409);
    }
  }

  private pageAction<T>(
    scope: BrowserScope,
    session: ManagedSession & { driver: BrowserDriver },
    owner: BrowserControlOwner | undefined,
    expectedControlEpoch: number | undefined,
    work: (driver: BrowserDriver) => Promise<T>,
  ): Promise<T>;
  private pageAction<T, U>(
    scope: BrowserScope,
    session: ManagedSession & { driver: BrowserDriver },
    owner: BrowserControlOwner | undefined,
    expectedControlEpoch: number | undefined,
    work: (driver: BrowserDriver) => Promise<T>,
    commit: (result: T) => U,
    affectsRestartReadiness?: boolean,
    onUncertain?: () => void,
    finalGrant?: ManagedSession["finalSubmission"],
    fixtureGrant?: ManagedSession["guardedFixtureBinding"],
  ): Promise<U>;
  private async pageAction<T, U>(
    scope: BrowserScope,
    session: ManagedSession & { driver: BrowserDriver },
    owner: BrowserControlOwner | undefined,
    expectedControlEpoch: number | undefined,
    work: (driver: BrowserDriver) => Promise<T>,
    commit?: (result: T) => U,
    affectsRestartReadiness = true,
    onUncertain?: () => void,
    finalGrant?: ManagedSession["finalSubmission"],
    fixtureGrant?: ManagedSession["guardedFixtureBinding"],
  ): Promise<T | U> {
    if (this.ready(scope) !== session) {
      throw new BrowserSessionError("browser session changed before the action could start", 409);
    }
    const driver = session.driver;
    this.syncLocalState(session);
    const driverRevision = driver.controlRevision?.();
    const lifecycleEpoch = session.lifecycleEpoch;
    const controlEpoch = expectedControlEpoch ?? session.dto.controlEpoch;
    return this.serialized(session, async (): Promise<T | U> => {
      this.syncLocalState(session);
      if (driver.controlRevision?.() !== driverRevision || (owner && driver.paused?.())) throw new BrowserSessionError("Local browser control paused or changed. This action was discarded.", 409);
      this.assertLifecycle(scope, session, driver, lifecycleEpoch);
      if (owner) this.assertControl(session, owner, controlEpoch);
      if (owner === "agent" && affectsRestartReadiness && session.finalSubmission && session.finalSubmission !== finalGrant) {
        throw new BrowserSessionError("This browser grant permits observation and its approved final selector click.", 409, "hosted_submission_final_only");
      }
      if (affectsRestartReadiness && session.guardedFixtureBinding?.preparedPacket && session.guardedFixtureBinding !== fixtureGrant) {
        throw new BrowserSessionError("Finish or close this prepared fixture browser before sending other browser input.", 409, "browser_preparation_pending");
      }
      driver.setActionActor?.(owner);
      if (owner === "agent" && affectsRestartReadiness && session.preflightGrant?.epoch === controlEpoch) {
        // Record before calling a driver. A missed acknowledgment cannot clear this flag.
        session.preflightGrant.effectPossible = true;
      }
      const mutationRevision = driver.localMutationRevision?.();
      const wasUncertain = driver.localActionUncertain?.();
      try {
        const result = await work(driver);
        this.syncLocalState(session);
        if (driver.controlRevision?.() !== driverRevision) throw new BrowserSessionError("Local browser control changed. This result was discarded.", 409);
        this.assertLifecycle(scope, session, driver, lifecycleEpoch);
        if (owner) this.assertControl(session, owner, controlEpoch);
        return commit ? commit(result) : result;
      } catch (error) {
        if (driver.localMutationRevision?.() !== mutationRevision) driver.markLocalActionUncertain?.();
        if (!wasUncertain && driver.localActionUncertain?.()) onUncertain?.();
        throw error;
      } finally {
        driver.setActionActor?.(undefined);
      }
    }, affectsRestartReadiness);
  }

  private async failReadiness(
    scope: BrowserScope,
    session: ManagedSession,
    createdDriver: BrowserDriver | undefined,
    error: unknown,
  ): Promise<never> {
    if (createdDriver) session.closingDriver = createdDriver;
    let cleanupError: unknown;
    try {
      await this.closeRetainedHandles(session);
    } catch (closeError) {
      cleanupError = closeError;
    }
    if (session.driver === createdDriver) session.driver = undefined;
    const failure = redactBrowserText(error instanceof Error ? error.message : String(error));
    if (this.sessions.get(scope.agentId) === session && session.dto.status === "opening") {
      session.dto = { ...session.dto, status: "failed", failure, updatedAt: new Date().toISOString() };
      this.lifecycle(session, failure);
    }
    if (cleanupError) {
      throw new AggregateError([error, cleanupError], "browser readiness and cleanup failed");
    }
    if (error instanceof BrowserSessionError) throw error;
    throw new BrowserSessionError(failure, 503);
  }

  open(scope: BrowserScope, url?: string, initialOwner: BrowserControlOwner = "agent", localFactory?: BrowserDriverFactory, nativeManual = false, connectOnOpen = false, runtimeForm?: RuntimeFormBrowserInput & { authority: NonNullable<ManagedSession["runtimeForm"]> }): Promise<BrowserSessionDto> {
    this.assertAdmission(scope);
    this.assertRecoveredBeforeOpen?.();
    if (connectOnOpen && !nativeManual) throw new BrowserSessionError("An initial Chrome connection requires an owned native browser.", 409);
    if (nativeManual && (localFactory || initialOwner !== "operator")) throw new BrowserSessionError("Manual hosted sessions must be opened by the operator.", 409);
    const initialUrl = nativeManual && url ? validateBrowserUrl(url) : undefined;
    const existing = this.sessions.get(scope.agentId);
    if (existing?.dto.status === "ready") {
      if (!sameScope(existing.dto, scope)) {
        return Promise.reject(new BrowserSessionError("another run owns this agent's browser session", 409));
      }
      return url ? this.navigate(scope, url, initialOwner) : Promise.resolve(publicDto(existing));
    }
    if (existing?.opening) {
      if (!sameScope(existing.dto, scope)) {
        return Promise.reject(new BrowserSessionError("another run owns this agent's browser session", 409));
      }
      return existing.opening;
    }
    const now = new Date().toISOString();
    const launchDescription = localFactory || runtimeForm ? { profileMode: "disposable" as const } : this.launchDescription(scope);
    const session: ManagedSession = {
      retainedLaunchGeneration: this.retainShared && !localFactory ? randomUUID() : undefined,
      runtimeForm: runtimeForm?.authority,
      dto: {
        id: randomUUID(),
        ...scope,
        status: "opening",
        location: localFactory ? "local" : "hosted",
        ...launchDescription,
        controlOwner: initialOwner,
        controlEpoch: 1,
        capabilities: localFactory ? { multiPage: true, fileUpload: true, hostedHeaded: false, persistentProfiles: false } : browserRuntimeCapabilities(),
        pages: [],
        pageRevision: 0,
        frameRevision: 0,
        openedAt: now,
        updatedAt: now,
      },
      spawnHandles: new Set(),
      lateCleanups: new Set(),
      stagedUploadDirs: new Map(),
      queue: Promise.resolve(),
      lifecycleEpoch: 1,
      launchAbort: new AbortController(),
      launchFactoryPending: false,
    };
    const publication = spawnPublication();
    session.spawnPublication = publication;
    const replacementEpoch = existing ? ++existing.lifecycleEpoch : undefined;
    let installed = false;
    let opening!: Promise<BrowserSessionDto>;
    opening = (async () => {
      let createdDriver: BrowserDriver | undefined;
      try {
        if (!localFactory && this.verifyManagedOpen) await this.verifyManagedOpen();
        if (existing) {
          await existing.queue.catch(() => undefined);
          // existing.opening now names this replacement, not the old factory.
          // Retire only the old exact reference; close(existing) would await us.
          const retained = this.retainedBrowsers.beginCleanup(existing.dto);
          if (existing.launchFactoryPending) {
            throw new BrowserSessionError("Browser replacement must wait for its previous factory to settle.", 409, "browser_recovery_required");
          }
          await this.closeRetainedHandles(existing);
          await recoverBrowserResidue(this.dataDir);
          // Recovery yields too. Join any authority published during that gap
          // before synchronously retiring the reference and replacing its owner.
          await this.closeRetainedHandles(existing);
          if (this.sessions.get(scope.agentId) !== existing || existing.lifecycleEpoch !== replacementEpoch) {
            throw new BrowserSessionError("browser session changed while replacement cleanup was running", 409);
          }
          if (existing.launchFactoryPending || existing.launchLease || existing.retainedAdoptionUnconfirmed ||
              this.retainedHandles(existing).length || existing.lateCleanups.size || existing.cleanupError) {
            throw new BrowserSessionError("Browser replacement requires completed cleanup of its previous factory and retained authority.", 409, "browser_recovery_required");
          }
          this.retainedBrowsers.finishCleanup(retained, existing.observedTermination === true);
        } else {
          await recoverBrowserResidue(this.dataDir);
          if (this.sessions.has(scope.agentId)) {
            throw new BrowserSessionError("Another browser opening already owns this scope.", 409, "browser_recovery_required");
          }
        }
        // No await may separate this deletion fence from installing the session.
        // A deletion beginning afterward will observe the installed opening in
        // its identity-based browser scan and abort it.
        this.assertAdmission(scope);
        this.sessions.set(scope.agentId, session);
        installed = true;
        this.lifecycle(session, "open_requested");
        const launch = localFactory ? undefined : await this.acquireLaunch(scope, session, launchDescription);
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") {
          launch?.release();
          session.launchLease = undefined;
          throw new BrowserSessionError("browser session closed while it was waiting to open", 409);
        }
        session.launchFactoryPending = true;
        try {
          createdDriver = await (localFactory ?? this.createDriver)(session.dto.id, (level, text) => {
            if (this.sessions.get(session.dto.agentId) !== session || session.dto.status !== "ready") return;
            this.emit(session.dto, {
              type: "browser_console",
              sessionId: session.dto.id,
              executionId: scope.runId,
              level,
              text: redactBrowserText(text).slice(0, MAX_CONSOLE_TEXT),
            });
          }, (handle, options) => this.registerSpawnHandle(session.dto, session, 1, publication, handle, options),
          (event) => this.commitPageEvent(session.dto, session, 1, event), {
            ...(nativeManual ? { ...launch?.driver, nativeManual: true, initialUrl, connectOnOpen } : { ...launch?.driver, nativeManual: false }),
            owner: scope.owner,
            runtimeForm: runtimeForm && { packet: runtimeForm.packet, artifact: runtimeForm.artifact, admission: runtimeForm.admission },
            retainedLaunchGeneration: session.retainedLaunchGeneration,
            signal: session.launchAbort.signal,
          });
        } finally {
          session.launchFactoryPending = false;
        }
        publication.finish();
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was opening", 409);
        }
        session.driver = createdDriver;
        session.dto.capabilities = { ...session.dto.capabilities, retainedAcrossAppRestart: !runtimeForm && Boolean(createdDriver.suspend), nativeDisplay: Boolean(createdDriver.resizeDesktop) };
        if (createdDriver.submissionClick) session.dto.capabilities.submissionClick = true;
        if (process.platform !== "win32" && createdDriver.clickBoundSubmission) session.dto.capabilities.boundSubmissionClick = true;
        if (runtimeForm) {
          const state = await createdDriver.runtimeFormState?.();
          if (state?.status !== "preparing") throw new BrowserSessionError("A compatible guarded browser broker is required.", 409);
        }
        if (url && !nativeManual) await createdDriver.navigate(validateBrowserUrl(url));
        if (this.sessions.get(scope.agentId) !== session || session.driver !== createdDriver || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was opening", 409);
        }
        const pages = await createdDriver.pages();
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.driver !== createdDriver || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was opening", 409);
        }
        session.dto = { ...session.dto, status: "ready", localPaused: createdDriver.paused?.(), manualControl: createdDriver.manualState?.() };
        session.localRevision = createdDriver.controlRevision?.();
        this.updatePages(session, pages);
        this.lifecycle(session, "opened");
        return publicDto(session);
      } catch (error) {
        publication.finish();
        if (!installed) throw error;
        return await this.failReadiness(scope, session, createdDriver, error);
      } finally {
        if (session.opening === opening) session.opening = undefined;
        if (session.spawnPublication === publication) session.spawnPublication = undefined;
        if (existing?.opening === opening) existing.opening = undefined;
      }
    })();
    session.opening = opening;
    if (existing) existing.opening = opening;
    return opening;
  }

  async reconnect(scope: BrowserScope): Promise<BrowserSessionDto> {
    this.assertRecoveredBeforeOpen?.();
    this.assertManagedBrowserEnabled();
    if (this.owned(scope).dto.manualControl) throw new BrowserSessionError("Use Resume agent control to keep this manual browser and its open tabs. Close it explicitly before starting a replacement.", 409);
    this.assertAdmission(scope);
    const session = this.owned(scope);
    if (session.runtimeForm) {
      throw new BrowserSessionError("Reopen the exact approved packet through the guarded form contract.", 409, "guarded_form_browser_required");
    }
    if (session.dto.location === "local") throw new BrowserSessionError("Disconnect and reconnect the tab from the local browser extension.", 409);
    if (session.dto.status === "opening" && session.opening) return session.opening;
    if (this.verifyManagedOpen) {
      const epoch = session.lifecycleEpoch;
      await this.verifyManagedOpen();
      this.assertAdmission(scope);
      if (this.owned(scope) !== session || session.lifecycleEpoch !== epoch) {
        throw new BrowserSessionError("Browser session changed during reconnect verification.", 409, "browser_recovery_required");
      }
    }
    const retained = this.retainedBrowsers.beginCleanup(session.dto);
    if (retained && !this.retainedHandles(session).length && !session.observedTermination) {
      throw new BrowserSessionError("Retained browser reconnect has no confirmed termination authority.", 409, "browser_recovery_required");
    }
    const previousUrl = session.replayUrl;
    const previousDriver = session.driver;
    session.driver = undefined;
    if (previousDriver) session.closingDriver = previousDriver;
    session.lifecycleEpoch += 1;
    const reconnectEpoch = session.lifecycleEpoch;
    const publication = spawnPublication();
    session.launchAbort = new AbortController();
    session.spawnPublication = publication;
    session.dto = {
      ...session.dto,
      status: "opening",
      failure: undefined,
      // Reconnection replaces process authority, not interaction authority.
      // Preserve the explicit operator/Agent owner across the restart.
      controlEpoch: session.dto.controlEpoch + 1,
      updatedAt: new Date().toISOString(),
    };
    session.lastFrame = undefined;
    session.frameCapture = undefined;
    let reconnecting!: Promise<BrowserSessionDto>;
    reconnecting = (async () => {
      let createdDriver: BrowserDriver | undefined;
      try {
        // The epoch/status fence rejects completion from the old driver before
        // we wait for its queued command and replace the process.
        await session.queue.catch(() => undefined);
        await this.closeRetainedHandles(session);
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was reconnecting", 409);
        }
        this.retainedBrowsers.finishCleanup(retained, session.observedTermination === true);
        session.observedTermination = false;
        session.retainedLaunchGeneration = this.retainShared ? randomUUID() : undefined;
        this.lifecycle(session, "reconnect_requested");
        const launchDescription: BrowserLaunchDescription = {
          profileMode: session.dto.profileMode,
          ...(session.dto.profileId ? { profileId: session.dto.profileId } : {}),
          ...(session.dto.profileName ? { profileName: session.dto.profileName } : {}),
        };
        const launch = await this.acquireLaunch(scope, session, launchDescription);
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") {
          launch?.release();
          session.launchLease = undefined;
          throw new BrowserSessionError("browser session closed while it was waiting to reconnect", 409);
        }
        session.launchFactoryPending = true;
        try {
          createdDriver = await this.createDriver(session.dto.id, (level, text) => {
            if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "ready") return;
            this.emit(scope, {
              type: "browser_console", sessionId: session.dto.id, executionId: scope.runId,
              level, text: redactBrowserText(text).slice(0, MAX_CONSOLE_TEXT),
            });
          }, (handle, options) => this.registerSpawnHandle(scope, session, reconnectEpoch, publication, handle, options),
          (event) => this.commitPageEvent(scope, session, reconnectEpoch, event), {
            ...launch?.driver,
            owner: scope.owner,
            retainedLaunchGeneration: session.retainedLaunchGeneration,
            signal: session.launchAbort.signal,
          });
        } finally {
          session.launchFactoryPending = false;
        }
        publication.finish();
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was reconnecting", 409);
        }
        session.driver = createdDriver;
        if (previousUrl && previousUrl !== "about:blank") await createdDriver.navigate(validateBrowserUrl(previousUrl));
        const pages = await createdDriver.pages();
        this.assertAdmission(scope);
        if (this.sessions.get(scope.agentId) !== session || session.driver !== createdDriver || session.dto.status !== "opening") {
          throw new BrowserSessionError("browser session closed while it was reconnecting", 409);
        }
        session.dto = { ...session.dto, status: "ready" };
        this.updatePages(session, pages);
        this.lifecycle(session, "reconnected");
        return publicDto(session);
      } catch (error) {
        publication.finish();
        return await this.failReadiness(scope, session, createdDriver, error);
      } finally {
        if (session.opening === reconnecting) session.opening = undefined;
        if (session.spawnPublication === publication) session.spawnPublication = undefined;
      }
    })();
    session.opening = reconnecting;
    return reconnecting;
  }

  private async clearRetainedUploads(
    session: ManagedSession,
    driver: BrowserDriver | undefined,
    pageId?: string,
    uploadId?: string,
  ): Promise<void> {
    const uploadDirs = [...session.stagedUploadDirs.entries()]
      .filter(([, assignment]) =>
        (pageId === undefined || assignment.pageId === pageId)
        && (uploadId === undefined || assignment.uploadId === uploadId),
      )
      .map(([directory]) => directory);
    if (!uploadDirs.length) return;
    if (driver) await driver.clearUploadedFiles(pageId, uploadId);
    const results = await Promise.allSettled(
      uploadDirs.map((directory) => fs.rm(directory, { recursive: true, force: true })),
    );
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    results.forEach((result, index) => {
      if (result.status === "fulfilled") session.stagedUploadDirs.delete(uploadDirs[index]!);
    });
    if (failures.length) throw new AggregateError(failures, "browser upload cleanup did not complete");
  }

  authorizeNextRun(scope: BrowserScope, agentId: string | undefined, expectedEpoch: number, browser?: ChromeBrowserGrantMode): BrowserSessionDto {
    const session = this.ready(scope);
    this.assertControl(session, "operator", expectedEpoch);
    session.dto = { ...session.dto, nextRunAgentId: agentId, controlEpoch: session.dto.controlEpoch + 1 };
    session.nextRun = agentId ? { agentId, epoch: session.dto.controlEpoch, browser } : undefined;
    this.lifecycle(session, agentId ? "next_run_authorized" : "next_run_revoked");
    return publicDto(session);
  }

  nextRunBrowser(scope: BrowserScope, agentId?: string, runId?: string, conversationId?: string): ChromeBrowserGrantMode | undefined {
    const session = this.sessions.get(scope.agentId), grant = session?.nextRun;
    if (!session || !sameScope(session.dto, scope) || !grant) return undefined;
    if (agentId && (grant.agentId !== agentId || grant.runId !== runId || grant.conversationId !== conversationId)) return undefined;
    return grant.browser;
  }

  bindNextRun(scope: BrowserScope, agentId: string, runId: string, conversationId?: string): void {
    if (!this.managedBrowserEnabled) return;
    const session = this.sessions.get(scope.agentId), grant = session?.nextRun;
    if (!session || !sameScope(session.dto, scope) || !grant || grant.agentId !== agentId) return;
    if (grant.runId && grant.runId !== runId) { this.expireNextRun(scope, agentId); return; }
    grant.runId = runId; grant.conversationId = conversationId;
  }

  expireNextRun(scope: BrowserScope, agentId: string, runId?: string): void {
    const session = this.sessions.get(scope.agentId), grant = session?.nextRun;
    if (!session || !grant || grant.agentId !== agentId || (runId && grant.runId !== runId)) return;
    session.nextRun = undefined; session.dto = { ...session.dto, nextRunAgentId: undefined };
  }

  async claimNextRun(scope: BrowserScope, agentId: string, runId: string, conversationId?: string): Promise<boolean> {
    if (!this.managedBrowserEnabled) return false;
    const session = this.sessions.get(scope.agentId), grant = session?.nextRun;
    if (!session || !sameScope(session.dto, scope) || !grant || grant.agentId !== agentId || grant.runId !== runId || grant.conversationId !== conversationId) return false;
    if (grant.claim) return grant.claim;
    grant.claim = (async () => {
      try { await this.setControl({ ...scope, actorAgentId: agentId, actorRunId: runId }, "agent", grant.epoch); return true; }
      finally { if (session.nextRun === grant) { session.nextRun = undefined; session.dto = { ...session.dto, nextRunAgentId: undefined }; } }
    })();
    return grant.claim;
  }

  /** Internal transport capability: never serialize this path into a DTO. */
  manualDesktopSocket(scope: BrowserScope, sessionId: string, expectedEpoch: number): string {
    const session = this.ready(scope);
    if (session.guardedFixtureBinding?.preparedPacket || session.dto.id !== sessionId ||
        session.dto.controlEpoch !== expectedEpoch || !session.driver.manualSocket) throw new BrowserSessionError("Manual browser access changed. Reconnect the view.", 409);
    if (session.dto.capabilities.nativeDisplay) return session.driver.manualSocket(session.dto.controlOwner !== "operator");
    if (session.dto.controlOwner !== "operator") throw new BrowserSessionError("Take control before using the manual browser.", 409);
    const state = session.driver.manualState?.();
    if (state !== "manual" && state !== "connecting") throw new BrowserSessionError("Manual browser access is not active.", 409);
    return session.driver.manualSocket();
  }

  async resizeDesktop(scope: BrowserScope, sessionId: string, expectedEpoch: number, size: BrowserViewportSize): Promise<void> {
    const session = this.ready(scope);
    if (session.dto.id !== sessionId || session.dto.controlEpoch !== expectedEpoch || session.dto.controlOwner !== "operator" || !session.driver.resizeDesktop) throw new BrowserSessionError("Browser display control changed.", 409);
    // Native display geometry is permitted while the agent connection is disconnected.
    // Keep queue/lifecycle fencing, but do not apply the agent-action guard.
    await this.pageAction(scope, session, undefined, expectedEpoch, async driver => {
      if (session.dto.controlEpoch !== expectedEpoch || session.dto.controlOwner !== "operator") throw new BrowserSessionError("Browser display control changed.", 409);
      await driver.resizeDesktop!(size);
      if (session.dto.controlEpoch !== expectedEpoch || session.dto.controlOwner !== "operator") throw new BrowserSessionError("Browser display control changed.", 409);
    });
  }

  async pauseHostedAutomation(scope: BrowserScope, expectedEpoch: number): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    if (session.guardedFixtureBinding?.preparedPacket || session.dto.controlEpoch !== expectedEpoch || !session.driver.pauseAutomation) throw new BrowserSessionError("Browser control changed or native manual control is unavailable.", 409);
    const driver = session.driver, lifecycleEpoch = session.lifecycleEpoch;
    // Disconnect immediately, ahead of the action queue: pending input must not
    // complete after the user starts entering credentials in the native view.
    session.dto.privateSignIn = true;
    this.lifecycle(session, "hosted_private_sign_in");
    await driver.pauseAutomation!();
    this.assertLifecycle(scope, session, driver, lifecycleEpoch);
    this.syncLocalState(session);
    session.dto = { ...session.dto, controlOwner: "operator", pendingFileChooser: undefined };
    session.lastFrame = undefined;
    session.agentActivity = undefined;
    this.lifecycle(session, "hosted_manual_takeover");
    return publicDto(session);
  }

  async resumeHostedAutomation(scope: BrowserScope, expectedEpoch: number, automatic = false): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    if (automatic && session.dto.privateSignIn) throw new BrowserSessionError("Private sign-in is active. Choose Done signing in to return to browsing.", 409);
    if (session.dto.controlEpoch !== expectedEpoch || session.dto.controlOwner !== "operator" || session.driver.manualState?.() !== "manual" || !session.driver.resumeAutomation) throw new BrowserSessionError("Browser control changed or this browser is not awaiting an explicit resume.", 409);
    this.markActivity(session);
    const driver = session.driver, lifecycleEpoch = session.lifecycleEpoch;
    const resuming = driver.resumeAutomation!();
    this.syncLocalState(session);
    try {
      await resuming;
      this.assertLifecycle(scope, session, driver, lifecycleEpoch);
      this.syncLocalState(session);
      const pages = await driver.pages();
      this.assertLifecycle(scope, session, driver, lifecycleEpoch);
      if (driver.manualState?.() !== "automation") throw new BrowserSessionError("Browser resume was cancelled.", 409);
      session.dto.privateSignIn = false;
      this.updatePages(session, pages);
      this.lifecycle(session, "hosted_explicit_resume");
      return publicDto(session);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      if (detail.includes("The original browser tab is no longer available")) throw new BrowserSessionError(detail, 409, "chrome_return_tab_missing");
      if (detail.includes("Enable remote debugging")) throw new BrowserSessionError(detail, 409, "chrome_connection_setup_required");
      if (detail.includes("timed out")) throw new BrowserSessionError(detail, 504, "chrome_connection_timeout");
      if (detail.includes("declined")) throw new BrowserSessionError(detail, 409, "chrome_connection_declined");
      if (detail.includes("agent endpoint is unavailable")) throw new BrowserSessionError(detail, 409, "chrome_endpoint_unavailable");
      if (detail.includes("Browser service did not respond")) throw new BrowserSessionError("The browser service did not respond. The saved browser was not replaced; retry after checking its status.", 504, "browser_service_timeout");
      throw new BrowserSessionError("Chrome could not connect for agent use. The browser and its tabs were not replaced; check Chrome and retry.", 409, "chrome_connection_failed");
    } finally { this.syncLocalState(session); }
  }

  async setControl(
    scope: BrowserScope, owner: BrowserControlOwner, expectedEpoch?: number,
    preflight?: { sessionId: string; pageId: string; agentId: string; runId: string },
    finalSubmission?: FinalBrowserSubmissionGrant,
  ): Promise<BrowserSessionDto & { preflightNonDispatch?: boolean; finalSubmissionAttemptId?: string }> {
    const session = this.ready(scope);
    const controlEpoch = expectedEpoch ?? session.dto.controlEpoch;
    if (controlEpoch !== session.dto.controlEpoch) {
      throw new BrowserSessionError("browser control changed in another tab; refresh before interacting", 409);
    }
    if (preflight && (owner !== "operator" || scope.owner?.kind !== "chat" || session.dto.id !== preflight.sessionId ||
        session.dto.privateSignIn || session.dto.location === "hosted" && session.dto.profileMode !== "disposable" ||
        session.controlRevocationPending || session.nextRun)) {
      throw new BrowserSessionError("The preflight browser grant changed.", 409);
    }
    if (session.controlRevocationPending) {
      if (owner === "agent") throw new BrowserSessionError("Finish the pending operator handoff before granting Agent control.", 409);
      return this.revokeAgentControl(scope);
    }
    if (owner === "agent" && session.driver.localDisconnectReason && session.driver.paused?.()) {
      throw new BrowserSessionError("Resume Chrome sharing before giving Agent control.", 409, "chrome_manual_control");
    }
    if (owner === "agent" && session.driver.manualState?.() && session.driver.manualState() !== "automation") throw new BrowserSessionError("Resume agent control explicitly before giving an agent control.", 409);
    return this.pageAction(scope, session, undefined, undefined, async driver => {
      if (controlEpoch !== session.dto.controlEpoch) {
        throw new BrowserSessionError("browser control changed in another tab; refresh before interacting", 409);
      }
      if (finalSubmission) {
        if (process.platform === "win32" || owner !== "agent" || session.dto.controlOwner !== "operator" || scope.owner?.kind !== "chat" ||
            !scope.actorAgentId || finalSubmission.runId !== scope.actorRunId || session.nextRun ||
            session.dto.location !== finalSubmission.location || session.dto.profileMode !== "disposable" || session.dto.privateSignIn ||
            session.dto.id !== finalSubmission.sessionId || !driver.clickBoundSubmission ||
            (finalSubmission.location === "local" && (driver.paused?.() || driver.localActionUncertain?.()))) {
          throw new BrowserSessionError("An exact Chat browser with URL-bound final submission support is required.", 409);
        }
        const key = finalSubmissionKey(scope.owner.conversationId, finalSubmission.attemptId);
        if (readGuardedFixtureAttempt(this.dataDir, key, finalSubmissionDirectory) !== undefined) throw submissionAttemptConsumed();
        const pages = await driver.pages();
        if (pages.activePageId !== finalSubmission.pageId ||
            pages.pages.find(page => page.pageId === pages.activePageId)?.url !== finalSubmission.url) {
          throw new BrowserSessionError("The approved submission tab changed.", 409);
        }
      }
      let preflightNonDispatch: boolean | undefined;
      if (preflight) {
        const scopeGrant = session.preflightGrant;
        if (session.dto.controlOwner !== "agent" || !scopeGrant || scopeGrant.epoch !== controlEpoch ||
            scopeGrant.agentId !== preflight.agentId || scopeGrant.runId !== preflight.runId ||
            session.dto.activePageId !== preflight.pageId || driver.localActionUncertain?.()) {
          throw new BrowserSessionError("The preflight browser grant changed or is uncertain.", 409);
        }
        // Older input has left the queue. Input queued behind this handoff
        // checks the new epoch before it can reach the driver.
        const pages = await driver.pages();
        if (pages.activePageId !== preflight.pageId) throw new BrowserSessionError("The preflight tab changed.", 409);
        preflightNonDispatch = !scopeGrant.effectPossible;
      }
      if (session.dto.controlOwner !== owner) {
        await this.stopNetworkObservation(session);
        await session.driver!.recordingDiscard?.();
        session.recording = undefined;
        session.agentActivity = undefined;
        session.lastFrame = undefined;
        // A control handoff is not navigation or teardown. Keep attached files
        // and their staging alive so taking over cannot destroy an open draft.
        await driver.cancelPendingFileChooser("control_changed");
        if (session.dto.controlEpoch !== controlEpoch || session.controlRevocationPending) {
          throw new BrowserSessionError("Browser control changed during handoff.", 409);
        }
        session.dto = {
          ...session.dto, controlOwner: owner, controlEpoch: session.dto.controlEpoch + 1,
          pendingFileChooser: undefined,
          updatedAt: new Date().toISOString(),
        };
        session.preflightGrant = owner === "agent" && scope.actorAgentId && scope.actorRunId
          ? { agentId: scope.actorAgentId, runId: scope.actorRunId, epoch: session.dto.controlEpoch, effectPossible: false }
          : undefined;
        session.finalSubmission = finalSubmission && {
          ...finalSubmission, agentId: scope.actorAgentId!, epoch: session.dto.controlEpoch,
        };
        this.emit(scope, {
          type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
          actor: owner, action: "control", summary: `${owner} took browser control`, url: session.dto.url,
        });
        this.lifecycle(session, "control_changed");
      }
      return {
        ...publicDto(session),
        ...(preflightNonDispatch !== undefined && { preflightNonDispatch }),
        ...(finalSubmission && { finalSubmissionAttemptId: finalSubmission.attemptId }),
      };
    });
  }

  /** Fence queued Agent input synchronously when permission is revoked.
   * Disconnect the native agent connection as well, so an already-started browser
   * command cannot continue into the operator's private session. */
  async revokeAgentControl(scope: BrowserScope): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    if (session.runtimeForm) return this.close(scope, "guarded_form_revoked");
    if (session.guardedFixtureBinding?.preparedPacket) return this.close(scope, "guarded_fixture_revoked");
    session.recording = undefined;
    this.markActivity(session);
    if (session.dto.controlOwner === "agent") {
      session.dto = {
        ...session.dto,
        controlOwner: "operator",
        controlEpoch: session.dto.controlEpoch + 1,
        nextRunAgentId: undefined,
        pendingFileChooser: undefined,
        updatedAt: new Date().toISOString(),
      };
      session.nextRun = undefined;
      session.preflightGrant = undefined;
      session.finalSubmission = undefined;
      session.lastFrame = undefined;
      session.agentActivity = undefined;
      session.controlRevocationPending = true;
      this.lifecycle(session, "control_revoked");
    }
    if (!session.controlRevocationPending) return publicDto(session);
    try {
      await this.stopNetworkObservation(session);
      await session.driver.recordingDiscard?.();
      if (session.driver.pauseAutomation && session.driver.manualState?.() !== "manual") {
        await session.driver.pauseAutomation();
      }
      await session.driver.cancelPendingFileChooser("control_changed");
      this.syncLocalState(session);
      session.controlRevocationPending = false;
      session.controlRevocationError = undefined;
      return publicDto(session);
    } catch (error) {
      session.controlRevocationError = "operator handoff cleanup failed";
      throw error;
    }
  }

  private assertControl(session: ManagedSession, owner: BrowserControlOwner, expectedEpoch?: number): void {
    if (session.driver?.manualState?.() && session.driver.manualState() !== "automation") throw new BrowserSessionError("This browser is under native manual control. Resume agent control explicitly before interacting.", 409);
    if (session.dto.controlOwner !== owner) {
      throw new BrowserSessionError(`browser input is controlled by the ${session.dto.controlOwner}`, 409);
    }
    if (expectedEpoch !== undefined && expectedEpoch !== session.dto.controlEpoch) {
      throw new BrowserSessionError("browser control changed in another tab; refresh before interacting", 409);
    }
  }

  private updatePages(session: ManagedSession, info: BrowserPagesInfo): void {
    const pages = info.pages.map((page) => {
      const safe = redactPageInfo(page);
      return {
        id: page.pageId,
        ...(page.windowId !== undefined && { windowId: page.windowId }),
        loading: page.loading ?? false,
        ...(safe.title ? { title: safe.title } : {}),
        ...(safe.url ? { url: safe.url } : {}),
        ...(page.openerPageId ? { openerPageId: page.openerPageId } : {}),
        active: page.active,
        isNew: page.isNew,
        closable: page.closable,
      };
    });
    const active = pages.find((page) => page.id === info.activePageId);
    const pendingFileChooser = info.pendingFileChooser ? {
      pageId: info.pendingFileChooser.pageId,
      mode: info.pendingFileChooser.mode === "selectMultiple" ? "selectMultiple" as const : "selectSingle" as const,
      requestedAt: new Date(info.pendingFileChooser.createdAt).toISOString(),
      expiresAt: new Date(info.pendingFileChooser.expiresAt).toISOString(),
      controlOwner: session.dto.controlOwner,
      controlEpoch: session.dto.controlEpoch,
    } : undefined;
    const unchanged = session.dto.activePageId === info.activePageId
      && JSON.stringify(session.dto.pages) === JSON.stringify(pages)
      && JSON.stringify(session.dto.pendingFileChooser) === JSON.stringify(pendingFileChooser);
    const activeSafe = info.pages.find((page) => page.pageId === info.activePageId);
    session.replayUrl = activeSafe ? redactPageInfo(activeSafe).replayUrl : undefined;
    session.dto = {
      ...session.dto,
      ...(info.activePageId ? { activePageId: info.activePageId } : { activePageId: undefined }),
      pages,
      pendingFileChooser,
      pageRevision: unchanged ? session.dto.pageRevision : session.dto.pageRevision + 1,
      ...(active?.url ? { url: active.url } : { url: undefined }),
      ...(active?.title ? { title: active.title } : { title: undefined }),
      frameRevision: unchanged ? session.dto.frameRevision : session.dto.frameRevision + 1,
      updatedAt: new Date().toISOString(),
    };
    if (!unchanged) session.lastFrame = undefined;
  }

  private commitPageEvent(
    scope: BrowserScope,
    session: ManagedSession,
    lifecycleEpoch: number,
    event: BrowserPageEvent,
  ): void {
    if (event.type !== "file_chooser_clear" || event.reason !== "deployment_drain") this.markActivity(session);
    const queued = session.queue.then(async () => {
      if (this.sessions.get(scope.agentId) !== session || session.lifecycleEpoch !== lifecycleEpoch || session.dto.status === "closed") return;
      if ((event.type === "page_close" || event.type === "page_navigate") && event.pageId) {
        await this.clearRetainedUploads(session, undefined, event.pageId);
      } else if (event.type === "file_chooser_clear" && event.reason !== "selected") {
        await this.clearRetainedUploads(session, session.driver, event.pageId);
      }
      this.updatePages(session, event.pages);
      const action = event.type === "page_open" ? "page_open"
        : event.type === "page_activate" ? "page_activate"
          : event.type === "page_close" ? "page_close"
            : event.type === "page_limit" ? "page_limit"
              : event.type === "file_chooser_clear" && event.reason !== "selected" ? "upload_cancel"
                : undefined;
      const pageSuffix = event.pageId ? " " + event.pageId : "";
      const reasonSuffix = event.reason ? " (" + redactBrowserText(event.reason) + ")" : "";
      if (action) {
        await this.emit(scope, {
          type: "browser_action",
          sessionId: session.dto.id,
          executionId: scope.runId,
          actor: session.dto.controlOwner,
          action,
          summary: action + pageSuffix + reasonSuffix,
          url: session.dto.url,
        });
      }
    });
    session.queue = queued.catch(() => undefined);
  }

  private updateInfo(session: ManagedSession, info: BrowserPageInfo): void {
    if (session.dto.status !== "ready" || !session.driver) {
      throw new BrowserSessionError("browser session closed while the action was running", 409);
    }
    const safe = redactPageInfo(info);
    session.replayUrl = safe.replayUrl;
    session.dto = {
      ...session.dto, url: safe.url, title: safe.title, frameRevision: session.dto.frameRevision + 1,
      pages: session.dto.pages.map(page => page.id === session.dto.activePageId ? { ...page, url: safe.url, title: safe.title } : page),
      updatedAt: new Date().toISOString(),
    };
    session.lastFrame = undefined;
  }

  async refreshLocalPages(scope: BrowserScope): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    if (!session.driver.isAlive()) return this.close(scope, "local_window_disconnected");
    try {
      return await this.pageAction(scope, session, undefined, undefined, driver => driver.pages(), pages => {
        session.dto = { ...session.dto, localPaused: session.driver.paused?.() };
        this.updatePages(session, pages);
        return publicDto(session);
      }, false);
    } catch (error) {
      if (!session.driver?.isAlive()) return this.close(scope, "local_window_disconnected");
      if (session.driver.paused?.()) { session.dto = { ...session.dto, localPaused: true }; return publicDto(session); }
      throw error;
    }
  }

  async activatePage(
    scope: BrowserScope,
    pageId: string,
    owner: BrowserControlOwner,
    expectedControlEpoch?: number,
  ): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, owner, expectedControlEpoch);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async (driver) => {
      try {
        return await driver.activatePage(pageId);
      } catch (error) {
        if (error instanceof BrowserDriverActionError && error.reason === "page_not_found") {
          throw new BrowserSessionError("browser page not found", 404);
        }
        throw error;
      }
    }, (pages) => {
      this.updatePages(session, pages);
      return publicDto(session);
    });
  }

  async closePage(
    scope: BrowserScope,
    pageId: string,
    owner: BrowserControlOwner,
    expectedControlEpoch?: number,
  ): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, owner, expectedControlEpoch);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async (driver) => {
      try {
        await this.clearRetainedUploads(session, driver, pageId);
        return await driver.closePage(pageId);
      } catch (error) {
        if (error instanceof BrowserDriverActionError && error.reason === "page_not_found") {
          throw new BrowserSessionError("browser page not found", 404);
        }
        if (error instanceof BrowserDriverActionError && error.reason === "last_page") {
          throw new BrowserSessionError("the last browser page cannot be closed", 409);
        }
        throw error;
      }
    }, (pages) => {
      this.updatePages(session, pages);
      return publicDto(session);
    });
  }

  async upload(
    scope: BrowserScope,
    artifactId: string,
    selector: string | undefined,
    owner: BrowserControlOwner,
    expectedControlEpoch?: number,
  ): Promise<BrowserUploadResponseDto> {
    const session = this.ready(scope);
    this.assertControl(session, owner, expectedControlEpoch);
    if (session.runtimeForm) throw new BrowserSessionError("Attach the reviewed artifact through the guarded form contract.", 409);
    if (!this.resolveUploadArtifact) {
      throw new BrowserSessionError("Browser file upload is unavailable.", 503, "upload_not_retained");
    }
    const resolved = await this.resolveUploadArtifact(scope, owner, artifactId);
    if (!resolved) {
      throw new BrowserSessionError("Managed artifact was not found or is not authorized.", 404, "artifact_not_found");
    }
    try {
    const artifact = resolved.artifact;
    if (!artifact.size || !artifact.sha256 || !artifact.mediaType) {
      throw new BrowserSessionError("Managed artifact metadata is incomplete.", 409, "artifact_content_changed");
    }
    if (artifact.size > MAX_UPLOAD_BYTES) {
      throw new BrowserSessionError("This artifact exceeds the 10 MiB browser upload limit.", 413, "upload_too_large");
    }
    validateUploadArtifactName(artifact);

    const body = await resolved.content.readRange(MAX_UPLOAD_BYTES + 1);
    validateUploadArtifact(artifact, body);
    // Resolution and reading can outlive a session close or control handoff.
    // Revalidate before touching the driver or creating a staging directory.
    if (this.ready(scope) !== session) {
      throw new BrowserSessionError("The browser changed while the file was being prepared.", 409, "browser_session_changed");
    }
    this.assertControl(session, owner, expectedControlEpoch);
    const uploadId = randomUUID();
    const uploadRoot = path.join(this.dataDir, session.driver.suspend ? "retained-browser-uploads" : "browser-sessions", session.dto.id, "uploads");
    const uploadDir = path.join(uploadRoot, uploadId);
    const safeName = uploadDisplayName(artifact);
    const temporaryPath = path.join(uploadDir, "." + randomUUID() + ".part");
    const stagedPath = path.join(uploadDir, safeName);
    let retained = false;
    let ambiguousAssignment = false;
    try {
      await fs.mkdir(uploadRoot, { recursive: true, mode: 0o700 });
      await fs.mkdir(uploadDir, { recursive: false, mode: 0o700 });
      const output = await fs.open(temporaryPath, "wx", 0o600);
      try {
        await output.writeFile(body);
        await output.sync();
      } finally {
        await output.close();
      }
      await fs.rename(temporaryPath, stagedPath);
      await fs.chmod(stagedPath, 0o400);
      const installed = await fs.readFile(stagedPath);
      if (installed.length !== artifact.size ||
          createHash("sha256").update(installed).digest("hex") !== artifact.sha256) {
        throw new BrowserSessionError("The staged upload could not be retained safely.", 409, "upload_not_retained");
      }

      // Chromium cannot resolve an Engine-local /proc/self/fd alias.
      const browserPath = stagedPath.startsWith("/proc/self/fd/") ? await fs.realpath(stagedPath) : stagedPath;
      if (browserPath !== stagedPath) {
        const held = await fs.stat(stagedPath, { bigint: true });
        const named = await fs.lstat(browserPath, { bigint: true });
        if (!named.isFile() || named.dev !== held.dev || named.ino !== held.ino) {
          throw new BrowserSessionError("The staged upload could not be retained safely.", 409, "upload_not_retained");
        }
      }

      let result: { uploaded: BrowserUploadResult; pages: BrowserPagesInfo };
      try {
        result = await this.pageAction(
          scope,
          session,
          owner,
          expectedControlEpoch,
          async (driver) => {
            const uploaded = await driver.upload({
              uploadId,
              stagedPath: browserPath,
              expectedName: safeName,
              expectedSize: artifact.size!,
              expectedMediaType: artifact.mediaType!,
              selector,
            });
            const pages = await driver.pages();
            if (pages.activePageId !== uploaded.pageId) {
              throw new BrowserSessionError(
                "The active browser page changed while the file was being attached.",
                409,
                "browser_page_changed",
              );
            }
            return { uploaded, pages };
          },
        );
      } catch (error) {
        ambiguousAssignment =
          (error instanceof BrowserDriverActionError && error.reason === "upload_verification_failed") ||
          (error instanceof BrowserSessionError && error.code === "browser_page_changed");
        throw error;
      }
      if (result.uploaded.input.count !== 1 || result.uploaded.input.name !== safeName ||
          result.uploaded.input.size !== artifact.size) {
        ambiguousAssignment = true;
        throw new BrowserSessionError("The browser could not verify the attached file.", 409, "upload_not_retained");
      }
      session.stagedUploadDirs.set(uploadDir, { pageId: result.uploaded.pageId, uploadId });
      retained = true;
      this.updatePages(session, result.pages);
      this.updateInfo(session, result.uploaded);
      const attachedAt = new Date().toISOString();
      await this.emit(scope, {
        type: "browser_action",
        sessionId: session.dto.id,
        executionId: scope.runId,
        actor: owner,
        action: "upload",
        summary: [
          "attached managed artifact",
          artifact.id,
          safeName,
          String(artifact.size),
          artifact.mediaType,
          artifact.sha256,
          selector ? "selector" : "chooser",
        ].join(" · "),
        url: session.dto.url,
      });
      return {
        session: publicDto(session),
        upload: {
          artifactId: artifact.id,
          displayName: safeName,
          mediaType: artifact.mediaType,
          size: artifact.size,
          sha256: artifact.sha256,
          attachedAt,
        },
      };
    } catch (error) {
      if (ambiguousAssignment) {
        const assignedPageId = session.dto.activePageId ?? "*";
        session.stagedUploadDirs.set(uploadDir, { pageId: assignedPageId, uploadId });
        retained = true;
        try {
          await this.clearRetainedUploads(
            session,
            session.driver,
            undefined,
            uploadId,
          );
          retained = session.stagedUploadDirs.has(uploadDir);
        } catch {
          // Keep the durable staging directory registered when the browser or
          // filesystem cannot prove cleanup. Session teardown and restart
          // recovery will retry it without exposing it as a successful upload.
        }
      }
      if (error instanceof BrowserDriverActionError) {
        const status = error.reason === "upload_disabled" ? 503
          : error.reason === "selector_not_found" ? 404
            : 409;
        throw new BrowserSessionError(
          error.reason.replaceAll("_", " "),
          status,
          error.reason,
        );
      }
      // Teardown can remove staging while mkdir/write/chmod is awaiting. Do
      // not turn that expected lifecycle race into a filesystem HTTP 500.
      if (this.ready(scope) !== session) {
        throw new BrowserSessionError("The browser changed while the file was being prepared.", 409, "browser_session_changed");
      }
      this.assertControl(session, owner, expectedControlEpoch);
      throw error;
    } finally {
      if (!retained) await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => undefined);
    }
    } finally {
      await resolved.content.close().catch(() => undefined);
    }
  }

  async cancelFileChooser(
    scope: BrowserScope,
    owner: BrowserControlOwner,
    expectedControlEpoch?: number,
  ): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, owner, expectedControlEpoch);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async (driver) => {
      await this.clearRetainedUploads(session, driver, session.dto.activePageId);
      await driver.cancelPendingFileChooser("explicit");
      return driver.pages();
    }, (pages) => {
      this.updatePages(session, pages);
      return publicDto(session);
    });
  }

  async navigate(scope: BrowserScope, url: string, owner: BrowserControlOwner): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, owner);
    const target = validateBrowserUrl(url);
    return this.pageAction(scope, session, owner, undefined, async (driver) => {
      session.agentActivity = undefined;
      await this.clearRetainedUploads(session, driver, session.dto.activePageId);
      const navigation = { driver, pageId: session.dto.activePageId ?? "" };
      session.navigationInProgress = navigation;
      session.lastFrame = undefined;
      try {
        return await driver.navigate(target);
      } finally {
        if (session.navigationInProgress === navigation) session.navigationInProgress = undefined;
      }
    }, (info) => {
      this.updateInfo(session, info);
      this.emit(scope, {
        type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
        actor: owner, action: "navigate", summary: `navigated to ${session.dto.url}`, url: session.dto.url,
      });
      this.lifecycle(session, "navigated");
      return publicDto(session);
    });
  }

  async openLink(scope: BrowserScope, url: string): Promise<BrowserSessionDto> {
    const target = validateBrowserUrl(url);
    const session = this.ready(scope), epoch = session.dto.controlEpoch;
    return this.serialized(session, async () => {
      if (this.ready(scope) !== session || session.dto.controlOwner !== "operator" || session.dto.controlEpoch !== epoch || session.dto.manualControl === "connecting") throw new BrowserSessionError("Take control before opening a link. Existing tabs were preserved.", 409);
      if (session.driver.openLink) await session.driver.openLink(target);
      else {
        if (!session.driver.newPage) throw new BrowserSessionError("This browser cannot open a new tab. Existing tabs were preserved.", 409);
        await session.driver.newPage(); await session.driver.navigate(target);
      }
      this.updatePages(session, await session.driver.pages());
      this.lifecycle(session, "link_opened_in_new_tab");
      return publicDto(session);
    });
  }

  async bindGuardedHostedSubmit(
    scope: BrowserScope, authority: { sessionId: string; controlEpoch: number }, plan: HostedSubmitPlan,
  ): Promise<GuardedFixtureBinding | undefined> {
    const session = this.ready(scope);
    if (scope.owner?.kind !== "chat" || session.dto.id !== authority.sessionId ||
        session.dto.location !== "hosted" || session.dto.profileMode !== "disposable" || session.dto.privateSignIn || session.runtimeForm) return undefined;
    return this.pageAction(scope, session, "agent", authority.controlEpoch,
      async driver => driver.bindGuardedHostedSubmit?.(plan), binding => {
        session.guardedHostedBinding = binding && { id: binding.id, lifecycleEpoch: session.lifecycleEpoch,
          controlEpoch: authority.controlEpoch, runId: scope.actorRunId };
        return binding;
      });
  }

  async submitGuardedHosted(
    scope: BrowserScope, authority: { sessionId: string; controlEpoch: number },
    input: Omit<HostedSubmitDispatch, "file">, consume: () => boolean,
  ): Promise<HostedSubmitResult> {
    let consumed = false;
    try {
      const session = this.ready(scope);
      if (scope.owner?.kind !== "chat" || session.dto.id !== authority.sessionId ||
          session.dto.location !== "hosted" || session.dto.profileMode !== "disposable" || session.dto.privateSignIn) return { status: "blocked" };
      return await this.pageAction(scope, session, "agent", authority.controlEpoch, async driver => {
        const binding = session.guardedHostedBinding;
        if (!driver.submitGuardedHosted || !this.resolveUploadArtifact || binding?.id !== input.binding.id ||
            binding.lifecycleEpoch !== session.lifecycleEpoch || binding.controlEpoch !== authority.controlEpoch ||
            binding.runId !== scope.actorRunId) return { status: "blocked" };
        const resolved = await this.resolveUploadArtifact(scope, "agent", input.plan.artifact.id);
        if (!resolved) return { status: "blocked" };
        const { artifact, content } = resolved;
        try {
          if (artifact.sha256 !== input.plan.artifact.sha256 || !artifact.size || artifact.size > MAX_UPLOAD_BYTES || !artifact.mediaType) {
            return { status: "blocked" };
          }
          validateUploadArtifactName(artifact);
          validateUploadArtifact(artifact, await content.readRange(MAX_UPLOAD_BYTES + 1));
        } finally {
          await content.close();
        }
        const check = () => {
          this.assertLifecycle(scope, session, driver, binding.lifecycleEpoch);
          this.assertControl(session, "agent", authority.controlEpoch);
          if (Date.now() >= input.expiresAt) throw new Error("Submission approval expired.");
        };
        check();
        if (!consume()) return { status: "uncertain" };
        consumed = true;
        session.guardedHostedBinding = undefined;
        return driver.submitGuardedHosted({ binding: input.binding, attemptId: input.attemptId, packetSha256: input.packetSha256,
          expiresAt: input.expiresAt, plan: input.plan, observe: input.observe, file: { name: uploadDisplayName(artifact), size: artifact.size, mediaType: artifact.mediaType } }, check);
      });
    } catch {
      return { status: consumed ? "uncertain" : "blocked" };
    }
  }

  async openRuntimeForm(scope: BrowserScope, packet: RuntimeFormPacket, packetHash: string,
    recheck: () => boolean, admission: RuntimeFormBrowserInput["admission"], checkApproval: () => boolean,
    replacement?: { sessionId: string; controlEpoch: number }): Promise<BrowserSessionDto> {
    this.assertManagedBrowserEnabled();
    if (scope.owner?.kind !== "chat" || !scope.actorAgentId || !scope.actorRunId || !this.resolveUploadArtifact) {
      throw new BrowserSessionError("An exact active Chat Run is required.", 409);
    }
    const { actorAgentId, actorRunId, ...operatorScope } = scope;
    const existing = this.sessions.get(scope.agentId);
    if (!replacement && existing && existing.dto.status !== "closed" && existing.dto.status !== "failed") {
      const held = existing.runtimeForm;
      if (held?.packetHash === packetHash && held.actorAgentId === actorAgentId && existing.dto.status === "ready" &&
          (held.actorRunId === actorRunId || existing.dto.controlOwner === "operator")) {
        if (held.actorRunId !== actorRunId) {
          held.actorRunId = actorRunId;
          held.binding = undefined;
        }
        held.checkApproval = checkApproval;
        return publicDto(existing);
      }
      throw new BrowserSessionError("Close the existing browser before opening this guarded form.", 409);
    }
    const file = await this.resolveUploadArtifact(scope, "operator", packet.artifact.id);
    if (!file) throw new BrowserSessionError("The reviewed attachment is unavailable.", 409);
    let artifact: RuntimeFormBrowserInput["artifact"];
    try {
      if (file.artifact.sha256 !== packet.artifact.sha256 || !file.artifact.size ||
          file.artifact.size > FIXTURE_ARTIFACT_LIMIT || !file.artifact.mediaType) {
        throw new BrowserSessionError("The reviewed attachment changed or exceeds the guarded size limit.", 409);
      }
      const bytes = await file.content.readRange(FIXTURE_ARTIFACT_LIMIT + 1);
      validateUploadArtifact(file.artifact, bytes);
      artifact = { name: uploadDisplayName(file.artifact), mediaType: file.artifact.mediaType, base64: bytes.toString("base64") };
    } finally { await file.content.close(); }
    if (!recheck() || this.sessions.get(scope.agentId) !== existing) {
      throw new BrowserSessionError("The Run or browser changed before guarded open.", 409);
    }
    const { applicationId, revision, network: { entry, destination } } = packet;
    if (replacement) {
      const held = existing?.runtimeForm;
      if (!existing || !held || existing.dto.id !== replacement.sessionId ||
          existing.dto.controlEpoch !== replacement.controlEpoch || existing.dto.status !== "ready" ||
          existing.dto.controlOwner !== "operator" || !sameScope(existing.dto, operatorScope) ||
          held.actorAgentId !== actorAgentId || held.actorRunId === actorRunId ||
          held.applicationId !== applicationId || held.revision >= revision ||
          held.entry !== entry || held.destination !== destination) {
        throw new BrowserSessionError("The exact held browser is not eligible for approved replacement.", 409, "guarded_form_replacement_conflict");
      }
      // The caller checked approval and the application fence. Close fences
      // the matching session synchronously before waiting for broker teardown.
      await this.close(operatorScope, "guarded_form_approval_replaced", replacement);
      if (!recheck() || this.sessions.get(scope.agentId) !== existing || existing.opening) {
        throw new BrowserSessionError("The Run or browser changed while retiring the held form.", 409);
      }
    }
    const dto = await this.open(operatorScope, entry, "operator", undefined, false, false,
      { packet, artifact, admission, authority: { packetHash, actorAgentId, actorRunId, applicationId, revision, entry, destination,
        admissionToken: admission.token, checkApproval } });
    const session = this.sessions.get(scope.agentId);
    const openedHere = session?.dto.id === dto.id && session.runtimeForm?.admissionToken === admission.token;
    if (!openedHere || !session.driver?.runtimeFormState || !recheck()) {
      if (openedHere) await this.close(operatorScope, "guarded_form_open_fenced");
      throw new BrowserSessionError("The approved Run or guarded browser changed while opening.", 409);
    }
    return dto;
  }

  admitRuntimeFormPreparation(scope: BrowserScope, token: string) {
    if (!this.managedBrowserEnabled) return;
    const session = this.sessions.get(scope.agentId);
    const form = session?.runtimeForm;
    if (!form || form.admissionToken !== token || !form.checkApproval()) return;
    const opening = session.dto.status === "opening" && form.entry.startsWith("https://");
    if (!opening && (session.dto.status !== "ready" || session.dto.controlOwner !== "agent")) return;
    return { runId: form.actorRunId, opening };
  }

  closeRuntimeForm(scope: BrowserScope, owner: { sessionId: string; controlEpoch: number }, packetHash: string) {
    const session = this.managedBrowserEnabled ? this.ready(scope) : this.owned(scope);
    this.assertRuntimeFormIdentity(session, scope, owner, packetHash);
    return this.close(session.dto, "guarded_form_closed");
  }

  private runtimeFormSession(scope: BrowserScope, owner: { sessionId: string; controlEpoch: number }, packetHash: string) {
    const session = this.ready(scope);
    this.assertRuntimeFormIdentity(session, scope, owner, packetHash);
    return session;
  }

  private assertRuntimeFormIdentity(session: ManagedSession, scope: BrowserScope,
    owner: { sessionId: string; controlEpoch: number }, packetHash: string) {
    if (scope.owner?.kind !== "chat" || session.runtimeForm?.packetHash !== packetHash ||
        session.runtimeForm.actorAgentId !== scope.actorAgentId || session.runtimeForm.actorRunId !== scope.actorRunId ||
        session.dto.id !== owner.sessionId || session.dto.controlEpoch !== owner.controlEpoch) {
      throw new BrowserSessionError("The guarded form session, Run, or browser control changed.", 409);
    }
  }

  runtimeFormAction<T>(scope: BrowserScope, owner: { sessionId: string; controlEpoch: number }, packetHash: string,
    action: (driver: Pick<BrowserDriver, "runtimeFormState" | "runtimeFormAttach" | "runtimeFormBind">) => Promise<T>) {
    const session = this.runtimeFormSession(scope, owner, packetHash);
    return this.pageAction(scope, session, "agent", owner.controlEpoch, action);
  }

  bindRuntimeForm(scope: BrowserScope, owner: { sessionId: string; controlEpoch: number }, packetHash: string, mapping: RuntimeFormMapping) {
    const session = this.runtimeFormSession(scope, owner, packetHash);
    return this.pageAction(scope, session, "agent", owner.controlEpoch,
      async driver => driver.runtimeFormBind?.(mapping), result => {
        session.runtimeForm!.binding = result?.status === "prepared" ? { id: result.binding.id, epoch: owner.controlEpoch, expiresAt: Date.now() + 120_000 } : undefined;
        return result;
      });
  }

  verifyRuntimeForm<T>(scope: BrowserScope, owner: { sessionId: string; controlEpoch: number }, packetHash: string,
    binding: RuntimeFormBinding,
    action: (verified: { mapping: RuntimeFormMapping; uploadReceipt?: string; evidence: RuntimeFormJsonEvidence; artifact: RuntimeFormBrowserInput["artifact"] },
      check: () => void) => Promise<T>) {
    const session = this.runtimeFormSession(scope, owner, packetHash);
    return this.pageAction(scope, session, "agent", owner.controlEpoch, async driver => {
      const prepared = session.runtimeForm?.binding;
      if (!driver.runtimeFormVerify || prepared?.id !== binding.id || prepared.epoch !== owner.controlEpoch || prepared.expiresAt <= Date.now()) {
        throw new BrowserSessionError("The bound document, form or approved values changed.", 409);
      }
      const verified = await driver.runtimeFormVerify(binding);
      const epoch = session.lifecycleEpoch;
      const check = () => {
        this.assertLifecycle(scope, session, driver, epoch);
        this.assertControl(session, "agent", owner.controlEpoch);
        if (prepared.expiresAt <= Date.now()) throw new BrowserSessionError("The form binding expired. Verify the current form again.", 409);
      };
      check();
      return action(verified, check);
    });
  }

  async bindGuardedFixture(
    scope: BrowserScope,
    authority: { sessionId: string; controlEpoch: number },
    target: GuardedFixtureTarget,
  ): Promise<GuardedFixtureBinding | undefined> {
    const session = this.ready(scope);
    if (scope.owner?.kind !== "chat" || session.dto.id !== authority.sessionId ||
        session.dto.location !== "hosted" || session.dto.profileMode !== "disposable" || session.dto.privateSignIn || session.runtimeForm) return undefined;
    return this.pageAction(scope, session, "agent", authority.controlEpoch,
      async driver => driver.bindGuardedFixture?.(target), binding => {
        session.guardedFixtureBinding = binding && {
          id: binding.id, controlEpoch: authority.controlEpoch, lifecycleEpoch: session.lifecycleEpoch,
          actorRunId: scope.actorRunId, actorAgentId: scope.actorAgentId,
        };
        return binding;
      });
  }

  async submitGuardedFixture(
    scope: BrowserScope,
    authority: { sessionId: string; controlEpoch: number },
    input: Omit<GuardedFixtureDispatch, "artifact"> & { artifactId: string; artifactSha256: string },
    consume: () => boolean,
  ): Promise<GuardedFixtureResult> {
    let consumed = false;
    try {
      const session = this.ready(scope);
      if (scope.owner?.kind !== "chat" || session.dto.id !== authority.sessionId ||
          session.dto.location !== "hosted" || session.dto.profileMode !== "disposable" || session.dto.privateSignIn) return { status: "blocked" };
      const fixtureGrant = session.guardedFixtureBinding;
      return await this.pageAction(scope, session, "agent", authority.controlEpoch, async (driver): Promise<GuardedFixtureResult> => {
        const binding = session.guardedFixtureBinding;
        if (!driver.submitGuardedFixture || !this.resolveUploadArtifact || binding?.id !== input.binding.id ||
            binding.controlEpoch !== authority.controlEpoch || binding.lifecycleEpoch !== session.lifecycleEpoch ||
            binding.actorRunId !== scope.actorRunId || binding.actorAgentId !== scope.actorAgentId || binding !== fixtureGrant) return { status: "blocked" };
        const staged = binding.preparedPacket;
        if (staged && (input.prepareOnly || staged.sha256 !== input.packetSha256 || Date.now() >= staged.expiresAt)) {
          return { status: "blocked" };
        }
        const { artifactId, artifactSha256, ...dispatch } = input;
        const resolved = await this.resolveUploadArtifact(scope, "agent", artifactId);
        if (!resolved) return { status: "blocked" };
        try {
          if (resolved.artifact.sha256 !== artifactSha256 || !resolved.artifact.size || resolved.artifact.size > FIXTURE_ARTIFACT_LIMIT) {
            return { status: "blocked" };
          }
          const body = await resolved.content.readRange(FIXTURE_ARTIFACT_LIMIT + 1);
          validateUploadArtifact(resolved.artifact, body);
          const prepared = { ...dispatch, artifact: { sha256: artifactSha256, base64: body.toString("base64") } };
          const check = () => {
            this.assertLifecycle(scope, session, driver, binding.lifecycleEpoch);
            this.assertControl(session, "agent", authority.controlEpoch);
          };
          check();
          if (dispatch.prepareOnly) {
            if (session.dto.capabilities.nativeDisplay || session.nextRun) return { status: "blocked" };
            binding.preparedPacket = { sha256: dispatch.packetSha256, expiresAt: Date.now() + NATIVE_PREPARATION_WINDOW_MS };
            return await driver.submitGuardedFixture(prepared, check);
          }
          if (staged && Date.now() >= staged.expiresAt) return { status: "blocked" };
          if (!consume()) return { status: "uncertain" };
          consumed = true;
          // A staged browser stays disposable even when renderer cleanup is unconfirmed.
          if (!staged) session.guardedFixtureBinding = undefined;
          return await driver.submitGuardedFixture(prepared, check);
        } finally {
          await resolved.content.close();
        }
      }, result => result, true, undefined, undefined, fixtureGrant);
    } catch {
      return { status: consumed ? "uncertain" : "blocked" };
    }
  }

  async inspect(scope: BrowserScope, selector?: string): Promise<string> {
    const session = this.ready(scope);
    this.assertControl(session, "agent");
    return this.pageAction(scope, session, "agent", undefined, async (driver) => ({
      snapshot: await driver.inspect(selector),
      info: await driver.pageInfo(),
    }), ({ snapshot, info }) => {
      this.updateInfo(session, info);
      this.emit(scope, {
        type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
        actor: "agent", action: "inspect", summary: `inspected ${session.dto.url}`, url: session.dto.url,
      });
      return { snapshot: boundBrowserSnapshot(snapshot, MAX_SNAPSHOT_TEXT), info };
    }, false).then(({ snapshot }) => snapshot);
  }

  async act(scope: BrowserScope, input: {
    action?: unknown;
    page_id?: unknown;
    x?: unknown;
    y?: unknown;
    delta_x?: unknown;
    delta_y?: unknown;
    selector?: unknown;
    text?: unknown;
    key?: unknown;
    consequence?: unknown;
    attempt_id?: unknown;
  }): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, "agent");
    const action = input.action;
    const consequence = typeof input.consequence === "string" &&
      ["submission", "purchase", "message", "account_change", "other"].includes(input.consequence)
      ? input.consequence as "submission" | "purchase" | "message" | "account_change" | "other"
      : undefined;
    const attemptId = typeof input.attempt_id === "string" && input.attempt_id.length > 0 && input.attempt_id.length <= 120
      ? input.attempt_id
      : undefined;
    if ((input.consequence !== undefined && !consequence) || (input.attempt_id !== undefined && !attemptId) || Boolean(consequence) !== Boolean(attemptId)) {
      throw new BrowserSessionError("consequential browser actions require both a valid consequence and attempt_id");
    }
    if (consequence === "submission" && (action !== "click" || !validBrowserActionSelector(input.selector))) {
      throw new BrowserSessionError("Submission requires a verified selector click on the current page.", 409);
    }
    const localSubmission = session.dto.location === "local" && consequence === "submission";
    const chat = scope.owner?.kind === "chat" && scope.actorAgentId && scope.actorRunId ? scope.owner.conversationId : undefined;
    const finalSubmission = chat !== undefined && consequence === "submission" &&
      (session.dto.location === "hosted" || session.dto.location === "local");
    const hostedSubmission = finalSubmission && session.dto.location === "hosted" && process.platform !== "win32";
    const boundGrant = session.finalSubmission;
    if (boundGrant && attemptId === boundGrant.attemptId && !finalSubmission) {
      throw new BrowserSessionError("The approved attempt requires a declared submission.", 409, "submission_grant_mismatch");
    }
    const pageId = session.dto.activePageId;
    if ((hostedSubmission || boundGrant && finalSubmission) && (!pageId || input.page_id !== undefined && input.page_id !== pageId ||
        (boundGrant && (input.page_id !== boundGrant.pageId || pageId !== boundGrant.pageId ||
          boundGrant.sessionId !== session.dto.id || boundGrant.epoch !== session.dto.controlEpoch ||
          attemptId !== boundGrant.attemptId || boundGrant.runId !== scope.actorRunId ||
          boundGrant.agentId !== scope.actorAgentId || !session.driver.clickBoundSubmission)))) {
      throw new BrowserSessionError("This final click does not match the approved browser grant.", 409, "submission_grant_mismatch");
    }
    const attemptKey = finalSubmission && process.platform !== "win32" ? finalSubmissionKey(chat!, attemptId!) : undefined;
    const sharedSubmission = localSubmission || hostedSubmission;
    if (localSubmission && (action !== "click" || !pageId || input.page_id !== pageId || !session.driver.submissionClick)) {
      throw new BrowserSessionError("Local submission requires a selector click on the inspected tab and an updated extension.", 409);
    }
    let work: (driver: BrowserDriver) => Promise<BrowserPageInfo>;
    let summary: string;
    if (action === "click" && typeof input.selector === "string" && input.selector.length > 0 && input.selector.length <= MAX_SELECTOR_TEXT) {
      const selector = input.selector;
      work = sharedSubmission ? async driver => {
        const { lifecycleEpoch, dto: { controlEpoch } } = session;
        const revision = driver.controlRevision?.();
        if (attemptKey && readGuardedFixtureAttempt(this.dataDir, attemptKey, finalSubmissionDirectory) !== undefined) {
          throw submissionAttemptConsumed();
        }
        const pages = await driver.pages();
        if (pages.activePageId !== pageId || (boundGrant &&
            pages.pages.find(page => page.pageId === pageId)?.url !== boundGrant.url)) {
          throw new BrowserSessionError("Inspect the active application tab before submitting.", 409, "submission_grant_mismatch");
        }
        this.assertLifecycle(scope, session, driver, lifecycleEpoch);
        this.assertControl(session, "agent", controlEpoch);
        if (attemptKey) {
          const digest = createHash("sha256").update(JSON.stringify(boundGrant ?? {
            sessionId: session.dto.id, pageId, agentId: scope.actorAgentId, runId: scope.actorRunId, controlEpoch,
          })).digest("hex");
          const consume = guardedAttemptConsumer(this.dataDir, finalSubmissionDirectory);
          if (!consume(attemptKey, digest)) throw submissionAttemptConsumed();
          if (boundGrant) boundGrant.consumed = true;
        }
        await this.emit(scope, {
          type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
          actor: "agent", action: "submission_dispatch", summary: `reserved click on ${selector}`,
          url: session.dto.url, consequence: "submission", attemptId, pageId,
        });
        this.syncLocalState(session);
        this.assertLifecycle(scope, session, driver, lifecycleEpoch);
        this.assertControl(session, "agent", controlEpoch);
        if (driver.controlRevision?.() !== revision) throw new BrowserSessionError("Local browser control changed. Inspect the result without clicking again.", 409);
        try {
          if (boundGrant) return await driver.clickBoundSubmission!(selector, { pageId: boundGrant.pageId, url: boundGrant.url }, () => {
            this.assertLifecycle(scope, session, driver, lifecycleEpoch);
            this.assertControl(session, "agent", controlEpoch);
            if (driver.controlRevision?.() !== revision) throw new BrowserSessionError("Browser control changed before the approved click.", 409);
          });
          if (localSubmission) return await driver.submissionClick!(selector, pageId!);
          return await driver.click(selector);
        } catch {
          if (hostedSubmission || boundGrant || driver.localActionUncertain?.()) recordUncertain();
          throw new BrowserSessionError("Submission click was not acknowledged. Inspect the result without clicking again.", 409, "submission_outcome_unknown");
        }
      } : driver => driver.click(selector);
      summary = `clicked ${input.selector}`;
    } else if (action === "fill" && typeof input.selector === "string" && input.selector.length > 0 && input.selector.length <= MAX_SELECTOR_TEXT && typeof input.text === "string") {
      work = (driver) => driver.fill(input.selector as string, input.text as string);
      summary = `filled ${input.selector}`;
    } else if (action === "key") {
      const key = validateBrowserKey(input.key);
      work = (driver) => driver.key(key);
      summary = `pressed ${input.key}`;
    } else if (action === "pointer" || action === "scroll") {
      if (typeof input.page_id !== "string" || input.page_id !== session.dto.activePageId) throw new BrowserSessionError("Inspect the active page again before coordinate actions.", 409);
      if (action === "scroll" && input.delta_x === undefined && input.delta_y === undefined) throw new BrowserSessionError("scroll requires delta_x or delta_y");
      const pageId = input.page_id;
      const x = action === "pointer" ? input.x : input.delta_x === undefined ? 0 : input.delta_x;
      const y = action === "pointer" ? input.y : input.delta_y === undefined ? 0 : input.delta_y;
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) throw new BrowserSessionError("Finite coordinates are required.");
      const size = session.driver.viewport?.() ?? VIEWPORT;
      if (action === "pointer" ? x < 0 || y < 0 || x > size.width || y > size.height : Math.abs(x) > 4000 || Math.abs(y) > 4000) throw new BrowserSessionError("Coordinates are outside the supported range.");
      work = async driver => {
        if ((await driver.pages()).activePageId !== pageId) throw new BrowserSessionError("The active tab changed; coordinate action discarded.", 409);
        return action === "pointer" ? driver.pointer(x, y) : driver.scroll(x, y);
      };
      summary = action === "pointer" ? `clicked viewport at ${x},${y}` : `scrolled viewport by ${x},${y}`;
    } else {
      throw new BrowserSessionError("browser action requires click, fill, key, pointer, or scroll");
    }
    const auditAction = action === "fill" ? "type" : action === "pointer" ? "click" : action;
    let uncertainRecorded = false;
    const recordUncertain = () => {
      if (!consequence || uncertainRecorded) return;
      uncertainRecorded = true;
      this.emit(scope, {
        type: "browser_action", sessionId: session.dto.id, executionId: scope.runId, actor: "agent",
        action: auditAction, summary: "Browser action outcome unconfirmed. Reconcile before retrying.",
        consequence, attemptId, outcome: "uncertain",
      });
    };
    const contextualWork = async (driver: BrowserDriver): Promise<BrowserPageInfo> => {
      if (boundGrant?.consumed) throw submissionAttemptConsumed();
      try {
        return await work(driver);
      } catch (error) {
        if (error instanceof BrowserDriverActionError && ["click_unconfirmed", "fill_unconfirmed"].includes(error.reason)) recordUncertain();
        if (!(error instanceof BrowserDriverActionError)) throw error;
        const selector = typeof input.selector === "string" ? input.selector : "";
        const detail = error.reason === "selector_count_timeout" ? "could not be counted before the deadline; no input was attempted"
          : error.reason === "selector_count_unconfirmed" ? "could not be counted on the selected page; no input was attempted"
          : error.reason === "invalid_selector" ? "is not valid CSS"
          : error.reason === "selector_not_found" ? "matched no element"
            : error.reason === "selector_ambiguous" ? "matched multiple elements; inspect and use a unique selector"
              : error.reason === "selector_not_interactable" ? "is covered or not currently interactable; inspect before retrying"
                : error.reason === "click_unconfirmed" ? "could not be confirmed and may have taken effect; inspect before any retry"
                  : error.reason === "fill_unconfirmed" ? "could not be confirmed and may have partially changed the field; inspect before retrying"
                    : "is not editable";
        const status = error.reason === "selector_not_found" ? 404
          : error.reason === "invalid_selector" ? 400 : 409;
        throw new BrowserSessionError(`browser ${String(action)} selector ${JSON.stringify(selector)} ${detail}`, status, error.reason);
      }
    };
    return this.pageAction(scope, session, "agent", undefined, contextualWork, async (info) => {
      session.agentActivity = session.driver?.activity?.();
      this.updateInfo(session, info);
      const audit = this.emit(scope, {
        type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
        actor: "agent", action: auditAction, summary, url: session.dto.url,
        ...(consequence ? { consequence, attemptId } : {}),
        ...(sharedSubmission ? { pageId } : {}),
      });
      if (sharedSubmission) await audit;
      return publicDto(session);
    }, true, recordUncertain, finalSubmission ? boundGrant : undefined);
  }

  async operatorInput(scope: BrowserScope, input: BrowserOperatorInputRequest): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    this.assertControl(session, "operator", input.expectedControlEpoch);
    let work: (driver: BrowserDriver) => Promise<BrowserPageInfo>;
    let summary: string;
    if (input.kind === "click") {
      const size = session.driver?.viewport?.() ?? VIEWPORT;
      if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0 || input.x > size.width || input.y > size.height) {
        throw new BrowserSessionError("browser click coordinates are outside the viewport");
      }
      work = (driver) => driver.pointer(input.x, input.y);
      summary = `clicked viewport at ${Math.round(input.x)},${Math.round(input.y)}`;
    } else if (input.kind === "type") {
      if (!input.text) throw new BrowserSessionError("browser type text must not be empty");
      work = (driver) => driver.type(input.text);
      summary = "typed into the focused page control";
    } else if (input.kind === "key") {
      const key = validateBrowserKey(input.key);
      work = (driver) => driver.key(key);
      summary = `pressed ${input.key}`;
    } else {
      if (![input.deltaX, input.deltaY].every(Number.isFinite) || Math.abs(input.deltaX) > 4_000 || Math.abs(input.deltaY) > 4_000) {
        throw new BrowserSessionError("browser scroll delta is invalid");
      }
      work = (driver) => driver.scroll(input.deltaX, input.deltaY);
      summary = `scrolled viewport by ${Math.round(input.deltaX)},${Math.round(input.deltaY)}`;
    }
    const guardedWork = async (driver: BrowserDriver) => {
      const pages = await driver.pages();
      const size = driver.viewport?.() ?? VIEWPORT;
      if ((input.expectedPageId && input.expectedPageId !== pages.activePageId) ||
          (input.expectedViewport && (input.expectedViewport.width !== size.width || input.expectedViewport.height !== size.height))) {
        throw new BrowserSessionError("The browser tab or size changed. Check the page before continuing.", 409);
      }
      session.agentActivity = undefined;
      return work(driver);
    };
    return this.pageAction(scope, session, "operator", input.expectedControlEpoch, guardedWork, (info) => {
      this.updateInfo(session, info);
      this.emit(scope, {
        type: "browser_action", sessionId: session.dto.id, executionId: scope.runId,
        actor: "operator", action: input.kind, summary, url: session.dto.url,
      });
      return publicDto(session);
    });
  }

  async newPage(scope: BrowserScope, expectedControlEpoch: number, owner: BrowserControlOwner = "operator"): Promise<BrowserSessionDto> {
    const session = this.ready(scope);
    if (!session.dto.capabilities?.multiPage) throw new BrowserSessionError("New tabs are unavailable in this browser.", 409);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async driver => {
      if (!driver.newPage) throw new BrowserSessionError("New tabs are unavailable.");
      return driver.newPage();
    }, pages => { this.updatePages(session, pages); return publicDto(session); });
  }

  async resizeViewport(scope: BrowserScope, pageId: string, size: BrowserViewportSize, expectedControlEpoch: number): Promise<void> {
    if (![size?.width, size?.height].every(Number.isSafeInteger) || size.width < 320 || size.width > 2560 || size.height < 200 || size.height > 1600) throw new BrowserSessionError("Invalid browser viewport size.");
    const session = this.ready(scope);
    // Resizing can reflow targets: only the current operator may change geometry.
    await this.pageAction(scope, session, "operator", expectedControlEpoch, async driver => {
      if (!driver.resizeViewport) throw new BrowserSessionError("Browser resizing is unavailable.");
      await driver.resizeViewport(pageId, size);
      session.lastFrame = undefined;
      session.agentActivity = undefined;
    });
  }

  async captureFrame(scope: BrowserScope, requestedPageId?: string): Promise<{ body: Buffer; revision: number; metadata: BrowserFrameMetadata }> {
    const session = this.ready(scope);
    const pageId = requestedPageId ?? session.dto.activePageId ?? "";
    if (session.lastFrame?.metadata.pageId === pageId && Date.now() - session.lastFrame.capturedAt < 250) {
      return session.lastFrame;
    }
    if (session.frameCapture) {
      if (session.framePageId === pageId) return session.frameCapture;
      await session.frameCapture;
      return this.captureFrame(scope, requestedPageId);
    }
    session.framePageId = pageId;
    const capture = async (driver: BrowserDriver) => {
      const body = await driver.capture(pageId || undefined);
      const activity = session.agentActivity;
      return { body, metadata: { pageId, viewport: driver.viewport?.(pageId) ?? VIEWPORT,
        ...(session.dto.controlOwner === "agent" && activity?.pageId === pageId && Date.now() - activity.at < 2_500 ? { activity } : {}) } };
    };
    const commit = ({ body, metadata }: Awaited<ReturnType<typeof capture>>) => {
      if (!body.length || body.length > MAX_FRAME_BYTES) throw new BrowserSessionError("browser frame exceeds the 16 MiB limit", 503);
      session.dto = { ...session.dto, frameRevision: session.dto.frameRevision + 1, updatedAt: new Date().toISOString() };
      session.lastFrame = { body, revision: session.dto.frameRevision, capturedAt: Date.now(), metadata };
      return { body, revision: session.dto.frameRevision, metadata };
    };
    const navigation = session.navigationInProgress;
    // A slow DOMContentLoaded must not freeze the read-only live view. Keep
    // every other frame on the normal action queue, and never publish pixels
    // after a page/session revision changed during this concurrent capture.
    const inFlight = navigation?.pageId === pageId && navigation.driver === session.driver
      ? (async () => {
        const driver = navigation.driver;
        const lifecycleEpoch = session.lifecycleEpoch;
        const revision = session.dto.frameRevision;
        this.assertLifecycle(scope, session, driver, lifecycleEpoch);
        const result = await capture(driver);
        this.assertLifecycle(scope, session, driver, lifecycleEpoch);
        // The navigation may have committed a new document during capture.
        // Discard those pixels and observe the settled page once, rather than
        // briefly showing an older frame or surfacing a false disconnect.
        if (session.dto.frameRevision !== revision) {
          return this.pageAction(scope, session, undefined, undefined, capture, commit, false);
        }
        return commit(result);
      })()
      : this.pageAction(scope, session, undefined, undefined, capture, commit, false);
    session.frameCapture = inFlight.finally(() => { session.frameCapture = undefined; });
    return session.frameCapture;
  }

  /** The operator preview uses Chrome's painted-frame stream when the broker
   * supports it. Older persistent brokers retain the bounded PNG fallback. */
  async previewFrame(scope: BrowserScope, requestedPageId?: string): Promise<{
    body: Buffer; sequence: number; mediaType: "image/jpeg" | "image/png"; metadata: BrowserFrameMetadata;
  }> {
    const session = this.ready(scope);
    const pageId = requestedPageId ?? session.dto.activePageId ?? "";
    if (!session.driver.preview) {
      const frame = await this.captureFrame(scope, requestedPageId);
      return { body: frame.body, sequence: frame.revision, mediaType: "image/png", metadata: frame.metadata };
    }
    const preview = async (driver: BrowserDriver) => {
      const result = await driver.preview!(pageId || undefined);
      const body = Buffer.from(result.data, "base64");
      if (!body.length || body.length > MAX_FRAME_BYTES || body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) {
        throw new BrowserSessionError("browser preview is invalid or exceeds the 16 MiB limit", 503);
      }
      const activity = session.agentActivity;
      const metadata: BrowserFrameMetadata = { pageId, viewport: driver.viewport?.(pageId) ?? VIEWPORT,
        ...(session.dto.controlOwner === "agent" && activity?.pageId === pageId && Date.now() - activity.at < 2_500 ? { activity } : {}) };
      return { body, sequence: result.sequence, mediaType: "image/jpeg" as const, metadata };
    };
    const navigation = session.navigationInProgress;
    if (navigation?.pageId === pageId && navigation.driver === session.driver) {
      const lifecycleEpoch = session.lifecycleEpoch;
      const revision = session.dto.frameRevision;
      this.assertLifecycle(scope, session, navigation.driver, lifecycleEpoch);
      const frame = await preview(navigation.driver);
      this.assertLifecycle(scope, session, navigation.driver, lifecycleEpoch);
      if (session.dto.frameRevision === revision) return frame;
    }
    return this.pageAction(scope, session, undefined, undefined, preview, result => result, false);
  }

  private operatorObservation(scope: BrowserScope, context: BrowserOperatorObservationContext): ManagedSession & {driver: BrowserDriver} {
    if (!context || typeof context.sessionId !== "string" || !context.sessionId || !Number.isSafeInteger(context.expectedControlEpoch) || context.expectedControlEpoch < 0) {
      throw new BrowserSessionError("sessionId and expectedControlEpoch are required.", 400);
    }
    const session = this.ready(scope);
    if (session.dto.id !== context.sessionId) throw new BrowserSessionError("Browser session changed; refresh before observing.", 409);
    this.assertControl(session, "operator", context.expectedControlEpoch);
    return session;
  }

  async operatorConsole(scope: BrowserScope, context: BrowserOperatorObservationContext, query: BrowserConsoleQuery): Promise<BrowserConsoleResult> {
    const session = this.operatorObservation(scope, context);
    if (!query || typeof query.pageId !== "string" || !session.dto.pages.some(page => page.id === query.pageId)) {
      throw new BrowserSessionError("Select an admitted page from the current browser session.", 409);
    }
    return this.consoleQuery(scope, query, "operator", context.expectedControlEpoch);
  }

  async operatorRecordingStart(scope: BrowserScope, context: BrowserOperatorObservationContext, pageId: string): Promise<BrowserRecordingStatus> {
    const session = this.operatorObservation(scope, context);
    const destination = this.sharedOperatorDestination(scope, context);
    if (!pageId || pageId !== session.dto.activePageId || !session.dto.pages.some(page => page.id === pageId)) {
      throw new BrowserSessionError("Refresh and select the current inspected page before recording.", 409);
    }
    return this.startRecording(scope, pageId, "operator", context.expectedControlEpoch, destination);
  }

  private sharedOperatorDestination(scope: BrowserScope, context: BrowserOperatorObservationContext): BrowserRecordingDestination | undefined {
    if (scope.agentId !== "project-browser:saved-browser" && (!scope.owner || scope.agentId !== browserOwnerId(scope.owner))) {
      if (context.destination && context.destination.conversationId !== scope.conversationId) throw new BrowserSessionError("Recording destination does not match this private browser's Chat.", 403);
      return undefined;
    }
    if (!this.operatorRecordingAuthority) throw new BrowserSessionError("Operator recording publication is unavailable for this browser.", 409, "operator_recording_unavailable");
    return this.operatorRecordingAuthority.destination(scope, context.destination?.conversationId);
  }

  private assertRecordingDestination(session: ManagedSession, destination: BrowserRecordingDestination | undefined): void {
    const bound = session.recording?.destination;
    if (session.recording && (bound?.projectId !== destination?.projectId || bound?.conversationId !== destination?.conversationId)) throw new BrowserSessionError("Recording belongs to its original destination Chat.", 409);
  }

  async operatorRecordingStop(scope: BrowserScope, context: BrowserOperatorObservationContext, id: string): Promise<BrowserRecordingArtifact> {
    const session = this.operatorObservation(scope, context);
    this.assertRecordingDestination(session, this.sharedOperatorDestination(scope, context));
    if (typeof id !== "string" || !id || id.length > 200) throw new BrowserSessionError("recordingId is required.", 400);
    return this.stopRecording(scope, id, "operator", context.expectedControlEpoch);
  }

  async operatorRecordingStatus(scope: BrowserScope, context: BrowserOperatorObservationContext): Promise<BrowserOperatorRecordingState> {
    const session = this.operatorObservation(scope, context);
    const destination = this.sharedOperatorDestination(scope, context);
    return this.pageAction(scope, session, "operator", context.expectedControlEpoch, async () => {
      this.assertRecordingDestination(session, destination ? this.operatorRecordingAuthority!.destination(scope, destination.conversationId) : undefined);
      const recording = session.recording;
      if (!recording || recording.owner !== "operator" || recording.epoch !== context.expectedControlEpoch || recording.runId !== (scope.actorRunId ?? scope.runId)) return {};
      return {recording: {...recording.status}, ...(recording.destination ? {destination: {...recording.destination}} : {}), ...(recording.artifact ? {artifact: {...recording.artifact}} : {})};
    }, value => value, false);
  }

  private async stopNetworkObservation(session: ManagedSession): Promise<void> {
    if (!session.networkGrant) return;
    await session.driver?.stopNetworkObservation?.().catch(() => {});
    session.networkGrant = undefined;
  }

  async networkQuery(scope: BrowserScope, pageId: unknown, cursor: unknown, limit: unknown): Promise<BrowserNetworkResult> {
    if (typeof pageId !== "string" || !pageId || pageId.length > 200 ||
        cursor !== undefined && (typeof cursor !== "string" || !networkCursorPattern.test(cursor)) ||
        limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new BrowserSessionError("Invalid network observation query.", 400);
    }
    const runId = scope.actorRunId ?? scope.runId;
    if (!runId) return noNetworkEvidence("unsupported");
    const session = this.ready(scope);
    const epoch = session.dto.controlEpoch;
    return this.pageAction(scope, session, "agent", epoch, async driver => {
      if (pageId !== session.dto.activePageId) return noNetworkEvidence("interrupted");
      if (!driver.networkQuery) return noNetworkEvidence("unsupported");
      const grant = session.networkGrant;
      if (cursor && (!grant || grant.runId !== runId || grant.epoch !== epoch || grant.pageId !== pageId)) {
        return noNetworkEvidence("cursor_lost");
      }
      // A grant records collection ownership even when the transport fails after arming.
      if (!cursor) session.networkGrant = {pageId, runId, epoch};
      try { return await driver.networkQuery({pageId, cursor, limit}); }
      catch { return noNetworkEvidence("unsupported"); }
    }, result => result, false);
  }

  async consoleQuery(scope: BrowserScope, query: BrowserConsoleQuery = {}, owner: BrowserControlOwner = "agent", expectedControlEpoch?: number): Promise<BrowserConsoleResult> {
    const session = this.ready(scope);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async driver => {
      if (!driver.consoleQuery) throw new BrowserSessionError("Console queries are unavailable for this browser driver.", 409);
      if (owner === "operator" && !(await driver.pages()).pages.some(page => page.pageId === query.pageId)) throw new BrowserSessionError("The selected page is no longer admitted.", 409);
      return driver.consoleQuery(query);
    }, value => value, false);
  }

  async startRecording(scope: BrowserScope, pageId: string, owner: BrowserControlOwner = "agent", expectedControlEpoch?: number, destination?: BrowserRecordingDestination): Promise<BrowserRecordingStatus> {
    if (typeof pageId !== "string" || !pageId || pageId.length > 200) throw new BrowserSessionError("An inspected page_id is required.", 400);
    const session = this.ready(scope);
    return this.pageAction(scope, session, owner, expectedControlEpoch, async driver => {
      if (!driver.recordingStart) throw new BrowserSessionError("Recording is unavailable for this browser driver.", 409);
      if (owner === "operator") {
        const pages = await driver.pages();
        if (pages.activePageId !== pageId || !pages.pages.some(page => page.pageId === pageId)) throw new BrowserSessionError("Active page changed; refresh before recording.", 409);
        if (this.ready(scope) !== session) throw new BrowserSessionError("Browser session changed before recording.", 409);
        this.assertControl(session, owner, expectedControlEpoch);
      }
      if (!session.recording || session.recording.owner !== owner || session.recording.runId !== (scope.actorRunId ?? scope.runId) || session.recording.epoch !== session.dto.controlEpoch) {
        await driver.recordingDiscard?.(); session.recording = undefined;
      }
      const status = await driver.recordingStart(pageId);
      if (destination) {
        try {
          const fresh = this.operatorRecordingAuthority!.destination(scope, destination.conversationId);
          if (fresh.projectId !== destination.projectId) throw new BrowserSessionError("Recording destination ownership changed.", 409);
        } catch (error) { await driver.recordingDiscard?.(); throw error; }
      }
      return status;
    }, status => {
      session.recording = {status, owner, ...(destination ? {destination: {...destination}} : {}), runId: scope.actorRunId ?? scope.runId, epoch: session.dto.controlEpoch};
      if (!destination) this.emit(scope, {type: "browser_action", sessionId: session.dto.id, executionId: scope.actorRunId ?? scope.runId,
        actor: owner, action: "inspect", summary: "Started explicit page-frame recording (60 seconds / 120 frames / 8 MiB maximum)."});
      return status;
    }, false);
  }

  async stopRecording(scope: BrowserScope, id: string, owner: BrowserControlOwner = "agent", expectedControlEpoch?: number): Promise<BrowserRecordingArtifact> {
    const session = this.ready(scope);
    // Join the same action queue and retain authority through artifact publication.
    return this.pageAction(scope, session, owner, expectedControlEpoch, async driver => {
      const recording = session.recording;
      if (!recording || recording.owner !== owner || recording.status.id !== id || recording.runId !== (scope.actorRunId ?? scope.runId) || recording.epoch !== session.dto.controlEpoch) {
        throw new BrowserSessionError("Recording requires its original Run and control grant.", 409);
      }
      if (recording.destination) this.assertRecordingDestination(session, this.operatorRecordingAuthority!.destination(scope, recording.destination.conversationId));
      if (recording.artifact) return recording.artifact;
      if (!driver.recordingStop) throw new BrowserSessionError("Recording is unavailable for this browser driver.", 409);
      const data = await driver.recordingStop(id);
      if (!data.frames.length) {
        await driver.recordingDiscard?.(); session.recording = undefined;
        throw new BrowserSessionError("The recording has no frames; no empty artifact was published. Start a new recording after the page paints.", 409);
      }
      const body = Buffer.from(JSON.stringify(data));
      if (body.length > 9 * 1024 * 1024) throw new BrowserSessionError("Recording exceeded its byte limit.", 413);
      const artifactId = randomUUID(), relative = path.posix.join("browser", `${artifactId}.recording.json`);
      const published = await publishManagedArtifactContentAsync(this.dataDir, recording.destination?.projectId ?? scope.artifactProjectId ?? scope.projectId, artifactId, body);
      if (this.ready(scope) !== session || session.recording !== recording || recording.epoch !== session.dto.controlEpoch) throw new BrowserSessionError("Browser authority changed before recording publication.", 409);
      this.assertControl(session, owner, expectedControlEpoch);
      if (recording.destination) {
        const fresh = this.operatorRecordingAuthority!.destination(scope, recording.destination.conversationId);
        this.assertRecordingDestination(session, fresh);
        this.operatorRecordingAuthority!.publish(scope, fresh, {id: artifactId, path: relative, createdAt: new Date().toISOString(), size: published.size, sha256: published.sha256});
      } else await this.emit(scope, {type: "generated_artifact", artifactId, executionId: scope.actorRunId ?? scope.runId,
        path: relative, sourcePath: relative, name: "Browser recording (timestamped JPEG frames)", mediaType: "application/json",
        size: published.size, sha256: published.sha256, visibility: "project"});
      recording.artifact = {...(recording.destination ? {destination: {...recording.destination}} : {}), artifactId, artifactRef: `ponderosa://artifact/${artifactId}`, path: relative, mediaType: "application/json", frames: data.frames.length, reason: data.reason};
      await driver.recordingDiscard?.();
      return recording.artifact;
    }, value => value, false);
  }

  async captureArtifact(scope: BrowserScope): Promise<{artifact: {
    artifactId: string;
    artifactRef: string;
    path: string;
    width: number;
    height: number;
  }; frame: Buffer}> {
    const session = this.ready(scope);
    this.assertControl(session, "agent");
    const { body, size } = await this.pageAction(scope, session, "agent", undefined, async (driver) => ({ captured: await driver.capture(), size: driver.viewport?.() ?? VIEWPORT }), ({ captured, size }) => {
      if (!captured.length || captured.length > MAX_FRAME_BYTES) throw new BrowserSessionError("browser screenshot exceeds the 16 MiB limit", 503);
      session.dto = { ...session.dto, frameRevision: session.dto.frameRevision + 1, updatedAt: new Date().toISOString() };
      // Captures use device pixels while pointer coordinates stay CSS pixels.
      const imageSize = captured.length >= 24 && captured.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? { width: captured.readUInt32BE(16), height: captured.readUInt32BE(20) } : size;
      return { body: captured, size: imageSize };
    }, false);
    const artifactId = randomUUID();
    const relative = path.posix.join("browser", `${artifactId}.png`);
    const published = await publishManagedArtifactContentAsync(
      this.dataDir,
      scope.artifactProjectId ?? scope.projectId,
      artifactId,
      body,
    );
    await this.emit(scope, {
      type: "browser_screenshot", sessionId: session.dto.id, executionId: scope.actorRunId ?? scope.runId,
      artifactId, path: relative, width: size.width, height: size.height,
      size: published.size, sha256: published.sha256,
    });
    return { artifact: {
      artifactId,
      artifactRef: `ponderosa://artifact/${artifactId}`,
      path: relative,
      ...size,
    }, frame: body };
  }

  async close(scope: BrowserScope, reason = "explicit_close",
    expected?: { sessionId: string; controlEpoch: number }): Promise<BrowserSessionDto> {
    const session = this.owned(scope);
    if (expected && (session.dto.id !== expected.sessionId || session.dto.controlEpoch !== expected.controlEpoch)) {
      throw new BrowserSessionError("The browser session or control epoch changed.", 409, "browser_close_conflict");
    }
    if (expected && (scope.owner?.kind !== "chat" || session.dto.location !== "hosted" ||
        session.dto.profileMode !== "disposable")) {
      throw new BrowserSessionError("Exact cleanup requires a disposable hosted Chat browser.", 409);
    }
    const retained = this.retainedBrowsers.beginCleanup(session.dto);
    if (!retained && session.dto.status === "closed" && !session.closingDriver && !session.spawnHandles.size &&
        !session.opening && !session.cleanup && !session.cleanupError &&
        !session.retainedAdoptionUnconfirmed && !session.launchLease) return publicDto(session);
    const hadTerminationHandle = this.retainedHandles(session).length > 0;
    if (retained && !hadTerminationHandle && !session.observedTermination && !session.opening) {
      throw new BrowserSessionError("Retained browser cleanup has no confirmed termination authority. Explicit recovery is required.", 409, "browser_recovery_required");
    }
    const opening = session.opening;
    const publication = session.spawnPublication;
    const driver = session.driver ?? session.closingDriver;
    session.launchAbort.abort();
    session.driver = undefined;
    session.closingDriver = driver;
    session.lifecycleEpoch += 1;
    session.replayUrl = undefined;
    session.lastFrame = undefined;
    session.frameCapture = undefined;
    session.dto = {
      ...session.dto, status: "closed", controlEpoch: session.dto.controlEpoch + 1,
      updatedAt: new Date().toISOString(),
    };
    this.lifecycle(session, reason);

    // A spawn-time handle is actionable even while readiness is stalled. Close
    // it before awaiting the factory so deletion/shutdown cannot be held hostage
    // by an initialization Promise whose process is already known.
    try {
      await this.closeRetainedHandles(session);
      if (opening) {
        // A factory may never settle after publishing its process handles. The
        // final synchronous publication explicitly seals the authority set, so
        // cleanup need not guess from the timing of the first callback.
        const openingSettled = opening.then(() => undefined, () => undefined);
        await Promise.race([
          openingSettled,
          ...(publication ? [publication.promise.then(() =>
            publication.coversReturnedDriver ? undefined : openingSettled)] : []),
        ]);
        await this.closeRetainedHandles(session);
      }
      session.observedTermination ||= hadTerminationHandle;
      this.retainedBrowsers.finishCleanup(retained, session.observedTermination === true);
      await fs.rm(path.join(this.dataDir, "retained-browser-uploads", session.dto.id), { recursive: true, force: true });
      session.controlRevocationPending = false;
      session.controlRevocationError = undefined;
      return publicDto(session);
    } finally {
      if (session.dto.status === "closed" && session.opening === opening) session.opening = undefined;
      if (session.spawnPublication === publication) session.spawnPublication = undefined;
    }
  }

  async closeRun(scope: BrowserScope, reason: string): Promise<void> {
    const session = this.sessions.get(scope.agentId);
    if (!session || !sameScope(session.dto, scope)) return;
    await this.close(scope, reason);
  }

  async closeAgent(agentId: string, reason: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    await this.close(session.dto, reason);
  }

  async closeAll(reason: string): Promise<void> {
    const retaining = reason === "server_shutdown" || reason === "deployment_drain";
    const results = await Promise.allSettled([...this.sessions.values()].map(async session => {
      if (session.detaching) return session.detaching;
      if (retaining && session.dto.status === "ready" && (session.runtimeForm || session.guardedFixtureBinding?.preparedPacket)) {
        await this.close(session.dto, "guarded_preparation_restart");
        return;
      }
      if (retaining && session.dto.status === "ready" && session.controlRevocationPending) await this.revokeAgentControl(session.dto);
      if (this.retainShared && retaining && session.driver?.suspend && session.dto.status === "ready" && !session.cleanupError) {
        const driver = session.driver;
        const operation = (async () => {
          if (reason === "deployment_drain") session.safeForRestart = false;
          const activityGeneration = session.activityGeneration ?? 0;
          if (reason === "server_shutdown") ++session.lifecycleEpoch;
          session.nextRun = undefined;
          session.dto = { ...session.dto, controlOwner: "operator", controlEpoch: session.dto.controlEpoch + 1, nextRunAgentId: undefined };
          await session.queue.catch(() => undefined);
          if (reason === "deployment_drain") {
            await this.stopNetworkObservation(session);
            await driver.cancelPendingFileChooser("deployment_drain");
            await session.queue.catch(() => undefined);
            this.lifecycle(session, "prepared_for_application_restart");
            session.safeForRestart = session.activityGeneration === activityGeneration;
          } else {
            // Drain already received broker acknowledgment for chooser cleanup.
            // Repeating that queued RPC during shutdown can outlive the host's
            // stop deadline while the retained browser is otherwise safe.
            const chooserAlreadyCancelled = session.safeForRestart === true;
            session.safeForRestart = false;
            this.lifecycle(session, "application_detached");
            await driver.suspend!(chooserAlreadyCancelled);
            session.driver = undefined;
            session.spawnHandles.clear();
            session.launchLease?.release(); session.launchLease = undefined;
            session.dto = { ...session.dto, status: "closed" };
          }
        })();
        session.detaching = operation;
        try { await operation; } finally { session.detaching = undefined; }
        return;
      }
      await this.close(session.dto, reason);
    }));
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "browser cleanup did not complete");
  }

  async restoreRetained(ids: string[], factory: BrowserDriverFactory, resolveOwner: (dto: BrowserSessionDto) => BrowserScope = dto => dto): Promise<void> {
    this.assertManagedBrowserEnabled();
    this.retainedBrowsers.recordBrokerClaim(ids);
    const checkpoints = new Map(this.retainedBrowsers.snapshot().map(entry => [entry.filename, entry]));
    const brokerIds = new Set(ids);
    for (const id of brokerIds) {
      const checkpoint = checkpoints.get(`${id}.json`);
      // An equal session ID cannot tie an unbound receipt to a broker launch.
      if (!checkpoint?.record?.launchGeneration || !checkpoint.body || checkpoint.conflict) continue;
      checkpoints.delete(`${id}.json`);
      const { checkpointVersion: _version, launchGeneration: _generation, guardedRuntimeForm, ...fields } = JSON.parse(checkpoint.body.toString("utf8"));
      const recorded = fields as BrowserSessionDto;
      let resolved: BrowserScope;
      let retainedLaunchGeneration: string | undefined;
      try {
        const retained = this.retainedBrowsers.beginCleanup(recorded);
        if (!retained) continue;
        retainedLaunchGeneration = retained.record?.launchGeneration;
        resolved = resolveOwner(recorded);
      } catch { continue; } // Unknown custody stays retained and unexposed.
      const dto = { ...recorded, ...resolved };
      const ownerKey = browserOwnerId(dto.owner!);
      const expectedAgent = ownerKey === "saved-browser" ? "project-browser:saved-browser" : ownerKey;
      const expectedRun = dto.owner!.kind === "chat" ? `chat:v1:${dto.owner!.conversationId}` : "project:saved-browser";
      if (dto.id !== id || dto.agentId !== expectedAgent || dto.runId !== expectedRun || this.sessions.has(dto.agentId) ||
          !sameScope(recorded, resolved)) continue;
      try { this.assertAdmission(dto); } catch { continue; }
      const session: ManagedSession = {
        retainedLaunchGeneration,
        dto: { ...dto, status: "ready", location: "hosted", controlOwner: "operator", controlEpoch: dto.controlEpoch + 1, nextRunAgentId: undefined, pages: [], pageRevision: 0, frameRevision: 0, capabilities: { ...browserRuntimeCapabilities(), retainedAcrossAppRestart: true }, updatedAt: new Date().toISOString() },
        spawnHandles: new Set(), lateCleanups: new Set(), stagedUploadDirs: new Map(), queue: Promise.resolve(), lifecycleEpoch: 1, launchAbort: new AbortController(), launchFactoryPending: false,
      };
      this.sessions.set(dto.agentId, session);
      try {
        const launch = await this.acquireLaunch(dto, session, { profileMode: dto.profileMode, profileId: dto.profileId });
        session.driver = await factory(id, () => {}, undefined, event => this.commitPageEvent(session.dto, session, 1, event), { ...launch?.driver, owner: dto.owner, retainedLaunchGeneration });
        if (process.platform !== "win32" && session.driver.clickBoundSubmission) session.dto.capabilities.boundSubmissionClick = true;
        if (guardedRuntimeForm === true) {
          await this.close(session.dto, "guarded_form_retired_after_restart");
          continue;
        }
        session.dto.manualControl = session.driver.manualState?.();
        session.dto.capabilities.nativeDisplay = Boolean(session.driver.resizeDesktop);
        session.localRevision = session.driver.controlRevision?.();
        this.updatePages(session, await session.driver.pages());
        this.lifecycle(session, "application_reattached");
      } catch {
        // Adoption can have reached the broker even if its response failed.
        // Retain the exact lease and recovery obligation until cleanup is proven.
        session.dto = { ...session.dto, status: "failed", failure: "Retained browser adoption is unconfirmed; explicit recovery is required." };
        session.cleanupError = "Retained adoption is unconfirmed; broker cleanup must be proven before replacement.";
        session.retainedAdoptionUnconfirmed = !session.driver;
        if (!session.driver) this.retainedBrowsers.quarantine(id);
      }
    }
    for (const checkpoint of checkpoints.values()) {
      if (!checkpoint.record || !checkpoint.body || checkpoint.conflict) continue;
      const { checkpointVersion: _version, launchGeneration: _generation, ...fields } = JSON.parse(checkpoint.body.toString("utf8"));
      const recorded = fields as BrowserSessionDto;
      let owner: BrowserScope;
      try {
        if (!this.retainedBrowsers.beginCleanup(recorded)) continue;
        owner = resolveOwner(recorded);
        if (!sameScope(recorded, owner)) continue;
        if (!brokerIds.has(recorded.id) && this.retainedBrowsers.reconcileTermination(recorded)) continue;
      } catch { continue; }
      if (this.sessions.has(owner.agentId)) continue;
      this.sessions.set(owner.agentId, {
        retainedAdoptionUnconfirmed: true,
        dto: { ...recorded, ...owner, status: "failed", location: "hosted", controlOwner: "operator", controlEpoch: recorded.controlEpoch + 1, pages: [], pageRevision: 0, frameRevision: 0, capabilities: browserRuntimeCapabilities(), updatedAt: new Date().toISOString(), failure: "The browser service stopped before cleanup was confirmed. This retained browser requires recovery." },
        spawnHandles: new Set(), lateCleanups: new Set(), stagedUploadDirs: new Map(), queue: Promise.resolve(), lifecycleEpoch: 1, launchAbort: new AbortController(), launchFactoryPending: false,
      });
    }
  }

  private async closeOwnedResources(target: RetainedBrowserTarget, reason: string, peers: BrowserSessionManager[]): Promise<void> {
    const managers = [...new Set([this, ...peers])];
    const inventories = [...new Set(managers.map(manager => manager.retainedBrowsers))];
    // One synchronous combined snapshot before any manager removes metadata.
    // Every reference must have one exact loaded owner and a termination handle.
    for (const inventory of inventories) {
      for (const entry of inventory.snapshot(target)) {
        const owners = managers.flatMap(manager => [...manager.sessions.values()]
          .filter(session => inventory.matches(entry, session.dto)));
        if (owners.length !== 1 || (!owners[0]!.observedTermination &&
            !owners[0]!.driver && !owners[0]!.closingDriver && !owners[0]!.spawnHandles.size && !owners[0]!.opening)) {
          throw new BrowserSessionError("Retained browser cleanup requires its exact session, owner, profile and termination authority.", 409, "browser_recovery_required");
        }
      }
    }
    const belongs = (session: ManagedSession): boolean => [session.dto, ...(session.cleanupSource ? [session.cleanupSource] : [])]
      .some(scope => "projectId" in target ? scope.projectId === target.projectId :
        "conversationId" in target ? scope.owner?.kind === "chat" && scope.owner.conversationId === target.conversationId :
        session.dto.profileId === target.profileId);
    for (let pass = 0; pass < 20; pass += 1) {
      const results = await Promise.allSettled(managers.flatMap(manager => [...manager.sessions.values()]
        .filter(belongs).map(session => manager.close(session.dto, reason))));
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Browser owner cleanup remains pending");
      const pending = managers.some(manager => [...manager.sessions.values()].some(session => belongs(session) &&
        Boolean(session.opening || session.driver || session.closingDriver || session.spawnHandles.size || session.cleanup || session.retainedAdoptionUnconfirmed || session.launchLease)));
      if (!pending) {
        for (const inventory of inventories) inventory.assertClear(target);
        return;
      }
    }
    throw new Error("Browser owner cleanup did not reach a fixed point");
  }

  async closeChat(conversationId: string, reason: string, peers: BrowserSessionManager[] = []): Promise<void> {
    await this.closeOwnedResources({ conversationId }, reason, peers);
  }

  async closeProject(projectId: string, reason: string, peers: BrowserSessionManager[] = []): Promise<void> {
    await this.closeOwnedResources({ projectId }, reason, peers);
  }
}
