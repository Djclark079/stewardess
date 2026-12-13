import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { getDataDir, getDb, getDbPath } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

const execute = promisify(execFile);
const destination = "/backups";
const timeout = 30 * 60_000;
const key = "backups.lastRun";
export const policySchema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }).strict(),
  z.object({
    enabled: z.literal(true),
    intervalHours: z.number().int().min(1).max(168),
    recipientSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict(),
]);
type Policy = z.infer<typeof policySchema>;
interface Run {
  id: string;
  version: number;
  started: number;
  status: "running" | "verified" | "failed";
  finished?: number;
  lastVerified?: number;
}

function lastRun(): Run | null {
  const row = getDb().prepare("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : null;
}

function record(run: Run) {
  getDb().prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)").run(key, JSON.stringify(run));
}

export function backupStatus(asOf?: string) {
  const entry = stateStore.backupPolicy(asOf);
  return {
    policy: policySchema.parse(entry?.payload ?? { enabled: false }),
    version: entry?.version ?? 0,
    effectiveFrom: entry?.effectiveFrom ?? null,
    lastRun: asOf ? undefined : lastRun(),
  };
}

export function configureBackups(policy: Policy, expectedVersion: number) {
  return getDb().transaction(() => {
    const status = backupStatus();
    if (status.version !== expectedVersion) return false;
    stateStore.recordBackupPolicy(policySchema.parse(policy));
    return true;
  }).immediate();
}

async function createArchive(id: string, recipient: string) {
  // A missing mount must never silently fill the application's writable layer.
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
  if (!mounts.some(line => line.split(" ")[4] === destination)) throw Error("Missing backup mount");
  await execute(process.execPath, [
    "/app/tools/offline-state.mjs", "snapshot-public", getDataDir(), join(destination, id),
    "/run/secrets/steward_backup_public", "/run/secrets/steward_vault_key", recipient,
  ], { timeout, killSignal: "SIGKILL", maxBuffer: 16_384 });
}

export async function runDueBackup(write = createArchive) {
  if (!existsSync(getDbPath())) return;
  const db = getDb();
  const claim = db.transaction(() => {
    const { policy, version, lastRun: prior } = backupStatus();
    if (!policy.enabled || !db.prepare("SELECT 1 FROM auth_users WHERE role='Owner' AND disabled=0").get()) return;
    const now = Date.now();
    if (prior?.status === "running" && now < prior.started + timeout + 60_000) return;
    if (prior?.version === version && prior.finished !== undefined) {
      const delay = prior.status === "verified" ? policy.intervalHours * 3600000 : 15 * 60_000;
      if (now < prior.finished + delay) return;
    }
    const run: Run = {
      id: randomUUID(), version, started: now, status: "running", lastVerified: prior?.lastVerified,
    };
    record(run);
    return { run, recipient: policy.recipientSha256 };
  }).immediate();
  if (!claim) return;

  const { run, recipient } = claim;
  try {
    await write(run.id, recipient);
    run.status = "verified";
    run.lastVerified = Date.now();
  } catch {
    run.status = "failed";
  }
  run.finished = Date.now();
  const recorded = db.transaction(() => {
    if (lastRun()?.id !== run.id) return false;
    record(run);
    return true;
  }).immediate();
  if (recorded) await stateStore.addAction({
    kind: "config", actor: "steward", message: run.status === "verified"
      ? "Encrypted backup passed trial restoration" : "Backup failed. Check mounts, keys, storage and source activity.",
    context: { backupId: run.id, version: run.version, status: run.status },
  });
}

export function registerBackups() {
  const tick = () => void runDueBackup().catch(() => console.error("Backup scheduler check failed"));
  tick();
  setInterval(tick, 60_000).unref();
}
