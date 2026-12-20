import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorized } from "@/lib/auth/guard";
import { serializeProviderWrite } from "@/lib/llm/provider-key";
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

  if (!isAuthorized(request)) return NextResponse.json({ error: "Authorization changed." }, { status: 403 });

  // Disable before the vault write. If deletion fails, retry against the
  // disabled configuration without exposing a partially deleted token set.
  try {
    stateStore.updateProviderConfigs(configs => {
      const config = configs.find(c => c.provider === provider);
      if (config) { config.enabled = false; delete config.apiKeyVersion; }
      return configs;
    });
  } catch {
    return NextResponse.json({ error: "Could not disable provider. Credentials unchanged." }, { status: 500 });
  }
  invalidateProviderModels(provider);
  const api = `llm.api.${provider}.key`;
  const oauth = `llm.oauth.${provider}.`;
  let deletedCount: number;
  try {
    deletedCount = await vault.deleteMatchingSecrets(name =>
      name === api || name.startsWith(api + ".") || name.startsWith(oauth));
  } catch {
    await stateStore.addAction({
      actor: "user", kind: "auth", message: `Disabled provider ${provider}. Credential removal pending.`,
      context: { provider, cleanupPending: true },
    });
    return NextResponse.json({ error: "Provider disabled. Credentials retained. Retry Disconnect." }, { status: 500 });
  }

  await stateStore.addAction({
    actor: "user",
    kind: "auth",
    message: `Disconnected provider ${provider} (removed ${deletedCount} credential${deletedCount !== 1 ? "s" : ""})`,
    context: { provider, deletedCount },
  });

  return NextResponse.json({ ok: true, deletedCount });
}
