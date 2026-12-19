// Except for the scheduler-only snapshot mode, stop all writers. Mount the source read-only and use a separate, private destination.
// No environment configuration and no key material on the command line.
import { createHash, createPublicKey, publicEncrypt, privateDecrypt, createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open as openFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir, hostname, homedir, userInfo } from "node:os";
import { pipeline } from "node:stream/promises";
import { DatabaseSync, backup as copyDatabase } from "node:sqlite";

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
  return verifyPayload(root, dataKey);
}

// The caller must run under the original Linux service identity. Never try
// alternative identities or accept key material from command-line arguments.
async function legacyKey(root) {
  const blob = await readFile(join(root, "vault.key"));
  assert(blob.length === 32, "Expected a legacy Linux key");
  const identity = `steward-vault:${userInfo().username}@${hostname()}:${homedir()}`;
  const mask = scryptSync(identity, "steward-fallback-salt", 32);
  return verifyPayload(root, blob.map((byte, i) => byte ^ mask[i]));
}

async function verifyPayload(root, dataKey) {
  await readPayload(root, dataKey);
  return dataKey;
}

async function readPayload(root, dataKey) {
  assert(dataKey.length === 32, "Unexpected key length");
  const envelope = JSON.parse(await readFile(join(root, "vault.enc.json"), "utf8"));
  const parts = ["iv", "ciphertext", "authTag"].map(name => {
    const value = envelope[name];
    assert(typeof value === "string" && value.length > 0, "Missing vault field");
    const decoded = Buffer.from(value, "base64");
    assert(decoded.toString("base64") === value, "Invalid vault encoding");
    return decoded;
  });
  assert(parts[0].length === 12 && parts[2].length === 16, "Invalid vault envelope");
  const payload = JSON.parse(open(Buffer.concat(parts), dataKey, Buffer.alloc(0)).toString("utf8"));
  assert(payload.version === 1 && payload.secrets && typeof payload.secrets === "object"
    && !Array.isArray(payload.secrets) && Object.values(payload.secrets).every(v => typeof v === "string"), "Invalid vault");
  return payload;
}

// Passphrase-era releases stored either state.json or steward.db. Recover only
// the vault and never present either historical database as current state.
async function recoverVault(root, stage, passFile, vaultKey) {
  const before = await inventory(root);
  assert(before.has("vault.meta.json") && before.has("vault.enc.json")
    && !before.has("vault.key") && !before.has("vault.key.next"), "Ambiguous vault");
  const info = await lstat(passFile);
  assert(info.isFile() && info.nlink === 1 && !(info.mode & 0o077) && info.size > 0, "Private file required");
  const meta = JSON.parse(await readFile(join(root, "vault.meta.json"), "utf8"));
  const salt = Buffer.from(meta.salt, "base64");
  assert(salt.length === 16 && salt.toString("base64") === meta.salt, "Invalid legacy salt");
  const pass = await readFile(passFile);
  const dataKey = randomBytes(32);
  let original;
  try {
    const legacy = scryptSync(pass, salt, 32);
    try { original = await readPayload(root, legacy); }
    finally { legacy.fill(0); }
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", dataKey, nonce);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(original)), cipher.final()]);
    await writeFile(join(stage, "vault.enc.json"), JSON.stringify({
      iv: nonce.toString("base64"), ciphertext: encrypted.toString("base64"), authTag: cipher.getAuthTag().toString("base64"),
    }), exclusive);
    await writeFile(join(stage, "vault.key"), seal(dataKey, vaultKey, header), exclusive);
    const restored = await verifyVault(stage, vaultKey);
    try {
      assert(JSON.stringify(await readPayload(stage, restored)) === JSON.stringify(original), "Recovery mismatch");
    } finally { restored.fill(0); }
    const after = await inventory(root);
    assert(after.size === before.size && [...before].every(([name, stamp]) => after.get(name) === stamp),
      "Source changed during recovery");
  } finally {
    dataKey.fill(0);
    pass.fill(0);
  }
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

async function inventory(root) {
  const result = new Map();
  for await (const name of files(root)) {
    const stat = await lstat(join(root, name), { bigint: true });
    assert(stat.isFile() && stat.nlink === 1n, "Expected regular files without hard links");
    result.set(name, [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":"));
  }
  return result;
}

const databases = ["steward_state.db", "steward_audit.db"];

// Pin two WAL read transactions. If state did not commit between the two
// reads, the snapshots overlap at the instant the audit read began.
async function snapshot(root, temp) {
  const handles = [];
  function reader(name) {
    const db = new DatabaseSync(join(root, name), { readOnly: true });
    handles.push(db);
    db.exec("PRAGMA busy_timeout = 1000");
    assert(db.prepare("PRAGMA journal_mode").get().journal_mode === "wal", "Expected WAL");
    return db;
  }
  try {
    const observer = reader(databases[0]);
    const sources = databases.map(reader);
    const version = observer.prepare("PRAGMA data_version");
    for (let attempt = 0; attempt < 10; attempt++) {
      const start = version.get().data_version;
      for (const db of sources) db.exec("BEGIN; SELECT count(*) FROM sqlite_schema");
      if (start === version.get().data_version) {
        for (const [i, db] of sources.entries()) await copyDatabase(db, join(temp, databases[i]));
        return;
      }
      for (const db of sources) db.exec("ROLLBACK");
    }
    throw Error("Could not pin databases");
  } finally {
    for (const db of handles.reverse()) db.close();
  }
}

async function backup(root, dest, key, vaultKey, migrate, temp) {
  async function capture() {
    const files = await inventory(root);
    if (temp) for (const name of databases) {
      assert(files.has(name), "Missing database");
      // Allow SQLite writes but reject database replacement.
      files.set(name, files.get(name).split(":").slice(0, 2).join(":"));
      files.delete(name + "-shm");
      files.delete(name + "-wal");
    }
    return files;
  }
  const before = await capture();
  if (temp) await snapshot(root, temp);
  assert(!before.has("vault.meta.json"), "Passphrase vaults require separate recovery");
  const replacement = migrate ? seal(await legacyKey(root), vaultKey, header) : null;
  if (!migrate) await verifyVault(root, vaultKey);
  const entries = [];
  for (const name of before.keys()) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name));
    const input = name === "vault.key" && replacement ? [replacement] : createReadStream(join(temp && databases.includes(name) ? temp : root, name));
    await pipeline(input, cipher,
      createWriteStream(join(dest, String(entries.length)), { flags: "wx", mode: 0o600 }));
    entries.push({ name, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex") });
  }
  const names = new Set(entries.map(e => e.name));
  for (const file of ["steward_state.db", "steward_audit.db", "vault.key", "vault.enc.json"]) {
    assert(names.has(file), "Incomplete state. Both databases and an initialized mounted-key vault are required.");
  }
  const after = await capture();
  assert(after.size === before.size && [...before].every(([file, stamp]) => after.get(file) === stamp),
    "Source changed during backup");
  const manifest = JSON.stringify({ version: 1, at: new Date().toISOString(), entries });
  await writeFile(join(dest, "manifest"), seal(Buffer.from(manifest), key, format), exclusive);
}

