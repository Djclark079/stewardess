import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { applyAuditSchemaAndMigrations, applyStateSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { hashApiToken } from "@/lib/auth/token";
import { GET } from "@/app/api/sites/[id]/inventory/route";

let state: Database.Database;
let audit: Database.Database;
vi.mock("@/lib/state/db", async original => ({
  ...await original<typeof import("@/lib/state/db")>(),
  getDb: () => state, getAuditDb: () => audit,
}));

it("keeps 40 sites isolated across an audit outage, a restart and multiple revocation batches", async () => {
  const root = mkdtempSync(join(tmpdir(), "site-rejoin-"));
  const open = () => {
    state = new Database(join(root, "state.db"));
    audit = new Database(join(root, "audit.db"));
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  };
  const token = (n: number) => "st_site_" + String(n).padStart(43, "0");
  const read = (n: number, site = n) => GET(new NextRequest("https://fixture.invalid/api/sites/" + site + "/inventory", {
    headers: { authorization: "Bearer " + token(n) },
  }), { params: Promise.resolve({ id: String(site) }) });
  open();
  try {
    const sites = Array.from({ length: 40 }, (_, i) => i);
    state.transaction(() => {
      for (const n of sites) {
        const id = String(n);
        state.prepare("INSERT INTO sites VALUES (?,?,?,'UTC','a','b')").run(id, id, id);
        state.prepare(`INSERT INTO site_grants VALUES (?,?,'ReadOnly',?,'fixture',
          datetime('now','-1 hour'),datetime('now','+1 hour'),NULL,NULL)`).run(id, id, hashApiToken(token(n)));
        state.prepare(`INSERT INTO devices(id,siteId,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
          VALUES (?,?,?,'192.0.2.10','server','online',1,'a','b','c')`).run(id, id, id);
      }
    })();
    const started = performance.now();
    for (const n of sites) {
      expect(await (await read(n)).json()).toMatchObject({ siteId: String(n), devices: [{ id: String(n) }] });
      expect((await read(n, (n + 1) % sites.length)).status).toBe(404);
    }
    console.info("Synthetic site inventory", { sites: sites.length, elapsedMs: Math.round(performance.now() - started) });
    audit.exec("CREATE TRIGGER offline BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'offline'); END");
    expect((await read(39)).status).toBe(503);
    for (const n of sites.slice(0, 39)) expect(stateStore.revokeSiteGrant(String(n), String(n), "fixture")).toBe(true);
    state.close(); audit.close();
    open();
    audit.exec("DROP TRIGGER offline");
    for (const n of sites.slice(0, 39)) expect((await read(n)).status).toBe(404);
    expect((await read(39)).status).toBe(200);
    const count = () => state.prepare("SELECT count(*) FROM pending_site_revocations").pluck().get();
    expect(count()).toBe(39);
    stateStore.flushSiteRevocations();
    expect(count()).toBe(7);
    stateStore.flushSiteRevocations();
    stateStore.flushSiteRevocations();
    expect(count()).toBe(0);
    expect(audit.prepare("SELECT count(*) FROM audit_events WHERE message='Revoked site access'").pluck().get()).toBe(39);
  } finally {
    state.close(); audit.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("flags resurrected and expired grants on a restored copy until revocation and audit replay", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "site-restore-"));
  const path = join(root, "steward_state.db");
  const inspect = () => spawnSync(process.execPath, ["scripts/check-restored-grants.mjs", root], { encoding: "utf8" });
  state = new Database(":memory:");
  audit = new Database(":memory:");
  try {
    expect(inspect().status).toBe(1);
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
    state.exec(`INSERT INTO sites VALUES ('site','site','site','UTC','a','b');
      INSERT INTO site_grants VALUES
        ('first','site','ReadOnly','private-marker','fixture','2020-01-01','2099-01-01',NULL,NULL),
        ('expired','site','Auditor','other-marker','fixture','2020-01-01','2021-01-01',NULL,NULL)`);
    await state.backup(path);
    expect(stateStore.revokeSiteGrant("site", "first", "fixture")).toBe(true);
    const result = inspect();
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ unrevoked: 2, pendingAudit: 0 });
    expect(result.stdout + result.stderr).not.toContain("private-marker");
    state.close();
    state = new Database(path);
    for (const id of ["first", "expired"]) expect(stateStore.revokeSiteGrant("site", id, "fixture")).toBe(true);
    const pending = inspect();
    expect(pending.status).toBe(2);
    expect(JSON.parse(pending.stdout)).toEqual({ unrevoked: 0, pendingAudit: 2 });
    expect(stateStore.flushSiteRevocations()).toBe(true);
    expect(inspect().status).toBe(0);
  } finally {
    state.close(); audit.close();
    rmSync(root, { recursive: true, force: true });
  }
});
