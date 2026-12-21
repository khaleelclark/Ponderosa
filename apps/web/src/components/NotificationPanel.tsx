import CloseIcon from "@mui/icons-material/Close";
import { markdownPreviewText } from "../markdownPreviewText";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  IconButton,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Stack,
  Tab,
  Tabs,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import type { MessageDeliveryReceiptDto, ProjectDto, WorkspaceNotificationDto, WorkspaceNotificationPageDto } from "@ponderosa/core";
import { queryKeys } from "../queryKeys";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import type { Route } from "../routing";
import { notificationNavigationRoute, revealNotificationDecision } from "../notificationNavigation";
import {
  attentionPresentation,
  branchAttentionPresentation,
  isOpenAttention,
  isUnreadNotificationUpdate,
  notificationsForAvailableProjects,
} from "../attention";
import { notificationTechnicalFocusId } from "../technicalFocus";
import { MessageDeliveryStatus } from "./MessageDeliveryStatus";
import { useMessageDeliveryReceipts } from "./useMessageDeliveryReceipts";

function isReplyReview(item: WorkspaceNotificationDto): boolean {
  return item.category === "communication" && item.workContext?.kind === "activation" &&
    item.workContext.state === "retry_exhausted";
}

interface NotificationGroup {
  key: string;
  projectId?: string;
  items: WorkspaceNotificationDto[];
}

interface RetainedNotificationPage extends WorkspaceNotificationPageDto {
  requestedCursor: string;
}

interface HistoryOperation {
  epoch: number;
  kind: "load" | "reconcile";
  canonicalRevision: number;
  panelGeneration: number;
  startCursor: string;
  terminalBoundaryCursor?: string;
}

function compareNotificationsNewestFirst(a: WorkspaceNotificationDto, b: WorkspaceNotificationDto): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

function notificationsNewestFirst(notifications: WorkspaceNotificationDto[]): WorkspaceNotificationDto[] {
  return [...notifications].sort(compareNotificationsNewestFirst);
}

type NotificationFilter = "attention" | "updates";

function filterNotifications(notifications: WorkspaceNotificationDto[], filter: NotificationFilter): WorkspaceNotificationDto[] {
  return notifications.filter(filter === "attention" ? isOpenAttention : isUnreadNotificationUpdate);
}

function groupNotificationsByProject(notifications: WorkspaceNotificationDto[]): NotificationGroup[] {
  const groups = new Map<string, NotificationGroup>();
  for (const item of notificationsNewestFirst(notifications)) {
    const key = item.projectId ?? "workspace";
    const current = groups.get(key) ?? {
      key,
      ...(item.projectId ? { projectId: item.projectId } : {}),
      items: [],
    };
    current.items.push(item);
    groups.set(key, current);
  }
  for (const group of groups.values()) {
    group.items.sort(compareNotificationsNewestFirst);
  }
  return [...groups.values()].sort((a, b) => compareNotificationsNewestFirst(a.items[0]!, b.items[0]!));
}

function notificationWorkRoute(
  item: WorkspaceNotificationDto,
  availableProjectIds: ReadonlySet<string>,
): Route | undefined {
  if (!item.projectId || !availableProjectIds.has(item.projectId)) return undefined;
  const focusId = notificationTechnicalFocusId(item);
  if (item.action?.kind === "open_agent" && item.action.targetId) {
    return {
      kind: "agent", projectId: item.projectId, agentId: item.action.targetId, view: "technical",
      ...(focusId ? { technicalFocusId: focusId } : {}),
    };
  }
  return {
    kind: "projectWork", projectId: item.projectId,
    ...(item.conversationId ? { conversationId: item.conversationId } : {}),
    ...(focusId ? { focusId } : {}),
  };
}

