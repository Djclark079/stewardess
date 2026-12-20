import { discordTarget, discordToken } from "@/lib/gateway/discord";
import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { channelActor, denied, saveChannel } from "@/lib/notifications/channel-settings";
import { channelOptions, redactNotificationChannel, validWebhookTarget } from "@/lib/notifications/manager";
import { stateStore } from "@/lib/state/store";
import type { NotificationChannel } from "@/lib/state/types";

export const runtime = "nodejs";

const eventKindSchema = z.enum([
  "incident.opened",
  "approval.requested",
  "approval.escalated",
  "approval.expired",
]);

const createChannelSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: z.enum(["telegram", "webhook", "discord"]),
  enabled: z.boolean().optional(),
  target: z.string().trim().min(1).max(2048),
  eventKinds: z.array(eventKindSchema).min(1).max(12),
  minimumSeverity: z.enum(["critical", "warning", "info"]).nullish(),
  configJson: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().min(1).max(8192).optional(),
});

export async function GET(request: NextRequest) {
  const actor = channelActor(request);
  if (!actor) return denied();

  return NextResponse.json({
    channels: stateStore.getNotificationChannels().map(redactNotificationChannel),
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const actor = channelActor(request);
  if (!actor) return denied();

  const payload = createChannelSchema.safeParse(await request.json().catch(() => ({})));
  if (!payload.success) {
    return NextResponse.json({ error: payload.error.flatten() }, { status: 400 });
  }

  if (payload.data.kind === "discord" && (!discordTarget(payload.data.target) || !discordToken(payload.data.secret))) {
    return NextResponse.json({ error: "Provide the Discord channel ID and bot token." }, { status: 400 });
  }
  if (!channelOptions(payload.data.kind, payload.data.configJson ?? {})) {
    return NextResponse.json({ error: "Unsupported notification settings. Use secret for credentials." }, { status: 400 });
  }
  if (payload.data.kind === "webhook" && !validWebhookTarget(payload.data.target)) {
    return NextResponse.json({ error: "Use HTTPS without URL credentials, queries or fragments." }, { status: 400 });
  }

  const now = new Date().toISOString();
  const id = randomUUID();
  const channel: NotificationChannel = {
    id,
    name: payload.data.name,
    kind: payload.data.kind,
    enabled: payload.data.enabled ?? true,
    target: payload.data.target,
    eventKinds: Array.from(new Set(payload.data.eventKinds)),
    minimumSeverity: payload.data.minimumSeverity ?? undefined,
    configJson: payload.data.configJson ?? {},
    createdAt: now,
    updatedAt: now,
  };

  return saveChannel(request, actor, null, channel, payload.data.secret);
}
