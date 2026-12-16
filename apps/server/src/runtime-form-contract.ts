import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import { guardedHttpsAvailable, guardedHttpsPin, guardedHttpsUrl, verifyGuardedHttpsPin } from "./runtime-form-https.js";

type RuntimeFormUpload = { url: string; receiptProperty: string; finalPart: string } &
  ({ encoding?: undefined; part: string } | { encoding: "raw"; part?: undefined });

type JsonFormField = { path: string[]; type?: "boolean" | "number" | "suggestion" | "radio" };
interface JsonFormRelease {
  fields: Record<string, JsonFormField>;
  upload: string[];
  reference?: { path: string[]; document: string; selector: string };
}

export interface RuntimeFormJsonEvidence {
  suggestion?: string;
  radioValues?: Record<string, string>;
  reference?: string;
}

export interface RuntimeFormNetwork {
  entry: string;
  destination: string;
  resources: string[];
  enrollment?: { listingId: string; documentSha256: string; address?: string };
  documents?: string[];
  suggestion?: { url: string; parameter: string; answer: string;
    choice?: { items?: string[]; label: string; value: string } };
  upload?: RuntimeFormUpload;
  acceptance?: { status: number; receiptProperty: string };
  jsonRelease?: JsonFormRelease;
}

export interface RuntimeFormPacket {
  applicationId: string;
  decisionId: string;
  revision: number;
  reviewHash: string;
  receiptId: string;
  network: RuntimeFormNetwork;
  answers: Record<string, string>;
  artifact: { id: string; sha256: string };
}

export interface RuntimeFormBrowserInput {
  packet: RuntimeFormPacket;
  artifact: { name: string; mediaType: string; base64: string };
  admission: { url: string; token: string };
}

export interface RuntimeFormMapping {
  form: string;
  submit: string;
  parts?: Record<string, string>;
  filePart?: string;
  controls?: Record<string, string>;
}

export interface RuntimeFormBinding {
  id: string;
  pageId: string;
}

export const formHash = /^[a-f0-9]{64}$/u;
export const formId = /^[\w.:%-]{1,200}$/u;
const part = /^[a-zA-Z0-9_.:[\]-]{1,120}$/u;
export const formObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

export function loopbackUrl(value: unknown): URL | undefined {
  if (!bounded(value, 2048)) return;
  try {
    const url = new URL(value);
    if (url.href === value && url.protocol === "http:" && url.hostname === "127.0.0.1" &&
        url.port && !url.hash && !url.username && !url.password) return url;
  } catch { /* unsupported URL */ }
}

