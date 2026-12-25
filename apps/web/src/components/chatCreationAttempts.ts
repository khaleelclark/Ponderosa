import { AGENT_CREATION_DRAFT_ATTACHMENTS_EXPIRED, LONG_TEXT_MAX_UTF8_BYTES, normalizeCanonicalText, shouldBackTextWithArtifact, utf8ByteLength, type AssetDto, type ConversationDto, type CreateProjectRequest } from "@ponderosa/core";
import { chatCreationFiles, chatCreationText, type ChatCreationTextCapture } from "./chatCreationFiles";
import { conversationHeaderActions, isConversationDetailView, type ConversationDetailView, type ConversationHeaderAction } from "../routing";
import { api } from "../api";
import { managerBroadcastText } from "../conversationRouting";
import { requestJson } from "../api/real";
import { ApiRequestError } from "../api/types";
import { durableSubmissionFingerprint } from "./idempotentAttempt";
import { composerSubmissionText } from "./chat/composerUtils";
import { createClientId } from "../clientId";
import { chatStateKey } from "../chatState";
import { clearNewChatDraft } from "./newChatDraft";
import { readBrowserStorage, writeBrowserStorage } from "../browserStorage.js";

export interface ChatCreationOwner { product: "branches"; branchId: string }
export const sameCreationOwner = (a?: ChatCreationOwner, b?: ChatCreationOwner): boolean => a === undefined || b === undefined ? a === b : Boolean(a?.product === "branches" && b?.product === "branches" && a.branchId && a.branchId === b.branchId);
export const sameCreationAttempt = (a: ChatCreationAttempt, b: ChatCreationAttempt): boolean => a.key === b.key && sameCreationOwner(a.owner, b.owner);
/** Generic New Chat actions must not silently resume an import destination. */
export const isOrdinaryPendingChatAttempt = (item:ChatCreationAttempt,owner?:ChatCreationOwner):boolean =>
  sameCreationOwner(item.owner,owner)&&!item.chat&&!item.origin;

/** The persisted owner chooses transport, including recovery after reload. */
export function submitCreationAttempt(attempt: ChatCreationAttempt): Promise<ConversationDto> {
  if (!attempt.owner && !attempt.origin) void retryCreationCleanup().catch(() => {});
  return attempt.owner
    ? requestJson(`/api/branches/${encodeURIComponent(attempt.owner.branchId)}/chats`, {method: "POST", headers: {"idempotency-key": attempt.key}, body: JSON.stringify(attempt.input)})
    : api.createChat(attempt.input, attempt.key);
}

export type ChatCreationContinuation =
  | { view: ConversationDetailView }
  | { initialAction: ConversationHeaderAction };

export interface ChatCreationAttempt {
  key: string;
  owner?: ChatCreationOwner;
  origin?: "import_destination" | "workflow_agent_setup";
  input: CreateProjectRequest;
  chat?: Pick<ConversationDto, "id" | "projectId">;
  continuation?: ChatCreationContinuation;
  cleanup?: { files?: string; text?: string; sourceRevision?: string; broadcastIds?: string[] };
  draft?: {
    sourceRevision?: string;
    textCaptureKey?: string;
    pastedTextAttachmentId?: string;
    text?: string;
    rawText?: string;
    ownerId: string;
    files?: {
      key: string;
      count: number;
      /** Position of the Composer paste in the immutable opening upload. */
      pastedTextIndex?: number;
      ids?: string[];
      reuploadIds?: string[];
      broadcastAttachments?: AssetDto[];
      uploadGeneration?: string;
    };
  };
  opening?: {
    text: string;
    title: string;
    idempotencyKey?: string;
    attachmentsExpired?: true;
    runtime?: Pick<CreateProjectRequest, "defaultEngine" | "defaultModel" | "defaultEffort" | "defaultSpeed">;
  };
}
/** A retry requires one unchanged, still-unconfirmed original request. */
export function mayRetryCreationAttempt(items:ChatCreationAttempt[],attempt:ChatCreationAttempt):boolean {
  const matches=items.filter(item=>sameCreationAttempt(item,attempt)),existing=matches[0];
  return matches.length===1&&Boolean(existing&&!existing.chat&&existing.origin===attempt.origin&&sameCreationInput(existing,attempt));
}
/** Existing completion evidence must agree before an import-origin receipt is saved. */
export function mayRecordCreationReceipt(items:ChatCreationAttempt[],attempt:ChatCreationAttempt,chat:Pick<ConversationDto,"id"|"projectId">):boolean {
  const matches=items.filter(item=>sameCreationAttempt(item,attempt)),existing=matches[0];
  return matches.length===1&&Boolean(existing&&existing.origin===attempt.origin&&sameCreationInput(existing,attempt)&&
    (!existing.chat||(existing.chat.id===chat.id&&existing.chat.projectId===chat.projectId)));
}
function sameCreationInput(a: ChatCreationAttempt, b: ChatCreationAttempt): boolean {
  return JSON.stringify(a.input) === JSON.stringify(b.input) &&
    JSON.stringify(a.opening) === JSON.stringify(b.opening) &&
    JSON.stringify(a.continuation) === JSON.stringify(b.continuation) &&
    JSON.stringify(a.draft) === JSON.stringify(b.draft);
}

