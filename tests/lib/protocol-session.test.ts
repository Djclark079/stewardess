import { expect, it, vi } from "vitest";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  return { ...db, getDb: () => state };
});

it("preserves leases and message history on updates without moving authority between targets", () => {
  const db = getDb();
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
        VALUES ('d','Fixture','192.0.2.1','server','online',1,'now','now','now');
      INSERT INTO protocol_sessions(id,deviceId,protocol,adapterId,createdAt,updatedAt)
        VALUES ('s','d','vnc','vnc','now','now');
      INSERT INTO protocol_session_leases(id,sessionId,holder,purpose,mode,status,requestedAt,expiresAt)
        VALUES ('l','s','user:fixture','test','observe','active','now','later');
      INSERT INTO protocol_session_messages(id,sessionId,deviceId,direction,channel,observedAt)
        VALUES ('m','s','d','in','fixture','now');
    `);
    const session = stateStore.getProtocolSessionById("s")!;
    stateStore.upsertProtocolSession({ ...session, activeLeaseId: "l" });
    expect(stateStore.getProtocolSessionById("s")?.activeLeaseId).toBe("l");
    expect(() => stateStore.upsertProtocolSession({ ...session, protocol: "rdp" })).toThrow("identity changed");
    expect(stateStore.getProtocolSessionLeaseById("l")?.status).toBe("active");
    expect(db.prepare("SELECT id FROM protocol_session_messages").get()).toEqual({ id: "m" });
  } finally { db.close(); }
});