// SQLite can silently ignore a partial WAL. Require a complete series of
// committed frames. Let SQLite validate salts and checksums on the staged copy.
async function checkWal(path) {
  const wal = await openFile(path + "-wal", "r").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!wal) return;
  try {
    const { size } = await wal.stat();
    if (!size) return;
    const header = Buffer.alloc(32);
    assert((await wal.read(header, 0, 32, 0)).bytesRead === 32, "Truncated WAL");
    const page = header.readUInt32BE(8);
    const frames = (size - 32) / (page + 24);
    assert(page >= 512 && page <= 65536 && (page & (page - 1)) === 0
      && Number.isInteger(frames) && frames > 0, "Invalid WAL size");
    const db = new DatabaseSync(path);
    try {
      const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      assert(row.busy === 0 && row.log > 0 && row.log <= frames && row.checkpointed === row.log, "Incomplete WAL");
      // On restart SQLite reuses the file. An older generation can occupy
      // the tail. Never ignore an unvalidated frame from the current cycle.
      const generation = header.readUInt32BE(16);
      const sequence = header.readUInt32BE(12);
      const salts = Buffer.alloc(8);
      let previousAge = 0;
      for (let i = row.log; i < frames; i++) {
        const offset = 32 + i * (page + 24) + 8;
        assert((await wal.read(salts, 0, 8, offset)).bytesRead === 8, "Missing WAL salt");
        const age = (generation - salts.readUInt32BE(0)) >>> 0;
        assert(age > 0 && age >= previousAge && age <= sequence
          && salts.readUInt32BE(4) !== header.readUInt32BE(20), "Unverified WAL tail");
        previousAge = age;
      }
    } finally { db.close(); }
  } finally { await wal.close(); }
}

