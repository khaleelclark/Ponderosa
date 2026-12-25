import { attachmentUpload, voiceRecordingFile } from "../components/speech/voiceRecording";
import { publishChatRemoval } from "../chatRemoval.js";
import {AgentPackageDownloadRequired,readAgentPackageClipboard} from "../agent-package-clipboard.js";
import {downloadBlob} from "../downloads.js";
import {productApiPath} from './productScope.js';
import type { WorkspaceResourceKind } from "../resourcePreferences.js";
import type { CollectionPageDto } from "@ponderosa/core";
import type {
  LocalBrowserConnectionDto,
  ResponseFileReviewDto,
  LocalBrowserPairingDto,
  BrowserFrameMetadata,
  BrowserViewportSize,
  ActiveMessageDeliveryReceiptsDto,
  ActiveMessageDeliveryReceiptsRequest,
  AgentActivityOutputDto,
  AgentImportOperationDto,
  AssetLimitsDto,
  AgentDeletionPreviewDto,
  AgentDeletionPreviewRequest,
  AgentDetailDto,
  AgentDto,
  AgentExportMode,
  AgentHealthProjectionDto,
  AgentOperationalStatus,
  AgentOrganizationPageDto,
  AgentOrganizationScope,
  AgentPortablePackageDto,
  AgentPresetDto,
  AgentStreamStatusDto,
  AgentTelemetryPageDto,
  AgentTelemetryStream,
  AgentWorkInspectorDto,
  AgentWorkItemDetailsDto,
  AgentWorkItemDto,
  AssetDto,
  ArtifactContentDto,
  ArtifactDto,
  BrowserControlRequest,
  BrowserAgentPreferenceDto,
  BrowserProfileDto,
  BrowserOperatorInputRequest,
  BrowserSessionDto,
  BrowserUploadResponseDto,
  CancelAgentRunRequest,
  CancelAgentRunResponse,
  CancelMessageDeliveryRequest,
  CancelMessageDeliveryResponse,
  CancelQueuedMessageRequest,
  CancelQueuedMessageResponse,
  CollaborationViewDto,
  ChangedFileDetailDto,
  CommitAgentDeletionRequest,
  CommitAgentDeletionResponse,
  CommunicationDocumentContentDto,
  ConversationDetailDto,
  ConversationDeletionResponseDto,
  ConversationDeletionReadbackDto,
  ChatDeletionBatchDto,
  ChatDeletionBatchRequest,
  ChatDeletionReviewItemDto,
  ChatSelectionItemDto,
  ConversationMessageDto,
  ConversationDraftConflictListDto,
  ConversationDraftDto,
  ConversationDto,
  CopyAgentPackageRequest,
  CreateAgentPresetRequest,
  CreateBrowserProfileRequest,
  CreateAgentRequest,
  CreateCollaborationMessageRequest,
  CreateCollaborationMessageResponse,
  CreateConversationMessageRequest,
  CreateConversationRequest,
  CreateMultiAgentDirectMessageRequest,
  CreateProjectRequest,
  DecisionDto,
  DraftAttachmentDto,
  EditQueuedMessageRequest,
  EditQueuedMessageResponse,
  EngineDto,
  EngineModelValidationDto,
  TargetedNextRunReceiptListDto,
  FilesResponse,
  GenerateConversationTitleResponse,
  GlobalChatSearchResponseDto,
  HealthDto,
  InboxPageDto,
  CreateHostFolderRequest,
  HostFolderCreateDto,
  HistoryPageDto,
  HostFolderBrowseDto,
  ImportAgentPackageRequest,
  ImportAgentPackageResponse,
  LetCurrentRunFinishRequest,
  LetCurrentRunFinishResponse,
  MarkWorkspaceResourceUsedRequest,
  RetryMessageDeliveryRequest,
  RetryMessageDeliveryResponse,
  RetryCoordinationRequestResponse,
  RuntimeElicitationActionDto,
  RunOutputTextDto,
  MultiAgentDirectMessageResponse,
  ProjectBrowserControlRequest,
  ProjectBrowserSessionDto,
  ProjectDto,
  ProjectDeletionPreviewDto,
  ProjectDeletionResponseDto,
  ProjectSort,
  ProjectEngineModelCatalogDto,
  ProjectEngineCapabilitiesDto,
  ProviderUsageCenterDto,
  ProviderUsageStateDto,
  ReadinessDto,
  ProjectFolderOptionsDto,
  PutConversationDraftRequest,
  ResolveConversationDraftConflictResponse,
  RestoreConversationDraftConflictRequest,
  QueuedConversationMessageDto,
  ResolveDecisionRequest,
  SendMessageRequest,
  SendMessageResponse,
  SseEventEnvelope,
  SteerQueuedMessageRequest,
  SteerQueuedMessageResponse,
  TokenUsageRangeDto,
  TokenUsageScope,
  TokenUsageSummaryDto,
  UpdateBrowserAgentPreferenceRequest,
  UpdateBrowserProfileRequest,
  UpdateAgentOrganizationRequest,
  UpdateAgentPresetRequest,
  UpdateAgentRequest,
  CreateAgentResponse,
  UpdateConversationRequest,
  UpdateProjectRequest,
  UpdateWorkspacePreferencesRequest,
  UploadedOperatorAvatarDto,
  WebPushStatusDto,
  WebPushSubscriptionDto,
  WorkspaceEventEnvelope,
  WorkspaceFileReviewDto,
  WorkspaceFileViewDto,
  WorkspaceNotificationDto,
  WorkspaceNotificationPageDto,
  WorkspaceNotificationProjectionDto,
  WorkspaceNotificationProjectionRequestDto,
  WorkspaceDirectoryItemDto,
  WorkspaceDirectoryPageDto,
  WorkspacePreferencesDto,
  WorkspaceResourceRecencyDto,
  WorkspaceResourceRecencyListDto,
  WorkspaceStatusDto,
  WorkspaceStreamStatusDto,
} from "@ponderosa/core";
import { createClientId } from "../clientId.js";
import {
  AGENT_DETAIL_PAGE_SIZE,
  AGENT_HISTORY_PAGE_SIZE,
} from "../agentHistoryPagination.js";
import {
  ApiRequestError,
  ApiTransportError,
  type CreateAgentOptions,
  type StreamHandlers,
  type StreamSubscription,
  type WorkspaceStreamHandlers,
} from "./types.js";
import { createResilientEventSource } from "./resilientEventSource.js";
import { retryContendedAttachmentUpload } from "./uploadRetry.js";
import {
  backgroundCooldownRemaining,
  noteBackgroundRateLimit,
  parseRetryAfter,
  prioritizeForegroundWork,
  waitForBackgroundCooldown,
} from "./backgroundCooldown.js";

import { setActivitySharingScope, sharedWorkspaceActivity } from "./sharedWorkspaceActivity.js";

const API_BASE = "";
type RouteRead = { signal?: AbortSignal; foreground?: boolean };
const pendingBackgroundReads = new Map<string, Promise<unknown>>();

function backgroundRead(method: string, path: string): boolean {
  if (method === "GET") return true;
  if (method !== "POST") return false;
  return path === "/api/notifications/projection"
    || path === "/api/workspace/directory/activity"
    || /^\/api\/conversations\/[^/]+\/message-delivery-receipts(?:\?|$)/u.test(path);
}

function coalesceBackgroundRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const pending = pendingBackgroundReads.get(key);
  if (pending) return pending as Promise<T>;
  const result = load().finally(() => {
    if (pendingBackgroundReads.get(key) === result) pendingBackgroundReads.delete(key);
  });
  pendingBackgroundReads.set(key, result);
  return result;
}

async function probeStreamRateLimit(signal?: AbortSignal): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(productApiPath("/api/streams/probe"), {
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });
    if (response.status === 429) noteBackgroundRateLimit(response.headers.get("retry-after"));
    await response.body?.cancel();
  } finally {
    clearTimeout(timeout);
  }
}

/** Decode one error body for every response format; success handling stays local. */
async function decodeHttpError(response: Response): Promise<ApiRequestError> {
  const retryAfterMs = response.status === 429 || response.status === 503
    ? parseRetryAfter(response.headers.get("retry-after"))
    : undefined;
  if (response.status === 429) noteBackgroundRateLimit(response.headers.get("retry-after"));
  let message = `${response.status} ${response.statusText}`;
  let body: unknown;
  try {
    body = await response.json();
    const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    if (typeof error === "string" && error.trim()) message = error.trim();
  } catch {
    // Malformed or non-JSON errors retain the stable HTTP fallback.
  }
  return new ApiRequestError(response.status, message, body, retryAfterMs);
}

export function requestJson<T>(path: string, init?: RequestInit & { foreground?: boolean; yieldToForeground?: boolean }, acceptedErrorStatuses: number[] = []): Promise<T> {
  const { foreground, yieldToForeground, ...request } = init ?? {};
  const method = (request.method ?? "GET").toUpperCase();
  const read = backgroundRead(method, path.replace(/^\/api\/branches\/engine\//, "/api/"));
  if (foreground || !read) prioritizeForegroundWork();
  path=productApiPath(path);
  const load = async (): Promise<T> => {
    const headers = new Headers(request.headers);
    if (request.body != null && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }

    const workspaceActivity = method === "POST" && !foreground && typeof request.body === "string"
      && Object.keys(request).every(key => key === "body" || key === "method" || key === "signal")
      && acceptedErrorStatuses.length === 0;
    const shared = workspaceActivity
      ? await sharedWorkspaceActivity(path, request.body as string, request.signal ?? undefined)
      : undefined;
    if (!shared && read && !foreground) await waitForBackgroundCooldown(request.signal ?? undefined, yieldToForeground);

    const response = shared ?? await fetch(`${API_BASE}${path}`, {
      ...request,
      headers,
    }).catch(error => {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      throw new ApiTransportError(error instanceof Error ? error.message : 'The connection was interrupted.');
    });

    if (!response.ok && !acceptedErrorStatuses.includes(response.status)) {
      throw await decodeHttpError(response);
    }

    if (response.status === 204 || response.headers.get("content-length") === "0") {
      return undefined as T;
    }
    const body = await response.text().catch((error:unknown)=>{
      if(error instanceof Error&&error.name==='AbortError')throw error;
      throw new ApiTransportError(error instanceof Error?error.message:'The connection was interrupted.');
    });
    return (body ? JSON.parse(body) : undefined) as T;
  };
  // Preserve independent cancellation and caller-specific headers/cache.
  const coalescible = read && !foreground && !request.signal && !request.headers
    && (init === undefined || method === "POST" && typeof request.body === "string"
      && Object.keys(request).every(key => key === "method" || key === "body"));
  return coalescible && acceptedErrorStatuses.length === 0
    ? coalesceBackgroundRead(`json:${method}:${path}:${request.body ?? ""}`, load)
    : load();
}

function uncertainDeletionResponse(error: unknown): boolean {
  return error instanceof ApiTransportError || error instanceof SyntaxError ||
    (error instanceof ApiRequestError && error.status >= 500);
}

async function deletionReadback<T>(
  path: string,
  isMissing: (error: ApiRequestError) => boolean = error => error.status === 404,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const outcome = await requestJson<T>(path, { cache: "no-store" });
      if (outcome) return outcome;
      break;
    } catch (error) {
      if (!(error instanceof ApiRequestError)) break;
      if (isMissing(error)) return undefined;
      // requestJson waits on the shared Retry-After deadline before each read.
      if (error.status !== 429) break;
    }
  }
  throw new Error("Ponderosa could not verify the deletion outcome. Check the original Chat or retry this same confirmation.");
}

