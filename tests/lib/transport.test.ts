import { beforeEach, expect, it, vi } from "vitest";
import { bindTransport, permitsTransport } from "@/lib/credentials/transport";
import { resolveBrowserCredential, resolveMqttPassword } from "@/lib/credentials/session-access";
import { buildWinrmPowerShellScript } from "@/lib/adapters/winrm";
import type { Device, DeviceCredential, ProtocolSessionRecord } from "@/lib/state/types";

const mock = vi.hoisted(() => ({ device: vi.fn(), get: vi.fn(), list: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/state/store", () => ({ stateStore: {
  getDeviceById: mock.device, getDeviceCredentialById: mock.get, getDeviceCredentials: mock.list,
} }));
vi.mock("@/lib/security/vault", () => ({ vault: { getSecret: mock.read } }));

const device = { id: "d", ip: "192.0.2.1" } as Device;
const base = { id: "c", deviceId: device.id, status: "validated", accountLabel: "operator", vaultSecretRef: "test" };
beforeEach(() => {
  vi.clearAllMocks();
  mock.device.mockReturnValue(device);
  mock.read.mockResolvedValue("fixture");
});

it.each(["mqtt", "telnet", "winrm"])("requires exact, unexpired consent for legacy %s", protocol => {
  const scopeJson: Record<string, unknown> = { transportMode: "plaintext", transportPort: 2345, legacyUntil: "2099-01-01" };
  const credential = { ...base, protocol, scopeJson } as DeviceCredential;
  expect(() => bindTransport(device, protocol, scopeJson, false)).toThrow("Acknowledge");
  bindTransport(device, protocol, scopeJson, true);
  const check = (host = device.ip, port = 2345) => permitsTransport(device, credential, host, port, false, false);
  expect(check()).toBe(true);
  expect(check("192.0.2.2")).toBe(false);
  expect(check(device.ip, 2346)).toBe(false);
  expect(permitsTransport(device, credential, device.ip, 2345, true, true)).toBe(false);
  scopeJson.legacyUntil = new Date(0).toISOString();
  expect(check()).toBe(false);
  scopeJson.transportMode = "disabled";
  bindTransport(device, protocol, scopeJson, false);
  expect(scopeJson.legacyUntil).toBeUndefined();
  expect(check()).toBe(false);
});

it("does not silently downgrade TLS or alter Windows trust settings", () => {
  const scopeJson: Record<string, unknown> = {};
  bindTransport(device, "winrm", scopeJson, false);
  const credential = { ...base, protocol: "winrm", scopeJson } as DeviceCredential;
  expect(permitsTransport(device, credential, device.ip, 5986, true, false)).toBe(true);
  expect(permitsTransport(device, credential, device.ip, 5986, true, true)).toBe(false);
  expect(permitsTransport(device, credential, device.ip, 5985, false, false)).toBe(false);
  const script = buildWinrmPowerShellScript({ host: device.ip, username: "test", command: "fixture",
    connection: { port: 5985, useSsl: false, authentication: "negotiate", skipCertChecks: false, hostPlatform: "win32" } });
  expect(script).toContain("[Console]::In.ReadToEnd()");
  expect(script).not.toMatch(/TrustedHosts|SkipCACheck/);
});

it("rechecks MQTT reconnects against the credential, current device, account and security mode", async () => {
  const scopeJson: Record<string, unknown> = {};
  bindTransport(device, "mqtt", scopeJson, false);
  const credential = { ...base, protocol: "mqtt", scopeJson };
  const session: ProtocolSessionRecord = {
    id: "session", desiredState: "active", status: "connected", arbitrationMode: "shared",
    singleConnectionHint: false, keepaliveAllowed: true, createdAt: "now", updatedAt: "now",
    protocol: "mqtt", deviceId: device.id, configJson: { credentialId: "c", deviceId: device.id,
    host: device.ip, url: "mqtts://192.0.2.1:8883", port: 8883, scheme: "mqtts", username: "operator", insecureSkipVerify: false } };
  for (const change of [{ protocol: "ssh" }, { deviceId: "other" }, { accountLabel: "other" }, { status: "provided" }]) {
    mock.get.mockReturnValue({ ...credential, ...change });
    await expect(resolveMqttPassword(session)).rejects.toThrow();
  }
  mock.get.mockReturnValue(credential);
  for (const change of [{ url: "mqtts://192.0.2.2:8883" }, { insecureSkipVerify: true }, { host: "other" }]) {
    await expect(resolveMqttPassword({ ...session, configJson: { ...session.configJson, ...change } })).rejects.toThrow();
  }
  expect(mock.read).not.toHaveBeenCalled();
  expect(await resolveMqttPassword(session)).toBe("fixture");
});

it("reads browser secrets only for the enrolled HTTPS origin and account", async () => {
  const origin = "https://192.0.2.1";
  const credential = { ...base, protocol: "http-api", scopeJson: { origin, siteId: "site.local.default", auth: { mode: "basic" } } };
  mock.list.mockReturnValue([credential]);
  for (const url of ["http://192.0.2.1", origin + ":444", "https://192.0.2.2", "https://other@192.0.2.1"]) {
    expect(await resolveBrowserCredential(device, url)).toEqual({});
  }
  expect(await resolveBrowserCredential(device, origin, "other")).toEqual({});
  expect(mock.read).not.toHaveBeenCalled();
  expect(await resolveBrowserCredential(device, origin)).toMatchObject({ username: "operator", password: "fixture" });
});
