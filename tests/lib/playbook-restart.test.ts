import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { getDb, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { executeQueuedPlaybookRun, queuePlaybookExecution } from "@/lib/playbooks/orchestrator";
import { executePlaybook, observeInterruptedRecovery } from "@/lib/playbooks/runtime";

vi.mock("@/lib/playbooks/runtime", () => ({
  executePlaybook: vi.fn(), observeInterruptedRecovery: vi.fn(),
}));
vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});

const stamp = "2026-10-01T00:00:00.000Z";
const job = { playbookRunId: "run", deviceId: "d", stamp };
const current = () => stateStore.getPlaybookRunById("run")!;
beforeEach(() => {
  vi.resetAllMocks();
  getAuditDb().exec("DELETE FROM durable_jobs");
  getDb().exec(`
    INSERT OR IGNORE INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
    VALUES ('d','fixture','192.0.2.1','server','online',1,'a','b','c');
    INSERT OR REPLACE INTO playbook_runs(id,playbookId,family,name,deviceId,actionClass,status,createdAt,updatedAt,evidence)
    VALUES ('run','fixture','gitlab-upgrade','fixture','d','C','approved','${stamp}','${stamp}','{"logs":[]}');
  `);
});
afterAll(() => { getDb().close(); getAuditDb().close(); });

it("allows only the original dispatch to reconcile a lost claim", async () => {
  let held = true;
  vi.mocked(executePlaybook).mockImplementation(async (run, _device, _params, checkpoint) => {
    run.status = "executing";
    checkpoint!(run);
    held = false;
    run.evidence.logs.push("stale receipt");
    checkpoint!(run);
    return run;
  });
  await expect(executeQueuedPlaybookRun(job, () => held)).rejects.toThrow("claim lost");
  expect(current().status).toBe("executing");
  expect(current().evidence.logs).not.toContain("stale receipt");
  for (const stale of [{ ...job, stamp: "old" }, { ...job, deviceId: "other" }, { playbookRunId: "run" }]) {
    expect((await executeQueuedPlaybookRun(stale)).status).toBe("skipped");
  }
  expect(current().status).toBe("executing");
  expect((await executeQueuedPlaybookRun(job)).status).toBe("quarantined");
  expect(executePlaybook).toHaveBeenCalledOnce();
});

it("keeps a distinct resume job when the clock reverses during dispatch", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.parse(stamp) - 1000);
    queuePlaybookExecution(current());
    vi.mocked(executePlaybook).mockImplementation(async run => {
      run.status = "waiting";
      run.evidence.waiting = { nextWakeAt: stamp } as typeof run.evidence.waiting;
      return run;
    });
    expect((await executeQueuedPlaybookRun(job)).status).toBe("waiting");
    expect(Date.parse(current().updatedAt!)).toBeGreaterThan(Date.parse(stamp));
    expect(getAuditDb().prepare("SELECT COUNT(*) AS n FROM durable_jobs WHERE kind='playbook.execute'").get()).toEqual({ n: 2 });
  } finally { vi.useRealTimers(); }
});

it("persists recovered verification across both SQLite transitions without repeating the mutation", async () => {
  const run = current();
  run.family = "service-recovery";
  run.status = "verifying";
  run.steps = [{ id: "restart", operation: { id: "op", adapterId: "docker", mode: "mutate" },
    status: "passed", completedAt: stamp }] as typeof run.steps;
  run.verificationSteps = [{ status: "pending" }] as typeof run.verificationSteps;
  run.evidence.auditBundle = { actor: "steward", lane: "A", rationale: "fixture", operations: [{
    stepId: "restart", operationId: "op", ok: true, adapterId: "docker", mode: "mutate",
    input: {}, output: "", idempotencyKey: "test", startedAt: stamp, completedAt: stamp,
  }] };
  stateStore.upsertPlaybookRun(run);
  vi.mocked(observeInterruptedRecovery).mockResolvedValue("running");
  expect((await executeQueuedPlaybookRun(job)).status).toBe("completed");
  expect(current().verificationSteps[0].status).toBe("passed");
  expect((await executeQueuedPlaybookRun(job)).status).toBe("skipped");
  expect(observeInterruptedRecovery).toHaveBeenCalledOnce();
  expect(executePlaybook).not.toHaveBeenCalled();
});
