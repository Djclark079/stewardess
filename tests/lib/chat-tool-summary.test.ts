import { expect, it, vi } from "vitest";
import { extractWidgetMutation, summarizeToolExecution } from "@/lib/chat/tool-summary";

vi.mock("@/lib/chat/artifacts", () => ({ saveChatImage: vi.fn() }));

const widget = { ok: true, deviceId: "fixture", widget: { id: "w", name: "Clock" } };
const tool = "steward_manage_widget";

it.each([{}, { runtimeState: {}, recentOperationRuns: [] }, { updatedExisting: true }, { action: "get" }])(
  "never reports a read-only widget lookup as a save", extra => {
    const result = { ...widget, ...extra };
    const input = { action: "get" };
    expect(summarizeToolExecution(result, tool, undefined, input).summary).toBe("Loaded widget Clock");
    expect(extractWidgetMutation(result, tool, input)).toBeUndefined();
    expect(summarizeToolExecution(result, tool).summary).toBe("Loaded widget Clock");
  },
);

it.each([["save", true, "Updated"], ["generate", false, "Created"]] as const)(
  "requires a confirmed %s operation to report %s", (action, updatedExisting, verb) => {
    const result = { ...widget, updatedExisting };
    expect(summarizeToolExecution(result, tool, undefined, { action }).summary).toBe(verb + " widget Clock");
    expect(extractWidgetMutation(result, tool, { action })?.action).toBe(verb.toLowerCase());
    expect(extractWidgetMutation({ ...result, ok: false }, tool, { action })).toBeUndefined();
    expect(extractWidgetMutation({ ...result, action: "get" }, tool, { action })).toBeUndefined();
  },
);
