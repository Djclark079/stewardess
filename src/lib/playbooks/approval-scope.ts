import { createHash } from "node:crypto";
import type { Device, PlaybookRun, PlaybookStep } from "@/lib/state/types";

// Object key order may change on SQLite round trips. Array order is significant.
function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const object = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
}

export function approvalScope(run: PlaybookRun, device: Pick<Device, "id" | "ip" | "siteId" | "mac" | "autonomyTier" | "environmentLabel">): string {
  const operations = (steps: PlaybookStep[]) => steps.map(({ id, label, operation }) => ({ id, label, operation }));
  return createHash("sha256").update(JSON.stringify({
    version: 3, environment: device.environmentLabel ?? "prod", id: run.id, playbook: run.playbookId, family: run.family, name: run.name,
    target: run.deviceId, deviceId: device.id, address: device.ip, mac: device.mac,
    siteId: device.siteId ?? "site.local.default", tier: device.autonomyTier,
    actionClass: run.actionClass, decision: run.policyEvaluation.decision, inputs: run.policyEvaluation.inputs,
    approvedAt: run.approvedAt, approvedBy: run.approvedBy, expiresAt: run.expiresAt,
    steps: operations(run.steps), verify: operations(run.verificationSteps), rollback: operations(run.rollbackSteps),
  }, canonical)).digest("hex");
}