export function withChatCreationReceipt(attempt: ChatCreationAttempt, chat: ConversationDto): ChatCreationAttempt {
  const { id, projectId, defaultEngine, defaultModel, defaultEffort, defaultSpeed } = chat;
  // Create replay returns the current Chat, whose defaults may have since changed.
  const selected = attempt.input;
  const sameEngine = defaultEngine === undefined || defaultEngine === selected.defaultEngine;
  const sameModel = sameEngine && (selected.defaultModel === undefined || selected.defaultModel === defaultModel);
  const opening = attempt.opening && {
    ...attempt.opening,
    runtime: attempt.opening.runtime ?? {
      defaultEngine: selected.defaultEngine,
      defaultModel: selected.defaultModel ?? (sameEngine ? defaultModel : undefined),
      defaultEffort: selected.defaultEffort ?? (sameModel ? defaultEffort : undefined),
      defaultSpeed: selected.defaultSpeed ?? (sameModel ? defaultSpeed : undefined),
    },
  };
  return { ...attempt, chat: { id, projectId }, opening };
}

/** Keep the journal small even when the Composer accepts an 8 MiB paste. */
export async function prepareCreationAttempt(attempt: ChatCreationAttempt, pastedText?: string): Promise<ChatCreationAttempt> {
  const { draft, opening } = attempt;
  if (!draft || draft.textCaptureKey) return attempt;
  const { text, rawText } = draft;
  const fullDraft = text ?? opening?.text ?? "";
  if (utf8ByteLength(fullDraft) > LONG_TEXT_MAX_UTF8_BYTES ||
      (opening && utf8ByteLength(opening.text) > LONG_TEXT_MAX_UTF8_BYTES)) {
    throw new Error("New Chat text exceeds 8 MiB.");
  }
  // Keep browser journal entries bounded even when the authored message can stay inline.
  if (!pastedText && ![text, rawText, opening?.text].some(value =>
    value && (value.length > 20_000 || shouldBackTextWithArtifact(normalizeCanonicalText(value).trim())))) return attempt;
  const textCaptureKey = createClientId();
  await chatCreationText("write", textCaptureKey, { text, rawText, openingText: opening?.text, pastedText });
  return {
    ...attempt,
    draft: { ...draft, text: undefined, rawText: undefined, textCaptureKey },
    opening: opening && { ...opening, text: "" },
  };
}

export async function discardCreationCapture(attempt: ChatCreationAttempt): Promise<void> {
  const { files, textCaptureKey } = attempt.draft ?? {};
  await Promise.all([
    files && chatCreationFiles("remove", files.key),
    textCaptureKey && chatCreationText("remove", textCaptureKey),
  ]);
}

async function creationText(attempt: ChatCreationAttempt): Promise<ChatCreationTextCapture> {
  const { draft, opening } = attempt;
  if (!draft?.textCaptureKey) return { text: draft?.text, rawText: draft?.rawText, openingText: opening?.text };
  const capture = await chatCreationText("read", draft.textCaptureKey);
  if (!capture || (capture.text === undefined && capture.openingText === undefined) ||
      (opening && typeof capture.openingText !== "string") ||
      [capture.text, capture.rawText, capture.openingText, capture.pastedText]
        .some(part => part !== undefined && typeof part !== "string")) {
    throw new Error("The captured New Chat text is unavailable. The original request is retained.");
  }
  return capture;
}

