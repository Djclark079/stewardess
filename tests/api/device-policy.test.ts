import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/devices/[id]/route";
import { POST } from "@/app/api/devices/route";
import { stateStore } from "@/lib/state/store";

const auth = vi.hoisted(() => ({ role: "Operator", serviceId: "service" }));
vi.mock("@/lib/auth/guard", () => ({ isAuthorized: () => true, getAuthContext: () => auth }));
vi.mock("@/lib/adoption/orchestrator", () => ({ startDeviceAdoption: vi.fn() }));
vi.mock("@/lib/state/graph", () => ({ graphStore: { attachDevice: vi.fn() } }));
vi.mock("@/lib/state/store", () => ({ stateStore: {
  getState: async () => ({ devices: [{ id: "one", name: "One", metadata: {} }] }),
  upsertDevice: vi.fn((device, policy) => ({ ...device, ...policy })),
  addAction: vi.fn(),
} }));

const request = (method: string, fields: object) => new NextRequest("https://test.local/api/devices", {
  method, body: JSON.stringify(fields),
});
const context = { params: Promise.resolve({ id: "one" }) };

it("rejects operator policy changes on both inventory write paths", async () => {
  auth.role = "Operator";
  for (const fields of [{ environmentLabel: "lab" }, { autonomyTier: 3 }]) {
    expect((await PATCH(request("PATCH", fields), context)).status).toBe(403);
    expect((await POST(request("POST", { ...fields, name: "One", ip: "192.0.2.1" }))).status).toBe(403);
  }
  expect(stateStore.upsertDevice).not.toHaveBeenCalled();
});

it("validates and attributes explicit administrator changes", async () => {
  auth.role = "Admin";
  expect((await PATCH(request("PATCH", { environmentLabel: "unknown" }), context)).status).toBe(400);
  const fields = { environmentLabel: "staging", autonomyTier: 2 };
  expect((await PATCH(request("PATCH", fields), context)).status).toBe(200);
  expect(stateStore.upsertDevice).toHaveBeenCalledWith(expect.anything(), fields);
  expect(stateStore.addAction).toHaveBeenCalledWith(expect.objectContaining({
    context: { deviceId: "one", principal: "service", updates: fields },
  }));
});
