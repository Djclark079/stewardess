import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, expect, it, vi } from "vitest";
import { getDb } from "@/lib/state/db";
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
  const signedIn = new NextRequest(state.url, { headers: { cookie: cookie.split(";")[0] } });
  expect(getAuthContext(signedIn)).toMatchObject({ authorized: true, role: "Owner" });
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
