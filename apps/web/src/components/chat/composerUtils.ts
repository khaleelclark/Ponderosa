import { parseNativeTurnCommand } from "@ponderosa/core";
import {
  ASSET_MEDIA_TYPES,
  declaredAudioContainer,
  normalizeCanonicalText,
  shouldBackTextWithArtifact,
} from "@ponderosa/core";
import type {
  AssetLimitsDto,
  ConversationDraftConflictDto,
  ConversationDraftDto,
  DraftPendingSubmissionDto,
  EngineCommand,
  EngineComposerCapability,
  ResolveConversationDraftConflictResponse,
} from "@ponderosa/core";

/** Observed runtime refreshes cannot replace an already-dispatched exact retry. */
export function pendingSubmissionAfterRuntimeObservation(
  pending: DraftPendingSubmissionDto | undefined,
): DraftPendingSubmissionDto | undefined {
  return pending?.request ? pending : undefined;
}

export function resolvedDraftConflictDraft(
  resolution: ResolveConversationDraftConflictResponse,
  observed?: ConversationDraftDto,
): ConversationDraftDto | undefined {
  const restored = resolution.draft;
  return [resolution.currentDraft, observed].reduce<ConversationDraftDto | undefined>(
    (latest, candidate) => candidate && (!latest || candidate.revision > latest.revision)
      ? candidate
      : latest,
    restored,
  );
}

export async function retryDraftRestoreForMissingAssets<T>(
  probe: () => Promise<T>,
  unavailableIds: (error: unknown) => string[] | undefined,
  retry: (missingIds: string[]) => Promise<T>,
): Promise<T> {
  try {
    return await probe();
  } catch (error) {
    const missingIds = unavailableIds(error);
    if (!missingIds) throw error;
    return retry(missingIds);
  }
}

export function deletableSupersededDraftAttachmentIds(
  pendingIds: Iterable<string>,
  draft: Pick<ConversationDraftDto, "attachmentIds" | "pastedTextAttachmentId">,
): string[] {
  const referenced = new Set([
    ...draft.attachmentIds,
    ...(draft.pastedTextAttachmentId ? [draft.pastedTextAttachmentId] : []),
  ]);
  return [...pendingIds].filter(id => !referenced.has(id));
}

export async function cleanupReleasedDraftAttachmentIds(
  pendingIds: Set<string>,
  draft: Pick<ConversationDraftDto, "attachmentIds" | "pastedTextAttachmentId">,
  remove: (id: string) => Promise<unknown>,
): Promise<void> {
  await Promise.all(
    deletableSupersededDraftAttachmentIds(pendingIds, draft).map(async id => {
      try {
        await remove(id);
        pendingIds.delete(id);
      } catch {
        // Keep the exact write incarnation's failed cleanup eligible for retry.
        pendingIds.add(id);
      }
    }),
  );
}

export function shouldSendComposerKey(event: {
  key: string;
  ctrlKey?: boolean;
  shiftKey: boolean;
  isComposing: boolean;
  repeat: boolean;
}): boolean {
  return shouldConsumeComposerKey(event) && !event.repeat;
}

export function shouldConsumeComposerKey(event: {
  key: string;
  ctrlKey?: boolean;
  shiftKey: boolean;
  isComposing: boolean;
}): boolean {
  return event.key === "Enter" && !event.ctrlKey && !event.shiftKey && !event.isComposing;
}

/** Consume Ctrl+Enter even when Queue is unavailable; it must never become
 * ordinary Send, a suggestion selection, or a mobile newline. */
export function shouldConsumeComposerQueueKey(event: {
  key: string;
  ctrlKey?: boolean;
  shiftKey: boolean;
  isComposing: boolean;
}): boolean {
  return event.key === "Enter" && Boolean(event.ctrlKey) && !event.shiftKey && !event.isComposing;
}

export function shouldIgnoreComposerKey(event: {
  isComposing: boolean;
  keyCode?: number;
}): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function shouldAdoptHydratedDraft(
  _editorFocused: boolean,
  locallyEdited: boolean,
): boolean {
  return !locallyEdited;
}

