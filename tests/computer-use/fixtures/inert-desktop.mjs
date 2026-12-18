export const launches = [];
export const windows = [
  { id: "1".repeat(64), title: "Controlled native target", focused: false },
  { id: "2".repeat(64), title: "Other native window", focused: true },
];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFhcAAAAASUVORK5CYII=", "base64");

function launch(options, mode) {
  const record = { options, actions: [], closed: false };
  launches.push(record);
  return {
    width: 1, height: 1, mode,
    windowId: options.windowId,
    async frame(signal) {
      signal.throwIfAborted();
      return png;
    },
    async input(input, signal) {
      signal.throwIfAborted();
      record.actions.push(input);
    },
    async close() { record.closed = true; },
  };
}

export const macDesktopAvailable = () => true;
export const macDesktopDiagnostics = () => ({ code: "available", screenRecording: true, accessibility: true });
export function requestMacDesktopPermission() {
  throw new Error("Fixture cannot request native permissions");
}
export const discoverMacDesktopWindows = async () => windows;
export const startMacDesktop = async (options, bundleId, foreground, initialUrl, waitForWindow, windowId) =>
  launch({ ...options, bundleId, foreground, initialUrl, waitForWindow, windowId }, foreground ? "foreground" : "background");

export const linuxBrowserBrokerAvailable = () => true;
export const startLinuxBrokeredBrowser = async options => launch(options, "separate");
