import { NextResponse, type NextRequest } from "next/server";
import {
  consumeOidcState,
  createAuthSession,
  getAuthUserByProviderExternal,
  touchAuthUserLogin,
  upsertFederatedUser,
} from "@/lib/auth/identity";
import { oidcFlowKey, oidcCookie, exchangeOidcCode, fetchOidcDiscovery, resolveOidcUser } from "@/lib/auth/oidc";
import { createSessionToken, setSessionCookie } from "@/lib/auth/session";
import { getAuthSettingsWithSecretFlags, getOidcClientSecret } from "@/lib/auth/settings";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const origin = request.nextUrl.origin;
  const redirectTo = (path: string) => NextResponse.redirect(new URL(path, origin));

  const error = request.nextUrl.searchParams.get("error");
  if (error) {
    return redirectTo("/settings?auth_error=oidc_provider_error");
  }

  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  if (!code || !state) {
    return redirectTo("/settings?auth_error=missing_code_or_state");
  }

  const browser = request.cookies.get(oidcCookie)?.value;
  if (!browser) return redirectTo("/settings?auth_error=invalid_or_expired_state");
  const settings = await getAuthSettingsWithSecretFlags();
  const redirect = origin + "/api/auth/oidc/callback";
  const flowKey = oidcFlowKey(state, browser, redirect, settings.oidc);
  const oidcState = consumeOidcState(flowKey);
  if (!oidcState) {
    return redirectTo("/settings?auth_error=invalid_or_expired_state");
  }

  if (!settings.oidc.enabled || !settings.oidc.issuer || !settings.oidc.clientId) {
    return redirectTo("/settings?auth_error=oidc_not_enabled");
  }

  const stillCurrent = () => {
    const current = stateStore.getAuthSettings();
    return current.mode !== "token" && current.oidc.enabled
      && oidcFlowKey(state, browser, redirect, current.oidc) === flowKey;
  };
  try {
    const discovery = await fetchOidcDiscovery(settings.oidc.issuer);
    const clientSecret = await getOidcClientSecret();
    if (!stillCurrent()) return redirectTo("/settings?auth_error=oidc_settings_changed");
    const tokens = await exchangeOidcCode({
      discovery,
      auth: settings.oidc,
      code,
      codeVerifier: oidcState.codeVerifier,
      redirectUri: oidcState.redirectUri,
      clientSecret,
    });
    const resolved = await resolveOidcUser({
      tokens,
      discovery,
      auth: settings.oidc,
      nonce: oidcState.nonce,
    });

    if (!stillCurrent()) return redirectTo("/settings?auth_error=oidc_settings_changed");
    let user = getAuthUserByProviderExternal("oidc", resolved.externalId);
    if (!user) {
      if (!settings.oidc.autoProvision) {
        return redirectTo("/settings?auth_error=oidc_user_not_provisioned");
      }
      user = upsertFederatedUser({
        provider: "oidc",
        externalId: resolved.externalId,
        usernameHint: resolved.usernameHint,
        displayName: resolved.displayName,
        defaultRole: settings.oidc.defaultRole,
      });
    }

    if (user.disabled) {
      return redirectTo("/settings?auth_error=account_disabled");
    }

    const { token, tokenHash } = createSessionToken();
    createAuthSession({
      userId: user.id,
      tokenHash,
      ttlHours: settings.sessionTtlHours,
      ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined,
      userAgent: request.headers.get("user-agent") || undefined,
    });
    touchAuthUserLogin(user.id);

    await stateStore.addAction({
      actor: "user",
      kind: "auth",
      message: "OIDC login completed",
      context: {
        username: user.username,
        userId: user.id,
        provider: "oidc",
      },
    });

    const response = redirectTo("/settings?auth=oidc_success");
    response.cookies.set(oidcCookie, "", { path: "/api/auth/oidc/callback", maxAge: 0 });
    setSessionCookie(response, token, settings.sessionTtlHours, request.nextUrl.protocol === "https:");
    return response;
  } catch {
    return redirectTo("/settings?auth_error=oidc_exchange_failed");
  }
}
