import { BrowserNetworkBuffer, noNetworkEvidence } from "@ponderosa/core/browser-network";
import { applicationUrl, serverOrigin, AuthenticationRequired } from "./policy.js";
import { upload, clearUploads, managedUpload, attachManagedFile } from "./uploads.js";
import type { LocalBrowserCommand as Command } from "@ponderosa/core";
type Connection = { server: string; token: string; id: string; tabId: number; windowId: number; attached: number[]; paused: boolean; epoch: number; revoked?: boolean; tabOrigin?: string };
type Access = { readonly epoch: number; readonly deadline?: number; tabId: number; documentId?: string };
const connectionKey = chrome.extension?.inIncognitoContext ? "privateConnection" : "connection";
let connection: Connection | undefined;
let stopping: Promise<void> | undefined;
let connecting = false;
type TabOffer = { origin: string; code: string; url: string; expires: number };
const tabOffers = new Map<number, TabOffer>();
const radarOrigin = "https://pine.tail8187ff.ts.net:56443";
const pineOrigin = "https://pine.tail8187ff.ts.net:10443";
let reconnecting = false;
const attaching = new Map<number, Promise<void>>();
const detaching = new Map<number, Promise<void>>();
let pausing: Promise<void> | undefined;
let resuming: Promise<void> | undefined;
const pageMode = new WeakSet<Connection>();
const pageActions = new Set<Promise<unknown>>();
let network: {
  owner: Connection; tabId: number; epoch: number; origin: string; frameId?: string;
  documentId?: string; buffer: BrowserNetworkBuffer; seen: Set<string>; timer: ReturnType<typeof setTimeout>;
} | undefined;
async function stopNetwork(preserve = false) {
  const capture = network;
  if (!capture) return;
  if (!preserve) network = undefined;
  clearTimeout(capture.timer);
  if (preserve) capture.timer = setTimeout(() => {
    if (network === capture) network = undefined;
  }, Math.max(0, capture.buffer.endsAt + 30_000 - Date.now()));
  if (capture.frameId) {
    capture.frameId = undefined;
    await chrome.debugger.sendCommand({tabId:capture.tabId}, "Network.disable").catch(() => {});
  }
}
function networkTiming(origin: string, since: number) {
  if (location.origin !== origin) return [];
  return (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
    .filter(entry => ["fetch", "xmlhttprequest"].includes(entry.initiatorType) &&
      performance.timeOrigin + entry.startTime >= since && URL.parse(entry.name)?.origin === origin)
    .slice(-250)
    .map(entry => ({at: Math.round(performance.timeOrigin + entry.responseEnd), start: entry.startTime, status: entry.responseStatus}));
}
async function networkQuery(current: Connection, access: Access, args: Record<string, unknown>) {
  const limit = typeof args.limit === "number" ? args.limit : undefined;
  const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
  if (!cursor) {
    await stopNetwork();
    const tab = await scopedTab(current, access.tabId, access);
    const origin = applicationUrl(tab.url!).origin;
    const source = pageMode.has(current) ? "resource_timing" : "cdp";
    const buffer = new BrowserNetworkBuffer(source);
    const timer = setTimeout(() => void stopNetwork(true), buffer.endsAt - Date.now());
    const capture: NonNullable<typeof network> = {owner:current, tabId:access.tabId, epoch:access.epoch, origin, buffer, seen:new Set(), timer};
    network = capture;
    try {
      if (source === "cdp") {
        const tree = await cdp(current, access, "Page.getFrameTree") as {frameTree?: {frame?: {id: string; url: string}}};
        const frame = tree.frameTree?.frame;
        if (!frame || URL.parse(frame.url)?.origin !== origin) throw new Error("Page changed");
        capture.frameId = frame.id;
        await cdp(current, access, "Network.enable", {maxPostDataSize:0});
      } else {
        await runInPage(current, access, networkTiming, [origin, buffer.startedAt]);
        capture.documentId = access.documentId;
      }
    } catch (error) {
      await stopNetwork();
      if (error instanceof AuthenticationRequired) throw error;
      return noNetworkEvidence("interrupted");
    }
    return network === capture ? buffer.read(undefined, limit) : noNetworkEvidence("interrupted");
  }
  const capture = network;
  if (!capture || capture.owner !== current || capture.tabId !== access.tabId || capture.epoch !== access.epoch ||
      !cursor.startsWith(capture.buffer.id + ":")) return noNetworkEvidence("cursor_lost");
  if (capture.buffer.source === "resource_timing" && capture.buffer.active) {
    access.documentId = capture.documentId;
    try {
      for (const entry of await runInPage(current, access, networkTiming, [capture.origin, capture.buffer.startedAt])) {
        const key = entry.start + ":" + entry.at;
        if (capture.seen.has(key)) continue;
        capture.seen.add(key);
        capture.buffer.timing(entry.at, entry.status);
      }
    } catch (error) {
      if (error instanceof AuthenticationRequired) throw error;
      capture.buffer.interrupt();
    }
  }
  return capture.buffer.read(cursor, limit);
}

async function pause(current: Connection): Promise<void> {
  if (connection !== current || current.revoked) return;
  if (pausing) return pausing;
  current.paused = true;
  current.epoch++;
  void stopNetwork();
  pausing = (async () => {
    await Promise.allSettled([...attaching.values(), ...pageActions]);
    await clearAgentCursors(current);
    for (const tabId of [...current.attached]) await detach(current, tabId);
    if (connection !== current || current.revoked) return;
    await api(current, `connections/${current.id}/state`, { paused: true, epoch: current.epoch });
    await chrome.storage.session.set({ [connectionKey]: current });
    await chrome.action.setBadgeText({ text: "II" });
  })();
  try { await pausing; } catch (error) { revoke(current); throw error; } finally { pausing = undefined; }
}
async function resume(current: Connection): Promise<void> {
  if (pausing) await pausing;
  if (connection !== current || current.revoked) throw new Error("Disconnected");
  // Explicit popup action only. No commands from the paused epoch survive this transition.
  current.epoch++;
  current.paused = false;
  const access: Access = { epoch: current.epoch, tabId: current.tabId };
  try {
    // Keep the original tab across the private interval, even if another tab is active.
    await guard(current, access);
    check(current, access);
    await api(current, `connections/${current.id}/state`, { paused: false, epoch: current.epoch });
    check(current, access);
    await chrome.storage.session.set({ [connectionKey]: current });
    check(current, access);
    await chrome.action.setBadgeText({ text: "ON" });
    check(current, access);
  } catch (error) { await pause(current); throw error; }
}
class TemporaryConnectionError extends Error {}
class BrowserReinspectionRequired extends Error {}
class DebuggerUnavailable extends Error {}
class PageModeLimited extends Error {}
const api = async (current: Connection, path: string, body: unknown = {}) => {
  const response = await fetch(`${current.server}/api/local-browser/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Ponderosa-Local-Browser-Token": current.token },
    body: JSON.stringify(body), credentials: "omit", redirect: "error", signal: AbortSignal.timeout(14_000),
  }).catch(() => { throw new TemporaryConnectionError(); });
  if ([502, 503, 504].includes(response.status)) throw new TemporaryConnectionError();
  if (!response.ok) throw new Error("Ponderosa connection was lost. Reconnect the window to continue.");
  return response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) throw error;
    throw new TemporaryConnectionError();
  }) as Promise<unknown>;
};
function stop(): Promise<void> {
  if (stopping) return stopping;
  const current = connection;
  if (!current) return Promise.resolve();
  current.revoked = true;
  void stopNetwork();
  stopping = (async () => { try {
    if (current) {
      await Promise.allSettled([...attaching.values(), ...pageActions]);
      await clearAgentCursors(current);
      const failures: unknown[] = [];
      for (const tabId of [...current.attached]) {
        try { await detach(current, tabId); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new Error("Could not confirm disconnection. Close the connected window to stop access.");
      await api(current, `connections/${current.id}/detached`).catch(() => {});
    }
    connection = undefined;
    await chrome.storage.session.remove(connectionKey);
    await chrome.action.setBadgeText({ text: "" });
  } finally { stopping = undefined; } })();
  return stopping;
}
const revoke = (expected = connection) => {
  if (!expected || connection !== expected) return;
  void stop().catch(() => chrome.action.setBadgeText({ text: "!" }).catch(() => {}));
};
function check(current: Connection, access: Access): void {
  if (current.paused) throw new AuthenticationRequired("Browser access is paused. Resume in the extension.");
  if (connection !== current || current.revoked || current.epoch !== access.epoch || (access.deadline !== undefined && Date.now() >= access.deadline)) throw new Error("Connection or command expired");
}
const allowed = (url: string) => url === "about:blank" || Boolean(applicationUrl(url));
function matchesApplication(offer: TabOffer, tab: ChromeTab): boolean {
  if (tab.incognito || tab.id === undefined || !tab.url) return false;
  const actual = URL.parse(tab.url);
  const requested = new URL(offer.url);
  const path = requested.pathname.replace(/\/$/, "");
  return Boolean(actual && !actual.username && !actual.password && actual.origin === requested.origin &&
    (actual.pathname === path || actual.pathname.startsWith(path + "/")) &&
    [...requested.searchParams].every(([key, value]) => actual.searchParams.getAll(key).includes(value)));
}
async function detach(current: Connection, tabId: number): Promise<void> {
  const pending = detaching.get(tabId);
  if (pending) return pending;
  // Keep ownership until Chrome confirms detachment. Pause/stop must await an
  // in-flight attempt rather than mistake its tab for an already detached one.
  const attempt = Promise.resolve().then(async () => {
    try { await chrome.debugger.detach({ tabId }); }
    catch (error) {
      if (!(error instanceof Error) || !/not attached|no tab|tab.*closed|target.*closed/i.test(error.message)) throw error;
    }
    current.attached = current.attached.filter(id => id !== tabId);
  });
  detaching.set(tabId, attempt);
  try { await attempt; } finally { detaching.delete(tabId); }
}
async function scopedTab(current: Connection, tabId: number, access: Access): Promise<ChromeTab> {
  check(current, access);
  if (current.tabOrigin && tabId !== current.tabId) throw new Error("Only the approved application tab is shared.");
  const tab = await chrome.tabs.get(tabId);
  check(current, access);
  if (current.tabOrigin && (tab.incognito || URL.parse(tab.url ?? "")?.origin !== current.tabOrigin)) {
    throw new AuthenticationRequired("The tab left the approved application. Return before resuming.");
  }
  if (tab.windowId !== current.windowId || !tab.url || !allowed(tab.url)) throw new Error("Tab is outside the connected window or requires manual sign-in.");
  return tab;
}
const cdp = async (current: Connection, access: Access, method: string, params?: Record<string, unknown>) => {
  const tabId = access.tabId;
  await scopedTab(current, tabId, access);
  if (!current.attached.includes(tabId)) {
    check(current, access);
    const pending = chrome.debugger.attach({ tabId }, "1.3").then(() => { current.attached.push(tabId); }, error => {
      if (current.tabOrigin && error instanceof Error &&
          /Cannot access a chrome-extension:\/\/ URL of different extension|Another debugger is already attached/i.test(error.message)) {
        throw new DebuggerUnavailable(error.message);
      }
      throw error;
    });
    attaching.set(tabId, pending);
    try { await pending; } finally { attaching.delete(tabId); }
    check(current, access);
    await chrome.storage.session.set({ [connectionKey]: current });
    await scopedTab(current, tabId, access);
  }
  check(current, access);
  const result = await chrome.debugger.sendCommand({ tabId }, method, params);
  check(current, access);
  return result;
};
async function pages(current: Connection, access: Access): Promise<unknown> {
  check(current, access);
  const candidates = current.tabOrigin
    ? [await scopedTab(current, current.tabId, access)]
    : await chrome.tabs.query({ windowId: current.windowId });
  check(current, access);
  const tabs = candidates.filter(tab => {
    if (!tab.url) return false;
    try { return allowed(tab.url); }
    catch { return false; }
  });
  if (!tabs.length || tabs.length > 50) throw new Error("Connect a window with 1–50 application tabs.");
  if (!tabs.some(tab => tab.id === current.tabId)) {
    const selected = candidates.find(tab => tab.id === current.tabId);
    if (selected?.url) allowed(selected.url);
    throw new Error("The selected application tab is unavailable.");
  }
  return { activePageId: String(current.tabId), pages: tabs.map(tab => ({ pageId: String(tab.id), url: tab.url, title: tab.title ?? "Untitled", active: tab.id === current.tabId, isNew: false, closable: tabs.length > 1 })) };
}

/** This fixed function, not code supplied by Ponderosa, is evaluated in the tab. */
function pageOperation(action: string, args: Record<string, unknown>, origin?: string, deadline?: number): unknown {
  if (origin && (location.origin !== origin || (deadline !== undefined && Date.now() >= deadline))) return { blocked: true };
  if (origin && [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"],iframe[src*="/recaptcha/"][src*="/bframe"],iframe[src*="hcaptcha.com"][src*="frame=challenge"]')]
    .some(frame => frame.getClientRects().length && getComputedStyle(frame).visibility === "visible")) return { blocked: true };
  if (action === "clearAgentCursor") {
    document.querySelectorAll("[data-ponderosa-agent-cursor]").forEach(element => element.remove());
    return true;
  }
  if (document.querySelector('input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="current-password"],input[autocomplete="new-password"]')) return { blocked: true };
  if (action === "showAgentCursor") {
    const x = Number(args.x), y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    document.querySelectorAll("[data-ponderosa-agent-cursor]").forEach(element => element.remove());
    const marker = document.createElement("div");
    marker.dataset.ponderosaAgentCursor = "";
    marker.setAttribute("aria-hidden", "true");
    marker.style.cssText = `position:fixed;left:${x}px;top:${y}px;z-index:2147483647;pointer-events:none;width:1px;height:1px;overflow:visible`;
    const tip = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    tip.setAttribute("viewBox", "0 0 22 28");
    tip.style.cssText = "position:absolute;left:-2px;top:-2px;width:22px;height:28px;overflow:visible;filter:drop-shadow(0 2px 3px #000a);pointer-events:none";
    const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arrow.setAttribute("d", "M2 2v21l6-6 4 9 4-2-4-9h9z");
    arrow.setAttribute("fill", "#61bf83");
    arrow.setAttribute("stroke", "#fff");
    arrow.setAttribute("stroke-width", "2");
    tip.append(arrow);
    const label = document.createElement("div");
    label.style.cssText = "position:absolute;left:19px;top:14px;padding:2px 6px;border-radius:5px;background:#183a2b;color:#fff;font:600 12px system-ui;white-space:nowrap;box-shadow:0 2px 8px #0008;pointer-events:none";
    label.textContent = "Agent";
    marker.append(tip, label);
    document.documentElement.append(marker);
    setTimeout(() => marker.remove(), 2_500);
    return true;
  }
  if (action === "info") return { url: location.href, title: document.title, width: innerWidth, height: innerHeight };
  if (action === "guard") return { blocked: false };
  const selector = typeof args.selector === "string" && args.selector.length <= 2000 ? args.selector : undefined;
  if (action === "inspect") {
    const markers = [...document.querySelectorAll<HTMLElement>("[data-ponderosa-agent-cursor]")];
    markers.forEach(marker => marker.style.display = "none");
    try {
      const root = selector ? document.querySelector(selector) : document.body;
      if (!root) {
        if (origin) return { unavailable: true };
        throw new Error("Element not found");
      }
      const controls = [...root.querySelectorAll("input,textarea,select,button,a[href]")].slice(0, 60).map(element => {
        const input = element as HTMLInputElement;
        const label = element.getAttribute("aria-label") ?? element.getAttribute("placeholder") ?? element.textContent ?? "";
        const identity = element.id ? `#${CSS.escape(element.id)}` : input.name ? `${element.tagName.toLowerCase()}[name=${JSON.stringify(input.name)}]` : undefined;
        return { selector: identity, tag: element.tagName.toLowerCase(), label: label.slice(0, 200), type: input.type, ...(input.type !== "file" && input.type !== "hidden" && "value" in input ? { value: String(input.value).slice(0, 500) } : {}) };
      });
      return JSON.stringify({ url: location.origin + location.pathname, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY }, text: (root instanceof HTMLElement ? root.innerText : root.textContent ?? "").slice(0, 10_000), controls }).slice(0, 30_000);
    } finally { markers.forEach(marker => marker.style.removeProperty("display")); }
  }
  if (origin && action === "scroll") {
    scrollBy(Number(args.deltaX), Number(args.deltaY));
    return null;
  }
  if (origin && (action === "fill" || action === "type" || action === "click" || action === "submissionClick")) {
    const nodes = action === "type" ? [document.activeElement] : selector ? document.querySelectorAll(selector) : [];
    const element = nodes[0];
    if (nodes.length !== 1 || !(element instanceof HTMLElement) || !element.getClientRects().length ||
        element.matches(":disabled,[readonly]") || element.closest("[inert]")) return { unavailable: true };
    if (action === "click" || action === "submissionClick") {
      const choice = element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type);
      const submit = element instanceof HTMLButtonElement ||
        (element instanceof HTMLInputElement && ["submit", "button", "image"].includes(element.type));
      if ((action === "click" ? !choice : !submit) || element.closest("[aria-disabled=true]")) return { unavailable: true };
      if (action === "submissionClick" && (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
          ["submit", "image"].includes(element.type) && element.form) {
        const destination = element.hasAttribute("formaction") ? element.formAction : element.form.action;
        const target = element.getAttribute("formtarget") ?? element.form.target;
        if (URL.parse(destination)?.origin !== origin || (target && target.toLowerCase() !== "_self")) return { unavailable: true };
      }
      element.scrollIntoView({ block: "center", inline: "nearest" });
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      if (hit !== element) return { unavailable: true };
      element.click();
      if (action === "submissionClick") return true;
    } else {
      const text = String(args.text);
      const kind = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement :
        element instanceof HTMLSelectElement && !element.multiple && action === "fill" ? HTMLSelectElement :
        element instanceof HTMLInputElement && ["text", "search", "email", "tel", "url", "number", "date"].includes(element.type) ? HTMLInputElement : undefined;
      if (!kind || (element instanceof HTMLSelectElement && ![...element.options].some(option => option.value === text && !option.matches(":disabled")))) return { unavailable: true };
      let value = text;
      if (action === "type" && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
        if (element.selectionStart === null || element.selectionEnd === null) return { unavailable: true };
        value = element.value.slice(0, element.selectionStart) + text + element.value.slice(element.selectionEnd);
        const caret = element.selectionStart + text.length;
        Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(element, value);
        element.setSelectionRange(caret, caret);
      } else {
        Object.getOwnPropertyDescriptor(kind.prototype, "value")!.set!.call(element, value);
      }
      element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return null;
  }
  if (action === "point" || action === "submissionPoint" || action === "focus" || action === "activePoint") {
    if (action === "submissionPoint" && (!selector || document.querySelectorAll(selector).length !== 1)) return null;
    const element = action === "activePoint" ? document.activeElement : selector ? document.querySelector(selector) : undefined;
    if (!(element instanceof HTMLElement)) throw new Error("Element not found");
    if (action !== "activePoint") element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) throw new Error("Element not visible");
    if (action === "submissionPoint") {
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!hit || !element.contains(hit) || element.closest(":disabled,[inert],[aria-disabled=true]")) return null;
    }
    if (action === "focus") {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable) || (element instanceof HTMLInputElement && ["file", "hidden", "password"].includes(element.type))) throw new Error("Field is not editable");
      element.focus();
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select();
      else { const range = document.createRange(); range.selectNodeContents(element); const selection = getSelection(); selection?.removeAllRanges(); selection?.addRange(range); }
    }
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }
  throw new Error("Unsupported page operation");
}
async function trackPageAction<T>(promise: Promise<T>): Promise<T> {
  pageActions.add(promise);
  try { return await promise; } finally { pageActions.delete(promise); }
}
async function runInPage<T extends unknown[], R>(current: Connection, access: Access, func: (...args: T) => R, args: T) {
  await scopedTab(current, access.tabId, access);
  check(current, access);
  const target = access.documentId ? { tabId: access.tabId, documentIds: [access.documentId] }
    : { tabId: access.tabId, frameIds: [0] };
  const [frame] = await trackPageAction(chrome.scripting.executeScript({ target, world: "ISOLATED", func, args }))
    .catch(error => {
      if (target.documentIds && error instanceof Error && /No document|No frame/i.test(error.message)) {
        throw new PageModeLimited("The document changed. Inspect the approved tab again.");
      }
      throw error;
    });
  check(current, access);
  if (!frame?.documentId || frame.result === undefined) throw new BrowserReinspectionRequired("The page changed.");
  access.documentId = frame.documentId;
  return frame.result;
}
async function pageEvaluate(current: Connection, access: Access, action: string, args: Record<string, unknown> = {}) {
  const result = await runInPage(current, access, pageOperation, [action, args, current.tabOrigin!, access.deadline ?? Number.MAX_SAFE_INTEGER]);
  if (result && typeof result === "object") {
    if ("blocked" in result && result.blocked === true) throw new AuthenticationRequired("Finish sign-in or verification in the application tab.");
    if ("unavailable" in result) throw new PageModeLimited("Use the local tab for that control.");
  }
  return result;
}
async function evaluate(current: Connection, access: Access, action: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const value = await cdp(current, access, "Runtime.evaluate", { expression: `(${pageOperation.toString()})(${JSON.stringify(action)},${JSON.stringify(args)})`, returnByValue: true });
  if (value.exceptionDetails) {
    if (current.tabOrigin && ["inspect", "point", "focus", "activePoint"].includes(action)) {
      throw new BrowserReinspectionRequired("The page or control changed.");
    }
    throw new Error("Page operation failed");
  }
  const result = (value.result as { value?: unknown } | undefined)?.value;
  if (result && typeof result === "object" && "blocked" in result && result.blocked === true) throw new AuthenticationRequired("Authentication requires manual control.");
  return result;
}
async function guard(current: Connection, access: Access): Promise<void> {
  if (connection !== current || current.revoked) throw new Error("Disconnected");
  await scopedTab(current, access.tabId, access);
  let result: unknown;
  if (!pageMode.has(current)) {
    try { result = await evaluate(current, access, "guard"); }
    catch (error) { if (!(error instanceof DebuggerUnavailable)) throw error; pageMode.add(current); }
  }
  if (pageMode.has(current)) {
    try { result = await pageEvaluate(current, access, "guard"); }
    catch (error) {
      if (error instanceof Error && /Cannot access contents|Missing host permission|permission to access/i.test(error.message)) {
        throw new AuthenticationRequired("Open the Ponderosa toolbar popup on the approved application tab and resume there.");
      }
      throw error;
    }
  }
  if (!result) throw new AuthenticationRequired("Sign-in requires manual control. Browser access is paused.");
}
async function showAgentCursor(current: Connection, access: Access, x: number, y: number): Promise<void> {
  // A cosmetic marker must not turn a valid Agent action into a failed tool.
  // Authentication fencing still applies if a sign-in form appeared meanwhile.
  try { await evaluate(current, access, "showAgentCursor", { x, y }); }
  catch (error) { if (error instanceof AuthenticationRequired) throw error; }
}
async function clearAgentCursors(current: Connection): Promise<void> {
  const expression = `(${pageOperation.toString()})("clearAgentCursor",{})`;
  await Promise.allSettled(current.attached.map(tabId => chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression, returnByValue: true })));
}
async function execute(current: Connection, command: Command): Promise<unknown> {
  // Each command owns its original authority; Resume cannot refresh it.
  const access: Access = { epoch: command.connectionEpoch, deadline: command.expiresAt, tabId: current.tabId };
  const args = command.args;
  if (command.action === "network" && args.stop === true) { await stopNetwork(); return true; }
  if (command.action === "submissionClick" && typeof args.pageId !== "string") throw new Error("Submission requires the selected application tab.");
  await pages(current, access);
  check(current, access);
  access.tabId = current.tabId;
  if (command.action === "pages") return pages(current, access);
  if (current.tabOrigin && (command.action === "newPage" || command.action === "closePage")) throw new Error("Only the approved application tab is shared.");
  if (command.action === "newPage") {
    const tab = await chrome.tabs.create({ windowId: current.windowId, url: "about:blank", active: true });
    check(current, access);
    if (tab.id === undefined) throw new Error("Tab could not be created");
    current.tabId = tab.id;
    if (chrome.extension?.inIncognitoContext) await chrome.storage.session.set({ desktopTab: tab.id });
    return pages(current, access);
  }
  if (command.action === "activatePage" || command.action === "closePage") {
    const tabId = Number(args.pageId);
    if (!Number.isSafeInteger(tabId)) throw new Error("Invalid tab");
    await scopedTab(current, tabId, access);
    check(current, access);
    if (command.action === "activatePage") {
      if (network && network.tabId !== tabId) await stopNetwork();
      await chrome.tabs.update(tabId, { active: true }); check(current, access); current.tabId = tabId;
    } else {
      const state = await pages(current, access) as { pages: { pageId: string }[] };
      check(current, access);
      if (state.pages.length <= 1) throw new Error("Keep at least one connected tab open");
      if (current.attached.includes(tabId)) await detach(current, tabId);
      await scopedTab(current, tabId, access);
      check(current, access);
      await chrome.tabs.remove(tabId);
      check(current, access);
      if (current.tabId === tabId) current.tabId = Number(state.pages.find(tab => Number(tab.pageId) !== tabId)!.pageId);
    }
    if (chrome.extension?.inIncognitoContext) await chrome.storage.session.set({ desktopTab: current.tabId });
    return pages(current, access);
  }
  if (args.pageId !== undefined) {
    const tabId = Number(args.pageId);
    if (!Number.isSafeInteger(tabId)) throw new Error("Invalid tab");
    await scopedTab(current, tabId, access);
    access.tabId = tabId;
  }
  await guard(current, access);
  if (command.action === "network") return networkQuery(current, access, args);
  if (pageMode.has(current)) {
    const origin = current.tabOrigin!;
    if (["info", "inspect"].includes(command.action)) return pageEvaluate(current, access, command.action, args);
    if (command.action === "navigate" || (command.action === "key" && args.key === "BrowserRefresh")) {
      if (command.action === "navigate" && (typeof args.url !== "string" || URL.parse(args.url)?.origin !== origin || !allowed(args.url))) {
        throw new PageModeLimited("Only approved application pages can be opened.");
      }
      await scopedTab(current, access.tabId, access);
      check(current, access);
      await trackPageAction<unknown>(command.action === "navigate"
        ? chrome.tabs.update(access.tabId, { url: args.url as string })
        : chrome.tabs.reload(access.tabId));
      return null;
    }
    if (["fill", "type", "click", "submissionClick", "scroll"].includes(command.action)) {
      if ((command.action === "fill" || command.action === "type") && (typeof args.text !== "string" || args.text.length > 32_000)) throw new PageModeLimited("Invalid text.");
      if (command.action === "scroll" && ![args.deltaX, args.deltaY].every(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 4000)) throw new PageModeLimited("Invalid scroll.");
      return pageEvaluate(current, access, command.action, args);
    }
    if (command.action === "upload" || command.action === "clearUploads") {
      const input = command.action === "upload" ? managedUpload(args) : null;
      const result = await runInPage(current, access, attachManagedFile, [
        input?.selector ?? null, input?.name ?? "", input?.type ?? "", input?.size ?? 0, input?.base64 ?? "",
        { origin, deadline: access.deadline!, uploadId: input?.uploadId ?? String(args.uploadId ?? ""), clear: !input },
      ]);
      if (result && "blocked" in result) throw new AuthenticationRequired("Finish sign-in or verification in the application tab.");
      if (result && "unavailable" in result) throw new PageModeLimited("Choose one standard file input or attach the file manually.");
      return input ? { ...(await pageEvaluate(current, access, "info") as object), pageId: String(access.tabId), input: result } : null;
    }
    throw new PageModeLimited("This action requires debugger access. Use the local tab for this step.");
  }
  if (command.action === "upload") {
    const pageId = String(access.tabId);
    const input = await upload((method, params) => cdp(current, access, method, params), pageId, args);
    await guard(current, access);
    return { ...(await evaluate(current, access, "info") as object), pageId, input };
  }
  if (command.action === "clearUploads") {
    await clearUploads((method, params) => cdp(current, access, method, params), String(access.tabId), typeof args.uploadId === "string" ? args.uploadId : undefined);
    return null;
  }
  if (command.action === "info" || command.action === "inspect") return evaluate(current, access, command.action, args);
  if (command.action === "capture") {
    await evaluate(current, access, "clearAgentCursor");
    const result = await cdp(current, access, "Page.captureScreenshot", { format: "png", fromSurface: true });
    await guard(current, access);
    return result.data;
  }
  if (command.action === "navigate") {
    if (typeof args.url !== "string" || !allowed(args.url) ||
        (current.tabOrigin && URL.parse(args.url)?.origin !== current.tabOrigin)) throw new Error("Only approved application pages can be opened.");
    await cdp(current, access, "Page.navigate", { url: args.url }); return null;
  }
  if (command.action === "click" || command.action === "submissionClick" || command.action === "pointer") {
    const submitting = command.action === "submissionClick";
    const point = command.action === "pointer" ? { x: Number(args.x), y: Number(args.y) }
      : await evaluate(current, access, submitting ? "submissionPoint" : "point", args) as { x: number; y: number } | null;
    if (!point && submitting) throw new BrowserReinspectionRequired("The submission control changed or is covered.");
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) throw new Error("Invalid click");
    await guard(current, access);
    await showAgentCursor(current, access, point.x, point.y);
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    return submitting ? true : null;
  }
  if (command.action === "type" || command.action === "fill") {
    if (typeof args.text !== "string" || args.text.length > 32_000) throw new Error("Text exceeds the local input limit");
    const point = command.action === "fill"
      ? await evaluate(current, access, "focus", args) as { x: number; y: number }
      : await evaluate(current, access, "activePoint").catch(error => { if (error instanceof AuthenticationRequired) throw error; return undefined; }) as { x: number; y: number } | undefined;
    await guard(current, access);
    if (point) await showAgentCursor(current, access, point.x, point.y);
    await cdp(current, access, "Input.insertText", { text: args.text }); return null;
  }
  if (command.action === "scroll") {
    if (![args.deltaX, args.deltaY].every(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 4000)) throw new Error("Invalid scroll");
    await showAgentCursor(current, access, 100, 100);
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mouseWheel", x: 100, y: 100, deltaX: args.deltaX, deltaY: args.deltaY }); return null;
  }
  if (command.action === "key") {
    const keys: Record<string, number> = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35 };
    let key = String(args.key), modifiers = 0;
    while (/^(Control|Meta|Alt|Shift)\+/.test(key)) {
      const prefix = key.slice(0, key.indexOf("+"));
      modifiers |= { Control: 2, Meta: 4, Alt: 1, Shift: 8 }[prefix] ?? 0;
      key = key.slice(prefix.length + 1);
    }
    if ((modifiers === 2 || modifiers === 4) && key.toLowerCase() === "a") {
      await cdp(current, access, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", commands: ["selectAll"] });
      await cdp(current, access, "Input.dispatchKeyEvent", { type: "keyUp", key: "a" }); return null;
    }
    if (["BrowserBack", "BrowserForward", "BrowserRefresh"].includes(key)) {
      if (key === "BrowserRefresh") { await cdp(current, access, "Page.reload"); return null; }
      const history = await cdp(current, access, "Page.getNavigationHistory") as { currentIndex: number; entries: { id: number; url: string }[] };
      const entry = history.entries[history.currentIndex + (key === "BrowserBack" ? -1 : 1)];
      if (!entry) return null;
      if (!allowed(entry.url) || (current.tabOrigin && URL.parse(entry.url)?.origin !== current.tabOrigin)) throw new Error("Return to that site manually.");
      await cdp(current, access, "Page.navigateToHistoryEntry", { entryId: entry.id }); return null;
    }
    if (!(key in keys)) throw new Error("Use the local browser for this keyboard shortcut");
    await cdp(current, access, "Input.dispatchKeyEvent", { type: "rawKeyDown", key, modifiers, windowsVirtualKeyCode: keys[key] });
    await cdp(current, access, "Input.dispatchKeyEvent", { type: "keyUp", key, modifiers, windowsVirtualKeyCode: keys[key] }); return null;
  }
  throw new Error("Unsupported command");
}
async function loop(current: Connection): Promise<void> {
  let pollFailures = 0;
  try {
    while (connection === current && !current.revoked) {
      let command: Command | null;
      try {
        command = await api(current, `connections/${current.id}/poll`) as Command | null;
      } catch (error) {
        // The hub delivers each command at most once. A failed result or
        // unknown action outcome still disconnects without replay.
        if (!(error instanceof TemporaryConnectionError) || ++pollFailures > 2) throw error;
        reconnecting = true;
        await chrome.action.setBadgeText({ text: "…" });
        await new Promise(resolve => setTimeout(resolve, pollFailures * 1_000));
        continue;
      }
      if (connection !== current || current.revoked) break;
      if (reconnecting) {
        reconnecting = false;
        await chrome.action.setBadgeText({ text: current.paused ? "II" : "ON" });
      }
      pollFailures = 0;
      if (!command) continue;
      if (command.action === "disconnect") { await stop(); break; }
      if (current.paused || command.connectionEpoch !== current.epoch) continue;
      const epoch = current.epoch;
      let value: unknown, failed = false, reinspect = false;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!Number.isFinite(command.expiresAt) || command.expiresAt <= Date.now()) throw new Error("Command expired");
        if (command.action !== "network") expiry = setTimeout(() => { if (!current.paused && current.epoch === epoch) revoke(current); }, Math.min(15_000, command.expiresAt - Date.now()));
        value = await execute(current, command);
      }
      catch (error) {
        if (error instanceof AuthenticationRequired || current.paused) { if (!current.paused) await pause(current); }
        else if (command.action === "network") value = noNetworkEvidence("interrupted");
        else {
          failed = true;
          reinspect = error instanceof BrowserReinspectionRequired || error instanceof PageModeLimited;
          if (error instanceof PageModeLimited) value = { pageModeLimited: true };
        }
      }
      finally { clearTimeout(expiry); }
      if (connection !== current || current.revoked) break;
      if (current.paused || current.epoch !== epoch) continue;
      try { await api(current, `connections/${current.id}/result`, { id: command.id, value, failed, ...(reinspect ? { reinspect: true } : {}) }); }
      catch (error) { if (current.paused || current.epoch !== epoch) continue; throw error; }
      // Fail closed: no uncertain action is repeated or silently resumed.
      if (failed && !reinspect) { await stop(); break; }
    }
  } catch { if (connection === current) await stop(); }
  finally { if (!connection || connection === current) reconnecting = false; }
}
type DesktopAdmission = { origin: string; code: string; proof: string; chat: string; error?: string };
async function connect(server: string, code: string, selectedTab?: ChromeTab, desktop?: DesktopAdmission, offer?: TabOffer): Promise<void> {
  if (connection || stopping) throw new Error("Disconnect the existing window first.");
  const origin = serverOrigin(server);
  const tab = selectedTab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (tab?.id === undefined || tab.windowId === undefined) throw new Error("Open the window you want to connect.");
  let paused = Boolean(offer);
  try { allowed(tab.url ?? ""); } catch { paused = true; }
  const probe: Connection = { server: origin, token: "", id: "", tabId: tab.id, windowId: tab.windowId, attached: [], paused, epoch: 0, ...(offer ? { tabOrigin: new URL(offer.url).origin } : {}) };
  let current: Connection | undefined;
  try {
    const admission = offer ? undefined : desktop ?? await chrome.runtime.sendNativeMessage("org.ponderosa.local_browser", { origin, code }) as { proof?: string; error?: string };
    if (!offer && !admission?.proof) throw new Error(admission?.error ?? "Launch Chrome with the Ponderosa local browser launcher.");
    const response = await fetch(`${origin}/api/local-browser/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, proof: admission?.proof, ...(offer ? { singleTab: true } : {}), ...(desktop ? { desktopChat: desktop.chat } : {}), protocolVersion: 5, submissionClick: true, networkObservation: true, paused, url: offer?.url ?? (paused ? "about:blank" : tab.url), title: paused ? "Local browser paused" : (tab.title ?? "Connected window").slice(0, 512) }), credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Pairing failed. Open Locally again.");
    const paired = await response.json() as { token: string; connection: { id: string } };
    if (!/^[A-Za-z0-9_-]{43}$/.test(paired.token ?? "") || !/^[a-f0-9-]{36}$/i.test(paired.connection?.id ?? "")) {
      throw new Error("Ponderosa returned an incomplete connection grant.");
    }
    current = { ...probe, token: paired.token, id: paired.connection.id };
    connection = current;
    // Confirm the actual credential before navigating the approval tab or
    // making the offer visible to Job Radar as a usable connection.
    current.epoch = 1;
    await api(current, `connections/${current.id}/state`, { paused, epoch: current.epoch });
    await chrome.storage.session.set({ [connectionKey]: current, ...(desktop ? { desktopTab: tab.id } : {}) });
    await chrome.action.setBadgeBackgroundColor({ color: "#477a5b" });
    await chrome.action.setBadgeText({ text: paused ? "II" : "ON" });
    void loop(current).catch(() => revoke(current));
  } catch (error) {
    if (current) await stop(); else for (const id of [...probe.attached]) await detach(probe, id);
    throw error;
  }
}
chrome.runtime.onMessageExternal?.addListener((message, sender, respond) => {
  if (URL.parse(sender.url ?? "")?.origin !== radarOrigin || message.action !== "offer-tab" ||
      sender.tab?.incognito || sender.tab?.windowId === undefined) return false;
  const url = typeof message.url === "string" ? URL.parse(message.url) : null;
  const expires = typeof message.expiresAt === "string" ? Date.parse(message.expiresAt) : NaN;
  if (message.origin !== pineOrigin || !url || url.protocol !== "https:" || url.username || url.password || url.hash ||
      typeof message.code !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(message.code) ||
      !(expires > Date.now() && expires < Date.now() + 310_000)) return false;
  const offer = { origin: pineOrigin, code: message.code, url: url.href, expires };
  void initialized.then(async () => {
    for (const [id, pending] of tabOffers) if (pending.expires <= Date.now()) tabOffers.delete(id);
    if (connection || connecting || stopping || tabOffers.size) throw new Error("Finish the previous connection before opening another application.");
    connecting = true;
    try {
      const tab = await chrome.tabs.create({ windowId: sender.tab!.windowId!, url: "about:blank", active: true });
      if (tab.id === undefined || tab.incognito) throw new Error("Open Job Radar in your regular Chrome window.");
      tabOffers.set(tab.id, offer);
      try { await chrome.tabs.update(tab.id, { active: true, url: `chrome-extension://${chrome.runtime.id}/pair.html` }); }
      catch (error) { tabOffers.delete(tab.id); throw error; }
      respond({ opened: true });
    } finally { connecting = false; }
  }).catch(error => respond({ error: String(error.message ?? error) }));
  return true;
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return false;
  const desktopTab = sender.url === `chrome-extension://${chrome.runtime.id}/pair.html` && sender.tab?.incognito &&
    chrome.extension.inIncognitoContext ? sender.tab : undefined;
  const popup = !sender.tab && sender.url === `chrome-extension://${chrome.runtime.id}/popup.html`;
  const approvalTab = !chrome.extension?.inIncognitoContext && sender.url === `chrome-extension://${chrome.runtime.id}/pair.html` ? sender.tab?.id : undefined;
  if (approvalTab === undefined && !desktopTab && !popup) return false;
  void (async () => {
    try {
      await initialized;
      if (approvalTab !== undefined) {
        const offer = tabOffers.get(approvalTab);
        if (!offer || offer.expires <= Date.now()) throw new Error("Connection expired. Open Locally again.");
        if (message.action === "tab-status") {
          const tabs = (await chrome.tabs.query({ windowId: sender.tab!.windowId }))
            .filter(tab => matchesApplication(offer, tab))
            .map(tab => ({ id: tab.id, title: tab.title || "Application tab" }));
          respond({ origin: offer.origin, url: offer.url, tabs });
          return;
        }
        if (message.action !== "tab-connect" || connecting || connection || stopping) throw new Error("Another connection is active.");
        connecting = true;
        try {
          const existingTab = message.tabId === undefined ? undefined : await chrome.tabs.get(Number(message.tabId));
          if (existingTab && (existingTab.windowId !== sender.tab!.windowId || !matchesApplication(offer, existingTab)))
            throw new Error("That tab no longer matches the requested application.");
          const tab = existingTab ?? sender.tab!;
          await connect(offer.origin, offer.code, tab, undefined, offer);
          tabOffers.delete(approvalTab);
          try {
            if (existingTab) {
              await chrome.tabs.update(existingTab.id!, { active: true });
              await chrome.tabs.remove(approvalTab);
            } else {
              await chrome.tabs.update(approvalTab, { url: offer.url, active: true });
            }
          } catch (error) {
            await stop();
            throw error;
          }
          respond({ connected: true });
        } finally { connecting = false; }
        return;
      }
      if (desktopTab) {
        if (message.action === "desktop-status") {
          respond(await chrome.runtime.sendNativeMessage("org.ponderosa.local_browser", { action: "describe" }));
          return;
        }
        if (message.action !== "desktop-connect" || desktopTab.windowId === undefined) throw new Error("Invalid desktop pairing action.");
        if (connecting || connection || stopping) throw new Error("The previous connection is still closing. Try again shortly.");
        connecting = true;
        try {
          const admission = await chrome.runtime.sendNativeMessage("org.ponderosa.local_browser", { action: "claim", id: message.id }) as DesktopAdmission & { error?: string };
          if (admission.error || !admission.proof) throw new Error(admission.error ?? "The helper did not approve pairing.");
          const previous = (await chrome.storage.session.get("desktopTab")).desktopTab;
          const retained = typeof previous === "number" ? await chrome.tabs.get(previous).catch(() => undefined) : undefined;
          const tab = retained?.incognito ? retained : await chrome.tabs.create({ windowId: desktopTab.windowId, url: "about:blank", active: true });
          if (!tab.incognito) throw new Error("The local browser is outside the private session.");
          await connect(admission.origin, admission.code, tab, admission);
          respond({ connected: true });
        } finally { connecting = false; }
        return;
      }
      if (message.action === "connect") {
        if (connecting) throw new Error("A connection is already being established.");
        connecting = true;
        try { await connect(String(message.server), String(message.code)); } finally { connecting = false; }
      }
      else if (message.action === "disconnect") await stop();
      else if (message.action === "pause" && connection) await pause(connection);
      else if (message.action === "resume" && connection) {
        if (resuming) await resuming;
        else { resuming = resume(connection); try { await resuming; } finally { resuming = undefined; } }
      }
      respond({ connected: Boolean(connection), paused: connection?.paused, pageMode: Boolean(connection && pageMode.has(connection)), reconnecting, revoked: connection?.revoked, error: connection?.revoked ? "Could not confirm disconnection. Close the connected window or retry disconnect." : connection && pausing ? "Pausing browser access. Wait for browser control to detach." : undefined, site: connection ? connection.tabOrigin ? new URL(connection.tabOrigin).hostname : `window ${connection.windowId}` : undefined });
    } catch (error) { respond({ error: error instanceof Error ? error.message : "Connection failed" }); }
  })();
  return true;
});
chrome.tabs.onUpdated.addListener((id, changes) => {
  const current = connection;
  if (!current || !changes.url || (current.tabOrigin && id !== current.tabId)) return;
  if (network?.tabId === id && URL.parse(changes.url)?.origin !== network.origin) {
    network.buffer.interrupt();
    void stopNetwork(true);
  }
  if (current.tabOrigin && URL.parse(changes.url)?.origin !== current.tabOrigin) {
    void pause(current).catch(() => {});
    return;
  }
  void chrome.tabs.get(id).then(tab => {
    if (connection !== current || tab.windowId !== current.windowId) return;
    if (/^(chrome|edge):/.test(changes.url!)) {
      if (current.attached.includes(id)) void detach(current, id).catch(() => revoke(current));
      return;
    }
    try { allowed(changes.url!); } catch (error) { if (error instanceof AuthenticationRequired) void pause(current).catch(() => {}); }
  }).catch(() => {});
});
chrome.tabs.onRemoved.addListener(id => {
  tabOffers.delete(id);
  if (!connection) return;
  if (network?.tabId === id) void stopNetwork();
  connection.attached = connection.attached.filter(tabId => tabId !== id);
  if (connection.tabOrigin && connection.tabId === id) revoke(connection);
});
chrome.tabs.onDetached.addListener((id, info) => { const current = connection; if (current && info.oldWindowId === current.windowId && current.attached.includes(id)) void detach(current, id).catch(() => revoke(current)); });
chrome.windows.onRemoved.addListener(id => { if (id === connection?.windowId) revoke(); });
chrome.debugger.onEvent.addListener((target, method, params) => {
  const capture = network, current = connection;
  if (!capture?.frameId || !current || current !== capture.owner || current.paused || current.revoked ||
      current.epoch !== capture.epoch || current.tabId !== capture.tabId || target.tabId !== capture.tabId) return;
  capture.buffer.cdp(method, params, capture.frameId, capture.origin);
});
chrome.debugger.onDetach.addListener(target => {
  if (network && target.tabId === network.tabId) {
    network.buffer.interrupt();
    network.frameId = undefined;
  }
  const current = connection, tabId = target.tabId;
  if (!current || tabId === undefined || !current.attached.includes(tabId) || detaching.has(tabId)) return;
  void chrome.tabs.get(tabId).then(() => { if (connection === current && current.attached.includes(tabId)) revoke(); }).catch(() => {
    current.attached = current.attached.filter(id => id !== tabId);
  });
});
// Never silently restore authority after a worker/browser restart.
const initialized = chrome.storage.session.get(connectionKey).then(async stored => {
  if (stored[connectionKey]) { connection = stored[connectionKey] as Connection; connection.attached ??= [connection.tabId]; await stop(); }
});
