import type { AssistantMountApi, AssistantMountWindow } from "./assistantMount";

let runtimeLoad: Promise<AssistantMountApi> | undefined;
let failedLoads = 0;
const chunkGlobalPrefix = "ponderosaAssistantChunks_";

export function resetFailedAssistantRuntime() {
  delete (window as AssistantMountWindow).__ponderosaAssistantMount;
  for (const key of Object.keys(window)) {
    if (key.startsWith(chunkGlobalPrefix)) Reflect.deleteProperty(window, key);
  }
  failedLoads++;
  runtimeLoad = undefined;
}
const scriptPath = /^\/assistant-assets\/static\/js\/[A-Za-z0-9_-]+\.[a-f0-9]{8,64}\.js$/u;

function preloadScript(src: string): { link: HTMLLinkElement; loaded: Promise<void> } {
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "script";
  link.href = src;
  const loaded = new Promise<void>((resolve, reject) => {
    link.onload = () => resolve();
    link.onerror = () => reject(Error("Assistant assets could not be loaded."));
  });
  return { link, loaded };
}

function executeScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    const cleanup = () => {
      window.removeEventListener("error", failedInitialization);
      script.remove();
    };
    function failedInitialization(event: ErrorEvent) {
      if (event.filename !== script.src) return;
      cleanup();
      reject(Error("Assistant did not start."));
    }
    script.onload = () => { cleanup(); resolve(); };
    script.onerror = () => { cleanup(); reject(Error("Assistant assets could not be loaded.")); };
    window.addEventListener("error", failedInitialization);
    document.head.append(script);
  });
}

export function loadAssistantRuntime(): Promise<AssistantMountApi> {
  runtimeLoad ??= (async () => {
    const response = await fetch("/assistant-assets/manifest.json", { cache: "no-store" });
    if (!response.ok) throw Error("Assistant assets could not be loaded.");
    const manifest = await response.json() as {entries?: {assistant?: {initial?: {js?: unknown}}}};
    const scripts = manifest?.entries?.assistant?.initial?.js;
    if (!Array.isArray(scripts) || !scripts.length || scripts.length > 16 ||
        new Set(scripts).size !== scripts.length ||
        scripts.some(src => typeof src !== "string" || !scriptPath.test(src))) {
      throw Error("Assistant assets are unavailable.");
    }
    // A failed preload can be reused by the document even after a fresh
    // manifest read. Change the request key only for explicit recovery.
    const urls = scripts.map(src => failedLoads ? `${src}?assistantRetry=${failedLoads}` : src);
    const preloads = urls.map(preloadScript);
    try {
      // Do not execute a partial release when one of its downloads failed.
      const ready = Promise.all(preloads.map(item => item.loaded));
      document.head.append(...preloads.map(item => item.link));
      await ready;
      for (const src of urls) await executeScript(src);
      const runtime = (window as AssistantMountWindow).__ponderosaAssistantMount;
      if (!runtime || runtime.productScope() !== "branches") throw Error("Assistant did not start.");
      return runtime;
    } finally {
      for (const {link} of preloads) link.remove();
    }
  })();
  return runtimeLoad;
}

export function preloadAssistantRuntime(): void {
  // Mount owns reporting and retries even if this route is left first.
  void loadAssistantRuntime().catch(() => {});
}
