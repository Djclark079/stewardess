import { getLocalIpv4Interfaces } from "@/lib/discovery/local";
import { discoveryAuthorization } from "@/lib/discovery/authorization";
import { NextResponse, type NextRequest } from "next/server";
import { stateStore } from "@/lib/state/store";
import { isAuthorized } from "@/lib/auth/guard";
import { ensureStewardLoop, isStewardCycleRunning, requestScannerCycle } from "@/lib/agent/loop";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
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

  requestScannerCycle("manual");

  return NextResponse.json({ ok: true, started: true });
}
