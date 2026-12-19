import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createOidcState } from "@/lib/auth/identity";
import {
  buildOidcAuthorizeUrl,
  oidcCookie,
  oidcFlowKey,
  fetchOidcDiscovery,
  pkceCodeChallenge,
  randomBase64Url,
} from "@/lib/auth/oidc";
import { getAuthSettingsWithSecretFlags } from "@/lib/auth/settings";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const settings = await getAuthSettingsWithSecretFlags();
  if (!settings.oidc.enabled) {
    return NextResponse.json({ error: "OIDC login is disabled." }, { status: 400 });
  }
  if (!settings.oidc.issuer || !settings.oidc.clientId) {
    return NextResponse.json({ error: "OIDC settings are incomplete." }, { status: 400 });
  }

  let discovery;
  try {
    discovery = await fetchOidcDiscovery(settings.oidc.issuer);
  } catch {
    return NextResponse.json(
      { error: "OIDC discovery failed." },
      { status: 400 },
    );
  }

  const redirectUri = `${request.nextUrl.origin}/api/auth/oidc/callback`;
  const stateId = randomUUID();
  const browser = randomBase64Url();
  const codeVerifier = randomBase64Url(48);
  const nonce = randomBase64Url(32);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  createOidcState({
    id: oidcFlowKey(stateId, browser, redirectUri, settings.oidc),
    codeVerifier,
    nonce,
    redirectUri,
    expiresAt,
  });

  const authorizeUrl = buildOidcAuthorizeUrl({
    discovery,
    auth: settings.oidc,
    redirectUri,
    state: stateId,
    nonce,
    codeChallenge: pkceCodeChallenge(codeVerifier),
  });

  const response = NextResponse.json({ ok: true, authorizeUrl }, { headers: { "Cache-Control": "no-store" } });
  response.cookies.set(oidcCookie, browser, {
    httpOnly: true, secure: request.nextUrl.protocol === "https:", sameSite: "lax",
    path: "/api/auth/oidc/callback", maxAge: 600,
  });
  return response;
}

