import type { NextRequest } from "next/server";
import { getSessionUserByToken } from "@/lib/auth/identity";
import { permissionForApiRoute, roleHasPermission, type RoutePermission } from "@/lib/auth/rbac";
import { readSessionToken } from "@/lib/auth/session";
import { constantTimeEqualHex, hashApiToken } from "@/lib/auth/token";
import { stateStore } from "@/lib/state/store";
import type { AuthUser, UserRole } from "@/lib/state/types";

type IdentitySource = "token" | "session";

export interface AuthContext {
  authorized: boolean;
  status: 200 | 401 | 403;
  reason: string;
  permission: RoutePermission;
  role?: UserRole;
  user?: AuthUser;
  source?: IdentitySource;
  serviceId?: string;
}

function presentedApiToken(request: NextRequest): string {
  if (request.headers.has("authorization") && request.headers.has("x-steward-token")) return "";
  const bearer = request.headers.get("authorization") ?? "";
  const custom = request.headers.get("x-steward-token") ?? "";
  return custom || (bearer.startsWith("Bearer ") ? bearer.replace("Bearer ", "") : "");
}

function resolveTokenIdentity(request: NextRequest) {
  const presented = presentedApiToken(request);
  if (!presented) {
    return null;
  }

  const record = stateStore.getApiTokenRecord();
  if (!record) return null;
  const presentedHash = hashApiToken(presented);
  const valid = constantTimeEqualHex(presentedHash, record.hash);
  if (!valid) {
    return null;
  }

  return { role: record.role, source: "token" as const, serviceId: record.id };
}

function resolveSessionIdentity(request: NextRequest): {
  role: UserRole;
  user: AuthUser;
  source: IdentitySource;
} | null {
  const token = readSessionToken(request);
  if (!token) {
    return null;
  }
  const sessionUser = getSessionUserByToken(token);
  if (!sessionUser) {
    return null;
  }
  return {
    role: sessionUser.user.role,
    user: sessionUser.user,
    source: "session",
  };
}

export function getAuthContext(request: NextRequest): AuthContext {
  const permission = permissionForApiRoute(request.nextUrl.pathname, request.method);
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && request.headers.get("sec-fetch-site") === "cross-site") {
    return { authorized: false, status: 403, reason: "cross-site-mutation", permission };
  }
  const mode = stateStore.getAuthSettings().mode;
  const tokenIdentity = mode === "session" ? null : resolveTokenIdentity(request);
  // Explicit service credentials must never inherit a more privileged cookie.
  const hasServiceHeader = request.headers.has("authorization") || request.headers.has("x-steward-token");
  const sessionIdentity = mode === "token" || hasServiceHeader ? null : resolveSessionIdentity(request);
  const identity = tokenIdentity ?? sessionIdentity;

  if (permission === "public") {
    return {
      authorized: true,
      status: 200,
      reason: "public",
      serviceId: tokenIdentity?.serviceId,
      permission,
      role: identity?.role,
      user: tokenIdentity ? undefined : sessionIdentity?.user,
      source: identity?.source,
    };
  }

  if (!identity) {
    return {
      authorized: false,
      status: 401,
      reason: mode === "token" ? "api-token-required" : mode === "session" ? "session-required" : "authentication-required",
      permission,
    };
  }

  const allowed = roleHasPermission(identity.role, permission);
  if (!allowed) {
    return {
      authorized: false,
      status: 403,
      reason: `role-${identity.role}-missing-${permission}`,
      permission,
      role: identity.role,
      user: tokenIdentity ? undefined : sessionIdentity?.user,
      source: identity.source,
    };
  }

  return {
    authorized: true,
    status: 200,
    serviceId: tokenIdentity?.serviceId,
    reason: "authorized",
    permission,
    role: identity.role,
    user: tokenIdentity ? undefined : sessionIdentity?.user,
    source: identity.source,
  };
}

export function isAuthorized(request: NextRequest): boolean {
  return getAuthContext(request).authorized;
}
