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

function rememberEntry(kind: "base" | "alias" | "return", id: string): void {
  writeBrowserStorage("sessionStorage", lastEntryKey, `${kind}:${id}\n${window.location.href}`);
}

function replaceEntry(state: object, href: string | undefined): void {
  window.history.replaceState(state, "", href?.startsWith(window.location.origin + "/") ? href : undefined);
}

export function openChatMoveHistory(dismiss: (restoreFocus: boolean) => void): () => void {
  const { chatMoveAlias: alias, chatMoveBase: _base, chatMovePicker: _picker, ...state } = window.history.state ?? {};
  const entry = { id: typeof alias === "string" ? alias : createClientId(), href: window.location.href, dismiss, returning: false };
  if (typeof alias === "string") {
    window.history.replaceState({ ...state, chatMovePicker: entry.id }, "");
    rememberEntry("return", entry.id);
  } else {
    window.history.replaceState({ ...state, chatMoveBase: entry.id }, "");
    window.history.pushState({ ...state, chatMovePicker: entry.id }, "");
    removeBrowserStorage("sessionStorage", lastEntryKey);
  }
  advancing = undefined;
  retreating = undefined;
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

export function settleChatMoveHistory(restoringDocument = false): "traversing" | "normalized" | undefined {
  const state = window.history.state;
  const picker: string | undefined = state?.chatMovePicker ?? state?.chatMoveAlias;
  const base: string | undefined = state?.chatMoveBase;
  const [previous, previousHref] = readBrowserStorage("sessionStorage", lastEntryKey)?.split("\n", 2) ?? [];
  const fromAlias = base && previous === `alias:${base}`;
  // A view replaced on the duplicate belongs to the surviving entry too.
  const returningToBase = base && previous === `return:${base}`;
  if (fromAlias || returningToBase) replaceEntry(state, previousHref);
  if (restoringDocument) retreating = undefined;
  if (restoringDocument || !picker) advancing = undefined;
  const entry = active;
  if (entry && (state?.chatMovePicker !== entry.id || restoringDocument)) {
    active = undefined;
    const samePage = entry.href === window.location.href && !picker;
    if (!entry.returning) entry.dismiss(samePage);
    if (samePage && base === entry.id) {
      rememberEntry("base", base);
      return "traversing";
    }
  }
  if (picker && picker !== active?.id) {
    if (retreating === picker || advancing === picker) return "traversing";
    if (previous === `base:${picker}`) {
      // Forward can have a real successor even when its existence is opaque.
      // If it has none, the alias stays on this Chat and Back skips its twin.
      const { chatMovePicker: _picker, ...rest } = state;
      replaceEntry({ ...rest, chatMoveAlias: picker }, previousHref);
      rememberEntry("alias", picker);
      advancing = picker;
      window.history.forward();
      return "normalized";
    }
    // With no direction after a document change (including denied storage),
    // return to the known base without rewriting or dropping any real entry.
    if (state.chatMoveAlias) rememberEntry("return", picker);
    retreating = picker;
    window.history.back();
    return "traversing";
  }
  retreating = undefined;
  if (fromAlias) {
    removeBrowserStorage("sessionStorage", lastEntryKey);
    window.history.back();
    return "traversing";
  }
  if (base) rememberEntry("base", base);
  else removeBrowserStorage("sessionStorage", lastEntryKey);
  return returningToBase ? "normalized" : undefined;
}

export function replaceChatMoveRoute(path: string): void {
  // The picker twin survives a route replacement on this history entry.
  const state = window.history.state;
  window.history.replaceState(state, "", path);
  if (state?.chatMoveBase) rememberEntry("base", state.chatMoveBase);
  if (state?.chatMoveAlias) rememberEntry("alias", state.chatMoveAlias);
}

export function navigateChatMoveRoute(path: string, replace?: boolean): void {
  const state = window.history.state;
  if (state?.chatMovePicker) {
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
