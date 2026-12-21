import { applicationUrl, serverOrigin, AuthenticationRequired } from "./policy.js";
import { upload, clearUploads } from "./uploads.js";
import type { LocalBrowserCommand as Command } from "@ponderosa/core";

type Pairing = { server: string; token: string; id: string; instanceId: string; epoch: number };
type Connection = Pairing & {
  tabId?: number;
  attached: number[];
  sharing: boolean;
  paused: boolean;
  offline: boolean;
  error?: string;
};
type Access = { readonly epoch: number; readonly deadline: number; readonly tabId?: number; readonly windowId?: number; readonly expectedUrl?: string; document?: string; frameId?: string; uniqueContextId?: string };
let connection: Connection | undefined;
let transition: Promise<void> | undefined;
let connecting = false;
let polling: Connection | undefined;
const attaching = new Map<number, Promise<void>>();
const blankTabs = new Set<number>();
const contexts = new Map<number, Map<string, string>>();
const submissionWorld = "Ponderosa Final Submission";
const detaching = new Map<number, Promise<void>>();
class CaptureUnavailable extends Error {}
class TargetMoved extends Error {}
class TargetMovedBeforeDispatch extends Error {}

class TransportError extends Error {
  constructor(readonly status: number) { super("Ponderosa is unavailable. Chrome sharing is off."); }
}
const api = async (current: Connection, endpoint: string, body: unknown = {}) => {
  const response = await fetch(`${current.server}/api/local-browser/connections/${current.id}/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Ponderosa-Local-Browser-Token": current.token },
    body: JSON.stringify(body), credentials: "omit", redirect: "error", signal: AbortSignal.timeout(14_000),
  }).catch(() => { throw new TransportError(0); });
  if (!response.ok) throw new TransportError(response.status);
  return response.json() as Promise<unknown>;
};
const persist = ({ server, token, id, instanceId, epoch }: Connection) =>
  chrome.storage.local.set({ pairing: { server, token, id, instanceId, epoch } });
const badge = (current: Connection) => chrome.action.setBadgeText({
  text: current.sharing ? current.paused ? "II" : "ON" : current.offline ? "!" : "",
});
function setSharing(current: Connection, sharing: boolean, paused = !sharing, report = true): Promise<void> {
  const previous = transition;
  const epoch = ++current.epoch;
  current.sharing = false;
  current.paused = true;
  current.error = undefined;
  const change = (async () => {
    await previous?.catch(() => {});
    if (connection !== current || current.epoch !== epoch) return;
    try {
      await persist(current);
      await quiesce(current);
      if (connection !== current || current.epoch !== epoch) return;
      if (report) await api(current, "state", { paused, epoch, shareAllWindows: sharing });
      if (connection !== current || current.epoch !== epoch) return;
      current.offline = !report;
      current.sharing = sharing;
      current.paused = paused;
      if (sharing) startLoop(current);
    } catch (error) {
      if (connection === current && current.epoch === epoch) {
        current.offline = error instanceof TransportError;
        current.error = error instanceof TransportError && [401, 410].includes(error.status)
          ? "Pairing expired. Forget this pairing and enter a new code."
          : error instanceof Error ? error.message : "Could not change sharing.";
      }
      throw error;
    } finally {
      await badge(current);
    }
  })();
  transition = change;
  void change.finally(() => { if (transition === change) transition = undefined; }).catch(() => {});
  return change;
}
function check(current: Connection, access: Access): void {
  if (connection !== current || !current.sharing || current.paused || current.epoch !== access.epoch ||
      !Number.isFinite(access.deadline) || Date.now() >= access.deadline) throw new Error("Chrome command expired or sharing changed.");
}
function tabUrl(raw: string, tabId: number): URL {
  return raw === "about:blank" && blankTabs.has(tabId) ? new URL(raw) : applicationUrl(raw);
}
async function scopedTab(current: Connection, tabId: number, access: Access): Promise<ChromeTab> {
  check(current, access);
  const tab = await chrome.tabs.get(tabId);
  if (tab.id !== tabId || tab.windowId === undefined || tab.incognito) throw new Error("Tab is outside the shared Chrome profile.");
  if (tab.windowId !== access.windowId) throw new TargetMoved("The tab moved. Refresh the Chrome tab list.");
  const window = await chrome.windows.get(tab.windowId);
  check(current, access);
  if (window.type !== "normal" || window.incognito || !tab.url) throw new Error("Tab is outside a shared Chrome window.");
  tabUrl(tab.url, tabId);
  if (tab.pendingUrl && tab.pendingUrl !== tab.url) throw new Error("Tab navigation is pending.");
  if (access.expectedUrl && (tab.url !== access.expectedUrl || current.tabId !== tabId)) throw new Error("The approved application tab changed.");
  return tab;
}
async function attach(current: Connection, access: Access, tabId: number): Promise<void> {
  if (current.attached.includes(tabId)) return;
  const pending = chrome.debugger.attach({ tabId }, "1.3").then(async () => {
    current.attached.push(tabId);
    await chrome.storage.session.set({ attached: current.attached });
    check(current, access);
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
  });
  attaching.set(tabId, pending);
  try { await pending; } finally { attaching.delete(tabId); }
  check(current, access);
}
async function assertDocument(current: Connection, access: Access, tabId: number) {
  await scopedTab(current, tabId, access);
  check(current, access);
  const tree = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree");
  check(current, access);
  const frame = (tree.frameTree as { frame?: { id?: string; loaderId?: string; url?: string; urlFragment?: string } } | undefined)?.frame;
  if (!frame?.id || !frame.loaderId || !frame.url) throw new Error("The tab document is unavailable.");
  tabUrl(frame.url, tabId);
  if (access.expectedUrl && frame.url + (frame.urlFragment ?? "") !== access.expectedUrl) throw new Error("The approved application document changed.");
  const document = `${frame.id}:${frame.loaderId}`;
  if (access.document !== undefined && access.document !== document) throw new Error("The tab document changed.");
  access.document = document;
  access.frameId = frame.id;
  const uniqueContextId = contexts.get(tabId)?.get(frame.id);
  if (!uniqueContextId || (access.uniqueContextId && access.uniqueContextId !== uniqueContextId)) {
    throw new Error("The tab execution context changed.");
  }
  access.uniqueContextId = uniqueContextId;
  return frame.loaderId;
}
const cdp = async (current: Connection, access: Access, method: string, params?: Record<string, unknown>, changesDocument = false) => {
  const tabId = access.tabId;
  if (tabId === undefined) throw new Error("Choose a Chrome tab first.");
  await scopedTab(current, tabId, access);
  await attach(current, access, tabId);
  const loaderId = await assertDocument(current, access, tabId);
  check(current, access);
  if (method === "Runtime.evaluate") params = { uniqueContextId: access.uniqueContextId, ...params };
  if (method === "Page.reload") params = { ...params, loaderId };
  const result = await chrome.debugger.sendCommand({ tabId }, method, params);
  check(current, access);
  // Navigation intentionally replaces the document. Before returning observations,
  // revalidate the original document so a redirect cannot escape the guard.
  if (!changesDocument && ["Runtime.evaluate", "Runtime.callFunctionOn", "Page.captureScreenshot"].includes(method)) await assertDocument(current, access, tabId);
  return result;
};
function detach(current: Connection, tabId: number): Promise<void> {
  const pending = detaching.get(tabId);
  if (pending) return pending;
  const attempt = Promise.resolve().then(async () => {
    try { await chrome.debugger.detach({ tabId }); }
    catch (error) {
      if (!(error instanceof Error) || !/not attached|no tab|tab.*closed|target.*closed/i.test(error.message)) throw error;
    }
    current.attached = current.attached.filter(id => id !== tabId);
    contexts.delete(tabId);
  }).finally(() => detaching.delete(tabId));
  detaching.set(tabId, attempt);
  return attempt;
}
async function quiesce(current: Connection): Promise<void> {
  await Promise.allSettled(attaching.values());
  await clearAgentCursors(current);
  const results = await Promise.allSettled(current.attached.map(tabId => detach(current, tabId)));
  await chrome.storage.session.set({ attached: current.attached });
  if (results.some(result => result.status === "rejected")) throw new Error("Could not detach from every shared tab. Close those tabs or retry stopping.");
}
function safeUrl(url: URL) {
  return url.protocol === "https:" ? url.origin + url.pathname : url.href;
}
async function pages(current: Connection, access: Access) {
  check(current, access);
  const candidates = await chrome.tabs.query({ windowType: "normal" });
  check(current, access);
  const tabs = candidates.flatMap(tab => {
    if (tab.id === undefined || tab.windowId === undefined || tab.incognito) return [];
    const newBlank = blankTabs.has(tab.id) && (!tab.pendingUrl || tab.pendingUrl === "about:blank");
    const url = tab.url || (newBlank ? "about:blank" : "");
    try {
      return [{ pageId: String(tab.id), windowId: String(tab.windowId), url: safeUrl(tabUrl(url, tab.id)),
        title: (tab.title || "Untitled").slice(0, 512) }];
    } catch { return []; }
  });
  if (tabs.length > 50) throw new Error("Chrome Sharing supports up to 50 eligible tabs.");
  if (!tabs.some(tab => Number(tab.pageId) === current.tabId)) current.tabId = tabs[0] ? Number(tabs[0].pageId) : undefined;
  const activePageId = tabs.find(tab => Number(tab.pageId) === current.tabId)?.pageId ?? "";
  return { activePageId, pages: tabs.map(tab => ({ ...tab, active: tab.pageId === activePageId, isNew: tab.url === "about:blank", closable: true })) };
}

/** This fixed function, not code supplied by Ponderosa, is evaluated in the tab. */
function pageOperation(action: string, args: Record<string, unknown>): unknown {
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
  if (action === "info") return { url: location.protocol === "https:" ? location.origin + location.pathname : location.href, title: document.title.slice(0, 512), width: innerWidth, height: innerHeight };
  if (action === "guard") return { blocked: false };
  if (action === "visible") return document.visibilityState === "visible";
  const selector = typeof args.selector === "string" && args.selector.length <= 2000 ? args.selector : undefined;
  if (action === "inspect") {
    const markers = [...document.querySelectorAll<HTMLElement>("[data-ponderosa-agent-cursor]")];
    markers.forEach(marker => marker.style.display = "none");
    try {
      const root = selector ? document.querySelector(selector) : document.body;
      if (!root) throw new Error("Element not found");
      const controls = [...root.querySelectorAll("input,textarea,select,button,a[href]")].slice(0, 60).map(element => {
        const input = element as HTMLInputElement;
        const label = element.getAttribute("aria-label") ?? element.getAttribute("placeholder") ?? element.textContent ?? "";
        const identity = element.id ? `#${CSS.escape(element.id)}` : input.name ? `${element.tagName.toLowerCase()}[name=${JSON.stringify(input.name)}]` : undefined;
        return { selector: identity, tag: element.tagName.toLowerCase(), label: label.slice(0, 200), type: input.type, ...(input.type !== "file" && input.type !== "hidden" && "value" in input ? { value: String(input.value).slice(0, 500) } : {}) };
      });
      return JSON.stringify({ url: location.origin + location.pathname, title: document.title, viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY }, text: (root instanceof HTMLElement ? root.innerText : root.textContent ?? "").slice(0, 10_000), controls }).slice(0, 30_000);
    } finally { markers.forEach(marker => marker.style.removeProperty("display")); }
  }
  if (action === "point" || action === "submissionPoint" || action === "focus" || action === "activePoint") {
    if (action === "submissionPoint" &&
        (args.expectedUrl !== undefined && location.href !== args.expectedUrl ||
          !selector || document.querySelectorAll(selector).length !== 1)) return null;
    const element = action === "activePoint" ? document.activeElement : selector ? document.querySelector(selector) : undefined;
    if (!(element instanceof HTMLElement)) throw new Error("Element not found");
    if (action !== "activePoint") element.scrollIntoView({ block: "center", inline: "center" });
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) throw new Error("Element not visible");
    if (action === "submissionPoint") {
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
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
async function evaluate(current: Connection, access: Access, action: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const value = await cdp(current, access, "Runtime.evaluate", { expression: `(${pageOperation.toString()})(${JSON.stringify(action)},${JSON.stringify(args)})`, returnByValue: true });
  if (value.exceptionDetails) throw new Error("Page operation failed");
  const result = (value.result as { value?: unknown } | undefined)?.value;
  if (result && typeof result === "object" && "blocked" in result && result.blocked === true) throw new AuthenticationRequired("Authentication requires manual control.");
  return result;
}
function prepareBoundSubmission(selector: string, expectedUrl: string) {
  const sensitive = 'input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="current-password"],input[autocomplete="new-password"]';
  const find = () => {
    if (location.href !== expectedUrl || document.querySelector(sensitive)) return null;
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 && matches[0] instanceof HTMLElement ? matches[0] : null;
  };
  const target = find();
  if (!target) return null;
  target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const bounds = target.getBoundingClientRect();
  const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2;
  const hit = document.elementFromPoint(x, y);
  const enabled = () => !target.closest(":disabled,[inert],[aria-disabled=true]");
  if (!bounds.width || !bounds.height || !hit || !target.contains(hit) || !enabled()) return null;
  return () => {
    if (find() !== target || !enabled()) return false;
    const current = target.getBoundingClientRect();
    if (current.left !== bounds.left || current.top !== bounds.top ||
        current.width !== bounds.width || current.height !== bounds.height ||
        document.elementFromPoint(x, y) !== hit || !target.contains(hit)) return false;
    HTMLElement.prototype.click.call(target);
    return true;
  };
}
async function clickBoundSubmission(current: Connection, access: Access, selector: unknown): Promise<true> {
  if (typeof selector !== "string" || !selector || selector.length > 500 || access.tabId === undefined || !access.frameId || !access.expectedUrl) {
    throw new Error("Choose one exact submission control.");
  }
  const { executionContextId } = await cdp(current, access, "Page.createIsolatedWorld", {
    frameId: access.frameId, worldName: submissionWorld,
  });
  const uniqueContextId = contexts.get(access.tabId)?.get(`submission:${access.frameId}:${executionContextId}`);
  if (!uniqueContextId) throw new Error("The isolated submission context is unavailable.");
  const target = await cdp(current, access, "Runtime.evaluate", {
    expression: `(${prepareBoundSubmission.toString()})(${JSON.stringify(selector)},${JSON.stringify(access.expectedUrl)})`,
    uniqueContextId,
  });
  const objectId = (target.result as { objectId?: string } | undefined)?.objectId;
  if (target.exceptionDetails || !objectId) throw new Error("The exact submission control is unavailable.");
  try {
    // The renderer checks and activates the retained element. A successful activation can replace the document.
    const result = await cdp(current, access, "Runtime.callFunctionOn", {
      objectId, functionDeclaration: "function(){return this();}", returnByValue: true,
    }, true);
    if (result.exceptionDetails || (result.result as { value?: unknown } | undefined)?.value !== true) {
      throw new Error("The exact submission control changed.");
    }
    return true;
  } finally {
    await cdp(current, access, "Runtime.releaseObject", { objectId }).catch(() => {});
  }
}
async function guard(current: Connection, access: Access): Promise<void> {
  check(current, access);
  const result = await evaluate(current, access, "guard") as { blocked?: boolean } | undefined;
  if (!result || result.blocked) throw new AuthenticationRequired("Sign-in requires manual control. Browser access is paused.");
}
async function showAgentCursor(current: Connection, access: Access, x: number, y: number): Promise<void> {
  // A cosmetic marker must not turn a valid Agent action into a failed tool.
  // Authentication fencing still applies if a sign-in form appeared meanwhile.
  try { await evaluate(current, access, "showAgentCursor", { x, y }); }
  catch (error) { if (error instanceof AuthenticationRequired) throw error; }
}
async function clearAgentCursors(current: Connection): Promise<void> {
  if (!current.attached.length) return;
  const expression = `(${pageOperation.toString()})("clearAgentCursor",{})`;
  const clearing = Promise.allSettled(current.attached.map(tabId =>
    chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression, returnByValue: true })));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Chrome may suspend a background renderer. Cleanup must not delay detachment indefinitely.
    await Promise.race([clearing, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
  } finally { clearTimeout(timer); }
}
async function execute(current: Connection, command: Command): Promise<unknown> {
  const args = command.args;
  const inventory = { epoch: command.connectionEpoch, deadline: command.expiresAt };
  check(current, inventory);
  if (command.action === "pages") return pages(current, inventory);
  if (command.action === "newPage") {
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    check(current, inventory);
    if (window.id === undefined || window.type !== "normal" || window.incognito) throw new Error("Open a normal Chrome window first.");
    const tab = await chrome.tabs.create({ windowId: window.id, url: "about:blank", active: false });
    check(current, inventory);
    if (tab.id === undefined) throw new Error("Tab could not be created.");
    blankTabs.add(tab.id);
    await clearAgentCursors(current);
    check(current, inventory);
    current.tabId = tab.id;
    return pages(current, inventory);
  }
  if (typeof args.pageId !== "string" || !/^\d+$/.test(args.pageId) || !Number.isSafeInteger(Number(args.pageId))) {
    throw new Error("Choose an exact Chrome tab.");
  }
  if (typeof args.windowId !== "string" || !/^\d+$/.test(args.windowId) || !Number.isSafeInteger(Number(args.windowId))) {
    throw new Error("Refresh the Chrome tab list to locate this tab.");
  }
  const tabId = Number(args.pageId);
  const expectedUrl = command.action === "submissionClick" ? args.expectedUrl : undefined;
  if (expectedUrl !== undefined && (typeof expectedUrl !== "string" || tabUrl(expectedUrl, tabId).href !== expectedUrl)) {
    throw new Error("The approved application URL is invalid.");
  }
  const access: Access = { ...inventory, tabId, windowId: Number(args.windowId), expectedUrl };
  try { await scopedTab(current, tabId, access); }
  catch (error) {
    check(current, access);
    // Only the first read-only lookup can certify that the command never dispatched.
    if (error instanceof TargetMoved) throw new TargetMovedBeforeDispatch(error.message);
    throw error;
  }
  if (command.action === "activatePage" || command.action === "closePage") {
    await clearAgentCursors(current);
    await scopedTab(current, tabId, access);
    check(current, access);
    if (command.action === "activatePage") {
      current.tabId = tabId;
    } else {
      if (current.attached.includes(tabId)) await detach(current, tabId);
      await scopedTab(current, tabId, access);
      check(current, access);
      await chrome.tabs.remove(tabId);
      check(current, access);
      if (current.tabId === tabId) current.tabId = undefined;
    }
    return pages(current, access);
  }
  await guard(current, access);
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
    if (!await evaluate(current, access, "visible")) throw new CaptureUnavailable();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new CaptureUnavailable()), 3_000); });
    let result: Record<string, unknown>;
    try {
      result = await Promise.race([cdp(current, access, "Page.captureScreenshot", { format: "png", fromSurface: true }), expired]);
    } catch (error) {
      if (error instanceof CaptureUnavailable && current.epoch === access.epoch) await detach(current, tabId);
      throw error;
    } finally { clearTimeout(timeout); }
    await guard(current, access);
    return result.data;
  }
  if (command.action === "navigate") {
    if (typeof args.url !== "string") throw new Error("Only application pages can be opened.");
    tabUrl(args.url, tabId);
    const result = await cdp(current, access, "Page.navigate", { url: args.url });
    if (result.errorText) throw new Error("Chrome could not navigate.");
    return null;
  }
  if (command.action === "submissionClick" && access.expectedUrl !== undefined) {
    return clickBoundSubmission(current, access, args.selector);
  }
  if (command.action === "click" || command.action === "submissionClick" || command.action === "pointer") {
    const submitting = command.action === "submissionClick";
    const point = command.action === "pointer"
      ? { x: args.x as number, y: args.y as number }
      : await evaluate(current, access, submitting ? "submissionPoint" : "point", args) as { x: number; y: number } | null;
    const { width, height } = await evaluate(current, access, "info") as { width: number; height: number };
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0 ||
        point.x >= width || point.y >= height) throw new Error("Click is outside the tab viewport.");
    await guard(current, access);
    await showAgentCursor(current, access, point.x, point.y);
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    return submitting ? true : { activity: { pageId: String(tabId), ...point } };
  }
  if (command.action === "type" || command.action === "fill") {
    if (typeof args.text !== "string" || args.text.length > 32_000) throw new Error("Text exceeds the local input limit");
    const point = command.action === "fill"
      ? await evaluate(current, access, "focus", args) as { x: number; y: number }
      : await evaluate(current, access, "activePoint").catch(error => { if (error instanceof AuthenticationRequired) throw error; return undefined; }) as { x: number; y: number } | undefined;
    await guard(current, access);
    if (point) await showAgentCursor(current, access, point.x, point.y);
    await cdp(current, access, "Input.insertText", { text: args.text });
    return point ? { activity: { pageId: String(tabId), ...point } } : null;
  }
  if (command.action === "scroll") {
    if (![args.deltaX, args.deltaY].every(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 4000)) throw new Error("Invalid scroll");
    const { width, height } = await evaluate(current, access, "info") as { width: number; height: number };
    const x = Math.floor(width / 2), y = Math.floor(height / 2);
    await showAgentCursor(current, access, x, y);
    await cdp(current, access, "Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: args.deltaX, deltaY: args.deltaY });
    return null;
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
      tabUrl(entry.url, tabId);
      await cdp(current, access, "Page.navigateToHistoryEntry", { entryId: entry.id }); return null;
    }
    if (!Object.hasOwn(keys, key)) throw new Error("Use the local browser for this keyboard shortcut");
    await cdp(current, access, "Input.dispatchKeyEvent", { type: "rawKeyDown", key, modifiers, windowsVirtualKeyCode: keys[key] });
    await cdp(current, access, "Input.dispatchKeyEvent", { type: "keyUp", key, modifiers, windowsVirtualKeyCode: keys[key] }); return null;
  }
  throw new Error("Unsupported command");
}

