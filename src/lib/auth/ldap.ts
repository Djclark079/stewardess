import { Client } from "ldapts";
import type { AuthSettings } from "@/lib/state/types";

interface LdapResolvedUser {
  externalId: string;
  usernameHint: string;
  displayName: string;
}

function readAttr(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === "string") return first;
    if (Buffer.isBuffer(first)) return first.toString("utf8");
  }
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return undefined;
}

function escapeLdapFilter(value: string): string {
  return value
    .replace(/\\/g, "\\5c")
    .replace(/\*/g, "\\2a")
    .replace(/\(/g, "\\28")
    .replace(/\)/g, "\\29")
    .replace(/\0/g, "\\00");
}

function buildUserFilter(template: string, username: string): string {
  const escaped = escapeLdapFilter(username);
  if (!template.includes("{{username}}")) {
    throw new Error("LDAP filter requires {{username}}.");
  }
  return template.replaceAll("{{username}}", () => escaped).trim();
}

export function validDirectoryUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ldaps:" && Boolean(url.hostname) && !url.username && !url.password
      && !value.includes("?") && !value.includes("#") && (!url.pathname || url.pathname === "/");
  } catch { return false; }
}

function directoryClient(url: string) {
  if (!validDirectoryUrl(url)) throw new Error("Use a valid LDAPS server URL.");
  return new Client({
    url, timeout: 8_000, connectTimeout: 8_000,
    tlsOptions: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
  });
}

export async function authenticateViaLdap(
  ldap: AuthSettings["ldap"],
  username: string,
  password: string,
  bindPassword?: string,
): Promise<LdapResolvedUser> {
  if (!ldap.url || !ldap.baseDn) {
    throw new Error("LDAP is not fully configured.");
  }
  if (!password || password.length < 1) {
    throw new Error("LDAP password is required.");
  }

  const filter = buildUserFilter(ldap.userFilter, username);
  const client = directoryClient(ldap.url);

  try {
    if (ldap.bindDn) {
      if (!bindPassword) {
        throw new Error("LDAP bind password is not configured.");
      }
      await client.bind(ldap.bindDn, bindPassword);
    }

    const { searchEntries } = await client.search(ldap.baseDn, {
      filter,
      scope: "sub",
      attributes: [ldap.uidAttribute, "uid", "cn", "displayName", "mail"],
      sizeLimit: 2,
    });
    if (searchEntries.length !== 1) throw new Error("LDAP requires one matching user.");
    const entry = searchEntries[0] as (Record<string, unknown> & { dn?: string }) | undefined;
    if (!entry) {
      throw new Error("LDAP user not found.");
    }

    const userDn = typeof entry.dn === "string" ? entry.dn : "";
    if (!userDn) {
      throw new Error("LDAP user DN was not returned.");
    }

    await client.bind(userDn, password);

    const externalId = readAttr(entry, ldap.uidAttribute) || readAttr(entry, "uid") || userDn;
    const usernameHint = readAttr(entry, ldap.uidAttribute) || readAttr(entry, "uid") || username;
    const displayName = readAttr(entry, "displayName") || readAttr(entry, "cn") || usernameHint;

    return {
      externalId,
      usernameHint,
      displayName,
    };
  } finally {
    await client.unbind().catch(() => {});
  }
}

export async function testLdapConnection(
  ldap: AuthSettings["ldap"],
  bindPassword?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!ldap.url) {
    return { ok: false, error: "LDAP URL is required." };
  }

  let client: Client;
  try {
    client = directoryClient(ldap.url);
  } catch {
    return { ok: false, error: "Use a valid LDAPS server URL." };
  }

  try {
    if (ldap.bindDn) {
      if (!bindPassword) {
        return { ok: false, error: "LDAP bind password is not configured." };
      }
      await client.bind(ldap.bindDn, bindPassword);
    }
    await client.search(ldap.baseDn, { scope: "base", filter: "(objectClass=*)", attributes: ["1.1"], sizeLimit: 1 });
    return { ok: true };
  } catch {
    return { ok: false, error: "LDAP connection or base search failed. Check TLS, credentials and base DN." };
  } finally {
    await client.unbind().catch(() => {});
  }
}

