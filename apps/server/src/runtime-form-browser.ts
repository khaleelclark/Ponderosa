import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { promises as fs } from "@ponderosa/native-host/fs";
import type { BrowserProtocolConnection } from "./approved-chrome-connection.js";
import { formObject, parseRuntimeFormMapping, parseRuntimeFormPacket, runtimeFormMultipart, runtimeFormRequest,
  type RuntimeFormBinding, type RuntimeFormBrowserInput, type RuntimeFormMapping } from "./runtime-form-contract.js";

type PausedFormRequest = {
  requestId: string;
  frameId: string;
  resourceType: string;
  request: { url: string; method: string; headers: Record<string, string>; hasPostData?: boolean };
};

export class RuntimeFormBrowser {
  private readonly stop = new AbortController();
  private readonly bytes: Buffer;
  private readonly verified: RuntimeFormBrowserInput;
  private binding?: { id: string; contextId: number; mapping: RuntimeFormMapping };
  private attachment?: { directory: string; contextId: number; inputId: string };
  private uploadStarted = false;
  private uploadReceipt?: string;
  private blocks = new Set<string>();
  private resourceCount = 0;
  private releaseCapture?: (seen: boolean) => void;

  constructor(private readonly connection: BrowserProtocolConnection, private readonly session: string,
    private readonly frame: string, readonly pageId: string, input: RuntimeFormBrowserInput) {
    const packet = parseRuntimeFormPacket(input.packet);
    const file = input.artifact;
    const bytes = Buffer.from(file.base64, "base64");
    if (!packet || !bytes.length || bytes.length > 64 * 1024 ||
        createHash("sha256").update(bytes).digest("hex") !== packet.artifact.sha256 ||
        !file.name || file.name.length > 255 || path.basename(file.name) !== file.name ||
        /[\u0000-\u001f\u007f]/u.test(file.name) || !/^[\w.+-]+\/[\w.+-]+$/u.test(file.mediaType)) {
      throw new Error("Invalid reviewed browser packet.");
    }
    this.bytes = bytes;
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/internal\/guarded-browser-form-admission$/u.test(input.admission?.url) ||
        !/^[A-Za-z0-9_-]{43}$/u.test(input.admission?.token)) throw new Error("Invalid preparation authority.");
    this.verified = { packet, artifact: file, admission: input.admission };
  }

  private command(method: string, params: Record<string, unknown> = {}) {
    return this.connection.send(method, params, this.session);
  }

  async start() {
    this.connection.onEvent(event => {
      if (event.sessionId === this.session && event.method === "Fetch.requestPaused") {
        void this.intercept(event.params as PausedFormRequest);
      }
    });
    await this.command("Network.setBypassServiceWorker", { bypass: true });
    await this.command("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  }

  private async intercept(event: PausedFormRequest) {
    const { requestId, request } = event;
    const { network, answers } = this.verified.packet;
    const deny = async (reason: string) => {
      this.blocks.add(reason);
      await this.command("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
    };
    try {
      if (this.stop.signal.aborted || event.frameId !== this.frame) return await deny("unbound_frame_or_session");
      const url = new URL(request.url);
      if (url.pathname === new URL(network.destination).pathname && url.origin === new URL(network.destination).origin) {
        const accept = this.releaseCapture;
        if (accept && request.url === network.destination && request.method === "POST" && event.resourceType === "Document") {
          this.releaseCapture = undefined;
          // The native document POST is a witness. Only the host's fenced
          // connection may send approved bytes to the receiving endpoint.
          await this.command("Fetch.fulfillRequest", { requestId, responseCode: 204 });
          accept(true);
          return;
        }
        return await deny("application_request_blocked_during_preparation");
      }
      let body: Awaited<ReturnType<typeof runtimeFormMultipart>> | undefined;
      let needsAdmission = false;
      const upload = network.upload;
      if (request.method === "POST" && upload && request.url === upload.url &&
          (event.resourceType === "Fetch" || event.resourceType === "XHR")) {
        if (!this.attachment || this.uploadStarted) return await deny("upload_requires_reviewed_attachment");
        const headers = Object.entries(request.headers);
        const contentType = headers.find(([name]) => name.toLowerCase() === "content-type")?.[1]?.toLowerCase();
        const raw = upload.encoding === "raw";
        const compatible = raw
          ? contentType === "application/octet-stream" || contentType === this.verified.artifact.mediaType.toLowerCase()
          : /^multipart\/form-data;\s*boundary=[\w-]+$/u.test(contentType ?? "");
        if (!contentType || !compatible || !request.hasPostData ||
            headers.some(([name]) => name.toLowerCase() === "content-encoding")) {
          return await deny("unsupported_upload_encoding");
        }
        this.uploadStarted = true;
        needsAdmission = true;
        // The observed request selects the encoding. Only the approved artifact supplies bytes.
        body = raw ? { bytes: this.bytes, contentType }
          : await runtimeFormMultipart({}, { ...this.verified.artifact, part: upload.part, bytes: this.bytes });
      } else if (request.method === "GET" && !request.hasPostData) {
        const suggestion = network.suggestion;
        const query = suggestion && url.searchParams.get(suggestion.parameter);
        const reviewed = suggestion && answers[suggestion.answer];
        const suggestionAllowed = suggestion && url.origin + url.pathname === suggestion.url &&
          [...url.searchParams].length === 1 && query && query.length <= 120 && reviewed?.toLowerCase().startsWith(query.toLowerCase()) &&
          (event.resourceType === "Fetch" || event.resourceType === "XHR");
        const staticResource = network.resources.includes(request.url);
        if (event.resourceType === "Document" ? request.url !== network.entry && !network.documents?.includes(request.url)
          : !staticResource && !suggestionAllowed) return await deny("unapproved_resource_or_lookup");
        needsAdmission = event.resourceType !== "Document" && !staticResource;
      } else {
        return await deny("unclassified_request");
      }
      if (this.resourceCount++ >= 100) return await deny("preparation_request_limit");
      if (needsAdmission) {
        const { admission } = this.verified;
        const permit = await fetch(admission.url, { redirect: "error", method: "POST",
          headers: { authorization: `Bearer ${admission.token}` },
          signal: AbortSignal.any([AbortSignal.timeout(1500), this.stop.signal]) });
        if (permit.status !== 204) {
          await permit.body?.cancel();
          return await deny("preparation_run_or_approval_changed");
        }
      }
      const response = await runtimeFormRequest(url.href, body, this.stop.signal);
      if (response.status < 200 || response.status >= 300) return await deny("resource_failed_or_redirected");
      if (body && upload) {
        if (!response.contentType?.startsWith("application/json")) return await deny("unsupported_upload_receipt");
        const receipt = formObject(JSON.parse(response.body.toString("utf8")))?.[upload.receiptProperty];
        if (typeof receipt !== "string" || !/^[\w.-]{1,200}$/u.test(receipt)) return await deny("unsupported_upload_receipt");
        this.uploadReceipt = receipt;
      }
      await this.command("Fetch.fulfillRequest", { requestId, responseCode: response.status,
        responseHeaders: response.contentType ? [{ name: "Content-Type", value: response.contentType }] : [],
        body: response.body.toString("base64") });
    } catch { await deny("approved_request_failed"); }
  }

  state() {
    const { upload } = this.verified.packet.network;
    return { status: "preparing", pageId: this.pageId, blockedActions: [...this.blocks],
      attachment: upload ? (this.uploadReceipt ? "accepted" : this.uploadStarted ? "unverified" : "required")
        : this.attachment ? "staged" : "required" };
  }

  private async world() {
    const { frameTree } = await this.command("Page.getFrameTree") as {
      frameTree: { frame: { id: string; url: string }; childFrames?: unknown[] };
    };
    const { entry, documents } = this.verified.packet.network;
    if (frameTree.frame.id !== this.frame || (frameTree.frame.url !== entry && !documents?.includes(frameTree.frame.url)) ||
        frameTree.childFrames?.length) throw new Error("The prepared document changed or contains unsupported frames.");
    const { executionContextId } = await this.command("Page.createIsolatedWorld", {
      frameId: this.frame, worldName: "ponderosa-runtime-form",
    }) as { executionContextId: number };
    return executionContextId;
  }

  private async evaluate(contextId: number, expression: string, returnByValue = true) {
    const value = await this.command("Runtime.evaluate", { contextId, expression, returnByValue, awaitPromise: true });
    if (value.exceptionDetails) throw new Error("The prepared document or form changed.");
    return value.result as { value?: unknown; objectId?: string };
  }

  async attach(selector: string) {
    if (this.attachment || this.binding) throw new Error("The reviewed attachment is already staged.");
    const contextId = await this.world();
    const inputId = randomUUID();
    const input = await this.evaluate(contextId, `(() => {
      const matches = document.querySelectorAll(${JSON.stringify(selector)});
      const input = matches[0];
      if (matches.length !== 1 || !(input instanceof HTMLInputElement) || input.type !== "file" ||
          input.matches(":disabled") || input.multiple) return null;
      globalThis.ponderosaReviewedFile = { id: ${JSON.stringify(inputId)}, input };
      return input;
    })()`, false);
    if (!input.objectId || input.value === null) throw new Error("Select the exact, enabled reviewed file input.");
    const directory = await fs.mkdtemp(path.join(tmpdir(), "ponderosa-runtime-form-"));
    this.attachment = { directory, contextId, inputId };
    const filename = path.join(directory, this.verified.artifact.name);
    try {
      await fs.writeFile(filename, this.bytes, { flag: "wx", mode: 0o400 });
      await this.command("DOM.setFileInputFiles", { objectId: input.objectId, files: [filename] });
      return this.state();
    } catch (error) {
      // Do not arm a replacement after an ambiguous attachment or upload.
      this.blocks.add("attachment_assignment_unverified");
      throw error;
    }
  }

  private expected(mapping: RuntimeFormMapping) {
    const fields = Object.fromEntries(Object.entries(mapping.parts).map(([id, name]) => [name, this.verified.packet.answers[id]!]));
    const upload = this.verified.packet.network.upload;
    if (upload && !this.uploadReceipt) throw new Error("Wait for the approved upload receipt.");
    if (upload) fields[upload.finalPart] = this.uploadReceipt!;
    return { fields, filePart: mapping.filePart, ...this.verified.packet.artifact, stagedId: this.attachment?.inputId };
  }

  private async attest(contextId: number, id: string, mapping: RuntimeFormMapping, bind: boolean): Promise<boolean> {
    if (!this.attachment || (!this.verified.packet.network.upload && this.attachment.contextId !== contextId)) return false;
    const expected = this.expected(mapping);
    const parameters = { id, bind, expected, mapping, network: this.verified.packet.network };
    const result = await this.evaluate(contextId, `(async () => {
      const { id, bind, expected, mapping, network } = ${JSON.stringify(parameters)};
      const forms = document.querySelectorAll(mapping.form);
      const buttons = document.querySelectorAll(mapping.submit);
      const form = forms[0], button = buttons[0];
      const reviewed = globalThis.ponderosaReviewedFile;
      const bound = globalThis.ponderosaRuntimeForm;
      const valid = () => (location.href === network.entry || network.documents?.includes(location.href)) && !window.frames.length &&
        forms.length === 1 && buttons.length === 1 &&
        document.querySelectorAll(mapping.form).length === 1 && document.querySelector(mapping.form) === form &&
        document.querySelectorAll(mapping.submit).length === 1 && document.querySelector(mapping.submit) === button &&
        form instanceof HTMLFormElement && button?.form === form &&
        (button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
        button.type === "submit" && !button.matches(":disabled") && !form.matches(":invalid") &&
        !form.noValidate && !form.target && form.method === "post" && form.enctype === "multipart/form-data" &&
        form.action === network.destination &&
        !["formaction", "formmethod", "formenctype", "formtarget", "formnovalidate"].some(name => button.hasAttribute(name)) &&
        (network.upload || (reviewed?.id === expected.stagedId && reviewed.input.isConnected)) &&
        (bind || (bound?.id === id && bound.form === form && bound.button === button));
      if (!valid()) return false;
      const file = reviewed?.input.files?.[0];
      if (!network.upload && (!file || reviewed.input.name !== expected.filePart || reviewed.input.form !== form)) return false;
      if (file) {
        const bytes = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
        if ([...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, "0")).join("") !== expected.sha256 ||
            file !== reviewed.input.files?.[0]) return false;
      }
      if (!valid()) return false;
      const values = [...new FormData(form, button)].filter(([, value]) => !(value instanceof File) || value.size || value.name);
      if (values.length !== Object.keys(expected.fields).length + Number(Boolean(expected.filePart)) ||
          new Set(values.map(([name]) => name)).size !== values.length ||
          !values.every(([name, value]) => name === expected.filePart
            ? value instanceof File && value.name === file.name && value.size === file.size && value.type === file.type
            : Object.hasOwn(expected.fields, name) && expected.fields[name] === value)) return false;
      if (bind) globalThis.ponderosaRuntimeForm = { id, form, button };
      return true;
    })()`);
    return result.value === true;
  }

  async bind(mapping: RuntimeFormMapping) {
    const verified = parseRuntimeFormMapping(mapping, this.verified.packet);
    if (!verified) throw new Error("Map every reviewed answer once and identify the reviewed file.");
    const contextId = await this.world();
    const id = randomUUID();
    if (!await this.attest(contextId, id, verified, true)) {
      const required = await this.evaluate(contextId, `(() => {
        const form = document.querySelector(${JSON.stringify(mapping.form)});
        const invalid = form?.querySelector(":required:invalid");
        if (!invalid) return null;
        return { required: true, label: (invalid.labels?.[0]?.textContent || invalid.getAttribute("aria-label") || "")
          .replace(/\s+/g, " ").trim().slice(0, 160) };
      })()`);
      if (formObject(required.value)?.required === true) return {
        status: "blocked" as const, code: "required_input_unreviewed",
        label: String(formObject(required.value)?.label ?? ""),
      };
      throw new Error("Form values, required controls, destination, or the reviewed attachment could not be verified.");
    }
    this.binding = { id, contextId, mapping: verified };
    return { status: "prepared" as const, binding: { id, pageId: this.pageId } };
  }

  async verify(binding: RuntimeFormBinding) {
    const bound = this.binding;
    if (!bound || binding.id !== bound.id || binding.pageId !== this.pageId ||
        bound.contextId !== await this.world() || !await this.attest(bound.contextId, bound.id, bound.mapping, false)) {
      throw new Error("The bound document, form or approved values changed.");
    }
    let finish!: (seen: boolean) => void;
    const captured = new Promise<boolean>(resolve => { finish = resolve; });
    const timeout = setTimeout(() => finish(false), 1800);
    this.releaseCapture = finish;
    try {
      const submitted = await this.evaluate(bound.contextId, `(() => {
        const bound = globalThis.ponderosaRuntimeForm;
        if (bound?.id !== ${JSON.stringify(bound.id)} || !bound.form.isConnected || !bound.button.isConnected ||
            bound.button.matches(":disabled")) return false;
        HTMLFormElement.prototype.requestSubmit.call(bound.form, bound.button);
        return true;
      })()`);
      if (submitted.value !== true || !await captured) {
        throw new Error("The page did not allow the final form request. Check for required input or a user step.");
      }
    } finally {
      clearTimeout(timeout);
      this.releaseCapture = undefined;
    }
    if (!await this.attest(bound.contextId, bound.id, bound.mapping, false)) {
      throw new Error("The bound document, form or approved values changed.");
    }
    return { mapping: bound.mapping, uploadReceipt: this.uploadReceipt, artifact: this.verified.artifact };
  }

  async close() {
    this.stop.abort();
    this.releaseCapture?.(false);
    if (this.attachment) await fs.rm(this.attachment.directory, { recursive: true, force: true });
  }
}
