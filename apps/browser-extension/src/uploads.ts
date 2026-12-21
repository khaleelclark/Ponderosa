type Send = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
const references = new Map<string, { pageId: string; objectId: string }>();
const MAX_BYTES = 10 * 1024 * 1024;

/** Fixed browser operations only; file bytes come from an authorized managed artifact. */
export async function upload(send: Send, pageId: string, args: Record<string, unknown>): Promise<unknown> {
  const { name, type, size, base64, uploadId, selector } = managedUpload(args);
  const selected = await send("Runtime.evaluate", {
    expression: `(() => { const selector=${JSON.stringify(selector ?? null)}; const nodes=selector ? document.querySelectorAll(selector) : document.querySelectorAll('input[type="file"]'); if(nodes.length!==1) throw new Error('Choose one file input'); return nodes[0]; })()`,
    returnByValue: false,
  });
  const objectId = (selected.result as { objectId?: string } | undefined)?.objectId;
  if (selected.exceptionDetails || !objectId) throw new Error("Choose one file input using its selector");
  references.set(uploadId, { pageId, objectId });
  const result = await send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: `function(name,type,size,base64) { return (${attachManagedFile.toString()})(this,name,type,size,base64); }`,
    arguments: [name, type, size, base64].map(value => ({ value })), returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error("File attachment failed");
  return (result.result as { value?: unknown } | undefined)?.value;
}

export async function clearUploads(send: Send, pageId: string, uploadId?: string): Promise<void> {
  for (const [id, reference] of references) {
    if (reference.pageId !== pageId || (uploadId !== undefined && uploadId !== id)) continue;
    try {
      const result = await send("Runtime.callFunctionOn", { objectId: reference.objectId, functionDeclaration: "function(){ if(this instanceof HTMLInputElement && this.type==='file') this.value=''; }", returnByValue: true });
      if (result.exceptionDetails) throw new Error("File cleanup failed");
    } catch (error) {
      if (!(error instanceof Error) || !/Cannot find context|Cannot find object|Could not find object|Execution context was destroyed/.test(error.message)) throw error;
    }
    references.delete(id);
  }
}

export function managedUpload(args: Record<string, unknown>) {
  const { name, type, size, base64, uploadId, selector } = args;
  if (typeof uploadId !== "string" || uploadId.length > 100 || typeof name !== "string" || !name || name.length > 240 || /[\\/\x00-\x1f]/.test(name)
    || typeof type !== "string" || !["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"].includes(type)
    || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES
    || typeof base64 !== "string" || base64.length > Math.ceil(MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
    || (selector !== undefined && (typeof selector !== "string" || !selector || selector.length > 2000))) throw new Error("Invalid managed upload");
  if (atob(base64).length !== size) throw new Error("Upload size mismatch");
  return { name, type, size, base64, uploadId, selector };
}

export function attachManagedFile(
  target: unknown, name: string, type: string, size: number, base64: string,
  scope?: { origin: string; deadline: number; uploadId: string; clear: boolean },
) {
  type Attachment = { input: HTMLInputElement; file: File };
  let attachments: Map<string, Attachment> | undefined;
  let input = target;
  if (scope) {
    if (location.origin !== scope.origin || Date.now() >= scope.deadline ||
        document.querySelector('input[type="password"],input[autocomplete="one-time-code"],input[autocomplete="current-password"],input[autocomplete="new-password"]') ||
        [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"],iframe[src*="/recaptcha/"][src*="/bframe"],iframe[src*="hcaptcha.com"][src*="frame=challenge"]')]
          .some(frame => frame.getClientRects().length && getComputedStyle(frame).visibility === "visible")) return { blocked: true };
    const state = globalThis as typeof globalThis & { ponderosaUploads?: Map<string, Attachment> };
    attachments = state.ponderosaUploads ??= new Map();
    if (scope.clear) {
      const attachment = attachments.get(scope.uploadId);
      if (attachment && attachment.input.files?.[0] === attachment.file) attachment.input.value = "";
      attachments.delete(scope.uploadId);
      return null;
    }
    const matches = document.querySelectorAll(typeof target === "string" ? target : 'input[type="file"]');
    input = matches.length === 1 ? matches[0] : undefined;
  }
  if (!(input instanceof HTMLInputElement) || input.type !== "file" || input.matches(":disabled") || input.multiple || !input.isConnected) {
    if (scope) return { unavailable: true };
    throw new Error("Unsupported file input");
  }
  const extension = "." + name.split(".").at(-1)!.toLowerCase();
  const accepted = input.accept.split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (accepted.length && !accepted.some(value => value.startsWith(".") ? value === extension :
      value.endsWith("/*") ? type.startsWith(value.slice(0, -1)) : value === type)) {
    if (scope) return { unavailable: true };
    throw new Error("File type not accepted");
  }
  const bytes = Uint8Array.from(atob(base64), value => value.charCodeAt(0));
  if (bytes.length !== size) throw new Error("Size mismatch");
  if (scope && Date.now() >= scope.deadline) return { blocked: true };
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], name, { type }));
  input.files = transfer.files;
  const assigned = input.files?.[0];
  if (scope && assigned) attachments!.set(scope.uploadId, { input, file: assigned });
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  const file = input.files?.[0];
  return { name: file?.name, size: file?.size, type: file?.type, count: input.files?.length };
}
