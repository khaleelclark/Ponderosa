import type { DeliveryEligibilityDto } from "@ponderosa/core";

const reasons: Record<NonNullable<DeliveryEligibilityDto["reason"]>, string> = {
  settings_transition: "Settings handoff",
  scope_paused: "Chat paused",
  current_run: "Waiting for the current Run",
  recovery_required: "Recovery review required",
  asset_maintenance: "Cleaning up attachments",
  scheduler_hold: "Scheduler hold",
  deployment_drain: "Run leasing paused",
  scheduler_capacity: "Waiting for a Run slot",
  host_resource_pressure: "Waiting for host resources",
  provider_disabled: "Provider disabled",
  authentication_unknown: "Checking provider sign-in",
  authentication_required: "Provider sign-in required",
  provider_unavailable: "Provider unavailable",
};

export function deliveryEvidence(reason: DeliveryEligibilityDto["reason"], since: string): string {
  const label = reason ? reasons[reason] ?? "Delivery status recorded" : "Delivery status recorded";
  const start = new Date(since);
  if (!Number.isFinite(start.valueOf())) return label;
  const minutes = Math.max(0, Math.floor((Date.now() - start.valueOf()) / 60_000));
  const age = minutes < 1 ? "less than a minute" : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} hr`;
  return `${label} · ${age} · since ${start.toLocaleString()}`;
}