async function restore(root, dest, key, vaultKey, nextKey) {
  const archive = await inventory(root);
  assert(archive.has("manifest"), "Missing manifest");
  const manifest = JSON.parse(open(await readFile(join(root, "manifest")), key, format).toString("utf8"));
  assert(manifest.version === 1 && Array.isArray(manifest.entries), "Unsupported backup");
  for (const [index, entry] of manifest.entries.entries()) {
    assert(archive.has(String(index)), "Missing backup component");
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
    // Shared memory is an ephemeral WAL index. Rebuild it only in the new copy.
    await rm(path + "-shm", { force: true });
    await checkWal(path);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("PRAGMA integrity_check").all();
      assert(rows.length === 1 && rows[0].integrity_check === "ok", "Database integrity check failed");
      assert(!db.prepare("PRAGMA foreign_key_check").get(), "Database references are inconsistent");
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

const oaep = { oaepHash: "sha256", oaepLabel: Buffer.from("stewardess-backup-key-v1") };

async function publicRecipient(file, fingerprint) {
  const pem = (await readFile(file, "utf8")).trim();
  assert(/^-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----$/.test(pem), "Expected public key");
  const recipient = createPublicKey(pem);
  assert(recipient.asymmetricKeyType === "rsa" && recipient.asymmetricKeyDetails.modulusLength >= 3072,
    "RSA public key of at least 3072 bits required");
  const actual = createHash("sha256").update(recipient.export({ type: "spki", format: "der" })).digest("hex");
  assert(actual === fingerprint, "Backup recipient changed");
  return recipient;
}

async function recoverArchiveKey(file, root) {
  const info = await lstat(file);
  assert(info.isFile() && info.nlink === 1 && !(info.mode & 0o077), "Private recovery file required");
  const wrapped = join(root, "recipient.v1");
  const metadata = await lstat(wrapped);
  assert(metadata.isFile() && metadata.nlink === 1 && metadata.size <= 2048, "Invalid recipient record");
  const key = privateDecrypt({ ...oaep, key: await readFile(file) }, await readFile(wrapped));
  assert(key.length === 32, "Invalid archive key");
  return key;
}

async function main() {
  const [mode, input, output, secret, wrapping, next, ...extra] = process.argv.slice(2);
  const recipientMode = mode === "backup-public" || mode === "snapshot-public";
  const restoreMode = mode === "restore" || mode === "restore-private";
  assert((recipientMode || restoreMode || ["backup", "migrate-linux", "recover-vault"].includes(mode))
    && wrapping && !extra.length && (recipientMode ? Boolean(next) : !next || restoreMode),
    "Usage: offline-state.mjs backup|migrate-linux|restore SOURCE NEW_DIRECTORY BACKUP_KEY_FILE VAULT_KEY_FILE [NEW_VAULT_KEY_FILE] or recover-vault SOURCE NEW_DIRECTORY PASSPHRASE_FILE NEW_VAULT_KEY_FILE");
  const root = await realpath(input);
  const dest = join(await realpath(dirname(resolve(output))), resolve(output).split(sep).at(-1));
  assert(root !== dest && !dest.startsWith(root + sep), "Destination must be outside the source");
  for (const path of [secret, wrapping, restoreMode && next].filter(Boolean)) {
    assert(!(await realpath(path)).startsWith(root + sep), "Keep keys outside the source");
  }
  assert(await realpath(secret) !== await realpath(wrapping), "Independent key files required");
  const recipient = recipientMode ? await publicRecipient(secret, next) : null;
  const key = recipient ? randomBytes(32) : mode === "restore-private" ? await recoverArchiveKey(secret, root)
    : mode === "recover-vault" ? null : await readKey(secret);
  const vaultKey = await readKey(wrapping);
  assert(!key?.equals(vaultKey), "Use independent keys");
  // Reserve the new path exclusively. Never merge with or replace an existing installation.
  await mkdir(dest, { mode: 0o700 });
  const stage = await mkdtemp(join(dest, ".staging-"));
  try {
    if (mode === "recover-vault") {
      await recoverVault(root, stage, secret, vaultKey);
      await rename(stage, join(dest, "vault-only"));
      console.log("Verified vault only. State and audit data require separate migration.");
    } else if (restoreMode) {
      await restore(root, stage, key, vaultKey, next ? await readKey(next) : undefined);
      await rename(stage, join(dest, "state"));
      console.log("Verified restored state.");
    } else {
      const temp = mode === "snapshot-public" ? await mkdtemp(join(tmpdir(), ".snapshot-")) : null;
      try {
        await backup(root, stage, key, vaultKey, mode === "migrate-linux", temp);
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true });
      }
      if (recipient) {
        const wrapped = publicEncrypt({ ...oaep, key: recipient }, key);
        await writeFile(join(stage, "recipient.v1"), wrapped, exclusive);
        assert((await readFile(join(stage, "recipient.v1"))).equals(wrapped), "Recipient write failed");
      }
      // Plaintext verification must stay off the archive mount.
      const check = await mkdtemp(join(recipient ? tmpdir() : dest, ".verify-"));
      try {
        await restore(stage, check, key, vaultKey);
      } finally {
        await rm(check, { recursive: true, force: true });
      }
      await rename(stage, join(dest, "archive"));
      console.log("Backup verified by restoring to temporary storage.");
    }
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  } finally {
    key?.fill(0);
    vaultKey.fill(0);
  }
}
main().catch(error => {
  console.error("Offline operation failed.", error.code ?? "Check input files, integrity and key pairing.");
  process.exitCode = 1;
});
