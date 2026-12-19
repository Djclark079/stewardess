// Only for the disposable, stopped volumes in rollback-smoke.sh.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const [stage, root] = process.argv.slice(2);
assert.ok(["seed", "upgrade", "restore"].includes(stage));
const audit = new DatabaseSync(join(root, "steward_audit.db"), { readOnly: true });
const state = new DatabaseSync(join(root, "steward_state.db"), { readOnly: stage === "restore" });
try {
  for (const db of [state, audit]) {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  }
  const first = audit.prepare("SELECT id FROM audit_events ORDER BY rowid LIMIT 1").get();
  assert.ok(first?.id);
  const original = "Before upgrade " + first.id;
  const key = "rollback-fixture";
  const read = () => state.prepare("SELECT name FROM sites WHERE id=?").get(key)?.name;
  if (stage === "seed") {
    const now = new Date().toISOString();
    state.prepare("INSERT INTO sites (id,slug,name,timezone,createdAt,updatedAt) VALUES (?,?,?,?,?,?)")
      .run(key, key, original, "UTC", now, now);
  }
  assert.equal(read(), original);
  if (stage === "upgrade") {
    state.prepare("UPDATE sites SET name=? WHERE id=?").run("After upgrade", key);
    assert.equal(read(), "After upgrade");
  }
} finally {
  state.close();
  audit.close();
}
