import { randomUUID } from "node:crypto";
import { getLocalIpv4Interfaces } from "@/lib/discovery/local";
import { discoveryAuthorization } from "@/lib/discovery/authorization";
import { NextResponse, type NextRequest } from "next/server";
import { stateStore } from "@/lib/state/store";
import { isAuthorized } from "@/lib/auth/guard";
import { ensureStewardLoop, isStewardCycleRunning, requestScannerCycle } from "@/lib/agent/loop";

export const runtime = "nodejs";

// Check the same saved scope as POST without starting workers or sending traffic.
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  const settings = stateStore.getRuntimeSettings();
  const coverage = settings.discoveryEnabled
    ? discoveryAuthorization(settings, getLocalIpv4Interfaces()) : null;
  const status = !coverage ? "disabled" : !coverage.usable ? "uncovered" : coverage.allAttached ? "ready" : "partial";
  return NextResponse.json({ status }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const runtimeSettings = stateStore.getRuntimeSettings();
  if (!runtimeSettings.discoveryEnabled || !discoveryAuthorization(runtimeSettings, getLocalIpv4Interfaces()).usable) {
    return NextResponse.json({ error: "Discovery is disabled. Review network authorization in runtime settings." }, { status: 403 });
  }
  ensureStewardLoop();

  if (isStewardCycleRunning()) {
    return NextResponse.json(
      { ok: false, error: "Scanner cycle already running. Wait for the current cycle to finish." },
      { status: 409 },
    );
  }

  const queued = requestScannerCycle("manual", requestId);

  await stateStore.addAction({ actor: "user", kind: "discover", message: queued ? "Scanner cycle queued" : "Scanner cycle already queued", context: { requestId } });
  return NextResponse.json({ ok: true, started: queued, requestId }, { headers: { "X-Request-Id": requestId } });
}
