import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { AgentHealthProjectionDto, BranchContextDto, ChatFolderDto, WorkspaceNotificationProjectionDto, WorkspacePreferencesDto } from "@ponderosa/core";
import { currentAgentHealthProjection } from "../agentHealthEvidence";
import { useSyncExternalStore } from "react";
import { api } from "../api";
import { requestJson } from "../api/real";
import { AGENT_DETAIL_PAGE_SIZE } from "../agentHistoryPagination";
import { queryKeys } from "../queryKeys";
import { WorkspacePreferencesWriter } from "../workspacePreferencesWriter";
import {changedWorkspaceDirectoryKinds} from '../resourcePreferences';
import { useWorkspaceConnection } from "../components/WorkspaceConnectionContext";
import { shouldRetryQuery, queryRetryDelay } from "../api/queryRetry";

const workspacePreferenceWriters = new WeakMap<QueryClient, WorkspacePreferencesWriter>();

/** Product shells share the canonical preference queue and conflict rebase. */
export function useWorkspacePreferencesWriter():WorkspacePreferencesWriter {
  const client=useQueryClient();
  let writer=workspacePreferenceWriters.get(client);
  if(!writer){
    writer=new WorkspacePreferencesWriter({read:()=>client.getQueryData(queryKeys.workspacePreferences.all),publish:value=>client.setQueryData(queryKeys.workspacePreferences.all,value),write:patch=>api.updateWorkspacePreferences(patch),refresh:()=>api.getWorkspacePreferences(),onSuccess:(previous,value,patch)=>{
      for(const kind of changedWorkspaceDirectoryKinds(previous,value))void client.invalidateQueries({queryKey:queryKeys.workspaceDirectory.kind(kind)});
      void client.invalidateQueries({queryKey:['branches']});
      if(patch.starredResourceIds!==undefined||patch.starredProjectIds!==undefined)void client.invalidateQueries({queryKey:queryKeys.workspaceResourceRecency.all});
      if(patch.claudeModelOptions!==undefined){void client.invalidateQueries({queryKey:queryKeys.engines.all});void client.invalidateQueries({queryKey:['engine-models']});}
    }});
    workspacePreferenceWriters.set(client,writer);
  }
  return writer;
}

export function useProjects() {
  return useQuery({
    queryKey: queryKeys.projects.all,
    queryFn: () => api.listProjects(),
  });
}

export function useRoutedProject(projectId: string | undefined, options?: { enabled?: boolean; retry?: false }) {
  const client = useQueryClient();
  const key = queryKeys.projects.detail(projectId);
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.getProject(projectId!, {
      signal, foreground: client.getQueryData(key) === undefined,
    }),
    ...options,
    enabled: Boolean(projectId) && options?.enabled !== false,
  });
}

export function useWorkspacePreferences(writer?: WorkspacePreferencesWriter, foregroundFirstRead = false) {
  const queryClient = useQueryClient();
  if (writer) workspacePreferenceWriters.set(queryClient, writer);
  return useQuery<WorkspacePreferencesDto>({
    queryKey: queryKeys.workspacePreferences.all,
    refetchInterval: query => query.state.data?.pocketVoiceStatus?.state === "checking" ? 1_500 : false,
    queryFn: context => {
      const activeWriter = workspacePreferenceWriters.get(queryClient);
      const read = () => foregroundFirstRead && queryClient.getQueryData(queryKeys.workspacePreferences.all) === undefined
        ? api.getWorkspacePreferences({ signal: context.signal, foreground: true })
        : api.getWorkspacePreferences();
      return activeWriter ? activeWriter.fetchCanonical(read) : read();
    },
  });
}

interface NotificationFetchRevisionStore {
  getSnapshot(): number;
  subscribe(listener: () => void): () => void;
}

const notificationFetchRevisionStores = new WeakMap<QueryClient, NotificationFetchRevisionStore>();

function notificationFetchRevisionStore(queryClient: QueryClient): NotificationFetchRevisionStore {
  const existing = notificationFetchRevisionStores.get(queryClient);
  if (existing) return existing;
  let revision = 0;
  const listeners = new Set<() => void>();
  queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      event.action.manual ||
      event.query.queryKey.length !== queryKeys.notifications.all.length ||
      event.query.queryKey.some((part: unknown, index: number) => part !== queryKeys.notifications.all[index])
    ) return;
    revision += 1;
    listeners.forEach((listener) => listener());
  });
  const store = {
    getSnapshot: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  notificationFetchRevisionStores.set(queryClient, store);
  return store;
}

