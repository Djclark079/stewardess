import { generateText, stepCountIs, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { createToolCallRepair } from "@/lib/llm/tool-call-repair";

export const CHAT_MAX_STEPS = 16;
const CHAT_MAX_AUTO_CONTINUATIONS = 3;
const CHAT_AUTO_CONTINUE_FINISH_REASONS = new Set(["length", "tool-calls", "max-steps"]);

function normalizeFinishReason(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim().toLowerCase();
  }
  return undefined;
}

function shouldAutoContinueForFinishReason(value: unknown): boolean {
  const reason = normalizeFinishReason(value);
  return reason ? CHAT_AUTO_CONTINUE_FINISH_REASONS.has(reason) : false;
}

export async function autoContinueIfTruncated(args: {
  model: LanguageModel;
  systemPrompt: string;
  messages: ModelMessage[];
  response: { messages: ModelMessage[] };
  tools: ToolSet;
  maxOutputTokens: number;
  initialText: string;
  initialFinishReason: unknown;
  abortSignal?: AbortSignal;
}): Promise<{ text: string; truncated: boolean }> {
  // Each SDK response contains all steps of that generation, excluding its
  // input. Append it once, preserving tool call IDs and paired results.
  const history: ModelMessage[] = [...args.messages];
  function appendResponse(response: { messages: ModelMessage[] }, fallback: string) {
    if (response.messages.length) history.push(...response.messages);
    else if (fallback) history.push({ role: "assistant", content: fallback });
  }
  appendResponse(args.response, args.initialText);
  let text = args.initialText;
  let finishReason = args.initialFinishReason;
  const repairToolCall = createToolCallRepair({ model: args.model });

  for (let i = 0; i < CHAT_MAX_AUTO_CONTINUATIONS; i++) {
    if (!shouldAutoContinueForFinishReason(finishReason)) {
      return { text, truncated: false };
    }

    history.push({
      role: "user",
      content: "Continue exactly where you left off. Use the existing tool results. Do not repeat completed actions or prior content.",
    });
    const continuation = await generateText({
      model: args.model,
      system: args.systemPrompt,
      messages: [...history],
      tools: args.tools,
      stopWhen: stepCountIs(CHAT_MAX_STEPS),
      temperature: 0.2,
      maxOutputTokens: args.maxOutputTokens,
      abortSignal: args.abortSignal,
      experimental_repairToolCall: repairToolCall,
    });

    const chunk = continuation.text.trim();
    appendResponse(continuation.response, chunk);
    finishReason = continuation.finishReason;
    if (chunk) text = text ? text + "\n" + chunk : chunk;
    else if (!continuation.response.messages.some(message => message.role === "tool")
      || !shouldAutoContinueForFinishReason(finishReason)) {
      return { text, truncated: true };
    }
  }

  return { text, truncated: shouldAutoContinueForFinishReason(finishReason) };
}
