import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseMissionLabScenario, loadMissionLabScenario, type MissionLabScenario } from "@/lib/missions/lab";

const scenarioState = vi.hoisted(() => ({
  current: null as MissionLabScenario | null,
  investigations: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/subagents/service", () => ({
  recordMissionRunMemory: vi.fn(),
  standingOrderInstructionsForMission: vi.fn(() => []),
}));

vi.mock("@/lib/missions/service", () => ({
  buildMissionPromptContext: vi.fn(() => ""),
  syncMissionCoordination: vi.fn(),
}));

vi.mock("@/lib/investigations/service", () => ({
  ensureChildInvestigation: vi.fn(),
}));

vi.mock("@/lib/autonomy/gateway", () => ({
  sendGatewayMessage: vi.fn(),
}));

vi.mock("@/lib/autonomy/store", () => ({
  autonomyStore: {
    getInvestigationById: (id: string) => scenarioState.investigations.find(row => row.id === id),
    getMissionById: vi.fn((missionId: string) => {
      const scenario = scenarioState.current;
      if (!scenario || scenario.mission.id !== missionId) {
        return undefined;
      }
      return {
        id: scenario.mission.id,
        slug: scenario.mission.id,
        title: scenario.mission.title,
        summary: scenario.mission.summary,
        kind: scenario.mission.kind,
        status: "active",
        priority: scenario.mission.priority,
        objective: scenario.mission.objective,
        subagentId: scenario.mission.subagentId,
        packId: undefined,
        cadenceMinutes: scenario.mission.cadenceMinutes,
        autoRun: true,
        autoApprove: false,
        shadowMode: scenario.mission.shadowMode,
        targetJson: scenario.mission.targetJson,
        stateJson: {},
        createdBy: "steward",
        createdAt: "2026-03-17T12:00:00.000Z",
        updatedAt: "2026-03-17T12:00:00.000Z",
      };
    }),
    upsertMissionRun: vi.fn(),
    upsertMission: vi.fn(),
    findOpenInvestigationBySource: vi.fn((input: { missionId?: string; sourceType: string; sourceId: string; deviceId?: string }) =>
      scenarioState.investigations.find((investigation) =>
        investigation.missionId === input.missionId
        && investigation.sourceType === input.sourceType
        && investigation.sourceId === input.sourceId
        && (input.deviceId ? investigation.deviceId === input.deviceId : true)
        && (investigation.status === "open" || investigation.status === "monitoring"),
      ),
    ),
    upsertInvestigation: vi.fn((investigation: Record<string, unknown>) => {
      const existingIndex = scenarioState.investigations.findIndex((entry) => entry.id === investigation.id);
      if (existingIndex >= 0) {
        scenarioState.investigations[existingIndex] = investigation;
      } else {
        scenarioState.investigations.push(investigation);
      }
      return investigation;
    }),
    linkMissionResource: vi.fn(),
    appendInvestigationStep: vi.fn(),
    listInvestigations: vi.fn((filter?: {
      missionId?: string;
      subagentId?: string;
      sourceType?: string;
      sourceId?: string;
      deviceId?: string;
      status?: string[] | string;
    }) => {
      const statuses = Array.isArray(filter?.status)
        ? filter?.status
        : typeof filter?.status === "string"
          ? [filter.status]
          : undefined;
      return scenarioState.investigations.filter((investigation) =>
        (!filter?.missionId || investigation.missionId === filter.missionId)
        && (!filter?.subagentId || investigation.subagentId === filter.subagentId)
        && (!filter?.sourceType || investigation.sourceType === filter.sourceType)
        && (!filter?.sourceId || investigation.sourceId === filter.sourceId)
        && (!filter?.deviceId || investigation.deviceId === filter.deviceId)
        && (!statuses || statuses.includes(String(investigation.status))),
      );
    }),
    getSubagentById: vi.fn((id: string) => ({
      id,
      name: id.replace("subagent.", "").replace(/-/g, " "),
    })),
    listBriefings: vi.fn(() => []),
    markBriefingDelivered: vi.fn(),
  },
}));

vi.mock("@/lib/state/store", () => ({
  stateStore: {
    getDeviceById: (id: string) => scenarioState.current?.state.devices.find(row => row.id === id),
    getState: vi.fn(async () => ({
      devices: scenarioState.current?.state.devices ?? [],
      incidents: scenarioState.current?.state.incidents ?? [],
      recommendations: scenarioState.current?.state.recommendations ?? [],
    })),
    getDeviceFindings: vi.fn((deviceId: string) => scenarioState.current?.state.findingsByDevice?.[deviceId] ?? []),
    getWorkloads: vi.fn((deviceId: string) => scenarioState.current?.state.workloadsByDevice?.[deviceId] ?? []),
    getAssurances: vi.fn((deviceId: string) => scenarioState.current?.state.assurancesByDevice?.[deviceId] ?? []),
    addAction: vi.fn(async () => undefined),
    enqueueDurableJob: vi.fn(),
  },
}));

