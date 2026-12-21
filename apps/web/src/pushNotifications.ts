import type { WebPushStatusDto } from "@ponderosa/core";
import { api } from "./api";
import { createClientId } from "./clientId";
import { isIOSDevice } from "./browserPlatform";
import { currentProductScope, isBranchesPath } from "./api/productScope";

const DEVICE_KEY = "ponderosa.push.device.v1";
const STATUS_SIGNAL_KEY = "ponderosa.push.status-changed.v1";
let fallbackDeviceId: string | undefined;

export type WebPushState =
  | { kind: "installation_required"; message: string }
  | { kind: "unsupported"; message: string }
  | { kind: "insecure_origin"; message: string }
  | { kind: "permission_default"; message: string }
  | { kind: "permission_denied"; message: string }
  | { kind: "host_unconfigured"; message: string }
  | { kind: "permission_granted"; message: string }
  | { kind: "subscription_failed"; message: string }
  | { kind: "active"; message: string };

/** A disabled action must explain the prerequisite that prevents it. */
export function webPushEnableBlockReason(state: WebPushState): string | undefined {
  switch (state.kind) {
    case "installation_required":
    case "host_unconfigured":
    case "unsupported":
    case "insecure_origin":
    case "permission_denied":
      return state.message;
    default:
      return undefined;
  }
}

interface WebPushPrerequisites {
  ios?: boolean;
  standalone?: boolean;
  supported: boolean;
  secure: boolean;
  permission: NotificationPermission | "unsupported";
}

export function classifyWebPushState(
  prerequisites: WebPushPrerequisites,
  host?: WebPushStatusDto,
  deviceActive = false,
  failure?: string,
): WebPushState {
  if (prerequisites.ios && !prerequisites.standalone && prerequisites.secure) return {
    kind: "installation_required",
    message: "On iPhone or iPad, notifications require iOS/iPadOS 16.4 or later and the Home Screen app. Open Ponderosa in Safari, open Share (or More, then Share), choose Add to Home Screen, and keep Open as Web App enabled if shown. Open the new Home Screen icon, return to Settings → Notifications, then enable push.",
  };
  if (!prerequisites.supported) return { kind: "unsupported", message: prerequisites.ios
    ? "Web Push is unavailable in this Home Screen app. It requires iOS/iPadOS 16.4 or later. Check for system updates and reopen Ponderosa from its Home Screen icon."
    : "This browser does not support Web Push." };
  if (!prerequisites.secure) return { kind: "insecure_origin", message: "Browser push requires HTTPS or localhost. Open Ponderosa from a secure origin." };
  if (host && host.configuration !== "active") return {
    kind: "host_unconfigured",
    message: host.detail ?? (host.configuration === "invalid" ? "This host's Web Push configuration is invalid." : "Web Push is not set up on this host."),
  };
  if (failure) return { kind: "subscription_failed", message: `Push subscription failed: ${failure} Retry from this device.` };
  if (prerequisites.permission === "denied") return { kind: "permission_denied", message: prerequisites.ios ? "Notifications are blocked. Open iPhone/iPad Settings → Notifications → Ponderosa and allow notifications, then return here." : "Browser notification permission is blocked. Allow notifications in this site's browser settings." };
  if (prerequisites.permission === "default") return { kind: "permission_default", message: "Browser notification permission has not been requested. Enable push when you are ready." };
  if (deviceActive) return { kind: "active", message: "Browser push is active for this device." };
  return { kind: "permission_granted", message: "Permission is granted, but this device is not subscribed yet." };
}

function prerequisites(): WebPushPrerequisites {
  const supported = typeof navigator !== "undefined" && "serviceWorker" in navigator &&
    typeof window !== "undefined" && "PushManager" in window && typeof Notification !== "undefined";
  return {
    ios: isIOSDevice(),
    standalone: typeof window !== "undefined" && (window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true),
    supported,
    secure: typeof window !== "undefined" && window.isSecureContext,
    permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  };
}

function webPushDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const created = createClientId("", () => `device-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    window.localStorage.setItem(DEVICE_KEY, created);
    return created;
  } catch {
    // A stable ID for this loaded tab still lets registration work when browser
    // storage is unavailable. Endpoint deduplication prevents duplicates later.
    fallbackDeviceId ??= createClientId("ephemeral-", () => String(Date.now()));
    return fallbackDeviceId;
  }
}

function applicationServerKey(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = window.atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function sameApplicationServerKey(subscription: PushSubscription, expected: Uint8Array<ArrayBuffer>): boolean {
  const current = subscription.options.applicationServerKey;
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((value, index) => value === expected[index]);
}

function signalStatusChanged(): void {
  try { window.localStorage.setItem(STATUS_SIGNAL_KEY, String(Date.now())); } catch { /* storage may be unavailable */ }
  window.dispatchEvent(new Event("ponderosa-push-status-changed"));
}

export function subscribeWebPushChanges(listener: () => void): () => void {
  const local = () => listener();
  const storage = (event: StorageEvent) => { if (event.key === STATUS_SIGNAL_KEY) listener(); };
  window.addEventListener("ponderosa-push-status-changed", local);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener("ponderosa-push-status-changed", local);
    window.removeEventListener("storage", storage);
  };
}

/** Recheck recoverable browser and host prerequisites when Settings regains attention. */
export function subscribeWebPushRecovery(listener: () => void): () => void {
  let pending: number | undefined;
  const schedule = () => {
    if (pending !== undefined) window.clearTimeout(pending);
    pending = window.setTimeout(() => {
      pending = undefined;
      listener();
    }, 50);
  };
  const focused = () => schedule();
  const visible = () => {
    if (document.visibilityState === "visible") schedule();
  };
  const unsubscribeChanges = subscribeWebPushChanges(schedule);
  window.addEventListener("focus", focused);
  document.addEventListener("visibilitychange", visible);
  return () => {
    if (pending !== undefined) window.clearTimeout(pending);
    unsubscribeChanges();
    window.removeEventListener("focus", focused);
    document.removeEventListener("visibilitychange", visible);
  };
}

export async function inspectWebPush(): Promise<WebPushState> {
  const initial = prerequisites();
  if (!initial.supported || !initial.secure || (initial.ios && !initial.standalone)) return classifyWebPushState(initial);
  try {
    const status = await api.getWebPushStatus(webPushDeviceId());
    if (status.configuration !== "active" || initial.permission !== "granted") return classifyWebPushState(initial, status);
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    const keyMatches = Boolean(subscription && status.publicKey && sameApplicationServerKey(subscription, applicationServerKey(status.publicKey)));
    return classifyWebPushState(initial, status, Boolean(keyMatches && status.deviceRegistered));
  } catch (error) {
    return classifyWebPushState(initial, undefined, false, error instanceof Error ? error.message : "Could not check this device.");
  }
}

export async function syncWebPush(requestPermission: boolean): Promise<WebPushState> {
  let current = prerequisites();
  if (!current.supported || !current.secure || (current.ios && !current.standalone)) return classifyWebPushState(current);
  let status: WebPushStatusDto;
  try {
    status = await api.getWebPushStatus(webPushDeviceId());
  } catch (error) {
    return classifyWebPushState(current, undefined, false, error instanceof Error ? error.message : "Host status is unavailable.");
  }
  if (status.configuration !== "active" || !status.publicKey) return classifyWebPushState(current, status);
  if (current.permission === "default" && requestPermission) {
    try {
      await Notification.requestPermission();
    } catch (error) {
      return classifyWebPushState(current, status, false, error instanceof Error ? error.message : "The permission request failed.");
    }
    current = prerequisites();
  }
  if (current.permission !== "granted") return classifyWebPushState(current, status);
  try {
    const registration = await navigator.serviceWorker.ready;
    const expectedKey = applicationServerKey(status.publicKey);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameApplicationServerKey(subscription, expectedKey)) {
      await subscription.unsubscribe();
      await api.deleteWebPushSubscription(webPushDeviceId()).catch(() => undefined);
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: expectedKey });
    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error("The browser returned an incomplete subscription.");
    await api.upsertWebPushSubscription({
      deviceId: webPushDeviceId(),
      endpoint: json.endpoint,
      expirationTime: json.expirationTime,
      keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      updatedAt: new Date().toISOString(),
    });
    signalStatusChanged();
    return classifyWebPushState(current, status, true);
  } catch (error) {
    return classifyWebPushState(current, status, false, error instanceof Error ? error.message : "The browser rejected the subscription.");
  }
}

export async function disableWebPush(): Promise<WebPushState> {
  const current = prerequisites();
  if (!current.supported || !current.secure) return classifyWebPushState(current);
  try {
    const status = await api.getWebPushStatus(webPushDeviceId());
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    await subscription?.unsubscribe();
    await api.deleteWebPushSubscription(webPushDeviceId());
    signalStatusChanged();
    return classifyWebPushState(current, status, false);
  } catch (error) {
    return classifyWebPushState(current, undefined, false, error instanceof Error ? error.message : "Could not remove this subscription.");
  }
}

/** Reconcile the browser's bounded displayed-notification set directly with
 * canonical state instead of enumerating the complete active feed. */
const DISPLAYED_PUSH_RETRY_DELAYS_MS = [150, 500] as const;

function displayedPushInProduct(notification: Notification, product: ReturnType<typeof currentProductScope>): boolean {
  const url=notification.data?.url;
  if(typeof url!=="string")return false;
  try { const target=new URL(url,location.origin);
    return target.origin===location.origin&&(isBranchesPath(target.pathname)?"branches":"dev")===product;
  }catch{return false;}
}

function displayedPushRequestId(notification: Notification): string | undefined {
  try {
    const outer = new URL(notification.data.url, location.origin);
    const workspace = outer.searchParams.get("workspace");
    const focus = (isBranchesPath(outer.pathname) && workspace ? new URL(workspace, location.origin) : outer)
      .searchParams.get("focus");
    return focus?.startsWith("request:") ? focus.slice("request:".length) : undefined;
  } catch { return undefined; }
}

async function waitForDisplayedPushRetry(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => window.setTimeout(resolve, delayMs));
}

async function reconcileDisplayedPushChunk(
  registration: ServiceWorkerRegistration,
  notificationIds: readonly string[],
  product: ReturnType<typeof currentProductScope>,
): Promise<boolean> {
  let remainingIds = [...notificationIds];
  for (let attempt = 0; attempt <= DISPLAYED_PUSH_RETRY_DELAYS_MS.length; attempt += 1) {
    if (remainingIds.length === 0) return true;
    if (currentProductScope() !== product) return false;
    try {
      const candidates = new Set(remainingIds);
      const observed = new Map((await registration.getNotifications())
        .filter(item => candidates.has(item.tag) && displayedPushInProduct(item, product))
        .map(item => [item.tag, item]));
      const targets = Object.fromEntries([...observed].flatMap(([id, item]) => {
        const requestId = displayedPushRequestId(item);
        return requestId ? [[id, requestId]] : [];
      }));
      const activeIds = new Set(await api.activeNotificationIds(remainingIds, targets));
      const displayed = await registration.getNotifications();
      if (currentProductScope() !== product) return false;
      for (const notification of displayed) {
        const prior = observed.get(notification.tag);
        if (prior && prior.data?.url === notification.data?.url && !activeIds.has(notification.tag) && displayedPushInProduct(notification,product)) {
          notification.close();
        }
      }
      return true;
    } catch {
      const retryDelay = DISPLAYED_PUSH_RETRY_DELAYS_MS[attempt];
      if (retryDelay === undefined) return false;
      await waitForDisplayedPushRetry(retryDelay);
      try {
        const displayedIds = new Set(
          (await registration.getNotifications()).map((notification) => notification.tag).filter(Boolean),
        );
        remainingIds = remainingIds.filter((id) => displayedIds.has(id));
      } catch {
        // Retry the same bounded chunk when the browser cannot enumerate it.
      }
    }
  }
  return false;
}

let displayedPushReconciliation: Promise<boolean> | undefined;

async function performDisplayedPushReconciliation(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return true;
  try {
    const registration = await navigator.serviceWorker.ready;
    const product = currentProductScope();
    // Unbound legacy pushes remain untouched; only their canonical destination
    // establishes the product whose active-ID projection can close them.
    const displayed = (await registration.getNotifications()).filter(notification=>displayedPushInProduct(notification,product));
    let reconciled = true;
    for (let index = 0; index < displayed.length; index += 100) {
      const chunk = displayed.slice(index, index + 100);
      const ids = [...new Set(chunk.map((notification) => notification.tag).filter(Boolean))];
      if (!await reconcileDisplayedPushChunk(registration, ids, product)) reconciled = false;
    }
    return reconciled;
  } catch {
    // Surface an unavailable canonical check so the App can retain one retry.
    return false;
  }
}

export function reconcileDisplayedPushNotifications(): Promise<boolean> {
  if (displayedPushReconciliation) return displayedPushReconciliation;
  const reconciliation = performDisplayedPushReconciliation().finally(() => {
    if (displayedPushReconciliation === reconciliation) displayedPushReconciliation = undefined;
  });
  displayedPushReconciliation = reconciliation;
  return reconciliation;
}