/** Replay the saved opening through its original conversation or Agent route. */
export async function submitChatOpening(attempt: ChatCreationAttempt, chat: Pick<ConversationDto, "id" | "projectId">): Promise<void> {
  const opening = attempt.opening;
  if (!opening) return;
  if (!attempt.chat || !mayRecordCreationReceipt(readDurableChatAttempts(), attempt, chat)) {
    throw new Error("Saved opening message changed. The original request is retained.");
  }
  const { openingText } = await creationText(attempt);
  const broadcastText = managerBroadcastText(openingText!);
  if (broadcastText !== undefined) {
    attempt = await stageCreationFiles(attempt, chat, true);
    try {
      await api.sendConversationMessage(chat.id, {
        text: broadcastText,
        attachments: attempt.draft?.files?.broadcastAttachments,
        idempotencyKey: opening.idempotencyKey ?? `${attempt.key}:opening`,
      });
    } catch (error) {
      const draft = attempt.draft;
      const files = draft?.files;
      if (files?.broadcastAttachments?.length && error instanceof ApiRequestError &&
          error.status === 404 && error.message === "asset not found") {
        await resetBroadcastStaging(attempt, chat, files.broadcastAttachments.map(asset => asset.id));
      }
      throw error;
    }
    settleCreationDraft(attempt, chat);
    return;
  }
  if (!opening.runtime) throw new Error("The opening message runtime could not be recovered.");
  const { defaultEngine, defaultModel, defaultEffort, defaultSpeed } = opening.runtime;
  attempt = await stageCreationFiles(attempt, chat);
  const idempotencyKey = attempt.opening?.idempotencyKey ?? `${attempt.key}:opening`;
  try {
    await api.createAgent(chat.projectId, chat.id, {
      title: opening.title,
      engine: defaultEngine,
      model: defaultModel,
      effort: defaultEffort,
      speed: defaultSpeed,
      initialMessage: openingText!,
      ...(attempt.draft?.files ? {
        draftAttachmentIds: attempt.draft.files.ids,
        draftOwnerId: attempt.draft.ownerId,
      } : {}),
      idempotencyKey,
    });
  } catch (error) {
    const draft = attempt.draft;
    const files = draft?.files;
    if (files?.ids && error instanceof ApiRequestError && error.status === 400) {
      const body = error.body as { code?: string; unavailableAttachmentIds?: unknown } | undefined;
      if (body?.code === AGENT_CREATION_DRAFT_ATTACHMENTS_EXPIRED) {
        const unavailable = body.unavailableAttachmentIds;
        const reuploadIds = Array.isArray(unavailable) ? files.ids.filter(id => unavailable.includes(id)) : files.ids;
        replaceCreationReceipt(attempt, {
          ...attempt,
          draft: { ...draft!, files: { ...files, reuploadIds: reuploadIds.length ? reuploadIds : files.ids } },
          opening: { ...attempt.opening!, attachmentsExpired: true },
        }, chat);
      }
    }
    throw error;
  }
  settleCreationDraft(attempt, chat);
}

async function resetBroadcastStaging(
  attempt: ChatCreationAttempt,
  chat: Pick<ConversationDto, "id" | "projectId">,
  oldIds: string[],
): Promise<void> {
  const draft = attempt.draft!;
  const files = draft.files!;
  const uploadGeneration = await durableSubmissionFingerprint([files.key, files.uploadGeneration]);
  const broadcastIds = [...new Set([...(attempt.cleanup?.broadcastIds ?? []), ...oldIds])];
  replaceCreationReceipt(attempt, {
    ...attempt,
    cleanup: broadcastIds.length ? { broadcastIds } : undefined,
    draft: { ...draft, files: { ...files, uploadGeneration, ids: undefined, broadcastAttachments: undefined } },
  }, chat);
}

