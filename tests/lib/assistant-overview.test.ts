import { expect, it, vi } from "vitest";
import { buildAssistantContext } from "@/lib/assistant/context";
import { buildStewardSystemPrompt } from "@/lib/assistant/prompt";

const scan = vi.hoisted(() => vi.fn());
vi.mock("@/lib/state/store", () => ({ stateStore: {
  getState: async () => ({
    devices: ["adopted", "discovered", "ignored"].map(status => ({
      services: [], status: "online", metadata: { adoption: { status } },
    })),
    incidents: [{ status: "resolved", deviceIds: [] }, { status: "open", deviceIds: [] }], recommendations: [],
    runtimeSettings: { discoveryEnabled: false, discoveryAllow: ["private-scope"] },
  }),
  getPendingApprovals: () => [{ id: "sensitive-approval" }, {}],
  getLatestSuccessfulScannerRun: scan,
} }));
vi.mock("@/lib/adapters/registry", () => ({ adapterRegistry: {
  initialize: async () => {}, getAdapterRecords: () => [],
} }));

it("supplies counts independently of inventory and exposes only authorized discovery facts", async () => {
  scan.mockReturnValue(null);
  const prompt = buildStewardSystemPrompt(await buildAssistantContext("Owner"));
  expect(prompt).toContain("Device count: 3");
  expect(prompt).toContain("Adopted devices: 1");
  expect(prompt).toContain("Pending approvals: 2");
  expect(prompt).toContain("Open incidents: 1");
  expect(prompt).toContain("Discovery enabled: false");
  expect(prompt).toContain("none recorded");
  expect(prompt).not.toMatch(/sensitive-approval|private-scope/);
  scan.mockReturnValue({ completedAt: "2026-01-01T03:00:00Z" });
  expect(buildStewardSystemPrompt(await buildAssistantContext("Admin"))).toContain("2026-01-01T03:00:00Z");
});

it("keeps runtime details out of operator context", async () => {
  const prompt = buildStewardSystemPrompt(await buildAssistantContext("Operator"));
  expect(prompt).toContain("Pending approvals: 2");
  expect(prompt).not.toContain("Discovery enabled:");
  expect(scan).not.toHaveBeenCalled();
});
