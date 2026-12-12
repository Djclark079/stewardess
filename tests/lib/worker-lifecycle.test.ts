import { afterAll, expect, it, vi } from "vitest";
import { getDb, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { startConfiguredWorkers } from "@/lib/agent/startup";
import { executeQueuedPlaybookRun } from "@/lib/playbooks/orchestrator";
import type { Device, PlaybookRun } from "@/lib/state/types";

const fixture = vi.hoisted(() => ({
  unlocked: false, start: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit, getDbPath: () => "package.json" };
});
vi.mock("@/lib/agent/loop", () => ({ ensureStewardLoop: fixture.start }));
vi.mock("@/lib/security/vault", () => ({
  vault: { isInitialized: () => true, ensureUnlocked: () => fixture.unlocked },
}));
vi.mock("@/lib/playbooks/runtime", () => ({ executePlaybook: fixture.dispatch }));

afterAll(() => {
  getDb().close();
  getAuditDb().close();
});

it("requires opt-in, an active Owner and an unlocked vault before starting", async () => {
  const settings = stateStore.getRuntimeSettings();
  expect(settings.startWorkersOnBoot).toBe(false);
  expect(await startConfiguredWorkers()).toBe("on-demand");
  stateStore.setRuntimeSettings({ ...settings, startWorkersOnBoot: true });
  expect(await startConfiguredWorkers()).toBe("no-owner");
  getDb().prepare(`INSERT INTO auth_users
    (id, username, displayName, role, provider, disabled, createdAt, updatedAt)
    VALUES ('fixture', 'fixture', 'fixture', 'Owner', 'local', 0, datetime('now'), datetime('now'))`).run();
  expect(await startConfiguredWorkers()).toBe("locked");
  expect(fixture.start).not.toHaveBeenCalled();
  fixture.unlocked = true;
  expect(await startConfiguredWorkers()).toBe("started");
  expect(fixture.start).toHaveBeenCalledOnce();
  expect(stateStore.getRuntimeSettings().discoveryEnabled).toBe(false);
});

it("prevents a second lease holder and duplicate job claims", () => {
  const claim = (id: string) => stateStore.tryAcquireRuntimeLease("test", id, 60_000).acquired;
  expect(claim("one")).toBe(true);
  expect(claim("two")).toBe(false);
  expect(stateStore.releaseRuntimeLease("test", "two")).toBe(false);
  expect(stateStore.releaseRuntimeLease("test", "one")).toBe(true);
  expect(claim("two")).toBe(true);
  stateStore.enqueueDurableJob("test", { value: 1 }, "one");
  stateStore.enqueueDurableJob("test", { value: 1 }, "one");
  expect(stateStore.claimDurableJobs()).toHaveLength(1);
  expect(stateStore.claimDurableJobs()).toHaveLength(0);
});

it("records dispatch before transport and rejects replay after completion", async () => {
  getDb().prepare(`INSERT INTO playbook_runs
    (id, playbookId, family, name, deviceId, actionClass, status, evidence, createdAt, updatedAt)
    VALUES ('test','test','test','test','dev','B','approved','{"logs":[]}',datetime('now'),datetime('now'))`).run();
  const device = vi.spyOn(stateStore, "getDeviceById").mockReturnValue({ id: "dev", name: "fixture" } as Device);
  try {
    const job = { playbookRunId: "test", deviceId: "dev" };
    fixture.dispatch.mockImplementation(async (run: PlaybookRun) => {
      expect(stateStore.getPlaybookRunById("test")?.status).toBe("preflight");
      return { ...run, status: "completed" };
    });
    expect((await executeQueuedPlaybookRun(job)).status).toBe("completed");
    expect((await executeQueuedPlaybookRun(job)).status).toBe("skipped");
    expect(fixture.dispatch).toHaveBeenCalledOnce();
  } finally { device.mockRestore(); }
});
