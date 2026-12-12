import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorized } from "@/lib/auth/guard";
import { providerKeyRef, serializeProviderWrite } from "@/lib/llm/provider-key";
import { getProviderConfig } from "@/lib/llm/config";
import { invalidateProviderModels } from "@/lib/llm/models";
import { getProviderMeta } from "@/lib/llm/registry";
import { vault } from "@/lib/security/vault";
import { stateStore } from "@/lib/state/store";
import type { LLMProvider } from "@/lib/state/types";

export const runtime = "nodejs";

const schema = z.object({
  provider: z.string().min(1),
});

/**
 * POST /api/providers/disconnect
 *
 * Removes all credentials (API keys + OAuth tokens) for a provider from the
 * vault and disables the provider config. Used by the "Disconnect" button in
 * the Settings page.
 */
export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return serializeProviderWrite(() => disconnect(request));
}

async function disconnect(request: NextRequest) {
  const payload = schema.safeParse(await request.json().catch(() => null));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  const provider = payload.data.provider as LLMProvider;

  if (!getProviderMeta(provider)) return NextResponse.json({ error: "Unknown provider." }, { status: 400 });
  if (!await vault.ensureUnlocked()) return NextResponse.json({ error: "Vault locked." }, { status: 409 });

  // Delete all known vault secrets for this provider
  const secretPrefixes = [
    providerKeyRef(provider, (await getProviderConfig(provider))?.baseUrl),
    `llm.api.${provider}.key`,
    `llm.oauth.${provider}.access_token`,
    `llm.oauth.${provider}.refresh_token`,
    `llm.oauth.${provider}.expires_at`,
    `llm.oauth.${provider}.account_id`,
    `llm.oauth.${provider}.client_id`,
    `llm.oauth.${provider}.client_secret`,
  ];

  let deletedCount = 0;
  for (const key of secretPrefixes) {
    try {
      const existing = await vault.getSecret(key);
      if (existing) {
        await vault.deleteSecret(key);
        deletedCount++;
      }
    } catch {
      return NextResponse.json({ error: "Could not remove all provider credentials." }, { status: 500 });
    }
  }

  // Disable the provider config
  await stateStore.updateState((state) => {
    const idx = state.providerConfigs.findIndex((c) => c.provider === provider);
    if (idx >= 0) {
      state.providerConfigs[idx].enabled = false;
    }
    return state;
  });

  invalidateProviderModels(provider);
  await stateStore.addAction({
    actor: "user",
    kind: "auth",
    message: `Disconnected provider ${provider} (removed ${deletedCount} credential${deletedCount !== 1 ? "s" : ""})`,
    context: { provider, deletedCount },
  });

  return NextResponse.json({ ok: true, deletedCount });
}
