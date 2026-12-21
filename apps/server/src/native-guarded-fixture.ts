import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { promises as fs } from "@ponderosa/native-host/fs";
import type { BrowserProtocolConnection } from "./approved-chrome-connection.js";
import type { GuardedFixtureDispatch, GuardedFixtureResult } from "./guarded-browser-fixture.js";
import { sendGuardedFixtureOnce } from "./guarded-fixture-transport.js";

export function nativeFixturePolicy(destination: string): string {
  return `default-src 'none'; base-uri 'none'; form-action ${destination}`;
}

export const NATIVE_PREPARATION_WINDOW_MS = 10_000;

export async function submitNativeGuardedFixture(
  connection: BrowserProtocolConnection,
  sessionId: string,
  frameId: string,
  contextId: number,
  input: GuardedFixtureDispatch,
  check: () => void,
  stage?: { ready(): void; authorization: Promise<(() => void) | undefined> },
): Promise<GuardedFixtureResult> {
  const command = (method: string, params: Record<string, unknown> = {}) => connection.send(method, params, sessionId);
  const evaluate = async (expression: string, returnByValue = true) => {
    check();
    const response = await command("Runtime.evaluate", { contextId, expression, returnByValue, awaitPromise: true });
    if (response.exceptionDetails) throw new Error("Guarded fixture document is unavailable.");
    return response.result as { value?: unknown; objectId?: string };
  };
  const bytes = Buffer.from(input.artifact.base64, "base64");
  if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== input.artifact.sha256) return { status: "blocked" };
  const multipart = stage ? new FormData() : undefined;
  if (multipart) {
    for (const [name, value] of Object.entries(input.fields)) multipart.append(name, value);
    multipart.append("artifact", new Blob([bytes]), "fixture-artifact.bin");
    multipart.append("attemptId", input.attemptId);
    multipart.append("packetSha256", input.packetSha256);
    multipart.append("postingId", input.postingId);
  }
  const serialized = multipart ? new Response(multipart) : undefined;
  const hostBody = serialized ? Buffer.from(await serialized.arrayBuffer()) : undefined;
  const hostSignal = new AbortController();
  const directory = await fs.mkdtemp(path.join(tmpdir(), "ponderosa-native-fixture-"));
  const file = path.join(directory, "fixture-artifact.bin");
  let enabled = false, bypassed = false, touched = false, cleared = false, permitSubmission = false, blocked = false;
  let dispatchAuthorized = !input.prepareOnly;
  let sent: string | undefined;
  let finish!: (result: GuardedFixtureResult) => void;
  const receipt = new Promise<GuardedFixtureResult>(resolve => { finish = resolve; });
  const timer = setTimeout(() => {
    blocked = true;
    permitSubmission = false;
    hostSignal.abort();
    finish({ status: sent ? "uncertain" : "blocked" });
  }, NATIVE_PREPARATION_WINDOW_MS);
  let captured = false;
  const dispose = connection.onEvent(event => {
    if (event.method !== "Fetch.requestPaused" || event.sessionId !== sessionId) return;
    const eventParams = event.params as {
      requestId: string; frameId: string; resourceType: string;
      request: { url: string; method: string }; responseStatusCode?: number;
      responseHeaders?: { name: string; value: string }[];
    };
    void (async () => {
      const { requestId, request, responseStatusCode } = eventParams;
      try {
        const exact = eventParams.frameId === frameId && eventParams.resourceType === "Document" &&
          request.url === input.destination && request.method === "POST";
        if (exact && dispatchAuthorized && permitSubmission && !captured && !blocked && responseStatusCode === undefined) {
          check();
          captured = true;
          if (hostBody && serialized) {
            // Satisfy the renderer locally. Chromium never gets this POST.
            await command("Fetch.fulfillRequest", { requestId, responseCode: 204 });
            check();
            if (blocked) return;
            sent = requestId;
            finish(await sendGuardedFixtureOnce(input, hostBody, serialized.headers.get("content-type")!, hostSignal.signal));
            return;
          }
          sent = requestId;
          await command("Fetch.continueRequest", { requestId, interceptResponse: true });
          return;
        }
        let result: GuardedFixtureResult = { status: "uncertain" };
        if (exact && sent === requestId && responseStatusCode === 201) {
          check();
          const headers = new Map(eventParams.responseHeaders?.map(header => [header.name.toLowerCase(), header.value]));
          const fixtureReceiptId = headers.get("x-ponderosa-fixture-receipt");
          if (headers.get("x-ponderosa-fixture-observation") === "application-created-v1" &&
              headers.get("x-ponderosa-fixture-posting") === input.postingId &&
              headers.get("x-ponderosa-fixture-attempt") === input.attemptId &&
              headers.get("x-ponderosa-fixture-packet") === input.packetSha256 &&
              fixtureReceiptId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(fixtureReceiptId)) {
            result = { status: "observed", evidenceId: randomUUID(), fixtureReceiptId,
              attemptId: input.attemptId, packetSha256: input.packetSha256, postingId: input.postingId };
          }
        }
        if (responseStatusCode !== undefined) {
          // Discard the response body, including any redirect or active content.
          await command("Fetch.fulfillRequest", { requestId, responseCode: 204 });
          finish(result);
        } else {
          blocked = true;
          hostSignal.abort();
          await command("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
          if (permitSubmission) finish({ status: sent ? "uncertain" : "blocked" });
        }
      } catch {
        blocked = true;
        hostSignal.abort();
        await command("Fetch.failRequest", { requestId: eventParams.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
        finish({ status: sent ? "uncertain" : "blocked" });
      }
    })();
  });
  const expected = JSON.stringify({
    bindingId: input.binding.id, postingId: input.postingId, postingUrl: input.postingUrl, destination: input.destination,
    fields: input.fields, attemptId: input.attemptId, packetSha256: input.packetSha256, sha256: input.artifact.sha256,
    approvedSelects: Boolean(stage),
  });
  const program = (body: string) => `(async () => {
    const expected = JSON.parse(${JSON.stringify(expected)});
    const bound = globalThis.ponderosaFixtureBinding;
    const form = bound?.form;
    const button = bound?.button;
    const entries = Object.entries(expected.fields);
    const controls = form ? [...form.elements].filter(element => element.name) : [];
    const artifact = controls.find(element => element.name === "artifact");
    const fields = entries.map(([name]) => controls.filter(element => element.name === name));
    const options = (control, index) => [...control.options].filter(option =>
      option.value === entries[index][1] && !option.matches(":disabled"));
    const backing = expected.approvedSelects && fields[entries.findIndex(([name]) => name === "selected-location")]?.[0];
    const suggestion = (control, index) => backing && entries[index][0] === "location" &&
      control instanceof HTMLInputElement && control.type === "text" &&
      control.list instanceof HTMLDataListElement && options(control.list, index).length === 1;
    const validBacking = (control, index) => control === backing && control instanceof HTMLInputElement &&
      control.type === "hidden" && typeof expected.fields.location === "string" &&
      entries[index][1] === JSON.stringify({ name: expected.fields.location });
    const validate = () => bound?.id === expected.bindingId && location.href === expected.postingUrl && !window.frames.length &&
      document.forms.length === 1 && document.forms[0] === form &&
      form.dataset.ponderosaFixture === expected.postingId && form.method === "post" &&
      form.action === expected.destination && !form.target && form.enctype === "multipart/form-data" &&
      button instanceof HTMLButtonElement && button.form === form && button.type === "submit" &&
      !button.name && !button.matches(":disabled") &&
      !["formaction", "formmethod", "formenctype", "formtarget", "formnovalidate"].some(name => button.hasAttribute(name)) &&
      controls.length === bound.controls.length && controls.every((element, index) => bound.controls[index] === element) &&
      [...form.elements].filter(element => element.name).every((element, index) => controls[index] === element) &&
      [...form.elements].filter(element => element.name).length === controls.length &&
      controls.length === entries.length + 1 && artifact instanceof HTMLInputElement && artifact.type === "file" &&
      !artifact.matches(":disabled") && !artifact.multiple && artifact.form === form &&
      fields.every((matches, index) => matches.length === 1 && matches[0] !== artifact && matches[0].form === form &&
        !matches[0].matches(":disabled") && !matches[0].readOnly &&
        (matches[0] instanceof HTMLTextAreaElement ||
          (matches[0] instanceof HTMLInputElement && matches[0].type === "text" &&
            (!backing || entries[index][0] !== "location" || suggestion(matches[0], index))) ||
          validBacking(matches[0], index) ||
          (expected.approvedSelects && (!backing || entries[index][0] !== "location") && matches[0] instanceof HTMLSelectElement &&
            !matches[0].multiple && options(matches[0], index).length === 1)));
    if (!validate()) return false;
    ${body}
  })()`;
  const retireDocument = async () => {
    try {
      const navigation = await command("Page.navigate", { url: "about:blank" });
      const { frameTree } = await command("Page.getFrameTree") as {
        frameTree?: { frame?: { url?: string; loaderId?: string } };
      };
      if (navigation.errorText || typeof navigation.loaderId !== "string" ||
          frameTree?.frame?.url !== "about:blank" || frameTree.frame.loaderId !== navigation.loaderId) return false;
      if (input.prepareOnly) {
        await command("Page.resetNavigationHistory");
        const history = await command("Page.getNavigationHistory") as { currentIndex?: number; entries?: { url?: string }[] };
        return history.currentIndex === 0 && history.entries?.length === 1 && history.entries[0]?.url === "about:blank";
      }
      return true;
    } catch { return false; }
  };
  try {
    await fs.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    check();
    const { targetInfos } = await connection.send("Target.getTargets") as { targetInfos?: { type: string; url?: string }[] };
    // A disposable hosted profile can still expose Chrome's bundled component extensions.
    if (!targetInfos || targetInfos.some(target => ["worker", "shared_worker", "service_worker"].includes(target.type) &&
        !target.url?.startsWith("chrome-extension://"))) {
      return { status: "blocked" };
    }
    await command("Network.setBypassServiceWorker", { bypass: true });
    bypassed = true;
    await command("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    enabled = true;
    const artifact = await evaluate(program("return artifact;"), false);
    if (!artifact.objectId || blocked) return { status: "blocked" };
    touched = true;
    for (const [index, value] of Object.values(input.fields).entries()) {
      const operation = (await evaluate(program(`
        const control = fields[${index}][0];
        if (control === backing) return validBacking(control, ${index}) && control.value === entries[${index}][1] ? "selected" : false;
        control.focus();
        if (suggestion(control, ${index})) {
          if (!validate() || document.activeElement !== control) return false;
          const [option] = options(control.list, ${index});
          control.value = option.value;
          backing.value = JSON.stringify({ name: option.value });
          control.dispatchEvent(new Event("input", { bubbles: true }));
          control.dispatchEvent(new Event("change", { bubbles: true }));
          return validate() && control.value === option.value ? "selected" : false;
        }
        if (control instanceof HTMLSelectElement) {
          if (!validate() || document.activeElement !== control) return false;
          const [option] = options(control, ${index});
          control.selectedIndex = option.index;
          control.dispatchEvent(new Event("input", { bubbles: true }));
          control.dispatchEvent(new Event("change", { bubbles: true }));
          return validate() && control.selectedOptions[0] === option ? "selected" : false;
        }
        control.select();
        return validate() && document.activeElement === control;
      `))).value;
      if (blocked || (operation !== true && operation !== "selected")) return { status: "blocked" };
      if (operation === "selected") continue;
      check();
      if (value) await command("Input.insertText", { text: value });
      else {
        await command("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        await command("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      }
      if (blocked) return { status: "blocked" };
    }
    check();
    await command("DOM.setFileInputFiles", { files: [file], objectId: artifact.objectId });
    if (blocked) return { status: "blocked" };
    const matchesPreparedForm = `validate() && artifact.files?.length === 1 &&
      !form.matches(":invalid") && entries.every(([, value], index) => {
        const control = fields[index][0];
        return control.value === value && (!backing || entries[index][0] !== "location" || suggestion(control, index)) &&
          (!(control instanceof HTMLSelectElement) ||
          control.selectedOptions[0] === options(control, index)[0]);
      })`;
    const prepared = await evaluate(program(`
      const file = artifact.files?.[0];
      if (!file || !(${matchesPreparedForm})) return false;
      const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      if (!(${matchesPreparedForm}) || artifact.files[0] !== file ||
          [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("") !== expected.sha256) return false;
      bound.verifiedFile = file;
      return true;
    `));
    if (prepared.value !== true || blocked) return { status: "blocked" };
    if (input.prepareOnly) {
      if (!stage) {
        cleared = await retireDocument();
        check();
        return cleared && !blocked ? { status: "prepared" } : { status: "blocked" };
      }
      check();
      stage.ready();
      const authorize = await Promise.race([stage.authorization, receipt.then(() => undefined)]);
      if (!authorize || blocked) return { status: "blocked" };
      check();
      authorize();
      check = authorize;
      dispatchAuthorized = true;
    }
    permitSubmission = true;
    const submitted = await evaluate(program(`
      if (!(${matchesPreparedForm}) || artifact.files[0] !== bound.verifiedFile) return false;
      for (const name of ["attemptId", "packetSha256", "postingId"]) {
        const field = document.createElement("input");
        field.type = "hidden";
        field.name = name;
        field.value = expected[name];
        form.append(field);
      }
      HTMLFormElement.prototype.requestSubmit.call(form, button);
      return true;
    `)).catch(() => undefined);
    if (submitted?.value === false) return { status: "blocked" };
    return await receipt;
  } catch {
    return { status: sent ? "uncertain" : "blocked" };
  } finally {
    clearTimeout(timer);
    hostSignal.abort();
    permitSubmission = false;
    // Leave the deny rule installed until the populated document is gone.
    if (!cleared) cleared = !touched || await retireDocument();
    if (cleared) {
      if (enabled) await command("Fetch.disable").catch(() => undefined);
      if (bypassed) await command("Network.setBypassServiceWorker", { bypass: false }).catch(() => undefined);
      dispose();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}
