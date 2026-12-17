import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Device, PlaybookRun } from "@/lib/state/types";

vi.mock("@/lib/adapters/execution-kernel", () => ({
  computeDeviceStateHash: vi.fn(() => "state-hash"),
  executeOperationWithGates: vi.fn(),
}));

vi.mock("@/lib/adoption/playbook-credentials", () => ({
  getMissingCredentialProtocolsForPlaybook: vi.fn(() => []),
}));

vi.mock("@/lib/auth/identity", () => ({
  getAuthUserById: (id: string) => ({ id, disabled: id === "disabled", role: id === "viewer" ? "ReadOnly" : "Operator" }),
}));

vi.mock("@/lib/state/store", () => ({
  stateStore: {
    getRuntimeSettings: vi.fn(() => ({
      quarantineThresholdWindowMs: 60_000,
      quarantineThresholdCount: 3,
    })),
    getAuthSettings: () => ({ mode: "hybrid" }),
    getApiTokenRecord: () => ({ id: "current", role: "Operator" }),
    getDeviceById: vi.fn(() => device),
    getPolicyRules: vi.fn(() => []),
    getMaintenanceWindows: vi.fn(() => []),
    getPlaybookRuns: vi.fn(() => []),
  },
}));

import { executeOperationWithGates } from "@/lib/adapters/execution-kernel";
import { stateStore } from "@/lib/state/store";
import { approvalScope } from "@/lib/playbooks/approval-scope";
import { executePlaybook } from "@/lib/playbooks/runtime";

const now = "2026-03-18T19:00:00.000Z";

function buildRun(): PlaybookRun {
  return {
    id: "run-1",
    playbookId: "playbook-1",
    family: "gitlab-upgrade",
    name: "GitLab upgrade",
    deviceId: "device-1",
    actionClass: "D",
    status: "approved",
    policyEvaluation: {
      decision: "ALLOW_AUTO",
      ruleId: null,
      reason: "Allowed for test",
      riskScore: 0.1,
      riskFactors: [],
      evaluatedAt: now,
      inputs: {
        actionClass: "D",
        autonomyTier: 2,
        environmentLabel: "prod",
        inMaintenanceWindow: true,
        deviceId: "device-1",
        blastRadius: "single-device",
        criticality: "high",
        lane: "A",
        recentFailures: 0,
        quarantineActive: false,
      },
    },
    steps: [
      {
        id: "step-wait",
        label: "Wait for GitLab background migrations",
        status: "pending",
        gateResults: [],
        operation: {
          id: "op-wait",
          adapterId: "ssh",
          kind: "shell.command",
          mode: "read",
          timeoutMs: 60_000,
          commandTemplate: "ssh {{host}} 'sudo gitlab-rake gitlab:background_migrations:status'",
          args: {
            waitForCondition: true,
            pollIntervalMs: 60_000,
            maxWaitMs: 3_600_000,
            successRegex: "finished|no pending",
          },
          expectedSemanticTarget: "chat-adhoc-task",
          safety: {
            dryRunSupported: false,
            requiresConfirmedRevert: false,
            criticality: "low",
          },
        },
      },
    ],
    verificationSteps: [],
    rollbackSteps: [],
    evidence: {
      logs: [],
      gateResults: [],
      auditBundle: {
        actor: "steward",
        lane: "A",
        rationale: "Allowed for test",
        operations: [],
      },
    },
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    failureCount: 0,
  };
}

const device = {
  id: "device-1",
  name: "GitLab Server",
  ip: "10.0.0.64",
} as Device;

