import { executePlaybook, observeInterruptedRecovery } from "@/lib/playbooks/runtime";
import { stateStore } from "@/lib/state/store";
import type { Device, PlaybookRun } from "@/lib/state/types";

export const PLAYBOOK_EXECUTE_JOB_KIND = "playbook.execute";

function executionStamp(run: PlaybookRun): string {
  return run.updatedAt ?? run.approvedAt ?? run.createdAt;
}

function terminalStatus(status: PlaybookRun["status"]): boolean {
  return ["completed", "failed", "denied", "quarantined"].includes(status);
}

function kickRuntimeExecutionPlane(): void {
  void import("@/lib/agent/loop")
    .then(({ requestRuntimeJobProcessing }) => {
      requestRuntimeJobProcessing();
    })
    .catch((error) => {
      console.error("Failed to kick runtime execution plane", error);
    });
}

function runWithTimestamp(run: PlaybookRun, prior = run): PlaybookRun {
  // A waiting run needs a fresh durable queue key even within the same clock tick.
  const last = Date.parse(executionStamp(prior));
  const now = new Date(Number.isFinite(last) ? Math.max(Date.now(), last + 1) : Date.now()).toISOString();
  return {
    ...run,
    updatedAt: now,
  };
}

export function queuePlaybookExecution(
  run: PlaybookRun,
  reason: "auto" | "approval" | "reconcile" | "resume" = "reconcile",
  runAfter?: string,
): void {
  stateStore.enqueueDurableJob(
    PLAYBOOK_EXECUTE_JOB_KIND,
    {
      playbookRunId: run.id,
      deviceId: run.deviceId,
      reason,
      stamp: executionStamp(run),
      requestId: run.evidence.requestId,
      requestedAt: new Date().toISOString(),
    },
    `${PLAYBOOK_EXECUTE_JOB_KIND}:${run.id}:${executionStamp(run)}`,
    runAfter ?? run.evidence.waiting?.nextWakeAt,
  );
  if (reason === "auto" || reason === "approval") kickRuntimeExecutionPlane();
}

export function queueApprovedPlaybookRuns(): number {
  const approvedRuns = stateStore.getPlaybookRuns({ status: "approved" });
  const waitingRuns = stateStore.getPlaybookRuns({ status: "waiting" })
    .filter((run) => {
      const nextWakeAt = run.evidence.waiting?.nextWakeAt;
      return typeof nextWakeAt === "string" && nextWakeAt <= new Date().toISOString();
    });
  for (const run of approvedRuns) {
    queuePlaybookExecution(run, "reconcile");
  }
  for (const run of waitingRuns) {
    queuePlaybookExecution(run, "resume");
  }
  return approvedRuns.length + waitingRuns.length;
}

function staleResult() {
  return { status: "skipped" as const, summary: "Run changed during dispatch. No further work scheduled." };
}

async function quarantineInterruptedRun(run: PlaybookRun, ownsClaim: () => boolean) {
  let summary = "Dispatch interrupted. Verify device state before authorizing a new run.";
  const stopped = runWithTimestamp({
    ...run, status: "quarantined", completedAt: new Date().toISOString(),
    failureCount: run.failureCount + 1,
    evidence: { ...run.evidence, waiting: undefined, logs: [...run.evidence.logs, summary] },
  });
  if (!stateStore.transitionPlaybookExecution(run, stopped)) return staleResult();
  let readback: "running" | "unknown" | undefined;
  if (run.family === "service-recovery" && ["executing", "verifying"].includes(run.status)) {
    readback = await observeInterruptedRecovery(run).catch(() => "unknown" as const);
    if (readback === "running") {
      summary = "Service observed running after interruption. Run remains quarantined.";
      // A healthy service alone cannot prove an unacknowledged mutation.
      // Only close a lost verification after durable execution receipts.
      const recorded = run.status === "verifying" && run.steps.length > 0
        && run.steps.some(step => step.operation.mode === "mutate")
        && run.steps.every(step => step.status === "passed" && step.completedAt
          && run.evidence.auditBundle?.operations.some(op => op.stepId === step.id
            && op.operationId === step.operation.id && op.ok))
        && run.verificationSteps.length === 1 && run.verificationSteps[0].status === "pending";
      if (recorded && ownsClaim()) {
        const at = new Date().toISOString();
        const message = "Recovered verification after interruption. Device confirmed service running.";
        const completed = runWithTimestamp({
          ...stopped, status: "completed", completedAt: at, failureCount: run.failureCount,
          verificationSteps: [{ ...run.verificationSteps[0], status: "passed", completedAt: at, output: message }],
          evidence: { ...stopped.evidence, postSnapshot: { capturedAt: at, service: "running" },
            logs: [...run.evidence.logs, message] },
        }, stopped);
        if (stateStore.transitionPlaybookExecution(stopped, completed)) {
          await stateStore.addAction({ actor: "steward", kind: "playbook", message,
            context: { playbookRunId: run.id, deviceId: run.deviceId, readback, requestId: run.evidence.requestId } });
          return { status: completed.status, summary: message, run: completed };
        }
      }
    }
  }
  await stateStore.addAction({
    actor: "steward", kind: "playbook", message: summary,
    context: { playbookRunId: run.id, deviceId: run.deviceId, status: stopped.status, readback, requestId: run.evidence.requestId },
  });
  return { status: stopped.status, summary, run: stopped };
}

