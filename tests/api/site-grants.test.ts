import { afterAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getDb, getAuditDb, applyStateSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { createAuthSession } from "@/lib/auth/identity";
import { hashApiToken } from "@/lib/auth/token";
import { getAuthContext } from "@/lib/auth/guard";
import { GET, POST, DELETE } from "@/app/api/sites/[id]/grants/route";
import { GET as backlog, POST as retry } from "@/app/api/sites/revocations/route";
import { GET as inventory } from "@/app/api/sites/[id]/inventory/route";
import * as inventoryRoutes from "@/app/api/sites/[id]/inventory/route";
import * as addresses from "@/app/api/sites/[id]/addresses/route";

vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body?: object, token?: string, path = "sites/a/grants") =>
  new NextRequest("https://test.local/api/" + path, {
    method, body: JSON.stringify(body),
    headers: { cookie: "steward_session=synthetic", ...(token ? { authorization: "Bearer " + token } : {}) },
  });
const read = (token: string, site = "a") => inventory(request("GET", undefined, token, "sites/" + site + "/inventory"), context(site));
afterAll(() => { getDb().close(); getAuditDb().close(); });

it("limits delegated inventory by site, role and lifetime even with a global Owner cookie", async () => {
  const db = getDb();
  db.exec(`
    INSERT INTO auth_users(id,username,displayName,role,provider,disabled,createdAt,updatedAt)
    VALUES ('owner','owner','owner','Owner','local',0,datetime('now'),datetime('now'));
    INSERT INTO sites VALUES ('a','a','A','UTC','2026','2026'),('b','b','B','UTC','2026','2026');
    INSERT INTO devices(id,siteId,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt,metadata)
    SELECT id,id,name,'192.0.2.1','server','online',1,'first','last','change','{"private":"sentinel"}'
    FROM sites WHERE id IN ('a','b');
  `);
  createAuthSession({ userId: "owner", tokenHash: hashApiToken("synthetic"), ttlHours: 1 });
  const issue = (role: string, hours = 2) => POST(request("POST", { role, hours }), context("a"));
  expect((await issue("Owner")).status).toBe(400);
  expect((await issue("ReadOnly", 0)).status).toBe(400);
  const result = await issue("ReadOnly");
  expect(result.status).toBe(201);
  const { token, id } = await result.json();
  expect(Object.keys(inventoryRoutes).sort()).toEqual(["GET"]);
  const assertReadOnly = async (credential: string, grantId: string) => {
    // Every request also carries a valid Owner cookie. A site token must never inherit it.
    const scoped = (method: string, path: string, body?: object) =>
      request(method, body, credential, "sites/" + path);
    const site = context("a");
    const changes = () => db.prepare("SELECT total_changes()").pluck().get();
    const before = changes();
    for (const response of [
      await GET(scoped("GET", "a/grants"), site),
      await POST(scoped("POST", "a/grants", { role: "Auditor", hours: 1 }), site),
      await DELETE(scoped("DELETE", "a/grants", { grantId }), site),
      await addresses.GET(scoped("GET", "a/addresses"), site),
      await addresses.POST(scoped("POST", "a/addresses", {
        deviceId: "a", network: "local", address: "2001:db8::1",
      }), site),
      await addresses.DELETE(scoped("DELETE", "a/addresses", { id: grantId }), site),
      await backlog(scoped("GET", "revocations")),
      await retry(scoped("POST", "revocations")),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Not found" });
    }
    expect(changes()).toBe(before);
  };
  await assertReadOnly(token, id);
  applyStateSchemaAndMigrations(db);
  const summary = (site: string) => inventory(request("GET", undefined, token,
    "sites/" + site + "/inventory?view=summary"), context(site));
  expect((await summary("b")).status).toBe(404);
  expect(await (await summary("a")).json()).toEqual({
    siteId: "a", summary: { total: 1, online: 1, offline: 0, staleOrInvalid: 1 },
  });
  const event = getAuditDb().prepare("SELECT context FROM audit_events WHERE message = 'Read delegated site inventory'").get() as { context: string };
  expect(JSON.parse(event.context)).toEqual({ siteId: "a", grantId: id, role: "ReadOnly", view: "summary" });
  expect((await read(token, "b")).status).toBe(404);
  expect((await read(token + "x")).status).toBe(404);
  expect(await (await read(token)).json()).toEqual({ siteId: "a", devices: [
    { id: "a", name: "A", type: "server", status: "online", lastSeenAt: "last" },
  ] });
  for (const path of ["state", "vault", "devices", "sites/a/grants", "audit-events"]) {
    expect(getAuthContext(request("GET", undefined, token, path)).authorized).toBe(false);
  }
  const listing = await (await GET(request("GET"), context("a"))).text();
  expect(listing).not.toContain(token);
  expect(listing).not.toContain(hashApiToken(token));
  expect(JSON.stringify(getAuditDb().prepare("SELECT * FROM audit_events").all())).not.toContain(token);
  expect((await DELETE(request("DELETE", { grantId: id }), context("b"))).status).toBe(404);
  expect((await DELETE(request("DELETE", { grantId: id }), context("a"))).status).toBe(200);
  expect((await read(token)).status).toBe(404);
  const auditor = await (await issue("Auditor")).json();
  await assertReadOnly(auditor.token, auditor.id);
  const both = request("GET", undefined, auditor.token, "sites/a/inventory");
  both.headers.set("x-steward-token", auditor.token);
  expect((await inventory(both, context("a"))).status).toBe(404);
  const settings = stateStore.getAuthSettings();
  stateStore.setAuthSettings({ ...settings, mode: "session" });
  expect((await read(auditor.token)).status).toBe(404);
  expect((await issue("ReadOnly")).status).toBe(400);
  stateStore.setAuthSettings(settings);
  for (const path of ["state/stream", "devices/a", "devices/b", "providers", "approvals", "chat", "vault", "sites/a/grants"]) {
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
      expect(getAuthContext(request(method, undefined, auditor.token, path)).authorized).toBe(false);
    }
  }
  const second = await (await POST(request("POST", { role: "ReadOnly", hours: 1 }, undefined,
    "sites/b/grants"), context("b"))).json();
  const original = stateStore.addAction.bind(stateStore);
  // A disconnected audit sink can recover after membership has changed.
  for (const summaryOnly of [true, false]) {
    const delayed = vi.spyOn(stateStore, "addAction").mockImplementationOnce(async action => {
      db.exec("UPDATE devices SET siteId='b' WHERE id='a'");
      return original(action);
    });
    try {
      const response = await (summaryOnly ? inventory(request("GET", undefined, auditor.token, "sites/a/inventory?view=summary"), context("a")) : read(auditor.token));
      expect(await response.json()).toEqual(summaryOnly
        ? { siteId: "a", summary: { total: 0, online: 0, offline: 0, staleOrInvalid: 0 } }
        : { siteId: "a", devices: [] });
    } finally {
      delayed.mockRestore();
      db.exec("UPDATE devices SET siteId='a' WHERE id='a'");
    }
  }
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const stalled = vi.spyOn(stateStore, "addAction").mockImplementationOnce(async action => {
    await blocked;
    return original(action);
  });
  try {
    const pending = read(second.token, "b");
    await vi.waitFor(() => expect(stalled).toHaveBeenCalled());
    expect((await read(auditor.token)).status).toBe(200);
    expect((await DELETE(request("DELETE", { grantId: second.id }, undefined,
      "sites/b/grants"), context("b"))).status).toBe(200);
    resume();
    const response = await pending;
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
    expect((await read(second.token, "b")).status).toBe(404);
  } finally {
    resume();
    stalled.mockRestore();
  }
  const audit = getAuditDb();
  audit.exec("CREATE TRIGGER unavailable BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'unavailable'); END");
  const before = db.prepare("SELECT COUNT(*) AS n FROM site_grants").get();
  try {
    const denied = await read(auditor.token);
    expect(denied.status).toBe(503);
    expect(await denied.json()).toEqual({ error: "Audit unavailable" });
    await expect(issue("Auditor")).rejects.toThrow("unavailable");
    expect(db.prepare("SELECT COUNT(*) AS n FROM site_grants").get()).toEqual(before);
    const pending = await DELETE(request("DELETE", { grantId: auditor.id }), context("a"));
    expect(pending.status).toBe(202);
    const recovery = (method: string, token?: string) => request(method, undefined, token, "sites/revocations");
    expect((await backlog(recovery("GET", auditor.token))).status).toBe(404);
    expect((await retry(recovery("POST", auditor.token))).status).toBe(404);
    expect((await retry(recovery("POST"))).status).toBe(503);
    const status = await backlog(recovery("GET"));
    expect(status.headers.get("cache-control")).toContain("no-store");
    expect(await status.json()).toEqual({ pending: 1, oldestPendingAt: expect.any(String) });
    expect(await pending.json()).toEqual({ revoked: true, auditPending: true });
    expect((await read(auditor.token)).status).toBe(404);
  } finally { audit.exec("DROP TRIGGER unavailable"); }
  const saved = db.prepare("SELECT * FROM pending_site_revocations WHERE grantId = ?").get(auditor.id) as { eventId: string };
  expect(saved).toMatchObject({ siteId: "a", revokedBy: "user:owner" });
  applyStateSchemaAndMigrations(db);
  expect((await DELETE(request("DELETE", { grantId: auditor.id }), context("b"))).status).toBe(404);
  expect((await DELETE(request("DELETE", { grantId: auditor.id }), context("a"))).status).toBe(200);
  // Simulate a crash after the audit commit and before acknowledging the pending row.
  db.prepare("INSERT INTO pending_site_revocations VALUES (@eventId,@grantId,@siteId,@revokedAt,@revokedBy)").run(saved);
  expect(await (await retry(request("POST", undefined, undefined, "sites/revocations"))).json())
    .toEqual({ pending: 0, oldestPendingAt: null });
  const records = audit.prepare("SELECT context FROM audit_events WHERE id = ?").all(saved.eventId) as { context: string }[];
  expect(records).toHaveLength(1);
  expect(JSON.parse(records[0].context)).toEqual(saved);
  expect(db.prepare("SELECT 1 FROM pending_site_revocations").get()).toBeUndefined();
  const active = await (await issue("Auditor")).json();
  expect(await (await read(active.token)).json()).toMatchObject({ devices: [{ autonomyTier: 1, lastChangedAt: "change" }] });
  db.prepare("UPDATE site_grants SET expiresAt = '2000-01-01' WHERE id = ?").run(active.id);
  expect((await read(active.token)).status).toBe(404);
  db.exec(`
    WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<33)
    INSERT INTO pending_site_revocations
    SELECT 'event-'||n,'grant-'||n,'a','2026','owner' FROM sequence;
  `);
  db.exec("DELETE FROM sites WHERE id = 'a'");
  const batch = () => retry(request("POST", undefined, undefined, "sites/revocations"));
  const more = await batch();
  expect(more.status).toBe(202);
  expect(await more.json()).toMatchObject({ pending: 1 });
  expect((await batch()).status).toBe(200);
  expect(db.prepare("SELECT count(*) AS n FROM site_grants WHERE siteId='a'").get()).toEqual({ n: 0 });
  expect((await read(second.token, "b")).status).toBe(404);
});

it("preserves a delayed revocation at the retention boundary and rejects conflicting acknowledgements", () => {
  const audit = getAuditDb();
  const db = getDb();
  audit.exec(`
    WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<20000)
    INSERT INTO audit_events(id,at,actor,kind,message,createdAt)
    SELECT 'recent-'||n,'2026','user','config','recent','2026' FROM sequence;
  `);
  db.exec("INSERT INTO pending_site_revocations VALUES ('delayed','missing','deleted','2000','owner')");
  expect(stateStore.flushSiteRevocations()).toBe(true);
  expect(audit.prepare("SELECT COUNT(*) AS n FROM audit_events").get()).toEqual({ n: 20000 });
  expect(audit.prepare("SELECT at FROM audit_events WHERE id='delayed'").get()).toEqual({ at: "2000" });
  db.exec("INSERT INTO pending_site_revocations VALUES ('delayed','other','deleted','2000','owner')");
  expect(stateStore.flushSiteRevocations()).toBe(false);
  expect(db.prepare("SELECT grantId FROM pending_site_revocations").get()).toEqual({ grantId: "other" });
});
