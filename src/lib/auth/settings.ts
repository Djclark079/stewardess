import { randomUUID } from "node:crypto";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { vault } from "@/lib/security/vault";
import type { AuthSettings } from "@/lib/state/types";

export const OIDC_CLIENT_SECRET_KEY = "auth.oidc.clientSecret";
export const LDAP_BIND_PASSWORD_KEY = "auth.ldap.bindPassword";
const prefixes = { oidc: OIDC_CLIENT_SECRET_KEY, ldap: LDAP_BIND_PASSWORD_KEY };

function readSnapshot() {
  const db = getDb();
  return db.transaction(() => {
    const version = db.prepare("SELECT value FROM metadata WHERE key = ?");
    function reference(kind: keyof typeof prefixes) {
      const row = version.get("auth.secretRef." + kind) as { value: string } | undefined;
      if (!row) return prefixes[kind]; // Pre-versioned vault.
      if (!row.value) return "";
      if (!/^[a-f0-9-]{36}$/.test(row.value)) throw new Error("Invalid authentication reference");
      return prefixes[kind] + "." + row.value;
    }
    return { settings: stateStore.getAuthSettings(), oidc: reference("oidc"), ldap: reference("ldap") };
  })();
}

export async function authSnapshot() {
  const original = readSnapshot();
  const { settings, oidc, ldap } = original;
  const [oidcSecret, ldapSecret] = await Promise.all([
    oidc ? vault.getSecret(oidc) : undefined,
    ldap ? vault.getSecret(ldap) : undefined,
  ]);
  const current = () => JSON.stringify(original) === JSON.stringify(readSnapshot());
  const publicSettings: AuthSettings = {
    ...settings,
    mode: settings.mode === "open" ? "hybrid" : settings.mode,
    oidc: { ...settings.oidc, clientSecretConfigured: Boolean(oidcSecret) || settings.oidc.clientSecretConfigured },
    ldap: { ...settings.ldap, bindPasswordConfigured: Boolean(ldapSecret) || settings.ldap.bindPasswordConfigured },
  };
  return { settings: publicSettings, current, original, oidcSecret, ldapSecret };
}

export async function getAuthSettingsWithSecretFlags(): Promise<AuthSettings> {
  return (await authSnapshot()).settings;
}

export class AuthSaveConflict extends Error {}

// Stage unique encrypted values first. A single SQLite commit selects both the
// destinations and the references. An interrupted save can only leave orphan keys.
export async function saveAuthSnapshot(
  snapshot: Awaited<ReturnType<typeof authSnapshot>>,
  settings: AuthSettings,
  replacements: { oidc?: string | null; ldap?: string | null },
  authorized: () => boolean,
) {
  const check = () => {
    if (!authorized() || !snapshot.current()) throw new AuthSaveConflict("Reload authentication settings");
  };
  check();
  if (!await vault.ensureUnlocked()) throw new Error("Vault unavailable");
  const refs = new Map<keyof typeof prefixes, string>();
  const staged = new Set<string>();
  const retired = new Set<string>();
  try {
    for (const kind of ["oidc", "ldap"] as const) {
      const value = replacements[kind];
      if (value === undefined) continue;
      const version = value ? randomUUID() : "";
      refs.set(kind, version);
      if (snapshot.original[kind]) retired.add(snapshot.original[kind]);
      if (value) {
        const key = prefixes[kind] + "." + version;
        staged.add(key);
        await vault.setSecret(key, value);
      }
    }
    const db = getDb();
    db.transaction(() => {
      check();
      const put = db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)");
      for (const [kind, version] of refs) put.run("auth.secretRef." + kind, version);
      stateStore.setAuthSettings(settings, { actor: "user" });
    }).immediate();
  } catch (error) {
    if (staged.size) await vault.deleteMatchingSecrets(key => staged.has(key)).catch(() => {});
    throw error;
  }
  if (!retired.size) return true;
  return vault.deleteMatchingSecrets(key => retired.has(key)).then(() => true, () => false);
}
