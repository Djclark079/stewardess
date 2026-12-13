import type { Device } from "./types";

// Legacy rows without a site predate federation. Never infer membership from an address.
export function isLocalDevice(device: Pick<Device, "siteId">) {
  return device.siteId === undefined || device.siteId === "site.local.default";
}
