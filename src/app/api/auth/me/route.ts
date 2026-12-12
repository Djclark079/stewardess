import { NextResponse, type NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { countAuthUsers } from "@/lib/auth/identity";
import { stateStore } from "@/lib/state/store";
import { ensureEnrollmentCode } from "@/lib/auth/enrollment";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  const usersCount = countAuthUsers();
  const settings = stateStore.getAuthSettings();
  const requiresBootstrap = usersCount === 0 && !stateStore.getApiTokenHash()
    && !settings.ldap.enabled && !settings.oidc.enabled;
  if (requiresBootstrap) ensureEnrollmentCode();
  const authenticated = Boolean(auth.user) || auth.source === "token";
  const authRequired = !authenticated;

  if (!authenticated) {
    return NextResponse.json({
      authenticated: false,
      authRequired,
      requiresBootstrap,
      mode: settings.mode,
      apiTokenEnabled: settings.apiTokenEnabled,
      usersCount,
    });
  }

  return NextResponse.json({
    authenticated: true,
    authRequired,
    user: auth.user,
    role: auth.role,
    source: auth.source,
    serviceId: auth.serviceId,
    mode: settings.mode,
    requiresBootstrap,
    apiTokenEnabled: settings.apiTokenEnabled,
    usersCount,
  });
}
