import { existsSync } from "node:fs";
import { getDb, getDbPath } from "@/lib/state/db";
import { vault } from "@/lib/security/vault";

const processState = globalThis as typeof globalThis & { stewardWorkerStartup?: boolean };

export async function startConfiguredWorkers(): Promise<string> {
  // Avoid creating any state during compilation or before first enrollment.
  if (!existsSync(getDbPath())) return "new";
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM metadata WHERE key = 'runtime.startWorkersOnBoot' AND value = 'true'").get()) {
    return "on-demand";
  }
  if (!db.prepare("SELECT 1 FROM auth_users WHERE role = 'Owner' AND disabled = 0 LIMIT 1").get()) {
    return "no-owner";
  }
  if (!await vault.isInitialized() || !await vault.ensureUnlocked()) return "locked";
  const { ensureStewardLoop } = await import("@/lib/agent/loop");
  ensureStewardLoop();
  return "started";
}

export function registerWorkerStartup(): void {
  if (processState.stewardWorkerStartup) return;
  processState.stewardWorkerStartup = true;
  void import("@/lib/agent/backups").then(({ registerBackups }) => registerBackups())
    .catch(() => console.error("Backup scheduler unavailable"));
  // Keep liveness available even when the persisted state requires recovery.
  void startConfiguredWorkers().then(status => {
    console.info(JSON.stringify({ event: "worker_startup", status }));
  }).catch(() => {
    console.error(JSON.stringify({ event: "worker_startup", status: "failed" }));
  });
}
