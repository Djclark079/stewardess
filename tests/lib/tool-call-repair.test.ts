import { beforeEach, describe, expect, it, vi } from "vitest";

const { generateTextMock } = vi.hoisted(() => ({
  generateTextMock: vi.fn(),
}));

vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    generateText: generateTextMock,
  };
});

import { InvalidToolInputError } from "ai";
import { repairMalformedToolCall } from "@/lib/llm/tool-call-repair";

describe("tool call repair", () => {
  beforeEach(() => {
    generateTextMock.mockReset();
  });

  it("unwraps stringified JSON tool arguments into an object", async () => {
    const result = await repairMalformedToolCall({
      model: {} as never,
      toolCall: {
        type: "tool-call",
        toolCallId: "toolu_test",
        toolName: "steward_complete_onboarding",
        input: "\"{\\\"device_id\\\":\\\"dev-1\\\",\\\"profile_ids\\\":[\\\"profile-1\\\"]}\"",
      },
      inputSchema: {
        type: "object",
        properties: {
          device_id: { type: "string" },
          profile_ids: { type: "array", items: { type: "string" } },
        },
      },
      messages: [],
      error: new InvalidToolInputError({
        toolName: "steward_complete_onboarding",
        toolInput: "\"{\\\"device_id\\\":\\\"dev-1\\\",\\\"profile_ids\\\":[\\\"profile-1\\\"]}\"",
        cause: new Error("Input should be a valid dictionary"),
      }),
    });

    expect(result).toEqual({
      type: "tool-call",
      toolCallId: "toolu_test",
      toolName: "steward_complete_onboarding",
      input: "{\"device_id\":\"dev-1\",\"profile_ids\":[\"profile-1\"]}",
    });
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it.each([
    JSON.stringify('{"device_id":"dev-1","summary":"broken",,}'),
    JSON.stringify('{"device_id":"dev-1","device_id":"dev-2"}'),
    JSON.stringify('{"nested":{"target":"dev-1","target":"dev-2"}}'),
    'prefix {"device_id":"dev-2"}',
    '[{"device_id":"dev-2"}]',
    '{"device_id":"dev-1"}',
  ])("declines ambiguous or schema-invalid input without asking a model to retarget it: %s", async input => {
    generateTextMock.mockResolvedValue({ text: JSON.stringify({ device_id: "dev-2" }) });
    const toolName = "fixture_lookup";
    const result = await repairMalformedToolCall({
      model: {} as never,
      toolCall: { type: "tool-call", toolCallId: "fixture", toolName, input },
      inputSchema: { type: "object", properties: { device_id: { type: "string" } } },
      messages: [],
      error: new InvalidToolInputError({ toolName, toolInput: input, cause: new Error("Invalid input") }),
    });
    expect(result).toBeNull();
    expect(generateTextMock).not.toHaveBeenCalled();
  });
});
