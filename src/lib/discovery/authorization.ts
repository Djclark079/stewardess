import { isIPv4 } from "node:net";
import { ipv4ToInt, subnetCidrForIp, type LocalIpv4Interface } from "./local";

type Scope = {
  discoveryEnabled: boolean;
  discoveryAllow?: string[];
  discoveryExclude?: string[];
  discoveryInterfaces?: string[];
};

function range(value: string) {
  if (typeof value !== "string") return null;
  const [ip, prefix, extra] = value.split("/");
  if (extra !== undefined || !isIPv4(ip) || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(prefix)) return null;
  const start = ipv4ToInt(ip)!;
  const size = 2 ** (32 - Number(prefix));
  return start % size ? null : { start, end: start + size - 1 };
}

export function validScope(scope: Scope) {
  const { discoveryAllow: allow = [], discoveryExclude: deny = [], discoveryInterfaces: interfaces = [] } = scope;
  return [allow, deny, interfaces].every(list => Array.isArray(list) && list.length <= 128)
    && (!scope.discoveryEnabled || (allow.length > 0 && interfaces.length > 0))
    && [...allow, ...deny].every(value => !!range(value))
    && interfaces.every(value => typeof value === "string" && /^[\w.: -]{1,64}$/.test(value) && value.trim() !== "");
}

export function discoveryAuthorization(scope: Scope, interfaces: LocalIpv4Interface[]) {
  const enabled = scope.discoveryEnabled && validScope(scope);
  const allow = enabled ? (scope.discoveryAllow ?? []).map(value => range(value)!) : [];
  const denied = enabled ? (scope.discoveryExclude ?? []).map(value => range(value)!) : [];
  const attached = interfaces.filter(item => scope.discoveryInterfaces?.includes(item.name) && item.netmask)
    .map(item => subnetCidrForIp(item.ip, item.netmask)).map(cidr => cidr && range(cidr)).filter(Boolean);
  function permits(cidr: string) {
    const target = range(cidr);
    if (!target || !enabled) return false;
    const contains = (r: NonNullable<ReturnType<typeof range>>) => r.start <= target.start && target.end <= r.end;
    return allow.some(contains) && attached.some(r => !!r && contains(r))
      && !denied.some(r => r.start <= target.end && target.start <= r.end);
  }
  // Check interval coverage without expanding a CIDR or contacting any device.
  const exclusions = denied.slice().sort((a, b) => a.start - b.start);
  const usable = attached.some(local => local && allow.some(grant => {
    let start = Math.max(local.start, grant.start);
    const end = Math.min(local.end, grant.end);
    for (const exclusion of exclusions) {
      if (exclusion.start > start) break;
      start = Math.max(start, exclusion.end + 1);
    }
    return start <= end;
  }));
  return {
    usable,
    permits,
    address: (ip: string) => isIPv4(ip) && permits(ip + "/32"),
    // Collectors without per-address controls must never run on a partial grant.
    allAttached: interfaces.length > 0 && interfaces.every(item => {
      const cidr = item.netmask && subnetCidrForIp(item.ip, item.netmask);
      return !!cidr && !!scope.discoveryInterfaces?.includes(item.name) && permits(cidr);
    }),
  };
}

// Snapshot only authority-bearing settings. A revoked cycle cannot resume if
// another interface appears or the original grant is later restored.
type DiscoveryAuthority = Scope & Partial<Record<"enableMdnsDiscovery" | "enableSsdpDiscovery"
  | "enablePacketIntel" | "enableSnmpProbe" | "enableAdvancedNmapFingerprint" | "enableBrowserObservation", boolean>>;

export function discoveryCheckpoint(initial: DiscoveryAuthority, attached: LocalIpv4Interface[]) {
  const stamp = (s: DiscoveryAuthority, interfaces: LocalIpv4Interface[]) => JSON.stringify([
    s.discoveryEnabled, s.discoveryInterfaces, s.discoveryAllow, s.discoveryExclude,
    s.enableMdnsDiscovery, s.enableSsdpDiscovery, s.enablePacketIntel, s.enableSnmpProbe,
    s.enableAdvancedNmapFingerprint, s.enableBrowserObservation,
    interfaces.map(i => JSON.stringify([i.name, i.ip, i.netmask, i.virtual])).sort(),
  ]);
  const expected = stamp(initial, attached);
  let revoked = false;
  return (current: DiscoveryAuthority, interfaces: LocalIpv4Interface[]) => {
    if (revoked || !current.discoveryEnabled || stamp(current, interfaces) !== expected) {
      revoked = true;
      throw Error("Discovery stopped because authorization or attached networks changed");
    }
  };
}

export function authorizedCaptureInterface(settings: DiscoveryAuthority, interfaces: LocalIpv4Interface[]) {
  if (!settings.enablePacketIntel || !discoveryAuthorization(settings, interfaces).allAttached) return null;
  const name = settings.discoveryInterfaces?.find(value => interfaces.some(item => item.name === value));
  return name && name !== "any" && !/^[-0-9]+$/.test(name) ? name : null;
}

// Evaluate saved or draft grants without dispatching a collector or probing a host.
export function coveragePreview(scope: Scope, interfaces: LocalIpv4Interface[]) {
  const enabled = { ...scope, discoveryEnabled: true };
  const preview = discoveryAuthorization(enabled, interfaces);
  const reasons: string[] = [];
  if (!validScope(enabled)) reasons.push("Enter a named interface and canonical IPv4 networks. Check exclusions too.");
  else {
    const missing = enabled.discoveryInterfaces!.filter(name => !interfaces.some(item => item.name === name));
    if (missing.length) reasons.push("Unavailable interfaces: " + missing.join(", "));
    const unfiltered = discoveryAuthorization({ ...enabled, discoveryExclude: [] }, interfaces);
    if (!unfiltered.usable) reasons.push("No selected interface overlaps the allowed networks. Check container placement and attached networks.");
    else if (!preview.usable) reasons.push("Exclusions cover the entire allowed range.");
    else if (!preview.allAttached) reasons.push("Partial scope. Collectors requiring full coverage will stay off.");
  }
  return { usableIfEnabled: preview.usable, allAttachedIfEnabled: preview.allAttached, reasons };
}
