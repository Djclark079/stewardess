import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getDb, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { enqueueNotificationEvent, processNotificationJobs } from "@/lib/notifications/manager";
import { POST } from "@/app/api/notifications/channels/route";
import { PATCH, DELETE } from "@/app/api/notifications/channels/[id]/route";

const keys = new Map<string, string>();
let authorized = true;
let whileWriting: () => void = () => {};
vi.mock("@/lib/auth/guard", () => ({
  getAuthContext: () => ({ authorized, role: "Admin", user: { id: "operator" } }),
}));
vi.mock("@/lib/security/vault", () => ({ vault: {
  getSecret: async (key: string) => keys.get(key),
  setSecret: async (key: string, value: string) => { keys.set(key, value); whileWriting(); },
  deleteSecret: async (key: string) => { keys.delete(key); },
} }));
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

const request = (method: string, body?: object) => new NextRequest("https://test.invalid/api/notifications/channels", {
  method, body: JSON.stringify(body),
});
let id: string;
const context = () => ({ params: Promise.resolve({ id }) });
const update = (body: object) => PATCH(request("PATCH", body), context());
const current = () => stateStore.getNotificationChannelById(id)!;
beforeEach(async () => {
  authorized = true;
  whileWriting = () => {};
  keys.clear();
  getDb().exec("DROP TRIGGER IF EXISTS offline; DELETE FROM notification_channels");
  const response = await POST(request("POST", {
    name: "Fixture", kind: "webhook", target: "https://fixture.invalid/hidden",
    eventKinds: ["incident.opened"], secret: "initial-sentinel",
  }));
  expect(response.status).toBe(201);
  const data = await response.json();
  expect(JSON.stringify(data)).not.toMatch(/hidden|sentinel/);
  id = data.channel.id;
});

it("keeps the original vault reference after SQLite rejects a replacement or clearing", async () => {
  const prior = current();
  getDb().exec("CREATE TRIGGER offline BEFORE UPDATE ON notification_channels BEGIN SELECT RAISE(ABORT,'offline'); END");
  await expect(update({ secret: "new" })).rejects.toThrow("offline");
  await expect(update({ clearSecret: true })).rejects.toThrow("offline");
  expect(current()).toEqual(prior);
  expect([...keys.values()]).toEqual(["initial-sentinel"]);
});

it("discards staging on concurrent edits and loss of authority", async () => {
  whileWriting = () => { stateStore.upsertNotificationChannel({ ...current(), name: "winner" }); };
  expect((await update({ secret: "new" })).status).toBe(409);
  expect(current().name).toBe("winner");
  whileWriting = () => { authorized = false; };
  expect((await update({ secret: "new" })).status).toBe(403);
  expect([...keys.values()]).toEqual(["initial-sentinel"]);
});

it("retains just the committed credential and attributes the change without secret data", async () => {
  expect((await update({ secret: "new", clearSecret: true })).status).toBe(400);
  expect((await update({ target: "https://other.invalid" })).status).toBe(409);
  const previous = current().vaultSecretRef;
  expect((await update({ secret: "new-sentinel" })).status).toBe(200);
  expect(current().vaultSecretRef).not.toBe(previous);
  expect([...keys.values()]).toEqual(["new-sentinel"]);
  expect((await DELETE(request("DELETE"), context())).status).toBe(200);
  expect(keys.size).toBe(0);
  expect(current()).toBeNull();
  const audit = JSON.stringify(getAuditDb().prepare("SELECT message, context FROM audit_events").all());
  expect(audit).toContain("user:operator");
  expect(audit).not.toMatch(/sentinel|hidden/);
});

it("saves only a vault reference for Discord and locks the destination", async () => {
  const create = (target: string, secret?: string) => POST(request("POST", {
    name: "Alert", kind: "discord", target, secret, eventKinds: ["incident.opened"],
  }));
  const token = "synthetic.discord.bot-secret";
  expect((await create("123456789012345678")).status).toBe(400);
  expect((await create("invalid", token)).status).toBe(400);
  const res = await create("123456789012345678", token);
  expect(res.status).toBe(201);
  const { channel } = await res.json();
  id = channel.id;
  expect(current().kind).toBe("discord");
  expect(keys.get(current().vaultSecretRef!)).toBe(token);
  expect(JSON.stringify([channel, current()])).not.toContain(token);
  expect((await update({ target: "223456789012345678" })).status).toBe(409);
});

it("routes a queued Discord alert through the saved destination and respects disable", async () => {
  await update({ enabled: false });
  const target = "123456789012345678";
  const token = "synthetic.discord.bot-secret";
  const response = await POST(request("POST", {
    name: "Ops", kind: "discord", target, secret: token, eventKinds: ["incident.opened"],
  }));
  id = (await response.json()).channel.id;
  const send = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () => new Response("{}"));
  vi.stubGlobal("fetch", send);
  try {
    const event = { kind: "incident.opened" as const, title: "Outage", body: "@everyone", eventRef: "1", dedupeKey: "1" };
    expect(await enqueueNotificationEvent(event)).toBe(1);
    expect((await processNotificationJobs()).delivered).toBe(1);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe("https://discord.com/api/v10/channels/" + target + "/messages");
    expect(new Headers(options.headers).get("authorization")).toBe("Bot " + token);
    expect(JSON.parse(String(options.body)).allowed_mentions).toEqual({ parse: [] });
    expect((await update({ enabled: false })).status).toBe(200);
    expect(await enqueueNotificationEvent({ ...event, eventRef: "2", dedupeKey: "2" })).toBe(0);
    expect(send).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});
