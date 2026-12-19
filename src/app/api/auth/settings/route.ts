import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { getAuthSettingsWithSecretFlags, authSnapshot, saveAuthSnapshot, AuthSaveConflict } from "@/lib/auth/settings";
import { validDirectoryUrl } from "@/lib/auth/ldap";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

const AuthSettingsSchema = z.object({
  mode: z.enum(["token", "session", "hybrid"]),
  sessionTtlHours: z.number().int().min(1).max(24 * 30),
  oidc: z.object({
    enabled: z.boolean(),
    issuer: z.string().trim().max(512),
    clientId: z.string().trim().max(512),
    scopes: z.string().trim().max(512),
    autoProvision: z.boolean(),
    defaultRole: z.enum(["Owner", "Admin", "Operator", "Auditor", "ReadOnly"]),
    clientSecret: z.string().max(2048).nullable().optional(),
  }),
  ldap: z.object({
    enabled: z.boolean(),
    url: z.string().trim().max(512),
    baseDn: z.string().trim().max(512),
    bindDn: z.string().trim().max(512),
    userFilter: z.string().trim().max(512),
    uidAttribute: z.string().trim().max(128),
    autoProvision: z.boolean(),
    defaultRole: z.enum(["Owner", "Admin", "Operator", "Auditor", "ReadOnly"]),
    bindPassword: z.string().max(2048).nullable().optional(),
  }),
});

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized", reason: auth.reason }, { status: auth.status });
  }

  const settings = await getAuthSettingsWithSecretFlags();
  return NextResponse.json({ settings });
}

export async function POST(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized", reason: auth.reason }, { status: auth.status });
  }

  const payload = AuthSettingsSchema.safeParse(await request.json().catch(() => null));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  const snapshot = await authSnapshot();
  const current = snapshot.settings;
  const input = payload.data;

  if (input.ldap.enabled && (!validDirectoryUrl(input.ldap.url) || !input.ldap.baseDn
    || !input.ldap.userFilter.includes("{{username}}"))) {
    return NextResponse.json({ error: "LDAP requires an LDAPS server, a base DN and a filter containing {{username}}." }, { status: 400 });
  }
  if (input.mode === "session" && !getDb().prepare("SELECT 1 FROM auth_users WHERE role = 'Owner' AND disabled = 0").get()) {
    return NextResponse.json({ error: "Create an active Owner before choosing session-only mode." }, { status: 409 });
  }
  const activeToken = stateStore.getApiTokenRecord();
  if (input.mode === "token" && (activeToken?.role !== "Owner" || activeToken.expiresAt)) {
    return NextResponse.json({ error: "Set a non-expiring Owner API token before choosing token-only mode." }, { status: 409 });
  }
  if ((current.oidc.clientSecretConfigured && (input.oidc.issuer !== current.oidc.issuer || input.oidc.clientId !== current.oidc.clientId)
       && input.oidc.clientSecret === undefined)
      || (current.ldap.bindPasswordConfigured && (input.ldap.url !== current.ldap.url || input.ldap.bindDn !== current.ldap.bindDn)
       && input.ldap.bindPassword === undefined)) {
    return NextResponse.json({ error: "Replace or clear saved credentials when changing their destination." }, { status: 409 });
  }

  const merged = {
    ...current,
    mode: input.mode,
    sessionTtlHours: input.sessionTtlHours,
    oidc: {
      ...current.oidc,
      clientSecretConfigured: input.oidc.clientSecret === undefined
        ? current.oidc.clientSecretConfigured : Boolean(input.oidc.clientSecret),
      enabled: input.oidc.enabled,
      issuer: input.oidc.issuer,
      clientId: input.oidc.clientId,
      scopes: input.oidc.scopes,
      autoProvision: input.oidc.autoProvision,
      defaultRole: input.oidc.defaultRole,
    },
    ldap: {
      ...current.ldap,
      bindPasswordConfigured: input.ldap.bindPassword === undefined
        ? current.ldap.bindPasswordConfigured : Boolean(input.ldap.bindPassword),
      enabled: input.ldap.enabled,
      url: input.ldap.url,
      baseDn: input.ldap.baseDn,
      bindDn: input.ldap.bindDn,
      userFilter: input.ldap.userFilter,
      uidAttribute: input.ldap.uidAttribute,
      autoProvision: input.ldap.autoProvision,
      defaultRole: input.ldap.defaultRole,
    },
  };

  let cleanupComplete: boolean;
  try {
    cleanupComplete = await saveAuthSnapshot(snapshot, merged, {
      oidc: input.oidc.clientSecret, ldap: input.ldap.bindPassword,
    }, () => {
      const latest = getAuthContext(request);
      return latest.authorized && latest.user?.id === auth.user?.id && latest.serviceId === auth.serviceId;
    });
  } catch (error) {
    if (error instanceof AuthSaveConflict) {
      return NextResponse.json({ error: "Access or settings changed. Reload before saving." }, { status: 409 });
    }
    return NextResponse.json({ error: "Could not save authentication settings. Check vault and database availability." }, { status: 503 });
  }
  await stateStore.addAction({
    actor: "user",
    kind: "auth",
    message: "Updated authentication settings",
    context: {
      mode: merged.mode,
      oidcEnabled: merged.oidc.enabled,
      ldapEnabled: merged.ldap.enabled,
      actorUserId: auth.user?.id ?? auth.serviceId ?? null,
      cleanupComplete,
    },
  });

  return NextResponse.json({ ok: true, cleanupComplete, settings: await getAuthSettingsWithSecretFlags() });
}

