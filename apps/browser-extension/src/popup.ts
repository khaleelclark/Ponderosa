import { serverOrigin } from "./policy.js";
const status = document.querySelector<HTMLElement>("#status")!;
const connect = document.querySelector<HTMLButtonElement>("#connect")!;
const disconnect = document.querySelector<HTMLButtonElement>("#disconnect")!;
const pause = document.querySelector<HTMLButtonElement>("#pause")!;
const resume = document.querySelector<HTMLButtonElement>("#resume")!;
async function refresh() {
  const result = await chrome.runtime.sendMessage({ action: "status" }) as { connected?: boolean; paused?: boolean; pageMode?: boolean; reconnecting?: boolean; revoked?: boolean; site?: string; error?: string };
  status.textContent = result.error ?? (result.reconnecting ? "Reconnecting to Ponderosa…" : result.connected ? result.paused ? `Paused · paired with ${result.site}` : `Connected to ${result.site}${result.pageMode ? " · Page controls" : ""}` : "Not connected");
  connect.disabled = Boolean(result.connected);
  disconnect.hidden = !result.connected;
  disconnect.textContent = result.revoked ? "Retry disconnect" : "Disconnect";
  pause.hidden = !result.connected || Boolean(result.paused) || Boolean(result.revoked);
  if (result.reconnecting) setTimeout(() => void refresh().catch(() => {}), 1_000);
  resume.hidden = !result.connected || !result.paused || Boolean(result.revoked) || Boolean(result.reconnecting);
}
connect.addEventListener("click", async () => {
  try {
    const server = serverOrigin(document.querySelector<HTMLInputElement>("#server")!.value.trim());
    const code = document.querySelector<HTMLInputElement>("#code")!.value.trim();
    if (code.length !== 32) throw new Error("Paste the pairing code from Ponderosa.");
    if (!document.querySelector<HTMLInputElement>("#consent")!.checked) throw new Error("Confirm access to this window first.");
    if (!await chrome.permissions.request({ origins: [`https://${new URL(server).hostname}/*`] })) throw new Error("Permission to connect to Ponderosa was not granted.");
    connect.disabled = true;
    const result = await chrome.runtime.sendMessage({ action: "connect", server, code }) as { error?: string };
    if (result.error) throw new Error(result.error);
    document.querySelector<HTMLInputElement>("#code")!.value = "";
    await refresh();
  } catch (error) { status.textContent = error instanceof Error ? error.message : "Connection failed"; connect.disabled = false; }
});
for (const [button, action] of [[pause, "pause"], [resume, "resume"], [disconnect, "disconnect"]] as const) button.addEventListener("click", async () => {
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ action }) as { error?: string };
    await refresh();
    if (result.error) status.textContent = result.error;
  } catch (error) { status.textContent = error instanceof Error ? error.message : "Connection failed"; }
  finally { button.disabled = false; }
});
void refresh();
