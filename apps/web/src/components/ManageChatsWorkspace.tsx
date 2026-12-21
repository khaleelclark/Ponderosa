import { subscribeToChatRemoval } from "../chatRemoval";
import { BulkChatDeletionDialog } from "./BulkChatDeletionDialog";
import { ArchivedChats, ChatStorage } from "./ChatStorageAndArchives";
import { ChatArchiveDialog } from "./ChatArchiveDialog";
import ChatBubbleOutlineIcon from "@mui/icons-material/ChatBubbleOutline";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import {
  Box,
  Button,
  Checkbox,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import type {
  WorkspaceConversationDirectoryItemDto,
} from "@ponderosa/core";
import { useEffect, useState } from "react";
import { useManagedWorkspaceCollection } from "../hooks/useManagedWorkspaceCollection";
import {
  useWorkspaceDirectory,
} from "../hooks/useWorkspaceDirectory";
import type { Route } from "../routing";
import { routeLinkPath } from "../routeRegistry";
import { isUnmodifiedPrimaryClick } from "../nativeNavigation";
import {
  CollectionStateFeedback,
  CollectionToolbar,
  CollectionWorkspace,
} from "./CollectionPrimitives";

type ChatRow = WorkspaceConversationDirectoryItemDto;
const chatRowId = (row: ChatRow) => row.conversation.id;

export function ManageChatsWorkspace({
  onNavigate,
}: {
  onNavigate(route: Route): void;
}): JSX.Element {
  const [archivesOpen, setArchivesOpen] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<ChatRow>();
  const [search, setSearch] = useState("");
  const [deleteTargets, setDeleteTargets] = useState<ChatRow[]>();
  const directoryQuery =
    useWorkspaceDirectory<WorkspaceConversationDirectoryItemDto>(
      "conversation",
      { search },
    );
  const {
    rows, total, selected, setSelected, visibleSelectedCount,
    allVisibleSelected, collectionComplete, toggleSelected, toggleSelectAll,
  } = useManagedWorkspaceCollection(directoryQuery, chatRowId);

  useEffect(() => subscribeToChatRemoval(id => {
    setSelected(current => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }), [setSelected]);

  const openDelete = () => { if (selected.size) setDeleteTargets([...selected.values()]); };
  return <>
    <CollectionWorkspace
      icon={<ChatBubbleOutlineIcon />}
      title="Manage Chats"
      detail={directoryQuery.requestState.hasResolved
        ? `${total} ${total === 1 ? "Chat" : "Chats"} across Ponderosa`
        : undefined}
      primaryAction={
        <Button
          color="error"
          variant="contained"
          startIcon={<DeleteOutlineIcon />}
          disabled={!selected.size}
          onClick={openDelete}
        >
          {selected.size ? `Delete Selected (${selected.size})` : "Delete Selected"}
        </Button>
      }
      compactPrimaryAction={
        <Tooltip title={selected.size ? `Delete ${selected.size} Selected Chats` : "Select Chats To Delete"}>
          <span>
            <IconButton
              color="error"
              aria-label={selected.size ? `Delete ${selected.size} Selected Chats` : "Delete Selected Chats"}
              disabled={!selected.size}
              onClick={openDelete}
            >
              <DeleteOutlineIcon />
            </IconButton>
          </span>
        </Tooltip>
      }
      toolbar={
        <CollectionToolbar
          search={search}
          onSearch={setSearch}
          searchLabel="Search Chats To Manage"
        >
          <Stack
            data-collection-toolbar-actions
            direction="row"
            spacing={1}
            sx={{ alignItems: "center", minWidth: 0, flexWrap: "wrap" }}
          >
            <Button variant="text" color="inherit" size="small" onClick={() => setArchivesOpen(true)}>Archived Chats</Button>
            <Button variant="text" color="inherit" size="small" onClick={() => setStorageOpen(true)}>Chat Storage</Button>
            <Button
              color="inherit"
              size="small"
              disabled={!collectionComplete || !rows.length}
              onClick={toggleSelectAll}
              startIcon={
                <Checkbox
                  tabIndex={-1}
                  checked={allVisibleSelected}
                  indeterminate={visibleSelectedCount > 0 && !allVisibleSelected}
                  disableRipple
                  size="small"
                  inputProps={{ "aria-hidden": true }}
                  sx={{ p: 0 }}
                />
              }
            >
              Select All
            </Button>
            <Typography variant="body2" color="text.secondary" noWrap>
              {directoryQuery.requestState.hasNextPage || directoryQuery.requestState.isFetchingNextPage
                ? "Loading all Chats…"
                : `${selected.size} selected`}
            </Typography>
            {selected.size ? (
              <Button color="inherit" size="small" onClick={() => setSelected(new Map())}>
                Clear
              </Button>
            ) : null}
          </Stack>
        </CollectionToolbar>
      }
      listLabel="Chats Available For Bulk Management"
      busy={
        directoryQuery.requestState.isInitialLoading ||
        directoryQuery.requestState.isRefreshing ||
        directoryQuery.requestState.isFetchingNextPage
      }
    >
      {rows.map(row => {
        const checked = selected.has(row.conversation.id);
        const chatRoute = { kind: "conversation", projectId: row.project.id, conversationId: row.conversation.id } as const;
        return <Paper
          key={row.conversation.id}
          variant="outlined"
          sx={{
            display: "flex",
            alignItems: "center",
            minWidth: 0,
            px: 1,
            py: 0.5,
            borderColor: checked ? "primary.main" : undefined,
            bgcolor: checked ? "action.selected" : undefined,
          }}
        >
          <Checkbox
            checked={checked}
            onChange={() => toggleSelected(row)}
            inputProps={{ "aria-label": `Select ${row.conversation.title}` }}
          />
          <Box sx={{ minWidth: 0, flex: 1, py: 0.5 }}>
            <Typography component="a" href={routeLinkPath(chatRoute)} noWrap fontWeight={700}
              sx={{ display: "block", color: "text.primary", "&:hover": { color: "primary.main" } }}
              onClick={event => {
                if (isUnmodifiedPrimaryClick(event)) {
                  event.preventDefault();
                  onNavigate(chatRoute);
                }
              }}>
              {row.conversation.title}
            </Typography>
            <Typography component="div" noWrap variant="caption" color="text.secondary">
              {row.project.label}
            </Typography>
          </Box>
          {row.conversation.branchId ? null : <Button size="small" sx={{ flexShrink: 0, ml: 1 }} onClick={() => setArchiveTarget(row)}>Archive</Button>}
        </Paper>;
      })}
      <CollectionStateFeedback
        request={directoryQuery.requestState}
        itemCount={rows.length}
        filtersActive={Boolean(search.trim())}
        resourceLabel="Chats"
        emptyTitle="No Chats Yet"
        emptyDetail="There are no Chats to manage."
        noMatchTitle="No Chats match this search"
        noMatchDetail="Try a different search."
        onClearFilters={() => setSearch("")}
      />
    </CollectionWorkspace>

    {archivesOpen ? <ArchivedChats onClose={() => setArchivesOpen(false)} onOpen={chat => {
      setArchivesOpen(false);
      onNavigate({ kind: "conversation", projectId: chat.projectId, conversationId: chat.id });
    }} /> : null}
    {storageOpen ? <ChatStorage onClose={() => setStorageOpen(false)} /> : null}
    {archiveTarget ? <ChatArchiveDialog id={archiveTarget.conversation.id} title={archiveTarget.conversation.title}
      onClose={() => setArchiveTarget(undefined)} onArchived={() => {
        setSelected(current => {
          const next = new Map(current);
          next.delete(archiveTarget.conversation.id);
          return next;
        });
        setArchiveTarget(undefined);
      }} /> : null}
    {deleteTargets ? <BulkChatDeletionDialog chats={deleteTargets.map(row => ({
      id: row.conversation.id, title: row.conversation.title, projectLabel: row.project.label,
    }))} onClose={() => setDeleteTargets(undefined)} onAdmitted={ids => {
      setSelected(current => {
        const next = new Map(current);
        for (const id of ids) next.delete(id);
        return next;
      });
      setDeleteTargets(undefined);
    }} /> : null}
  </>;
}