export interface CollectionPage<T> extends CollectionPageDto<T> {
  /** Client-only marker: a stale continuation was transparently restarted. */
  reset?: boolean;
}

function withoutCursor(path: string): string {
  const parsed = new URL(path, "http://ponderosa.local");
  parsed.searchParams.delete("cursor");
  return `${parsed.pathname}${parsed.search}`;
}

export function requestCollectionPage<T>(path: string, resetOnStale = true, signal?: AbortSignal): Promise<CollectionPage<T>> {
  path=productApiPath(path);
  const load = async () => {
    await waitForBackgroundCooldown(signal);
    const response = await fetch(`${API_BASE}${path}`, {signal});
    if (!response.ok) {
      const error = await decodeHttpError(response);
      const code = error.body && typeof error.body === "object" ? (error.body as { code?: unknown }).code : undefined;
      if (resetOnStale && response.status === 409 && code === "stale_collection_cursor") {
        return { ...(await requestCollectionPage<T>(withoutCursor(path), false, signal)), reset: true };
      }
      throw error;
    }
    const items = await response.json() as T[];
    const total = Number(response.headers.get("x-total-count") ?? items.length);
    const limit = Number(response.headers.get("x-page-limit") ?? items.length);
    const hasMore = response.headers.get("x-collection-has-more") === "true";
    const cursor = response.headers.get("x-next-cursor") ?? undefined;
    return { items, total, limit, hasMore, ...(cursor ? { cursor } : {}) };
  };
  return signal ? load() : coalesceBackgroundRead(`page:${path}:${resetOnStale}`, load);
}

async function collectCollectionPages<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const page = await requestCollectionPage<T>(path + (path.includes("?") ? "&" : "?") + query.toString());
    if (page.reset) items.splice(0);
    items.push(...page.items);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return items;
}

function exportStagingUnavailable(error: unknown): boolean {
 return error instanceof ApiRequestError && error.status === 503 &&
   (error.body as { code?: string } | undefined)?.code === "EXPORT_STAGING_UNAVAILABLE";
}

async function readUnstagedPackage(path: string, input: Record<string, unknown>): Promise<string> {
 const response=await fetch(API_BASE+productApiPath(path), {
  method: 'POST',
  headers: {'content-type':'application/json'},
  body: JSON.stringify({...input,download:false}),
 });
 if (!response.ok) throw await decodeHttpError(response);
 try { return await readAgentPackageClipboard(response); }
 catch (error) {
  if (!(error instanceof AgentPackageDownloadRequired)) throw error;
  throw new Error('Package staging is held and this package exceeds the 8 MiB direct transfer limit. Use a smaller selection or resolve the held staging.');
 }
}

const uncertainPackageExports=new Map<string,{key:string;createdAt:number}>();
/** Internal request identity survives a lost preparation response. An ordinary
 * action retry recovers its original outcome before another source is captured. */
export async function preparePackageExport(path:string,input:Record<string,unknown>):Promise<PreparedPackageExport>{
 const body=JSON.stringify({...input,download:true}),operation=path+'\n'+body;
 let record=uncertainPackageExports.get(operation);
 if(!record){if(uncertainPackageExports.size>=16)throw Error('Several export preparations are unconfirmed. Retry an existing export before preparing another.');record={key:createClientId(),createdAt:Date.now()};uncertainPackageExports.set(operation,record);}
 const key=record.key;
 if(Date.now()-record.createdAt>=15*60_000){
  try{const status=await requestJson<{state:string}&PreparedPackageExport>('/api/package-export-requests/'+encodeURIComponent(key));if(status.state==='completed'){uncertainPackageExports.delete(operation);return status;}}catch{}
  uncertainPackageExports.delete(operation);throw Error('Original export recovery has expired. Choose Export again to prepare a new snapshot.');
 }
 try{
  const prepared=await requestJson<PreparedPackageExport>(path,{method:'POST',headers:{'x-ponderosa-export-request':key},body});
  uncertainPackageExports.delete(operation);return prepared;
 }catch(error){
  if (exportStagingUnavailable(error)) {
   uncertainPackageExports.delete(operation);
   throw error;
  }
  try{
   const status=await requestJson<{state:'completed'|'unconfirmed'}&Partial<PreparedPackageExport>>('/api/package-export-requests/'+encodeURIComponent(key));
   if(status.state==='completed'&&status.downloadUrl&&status.expiresAt&&typeof status.byteLength==='number'){
    uncertainPackageExports.delete(operation);return {downloadUrl:status.downloadUrl,expiresAt:status.expiresAt,byteLength:status.byteLength};
   }
  }catch{/* Keep the same identity when either response was lost. */}
  throw error;
 }
}

async function requestAgentPackageText(path:string,input:Record<string,unknown>,onPrepared?:(result:PreparedPackageExport)=>void):Promise<string>{
 let prepared;
 try { prepared=await preparePackageExport(path,input); }
 catch(error) {
  if (!exportStagingUnavailable(error)) throw error;
  return readUnstagedPackage(path,input);
 }
 onPrepared?.(prepared);
 const url=preparedPackageExportUrl(prepared);
 try{
  const response=await fetch(url);if(!response.ok)throw await decodeHttpError(response);
  return await readAgentPackageClipboard(response);
 }catch(error){
  // A bounded clipboard or interrupted read must keep the first source capture.
  // The native download retries this same immutable file, never another POST.
  throw new AgentPackageDownloadRequired(prepared,{cause:error});
 }
}

export interface PreparedPackageExport {downloadUrl:string;expiresAt:string;byteLength:number;workingFolderOmissions?:import("@ponderosa/core").WorkingFolderOmissions}
/** Only the same-origin server-owned staged download path can become a link. */
export function preparedPackageExportUrl(prepared:PreparedPackageExport):string{
 if(!/^\/api\/(?:branches\/engine\/)?package-exports\/[a-f0-9]{48}$/u.test(prepared.downloadUrl)||!Number.isSafeInteger(prepared.byteLength)||prepared.byteLength<0||!Number.isFinite(Date.parse(prepared.expiresAt))||Date.parse(prepared.expiresAt)<=Date.now())throw Error('The server returned an invalid or expired package download.');
 const url=new URL(productApiPath(prepared.downloadUrl),window.location.href);
 if(url.origin!==window.location.origin)throw Error('Package downloads must use this Ponderosa origin.');
 return url.href;
}
export function startPreparedPackageDownload(prepared:PreparedPackageExport,filename:string):void{
 const anchor=document.createElement('a');anchor.href=preparedPackageExportUrl(prepared);anchor.download=filename;anchor.dataset.ponderosaDownloadFeedback='handled';anchor.style.display='none';document.body.append(anchor);try{anchor.click();}finally{anchor.remove();}
}
export async function downloadPackageExport(path:string,input:Record<string,unknown>,filename:string):Promise<PreparedPackageExport | undefined>{
 let prepared;
 try { prepared=await preparePackageExport(path,input); }
 catch(error) {
  if (!exportStagingUnavailable(error)) throw error;
  const contents=await readUnstagedPackage(path,input);
  downloadBlob(new Blob([contents],{type:'application/json'}),filename,true);
  return undefined;
 }
 startPreparedPackageDownload(prepared,filename);return prepared;
}
function agentExportSelection(mode:AgentExportMode,organization:boolean,workingFiles:string[],wholeWorkingFolder:boolean,organizationWorkingFolders:boolean,reviewedUserData?:import('@ponderosa/core').ReviewedUserDataSelection,gitStorageBindings?:import('@ponderosa/core').GitStorageSelection[],omitMemory=false){
 return {mode,organization,...(mode==='full'&&omitMemory?{omitMemory:true}:{}),...(reviewedUserData?{reviewedUserData}:{}),...(gitStorageBindings?.length?{gitStorageBindings}:{}),...(!organizationWorkingFolders&&!wholeWorkingFolder&&workingFiles.length?{workingFiles}:{}),...(mode==='full'&&!organizationWorkingFolders&&wholeWorkingFolder?{wholeWorkingFolder:true}:{}),...(mode==='full'&&organization&&organizationWorkingFolders?{organizationWorkingFolders:true}:{})};
}


function toQuery(params: Record<string, string | number | boolean | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      query.set(key, String(value));
    }
  }
  const serialized = query.toString();
  return serialized ? `?${serialized}` : "";
}

