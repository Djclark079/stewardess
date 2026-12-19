// Run against a stopped, isolated recovery copy after applying schema migrations.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function check(directory) {
  const db = new DatabaseSync(join(directory, "steward_state.db"), { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type='table' AND name IN ('site_grants','pending_site_revocations')`).get();
    if (tables.n !== 2) throw new Error("Unsupported schema");
    // Count even expired grants. A clock correction could make them usable again.
    return db.prepare(`SELECT
      (SELECT count(*) FROM site_grants WHERE revokedAt IS NULL) AS unrevoked,
      (SELECT count(*) FROM pending_site_revocations) AS pendingAudit`).get();
  } finally {
    db.close();
  }
}

if (process.argv.length !== 3) {
  console.error("Usage: node scripts/check-restored-grants.mjs RESTORED_STATE_DIRECTORY");
  process.exitCode = 1;
} else {
  try {
    const counts = check(process.argv[2]);
    console.log(JSON.stringify(counts));
    if (counts.unrevoked || counts.pendingAudit) {
      console.error("Keep isolated. Revoke restored grants and finish audit replay before reconnecting.");
      process.exitCode = 2;
    }
  } catch {
    console.error("Could not verify restored site grants. Check the isolated copy and schema before reconnecting.");
    process.exitCode = 1;
  }
}
