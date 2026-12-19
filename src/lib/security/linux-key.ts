import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const header = Buffer.from("steward-kek-v1:");
const keyPath = "/run/secrets/steward_vault_key";

async function wrappingKey(): Promise<Buffer> {
  const encoded = (await readFile(keyPath, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/i.test(encoded)) throw new Error("Invalid vault wrapping key.");
  return Buffer.from(encoded, "hex");
}

export async function wrapLinuxKey(key: Buffer): Promise<Buffer> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await wrappingKey(), iv);
  cipher.setAAD(header);
  return Buffer.concat([header, iv, cipher.update(key), cipher.final(), cipher.getAuthTag()]);
}

export async function unwrapLinuxKey(blob: Buffer): Promise<Buffer> {
  if (blob.length !== header.length + 12 + 32 + 16 || !blob.subarray(0, header.length).equals(header)) {
    throw new Error("Unsupported vault key format.");
  }
  const start = header.length;
  const decipher = createDecipheriv("aes-256-gcm", await wrappingKey(), blob.subarray(start, start + 12));
  decipher.setAAD(header);
  decipher.setAuthTag(blob.subarray(-16));
  return Buffer.concat([decipher.update(blob.subarray(start + 12, -16)), decipher.final()]);
}
