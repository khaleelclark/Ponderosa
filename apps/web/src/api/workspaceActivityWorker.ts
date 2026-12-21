import type { ActivityWorkerReply } from "./sharedWorkspaceActivity";

type Refresh = {
  subscribers: Set<MessagePort>;
  controller?: AbortController;
};

const pending = new Map<string, Refresh>();
const resumed = new Map<string, { deadline: number; response: ActivityWorkerReply }>();
const resumeWindowMs = 1_000;
const scope = globalThis as unknown as { onconnect: (event: { ports: [MessagePort] }) => void };

// A shared worker is origin- and browser-storage-partition scoped. Both routes
// use the same-origin operator session and retain their own server scope checks.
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
        !["/api/workspace/directory/activity", "/api/branches/engine/workspace/directory/activity"].includes(data.path)) {
        return leave();
      }
      ({ path, body } = data);
      key = JSON.stringify([path, body]);
      refresh = pending.get(key) ?? { subscribers: new Set() };
      pending.set(key, refresh);
      refresh.subscribers.add(port);
      return;
    }
    const deadline = data?.resumeAfter;
    if (typeof deadline !== "number") return;
    const recent = resumed.get(key);
    if (recent?.deadline === deadline && Date.now() < deadline + resumeWindowMs) {
      port.postMessage(recent.response);
      return;
    }
    if (refresh.controller) return;
    const { subscribers } = refresh;
    const controller = new AbortController();
    refresh.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let result: ActivityWorkerReply;
    try {
      const response = await fetch(path, {
        method: "POST", body, headers: { "content-type": "application/json" },
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: controller.signal,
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
    if (pending.get(key) === refresh) {
      pending.delete(key);
      const now = Date.now();
      if ("status" in result && result.status === 200 && deadline <= now && now < deadline + resumeWindowMs) {
        // Another tab can resume after the first gets its response. Retain only
        // this cooldown wave in memory through the stagger.
        const completed = { deadline, response: result };
        resumed.set(key, completed);
        setTimeout(() => {
          if (resumed.get(key) === completed) resumed.delete(key);
        }, deadline + resumeWindowMs - now);
      }
    }
    for (const subscriber of subscribers) subscriber.postMessage(result);
  };
};