export function hydratedPastedTextContent<T>(input: {
  attachmentId?: string;
  restoredText?: string;
  failure?: T;
  cleanMutationGeneration: number;
  currentMutationGeneration: number;
}): {
  attachmentId?: string;
  text?: string;
  failure?: T;
} | undefined {
  if (
    input.cleanMutationGeneration !== input.currentMutationGeneration
  ) return undefined;
  return {
    ...(input.attachmentId ? { attachmentId: input.attachmentId } : {}),
    ...(input.failure
      ? { failure: input.failure }
      : input.restoredText !== undefined
        ? { text: input.restoredText }
        : {}),
  };
}

export function savedPastedTextCleanMutationGeneration(input: {
  cleanMutationGeneration: number;
  submittedMutationGeneration: number;
  currentMutationGeneration: number;
  submittedAttachmentId?: string;
  savedAttachmentId?: string;
}): number {
  return input.currentMutationGeneration === input.submittedMutationGeneration &&
      input.savedAttachmentId === input.submittedAttachmentId
    ? input.submittedMutationGeneration
    : input.cleanMutationGeneration;
}

export function draftContentRetryStillOwned(input: {
  capturedScope?: string;
  currentScope?: string;
  capturedHydrationGeneration: number;
  currentHydrationGeneration: number;
  removed: boolean;
  failurePresent: boolean;
  capturedPasteMutationGeneration?: number;
  currentPasteMutationGeneration?: number;
}): boolean {
  return input.capturedScope === input.currentScope &&
    input.capturedHydrationGeneration === input.currentHydrationGeneration &&
    !input.removed &&
    input.failurePresent &&
    (input.capturedPasteMutationGeneration === undefined ||
      input.capturedPasteMutationGeneration ===
        input.currentPasteMutationGeneration);
}

export function draftWriteContinuationStillOwned(input: {
  capturedScope?: string;
  currentScope?: string;
  capturedGeneration: number;
  currentGeneration: number;
}): boolean {
  return input.capturedScope === input.currentScope &&
    input.capturedGeneration === input.currentGeneration;
}

export function composerSubmissionMayClearDraft(input: {
  submittedMutationGeneration: number;
  currentMutationGeneration: number;
  stillOwnsDraft: boolean;
}): boolean {
  return input.stillOwnsDraft &&
    input.submittedMutationGeneration === input.currentMutationGeneration;
}

export function composerShouldSeedContinuationDestination(input: {
  previousSelectionKey?: string;
  nextSelectionKey: string;
  retainedSelectionKey?: string;
  localText: string;
  editorText: string;
  interactionStarted?: boolean;
}): boolean {
  return !input.interactionStarted && !input.retainedSelectionKey &&
    input.previousSelectionKey !== input.nextSelectionKey &&
    !input.localText.trim() &&
    !input.editorText.trim();
}

export function settledDraftWriteContinuation(
  tail: Promise<void>,
  continuation: () => Promise<void>,
): Promise<void> {
  return tail.catch(() => undefined).then(continuation);
}

/** Observing another surface's revision is not authority to overwrite or clear it. */
export function ownedDraftRevisionAfterObservation(
  ownedRevision: number,
  observedRevision: number,
  adopted: boolean,
): number {
  return adopted ? observedRevision : ownedRevision;
}

export interface DraftConflictRecoverySnapshot<TFile, TMention, TFailure> {
  text: string;
  attachmentIds: string[];
  files: Array<{ file: TFile; attachmentId: string }>;
  pastedText?: string;
  pastedTextAttachmentId?: string;
  mentionBindings: TMention[];
  pendingSubmission?: DraftPendingSubmissionDto;
  failedContents: TFailure[];
}

export interface RecoverableDraftConflict<TFile, TMention, TFailure> {
  conflict: ConversationDraftConflictDto;
  snapshot: DraftConflictRecoverySnapshot<TFile, TMention, TFailure>;
  /** The durable conflict was resolved elsewhere; one explicit retry may save the snapshot. */
  resolutionUnavailable?: true;
}

