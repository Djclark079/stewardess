import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import { isolatedProfile, profilePayload } from "@/lib/adapters/profile-client";
import { loadAdapterModule, parseManifest } from "@/lib/adapters/loader";
import { BUILTIN_ADAPTERS } from "@/lib/adapters/starter-pack";
import type { PackSignerRecord } from "@/lib/autonomy/types";
import type { Device } from "@/lib/state/types";
import type { AdapterRuntimeContext } from "@/lib/adapters/types";

const source = "module.exports.match = device => device.type === 'server' ? 0.7 : 0";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const signer: PackSignerRecord = {
  id: "fixture", slug: "test", name: "Test", enabled: true, algorithm: "ed25519", trustScope: "trusted",
  publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(), createdAt: "", updatedAt: "",
};
const manifest = parseManifest({ id: "test.profile", name: "test", version: "1.0.0", provides: ["profile"],
  runner: { sdk: "stewardess.profile.v1", signerId: signer.id, signature: "a".repeat(88) } });
manifest.runner!.signature = sign(null, Buffer.from(profilePayload(manifest, source)), privateKey).toString("base64");
const device = { id: "sentinel", ip: "192.0.2.1", type: "server", metadata: { secret: "sentinel" } } as unknown as Device;
const context = {} as AdapterRuntimeContext;

it("loads compiled starter sources only from the bundled identity", async () => {
  for (const bundle of BUILTIN_ADAPTERS) {
    expect(await loadAdapterModule(bundle.dirName, parseManifest(bundle.manifest))).toBeTruthy();
    await expect(loadAdapterModule("custom", bundle.manifest)).rejects.toThrow(/Reserved/);
  }
  await expect(loadAdapterModule("custom", { ...manifest, runner: undefined })).rejects.toThrow(/Unsigned/);
});

it("limits signed profiles to one projection and checks revocation before and after each call", async () => {
  let enabled = true;
  const lookup = () => ({ ...signer, enabled });
  const invoke = vi.fn(async (text: string) => {
    expect(JSON.parse(text)).toEqual({ input: { type: "server" }, source });
    return 0.7;
  });
  const adapter = isolatedProfile(manifest, source, lookup, invoke);
  expect(Object.keys(adapter)).toEqual(["match"]);
  expect(await adapter.match!(device, context)).toMatchObject({ confidence: 0.7, kind: "supporting" });
  invoke.mockImplementationOnce(async () => { enabled = false; return 1; });
  expect(await adapter.match!(device, context)).toBeNull();
  expect(await adapter.match!(device, context)).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("rejects substituted source, identity, permission and untrusted signers", () => {
  expect(() => isolatedProfile(manifest, source + " ", () => signer)).toThrow();
  expect(() => isolatedProfile({ ...manifest, id: "other" }, source, () => signer)).toThrow();
  expect(() => isolatedProfile({ ...manifest, provides: ["protocol"] }, source, () => signer)).toThrow();
  expect(() => isolatedProfile(manifest, source, () => ({ ...signer, trustScope: "community" }))).toThrow();
});