export const enrollmentHtml = /^text\/html(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/iu;

export const runtimeFormEnrollment = () => process.env.PONDEROSA_GUARDED_FORM_ENROLLMENT === "1";

export function allowedRuntimeFormEntry(value: unknown): URL | undefined {
  const entry = loopbackUrl(value);
  if (entry && process.env.PONDEROSA_GUARDED_FORM_ORIGINS?.split(",").includes(entry.origin)) return entry;
  const https = guardedHttpsUrl(value);
  if (https && guardedHttpsPin(https)) return https;
}

export function runtimeFormAvailable(): boolean {
  return process.platform === "linux" && process.arch === "x64" && existsSync("/usr/bin/setpriv") &&
    (guardedHttpsAvailable() ||
      Boolean(process.env.PONDEROSA_GUARDED_FORM_ORIGINS?.split(",").every(value => loopbackUrl(value + "/")?.origin === value)));
}

const validJsonPath = (path: unknown): path is string[] => Array.isArray(path) && path.length > 0 && path.length <= 6 &&
  path.every(key => matches(key, part) && !["__proto__", "constructor", "prototype"].includes(key));

function parseJsonRelease(value: unknown, answers: Record<string, unknown>, documents: string[], choiceAnswer?: string): JsonFormRelease | undefined {
  const json = formObject(value), fields = formObject(json?.fields);
  if (!json || !fields || !validJsonPath(json.upload)) return;
  const reference = formObject(json.reference);
  if (json.reference !== undefined && (!reference || !validJsonPath(reference.path) ||
      !bounded(reference.document, 2048) || !documents.includes(reference.document) ||
      !bounded(reference.selector, 500) || !reference.selector.trim())) return;
  const paths: string[][] = [];
  const addPath = (path: string[]) => {
    if (paths.some(other => other.slice(0, Math.min(other.length, path.length)).every((key, i) => key === path[i]))) return false;
    paths.push(path);
    return true;
  };
  addPath(json.upload);
  if (reference && !addPath(reference.path as string[])) return;
  const parsed: [string, JsonFormField][] = [];
  for (const [id, value] of Object.entries(fields)) {
    const field = formObject(value), answer = answers[id];
    if (!Object.hasOwn(answers, id) || !field || !validJsonPath(field.path) ||
        (field.type !== undefined && field.type !== "number" && field.type !== "boolean" && field.type !== "radio" &&
          !(field.type === "suggestion" && id === choiceAnswer)) ||
        (field.type === "radio" && (typeof answer !== "string" || !answer.trim())) ||
        (field.type === "number" && (!Number.isFinite(Number(answer)) || JSON.stringify(Number(answer)) !== answer)) ||
        (field.type === "boolean" && answer !== "true" && answer !== "false")) return;
    if (!addPath(field.path)) return;
    parsed.push([id, { path: field.path, ...(field.type && { type: field.type }) }]);
  }
  if (!parsed.length) return;
  parsed.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { fields: Object.fromEntries(parsed), upload: json.upload,
    ...(reference && { reference: { path: reference.path as string[], document: reference.document as string,
      selector: reference.selector as string } }) };
}

export function parseRuntimeFormPacket(value: unknown): RuntimeFormPacket | undefined {
  const packet = formObject(value);
  const network = formObject(packet?.network);
  const artifact = formObject(packet?.artifact);
  const answers = formObject(packet?.answers);
  if (!packet || !network || !artifact || !answers || !runtimeFormAvailable() ||
      !matches(packet.applicationId, formId) || !matches(packet.decisionId, formId) ||
      !matches(packet.receiptId, formId) || !matches(packet.reviewHash, formHash) ||
      !Number.isSafeInteger(packet.revision) || Number(packet.revision) < 0 ||
      !matches(artifact.id, formId) || !matches(artifact.sha256, formHash)) return;
  const entries = Object.entries(answers);
  if (!entries.length || entries.length > 40 ||
      entries.some(([k, v]) => !matches(k, part) || !bounded(v, 2000))) return;
  const entry = allowedRuntimeFormEntry(network.entry);
  const destination = entry?.protocol === "https:" ? guardedHttpsUrl(network.destination) : loopbackUrl(network.destination);
  if (!entry || !destination || destination.origin !== entry.origin || destination.href === entry.href) return;
  if (!Array.isArray(network.resources) || network.resources.length > 40) return;
  if (network.documents !== undefined && (!Array.isArray(network.documents) || network.documents.length > 8)) return;
  const resources = network.resources.map(loopbackUrl);
  const documents = (network.documents as unknown[] | undefined)?.map(loopbackUrl);
  if ([...resources, ...(documents ?? [])].some(url => url?.origin !== entry.origin ||
      url.pathname === destination.pathname)) return;
  const suggestion = formObject(network.suggestion);
  const upload = formObject(network.upload);
  const acceptance = formObject(network.acceptance);
  const claimedUrls = [entry.href, destination.href, ...resources.map(url => url!.href), ...(documents ?? []).map(url => url!.href)];
  const sideEndpoint = (value: unknown): value is string => {
    const url = loopbackUrl(value);
    return Boolean(url?.origin === entry.origin && !url.search &&
      !claimedUrls.some(claimed => new URL(claimed).pathname === url.pathname));
  };
  if (network.suggestion !== undefined && (!suggestion || !sideEndpoint(suggestion.url) ||
      !matches(suggestion.parameter, part) || !matches(suggestion.answer, part) || !Object.hasOwn(answers, suggestion.answer))) return;
  if (network.upload !== undefined && (!upload || !sideEndpoint(upload.url) || upload.url === suggestion?.url ||
      !matches(upload.receiptProperty, part) || !matches(upload.finalPart, part) ||
      (upload.encoding === "raw" ? upload.part !== undefined : upload.encoding !== undefined || !matches(upload.part, part)))) return;
  if (network.acceptance !== undefined && (!acceptance || !Number.isInteger(acceptance.status) ||
      Number(acceptance.status) < 200 || Number(acceptance.status) > 299 || !matches(acceptance.receiptProperty, part))) return;
  const enrollment = formObject(network.enrollment);
  if (runtimeFormEnrollment() ? !enrollment : network.enrollment !== undefined) return;
  if (enrollment && (!matches(enrollment.listingId, formId) || !matches(enrollment.documentSha256, formHash) ||
      entry.pathname === destination.pathname || network.resources.length || network.documents !== undefined ||
      network.upload !== undefined || network.suggestion !== undefined || network.jsonRelease !== undefined ||
      (entry.protocol === "https:" ? enrollment.address !== guardedHttpsPin(entry) : enrollment.address !== undefined))) return;
  const choice = formObject(suggestion?.choice);
  if (suggestion?.choice !== undefined && (!choice || !matches(choice.label, part) || !matches(choice.value, part) ||
      choice.label === choice.value || (choice.items !== undefined && !validJsonPath(choice.items)))) return;
  const jsonRelease = network.jsonRelease === undefined ? undefined
    : parseJsonRelease(network.jsonRelease, answers, [entry.href, ...(documents ?? []).map(url => url!.href)],
      choice ? suggestion?.answer as string : undefined);
  if ((network.jsonRelease !== undefined && (!upload || !jsonRelease)) ||
      (choice && jsonRelease?.fields[suggestion!.answer as string]?.type !== "suggestion")) return;
  return {
    applicationId: packet.applicationId, decisionId: packet.decisionId, revision: Number(packet.revision),
    reviewHash: packet.reviewHash, receiptId: packet.receiptId,
    network: {
      entry: entry.href, destination: destination.href, resources: resources.map(url => url!.href),
      ...(enrollment && { enrollment: { listingId: enrollment.listingId as string, documentSha256: enrollment.documentSha256 as string,
        ...(entry.protocol === "https:" && { address: enrollment.address as string }) } }),
      ...(documents && { documents: documents.map(url => url!.href) }),
      ...(suggestion && { suggestion: {
        url: suggestion.url as string, parameter: suggestion.parameter as string, answer: suggestion.answer as string,
        ...(choice && { choice: { ...(choice.items !== undefined && { items: choice.items as string[] }),
          label: choice.label as string, value: choice.value as string } }),
      } }),
      ...(acceptance && { acceptance: { status: Number(acceptance.status), receiptProperty: acceptance.receiptProperty as string } }),
      ...(upload && { upload: {
        url: upload.url as string,
        ...(upload.encoding === "raw" ? { encoding: "raw" as const } : { part: upload.part as string }),
        receiptProperty: upload.receiptProperty as string,
        finalPart: upload.finalPart as string,
      } }),
      ...(jsonRelease && { jsonRelease }),
    },
    answers: Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) as Record<string, string>,
    artifact: { id: artifact.id, sha256: artifact.sha256 },
  };
}

