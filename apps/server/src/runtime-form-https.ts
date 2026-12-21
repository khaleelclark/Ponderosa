import { Resolver } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { isPublicIpv4 } from "./external-content.js";

const hostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function guardedHttpsUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  const url = URL.parse(value);
  if (url?.href === value && url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
      hostnamePattern.test(url.hostname) && !url.hostname.endsWith(".local")) return url;
}

function excludesAndPins() {
  if (process.env.PONDEROSA_GUARDED_FORM_ENROLLMENT !== "1") return;
  const excluded = process.env.PONDEROSA_GUARDED_FORM_HTTPS_BLOCKED_IPS?.split(",");
  if (!excluded?.length || !excluded.every(isIPv4)) return;
  const configured = process.env.PONDEROSA_GUARDED_FORM_HTTPS_PINS;
  if (!configured) return;
  try {
    const pins: unknown = JSON.parse(configured);
    if (!pins || typeof pins !== "object" || Array.isArray(pins)) return;
    const local = new Set(Object.values(networkInterfaces()).flatMap(entries => entries?.map(entry => entry.address) ?? []));
    const usable = (address: unknown): address is string => typeof address === "string" &&
      isPublicIpv4(address) && !excluded.includes(address) && !local.has(address);
    const entries = Object.entries(pins);
    if (!entries.length || entries.some(([origin, address]) =>
      guardedHttpsUrl(origin + "/")?.origin !== origin || !usable(address))) return;
    return { pins: new Map(entries as [string, string][]), usable };
  } catch { /* Disabled unless provisioned completely. */ }
}

export const guardedHttpsAvailable = () => Boolean(excludesAndPins());

export function guardedHttpsPin(url: URL): string | undefined {
  return excludesAndPins()?.pins.get(url.origin);
}

export async function verifyGuardedHttpsPin(url: URL, address: string | undefined): Promise<string> {
  const policy = excludesAndPins();
  if (!policy || !address || policy.pins.get(url.origin) !== address) throw new Error("HTTPS destination is not enrolled.");
  const addresses = await new Resolver({ timeout: 1500, tries: 1 }).resolve4(url.hostname);
  if (!addresses.includes(address) || addresses.some(value => !policy.usable(value)) || guardedHttpsPin(url) !== address) {
    throw new Error("The enrolled HTTPS address changed or is no longer public.");
  }
  return address;
}
