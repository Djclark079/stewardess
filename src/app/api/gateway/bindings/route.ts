export const runtime = "nodejs";

import { discordTarget, discordToken } from "@/lib/gateway/discord";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { isAuthorized } from "@/lib/auth/guard";
import { syncTelegramWebhook } from "@/lib/autonomy/gateway";
import { autonomyStore } from "@/lib/autonomy/store";
import type { GatewayBindingRecord } from "@/lib/autonomy/types";
import { vault } from "@/lib/security/vault";
import { stateStore } from "@/lib/state/store";

const BindingCreateSchema = z.object({
  kind: z.enum(["telegram", "discord"]).default("telegram"),
  name: z.string().min(2).max(120),
  enabled: z.boolean().optional().default(true),
  target: z.string().optional().default(""),
  botToken: z.string().optional(),
  webhookSecret: z.string().optional(),
  defaultThreadTitle: z.string().optional(),
  transportMode: z.enum(["polling", "webhook"]).optional(),
  webhookUrl: z.string().url().optional(),
});

function redactBinding(binding: GatewayBindingRecord) {
  const configJson = {
    ...binding.configJson,
    transportMode: binding.kind === "discord" ? "outbound" : binding.configJson.transportMode === "webhook"
      ? "webhook"
      : binding.configJson.webhookUrl
        ? "webhook"
        : "polling",
  };
  return {
    id: binding.id,
    kind: binding.kind,
    name: binding.name,
    enabled: binding.enabled,
    target: binding.target,
    webhookSecretConfigured: Boolean(binding.webhookSecret),
    defaultThreadTitle: binding.defaultThreadTitle,
    configJson,
    lastInboundAt: binding.lastInboundAt,
    lastOutboundAt: binding.lastOutboundAt,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
    hasSecret: Boolean(binding.vaultSecretRef),
  };
}

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return NextResponse.json({
    bindings: autonomyStore.listGatewayBindings().map(redactBinding),
  });
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json();
  const parsed = BindingCreateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const discord = parsed.data.kind === "discord";
  if (discord && (!discordTarget(parsed.data.target) || !discordToken(parsed.data.botToken)
    || parsed.data.webhookSecret || parsed.data.webhookUrl || parsed.data.transportMode || parsed.data.defaultThreadTitle)) {
    return NextResponse.json({ error: "Discord requires a channel ID and bot token only." }, { status: 400 });
  }
  const transportMode = parsed.data.transportMode ?? (parsed.data.webhookUrl ? "webhook" : "polling");
  if (transportMode === "webhook" && !parsed.data.webhookUrl) {
    return NextResponse.json({ error: "Webhook mode requires a webhook URL" }, { status: 400 });
  }

  const now = new Date().toISOString();
  const id = randomUUID();
  const vaultSecretRef = parsed.data.botToken ? `gateway.${parsed.data.kind}.${id}.token` : undefined;

  if (parsed.data.botToken && vaultSecretRef) {
    await vault.setSecret(vaultSecretRef, parsed.data.botToken);
  }

  const binding: GatewayBindingRecord = {
    id,
    kind: parsed.data.kind,
    name: parsed.data.name,
    enabled: parsed.data.enabled,
    target: parsed.data.target,
    vaultSecretRef,
    webhookSecret: parsed.data.webhookSecret,
    defaultThreadTitle: parsed.data.defaultThreadTitle,
    configJson: discord ? { transportMode: "outbound" } : {
      transportMode,
      webhookUrl: parsed.data.webhookUrl,
      pollingUpdateOffset: 0,
    },
    createdAt: now,
    updatedAt: now,
  };

  try {
    if (!isAuthorized(request)) throw Error();
    autonomyStore.upsertGatewayBinding(binding);
  } catch {
    if (vaultSecretRef) await vault.deleteSecret(vaultSecretRef).catch(() => undefined);
    return NextResponse.json({ error: "Could not save gateway binding." }, { status: 409 });
  }

  let webhookSyncError: string | undefined;
  try {
    if (!discord) await syncTelegramWebhook(binding.id);
  } catch (error) {
    webhookSyncError = error instanceof Error ? error.message : String(error);
  }

  await stateStore.addAction({
    actor: "user",
    kind: "gateway",
    message: `Created gateway binding ${binding.name}`,
    context: {
      bindingId: binding.id,
      webhookSyncError,
    },
  });

  return NextResponse.json({
    binding: redactBinding(binding),
    webhookSyncError,
  }, { status: 201 });
}
