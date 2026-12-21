import { createClientId } from "./clientId";

let active: {
  id: string;
  href: string;
  dismiss(restoreFocus: boolean): void;
  returning?: boolean;
} | undefined;

export function openChatMoveHistory(dismiss: (restoreFocus: boolean) => void): () => void {
  const entry = { id: createClientId(), href: window.location.href, dismiss, returning: false };
  window.history.pushState({
    ...window.history.state,
    chatMovePicker: entry.id,
  }, "");
  window.history.replaceState({ ...window.history.state, chatMovePosition: window.history.length }, "");
  active = entry;
  return () => {
    if (active !== entry || entry.returning) return;
    if (window.history.state?.chatMovePicker !== entry.id) {
      active = undefined;
      return;
    }
    entry.returning = true;
    window.history.back();
  };
}

export function skipStaleChatMove(fromPath?: string): boolean {
  const state = window.history.state;
  if (!state?.chatMovePicker || state.chatMovePicker === active?.id || window.history.length < 2) return false;
  const path = window.location.pathname + window.location.search;
  const navigation = (window as Window & { navigation?: {
    canGoForward: boolean;
    activation?: { navigationType: string; from?: { index: number }; entry?: { index: number } };
  } }).navigation;
  const hasNext = navigation?.canGoForward ?? window.history.length > state.chatMovePosition;
  const activation = navigation?.activation;
  const forwardAfterDocumentChange = fromPath === undefined && activation?.navigationType === "traverse"
    && activation.from && activation.from.index >= 0 && (activation.entry?.index ?? -1) > activation.from.index;
  // If a real destination follows the old picker, keep moving Forward to it.
  // At the end of the stack or after reload, return to the underlying page.
  if (hasNext && (fromPath === path || forwardAfterDocumentChange)) window.history.forward();
  else window.history.back();
  return true;
}

export function handleChatMovePop(fromPath: string): boolean {
  const entry = active;
  const marker = window.history.state?.chatMovePicker;
  if (entry && marker !== entry.id) {
    active = undefined;
    const samePage = entry.href === window.location.href;
    if (!entry.returning) entry.dismiss(samePage);
    if (samePage && !marker) return true;
  }
  return skipStaleChatMove(fromPath);
}

export function replaceChatMoveOnNavigation(): boolean {
  if (!window.history.state?.chatMovePicker) return false;
  const entry = active;
  active = undefined;
  if (entry && !entry.returning) entry.dismiss(false);
  return true;
}