async function stageCreationFiles(
  attempt: ChatCreationAttempt,
  chat: Pick<ConversationDto, "id" | "projectId">,
  broadcast = false,
): Promise<ChatCreationAttempt> {
  const draft = attempt.draft;
  const expired = attempt.opening?.attachmentsExpired;
  const filesCapture = draft?.files;
  if (!draft || !filesCapture) return attempt;
  const reuploadIds = filesCapture.reuploadIds ?? (expired ? filesCapture.ids : undefined);
  if (filesCapture.ids && !reuploadIds?.length) return attempt;
  if (!mayRecordCreationReceipt(readDurableChatAttempts(), attempt, chat)) {
    throw new Error("The saved New Chat draft changed.");
  }
  const files = await chatCreationFiles("read", filesCapture.key);
  if (!files || files.length !== filesCapture.count)
    throw new Error("The original attachments are unavailable. The New Chat draft is retained.");
  // Rotate only after a definitive server rejection fenced the prior opening.
  const replacementKey = expired
    ? await durableSubmissionFingerprint(attempt.opening?.idempotencyKey ?? `${attempt.key}:opening`)
    : undefined;
  const ids: string[] = [];
  const broadcastAttachments: AssetDto[] = [];
  for (const [index, file] of files.entries()) {
    const prior = filesCapture.ids?.[index];
    if (prior && !reuploadIds?.includes(prior)) {
      ids.push(prior);
      continue;
    }
    const uploadKey = await durableSubmissionFingerprint([attempt.key, filesCapture.key, index, replacementKey ?? attempt.opening?.idempotencyKey, filesCapture.uploadGeneration]);
    if (broadcast) {
      try {
        const asset = await api.uploadConversationAttachment(chat.id, file, uploadKey);
        broadcastAttachments.push({ ...asset, agentId: chat.id, conversationId: chat.id });
        ids.push(asset.id);
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 410) {
          await resetBroadcastStaging(attempt, chat, ids);
        }
        throw error;
      }
    } else {
      ids.push((await api.uploadDraftAttachment(chat.id, draft.ownerId, file, undefined, uploadKey)).id);
    }
  }
  const staged = {
    ...attempt,
    draft: { ...draft, files: { ...filesCapture, ids, reuploadIds: undefined, ...(broadcast ? { broadcastAttachments } : {}) } },
    opening: replacementKey && attempt.opening
      ? { ...attempt.opening, attachmentsExpired: undefined, idempotencyKey: replacementKey }
      : attempt.opening,
  };
  replaceCreationReceipt(attempt, staged, chat);
  return staged;
}

export async function keepChatOpeningAsDraft(attempt: ChatCreationAttempt, chat: Pick<ConversationDto, "id" | "projectId">): Promise<void> {
  const draft = attempt.draft;
  if (!draft) return;
  const files = draft.files;
  const broadcastIds = files?.broadcastAttachments?.map(asset => asset.id);
  const next = {
    ...attempt,
    opening: undefined,
    ...(broadcastIds?.length ? { cleanup: { ...attempt.cleanup, broadcastIds: [...new Set([...(attempt.cleanup?.broadcastIds ?? []), ...broadcastIds])] } } : {}),
    draft: {
      ...draft,
      text: draft.text ?? attempt.opening?.text,
      files: files && broadcastIds?.length
        ? { ...files, ids: undefined, broadcastAttachments: undefined }
        : files && attempt.opening?.attachmentsExpired && !files.reuploadIds
          ? { ...files, reuploadIds: files.ids }
          : files,
    },
  };
  // Commit the user's decision before making calls that can lose their replies.
  replaceCreationReceipt(attempt, next, chat);
  await moveCreationDraft(next, chat);
}

function draftTextParts(capture: ChatCreationTextCapture): { text: string; paste?: string } {
  const text = capture.text ?? capture.openingText ?? "";
  const inline = capture.rawText?.trim() ?? "";
  const paste = capture.pastedText;
  if (paste?.trim() && !shouldBackTextWithArtifact(normalizeCanonicalText(inline).trim()) &&
      composerSubmissionText(inline, paste) === text) {
    return { text: inline, paste };
  }
  return shouldBackTextWithArtifact(normalizeCanonicalText(text).trim()) ? { text: "", paste: text } : { text };
}

