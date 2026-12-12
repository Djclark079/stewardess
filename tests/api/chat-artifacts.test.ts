import { afterAll, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/chat/artifacts/route";
import { getDb, getDataDir } from "@/lib/state/db";
import { saveChatImage } from "@/lib/chat/artifacts";
import { applyPromptFirewall, redactPreview } from "@/lib/llm/prompt-firewall";

const auth = vi.hoisted(() => ({ authorized: true, role: "Operator", user: { id: "one" } }));
vi.mock("@/lib/auth/guard", () => ({ getAuthContext: () => auth }));
vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  const root = mkdtempSync(join(tmpdir(), "chat-test-"));
  return { ...db, getDb: () => state, getDataDir: () => root };
});
afterAll(() => {
  getDb().close();
  rmSync(getDataDir(), { recursive: true });
});
const png = Buffer.from("89504e470d0a1a0a", "hex");
const read = (name: string) => GET(new NextRequest("http://localhost/api/chat/artifacts?path=" + encodeURIComponent(name)));

it("binds screenshots to the creator and removes them with their chat", async () => {
  getDb().exec("INSERT INTO chat_sessions(id,title,createdAt,updatedAt) VALUES ('a','test','1','1')");
  const scope = { principal: "user:one", sessionId: "a" };
  expect(saveChatImage(scope, "AAAA")).toBeUndefined();
  const id = saveChatImage(scope, png.toString("base64"))!;
  expect(id).toHaveLength(36);
  auth.user.id = "two";
  expect((await read(id)).status).toBe(404);
  auth.user.id = "one";
  const image = await read(id);
  expect(image.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
  getDb().exec("DELETE FROM chat_sessions");
  expect((await read(id)).status).toBe(404);
});

it("limits legacy images to Owners and rejects linked files", async () => {
  const dir = "artifacts/browser-browse";
  mkdirSync(join(getDataDir(), dir), { recursive: true });
  const name = (i: number) => dir + "/" + i + "-" + "a".repeat(36) + ".png";
  const file = (i: number) => join(getDataDir(), name(i));
  writeFileSync(file(1), png);
  auth.role = "Operator";
  expect((await read(name(1))).status).toBe(404);
  auth.role = "Owner";
  expect((await read(name(1))).status).toBe(200);
  symlinkSync(file(1), file(2));
  expect((await read(name(2))).status).toBe(404);
  linkSync(file(1), file(3));
  expect((await read(name(3))).status).toBe(404);
});

it("masks structured and free-form credentials before preview truncation", () => {
  const raw = ['{"password":"hidden phrase"}', 'https://user:hidden@example.test/?token=hidden',
    'Authorization: Bearer hidden', 'Cookie: a=hidden; b=hidden', '-----BEGIN PRIVATE KEY-----', 'hidden'].join("\n");
  expect(applyPromptFirewall(raw).sanitized).not.toContain("hidden");
  expect(JSON.stringify({ raw, nested: { apiKey: "hidden", screenshotBase64: "hidden" } }, redactPreview))
    .not.toContain("hidden");
});
