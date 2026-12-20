import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requestProfileSchema } from "@/lib/llm/request-profile";
import { z } from "zod";
import { isAuthorized } from "@/lib/auth/guard";
import { listProviderConfigs } from "@/lib/llm/config";
import { providerKeyRef, savedProviderKey, serializeProviderWrite } from "@/lib/llm/provider-key";
import { getProviderMeta } from "@/lib/llm/registry";
import { draftSchema, validEndpoint } from "@/lib/llm/provider-draft";
import { invalidateProviderModels, modelListFailure, listProviderModelsFromApi, normalizeProviderModel } from "@/lib/llm/models";
import { ensureVaultReadyForProviders } from "@/lib/security/vault-gate";
import { vault } from "@/lib/security/vault";
import { defaultProviderConfigs, providerPriority } from "@/lib/state/defaults";
import { stateStore } from "@/lib/state/store";
import type { LLMProvider } from "@/lib/state/types";

export const runtime = "nodejs";

const defaultProviderConfigMap = new Map(
  defaultProviderConfigs().map((config) => [config.provider, config]),
);

const providerSchema = draftSchema.extend({
  enabled: z.boolean().optional(),
  model: z.string().trim().min(1).optional(),
  temperatureMode: z.enum(["auto", "omit", "send"]).optional(),
  requestProfile: requestProfileSchema.optional(),
  apiStyle: z.enum(["chat", "responses"]).optional(),
});

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Vault auto-unlocks — listSecretKeys calls ensureUnlocked internally
  const configs = await listProviderConfigs();
  const secretKeys = await vault.listSecretKeys();

  return NextResponse.json({
    providers: configs.map((config) => ({
      ...config,
      hasApiKeyInVault: config.apiKeyVersion
        ? secretKeys.includes(providerKeyRef(config.provider, config.baseUrl) + "." + config.apiKeyVersion)
        : secretKeys.includes(providerKeyRef(config.provider, config.baseUrl)) || secretKeys.includes(`llm.api.${config.provider}.key`),
      hasOAuthTokenInVault: (config.oauthTokenSecret
        ?? defaultProviderConfigMap.get(config.provider)?.oauthTokenSecret)
        ? secretKeys.includes(
          (config.oauthTokenSecret
            ?? defaultProviderConfigMap.get(config.provider)?.oauthTokenSecret)!,
        )
        : false,
    })),
  });
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return serializeProviderWrite(async () => isAuthorized(request)
    ? saveProvider(request)
    : NextResponse.json({ error: "Authorization changed." }, { status: 403 }));
}

