import { readBrowserStorage, removeBrowserStorage, writeBrowserStorage } from "./browserStorage";
import { createClientId } from "./clientId";

// The paired entry survives document changes. Remember which half this tab last visited.
const lastEntryKey = "ponderosa.chat-move-history";
let active: {
  id: string;
  href: string;
  dismiss(restoreFocus: boolean): void;
  returning: boolean;
} | undefined;
let retreating: string | undefined;
let advancing: string | undefined;

function rememberBase(id: string): void {
  writeBrowserStorage("sessionStorage", lastEntryKey, `base:${id}\n${window.location.href}`);
}

export function openChatMoveHistory(dismiss: (restoreFocus: boolean) => void): () => void {
  const { chatMoveAlias: alias, chatMoveBase: _base, chatMovePicker: _picker, ...state } = window.history.state ?? {};
  const entry = { id: typeof alias === "string" ? alias : createClientId(), href: window.location.href, dismiss, returning: false };
  if (typeof alias === "string") {
    window.history.replaceState({ ...state, chatMovePicker: entry.id }, "");
  } else {
    window.history.replaceState({ ...state, chatMoveBase: entry.id }, "");
    window.history.pushState({ ...state, chatMovePicker: entry.id }, "");
  }
  advancing = undefined;
  retreating = undefined;
  removeBrowserStorage("sessionStorage", lastEntryKey);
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

export function settleChatMoveHistory(restoringDocument = false): boolean {
  const state = window.history.state;
  const picker: string | undefined = state?.chatMovePicker ?? state?.chatMoveAlias;
  const base: string | undefined = state?.chatMoveBase;
  const [previous, baseHref] = readBrowserStorage("sessionStorage", lastEntryKey)?.split("\n", 2) ?? [];
  if (restoringDocument) retreating = undefined;
  if (restoringDocument || !picker) advancing = undefined;
  const entry = active;
  if (entry && (state?.chatMovePicker !== entry.id || restoringDocument)) {
    active = undefined;
    const samePage = entry.href === window.location.href && !picker;
    if (!entry.returning) entry.dismiss(samePage);
    if (samePage && base === entry.id) {
      rememberBase(base);
      return true;
    }
  }
  if (picker && picker !== active?.id) {
    if (retreating === picker || advancing === picker) return true;
    if (previous === `base:${picker}`) {
      // Forward can have a real successor even when its existence is opaque.
      // If it has none, the alias stays on this Chat and Back skips its twin.
      const { chatMovePicker: _picker, ...rest } = state;
      const href = baseHref?.startsWith(window.location.origin + "/") ? baseHref : undefined;
      window.history.replaceState({ ...rest, chatMoveAlias: picker }, "", href);
      writeBrowserStorage("sessionStorage", lastEntryKey, `alias:${picker}`);
      advancing = picker;
      window.history.forward();
    } else {
      writeBrowserStorage("sessionStorage", lastEntryKey, `base:${picker}`);
      retreating = picker;
      window.history.back();
    }
    return true;
  }
  retreating = undefined;
  if (base && previous === `alias:${base}`) {
    removeBrowserStorage("sessionStorage", lastEntryKey);
    window.history.back();
    return true;
  }
  if (base) rememberBase(base);
  else removeBrowserStorage("sessionStorage", lastEntryKey);
  return false;
}

export function replaceChatMoveRoute(path: string): void {
  // The picker twin survives a route replacement on this history entry.
  const state = window.history.state;
  window.history.replaceState(state, "", path);
  if (state?.chatMoveBase) rememberBase(state.chatMoveBase);
}

export function navigateChatMoveRoute(path: string, replace?: boolean): void {
  const state = window.history.state;
  if (state?.chatMovePicker || state?.chatMoveAlias) {
    const entry = active;
    active = undefined;
    if (entry && !entry.returning) entry.dismiss(false);
    window.history.replaceState(null, "", path);
  } else if (replace) {
    replaceChatMoveRoute(path);
    return;
  } else {
    window.history.pushState(null, "", path);
  }
  removeBrowserStorage("sessionStorage", lastEntryKey);
}
