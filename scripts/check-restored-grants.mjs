// Run against a stopped, isolated recovery copy after applying schema migrations.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function inspect(path, full, read) {
  // SQLite can open these companions even for a read-only connection.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!info && suffix) continue;
    if (!info?.isFile() || info.nlink !== 1) throw new Error("Invalid database entry");
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    if (full && db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok") {
      throw new Error("Database integrity check failed");
    }
    if (full && db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("Broken database reference");
    }
    return read(db);
  } finally {
    db.close();
  }
}

// Inspect metadata only on a stopped copy. Match the offline backup tool's
// restriction to ordinary files with no additional links.
function countArtifacts(directory) {
  const root = join(directory, "artifacts");
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return 0;
  if (!info.isDirectory()) throw new Error("Invalid artifact directory");
  const pending = [root];
  let files = 0;
  while (pending.length) {
    const parent = pending.pop();
    for (const name of readdirSync(parent)) {
      const path = join(parent, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) pending.push(path);
      else if (stat.isFile() && stat.nlink === 1) files++;
      else throw new Error("Unsupported artifact entry");
    }
  }
  return files;
}

function check(directory, full) {
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid recovery directory");
  const counts = inspect(join(directory, "steward_state.db"), full, db => {
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type='table' AND name IN ('site_grants','pending_site_revocations')`).get();
    if (tables.n !== 2) throw new Error("Unsupported schema");
    // Count even expired grants. A clock correction could make them usable again.
    const grants = db.prepare(`SELECT
      (SELECT count(*) FROM site_grants WHERE revokedAt IS NULL) AS unrevoked,
      (SELECT count(*) FROM pending_site_revocations) AS pendingAudit`).get();
    if (!full) return grants;
    return { ...grants, ...db.prepare(`SELECT
      (SELECT count(*) FROM chat_sessions WHERE principal IS NULL) AS unattributedChats,
      (SELECT count(*) FROM chat_messages) AS transcriptMessages,
      (SELECT count(*) FROM chat_images) AS retainedImages,
      (SELECT count(*) FROM chat_images WHERE expiresAt IS NULL) AS undatedImages,
      (SELECT count(*) FROM chat_images WHERE expiresAt IS NOT NULL AND
        (julianday(expiresAt) IS NULL OR julianday(expiresAt) <= julianday('now'))) AS staleImages,
      (SELECT count(*) FROM chat_images i LEFT JOIN chat_sessions s ON i.sessionId=s.id
        WHERE s.id IS NULL OR s.principal IS NULL OR i.principal<>s.principal) AS reviewImageOwnership,
      (SELECT count(*) FROM discovery_observations) AS sharedObservations,
      (SELECT count(*) FROM auth_users WHERE disabled=0) AS enabledAccounts,
      (SELECT count(*) FROM auth_sessions) AS sessions,
      (SELECT count(*) FROM auth_oidc_states) AS pendingSignIns,
      (SELECT count(*) FROM metadata WHERE key='auth.apiTokenHash') AS serviceTokens,
      (SELECT count(*) FROM playbook_runs WHERE status NOT IN ('completed','denied','failed')) AS reviewPlaybooks,
      (SELECT count(*) FROM local_tool_approvals WHERE status IN ('pending','approved')) AS toolApprovals,
      (SELECT count(*) FROM missions WHERE status='active' AND autoRun<>0) AS automaticMissions,
      (SELECT count(*) FROM device_automations WHERE enabled<>0 AND scheduleKind<>'manual') AS scheduledAutomations
    `).get() };
  });
  if (full) {
    counts.unfinishedJobs = inspect(join(directory, "steward_audit.db"), full, db =>
      db.prepare("SELECT count(*) AS n FROM durable_jobs WHERE status <> 'completed'").get().n);
    counts.artifactFiles = countArtifacts(directory);
  }
  return counts;
}

const full = process.argv[3] === "--full";
if (process.argv.length !== (full ? 4 : 3)) {
  console.error("Usage: node scripts/check-restored-grants.mjs RESTORED_STATE_DIRECTORY [--full]");
  process.exitCode = 1;
} else {
  try {
    const counts = check(process.argv[2], full);
    console.log(JSON.stringify(counts));
    if (Object.values(counts).some(count => count > 0)) {
      console.error("Keep isolated. Review restored access, evidence and unfinished work before reconnecting.");
      process.exitCode = 2;
    }
  } catch {
    console.error("Could not complete restore review. Check the isolated copy, file types and schema before reconnecting.");
    process.exitCode = 1;
  }
}
