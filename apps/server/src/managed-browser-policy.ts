import { BrowserSessionError } from "./browser-security.js";

export interface InstallationManagedBrowserPolicy {
  readonly mode: "on" | "off";
  readonly source: "default" | "environment";
}

export function readInstallationManagedBrowserPolicy(
  value = process.env.PONDEROSA_MANAGED_BROWSER,
): InstallationManagedBrowserPolicy {
  if (value === undefined) return { mode: "on", source: "default" };
  if (value === "on" || value === "off") return { mode: value, source: "environment" };
  throw new Error("PONDEROSA_MANAGED_BROWSER must be on or off.");
}

export function assertManagedBrowserEnabled(policy: InstallationManagedBrowserPolicy): void {
  if (policy.mode === "off") {
    throw new BrowserSessionError("Managed browsing is disabled on this installation.", 503, "managed_browser_disabled");
  }
}
