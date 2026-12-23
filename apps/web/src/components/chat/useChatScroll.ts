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
  beforeLayout(): void;
}

export function useChatScroll(
  layoutKey: string,
  follow: ChatFollowLatest = { kind: "latest" },
  protectReadingIntent = false,
  onReadEarlier?: () => void,
): ChatScrollController {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const pendingInput = useRef<{ direction: number; event: Event; end?: number }>();
  const touching = useRef(false);
  const touchSettling = useRef(false);
  const pendingScroll = useRef<number>();
  const firstLayout = useRef(true);
  const previousLayoutKey = useRef<string>();
  const restoredStorageKey = useRef<string>();
  const readingAnchor = useRef<{ node: HTMLElement; id: string; key?: string; offset: number; contentTop: number; orderKey?: string }[]>([]);
  const indexedRows = useRef<HTMLElement[]>();
  const previousMotion = useRef({ at: -Infinity, direction: 0 });
  const navigationTarget = useRef<number>();
  const earlierFrame = useRef<number>();
  const readEarlier = useRef(onReadEarlier);
  readEarlier.current = onReadEarlier;
  const pendingSave = useRef<{ key: string; value: string; timer: number }>();

  const considerEarlier = useCallback((top: number, previousTop: number) => {
    if (top >= previousTop || top > 320 || navigationTarget.current !== undefined || earlierFrame.current !== undefined) return;
    earlierFrame.current = requestAnimationFrame(() => {
      earlierFrame.current = undefined;
      // Recheck after the current commit. A prepend could have already moved
      // the anchored viewport away from the threshold before this frame.
      const region = scrollRef.current;
      if (region?.clientHeight && navigationTarget.current === undefined &&
        scrollPosition(region) <= 320 && document.visibilityState === "visible") readEarlier.current?.();
    });
  }, []);
  // Keep programmatic position changes from being interpreted as reader intent.
  const position = useRef({ top: 0, height: 0, viewport: 0 });
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);

  const clearInput = useCallback(() => {
    pendingInput.current = undefined;
    previousMotion.current = { at: -Infinity, direction: 0 };
    touching.current = false;
    touchSettling.current = false;
  }, []);

  const acknowledgeInput = useCallback((top: number, previousTop: number) => {
    const input = pendingInput.current;
    if (!input) return false;
    if (input.event.defaultPrevented) {
      pendingInput.current = undefined;
      return false;
    }
    const direction = Math.sign(top - previousTop);
    if (!direction || (input.direction && input.direction !== direction)) return false;
    // End has a destination. A delayed compositor frame can still be part
    // of the same key press after the ordinary gesture window has elapsed.
    if (input.end !== undefined) return true;
    pendingInput.current = undefined;
    previousMotion.current = { at: performance.now(), direction };
    return true;
  }, []);

  const hasReadingMotion = useCallback((top: number, previousTop: number) => {
    if (acknowledgeInput(top, previousTop)) return true;
    const motion = previousMotion.current;
    // The first upward sample can still be inside the bottom tolerance.
    // Keep its authority while the gesture advances out of that range.
    return !pendingInput.current && (!followLatest.current || motion.direction < 0) &&
      Math.sign(top - previousTop) === motion.direction && performance.now() - motion.at < 180;
  }, [acknowledgeInput]);

  const followFromInput = useCallback((region: HTMLElement, reachedOldEnd = false) => {
    const end = pendingInput.current?.end;
    followLatest.current = reachedOldEnd || atBottom(region) || (end !== undefined && region.scrollTop >= end - 1);
    if (followLatest.current && end !== undefined) {
      pendingInput.current = undefined;
      if (!atBottom(region)) scrollChatToBottom(region);
    }
  }, []);

  const recordPosition = (region: HTMLElement) => {
    position.current = { top: scrollPosition(region), height: region.scrollHeight, viewport: region.clientHeight };
  };

  const captureAnchor = useCallback(() => {
    const region = scrollRef.current;
    if (!region?.clientHeight || followLatest.current) return;
    const bounds = region.getBoundingClientRect();
    const rows = indexedRows.current ??= Array.from(region.querySelectorAll<HTMLElement>(anchorSelector))
      .filter(node => !node.parentElement?.closest(anchorSelector));
    // Timeline rows are in document order. Find the first visible frame with
    // logarithmic geometry reads, then keep only nearby replacement anchors.
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid]!.getBoundingClientRect().bottom > bounds.top) high = mid;
      else low = mid + 1;
    }
    const top = region.scrollTop;
    const first = rows[low];
    readingAnchor.current = !first || first.getBoundingClientRect().top >= bounds.bottom ? [] :
      [low, low + 1, low - 1, low + 2, low - 2].flatMap(index => {
        const node = rows[index];
        if (!node) return [];
        const offset = anchorElement(node).getBoundingClientRect().top - bounds.top;
        return [{ node, id: node.id, key: node.dataset.chatScrollRow, offset, contentTop: offset + top, orderKey: node.dataset.historyOrderKey }];
      });
  }, []);

  const flushSave = useCallback(() => {
    const pending = pendingSave.current;
    if (!pending) return;
    pendingSave.current = undefined;
    window.clearTimeout(pending.timer);
    writeChatState(pending.key, pending.value);
  }, []);

  useLayoutEffect(() => {
    window.addEventListener("pagehide", flushSave);
    return () => {
      window.removeEventListener("pagehide", flushSave);
      flushSave();
    };
  }, [flushSave, follow.storageKey]);

  const scrollToLatest = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    followLatest.current = true;
    clearInput();
    navigationTarget.current = undefined;
    readingAnchor.current = [];
    flushSave();
    scrollChatToBottom(element);
    recordPosition(element);
    if (follow.storageKey) writeChatState(follow.storageKey, JSON.stringify({top:position.current.top, followLatest:true}));
    setShowScrollToLatest(false);
    follow.onPositionChange?.(element, true);
  }, [clearInput, follow.onPositionChange, follow.storageKey, flushSave]);

  const updateReadingState = useCallback((region: HTMLElement) => {
    captureAnchor();
    setShowScrollToLatest(!followLatest.current);
    follow.onPositionChange?.(region, followLatest.current);
    if (!follow.storageKey) return;
    const reading = readingAnchor.current.find(anchor => anchor.orderKey) ?? readingAnchor.current[0];
    const value = JSON.stringify(reading && !followLatest.current ? {
      top: position.current.top,
      anchor: { messageId: reading.id, orderKey: reading.orderKey ?? "", offset: reading.offset },
    } : { top: position.current.top, followLatest: followLatest.current });
    window.clearTimeout(pendingSave.current?.timer);
    pendingSave.current = { key: follow.storageKey, value, timer: window.setTimeout(flushSave, 180) };
  }, [captureAnchor, flushSave, follow.onPositionChange, follow.storageKey]);

  const preservePosition = useCallback((layoutChanged = false, restoreIdleDrift = false) => {
    const region = scrollRef.current;
    if (!region?.clientHeight) return;
    const previous = position.current;
    const raw = region.scrollTop;
    const top = scrollPosition(region);
    const resized = previous.viewport !== region.clientHeight || previous.height !== region.scrollHeight;
    if (!layoutChanged && !resized && !restoreIdleDrift) return;
    // Rubber-band samples are not scroll commands. A subsequent in-range
    // frame can apply any remaining displacement against the same snapshot.
    if (Math.abs(raw - top) > 1) return;
    const moved = Math.abs(top - previous.top) > .5;
    const clamped = previous.top > scrollEnd(region) && atBottom(region);
    const inputActive = moved && !clamped && (hasReadingMotion(top, previous.top) ||
      !protectReadingIntent || touching.current || touchSettling.current || navigationTarget.current !== undefined);
    // A keyboard/compositor scroll can reach the old end before the browser
    // delivers the scroll event that follows an accompanying layout change.
    const reachedOldEnd = inputActive && resized && top > previous.top && Math.abs(previous.height - previous.viewport - top) <= 1;
    if (inputActive) {
      followFromInput(region, reachedOldEnd);
      if (!reachedOldEnd) considerEarlier(top, previous.top);
    }
    if (followLatest.current) {
      if (!atBottom(region)) scrollChatToBottom(region);
      readingAnchor.current = [];
    } else {
      const bounds = region.getBoundingClientRect();
      for (const anchor of readingAnchor.current) {
        const node = region.contains(anchor.node) ? anchor.node : region.querySelector<HTMLElement>(anchor.key
          ? `[data-chat-scroll-row="${CSS.escape(anchor.key)}"]` : `#${CSS.escape(anchor.id)}`);
        if (!node) continue;
        const offset = anchorElement(node).getBoundingClientRect().top - bounds.top;
        // A geometry notification can arrive before an unintended scroll.
        // Keep live movement only when the reader owns it, just as on scroll.
        const keepLiveMotion = !restoreIdleDrift && (!protectReadingIntent || inputActive);
        const delta = keepLiveMotion ? offset + raw - anchor.contentTop : offset - anchor.offset;
        if (Math.abs(delta) > .5) region.scrollTop = raw + delta;
        break;
      }
    }
    recordPosition(region);
    if (layoutChanged || resized) indexedRows.current = undefined;
    updateReadingState(region);
  }, [considerEarlier, followFromInput, hasReadingMotion, protectReadingIntent, updateReadingState]);

  const beforeLayout = useCallback(() => {
    const region = scrollRef.current;
    if (!region?.clientHeight || follow.readingPosition?.loading) return;
    const previous = position.current;
    const resized = previous.height !== region.scrollHeight || previous.viewport !== region.clientHeight;
    const top = scrollPosition(region);
    if (Math.abs(region.scrollTop - top) > 1) return;
    if (top !== previous.top) {
      const clamped = resized && previous.top > scrollEnd(region) && atBottom(region);
      const inputActive = !clamped && (hasReadingMotion(top, previous.top) ||
        !resized && !protectReadingIntent || touching.current || touchSettling.current || navigationTarget.current !== undefined);
      if (inputActive) {
        const reachedOldEnd = resized && pendingInput.current?.end !== undefined && top > previous.top &&
          Math.abs(previous.height - previous.viewport - top) <= 1;
        followFromInput(region, reachedOldEnd);
        if (!reachedOldEnd) considerEarlier(top, previous.top);
        recordPosition(region);
        if (resized) indexedRows.current = undefined;
        captureAnchor();
        return;
      }
    }
    if (!resized && top === previous.top) captureAnchor();
  }, [captureAnchor, considerEarlier, follow.readingPosition?.loading, followFromInput, hasReadingMotion, protectReadingIntent]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    // Hidden Chat tabs have no scroll geometry. Restore when their layout becomes visible.
    if (!element?.clientHeight || follow.readingPosition?.loading) {
      clearInput();
      return;
    }
    if (follow.storageKey && restoredStorageKey.current !== follow.storageKey) {
      clearInput();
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
        firstLayout.current = false;
        indexedRows.current = undefined;
        recordPosition(element);
        updateReadingState(element);
        return;
      }
    }
    if (firstLayout.current) {
      scrollChatToBottom(element);
      recordPosition(element);
      firstLayout.current = false;
    }
    if (follow.followResizes !== false || previousLayoutKey.current !== layoutKey) preservePosition(true);
    previousLayoutKey.current = layoutKey;
  });

  useLayoutEffect(() => {
    const element = scrollRef.current, content = contentRef.current;
    if (!element || !content || follow.followResizes === false || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!follow.readingPosition?.loading) preservePosition(true);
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
      navigationTarget.current = requested;
      followLatest.current = requested >= scrollEnd(element) - 1;
      clearInput();
      readingAnchor.current = [];
      setShowScrollToLatest(!followLatest.current);
    };
    const preserveReadingPosition = () => {
      clearInput();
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
  }, [captureAnchor, clearInput]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    let touchY: number | undefined;
    let draggingScrollbar = false;
    let settleTimer: number | undefined;
    const settleTouch = () => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        touchSettling.current = false;
      }, 180);
    };
    const endTouch = () => {
      if (!touching.current) return;
      touching.current = false;
      touchSettling.current = true;
      settleTouch();
    };
    const markInput = (direction: number, event: Event, toEnd = false) => {
      navigationTarget.current = undefined;
      const {top, height, viewport} = position.current;
      const end = toEnd ? scrollEnd(element) : undefined;
      const atRequestedEdge = end === undefined ? top >= height - viewport - 1 : atBottom(element);
      if ((direction < 0 && top <= 0) || (direction > 0 && atRequestedEdge)) {
        pendingInput.current = undefined;
        return;
      }
      if (toEnd) previousMotion.current = { at: -Infinity, direction: 0 };
      pendingInput.current = { direction, event, end };
    };
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.shiftKey || !event.deltaY) return;
      for (const target of event.composedPath()) {
        if (target === element) break;
        if (!(target instanceof Element)) continue;
        const { overflowY, overscrollBehaviorY } = getComputedStyle(target);
        if ((overscrollBehaviorY === "contain" || overscrollBehaviorY === "none") &&
          (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden")) {
          // At a contained edge, neither viewport moves or emits a scroll event.
          pendingInput.current = undefined;
          return;
        }
      }
      markInput(Math.sign(event.deltaY), event);
    };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (event.defaultPrevented || target?.closest("input, textarea, select, [contenteditable=true]")) return;
      if (protectReadingIntent && event.key === "End" && event.isTrusted) {
        for (const ancestor of event.composedPath()) {
          if (ancestor === element) {
            markInput(1, event, true);
            return;
          }
          if (ancestor instanceof HTMLElement && ancestor.scrollHeight > ancestor.clientHeight &&
            /^(auto|scroll)$/.test(getComputedStyle(ancestor).overflowY)) break;
        }
      }
      if (["ArrowUp", "PageUp", "Home", "ArrowDown", "PageDown", "End"].includes(event.key)) {
        markInput(["ArrowUp", "PageUp", "Home"].includes(event.key) ? -1 : 1, event);
      } else if (event.key === " " && target === element) markInput(event.shiftKey ? -1 : 1, event);
    };
    const touchmove = (event: TouchEvent) => {
      const y = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
      if (y !== undefined && touchY !== undefined && y !== touchY) {
        touching.current = true;
        touchSettling.current = false;
        window.clearTimeout(settleTimer);
        markInput(y > touchY ? -1 : 1, event);
      }
      touchY = y;
    };
    const startTouch = (event: TouchEvent) => { touchY = event.touches[0]?.clientY; };
    const startDrag = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.target !== element || event.button !== 0) return;
      const bounds = element.getBoundingClientRect();
      if (event.clientX < bounds.right - Math.max(8, element.offsetWidth - element.clientWidth)) return;
      draggingScrollbar = true;
      markInput(0, event);
    };
    const moveDrag = (event: PointerEvent) => {
      if (draggingScrollbar && (event.buttons & 1)) markInput(0, event);
    };
    const endDrag = () => { draggingScrollbar = false; };
    const cancelDrag = () => { if (draggingScrollbar) resetGesture(); };
    const resetGesture = () => {
      draggingScrollbar = false;
      touchY = undefined;
      window.clearTimeout(settleTimer);
      clearInput();
    };
    const pageHidden = () => { if (document.hidden) resetGesture(); };
    const settleScroll = (event: Event) => {
      if (event.target === element) {
        if (touchSettling.current) settleTouch();
        return;
      }
      const input = pendingInput.current?.event;
      if (event.target instanceof Element && input?.type === "wheel" &&
        input.target instanceof Node && event.target.contains(input.target)) pendingInput.current = undefined;
    };
    element.addEventListener("wheel", wheel, { passive: true });
    element.addEventListener("keydown", keydown);
    element.addEventListener("touchstart", startTouch, { passive: true });
    element.addEventListener("touchmove", touchmove, { passive: true });
    element.addEventListener("touchend", endTouch, { passive: true });
    element.addEventListener("touchcancel", resetGesture, { passive: true });
    element.addEventListener("scroll", settleScroll, { passive: true, capture: true });
    element.addEventListener("pointerdown", startDrag);
    window.addEventListener("pointermove", moveDrag, { passive: true });
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", cancelDrag);
    window.addEventListener("pointerdown", resetGesture, true);
    window.addEventListener("blur", resetGesture);
    document.addEventListener("visibilitychange", pageHidden);
    return () => {
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("keydown", keydown);
      element.removeEventListener("touchstart", startTouch);
      element.removeEventListener("touchmove", touchmove);
      element.removeEventListener("touchend", endTouch);
      element.removeEventListener("touchcancel", resetGesture);
      element.removeEventListener("scroll", settleScroll, true);
      resetGesture();
      element.removeEventListener("pointerdown", startDrag);
      window.removeEventListener("pointermove", moveDrag);
      window.removeEventListener("pointerup", endDrag);
      window.removeEventListener("pointercancel", cancelDrag);
      window.removeEventListener("pointerdown", resetGesture, true);
      window.removeEventListener("blur", resetGesture);
      document.removeEventListener("visibilitychange", pageHidden);
      if (pendingScroll.current !== undefined) cancelAnimationFrame(pendingScroll.current);
      if (earlierFrame.current !== undefined) cancelAnimationFrame(earlierFrame.current);
      pendingScroll.current = undefined;
      earlierFrame.current = undefined;
    };
  }, [clearInput, protectReadingIntent]);

  const onScroll = useCallback(() => {
    const reconcileScroll = (afterInput: boolean) => {
      const element = scrollRef.current;
      if (!element?.clientHeight || follow.readingPosition?.loading) return;
      revealChatScrollbar(element);
      const previous = position.current;
      if (previous.viewport !== element.clientHeight || previous.height !== element.scrollHeight) {
        preservePosition();
        return;
      }
      const top = scrollPosition(element);
      if (top === previous.top || Math.abs(element.scrollTop - top) > 1) return;
      const following = followLatest.current;
      const requested = navigationTarget.current;
      const hasIntent = hasReadingMotion(top, previous.top) || requested !== undefined ||
        touching.current || touchSettling.current;
      if (protectReadingIntent && (following ? !atBottom(element) : readingAnchor.current.length > 0) && !hasIntent) {
        // A compositor scroll can precede its first input event. Only repair
        // an isolated idle move, never movement within an ongoing gesture.
        if (!afterInput) {
          pendingScroll.current ??= requestAnimationFrame(() => {
            pendingScroll.current = undefined;
            reconcileScroll(true);
          });
          return;
        }
        preservePosition(false, true);
        return;
      }
      if (pendingInput.current?.end === undefined) {
        previousMotion.current = { at: performance.now(), direction: Math.sign(top - previous.top) };
      }
      followFromInput(element);
      if (followLatest.current) readingAnchor.current = [];
      recordPosition(element);
      updateReadingState(element);
      if (requested !== undefined) {
        if (Math.abs(top - Math.min(scrollEnd(element), Math.max(0, requested))) <= 1) navigationTarget.current = undefined;
      } else considerEarlier(top, previous.top);
    };
    reconcileScroll(false);
  }, [considerEarlier, follow.readingPosition?.loading, followFromInput, hasReadingMotion, preservePosition, protectReadingIntent, updateReadingState]);

  return {
    scrollRef,
    contentRef,
    showScrollToLatest,
    onScroll,
    scrollToLatest,
    beforeLayout,
  };
}
