import {
  InvalidToolInputError,
  type JSONSchema7,
  type LanguageModel,
  type ModelMessage,
  type NoSuchToolError,
} from "ai";
import type { LanguageModelV3ToolCall } from "@ai-sdk/provider";

export async function repairMalformedToolCall(args: {
  model: LanguageModel;
  toolCall: LanguageModelV3ToolCall;
  inputSchema: JSONSchema7;
  messages: ModelMessage[];
  error: NoSuchToolError | InvalidToolInputError;
}): Promise<LanguageModelV3ToolCall | null> {
  const { error, toolCall } = args;
  if (!(error instanceof InvalidToolInputError) || error.toolName !== toolCall.toolName
    || error.toolInput !== toolCall.input) return null;

  // Only remove JSON string wrappers. Never infer missing arguments or let a
  // second model choose a target. The SDK validates the unwrapped object again.
  let input = toolCall.input;
  try {
    for (let depth = 0; depth <= 3; depth++) {
      const value: unknown = JSON.parse(input);
      if (typeof value === "string") {
        input = value;
        continue;
      }
      if (!depth || !value || typeof value !== "object" || Array.isArray(value)) return null;
      // Reject duplicate keys and lossy numeric conversions. Keep strings
      // intact when removing insignificant JSON whitespace.
      const compact = input.replace(/"(?:[^"\\]|\\.)*"|\s+/g, part => part.startsWith('"') ? part : "");
      if (JSON.stringify(value) !== compact) return null;
      return { ...toolCall, input: compact };
    }
  } catch {
    return null;
  }
  return null;
}

export function createToolCallRepair(args: {
  model: LanguageModel;
}) {
  return async ({
    toolCall,
    inputSchema,
    messages,
    error,
  }: {
    toolCall: LanguageModelV3ToolCall;
    inputSchema: (options: { toolName: string }) => PromiseLike<JSONSchema7>;
    messages: ModelMessage[];
    error: NoSuchToolError | InvalidToolInputError;
  }): Promise<LanguageModelV3ToolCall | null> => {
    return repairMalformedToolCall({
      model: args.model,
      toolCall,
      inputSchema: await inputSchema({ toolName: toolCall.toolName }),
      messages,
      error,
    });
  };
}