function startLoop(current: Connection) {
  if (polling === current) return;
  polling = current;
  void loop(current).finally(() => {
    if (polling === current) polling = undefined;
    if (connection === current && current.sharing) startLoop(current);
  });
}
async function loop(current: Connection): Promise<void> {
  try {
    while (connection === current && current.sharing) {
      const pollEpoch = current.epoch;
      let command: Command | null;
      try {
        // Chrome resets the MV3 idle timer on extension API calls, including while paused.
        await chrome.storage.session.get("attached");
        if (current.epoch !== pollEpoch) continue;
        command = await api(current, "poll") as Command | null;
      } catch (error) {
        if (current.epoch !== pollEpoch) continue;
        throw error;
      }
      if (connection !== current || !current.sharing || !command || command.connectionEpoch !== current.epoch) continue;
      if (command.action === "disconnect") { await setSharing(current, false); continue; }
      if (current.paused) continue;
      const epoch = current.epoch;
      let value: unknown, failed = false, targetMoved = false;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!Number.isFinite(command.expiresAt) || command.expiresAt <= Date.now()) throw new Error("Command expired");
        expiry = setTimeout(() => {
          if (current.epoch === epoch) void setSharing(current, false).catch(() => {});
        }, Math.min(15_000, command.expiresAt - Date.now()));
        value = await execute(current, command);
      } catch (error) {
        if (current.epoch === epoch && error instanceof AuthenticationRequired) await setSharing(current, true, true);
        else {
          failed = true;
          if (error instanceof CaptureUnavailable) value = { captureUnavailable: true };
          if (error instanceof TargetMovedBeforeDispatch) {
            targetMoved = true;
            value = { targetMovedBeforeDispatch: true };
          }
        }
      } finally {
        clearTimeout(expiry);
        if (["click", "pointer", "fill", "type", "scroll"].includes(command.action) && current.epoch === epoch) {
          // Keep the marker visible through a paint, then remove it before returning control.
          if (!failed) await new Promise(resolve => setTimeout(resolve, 150));
          if (current.epoch === epoch) await clearAgentCursors(current);
        }
      }
      if (connection !== current || !current.sharing || current.paused || current.epoch !== epoch) continue;
      try { await api(current, "result", { id: command.id, value, failed }); }
      catch (error) { if (current.epoch === epoch) throw error; }
      // The hub fences any failed command. Do not replay it.
      if (failed && !targetMoved && !["info", "pages", "inspect", "capture"].includes(command.action) && current.epoch === epoch) await setSharing(current, false);
    }
  } catch {
    if (connection === current && current.sharing) {
      // A lost poll or result has an uncertain outcome. Do not replay commands.
      const offline = setSharing(current, false, true, false);
      await offline.catch(() => {});
      if (current.offline && !current.error) await api(current, "detached", { reason: "offline" }).catch(() => {});
    }
  }
}

