import { POST as send } from "@/app/api/chat/route";
import { GET as list, POST as create } from "@/app/api/chat/sessions/route";
import { GET as read, PATCH as rename, DELETE as remove } from "@/app/api/chat/sessions/[id]/route";
import { POST as cancel } from "@/app/api/chat/cancel/route";
import { registerActiveChatStream, releaseActiveChatStream } from "@/lib/assistant/chat-stream-registry";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { applyStateSchemaAndMigrations, getDb, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { hashApiToken } from "@/lib/auth/token";
import { createAuthSession } from "@/lib/auth/identity";
import { getAuthContext } from "@/lib/auth/guard";
import { artifactPrincipal } from "@/lib/chat/artifacts";
import { GET as streamState } from "@/app/api/state/stream/route";
import { POST as decide } from "@/app/api/approvals/[id]/route";
import { POST } from "@/app/api/settings/auth-token/route";

vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});
const key = "fixture-service-token";
const cookie = "steward_session=synthetic";
const request = (path: string, token: string, method = "GET") => new NextRequest("https://test.local/api/" + path, {
  method, headers: { authorization: "Bearer " + token, cookie },
});
const rotate = (token: string | null, role?: string, expiresAt?: string) => POST(new NextRequest("https://test.local/api/settings/auth-token", {
  method: "POST", headers: { cookie }, body: JSON.stringify({ token, role, expiresAt }),
}));
beforeEach(() => {
  const db = getDb();
  db.exec(`DELETE FROM auth_sessions; DELETE FROM auth_users; DELETE FROM settings_history;
    DELETE FROM metadata WHERE key LIKE 'auth.%';
    INSERT INTO auth_users(id,username,displayName,role,provider,disabled,createdAt,updatedAt)
    VALUES ('owner','owner','owner','Owner','local',0,datetime('now'),datetime('now'));`);
  createAuthSession({ userId: "owner", tokenHash: hashApiToken("synthetic"), ttlHours: 1 });
});
afterAll(() => { getDb().close(); getAuditDb().close(); });

it("preserves old Owner tokens once and fails closed if role metadata disappears", () => {
  const db = getDb();
  db.prepare("INSERT INTO metadata VALUES ('auth.apiTokenHash',?)").run(hashApiToken(key));
  applyStateSchemaAndMigrations(db);
  expect(getAuthContext(request("settings/runtime", key))).toMatchObject({ role: "Owner", serviceId: "legacy" });
  db.exec("DELETE FROM metadata WHERE key = 'auth.apiTokenRole'");
  applyStateSchemaAndMigrations(db);
  expect(getAuthContext(request("settings/runtime", key)).status).toBe(401);
});

it.each([
  ["ReadOnly", 403, 403, 403], ["Auditor", 200, 403, 403], ["Operator", 403, 200, 403],
  ["Admin", 200, 200, 200], ["Owner", 200, 200, 200],
])("applies %s permissions even alongside an Owner cookie", async (role, audit, operate, admin) => {
  expect((await rotate(key, role)).status).toBe(200);
  expect(getAuthContext(request("state", key))).toMatchObject({ role, authorized: true, source: "token" });
  expect(getAuthContext(request("audit-events", key)).status).toBe(audit);
  expect(getAuthContext(request("chat", key, "POST")).status).toBe(operate);
  expect(getAuthContext(request("vault", key)).status).toBe(admin);
  expect(getAuthContext(request("settings/auth-token", key, "POST")).status).toBe(role === "Owner" ? 200 : 403);
});

it("defaults to read-only, rotates identity, revokes and keeps hashes out of settings history", async () => {
  expect((await rotate(key, "unknown")).status).toBe(400);
  expect((await rotate(key)).status).toBe(200);
  expect(stateStore.getAuthSettings().apiTokenRole).toBe("ReadOnly");
  expect((await rotate(key, "Owner")).status).toBe(409);
  expect(() => stateStore.setAuthSettings({ ...stateStore.getAuthSettings(), mode: "token", apiTokenRole: "Owner" })).toThrow();
  const first = getAuthContext(request("state", key));
  expect((await rotate(key + "2", "Operator")).status).toBe(200);
  expect(getAuthContext(request("state", key)).status).toBe(401);
  expect(artifactPrincipal(getAuthContext(request("chat", key + "2")))).not.toEqual(artifactPrincipal(first));
  expect((await rotate(null)).status).toBe(200);
  expect(getAuthContext(request("state", key + "2")).status).toBe(401);
  const history = JSON.stringify(stateStore.getSettingsHistory("auth"));
  expect(history).not.toContain(key);
  expect(history).not.toContain(hashApiToken(key));
});