export function useNotifications(refetchInterval: number | false = false) {
  const queryClient = useQueryClient();
  const revisionStore = notificationFetchRevisionStore(queryClient);
  const successfulFetchRevision = useSyncExternalStore(
    revisionStore.subscribe,
    revisionStore.getSnapshot,
    revisionStore.getSnapshot,
  );
  const query = useQuery({ queryKey: queryKeys.notifications.all, queryFn: () => api.listNotifications(), refetchInterval });
  return {
    ...query,
    successfulFetchRevision,
    getSuccessfulFetchRevision: revisionStore.getSnapshot,
  };
}

const NOTIFICATION_PROJECTION_SCOPE_BATCH_SIZE = 200;

function scopeBatches(ids: readonly string[]): string[][] {
  const batches: string[][] = [];
  for (let index = 0; index < ids.length; index += NOTIFICATION_PROJECTION_SCOPE_BATCH_SIZE) {
    batches.push(ids.slice(index, index + NOTIFICATION_PROJECTION_SCOPE_BATCH_SIZE));
  }
  return batches;
}

/** Fetch exact notification counts in resource-bounded batches. Each response
 * contains only scalar summaries for requested scopes, never notification rows. */
export function useNotificationProjection(
  projectIds: readonly string[],
  conversationIds: readonly string[],
  chatFolders: ReadonlyArray<Pick<ChatFolderDto, "id" | "conversationIds">> = [],
  enabled = true,
  branchIds: readonly string[] = [],
) {
  const normalizedBranchIds = [...new Set(branchIds)].sort();
  const normalizedProjectIds = [...new Set(projectIds)].sort();
  const normalizedFolders = chatFolders.map(folder => ({ id: folder.id, conversationIds: [...new Set(folder.conversationIds)].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const grouped = new Set(normalizedFolders.flatMap(folder => folder.conversationIds));
  const normalizedConversationIds = [...new Set(conversationIds)].filter(id => !grouped.has(id)).sort();
  return useQuery({
    enabled,
    queryKey: queryKeys.notifications.projection(
      normalizedProjectIds,
      normalizedConversationIds,
      normalizedBranchIds.length ? JSON.stringify({folders:normalizedFolders,branchIds:normalizedBranchIds}) : JSON.stringify(normalizedFolders),
    ),
    queryFn: async ({ signal }): Promise<WorkspaceNotificationProjectionDto> => {
      const projectBatches = scopeBatches(normalizedProjectIds);
      const conversationBatches = scopeBatches(normalizedConversationIds);
      const branchBatches = scopeBatches(normalizedBranchIds);
      // Preferences already cap folder membership at 10,000 IDs overall.
      const folderBatches = Array.from({ length: Math.ceil(normalizedFolders.length / 200) }, (_, index) => normalizedFolders.slice(index * 200, (index + 1) * 200));
      const requestCount = Math.max(projectBatches.length, conversationBatches.length, folderBatches.length, branchBatches.length, 1);
      const pages: WorkspaceNotificationProjectionDto[] = new Array(requestCount);
      let next = 0;
      let failed = false;
      const worker = async () => {
        while (!failed && !signal.aborted && next < requestCount) {
          const index = next++;
          try {
            pages[index] = await api.getNotificationProjection({
              projectIds: projectBatches[index] ?? [],
              conversationIds: conversationBatches[index] ?? [],
              ...(branchBatches[index]?.length ? {branchIds:branchBatches[index]} : {}),
              ...(folderBatches[index]?.length ? { chatFolders: folderBatches[index] } : {}),
            }, signal);
          } catch (error) { failed = true; throw error; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(requestCount, 2) }, worker));
      signal.throwIfAborted();
      const first = pages[0]!;
      return {
        workspace: first.workspace,
        inbox: first.inbox,
        projects: Object.assign({}, ...pages.map(page => page.projects)),
        conversations: Object.assign({}, ...pages.map(page => page.conversations)),
        branches: Object.assign({}, ...pages.map(page => page.branches??{})),
        chatFolders: Object.fromEntries(pages.flatMap(page => Object.entries(page.chatFolders ?? {}))),
      };
    },
  });
}

export function useInbox(limit = 50) {
  return useQuery({
    queryKey: queryKeys.inbox(limit),
    queryFn: () => api.getInbox(limit),
  });
}

export function useConversations(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.conversations.project(projectId),
    queryFn: () => api.listConversations(projectId ?? ""),
    enabled: Boolean(projectId) && enabled,
  });
}

export function agentHealthRead(projectId: string | undefined, client: QueryClient) {
  const queryKey = queryKeys.agents.health(projectId);
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const next = await api.getAgentHealth(projectId ?? "", AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      signal.throwIfAborted();
      return currentAgentHealthProjection(projectId ?? "", client.getQueryData<AgentHealthProjectionDto>(queryKey), next);
    },
  };
}