async function connect(server: string, code: string): Promise<void> {
  if (connection || connecting) throw new Error("Forget the existing pairing first.");
  connecting = true;
  try {
    const origin = serverOrigin(server);
    if (!/^[A-Za-z0-9_-]{32}$/.test(code)) throw new Error("Paste the pairing code from Ponderosa.");
    const stored = await chrome.storage.local.get("instanceId");
    const instanceId = typeof stored.instanceId === "string" ? stored.instanceId : crypto.randomUUID();
    await chrome.storage.local.set({ instanceId });
    const response = await fetch(`${origin}/api/local-browser/claim`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, protocolVersion: 5, instanceId, submissionClick: true, boundSubmissionClick: true, exactSubmissionTarget: true, paused: true, url: "about:blank", title: "Chrome" }),
      credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Pairing failed. Create a fresh code in Ponderosa.");
    const paired = await response.json() as { token?: unknown; connection?: { id?: unknown } };
    const id = paired.connection?.id;
    if (typeof id !== "string" || !/^[a-f0-9-]+$/.test(id) || typeof paired.token !== "string" || !paired.token) {
      throw new Error("Ponderosa returned an invalid pairing.");
    }
    const current: Connection = { server: origin, token: paired.token, id, instanceId, attached: [],
      sharing: false, paused: true, offline: false, epoch: 0 };
    await persist(current);
    connection = current;
    await chrome.action.setBadgeBackgroundColor({ color: "#477a5b" });
    await badge(current);
  } finally { connecting = false; }
}

