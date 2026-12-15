import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { readChatScrollPosition, writeChatState } from "../../chatState";
import { CHAT_MESSAGE_NAVIGATION_EVENT } from "../../messageFocus";
import { revealChatScrollbar, scrollChatToBottom } from "./scroll";
import type { ChatFollowLatest } from "./contracts";

const anchorSelector = ".chat-message-frame[id], [data-chat-scroll-row][id]";
const anchorElement = (row: HTMLElement) => row.querySelector<HTMLElement>(".chat-message-body") ?? row;
const scrollEnd = (element: HTMLElement) => Math.max(0, element.scrollHeight - element.clientHeight);
const atBottom = (element: HTMLElement) => scrollEnd(element) - element.scrollTop <= 1;
// Safari reports positions outside the scrollable range during rubber-band scrolling.
const scrollPosition = (element: HTMLElement) => Math.min(scrollEnd(element), Math.max(0, element.scrollTop));

export interface ChatScrollController {
  scrollRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  showScrollToLatest: boolean;
  onScroll(): void;
  scrollToLatest(): void;
  preparePrepend(): void;
}

export function useChatScroll(
  layoutKey: string,
  follow: ChatFollowLatest = { kind: "latest" },
): ChatScrollController {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const firstLayout = useRef(true);
  const restoredStorageKey = useRef<string>();
  const restoreDistance = useRef<number>();
  const readingAnchor = useRef<{ id: string; key?: string; offset: number; orderKey?: string }[]>([]);
  // Keep programmatic position changes from being interpreted as reader intent.
  const position = useRef({ top: 0, height: 0, viewport: 0 });
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);

  const recordPosition = (region: HTMLElement) => {
    position.current = { top: scrollPosition(region), height: region.scrollHeight, viewport: region.clientHeight };
  };

  const captureAnchor = useCallback(() => {
    const region = scrollRef.current;
    if (!region?.clientHeight || followLatest.current) return;
    const bounds = region.getBoundingClientRect();
    const rows = [...region.querySelectorAll<HTMLElement>(anchorSelector)].map(node => {
      const rect = anchorElement(node).getBoundingClientRect();
      return { id: node.id, key: node.dataset.chatScrollRow, offset: rect.top - bounds.top, bottom: rect.bottom, orderKey: node.dataset.historyOrderKey };
    });
    const index = rows.findIndex(row => row.bottom > bounds.top && row.offset < bounds.height);
    if (index < 0) return;
    // Store the neighboring offsets as well. A cancelled preview or removed
    // Decision can disappear before the next layout effect has run.
    readingAnchor.current = [rows[index]!];
    for (let distance = 1; distance < rows.length; distance++) {
      if (rows[index + distance]) readingAnchor.current.push(rows[index + distance]!);
      if (rows[index - distance]) readingAnchor.current.push(rows[index - distance]!);
    }
  }, []);

  const scrollToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    followLatest.current = true;
    readingAnchor.current = [];
    restoreDistance.current = undefined;
    scrollChatToBottom(element);
    recordPosition(element);
    if (follow.storageKey) writeChatState(follow.storageKey, JSON.stringify({top:position.current.top, followLatest:true}));
    setShowScrollToLatest(false);
    follow.onPositionChange?.(element, true);
  }, [follow.onPositionChange, follow.storageKey]);

  const preservePosition = useCallback(() => {
    const region = scrollRef.current;
    if (!region?.clientHeight) return;
    const previous = position.current;
    const top = scrollPosition(region);
    if (top !== previous.top && previous.viewport === region.clientHeight && previous.height === region.scrollHeight) return;
    // A scroll can reach the old end before the resize and scroll handlers run.
    // With native scroll anchoring disabled, resizing alone cannot move top forward.
    const previousEnd = previous.height - previous.viewport;
    if (!followLatest.current && top > previous.top && (Math.abs(previousEnd - top) <= 1 || atBottom(region))) {
      scrollToLatest();
      return;
    }
    if (followLatest.current) {
      if (!atBottom(region)) scrollChatToBottom(region);
    } else {
      const bounds = region.getBoundingClientRect();
      for (const anchor of readingAnchor.current) {
        const node = region.querySelector<HTMLElement>(anchor.key
          ? `[data-chat-scroll-row="${CSS.escape(anchor.key)}"]` : `#${CSS.escape(anchor.id)}`);
        if (!node) continue;
        const delta = anchorElement(node).getBoundingClientRect().top - bounds.top - anchor.offset;
        if (Math.abs(delta) > .5) region.scrollTop += delta;
        if (anchor !== readingAnchor.current[0]) captureAnchor();
        break;
      }
    }
    recordPosition(region);
  }, [captureAnchor, scrollToLatest]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    // Hidden Chat tabs have no scroll geometry. Restore when their layout becomes visible.
    if (!element?.clientHeight || follow.readingPosition?.loading) return;
    if (follow.storageKey && restoredStorageKey.current !== follow.storageKey) {
      restoredStorageKey.current = follow.storageKey;
      const saved = readChatScrollPosition(follow.storageKey);
      if (saved.top !== undefined) {
        const anchor = follow.readingPosition?.anchor ?? saved.anchor;
        const node = anchor && element.querySelector<HTMLElement>(`#${CSS.escape(anchor.messageId)}`);
        element.scrollTop = anchor && node
          ? element.scrollTop + anchorElement(node).getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset
          : saved.top;
        followLatest.current = saved.followLatest ?? (!anchor && atBottom(element));
        if (followLatest.current) scrollChatToBottom(element);
        setShowScrollToLatest(!followLatest.current);
        follow.onPositionChange?.(element, followLatest.current);
        firstLayout.current = false;
        recordPosition(element);
        captureAnchor();
        return;
      }
    }
    if (restoreDistance.current !== undefined) {
      if (!readingAnchor.current.length && !followLatest.current) {
        element.scrollTop = element.scrollHeight - restoreDistance.current;
        captureAnchor();
      }
      restoreDistance.current = undefined;
    }
    if (firstLayout.current) {
      scrollChatToBottom(element);
      recordPosition(element);
      firstLayout.current = false;
    }
    preservePosition();
    if (followLatest.current) {
      setShowScrollToLatest(false);
      follow.onPositionChange?.(element, true);
    }
  }, [layoutKey, follow.storageKey, follow.readingPosition?.anchor, follow.readingPosition?.loading, preservePosition]);

  useLayoutEffect(() => {
    if (!follow.readingPosition?.loading && follow.followResizes !== false) preservePosition();
  });

  useLayoutEffect(() => {
    const element = scrollRef.current, content = contentRef.current;
    if (!element || !content || follow.followResizes === false || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!follow.readingPosition?.loading) preservePosition();
    });
    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, [follow.followResizes, follow.readingPosition?.loading, preservePosition]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const navigateToMessage = (event: Event) => {
      const requested = (event as CustomEvent<number>).detail;
      followLatest.current = requested >= element.scrollHeight - element.clientHeight - 1;
      readingAnchor.current = [];
      setShowScrollToLatest(!followLatest.current);
    };
    element.addEventListener(CHAT_MESSAGE_NAVIGATION_EVENT, navigateToMessage);
    return () => element.removeEventListener(CHAT_MESSAGE_NAVIGATION_EVENT, navigateToMessage);
  }, []);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element?.clientHeight || follow.readingPosition?.loading) return;
    revealChatScrollbar(element);
    const previous = position.current;
    if (previous.viewport !== element.clientHeight || previous.height !== element.scrollHeight) {
      preservePosition();
      return;
    }
    const top = scrollPosition(element);
    if (top === previous.top) return;
    followLatest.current = top > previous.top && atBottom(element);
    recordPosition(element);
    setShowScrollToLatest(!followLatest.current);
    if (followLatest.current) readingAnchor.current = [];
    else captureAnchor();
    follow.onPositionChange?.(element, followLatest.current);
    if (follow.storageKey) {
      const reading = readingAnchor.current[0];
      writeChatState(follow.storageKey, reading ? JSON.stringify({
        top,
        anchor: { messageId: reading.id, orderKey: reading.orderKey ?? "", offset: reading.offset },
      }) : JSON.stringify({top, followLatest:followLatest.current}));
    }
  }, [follow.storageKey, follow.readingPosition?.loading, follow.onPositionChange, captureAnchor, preservePosition]);

  const preparePrepend = useCallback(() => {
    const element = scrollRef.current;
    if (element) restoreDistance.current = element.scrollHeight - element.scrollTop;
  }, []);

  return {
    scrollRef,
    contentRef,
    showScrollToLatest,
    onScroll,
    scrollToLatest,
    preparePrepend,
  };
}
