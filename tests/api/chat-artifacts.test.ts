import { afterAll, expect, it, vi } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/chat/artifacts/route";
import { getDb, getDataDir, getAuditDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { pruneExpiredChatImages, saveChatImage } from "@/lib/chat/artifacts";
import { applyPromptFirewall, redactPreview } from "@/lib/llm/prompt-firewall";

const auth = vi.hoisted(() => ({ authorized: true, role: "Operator", user: { id: "one" } }));
vi.mock("@/lib/auth/guard", () => ({ getAuthContext: () => auth }));
vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  const root = mkdtempSync(join(tmpdir(), "chat-test-"));
  return { ...db, getDb: () => state, getAuditDb: () => audit, getDataDir: () => root };
});
afterAll(() => {
  getDb().close();
  getAuditDb().close();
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

it("stops new captures at zero and denies expired images before physical cleanup", async () => {
  const db = getDb();
  db.exec("INSERT INTO chat_sessions(id,title,createdAt,updatedAt) VALUES ('retention','test','1','1')");
  const scope = { principal: "user:one", sessionId: "retention" };
  const settings = stateStore.getRuntimeSettings();
  expect(settings.chatImageRetentionDays).toBe(30);
  const id = saveChatImage(scope, png.toString("base64"));
  expect(id).toBeTruthy();
  stateStore.setRuntimeSettings({ ...settings, chatImageRetentionDays: 0 });
  expect(saveChatImage(scope, png.toString("base64"))).toBeUndefined();
  expect((await read(id!)).status).toBe(200);
  db.prepare("UPDATE chat_images SET expiresAt = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", id);
  expect((await read(id!)).status).toBe(404);
  expect(pruneExpiredChatImages()).toBe(1);
  expect(pruneExpiredChatImages()).toBe(0);
  stateStore.setRuntimeSettings(settings);
});

it("checks the attributed session on both insert and read", async () => {
  const db = getDb();
  db.exec("INSERT INTO chat_sessions(id,title,principal,createdAt,updatedAt) VALUES ('scope','fixture','user:one','1','1')");
  const scope = { sessionId: "scope", principal: "user:one" };
  expect(saveChatImage({ ...scope, principal: "user:two" }, png.toString("base64"))).toBeUndefined();
  const image = saveChatImage(scope, png.toString("base64"))!;
  expect((await read(image)).status).toBe(200);
  db.exec("UPDATE chat_sessions SET principal='user:two' WHERE id='scope'");
  expect((await read(image)).status).toBe(404);
});

it("writes the same redactions to the audit ledger and its durable replay copy", async () => {
  await stateStore.addAction({
    actor: "user", kind: "config", message: "fixture token=private-marker",
    context: { safe: "keep-evidence", nested: { credential_value: "private-marker", clientAssertion: "private-marker" } },
  });
  const audit = getAuditDb();
  for (const query of ["SELECT message, context FROM audit_events", "SELECT payload FROM durable_jobs WHERE kind='action_log'"]) {
    const rows = JSON.stringify(audit.prepare(query).all());
    expect(rows).toContain("keep-evidence");
    expect(rows).not.toContain("private-marker");
  }
});

vi.mock("@/lib/assistant/context", () => ({ buildAssistantContext: async () => ({}) }));
vi.mock("@/lib/assistant/prompt", () => ({ buildStewardSystemPrompt: () => "fixture" }));
vi.mock("@/lib/llm/providers", () => ({ buildLanguageModel: async () => ({}) }));
vi.mock("@/lib/assistant/tool-skills", () => ({ buildAdapterSkillTools: async () => ({}) }));
vi.mock("@/lib/missions/service", () => ({ buildMissionPromptContext: () => "" }));

const streamFixture = vi.hoisted(() => ({ interrupt: false }));
vi.mock("ai", async original => ({
  ...await original<typeof import("ai")>(),
  streamText: ({ onChunk, onAbort, onFinish }: {
    onChunk: (event: { chunk: unknown }) => void;
    onAbort: () => void;
    onFinish: (event: unknown) => Promise<void>;
  }) => ({
    async consumeStream() {
      const toolName = "fixture_lookup";
      onChunk({ chunk: { type: "tool-input-start", id: "call", toolName } });
      for (const delta of ['{"pass', 'word":"private-marker', '"}']) {
        onChunk({ chunk: { type: "tool-input-delta", id: "call", delta } });
      }
      if (streamFixture.interrupt) return onAbort();
      const call = { toolName, toolCallId: "call", input: { password: "private-marker", deviceId: "safe-device" } };
      onChunk({ chunk: { type: "tool-call", ...call } });
      onChunk({ chunk: { type: "tool-result", ...call, output: { summary: "Checked token=private-marker" } } });
      await onFinish({ text: "Done", finishReason: "stop", response: { messages: [] } });
    },
  }),
}));

it.each([true, false])("keeps partial arguments out of the chat stream and saved history (interrupted=%s)", async interrupt => {
  const { POST } = await import("@/app/api/chat/route");
  streamFixture.interrupt = interrupt;
  const sessionId = "stream-" + interrupt;
  auth.user.id = "one";
  getDb().prepare("INSERT INTO chat_sessions(id,title,principal,createdAt,updatedAt) VALUES (?,'test','user:one','1','1')").run(sessionId);
  const response = await POST(new NextRequest("https://example.test/api/chat", {
    method: "POST", body: JSON.stringify({ sessionId, input: "Check", stream: true, provider: "openai" }),
  }));
  expect(response.status).toBe(200);
  const body = await response.text();
  const history = JSON.stringify(stateStore.getChatMessages(sessionId));
  expect(body).toContain("tool-event");
  for (const copy of [body, history]) {
    expect(copy).toContain("fixture_lookup");
    expect(copy).not.toContain("private-marker");
    if (!interrupt) {
      expect(copy).toContain("safe-device");
      expect(copy).toContain("Checked token=[REDACTED]");
    }
  }
  if (interrupt) expect(history).toContain('"interrupted":true');
});

it("rejects inline credentials before saving or starting a provider stream", async () => {
  const { POST } = await import("@/app/api/chat/route");
  const { containsChatCredential } = await import("@/lib/llm/prompt-firewall");
  expect(containsChatCredential("How do I rotate the device password?")).toBe(false);
  expect(containsChatCredential("password=[REDACTED]")).toBe(false);
  const sessionId = "credential-input";
  getDb().prepare("INSERT INTO chat_sessions(id,title,principal,createdAt,updatedAt) VALUES (?,'test','user:one','1','1')").run(sessionId);
  for (const input of ['{"apiKey":"private-marker"}', "password=private-marker",
    "Authorization: Basic private-marker", "https://admin:private-marker@example.test/"]) {
    const response = await POST(new NextRequest("https://example.test/api/chat", {
      method: "POST", body: JSON.stringify({ sessionId, input, stream: true, provider: "openai" }),
    }));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("private-marker");
  }
  expect(stateStore.getChatMessages(sessionId)).toEqual([]);
});