export async function moveCreationDraft(attempt: ChatCreationAttempt, chat: Pick<ConversationDto, "id" | "projectId">): Promise<ChatCreationAttempt> {
  if (!attempt.draft) return attempt;
  if (!attempt.chat || !mayRecordCreationReceipt(readDurableChatAttempts(), attempt, chat)) {
    throw new Error("The saved New Chat draft changed. The original request is retained.");
  }
  const capture = await creationText(attempt);
  const files = attempt.draft.files;
  const pastedTextIndex = files?.pastedTextIndex;
  const { text, paste } = draftTextParts(capture);
  if (pastedTextIndex !== undefined && capture.pastedText !== undefined) {
    throw new Error("The New Chat draft has two pasted-text captures. The original request is retained.");
  }
  if (utf8ByteLength(text) + utf8ByteLength(paste ?? "") + (text && paste ? 2 : 0) > LONG_TEXT_MAX_UTF8_BYTES) {
    throw new Error("New Chat text exceeds 8 MiB.");
  }
  attempt = await stageCreationFiles(attempt, chat);
  let draft = attempt.draft!;
  if (paste && !draft.pastedTextAttachmentId) {
    const uploadKey = await durableSubmissionFingerprint([attempt.key, draft.textCaptureKey, "pasted-text"]);
    const attachment = await api.uploadDraftAttachment(
      chat.id, draft.ownerId, new File([paste], "Pasted text.txt", { type: "text/plain" }), undefined, uploadKey,
    );
    draft = { ...draft, pastedTextAttachmentId: attachment.id };
    const staged = { ...attempt, draft };
    replaceCreationReceipt(attempt, staged, chat);
    attempt = staged;
  }
  const stagedIds = draft.files?.ids ?? [];
  // Long typed text needs the editor's single pasted-text slot. In that case
  // keep the separate pasted document as a regular attachment.
  const editablePasteIndex = paste === undefined ? pastedTextIndex : undefined;
  const attachmentIds = stagedIds.filter((_, index) => index !== editablePasteIndex);
  const pastedTextAttachmentId = draft.pastedTextAttachmentId ??
    (editablePasteIndex !== undefined ? stagedIds[editablePasteIndex] : undefined);
  if (text || attachmentIds.length || pastedTextAttachmentId) {
    const existing = await api.getConversationDraft(chat.id, draft.ownerId);
    const matches = existing.text === text &&
      existing.pastedTextAttachmentId === pastedTextAttachmentId &&
      JSON.stringify(existing.attachmentIds) === JSON.stringify(attachmentIds);
    if (!matches) {
      if (existing.revision !== 0) throw new Error("The saved Chat already has a draft. The New Chat draft is retained.");
      try {
        await api.putConversationDraft(chat.id, {
          text,
          attachmentIds,
          pastedTextAttachmentId,
          ownerId: draft.ownerId,
          expectedRevision: 0,
          clientId: attempt.key,
        }, undefined, true);
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 400) {
          const unavailable = (error.body as { unavailableAttachmentIds?: unknown } | undefined)?.unavailableAttachmentIds;
          if (Array.isArray(unavailable)) {
            const reuploadIds = stagedIds.filter(id => unavailable.includes(id));
            const pasteExpired = draft.pastedTextAttachmentId && unavailable.includes(draft.pastedTextAttachmentId);
            if (reuploadIds.length || pasteExpired) {
              replaceCreationReceipt(attempt, {
                ...attempt, draft: {
                  ...draft,
                  files: reuploadIds.length ? { ...draft.files!, reuploadIds } : draft.files,
                  pastedTextAttachmentId: pasteExpired ? undefined : draft.pastedTextAttachmentId,
                },
              }, chat);
            }
          }
        }
        throw error;
      }
    }
  }
  return settleCreationDraft(attempt, chat);
}

function replaceCreationReceipt(attempt: ChatCreationAttempt, next: ChatCreationAttempt, chat: Pick<ConversationDto, "id" | "projectId">): void {
  const journal = readDurableChatAttempts();
  if (!mayRecordCreationReceipt(journal, attempt, chat) ||
      !saveCreationAttempts(journal.map(item => sameCreationAttempt(item, attempt) ? next : item))) {
    throw new Error("The Chat receipt could not be saved. Retry the same request.");
  }
}

async function retryCreationCleanup(): Promise<void> {
  const priorCopies = readDurableChatAttempts().filter(item => item.cleanup && !item.draft && !item.opening);
  await Promise.allSettled(priorCopies.map(retireCreationCopies));
}

