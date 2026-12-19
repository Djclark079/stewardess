import { afterAll, afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { GET as start } from "@/app/api/auth/oidc/start/route";
import { GET as callback } from "@/app/api/auth/oidc/callback/route";
import { getDb } from "@/lib/state/db";
import { fetchOidcDiscovery, oidcCookie, verifyOidcIdToken } from "@/lib/auth/oidc";

const settings = vi.hoisted(() => ({
  mode: "hybrid", oidc: { enabled: true, issuer: "https://id.invalid", clientId: "app", scopes: "openid" },
}));
vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  return { ...db, getDb: () => state };
});
vi.mock("@/lib/auth/settings", () => ({
  getAuthSettingsWithSecretFlags: async () => settings,
  authSnapshot: async () => ({ settings, current: () => true, oidcSecret: "fixture-secret" }),
}));
vi.mock("@/lib/state/store", () => ({ stateStore: { getAuthSettings: () => settings } }));
const issuer = settings.oidc.issuer;
const metadata = {
  issuer, authorization_endpoint: issuer + "/login", token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys",
};
afterEach(() => { vi.unstubAllGlobals(); settings.oidc.clientId = "app"; });
afterAll(() => getDb().close());

it("binds one-time state to the initiating browser, callback and client", async () => {
  const fetcher = vi.fn(async (url: string) => url === metadata.token_endpoint
    ? new Response("fixture-secret", { status: 400 }) : Response.json(metadata));
  vi.stubGlobal("fetch", fetcher);
  const base = "https://example.invalid/api/auth/oidc/";
  const response = await start(new NextRequest(base + "start"));
  const cookie = response.cookies.get(oidcCookie)!;
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", maxAge: 600 });
  const state = new URL((await response.json()).authorizeUrl).searchParams.get("state");
  const finish = (proof: string, origin = base) => callback(new NextRequest(origin + "callback?code=fixture&state=" + state,
    { headers: { cookie: oidcCookie + "=" + proof } }));
  await finish("wrong");
  await finish(cookie.value, "https://different.invalid/api/auth/oidc/");
  settings.oidc.clientId = "other";
  await finish(cookie.value);
  expect(fetcher).toHaveBeenCalledTimes(1);
  settings.oidc.clientId = "app";
  const result = await finish(cookie.value);
  expect(result.headers.get("location")).toBe("https://example.invalid/settings?auth_error=oidc_exchange_failed");
  expect(fetcher).toHaveBeenLastCalledWith(metadata.token_endpoint, expect.objectContaining({ redirect: "error" }));
  await finish(cookie.value);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("rejects insecure or mismatched discovery metadata", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ...metadata, issuer: issuer + "/other" }))
    .mockResolvedValueOnce(Response.json({ ...metadata, token_endpoint: "http://example.invalid" }));
  vi.stubGlobal("fetch", fetcher);
  await expect(fetchOidcDiscovery("http://example.invalid")).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(fetchOidcDiscovery(issuer)).rejects.toThrow(/issuer mismatch/);
  await expect(fetchOidcDiscovery(issuer)).rejects.toThrow(/endpoint/);
  expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "error" }));
});

it("validates signed ID tokens including expiry and authorized party", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  vi.stubGlobal("fetch", async () => Response.json({ keys: [jwk] }));
  async function verify(extra: object) {
    const idToken = await new SignJWT({ nonce: "proof", exp: Math.floor(Date.now()/1000) + 60, ...extra })
      .setProtectedHeader({ alg: "RS256" }).setIssuedAt().setAudience(["app", "second"]).setSubject("subject")
      .setIssuer(issuer).sign(privateKey);
    return verifyOidcIdToken({ idToken, discovery: metadata, clientId: "app", nonce: "proof" });
  }
  await expect(verify({ azp: "app" })).resolves.toMatchObject({ sub: "subject" });
  await expect(verify({})).rejects.toThrow(/authorized party/);
  await expect(verify({ azp: "wrong" })).rejects.toThrow(/authorized party/);
  await expect(verify({ azp: "app", exp: undefined })).rejects.toThrow(/exp/);
});
