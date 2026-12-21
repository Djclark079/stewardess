import type { ControlPlaneHealth } from "@/lib/state/types";

export function availabilityLabel(online: number, total: number) {
  return total > 0 ? `${Math.round(100 * online / total)}% online` : "No devices yet";
}

export type DiscoveryStatus = "disabled" | "uncovered" | "partial" | "ready";

export function discoveryNotice(status: DiscoveryStatus | "checking" | "unavailable") {
  switch (status) {
    case "disabled": return "Discovery is disabled. Review the authorized networks before enabling it.";
    case "uncovered": return "No usable discovery coverage. Check attached interfaces, allowed networks and exclusions.";
    case "partial": return "Coverage is partial. Collectors that require full coverage will stay off.";
    case "checking": return "Checking discovery coverage…";
    case "unavailable": return "Unable to verify discovery access or coverage.";
    case "ready": return "";
  }
}

export function briefingStatus(health: ControlPlaneHealth | null, now = Date.now()) {
  if (!health) return "Worker status is unavailable. Delivery has not been verified.";
  const active = health.leases.some(lease => lease.name === "control-plane.leader" && Date.parse(lease.expiresAt) > now);
  const waiting = health.queue.reduce((count, lane) =>
    ["briefing.compile", "channel.delivery"].includes(lane.kind) ? count + lane.pending + lane.processing : count, 0);
  return [
    waiting ? `Briefing and delivery jobs pending or processing: ${waiting}.` : "",
    active ? "" : "No active background worker. Requests will wait in the queue. Review worker startup in Settings → Discovery and restart Stewardess if needed.",
  ].filter(Boolean).join(" ");
}

export function briefingReceipt(queued: boolean) {
  return queued
    ? "Briefing requested. Refresh to check delivery."
    : "A matching request was already submitted this minute. No duplicate was queued.";
}
