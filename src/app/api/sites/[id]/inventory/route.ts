import { NextResponse, type NextRequest } from "next/server";
import { hashApiToken } from "@/lib/auth/token";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

// Site credentials never become global AuthContexts. Ignore cookies even for Owners.
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const token = /^Bearer (st_site_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const missing = () => NextResponse.json({ error: "Not found" }, { status: 404 });
  if (!token || request.headers.has("x-steward-token") || stateStore.getAuthSettings().mode === "session") return missing();
  const db = getDb();
  const result = db.transaction(() => {
    const grant = db.prepare(`
      SELECT g.role FROM site_grants g JOIN sites s ON s.id = g.siteId
      WHERE g.tokenHash = ? AND g.siteId = ? AND g.revokedAt IS NULL
        AND julianday(g.issuedAt) <= julianday('now') AND julianday(g.expiresAt) > julianday('now')
    `).get(hashApiToken(token), id) as { role: string } | undefined;
    if (!grant || !["ReadOnly", "Auditor"].includes(grant.role)) return;
    const devices = grant.role === "Auditor"
      ? db.prepare("SELECT id,name,type,status,lastSeenAt,autonomyTier,lastChangedAt FROM devices WHERE siteId = ? ORDER BY id")
      : db.prepare("SELECT id,name,type,status,lastSeenAt FROM devices WHERE siteId = ? ORDER BY id");
    return { siteId: id, devices: devices.all(id) };
  })();
  return result ? NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } }) : missing();
}