export function parseRuntimeFormMapping(value: unknown, packet: RuntimeFormPacket): RuntimeFormMapping | undefined {
  const mapping = formObject(value);
  if (!mapping || !bounded(mapping.form, 500) || !mapping.form.trim() ||
      !bounded(mapping.submit, 500) || !mapping.submit.trim()) return;
  const { jsonRelease } = packet.network;
  if (jsonRelease) {
    const controls = formObject(mapping.controls);
    if (!controls || mapping.parts !== undefined || mapping.filePart !== undefined ||
        !Object.keys(controls).length ||
        (packet.network.suggestion?.choice && !Object.hasOwn(controls, packet.network.suggestion.answer)) ||
        Object.entries(jsonRelease.fields).some(([id, field]) => field.type === "radio" && !Object.hasOwn(controls, id)) ||
        Object.entries(controls).some(([id, selector]) => !Object.hasOwn(packet.answers, id) ||
          !bounded(selector, 500) || !selector.trim()) ||
        Object.keys(packet.answers).some(id => !Object.hasOwn(controls, id) && !Object.hasOwn(jsonRelease.fields, id))) return;
    return { form: mapping.form, submit: mapping.submit, controls: controls as Record<string, string> };
  }
  const parts = formObject(mapping.parts);
  if (!parts || mapping.controls !== undefined) return;
  const entries = Object.entries(parts);
  if (entries.length !== Object.keys(packet.answers).length ||
      entries.some(([answer, name]) => !Object.hasOwn(packet.answers, answer) || !matches(name, part)) ||
      new Set(Object.values(parts)).size !== entries.length ||
      (packet.network.upload
        ? mapping.filePart !== undefined || Object.values(parts).includes(packet.network.upload.finalPart)
        : !matches(mapping.filePart, part) || Object.values(parts).includes(mapping.filePart))) return;
  return { form: mapping.form, submit: mapping.submit,
    parts: parts as Record<string, string>, ...(typeof mapping.filePart === "string" && { filePart: mapping.filePart }) };
}

