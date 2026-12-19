import { NextResponse, type NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

const headers = { "Cache-Control": "private, no-store" };

function report(request: NextRequest, retry: boolean) {
  const auth = getAuthContext(request);
  if (!auth.authorized || auth.role !== "Owner" || !(auth.user || auth.serviceId)) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers });
  }
  // Include deleted sites. Reconcile only previously recorded revocations.
  const available = !retry || stateStore.flushSiteRevocations();
  const backlog = getDb().prepare(`
    SELECT COUNT(*) AS pending, MIN(revokedAt) AS oldestPendingAt FROM pending_site_revocations
  `).get() as { pending: number; oldestPendingAt: string | null };
  return NextResponse.json(backlog, {
    headers, status: !available ? 503 : retry && backlog.pending > 0 ? 202 : 200,
  });
}

export const GET = (request: NextRequest) => report(request, false);
export const POST = (request: NextRequest) => report(request, true);
