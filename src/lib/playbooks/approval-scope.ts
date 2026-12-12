import { createHash } from "node:crypto";
import type { Device, PlaybookRun, PlaybookStep } from "@/lib/state/types";

export function approvalScope(run: PlaybookRun, device: Pick<Device, "id" | "ip">): string {
  const operations = (steps: PlaybookStep[]) => steps.map(({ id, operation }) => ({ id, operation }));
  return createHash("sha256").update(JSON.stringify({
    id: run.id, playbook: run.playbookId, deviceId: device.id, address: device.ip,
    actionClass: run.actionClass, decision: run.policyEvaluation.decision,
    steps: operations(run.steps), verify: operations(run.verificationSteps), rollback: operations(run.rollbackSteps),
  })).digest("hex");
}
