import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/agent/run/route";

const fixture = vi.hoisted(() => ({ authorized: true, enabled: true, excluded: [] as string[], attached: true, start: vi.fn() }));
vi.mock("@/lib/auth/guard", () => ({ isAuthorized: () => fixture.authorized }));
vi.mock("@/lib/agent/loop", () => ({ ensureStewardLoop: fixture.start, requestScannerCycle: fixture.start }));
vi.mock("@/lib/state/store", () => ({ stateStore: {
  getRuntimeSettings: () => ({ discoveryEnabled: fixture.enabled, discoveryInterfaces: ["lab"],
    discoveryAllow: ["192.0.2.0/24"], discoveryExclude: fixture.excluded }),
} }));
vi.mock("@/lib/discovery/local", async original => ({
  ...await original<typeof import("@/lib/discovery/local")>(),
  getLocalIpv4Interfaces: () => fixture.attached ? [{ name: "lab", ip: "192.0.2.2", netmask: "255.255.255.0", virtual: false }] : [],
}));

it("checks the saved scope without starting workers or disclosing addresses", async () => {
  const request = new NextRequest("https://fixture.invalid/api/agent/run");
  const check = async (status: string) => {
    const response = await GET(request);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ status });
  };
  await check("ready");
  fixture.excluded = ["192.0.2.4/32"];
  await check("partial");
  fixture.attached = false;
  await check("uncovered");
  fixture.enabled = false;
  await check("disabled");
  fixture.authorized = false;
  expect((await GET(request)).status).toBe(403);
  expect(fixture.start).not.toHaveBeenCalled();
});
