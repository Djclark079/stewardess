import { expect, it } from "vitest";
import { candidateToDevice } from "@/lib/discovery/classify";
import type { DiscoveryCandidate } from "@/lib/discovery/types";

function candidate(...ports: number[]): DiscoveryCandidate {
  return {
    ip: "192.0.2.77", source: "passive", observations: [], metadata: {},
    services: ports.map(port => ({ id: String(port), port, transport: "tcp", secure: port === 443,
      name: "unknown", lastSeenAt: "2026-01-01T00:00:00Z" })),
  };
}

it.each([80, 443, 22])("does not turn a generic service on %i into a device family", port => {
  const device = candidateToDevice({ ...candidate(port), mac: "02:00:00:00:00:01" });
  expect(device.type).toBe("unknown");
  expect(device.metadata.classification).toMatchObject({ confidence: 0 });
  expect(device.protocols).toContain(port === 22 ? "ssh" : "http-api");
});

it("preserves prior identity, explicit hints and corroborating service evidence", () => {
  const hinted = candidateToDevice({ ...candidate(443), typeHint: "camera" });
  expect(hinted.type).toBe("camera");
  expect(candidateToDevice(candidate(80), hinted).type).toBe("camera");
  expect(candidateToDevice(candidate(631, 9100)).type).toBe("printer");
  expect(candidateToDevice({ ...candidate(443), hostname: "diskstation" }).type).toBe("nas");
});
