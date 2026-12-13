import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { canonicalizePackManifest, currentPackTrust, validSignerKey } from "@/lib/packs/signing";
import { validatePackManifest } from "@/lib/autonomy/pack-validation";
import type { PackRecord, PackSignerRecord } from "@/lib/autonomy/types";

const keys = generateKeyPairSync("ed25519");
const pem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
const signer: PackSignerRecord = {
  publicKeyPem: pem, id: "fixture", enabled: true, algorithm: "ed25519", trustScope: "community",
  slug: "example", name: "Example", createdAt: "", updatedAt: "",
};
const manifest = validatePackManifest({
  slug: "sample", name: "Sample", version: "1.0.0", description: "Demo only",
  resources: [{ key: "fixture", title: "Example", type: "lab" }],
});
const pack: PackRecord = {
  ...manifest, id: "demo", enabled: true, builtin: false, kind: "managed", signerId: signer.id,
  verificationStatus: "verified", trustMode: "verified", manifestJson: manifest, installedAt: "", updatedAt: "",
  signature: sign(null, Buffer.from(canonicalizePackManifest(manifest)), keys.privateKey).toString("base64"),
};

it("rejects private, alternate and mixed key material", () => {
  const secret = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  expect(validSignerKey(secret)).toBe(false);
  expect(validSignerKey(pem + secret)).toBe(false);
  expect(validSignerKey(generateKeyPairSync("x25519").publicKey.export({ format: "pem", type: "spki" }).toString())).toBe(false);
});

it("checks current signer, signature and manifest without changing the historical record", () => {
  expect(currentPackTrust(pack, signer).enabled).toBe(true);
  const rotated = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  for (const current of [undefined, { ...signer, enabled: false }, { ...signer, publicKeyPem: rotated }]) {
    expect(currentPackTrust(pack, current)).toMatchObject({ enabled: false, verificationStatus: "failed" });
  }
  expect(currentPackTrust({ ...pack, manifestJson: { ...manifest, name: "Changed" } }, signer).enabled).toBe(false);
  expect(currentPackTrust({ ...pack, signature: pack.signature + "!" }, signer).enabled).toBe(false);
  expect(pack.enabled).toBe(true);
});

it("rejects hidden fields, duplicate resource keys and incompatible manifests", () => {
  expect(() => validatePackManifest({ ...manifest, resources: [{ ...manifest.resources[0], source: "ignored" }] })).toThrow();
  expect(() => validatePackManifest({ ...manifest, resources: [...manifest.resources, ...manifest.resources] })).toThrow();
  expect(() => validatePackManifest({ ...manifest, stewardCompatibility: { minimumVersion: "999.0.0" } })).toThrow();
});
