import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createLocalUser, countAuthUsers, createAuthSession, touchAuthUserLogin } from "@/lib/auth/identity";
import { verifyEnrollmentCode, removeEnrollmentCode } from "@/lib/auth/enrollment";
import { getDb } from "@/lib/state/db";
import { hashPassword } from "@/lib/auth/password";
import { createSessionToken, setSessionCookie } from "@/lib/auth/session";
import { stateStore } from "@/lib/state/store";

import { rejectCrossSite, limitAuthAttempts } from "@/lib/auth/attempts";

export const runtime = "nodejs";

const BootstrapSchema = z.object({
  code: z.string().trim().length(64),
  username: z.string().trim().min(3).max(64),
  displayName: z.string().trim().min(1).max(128).optional(),
  password: z.string().min(12).max(256),
});

export async function POST(request: NextRequest) {
  const denied = rejectCrossSite(request);
  if (denied) return denied;
  const payload = BootstrapSchema.safeParse(await request.json().catch(() => null));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  if (countAuthUsers() > 0) {
    return NextResponse.json({ error: "Bootstrap already completed." }, { status: 409 });
  }

  const limited = limitAuthAttempts("bootstrap");
  if (limited) return limited;
  if (!verifyEnrollmentCode(payload.data.code)) {
    return NextResponse.json({ error: "Invalid setup code." }, { status: 403 });
  }

  let user;
  try {
    const passwordHash = hashPassword(payload.data.password);
    user = getDb().transaction(() => {
      const settings = stateStore.getAuthSettings();
      if (countAuthUsers() || stateStore.getApiTokenHash() || settings.oidc.enabled || settings.ldap.enabled
        || !verifyEnrollmentCode(payload.data.code)) return null;
      return createLocalUser({
        username: payload.data.username,
        displayName: payload.data.displayName,
        passwordHash,
        role: "Owner",
      });
    }).immediate();
    if (!user) {
      return NextResponse.json({ error: "Enrollment is closed." }, { status: 409 });
    }
    removeEnrollmentCode();
  } catch {
    return NextResponse.json(
      { error: "Could not create bootstrap owner." },
      { status: 400 },
    );
  }

  const auth = stateStore.getAuthSettings();
  const { token, tokenHash } = createSessionToken();
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined;
  const userAgent = request.headers.get("user-agent") || undefined;
  createAuthSession({
    userId: user.id,
    tokenHash,
    ttlHours: auth.sessionTtlHours,
    ip,
    userAgent,
  });
  touchAuthUserLogin(user.id);

  await stateStore.addAction({
    actor: "user",
    kind: "auth",
    message: "Initialized local Owner account",
    context: {
      username: user.username,
      role: user.role,
      provider: user.provider,
    },
  });

  const response = NextResponse.json({
    ok: true,
    user,
  });
  setSessionCookie(response, token, auth.sessionTtlHours, request.nextUrl.protocol === "https:");
  return response;
}
