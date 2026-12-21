import { expect, it } from "vitest";
import { availabilityLabel, briefingReceipt, briefingStatus, discoveryNotice } from "@/lib/operations-display";
import type { ControlPlaneHealth } from "@/lib/state/types";

it("distinguishes absent availability from a measured outage", () => {
  expect(availabilityLabel(0, 0)).toBe("No devices yet");
  expect(availabilityLabel(0, 1)).toBe("0% online");
  expect(availabilityLabel(1, 1)).toBe("100% online");
  expect(availabilityLabel(2, 3)).toBe("67% online");
});

it("explains disabled, uncovered and partially covered discovery", () => {
  expect(discoveryNotice("disabled")).toContain("disabled");
  expect(discoveryNotice("uncovered")).toContain("interfaces");
  expect(discoveryNotice("partial")).toContain("partial");
  expect(discoveryNotice("unavailable")).toContain("Unable");
  expect(discoveryNotice("ready")).toBe("");
});

it("keeps queued work visible and distinguishes duplicate submissions and expired workers", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const health: ControlPlaneHealth = {
    leases: [{ name: "control-plane.leader", expiresAt: new Date(now).toISOString(), holder: "fixture", updatedAt: "", metadataJson: {} }],
    queue: ["briefing.compile", "channel.delivery", "other"].map(kind => ({ kind, pending: 1, processing: 1, completed: 0 })),
    summary: { pending: 3, processing: 3, overduePending: 0, oldestPendingDelayMs: 0, longRunningProcessing: 0 },
    lastSuccessfulScannerRun: null, lastSuccessfulAgentWake: null, lastPeriodicAgentWake: null,
  };
  expect(briefingStatus(health, now)).toContain("No active background worker");
  expect(briefingStatus(health, now - 1)).toBe("Briefing and delivery jobs pending or processing: 4.");
  expect(briefingStatus({ ...health, queue: [] }, now - 1)).toBe("");
  expect(briefingStatus(null)).toContain("unavailable");
  expect(briefingReceipt(true)).toContain("requested");
  expect(briefingReceipt(false)).toContain("No duplicate");
});