describe("executePlaybook wait checkpoints", () => {
  beforeEach(() => {
    vi.mocked(executeOperationWithGates).mockReset();
  });

  it("blocks stale auto-approval, changed operations, target changes and explicit denies before dispatch", async () => {
    const run = buildRun();
    expect((await executePlaybook(run, device)).status).toBe("denied");
    run.policyEvaluation.decision = "REQUIRE_APPROVAL";
    run.approvedAt = now;
    run.approvedBy = "fixture-owner";
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    expect((await executePlaybook(run, { ...device, ip: "192.0.2.4" })).status).toBe("denied");
    run.steps[0].operation.timeoutMs = 10;
    expect((await executePlaybook(run, device)).status).toBe("denied");
    run.policyEvaluation.decision = "DENY";
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    expect((await executePlaybook(run, device)).status).toBe("denied");
    expect(executeOperationWithGates).not.toHaveBeenCalled();
  });

  it.each(["disabled", "viewer", "service:replaced"])("blocks a revoked approval from %s", async actor => {
    const run = buildRun();
    run.policyEvaluation.decision = "REQUIRE_APPROVAL";
    run.approvedAt = now;
    run.approvedBy = actor;
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    expect((await executePlaybook(run, device)).status).toBe("denied");
    expect(executeOperationWithGates).not.toHaveBeenCalled();
  });

  it("rejects expired resumptions and changes to the site, actor or expiry", async () => {
    const run = buildRun();
    run.status = "waiting";
    run.policyEvaluation.decision = "REQUIRE_APPROVAL";
    run.approvedAt = now;
    run.approvedBy = "fixture-owner";
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    expect((await executePlaybook(run, { ...device, siteId: "other" })).status).toBe("denied");
    expect((await executePlaybook({ ...run, approvedBy: "other" }, device)).status).toBe("denied");
    expect((await executePlaybook({ ...run, expiresAt: "2099-01-01" }, device)).status).toBe("denied");
    run.expiresAt = new Date(Date.now() - 1).toISOString();
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    expect((await executePlaybook(run, device)).status).toBe("denied");
    expect(executeOperationWithGates).not.toHaveBeenCalled();
  });

  it("persists a waiting state and resumes to completion", async () => {
    vi.mocked(executeOperationWithGates)
      .mockResolvedValueOnce({
        ok: true,
        status: "succeeded",
        phase: "executed",
        proof: "response",
        summary: "Condition probe completed",
        output: "still running",
        details: {},
        gateResults: [],
        idempotencyKey: "k1",
        startedAt: now,
        completedAt: now,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: "succeeded",
        phase: "executed",
        proof: "response",
        summary: "Condition probe completed",
        output: "finished",
        details: {},
        gateResults: [],
        idempotencyKey: "k2",
        startedAt: now,
        completedAt: now,
      });

    const approved = buildRun();
    approved.policyEvaluation.decision = "REQUIRE_APPROVAL";
    approved.approvedAt = now;
    approved.approvedBy = "fixture-owner";
    approved.evidence.preSnapshot = { approvalScope: approvalScope(approved, device) };
    const waitingRun = await executePlaybook(approved, device);
    expect(waitingRun.status).toBe("waiting");
    expect(waitingRun.evidence.waiting?.label).toBe("Wait for GitLab background migrations");
    expect(waitingRun.steps[0]?.status).toBe("waiting");
    expect(waitingRun.steps[0]?.nextAttemptAt).toBeTruthy();

    const completedRun = await executePlaybook(waitingRun, device);
    expect(completedRun.status).toBe("completed");
    expect(completedRun.evidence.waiting).toBeUndefined();
    expect(completedRun.steps[0]?.status).toBe("passed");
  });
});

function rollbackFixture() {
  const run = buildRun();
  run.policyEvaluation.decision = "REQUIRE_APPROVAL";
  run.approvedAt = now;
  run.approvedBy = "fixture-owner";
  run.status = "waiting";
  run.steps[0].status = "failed";
  run.rollbackSteps = [{ ...structuredClone(run.steps[0]), id: "rollback", status: "waiting" }];
  run.evidence.waiting = { phase: "rollback", stepId: "rollback", nextWakeAt: now, label: "restore", reason: "waiting" };
  run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
  return run;
}

it("resumes only rollback and quarantines a failed recovery immediately", async () => {
  const run = rollbackFixture();
  run.rollbackSteps[0].operation.args = {};
  run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  transport.mockResolvedValueOnce({
    ok: false, status: "failed", phase: "executed", proof: "response", summary: "failed",
    output: "failed", details: {}, gateResults: [], idempotencyKey: "rollback", startedAt: now, completedAt: now,
  });
  const checkpoint = vi.fn();
  const result = await executePlaybook(run, device, {}, checkpoint);
  expect(result.status).toBe("quarantined");
  expect(transport).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0][0]).toBe(run.rollbackSteps[0].operation);
  expect(transport.mock.calls[0][2]).toMatchObject({ policyDecision: "REQUIRE_APPROVAL", approved: true });
  expect(checkpoint).toHaveBeenCalledTimes(2);
});

it("revalidates device scope before the next transport", async () => {
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  vi.mocked(stateStore.getDeviceById).mockReturnValueOnce({ ...device, siteId: "moved" });
  await expect(executePlaybook(rollbackFixture(), device, {}, vi.fn())).rejects.toThrow(/authority changed/);
  expect(transport).not.toHaveBeenCalled();
});

