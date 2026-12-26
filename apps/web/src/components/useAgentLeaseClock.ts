import { useEffect, useState } from "react";
import type { AgentHealthDto } from "@ponderosa/core";

/** Repaint at the next owned lease boundary, even when the health read is hung. */
export function useAgentLeaseClock(health: Iterable<Pick<AgentHealthDto, "status" | "leaseExpiresAt">>): number {
  const [, repaint] = useState(0);
  const now = Date.now();
  let next = Infinity;
  for (const row of health) {
    const expiry = Date.parse(row.leaseExpiresAt ?? "");
    if (row.status === "running" && expiry > now) next = Math.min(next, expiry);
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => repaint(value => value + 1), Math.max(0, next - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [next]);
  return now;
}
