import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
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
    writeFileSync(path("copy/archive/0"), "tampered");
    expect(restore("damaged", "current").status).not.toBe(0);
    expect(existsSync(path("damaged/state"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