export function restagedDraftConflictSnapshot<TFile, TMention, TFailure>(
  snapshot: DraftConflictRecoverySnapshot<TFile, TMention, TFailure>,
  files: Array<{ file: TFile; attachmentId: string; fromId: string }>,
  pastedTextAttachmentId?: string,
  unavailableAttachmentIds: ReadonlySet<string> = new Set(),
): DraftConflictRecoverySnapshot<TFile, TMention, TFailure> {
  const replacementByHistoricalId = new Map(
    files.map(item => [item.fromId, item.attachmentId]),
  );
  const pendingSubmission = snapshot.pendingSubmission ? {
    ...snapshot.pendingSubmission,
    ...(snapshot.pendingSubmission.editableDraftAttachmentIds ? {
      editableDraftAttachmentIds: snapshot.pendingSubmission.editableDraftAttachmentIds
        .filter(id => !unavailableAttachmentIds.has(id))
        .map(id => replacementByHistoricalId.get(id) ?? id),
    } : {}),
    ...(snapshot.pendingSubmission.editablePastedTextAttachmentId
      ? unavailableAttachmentIds.has(snapshot.pendingSubmission.editablePastedTextAttachmentId)
        ? { editablePastedTextAttachmentId: undefined }
        : {
            editablePastedTextAttachmentId: pastedTextAttachmentId ??
              snapshot.pendingSubmission.editablePastedTextAttachmentId,
          }
      : {}),
  } : undefined;
  return {
    ...snapshot,
    attachmentIds: snapshot.attachmentIds
      .filter(id => !unavailableAttachmentIds.has(id))
      .map(id => replacementByHistoricalId.get(id) ?? id),
    files: snapshot.files
      .filter(item => !unavailableAttachmentIds.has(item.attachmentId))
      .map(item => ({
        file: item.file,
        attachmentId: replacementByHistoricalId.get(item.attachmentId) ?? item.attachmentId,
      })),
    ...(snapshot.pastedText !== undefined
      ? {
          pastedTextAttachmentId: pastedTextAttachmentId ??
            (snapshot.pastedTextAttachmentId &&
              !unavailableAttachmentIds.has(snapshot.pastedTextAttachmentId)
              ? snapshot.pastedTextAttachmentId
              : undefined),
        }
      : snapshot.pastedTextAttachmentId &&
          !unavailableAttachmentIds.has(snapshot.pastedTextAttachmentId)
        ? { pastedTextAttachmentId: snapshot.pastedTextAttachmentId }
        : { pastedTextAttachmentId: undefined }),
    mentionBindings: [...snapshot.mentionBindings],
    ...(pendingSubmission ? { pendingSubmission } : {}),
    failedContents: [...snapshot.failedContents],
  };
}

export function canonicalDraftConflictFiles<TFile>(
  files: Array<{ file: TFile; attachmentId: string }>,
  canonicalAttachmentIds: string[],
  replacements: Array<{ fromId: string; toId: string }> = [],
): {
  files: Array<{ file: TFile; attachmentId: string }>;
  missingAttachmentIds: string[];
} {
  const historicalByCanonicalId = new Map(
    replacements.map(item => [item.toId, item.fromId]),
  );
  const fileByHistoricalId = new Map(files.map(item => [item.attachmentId, item.file]));
  const resolved = canonicalAttachmentIds.map(attachmentId => ({
    attachmentId,
    file: fileByHistoricalId.get(
      historicalByCanonicalId.get(attachmentId) ?? attachmentId,
    ),
  }));
  return {
    files: resolved.flatMap(item => item.file
      ? [{ file: item.file, attachmentId: item.attachmentId }]
      : []),
    missingAttachmentIds: resolved.flatMap(item =>
      item.file ? [] : [item.attachmentId]),
  };
}

export function redundantDraftConflictUploadIds(
  uploadedIds: string[],
  canonicalAttachmentIds: ReadonlySet<string>,
): string[] {
  return uploadedIds.filter(id => !canonicalAttachmentIds.has(id));
}

export function recoverableDraftConflict<TFile, TMention, TFailure>(
  conflict: ConversationDraftConflictDto,
  snapshot: DraftConflictRecoverySnapshot<TFile, TMention, TFailure>,
): RecoverableDraftConflict<TFile, TMention, TFailure> {
  return { conflict, snapshot };
}

export function refreshRecoverableDraftConflict<TFile, TMention, TFailure>(
  recovery: RecoverableDraftConflict<TFile, TMention, TFailure>,
  current: ConversationDraftDto,
  conflicts: ConversationDraftConflictDto[],
): RecoverableDraftConflict<TFile, TMention, TFailure> | undefined {
  const conflict = conflicts.find(candidate => candidate.id === recovery.conflict.id);
  return conflict
    ? { conflict: { ...conflict, current }, snapshot: recovery.snapshot }
    : undefined;
}