it("refuses an inconsistent rollback checkpoint before transport", async () => {
  const run = rollbackFixture();
  run.steps[0].status = "pending";
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  expect((await executePlaybook(run, device)).status).toBe("quarantined");
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  ["op:docker:running-check", "false", false],
  ["op:docker:running-check", "true", true],
  ["op:systemd:active-check", "inactive", false],
  ["op:systemd:active-check", "active\n", true],
  ["op:windows:service-running-check", "Not Running", false],
  ["op:windows:service-running-check", "Running", true],
])("checks the device result for %s returning %s before declaring recovery", async (operation, output, passed) => {
  const run = rollbackFixture();
  run.status = "approved";
  delete run.evidence.waiting;
  run.steps[0].status = "passed";
  const check = structuredClone(run.steps[0]);
  check.id = "check";
  check.status = "pending";
  check.operation.id = operation;
  check.operation.args = {};
  run.verificationSteps = [check];
  run.rollbackSteps[0].status = "pending";
  run.rollbackSteps[0].operation.kind = "service.stop";
  run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  transport.mockResolvedValueOnce({
    ok: true, status: "succeeded", phase: "executed", proof: "process", summary: "ok",
    output, details: {}, gateResults: [], idempotencyKey: "check", startedAt: now, completedAt: now,
  });
  const result = await executePlaybook(run, device);
  expect(result.status).toBe(passed ? "completed" : "quarantined");
  expect(transport).toHaveBeenCalledOnce();
});

import { serviceRecoveryPlaybooks } from "@/lib/playbooks/definitions/service-recovery";

it.each([
  ["systemd", "failed", "active"], ["windows", "Stopped", "Running"], ["docker", "false", "true"],
])("requires fresh stopped-state evidence before %s recovery", async (adapter, stopped, running) => {
  const plan = serviceRecoveryPlaybooks.find(item => item.id.endsWith(":" + adapter))!;
  const steps = (items: typeof plan.steps) => structuredClone(items).map(item => ({ ...item, status: "pending" as const }));
  for (const prior of [running, "", stopped + " unknown", stopped]) {
    const run = rollbackFixture();
    delete run.evidence.waiting;
    Object.assign(run, { status: "approved", playbookId: plan.id, family: plan.family,
      steps: steps(plan.steps), verificationSteps: steps(plan.verificationSteps), rollbackSteps: steps(plan.rollbackSteps) });
    run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
    const transport = vi.mocked(executeOperationWithGates).mockReset();
    for (const output of [prior, "done", running]) transport.mockResolvedValueOnce({
      ok: true, status: "succeeded", phase: "executed", proof: "process", summary: "ok",
      output, details: {}, gateResults: [], idempotencyKey: "fixture", startedAt: now, completedAt: now,
    });
    const result = await executePlaybook(run, device);
    expect(result.status).toBe(prior === stopped ? "completed" : "failed");
    expect(transport.mock.calls.map(([op]) => op.mode)).toEqual(prior === stopped ? ["read", "mutate", "read"] : ["read"]);
  }
});

it("rejects a previously approved recovery without a fresh stopped-state check", async () => {
  const run = rollbackFixture();
  delete run.evidence.waiting;
  run.status = "approved";
  run.playbookId = "playbook:service-recovery:systemd";
  run.steps[0].operation.mode = "mutate";
  run.steps[0].status = "pending";
  run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  expect((await executePlaybook(run, device)).denialReason).toContain("stopped-state");
  expect(transport).not.toHaveBeenCalled();
});

import { observeInterruptedRecovery } from "@/lib/playbooks/runtime";

it.each(["systemd", "windows", "docker"])("checks %s after a lost acknowledgement without repeating a change", async adapter => {
  const plan = serviceRecoveryPlaybooks.find(item => item.id.endsWith(":" + adapter))!;
  const run = rollbackFixture();
  delete run.evidence.waiting;
  Object.assign(run, { status: "executing", playbookId: plan.id, family: plan.family,
    steps: structuredClone(plan.steps), verificationSteps: structuredClone(plan.verificationSteps), rollbackSteps: [] });
  run.steps[0].status = "passed";
  run.evidence.preSnapshot = { approvalScope: approvalScope(run, device) };
  const transport = vi.mocked(executeOperationWithGates).mockReset();
  const output = adapter === "systemd" ? "active" : adapter === "docker" ? "true" : "running";
  transport.mockResolvedValueOnce({ ok: true, status: "succeeded", phase: "executed", proof: "process",
    summary: "ok", output, details: {}, gateResults: [], idempotencyKey: "fixture", startedAt: now, completedAt: now });
  expect(await observeInterruptedRecovery(run)).toBe("running");
  expect(await observeInterruptedRecovery({ ...run, approvedBy: "disabled" })).toBe("unknown");
  const changed = structuredClone(run);
  changed.verificationSteps[0].operation.mode = "mutate";
  expect(await observeInterruptedRecovery(changed)).toBe("unknown");
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0][0].mode).toBe("read");
});