export async function executeQueuedPlaybookRun(payload: Record<string, unknown>, ownsClaim = () => true): Promise<{
  status: PlaybookRun["status"] | "skipped";
  summary: string;
  run?: PlaybookRun;
  device?: Device;
}> {
  const runId = typeof payload.playbookRunId === "string" ? payload.playbookRunId : "";
  if (!runId) {
    return {
      status: "skipped",
      summary: "Playbook execution job missing playbookRunId.",
    };
  }

  const run = stateStore.getPlaybookRunById(runId);
  if (!run) {
    return {
      status: "skipped",
      summary: `Playbook run ${runId} no longer exists.`,
    };
  }

  if (terminalStatus(run.status)) {
    return {
      status: "skipped",
      summary: `Playbook run ${run.id} is already ${run.status}.`,
      run,
    };
  }

  const assertClaim = () => {
    if (!ownsClaim()) throw Error("Playbook dispatch claim lost");
  };
  assertClaim();
  if (payload.deviceId !== undefined && payload.deviceId !== run.deviceId) return staleResult();
  if (["preflight", "executing", "verifying", "rolling_back"].includes(run.status)) {
    if (run.evidence.dispatchStamp !== undefined && payload.stamp !== run.evidence.dispatchStamp) {
      return staleResult();
    }
    return quarantineInterruptedRun(run, ownsClaim);
  }
  if ((payload.stamp !== undefined && payload.stamp !== executionStamp(run))
      || (run.status === "waiting" && !(Date.parse(run.evidence.waiting?.nextWakeAt ?? "") <= Date.now()))) {
    return { status: "skipped", summary: "Stale or premature execution request.", run };
  }
  if (!["approved", "waiting"].includes(run.status)) {
    return {
      status: "skipped",
      summary: `Playbook run ${run.id} is ${run.status}, not executable.`,
      run,
    };
  }

  const device = stateStore.getDeviceById(run.deviceId);
  if (!device) {
    const failed = runWithTimestamp({
      ...run,
      status: "failed",
      completedAt: new Date().toISOString(),
      failureCount: run.failureCount + 1,
      evidence: {
        ...run.evidence,
        logs: [...run.evidence.logs, "Execution failed: target device no longer exists."],
      },
    });
    if (!stateStore.transitionPlaybookExecution(run, failed)) return staleResult();
    return {
      status: failed.status,
      summary: `Playbook ${run.name} failed because device ${run.deviceId} no longer exists.`,
      run: failed,
    };
  }

  // Persist intent before any transport call. A lost acknowledgement or process
  // crash leaves a non-replayable record for the next worker to reconcile.
  const intent = runWithTimestamp({
    ...run, status: "preflight", startedAt: run.startedAt ?? new Date().toISOString(),
    evidence: { ...run.evidence, dispatchStamp: executionStamp(run), logs: [...run.evidence.logs, "Dispatch reserved for " + run.deviceId] },
  });
  if (!stateStore.transitionPlaybookExecution(run, intent)) return staleResult();

  let persisted = intent;
  const checkpoint = (progress: PlaybookRun) => {
    assertClaim();
    const next = runWithTimestamp(structuredClone(progress), persisted);
    next.evidence.dispatchStamp = executionStamp(run);
    if (!stateStore.transitionPlaybookExecution(persisted, next)) throw Error("Execution changed");
    persisted = next;
  };
  let result: PlaybookRun;
  try {
    result = runWithTimestamp(await executePlaybook(structuredClone({ ...intent, status: run.status }), device, {}, checkpoint), persisted);
  } catch {
    assertClaim();
    return quarantineInterruptedRun(persisted, ownsClaim);
  }
  assertClaim();
  if (!stateStore.transitionPlaybookExecution(persisted, result)) return staleResult();
  if (result.status === "waiting" && result.evidence.waiting?.nextWakeAt) {
    queuePlaybookExecution(result, "resume", result.evidence.waiting.nextWakeAt);
  }
  await stateStore.addAction({
    actor: "steward",
    kind: "playbook",
    message: `Playbook "${result.name}" on ${device.name}: ${result.status}`,
    context: {
      playbookRunId: result.id,
      requestId: result.evidence.requestId,
      deviceId: device.id,
      status: result.status,
    },
  });

  return {
    status: result.status,
    summary: `Playbook "${result.name}" on ${device.name}: ${result.status}`,
    run: result,
    device,
  };
}