export function unresolvedRecoverableDraftConflict<TFile, TMention, TFailure>(
  recovery: RecoverableDraftConflict<TFile, TMention, TFailure>,
  current: ConversationDraftDto,
): RecoverableDraftConflict<TFile, TMention, TFailure> {
  return {
    ...recovery,
    conflict: { ...recovery.conflict, current },
    snapshot: recovery.snapshot,
    resolutionUnavailable: true,
  };
}

export function restoreDraftConflictSnapshot<TFile, TMention, TFailure>(
  snapshot: DraftConflictRecoverySnapshot<TFile, TMention, TFailure>,
  currentEditVersion: number,
): DraftConflictRecoverySnapshot<TFile, TMention, TFailure> & {
  editVersion: number;
  locallyEdited: true;
} {
  return {
    ...snapshot,
    attachmentIds: [...snapshot.attachmentIds],
    files: [...snapshot.files],
    mentionBindings: [...snapshot.mentionBindings],
    failedContents: [...snapshot.failedContents],
    editVersion: currentEditVersion + 1,
    locallyEdited: true,
  };
}

export function composerRecipientGateSatisfied(input: {
  destinationMode?: "project-chat" | "fixed" | "target-required";
  newAgentSelected: boolean;
  requiredRecipientTagged: boolean;
  retryPrepared: boolean;
}): boolean {
  return input.retryPrepared ||
    input.destinationMode !== "target-required" ||
    input.newAgentSelected ||
    input.requiredRecipientTagged;
}

export function composerPreparedRetryAction<Action>(
  prepared: { action: Action; submissionIntentKey?: string } | undefined,
  submissionIntentKey?: string,
): Action | undefined {
  return prepared && prepared.submissionIntentKey === submissionIntentKey
    ? prepared.action
    : undefined;
}

export function composerDurableRetryAction(
  prepared: "send" | "queue" | undefined,
  activeRunDelivery: "steer" | "queue" | undefined,
): "send" | "queue" | undefined {
  return activeRunDelivery === "queue"
    ? "queue"
    : activeRunDelivery === "steer"
      ? "send"
      : prepared;
}

export function removeComposerPasteSelection(
  selection:
    | { kind: "range"; removeText: () => void }
    | { kind: "node"; removeNodes: () => void }
    | { kind: "other" },
): void {
  if (selection.kind === "range") selection.removeText();
  else if (selection.kind === "node") selection.removeNodes();
}

export function hydratedDraftContent<T>(
  revision: number,
  draftText: string,
  localText: string,
  mentionBindings: readonly T[],
): { text: string; mentionBindings: readonly T[] } {
  const restoreLocalText = revision === 0 && Boolean(localText) && !draftText;
  return {
    text: restoreLocalText ? localText : draftText,
    mentionBindings: restoreLocalText ? [] : mentionBindings,
  };
}

export function durableDraftContentReady(input: {
  conversationDraftId?: string;
  filesReady: boolean;
  pastedTextPresent: boolean;
  pastedTextAttachmentId?: string;
  pastedTextUploading: boolean;
  failedRestoreCount: number;
  localDraft?: boolean;
}): boolean {
  if (input.failedRestoreCount > 0) return false;
  if (!input.conversationDraftId) return !input.pastedTextPresent || input.localDraft === true;
  return input.filesReady && (!input.pastedTextPresent ||
    Boolean(input.pastedTextAttachmentId && !input.pastedTextUploading));
}

export function matchingEngineCommands(
  commands: EngineCommand[],
  prefix: string,
): EngineCommand[] {
  const normalized = prefix.toLocaleLowerCase();
  return commands.filter((command) =>
    command.name.toLocaleLowerCase().startsWith(normalized)
  );
}

export function engineCommandDisabledReason(
  command: EngineCommand,
): string | undefined {
  return command.status === "unavailable"
    ? command.unavailableReason ??
        "This provider command is not currently available."
    : undefined;
}

export function providerSlashSubmission(
  text: string,
  commands: readonly EngineCommand[],
): { command: EngineCommand; argumentsText?: string } | { error: string } | undefined {
  const match = /^\/([\p{L}\p{N}_:-]+)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return undefined;
  const command = commands.find((candidate) => candidate.name === match[1]);
  if (!command) return undefined;
  const unavailable = engineCommandDisabledReason(command);
  if (unavailable) return { error: unavailable };
  const argumentsText = match[2]?.trim();
  return { command, ...(argumentsText ? { argumentsText } : {}) };
}

