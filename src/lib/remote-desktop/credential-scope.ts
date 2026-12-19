import { isIPv4 } from "node:net";
import type { DeviceCredential } from "@/lib/state/types";
import type { RemoteDesktopProtocol } from "./types";

type Target = { ip: string; siteId?: string };

export function desktopScope(device: Target, protocol: RemoteDesktopProtocol, port: unknown) {
  const selected = port ?? (protocol === "rdp" ? 3389 : 5900);
  if (!isIPv4(device.ip) || typeof selected !== "number" || !Number.isInteger(selected)
    || selected < 1 || selected > 65535) throw Error("Invalid desktop credential target");
  return { siteId: device.siteId ?? "site.local.default", origin: `${protocol}://${device.ip}:${selected}` };
}

export function matchesDesktopCredential(credential: DeviceCredential, device: Target & { id: string },
  protocol: RemoteDesktopProtocol, port: number) {
  if (credential.deviceId !== device.id || credential.protocol !== protocol
    || !["provided", "validated"].includes(credential.status)) return false;
  const target = desktopScope(device, protocol, port);
  return credential.scopeJson?.siteId === target.siteId && credential.scopeJson.origin === target.origin;
}
