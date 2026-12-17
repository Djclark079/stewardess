import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, unlink, rename, lstat } from "node:fs/promises";
import path from "node:path";
import { getDataDir, getDb } from "@/lib/state/db";
import { platformName, protectKey, unprotectKey } from "@/lib/security/os-keystore";

interface VaultPayload {
  version: number;
  updatedAt: string;
  secrets: Record<string, string>;
}

interface EncryptedEnvelope {
  iv: string;
  authTag: string;
  ciphertext: string;
}

const vaultDir = getDataDir();
const vaultKeyFile = path.join(vaultDir, "vault.key");
const vaultDataFile = path.join(vaultDir, "vault.enc.json");

// Legacy files from the old passphrase-based vault
const legacyMetaFile = path.join(vaultDir, "vault.meta.json");

interface VaultState {
  key: Buffer;
  payload: VaultPayload;
  legacy: boolean;
}

// Next can bundle multiple copies of this module into the same server process.
const shared = globalThis as typeof globalThis & {
  stewardVaults?: Map<string, { state?: VaultState; pending: Promise<void> }>;
};
const vaults = shared.stewardVaults ??= new Map<string, { state?: VaultState; pending: Promise<void> }>();
const runtime = vaults.get(vaultDir) ?? { pending: Promise.resolve(), state: undefined };
vaults.set(vaultDir, runtime);

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = runtime.pending.then(operation);
  runtime.pending = result.then(() => undefined, () => undefined);
  return result;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ensureVaultDir = async () => {
  await mkdir(vaultDir, { recursive: true });
};

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) throw new Error("Invalid vault file.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
};

const encryptPayload = (payload: VaultPayload, key: Buffer): EncryptedEnvelope => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
};

const decryptPayload = (envelope: EncryptedEnvelope, key: Buffer): VaultPayload => {
  for (const value of [envelope.iv, envelope.ciphertext, envelope.authTag]) {
    if (typeof value !== "string" || !value || Buffer.from(value, "base64").toString("base64") !== value) {
      throw new Error("Invalid vault encoding.");
    }
  }
  if (Buffer.from(envelope.authTag, "base64").length !== 16 || Buffer.from(envelope.iv, "base64").length !== 12) {
    throw new Error("Invalid vault envelope.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]);

  return JSON.parse(plaintext.toString("utf8")) as VaultPayload;
};

const defaultPayload = (): VaultPayload => ({
  version: 1,
  updatedAt: new Date().toISOString(),
  secrets: {},
});

async function loadVault(): Promise<VaultState> {
  const [hasKey, hasData, hasLegacy] = await Promise.all(
    [vaultKeyFile, vaultDataFile, legacyMetaFile].map(fileExists),
  );
  if (!hasKey && !hasData && !hasLegacy) {
    const priorState = getDb().prepare(`
      SELECT 1 FROM metadata WHERE key = 'vault.initialized'
      UNION ALL SELECT 1 FROM device_credentials
      UNION ALL SELECT 1 FROM notification_channels WHERE vaultSecretRef IS NOT NULL
      UNION ALL SELECT 1 FROM gateway_bindings WHERE vaultSecretRef IS NOT NULL
      LIMIT 1
    `).get();
    if (priorState) throw new Error("Missing previously initialized vault.");
    const key = randomBytes(32);
    const payload = defaultPayload();
    const blob = await protectKey(key, vaultKeyFile);
    const options = { flag: "wx", mode: 0o600, flush: true };
    await writeFile(vaultKeyFile, blob, options);
    await writeFile(vaultDataFile, JSON.stringify(encryptPayload(payload, key)), options);
    return { key, payload, legacy: false };
  }
  if (!hasKey || !hasData) throw new Error("Incomplete or legacy vault.");

  const blob = await readFile(vaultKeyFile);
  const key = await unprotectKey(blob, vaultKeyFile);
  const envelope = JSON.parse(await readFile(vaultDataFile, "utf8"));
  const payload = decryptPayload(envelope, key);
  if (payload.version !== 1 || !payload.secrets || typeof payload.secrets !== "object"
    || Array.isArray(payload.secrets) || Object.values(payload.secrets).some(value => typeof value !== "string")) {
    throw new Error("Unsupported vault payload.");
  }
  return { key, payload, legacy: blob.length === 32 };
}

async function unlock(): Promise<boolean> {
  if (runtime.state) return true;
  try {
    await ensureVaultDir();
    const loaded = await loadVault();
    getDb().prepare("INSERT OR IGNORE INTO metadata (key, value) VALUES ('vault.initialized', '1')").run();
    runtime.state = loaded;
    return true;
  } catch {
    console.error("Vault locked. Check the mounted key and restore the original vault files if incomplete.");
    return false;
  }
}

function updateSecrets(change: (secrets: Record<string, string>) => number): Promise<number> {
  return serialize(async () => {
    if (!await unlock() || !runtime.state) throw new Error("Vault is unavailable. Check recovery status.");
    const { key, payload } = runtime.state;
    const secrets = { ...payload.secrets };
    const count = change(secrets);
    if (!count) return 0;

    const next = { ...payload, secrets, updatedAt: new Date().toISOString() };
    const temporary = vaultDataFile + "." + randomBytes(16).toString("hex");
    try {
      await writeFile(temporary, JSON.stringify(encryptPayload(next, key)), {
        flag: "wx", mode: 0o600, flush: true,
      });
      await rename(temporary, vaultDataFile);
      runtime.state.payload = next;
      return count;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  });
}

export const vault = {
  async isInitialized(): Promise<boolean> {
    return fileExists(vaultKeyFile);
  },
  isUnlocked(): boolean {
    return Boolean(runtime.state);
  },
  protection(): string {
    return platformName(runtime.state?.legacy);
  },
  ensureUnlocked(): Promise<boolean> {
    return serialize(unlock);
  },
  async setSecret(key: string, value: string): Promise<void> {
    await updateSecrets(secrets => {
      Object.defineProperty(secrets, key, { value, enumerable: true, configurable: true });
      return 1;
    });
  },
  async deleteSecret(key: string): Promise<void> {
    await this.deleteMatchingSecrets(name => name === key);
  },
  deleteMatchingSecrets(matches: (name: string) => boolean): Promise<number> {
    return updateSecrets(secrets => {
      const names = Object.keys(secrets).filter(matches);
      for (const name of names) delete secrets[name];
      return names.length;
    });
  },
  async getSecret(key: string): Promise<string | undefined> {
    if (!await this.ensureUnlocked()) return undefined;
    const secrets = runtime.state?.payload.secrets;
    return secrets && Object.hasOwn(secrets, key) ? secrets[key] : undefined;
  },
  async listSecretKeys(): Promise<string[]> {
    if (!await this.ensureUnlocked()) return [];
    return Object.keys(runtime.state?.payload.secrets ?? {}).sort();
  },
};
