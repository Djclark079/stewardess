import type { AuthContext } from "@/lib/auth/guard";
import type { ProtocolSessionLease } from "@/lib/state/types";
import type { RemoteDesktopViewerClaims } from "./types";

export function viewerPrincipal(auth: AuthContext): string | undefined {
  if (!auth.authorized || (auth.role !== "Owner" && auth.role !== "Admin")) return;
  if (auth.serviceId) return "service:" + auth.serviceId;
  if (auth.user?.id) return "user:" + auth.user.id;
}

export function requireViewerLease(
  lease: ProtocolSessionLease | undefined | null,
  claims: RemoteDesktopViewerClaims,
  principal: string | undefined,
  now = Date.now(),
): ProtocolSessionLease {
  if (!lease || !principal || claims.holder !== principal || lease.holder !== principal
    || claims.sessionId !== lease.sessionId || claims.leaseId !== lease.id
    || claims.mode !== lease.mode || lease.status !== "active"
    || !(claims.exp > now) || !(Date.parse(lease.expiresAt) > now)) {
    throw new Error("Viewer access expired or revoked. Request a new viewer grant.");
  }
  return lease;
}
