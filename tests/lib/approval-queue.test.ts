import { afterAll, expect, it, vi } from "vitest";
import { getDb, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { approveAction, createApproval, expireStale } from "@/lib/approvals/queue";
import { approvalScope } from "@/lib/playbooks/approval-scope";
import { queuePlaybookExecution } from "@/lib/playbooks/orchestrator";
import { enqueueNotificationEvent } from "@/lib/notifications/manager";
import { evaluatePolicy } from "@/lib/policy/engine";
import type { PlaybookRun } from "@/lib/state/types";

vi.mock("@/lib/notifications/manager", () => ({ enqueueNotificationEvent: vi.fn() }));
vi.mock("@/lib/playbooks/orchestrator", () => ({ queuePlaybookExecution: vi.fn() }));

vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});

afterAll(() => { getDb().close(); getAuditDb().close(); });

function fixture(id: string) {
  getDb().exec(`INSERT OR IGNORE INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
    VALUES ('fixture','One','192.0.2.1','server','online',1,'a','b','c');`);
  const device = stateStore.getDeviceById("fixture")!;
  const policyEvaluation = evaluatePolicy("C", device, [], []);
  const run: PlaybookRun = {
    id, deviceId: device.id, playbookId: "test", family: "gitlab-upgrade", name: "Test", actionClass: "C",
    policyEvaluation: { ...policyEvaluation, decision: "REQUIRE_APPROVAL" }, status: "pending_approval",
    evidence: { logs: [] }, createdAt: new Date().toISOString(), failureCount: 0,
    steps: [], verificationSteps: [], rollbackSteps: [],
  };
  return { device, run: createApproval(run, device) };
}

it("binds the final receipt to one decision and persists its scope", () => {
  const { device, run } = fixture("once");
  expect(approveAction(run.id, "operator")?.status).toBe("approved");
  const saved = stateStore.getPlaybookRunById(run.id)!;
  expect(saved.evidence.preSnapshot?.approvalScope).toBe(approvalScope(saved, device));
  expect(approvalScope(saved, device)).not.toBe(approvalScope(run, device));
  expect(approveAction(run.id, "second")).toBeUndefined();
  expect(queuePlaybookExecution).toHaveBeenCalledTimes(1);
});

it("reminds once before expiry and never extends the deadline", () => {
  const { run } = fixture("deadline");
  const deadline = Date.parse(run.expiresAt!);
  const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1);
  try {
    expireStale();
    expireStale();
    expect(vi.mocked(enqueueNotificationEvent).mock.calls.filter(([e]) => e.kind === "approval.escalated")).toHaveLength(1);
    clock.mockReturnValue(deadline);
    expect(expireStale()).toBe(1);
    expect(stateStore.getPlaybookRunById(run.id)).toMatchObject({ status: "denied", expiresAt: run.expiresAt });
    expect(approveAction(run.id, "late")).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("rejects edits to an issued request and expires a missing deadline", () => {
  const { run } = fixture("edited");
  stateStore.upsertPlaybookRun({ ...run, expiresAt: "2099-01-01T00:00:00Z" });
  expect(approveAction(run.id, "operator")).toBeUndefined();
  stateStore.upsertPlaybookRun({ ...run, expiresAt: undefined });
  expect(expireStale()).toBe(1);
  expect(stateStore.getPlaybookRunById(run.id)?.status).toBe("denied");
});

it("preserves device policy across stale observations and invalidates approvals on reclassification", async () => {
  const { device, run } = fixture("policy-change");
  expect(device.environmentLabel).toBe("prod");
  const other = { ...device, id: "env", ip: "192.0.2.2", siteId: "west" };
  const saved = await stateStore.upsertDevice(other, { environmentLabel: "dev", autonomyTier: 2 });
  expect(saved.environmentLabel).toBe("dev");
  await expect(stateStore.upsertDevice({ ...other, siteId: undefined, name: "Unscoped" })).rejects.toThrow(/different site/);
  const refreshed = await stateStore.upsertDevice({ ...other, name: "Observed" });
  expect(refreshed).toMatchObject({ environmentLabel: "dev", autonomyTier: 2, siteId: "west", name: "Observed" });
  expect(stateStore.getDeviceById(other.id)).toMatchObject({ environmentLabel: "dev", autonomyTier: 2 });
  expect(approvalScope(run, device)).not.toBe(approvalScope(run, { ...device, environmentLabel: "dev" }));
  expect(() => getDb().exec("UPDATE devices SET environmentLabel = 'oops' WHERE id = 'env'")).toThrow();
});

it("links the decision, queued execution and durable evidence to one request", () => {
  const { run } = fixture("trace");
  const requestId = "ee04f971-13c0-42a3-9386-1e99d3f49ea3";
  expect(approveAction(run.id, "operator", requestId)?.evidence.requestId).toBe(requestId);
  expect(stateStore.getPlaybookRunById(run.id)?.evidence.requestId).toBe(requestId);
  expect(vi.mocked(queuePlaybookExecution).mock.calls.at(-1)?.[0].evidence.requestId).toBe(requestId);
  expect(stateStore.getAuditEventsPage({ kind: "approval" }).events.some(e => e.context.requestId === requestId)).toBe(true);
});

it("rejects a decision if another operator denied it before the write", () => {
  const { run } = fixture("racing-decision");
  const pending = stateStore.getPlaybookRunById(run.id)!;
  const before = vi.mocked(queuePlaybookExecution).mock.calls.length;
  expect(approveAction(run.id, "   ")).toBeUndefined();
  expect(stateStore.transitionPendingApproval(pending, {
    ...pending, status: "denied", deniedBy: "reviewer",
  })).toBe(true);
  expect(stateStore.transitionPendingApproval(pending, {
    ...pending, status: "approved", approvedBy: "other",
  })).toBe(false);
  expect(approveAction(run.id, "other")).toBeUndefined();
  expect(stateStore.getPlaybookRunById(run.id)?.status).toBe("denied");
  expect(queuePlaybookExecution).toHaveBeenCalledTimes(before);
});
