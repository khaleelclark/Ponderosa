import { existsSync } from "node:fs";
import { request } from "node:http";

type RuntimeFormUpload = { url: string; receiptProperty: string; finalPart: string } &
  ({ encoding?: undefined; part: string } | { encoding: "raw"; part?: undefined });

export interface RuntimeFormNetwork {
  entry: string;
  destination: string;
  resources: string[];
  documents?: string[];
  suggestion?: { url: string; parameter: string; answer: string };
  upload?: RuntimeFormUpload;
  acceptance?: { status: number; receiptProperty: string };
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
  parts: Record<string, string>;
  filePart?: string;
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

function loopbackUrl(value: unknown): URL | undefined {
  if (!bounded(value, 2048)) return;
  try {
    const url = new URL(value);
    if (url.href === value && url.protocol === "http:" && url.hostname === "127.0.0.1" &&
        url.port && !url.hash && !url.username && !url.password) return url;
  } catch { /* unsupported URL */ }
}

export function runtimeFormAvailable(): boolean {
  return process.platform === "linux" && process.arch === "x64" && existsSync("/usr/bin/setpriv") &&
    Boolean(process.env.PONDEROSA_GUARDED_FORM_ORIGINS?.split(",").every(value => loopbackUrl(value + "/")?.origin === value));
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
  const entry = loopbackUrl(network.entry), destination = loopbackUrl(network.destination);
  if (!entry || !destination || destination.origin !== entry.origin || destination.href === entry.href ||
      !process.env.PONDEROSA_GUARDED_FORM_ORIGINS?.split(",").includes(entry.origin)) return;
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
  return {
    applicationId: packet.applicationId, decisionId: packet.decisionId, revision: Number(packet.revision),
    reviewHash: packet.reviewHash, receiptId: packet.receiptId,
    network: {
      entry: entry.href, destination: destination.href, resources: resources.map(url => url!.href),
      ...(documents && { documents: documents.map(url => url!.href) }),
      ...(suggestion && { suggestion: { url: suggestion.url as string, parameter: suggestion.parameter as string, answer: suggestion.answer as string } }),
      ...(acceptance && { acceptance: { status: Number(acceptance.status), receiptProperty: acceptance.receiptProperty as string } }),
      ...(upload && { upload: {
        url: upload.url as string,
        ...(upload.encoding === "raw" ? { encoding: "raw" as const } : { part: upload.part as string }),
        receiptProperty: upload.receiptProperty as string,
        finalPart: upload.finalPart as string,
      } }),
    },
    answers: Object.fromEntries(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) as Record<string, string>,
    artifact: { id: artifact.id, sha256: artifact.sha256 },
  };
}

export function parseRuntimeFormMapping(value: unknown, packet: RuntimeFormPacket): RuntimeFormMapping | undefined {
  const mapping = formObject(value), parts = formObject(mapping?.parts);
  if (!mapping || !parts || !bounded(mapping.form, 500) || !mapping.form.trim() ||
      !bounded(mapping.submit, 500) || !mapping.submit.trim()) return;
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

export function runtimeFormRequest(url: string, body?: { bytes: Buffer; contentType: string }, signal?: AbortSignal,
  receiptBinding?: { attemptId: string; reviewHash: string },
) {
  const deadline = AbortSignal.timeout(6000);
  return new Promise<{ status: number; contentType?: string; body: Buffer }>((resolve, reject) => {
    // One direct HTTP connection. No redirects, proxies, or resend behavior.
    const req = request(url, { method: body ? "POST" : "GET", agent: false,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(body && { headers: { "content-type": body.contentType, "content-length": body.bytes.length,
        ...(receiptBinding && { "x-ponderosa-form-attempt": receiptBinding.attemptId, "x-ponderosa-form-review": receiptBinding.reviewHash }),
      } }),
    }, response => {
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
    });
    req.once("error", reject);
    req.end(body?.bytes);
  });
}
