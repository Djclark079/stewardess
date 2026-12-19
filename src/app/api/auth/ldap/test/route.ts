import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { authenticateViaLdap, testLdapConnection } from "@/lib/auth/ldap";
import { authSnapshot } from "@/lib/auth/settings";

export const runtime = "nodejs";

const TestSchema = z.object({
  username: z.string().trim().min(1).max(128).optional(),
  password: z.string().min(1).max(256).optional(),
});

export async function POST(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized", reason: auth.reason }, { status: auth.status });
  }

  const payload = TestSchema.safeParse(await request.json().catch(() => ({})));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  const snapshot = await authSnapshot();
  const latest = getAuthContext(request);
  if (!latest.authorized || latest.user?.id !== auth.user?.id || latest.serviceId !== auth.serviceId || !snapshot.current()) {
    return NextResponse.json({ error: "Access or settings changed." }, { status: 403 });
  }
  const settings = snapshot.settings;
  if (!settings.ldap.enabled) {
    return NextResponse.json({ error: "LDAP is disabled." }, { status: 400 });
  }

  const bindPassword = snapshot.ldapSecret;

  if (payload.data.username && payload.data.password) {
    try {
      const resolved = await authenticateViaLdap(
        settings.ldap,
        payload.data.username,
        payload.data.password,
        bindPassword,
      );
      return NextResponse.json({ ok: true, mode: "user-auth", user: resolved });
    } catch {
      return NextResponse.json(
        { ok: false, error: "LDAP user auth failed." },
        { status: 400 },
      );
    }
  }

  const result = await testLdapConnection(settings.ldap, bindPassword);
  if (!result.ok) {
    return NextResponse.json(result, { status: 400 });
  }
  return NextResponse.json(result);
}