export function composerCapabilityDisabledReason(
  capability: EngineComposerCapability,
): string | undefined {
  if (capability.status === "unavailable") {
    return (
      capability.unavailableReason ??
      "This capability is not currently available."
    );
  }
  if (capability.insertText) return undefined;
  if (capability.kind === "connector") {
    return "Available automatically to this Agent; no direct connector command is needed.";
  }
  if (capability.kind === "plugin") {
    return "Available automatically through its runtime-provided skills and connectors.";
  }
  return "This capability cannot be inserted in a message.";
}

export function capabilityDisplayName(capability: EngineComposerCapability): string {
  if (!/[:_-]/u.test(capability.label)) return capability.label;
  const raw = capability.label.includes(":") ? capability.label.split(":").at(-1)! : capability.label;
  const words = raw.replace(/[_-]+/gu, " ");
  return words === words.toLocaleLowerCase()
    ? words.replace(/\b\p{L}/gu, letter => letter.toLocaleUpperCase())
    : words;
}

export function matchingComposerCapabilities(
  capabilities: readonly EngineComposerCapability[],
  query: string,
): EngineComposerCapability[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [...capabilities];
  return capabilities.filter((capability) =>
    [capabilityDisplayName(capability), capability.label, capability.id, capability.kind, capability.description].some((value) =>
      value.toLocaleLowerCase().includes(normalized)
    )
  );
}

export function insertComposerCapability(
  text: string,
  caret: number,
  capability: EngineComposerCapability,
): { text: string; caret: number } | undefined {
  if (!capability.insertText || composerCapabilityDisabledReason(capability)) {
    return undefined;
  }
  return {
    text: `${text.slice(0, caret)}${capability.insertText}${text.slice(caret)}`,
    caret: caret + capability.insertText.length,
  };
}

export function canSubmitComposerText(input: {
  text: string;
  disabled: boolean;
  running: boolean;
  allowUnmentionedSend: boolean;
  mentionedHandles: string[];
  mentionedBusyHandles: string[];
}): boolean {
  return (
    input.text.trim().length > 0 &&
    !input.disabled &&
    !input.running &&
    (input.allowUnmentionedSend || input.mentionedHandles.length > 0)
  );
}

export function shouldExtractLongPaste(value: string): boolean {
  return shouldBackTextWithArtifact(normalizeCanonicalText(value).trim());
}

export function composerSubmissionText(
  text: string,
  pastedText?: string,
): string {
  return [text.trim(), pastedText?.trim()]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
}

export function shouldShowQueueControl(input: {
  text: string;
  hasAttachments: boolean;
  agentResponding: boolean;
  disabled: boolean;
}): boolean {
  return (
    input.agentResponding && !input.disabled
  );
}

const COMPOSER_ACCEPTED_MEDIA_TYPES = new Set<string>(ASSET_MEDIA_TYPES);
const COMPOSER_EXTENSION_MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heic",
  ".csv": "text/plain",
  ".json": "application/json",
  ".log": "text/plain",
  ".md": "text/plain",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".webm":"audio/webm", ".ogg":"audio/ogg", ".m4a":"audio/mp4", ".mp4":"audio/mp4",
};
const COMPOSER_MEDIA_TYPE_ALIASES: Record<string, string> = {
  "image/heif": "image/heic",
  "text/csv": "text/plain",
  "text/markdown": "text/plain",
  "text/x-markdown": "text/plain",
};
export const COMPOSER_MAX_FILES = 20;
export const COMPOSER_MAX_FILE_BYTES = 80 * 1024 * 1024;
const COMPOSER_MAX_MESSAGE_BYTES = 80 * 1024 * 1024;

function composerFileMediaType(file: Pick<File, "name" | "type">): string {
  const declared = file.type
    .split(";", 1)[0]
    ?.trim()
    .toLocaleLowerCase();
  const aliased = declared
    ? (declaredAudioContainer(declared) ?? COMPOSER_MEDIA_TYPE_ALIASES[declared] ?? declared)
    : undefined;
  const dot = file.name.lastIndexOf(".");
  const extension = dot >= 0
    ? file.name.slice(dot).toLocaleLowerCase()
    : "";
  if (aliased && aliased !== "application/octet-stream") {
    return COMPOSER_ACCEPTED_MEDIA_TYPES.has(aliased) || COMPOSER_EXTENSION_MEDIA_TYPES[extension]
      ? aliased : "application/octet-stream";
  }
  return COMPOSER_EXTENSION_MEDIA_TYPES[extension] ?? "application/octet-stream";
}