export function useAgentHealth(projectId: string | undefined, enabled = true) {
  const connected = useWorkspaceConnection().status === "live";
  const client = useQueryClient();
  return useQuery({
    ...agentHealthRead(projectId, client),
    enabled: Boolean(projectId) && enabled,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: (query) => {
      if (connected) return 60_000;
      const agents = query.state.data?.agents ?? [];
      return agents.some((agent) => agent.status === "running" || agent.status === "preparing" || agent.status === "waiting" || agent.status === "compacting")
        ? 5_000 : 30_000;
    },
  });
}

export function useConversation(conversationId: string | undefined, limit = 100, poll = true) {
  const client = useQueryClient();
  const connected = useWorkspaceConnection().status === "live";
  const key = queryKeys.conversations.detail(conversationId, limit);
  return useQuery({
    queryKey: key,
    queryFn: ({signal}) => api.getConversation(conversationId ?? "", limit, undefined, undefined, {
      signal,
      foreground: client.getQueryData(key) === undefined,
    }),
    enabled: Boolean(conversationId),
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    // SSE remains the prompt path. A mounted-Chat fallback keeps a missed
    // delivery/reply event from leaving the visible timeline stale. Only a
    // recently active Chat uses the five-second cadence; old receipts cannot
    // hold every open tab on that cadence forever.
    refetchInterval: query => {
      if (!poll) return false;
      if (connected) return 60_000;
      const messages = query.state.data?.messages ?? [];
      const newest = messages.at(-1);
      const recent = newest && Date.now() - Date.parse(newest.createdAt) < 120_000;
      return recent ? 5_000 : 15_000;
    },
  });
}

export function useCollaborationView(conversationId: string | undefined, limit = 100, enabled = true) {
  return useQuery({
    queryKey: queryKeys.collaboration(conversationId, limit),
    queryFn: ({ signal }) => api.getCollaborationView(conversationId ?? "", limit, undefined, undefined, undefined,
      AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
    enabled: Boolean(conversationId) && enabled,
  });
}

export function useAgents(projectId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.agents.project(projectId),
    queryFn: () => api.listAgents(projectId ?? ""),
    enabled: Boolean(projectId) && enabled,
    // The query follows every server page so no first-page snapshot becomes
    // authoritative. Agent health provides the high-frequency live status path.
    refetchInterval: 30_000,
  });
}
export function useAgentPresets(projectId: string | undefined) {
  return useQuery({ queryKey: queryKeys.agents.presets(projectId), queryFn: () => api.listAgentPresets(projectId ?? ""), enabled: Boolean(projectId) });
}

export function useAgent(
  agentId: string | undefined,
  limit = AGENT_DETAIL_PAGE_SIZE,
  reconcileTranscript = false,
) {
  const client = useQueryClient();
  const key = queryKeys.agents.detail(agentId, limit);
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.getAgent(agentId ?? "", limit, undefined, undefined, {
      signal, foreground: client.getQueryData(key) === undefined,
    }),
    enabled: Boolean(agentId),
    // An open SSE connection can still miss the event that invalidates the transcript.
    refetchInterval: query => {
      if (!reconcileTranscript) return false;
      const newest = query.state.data?.messages.at(-1);
      return newest && Date.now() - Date.parse(newest.createdAt) < 120_000 ? 5_000 : 15_000;
    },
  });
}

/** Bounded, exact reads used to authorize a route independently of navigation lists. */
export function useRoutedAgent(agentId: string | undefined, checkAccess = false) {
  const client = useQueryClient();
  const key = queryKeys.agents.detail(agentId, 1);
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.getAgent(agentId!, 1, undefined, undefined, {
      signal, foreground: client.getQueryData(key) === undefined,
    }),
    enabled: Boolean(agentId),
    retry: false,
    refetchInterval: checkAccess ? 5000 : false,
  });
}

export function useBranchChatOwner(chatId: string | undefined) {
  const client = useQueryClient();
  const key = ['branch-chat-owner', chatId];
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => requestJson<BranchContextDto>(`/api/branches/contexts/${encodeURIComponent(chatId!)}`, {
      signal, foreground: client.getQueryData(key) === undefined,
    }),
    enabled: Boolean(chatId),
    retry: false,
    refetchInterval: 5000,
  });
}

export function useEngines() {
  return useQuery({
    queryKey: queryKeys.engines.all,
    queryFn: () => api.listEngines(),
  });
}
