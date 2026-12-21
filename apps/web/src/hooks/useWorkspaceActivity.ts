import { useEffect, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatFolderDto, WorkspaceActivityProjectionDto } from "@ponderosa/core";
import { queryKeys } from "../queryKeys";
import { requestJson } from "../api/real";
import { ApiRequestError } from "../api/types";
import { queryRetryDelay } from "../api/queryRetry";
import { useWorkspaceConnection } from "../components/WorkspaceConnectionContext";

/** Scope changes cannot reuse a previous folder's counts. SSE directory
 * invalidation and a visible-only fallback refresh share this query identity. */
export function useWorkspaceActivity(conversationIds: string[], folders: ChatFolderDto[], enabled: boolean) {
  const client = useQueryClient();
  const connected = useWorkspaceConnection().status === "live";
  const groups = folders.map(folder => ({ id: folder.id, conversationIds: [...new Set(folder.conversationIds)].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id));
  // Folder health already traverses its members; reuse those per-Chat summaries.
  const grouped = new Set(groups.flatMap(folder => folder.conversationIds));
  const ids = [...new Set(conversationIds)].filter(id => !grouped.has(id)).sort();
  const idsKey = JSON.stringify(ids), groupsKey = JSON.stringify(groups);
  const activityKey = useMemo(
    () => [...queryKeys.workspaceDirectory.list("agent", "", undefined, idsKey, groupsKey, undefined, undefined, undefined, true), "activity"],
    [idsKey, groupsKey],
  );
  useEffect(() => {
    if (!enabled) void client.cancelQueries({queryKey: activityKey, exact: true});
  }, [client, enabled, activityKey]);
  return useQuery({
    queryKey: activityKey,
    enabled,
    staleTime: 10_000,
    refetchInterval: enabled ? connected ? 60_000 : 15_000 : false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Subscribe to the shared activity refresh immediately. The transport still
    // waits for Retry-After before dispatch and handles each tab's cancellation.
    retryDelay: (count, error) => error instanceof ApiRequestError && error.status === 429
      ? 0 : queryRetryDelay(count, error),
    queryFn: async ({ signal }): Promise<WorkspaceActivityProjectionDto> => {
      const result: WorkspaceActivityProjectionDto = { conversations: {}, chatFolders: {} };
      const batches = Math.max(Math.ceil(ids.length / 200), Math.ceil(groups.length / 200), 1);
      for (let index = 0; index < batches; index++) {
        const page = await requestJson<WorkspaceActivityProjectionDto>("/api/workspace/directory/activity", {
          method: "POST", signal,
          body: JSON.stringify({ conversationIds: ids.slice(index * 200, (index + 1) * 200), chatFolders: groups.slice(index * 200, (index + 1) * 200) }),
        });
        Object.assign(result.conversations, page.conversations);
        Object.assign(result.chatFolders, page.chatFolders);
      }
      return result;
    },
  });
}
