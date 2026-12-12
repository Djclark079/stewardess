import { z } from "zod";
import { getProviderMeta } from "@/lib/llm/registry";
import type { LLMProvider } from "@/lib/state/types";

export const draftSchema = z.object({
  provider: z.string().refine(id => !!getProviderMeta(id as LLMProvider)),
  apiKey: z.string().trim().min(1).max(16384).regex(/^[^\r\n]+$/).optional(),
  baseUrl: z.string().trim().max(2048).url().refine(value => {
    try {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol)
        && !url.username && !url.password && !/[?#]/.test(value)
        && !["169.254.169.254", "metadata.google.internal", "[fd00:ec2::254]"].includes(url.hostname);
    } catch { return false; }
  }).optional(),
});

export function validEndpoint(provider: LLMProvider, baseUrl?: string): boolean {
  return !baseUrl || !!getProviderMeta(provider)?.openaiCompatible;
}
