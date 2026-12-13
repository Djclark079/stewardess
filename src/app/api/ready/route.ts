import { llmHealthController } from "@/lib/llm/health";
import { backupStatus } from "@/lib/agent/backups";
import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { stateStore } from "@/lib/state/store";
import { vault } from "@/lib/security/vault";
import { getDb, getAuditDb } from "@/lib/state/db";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  const headers = { "Cache-Control": "no-store", "X-Request-Id": requestId };
  try {
    const auth = getAuthContext(request);
    if (!auth.authorized) return NextResponse.json({ error: "Admin access required" }, { status: auth.status, headers });
    getDb().prepare("SELECT 1").get();
    getAuditDb().prepare("SELECT 1").get();
    const initialized = await vault.isInitialized();
    const unlocked = initialized && await vault.ensureUnlocked();
    const health = stateStore.getControlPlaneHealth();
    const settings = stateStore.getRuntimeSettings();
    const leader = health.leases.find(lease => lease.name === "control-plane.leader" && Date.parse(lease.expiresAt) > Date.now());
    const workers = leader ? "active" : settings.startWorkersOnBoot ? "unavailable" : "on-demand";
    const { policy, version, lastRun } = backupStatus();
    const backup = !policy.enabled ? "disabled"
      : !lastRun || lastRun.version !== version ? "pending" : lastRun.status;
    const reasons = [
      ...(!unlocked ? ["vault-unavailable"] : []),
      ...(workers === "unavailable" ? ["leader-missing"] : []),
      ...(health.summary.longRunningProcessing > 0 ? ["processing-stalled"] : []),
      ...(workers === "active" && health.summary.overduePending > 0 ? ["queue-overdue"] : []),
    ];
    const ready = reasons.length === 0;
    return NextResponse.json({
      requestId, ready, reasons, database: "available", audit: "available",
      vault: !initialized ? "not-initialized" : unlocked ? "unlocked" : "locked",
      queue: health.summary, activeLeases: health.leases.length,
      workers, startWorkersOnBoot: settings.startWorkersOnBoot, leaderUpdatedAt: leader?.updatedAt ?? null,
      discoveryEnabled: settings.discoveryEnabled,
      providers: llmHealthController.summary(),
      backups: { status: backup, lastVerified: lastRun?.lastVerified ?? null },
      lastScan: health.lastSuccessfulScannerRun?.startedAt ?? null,
      lastWake: health.lastSuccessfulAgentWake?.startedAt ?? null,
    }, { headers, status: ready ? 200 : 503 });
  } catch {
    console.error(JSON.stringify({ requestId, event: "readiness_failed" }));
    return NextResponse.json({ requestId, ready: false }, { status: 503, headers });
  }
}
