import { waitForBackgroundCooldown } from "./backgroundCooldown.js";
import { ApiTransportError } from "./types.js";

export type ActivityWorkerReply =
  | { status: number; statusText: string; body: string; retryAfter: string | null }
  | { error: string };

const activityScopes = new Map<string, { id: string; controller: AbortController }>();

/** Scope comes from a live stream on an explicitly single-operator listener. */
export function setActivitySharingScope(path: string, id?: string): void {
  const previous = activityScopes.get(path);
  if (previous?.id === id) return;
  previous?.controller.abort();
  if (id) activityScopes.set(path, { id, controller: new AbortController() });
  else activityScopes.delete(path);
}

/** Register before cooldown so tabs with different resume timers can share the read. */
export async function sharedWorkspaceActivity(
  path: string, body: string, signal?: AbortSignal,
): Promise<Response | undefined> {
  if (signal?.aborted) throw signal.reason;
  const scope = activityScopes.get(path);
  if (!scope || typeof SharedWorker === "undefined" ||
    !["/api/workspace/directory/activity", "/api/branches/engine/workspace/directory/activity"].includes(path)) return;
  let worker: SharedWorker;
  try {
    worker = new SharedWorker(new URL("./workspaceActivityWorker.ts", import.meta.url));
  } catch {
    return;
  }
  const cooldown = new AbortController();
  return new Promise<Response | undefined>((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timeout);
      worker.onerror = null;
      worker.port.onmessage = null;
      cooldown.abort();
      signal?.removeEventListener("abort", abort);
      scope.controller.signal.removeEventListener("abort", scopeLost);
      worker.port.postMessage("cancel");
      worker.port.close();
    };
    const abort = () => { cleanup(); reject(signal?.reason); };
    const scopeLost = () => { cleanup(); resolve(undefined); };
    worker.onerror = scopeLost;
    worker.port.onmessage = ({ data }: MessageEvent<ActivityWorkerReply>) => {
      cleanup();
      if ("error" in data) return reject(new ApiTransportError(data.error));
      if (data.status === 401 || data.status === 403) {
        setActivitySharingScope(path);
        return resolve(undefined);
      }
      resolve(new Response(data.body || null, {
        status: data.status, statusText: data.statusText,
        headers: data.retryAfter ? { "retry-after": data.retryAfter } : undefined,
      }));
    };
    signal?.addEventListener("abort", abort, { once: true });
    scope.controller.signal.addEventListener("abort", scopeLost, { once: true });
    worker.port.postMessage({ path, body, scope: scope.id });
    void waitForBackgroundCooldown(cooldown.signal).then(() => {
      worker.port.postMessage("ready");
      timeout = setTimeout(() => {
        cleanup();
        reject(new ApiTransportError("The workspace activity worker did not respond."));
      }, 17_000);
    }, () => { /* The subscription was already settled or cancelled. */ });
  });
}
