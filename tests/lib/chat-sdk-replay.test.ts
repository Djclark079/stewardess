import { expect, it, vi } from "vitest";
import { generateText, streamText, tool, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { modelToolOutput } from "@/lib/llm/prompt-firewall";
import { autoContinueIfTruncated } from "@/lib/chat/continuation";

it.each([true, false])("replays the SDK tool transcript without repeating the lookup (stream=%s)", async stream => {
  const lookup = vi.fn(async () => ({ value: "fixture-evidence-428", nested: { credentialValue: "private-marker", screenshotBase64: "private-marker" } }));
  const tools = { lookup: tool({ inputSchema: z.object({}), execute: lookup, toModelOutput: modelToolOutput }) };
  const messages: ModelMessage[] = [{ role: "user", content: "Report" }];
  const call = { type: "tool-call", toolCallId: "fixture-call", toolName: "lookup", input: "{}" } as const;
  const usage = {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const finishReason = { unified: "tool-calls", raw: "tool_calls" } as const;
  const initial = new MockLanguageModelV3({
    doGenerate: async () => ({ content: [call], finishReason, usage, warnings: [] }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue(call);
          controller.enqueue({ type: "finish", usage, finishReason });
          controller.close();
        },
      }),
    }),
  });
  const options = { model: initial, messages, tools };
  const result = stream ? streamText(options) : await generateText(options);
  if ("consumeStream" in result) await result.consumeStream();
  const model = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: "Done" }],
      finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
    }),
  });
  const answer = await autoContinueIfTruncated({
    model, messages, tools, response: await result.response, systemPrompt: "Fixture",
    initialText: await result.text, initialFinishReason: await result.finishReason, maxOutputTokens: 100,
  });
  expect(answer).toEqual({ text: "Done", truncated: false });
  expect(lookup).toHaveBeenCalledTimes(1);
  const prompt = model.doGenerateCalls[0].prompt;
  expect(JSON.stringify(prompt)).not.toContain("private-marker");
  expect(prompt.map(message => message.role)).toEqual(["system", "user", "assistant", "tool", "user"]);
  expect(prompt[2].content).toMatchObject([{ type: "tool-call", toolCallId: call.toolCallId }]);
  expect(prompt[3].content).toMatchObject([{ type: "tool-result", toolCallId: call.toolCallId,
    output: { type: "json", value: { value: "fixture-evidence-428" } } }]);
});
