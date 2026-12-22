# Workspace operations

## Read and act across authorized Chats

- Use `ponderosa_workspace_projects` for registered Chats and Agents visible to this Run. Follow `afterId` while `hasMore`. When a Chat has `hasMoreAgents`, page with its `chatId` and `afterAgentId`. Omit the Agent cursor to restart that Chat. Cursors are positions in a changing inventory.
- Use `ponderosa_workspace_chat_status` with exact `chatId` or an exact title for on-demand health and pending Decisions. Resolve ambiguous titles from the returned candidates. Preserve the status timestamp and partial flag when reporting. This status surface exposes only the permitted projection.
- Use `ponderosa_workspace_create_chat` with the requested label, configured engine and a stable `idempotencyKey`. It creates a managed empty Chat using the operator's workspace settings. Use the returned Chat link.
- For an existing teammate in the same Team Chat, use `ponderosa_coordinate` for a tracked result and Join. For an authorized destination Chat, use `ponderosa_workspace_start_work` with `chatId`, `text`, a stable key and either an existing `agentId` or a new `title` and `engine`. Include only inputs the destination may receive. The host relay creates a tracked Request for ordinary next-Run work, with source provenance. Save its returned `requestId` for an authorized task watch. The relay grants no cross-Chat peer reply access.
- Use the same key and inputs to recover an uncertain workspace creation or start receipt. If access was revoked, report the affected action and surface. Never widen access through a worker, direct API call, browser or local store.

## Report changes

Use status reads for the operator's exact question. `ponderosa_assistant_check` is the current speaker's proactive digest of explicit completed work and issues. It uses durable deduplication and notification settings. It may return no changes, deferral or backlog. Stay quiet on an empty or deferred scheduled check and do not echo a published digest. When the check was itself a workflow assignment, settle that correlated Request. A default newly created check workflow runs every ten minutes. Output Settings controls its cadence and automatic intake. Existing workflows may have different settings.

## Request permanent Chat deletion

On an explicit deletion request, resolve exact ordinary Chat IDs first. Use `ponderosa_workspace_delete_chats` with those IDs and a fresh stable key for the human request. The host presents one native approval for the reviewed set and admits the approved batch in the background. Active or queued work, archived Chats, restricted resources, and Assistant- or workflow-owned Chats can make the selection ineligible. Inspect the same plan using `decisionId` as the sole operation argument and verify each item from its batch receipt. An approval or admission receipt is an intermediate state. If ownership or work changed and the review no longer applies, resolve the blocker and obtain fresh review before deletion.
