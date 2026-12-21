import type { ActivityWorkerReply } from "./sharedWorkspaceActivity";

type Refresh = {
  subscribers: Set<MessagePort>;
  controller?: AbortController;
};

const pending = new Map<string, Refresh>();
const scope = globalThis as unknown as { onconnect: (event: { ports: [MessagePort] }) => void };

// Scope is established by the opted-in listener. The product path preserves
// server-side resource checks, and worker transport never sends credentials.
scope.onconnect = ({ ports: [port] }) => {
  let refresh: Refresh | undefined;
  let key: string;
  let path: string;
  let body: string;
  const expire = setTimeout(() => leave(), 6 * 60_000);
  function leave() {
    clearTimeout(expire);
    port.close();
    if (!refresh?.subscribers.delete(port) || refresh.subscribers.size) return;
    if (pending.get(key) === refresh) pending.delete(key);
    refresh.controller?.abort();
  }
  port.addEventListener("close", leave);
  port.onmessage = async ({ data }) => {
    if (data === "cancel") return leave();
    if (!refresh) {
      if (typeof data?.body !== "string" ||
        typeof data.scope !== "string" || !["/api/workspace/directory/activity", "/api/branches/engine/workspace/directory/activity"].includes(data.path)) {
        return leave();
      }
      ({ path, body } = data);
      key = JSON.stringify([data.scope, path, body]);
      refresh = pending.get(key) ?? { subscribers: new Set() };
      pending.set(key, refresh);
      refresh.subscribers.add(port);
      return;
    }
    if (data !== "ready" || pending.get(key) !== refresh) return;
    // Only subscribers registered before dispatch can share this snapshot.
    pending.delete(key);
    const { subscribers } = refresh;
    const controller = new AbortController();
    refresh.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let result: ActivityWorkerReply;
    try {
      const response = await fetch(path, {
        method: "POST", body, headers: { "content-type": "application/json" },
        credentials: "omit", cache: "no-store", redirect: "error", signal: controller.signal,
      });
      result = {
        status: response.status, statusText: response.statusText,
        retryAfter: response.headers.get("retry-after"), body: await response.text(),
      };
    } catch {
      result = { error: "The workspace activity connection was interrupted." };
    } finally {
      clearTimeout(timeout);
    }
    for (const subscriber of subscribers) subscriber.postMessage(result);
  };
};