function status(error = connection?.error) {
  return { site: connection?.server, sharing: connection?.sharing, paused: connection?.paused, offline: connection?.offline,
    changing: Boolean(transition), retryStop: Boolean(connection?.attached.length && !connection.sharing && !transition), error };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab?.incognito || sender.url !== `chrome-extension://${chrome.runtime.id}/popup.html`) return false;
  void (async () => {
    try {
      await initialized;
      const current = connection;
      if (message.action === "connect") await connect(String(message.server), String(message.code));
      else if (current && message.action === "share" && typeof message.enabled === "boolean") await setSharing(current, message.enabled);
      else if (current?.sharing && message.action === "pause") await setSharing(current, true, true);
      else if (current?.sharing && message.action === "resume") await setSharing(current, true, false);
      else if (current && message.action === "forget") {
        await setSharing(current, false, true, false);
        // Clear the local credential even if the instance no longer accepts it.
        await api(current, "detached", { reason: "stopped" }).catch(() => {});
        await chrome.storage.local.remove("pairing");
        connection = undefined;
        blankTabs.clear();
        await chrome.action.setBadgeText({ text: "" });
      }
      respond(status());
    } catch (error) { respond(status(connection?.error ?? (error instanceof Error ? error.message : "Connection failed."))); }
  })();
  return true;
});

