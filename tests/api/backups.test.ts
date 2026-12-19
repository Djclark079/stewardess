import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/settings/backups/route";
import { getDb, getAuditDb } from "@/lib/state/db";
import { backupDiagnostics, backupStatus, runDueBackup } from "@/lib/agent/backups";
import { stateStore } from "@/lib/state/store";
import { hashApiToken } from "@/lib/auth/token";

vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit, getDbPath: () => "package.json" };
});
const url = "https://test.invalid/api/settings/backups";
const headers = { authorization: "Bearer backup-fixture" };
const policy = { enabled: true, recipientSha256: "a".repeat(64), intervalHours: 4 };
const save = (version: number, value: object = policy) => POST(new NextRequest(url, {
  method: "POST", headers, body: JSON.stringify({ version, policy: value }),
}));
beforeEach(() => {
  getDb().exec(`DELETE FROM metadata WHERE key LIKE 'auth.%' OR key LIKE 'backups.%';
    DELETE FROM settings_history; DELETE FROM auth_users;
    INSERT INTO auth_users(id,username,displayName,role,provider,disabled,createdAt,updatedAt)
    VALUES ('owner','owner','owner','Owner','local',0,datetime('now'),datetime('now'));`);
  stateStore.setApiTokenHash(hashApiToken("backup-fixture"), { role: "Owner" });
});
afterAll(() => { getDb().close(); getAuditDb().close(); });

it("defaults off and enforces owner access, input validation and version checks", async () => {
  const writer = vi.fn();
  await runDueBackup(writer);
  expect(writer).not.toHaveBeenCalled();
  expect((await GET(new NextRequest(url))).status).toBe(401);
  expect((await save(0, { ...policy, path: "/tmp" })).status).toBe(400);
  expect((await save(0, { ...policy, intervalHours: 0 })).status).toBe(400);
  expect((await save(0)).status).toBe(200);
  expect((await save(0)).status).toBe(409);
  expect(backupStatus(new Date(0).toISOString()).policy.enabled).toBe(false);
  getDb().exec("UPDATE metadata SET value='Admin' WHERE key='auth.apiTokenRole'");
  expect((await save(1)).status).toBe(403);
  expect(backupStatus().version).toBe(1);
});

it("claims once, backs off after failure and stops after disable", async () => {
  vi.useFakeTimers();
  try {
    await save(0);
    const write = vi.fn().mockRejectedValueOnce(Error("private detail")).mockResolvedValue(undefined);
    await Promise.all([runDueBackup(write), runDueBackup(write)]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(backupStatus().lastRun?.status).toBe("failed");
    expect(JSON.stringify(backupStatus())).not.toContain("private detail");
    await runDueBackup(write);
    expect(write).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15 * 60_000);
    await runDueBackup(write);
    expect(backupStatus().lastRun?.status).toBe("verified");
    vi.advanceTimersByTime(4 * 3600000 - 1);
    await runDueBackup(write);
    expect(write).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await runDueBackup(write);
    expect(write).toHaveBeenCalledTimes(3);
    expect((await save(1, { enabled: false })).status).toBe(200);
    vi.advanceTimersByTime(5 * 3600000);
    await runDueBackup(write);
    expect(write).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("recovers interrupted jobs and ignores a late completion", async () => {
  vi.useFakeTimers();
  try {
    await save(0);
    let finish!: () => void;
    const old = runDueBackup(() => new Promise<void>(resolve => { finish = resolve; }));
    vi.advanceTimersByTime(32 * 60_000);
    await runDueBackup(async () => { throw Error("failure"); });
    const current = backupStatus().lastRun;
    finish();
    await old;
    expect(current?.status).toBe("failed");
    expect(backupStatus().lastRun).toEqual(current);
  } finally { vi.useRealTimers(); }
});

it("separates verification history by policy and detects missed retry deadlines", async () => {
  vi.useFakeTimers();
  try {
    const now = Date.now();
    expect(backupDiagnostics()).toMatchObject({ status: "disabled", nextDueAt: null, overdue: false });
    await save(0);
    expect(backupDiagnostics(now + 60000)).toMatchObject({ status: "pending", overdue: true });
    await runDueBackup(async () => {});
    const due = now + 4 * 3600000;
    expect(backupDiagnostics(due)).toMatchObject({
      status: "verified", currentPolicyVerifiedAt: now, nextDueAt: due, overdue: false,
    });
    expect(backupDiagnostics(due + 60000).overdue).toBe(true);
    vi.advanceTimersByTime(4 * 3600000);
    const fail = async () => { throw Error("private"); };
    await runDueBackup(fail);
    expect(backupDiagnostics()).toMatchObject({
      status: "failed", currentPolicyVerifiedAt: now, nextDueAt: due + 900000, overdue: false,
    });
    await save(1, { ...policy, recipientSha256: "b".repeat(64) });
    await runDueBackup(fail);
    expect(backupDiagnostics(due + 960000)).toMatchObject({
      status: "failed", currentPolicyVerifiedAt: null, lastVerified: now, overdue: true,
    });
    expect(JSON.stringify(backupDiagnostics())).not.toContain("private");
  } finally { vi.useRealTimers(); }
});

it("reports a previous policy's ongoing claim without crediting it to the new policy", async () => {
  vi.useFakeTimers();
  try {
    await save(0);
    let finish!: () => void;
    const started = Date.now();
    const old = runDueBackup(() => new Promise<void>(resolve => { finish = resolve; }));
    await save(1);
    expect(backupDiagnostics()).toMatchObject({
      status: "pending", nextDueAt: started + 31 * 60000, overdue: false,
    });
    finish();
    await old;
    expect(backupDiagnostics()).toMatchObject({ currentPolicyVerifiedAt: null, lastVerified: started });
  } finally { vi.useRealTimers(); }
});