async function retireCreationCopies(attempt: ChatCreationAttempt): Promise<void> {
  if (!attempt.cleanup || !attempt.chat || attempt.draft || attempt.opening) return;
  const { files, text, sourceRevision, broadcastIds } = attempt.cleanup;
  await Promise.all([
    sourceRevision && clearNewChatDraft(chatStateKey("draft", `new-chat.${attempt.key}`), sourceRevision),
    files && chatCreationFiles("remove", files),
    text && chatCreationText("remove", text),
    ...(broadcastIds ?? []).map(id => api.deleteConversationAttachment(attempt.chat!.id, id).catch(error => {
      if (!(error instanceof ApiRequestError &&
            (error.status === 404 || (error.status === 409 && error.message === "sent assets cannot be deleted")))) throw error;
    })),
  ]);
  const current = readDurableChatAttempts().find(item => sameCreationAttempt(item, attempt));
  if (current && !current.draft && !current.opening && JSON.stringify(current.cleanup) === JSON.stringify(attempt.cleanup)) {
    replaceCreationReceipt(current, { ...current, cleanup: undefined }, attempt.chat);
  }
}

export function settleCreationDraft(
  attempt: ChatCreationAttempt,
  chat: Pick<ConversationDto, "id" | "projectId">,
): ChatCreationAttempt {
  const cleanup = {
    ...attempt.cleanup,
    files: attempt.draft?.files?.key,
    text: attempt.draft?.textCaptureKey,
    sourceRevision: attempt.draft?.sourceRevision,
  };
  const next = {
    ...attempt, opening: undefined, draft: undefined,
    cleanup: Object.values(cleanup).some(Boolean) ? cleanup : undefined,
  };
  replaceCreationReceipt(attempt, next, chat);
  void retireCreationCopies(next).catch(() => {}); // Retain cleanup authority for the next visit.
  return next;
}

export function settleCreationContinuation(attempt: ChatCreationAttempt, chat: Pick<ConversationDto, "id" | "projectId">): void {
  if (!attempt.continuation) return;
  const current = readDurableChatAttempts().find(item => sameCreationAttempt(item, attempt));
  const expected = { ...attempt, cleanup: current?.cleanup };
  replaceCreationReceipt(expected, { ...expected, continuation: undefined }, chat);
}

export const chatCreationAttemptsKey = "ponderosa.new-chat-attempts.v2";

function validDraftRevision(revision: unknown): boolean {
  return revision === undefined || (typeof revision === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(revision));
}

function validCreationAttempts(items: unknown): ChatCreationAttempt[] {
  if (!Array.isArray(items)) return [];
  return items.filter((item): item is ChatCreationAttempt => item && typeof item.key === "string" &&
    (item.owner === undefined || (item.owner?.product === "branches" && typeof item.owner.branchId === "string" && item.owner.branchId.length > 0)) &&
    (item.origin === undefined || item.origin === "import_destination" || item.origin === "workflow_agent_setup" && Boolean(item.owner)) &&
    (item.continuation === undefined || (!item.owner && !item.origin && !item.opening &&
      (isConversationDetailView(item.continuation?.view) || conversationHeaderActions.includes(item.continuation?.initialAction)))) &&
    (item.cleanup === undefined || (!item.owner && !item.origin && item.chat && item.cleanup &&
      validDraftRevision(item.cleanup.sourceRevision) &&
      (item.cleanup.files === undefined || typeof item.cleanup.files === "string") &&
      (item.cleanup.text === undefined || typeof item.cleanup.text === "string") &&
      (item.cleanup.broadcastIds === undefined || (Array.isArray(item.cleanup.broadcastIds) &&
        item.cleanup.broadcastIds.every((id: unknown) => typeof id === "string"))))) &&
    (item.draft === undefined || (!item.owner && !item.origin &&
      item.draft && validDraftRevision(item.draft.sourceRevision) &&
      (item.draft.textCaptureKey === undefined || typeof item.draft.textCaptureKey === "string") &&
      (item.draft.pastedTextAttachmentId === undefined || typeof item.draft.pastedTextAttachmentId === "string") &&
      (item.draft.text === undefined || typeof item.draft.text === "string") &&
      (item.draft.rawText === undefined || typeof item.draft.rawText === "string") &&
      typeof item.draft?.ownerId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(item.draft.ownerId) &&
      (item.draft.files === undefined || (typeof item.draft.files?.key === "string" &&
        Number.isInteger(item.draft.files.count) && item.draft.files.count > 0 &&
        (item.draft.files.pastedTextIndex === undefined || (Number.isInteger(item.draft.files.pastedTextIndex) &&
          item.draft.files.pastedTextIndex >= 0 && item.draft.files.pastedTextIndex < item.draft.files.count)) &&
        (item.draft.files.uploadGeneration === undefined || typeof item.draft.files.uploadGeneration === "string") &&
        (item.draft.files.reuploadIds === undefined || (Array.isArray(item.draft.files.reuploadIds) &&
          Array.isArray(item.draft.files.ids) && item.draft.files.reuploadIds.every((id: unknown) => item.draft.files.ids.includes(id)))) &&
        (item.draft.files.ids === undefined || (Array.isArray(item.draft.files.ids) &&
          item.draft.files.ids.length === item.draft.files.count && item.draft.files.ids.every((id: unknown) => typeof id === "string"))))))) &&
    (item.opening === undefined || (!item.owner && !item.origin &&
      typeof item.opening?.text === "string" && Boolean(item.opening.text || item.draft?.files || item.draft?.textCaptureKey) &&
      typeof item.opening?.title === "string" && Boolean(item.opening.title) &&
      (item.opening.idempotencyKey === undefined || (typeof item.opening.idempotencyKey === "string" && /^[a-f0-9]{64}$/u.test(item.opening.idempotencyKey))) &&
      (item.opening.attachmentsExpired === undefined || (item.opening.attachmentsExpired === true && item.draft?.files?.ids)) &&
      (item.opening.runtime === undefined || (typeof item.opening.runtime?.defaultEngine === "string" &&
        ["defaultModel", "defaultEffort", "defaultSpeed"].every(field =>
          item.opening.runtime[field] === undefined || typeof item.opening.runtime[field] === "string"))))) &&
    (item.chat === undefined || (typeof item.chat?.id === "string" && item.chat.id && typeof item.chat?.projectId === "string" && item.chat.projectId)) &&
    typeof item.input?.label === "string" && typeof item.input?.defaultEngine === "string" &&
    ["hostPath", "defaultModel", "defaultEffort", "defaultSpeed"].every(field => item.input[field] === undefined || typeof item.input[field] === "string"));
}

