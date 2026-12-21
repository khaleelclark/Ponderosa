import { backgroundCooldownDeadline, waitForBackgroundCooldown } from "./backgroundCooldown.js";
import { ApiTransportError } from "./types.js";

export type ActivityWorkerReply =
  | { status: number; statusText: string; body: string; retryAfter: string | null }
  | { error: string };

/** Register before cooldown so tabs with different resume timers can share the read. */
export async function sharedWorkspaceActivity(
  path: string, body: string, signal?: AbortSignal,
): Promise<Response | undefined> {
  if (signal?.aborted) throw signal.reason;
  if (typeof SharedWorker === "undefined" ||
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
      worker.port.postMessage("cancel");
      worker.port.close();
    };
    const abort = () => { cleanup(); reject(signal?.reason); };
    worker.onerror = () => { cleanup(); resolve(undefined); };
    worker.port.onmessage = ({ data }: MessageEvent<ActivityWorkerReply>) => {
      cleanup();
      if ("error" in data) return reject(new ApiTransportError(data.error));
      resolve(new Response(data.body || null, {
        status: data.status, statusText: data.statusText,
        headers: data.retryAfter ? { "retry-after": data.retryAfter } : undefined,
      }));
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.port.postMessage({ path, body });
    void waitForBackgroundCooldown(cooldown.signal).then(() => {
      worker.port.postMessage({ resumeAfter: backgroundCooldownDeadline() });
      timeout = setTimeout(() => {
        cleanup();
        reject(new ApiTransportError("The workspace activity worker did not respond."));
      }, 17_000);
    }, () => { /* The subscription was already settled or cancelled. */ });
  });
}