it("prevents removing the only usable Owner token", async () => {
  await rotate(key, "Owner");
  stateStore.setAuthSettings({ ...stateStore.getAuthSettings(), mode: "token" });
  expect(() => stateStore.setApiTokenHash(null)).toThrow();
  expect(() => stateStore.setApiTokenHash(hashApiToken(key + "2"), { role: "Admin" })).toThrow();
  expect(getAuthContext(request("settings/auth-token", key, "POST")).authorized).toBe(true);
  expect(getDb().prepare("SELECT id FROM auth_sessions").get()).toBeUndefined();
});

it("closes an open state stream after revocation even with an Owner cookie", async () => {
  await rotate(key);
  vi.useFakeTimers();
  try {
    const response = await streamState(request("state/stream", key));
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: patch");
    stateStore.setApiTokenHash(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await reader.read()).done).toBe(true);
  } finally { vi.useRealTimers(); }
});

it("refuses stale service rotations and rejects an invalid new credential", async () => {
  expect((await rotate("invalid token with spaces")).status).toBe(400);
  await rotate(key, "Owner");
  const serviceId = getAuthContext(request("state", key)).serviceId;
  expect(serviceId).toBeTruthy();
  await rotate(key + "-next", "Operator");
  expect(() => stateStore.setApiTokenHash(null, { serviceId })).toThrow("already been replaced");
  expect(getAuthContext(request("state", key + "-next")).role).toBe("Operator");
});

it("requires a session-capable Owner before restricting a legacy token-only installation", () => {
  stateStore.setApiTokenHash(hashApiToken(key), { role: "Owner" });
  getDb().exec("DELETE FROM auth_users");
  expect(() => stateStore.setApiTokenHash(null)).toThrow();
  expect(() => stateStore.setAuthSettings({ ...stateStore.getAuthSettings(), mode: "session" })).toThrow();
  expect(stateStore.getApiTokenRecord()?.role).toBe("Owner");
});

it("records the deciding service identity and refuses a request revoked during body parsing", async () => {
  await rotate(key, "Operator");
  getDb().prepare(`INSERT INTO playbook_runs
    (id, playbookId, family, name, deviceId, actionClass, status, evidence, createdAt, updatedAt, expiresAt)
    VALUES ('review','test','test','test','dev','B','pending_approval','{"logs":[]}',datetime('now'),datetime('now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 hour'))`).run();
  const denial = (token: string) => new NextRequest("https://test.local/api/approvals/review", {
    method: "POST", headers: { authorization: "Bearer " + token, cookie },
    body: JSON.stringify({ action: "deny", reason: "Synthetic review" }),
  });
  const params = Promise.resolve({ id: "review" });
  const stale = denial(key);
  vi.spyOn(stale, "json").mockImplementation(async () => {
    await rotate(key + "-next", "Operator");
    return { action: "deny" };
  });
  expect((await decide(stale, { params })).status).toBe(403);
  expect(stateStore.getPlaybookRunById("review")?.status).toBe("pending_approval");
  expect((await decide(denial(key + "-next"), { params })).status).toBe(200);
  expect(stateStore.getPlaybookRunById("review")?.deniedBy).toBe("service:" + stateStore.getApiTokenRecord()?.id);
  expect((await decide(denial(key + "-next"), { params })).status).toBe(409);
});