export function readCreationAttempts(): ChatCreationAttempt[] {
  try {
    return validCreationAttempts(JSON.parse(readBrowserStorage("sessionStorage", chatCreationAttemptsKey) ?? "[]"));
  } catch { return []; }
}

/** Import recovery must not overwrite unreadable or partially filtered evidence. */
export function readDurableChatAttempts():ChatCreationAttempt[]{
  const raw=window.sessionStorage.getItem(chatCreationAttemptsKey);
  let parsed:unknown;
  try{parsed=raw===null?[]:JSON.parse(raw);}catch{throw Error("Saved destination information is unavailable. Preserve browser data and recover the earlier request.");}
  const attempts=validCreationAttempts(parsed);
  if(!Array.isArray(parsed)||JSON.stringify(parsed)!==JSON.stringify(attempts))
    throw Error("Saved destination information is unavailable. Preserve browser data and recover the earlier request.");
  return attempts;
}

export function saveCreationAttempts(items: ChatCreationAttempt[]): boolean {
  return writeBrowserStorage("sessionStorage", chatCreationAttemptsKey, JSON.stringify(items));
}

/** Optional-storage memory fallback is recovery UI, never dispatch authority.
 * A durable original still permits exact replay if its later receipt write fails. */
/** A legacy continuation may have a local draft but no captured draft yet. */
export function captureRetainedCreationDraft(original: ChatCreationAttempt, attempt: ChatCreationAttempt): boolean {
  const journal = readDurableChatAttempts();
  const matches = journal.filter(item => sameCreationAttempt(item, original));
  const existing = matches[0];
  if (matches.length !== 1 || !existing || existing.draft || !sameCreationInput(existing, original) ||
      existing.origin !== original.origin || existing.chat?.id !== original.chat?.id ||
      existing.chat?.projectId !== original.chat?.projectId) return false;
  return saveCreationAttempts(journal.map(item => item === existing ? attempt : item));
}

export function ensureCreationAttemptPersisted(attempt: ChatCreationAttempt): boolean {
  try {
    const journal=readDurableChatAttempts(),matches=journal.filter(item=>sameCreationAttempt(item,attempt));
    if(matches.length>1)return false;
    if(matches.length===1){
      const existing=matches[0]!;
      return existing.origin===attempt.origin&&sameCreationInput(existing,attempt)&&
        JSON.stringify(existing.chat??null)===JSON.stringify(attempt.chat??null);
    }
    return saveCreationAttempts([...journal,attempt]);
  }catch{return false;}
}
