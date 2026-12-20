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

it("rejects stale acknowledgements, retries and key removal after leadership changes", () => {
  const lane = { kinds: ["fixture.handover"] };
  const enqueue = () => stateStore.enqueueDurableJob(lane.kinds[0], {}, "handover-key");
  enqueue();
  const [first] = stateStore.claimDurableJobs(1, lane);
  expect(first.attempts).toBe(1);
  expect(stateStore.ownsDurableJob(first)).toBe(true);
  expect(stateStore.requeueProcessingDurableJobs(lane)).toBe(1);
  expect(stateStore.ownsDurableJob(first)).toBe(false);
  expect(stateStore.completeDurableJob(first)).toBe(false);
  const [second] = stateStore.claimDurableJobs(1, lane);
  expect(second.attempts).toBe(2);
  expect(stateStore.completeDurableJob(first, { clearIdempotencyKey: true })).toBe(false);
  expect(stateStore.failDurableJob(first, "late failure")).toBe(false);
  expect(stateStore.ownsDurableJob(second)).toBe(true);
  enqueue();
  expect(stateStore.claimDurableJobs(1, lane)).toHaveLength(0);
  expect(stateStore.completeDurableJob(second, { clearIdempotencyKey: true })).toBe(true);
  expect(stateStore.failDurableJob(second, "duplicate failure")).toBe(false);
  enqueue();
  const [third] = stateStore.claimDurableJobs(1, lane);
  expect(third.id).not.toBe(second.id);
  expect(stateStore.failDurableJob(third, "retry")).toBe(true);
  expect(stateStore.completeDurableJob(third)).toBe(false);
});

it("measures lateness from the scheduled time and reads leases without deleting them", () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  stateStore.tryAcquireRuntimeLease("expired-fixture", "tester", 10000);
  getDb().exec("UPDATE runtime_leases SET expiresAt='2000-01-01T00:00:00.000Z' WHERE name='expired-fixture'");
  stateStore.enqueueDurableJob("fixture", {}, "late", new Date(now - 310000).toISOString());
  stateStore.enqueueDurableJob("fixture", {}, "future", new Date(now + 600000).toISOString());
  const health = stateStore.getControlPlaneHealth();
  expect(health.summary).toMatchObject({ overduePending: 1, oldestPendingDelayMs: 310000 });
  expect(health.leases.some(lease => lease.name === "expired-fixture")).toBe(false);
  expect(stateStore.getRuntimeLease("expired-fixture")).not.toBeNull();
});

it("respects lease TTL across process namespaces and fences the old holder", () => {
  vi.useFakeTimers();
  try {
    const name = "fixture.leader";
    const claim = (id: string) => stateStore.tryAcquireRuntimeLease(name, id, 5000, { pid: 99999999 }).acquired;
    expect(claim("old")).toBe(true);
    expect(claim("new")).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(claim("new")).toBe(true);
    expect(stateStore.releaseRuntimeLease(name, "old")).toBe(false);
    expect(stateStore.getRuntimeLease(name)?.holder).toBe("new");
  } finally { vi.useRealTimers(); }
});

it("masks new audit events, their replay copies and older exports without rewriting original events", async () => {
  const marker = "sensitive-fixture";
  await stateStore.addAction({
    actor: "user", kind: "config", message: "password=" + marker,
    context: { traceId: "keep", nested: [{ accessToken: marker, headers: { custom: marker }, stdout: marker }] },
  });
  const db = getAuditDb();
  const event = db.prepare("SELECT * FROM audit_events WHERE context LIKE '%traceId%'").get() as { id: string };
  expect(JSON.stringify(event)).not.toContain(marker);
  const job = db.prepare("SELECT payload FROM durable_jobs WHERE id = ?").get("job:" + event.id);
  expect(JSON.stringify(job)).toContain("keep");
  expect(JSON.stringify(job)).not.toContain(marker);
  db.prepare("UPDATE audit_events SET context = ? WHERE id = ?").run(JSON.stringify({ token: marker }), event.id);
  expect(JSON.stringify(stateStore.getAuditEventsPage())).not.toContain(marker);
  expect(JSON.stringify(db.prepare("SELECT context FROM audit_events WHERE id = ?").get(event.id))).toContain(marker);
});

it("persists the proxy viewer route in versioned system settings", () => {
  const settings = stateStore.getSystemSettings();
  expect(settings.viewerProxyPath).toBe(false);
  stateStore.setSystemSettings({ ...settings, viewerProxyPath: true });
  expect(stateStore.getSystemSettings().viewerProxyPath).toBe(true);
  expect(stateStore.getSettingsHistory("system")[0].payload.viewerProxyPath).toBe(true);
});

