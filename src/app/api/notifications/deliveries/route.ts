import { NextResponse, type NextRequest } from "next/server";
import { redactDelivery } from "@/lib/notifications/manager";
import { getAuthContext } from "@/lib/auth/guard";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: auth.status });
  }

  const limitRaw = Number(request.nextUrl.searchParams.get("limit") ?? "100");
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 100;

  return NextResponse.json({
    deliveries: stateStore.getNotificationDeliveries(limit).map(redactDelivery),
  }, { headers: { "Cache-Control": "private, no-store" } });
}