async function saveProvider(request: NextRequest) {
  const vaultGate = await ensureVaultReadyForProviders();
  if (!vaultGate.ok) {
    return NextResponse.json(
      { error: vaultGate.error },
      { status: 409 },
    );
  }

  const payload = providerSchema.safeParse(await request.json().catch(() => null));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  const data = payload.data;
  const provider = data.provider as LLMProvider;
  const normalizedModel = normalizeProviderModel(provider, data.model);
  const existingConfig = (await listProviderConfigs()).find((config) => config.provider === provider);
  const meta = getProviderMeta(provider);
  if (!validEndpoint(provider, data.baseUrl) || ((data.requestProfile || data.temperatureMode || data.apiStyle) && !meta?.openaiCompatible)) {
    return NextResponse.json({ error: "This provider does not accept endpoint overrides." }, { status: 400 });
  }
  // Stage an immutable secret first. SQLite commits its version and settings together.
  const version = randomUUID();
  const secret = providerKeyRef(provider, data.baseUrl ?? existingConfig?.baseUrl) + "." + version;
  const previousEndpoint = existingConfig?.baseUrl ?? meta?.defaultBaseUrl;
  if (data.baseUrl && data.baseUrl !== previousEndpoint &&
      (await savedProviderKey(provider, previousEndpoint, existingConfig?.apiKeyVersion) || (existingConfig?.oauthTokenSecret && await vault.getSecret(existingConfig.oauthTokenSecret)))) {
    return NextResponse.json({ error: "Disconnect saved credentials before changing the endpoint." }, { status: 409 });
  }
  const existingModel = existingConfig?.model?.trim() || undefined;
  const candidateModel = normalizedModel ?? existingModel;
  const shouldEnable = data.enabled ?? existingConfig?.enabled ?? false;
  let modelToPersist = normalizedModel;

  const disableOnly = data.enabled === false && Object.keys(data).every(key => key === "provider" || key === "enabled");
  if (!disableOnly && (candidateModel || shouldEnable)) {
    if (!isAuthorized(request)) return NextResponse.json({ error: "Authorization changed." }, { status: 403 });
    try {
      const providerModels = await listProviderModelsFromApi(provider, {
        forceRefresh: true,
        draft: true,
        tokenOverride: data.apiKey,
        baseUrlOverride: data.baseUrl || undefined,
      });
      if (candidateModel) {
        if (!providerModels.includes(candidateModel)) {
          return NextResponse.json(
            {
              error: `Model '${candidateModel}' is not returned by the live ${provider} provider API.`,
              providerModels,
            },
            { status: 400 },
          );
        }
        modelToPersist = candidateModel;
      } else if (shouldEnable) {
        const fallbackModel = providerModels[0];
        if (!fallbackModel) {
          return NextResponse.json(
            { error: `${provider} provider API returned no models.` },
            { status: 400 },
          );
        }
        modelToPersist = fallbackModel;
      }
    } catch (error) {
      return NextResponse.json(
        {
          error: modelListFailure(error),
        },
        { status: 502 },
      );
    }
  }
  if (!isAuthorized(request)) return NextResponse.json({ error: "Authorization changed." }, { status: 403 });
  let activeProvider: LLMProvider | undefined;

  if (data.apiKey) {
    try {
      await vault.setSecret(secret, data.apiKey);
    } catch {
      return NextResponse.json({ error: "Could not store provider credentials." }, { status: 500 });
    }
  }
  let revoked = false;
  try {
    if (!isAuthorized(request)) {
      revoked = true;
      throw new Error("Authorization changed.");
    }
    stateStore.updateProviderConfigs((configs) => {
      const existingIndex = configs.findIndex((c) => c.provider === provider);
      const existing = existingIndex >= 0 ? configs[existingIndex] : undefined;

      if (existing?.apiKeyVersion !== existingConfig?.apiKeyVersion || existing?.baseUrl !== existingConfig?.baseUrl) {
        throw new Error("Concurrent provider update");
      }
      const nextConfig = {
        ...(existing ?? { provider, enabled: false, model: "" }),
        ...(data.apiKey && { apiKeyVersion: version }),
        ...(data.requestProfile && { requestProfile: data.requestProfile }),
        ...(data.apiStyle && { apiStyle: data.apiStyle }),
        ...(data.temperatureMode && { temperatureMode: data.temperatureMode }),
        ...(data.enabled !== undefined && { enabled: data.enabled }),
        ...(modelToPersist !== undefined && { model: modelToPersist }),
        ...(data.baseUrl !== undefined && { baseUrl: data.baseUrl || undefined }),
      };

      if (existingIndex >= 0) {
        configs[existingIndex] = nextConfig;
      } else {
        configs.push(nextConfig);
      }

      const providerOrder = Array.from(
        new Set<LLMProvider>([
          provider,
          "openai",
          ...providerPriority,
          ...configs.map((c) => c.provider),
        ]),
      );

      if (nextConfig.enabled) {
        activeProvider = provider;
      } else {
        const currentlyEnabled = configs
          .filter((c) => c.enabled)
          .map((c) => c.provider);

        activeProvider = providerOrder.find(candidate => currentlyEnabled.includes(candidate));
      }

      configs = configs.map((config) => ({
        ...config,
        enabled: config.provider === activeProvider,
      }));

      return configs;
    });
  } catch {
    if (data.apiKey) {
      try {
        await vault.deleteSecret(secret);
      } catch {
        return NextResponse.json({ error: "Settings unchanged. Credential recovery required. Review the provider before retrying." }, { status: 500 });
      }
    }
    if (revoked) return NextResponse.json({ error: "Authorization changed." }, { status: 403 });
    return NextResponse.json({ error: "Could not save provider settings." }, { status: 500 });
  }

  if (data.apiKey) {
    const prior = providerKeyRef(provider, existingConfig?.baseUrl);
    const retired = existingConfig?.apiKeyVersion ? prior + "." + existingConfig.apiKeyVersion : prior;
    await vault.deleteSecret(retired).catch(() => console.warn("Retired provider key cleanup pending"));
  }
  invalidateProviderModels(provider);
  await stateStore.addAction({
    actor: "user",
    kind: "config",
    message: `Provider updated: ${provider}`,
    context: {
      provider,
      model: modelToPersist,
      enabled: data.enabled,
      activeProvider,
      hasApiKeyUpdate: Boolean(data.apiKey),
    },
  });

  return NextResponse.json({ ok: true, activeProvider });
}