// Raw classic BPF for Linux x86-64. Chrome receives only its CDP pipes and the
// profile descriptor. Its descendants cannot create IP sockets or use io_uring
// for socket creation. Chromium's ordinary renderer sandbox still applies.
export function runtimeFormSocketFilter(): Buffer {
  const rows = [
    [0x20, 0, 0, 4], [0x15, 1, 0, 0xc000003e], [0x06, 0, 0, 0x80000000], // arch
    [0x20, 0, 0, 0], [0x35, 0, 1, 0x40000000], [0x06, 0, 0, 0x80000000], // x32
    [0x15, 8, 0, 425], [0x15, 7, 0, 426], [0x15, 6, 0, 427], // io_uring
    [0x15, 5, 0, 42], // connect, including external AF_UNIX services
    [0x15, 0, 5, 41], // socket (socketpair can only create local IPC)
    [0x20, 0, 0, 16], [0x15, 0, 2, 1], // AF_UNIX
    [0x20, 0, 0, 24], [0x45, 0, 1, 2], // reject datagram and raw socket types
    [0x06, 0, 0, 0x00050001], [0x06, 0, 0, 0x7fff0000], // EPERM / allow
  ];
  const program = Buffer.alloc(rows.length * 8);
  rows.forEach(([op, yes, no, data], i) => {
    program.writeUInt16LE(op!, i * 8);
    program.writeUInt8(yes!, i * 8 + 2);
    program.writeUInt8(no!, i * 8 + 3);
    program.writeUInt32LE(data!, i * 8 + 4);
  });
  return program;
}

export async function runtimeFormMultipart(
  fields: Record<string, string>, file?: { part: string; name: string; mediaType: string; bytes: Buffer },
): Promise<{ bytes: Buffer; contentType: string }> {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  if (file) data.append(file.part, new Blob([Uint8Array.from(file.bytes)], { type: file.mediaType }), file.name);
  const response = new Response(data);
  return { bytes: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get("content-type")! };
}

