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

it("serializes overlapping profiles, limits waiting and rejects unloaded results", async () => {
  let finish!: (value: number) => void;
  const invoke = vi.fn(async () => 0.6).mockImplementationOnce(() => new Promise<number>(done => { finish = done; }));
  const profile = isolatedProfile(manifest, source, () => signer, invoke);
  let current = true;
  const transient = { ...context, isCurrent: () => current };
  const first = profile.match!(device, transient);
  await Promise.resolve();
  const revoked = profile.match!(device, transient);
  const second = profile.match!(device, context);
  const third = profile.match!(device, context);
  expect(await profile.match!(device, context)).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(1);
  current = false;
  finish(1);
  expect(await first).toBeNull();
  expect(await revoked).toBeNull();
  expect(await Promise.all([second, third])).toMatchObject([{ confidence: 0.6 }, { confidence: 0.6 }]);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("expires queued work and releases the slot after runner errors", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const invoke = vi.fn(async () => 1)
      .mockImplementationOnce(() => new Promise<number>(resolve => { finish = () => resolve(1); }))
      .mockRejectedValueOnce(Error("runner offline"));
    const profile = isolatedProfile(manifest, source, () => signer, invoke);
    const first = profile.match!(device, context);
    const queued = profile.match!(device, context);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await queued).toBeNull();
    finish();
    await first;
    await expect(profile.match!(device, context)).rejects.toThrow("runner offline");
    expect(await profile.match!(device, context)).toMatchObject({ confidence: 1 });
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it("retains the signed identity when the supplied manifest changes", async () => {
  const copy = structuredClone(manifest);
  const profile = isolatedProfile(copy, source, () => signer, async () => 0.4);
  copy.id = "different";
  expect(await profile.match!(device, context)).toMatchObject({ profileId: manifest.id, adapterId: manifest.id });
});
