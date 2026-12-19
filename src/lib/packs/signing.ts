import { createPublicKey, verify } from "node:crypto";
import type { PackManifest, PackRecord, PackSignerRecord } from "@/lib/autonomy/types";

export function validSignerKey(pem: string): boolean {
  if (pem.length > 256) return false;
  try {
    const normalized = pem.trim().replaceAll("\r\n", "\n");
    if (!normalized.startsWith("-----BEGIN PUBLIC KEY-----")) return false;
    const key = createPublicKey(normalized);
    return key.asymmetricKeyType === "ed25519"
      && key.export({ type: "spki", format: "pem" }).toString().trim() === normalized;
  } catch {
    return false;
  }
}

export function currentPackTrust<T extends PackRecord>(pack: T, signer?: PackSignerRecord): T {
  if (pack.builtin || pack.trustMode === "unsigned") return pack;
  if (pack.trustMode === "verified" && signer && pack.signerId === signer.id && pack.signature
    && verifyPackSignature({ manifest: pack.manifestJson, signature: pack.signature, signer })) return pack;
  return { ...pack, enabled: false, verificationStatus: "failed", verifiedAt: undefined };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function canonicalizePackManifest(manifest: PackManifest): string {
  return stableStringify(manifest);
}

export function verifyPackSignature(input: {
  manifest: PackManifest;
  signer: PackSignerRecord;
  signature: string;
}): boolean {
  if (!input.signer.enabled || input.signer.algorithm !== "ed25519" || !validSignerKey(input.signer.publicKeyPem)
    || !/^[A-Za-z0-9+/]{86}==$/.test(input.signature)) {
    return false;
  }
  const payload = Buffer.from(canonicalizePackManifest(input.manifest), "utf8");
  const signature = Buffer.from(input.signature, "base64");
  if (signature.toString("base64") !== input.signature) return false;
  try {
    return verify(null, payload, input.signer.publicKeyPem, signature);
  } catch {
    return false;
  }
}
