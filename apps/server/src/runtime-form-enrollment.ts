import { createHash } from "node:crypto";
import { DOMParser } from "@xmldom/xmldom";
import { jobRadarService, readJobRadarResponse } from "./job-radar-service.js";
import { allowedRuntimeFormEntry, enrollmentHtml, loopbackUrl, runtimeFormRequest, runtimeFormTarget, type RuntimeFormNetwork } from "./runtime-form-contract.js";

import { guardedHttpsPin, guardedHttpsUrl } from "./runtime-form-https.js";

type Assignment = { projectId: string; chatId: string; agentId: string; runId: string;
  applicationId: string; listingId: string; entryUrl: string };

async function assignedListing(input: Assignment) {
  const authority = jobRadarService("/internal/branches/form-enrollment", true);
  if (!authority) return;
  authority.url.search = new URLSearchParams(input).toString();
  const response = await fetch(authority.url, { redirect: "error", signal: AbortSignal.timeout(4000),
    headers: { authorization: `Bearer ${authority.token}` } });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  const value = await readJobRadarResponse(response);
  if (value && Object.entries(input).every(([key, id]) => value[key] === id)) return value;
}

function acceptance(value: unknown, destination: string): RuntimeFormNetwork["acceptance"] | undefined {
  if (!value || typeof value !== "object") return;
  const rule = value as Record<string, unknown>;
  if (rule.destination === destination && typeof rule.status === "number" && Number.isInteger(rule.status) &&
      rule.status >= 200 && rule.status <= 299 && typeof rule.receiptProperty === "string" &&
      /^[a-zA-Z0-9_.:[\]-]{1,120}$/u.test(rule.receiptProperty)) return { status: rule.status, receiptProperty: rule.receiptProperty };
}

// The enrollment profile is intentionally static. The parser never runs code,
// loads subresources or interprets a page's proposed receipt rules.
const tags = new Set("html head title body main section article header footer div span p h1 h2 h3 h4 h5 h6 strong em small b i br ul ol li form label input textarea select option optgroup fieldset legend button".split(" "));
const attrs = new Set("id class lang dir title hidden name value type required disabled readonly checked selected autocomplete placeholder min max step minlength maxlength pattern size cols rows for accept multiple aria-label aria-labelledby aria-describedby".split(" "));
const inputTypes = new Set("text search email tel url number date month week time datetime-local checkbox radio hidden file submit button reset".split(" "));

function nativeDestination(bytes: Buffer, entry: URL): string | undefined {
  const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/<!doctype\b(?!\s+html\s*>)/iu.test(html)) return;
  const doc = new DOMParser({ onError: level => { if (level !== "warning") throw new Error("Unsupported form markup."); } }).parseFromString(html, "text/html");
  const elements = Array.from(doc.getElementsByTagName("*"));
  const forms = elements.filter(node => node.tagName.toLowerCase() === "form");
  const [form] = forms;
  if (!form || forms.length !== 1 || form.getAttribute("method")?.toLowerCase() !== "post" ||
      form.getAttribute("enctype")?.toLowerCase() !== "multipart/form-data") return;
  let submitters = 0;
  for (const node of elements) {
    const tag = node.tagName.toLowerCase();
    if (!tags.has(tag) || Array.from(node.attributes).some(({ name }) =>
      !attrs.has(name.toLowerCase()) && !/^data-[\w-]+$/iu.test(name) && !(node === form && /^(action|method|enctype)$/iu.test(name)))) return;
    if (tag !== "button" && tag !== "input") continue;
    const type = node.getAttribute("type")?.toLowerCase() ?? (tag === "button" ? "submit" : "text");
    if (tag === "button" ? !["submit", "button", "reset"].includes(type) : !inputTypes.has(type)) return;
    if (type === "submit") {
      if (!form.contains(node) || node.hasAttribute("disabled") || node.hasAttribute("name")) return;
      submitters++;
    }
  }
  const action = form.getAttribute("action")?.trim();
  if (submitters !== 1 || !action) return;
  const parseUrl = entry.protocol === "https:" ? guardedHttpsUrl : loopbackUrl;
  const destination = parseUrl(new URL(action, entry).href);
  if (destination?.origin === entry.origin && destination.pathname !== entry.pathname) return destination.href;
}

export async function inspectRuntimeForm(input: Assignment, recheck: () => boolean) {
  const entry = allowedRuntimeFormEntry(input.entryUrl);
  if (!entry) return { status: "blocked", reason: "untrusted_enrollment_origin" } as const;
  const listing = await assignedListing(input);
  if (!listing || !recheck()) return { status: "blocked", reason: "listing_or_entry_unverified" } as const;
  const address = entry.protocol === "https:" ? guardedHttpsPin(entry) : undefined;
  const target = await runtimeFormTarget(entry.href, address);
  if (!recheck()) return { status: "blocked", reason: "listing_or_entry_unverified" } as const;
  const response = await runtimeFormRequest(target);
  const destination = response.status === 200 && enrollmentHtml.test(response.contentType ?? "") &&
    nativeDestination(response.body, entry);
  if (!destination || !recheck()) return { status: "blocked", reason: "native_multipart_form_unverified" } as const;
  const receipt = acceptance(listing.acceptance, destination);
  const network: RuntimeFormNetwork = { entry: entry.href, destination, resources: [],
    enrollment: { listingId: input.listingId, documentSha256: createHash("sha256").update(response.body).digest("hex"), ...(address && { address }) },
    ...(receipt && { acceptance: receipt }) };
  return { status: "proposed_for_review", method: "POST", encoding: "multipart/form-data", network } as const;
}

export async function enrollmentAuthorityMatches(input: Assignment, network: RuntimeFormNetwork) {
  const listing = await assignedListing(input);
  if (!listing) return false;
  if (!network.acceptance) return true;
  const receipt = acceptance(listing.acceptance, network.destination);
  return receipt?.status === network.acceptance.status && receipt.receiptProperty === network.acceptance.receiptProperty;
}
