import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, userInfo, hostname, homedir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";

it("restores both databases and evidence, rotates only the wrapping key and rejects damaged archives", () => {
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
    expect(run("backup", "source", "copy", "backup-key", "current").status).toBe(0);
    const restore = (name: string, ...keys: string[]) => run("restore", "copy/archive", name, "backup-key", ...keys);
    expect(restore("plain", "current").status).toBe(0);
    expect(restore("plain", "current").status).not.toBe(0);
    expect(restore("bad", "next").status).not.toBe(0);
    expect(existsSync(path("bad/state"))).toBe(false);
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
    writeFileSync(path("source/steward_audit.db"), "corrupt");
    expect(run("migrate-linux", "source", "bad-db", "backup-key", "next").status).not.toBe(0);
    expect(existsSync(path("bad-db/archive"))).toBe(false);
    writeFileSync(path("copy/archive/0"), "tampered");
    expect(restore("damaged", "current").status).not.toBe(0);
    expect(existsSync(path("damaged/state"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