function notificationTime(value: string): string {
  const date = new Date(value);
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function notificationSummaryText(openActionCount: number, unacknowledgedActionCount: number, unreadUpdateCount: number): string {
  const actionSummary = openActionCount
    ? `${openActionCount} open action${openActionCount === 1 ? "" : "s"}${unacknowledgedActionCount ? ` · ${unacknowledgedActionCount} new` : ""}`
    : "";
  if (actionSummary && unreadUpdateCount) {
    return `${actionSummary} · ${unreadUpdateCount} unread update${unreadUpdateCount === 1 ? "" : "s"}`;
  }
  if (actionSummary) return actionSummary;
  if (unreadUpdateCount) return `${unreadUpdateCount} unread update${unreadUpdateCount === 1 ? "" : "s"}`;
  return "You’re all caught up";
}

export type NotificationReturnPosition = {id:string;filter:NotificationFilter;olderPageCount:number;top:number};

export function NotificationPanel({ open, projects, firstPage, firstPageRevision, getFirstPageRevision, loading = false, loadFailed = false, onRetry, onClose, onNavigate, onOpenSettings, onOpenNotification, productScoped=false, externalError, onRetryExternal, externalErrorAction, openingNotificationId, returnPosition }: {
  open: boolean;
  projects: ProjectDto[];
  firstPage?: WorkspaceNotificationPageDto;
  firstPageRevision: number;
  loading?: boolean;
  loadFailed?: boolean;
  onRetry?(): void;
  getFirstPageRevision(): number;
  onClose(): void;
  onNavigate(route: Route): void;
  onOpenSettings?(): void;
  onOpenNotification?(notification:WorkspaceNotificationDto,work?:boolean,position?:NotificationReturnPosition):void | Promise<void>;
  productScoped?:boolean;
  externalError?:string;
  onRetryExternal?():void;
  externalErrorAction?: ReactNode;
  openingNotificationId?: string;
  returnPosition?: NotificationReturnPosition;
}): JSX.Element {
  const theme = useTheme();
  const fullScreen = useMediaQuery(theme.breakpoints.down("sm"));
  const queryClient = useQueryClient();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reconcilingOlder, setReconcilingOlder] = useState(false);
  const [historyReconcileFailed, setHistoryReconcileFailed] = useState(false);
  const [historyReconcileNonce, setHistoryReconcileNonce] = useState(0);
  const [olderPages, setOlderPages] = useState<RetainedNotificationPage[]>([]);
  const olderPagesRef = useRef<RetainedNotificationPage[]>([]);
  const panelGeneration = useRef(0);
  const operationEpoch = useRef(0);
  const activeHistoryOperation = useRef<HistoryOperation>();
  const retainedPagesCanonical = useRef(true);
  const reconciledRevision = useRef(firstPageRevision);
  const historyContext = useRef({ open, firstPageRevision, firstPageCursor: firstPage?.nextCursor ?? "" });
  if (historyContext.current.open !== open) {
    panelGeneration.current += 1;
    operationEpoch.current += 1;
    activeHistoryOperation.current = undefined;
  }
  if (historyContext.current.firstPageRevision !== firstPageRevision) {
    operationEpoch.current += 1;
    activeHistoryOperation.current = undefined;
    if (open && olderPagesRef.current.length > 0) {
      retainedPagesCanonical.current = false;
    }
  }
  historyContext.current = { open, firstPageRevision, firstPageCursor: firstPage?.nextCursor ?? "" };
  const replaceOlderPages = useCallback((
    update: (current: RetainedNotificationPage[]) => RetainedNotificationPage[],
  ) => {
    const next = update(olderPagesRef.current);
    olderPagesRef.current = next;
    setOlderPages(next);
  }, []);
  const pendingReads = useRef(new Map<string, string>());
  const [filter, setFilter] = useState<NotificationFilter>("updates");
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string>();
  const wasOpen = useRef(false);
  const scrollContent = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const restoredPosition = useRef<NotificationReturnPosition>();
  const [entered,setEntered] = useState(false);
  const availableProjectIds = useMemo(
    () => new Set(projects.map(project => project.id)),
    [projects],
  );
  const notifications = useMemo(() => {
    const unique = new Map<string, WorkspaceNotificationDto>();
    for (const page of [firstPage, ...olderPages]) {
      for (const notification of page?.items ?? []) {
        if (!unique.has(notification.id)) unique.set(notification.id, notification);
      }
    }
    return (productScoped?[...unique.values()]:notificationsForAvailableProjects([...unique.values()], availableProjectIds))
      .sort(compareNotificationsNewestFirst);
  }, [availableProjectIds, firstPage, olderPages, productScoped]);
  const openActionCount = firstPage?.openActionCount ?? 0;
  const unacknowledgedActionCount = firstPage?.unacknowledgedActionCount ?? 0;
  const unreadUpdateCount = firstPage?.unreadUpdateCount ?? 0;
  const nextCursor = olderPages.length > 0
    ? olderPages.at(-1)?.nextCursor
    : firstPage?.nextCursor;
  const liveFirstPageRevision = getFirstPageRevision();
  const revisionUnreconciled = open && (
    reconciledRevision.current !== firstPageRevision ||
    liveFirstPageRevision !== firstPageRevision
  );
  const historyOperationActive = Boolean(activeHistoryOperation.current);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setError(undefined);
      if (returnPosition) setFilter(returnPosition.filter);
      else {
        replaceOlderPages(() => []);
        retainedPagesCanonical.current = true;
        reconciledRevision.current = firstPageRevision;
        pendingReads.current.clear();
        setHistoryReconcileFailed(false);
        setFilter(openActionCount ? "attention" : "updates");
      }
    }
    if (!open) {
      setLoadingOlder(false);
      setReconcilingOlder(false);
      restoredPosition.current=undefined;
    }
    wasOpen.current = open;
  }, [firstPageRevision, openActionCount, open, replaceOlderPages, returnPosition]);

  useEffect(() => {
    if (!open || !firstPage || reconciledRevision.current === firstPageRevision) return;
    if (olderPagesRef.current.length === 0) {
      retainedPagesCanonical.current = true;
      reconciledRevision.current = firstPageRevision;
      setLoadingOlder(false);
      return;
    }
    const priorPages = olderPagesRef.current;
    const loadedPageCount = priorPages.length;
    const priorLastPage = priorPages.at(-1)!;
    const priorTailWasTerminal = !priorLastPage.nextCursor;
    const priorTailBoundary = priorTailWasTerminal ? {
      id: notificationsNewestFirst(priorLastPage.items).at(-1)?.id,
      cursor: priorLastPage.requestedCursor,
    } : undefined;
    const epoch = ++operationEpoch.current;
    const operation: HistoryOperation = {
      epoch,
      kind: "reconcile",
      canonicalRevision: firstPageRevision,
      panelGeneration: panelGeneration.current,
      startCursor: firstPage.nextCursor ?? "",
      ...(priorTailBoundary ? { terminalBoundaryCursor: priorTailBoundary.cursor } : {}),
    };
    activeHistoryOperation.current = operation;
    const operationIsCurrent = () =>
      activeHistoryOperation.current === operation &&
      activeHistoryOperation.current?.kind === operation.kind &&
      operationEpoch.current === operation.epoch &&
      historyContext.current.open &&
      historyContext.current.firstPageRevision === operation.canonicalRevision &&
      getFirstPageRevision() === operation.canonicalRevision &&
      historyContext.current.firstPageCursor === operation.startCursor &&
      operation.terminalBoundaryCursor === priorTailBoundary?.cursor &&
      panelGeneration.current === operation.panelGeneration;
    const reconcile = async () => {
      setLoadingOlder(false);
      setReconcilingOlder(true);
      setHistoryReconcileFailed(false);
      try {
        const pages: RetainedNotificationPage[] = [];
        let cursor = firstPage.nextCursor;
        for (let index = 0; index < loadedPageCount && cursor; index += 1) {
          const requestedCursor = cursor;
          const page = await api.listNotifications(requestedCursor);
          if (!operationIsCurrent()) return;
          if (page.nextCursor === requestedCursor) {
            throw new Error("Notification history did not advance.");
          }
          pages.push({ ...page, requestedCursor });
          cursor = page.nextCursor;
        }
        if (priorTailBoundary?.id && !pages.some((page) => page.items.some((item) => item.id === priorTailBoundary.id)) && cursor) {
          const requestedCursor = cursor;
          const spillPage = await api.listNotifications(requestedCursor);
          if (!operationIsCurrent()) return;
          if (spillPage.nextCursor === requestedCursor) {
            throw new Error("Notification history did not advance.");
          }
          pages.push({ ...spillPage, requestedCursor });
          cursor = spillPage.nextCursor;
        }
        if (
          priorTailWasTerminal &&
          priorTailBoundary?.id &&
          !pages.some((page) => page.items.some((item) => item.id === priorTailBoundary.id)) &&
          cursor
        ) {
          throw new Error("The previously loaded end of notification history moved beyond the bounded refresh. Retry to restore the complete loaded history.");
        }
        if (!operationIsCurrent()) return;
        replaceOlderPages(() => pages.map((page) => ({
          ...page,
          items: page.items.map((item) => {
            const readAt = pendingReads.current.get(item.id);
            if (item.readAt) pendingReads.current.delete(item.id);
            return {
              ...item,
              ...(!item.readAt && readAt ? { readAt } : {}),
            };
          }),
        })));
        retainedPagesCanonical.current = true;
        reconciledRevision.current = firstPageRevision;
      } catch (reason) {
        if (!operationIsCurrent()) return;
        setHistoryReconcileFailed(true);
        setError(reason instanceof Error
          ? `Loaded notification history could not be refreshed: ${reason.message}`
          : "Loaded notification history could not be refreshed.");
      } finally {
        if (operationIsCurrent()) {
          activeHistoryOperation.current = undefined;
          setReconcilingOlder(false);
        }
      }
    };
    void reconcile();
    return () => {
      if (activeHistoryOperation.current === operation) {
        operationEpoch.current += 1;
        activeHistoryOperation.current = undefined;
      }
    };
  }, [firstPage?.nextCursor, firstPageRevision, getFirstPageRevision, historyReconcileNonce, open, replaceOlderPages]);
  const visibleNotifications = useMemo(() => filterNotifications(notifications, filter).map(item => ({ ...item, body: markdownPreviewText(item.body), ...(item.contextPreview ? { contextPreview: markdownPreviewText(item.contextPreview) } : {}) })), [notifications, filter]);
  const totalForFilter = filter === "attention" ? openActionCount : unreadUpdateCount;
  const remainingForFilter = Math.max(0, totalForFilter - visibleNotifications.length);
  // Names are projected with the bounded notification page; do not collect every
  // Chat in each affected Project just to label a notice.
  const groups = groupNotificationsByProject(visibleNotifications);
  const replyReviews = useMemo((): { id: string; conversationId?: string; communicationEventId?: string; deliveryReceipts?: MessageDeliveryReceiptDto[] }[] => visibleNotifications.filter(isReplyReview).map(item => ({
    id: item.id,
    conversationId: item.conversationId,
    communicationEventId: item.communicationEventId,
  })), [visibleNotifications]);
  const replyReceipts = useMessageDeliveryReceipts(replyReviews, undefined, open);

  const loadOlder = useCallback(async () => {
    const currentPages = olderPagesRef.current;
    const currentNextCursor = currentPages.length > 0
      ? currentPages.at(-1)?.nextCursor
      : firstPage?.nextCursor;
    if (
      !currentNextCursor ||
      activeHistoryOperation.current ||
      reconciledRevision.current !== historyContext.current.firstPageRevision ||
      getFirstPageRevision() !== historyContext.current.firstPageRevision ||
      !historyContext.current.open
    ) return;
    const operation: HistoryOperation = {
      epoch: ++operationEpoch.current,
      kind: "load",
      canonicalRevision: historyContext.current.firstPageRevision,
      panelGeneration: panelGeneration.current,
      startCursor: currentNextCursor,
    };
    activeHistoryOperation.current = operation;
    const operationIsCurrent = () =>
      activeHistoryOperation.current === operation &&
      activeHistoryOperation.current?.kind === operation.kind &&
      operationEpoch.current === operation.epoch &&
      historyContext.current.open &&
      historyContext.current.firstPageRevision === operation.canonicalRevision &&
      getFirstPageRevision() === operation.canonicalRevision &&
      panelGeneration.current === operation.panelGeneration;
    setLoadingOlder(true);
    setError(undefined);
    try {
      const page = await api.listNotifications(operation.startCursor);
      if (!operationIsCurrent()) return;
      if (page.nextCursor === operation.startCursor) throw new Error("Notification history did not advance.");
      const current = olderPagesRef.current;
      const expectedCursor = current.length > 0 ? current.at(-1)?.nextCursor : firstPage?.nextCursor;
      if (expectedCursor !== operation.startCursor) return;
      replaceOlderPages((pages) => [...pages, {
        ...page,
        requestedCursor: operation.startCursor,
        items: page.items.map((item) => {
          const readAt = pendingReads.current.get(item.id);
          return {
            ...item,
            ...(!item.readAt && readAt ? { readAt } : {}),
          };
        }),
      }]);
    } catch (reason) {
      if (operationIsCurrent()) {
        setError(reason instanceof Error ? reason.message : "Older notifications could not be loaded.");
      }
    } finally {
      if (operationIsCurrent()) {
        activeHistoryOperation.current = undefined;
        setLoadingOlder(false);
      }
    }
  }, [firstPage?.nextCursor, getFirstPageRevision, replaceOlderPages]);

  useEffect(() => {
    if(!open||!returnPosition||filter!==returnPosition.filter||restoredPosition.current===returnPosition)return;
    const readFailed=Boolean(error||loadFailed||historyReconcileFailed);
    if(activeHistoryOperation.current||(!readFailed&&(!firstPage||reconciledRevision.current!==firstPageRevision||getFirstPageRevision()!==firstPageRevision)))return;
    const content=scrollContent.current;
    if(!content)return;
    const row=content.querySelector<HTMLElement>(`[data-notification-id="${CSS.escape(returnPosition.id)}"] [role="button"]`);
    const savedDepth=returnPosition.olderPageCount;
    // ponytail: Search one page past the saved depth for a shifted row. Load Older covers longer shifts.
    if(!readFailed&&nextCursor&&(olderPages.length<savedDepth||(!row&&olderPages.length===savedDepth))){
      void loadOlder();
      return;
    }
    if(!entered)return;
    content.scrollTop=readFailed&&!row?0:returnPosition.top;
    (row??closeButton.current)?.focus({preventScroll:true});
    if(row){
      const bounds=row.getBoundingClientRect(),viewport=content.getBoundingClientRect();
      if(bounds.bottom<=viewport.top||bounds.top>=viewport.bottom)row.scrollIntoView({block:"nearest"});
    }
    restoredPosition.current=returnPosition;
  }, [entered, error, filter, firstPage, firstPageRevision, getFirstPageRevision, historyReconcileFailed, loadFailed, loadOlder, nextCursor, olderPages.length, open, reconcilingOlder, returnPosition]);

  const positionFor = (item:WorkspaceNotificationDto):NotificationReturnPosition => ({
    id:item.id,filter,olderPageCount:olderPages.length,top:scrollContent.current?.scrollTop??0,
  });

  const markRead = (item: WorkspaceNotificationDto) => {
    const readAt = new Date().toISOString();
    pendingReads.current.set(item.id, readAt);
    queryClient.setQueryData<WorkspaceNotificationPageDto>(queryKeys.notifications.all, (current) => current ? ({
      ...current,
      items: current.items.map((candidate) => candidate.id === item.id ? { ...candidate, readAt } : candidate),
      unreadUpdateCount: isUnreadNotificationUpdate(item)
        ? Math.max(0, current.unreadUpdateCount - 1)
        : current.unreadUpdateCount,
    }) : current);
    replaceOlderPages((current) => current.map((page) => ({
      ...page,
      items: page.items.map((candidate) => candidate.id === item.id ? { ...candidate, readAt } : candidate),
    })));
    void api.markNotificationRead(item.id).then(() => {
      if (pendingReads.current.get(item.id) === readAt) pendingReads.current.delete(item.id);
      return queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    }).catch((reason) => {
      let reverted = false;
      let deferCountRollback = !retainedPagesCanonical.current;
      const revertRead = (candidate: WorkspaceNotificationDto) => {
        if (candidate.id !== item.id) return candidate;
        if (candidate.readAt && candidate.readAt !== readAt) {
          deferCountRollback = true;
          return candidate;
        }
        if (candidate.readAt !== readAt) return candidate;
        reverted = true;
        const { readAt: _readAt, ...unread } = candidate;
        return unread;
      };
      queryClient.setQueryData<WorkspaceNotificationPageDto>(queryKeys.notifications.all, (current) => {
        if (!current) return current;
        const items = current.items.map(revertRead);
        return { ...current, items };
      });
      replaceOlderPages((current) => current.map((page) => ({
        ...page,
        items: page.items.map(revertRead),
      })));
      if (reverted && !deferCountRollback && isUnreadNotificationUpdate(item)) {
        queryClient.setQueryData<WorkspaceNotificationPageDto>(queryKeys.notifications.all, (current) => current ? ({
          ...current,
          unreadUpdateCount: current.unreadUpdateCount + 1,
        }) : current);
      }
      if (pendingReads.current.get(item.id) === readAt) pendingReads.current.delete(item.id);
      setError(reason instanceof Error ? reason.message : "Notification could not be marked read.");
      void queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    });
  };
  const navigateToNotification = async (item: WorkspaceNotificationDto) => {
    if (!isOpenAttention(item) && !item.readAt) markRead(item);
    if(onOpenNotification){await onOpenNotification(item,undefined,positionFor(item));return;}
    if (item.action?.kind === "open_settings") {
      onClose();
      onOpenSettings?.();
      return;
    }
    const destination = notificationNavigationRoute(item, availableProjectIds);
    if (!destination) return;
    onClose();
    onNavigate(destination);
    revealNotificationDecision(item);
  };

  const setStatus = async (item: WorkspaceNotificationDto, status: "resolved" | "dismissed") => {
    setError(undefined);
    try {
      await api.setNotificationStatus(item.id, status);
      await queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Notification could not be updated.");
    }
  };
  const clearAll = async () => {
    setError(undefined);
    setClearing(true);
    try {
      await api.dismissNotifications(filter);
      await queryClient.invalidateQueries({ queryKey: queryKeys.notifications.all });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Notifications could not be cleared.");
    } finally {
      setClearing(false);
    }
  };
  const emptyInbox = Boolean(firstPage && !loading && !loadFailed && !error && !externalError &&
    !openActionCount && !unreadUpdateCount && !visibleNotifications.length && !nextCursor);
  return <><Dialog TransitionProps={{onEntered:()=>setEntered(true),onExit:()=>setEntered(false)}} open={open} onClose={onClose} fullScreen={fullScreen} fullWidth maxWidth={emptyInbox ? "xs" : "sm"} aria-labelledby="notifications-title" PaperProps={{ sx: { overflow: "hidden", maxHeight: fullScreen ? "100%" : "85dvh" } }}>
    <Box component="header" sx={{ px: { xs: 2, sm: 3 }, pt: "max(16px, env(safe-area-inset-top, 0px))", pb: 1, flexShrink: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography id="notifications-title" variant="h6" component="h2">Notifications</Typography>
          {firstPage && !emptyInbox && <Typography variant="body2" color="text.secondary">{notificationSummaryText(openActionCount, unacknowledgedActionCount, unreadUpdateCount)}</Typography>}
        </Box>
        <IconButton ref={closeButton} aria-label="Close Notifications" onClick={onClose}><CloseIcon /></IconButton>
      </Stack>
    </Box>
    {!emptyInbox && <Tabs value={filter} onChange={(_event, value) => setFilter(value as NotificationFilter)} aria-label="Notification Filters" sx={{ px: { xs: 1, sm: 2 }, minHeight: 42 }}>
      <Tab value="attention" label={`Needs Action (${openActionCount})`} sx={{ minHeight: 42 }} />
      <Tab value="updates" label={`Updates (${unreadUpdateCount})`} sx={{ minHeight: 42 }} />
    </Tabs>}
    <DialogContent ref={scrollContent} dividers={!emptyInbox} sx={{ px: { xs: 1, sm: 2 }, py: 1.5, overflowX: "hidden", overscrollBehavior: "contain", minWidth: 0 }}>
      {error ? <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert> : null}
      {externalError&&<Alert severity="error" sx={{mb:1}} action={externalErrorAction??(onRetryExternal?<Button onClick={onRetryExternal}>Retry</Button>:undefined)}>{externalError}</Alert>}
      {loadFailed ? <Alert severity="warning" sx={{ mb: 1 }} action={onRetry ? <Button color="inherit" onClick={onRetry}>Retry</Button> : undefined}>{firstPage ? "Notifications could not refresh. Showing the last loaded notifications." : "Notifications could not be loaded. Try again."}</Alert> : !firstPage && loading ? <Typography role="status">Loading notifications…</Typography> : null}
      <Stack spacing={1}>
        {openingNotificationId&&<Typography role="status">Locating the selected item…</Typography>}
        {groups.map((group) => {
          const project = projects.find((candidate) => candidate.id === group.projectId);
          return <Box key={group.key} sx={{ borderBottom: 1, borderColor: "divider", overflow: "hidden" }}>
            <Stack direction="row" sx={{ alignItems: "center", borderBottom: 1, borderColor: "divider" }}>
            <Button color="inherit" variant="text" fullWidth disabled={!project} onClick={() => { if (project) { onClose(); onNavigate({ kind: "home" }); } }} sx={{ justifyContent: "flex-start", px: 1.5, py: 1.1, textAlign: "left", borderRadius: 0 }}>
              <Box sx={{ width: 32, height: 32, mr: 1.25, borderRadius: 1, bgcolor: "action.selected", color: "secondary.main", display: "grid", placeItems: "center", flex: "0 0 auto" }}><FolderOutlinedIcon fontSize="small" /></Box>
              <Stack spacing={.1} sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="overline" color="text.secondary" fontWeight={650} lineHeight={1.25} noWrap>{project?.label ?? (group.projectId ? "Unknown Project" : "Ponderosa")}</Typography>
                <Typography variant="subtitle2" noWrap>{group.items.length} {filter === "attention" ? (group.items.length === 1 ? "Open Action" : "Open Actions") : (group.items.length === 1 ? "Unread Update" : "Unread Updates")}</Typography>
              </Stack>
            </Button>
            </Stack>
            <List dense disablePadding aria-label={`Notifications For ${project?.label ?? "Ponderosa"}`}>
              {group.items.map((item) => {
                const replyReview = isReplyReview(item);
                const reviewReceipts = replyReview ? replyReceipts.find(row => row.id === item.id)?.deliveryReceipts?.filter(receipt =>
                  receipt.state === "retry_exhausted" && receipt.activationId === item.workContext?.recordId &&
                  receipt.targetAgentId === item.agentId) : undefined;
                const attention = !replyReview && isOpenAttention(item) ? attentionPresentation(item) : undefined;
                const branchCard = productScoped && attention ? branchAttentionPresentation(item) : undefined;
                const chatDeletionReview = isOpenAttention(item) && item.action?.kind === "open_conversation" && item.dedupeKey?.startsWith("chat-deletion-batch:");
                const workflowApproval = productScoped && isOpenAttention(item) && item.dedupeKey?.startsWith("branch-gate:");
                return <ListItem key={item.id} disablePadding sx={{ "& > [data-notification-id]": { flex: 1, minWidth: 0 } }}>
                <Box data-notification-id={item.id}>
                <ListItemButton selected={filter === "updates" ? !item.readAt : !item.acknowledgedAt} onClick={() => navigateToNotification(item)} aria-busy={openingNotificationId===item.id||undefined} alignItems="flex-start" sx={{ gap: 1, mx: .75, my: .5, py: 1.5, borderRadius: "10px" }}>
                  <Box aria-hidden sx={{ width: 8, height: 8, mt: .75, borderRadius: "50%", bgcolor: filter === "updates" ? "primary.main" : item.acknowledgedAt ? "action.disabled" : item.severity === "urgent" ? "error.main" : "warning.main", flex: "0 0 auto" }} />
                  <ListItemText
                    sx={{ minWidth: 0, overflowWrap: "anywhere" }}
                    primary={<Stack direction="row" spacing={1} sx={{ minWidth: 0, alignItems: "center" }}><Typography variant="body2" fontWeight={(filter === "attention" ? item.acknowledgedAt : item.readAt) ? 500 : 650} noWrap sx={{ minWidth: 0, flex: 1 }}>{replyReview ? "Reply needs review" : branchCard?.title ?? attention?.title ?? item.title}</Typography>{filter === "attention" && !item.acknowledgedAt ? <Chip size="small" color="primary" label="New" /> : item.severity && item.severity !== "info" ? <Chip size="small" color={item.severity === "urgent" ? "error" : "warning"} label={item.severity === "urgent" ? "Urgent" : "Issue"} /> : null}<Typography variant="caption" color="text.secondary" sx={{ flex: "0 0 auto" }}>{notificationTime(attention?.occurredAt ?? item.createdAt)}</Typography></Stack>}
                    secondary={<Stack spacing={0.5}>{branchCard?.scope&&<Typography variant="body2" fontWeight={600}>{branchCard.scope}</Typography>}{replyReview && item.agentTitle ? <Typography variant="caption" color="text.secondary">{item.agentTitle}</Typography> : null}{!attention && item.conversationTitle ? <Typography variant="caption" color="text.secondary">Chat: {item.conversationTitle}</Typography> : null}{!replyReview && (attention?.task ?? item.contextPreview) ? <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: "anywhere" }}>“{attention?.task ?? item.contextPreview}”</Typography> : null}{!replyReview && item.category === "communication" && item.communicationEventId ? <Typography variant="caption" color="text.secondary">Message reference: {item.communicationEventId.slice(-8)}</Typography> : null}<Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>{replyReview ? "No reply was published." : branchCard?.summary ?? attention?.explanation ?? item.body}</Typography>{!branchCard && item.kind === "decision" && item.decision && (item.status ?? "open") === "open"
                      ? <Button size="small" onClick={event => { event.stopPropagation(); navigateToNotification(item); }}>Answer Question</Button>
                      : item.status && item.status !== "open" ? <Typography variant="caption" color="text.secondary">{item.status}</Typography> : null}
                    <Box sx={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: .5 }}>
                    {branchCard ? <Box component="details" sx={{width:'100%'}} onClick={event=>event.stopPropagation()}><Typography component="summary" variant="caption">Details</Typography><Typography variant="caption">{branchCard.reference} · Notice {item.id}</Typography></Box> : attention ? <Typography variant="caption" color="text.secondary" sx={{ width: "100%" }}>{attention.scopes.join(" · ")} · {attention.reference}</Typography> : null}
                    {attention?.evidenceUnavailable ? <Typography variant="caption" color="text.secondary" sx={{ width: "100%" }}>No additional cause details were retained for this older notice.</Typography> : null}
                    {(item.projectId||onOpenNotification&&item.branchId) && (item.kind === "operational" || ["coordination", "decision"].includes(item.category ?? "")) ? <Button size="small" onClick={(event) => {
                      event.stopPropagation();
                      if (workflowApproval || chatDeletionReview) { navigateToNotification(item); return; }
                      if(onOpenNotification){void onOpenNotification(item,true,positionFor(item));return;}
                      const route = notificationWorkRoute(item, availableProjectIds);
                      if (route) {
                        onClose();
                        onNavigate(route);
                      }
                    }}>{chatDeletionReview ? "Review Chat Deletion" : workflowApproval ? "Review Workflow Decision" : (item.heldContextRequestId || item.resolution?.retryAvailable) && isOpenAttention(item) ? "Review Assignment Retry" : "Open Activity"}</Button> : null}
                    {!replyReview && item.decision?.status !== "pending" ? <Button size="small" color="inherit" sx={{ ml: "auto" }} onClick={(event) => {
                      event.stopPropagation();
                      void setStatus(item, "dismissed");
                    }}>Dismiss</Button> : null}
                    </Box></Stack>}
                    secondaryTypographyProps={{ component: "div" }}
                  />
                </ListItemButton>
                {reviewReceipts?.length ? <Box sx={{ px: 2, pb: 1 }}>
                  <MessageDeliveryStatus actionsOnly projectId={item.projectId} receipts={reviewReceipts}
                    recipientName={() => item.agentTitle ?? "Agent"} />
                </Box> : null}
                </Box>
              </ListItem>; })}
            </List>
          </Box>;
        })}
        {firstPage && !loadFailed && !loading && visibleNotifications.length === 0 && totalForFilter === 0 ? <Typography color="text.secondary" sx={{ py: .5 }}>{emptyInbox || filter === "attention" ? "Nothing Needs Attention" : "No Unread Updates"}</Typography> : null}
        {reconcilingOlder ? <Typography variant="caption" color="text.secondary" role="status">
          Refreshing loaded notification history…
        </Typography> : null}
        {historyReconcileFailed ? <Button onClick={() => {
          setError(undefined);
          setHistoryReconcileNonce((current) => current + 1);
        }}>Retry Notification Refresh</Button> : null}
        {nextCursor ? <Button disabled={loadingOlder || reconcilingOlder || revisionUnreconciled || historyOperationActive || historyReconcileFailed} onClick={() => void loadOlder()}>
          {loadingOlder ? "Loading Older Notifications…" : reconcilingOlder
            ? "Refreshing Loaded Notifications…" : remainingForFilter
            ? `Load Older (${remainingForFilter} ${filter === "attention" ? "Attention" : "Updates"} Remaining)`
            : "Load Older Notifications"}
        </Button> : null}
      </Stack>
    </DialogContent>
    {!emptyInbox && <DialogActions sx={{ px: { xs: 2, sm: 3 }, pt: 1, pb: "max(12px, env(safe-area-inset-bottom, 0px))", flexShrink: 0 }}>
      <Button disabled={clearing || totalForFilter === 0} onClick={() => void clearAll()}>
        {clearing ? "Clearing…" : filter === "attention" ? "Clear Alerts" : "Clear Updates"}
      </Button>
    </DialogActions>}
  </Dialog>
  </>;
}
