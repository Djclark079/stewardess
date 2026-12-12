// Offline only. Mount the source read-only and use a separate, private destination.
// No environment configuration and no key material on the command line.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";

const header = Buffer.from("steward-kek-v1:");
const format = Buffer.from("stewardess-backup-v1");
const exclusive = { flag: "wx", mode: 0o600, flush: true };
const assert = (ok, reason) => { if (!ok) throw new Error(reason); };

async function readKey(file) {
  const value = (await readFile(file, "utf8")).trim();
  assert(/^[a-f0-9]{64}$/i.test(value), "Expected 32-byte hex key");
  return Buffer.from(value, "hex");
}

function seal(data, key, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([aad, iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

function open(data, key, aad) {
  assert(data.length >= aad.length + 28 && data.subarray(0, aad.length).equals(aad), "Unrecognized format");
  const start = aad.length;
  const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(start, start + 12));
  cipher.setAAD(aad);
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(start + 12, -16)), cipher.final()]);
}

async function verifyVault(root, key) {
  const dataKey = open(await readFile(join(root, "vault.key")), key, header);
  const envelope = JSON.parse(await readFile(join(root, "vault.enc.json"), "utf8"));
  const payload = JSON.parse(open(Buffer.concat(["iv", "ciphertext", "authTag"].map(
    name => Buffer.from(envelope[name], "base64"),
  )), dataKey, Buffer.alloc(0)).toString("utf8"));
  assert(payload.version === 1 && payload.secrets && typeof payload.secrets === "object"
    && !Array.isArray(payload.secrets) && Object.values(payload.secrets).every(v => typeof v === "string"), "Invalid vault");
  return dataKey;
}

async function* files(root, prefix = "") {
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const name = join(prefix, entry.name);
    if (entry.isDirectory()) yield* files(root, name);
    else {
      assert(entry.isFile(), "Links and special files are unsupported");
      yield name;
    }
  }
}

async function backup(root, dest, key, vaultKey) {
  const entries = [];
  for await (const name of files(root)) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name));
    await pipeline(createReadStream(join(root, name)), cipher,
      createWriteStream(join(dest, String(entries.length)), { flags: "wx", mode: 0o600 }));
    entries.push({ name, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex") });
  }
  const names = new Set(entries.map(e => e.name));
  for (const file of ["steward_state.db", "steward_audit.db", "vault.key", "vault.enc.json"]) {
    assert(names.has(file), "Incomplete state. Both databases and an initialized mounted-key vault are required.");
  }
  await verifyVault(root, vaultKey);
  const manifest = JSON.stringify({ version: 1, at: new Date().toISOString(), entries });
  await writeFile(join(dest, "manifest"), seal(Buffer.from(manifest), key, format), exclusive);
}

async function restore(root, dest, key, vaultKey, nextKey) {
  const manifest = JSON.parse(open(await readFile(join(root, "manifest")), key, format).toString("utf8"));
  assert(manifest.version === 1 && Array.isArray(manifest.entries), "Unsupported backup");
  for (const [index, entry] of manifest.entries.entries()) {
    const target = resolve(dest, entry.name);
    assert(target.startsWith(dest + sep) && entry.tag.length === 32 && entry.iv.length === 24, "Invalid manifest");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "hex"));
    cipher.setAAD(Buffer.from(entry.name));
    cipher.setAuthTag(Buffer.from(entry.tag, "hex"));
    await pipeline(createReadStream(join(root, String(index))), cipher,
      createWriteStream(target, { flags: "wx", mode: 0o600 }));
  }
  for (const file of ["steward_state.db", "steward_audit.db"]) {
    const path = join(dest, file);
    assert((await lstat(path)).size > 0, "Empty database");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("PRAGMA integrity_check").all();
      assert(rows.length === 1 && rows[0].integrity_check === "ok", "Database integrity check failed");
    } finally { db.close(); }
  }
  const dataKey = await verifyVault(dest, vaultKey);
  if (nextKey) {
    assert(!nextKey.equals(key) && !nextKey.equals(vaultKey), "Use a new independent key");
    const candidate = join(dest, "vault.key.next");
    await writeFile(candidate, seal(dataKey, nextKey, header), exclusive);
    await rename(candidate, join(dest, "vault.key"));
    await verifyVault(dest, nextKey);
  }
}

async function main() {
  const [mode, input, output, secret, wrapping, next, ...extra] = process.argv.slice(2);
  assert(["backup", "restore"].includes(mode) && wrapping && !extra.length && (!next || mode === "restore"),
    "Usage: offline-state.mjs backup|restore SOURCE NEW_DIRECTORY BACKUP_KEY_FILE VAULT_KEY_FILE [NEW_VAULT_KEY_FILE]");
  const root = await realpath(input);
  const dest = join(await realpath(dirname(resolve(output))), resolve(output).split(sep).at(-1));
  assert(root !== dest && !dest.startsWith(root + sep), "Destination must be outside the source");
  for (const path of [secret, wrapping, next].filter(Boolean)) {
    assert(!(await realpath(path)).startsWith(root + sep), "Keep keys outside the source");
  }
  const key = await readKey(secret);
  const vaultKey = await readKey(wrapping);
  assert(!key.equals(vaultKey), "Use independent keys");
  // Reserve the new path exclusively. Never merge with or replace an existing installation.
  await mkdir(dest, { mode: 0o700 });
  const stage = await mkdtemp(join(dest, ".staging-"));
  try {
    if (mode === "backup") await backup(root, stage, key, vaultKey);
    else await restore(root, stage, key, vaultKey, next ? await readKey(next) : undefined);
    await rename(stage, join(dest, mode === "backup" ? "archive" : "state"));
    console.log(mode === "backup" ? "Backup created. Verify by restoring to a new directory." : "Verified restored state.");
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
main().catch(error => {
  console.error("Offline operation failed.", error.code ?? "Check input files, integrity and key pairing.");
  process.exitCode = 1;
});
