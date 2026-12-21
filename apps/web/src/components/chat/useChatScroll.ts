import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { readChatScrollPosition, writeChatState } from "../../chatState";
import { CHAT_MESSAGE_NAVIGATION_EVENT } from "../../messageFocus";
import { CHAT_PRESERVE_READING_POSITION_EVENT, revealChatScrollbar, scrollChatToBottom } from "./scroll";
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
  protectReadingIntent = false,
): ChatScrollController {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const scrollInput = useRef({ until: 0, away: false });
  const touching = useRef(false);
  const touchSettling = useRef(false);
  const pendingScroll = useRef<number>();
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
    scrollInput.current.until = 0;
    touching.current = false;
    touchSettling.current = false;
    readingAnchor.current = [];
    restoreDistance.current = undefined;
    scrollChatToBottom(element);
    recordPosition(element);
    if (follow.storageKey) writeChatState(follow.storageKey, JSON.stringify({top:position.current.top, followLatest:true}));
    setShowScrollToLatest(false);
    follow.onPositionChange?.(element, true);
  }, [follow.onPositionChange, follow.storageKey]);

  const preservePosition = useCallback((restoreAnchor = false) => {
    const region = scrollRef.current;
    if (!region?.clientHeight) return;
    if (touching.current || touchSettling.current) return;
    const previous = position.current;
    const top = scrollPosition(region);
    const resized = previous.viewport !== region.clientHeight || previous.height !== region.scrollHeight;
    if (!restoreAnchor && !resized && top !== previous.top) return;
    // A scroll can reach the old end before the resize and scroll handlers run.
    // With native scroll anchoring disabled, resizing alone cannot move top forward.
    const previousEnd = previous.height - previous.viewport;
    if (resized && !restoreAnchor && !followLatest.current && top > previous.top &&
      (Math.abs(previousEnd - top) <= 1 || atBottom(region))) {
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
      scrollInput.current = { until: performance.now() + 1000, away: true };
      readingAnchor.current = [];
      setShowScrollToLatest(!followLatest.current);
    };
    const preserveReadingPosition = () => {
      followLatest.current = false;
      recordPosition(element);
      captureAnchor();
      setShowScrollToLatest(true);
    };
    element.addEventListener(CHAT_MESSAGE_NAVIGATION_EVENT, navigateToMessage);
    element.addEventListener(CHAT_PRESERVE_READING_POSITION_EVENT, preserveReadingPosition);
    return () => {
      element.removeEventListener(CHAT_MESSAGE_NAVIGATION_EVENT, navigateToMessage);
      element.removeEventListener(CHAT_PRESERVE_READING_POSITION_EVENT, preserveReadingPosition);
    };
  }, [captureAnchor]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element || !protectReadingIntent) return;
    let touchY: number | undefined;
    let draggingScrollbar = false;
    let settleTimer: number | undefined;
    const settleTouch = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        touchSettling.current = false;
        preservePosition(true);
      }, 180);
    };
    const endTouch = () => {
      if (!touching.current) return;
      touching.current = false;
      touchSettling.current = true;
      settleTouch();
    };
    const markInput = (away: boolean) => { scrollInput.current = { until: performance.now() + 300, away }; };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || !event.deltaY) return;
      markInput(event.deltaY < 0);
    };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (event.defaultPrevented || target?.closest("input, textarea, select, [contenteditable=true]")) return;
      if (["ArrowUp", "PageUp", "Home", "ArrowDown", "PageDown", "End"].includes(event.key)) {
        markInput(["ArrowUp", "PageUp", "Home"].includes(event.key));
      } else if (event.key === " " && target === element) markInput(event.shiftKey);
    };
    const touchmove = (event: TouchEvent) => {
      const y = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
      if (y !== undefined && touchY !== undefined && y !== touchY) {
        touching.current = true;
        touchSettling.current = false;
        window.clearTimeout(settleTimer);
        markInput(y > touchY);
      }
      touchY = y;
    };
    const startTouch = (event: TouchEvent) => { touchY = event.touches[0]?.clientY; };
    const startDrag = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.target !== element || event.button !== 0) return;
      const bounds = element.getBoundingClientRect();
      if (event.clientX < bounds.right - Math.max(8, element.offsetWidth - element.clientWidth)) return;
      draggingScrollbar = true;
      markInput(true);
    };
    const moveDrag = (event: PointerEvent) => {
      if (draggingScrollbar && (event.buttons & 1)) markInput(true);
    };
    const endDrag = () => {
      if (!draggingScrollbar) return;
      draggingScrollbar = false;
      markInput(true);
    };
    element.addEventListener("wheel", wheel, { passive: true });
    element.addEventListener("keydown", keydown);
    element.addEventListener("touchstart", startTouch, { passive: true });
    element.addEventListener("touchmove", touchmove, { passive: true });
    element.addEventListener("touchend", endTouch, { passive: true });
    element.addEventListener("touchcancel", endTouch, { passive: true });
    element.addEventListener("scroll", settleInertia, { passive: true });
    function settleInertia() { if (touchSettling.current) settleTouch(); }
    element.addEventListener("pointerdown", startDrag);
    window.addEventListener("pointermove", moveDrag, { passive: true });
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    return () => {
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("keydown", keydown);
      element.removeEventListener("touchstart", startTouch);
      element.removeEventListener("touchmove", touchmove);
      element.removeEventListener("touchend", endTouch);
      element.removeEventListener("touchcancel", endTouch);
      element.removeEventListener("scroll", settleInertia);
      window.clearTimeout(settleTimer);
      touching.current = false;
      touchSettling.current = false;
      element.removeEventListener("pointerdown", startDrag);
      window.removeEventListener("pointermove", moveDrag);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", endDrag);
      if (pendingScroll.current !== undefined) cancelAnimationFrame(pendingScroll.current);
      pendingScroll.current = undefined;
    };
  }, [protectReadingIntent, preservePosition]);

  const onScroll = useCallback(() => {
    const reconcileScroll = (afterInput: boolean) => {
      const element = scrollRef.current;
      if (!element?.clientHeight || follow.readingPosition?.loading) return;
      revealChatScrollbar(element);
      const previous = position.current;
      const touchActive = touching.current || touchSettling.current;
      if (!touchActive && (previous.viewport !== element.clientHeight || previous.height !== element.scrollHeight)) {
        preservePosition();
        return;
      }
      const top = scrollPosition(element);
      if (top === previous.top) return;
      const input = scrollInput.current;
      const following = followLatest.current;
      const hasIntent = (touchActive || performance.now() < input.until) && (!following || input.away);
      const movedFromAnchor = following ? !atBottom(element) : readingAnchor.current.length > 0;
      if (protectReadingIntent && movedFromAnchor && !hasIntent) {
        // Safari can report a compositor scroll before delivering its input.
        if (!afterInput) {
          pendingScroll.current ??= requestAnimationFrame(() => {
            pendingScroll.current = undefined;
            reconcileScroll(true);
          });
          return;
        }
        preservePosition(true);
        return;
      }
      followLatest.current = atBottom(element) && (following || top > previous.top);
      recordPosition(element);
      setShowScrollToLatest(!followLatest.current);
      if (followLatest.current) {
        scrollInput.current.until = 0;
        readingAnchor.current = [];
      } else captureAnchor();
      follow.onPositionChange?.(element, followLatest.current);
      if (follow.storageKey) {
        const reading = readingAnchor.current[0];
        writeChatState(follow.storageKey, reading ? JSON.stringify({
          top,
          anchor: { messageId: reading.id, orderKey: reading.orderKey ?? "", offset: reading.offset },
        }) : JSON.stringify({top, followLatest:followLatest.current}));
      }
    };
    reconcileScroll(false);
  }, [follow.storageKey, follow.readingPosition?.loading, follow.onPositionChange, captureAnchor, preservePosition, protectReadingIntent]);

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
