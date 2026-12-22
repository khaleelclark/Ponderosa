import { Alert, Box, Stack } from "@mui/material";
import { Children, Component, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { afterPaintBackgroundTask } from "../../afterPaintBackgroundTask";
import { readScrollPosition } from "../../chatState";
import { ScrollToLatestButton } from "./scroll";
import { ChatPagination } from "./ChatPagination";
import type { ChatFollowLatest, ChatHistoryPage } from "./contracts";
import { useChatScroll } from "./useChatScroll";
import { OutgoingMessageRow, useOutgoingMessage } from "./OutgoingMessage";
import { ConversationChromeContext } from "../ConversationChromeContext";
import { composerSurfaceWidth } from "./Composer.styles";

export type ChatSurfaceLayout = "agent" | "project" | "workspace";

// React's snapshot phase is the last point at which the current rows and
// scrollTop can be read together before a cursor page changes the DOM.
class ReadingSnapshot extends Component<{beforeLayout(): void; children: ReactNode}> {
  override getSnapshotBeforeUpdate() {
    this.props.beforeLayout();
    return null;
  }
  override componentDidUpdate() {}
  override render() { return this.props.children; }
}

export function ChatSurface({
  layoutKey,
  follow,
  history,
  layout,
  label = "Conversation",
  empty,
  children,
  beforeMessages,
  bottomPanel,
  overlay,
  showOutgoingMessage = false,
  outgoingInTimeline = false,
  renderedRowCount,
  canonicalCommunicationIds,
  initialTranscript,
  latestAction,
}: {
  layoutKey: string;
  follow?: ChatFollowLatest;
  history?: ChatHistoryPage;
  layout: ChatSurfaceLayout;
  label?: string;
  empty?: ReactNode;
  children: ReactNode | ((firstMountedIndex: number) => ReactNode);
  beforeMessages?: ReactNode;
  bottomPanel?: ReactNode;
  overlay?: ReactNode;
  showOutgoingMessage?: boolean;
  outgoingInTimeline?: boolean;
  /** Canonical rows inside a shared timeline renderer, including non-message rows. */
  renderedRowCount?: number;
  canonicalCommunicationIds?: readonly (string | undefined)[];
  /** Only the first cold transcript render is scheduled; fetched data is unchanged. */
  initialTranscript?: { rowIds: readonly string[]; reveal?: boolean };
  latestAction?: { historical: boolean; onClick(): void };
}): JSX.Element {
  const assistantChrome = useContext(ConversationChromeContext);
  const composerLane = layout === "project" || layout === "agent" || Boolean(assistantChrome);
  const outgoing = useOutgoingMessage();
  const pendingId = showOutgoingMessage ? outgoing?.message?.id : undefined;
  // This is a finite aria-busy loading phase: native menu Find may not see
  // pending rows yet. Every fetched row finishes automatically and stays mounted.
  // Snapshot restoration before this surface can save any of its own scroll events.
  const [savedPosition] = useState(() => follow?.storageKey ? readScrollPosition(follow.storageKey) : undefined);
  const [mountedRows, setMountedRows] = useState(initialTranscript ? 8 : Infinity);
  const initialRows = useRef<readonly string[]>();
  const rowIds = initialTranscript?.rowIds ?? [];
  // Empty/loading -> first response is initialization, not a history mutation.
  if (initialRows.current === undefined && rowIds.length) initialRows.current = [...rowIds];
  const sequenceChanged = initialRows.current !== undefined && initialRows.current.join("\0") !== rowIds.join("\0");
  const revealAll = !initialTranscript || initialTranscript.reveal || savedPosition !== undefined;
  let firstMountedIndex = revealAll ? 0 : Math.max(0, rowIds.length - mountedRows);
  if (!revealAll && sequenceChanged && mountedRows !== Infinity) {
    // Keep surviving rows mounted until the pre-paint full reveal.
    const retained = new Set(initialRows.current!.slice(-mountedRows));
    const firstRetained = rowIds.findIndex(id => retained.has(id));
    firstMountedIndex = Math.max(0, firstRetained);
  }
  const transcriptLoading = firstMountedIndex > 0;
  const rowsRef = useRef<HTMLDivElement>(null);
  // Restore against actual first-response geometry, not an empty loading view
  // that would incorrectly classify a genuine saved zero as following latest.
  const activeFollow = initialTranscript && savedPosition !== undefined && !rowIds.length && follow
    ? { ...follow, storageKey: undefined } : follow;
  const loadEarlier = () => {
    if (!history?.hasEarlier || history.loading) return;
    revealTranscript();
    history.onLoadEarlier();
  };
  const scroll = useChatScroll(`${layoutKey}:${pendingId ?? ""}:${firstMountedIndex}`, activeFollow, Boolean(assistantChrome?.assistantAgentId), loadEarlier);
  const revealTranscript = () => {
    if (!transcriptLoading) return;
    flushSync(() => setMountedRows(Infinity));
  };

  const revealMessageInteraction = (event: { target: EventTarget | null }) => {
    // Pagination/header controls keep their pointer target in place and reveal
    // through their existing click action instead.
    if (event.target instanceof Node && rowsRef.current?.contains(event.target)) revealTranscript();
  };

  useLayoutEffect(() => {
    if (revealAll) {
      if (mountedRows !== Infinity) setMountedRows(Infinity);
      return;
    }
    if (!transcriptLoading) return;
    if (sequenceChanged) {
      setMountedRows(Infinity);
      return;
    }
    const container = scroll.scrollRef.current, rows = rowsRef.current;
    if (!container || !rows || !container.clientHeight) {
      setMountedRows(Infinity);
    } else if (rows.getBoundingClientRect().height < container.clientHeight) {
      // Fill the actual viewport before paint. No row-height estimates or spacers.
      setMountedRows(count => count + 8);
    }
  }, [revealAll, sequenceChanged, transcriptLoading, firstMountedIndex, mountedRows, scroll.scrollRef]);

  useEffect(() => {
    if (!transcriptLoading) return;
    const cancelBatch = afterPaintBackgroundTask(() => {
      flushSync(() => setMountedRows(count => count + 8));
    });
    const findOrSelect = (event: KeyboardEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      const key = event.key.toLowerCase(), target = event.target;
      const editable = target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest("input, textarea, select")));
      if (key === "f" || key === "a" && !editable) revealTranscript();
    };
    const selected = () => {
      const selection = document.getSelection();
      if (selection && !selection.isCollapsed && scroll.scrollRef.current?.contains(selection.anchorNode)) revealTranscript();
    };
    document.addEventListener("keydown", findOrSelect, true);
    document.addEventListener("selectionchange", selected);
    window.addEventListener("beforeprint", revealTranscript);
    return () => {
      cancelBatch();
      document.removeEventListener("keydown", findOrSelect, true);
      document.removeEventListener("selectionchange", selected);
      window.removeEventListener("beforeprint", revealTranscript);
    };
  }, [transcriptLoading, firstMountedIndex]);

  const renderedChildren = typeof children === "function" ? children(firstMountedIndex) : children;
  const isEmpty = !pendingId && (renderedRowCount ?? Children.count(renderedChildren)) === 0;
  const contentWidth = layout === "workspace" ? 1280 : layout === "project" ? 1180 : 1120;
  const padding = layout === "agent"
    ? { xs: 1, sm: 2, md: 3, lg: 4 }
    : layout === "project"
      ? { xs: 1, sm: 2, md: 3, lg: 4 }
      : { xs: 1.5, md: 2.5 };

  return (
    <Box sx={{ position: "relative", height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden", ...(bottomPanel ? { display: "grid", gridTemplateRows: "minmax(0, 1fr) auto" } : {}) }}>
      <Box sx={{ position: "relative", height: "100%", minHeight: 0, minWidth: 0, overflow: "hidden" }}>
      <ReadingSnapshot beforeLayout={scroll.beforeLayout}>
      <Stack
        component="section"
        aria-label={label}
        aria-busy={transcriptLoading || undefined}
        onPointerDownCapture={revealMessageInteraction}
        onTouchStartCapture={revealMessageInteraction}
        onWheelCapture={revealTranscript}
        onFocusCapture={revealMessageInteraction}
        onKeyDownCapture={revealTranscript}
        className="chat-scroll-region ponderosa-scroll"
        ref={scroll.scrollRef}
        spacing={0}
        tabIndex={0}
        onScroll={scroll.onScroll}
        sx={{
          position: "relative",
          px: composerLane ? { ...padding, md: 0, lg: 0 } : padding,
          "--chat-message-frame-width": composerLane ? { md: "100%" } : undefined,
          py: { xs: 1, sm: 1.5 },
          pb: 3,
          height: "100%",
          minHeight: 0,
          overflowY: "auto",
          overflowX: "hidden",
          // Native anchoring can lose its reading row when a preview is removed.
          // Let the bounded row snapshot own the displacement in every engine.
          overflowAnchor: "none",
          overscrollBehavior: "contain",
        }}
      >
        <Stack
          ref={scroll.contentRef}
          spacing={0}
          sx={{
            width: composerLane
              ? { xs: `min(${contentWidth}px, 100%)`, md: composerSurfaceWidth.md, xl: composerSurfaceWidth.xl }
              : `min(${contentWidth}px, 100%)`,
            minHeight: "100%",
            minWidth: 0,
            flexShrink: 0,
            alignSelf: "center",
            justifyContent: "flex-end",
          }}
        >
          {beforeMessages}
          <ChatPagination page={history ? { ...history, onLoadEarlier: loadEarlier } : undefined} />
          {initialTranscript ? <div ref={rowsRef} style={{ minWidth: 0 }}>{renderedChildren}</div> : renderedChildren}
          {showOutgoingMessage && !outgoingInTimeline ? <OutgoingMessageRow canonicalCommunicationIds={canonicalCommunicationIds} /> : null}
          {isEmpty && empty ? typeof empty === "string" ? <Alert severity="info">{empty}</Alert> : empty : null}
        </Stack>
      </Stack>
      </ReadingSnapshot>
      {transcriptLoading ? <span role="status" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" }}>Loading Chat messages…</span> : null}
      {overlay}
      <ScrollToLatestButton
        visible={Boolean(latestAction?.historical) || scroll.showScrollToLatest}
        label={latestAction?.historical ? "Return to Latest" : assistantChrome?.assistantAgentId ? "Scroll to latest" : undefined}
        onClick={() => {
          latestAction?.onClick();
          scroll.scrollToLatest();
        }}
      />
      </Box>
      {bottomPanel}
    </Box>
  );
}
