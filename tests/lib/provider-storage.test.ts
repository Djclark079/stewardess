import { afterAll, expect, it, vi } from "vitest";
import { getDb, getAuditDb, applyStateSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { getProviderConfig } from "@/lib/llm/config";
import Database from "better-sqlite3";
import { ensureDefaults } from "@/lib/state/defaults";
import { defaultProfile } from "@/lib/llm/request-profile";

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

it("preserves compatible provider profiles through schema migration and targeted provider saves", async () => {
  const requestProfile = { ...defaultProfile, reasoning: "low" as const, tools: false };
  await stateStore.setProviderConfig({ provider: "custom", model: "alias", enabled: true, apiKeyVersion: "version", requestProfile });
  applyStateSchemaAndMigrations(getDb());
  expect(await getProviderConfig("custom")).toMatchObject({ requestProfile });
  stateStore.updateProviderConfigs(configs => {
    const provider = configs.find(item => item.provider === "custom")!;
    provider.apiStyle = "responses";
    return configs;
  });
  expect(await getProviderConfig("custom")).toMatchObject({ apiKeyVersion: "version", requestProfile, apiStyle: "responses" });
});

it("preserves unrelated approval history and protocol evidence across routine updates and pruning", () => {
  const db = getDb();
  db.exec(`
    INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
    VALUES ('keep','One','192.0.2.1','server','online',1,'a','b','c'),
           ('prune','Two','192.0.2.2','server','offline',1,'a','b','c');
    INSERT INTO protocol_sessions(id,deviceId,protocol,createdAt,updatedAt) VALUES ('session','keep','test','a','b');
    INSERT INTO protocol_session_messages(id,sessionId,deviceId,direction,channel,payload,observedAt)
    VALUES ('message','session','keep','in','test','evidence','b');
    INSERT INTO playbook_runs(id,playbookId,family,name,deviceId,actionClass,status,createdAt,updatedAt)
    VALUES ('decision','fixture','fixture','test','prune','B','denied','a','b');
    CREATE TRIGGER protect_history BEFORE DELETE ON playbook_runs BEGIN SELECT RAISE(ABORT,'lost history'); END;
    CREATE TRIGGER protect_messages BEFORE DELETE ON protocol_session_messages BEGIN SELECT RAISE(ABORT,'lost evidence'); END;
  `);
  stateStore.updateProviderConfigs(items => items.map(item => ({ ...item, enabled: false })));
  stateStore.updateIncidents(items => items);
  stateStore.updateRecommendations(items => items);
  stateStore.reconcileInventory(current => {
    current.devices = current.devices.filter(device => device.id === "keep");
    current.devices[0].status = "offline";
    return current;
  });
  expect(stateStore.getDeviceById("keep")?.status).toBe("offline");
  expect(stateStore.getDeviceById("prune")).toBeFalsy();
  expect(stateStore.getPlaybookRunById("decision")?.status).toBe("denied");
  expect(db.prepare("SELECT payload FROM protocol_session_messages").get()).toEqual({ payload: "evidence" });
});

it("rolls back a multi-provider change when a later row cannot be written", async () => {
  await stateStore.setProviderConfig({ provider: "custom", model: "before", enabled: true });
  const db = getDb();
  db.exec(`CREATE TRIGGER fail_save BEFORE INSERT ON provider_configs
    WHEN NEW.model = 'fail' BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`);
  try {
    expect(() => stateStore.updateProviderConfigs(() => [
      { provider: "custom", model: "changed", enabled: false },
      { provider: "openai", model: "fail", enabled: true },
    ])).toThrow("fixture failure");
    expect(await getProviderConfig("custom")).toMatchObject({ model: "before", enabled: true });
  } finally {
    db.exec("DROP TRIGGER fail_save");
  }
});

it("retains disabled and non-default provider choices through startup backfill", () => {
  const db = new Database(":memory:");
  try {
    applyStateSchemaAndMigrations(db);
    ensureDefaults(db);
    const active = () => db.prepare("SELECT provider FROM provider_configs WHERE enabled = 1").all();
    expect(active()).toEqual([{ provider: "openai" }]);
    db.exec("UPDATE provider_configs SET enabled=0");
    ensureDefaults(db);
    expect(active()).toEqual([]);
    db.exec("DELETE FROM provider_configs WHERE provider='openai'; UPDATE provider_configs SET enabled=1 WHERE provider='custom'");
    ensureDefaults(db);
    expect(active()).toEqual([{ provider: "custom" }]);
  } finally { db.close(); }
});
