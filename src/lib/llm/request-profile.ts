import { z } from "zod";

export const requestProfileSchema = z.object({
  reasoning: z.enum(["auto", "omit", "low", "medium", "high"]).default("auto"),
  outputTokens: z.enum(["auto", "legacy", "completion"]).default("auto"),
  tools: z.boolean().default(true),
  structured: z.boolean().default(true),
  streaming: z.boolean().default(true),
}).strict();
export type RequestProfile = z.infer<typeof requestProfileSchema>;
export const defaultProfile = requestProfileSchema.parse({});

// Apply aliases after SDK serialization so both generation and streaming use
// identical wire fields. Never downgrade a required tool or schema to plain text.
export function applyRequestProfile(
  body: string, api: "chat" | "responses", profile: RequestProfile, forceTemperature = false,
): string {
  const payload = JSON.parse(body);
  const responses = api === "responses";
  if (!profile.tools && (payload.tools?.length || payload.tool_choice)) throw new Error("Provider profile disables tools.");
  if (!profile.structured && (payload.response_format || payload.text?.format)) throw new Error("Provider profile disables structured output.");
  if (!profile.streaming && payload.stream) throw new Error("Provider profile disables streaming.");
  if (profile.reasoning === "omit") {
    delete payload.reasoning;
    delete payload.reasoning_effort;
  } else if (profile.reasoning !== "auto") {
    if (responses) payload.reasoning = { ...payload.reasoning, effort: profile.reasoning };
    else payload.reasoning_effort = profile.reasoning;
  }
  if (!forceTemperature && (payload.reasoning?.effort || payload.reasoning_effort)) delete payload.temperature;
  if (!responses && profile.outputTokens !== "auto") {
    const limit = payload.max_completion_tokens ?? payload.max_tokens;
    delete payload.max_completion_tokens;
    delete payload.max_tokens;
    if (limit !== undefined) payload[profile.outputTokens === "legacy" ? "max_tokens" : "max_completion_tokens"] = limit;
  }
  return JSON.stringify(payload);
}
