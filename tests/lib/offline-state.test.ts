import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, userInfo, hostname, homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { applyStateSchemaAndMigrations, applyAuditSchemaAndMigrations } from "@/lib/state/db";
import { expect, it } from "vitest";

it("restores both databases and evidence, rotates only the wrapping key and rejects damaged archives", async () => {
  const root = mkdtempSync(join(tmpdir(), "offline-check-"));
  const path = (name: string) => join(root, name);
  const run = (...args: string[]) => spawnSync(process.execPath, [
    "tools/offline-state.mjs", args[0], ...args.slice(1).map(path),
  ], { encoding: "utf8" });
  try {
    mkdirSync(path("source"));
    for (const name of ["steward_state.db", "steward_audit.db"]) {
      const db = new Database(path("source/" + name));
      db.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('synthetic')");
      db.close();
    }
    const key = randomBytes(32);
    const dataKey = randomBytes(32);
    for (const name of ["backup-key", "next"]) writeFileSync(path(name), randomBytes(32).toString("hex"));
    writeFileSync(path("current"), key.toString("hex"));
    const header = Buffer.from("steward-kek-v1:");
    const iv = randomBytes(12);
    const wrap = createCipheriv("aes-256-gcm", key, iv);
    wrap.setAAD(header);
    writeFileSync(path("source/vault.key"), Buffer.concat([header, iv, wrap.update(dataKey), wrap.final(), wrap.getAuthTag()]));
    const nonce = randomBytes(12);
    const aes = createCipheriv("aes-256-gcm", dataKey, nonce);
    const ciphertext = Buffer.concat([aes.update(JSON.stringify({ version: 1, secrets: { test: "synthetic" } })), aes.final()]);
    writeFileSync(path("source/vault.enc.json"), JSON.stringify({
      iv: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"), authTag: aes.getAuthTag().toString("base64"),
    }));
    mkdirSync(path("source/artifacts"));
    writeFileSync(path("source/artifacts/event"), "evidence");
    const pair = generateKeyPairSync("rsa", { modulusLength: 3072 });
    writeFileSync(path("recipient"), pair.publicKey.export({ type: "spki", format: "pem" }));
    writeFileSync(path("private"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const pin = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("hex");
    const publish = (name: string, fingerprint: string, file = "recipient") => spawnSync(process.execPath, [
      "tools/offline-state.mjs", "backup-public", path("source"), path(name), path(file), path("current"), fingerprint,
    ]);
    // Exercise the real schema, a representative fleet and retained evidence on a separate copy.
    const fleet = new Database(path("source/steward_state.db"));
    const ledger = new Database(path("source/steward_audit.db"));
    try {
      applyStateSchemaAndMigrations(fleet);
      applyAuditSchemaAndMigrations(ledger, { stateDatabase: fleet });
      fleet.exec(`
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<200)
        INSERT INTO devices(id,name,ip,type,status,autonomyTier,firstSeenAt,lastSeenAt,lastChangedAt)
          SELECT 'dev-'||x,'fixture','192.0.2.'||x,'server','online',1,'1','1','1' FROM n;
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10)
        INSERT INTO discovery_observations(id,deviceId,ip,source,evidenceType,confidence,observedAt,expiresAt)
          SELECT id||'-'||x,id,ip,'fixture','fixture',1,'1','2' FROM devices CROSS JOIN n;
        INSERT INTO chat_sessions(id,title,principal,createdAt,updatedAt)
          VALUES('conversation','fixture','user:fixture','1','1');
        INSERT INTO chat_messages(id,sessionId,role,content,createdAt)
          VALUES('message','conversation','user','private-marker','1');
        INSERT INTO chat_images(id,sessionId,principal,content,expiresAt)
          VALUES('image','conversation','user:fixture',zeroblob(1048576),'2000-01-01');
      `);
      ledger.exec(`INSERT INTO durable_jobs(id,kind,payload,status,runAfter,createdAt,updatedAt)
        VALUES ('unfinished','fixture','private-marker','processing','1','1','1')`);
    } finally {
      ledger.close();
      fleet.close();
    }
    expect(publish("wrong-pin", "0".repeat(64)).status).not.toBe(0);
    expect(publish("private-input", pin, "private").status).not.toBe(0);
    expect(publish("sealed", pin).status).toBe(0);
    const recover = (name: string, file = "private") => run("restore-private", "sealed/archive", name, file, "current");
    expect(recover("public-only", "recipient").status).not.toBe(0);
    expect(recover("recovered").status).toBe(0);
    const review = spawnSync(process.execPath, ["scripts/check-restored-grants.mjs",
      path("recovered/state"), "--full"], { encoding: "utf8" });
    expect(review.status).toBe(2);
    expect(review.stdout + review.stderr).not.toContain("private-marker");
    expect(JSON.parse(review.stdout)).toMatchObject({
      sharedObservations: 2000, staleImages: 1, retainedImages: 1, transcriptMessages: 1,
      reviewImageOwnership: 0, unfinishedJobs: 1, artifactFiles: 1,
    });
    const restored = new Database(path("recovered/state/steward_state.db"), { readonly: true });
    try {
      expect(restored.prepare("SELECT count(*) FROM devices").pluck().get()).toBe(200);
      expect(restored.prepare("SELECT content FROM chat_images").pluck().get()).toEqual(Buffer.alloc(1048576));
    } finally { restored.close(); }
    expect(readFileSync(path("recovered/state/artifacts/event"), "utf8")).toBe("evidence");
    writeFileSync(path("sealed/archive/recipient.v1"), randomBytes(384));
    expect(recover("tampered").status).not.toBe(0);
    expect(existsSync(path("tampered/state"))).toBe(false);
    expect(run("backup", "source", "copy", "backup-key", "current").status).toBe(0);
    const restore = (name: string, ...keys: string[]) => run("restore", "copy/archive", name, "backup-key", ...keys);
    expect(restore("plain", "current").status).toBe(0);
    expect(restore("plain", "current").status).not.toBe(0);
    expect(restore("bad", "next").status).not.toBe(0);
    expect(existsSync(path("bad/state"))).toBe(false);
    mkdirSync(path("partial/state"), { recursive: true });
    writeFileSync(path("partial/state/vault.key"), "preserve");
    expect(restore("partial", "current", "next").status).not.toBe(0);
    expect(readFileSync(path("partial/state/vault.key"), "utf8")).toBe("preserve");
    expect(existsSync(path("partial/state/steward_state.db"))).toBe(false);
    expect(restore("rotated", "current", "next").status).toBe(0);
    for (const file of ["vault.enc.json", "artifacts/event", "steward_state.db", "steward_audit.db"]) {
      expect(readFileSync(path("rotated/state/"+file))).toEqual(readFileSync(path("source/"+file)));
    }
    expect(readFileSync(path("rotated/state/vault.key"))).not.toEqual(readFileSync(path("source/vault.key")));
    const db = new Database(path("source/steward_state.db"));
    try {
      db.pragma("journal_mode = WAL");
      db.exec("INSERT INTO marker VALUES ('old'); INSERT INTO marker VALUES ('earlier')");
      db.pragma("wal_checkpoint(RESTART)");
      db.exec("INSERT INTO marker VALUES ('from wal')");
      const audit = new Database(path("source/steward_audit.db"));
      audit.pragma("journal_mode = WAL");
      let writes = 0;
      let onCommit: ((sequence: number) => void) | undefined;
      const timer = setInterval(() => {
        db.prepare("INSERT INTO marker VALUES (?)").run(String(++writes));
        audit.prepare("INSERT INTO marker VALUES (?)").run(String(writes));
        onCommit?.(writes);
        onCommit = undefined;
      }, 2);
      try {
        let previous = 0;
        for (let round = 0; round < 10; round++) {
          // Wait for both commits in this round before starting the snapshot.
          const committed = await new Promise<number>((resolve) => { onCommit = resolve; });
          const archive = "online-" + round;
          const dest = "live-" + round;
          const child = spawn(process.execPath, [
            "tools/offline-state.mjs", "snapshot-public", path("source"), path(archive),
            path("recipient"), path("current"), pin,
          ]);
          expect(await new Promise((resolve, reject) => child.once("exit", resolve).once("error", reject))).toBe(0);
          expect(run("restore-private", archive + "/archive", dest, "private", "current").status).toBe(0);
          expect(readFileSync(path(dest + "/state/artifacts/event"), "utf8")).toBe("evidence");
          expect(readFileSync(path(dest + "/state/vault.enc.json"))).toEqual(readFileSync(path("source/vault.enc.json")));
          const latest = (name: string) => {
            const copy = new Database(path(dest + "/state/steward_" + name + ".db"), { readonly: true });
            try {
              return Number(copy.prepare("SELECT max(CAST(value AS INTEGER)) FROM marker").pluck().get());
            } finally { copy.close(); }
          };
          const sequence = latest("audit");
          expect(writes).toBeGreaterThan(committed);
          expect(sequence).toBeGreaterThanOrEqual(committed);
          expect(sequence).toBeLessThanOrEqual(writes);
          expect(sequence).toBeGreaterThan(previous);
          expect([0, 1]).toContain(latest("state") - sequence);
          previous = sequence;
        }
        expect(writes).toBeGreaterThan(1);
      } finally {
        clearInterval(timer);
        audit.close();
      }
      db.pragma("wal_checkpoint(RESTART)");
      db.exec("INSERT INTO marker VALUES ('after snapshot')");
      const log = readFileSync(path("source/steward_state.db-wal"));
      const stride = log.readUInt32BE(8) + 24;
      expect(log.readUInt32BE(40 + stride)).not.toBe(log.readUInt32BE(16));
      expect(run("backup", "source", "wal", "backup-key", "current").status).toBe(0);
      expect(run("restore", "wal/archive", "wal-copy", "backup-key", "current").status).toBe(0);
      const copy = new Database(path("wal-copy/state/steward_state.db"), { readonly: true });
      try {
        expect(copy.prepare("SELECT value FROM marker").all()).toContainEqual({ value: "from wal" });
      } finally { copy.close(); }
      mkdirSync(path("damaged"));
      for (const name of ["steward_state.db", "steward_audit.db", "vault.key", "vault.enc.json"]) {
        writeFileSync(path("damaged/" + name), readFileSync(path("source/" + name)));
      }
      log.copy(log, 40 + stride, 16, 24);
      writeFileSync(path("damaged/steward_state.db-wal"), log);
      expect(run("backup", "damaged", "invalid-tail", "backup-key", "current").status).not.toBe(0);
    } finally { db.close(); }
    writeFileSync(path("source/steward_state.db-wal"), "truncated");
    expect(run("backup", "source", "bad-wal", "backup-key", "current").status).not.toBe(0);
    expect(existsSync(path("bad-wal/archive"))).toBe(false);
    rmSync(path("source/steward_state.db-wal"));
    const identity = `steward-vault:${userInfo().username}@${hostname()}:${homedir()}`;
    const mask = scryptSync(identity, "steward-fallback-salt", 32);
    const legacy = dataKey.map((byte, i) => byte ^ mask[i]);
    writeFileSync(path("source/vault.key"), legacy);
    expect(run("migrate-linux", "source", "migration", "backup-key", "next").status).toBe(0);
    expect(run("restore", "migration/archive", "migrated", "backup-key", "next").status).toBe(0);
    expect(readFileSync(path("source/vault.key"))).toEqual(legacy);
    expect(readFileSync(path("migrated/state/vault.key")).subarray(0, header.length)).toEqual(header);
    expect(readFileSync(path("migrated/state/vault.enc.json"))).toEqual(readFileSync(path("source/vault.enc.json")));
    writeFileSync(path("source/vault.key"), randomBytes(32));
    expect(run("migrate-linux", "source", "wrong-identity", "backup-key", "next").status).not.toBe(0);
    expect(existsSync(path("wrong-identity/archive"))).toBe(false);
    writeFileSync(path("source/vault.key"), legacy);
    const inconsistent = new Database(path("source/steward_audit.db"));
    inconsistent.exec("PRAGMA foreign_keys = OFF; CREATE TABLE parent(id PRIMARY KEY); CREATE TABLE child(id REFERENCES parent(id)); INSERT INTO child VALUES (42)");
    inconsistent.close();
    expect(run("migrate-linux", "source", "orphan", "backup-key", "next").status).not.toBe(0);
    expect(existsSync(path("orphan/archive"))).toBe(false);
    writeFileSync(path("source/steward_audit.db"), "corrupt");
    expect(run("migrate-linux", "source", "bad-db", "backup-key", "next").status).not.toBe(0);
    expect(existsSync(path("bad-db/archive"))).toBe(false);
    writeFileSync(path("copy/archive/0"), "tampered");
    expect(restore("damaged", "current").status).not.toBe(0);
    expect(existsSync(path("damaged/state"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 60_000);

it("recovers only a verified passphrase vault with a fresh data key and never modifies the source", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-vault-"));
  const path = (name: string) => join(root, name);
  const run = (dest: string) => spawnSync(process.execPath, [
    "tools/offline-state.mjs", "recover-vault", path("old"), path(dest), path("pass"), path("key"),
  ], { encoding: "utf8" });
  try {
    mkdirSync(path("old"));
    const pass = " synthetic secret with spaces ";
    const salt = randomBytes(16);
    const legacy = scryptSync(pass, salt, 32);
    const key = randomBytes(32);
    writeFileSync(path("key"), key.toString("hex"), { mode: 0o600 });
    writeFileSync(path("old/vault.meta.json"), JSON.stringify({ salt: salt.toString("base64") }));
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", legacy, iv);
    const payload = JSON.stringify({ version: 1, secrets: { test: "fixture-only" } });
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const original = JSON.stringify({
      iv: iv.toString("base64"), ciphertext: ciphertext.toString("base64"), authTag: cipher.getAuthTag().toString("base64"),
    });
    writeFileSync(path("old/vault.enc.json"), original);
    writeFileSync(path("pass"), pass.trim(), { mode: 0o600 });
    expect(run("wrong").status).not.toBe(0);
    expect(existsSync(path("wrong/vault-only"))).toBe(false);
    writeFileSync(path("pass"), pass);
    writeFileSync(path("old/vault.key"), "ambiguous");
    expect(run("mixed").status).not.toBe(0);
    rmSync(path("old/vault.key"));
    const result = run("good");
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toMatch(/synthetic secret|fixture-only/);
    expect(run("good").status).not.toBe(0);
    expect(readFileSync(path("old/vault.enc.json"), "utf8")).toBe(original);
    expect(existsSync(path("good/vault-only/vault.meta.json"))).toBe(false);
    const blob = readFileSync(path("good/vault-only/vault.key"));
    const header = Buffer.from("steward-kek-v1:");
    const unwrap = createDecipheriv("aes-256-gcm", key, blob.subarray(header.length, header.length + 12));
    unwrap.setAAD(header);
    unwrap.setAuthTag(blob.subarray(-16));
    const fresh = Buffer.concat([unwrap.update(blob.subarray(header.length + 12, -16)), unwrap.final()]);
    expect(fresh).not.toEqual(legacy);
    const copy = JSON.parse(readFileSync(path("good/vault-only/vault.enc.json"), "utf8"));
    const decrypt = createDecipheriv("aes-256-gcm", fresh, Buffer.from(copy.iv, "base64"));
    decrypt.setAuthTag(Buffer.from(copy.authTag, "base64"));
    expect(Buffer.concat([decrypt.update(Buffer.from(copy.ciphertext, "base64")), decrypt.final()]).toString()).toBe(payload);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("accepts an independent legacy vector and rejects ambiguous field boundaries", () => {
  // Python hashlib.scrypt and Web Crypto AES-GCM with sequential salt and IV bytes.
  const root = mkdtempSync(join(tmpdir(), "legacy-vector-"));
  const path = (name: string) => join(root, name);
  const iv = "AAECAwQFBgcICQoL";
  const ciphertext = "Pb+aT+vPI1/P6kdAEBp69n2is7qEqAu7UzSuqzlMr1zPthzGgXLXEHI0SyM=";
  const authTag = "pqlIeb79sR/xip9CnEYa6g==";
  try {
    mkdirSync(path("source"));
    writeFileSync(path("source/vault.meta.json"), JSON.stringify({ salt: "AAECAwQFBgcICQoLDA0ODw==" }));
    writeFileSync(path("pass"), "fixture-only", { mode: 0o600 });
    writeFileSync(path("key"), randomBytes(32).toString("hex"));
    for (const [name, fields] of Object.entries({
      shifted: { iv: iv.slice(0, -4), ciphertext: iv.slice(-4) + ciphertext, authTag },
      malformed: { iv, ciphertext: ciphertext + "!", authTag },
      valid: { iv, ciphertext, authTag },
    })) {
      const file = path("source/vault.enc.json");
      writeFileSync(file, JSON.stringify(fields));
      const result = spawnSync(process.execPath, ["tools/offline-state.mjs", "recover-vault",
        path("source"), path(name), path("pass"), path("key")]);
      expect(result.status).not.toBeNull();
      expect(result.status === 0).toBe(name === "valid");
      expect(existsSync(path(name + "/vault-only/vault.key"))).toBe(name === "valid");
      expect(readFileSync(file, "utf8")).toBe(JSON.stringify(fields));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