it("disables pre-scope discovery until explicit network authorization is stored", () => {
  const settings = stateStore.getRuntimeSettings();
  stateStore.setRuntimeSettings({ ...settings, discoveryEnabled: true, discoveryAllow: [], discoveryInterfaces: [] });
  expect(stateStore.getRuntimeSettings().discoveryEnabled).toBe(false);
  stateStore.setRuntimeSettings({ ...settings, discoveryEnabled: true, discoveryAllow: ["192.0.2.0/24"],
    discoveryExclude: ["192.0.2.44/32"], discoveryInterfaces: ["fixture"] });
  expect(stateStore.getRuntimeSettings()).toMatchObject({ discoveryEnabled: true, discoveryExclude: ["192.0.2.44/32"] });
  stateStore.setRuntimeSettings(settings);
});

it("persists worker verbosity and never emits raw exception or dynamic lane text", async () => {
  const { workerLog } = await import("@/lib/agent/worker-log");
  const prior = stateStore.getRuntimeSettings();
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(prior.workerLogLevel).toBe("warn");
    workerLog("info", "leadership", "lease_acquired");
    expect(info).not.toHaveBeenCalled();
    stateStore.setRuntimeSettings({ ...prior, workerLogLevel: "info" });
    workerLog("info", "leadership", "lease_acquired");
    expect(info).toHaveBeenCalledOnce();
    workerLog("error", "private-value", "failed", new Error("private-value"));
    expect(JSON.parse(error.mock.calls[0][0])).toEqual({
      level: "error", lane: "background", event: "failed", category: "operation_failed",
    });
  } finally {
    info.mockRestore();
    error.mockRestore();
    stateStore.setRuntimeSettings(prior);
  }
});

it("requires a fresh capture opt-in on upgrade while preserving historical settings", () => {
  const db = getDb();
  const settings = stateStore.getRuntimeSettings();
  expect(settings.enablePacketIntel).toBe(false);
  const old = { ...settings, enablePacketIntel: true };
  const when = new Date().toISOString();
  db.prepare(`INSERT INTO settings_history(id,domain,version,effectiveFrom,payload,actor,createdAt)
    SELECT 'legacy-capture','runtime',coalesce(max(version),0)+1,?,?,'steward',?
    FROM settings_history WHERE domain='runtime'`).run(when, JSON.stringify(old), when);
  expect(stateStore.getRuntimeSettings().enablePacketIntel).toBe(false);
  expect(stateStore.getRuntimeSettings(when).enablePacketIntel).toBe(true);
  stateStore.setRuntimeSettings(old);
  expect(stateStore.getRuntimeSettings().enablePacketIntel).toBe(true);
  stateStore.setRuntimeSettings(settings);
  expect(stateStore.getRuntimeSettings().enablePacketIntel).toBe(false);
});

it("propagates request IDs through child jobs and audit records without mixing concurrent claims", async () => {
  const { withJobTrace, tracedAction, traceOutcome } = await import("@/lib/runtime/job-trace");
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const refs = [crypto.randomUUID(), crypto.randomUUID()];
  for (const requestId of refs) {
    stateStore.enqueueDurableJob("parent", { requestId, other: "private" }, requestId);
  }
  const parents = stateStore.claimDurableJobs(2, { kinds: ["parent"] });
  await Promise.all(parents.map(job => withJobTrace(job, async () => {
    await Promise.resolve();
    stateStore.enqueueDurableJob("child", {}, job.id);
    await stateStore.addAction({ actor: "steward", kind: "discover", message: "trace fixture", context: {} });
    traceOutcome("completed", () => "info");
  })));
  expect(tracedAction({})).toEqual({});
  const children = stateStore.claimDurableJobs(2, { kinds: ["child"] });
  expect(children.map(j => j.payload.requestId).sort()).toEqual([...refs].sort());
  for (const parent of parents) {
    const row = getAuditDb().prepare("SELECT context FROM audit_events WHERE message = ? AND json_extract(context, '$.jobId') = ?")
      .get("trace fixture", parent.id) as { context: string };
    expect(JSON.parse(row.context)).toMatchObject({ requestId: parent.payload.requestId, attempt: 1 });
  }
  expect(log.mock.calls).toHaveLength(2);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private");
});

it("revokes only the selected legacy credential version without moving its vault reference", () => {
  const at = "2026-01-01T00:00:00Z";
  getDb().exec("INSERT OR IGNORE INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt) VALUES ('lab','test','192.0.2.2','server','online',1,'a','b','c')");
  stateStore.upsertDeviceCredential({ id: "exception", deviceId: "lab", protocol: "mqtt", status: "validated",
    vaultSecretRef: "fixture", scopeJson: { transportMode: "plaintext", legacyUntil: "2099-01-01" },
    createdAt: at, updatedAt: at });
  expect(stateStore.revokeLegacyTransport("other", "exception", at)).toBe(false);
  expect(stateStore.revokeLegacyTransport("lab", "exception", "stale")).toBe(false);
  expect(stateStore.revokeLegacyTransport("lab", "exception", at)).toBe(true);
  const updated = stateStore.getDeviceCredentialById("exception")!;
  expect(updated.scopeJson).toEqual({ transportMode: "disabled" });
  expect(updated.status).toBe("invalid");
  expect(updated.vaultSecretRef).toBe("fixture");
  expect(stateStore.revokeLegacyTransport("lab", "exception", updated.updatedAt)).toBe(false);
});
