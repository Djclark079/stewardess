import { stateStore } from "@/lib/state/store";
import { afterAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getDb, getAuditDb, applyStateSchemaAndMigrations } from "@/lib/state/db";
import { GET, POST, DELETE } from "@/app/api/sites/[id]/addresses/route";

let role = "Owner";
vi.mock("@/lib/auth/guard", () => ({ getAuthContext: () => ({ role, authorized: true, user: { id: "user" } }) }));
vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});
afterAll(() => { getDb().close(); getAuditDb().close(); });

it("binds dual-stack inventory to stable site, network and device identities", async () => {
  const db = getDb();
  db.exec(`
    INSERT INTO sites VALUES ('a','a','A','UTC','2026','2026'),('b','b','B','UTC','2026','2026');
    INSERT INTO devices(id,siteId,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
    SELECT id,id,name,'192.0.2.1','server','online',1,'first','last','change' FROM sites WHERE id IN ('a','b');
  `);
  function call(id: string, method: string, body?: object) {
    const req = new NextRequest("https://test.invalid/api/sites/" + id + "/addresses", { method, body: JSON.stringify(body) });
    return (method === "GET" ? GET : method === "POST" ? POST : DELETE)(req, { params: Promise.resolve({ id }) });
  }
  const first = stateStore.getDeviceById("a")!;
  const runtime = stateStore.getRuntimeSettings();
  const expectOnlyAudit = (count: number) => {
    expect(getAuditDb().prepare("SELECT kind,status,count(*) AS n FROM durable_jobs GROUP BY kind,status").all())
      .toEqual([{ kind: "action_log", status: "completed", n: count }]);
  };
  await expect(stateStore.upsertDevice({ ...first, siteId: "b", name: "Changed" })).rejects.toThrow(/different site/);
  expect(stateStore.getDeviceById("a")?.name).toBe("A");
  const data = { deviceId: "a", network: "overlay", address: "2001:0db8::1" };
  role = "Admin";
  expect((await call("a", "POST", data)).status).toBe(404);
  role = "Owner";
  expect((await call("b", "POST", data)).status).toBe(404);
  for (const extra of [{ discover: true }, { route: "overlay" }, { managementEnabled: true }]) {
    expect((await call("a", "POST", { ...data, ...extra })).status).toBe(400);
  }
  const { id } = await (await call("a", "POST", data)).json();
  applyStateSchemaAndMigrations(db);
  expect((await call("a", "POST", { ...data, address: "2001:db8::1" })).status).toBe(409);
  expect((await call("b", "POST", { ...data, deviceId: "b" })).status).toBe(201);
  expect((await call("a", "POST", { ...data, network: "physical" })).status).toBe(201);
  expect((await call("a", "POST", { ...data, address: "192.0.2.2" })).status).toBe(201);
  expect(stateStore.getDeviceById("a")).toEqual(first);
  expect(stateStore.getRuntimeSettings()).toEqual(runtime);
  expectOnlyAudit(4);
  const query = "deviceId=a&network=overlay&family=6";
  const lookup = (site: string, params = query) => GET(
    new NextRequest("https://test.invalid/api/sites/" + site + "/addresses?" + params),
    { params: Promise.resolve({ id: site }) },
  );
  role = "Admin";
  expect((await lookup("a")).status).toBe(404);
  role = "Owner";
  expect((await lookup("b")).status).toBe(404);
  expect((await lookup("a", query.replace("overlay", "other"))).status).toBe(404);
  for (const bad of ["family=6", query + "&family=4", query + "&extra=1", query + "0"]) {
    expect((await lookup("a", bad)).status).toBe(400);
  }
  expect(await (await lookup("a")).json()).toMatchObject({ addresses: [{ id, family: 6 }] });
  const second = await (await call("a", "POST", { ...data, address: "2001:db8::2" })).json();
  expect((await lookup("a")).status).toBe(409);
  const exact = query + "&addressId=" + id;
  expect(await (await lookup("a", exact)).json()).toMatchObject({ addresses: [{ id }] });
  expect((await lookup("a", exact.replace("overlay", "physical"))).status).toBe(404);
  expect((await call("a", "DELETE", { id: second.id })).status).toBe(200);
  for (const address of ["::ffff:192.0.2.1", "fe80::1%lan", "example.invalid", "::", "2001:db8::/64"]) {
    expect((await call("a", "POST", { ...data, address })).status).toBe(400);
  }
  expect((await call("b", "DELETE", { id })).status).toBe(404);
  expect((await call("a", "DELETE", { id })).status).toBe(200);
  const { addresses } = await (await call("a", "GET")).json();
  expect(addresses).toMatchObject([{ family: 4, deviceId: "a" }, { family: 6, address: "2001:db8::1" }]);
  expect(db.prepare("SELECT ip FROM devices WHERE id='a'").get()).toEqual({ ip: "192.0.2.1" });
  expect(stateStore.getDeviceById("a")).toEqual(first);
  expect(stateStore.getRuntimeSettings()).toEqual(runtime);
  expectOnlyAudit(7);
  getAuditDb().exec("CREATE TRIGGER fail BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'offline'); END");
  await expect(call("a", "POST", data)).rejects.toThrow("offline");
  expect((await (await call("a", "GET")).json()).addresses).toHaveLength(2);
  db.exec("DELETE FROM devices WHERE id='a'");
  expect((await (await call("a", "GET")).json()).addresses).toHaveLength(0);
});
