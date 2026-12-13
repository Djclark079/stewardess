import { approvalScope } from "@/lib/playbooks/approval-scope";
import { enqueueNotificationEvent } from "@/lib/notifications/manager";
import { isPlaybookApprovalExpired } from "@/lib/playbooks/approval-utils";
import { queuePlaybookExecution } from "@/lib/playbooks/orchestrator";
import { stateStore } from "@/lib/state/store";
import type { Device, PlaybookRun } from "@/lib/state/types";

function ttlForRun(run: PlaybookRun): number {
  const runtime = stateStore.getRuntimeSettings();
  switch (run.actionClass) {
    case "B":
      return runtime.approvalTtlClassBMs;
    case "C":
      return runtime.approvalTtlClassCMs;
    case "D":
      return runtime.approvalTtlClassDMs;
    default:
      return runtime.approvalTtlClassBMs;
  }
}

/**
 * Create a pending approval for a playbook run.
 */
export function createApproval(run: PlaybookRun, device: Device): PlaybookRun {
  const ttlMs = ttlForRun(run);
  const now = new Date().toISOString();
  const updated: PlaybookRun = {
    ...run,
    status: "pending_approval",
    evidence: { ...run.evidence, preSnapshot: { ...run.evidence.preSnapshot } },
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    updatedAt: now,
  };

  updated.evidence.preSnapshot = { ...updated.evidence.preSnapshot, approvalScope: approvalScope(updated, device) };
  stateStore.upsertPlaybookRun(updated);

  void stateStore.addAction({
    actor: "steward",
    kind: "approval",
    message: `Approval requested: "${run.name}" on device ${run.deviceId}`,
    context: {
      playbookRunId: run.id,
      actionClass: run.actionClass,
      deviceName: device.name,
      ttlMs,
    },
  });

  void enqueueNotificationEvent({
    kind: "approval.requested",
    eventRef: updated.id,
    dedupeKey: `approval-requested:${updated.id}`,
    title: `Approval requested: ${updated.name}`,
    body: `${device.name} requires approval for ${updated.name}.`,
    metadata: {
      deviceId: device.id,
      actionClass: updated.actionClass,
      expiresAt: updated.expiresAt ?? null,
    },
  });

  return updated;
}

/**
 * Approve a pending playbook run.
 */
export function approveAction(id: string, approvedBy: string, requestId?: string): PlaybookRun | undefined {
  const run = stateStore.getPlaybookRunById(id);
  if (!run || run.status !== "pending_approval") return undefined;
  if (isPlaybookApprovalExpired(run)) {
    expireStale();
    return undefined;
  }

  const now = new Date().toISOString();
  const updated: PlaybookRun = {
    ...run,
    status: "approved",
    approvedBy,
    approvedAt: now,
    updatedAt: now,
  };

  const device = stateStore.getDeviceById(run.deviceId);
  if (!approvedBy.trim() || !device || run.policyEvaluation.decision !== "REQUIRE_APPROVAL"
    || run.evidence.preSnapshot?.approvalScope !== approvalScope(run, device)) return undefined;
  updated.evidence = {
    ...run.evidence,
    requestId,
    preSnapshot: { ...run.evidence.preSnapshot, approvalScope: approvalScope(updated, device) },
  };
  if (!stateStore.transitionPendingApproval(run, updated)) return undefined;
  queuePlaybookExecution(updated, "approval");

  void stateStore.addAction({
    actor: "user",
    kind: "approval",
    message: `Approved: "${run.name}" on device ${run.deviceId}`,
    context: { playbookRunId: run.id, approvedBy, requestId },
  });

  return updated;
}

/**
 * Deny a pending playbook run.
 */
export function denyAction(
  id: string,
  deniedBy: string,
  reason: string = "",
  requestId?: string,
): PlaybookRun | undefined {
  const run = stateStore.getPlaybookRunById(id);
  if (!run || run.status !== "pending_approval") return undefined;
  if (isPlaybookApprovalExpired(run)) {
    expireStale();
    return undefined;
  }

  const now = new Date().toISOString();
  const updated: PlaybookRun = {
    ...run,
    status: "denied",
    deniedBy,
    evidence: { ...run.evidence, requestId },
    deniedAt: now,
    denialReason: reason,
    updatedAt: now,
  };

  if (!stateStore.transitionPendingApproval(run, updated)) return undefined;

  void stateStore.addAction({
    actor: "user",
    kind: "approval",
    message: `Denied: "${run.name}" on device ${run.deviceId}${reason ? ` — ${reason}` : ""}`,
    context: { playbookRunId: run.id, deniedBy, reason, requestId },
  });

  return updated;
}

/**
 * Expire stale pending approvals past their TTL.
 */
export function expireStale(): number {
  const pending = stateStore.getPlaybookRuns({ status: "pending_approval" });
  const now = Date.now();
  let expired = 0;

  for (const run of pending) {
    if (!isPlaybookApprovalExpired(run, now)) {
      const deadline = Date.parse(run.expiresAt ?? "");
      const created = Date.parse(run.createdAt);
      if (!run.evidence.preSnapshot?.approvalEscalatedAt && deadline - now <= (deadline - created) / 5) {
        const at = new Date(now).toISOString();
        const escalated = {
          ...run, updatedAt: at,
          evidence: { ...run.evidence, preSnapshot: { ...run.evidence.preSnapshot, approvalEscalatedAt: at } },
        };
        if (!stateStore.transitionPendingApproval(run, escalated)) continue;
        void stateStore.addAction({
          actor: "steward", kind: "approval", message: "Approval deadline approaching",
          context: { playbookRunId: run.id, expiresAt: run.expiresAt },
        });
        void enqueueNotificationEvent({
          kind: "approval.escalated", eventRef: run.id, dedupeKey: `approval-escalated:${run.id}`,
          title: `Approval expiring: ${run.name}`,
          body: `Review ${run.name} before ${run.expiresAt}. The deadline will not be extended.`,
          metadata: { deviceId: run.deviceId, expiresAt: run.expiresAt },
        });
      }
      continue;
    }

    const updated: PlaybookRun = {
      ...run,
      status: "denied",
      denialReason: "Approval TTL expired",
      deniedAt: new Date().toISOString(),
      deniedBy: "system",
      updatedAt: new Date().toISOString(),
    };

    if (!stateStore.transitionPendingApproval(run, updated)) continue;

    void stateStore.addAction({
      actor: "steward",
      kind: "approval",
      message: `Approval expired: "${run.name}" on device ${run.deviceId}`,
      context: { playbookRunId: run.id },
    });

    void enqueueNotificationEvent({
      kind: "approval.expired",
      eventRef: updated.id,
      dedupeKey: `approval-expired:${updated.id}`,
      title: `Approval expired: ${updated.name}`,
      body: `Approval TTL expired for ${updated.name}. Steward marked it denied.`,
      metadata: {
        deviceId: updated.deviceId,
      },
    });

    expired++;
  }

  return expired;
}