export function filesFromClipboard(
  items: ArrayLike<Pick<DataTransferItem, "kind" | "getAsFile">>,
  fallback: ArrayLike<File> = [],
): File[] {
  const extracted = Array.from(items)
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  return extracted.length > 0 ? extracted : Array.from(fallback);
}

export function selectComposerFiles(
  current: File[],
  candidates: File[],
  limits?: AssetLimitsDto,
): { accepted: File[]; error?: string } {
  const maxFiles = limits?.maxAssetsPerMessage ?? COMPOSER_MAX_FILES;
  const maxFileBytes = limits?.maxFileBytes ?? COMPOSER_MAX_FILE_BYTES;
  const maxMessageBytes = limits?.maxMessageBytes ?? COMPOSER_MAX_MESSAGE_BYTES;
  const acceptedMediaTypes = limits
    ? new Set<string>(limits.acceptedMediaTypes)
    : COMPOSER_ACCEPTED_MEDIA_TYPES;
  const accepted: File[] = [];
  const rejected: string[] = [];
  let bytes = current.reduce((total, file) => total + file.size, 0);
  for (const file of candidates) {
    const mediaType = composerFileMediaType(file);
    const reason =
      current.length + accepted.length >= maxFiles
        ? `the ${maxFiles}-file limit was reached`
        : !acceptedMediaTypes.has(mediaType)
          ? "its file type is not supported"
          : file.size === 0
            ? "it is empty"
            : file.size > maxFileBytes
              ? `it exceeds ${Math.floor(maxFileBytes / 1024 / 1024)} MiB`
              : bytes + file.size > maxMessageBytes
                ? `the message would exceed ${Math.floor(maxMessageBytes / 1024 / 1024)} MiB`
                : undefined;
    if (reason) {
      rejected.push(`${file.name || "Unnamed file"} wasn’t attached because ${reason}.`);
      continue;
    }
    accepted.push(file);
    bytes += file.size;
  }
  return {
    accepted,
    error: rejected.length > 0 ? rejected.join(" ") : undefined,
  };
}

export type ComposerAttachmentState = { files: File[]; error?: string };
export type ComposerAttachmentAction =
  | { type: "add"; candidates: File[]; limits?: AssetLimitsDto }
  | { type: "prepend"; files: File[] }
  | { type: "remove"; index: number }
  | { type: "replace"; files: File[]; error?: string }
  | { type: "set_error"; error: string }
  | { type: "clear_error" }
  | { type: "clear" };

export function composerAttachmentReducer(
  state: ComposerAttachmentState,
  action: ComposerAttachmentAction,
): ComposerAttachmentState {
  if (action.type === "clear") return { files: [] };
  if (action.type === "clear_error") return { files: state.files };
  if (action.type === "set_error") {
    return { ...state, error: action.error };
  }
  if (action.type === "prepend") {
    return { files: [...action.files, ...state.files] };
  }
  if (action.type === "remove") {
    return {
      files: state.files.filter((_, index) => index !== action.index),
    };
  }
  if (action.type === "replace") {
    return {
      files: action.files,
      ...(action.error ? { error: action.error } : {}),
    };
  }
  const selection = selectComposerFiles(
    state.files,
    action.candidates,
    action.limits,
  );
  return {
    files:
      selection.accepted.length > 0
        ? [...state.files, ...selection.accepted]
        : state.files,
    error: selection.error,
  };
}

/** Assistant uses ordinary steering, never a Queue gesture or native next-Run command. */
export function assistantSubmissionError(text: string, queued: boolean): string | undefined {
  if (queued) return "This saved Queue submission cannot be sent from Assistant. Review it in the Agent chat; its original operation is preserved.";
  try {
    if (parseNativeTurnCommand(text)) return "This command requires a new Run. Open the Agent chat to use it; Assistant follow-ups use steering.";
  } catch (error) { return error instanceof Error ? error.message : "Invalid native action"; }
  return undefined;
}
