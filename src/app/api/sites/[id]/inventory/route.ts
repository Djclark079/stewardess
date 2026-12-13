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
  const views = request.nextUrl.searchParams.getAll("view");
  if (views.length > 1 || (views.length && views[0] !== "summary")) return missing();
  const db = getDb();
  const result = db.transaction(() => {
    const grant = db.prepare(`
      SELECT g.id, g.role FROM site_grants g JOIN sites s ON s.id = g.siteId
      WHERE g.tokenHash = ? AND g.siteId = ? AND g.revokedAt IS NULL
        AND julianday(g.issuedAt) <= julianday('now') AND julianday(g.expiresAt) > julianday('now')
    `).get(hashApiToken(token), id) as { id: string; role: string } | undefined;
    if (!grant || !["ReadOnly", "Auditor"].includes(grant.role)) return;
    if (views[0] === "summary") {
      const summary = db.prepare(`
        SELECT COUNT(*) AS total,
          COUNT(CASE WHEN status = 'online' THEN 1 END) AS online,
          COUNT(CASE WHEN status = 'offline' THEN 1 END) AS offline,
          COUNT(CASE WHEN julianday(lastSeenAt) IS NULL OR julianday(lastSeenAt) < julianday('now','-5 minutes')
            OR julianday(lastSeenAt) > julianday('now') THEN 1 END) AS staleOrInvalid
        FROM devices WHERE siteId = ?
      `).get(id);
      return { grant, body: { siteId: id, summary } };
    }
    const devices = grant.role === "Auditor"
      ? db.prepare("SELECT id,name,type,status,lastSeenAt,autonomyTier,lastChangedAt FROM devices WHERE siteId = ? ORDER BY id")
      : db.prepare("SELECT id,name,type,status,lastSeenAt FROM devices WHERE siteId = ? ORDER BY id");
    return { grant, body: { siteId: id, devices: devices.all(id) } };
  })();
  if (!result) return missing();
  const headers = { "Cache-Control": "private, no-store" };
  try {
    await stateStore.addAction({
      actor: "user", kind: "auth", message: "Read delegated site inventory",
      context: { siteId: id, grantId: result.grant.id, role: result.grant.role, view: views[0] ?? "devices" },
    });
  } catch {
    return NextResponse.json({ error: "Audit unavailable" }, { status: 503, headers });
  }
  return NextResponse.json(result.body, { headers });
}
