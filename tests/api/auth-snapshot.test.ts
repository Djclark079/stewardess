import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { authSnapshot, saveAuthSnapshot, OIDC_CLIENT_SECRET_KEY, LDAP_BIND_PASSWORD_KEY } from "@/lib/auth/settings";

const fixture = vi.hoisted(() => ({ secrets: new Map<string, string>(), write: vi.fn() }));
vi.mock("@/lib/state/db", async original => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  return { ...db, getDb: () => state };
});
vi.mock("@/lib/security/vault", () => ({ vault: {
  ensureUnlocked: async () => true,
  getSecret: async (key: string) => fixture.secrets.get(key),
  setSecret: fixture.write,
  deleteMatchingSecrets: async (predicate: (key: string) => boolean) => {
    for (const key of fixture.secrets.keys()) if (predicate(key)) fixture.secrets.delete(key);
  },
} }));
beforeEach(() => {
  getDb().exec("DELETE FROM settings_history; DELETE FROM metadata WHERE key LIKE 'auth.%'");
  fixture.secrets.clear();
  fixture.secrets.set(OIDC_CLIENT_SECRET_KEY, "fixture-old");
  fixture.secrets.set(LDAP_BIND_PASSWORD_KEY, "fixture-bind");
  fixture.write.mockImplementation(async (key, value) => fixture.secrets.set(key, value));
});
afterAll(() => getDb().close());

it("commits settings and references together and rejects stale snapshots", async () => {
  const snapshot = await authSnapshot();
  const next = { ...snapshot.settings, mode: "hybrid" as const,
    oidc: { ...snapshot.settings.oidc, issuer: "https://new.invalid" },
    ldap: { ...snapshot.settings.ldap, bindPasswordConfigured: false } };
  await saveAuthSnapshot(snapshot, next, { oidc: "fixture-new", ldap: null }, () => true);
  const saved = await authSnapshot();
  expect(saved.settings.oidc.issuer).toBe(next.oidc.issuer);
  expect(saved.oidcSecret).toBe("fixture-new");
  expect(saved.ldapSecret).toBeUndefined();
  expect([...fixture.secrets.values()]).toEqual(["fixture-new"]);
  expect(JSON.stringify(stateStore.getSettingsHistory("auth"))).not.toContain("fixture-");
  await expect(saveAuthSnapshot(snapshot, next, {}, () => true)).rejects.toThrow(/Reload/);
});

it.each(["vault", "revocation", "database"])("preserves both old credentials after %s failure", async failure => {
  const snapshot = await authSnapshot();
  if (failure === "vault") fixture.write.mockImplementationOnce(async (k, v) => fixture.secrets.set(k, v))
    .mockRejectedValueOnce(new Error("storage"));
  if (failure === "database") vi.spyOn(stateStore, "setAuthSettings").mockImplementationOnce(() => { throw Error("db"); });
  await expect(saveAuthSnapshot(snapshot, snapshot.settings, { oidc: "new", ldap: "other" },
    () => failure !== "revocation" || fixture.write.mock.calls.length === 0)).rejects.toThrow();
  expect(snapshot.current()).toBe(true);
  expect([...fixture.secrets.values()]).toEqual(["fixture-old", "fixture-bind"]);
});
