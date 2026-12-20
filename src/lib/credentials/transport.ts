import { isLocalDevice } from "@/lib/state/site";
import type { Device, DeviceCredential } from "@/lib/state/types";

export type TransportMode = "verified" | "unverified" | "plaintext" | "disabled";

export function managedTransport(protocol: string) {
  return ["mqtt", "winrm", "telnet"].includes(protocol);
}

export function defaultPort(protocol: string, mode: TransportMode) {
  if (protocol === "telnet") return 23;
  if (protocol === "mqtt") return mode === "plaintext" ? 1883 : 8883;
  return mode === "plaintext" ? 5985 : 5986;
}

export function bindTransport(device: Device, protocol: string, scope: Record<string, unknown>, acknowledged: boolean) {
  const mode = scope.transportMode ?? (protocol === "telnet" ? "disabled" : "verified");
  if (mode !== "verified" && mode !== "plaintext" && mode !== "unverified" && mode !== "disabled") {
    throw Error("Unknown transport mode");
  }
  if (protocol === "telnet" && mode !== "plaintext" && mode !== "disabled") throw Error("Telnet has no TLS mode");
  const port = scope.transportPort ?? defaultPort(protocol, mode);
  if (!Number.isInteger(port) || typeof port !== "number" || port < 1 || port > 65535) throw Error("Invalid transport port");
  const legacy = mode === "plaintext" || mode === "unverified";
  if (legacy && !acknowledged) throw Error("Acknowledge the insecure transport warning in Credentials");
  delete scope.acknowledgeInsecure;
  delete scope.legacyUntil;
  if (legacy) scope.legacyUntil = new Date(Date.now() + 30 * 86400_000).toISOString();
  Object.assign(scope, {
    transportMode: mode, transportPort: port, siteId: device.siteId ?? "site.local.default",
    origin: `${protocol}://${device.ip}:${port}`,
  });
}

export function permitsTransport(
  device: Device, credential: DeviceCredential, host: string, port: number, tls: boolean, skipVerify: boolean,
) {
  const scope = credential.scopeJson;
  const mode = !tls ? "plaintext" : skipVerify ? "unverified" : "verified";
  return isLocalDevice(device) && host === device.ip && device.id === credential.deviceId
    && managedTransport(credential.protocol) && scope.siteId === (device.siteId ?? "site.local.default")
    && scope.origin === `${credential.protocol}://${host}:${port}` && scope.transportPort === port
    && scope.transportMode === mode && (mode === "verified"
      || (typeof scope.legacyUntil === "string" && Date.parse(scope.legacyUntil) > Date.now()));
}
