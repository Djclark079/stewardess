import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { applyAuditSchemaAndMigrations, applyStateSchemaAndMigrations } from "@/lib/state/db";

it("counts restored access and unfinished work without disclosing records or changing them", () => {
  const root = mkdtempSync(join(tmpdir(), "restore-review-"));
  const state = new Database(join(root, "steward_state.db"));
  const audit = new Database(join(root, "steward_audit.db"));
  const review = () => spawnSync(process.execPath,
    ["scripts/check-restored-grants.mjs", root, "--full"], { encoding: "utf8" });
  try {
    applyStateSchemaAndMigrations(state);
    expect(review().status).toBe(1);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
    expect(review().status).toBe(0);
    state.exec(`
      INSERT INTO auth_users(id,username,displayName,role,createdAt,updatedAt)
        VALUES ('a','private-marker','fixture','Owner','a','a');
      INSERT INTO auth_sessions(id,userId,tokenHash,createdAt,expiresAt,lastSeenAt)
        VALUES ('a','a','private-marker','a','b','a');
      INSERT INTO auth_oidc_states VALUES ('a','private-marker','a','a','a','a');
      INSERT INTO metadata(key,value) VALUES ('auth.apiTokenHash','private-marker');
      INSERT INTO missions(id,slug,title,kind,createdAt,updatedAt) VALUES ('m','m','private-marker','m','a','a');
      INSERT INTO playbook_runs(id,playbookId,family,name,deviceId,actionClass,status,createdAt,updatedAt)
        VALUES ('a','a','a','private-marker','a','A','quarantined','a','a'),
               ('b','b','b','private-marker','b','A','completed','a','a');
    `);
    audit.exec(`INSERT INTO durable_jobs(id,kind,payload,status,runAfter,createdAt,updatedAt)
      VALUES ('1','fixture','private-marker','processing','a','a','a'),
             ('2','fixture','private-marker','pending','a','a','a'),
             ('3','fixture','private-marker','completed','a','a','a')`);
    state.exec(`
      INSERT INTO chat_sessions(id,title,principal,createdAt,updatedAt)
        VALUES ('c','private-marker','user:a','1','1'),('d','private-marker',NULL,'1','1');
      INSERT INTO chat_images(id,sessionId,principal,content,expiresAt)
        VALUES ('img','c','user:b',x'00','2000-01-01'),('old','d','user:a',x'01',NULL);
    `);
    const before = [state.serialize(), audit.serialize()];
    const result = review();
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).not.toContain("private-marker");
    expect(JSON.parse(result.stdout)).toEqual({
      unattributedChats: 1, transcriptMessages: 0, retainedImages: 2, undatedImages: 1,
      staleImages: 1, reviewImageOwnership: 2, sharedObservations: 0,
      unrevoked: 0, pendingAudit: 0, enabledAccounts: 1, sessions: 1, pendingSignIns: 1,
      serviceTokens: 1, reviewPlaybooks: 1, toolApprovals: 0, automaticMissions: 1,
      scheduledAutomations: 0, unfinishedJobs: 2, artifactFiles: 0,
    });
    expect(state.serialize().equals(before[0])).toBe(true);
    expect(audit.serialize().equals(before[1])).toBe(true);
  } finally {
    state.close(); audit.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("flags standalone evidence in an otherwise clean restore and refuses linked files", () => {
  const root = mkdtempSync(join(tmpdir(), "review-files-"));
  const state = new Database(join(root, "steward_state.db"));
  const audit = new Database(join(root, "steward_audit.db"));
  const review = (...args: string[]) => spawnSync(process.execPath,
    ["scripts/check-restored-grants.mjs", root, ...args], { encoding: "utf8" });
  try {
    applyStateSchemaAndMigrations(state);
    applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
    const artifacts = join(root, "artifacts");
    const observations = join(artifacts, "browser-observer");
    mkdirSync(observations, { recursive: true });
    expect(review("--full").status).toBe(0);
    const file = join(observations, "private-name.png");
    writeFileSync(file, "private-content");
    writeFileSync(join(artifacts, "legacy"), "");
    expect(review().status).toBe(0);
    const result = review("--full");
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).artifactFiles).toBe(2);
    expect(result.stdout + result.stderr).not.toMatch(/private-name|private-content/);
    expect(readFileSync(file, "utf8")).toBe("private-content");
    linkSync(file, join(root, "alias"));
    expect(review("--full").status).toBe(1);
    rmSync(join(root, "alias"));
    if (process.platform !== "win32") {
      symlinkSync(root, join(artifacts, "private-link"));
      const invalid = review("--full");
      expect(invalid.status).toBe(1);
      expect(invalid.stdout).toBe("");
      expect(invalid.stderr).not.toContain("private-link");
      rmSync(artifacts, { recursive: true });
      symlinkSync(root, artifacts);
      expect(review("--full").status).toBe(1);
    }
  } finally {
    state.close();
    audit.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects linked SQLite files and withholds counts when either database fails integrity review", () => {
  const root = mkdtempSync(join(tmpdir(), "review-db-"));
  const statePath = join(root, "steward_state.db");
  const auditPath = join(root, "steward_audit.db");
  const review = (...args: string[]) => spawnSync(process.execPath,
    ["scripts/check-restored-grants.mjs", root, ...args], { encoding: "utf8" });
  const expectBlocked = () => {
    const result = review("--full");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private_marker");
  };
  try {
    const state = new Database(statePath);
    const audit = new Database(auditPath);
    try {
      applyStateSchemaAndMigrations(state);
      applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
      state.pragma("journal_mode = DELETE");
      audit.pragma("journal_mode = DELETE");
    } finally { audit.close(); state.close(); }
    expect(review("--full").status).toBe(0);
    for (const path of [statePath, auditPath]) {
      const alias = join(root, "private_marker");
      linkSync(path, alias);
      expectBlocked();
      rmSync(alias);
      writeFileSync(alias, "");
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        linkSync(alias, path + suffix);
        expectBlocked();
        rmSync(path + suffix);
      }
      rmSync(alias);
      const orphan = new Database(path);
      try {
        orphan.exec(`PRAGMA foreign_keys=OFF;
          CREATE TABLE private_marker_parent(id INTEGER PRIMARY KEY);
          CREATE TABLE private_marker_child(parent INTEGER REFERENCES private_marker_parent(id));
          INSERT INTO private_marker_child VALUES (1)`);
        expectBlocked();
        orphan.exec("DROP TABLE private_marker_child; DROP TABLE private_marker_parent");
      } finally { orphan.close(); }
      // Damage a page outside the tables used by the counts.
      const db = new Database(path);
      let offset: number;
      try {
        db.exec("CREATE TABLE private_marker(n); INSERT INTO private_marker VALUES(42)");
        const page = db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='private_marker'").pluck().get() as number;
        offset = (page - 1) * (db.pragma("page_size", { simple: true }) as number);
      } finally { db.close(); }
      const original = readFileSync(path);
      const damaged = Buffer.from(original);
      damaged[offset] = 0;
      writeFileSync(path, damaged);
      expectBlocked();
      writeFileSync(path, original);
      expect(review("--full").status).toBe(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
