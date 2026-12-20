import { expect, it } from "vitest";
import { coveragePreview, discoveryAuthorization, discoveryCheckpoint, validScope } from "@/lib/discovery/authorization";

const fixture = [{ name: "lab", ip: "192.0.2.2", netmask: "255.255.255.0", virtual: false }];
const policy = { discoveryEnabled: true, discoveryAllow: ["192.0.2.0/24"], discoveryInterfaces: ["lab"] };

it("denies an entire range if any excluded address would be included", () => {
  const scope = discoveryAuthorization({ ...policy, discoveryExclude: ["192.0.2.10/32"] }, fixture);
  expect(scope.address("192.0.2.10")).toBe(false);
  expect(scope.address("192.0.2.11")).toBe(true);
  expect(scope.permits("192.0.2.0/24")).toBe(false);
  expect(scope.permits("192.0.2.0/23")).toBe(false);
  expect(scope.allAttached).toBe(false);
  expect(scope.address("192.0.2.11junk")).toBe(false);
  expect(scope.address("::ffff:192.0.2.11")).toBe(false);
});

it("requires a named attached interface and canonical ranges", () => {
  expect(validScope({ ...policy, discoveryAllow: [] })).toBe(false);
  expect(validScope({ ...policy, discoveryExclude: ["192.0.2.5/24"] })).toBe(false);
  expect(validScope({ ...policy, discoveryInterfaces: [] })).toBe(false);
  expect(discoveryAuthorization(policy, []).address("192.0.2.20")).toBe(false);
  expect(discoveryAuthorization({ ...policy, discoveryEnabled: false }, fixture).allAttached).toBe(false);
  expect(discoveryAuthorization(policy, fixture).allAttached).toBe(true);
  const extra = discoveryAuthorization(policy, [...fixture, { ...fixture[0], ip: "198.51.100.2", name: "other" }]);
  expect(extra.allAttached).toBe(false);
  expect(extra.address("198.51.100.11")).toBe(false);
});

it.each(["", "bad", "192.0.2.0/33", "192.0.2.0/24/0", "192.0.2.0/024", "0.0.0.0/-1"])(
  "fails closed on malformed exclusion %s", cidr => {
    expect(discoveryAuthorization({ ...policy, discoveryExclude: [cidr] }, fixture).address("192.0.2.20")).toBe(false);
  });

it("previews the effective grant after subtracting overlapping and adjacent exclusions", () => {
  const denied = ["192.0.2.128/25", "192.0.2.0/26", "192.0.2.64/26", "192.0.2.0/27"];
  expect(discoveryAuthorization({ ...policy, discoveryExclude: denied }, fixture).usable).toBe(false);
  expect(discoveryAuthorization({ ...policy, discoveryExclude: denied.slice(1) }, fixture).usable).toBe(true);
  expect(discoveryAuthorization({ ...policy, discoveryInterfaces: ["absent"] }, fixture).usable).toBe(false);
  expect(discoveryAuthorization({ ...policy, discoveryAllow: ["198.51.100.0/24"] }, fixture).usable).toBe(false);
  expect(discoveryAuthorization({ ...policy, discoveryEnabled: false }, fixture).usable).toBe(false);
});

it.each(["bridge", "host", "rootless"])("stops a simulated %s cycle on grant or interface drift", mode => {
  const attached = [{ ...fixture[0], name: mode, virtual: mode !== "host" }];
  const scope = { ...policy, discoveryInterfaces: [mode] };
  for (const change of [{ discoveryEnabled: false }, { discoveryExclude: ["192.0.2.1/32"] },
    { enablePacketIntel: false }, { discoveryInterfaces: [] }]) {
    const checkpoint = discoveryCheckpoint(scope, attached);
    checkpoint(scope, attached);
    expect(() => checkpoint({ ...scope, ...change }, attached)).toThrow("Discovery stopped");
    expect(() => checkpoint(scope, attached)).toThrow("Discovery stopped");
  }
  expect(() => discoveryCheckpoint(scope, attached)(scope, [])).toThrow("Discovery stopped");
});

it("explains unavailable, detached, excluded and partially covered networks offline", () => {
  expect(coveragePreview(policy, fixture)).toEqual({ usableIfEnabled: true, allAttachedIfEnabled: true, reasons: [] });
  expect(coveragePreview(policy, []).reasons.join()).toContain("Unavailable");
  expect(coveragePreview({ ...policy, discoveryAllow: ["10.0.0.0/24"] }, fixture).reasons.join()).toContain("placement");
  expect(coveragePreview({ ...policy, discoveryExclude: policy.discoveryAllow }, fixture).reasons.join()).toContain("Exclusions");
  expect(coveragePreview({ ...policy, discoveryExclude: ["192.0.2.1/32"] }, fixture).reasons.join()).toContain("Partial");
});
