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

it.each([
  ["steward_get_adapter_package", { error: "Adapter fixture not found." }, "Adapter fixture not found."],
  ["steward_query_network", { reason: "No inventory data available." }, "No inventory data available."],
  ["steward_control_widget", { error: "Error", summary: "Missing control." }, "Missing control."],
  ["steward_browser_browse", { error: { message: "Navigation timed out." } }, "Navigation timed out."],
  ["steward_remote_desktop", { gates: [{ passed: false, message: "Session expired." }] }, "Session expired."],
  ["steward_manage_widget", { ...widget, updatedExisting: true, reason: "Revision conflict." }, "Revision conflict."],
  ["steward_query_network", {}, "Network query failed."],
] as const)("preserves specific failure evidence for %s before success formatting", (name, fields, expected) => {
  const output = { ...fields, ok: false };
  expect(summarizeToolExecution(output, name, undefined, { action: "save" }))
    .toMatchObject({ status: "failed", summary: expected });
});

it("bounds and redacts failure summaries and previews", () => {
  const result = summarizeToolExecution({ ok: false, error: "Rejected token=private-marker " + "x".repeat(1500) },
    "steward_get_adapter_package");
  expect(result.summary).toContain("Rejected token=[REDACTED]");
  expect(result.summary.length).toBeLessThanOrEqual(1200);
  expect(JSON.stringify(result)).not.toContain("private-marker");
});

it.each([
  ["steward_browser_browse", { ok: true, title: "token=private-marker", stepResults: [{ result: "password=private-marker" }] }],
  ["steward_remote_desktop", { ok: true, stepResults: [{ text: "private_key=private-marker" }] }],
  ["other", { summary: "credentialValue=private-marker", output: { signedUrl: "private-marker" } }],
  ["other", "Authorization: Bearer private-marker"],
] as const)("redacts successful %s evidence before event delivery", (name, output) => {
  const result = summarizeToolExecution(output, name);
  expect(result.status).toBe("completed");
  expect(JSON.stringify(result)).not.toContain("private-marker");
  expect(JSON.stringify(result)).toContain("[REDACTED]");
});
