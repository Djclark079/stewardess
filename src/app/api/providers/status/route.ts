import { NextResponse, type NextRequest } from "next/server";
import { isAuthorized } from "@/lib/auth/guard";
import { savedProviderKey } from "@/lib/llm/provider-key";
import { listProviderConfigs } from "@/lib/llm/config";
import { hasProviderCredential } from "@/lib/llm/providers";
import { PROVIDER_REGISTRY } from "@/lib/llm/registry";
import type { LLMProvider } from "@/lib/state/types";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const results: Record<string, boolean> = {};

  const configs = await listProviderConfigs();
  for (const meta of PROVIDER_REGISTRY) {
    if (!meta.requiresApiKey && !meta.supportsOAuth) {
      const config = configs.find(c => c.provider === meta.id);
      results[meta.id] = Boolean(await savedProviderKey(meta.id, config?.baseUrl, config?.apiKeyVersion));
    } else {
      results[meta.id] = await hasProviderCredential(meta.id as LLMProvider);
    }
  }

  return NextResponse.json(results);
}