it("isolates private chats from other principals, including Owners, and preserves legacy access", async () => {
  const call = (method: string, body?: object, token?: string) => new NextRequest("https://test.local/api/chat/sessions", {
    method, headers: token ? { authorization: "Bearer " + token } : { cookie }, body: JSON.stringify(body),
  });
  const now = new Date().toISOString();
  stateStore.createChatSession({ id: "legacy", title: "Old", createdAt: now, updatedAt: now }, null);
  expect((await rotate(key, "Operator")).status).toBe(200);
  expect((await create(call("POST", { gatewayThreadId: "thread" }, key))).status).toBe(403);
  const result = await create(call("POST", { title: "Private", principal: "user:owner" }, key));
  expect(result.status).toBe(201);
  const { id } = await result.json();
  const params = { params: Promise.resolve({ id }) };
  const deliveryId = crypto.randomUUID();
  stateStore.addChatMessage({ id: "recorded", sessionId: id, role: "user", content: "Recorded", createdAt: now,
    error: false, metadata: { deliveryId } });
  expect(stateStore.addChatMessage({ id: "duplicate", sessionId: id, role: "user", content: "Changed",
    error: false, createdAt: now, metadata: { deliveryId } })).toBe(false);
  expect((await send(call("POST", { sessionId: id, deliveryId, input: "Changed", provider: "custom",
    suppressUserMessage: true }, key))).status).toBe(400);
  const replay = await send(call("POST", { sessionId: id, deliveryId, input: "Recorded", provider: "custom" }, key));
  expect(replay.status).toBe(409);
  expect(stateStore.getChatMessages(id)).toHaveLength(1);
  const controller = new AbortController();
  registerActiveChatStream(id, controller);
  try {
    expect(await (await list(call("GET"))).json()).toMatchObject([{ id: "legacy" }]);
    expect(await (await list(call("GET", undefined, key))).json()).toMatchObject([{ id }]);
    expect((await read(call("GET"), params)).status).toBe(404);
    expect((await rename(call("PATCH", { title: "Changed" }), params)).status).toBe(404);
    expect((await remove(call("DELETE"), params)).status).toBe(404);
    expect((await cancel(call("POST", { sessionId: id }))).status).toBe(404);
    expect((await send(call("POST", { sessionId: id, input: "Synthetic" }))).status).toBe(404);
    expect(controller.signal.aborted).toBe(false);
    expect(await (await read(call("GET", undefined, key), params)).json()).toMatchObject({ title: "Private" });
    await cancel(call("POST", { sessionId: id }, key));
    expect(controller.signal.aborted).toBe(true);
    expect((await rotate(key + "2", "Operator")).status).toBe(200);
    expect((await read(call("GET", undefined, key + "2"), params)).status).toBe(404);
  } finally {
    releaseActiveChatStream(id, controller);
  }
});

it("rejects expired service credentials at the deadline and closes existing streams", async () => {
  vi.useFakeTimers();
  try {
    const expiresAt = new Date(Date.now() + 1000).toISOString();
    expect((await rotate(key, "Owner", expiresAt)).status).toBe(200);
    expect(stateStore.getAuthSettings().apiTokenExpiresAt).toBe(expiresAt);
    expect(() => stateStore.setAuthSettings({ ...stateStore.getAuthSettings(), mode: "token" })).toThrow();
    const reader = (await streamState(request("state/stream", key))).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await vi.advanceTimersByTimeAsync(999);
    expect(getAuthContext(request("state", key)).authorized).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(getAuthContext(request("state", key)).status).toBe(401);
    expect((await reader.read()).done).toBe(true);
    expect(stateStore.getAuthSettings().apiTokenEnabled).toBe(false);
    expect((await rotate(key)).status).toBe(409);
    expect((await rotate(key + "2")).status).toBe(200);
    expect(stateStore.getAuthSettings().apiTokenExpiresAt).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it("preserves the last Owner credential on invalid or unsafe expirations", async () => {
  await rotate(key, "Owner");
  expect((await rotate(key + "2", "Owner", "invalid")).status).toBe(400);
  expect((await rotate(key + "2", "Owner", new Date(0).toISOString())).status).toBe(400);
  stateStore.setAuthSettings({ ...stateStore.getAuthSettings(), mode: "token" });
  expect(() => stateStore.setApiTokenHash(hashApiToken(key + "2"), {
    role: "Owner", expiresAt: new Date(Date.now() + 60000).toISOString(),
  })).toThrow();
  expect(getAuthContext(request("state", key)).authorized).toBe(true);
});

it("returns a server-generated reference on approval errors without echoing client headers", async () => {
  const response = await decide(new NextRequest("https://test.local/api/approvals/fixture", {
    method: "POST", headers: { "X-Request-Id": "untrusted-input" },
  }), { params: Promise.resolve({ id: "fixture" }) });
  expect(response.status).toBe(401);
  expect(response.headers.get("X-Request-Id")).toMatch(/^[a-f0-9-]{36}$/);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

it("rejects mixed site and global credentials in either header order even with an Owner cookie", async () => {
  expect((await rotate(key, "Admin")).status).toBe(200);
  const site = "st_site_" + "a".repeat(43);
  for (const [bearer, custom] of [[site, key], [key, site], [key, key]]) {
    const mixed = request("settings/runtime", bearer);
    mixed.headers.set("x-steward-token", custom);
    expect(getAuthContext(mixed).status).toBe(401);
  }
});
