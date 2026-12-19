import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, inject, it, vi } from "vitest";
import { applyStateSchemaAndMigrations, applyAuditSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { routeFinding } from "@/lib/findings/router";
import { enqueueNotificationEvent, processNotificationJobs } from "@/lib/notifications/manager";

declare module "vitest" {
  interface ProvidedContext {
    extendedFleetReplay?: boolean;
    weeklyFleetReplay?: boolean;
  }
}

let state: Database.Database;
let audit: Database.Database;
vi.mock("@/lib/state/db", async original => ({
  ...await original<typeof import("@/lib/state/db")>(),
  getDb: () => state, getAuditDb: () => audit,
}));
const readSecret = vi.hoisted(() => vi.fn());
vi.mock("@/lib/security/vault", () => ({ vault: { getSecret: readSecret } }));

it("keeps evidence and one alert per outage through repeated observations and a restart", async () => {
  const extended = inject("extendedFleetReplay") === true;
  const size = extended ? 200 : 50;
  const cycle = extended ? 1440 : 12;
  const cycles = inject("weeklyFleetReplay") ? 7 : 2;
  const rounds = cycle * cycles;
  const alerts = size * cycles;
  const dir = mkdtempSync(join(tmpdir(), "fleet-replay-"));
  const start = () => {
    state = new Database(join(dir, "state.db"));
    audit = new Database(join(dir, "audit.db"));
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  };
  const send = vi.fn<(target: string, init: RequestInit) => Promise<Response>>(async () => new Response("ok"));
  vi.stubGlobal("fetch", send);
  start();
  try {
    state.exec(`INSERT INTO notification_channels(id,name,kind,target,eventKinds,createdAt,updatedAt)
      VALUES ('fixture','Fixture','webhook','https://fixture.invalid','["incident.opened"]','a','b')`);
    const devices = Array.from({ length: size }, (_, n) => "fixture-" + n);
    for (const id of devices) {
      state.prepare(`INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
        VALUES (?,?,?,'server','online',1,'a','b','c')`).run(id, id, "192.0.2." + (devices.indexOf(id) + 1));
    }
    const timings: number[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    const epoch = Date.now();
    for (let round = 0; round < rounds; round++) {
      if ((round > 0 && round % cycle === 0) || round === 2 || round % cycle === 3) {
        state.close(); audit.close(); start();
      }
      vi.setSystemTime(epoch + (round >= cycle && round % cycle === 1 ? round - 3 : round) * 60_000);
      const then = performance.now();
      let incidents = stateStore.getIncidents();
      for (const deviceId of devices) {
        const down = round % cycle < 6;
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
      expect(incidents).toHaveLength(size);
      expect(incidents.filter(row => row.status === "open")).toHaveLength(round % cycle < 6 ? size : 0);
      if (round === 0) send.mockResolvedValueOnce(new Response("private-sentinel", { status: 503, statusText: "private-sentinel" }));
      const result = await processNotificationJobs(size);
      if (round === 0) {
        expect(result.failed).toBe(1);
        expect(send).toHaveBeenCalledWith("https://fixture.invalid", expect.objectContaining({ redirect: "error" }));
        expect(state.prepare("SELECT lastError FROM notification_deliveries WHERE status='failed'").get())
          .toEqual({ lastError: "Notification receiver returned HTTP 503" });
        expect(result.delivered).toBe(size - 1);
        state.close(); audit.close(); start();
        continue;
      }
      if (round === 1) {
        expect(result.delivered).toBe(1);
        const first = send.mock.calls[0][1];
        const retry = send.mock.calls[size][1];
        expect(new Headers(first.headers).get("Idempotency-Key")).toBeTruthy();
        expect(retry.headers).toEqual(first.headers);
        expect(retry.body).toEqual(first.body);
        continue;
      }
      expect(result.delivered).toBe(round % cycle === 0 ? size : 0);
    }
    expect(send).toHaveBeenCalledTimes(alerts + 1);
    for (const db of [state, audit]) {
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    }
    expect(audit.prepare("SELECT COUNT(*) AS n FROM durable_jobs WHERE kind='notification.deliver' AND status!='completed'").get())
      .toEqual({ n: 0 });
    const retained = Math.min(5000, size * rounds);
    expect(state.prepare("SELECT COUNT(*) AS n FROM finding_occurrences").get()).toEqual({ n: retained });
    expect(state.prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT o.deviceId) AS devices
      FROM finding_occurrences o JOIN device_findings f ON f.id = o.findingId AND f.deviceId = o.deviceId`).get())
      .toEqual({ n: retained, devices: size });
    if (extended) {
      expect(state.prepare(`SELECT MIN(json_extract(evidenceJson, '$.round')) AS firstRound FROM finding_occurrences`).get())
        .toEqual({ firstRound: rounds - retained / size });
    }
    const event = { kind: "incident.opened" as const, eventRef: "x", dedupeKey: "retry", title: "Test", body: "Test" };
    expect(await enqueueNotificationEvent(event)).toBe(1);
    expect(await enqueueNotificationEvent(event)).toBe(0);
    expect(state.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE status='pending'").get()).toEqual({ n: 1 });
    state.exec("DELETE FROM notification_deliveries WHERE status='pending'");
    expect((await processNotificationJobs()).delivered).toBe(1);
    audit.exec("UPDATE durable_jobs SET status='pending' WHERE idempotencyKey LIKE '%:retry'");
    expect((await processNotificationJobs()).delivered).toBe(0);
    expect(send).toHaveBeenCalledTimes(alerts + 2);
    const channel = stateStore.getNotificationChannelById("fixture")!;
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "disabled" })).toBe(1);
    stateStore.upsertNotificationChannel({ ...channel, enabled: false });
    expect((await processNotificationJobs()).failed).toBe(1);
    expect(send).toHaveBeenCalledTimes(alerts + 2);
    expect(state.prepare("SELECT COUNT(*) AS n FROM notification_deliveries WHERE status='delivered'").get()).toEqual({ n: alerts + 1 });
    stateStore.upsertNotificationChannel(channel);
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "moved" })).toBe(1);
    stateStore.upsertNotificationChannel({ ...channel, target: "https://second.invalid" });
    expect((await processNotificationJobs()).failed).toBe(1);
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "legacy" })).toBe(1);
    audit.exec("UPDATE durable_jobs SET payload=json_remove(payload,'$.destinationBinding') WHERE status='pending'");
    expect((await processNotificationJobs()).failed).toBe(1);
    expect(send).toHaveBeenCalledTimes(alerts + 2);
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "ack" })).toBe(1);
    const ack = vi.spyOn(stateStore, "completeDurableJob").mockImplementationOnce(() => { throw Error("lost ack"); });
    try {
      await expect(processNotificationJobs()).rejects.toThrow("lost ack");
    } finally { ack.mockRestore(); }
    stateStore.requeueProcessingDurableJobs({ kinds: ["notification.deliver"] });
    expect(await processNotificationJobs()).toEqual({ claimed: 1, delivered: 0, failed: 0 });
    expect(send).toHaveBeenCalledTimes(alerts + 3);
    stateStore.upsertNotificationChannel({ ...channel, vaultSecretRef: "fake" });
    readSecret.mockImplementationOnce(async () => {
      stateStore.upsertNotificationChannel({ ...channel, enabled: false });
      return "fake";
    });
    expect(await enqueueNotificationEvent({ ...event, dedupeKey: "revoked" })).toBe(1);
    expect((await processNotificationJobs()).failed).toBe(1);
    expect(readSecret).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(alerts + 3);
    stateStore.upsertNotificationChannel(channel);
    const sensitive = {
      ...event, title: "Fixture password=sentinel", body: "See https://fixture.invalid/sentinel token=sentinel",
      metadata: { deviceId: "device", actionClass: "C", extra: "sentinel", headers: { cookie: "sentinel" } },
      dedupeKey: "privacy",
    };
    expect(await enqueueNotificationEvent(sensitive)).toBe(1);
    const job = audit.prepare("SELECT payload FROM durable_jobs WHERE idempotencyKey LIKE '%:privacy'").get();
    expect(JSON.stringify(job)).not.toContain("sentinel");
    expect((await processNotificationJobs()).delivered).toBe(1);
    const payload = JSON.parse(String(send.mock.calls.at(-1)![1].body));
    expect(payload.metadata).toEqual({ deviceId: "device", actionClass: "C" });
    expect(JSON.stringify(payload)).not.toContain("sentinel");
    const saved = stateStore.getNotificationDeliveries(2000).find(row => row.summary.startsWith("Fixture password"))!;
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved)).not.toContain("sentinel");
    const legacy = redactDelivery({ ...saved, lastError: "sentinel", payloadJson: sensitive });
    expect(JSON.stringify(legacy)).not.toContain("sentinel");
    expect(legacy.payloadJson).not.toHaveProperty("body");
    timings.sort((a, b) => a - b);
    console.info("Fleet routing and persistence", {
      size, rounds, alerts, observations: size * rounds, p95Ms: timings[Math.ceil(rounds * 0.95) - 1].toFixed(1),
      maxMs: timings[rounds - 1].toFixed(1),
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    state.close(); audit.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 2_400_000);

it("trims equal timestamps deterministically and rolls back if trimming fails", () => {
  state = new Database(":memory:");
  try {
    applyStateSchemaAndMigrations(state);
    state.exec(`
      INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
        VALUES ('d','One','192.0.2.1','server','online',1,'a','b','c');
      WITH RECURSIVE sequence(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM sequence WHERE i < 5000)
      INSERT INTO finding_occurrences(id,deviceId,dedupeKey,findingType,severity,status,summary,source,observedAt)
        SELECT 'old-' || i,'d','k','availability','info','open','sample','fixture','2026-01-01T00:00:00Z' FROM sequence;
      CREATE TRIGGER fail_trim BEFORE DELETE ON finding_occurrences BEGIN SELECT RAISE(ABORT, 'blocked'); END;
    `);
    const insert = () => stateStore.appendFindingOccurrence({
      id: "latest", deviceId: "d", dedupeKey: "k", findingType: "availability", severity: "info",
      status: "open", summary: "sample", source: "fixture", observedAt: "2026-01-01T00:00:00Z",
      metadataJson: {}, evidenceJson: {},
    });
    expect(insert).toThrow("blocked");
    expect(state.prepare("SELECT id FROM finding_occurrences WHERE id='latest'").get()).toBeUndefined();
    state.exec("DROP TRIGGER fail_trim");
    insert();
    expect(state.prepare("SELECT COUNT(*) AS n FROM finding_occurrences").get()).toEqual({ n: 5000 });
    expect(state.prepare("SELECT id FROM finding_occurrences WHERE id IN ('old-1','latest')").all()).toEqual([{ id: "latest" }]);
  } finally { state.close(); }
});

import { validWebhookTarget } from "@/lib/notifications/manager";

it("requires HTTPS and rejects URL credentials before sending notifications", () => {
  expect(validWebhookTarget("https://fixture.invalid/hook")).toBe(true);
  for (const invalid of ["http://fixture.invalid", "https://user:pass@fixture.invalid", "file:///tmp", "invalid"]) {
    expect(validWebhookTarget(invalid)).toBe(false);
  }
});

import { channelOptions, redactDelivery, redactNotificationChannel } from "@/lib/notifications/manager";

it("limits notification settings by channel before vault access", () => {
  expect(channelOptions("telegram", { messageThreadId: "42", disableNotification: true })).toBeTruthy();
  expect(channelOptions("webhook", { secretHeaderName: "X-API-Key", secretHeaderPrefix: "" })).toBeTruthy();
  for (const config of [{ headers: { Authorization: "private" } }, { secretHeaderName: "Host" },
    { secretHeaderPrefix: "private" }, { messageThreadId: 42 }]) {
    expect(channelOptions("webhook", config)).toBeUndefined();
  }
  expect(channelOptions("telegram", { messageThreadId: "private" })).toBeUndefined();
});

it("hides webhook paths and legacy secrets on channel reads", () => {
  const channel = {
    id: "1", kind: "webhook" as const, name: "Fixture", enabled: true, eventKinds: [],
    createdAt: "a", updatedAt: "b", vaultSecretRef: "private", target: "https://fixture.invalid/private",
    configJson: { headers: { Authorization: "private" } },
  };
  const result = redactNotificationChannel(channel);
  expect(result).toMatchObject({ hasSecret: true, target: "https://fixture.invalid", configJson: {} });
  expect(JSON.stringify(result)).not.toContain("private");
  for (const target of [channel.target + "?key=private", channel.target + "#private", "https://private@fixture.invalid"]) {
    expect(validWebhookTarget(target)).toBe(false);
    expect(redactNotificationChannel({ ...channel, target }).target).toBe("[redacted]");
  }
});

it("keeps unaffected devices quiet through overlapping outages and a disconnected receiver", async () => {
  const root = mkdtempSync(join(tmpdir(), "mixed-fleet-"));
  const open = () => {
    state = new Database(join(root, "state.db"));
    audit = new Database(join(root, "audit.db"));
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  };
  const received = new Map<string, string>();
  const attempts = new Map<string, string>();
  let unavailable = true;
  let changed = false;
  let duplicates = 0;
  vi.stubGlobal("fetch", async (_target: string, init: RequestInit) => {
    const id = new Headers(init.headers).get("Idempotency-Key") ?? "";
    const body = String(init.body);
    if (!id || (attempts.has(id) && attempts.get(id) !== body)) changed = true;
    attempts.set(id, body);
    if (unavailable) return new Response(null, { status: 503 });
    if (received.has(id)) duplicates++;
    received.set(id, JSON.parse(body).metadata.deviceId);
    return new Response("ok");
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  const epoch = Date.now();
  open();
  try {
    state.exec(`INSERT INTO notification_channels(id,name,kind,target,eventKinds,createdAt,updatedAt)
      VALUES ('mixed','Mixed','webhook','https://fixture.invalid','["incident.opened"]','a','b')`);
    const devices = Array.from({ length: 50 }, (_, n) => "mixed-" + n);
    const insert = state.prepare(`INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
      VALUES (?,?,?,'server','online',1,'a','b','c')`);
    devices.forEach((id, n) => insert.run(id, id, "192.0.2." + (n + 1)));
    for (let minute = 0; minute < 60; minute++) {
      vi.setSystemTime(epoch + minute * 60000);
      if ([7, 20, 31].includes(minute)) {
        state.close(); audit.close(); open();
      }
      unavailable = minute < 20;
      const expected = new Set<string>();
      let incidents = stateStore.getIncidents();
      for (const [n, deviceId] of devices.entries()) {
        const down = n < 10 && minute % 30 >= n && minute % 30 < n + 5;
        if (down) expected.add(deviceId);
        incidents = (await routeFinding({
          incidents, source: "fixture",
          finding: {
            deviceId, dedupeKey: "mixed:" + deviceId, findingType: "assurance",
            title: "Availability", summary: down ? "Offline" : "Online",
            severity: down ? "critical" : "info", status: down ? "open" : "resolved", evidenceJson: { minute },
          },
          incident: { title: "Offline", summary: "Unavailable", severity: "critical", notifyOnOpen: true },
        })).incidents;
      }
      await stateStore.setIncidents(incidents);
      const active = stateStore.getIncidents().filter(row => row.status === "open").flatMap(row => row.deviceIds);
      expect(active.sort()).toEqual([...expected].sort());
      await processNotificationJobs(3);
      if (unavailable) expect(received.size).toBe(0);
      if (minute === 29) expect(received.size).toBe(10);
    }
    expect(changed).toBe(false);
    expect(duplicates).toBe(0);
    expect(attempts.size).toBe(20);
    expect([...received.values()].sort()).toEqual(devices.slice(0, 10).flatMap(id => [id, id]).sort());
    expect(audit.prepare("SELECT count(*) FROM durable_jobs WHERE status!='completed'").pluck().get()).toBe(0);
  } finally {
    vi.useRealTimers(); vi.unstubAllGlobals();
    state.close(); audit.close(); rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