import { runInvestigationJobNow, runMissionJobNow } from "@/lib/autonomy/runtime";

describe("mission lab replay fixtures", () => {
  beforeEach(() => {
    scenarioState.current = null;
    scenarioState.investigations = [];
  });

  it.each([
    ["missing", false, "No devices in scope"],
    ["offline", true, "No devices in scope"],
    ["online", true, "No devices in scope"],
    ["degraded", false, "1 degraded"],
    ["unknown", false, "1 unknown"],
    ["offline", false, "1 offline"],
    ["online", false, "all scoped devices online"],
  ] as const)("requires positive evidence for %s (excluded %s) in both workers", async (status, excluded, expected) => {
    scenarioState.current = parseMissionLabScenario({
      id: "qa", title: "Availability",
      mission: { id: "m", kind: "availability-guardian", title: "Availability",
        targetJson: { selector: excluded ? { deviceIds: ["other"] } : {} } },
      state: { devices: status === "missing" ? [] : [{ id: "d", name: "Fixture", status }] },
    });
    const open = { id: "i", missionId: "m", status: "monitoring", sourceType: "device", sourceId: "d", deviceId: "d" };
    const recovered = status === "online" && !excluded;
    scenarioState.investigations = [{ ...open }];
    const result = await runMissionJobNow("m");
    expect(result.summary).toContain(expected);
    if (!recovered) expect(result.summary).not.toContain("all scoped devices online");
    expect(scenarioState.investigations[0].status).toBe(recovered ? "resolved" : "monitoring");
    scenarioState.investigations = [{ ...open }];
    const followup = await runInvestigationJobNow("i");
    expect(scenarioState.investigations[0].status).toBe(recovered ? "resolved" : "monitoring");
    if (!recovered) expect(followup.summary).not.toMatch(/reachable again|recovered/i);
  });

  const fixtureFiles = [
    "wan-guardian.json",
    "backup-guardian.json",
    "certificate-guardian.json",
  ];

  for (const fixtureFile of fixtureFiles) {
    it(`replays ${fixtureFile}`, async () => {
      const scenario = loadMissionLabScenario(path.join(process.cwd(), "tests", "fixtures", "lab", fixtureFile));
      scenarioState.current = scenario;

      const result = await runMissionJobNow(scenario.mission.id);

      expect(result.summary).toContain(scenario.expectations.summaryIncludes ?? "");
      expect(scenarioState.investigations).toHaveLength(scenario.expectations.openInvestigations ?? 0);
    });
  }

  it("reattaches orphaned investigations to the current mission", async () => {
    scenarioState.current = {
      id: "availability-repair",
      title: "Availability repair",
      mission: {
        id: "mission.availability-overwatch",
        kind: "availability-guardian",
        title: "Availability Overwatch",
        summary: "Watch availability drift.",
        objective: "Own availability drift.",
        subagentId: "subagent.availability-operator",
        priority: "high",
        cadenceMinutes: 10,
        shadowMode: false,
        targetJson: {
          selector: {
            allDevices: true,
          },
        },
      },
      state: {
        devices: [
          {
            id: "device-1",
            name: "edge-ap",
            ip: "10.0.0.1",
            type: "access-point",
            status: "offline",
          },
        ],
        incidents: [],
        recommendations: [],
        findingsByDevice: {},
        workloadsByDevice: {},
        assurancesByDevice: {},
      },
      expectations: {
        openInvestigations: 1,
      },
    };
    scenarioState.investigations = [
      {
        id: "investigation-1",
        missionId: undefined,
        subagentId: "subagent.availability-operator",
        title: "Investigate availability drift on edge-ap",
        status: "open",
        severity: "warning",
        stage: "detect",
        objective: "Own availability drift.",
        summary: "edge-ap (10.0.0.1) is offline and needs continued follow-up.",
        sourceType: "device",
        sourceId: "device-1",
        deviceId: "device-1",
        evidenceJson: {},
        recommendedActionsJson: [],
        unresolvedQuestionsJson: [],
        createdAt: "2026-03-20T12:00:00.000Z",
        updatedAt: "2026-03-20T12:00:00.000Z",
      },
    ];

    await runMissionJobNow("mission.availability-overwatch");

    expect(scenarioState.investigations).toHaveLength(1);
    expect(scenarioState.investigations[0]).toEqual(expect.objectContaining({
      id: "investigation-1",
      missionId: "mission.availability-overwatch",
      subagentId: "subagent.availability-operator",
      status: "monitoring",
    }));
  });
});
