import { createHash } from "node:crypto";
import { getProviderMeta } from "@/lib/llm/registry";
import type { LLMProvider } from "@/lib/state/types";
import { vault } from "@/lib/security/vault";

// For configurable endpoints, stage a new key under the exact destination.
// Concurrent readers of the previous config cannot send that key to the old URL.
export function providerKeyRef(provider: LLMProvider, baseUrl?: string): string {
  const legacy = `llm.api.${provider}.key`;
  const meta = getProviderMeta(provider);
  const endpoint = baseUrl || meta?.defaultBaseUrl;
  if (!meta?.openaiCompatible || !endpoint) return legacy;
  const hash = createHash("sha256").update(endpoint).digest("hex");
  return `${legacy}.${hash}`;
}

export async function savedProviderKey(provider: LLMProvider, baseUrl?: string) {
  const ref = providerKeyRef(provider, baseUrl);
  const value = await vault.getSecret(ref);
  const legacy = `llm.api.${provider}.key`;
  return value ?? (ref !== legacy ? await vault.getSecret(legacy) : undefined);
}

const globals = globalThis as typeof globalThis & { providerWrites?: Promise<void> };
export function serializeProviderWrite<T>(operation: () => Promise<T>): Promise<T> {
  const next = (globals.providerWrites ?? Promise.resolve()).then(operation);
  globals.providerWrites = next.then(() => undefined, () => undefined);
  return next;
}
