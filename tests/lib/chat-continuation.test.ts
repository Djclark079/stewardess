import { beforeEach, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import { autoContinueIfTruncated } from "@/lib/chat/continuation";

const generate = vi.hoisted(() => vi.fn());
vi.mock("ai", async original => ({ ...await original<typeof import("ai")>(), generateText: generate }));
beforeEach(() => generate.mockReset());

function evidence(toolCallId: string): ModelMessage[] {
  const toolName = "lookup";
  return [
    { role: "assistant", content: [{ type: "tool-call", toolName, toolCallId, input: { fixture: true } }] },
    { role: "tool", content: [{ type: "tool-result", toolName, toolCallId, output: { type: "text", value: "result-" + toolCallId } }] },
  ];
}
const args = {
  model: {} as never, systemPrompt: "Fixture", tools: {}, maxOutputTokens: 100,
  initialText: "Start", initialFinishReason: "length",
  messages: [{ role: "user", content: "Report" }] as ModelMessage[],
  response: { messages: [...evidence("first"), { role: "assistant", content: "Start" }] as ModelMessage[] },
};

it.each(["length", "tool-calls", "max-steps"])("retains ordered evidence across %s and tool-only continuations", async reason => {
  generate.mockResolvedValueOnce({ text: "", finishReason: "tool-calls", response: { messages: evidence("second") } })
    .mockResolvedValueOnce({ text: "End", finishReason: "stop", response: { messages: [{ role: "assistant", content: "End" }] } });
  const result = await autoContinueIfTruncated({ ...args, initialFinishReason: reason });
  expect(result).toEqual({ text: "Start\nEnd", truncated: false });
  const cue = { role: "user", content: expect.stringContaining("Continue") };
  const first = [...args.messages, ...args.response.messages, cue];
  expect(generate.mock.calls[0][0].messages).toEqual(first);
  expect(generate.mock.calls[1][0].messages).toEqual([...first, ...evidence("second"), cue]);
  expect(args.messages).toHaveLength(1);
});

it("keeps the retry bound and preserves evidence from a partial narrative", async () => {
  generate.mockResolvedValue({ text: "Partial", finishReason: "length",
    response: { messages: [...evidence("next"), { role: "assistant", content: "Partial" }] } });
  expect((await autoContinueIfTruncated(args)).truncated).toBe(true);
  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[1][0].messages.slice(-4, -1)).toEqual([
    ...evidence("next"), { role: "assistant", content: "Partial" },
  ]);
});
