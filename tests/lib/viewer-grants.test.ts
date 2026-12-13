import { expect, it } from "vitest";
import { requireViewerLease, viewerPrincipal } from "@/lib/remote-desktop/grants";
import { permissionForApiRoute } from "@/lib/auth/rbac";
import type { ProtocolSessionLease } from "@/lib/state/types";
import type { AuthContext } from "@/lib/auth/guard";

const now = Date.now();
const claims = { holder: "user:alice", mode: "command" as const, exp: now + 5000, sessionId: "one", leaseId: "grant" };
const lease = { holder: claims.holder, mode: claims.mode, id: claims.leaseId, sessionId: "one",
  status: "active", expiresAt: new Date(now + 10000).toISOString() } as ProtocolSessionLease;

it("requires administrator authority and an authenticated principal", () => {
  expect(permissionForApiRoute("/api/remote-desktop/sessions/demo/viewer-token", "POST")).toBe("admin");
  const auth = { authorized: true, role: "Admin", user: { id: "alice" } } as AuthContext;
  expect(viewerPrincipal(auth)).toBe("user:alice");
  expect(viewerPrincipal({ ...auth, role: "Operator" })).toBeUndefined();
  expect(viewerPrincipal({ ...auth, authorized: false })).toBeUndefined();
  expect(viewerPrincipal({ ...auth, user: undefined, serviceId: "abc" })).toBe("service:abc");
  expect(requireViewerLease(lease, claims, viewerPrincipal(auth), now)).toBe(lease);
  expect(() => requireViewerLease(lease, claims, "user:bob", now)).toThrow();
  expect(() => requireViewerLease(lease, claims, claims.holder, claims.exp)).toThrow();
  expect(() => requireViewerLease(undefined, claims, claims.holder, now)).toThrow();
});

it.each([{ status: "released" }, { mode: "observe" }, { holder: "other" }, { expiresAt: "invalid" },
  { expiresAt: new Date(now).toISOString() }, { sessionId: "other" }, { id: "replacement" }])(
  "refuses mismatched or inactive grants without renewing them", changes => {
    expect(() => requireViewerLease({ ...lease, ...changes } as ProtocolSessionLease, claims, claims.holder, now)).toThrow();
  });

import { viewerSocketUrl } from "@/lib/remote-desktop/viewer-url";
it("resolves only same-host bridge URLs and requires TLS for proxy paths", () => {
  const path = "/steward-viewer/";
  expect(viewerSocketUrl("https://viewer.invalid", path)).toBe("wss://viewer.invalid/steward-viewer/");
  expect(viewerSocketUrl("https://viewer.invalid:8443", path)).toBe("wss://viewer.invalid:8443/steward-viewer/");
  expect(viewerSocketUrl("http://[::1]:3010", "")).toBe("ws://[::1]:3011/");
  expect(() => viewerSocketUrl("https://viewer.invalid", "wss://elsewhere.invalid")).toThrow();
  expect(() => viewerSocketUrl("http://viewer.invalid", path)).toThrow();
  expect(() => viewerSocketUrl("https://viewer.invalid:65535", "")).toThrow();
});

it("consumes the exact bridge query once and checks the current lease before accepting a socket", async () => {
  const { BridgeTickets } = await import("@/lib/remote-desktop/bridge-tickets");
  const tickets = new BridgeTickets();
  const query = "token=synthetic&mode=command";
  tickets.issue(query, claims, now);
  expect(tickets.consume("/?" + query + "&mode=observe", () => lease, now)).toBe(false);
  expect(tickets.consume("/steward-viewer/?" + query, () => lease, now)).toBe(true);
  expect(tickets.consume("/?" + query, () => lease, now)).toBe(false);
  tickets.issue(query, claims, now);
  expect(tickets.consume("/?" + query, () => null, now)).toBe(false);
  expect(tickets.consume("/?" + query, () => lease, now)).toBe(false);
  tickets.issue(query, { ...claims, exp: now + 60000 }, now);
  expect(tickets.consume("/?" + query, () => ({ ...lease, expiresAt: new Date(now + 60000).toISOString() }), now + 30000)).toBe(false);
});

import { desktopScope, matchesDesktopCredential } from "@/lib/remote-desktop/credential-scope";
import type { DeviceCredential } from "@/lib/state/types";

it("binds desktop credentials to the enrolled site, device, protocol, address and port", () => {
  const device = { id: "fixture", ip: "192.0.2.1" };
  const scopeJson = desktopScope(device, "rdp", undefined);
  const credential: DeviceCredential = { deviceId: device.id, protocol: "rdp", scopeJson, status: "provided",
    id: "test", vaultSecretRef: "fixture", createdAt: "now", updatedAt: "now" };
  expect(matchesDesktopCredential(credential, device, "rdp", 3389)).toBe(true);
  expect(matchesDesktopCredential(credential, device, "rdp", 3390)).toBe(false);
  expect(matchesDesktopCredential(credential, device, "vnc", 3389)).toBe(false);
  for (const patch of [{ id: "other" }, { siteId: "other" }, { ip: "192.0.2.2" }]) {
    expect(matchesDesktopCredential(credential, { ...device, ...patch }, "rdp", 3389)).toBe(false);
  }
  for (const patch of [{ scopeJson: {} }, { status: "invalid" }, { status: "pending" }]) {
    expect(matchesDesktopCredential({ ...credential, ...patch } as DeviceCredential, device, "rdp", 3389)).toBe(false);
  }
  expect(() => desktopScope(device, "vnc", -1)).toThrow();
});
