import { serverOrigin } from "./policy.js";

const status = document.querySelector<HTMLElement>("#connection-status")!;
const choice = document.querySelector<HTMLSelectElement>("#application-tab")!;
const approve = document.querySelector<HTMLButtonElement>("#approve-connection")!;

async function setup(): Promise<void> {
  const isolated = chrome.extension.inIncognitoContext;
  const result = await chrome.runtime.sendMessage({ action: isolated ? "desktop-status" : "tab-status" }) as { origin?: string; id?: string; url?: string; tabs?: Array<{ id: number; title: string }>; error?: string };
  if (!result.origin || (isolated ? !result.id : !result.url)) throw new Error(result.error ?? "Open Locally again from the Chat.");
  const origin = serverOrigin(result.origin);
  status.textContent = isolated ? `Connect to ${origin}` : `Share only this tab with Ponderosa for ${new URL(result.url!).hostname}. Resume access in the extension after the page opens.`;
  if (!isolated && result.tabs?.length) {
    const reusable = result.tabs.map(tab => new Option(tab.title, String(tab.id)));
    choice.replaceChildren(...reusable, new Option("Open a new tab", ""));
    document.querySelector<HTMLElement>("#application-tab-choice")!.hidden = false;
  }
  approve.disabled = false;
  approve.addEventListener("click", async () => {
    approve.disabled = true;
    try {
      if (!await chrome.permissions.request({ origins: [`https://${new URL(origin).hostname}/*`] })) {
        throw new Error("Permission to connect to Ponderosa was declined.");
      }
      const paired = await chrome.runtime.sendMessage({ action: isolated ? "desktop-connect" : "tab-connect", id: result.id, ...(choice.value ? { tabId: Number(choice.value) } : {}) }) as { connected?: boolean; error?: string };
      if (!paired.connected) throw new Error(paired.error ?? "The helper could not connect.");
      status.textContent = "Connected. Return to Ponderosa to grant Agent access.";
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Connection failed.";
      approve.disabled = false;
    }
  });
}
void setup().catch(error => { status.textContent = error instanceof Error ? error.message : "Connection failed."; });
