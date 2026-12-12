interface ChromeTab { id?: number; windowId?: number; url?: string; pendingUrl?: string; title?: string; active?: boolean; incognito: boolean }
declare const chrome: {
  debugger: {
    attach(target: { tabId: number }, version: string): Promise<void>;
    detach(target: { tabId: number }): Promise<void>;
    sendCommand(target: { tabId: number }, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
    onEvent: { addListener(callback: (target: { tabId?: number }, method: string, params?: Record<string, unknown>) => void): void };
    onDetach: { addListener(callback: (target: { tabId?: number }, reason: "target_closed" | "canceled_by_user") => void): void };
  };
  tabs: {
    get(id: number): Promise<ChromeTab>;
    query(query: { windowType: "normal" }): Promise<ChromeTab[]>;
    create(options: { windowId: number; url: string; active: boolean }): Promise<ChromeTab>;
    remove(id: number): Promise<void>;
    onActivated: { addListener(callback: () => void): void };
    onUpdated: { addListener(callback: (id: number, changes: { url?: string; status?: string }) => void): void };
    onRemoved: { addListener(callback: (id: number) => void): void };
  };
  windows: {
    get(id: number): Promise<{ id?: number; type?: string; incognito: boolean }>;
    getLastFocused(query: { windowTypes: ["normal"] }): Promise<{ id?: number; type?: string; incognito: boolean }>;
    onFocusChanged: { addListener(callback: () => void): void };
  };
  storage: { local: ChromeStorage; session: ChromeStorage };
  permissions: { request(value: { origins: string[] }): Promise<boolean> };
  runtime: {
    sendMessage(value: unknown): Promise<unknown>;
    onStartup: { addListener(callback: () => void): void };
    onMessage: { addListener(callback: (message: Record<string, unknown>, sender: { id?: string; url?: string; tab?: ChromeTab }, respond: (response: unknown) => void) => boolean): void };
    id: string;
  };
  action: { setBadgeText(value: { text: string }): Promise<void>; setBadgeBackgroundColor(value: { color: string }): Promise<void> };
};
interface ChromeStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(value: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}
