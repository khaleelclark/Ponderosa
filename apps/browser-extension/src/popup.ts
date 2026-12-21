import { serverOrigin } from "./policy.js";

const status = document.querySelector<HTMLElement>("#status")!;
const instance = document.querySelector<HTMLElement>("#instance")!;
const pair = document.querySelector<HTMLFormElement>("#pair")!;
const controls = document.querySelector<HTMLElement>("#controls")!;
const serverInput = document.querySelector<HTMLInputElement>("#server")!;
const codeInput = document.querySelector<HTMLInputElement>("#code")!;
const share = document.querySelector<HTMLInputElement>("#share")!;
const pause = document.querySelector<HTMLButtonElement>("#pause")!;
const resume = document.querySelector<HTMLButtonElement>("#resume")!;
const retryStop = document.querySelector<HTMLButtonElement>("#retry-stop")!;
const forget = document.querySelector<HTMLButtonElement>("#forget")!;
const connect = document.querySelector<HTMLButtonElement>("#connect")!;
let busy = false;

function render(result: { site?: string; sharing?: boolean; paused?: boolean; offline?: boolean; retryStop?: boolean; changing?: boolean; error?: string }) {
  pair.hidden = Boolean(result.site);
  controls.hidden = !result.site;
  instance.textContent = result.site ?? "";
  status.textContent = result.error ?? (result.changing ? "Waiting for Chrome to finish changing access…" : !result.site ? "Not paired" : result.offline ? "Offline · sharing off" :
    result.sharing ? result.paused ? "Paused for manual control" : "Sharing all Chrome windows" : "Sharing off");
  share.checked = Boolean(result.sharing);
  share.disabled = Boolean(result.retryStop);
  retryStop.hidden = !result.retryStop;
  pause.hidden = !result.sharing || Boolean(result.paused);
  resume.hidden = !result.sharing || !result.paused;
}

async function send(message: Record<string, unknown>) {
  render(await chrome.runtime.sendMessage(message) as Parameters<typeof render>[0]);
}
function report(error: unknown) {
  status.textContent = error instanceof Error ? error.message : "Chrome Sharing could not connect.";
}
async function change(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  for (const control of [connect, share, pause, resume, forget, retryStop]) control.disabled = true;
  try { await action(); }
  catch (error) { await send({ action: "status" }).catch(() => {}); report(error); }
  finally {
    busy = false;
    for (const control of [connect, pause, resume, forget, retryStop]) control.disabled = false;
    share.disabled = !retryStop.hidden;
  }
}
pair.addEventListener("submit", event => {
  event.preventDefault();
  void change(async () => {
    const server = serverOrigin(serverInput.value.trim());
    const code = codeInput.value.trim();
    if (code.length !== 32) throw new Error("Paste the pairing code from Ponderosa.");
    if (!await chrome.permissions.request({ origins: [`https://${new URL(server).hostname}/*`] })) {
      throw new Error("Permission to connect to Ponderosa was declined.");
    }
    await send({ action: "connect", server, code });
    codeInput.value = "";
  });
});
share.addEventListener("change", () => void change(() => send({ action: "share", enabled: share.checked })));
pause.addEventListener("click", () => void change(() => send({ action: "pause" })));
resume.addEventListener("click", () => void change(() => send({ action: "resume" })));
retryStop.addEventListener("click", () => void change(() => send({ action: "share", enabled: false })));
forget.addEventListener("click", () => void change(() => send({ action: "forget" })));
void send({ action: "status" }).catch(report);
