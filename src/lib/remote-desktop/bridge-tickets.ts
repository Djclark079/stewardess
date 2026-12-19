import { createHash } from "node:crypto";
import { requireViewerLease } from "./grants";
import type { ProtocolSessionLease } from "@/lib/state/types";
import type { RemoteDesktopViewerClaims } from "./types";

const digest = (query: string) => createHash("sha256").update(query).digest("hex");

// Only retain a hash of the complete bridge query. Never retain the encrypted credentials.
export class BridgeTickets {
  private readonly pending = new Map<string, { until: number; claims: RemoteDesktopViewerClaims }>();

  issue(query: string, claims: RemoteDesktopViewerClaims, now = Date.now()) {
    for (const [key, ticket] of this.pending) if (ticket.until <= now) this.pending.delete(key);
    if (this.pending.size >= 512 || !(claims.exp > now)) throw Error("Viewer grant unavailable");
    this.pending.set(digest(query), { until: Math.min(claims.exp, now + 30_000), claims: { ...claims } });
  }

  consume(url: string, lookup: (id: string) => ProtocolSessionLease | null | undefined, now = Date.now()) {
    const separator = url.indexOf("?");
    if (separator < 0 || !["/", "/steward-viewer/"].includes(url.slice(0, separator))) return false;
    const key = digest(url.slice(separator + 1));
    const ticket = this.pending.get(key);
    if (!ticket) return false;
    this.pending.delete(key);
    if (!(now < ticket.until)) return false;
    try {
      const { claims } = ticket;
      requireViewerLease(lookup(claims.leaseId), claims, claims.holder, now);
      return true;
    } catch {
      return false;
    }
  }
}