function browserPath(projectId: string, agentId: string, runId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/browser`;
}

export const realApi = {
  listBranchAgents(branchId:string):Promise<import('@ponderosa/core').BranchAgentChoiceDto[]>{return collectCollectionPages(`/api/branches/${encodeURIComponent(branchId)}/agents`);},
  getContextRecovery(agentId:string,idempotencyKey?:string):Promise<import('@ponderosa/core').ProviderContextRecoveryStatus>{
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/context-recoveries${toQuery({idempotencyKey})}`,{cache:'no-store'});
  },
  recoverContext(agentId:string,input:{idempotencyKey:string;expectedSessionId:string;expectedSourceRunId:string;expectedToolContractHash:string;expectedSourceFence?:number;acknowledgeUnknownEffects:true;settleRecoveredContext?:boolean}):Promise<unknown>{
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/context-recoveries`,{method:'POST',body:JSON.stringify(input)});
  },
  stopContextRecovery(agentId:string,recoveryId:string):Promise<{stopRequested:boolean}>{
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/context-recoveries/${encodeURIComponent(recoveryId)}/stop`,{method:'POST'});
  },
  dismissContextRecovery(agentId:string,recoveryId:string):Promise<unknown>{
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/context-recoveries/${encodeURIComponent(recoveryId)}/dismiss`,{method:'POST',body:JSON.stringify({acknowledgeStillBlocked:true})});
  },
  getVoiceReplyStatus(conversationId: string, messageId: string, agentId: string): Promise<import("@ponderosa/core").VoiceReplyStatus> {
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/voice-replies/${encodeURIComponent(messageId)}/${encodeURIComponent(agentId)}`, {cache:"no-store"});
  },

  getTextReplyStatus(conversationId:string,messageId:string,agentId:string,signal?:AbortSignal):Promise<import("@ponderosa/core").VoiceReplyStatus>{
    // This exact, cancellable read drives the active reply. Keep shared
    // Retry-After admission without the local foreground grace period.
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/reply-streams/${encodeURIComponent(messageId)}/${encodeURIComponent(agentId)}`,{cache:"no-store",signal,yieldToForeground:false});
  },

  subscribeTextReply(
    conversationId: string, messageId: string, agentId: string, streamId: string,
    onStatus: (status: import("@ponderosa/core").VoiceReplyStatus) => void,
    onInterrupted: () => void,
  ): StreamSubscription | undefined {
    // A status response can race another tab's admission failure.
    if (typeof EventSource === "undefined" || backgroundCooldownRemaining() > 0) return;
    const pathname = [conversationId, messageId, agentId].map(encodeURIComponent);
    const source = new EventSource(productApiPath(
      `/api/conversations/${pathname[0]}/reply-streams/${pathname[1]}/${pathname[2]}/live${toQuery({streamId})}`,
    ));
    let previous: import("@ponderosa/core").VoiceReplySnapshot | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    let interruptedOnce = false;
    const close = () => { controller.abort(); clearTimeout(timer); source.close(); };
    const interrupted = () => {
      if (controller.signal.aborted || interruptedOnce) return;
      interruptedOnce = true;
      clearTimeout(timer);
      source.close();
      // Native EventSource does not expose the HTTP status or Retry-After.
      const probe = navigator.onLine && backgroundCooldownRemaining() === 0
        ? probeStreamRateLimit(controller.signal)
        : Promise.resolve();
      void probe.catch(() => undefined).then(() => {
        if (!controller.signal.aborted) onInterrupted();
      });
    };
    const arm = () => {
      if (controller.signal.aborted || interruptedOnce) return;
      clearTimeout(timer);
      timer = setTimeout(interrupted, 7_000);
    };
    source.onerror = interrupted;
    source.addEventListener("heartbeat", arm);
    source.addEventListener("reply", event => {
      if (controller.signal.aborted || interruptedOnce) return;
      try {
        const { appendAfter, ...frame } = JSON.parse(event.data) as import("@ponderosa/core").TextReplyFrame;
        const next = frame.reply;
        if (!next || next.streamId !== streamId ||
            (previous && next.sequence <= previous.sequence) ||
            (appendAfter !== undefined && (!previous || previous.sequence !== appendAfter))) return interrupted();
        if (appendAfter !== undefined) next.text = previous!.text + next.text;
        previous = next;
        arm();
        onStatus(frame);
      } catch { interrupted(); }
    });
    arm();
    return { close };
  },

  getAssetLimits(): Promise<AssetLimitsDto> { return requestJson<AssetLimitsDto>("/api/asset-limits"); },
  listProjects(): Promise<ProjectDto[]> {
    return collectCollectionPages<ProjectDto>("/api/projects");
  },
  listProjectsPage(options: { limit?: number; cursor?: string; search?: string } = {}): Promise<CollectionPage<ProjectDto>> {
    return requestCollectionPage<ProjectDto>(`/api/projects${toQuery({ limit: options.limit, cursor: options.cursor, search: options.search })}`);
  },
  getProject(projectId: string, read?: RouteRead): Promise<ProjectDto> {
    return requestJson<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, read);
  },
  listArchivedChats(): Promise<import("@ponderosa/core").ChatArchivesDto> {
    return requestJson("/api/chat-archives");
  },
  previewChatArchive(id: string): Promise<import("@ponderosa/core").ChatArchivePreviewDto> {
    return requestJson(`/api/conversations/${encodeURIComponent(id)}/archive-preview`);
  },
  archiveChat(id: string, stopRunIds: string[]): Promise<{ archived: true }> {
    return requestJson(`/api/conversations/${encodeURIComponent(id)}/archive`, { method: "POST", body: JSON.stringify({ stopRunIds }) });
  },
  restoreChat(id: string): Promise<{ restored: true }> {
    return requestJson(`/api/conversations/${encodeURIComponent(id)}/restore`, { method: "POST" });
  },
  releaseArchivedWork(chatId: string, activationId: string): Promise<{ released: true }> {
    return requestJson(`/api/conversations/${encodeURIComponent(chatId)}/release-archived-work`, {
      method: "POST", body: JSON.stringify({ activationId }),
    });
  },
  getChatStorage(refresh = false): Promise<import("@ponderosa/core").ChatStorageDto> {
    return requestJson(refresh ? "/api/chat-storage?refresh=1" : "/api/chat-storage");
  },
  deleteManagedChatFolder({ name, identity }: { name: string; identity: string }): Promise<{ deleted: true }> {
    return requestJson(`/api/chat-storage/folders/${encodeURIComponent(name)}`, {
      method: "DELETE", body: JSON.stringify({ confirmed: true, identity }),
    });
  },
  getProjectFolders(): Promise<ProjectFolderOptionsDto> {
    return requestJson<ProjectFolderOptionsDto>("/api/project-folders");
  },
  browseProjectFolders(path?: string): Promise<HostFolderBrowseDto> {
    return requestJson<HostFolderBrowseDto>(`/api/project-folders/browse${toQuery({ path })}`);
  },
  createProjectFolder(request: CreateHostFolderRequest): Promise<HostFolderCreateDto> {
    return requestJson<HostFolderCreateDto>("/api/project-folders/create", {
      method: "POST",
      body: JSON.stringify(request satisfies CreateHostFolderRequest),
    });
  },
  markProjectUsed(projectId: string, conversationId?: string): Promise<ProjectDto> {
    return requestJson<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}/use`, { method: "POST", body: JSON.stringify({ conversationId }) });
  },
  updateProject(projectId: string, patch: UpdateProjectRequest): Promise<ProjectDto> {
    return requestJson<ProjectDto>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch satisfies UpdateProjectRequest),
    });
  },
  deleteProject(projectId: string): Promise<ProjectDeletionResponseDto> {
    return requestJson<ProjectDeletionResponseDto>(`/api/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
  },
  getProjectDeletionPreview(projectId: string): Promise<ProjectDeletionPreviewDto> {
    return requestJson<ProjectDeletionPreviewDto>(`/api/projects/${encodeURIComponent(projectId)}/deletion-preview`);
  },
  getAgentHealth(projectId: string, signal?: AbortSignal): Promise<AgentHealthProjectionDto> {
    return requestJson<AgentHealthProjectionDto>(`/api/projects/${encodeURIComponent(projectId)}/agent-health`, signal ? { signal } : undefined);
  },
  getAgentWork(projectId: string, filter: { conversationId?: string; agentId?: string; focusId?: string; limit?: number } = {}): Promise<AgentWorkInspectorDto> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-work${toQuery({
      conversationId: filter.conversationId,
      agentId: filter.agentId,
      focusId: filter.focusId,
      limit: filter.limit === undefined ? undefined : String(filter.limit),
    })}`);
  },
  getAgentWorkItemDetails(projectId: string, kind: AgentWorkItemDto["kind"], recordId: string, filter: { conversationId?: string } = {}): Promise<AgentWorkItemDetailsDto> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-work/items/${encodeURIComponent(kind)}/${encodeURIComponent(recordId)}${toQuery({
      conversationId: filter.conversationId,
    })}`);
  },
  getTokenUsage(scope: TokenUsageScope, id?: string, range?: TokenUsageRangeDto): Promise<TokenUsageSummaryDto> {
    const path = scope === "overall" ? "/api/usage" : `/api/${scope==='branch'?'branches':scope+'s'}/${encodeURIComponent(id ?? "")}/usage`;
    const url = `${path}${toQuery({ from: range?.from, to: range?.to })}`;
    return requestJson<TokenUsageSummaryDto>(url);
  },
  getProviderUsage(refreshStale = false): Promise<ProviderUsageCenterDto> {
    return requestJson<ProviderUsageCenterDto>(`/api/provider-usage${refreshStale ? "?refresh=stale" : ""}`);
  },
  refreshProviderUsage(providerId: string): Promise<ProviderUsageStateDto> {
    return requestJson<ProviderUsageStateDto>(`/api/provider-usage/${encodeURIComponent(providerId)}/refresh`, { method: "POST" });
  },
  getAgentProviderUsage(agentId: string, refreshStale = false): Promise<ProviderUsageStateDto> {
    return requestJson<ProviderUsageStateDto>(`/api/agents/${encodeURIComponent(agentId)}/provider-usage${refreshStale ? "?refresh=stale" : ""}`);
  },
  searchGlobalChats(
    query: string,
    limit?: number,
    kind?: "conversation" | "agent",
    distinct?: "chats",
    signal?: AbortSignal,
  ): Promise<GlobalChatSearchResponseDto> {
    return requestJson<GlobalChatSearchResponseDto>(
      `/api/search${toQuery({ q: query, limit, kind, distinct })}`,
      signal ? { signal } : undefined,
    );
  },
  searchGlobalFiles(query: string, limit = 25, scope?: { projectId: string; conversationId?: string }, cursor?: string, signal?: AbortSignal): Promise<import("@ponderosa/core").GlobalFileSearchResponseDto> {
    return requestJson(`/api/search/files${toQuery({ q: query, limit, ...scope, cursor })}`, signal ? { signal } : undefined);
  },
  getInbox(limit: number = 50, cursor?: string): Promise<InboxPageDto> {
    return requestJson<InboxPageDto>(`/api/inbox${toQuery({ limit: String(limit), cursor })}`);
  },
  listConversations(projectId: string): Promise<ConversationDto[]> {
    return collectCollectionPages<ConversationDto>("/api/projects/" + encodeURIComponent(projectId) + "/conversations");
  },
  listConversationsPage(projectId: string, options: { limit?: number; cursor?: string; search?: string } = {}): Promise<CollectionPage<ConversationDto>> {
    return requestCollectionPage<ConversationDto>(`/api/projects/${encodeURIComponent(projectId)}/conversations${toQuery({ limit: options.limit, cursor: options.cursor, search: options.search })}`);
  },
  listConversationMembersPage(conversationId: string, options: { limit?: number; cursor?: string; search?: string } = {}): Promise<CollectionPage<AgentDto>> {
    return requestCollectionPage<AgentDto>(`/api/conversations/${encodeURIComponent(conversationId)}/members${toQuery({ limit: options.limit, cursor: options.cursor, search: options.search })}`);
  },
  listConversationMembers(conversationId: string): Promise<AgentDto[]> {
    return collectCollectionPages<AgentDto>(`/api/conversations/${encodeURIComponent(conversationId)}/members`);
  },
  createConversation(projectId: string, request: CreateConversationRequest, idempotencyKey: string): Promise<ConversationDto> {
    return requestJson<ConversationDto>("/api/projects/" + encodeURIComponent(projectId) + "/conversations", {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      body: JSON.stringify(request satisfies CreateConversationRequest),
    });
  },
  createChat(request: CreateProjectRequest, idempotencyKey: string): Promise<ConversationDto> {
    return requestJson<ConversationDto>("/api/chats", {
      method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(request),
    });
  },
  getConversation(conversationId: string, limit: number = 100, cursor?: string, focusId?: string, read?: RouteRead): Promise<ConversationDetailDto> {
    return requestJson<ConversationDetailDto>("/api/conversations/" + encodeURIComponent(conversationId) + toQuery({ limit: String(limit), cursor, focusId }), read);
  },
  getCollaborationView(conversationId: string, limit: number = 100, cursor?: string, focusId?: string, operationCursor?: string, signal?: AbortSignal): Promise<CollaborationViewDto> {
    return requestJson<CollaborationViewDto>(
      "/api/conversations/" + encodeURIComponent(conversationId) + "/collaboration" + toQuery({ limit: String(limit), cursor, focusId, operationCursor }),
      signal ? { signal } : undefined,
    );
  },
  updateConversation(conversationId: string, patch: UpdateConversationRequest): Promise<ConversationDto> {
    return requestJson<ConversationDto>("/api/conversations/" + encodeURIComponent(conversationId), {
      method: "PATCH",
      body: JSON.stringify(patch satisfies UpdateConversationRequest),
    });
  },
  async deleteConversation(conversationId: string, expectedAgentIds?: string[]): Promise<ConversationDeletionResponseDto> {
    const path = "/api/conversations/" + encodeURIComponent(conversationId);
    const remove = () => requestJson<ConversationDeletionResponseDto>(path, {
      method: "DELETE",
      ...(expectedAgentIds ? { body: JSON.stringify({ expectedAgentIds }) } : {}),
    });
    for (let attempt = 0; ; attempt += 1) {
      try {
        const outcome = await remove();
        if (outcome.deleted) publishChatRemoval(conversationId);
        return outcome;
      } catch (error) {
        const outcome = await deletionReadback<ConversationDeletionReadbackDto>(path + "/deletion");
        if (outcome && "deletionReceiptId" in outcome) {
          if (outcome.deleted) publishChatRemoval(conversationId);
          return outcome;
        }
        if (!attempt && outcome?.state === "available" && error instanceof ApiRequestError && error.status === 429) continue;
        if (uncertainDeletionResponse(error)) {
          throw new Error(outcome?.state === "available"
            ? "This Chat is still available. No deletion receipt was found. You can review and retry."
            : "Ponderosa could not verify this Chat’s deletion. No removal was confirmed.");
        }
        throw error;
      }
    }
  },
  selectWorkspaceChats(search: string, signal?: AbortSignal): Promise<ChatSelectionItemDto[]> {
    return requestJson(`/api/workspace/chat-selection${toQuery({ search })}`, { signal, foreground: true });
  },
  reviewChatDeletion(ids: string[], signal?: AbortSignal): Promise<ChatDeletionReviewItemDto[]> {
    return requestJson("/api/workspace/chat-deletion-review", {
      method: "POST", body: JSON.stringify({ ids }), signal, foreground: true,
    });
  },
  async admitChatDeletionBatch(id: string, body: ChatDeletionBatchRequest, reconcileFirst = false): Promise<ChatDeletionBatchDto> {
    const path = "/api/workspace/chat-deletion-batches";
    const exact = (outcome: ChatDeletionBatchDto | undefined) =>
      outcome?.id === id && Array.isArray(outcome.items);
    const readback = async () => {
      const outcome = await deletionReadback<ChatDeletionBatchDto>(path + "/" + encodeURIComponent(id),
        error => error.status === 404 && (error.body as { state?: unknown } | null)?.state === "missing");
      if (outcome && !exact(outcome)) throw new Error("Ponderosa could not verify this Chat deletion batch.");
      return outcome;
    };
    if (reconcileFirst) {
      const outcome = await readback();
      if (outcome) return outcome;
    }
    const serialized = JSON.stringify(body);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const outcome = await requestJson<ChatDeletionBatchDto>(path, {
          method: "POST", headers: { "idempotency-key": id }, body: serialized,
        });
        if (exact(outcome)) return outcome;
        throw new SyntaxError("The Chat deletion admission response was incomplete.");
      } catch (error) {
        const retryable = uncertainDeletionResponse(error) || error instanceof ApiRequestError && error.status === 429;
        if (!retryable) throw error;
        const outcome = await readback();
        if (outcome) return outcome;
        if (attempt) throw new Error("No deletion batch was confirmed. Retry this same confirmation.");
      }
    }
  },
  sendConversationMessage(
    conversationId: string,
    request: CreateConversationMessageRequest,
  ): Promise<ConversationMessageDto | { communicationEventId?: string }> {
    return requestJson<ConversationMessageDto | { communicationEventId?: string }>("/api/conversations/" + encodeURIComponent(conversationId) + "/messages", {
      method: "POST",
      body: JSON.stringify(request satisfies CreateConversationMessageRequest),
    });
  },
  getTargetedNextRunReceipts(conversationId: string, limit = 20): Promise<TargetedNextRunReceiptListDto> {
    return requestJson<TargetedNextRunReceiptListDto>(
      `/api/conversations/${encodeURIComponent(conversationId)}/next-run-deliveries${toQuery({ limit })}`,
    );
  },
  getConversationDraft(conversationId: string, ownerId: string, signal?: AbortSignal): Promise<ConversationDraftDto> {
    return requestJson<ConversationDraftDto>(`/api/conversations/${encodeURIComponent(conversationId)}/draft?ownerId=${encodeURIComponent(ownerId)}`, { signal });
  },
  getConversationDraftConflicts(conversationId: string, ownerId: string): Promise<ConversationDraftConflictListDto> {
    return requestJson<ConversationDraftConflictListDto>(`/api/conversations/${encodeURIComponent(conversationId)}/draft-conflicts?ownerId=${encodeURIComponent(ownerId)}`);
  },
  putConversationDraft(conversationId: string, request: PutConversationDraftRequest, signal?: AbortSignal, initializeOnly = false): Promise<ConversationDraftDto> {
    return requestJson<ConversationDraftDto>(`/api/conversations/${encodeURIComponent(conversationId)}/draft`, { method: "PUT", headers: initializeOnly ? { "if-none-match": "*" } : undefined, body: JSON.stringify(request satisfies PutConversationDraftRequest), signal });
  },
  restoreConversationDraftConflict(
    conversationId: string,
    conflictId: string,
    request: RestoreConversationDraftConflictRequest,
  ): Promise<ResolveConversationDraftConflictResponse> {
    return requestJson<ResolveConversationDraftConflictResponse>(
      `/api/conversations/${encodeURIComponent(conversationId)}/draft-conflicts/${encodeURIComponent(conflictId)}/restore`,
      { method: "POST", body: JSON.stringify(request) },
    );
  },
  discardConversationDraftConflict(
    conversationId: string,
    ownerId: string,
    conflictId: string,
  ): Promise<ResolveConversationDraftConflictResponse> {
    return requestJson<ResolveConversationDraftConflictResponse>(
      `/api/conversations/${encodeURIComponent(conversationId)}/draft-conflicts/${encodeURIComponent(conflictId)}?ownerId=${encodeURIComponent(ownerId)}`,
      { method: "DELETE" },
    );
  },
  uploadDraftAttachment(conversationId: string, ownerId: string, file: File, shouldRetry?: () => boolean, uploadKey?: string): Promise<DraftAttachmentDto> {
    const upload = attachmentUpload(file);
    return retryContendedAttachmentUpload(() => requestJson<DraftAttachmentDto>(`/api/conversations/${encodeURIComponent(conversationId)}/draft-attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/x-ponderosa-attachment",
        ...upload.headers,
        "x-ponderosa-filename": encodeURIComponent(file.name),
        "x-ponderosa-draft-owner": ownerId,
        ...(uploadKey ? { "idempotency-key": uploadKey } : {}),
      },
      body: upload.body,
    }), shouldRetry);
  },
  async downloadDraftAttachment(attachment: DraftAttachmentDto, signal?: AbortSignal): Promise<File> {
    const response = await fetch(productApiPath(attachment.downloadUrl), { cache: "no-store", signal });
    if (!response.ok) throw new ApiRequestError(response.status, `${response.status} ${response.statusText}`);
    const file = new File([await response.blob()], attachment.name, { type: attachment.mediaType });
    return attachment.voiceTranscript === undefined ? file : voiceRecordingFile(file, attachment.voiceTranscript);
  },
  async deleteDraftAttachment(conversationId: string, ownerId: string, attachmentId: string): Promise<void> {
    const response = await fetch(productApiPath(`/api/conversations/${encodeURIComponent(conversationId)}/draft-attachments/${encodeURIComponent(attachmentId)}?ownerId=${encodeURIComponent(ownerId)}`), { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw new ApiRequestError(response.status, `${response.status} ${response.statusText}`);
  },
  generateConversationTitle(conversationId: string): Promise<GenerateConversationTitleResponse> {
    return requestJson<GenerateConversationTitleResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/generate-title`, { method: "POST" });
  },
  getWorkspacePreferences(read?: RouteRead): Promise<WorkspacePreferencesDto> { return requestJson<WorkspacePreferencesDto>("/api/workspace/preferences", read); },
  setNotificationMode(kind: "agent" | "conversation", id: string, mode: "all" | "attention" | "muted" | "inherit"): Promise<WorkspacePreferencesDto> {
    return requestJson<WorkspacePreferencesDto>(`/api/notification-settings/${kind}/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ mode }) });
  },
  getWorkspaceDirectory<T extends WorkspaceDirectoryItemDto>(
    kind: WorkspaceResourceKind,
    options: {
      limit?: number;
      cursor?: string;
      search?: string;
      projectId?: string;
      agentIds?: string;
      conversationId?: string;
      sort?: ProjectSort;
      active?: boolean;
      outcomes?: boolean;
      summary?: boolean;
      folders?: boolean;
    } = {},
    signal?: AbortSignal,
  ): Promise<WorkspaceDirectoryPageDto<T>> {
    const path = `/api/workspace/directory/${encodeURIComponent(kind)}${toQuery({
        limit: options.limit,
        cursor: options.cursor,
        search: options.search,
        projectId: options.projectId,
        agentIds: options.agentIds,
        conversationId: options.conversationId,
        sort: options.sort,
        active: options.active ? "true" : undefined,
        outcomes: options.outcomes ? "true" : undefined,
        summary: options.summary ? "true" : undefined,
        folders: options.folders ? "true" : undefined,
      })}`;
    return requestJson<WorkspaceDirectoryPageDto<T>>(path, signal ? { signal } : undefined).catch(async (error) => {
      if (!(error instanceof ApiRequestError) || error.status !== 409 || !options.cursor) throw error;
      const fresh = await requestJson<WorkspaceDirectoryPageDto<T>>(withoutCursor(path), signal ? { signal } : undefined);
      return { ...fresh, reset: true };
    });
  },
  updateWorkspacePreferences(request: UpdateWorkspacePreferencesRequest): Promise<WorkspacePreferencesDto> { return requestJson<WorkspacePreferencesDto>("/api/workspace/preferences", { method: "PATCH", body: JSON.stringify(request satisfies UpdateWorkspacePreferencesRequest) }); },
  getWorkspaceResourceRecency(): Promise<WorkspaceResourceRecencyListDto> { return requestJson<WorkspaceResourceRecencyListDto>("/api/workspace/recent-resources"); },
  markWorkspaceResourceUsed(request: MarkWorkspaceResourceUsedRequest): Promise<WorkspaceResourceRecencyDto> { return requestJson<WorkspaceResourceRecencyDto>("/api/workspace/recent-resources/use", { method: "POST", body: JSON.stringify(request satisfies MarkWorkspaceResourceUsedRequest) }); },
  uploadOperatorAvatar(file: File): Promise<UploadedOperatorAvatarDto> {
    return requestJson<UploadedOperatorAvatarDto>("/api/workspace/profile-images", {
      method: "POST",
      headers: { "content-type": file.type },
      body: file,
    });
  },
  listNotifications(cursor?: string, limit = 100): Promise<WorkspaceNotificationPageDto> {
    return requestJson<WorkspaceNotificationPageDto>(`/api/notifications${toQuery({ limit, cursor })}`);
  },
  getNotificationProjection(
    request: WorkspaceNotificationProjectionRequestDto,
    signal?: AbortSignal,
  ): Promise<WorkspaceNotificationProjectionDto> {
    return requestJson<WorkspaceNotificationProjectionDto>("/api/notifications/projection", {
      method: "POST",
      body: JSON.stringify(request satisfies WorkspaceNotificationProjectionRequestDto),
      signal,
    });
  },
  async activeNotificationIds(notificationIds: string[], displayedRequestIds?: Record<string, string>): Promise<string[]> {
    if (!notificationIds.length) return [];
    const response = await requestJson<{ activeNotificationIds: string[] }>("/api/notifications/active", {
      method: "POST",
      body: JSON.stringify({ notificationIds, displayedRequestIds }),
    });
    return response.activeNotificationIds;
  },
  async markNotificationRead(notificationId: string): Promise<void> { await requestJson(`/api/notifications/${encodeURIComponent(notificationId)}/read`, { method: "POST" }); },
  async markNotificationsRead(notificationIds: string[]): Promise<void> { await requestJson("/api/notifications/read-batch", { method: "POST", body: JSON.stringify({ notificationIds }) }); },
  async markNotificationCommunicationsRead(communicationEventIds: string[]): Promise<number> {
    const response = await requestJson<{ read: number }>("/api/notifications/read-visible", {
      method: "POST",
      body: JSON.stringify({ communicationEventIds }),
    });
    return response.read;
  },
  async acknowledgeNotifications(notificationIds: string[]): Promise<void> { await requestJson("/api/notifications/acknowledge-batch", { method: "POST", body: JSON.stringify({ notificationIds }) }); },
  setNotificationStatus(notificationId: string, status: "resolved" | "dismissed"): Promise<WorkspaceNotificationDto> { return requestJson(`/api/notifications/${encodeURIComponent(notificationId)}/status`, { method: "POST", body: JSON.stringify({ status }) }); },
  async dismissNotifications(kind: "attention" | "updates"): Promise<number> {
    const response = await requestJson<{ dismissed: number }>("/api/notifications/dismiss-all", {
      method: "POST",
      body: JSON.stringify({ kind }),
    });
    return response.dismissed;
  },
  retryCoordinationRequest(requestId: string, request: { idempotencyKey?: string; createJoin?: boolean; retryHeldContext?: boolean } = {}): Promise<RetryCoordinationRequestResponse> {
    return requestJson(`/api/requests/${encodeURIComponent(requestId)}/retry`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  listDecisions(filter: { id?: string; projectId?: string; conversationId?: string; agentId?: string; status?: DecisionDto["status"] } = {}, signal?: AbortSignal): Promise<DecisionDto[]> { return requestJson<DecisionDto[]>(`/api/decisions${toQuery(filter)}`, signal ? { signal, cache: "no-store" } : undefined); },
  getDecisionAction(decisionId: string): Promise<RuntimeElicitationActionDto> { return requestJson<RuntimeElicitationActionDto>(`/api/decisions/${encodeURIComponent(decisionId)}/action`); },
  respondDecision(decisionId: string, request: ResolveDecisionRequest, signal?: AbortSignal): Promise<DecisionDto> { return requestJson<DecisionDto>(`/api/decisions/${encodeURIComponent(decisionId)}/respond`, { method: "POST", body: JSON.stringify(request satisfies ResolveDecisionRequest), signal }); },
  getWebPushStatus(deviceId?: string): Promise<WebPushStatusDto> { return requestJson(`/api/push/status${deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ""}`); },
  async upsertWebPushSubscription(subscription: WebPushSubscriptionDto): Promise<void> {
    await requestJson(`/api/push/subscriptions/${encodeURIComponent(subscription.deviceId)}`, { method: "PUT", body: JSON.stringify(subscription) });
  },
  async deleteWebPushSubscription(deviceId: string): Promise<void> {
    await requestJson(`/api/push/subscriptions/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
  },
  sendMultiAgentDirectMessage(conversationId: string, request: CreateMultiAgentDirectMessageRequest): Promise<MultiAgentDirectMessageResponse> {
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/direct-messages`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  listQueuedConversationMessages(conversationId: string): Promise<QueuedConversationMessageDto[]> {
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/queued-messages`);
  },
  activeMessageDeliveryReceipts(
    conversationId: string,
    request: ActiveMessageDeliveryReceiptsRequest,
    signal?: AbortSignal,
  ): Promise<ActiveMessageDeliveryReceiptsDto> {
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/message-delivery-receipts`, {
      method: "POST",
      signal,
      body: JSON.stringify(request),
    });
  },
  cancelQueuedConversationMessage(conversationId: string, deliveryId: string, request: CancelQueuedMessageRequest): Promise<CancelQueuedMessageResponse> {
    return requestJson(`/api/conversations/${encodeURIComponent(conversationId)}/queued-messages/${encodeURIComponent(deliveryId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  listQueuedAgentMessages(agentId: string): Promise<QueuedConversationMessageDto[]> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/queued-messages`);
  },
  cancelQueuedAgentMessage(agentId: string, deliveryId: string, request: CancelQueuedMessageRequest): Promise<CancelQueuedMessageResponse> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/queued-messages/${encodeURIComponent(deliveryId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  editQueuedAgentMessage(agentId: string, deliveryId: string, request: EditQueuedMessageRequest): Promise<EditQueuedMessageResponse> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/queued-messages/${encodeURIComponent(deliveryId)}`, {
      method: "PATCH",
      body: JSON.stringify(request),
    });
  },
  steerQueuedAgentMessage(agentId: string, deliveryId: string, request: SteerQueuedMessageRequest): Promise<SteerQueuedMessageResponse> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/queued-messages/${encodeURIComponent(deliveryId)}/steer`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  letCurrentRunFinish(injectionId: string, request: LetCurrentRunFinishRequest): Promise<LetCurrentRunFinishResponse> {
    return requestJson(`/api/message-deliveries/${encodeURIComponent(injectionId)}/let-current-run-finish`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  retryMessageDelivery(projectId: string, activationId: string, request: RetryMessageDeliveryRequest): Promise<RetryMessageDeliveryResponse> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/message-deliveries/${encodeURIComponent(activationId)}/retry`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  cancelMessageDelivery(projectId: string, activationId: string, request: CancelMessageDeliveryRequest): Promise<CancelMessageDeliveryResponse> {
    return requestJson<CancelMessageDeliveryResponse>(`/api/projects/${encodeURIComponent(projectId)}/message-deliveries/${encodeURIComponent(activationId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  async sendCollaborationMessage(conversationId: string, request: CreateCollaborationMessageRequest): Promise<CreateCollaborationMessageResponse> {
    return requestJson<CreateCollaborationMessageResponse>("/api/conversations/" + encodeURIComponent(conversationId) + "/collaboration/messages", {
      method: "POST",
      body: JSON.stringify(request satisfies CreateCollaborationMessageRequest),
    });
  },
  listAgents(projectId: string): Promise<AgentDto[]> {
    return collectCollectionPages<AgentDto>(`/api/projects/${encodeURIComponent(projectId)}/agents`);
  },
  listAgentsPage(projectId: string, options: { limit?: number; cursor?: string; search?: string } = {}): Promise<CollectionPage<AgentDto>> {
    return requestCollectionPage<AgentDto>(`/api/projects/${encodeURIComponent(projectId)}/agents${toQuery({ limit: options.limit, cursor: options.cursor, search: options.search })}`);
  },
  cleanupDeletedAgentWorkingCopy(projectId: string, agentId: string): Promise<AgentDto["workingCopy"]> {
    return requestJson<AgentDto["workingCopy"]>(
      `/api/projects/${encodeURIComponent(projectId)}/deleted-agents/${encodeURIComponent(agentId)}/working-copy`,
      { method: "DELETE" },
    );
  },
  async getAgentOrganizationPage(
    projectId: string,
    options: {
      scope: AgentOrganizationScope;
      parentAgentId?: string;
      limit?: number;
      cursor?: string;
      search?: string;
      status?: AgentOperationalStatus;
    },
    signal?: AbortSignal,
  ): Promise<AgentOrganizationPageDto & { reset?: boolean }> {
    const path = `/api/projects/${encodeURIComponent(projectId)}/agent-organization${toQuery(options)}`;
    try {
      return await requestJson<AgentOrganizationPageDto>(path, { signal });
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.status !== 409 || !options.cursor) throw error;
      return {
        ...(await requestJson<AgentOrganizationPageDto>(
          `/api/projects/${encodeURIComponent(projectId)}/agent-organization${toQuery({
            ...options,
            cursor: undefined,
          })}`,
          { signal },
        )),
        reset: true,
      };
    }
  },
  createAgentRecord(projectId: string, request: CreateAgentRequest): Promise<CreateAgentResponse> {
    return requestJson<CreateAgentResponse>(`/api/projects/${encodeURIComponent(projectId)}/agents`, {
      method: "POST",
      body: JSON.stringify(request satisfies CreateAgentRequest),
    });
  },
  createAgent(projectId: string, conversationId: string, options: CreateAgentOptions): Promise<CreateAgentResponse> {
    return this.createAgentRecord(projectId, { ...options, conversationId });
  },
  listAgentPresets(projectId: string): Promise<AgentPresetDto[]> { return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-presets`); },
  createAgentPreset(projectId: string, request: CreateAgentPresetRequest, idempotencyKey: string): Promise<AgentPresetDto> { return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-presets`, { method: "POST", headers: { "idempotency-key": idempotencyKey }, body: JSON.stringify(request) }); },
  updateAgentPreset(id: string, patch: UpdateAgentPresetRequest): Promise<AgentPresetDto> { return requestJson(`/api/agent-presets/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }); },
  async deleteAgentPreset(id: string): Promise<void> { await requestJson(`/api/agent-presets/${encodeURIComponent(id)}`, { method: "DELETE" }); },
  keepCurrentWorkingCopy(agentId:string,rolloverId:string,freshContext=false):Promise<AgentDto>{ return requestJson(`/api/agents/${encodeURIComponent(agentId)}/working-folder-change/${encodeURIComponent(rolloverId)}/keep`,{method:"POST",body:JSON.stringify({freshContext})}); },
  agentWorkingCopyChange(agentId:string):Promise<AgentDto>{ return requestJson(`/api/agents/${encodeURIComponent(agentId)}/working-folder-change`); },
  updateAgent(agentId: string, patch: UpdateAgentRequest): Promise<AgentDto> {
    return requestJson<AgentDto>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch satisfies UpdateAgentRequest),
    });
  },
  updateAgentOrganization(agentId: string, organization: UpdateAgentOrganizationRequest): Promise<AgentDto> {
    return requestJson<AgentDto>(`/api/agents/${encodeURIComponent(agentId)}/manager`, {
      method: "PUT",
      body: JSON.stringify(organization satisfies UpdateAgentOrganizationRequest),
    });
  },
  previewAgentDeletion(projectId: string, request: AgentDeletionPreviewRequest): Promise<AgentDeletionPreviewDto> {
    return requestJson<AgentDeletionPreviewDto>(`/api/projects/${encodeURIComponent(projectId)}/agent-deletions/preview`, {
      method: "POST",
      body: JSON.stringify(request satisfies AgentDeletionPreviewRequest),
    });
  },
  commitAgentDeletion(projectId: string, request: CommitAgentDeletionRequest): Promise<CommitAgentDeletionResponse> {
    return requestJson<CommitAgentDeletionResponse>(`/api/projects/${encodeURIComponent(projectId)}/agent-deletions/commit`, {
      method: "POST",
      body: JSON.stringify(request satisfies CommitAgentDeletionRequest),
    });
  },
  getAgent(agentId: string, limit: number = AGENT_DETAIL_PAGE_SIZE, cursor?: string, focusId?: string, read?: RouteRead): Promise<AgentDetailDto> {
    return requestJson<AgentDetailDto>(`/api/agents/${encodeURIComponent(agentId)}${toQuery({ limit: String(limit), cursor, focusId })}`, read);
  },
  getAgentHistory(agentId: string, stream: AgentTelemetryStream, limit: number = AGENT_HISTORY_PAGE_SIZE, cursor?: string, focusId?: string): Promise<AgentTelemetryPageDto> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/history/${encodeURIComponent(stream)}${toQuery({ limit: String(limit), cursor, focusId })}`);
  },
  getChangedFileDetail(agentId: string, path: string): Promise<ChangedFileDetailDto> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/changed-file${toQuery({ path })}`);
  },
  getResponseFileReview(agentId: string, executionId: string): Promise<ResponseFileReviewDto> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/response-file-review/${encodeURIComponent(executionId)}`);
  },
  getActivityOutput(retrievalUrl: string, cursor?: string): Promise<AgentActivityOutputDto> {
    return requestJson(`${retrievalUrl}${toQuery({ cursor })}`);
  },
  getRunOutputText(retrievalUrl: string): Promise<RunOutputTextDto> {
    return requestJson(retrievalUrl);
  },
  listProjectArtifacts(projectId: string, limit: number = 100, cursor?: string): Promise<HistoryPageDto<ArtifactDto>> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/artifacts${toQuery({ limit: String(limit), cursor })}`);
  },
  getProjectArtifact(projectId: string, artifactId: string, reference?: { communicationEventId: string; conversationId: string }, signal?: AbortSignal): Promise<ArtifactDto> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}${toQuery(reference ?? {})}`, { signal });
  },
  listConversationArtifacts(projectId: string, conversationId: string, limit: number = 100, cursor?: string, q?: string): Promise<HistoryPageDto<ArtifactDto>> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/artifacts${toQuery({ conversationId, limit: String(limit), cursor, q })}`);
  },
  updateProjectArtifact(projectId: string, artifactId: string, input: { pinned?: boolean; visibility?: "project" | "published" }): Promise<ArtifactDto> {
    return requestJson<ArtifactDto>(`/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },
  exportAgent(agentId: string, mode: AgentExportMode, organization: boolean = false, workingFiles: string[] = [], wholeWorkingFolder = false, organizationWorkingFolders = false, reviewedUserData?: import('@ponderosa/core').ReviewedUserDataSelection,gitStorageBindings?:import('@ponderosa/core').GitStorageSelection[]): Promise<AgentPortablePackageDto> {
    return requestJson<AgentPortablePackageDto>(`/api/agents/${encodeURIComponent(agentId)}/export`,{method:'POST',body:JSON.stringify(agentExportSelection(mode,organization,workingFiles,wholeWorkingFolder,organizationWorkingFolders,reviewedUserData,gitStorageBindings))});
  },
  exportAgentText(agentId: string, mode: AgentExportMode, organization: boolean = false, workingFiles: string[] = [], wholeWorkingFolder = false, organizationWorkingFolders = false, reviewedUserData?: import('@ponderosa/core').ReviewedUserDataSelection,gitStorageBindings?:import('@ponderosa/core').GitStorageSelection[],omitMemory=false,onPrepared?:(result:PreparedPackageExport)=>void): Promise<string> {
    return requestAgentPackageText(`/api/agents/${encodeURIComponent(agentId)}/export`,agentExportSelection(mode,organization,workingFiles,wholeWorkingFolder,organizationWorkingFolders,reviewedUserData,gitStorageBindings,omitMemory),onPrepared);
  },
  downloadAgentPackage(agentId:string,filename:string,mode:AgentExportMode,organization=false,workingFiles:string[]=[],wholeWorkingFolder=false,organizationWorkingFolders=false,reviewedUserData?:import('@ponderosa/core').ReviewedUserDataSelection,gitStorageBindings?:import('@ponderosa/core').GitStorageSelection[],omitMemory=false):Promise<PreparedPackageExport | undefined>{
    return downloadPackageExport(`/api/agents/${encodeURIComponent(agentId)}/export`,agentExportSelection(mode,organization,workingFiles,wholeWorkingFolder,organizationWorkingFolders,reviewedUserData,gitStorageBindings,omitMemory),filename);
  },
  importAgents(projectId: string, request: ImportAgentPackageRequest, requestId = createClientId()): Promise<ImportAgentPackageResponse> {
    return requestJson<ImportAgentPackageResponse>(`/api/projects/${encodeURIComponent(projectId)}/import-agents`, {
      method: "POST",
      headers: { "idempotency-key": requestId },
      body: JSON.stringify(request satisfies ImportAgentPackageRequest),
    });
  },
  recoverAgentOutputRoles(projectId:string,operationId:string,reviewId?:string):Promise<import('@ponderosa/core').OutputRoleImportReviewDto|ImportAgentPackageResponse>{
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-role-finalizations/${encodeURIComponent(operationId)}`,{method:'POST',body:JSON.stringify(reviewId?{reviewId}:{})});
  },
  previewAgentOutputRoles(projectId:string,packageBlob:Blob,metadata:Omit<ImportAgentPackageRequest,'package'>):Promise<import('@ponderosa/core').OutputRoleImportReviewDto>{
    const body=new Blob([`${JSON.stringify(metadata)}\n`,packageBlob],{type:'application/vnd.ponderosa.agent-import'});
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-role-preview`,{method:'POST',headers:{'content-type':body.type},body});
  },
  previewAgentAccess(projectId:string,packageBlob:Blob,metadata:Omit<ImportAgentPackageRequest,'package'>):Promise<import('@ponderosa/core').AgentAccessImportReviewDto>{
    const body=new Blob([`${JSON.stringify(metadata)}\n`,packageBlob],{type:'application/vnd.ponderosa.agent-import'});
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-access-preview`,{method:'POST',headers:{'content-type':body.type},body});
  },
  importAgentPackageBlob(
    projectId: string,
    packageBlob: Blob,
    metadata: Omit<ImportAgentPackageRequest, "package">,
    requestId = createClientId(),
  ): Promise<ImportAgentPackageResponse> {
    const body = new Blob(
      [`${JSON.stringify(metadata)}\n`, packageBlob],
      { type: "application/vnd.ponderosa.agent-import" },
    );
    return requestJson<ImportAgentPackageResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/import-agent-package`,
      {
        method: "POST",
        headers: { "content-type": body.type, "idempotency-key": requestId },
        body,
      },
    );
  },
  startAgentPackageImport(
    projectId: string,
    packageBlob: Blob,
    metadata: Omit<ImportAgentPackageRequest, "package">,
    requestId: string,
    fingerprint?: string,
  ): Promise<AgentImportOperationDto> {
    const body = new Blob(
      [`${JSON.stringify(metadata)}\n`, packageBlob],
      { type: "application/vnd.ponderosa.agent-import" },
    );
    return requestJson<AgentImportOperationDto>(
      `/api/projects/${encodeURIComponent(projectId)}/agent-import-operations`,
      {
        method: "POST",
        headers: {
          "content-type": body.type,
          "idempotency-key": requestId,
          ...(fingerprint?{"x-ponderosa-agent-package-fingerprint":fingerprint}:{}),
        },
        body,
      },
    );
  },
  getAgentImportOperationByRequest(projectId:string,conversationId:string,requestId:string):Promise<AgentImportOperationDto>{
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-import-operations/by-request/${encodeURIComponent(requestId)}?conversationId=${encodeURIComponent(conversationId)}`);
  },
  retireHeldAgentImport(projectId:string,conversationId:string,requestId:string,operationId:string):Promise<unknown>{
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agent-import-operations/by-request/${encodeURIComponent(requestId)}/retire`,{
      method:'POST',body:JSON.stringify({conversationId,operationId}),
    });
  },
  getAgentImportOperation(projectId: string, operationId: string): Promise<AgentImportOperationDto> {
    return requestJson<AgentImportOperationDto>(
      `/api/projects/${encodeURIComponent(projectId)}/agent-import-operations/${encodeURIComponent(operationId)}`,
    );
  },
  copyAgent(
    projectId: string,
    request: CopyAgentPackageRequest,
    requestId = createClientId(),
  ): Promise<ImportAgentPackageResponse> {
    return requestJson<ImportAgentPackageResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/copy-agent`,
      {
        method: "POST",
        headers: { "idempotency-key": requestId },
        body: JSON.stringify(request satisfies CopyAgentPackageRequest),
      },
    );
  },
  listEngines(): Promise<EngineDto[]> {
    return requestJson<EngineDto[]>("/api/engines");
  },
  getHealth(): Promise<HealthDto> {
    return requestJson<HealthDto>("/api/health");
  },
  getReadiness(): Promise<ReadinessDto> {
    return requestJson<ReadinessDto>("/api/diagnostics/ready", undefined, [503]);
  },
  updateEngine(engineId: string, request: { enabled: boolean }): Promise<EngineDto> {
    return requestJson<EngineDto>(`/api/engines/${encodeURIComponent(engineId)}`, { method: "PATCH", body: JSON.stringify(request) });
  },
  recheckEngine(engineId: string): Promise<EngineDto> {
    return requestJson<EngineDto>(`/api/engines/${encodeURIComponent(engineId)}/recheck`, { method: "POST" });
  },
  getEngineModels(projectId: string, engineId: string, refresh = false): Promise<ProjectEngineModelCatalogDto> {
    return requestJson<ProjectEngineModelCatalogDto>(
      `/api/projects/${encodeURIComponent(projectId)}/engine-models/${encodeURIComponent(engineId)}${toQuery(refresh ? { refresh: true } : {})}`,
    );
  },
  validateEngineModel(projectId: string, engineId: string, modelId: string): Promise<EngineModelValidationDto> {
    return requestJson<EngineModelValidationDto>(
      `/api/projects/${encodeURIComponent(projectId)}/engine-models/${encodeURIComponent(engineId)}/validate`,
      { method: "POST", body: JSON.stringify({ modelId }) },
    );
  },
  getEngineCapabilities(projectId: string, context?: { engineId?: string; model?: string; agentId?: string; refresh?: boolean }): Promise<ProjectEngineCapabilitiesDto[]> {
    return requestJson<ProjectEngineCapabilitiesDto[]>(
      `/api/projects/${encodeURIComponent(projectId)}/engine-capabilities${toQuery(context ?? {})}`,
    );
  },
  getFiles(projectId: string, path?: string): Promise<FilesResponse> {
    return requestJson<FilesResponse>(`/api/files${toQuery({ projectId, path })}`);
  },
  getConversationFiles(conversationId: string, path?: string): Promise<FilesResponse> {
    return requestJson<FilesResponse>(`/api/conversations/${encodeURIComponent(conversationId)}/files${toQuery({ path })}`);
  },
  getWorkspaceStatus(agentId: string): Promise<WorkspaceStatusDto> {
    return requestJson<WorkspaceStatusDto>(`/api/agents/${encodeURIComponent(agentId)}/workspace`);
  },
  getWorkspaceFile(agentId: string, path: string): Promise<WorkspaceFileReviewDto> {
    return requestJson<WorkspaceFileReviewDto>(
      `/api/agents/${encodeURIComponent(agentId)}/workspace/file${toQuery({ path })}`,
    );
  },
  getWorkspaceFileView(projectId: string, path: string, agentId?: string, conversationId?: string): Promise<WorkspaceFileViewDto> {
    return requestJson<WorkspaceFileViewDto>(
      `/api/projects/${encodeURIComponent(projectId)}/workspace-files/view-info${toQuery({ path, agentId, conversationId })}`,
    );
  },
  getArtifact(agentId: string, artifactId: string): Promise<ArtifactContentDto> {
    return requestJson<ArtifactContentDto>(
      `/api/agents/${encodeURIComponent(agentId)}/artifacts/${encodeURIComponent(artifactId)}`,
    );
  },
  getCommunicationDocument(previewUrl: string): Promise<CommunicationDocumentContentDto> {
    return requestJson(previewUrl);
  },
  sendMessage(agentId: string, request: SendMessageRequest): Promise<SendMessageResponse> {
    return requestJson<SendMessageResponse>(`/api/agents/${encodeURIComponent(agentId)}/messages`, {
      method: "POST",
      body: JSON.stringify(request satisfies SendMessageRequest),
    });
  },
  uploadAttachment(agentId: string, file: File): Promise<AssetDto> {
    const upload = attachmentUpload(file);
    return retryContendedAttachmentUpload(() => requestJson<AssetDto>(`/api/agents/${encodeURIComponent(agentId)}/attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/x-ponderosa-attachment",
        ...upload.headers,
        "x-ponderosa-filename": encodeURIComponent(file.name),
      },
      body: upload.body,
    }));
  },
  uploadConversationAttachment(conversationId: string, file: File, uploadKey?: string): Promise<AssetDto> {
    const upload = attachmentUpload(file);
    return retryContendedAttachmentUpload(() => requestJson<AssetDto>(`/api/conversations/${encodeURIComponent(conversationId)}/attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/x-ponderosa-attachment",
        ...upload.headers,
        "x-ponderosa-filename": encodeURIComponent(file.name),
        ...(uploadKey ? { "idempotency-key": uploadKey } : {}),
      },
      body: upload.body,
    }));
  },
  async deleteConversationAttachment(conversationId: string, attachmentId: string): Promise<void> {
    await requestJson<void>(
      `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  },
  async deleteAttachment(agentId: string, attachmentId: string): Promise<void> {
    await requestJson<void>(
      `/api/agents/${encodeURIComponent(agentId)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  },
  cancelRun(agentId: string, request: CancelAgentRunRequest): Promise<CancelAgentRunResponse> {
    return requestJson<CancelAgentRunResponse>(`/api/agents/${encodeURIComponent(agentId)}/cancel`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  controlRun(agentId: string, action:'pause'|'resume', request:{targetRunId?:string;pauseId?:string;idempotencyKey:string}): Promise<{accepted:true;pauseId?:string}> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/${action}`,{method:'POST',body:JSON.stringify(request)});
  },
  compactSession(agentId: string): Promise<{ compacted: boolean }> {
    return requestJson<{ compacted: boolean }>(`/api/agents/${encodeURIComponent(agentId)}/compact`, { method: "POST" });
  },
  invokeProviderCommand(agentId: string, request: { name: string; argumentsText?: string }): Promise<{ invoked: true; name: string; catalogVersion?: string; message?: string; outcome?: "completed" | "failed" | "outcome_unknown"; goal?: import("@ponderosa/core").NativeGoalSnapshot | null; goalCleared?: boolean; usage?: ProviderUsageStateDto }> {
    return requestJson(`/api/agents/${encodeURIComponent(agentId)}/provider-commands`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  invokeProjectProviderCommand(projectId: string, request: { engineId: string; model?: string; effort?: string; name: string; argumentsText?: string }): Promise<{ invoked: true; name: string; catalogVersion?: string; message?: string; usage?: ProviderUsageStateDto }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/provider-commands`, {
      method: "POST",
      body: JSON.stringify(request),
    });
  },
  getBrowserSession(projectId: string, agentId: string, runId: string): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId));
  },
  listActiveBrowserSessions(projectId: string, conversationId?: string): Promise<BrowserSessionDto[]> {
    return requestJson<BrowserSessionDto[]>(
      `/api/projects/${encodeURIComponent(projectId)}/browser-sessions${toQuery({ conversationId })}`,
    );
  },
  listBrowserProfiles(projectId: string): Promise<BrowserProfileDto[]> {
    return requestJson<BrowserProfileDto[]>(`/api/projects/${encodeURIComponent(projectId)}/browser-profiles`);
  },
  createBrowserProfile(projectId: string, request: CreateBrowserProfileRequest): Promise<BrowserProfileDto> {
    return requestJson<BrowserProfileDto>(`/api/projects/${encodeURIComponent(projectId)}/browser-profiles`, {
      method: "POST", body: JSON.stringify(request),
    });
  },
  updateBrowserProfile(projectId: string, profileId: string, request: UpdateBrowserProfileRequest): Promise<BrowserProfileDto> {
    return requestJson<BrowserProfileDto>(`/api/projects/${encodeURIComponent(projectId)}/browser-profiles/${encodeURIComponent(profileId)}`, {
      method: "PUT", body: JSON.stringify(request),
    });
  },
  async deleteBrowserProfile(projectId: string, profileId: string): Promise<void> {
    await requestJson<void>(`/api/projects/${encodeURIComponent(projectId)}/browser-profiles/${encodeURIComponent(profileId)}`, { method: "DELETE" });
  },
  getBrowserAgentPreference(projectId: string, agentId: string): Promise<BrowserAgentPreferenceDto> {
    return requestJson<BrowserAgentPreferenceDto>(`/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/browser-preference`);
  },
  updateBrowserAgentPreference(projectId: string, agentId: string, request: UpdateBrowserAgentPreferenceRequest): Promise<BrowserAgentPreferenceDto> {
    return requestJson<BrowserAgentPreferenceDto>(`/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/browser-preference`, {
      method: "PUT", body: JSON.stringify(request),
    });
  },
  openBrowserSession(projectId: string, agentId: string, runId: string): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId), { method: "POST" });
  },
  reconnectBrowserSession(projectId: string, agentId: string, runId: string): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(`${browserPath(projectId, agentId, runId)}/reconnect`, { method: "POST" });
  },
  closeBrowserSession(projectId: string, agentId: string, runId: string): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId), { method: "DELETE" });
  },
  activateBrowserPage(projectId: string, agentId: string, runId: string, pageId: string, expectedControlEpoch: number): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId) + "/pages/" + encodeURIComponent(pageId) + "/active", {
      method: "PUT", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  closeBrowserPage(projectId: string, agentId: string, runId: string, pageId: string, expectedControlEpoch: number): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId) + "/pages/" + encodeURIComponent(pageId), {
      method: "DELETE", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  uploadBrowserArtifact(projectId: string, agentId: string, runId: string, artifactId: string, selector: string | undefined, expectedControlEpoch: number): Promise<BrowserUploadResponseDto> {
    return requestJson<BrowserUploadResponseDto>(browserPath(projectId, agentId, runId) + "/upload", {
      method: "POST", body: JSON.stringify({ artifactId, selector, expectedControlEpoch }),
    });
  },
  cancelBrowserFileChooser(projectId: string, agentId: string, runId: string, expectedControlEpoch: number): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(browserPath(projectId, agentId, runId) + "/file-chooser", {
      method: "DELETE", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  setBrowserControl(projectId: string, agentId: string, runId: string, request: BrowserControlRequest): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(`${browserPath(projectId, agentId, runId)}/control`, {
      method: "PUT", body: JSON.stringify(request satisfies BrowserControlRequest),
    });
  },
  sendBrowserInput(projectId: string, agentId: string, runId: string, request: BrowserOperatorInputRequest): Promise<BrowserSessionDto> {
    return requestJson<BrowserSessionDto>(`${browserPath(projectId, agentId, runId)}/input`, {
      method: "POST", body: JSON.stringify(request satisfies BrowserOperatorInputRequest),
    });
  },
  async getBrowserFrame(projectId: string, agentId: string, runId: string, pageId?: string, signal?: AbortSignal): Promise<{ blob: Blob; revision: number; metadata?: BrowserFrameMetadata }> {
    await waitForBackgroundCooldown(signal);
    const response = await fetch(productApiPath(`${browserPath(projectId, agentId, runId)}/frame${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ""}`), { cache: "no-store", signal });
    if (response.status === 429) noteBackgroundRateLimit(response.headers.get("retry-after"));
    if (!response.ok) throw new ApiRequestError(response.status, `${response.status} ${response.statusText}`);
    return { blob: await response.blob(), revision: Number(response.headers.get("x-ponderosa-browser-revision") ?? 0), metadata: JSON.parse(response.headers.get("x-ponderosa-browser-frame") ?? "null") ?? undefined };
  },
  getProjectBrowser(projectId: string): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser`);
  },
  getChatBrowserPreferences(projectId: string): Promise<{ rememberSignIns: boolean }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/browser/preferences`);
  },
  getSavedBrowser(): Promise<{ browser: import("@ponderosa/core").SavedBrowserDto | null }> {
    return requestJson("/api/saved-browser");
  },
  getAgentBrowserLocation(projectId: string, agentId: string): Promise<{ kind: "saved" | "chat" | "run" | "none"; conversationId?: string; runId?: string; status?: string }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/browser-location`);
  },
  getSavedBrowserAccess(projectId: string): Promise<{ agentIds: string[] }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/saved-browser-access`);
  },
  setSavedBrowserAccess(projectId: string, agentId: string, allowed: boolean): Promise<{ agentIds: string[] }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/saved-browser-access/${encodeURIComponent(agentId)}`, {
      method: "PUT", body: JSON.stringify({ allowed }),
    });
  },
  promoteBrowser(projectId: string, sessionId: string, expectedControlEpoch: number): Promise<ProjectBrowserSessionDto> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/browser/promote`, {
      method: "POST", body: JSON.stringify({ sessionId, expectedControlEpoch, confirmInstanceSharing: true }),
    });
  },
  hostedBrowserControl(projectId: string, action: "open" | "pause" | "resume" | "connect", sessionId?: string, expectedControlEpoch?: number): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser/manual`, {
      method: "POST", body: JSON.stringify({ action, sessionId, expectedControlEpoch }),
    });
  },
  resizeHostedDisplay(projectId: string, sessionId: string, expectedControlEpoch: number, width: number, height: number): Promise<{ ok: boolean }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/browser/manual`, { method: "POST", body: JSON.stringify({ action: "resize", sessionId, expectedControlEpoch, width, height }) });
  },
  hostedBrowserTicket(projectId: string, sessionId: string, expectedControlEpoch: number): Promise<{ path: string; protocol: string }> {
    return requestJson<{ path: string; protocol: string }>(`/api/projects/${encodeURIComponent(projectId)}/browser/manual`, {
      method: "POST", body: JSON.stringify({ action: "ticket", sessionId, expectedControlEpoch }),
    });
  },
  openProjectBrowser(projectId: string, url?: string, rememberSignIns?: boolean): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser`, {
      method: "POST", body: JSON.stringify({ url, rememberSignIns }),
    });
  },
  navigateProjectBrowser(projectId: string, url: string): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser/navigate`, {
      method: "POST", body: JSON.stringify({ url }),
    });
  },
  reconnectProjectBrowser(projectId: string): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser/reconnect`, { method: "POST" });
  },
  closeProjectBrowser(projectId: string): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser`, { method: "DELETE" });
  },
  activateProjectBrowserPage(projectId: string, pageId: string, expectedControlEpoch: number): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>("/api/projects/" + encodeURIComponent(projectId) + "/browser/pages/" + encodeURIComponent(pageId) + "/active", {
      method: "PUT", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  closeProjectBrowserPage(projectId: string, pageId: string, expectedControlEpoch: number): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>("/api/projects/" + encodeURIComponent(projectId) + "/browser/pages/" + encodeURIComponent(pageId), {
      method: "DELETE", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  uploadProjectBrowserArtifact(projectId: string, artifactId: string, selector: string | undefined, expectedControlEpoch: number): Promise<BrowserUploadResponseDto> {
    return requestJson<BrowserUploadResponseDto>("/api/projects/" + encodeURIComponent(projectId) + "/browser/upload", {
      method: "POST", body: JSON.stringify({ artifactId, selector, expectedControlEpoch }),
    });
  },
  cancelProjectBrowserFileChooser(projectId: string, expectedControlEpoch: number): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>("/api/projects/" + encodeURIComponent(projectId) + "/browser/file-chooser", {
      method: "DELETE", body: JSON.stringify({ expectedControlEpoch }),
    });
  },
  setProjectBrowserControl(projectId: string, request: ProjectBrowserControlRequest): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser/control`, {
      method: "PUT", body: JSON.stringify(request satisfies ProjectBrowserControlRequest),
    });
  },
  sendProjectBrowserInput(projectId: string, request: BrowserOperatorInputRequest): Promise<ProjectBrowserSessionDto> {
    return requestJson<ProjectBrowserSessionDto>(`/api/projects/${encodeURIComponent(projectId)}/browser/input`, {
      method: "POST", body: JSON.stringify(request satisfies BrowserOperatorInputRequest),
    });
  },
  newBrowserPage(projectId: string, expectedControlEpoch: number, agentId?: string, runId?: string): Promise<BrowserSessionDto | ProjectBrowserSessionDto> {
    const base = agentId && runId ? browserPath(projectId, agentId, runId) : `/api/projects/${encodeURIComponent(projectId)}/browser`;
    return requestJson(`${base}/pages`, { method: "POST", body: JSON.stringify({ expectedControlEpoch }) });
  },
  getLocalBrowserPairing(projectId: string): Promise<{ enabled: boolean; desktop?: "macos"; wholeChrome?: boolean }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/local-browser/pair`);
  },
  pairLocalBrowser(projectId: string, mode?: "chrome"): Promise<LocalBrowserPairingDto> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/local-browser/pair`, { method: "POST", body: JSON.stringify({ mode }) });
  },
  listLocalBrowsers(projectId: string): Promise<LocalBrowserConnectionDto[]> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/local-browser`);
  },
  connectLocalBrowser(projectId: string, id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/projects/${encodeURIComponent(projectId)}/local-browser/${encodeURIComponent(id)}/connect`, { method: "POST" });
  },
  navigateAgentBrowser(projectId: string, agentId: string, runId: string, url: string): Promise<BrowserSessionDto> {
    return requestJson(`${browserPath(projectId, agentId, runId)}/navigate`, { method: "POST", body: JSON.stringify({ url }) });
  },
  resizeBrowserViewport(projectId: string, pageId: string, size: BrowserViewportSize, expectedControlEpoch: number, agentId?: string, runId?: string): Promise<{ ok: boolean }> {
    const base = agentId && runId ? browserPath(projectId, agentId, runId) : `/api/projects/${encodeURIComponent(projectId)}/browser`;
    return requestJson(`${base}/pages/${encodeURIComponent(pageId)}/viewport`, { method: "PUT", body: JSON.stringify({ ...size, expectedControlEpoch }) });
  },
  async getProjectBrowserFrame(projectId: string, pageId?: string, signal?: AbortSignal): Promise<{ blob: Blob; revision: number; metadata?: BrowserFrameMetadata }> {
    await waitForBackgroundCooldown(signal);
    const response = await fetch(productApiPath(`/api/projects/${encodeURIComponent(projectId)}/browser/frame${pageId ? `?pageId=${encodeURIComponent(pageId)}` : ""}`), { cache: "no-store", signal });
    if (response.status === 429) noteBackgroundRateLimit(response.headers.get("retry-after"));
    if (!response.ok) throw new ApiRequestError(response.status, `${response.status} ${response.statusText}`);
    return { blob: await response.blob(), revision: Number(response.headers.get("x-ponderosa-browser-revision") ?? 0), metadata: JSON.parse(response.headers.get("x-ponderosa-browser-frame") ?? "null") ?? undefined };
  },
  subscribeAgent(agentId: string, lastSeenSeq: number | undefined, handlers: StreamHandlers): StreamSubscription {
    let cursor = lastSeenSeq;
    return createResilientEventSource({
      probeRateLimit: probeStreamRateLimit,
      reconnectCooldownMs: backgroundCooldownRemaining,
      createSource: () => new EventSource(productApiPath(`/api/agents/${encodeURIComponent(agentId)}/stream${toQuery({
        lastEventId: cursor,
      })}`)),
      onOpen: () => handlers.onOpen?.(),
      onError: (event) => handlers.onError?.(event),
      configure(source, isCurrent) {
        source.addEventListener("message", (event) => {
          if (!isCurrent()) return;
          const envelope = JSON.parse(event.data as string) as SseEventEnvelope;
          cursor = Math.max(cursor ?? 0, envelope.seq);
          handlers.onEvent(envelope);
        });
        source.addEventListener("agent_status", (event) => {
          if (!isCurrent()) return;
          const status = JSON.parse(event.data as string) as AgentStreamStatusDto;
          if (status.snapshot) cursor = status.cursor;
          else if (status.reset) cursor = 0;
          handlers.onStatus?.(status);
        });
      },
    });
  },
  subscribeWorkspace(lastSeenId: number | undefined, handlers: WorkspaceStreamHandlers): StreamSubscription {
    let cursor = lastSeenId;
    const activityPath = productApiPath("/api/workspace/directory/activity");
    const streamPath = productApiPath("/api/workspace/stream");
    const clearActivityScope = () => setActivitySharingScope(activityPath);
    const subscription = createResilientEventSource({
      probeRateLimit: probeStreamRateLimit,
      reconnectCooldownMs: backgroundCooldownRemaining,
      createSource: () => new EventSource(`${streamPath}${toQuery({ lastEventId: cursor })}`),
      onOpen: () => handlers.onOpen?.(),
      onError: (event) => { clearActivityScope(); handlers.onError?.(event); },
      configure(source, isCurrent) {
        source.addEventListener("message", (event) => {
          if (!isCurrent()) return;
          const envelope = JSON.parse(event.data as string) as WorkspaceEventEnvelope;
          cursor = Math.max(cursor ?? 0, envelope.id);
          handlers.onEvent(envelope);
        });
        source.addEventListener("workspace_cursor", (event) => {
          if (!isCurrent()) return;
          const through = Number(event.lastEventId);
          if (!Number.isSafeInteger(through) || through <= (cursor ?? 0)) return;
          cursor = through;
          handlers.onCursor?.(through);
        });
        source.addEventListener("workspace_status", (event) => {
          if (!isCurrent()) return;
          const status = JSON.parse(event.data as string) as WorkspaceStreamStatusDto;
          setActivitySharingScope(activityPath, status.shareWorkspaceActivity === true ? status.instanceId : undefined);
          if (status.snapshot) cursor = status.cursor;
          else if (status.reset) cursor = 0;
          handlers.onStatus?.(status);
        });
      },
    });
    return { close() { clearActivityScope(); subscription.close(); } };
  },
};
