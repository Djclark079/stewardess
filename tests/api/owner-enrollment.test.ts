import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, expect, it, vi } from "vitest";
import { getDb } from "@/lib/state/db";
import { reserveAuthAttempt } from "@/lib/auth/attempts";
import { createAuthSession, createLocalUser, updateAuthUser } from "@/lib/auth/identity";
import { hashApiToken } from "@/lib/auth/token";
import { getAuthContext } from "@/lib/auth/guard";
import { GET } from "@/app/api/auth/me/route";
import { POST } from "@/app/api/auth/bootstrap/route";

const fixture = vi.hoisted(() => ({ dir: "", mode: "hybrid", tokenHash: null as string | null }));
vi.mock("@/lib/state/db", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(":memory:");
  original.applyStateSchemaAndMigrations(db);
  return { ...original, getDataDir: () => fixture.dir, getDb: () => db };
});
vi.mock("@/lib/state/store", () => ({
  stateStore: {
    getApiTokenHash: () => fixture.tokenHash,
    getApiTokenRecord: () => fixture.tokenHash && ({ hash: fixture.tokenHash, role: "Owner", id: "legacy" }),
    getAuthSettings: () => ({
      mode: fixture.mode, sessionTtlHours: 24, ldap: { enabled: false }, oidc: { enabled: false },
    }),
    addAction: vi.fn(),
  },
}));

fixture.dir = mkdtempSync(path.join(tmpdir(), "steward-enrollment-"));
afterAll(() => {
  getDb().close();
  rmSync(fixture.dir, { recursive: true, force: true });
});

it("requires local proof, creates only one Owner and authenticates the resulting cookie", async () => {
  const state = new NextRequest("https://example.test/api/state");
  expect(getAuthContext(state).authorized).toBe(false);
  const me = await GET(new NextRequest("https://example.test/api/auth/me"));
  expect(await me.json()).toMatchObject({ requiresBootstrap: true, authRequired: true });
  const file = path.join(fixture.dir, "setup-code");
  const code = readFileSync(file, "utf8").trim();
  const enroll = (proof: string, username: string) => POST(new NextRequest("https://example.test/api/auth/bootstrap", {
    method: "POST", body: JSON.stringify({ code: proof, username, password: "test-only-passphrase" }),
  }));
  expect((await enroll("0".repeat(64), "invalid")).status).toBe(403);
  const responses = await Promise.all([enroll(code, "first"), enroll(code, "second")]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  expect(existsSync(file)).toBe(false);
  expect(getAuthContext(state).authorized).toBe(false);
  const cookie = responses.find(response => response.ok)!.headers.get("set-cookie")!;
  expect(cookie).toMatch(/; HttpOnly/i);
  expect(cookie).toMatch(/; Secure/i);
  expect(cookie).toMatch(/; SameSite=Lax/i);
  const signedIn = new NextRequest(state.url, { headers: { cookie: cookie.split(";")[0] } });
  expect(getAuthContext(signedIn)).toMatchObject({ authorized: true, role: "Owner" });
  const user = getAuthContext(signedIn).user!;
  updateAuthUser(user.id, { role: "Admin" });
  expect(getAuthContext(signedIn).authorized).toBe(false);
  updateAuthUser(user.id, { role: "Owner" });
  expect(getAuthContext(signedIn).authorized).toBe(false);
  fixture.mode = "open";
  expect(getAuthContext(state).authorized).toBe(false);
});

it("accepts service credentials in headers only and rejects cross-site mutations", () => {
  const token = "synthetic-service-token";
  fixture.mode = "token";
  fixture.tokenHash = hashApiToken(token);
  try {
    const url = "https://example.test/api/state/stream";
    const headers = { authorization: "Bearer " + token };
    expect(getAuthContext(new NextRequest(url + "?steward_token=" + token)).status).toBe(401);
    expect(getAuthContext(new NextRequest(url, { headers }))).toMatchObject({ authorized: true, source: "token" });
    const update = new NextRequest("https://example.test/api/settings/runtime", {
      method: "POST", headers: { ...headers, "sec-fetch-site": "cross-site" },
    });
    expect(getAuthContext(update)).toMatchObject({ authorized: false, status: 403 });
    fixture.mode = "session";
    expect(getAuthContext(new NextRequest(url, { headers }))).toMatchObject({ authorized: false });
  } finally {
    fixture.mode = "hybrid";
    fixture.tokenHash = null;
  }
});

it("bounds authentication work across normalized accounts and expires reservations", () => {
  const now = Date.now() + 120_000;
  for (let i = 0; i < 8; i++) expect(reserveAuthAttempt("login:Test", now)).toBe(0);
  expect(reserveAuthAttempt("login:test", now + 1000)).toBe(59);
  for (let i = 0; i < 52; i++) expect(reserveAuthAttempt("login:" + i, now)).toBe(0);
  expect(reserveAuthAttempt("login:another", now)).toBe(60);
  expect(reserveAuthAttempt("login:test", now + 60_000)).toBe(0);
  expect(getDb().prepare("SELECT COUNT(*) AS n FROM auth_attempts").get()).toEqual({ n: 2 });
});

it("rejects cross-site enrollment and malformed bodies without changing users", async () => {
  const url = "https://example.test/api/auth/bootstrap";
  expect((await POST(new NextRequest(url, { method: "POST", headers: { "sec-fetch-site": "cross-site" } }))).status).toBe(403);
  expect((await POST(new NextRequest(url, { method: "POST", body: "{" }))).status).toBe(400);
});

it("does not revive invalid sessions or let an invalid service credential inherit a cookie", () => {
  const user = createLocalUser({ username: "session-test", role: "Owner", passwordHash: "fixture" });
  const token = "fixture-session";
  const request = (extra = {}) => new NextRequest("https://example.test/api/state", {
    headers: { cookie: "steward_session=" + token, ...extra },
  });
  for (const deadline of ["invalid", new Date(0).toISOString()]) {
    const session = createAuthSession({ userId: user.id, tokenHash: hashApiToken(token), ttlHours: 1 });
    expect(getAuthContext(request()).authorized).toBe(true);
    expect(getAuthContext(request({ authorization: "Bearer invalid" })).authorized).toBe(false);
    getDb().prepare("UPDATE auth_sessions SET expiresAt=? WHERE id=?").run(deadline, session.id);
    expect(getAuthContext(request()).authorized).toBe(false);
    expect(getDb().prepare("SELECT 1 FROM auth_sessions WHERE id=?").get(session.id)).toBeUndefined();
  }
  createAuthSession({ userId: user.id, tokenHash: hashApiToken(token), ttlHours: 1 });
  updateAuthUser(user.id, { disabled: true });
  updateAuthUser(user.id, { disabled: false });
  expect(getAuthContext(request()).authorized).toBe(false);
});
