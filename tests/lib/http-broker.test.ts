import { beforeEach, expect, it, vi } from "vitest";
import { executeBrokerOperation } from "@/lib/adapters/protocol-broker";
import type { Device, HttpBrokerRequest, OperationSpec } from "@/lib/state/types";

const mock = vi.hoisted(() => ({ read: vi.fn(), request: vi.fn(), validate: vi.fn(), credentials: vi.fn() }));
vi.mock("@/lib/state/store", () => ({ stateStore: { getDeviceCredentials: mock.credentials, logCredentialAccess: vi.fn() } }));
vi.mock("@/lib/security/vault", () => ({ vault: { getSecret: mock.read } }));
vi.mock("@/lib/network/http-client", () => ({ requestText: mock.request }));
vi.mock("@/lib/adoption/credentials", () => ({ markCredentialValidatedFromUse: mock.validate }));
vi.mock("@/lib/web-sessions/manager", () => ({ webSessionManager: { resolveSessionForUrl: async () => undefined } }));
vi.mock("@/lib/protocol-sessions/manager", () => ({ protocolSessionManager: {} }));
vi.mock("@/lib/local-tools/runtime", () => ({ localToolRuntime: {} }));
vi.mock("@/lib/utils/shell", () => ({ runCommand: vi.fn() }));

const secret = "fixture secret+value";
const credential = { deviceId: "d", status: "validated", protocol: "http-api", adapterId: "appliance",
  id: "c", vaultSecretRef: "fixture", scopeJson: { siteId: "site.local.default", origin: "https://192.0.2.10", auth: { mode: "bearer" } } };
function simulate(changes: Partial<HttpBrokerRequest> = {}) {
  const brokerRequest: HttpBrokerRequest = { protocol: "http", method: "GET", path: "/status", ...changes };
  return executeBrokerOperation({ id: "check", kind: "http.request", adapterId: "appliance", brokerRequest } as OperationSpec,
    { id: "d", ip: "192.0.2.10" } as Device, {}, { actor: "user" });
}
beforeEach(() => {
  vi.clearAllMocks();
  mock.credentials.mockReturnValue([credential]);
  mock.read.mockResolvedValue(secret);
});

it.each<Partial<HttpBrokerRequest>>([{ scheme: "http" }, { schemes: ["https", "http"] }, { insecureSkipVerify: true },
  { headers: { HOST: "other.invalid" } }, { path: "//other.invalid" }, { path: "relative" }, { port: 5001 }])(
  "blocks untrusted request settings before vault access %j", async changes => {
    expect(await simulate(changes)).toMatchObject({ handled: true, ok: false, phase: "not-started" });
    expect(mock.read).not.toHaveBeenCalled();
    expect(mock.request).not.toHaveBeenCalled();
  });

it.each([{ status: "invalid" }, { status: "provided" }, { adapterId: "other" }, { deviceId: "other" }])(
  "requires applicable credentials %j", async patch => {
    mock.credentials.mockReturnValue([{ ...credential, ...patch }]);
    expect((await simulate()).ok).toBe(false);
    expect(mock.read).not.toHaveBeenCalled();
  });

it("rejects redirects as authentication evidence and filters reflected credentials", async () => {
  mock.request.mockResolvedValue({ ok: true, statusCode: 302, body: secret });
  const result = await simulate();
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(mock.validate).not.toHaveBeenCalled();
  expect(mock.request).toHaveBeenCalledOnce();
});

it("accepts verified TLS responses without retaining form-encoded query credentials", async () => {
  mock.credentials.mockReturnValue([{ ...credential, scopeJson: { siteId: "site.local.default", origin: "https://192.0.2.10", auth: { mode: "query-param" } } }]);
  mock.request.mockResolvedValue({ ok: true, statusCode: 200, body: "fixture+secret%2Bvalue" });
  const result = await simulate();
  expect(result.ok).toBe(true);
  expect(JSON.stringify(result)).not.toContain("fixture+secret");
  expect(mock.request.mock.calls[0][1].insecureSkipVerify).toBe(false);
  expect(mock.validate).toHaveBeenCalledOnce();
});

it.each(["ssh", "winrm", "powershell-ssh"])("withholds invalid %s credentials before command execution", async protocol => {
  mock.credentials.mockReturnValue([{ ...credential, status: "invalid", protocol, adapterId: protocol }]);
  const result = await executeBrokerOperation({ id: "read", adapterId: protocol,
    brokerRequest: { protocol, argv: ["fixture"] } } as unknown as OperationSpec,
    { id: "d", ip: "192.0.2.10", services: [], protocols: [], metadata: {} } as unknown as Device,
    {}, { actor: "user", allowProvidedCredentials: true });
  expect(result.ok).toBe(false);
  expect(mock.read).not.toHaveBeenCalled();
});

it("rejects remote-site inventory before selecting a credential or starting a transport", async () => {
  const result = await executeBrokerOperation({ id: "fixture" } as OperationSpec,
    { id: "d", siteId: "remote", ip: "192.0.2.10" } as Device, {}, { actor: "user" });
  expect(result).toMatchObject({ ok: false, handled: true, phase: "blocked" });
  expect(mock.credentials).not.toHaveBeenCalled();
  expect(mock.request).not.toHaveBeenCalled();
});

it.each([200, 403])("filters nested response credentials and escaped reflections on HTTP %i", async statusCode => {
  const body = JSON.stringify({ health: "online", items: [{ refreshToken: "hidden-one",
    password: "hidden-two", cookie: "hidden-three", [secret]: secret }] }).replaceAll("fixture", "\\u0066ixture");
  mock.request.mockResolvedValue({ ok: true, statusCode, body });
  const result = await simulate();
  expect(result.ok).toBe(statusCode === 200);
  expect(JSON.stringify(result)).not.toMatch(/hidden-|secret\+value/);
  expect(result.output).toContain("online");
  if (result.ok) expect(result.details?.responseJson).toMatchObject({ health: "online" });
});

it.each(["ssh", "powershell-ssh"])("blocks unpinned or redirected %s before vault access", async protocol => {
  const scope = { origin: "ssh://192.0.2.10:22", siteId: "site.local.default", sshPort: 22, sshHostKey: "SHA256:" + "A".repeat(43) };
  for (const change of [{ sshHostKey: undefined }, { siteId: "other" }, { origin: "ssh://192.0.2.11:22" }, { sshPort: 2222 }]) {
    mock.credentials.mockReturnValue([{ ...credential, protocol, adapterId: protocol, accountLabel: "fixture", scopeJson: { ...scope, ...change } }]);
    const result = await executeBrokerOperation({ id: "read", adapterId: protocol,
      brokerRequest: { protocol, command: "fixture", port: 22 } } as OperationSpec,
      { id: "d", ip: "192.0.2.10" } as Device, {}, { actor: "user" });
    expect(result.ok).toBe(false);
    expect(mock.read).not.toHaveBeenCalled();
  }
});

it.each(["winrm", "telnet", "mqtt"])("blocks unapproved legacy %s before reading a password", async protocol => {
  mock.credentials.mockReturnValue([{ ...credential, protocol, adapterId: protocol, accountLabel: "fixture", scopeJson: {} }]);
  const result = await executeBrokerOperation({ id: "read", adapterId: protocol,
    brokerRequest: { protocol, command: "fixture", useSsl: false, scheme: "mqtt" } } as unknown as OperationSpec,
    { id: "d", ip: "192.0.2.10", services: [], protocols: [], metadata: {} } as unknown as Device, {}, { actor: "user" });
  expect(result.ok).toBe(false);
  expect(mock.read).not.toHaveBeenCalled();
});
