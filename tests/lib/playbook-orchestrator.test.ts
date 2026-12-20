import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybookRun } from "@/lib/state/types";

const mocks = vi.hoisted(() => ({
  readback: vi.fn(), current: vi.fn(), transition: vi.fn(), audit: vi.fn(), dispatch: vi.fn(),
  enqueueDurableJobMock: vi.fn(),
  requestRuntimeJobProcessingMock: vi.fn(),
}));

vi.mock("@/lib/state/store", () => ({
  stateStore: {
    getPlaybookRunById: mocks.current,
    getDeviceById: () => ({ id: "device-1", name: "test" }),
    transitionPlaybookExecution: mocks.transition,
    addAction: mocks.audit,
    enqueueDurableJob: mocks.enqueueDurableJobMock,
  },
}));

vi.mock("@/lib/agent/loop", () => ({
  requestRuntimeJobProcessing: mocks.requestRuntimeJobProcessingMock,
}));

vi.mock("@/lib/playbooks/runtime", () => ({
  executePlaybook: mocks.dispatch, observeInterruptedRecovery: mocks.readback,
}));

import { executeQueuedPlaybookRun, queuePlaybookExecution } from "@/lib/playbooks/orchestrator";

function buildRun(overrides: Partial<PlaybookRun> = {}): PlaybookRun {
  return {
    id: "run-1",
    playbookId: "playbook-1",
    family: "gitlab-upgrade",
    name: "GitLab upgrade",
    deviceId: "device-1",
    actionClass: "C",
    status: "approved",
    policyEvaluation: {
      decision: "REQUIRE_APPROVAL",
      ruleId: "default:tier1-gate",
      reason: "Approval required",
      riskScore: 0.8,
      riskFactors: [],
      evaluatedAt: "2026-03-19T14:24:37.302Z",
      inputs: {
        actionClass: "C",
        autonomyTier: 1,
        environmentLabel: "lab",
        inMaintenanceWindow: false,
        deviceId: "device-1",
        blastRadius: "single-device",
        criticality: "medium",
        lane: "A",
        recentFailures: 0,
        quarantineActive: false,
      },
    },
    steps: [],
    verificationSteps: [],
    rollbackSteps: [],
    evidence: {
      logs: [],
      gateResults: [],
      auditBundle: {
        actor: "steward",
        lane: "A",
        rationale: "Approval required",
        operations: [],
      },
    },
    createdAt: "2026-03-19T14:24:22.947Z",
    updatedAt: "2026-03-19T14:24:37.302Z",
    approvedAt: "2026-03-19T14:24:37.302Z",
    failureCount: 0,
    ...overrides,
  };
}

describe("playbook orchestrator queueing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("kicks runtime job processing as soon as a playbook execution job is enqueued", async () => {
    queuePlaybookExecution(buildRun(), "approval");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.enqueueDurableJobMock).toHaveBeenCalledWith(
      "playbook.execute",
      expect.objectContaining({
        playbookRunId: "run-1",
        deviceId: "device-1",
        reason: "approval",
      }),
      expect.stringContaining("playbook.execute:run-1"),
      undefined,
    );
    expect(mocks.requestRuntimeJobProcessingMock).toHaveBeenCalledTimes(1);
  });
});

describe("durable dispatch", () => {
  const job = { playbookRunId: "run-1", deviceId: "device-1" };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.current.mockReturnValue(buildRun());
    mocks.transition.mockReturnValue(true);
  });

  it("persists intent before dispatch and records the acknowledged result", async () => {
    mocks.dispatch.mockImplementation(async () => {
      expect(mocks.transition).toHaveBeenCalledWith(expect.objectContaining({ status: "approved" }),
        expect.objectContaining({ status: "preflight" }));
      return buildRun({ status: "completed" });
    });
    expect((await executeQueuedPlaybookRun(job)).status).toBe("completed");
    expect(mocks.transition).toHaveBeenCalledTimes(2);
  });

  it("rejects lost claims, stale jobs and requests before their checkpoint", async () => {
    mocks.transition.mockReturnValue(false);
    expect((await executeQueuedPlaybookRun(job)).status).toBe("skipped");
    expect((await executeQueuedPlaybookRun({ ...job, stamp: "old" })).status).toBe("skipped");
    mocks.current.mockReturnValue(buildRun({ status: "waiting" }));
    expect((await executeQueuedPlaybookRun(job)).status).toBe("skipped");
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it.each(["preflight", "executing", "verifying", "rolling_back"] as const)("quarantines an interrupted %s without repeating work", async status => {
    mocks.current.mockReturnValue(buildRun({ status }));
    expect((await executeQueuedPlaybookRun(job)).status).toBe("quarantined");
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("only the quarantine winner requests a readback and a healthy result cannot replay the run", async () => {
    mocks.current.mockReturnValue(buildRun({ status: "executing", family: "service-recovery" }));
    mocks.transition.mockReturnValueOnce(true).mockReturnValue(false);
    mocks.readback.mockResolvedValue("running");
    const results = await Promise.all([executeQueuedPlaybookRun(job), executeQueuedPlaybookRun(job)]);
    expect(results.map(r => r.status)).toEqual(["quarantined", "skipped"]);
    expect(mocks.readback).toHaveBeenCalledOnce();
    expect(mocks.audit.mock.calls[0][0].context.readback).toBe("running");
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])("requires a successful execution receipt before recovering verification (%s)", async ok => {
    const run = buildRun({ status: "verifying", family: "service-recovery" });
    run.steps = [{ id: "restart", operation: { id: "op", mode: "mutate" },
      status: "passed", completedAt: run.updatedAt }] as PlaybookRun["steps"];
    run.verificationSteps = [{ status: "pending" }] as PlaybookRun["verificationSteps"];
    run.evidence.auditBundle!.operations.push({ stepId: "restart", operationId: "op", ok,
      adapterId: "docker", mode: "mutate", input: {}, output: "", idempotencyKey: "test",
      startedAt: run.createdAt, completedAt: run.createdAt });
    mocks.current.mockReturnValue(run);
    mocks.transition.mockReturnValue(true);
    mocks.readback.mockResolvedValue("running");
    const result = await executeQueuedPlaybookRun(job);
    expect(result.status).toBe(ok ? "completed" : "quarantined");
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("quarantines lost acknowledgements without retaining raw transport errors", async () => {
    mocks.dispatch.mockRejectedValue(new Error("private-detail"));
    const result = await executeQueuedPlaybookRun(job);
    expect(result.status).toBe("quarantined");
    expect(JSON.stringify([result, mocks.audit.mock.calls])).not.toContain("private-detail");
  });

  it("does not recursively wake the runtime when reconciling work", async () => {
    queuePlaybookExecution(buildRun(), "reconcile");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mocks.requestRuntimeJobProcessingMock).not.toHaveBeenCalled();
  });
});

it("keeps the last durable receipt when a later transport is interrupted", async () => {
  vi.resetAllMocks();
  mocks.current.mockReturnValue(buildRun());
  mocks.transition.mockReturnValue(true);
  mocks.dispatch.mockImplementation(async (run, _device, _params, checkpoint) => {
    run.status = "executing";
    run.evidence.logs.push("first receipt");
    checkpoint(run);
    run.evidence.logs.push("uncommitted");
    throw Error("interrupted");
  });
  const result = await executeQueuedPlaybookRun({ playbookRunId: "run-1" });
  expect(result.status).toBe("quarantined");
  expect(result.run?.evidence.logs).toContain("first receipt");
  expect(result.run?.evidence.logs).not.toContain("uncommitted");
});
