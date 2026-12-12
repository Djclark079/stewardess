import { mkdtemp, readFile, rm, writeFile, cp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getDb } from "@/lib/state/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ dir: "", key: "", failWrite: false }));
vi.mock("@/lib/state/db", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(":memory:");
  original.applyStateSchemaAndMigrations(db);
  return { getDataDir: () => fixture.dir, getDb: () => db };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: (file: string, encoding: BufferEncoding) =>
      file === "/run/secrets/steward_vault_key" ? fixture.key : fs.readFile(file, encoding),
    rename: async (from: string, to: string) => {
      if (fixture.failWrite) throw new Error("Injected write failure");
      return fs.rename(from, to);
    },
  };
});
vi.mock("@/lib/security/os-keystore", async () => {
  const linux = await import("@/lib/security/linux-key");
  return { protectKey: linux.wrapLinuxKey, unprotectKey: linux.unwrapLinuxKey, platformName: () => "Linux" };
});

let root: string;
async function freshVault(name: string) {
  fixture.dir = path.join(root, name);
  vi.resetModules();
  return (await import("@/lib/security/vault")).vault;
}

beforeEach(async () => {
  getDb().prepare("DELETE FROM metadata WHERE key = 'vault.initialized'").run();
  root = await mkdtemp(path.join(tmpdir(), "steward-test-"));
  fixture.key = "ab".repeat(32);
  fixture.failWrite = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("vault recovery", () => {
  it("commits a batch deletion as one replacement and preserves all credentials on failure", async () => {
    const vault = await freshVault("batch");
    await vault.setSecret("a.access", "first");
    await vault.setSecret("a.refresh", "second");
    await vault.setSecret("b.access", "third");
    const file = path.join(fixture.dir, "vault.enc.json");
    const before = await readFile(file);
    const remove = () => vault.deleteMatchingSecrets(name => name.startsWith("a."));
    fixture.failWrite = true;
    await expect(remove()).rejects.toThrow();
    expect(await readFile(file)).toEqual(before);
    expect(await vault.listSecretKeys()).toEqual(["a.access", "a.refresh", "b.access"]);
    fixture.failWrite = false;
    expect(await remove()).toBe(2);
    expect(await remove()).toBe(0);
    await cp(fixture.dir, path.join(root, "after"), { recursive: true });
    const restored = await freshVault("after");
    expect(await restored.listSecretKeys()).toEqual(["b.access"]);
  });

  it("restores a copied vault with the independent key and serializes changes", async () => {
    const vault = await freshVault("first");
    await Promise.all([vault.setSecret("a", "alpha"), vault.setSecret("b", "beta")]);
    await cp(fixture.dir, path.join(root, "restored"), { recursive: true });
    const restored = await freshVault("restored");
    expect(await restored.getSecret("a")).toBe("alpha");
    expect(await restored.getSecret("b")).toBe("beta");
    expect(await readFile(path.join(fixture.dir, "vault.enc.json"), "utf8")).not.toContain("alpha");
  });

  it("preserves ciphertext after a wrong key and permits retry", async () => {
    await (await freshVault("first")).setSecret("a", "alpha");
    await cp(fixture.dir, path.join(root, "copy"), { recursive: true });
    const vault = await freshVault("copy");
    const file = path.join(fixture.dir, "vault.enc.json");
    const before = await readFile(file);
    fixture.key = "cd".repeat(32);
    expect(await vault.ensureUnlocked()).toBe(false);
    expect(await readFile(file)).toEqual(before);
    fixture.key = "ab".repeat(32);
    expect(await vault.getSecret("a")).toBe("alpha");
  });

  it.each([
    ["vault.meta.json", "vault.enc.json"],
    ["vault.key"],
    ["vault.enc.json"],
    ["vault.key", "vault.enc.json"],
  ])("preserves incomplete or malformed files beginning with %s", async (...files) => {
    const vault = await freshVault(".");
    for (const name of files) await writeFile(path.join(root, name), "truncated");
    expect(await vault.ensureUnlocked()).toBe(false);
    expect((await readdir(root)).sort()).toEqual(files.sort());
    for (const name of files) expect(await readFile(path.join(root, name), "utf8")).toBe("truncated");
  });

  it("refuses to replace a previously initialized vault when both files disappear", async () => {
    const vault = await freshVault("missing");
    getDb().prepare("INSERT INTO metadata (key, value) VALUES ('vault.initialized', '1')").run();
    expect(await vault.ensureUnlocked()).toBe(false);
    expect(await readdir(fixture.dir)).toEqual([]);
  });

  it("keeps committed state on a failed replacement", async () => {
    const vault = await freshVault("first");
    await vault.setSecret("a", "alpha");
    fixture.failWrite = true;
    await expect(vault.setSecret("a", "beta")).rejects.toThrow();
    expect(await vault.getSecret("a")).toBe("alpha");
    expect(await readdir(fixture.dir)).toHaveLength(2);
  });
});
