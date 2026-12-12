import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { applyStateSchemaAndMigrations, applyAuditSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { routeFinding } from "@/lib/findings/router";
import { enqueueNotificationEvent, processNotificationJobs } from "@/lib/notifications/manager";

let state: Database.Database;
let audit: Database.Database;
vi.mock("@/lib/state/db", async original => ({
  ...await original<typeof import("@/lib/state/db")>(),
  getDb: () => state, getAuditDb: () => audit,
}));
vi.mock("@/lib/security/vault", () => ({ vault: {} }));

it("keeps evidence and one alert per outage through repeated observations and a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-replay-"));
  const start = () => {
    state = new Database(join(dir, "state.db"));
    audit = new Database(join(dir, "audit.db"));
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  };
  const send = vi.fn(async () => new Response("ok"));
  vi.stubGlobal("fetch", send);
  start();
  try {
    state.exec(`INSERT INTO notification_channels(id,name,kind,target,eventKinds,createdAt,updatedAt)
      VALUES ('fixture','Fixture','webhook','https://fixture.invalid','["incident.opened"]','a','b')`);
    const devices = Array.from({ length: 50 }, (_, n) => "fixture-" + n);
    for (const id of devices) {
      state.prepare(`INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
        VALUES (?,?,?,'server','online',1,'a','b','c')`).run(id, id, "192.0.2." + (devices.indexOf(id) + 1));
    }
    const timings: number[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    const epoch = Date.now();
    for (let round = 0; round < 24; round++) {
      if (round === 12) {
        state.close(); audit.close(); start();
      }
      vi.setSystemTime(epoch + (round === 13 ? 10 : round) * 60_000);
      const then = performance.now();
      let incidents = stateStore.getIncidents();
      for (const deviceId of devices) {
        const down = round < 6 || (round >= 12 && round < 18);
        const result = await routeFinding({
          incidents, source: "fixture",
          finding: {
            deviceId, dedupeKey: "assurance:" + deviceId, findingType: "assurance",
            title: "Availability", summary: down ? "Unreachable" : "Recovered",
            status: down ? "open" : "resolved", severity: down ? "critical" : "info", evidenceJson: { round },
          },
          incident: { title: "Outage", summary: "Offline", severity: "critical", notifyOnOpen: true },
        });
        incidents = result.incidents;
      }
      await stateStore.setIncidents(incidents);
      timings.push(performance.now() - then);
      expect(incidents).toHaveLength(50);
      expect(incidents.filter(row => row.status === "open")).toHaveLength(round % 12 < 6 ? 50 : 0);
      const result = await processNotificationJobs(100);
      expect(result.delivered).toBe(round % 12 === 0 ? 50 : 0);
    }
    expect(send).toHaveBeenCalledTimes(100);
    expect(state.prepare("SELECT COUNT(findingId) AS n FROM finding_occurrences").get()).toEqual({ n: 1200 });
    const event = { kind: "incident.opened" as const, eventRef: "x", dedupeKey: "retry", title: "Test", body: "Test" };
    expect(await enqueueNotificationEvent(event)).toBe(1);
    expect(await enqueueNotificationEvent(event)).toBe(0);
    expect(state.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE status='pending'").get()).toEqual({ n: 1 });
    state.exec("DELETE FROM notification_deliveries WHERE status='pending'");
    expect((await processNotificationJobs()).delivered).toBe(1);
    audit.exec("UPDATE durable_jobs SET status='pending' WHERE idempotencyKey LIKE '%:retry'");
    expect((await processNotificationJobs()).delivered).toBe(0);
    expect(send).toHaveBeenCalledTimes(101);
    const channel = stateStore.getNotificationChannelById("fixture")!;
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "disabled" })).toBe(1);
    stateStore.upsertNotificationChannel({ ...channel, enabled: false });
    expect((await processNotificationJobs()).failed).toBe(1);
    expect(send).toHaveBeenCalledTimes(101);
    expect(state.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE status='delivered'").get()).toEqual({ n: 101 });
    console.info("50-device routing and persistence p95 ms", timings.sort((a, b) => a - b)[22].toFixed(1));
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close(); audit.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