export function runtimeFormJson(packet: RuntimeFormPacket, uploadReceipt: string, evidence: RuntimeFormJsonEvidence) {
  const json = packet.network.jsonRelease!;
  const body: Record<string, unknown> = Object.create(null);
  const put = (path: string[], value: string | number | boolean) => {
    let object = body;
    for (const key of path.slice(0, -1)) object = (object[key] ??= Object.create(null)) as Record<string, unknown>;
    object[path.at(-1)!] = value;
  };
  for (const [id, { path, type }] of Object.entries(json.fields)) {
    const answer = packet.answers[id]!;
    if (type === "suggestion" || type === "radio") {
      const value = type === "suggestion" ? evidence.suggestion : evidence.radioValues?.[id];
      if (typeof value !== "string" || !formId.test(value)) throw new Error("The reviewed choice could not be verified.");
      put(path, value);
    } else {
      put(path, type === "number" ? Number(answer) : type === "boolean" ? answer === "true" : answer);
    }
  }
  put(json.upload, uploadReceipt);
  if (json.reference) {
    if (typeof evidence.reference !== "string" || !formId.test(evidence.reference)) {
      throw new Error("The document reference could not be verified.");
    }
    put(json.reference.path, evidence.reference);
  }
  return { bytes: Buffer.from(JSON.stringify(body)), contentType: "application/json" };
}

export async function runtimeFormTarget(value: string, address?: string) {
  const https = guardedHttpsUrl(value);
  if (https) return { url: https, address: await verifyGuardedHttpsPin(https, address) };
  const url = loopbackUrl(value);
  if (!url || address !== undefined) throw new Error("The guarded request destination is unavailable.");
  return { url };
}

export function runtimeFormRequest(target: Awaited<ReturnType<typeof runtimeFormTarget>>,
  body?: { bytes: Buffer; contentType: string }, signal?: AbortSignal,
  receiptBinding?: { attemptId: string; reviewHash: string },
) {
  const { url, address } = target;
  if (url.protocol === "https:" && (!address || guardedHttpsPin(url) !== address)) {
    throw new Error("The enrolled HTTPS address changed.");
  }
  if (address && body && body.bytes.length > 128 * 1024) throw new Error("The guarded HTTPS body exceeds its size limit.");
  const deadline = AbortSignal.timeout(6000);
  // A new direct agent for this request has no proxy settings or reused sockets.
  const agent = address ? new HttpsAgent({ keepAlive: false, maxSockets: 1 }) : undefined;
  return new Promise<{ status: number; contentType?: string; body: Buffer }>((resolve, reject) => {
    const options = {
      method: body ? "POST" : "GET",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(body && { headers: { "content-type": body.contentType, "content-length": body.bytes.length,
        // The loopback fixture can correlate synthetic sends. Real endpoints
        // receive only the reviewed payload and its HTTP framing.
        ...(!address && receiptBinding && { "x-ponderosa-form-attempt": receiptBinding.attemptId, "x-ponderosa-form-review": receiptBinding.reviewHash }),
      } }),
    };
    const receive = (response: import("node:http").IncomingMessage) => {
      let size = 0;
      const chunks: Buffer[] = [];
      const cap = body ? 4096 : 1024 * 1024;
      response.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > cap) response.destroy(new Error("Response exceeds the guarded limit."));
        else chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => {
        if (!response.complete || response.statusCode === undefined) return reject(new Error("Incomplete guarded response."));
        resolve({ status: response.statusCode, contentType: response.headers["content-type"], body: Buffer.concat(chunks) });
      });
    };
    // Keep the original HTTP Host, TLS SNI and certificate hostname. The
    // connection sees only the already verified IPv4 address, with no fallback.
    const req = address ? httpsRequest(url, { ...options, agent, hostname: address, family: 4,
      headers: { ...options.headers, host: url.host },
      servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(url.hostname, certificate),
    }, receive) : httpRequest(url, { ...options, agent: false }, receive);
    req.once("error", reject);
    req.end(body?.bytes);
  }).finally(() => agent?.destroy());
}
