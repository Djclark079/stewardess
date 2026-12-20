import { discordTarget, discordToken } from "@/lib/gateway/discord";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { channelActor, denied, saveChannel } from "@/lib/notifications/channel-settings";
import { channelOptions, validWebhookTarget } from "@/lib/notifications/manager";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

const eventKindSchema = z.enum([
  "incident.opened",
  "approval.requested",
  "approval.escalated",
  "approval.expired",
]);

const updateChannelSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  target: z.string().trim().min(1).max(2048).optional(),
  eventKinds: z.array(eventKindSchema).min(1).max(12).optional(),
  minimumSeverity: z.enum(["critical", "warning", "info"]).nullable().optional(),
  configJson: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().min(1).max(8192).optional(),
  clearSecret: z.boolean().optional(),
});

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = channelActor(request);
  if (!actor) return denied();

  const { id } = await params;
  const existing = stateStore.getNotificationChannelById(id);
  if (!existing) {
    return NextResponse.json({ error: "Notification channel not found" }, { status: 404 });
  }

  const payload = updateChannelSchema.safeParse(await request.json().catch(() => ({})));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  if (existing.kind === "discord" && (!discordTarget(payload.data.target ?? existing.target)
    || (payload.data.secret !== undefined && !discordToken(payload.data.secret)))) {
    return NextResponse.json({ error: "Invalid Discord destination or bot token." }, { status: 400 });
  }
  if (existing.vaultSecretRef && payload.data.target !== undefined && payload.data.target !== existing.target) {
    return NextResponse.json({ error: "Create a new destination or clear the existing secret first." }, { status: 409 });
  }
  if (!channelOptions(existing.kind, payload.data.configJson ?? {})) {
    return NextResponse.json({ error: "Unsupported notification settings. Use secret for credentials." }, { status: 400 });
  }
  if (existing.kind === "webhook" && payload.data.target !== undefined && !validWebhookTarget(payload.data.target)) {
    return NextResponse.json({ error: "Use HTTPS without URL credentials, queries or fragments." }, { status: 400 });
  }

  if (payload.data.clearSecret && payload.data.secret) {
    return NextResponse.json({ error: "Choose either replacement or removal." }, { status: 400 });
  }
  return saveChannel(request, actor, existing, {
    ...existing,
    name: payload.data.name ?? existing.name,
    enabled: payload.data.enabled ?? existing.enabled,
    target: payload.data.target ?? existing.target,
    eventKinds: payload.data.eventKinds ? Array.from(new Set(payload.data.eventKinds)) : existing.eventKinds,
    minimumSeverity: payload.data.minimumSeverity === null
      ? undefined
      : payload.data.minimumSeverity ?? existing.minimumSeverity,
    vaultSecretRef: payload.data.clearSecret ? undefined : existing.vaultSecretRef,
    configJson: payload.data.configJson ?? existing.configJson,
    updatedAt: new Date().toISOString(),
  }, payload.data.secret);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = channelActor(request);
  if (!actor) return denied();

  const { id } = await params;
  const existing = stateStore.getNotificationChannelById(id);
  if (!existing) {
    return NextResponse.json({ error: "Notification channel not found" }, { status: 404 });
  }

  return saveChannel(request, actor, existing, null);
}
