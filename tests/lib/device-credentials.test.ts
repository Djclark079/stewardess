import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceCredential } from "@/lib/state/types";

const { mockStateStore, mockVault } = vi.hoisted(() => ({
  mockStateStore: {
    getDeviceCredentialById: vi.fn(),
    getDeviceById: vi.fn(),
    getDeviceCredentials: vi.fn(),
    upsertDeviceCredential: vi.fn(),
    addAction: vi.fn(),
  },
  mockVault: {
    ensureUnlocked: vi.fn(),
    setSecret: vi.fn(),
  },
}));

vi.mock("@/lib/state/store", () => ({
  stateStore: mockStateStore,
}));

vi.mock("@/lib/security/vault", () => ({
  vault: mockVault,
}));

import { storeDeviceCredential, updateDeviceCredential, markCredentialValidatedFromUse } from "@/lib/adoption/credentials";

const enrollment = { sshHostKey: "SHA256:" + "A".repeat(43), sshPort: 22, origin: "ssh://192.0.2.1:22", siteId: "site.local.default" };

describe("storeDeviceCredential", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStateStore.getDeviceById.mockReturnValue({
      id: "device-1",
      name: "GitLab Server", ip: "192.0.2.1",
    });
    mockVault.ensureUnlocked.mockResolvedValue(true);
    mockVault.setSecret.mockResolvedValue(undefined);
    mockStateStore.upsertDeviceCredential.mockImplementation((credential: DeviceCredential) => credential);
    mockStateStore.addAction.mockResolvedValue(undefined);
  });

  it("does not overwrite a stored SSH credential when the account label changes", async () => {
    mockStateStore.getDeviceCredentials.mockReturnValue([
      {
        id: "cred-admin",
        deviceId: "device-1",
        protocol: "ssh",
        vaultSecretRef: "device.device-1.credential.cred-admin",
        accountLabel: "administrator",
        scopeJson: enrollment,
        status: "provided",
        createdAt: "2026-03-18T00:00:00.000Z",
        updatedAt: "2026-03-18T00:00:00.000Z",
      } satisfies DeviceCredential,
    ]);

    const stored = await storeDeviceCredential({
      deviceId: "device-1",
      protocol: "ssh", scopeJson: enrollment,
      secret: "new-secret",
      accountLabel: "root",
    });

    expect(stored.id).not.toBe("cred-admin");
    expect(stored.vaultSecretRef).not.toBe("device.device-1.credential.cred-admin");
    expect(stored.accountLabel).toBe("root");
    expect(mockVault.setSecret).toHaveBeenCalledWith(stored.vaultSecretRef, "new-secret");
  });

  it("reuses the stored credential record when the account label matches", async () => {
    mockStateStore.getDeviceCredentials.mockReturnValue([
      {
        id: "cred-admin",
        deviceId: "device-1",
        protocol: "ssh",
        vaultSecretRef: "device.device-1.credential.cred-admin",
        accountLabel: "administrator",
        scopeJson: enrollment,
        status: "provided",
        createdAt: "2026-03-18T00:00:00.000Z",
        updatedAt: "2026-03-18T00:00:00.000Z",
      } satisfies DeviceCredential,
    ]);

    const stored = await storeDeviceCredential({
      deviceId: "device-1",
      protocol: "ssh", scopeJson: enrollment,
      secret: "replacement-secret",
      accountLabel: "administrator",
    });

    expect(stored.id).toBe("cred-admin");
    expect(stored.vaultSecretRef).toBe("device.device-1.credential.cred-admin");
    expect(mockVault.setSecret).toHaveBeenCalledWith("device.device-1.credential.cred-admin", "replacement-secret");
  });

  it("requires explicit SSH enrollment and fresh authorization when rebinding", async () => {
    mockStateStore.getDeviceCredentials.mockReturnValue([]);
    const input = { deviceId: "device-1", protocol: "ssh", accountLabel: "operator", secret: "fixture" };
    await expect(storeDeviceCredential(input)).rejects.toThrow("fingerprint");
    await expect(storeDeviceCredential({ ...input, scopeJson: { ...enrollment, sshPort: 0 } })).rejects.toThrow("port");
    expect(mockVault.setSecret).not.toHaveBeenCalled();
    const stored = await storeDeviceCredential({ ...input, scopeJson: { ...enrollment, origin: "other", siteId: "other" } });
    expect(stored.scopeJson).toMatchObject(enrollment);
    mockStateStore.getDeviceCredentialById.mockReturnValue(stored);
    const edit = { deviceId: input.deviceId, credentialId: stored.id };
    for (const changes of [{ accountLabel: "Operator" }, { scopeJson: { sshPort: 2222 } },
      { scopeJson: { sshHostKey: "SHA256:" + "B".repeat(42) + "A" } }]) {
      await expect(updateDeviceCredential({ ...edit, ...changes })).rejects.toThrow(/Re-enter|approve/);
    }
    mockStateStore.getDeviceById.mockReturnValue({ ip: "192.0.2.2" });
    await expect(updateDeviceCredential(edit)).rejects.toThrow("Re-enter");
    mockStateStore.getDeviceCredentialById.mockReturnValue({ ...stored, vaultSecretRef: "changed" });
    expect(await markCredentialValidatedFromUse({ ...edit, method: "ssh.command", expectedCredential: stored })).toBeNull();
  });

  it("derives HTTPS scope from the current device and keeps ports distinct", async () => {
    mockStateStore.getDeviceById.mockReturnValue({ id: "device-1", ip: "192.0.2.1", siteId: "fixture" });
    mockStateStore.getDeviceCredentials.mockReturnValue([]);
    const input = { deviceId: "device-1", protocol: "http-api", accountLabel: "fixture", secret: "test" };
    const first = await storeDeviceCredential({ ...input, scopeJson: { origin: "https://other.invalid", siteId: "other" } });
    expect(first.scopeJson).toMatchObject({ origin: "https://192.0.2.1", siteId: "fixture" });
    mockStateStore.getDeviceCredentials.mockReturnValue([first]);
    const second = await storeDeviceCredential({ ...input, scopeJson: { httpsPort: 5001 } });
    expect(second.id).not.toBe(first.id);
    expect(second.scopeJson.origin).toBe("https://192.0.2.1:5001");
  });
});
