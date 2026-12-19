import { llmHealthController } from "@/lib/llm/health";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { permissionForApiRoute, roleHasPermission } from "@/lib/auth/rbac";
import { GET as health } from "@/app/api/health/route";
import { GET as ready } from "@/app/api/ready/route";
import { POST as run } from "@/app/api/agent/run/route";

const fixture = vi.hoisted(() => ({
  boot: false, leases: [] as { name: string; expiresAt: string }[],
  authorized: false, unlocked: false, stalled: 0, overdue: 0,
  start: vi.fn(), schedule: vi.fn(), query: vi.fn(),
}));
vi.mock("@/lib/auth/guard", () => ({
  getAuthContext: () => ({ authorized: fixture.authorized, status: 401 }),
  isAuthorized: () => fixture.authorized,
}));
vi.mock("@/lib/state/db", () => {
  const connect = () => ({ prepare: () => ({ get: fixture.query }) });
  return { getDb: connect, getAuditDb: connect };
});
vi.mock("@/lib/security/vault", () => ({
  vault: { isInitialized: () => true, ensureUnlocked: () => fixture.unlocked },
}));
vi.mock("@/lib/state/store", () => ({
  stateStore: {
    backupPolicy: () => undefined,
    getRuntimeSettings: () => ({ discoveryEnabled: false, startWorkersOnBoot: fixture.boot }),
    getControlPlaneHealth: () => ({ summary: { overduePending: fixture.overdue, longRunningProcessing: fixture.stalled }, leases: fixture.leases }),
  },
}));
vi.mock("@/lib/agent/loop", () => ({
  ensureStewardLoop: fixture.start, requestScannerCycle: fixture.schedule, isStewardCycleRunning: () => false,
}));

it.each([
  ["GET", "/api/ready"], ["POST", "/api/providers/models"],
  ["GET", "/api/devices/fixture/credentials"], ["POST", "/api/devices/fixture/remote-terminal"],
])("reserves %s %s for administrators", (verb, path) => {
  const permission = permissionForApiRoute(path, verb);
  expect(permission).toBe("admin");
  if (permission === "public") throw Error("Public route");
  expect(roleHasPermission("Operator", permission)).toBe(false);
  expect(roleHasPermission("Admin", permission)).toBe(true);
});

it("keeps liveness passive and requires authorization before checking databases", async () => {
  fixture.authorized = false;
  fixture.query.mockClear();
  expect(await (await health()).json()).toEqual({ ok: true });
  expect((await ready(new NextRequest("https://example.test/api/ready"))).status).toBe(401);
  expect(fixture.query).not.toHaveBeenCalled();
  expect(fixture.start).not.toHaveBeenCalled();
});

it("reports locked vaults and stalled processing without leaking database errors", async () => {
  fixture.authorized = true;
  fixture.unlocked = false;
  const req = new NextRequest("https://example.test/api/ready");
  expect((await ready(req)).status).toBe(503);
  fixture.unlocked = true;
  fixture.stalled = 1;
  expect((await ready(req)).status).toBe(503);
  fixture.stalled = 0;
  const ok = await ready(req);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ready: true, requestId: ok.headers.get("x-request-id"), discoveryEnabled: false });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    fixture.query.mockImplementationOnce(() => { throw Error("sensitive detail"); });
    const failed = await ready(req);
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("sensitive detail");
    expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive detail");
  } finally { log.mockRestore(); }
});

it("rejects manual discovery before starting the worker when disabled", async () => {
  fixture.authorized = true;
  expect((await run(new NextRequest("https://example.test/api/agent/run", { method: "POST" }))).status).toBe(403);
  expect(fixture.start).not.toHaveBeenCalled();
  expect(fixture.schedule).not.toHaveBeenCalled();
});

it("requires a current leader lease when boot workers are requested", async () => {
  fixture.authorized = fixture.unlocked = fixture.boot = true;
  const req = new NextRequest("https://example.test/api/ready");
  const lease = { name: "control-plane.leader", expiresAt: new Date(0).toISOString() };
  fixture.leases = [lease];
  expect((await ready(req)).status).toBe(503);
  lease.expiresAt = new Date(Date.now() + 60000).toISOString();
  expect(await (await ready(req)).json()).toMatchObject({ ready: true, workers: "active" });
});

it("flags overdue work on an active leader while reporting an idle on-demand queue separately", async () => {
  const req = new NextRequest("https://example.test/api/ready");
  fixture.authorized = fixture.unlocked = true;
  fixture.boot = false;
  fixture.overdue = 1;
  fixture.leases = [];
  try {
    expect(await (await ready(req)).json()).toMatchObject({ ready: true, queue: { overduePending: 1 } });
    fixture.leases = [{ name: "control-plane.leader", expiresAt: new Date(Date.now() + 60000).toISOString() }];
    const stalled = await ready(req);
    expect(stalled.status).toBe(503);
    expect(await stalled.json()).toMatchObject({ reasons: ["queue-overdue"] });
  } finally { fixture.overdue = 0; fixture.leases = []; }
});

it("reports only observed provider states and keeps monitoring ready during an outage", async () => {
  fixture.authorized = fixture.unlocked = true;
  fixture.boot = false;
  fixture.stalled = fixture.overdue = 0;
  const req = new NextRequest("https://example.test/api/ready");
  const name = "sensitive-provider-label";
  llmHealthController.getState(name);
  expect(await (await ready(req)).json()).toMatchObject({
    providers: { observed: 0, latestObservation: null }, backups: { status: "disabled" },
  });
  for (let i = 0; i < 5; i++) llmHealthController.reportFailure(name);
  const result = await (await ready(req)).json();
  expect(result).toMatchObject({ ready: true, providers: { observed: 1, counts: { UNAVAILABLE: 1 } } });
  expect(JSON.stringify(result)).not.toContain(name);
  llmHealthController.reportSuccess(name);
  expect(llmHealthController.summary().counts).toMatchObject({ AVAILABLE: 1, UNAVAILABLE: 0 });
});

it("separates notification destination administration from delivery audit access", () => {
  for (const method of ["GET", "HEAD", "POST", "PATCH", "DELETE"]) {
    for (const path of ["/api/notifications/channels", "/api/notifications/channels/fixture"]) {
      expect(permissionForApiRoute(path, method)).toBe("admin");
    }
  }
  const access = permissionForApiRoute("/api/notifications/deliveries", "GET");
  expect(access).toBe("audit");
  if (access === "public") throw Error("Unexpected public access");
  expect(roleHasPermission("Auditor", access)).toBe(true);
  expect(roleHasPermission("Operator", access)).toBe(false);
  expect(roleHasPermission("ReadOnly", access)).toBe(false);
});