chrome.tabs.onUpdated.addListener((id, changes) => {
  const current = connection;
  if (!current?.sharing || current.paused || !changes.url || !current.attached.includes(id)) return;
  try { tabUrl(changes.url, id); }
  catch {
    // The owner locally changes a controlled tab to a sign-in or unsupported page.
    void setSharing(current, true, true).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener(id => {
  blankTabs.delete(id);
  if (connection) connection.attached = connection.attached.filter(tabId => tabId !== id);
});
chrome.tabs.onActivated.addListener(() => { if (connection?.sharing) void clearAgentCursors(connection); });
chrome.windows.onFocusChanged.addListener(() => { if (connection?.sharing) void clearAgentCursors(connection); });
chrome.debugger.onEvent.addListener((target, method, params) => {
  const tabId = target.tabId;
  if (tabId === undefined) return;
  if (method === "Runtime.executionContextsCleared") contexts.delete(tabId);
  if (method === "Runtime.executionContextDestroyed") {
    const frames = contexts.get(tabId);
    for (const [frame, context] of frames ?? []) if (context === params?.executionContextUniqueId) frames?.delete(frame);
  }
  if (method !== "Runtime.executionContextCreated") return;
  const context = params?.context as { id?: number; name?: string; uniqueId?: string; auxData?: { isDefault?: boolean; frameId?: string } } | undefined;
  if (!context?.uniqueId || !context.auxData?.frameId) return;
  const frameId = context.auxData.frameId;
  const key = context.auxData.isDefault ? frameId :
    context.name === submissionWorld && Number.isInteger(context.id) ? `submission:${frameId}:${context.id}` : undefined;
  if (!key) return;
  const frames = contexts.get(tabId) ?? new Map<string, string>();
  frames.set(key, context.uniqueId);
  contexts.set(tabId, frames);
});
chrome.debugger.onDetach.addListener((target, reason) => {
  const current = connection, tabId = target.tabId;
  if (tabId === undefined || detaching.has(tabId)) return;
  contexts.delete(tabId);
  if (!current || !current.attached.includes(tabId)) return;
  current.attached = current.attached.filter(id => id !== tabId);
  if (current.sharing && !current.paused && reason === "canceled_by_user") {
    void setSharing(current, true, true).catch(() => {});
  }
});

// Pairing survives restarts. Authority always requires a fresh local opt-in.
const initialized = Promise.all([chrome.storage.local.get("pairing"), chrome.storage.session.get("attached")]).then(async ([local, session]) => {
  if (!local.pairing) return;
  const current: Connection = { ...local.pairing as Pairing, attached: session.attached as number[] ?? [],
    sharing: false, paused: true, offline: false };
  connection = current;
  await quiesce(current).catch(error => { current.error = error instanceof Error ? error.message : "Chrome did not release its tabs."; });
});
chrome.runtime.onStartup.addListener(() => { void initialized; });
