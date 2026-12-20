import { sendDiscord } from "@/lib/gateway/discord";
import { withJobTrace } from "@/lib/runtime/job-trace";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { maskSecrets } from "@/lib/llm/prompt-firewall";
import { vault } from "@/lib/security/vault";
import { stateStore } from "@/lib/state/store";
import type {
  IncidentSeverity,
  NotificationChannel,
  NotificationDelivery,
  NotificationEventKind,
} from "@/lib/state/types";

const NOTIFICATION_JOB_KIND = "notification.deliver";

export interface NotificationEventInput {
  kind: NotificationEventKind;
  eventRef: string;
  dedupeKey: string;
  title: string;
  body: string;
  severity?: IncidentSeverity;
  metadata?: Record<string, unknown>;
}

export interface NotificationWorkerSummary {
  claimed: number;
  delivered: number;
  failed: number;
}

export interface RedactedNotificationChannel extends Omit<NotificationChannel, "vaultSecretRef"> {
  hasSecret: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

function severityRank(value?: IncidentSeverity): number {
  if (value === "critical") return 3;
  if (value === "warning") return 2;
  if (value === "info") return 1;
  return 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function channelMatchesEvent(channel: NotificationChannel, event: NotificationEventInput): boolean {
  if (!channel.enabled) {
    return false;
  }
  if (!(channel.eventKinds ?? []).includes(event.kind)) {
    return false;
  }
  if (event.severity && channel.minimumSeverity) {
    return severityRank(event.severity) >= severityRank(channel.minimumSeverity);
  }
  return true;
}

// The audit queue must not contain the receiver URL, thread or secret reference.
function destinationBinding(channel: NotificationChannel) {
  return createHash("sha256").update(JSON.stringify([
    channel.id, channel.kind, channel.target, channel.vaultSecretRef ?? null,
    channelOptions(channel.kind, channel.configJson) ?? null,
  ])).digest("hex");
}

interface Dispatch {
  delivery: NotificationDelivery;
  check: () => void;
}

function notificationText(event: NotificationEventInput): string {
  const severityLine = event.severity ? `Severity: ${event.severity}\n` : "";
  return `${event.title}\n${severityLine}${event.body}`.trim();
}

export function validWebhookTarget(target: string) {
  try {
    const url = new URL(target);
    return url.protocol === "https:" && !url.username && !url.password && !/[?#]/.test(target);
  } catch { return false; }
}

const webhookOptions = z.object({
  secretHeaderName: z.enum(["Authorization", "X-API-Key", "X-Auth-Token"]).optional(),
  secretHeaderPrefix: z.enum(["Bearer ", "Basic ", ""]).optional(),
}).strict();
const telegramOptions = z.object({
  disableNotification: z.boolean().optional(),
  messageThreadId: z.union([z.number().int().positive(), z.string().regex(/^[1-9][0-9]{0,15}$/)]).optional(),
}).strict();

export function channelOptions(kind: NotificationChannel["kind"], config: unknown) {
  if (kind === "discord") return z.strictObject({}).safeParse(config).data;
  return (kind === "webhook" ? webhookOptions : telegramOptions).safeParse(config).data;
}

class DeliveryFailure extends Error {}

async function postNotification(url: string, options: RequestInit) {
  const response = await fetch(url, {
    ...options, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  // A receiver may echo authentication headers or sensitive payloads.
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) throw new DeliveryFailure("Notification receiver returned HTTP " + response.status);
}

async function deliverTelegram(channel: NotificationChannel, event: NotificationEventInput, dispatch: Dispatch): Promise<void> {
  const tokenRef = channel.vaultSecretRef;
  if (!tokenRef) {
    throw new Error("Telegram channel is missing a bot token secret");
  }
  const token = await vault.getSecret(tokenRef);
  if (!token) {
    throw new Error("Telegram bot token is unavailable in the vault");
  }

  const config = asRecord(channel.configJson);
  const payload: Record<string, unknown> = {
    chat_id: channel.target,
    text: notificationText(event),
    disable_notification: Boolean(config.disableNotification),
  };
  const messageThreadId = config.messageThreadId;
  if (typeof messageThreadId === "number" || typeof messageThreadId === "string") {
    payload.message_thread_id = messageThreadId;
  }

  dispatch.check();
  await postNotification(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

async function deliverWebhook(channel: NotificationChannel, event: NotificationEventInput, dispatch: Dispatch): Promise<void> {
  if (!validWebhookTarget(channel.target)) {
    throw new DeliveryFailure("Webhook requires HTTPS without embedded credentials");
  }
  const config = asRecord(channel.configJson);
  const headers: Record<string, string> = {
    "Idempotency-Key": dispatch.delivery.id,
    "Content-Type": "application/json",
  };

  if (channel.vaultSecretRef) {
    const secret = await vault.getSecret(channel.vaultSecretRef);
    if (!secret) {
      throw new Error("Webhook secret is unavailable in the vault");
    }
    const headerName = typeof config.secretHeaderName === "string" && config.secretHeaderName.trim().length > 0
      ? config.secretHeaderName.trim()
      : "Authorization";
    const headerPrefix = typeof config.secretHeaderPrefix === "string"
      ? config.secretHeaderPrefix
      : "Bearer ";
    headers[headerName] = `${headerPrefix}${secret}`;
  }

  dispatch.check();
  await postNotification(channel.target, {
    method: "POST",
    headers,
    body: JSON.stringify({
      eventKind: event.kind,
      eventRef: event.eventRef,
      title: event.title,
      body: event.body,
      severity: event.severity ?? null,
      metadata: event.metadata ?? {},
      sentAt: dispatch.delivery.createdAt,
    }),
  });
}

async function deliverNotification(channel: NotificationChannel, event: NotificationEventInput, dispatch: Dispatch): Promise<void> {
  if (!channelOptions(channel.kind, channel.configJson)) {
    throw new DeliveryFailure("Replace unsupported notification settings before delivery");
  }
  if (channel.kind === "discord") {
    await sendDiscord(channel.target, channel.vaultSecretRef, notificationText(event), dispatch.check, dispatch.delivery.id);
    return;
  }
  if (channel.kind === "telegram") {
    await deliverTelegram(channel, event, dispatch);
    return;
  }
  if (channel.kind === "webhook") {
    await deliverWebhook(channel, event, dispatch);
    return;
  }
  throw new Error(`Unsupported notification channel kind: ${channel.kind}`);
}

export function redactNotificationChannel(channel: NotificationChannel): RedactedNotificationChannel {
  return {
    id: channel.id,
    name: channel.name,
    kind: channel.kind,
    enabled: channel.enabled,
    target: channel.kind === "webhook"
      ? (validWebhookTarget(channel.target) ? new URL(channel.target).origin : "[redacted]")
      : channel.target,
    eventKinds: channel.eventKinds,
    minimumSeverity: channel.minimumSeverity,
    configJson: channelOptions(channel.kind, channel.configJson) ?? {},
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
    hasSecret: Boolean(channel.vaultSecretRef),
  };
}

function publicText(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  return maskSecrets(value).replace(/\bhttps?:\/\/[^\s]+/gi, "[link removed]").slice(0, limit);
}

function deliveryMetadata(input: unknown) {
  const data = asRecord(input);
  return {
    ...(typeof data.deviceId === "string" ? { deviceId: publicText(data.deviceId, 256) } : {}),
    ...(typeof data.actionClass === "string" && /^[A-D]$/.test(data.actionClass) ? { actionClass: data.actionClass } : {}),
    ...(typeof data.expiresAt === "string" && z.string().datetime().safeParse(data.expiresAt).success
      ? { expiresAt: data.expiresAt } : {}),
  };
}

function safeEvent(input: NotificationEventInput): NotificationEventInput {
  return {
    kind: input.kind, eventRef: publicText(input.eventRef, 256), dedupeKey: input.dedupeKey,
    title: publicText(input.title, 256), body: publicText(input.body, 3000),
    severity: input.severity, metadata: deliveryMetadata(input.metadata),
  };
}

export function redactDelivery(row: NotificationDelivery): NotificationDelivery {
  return {
    ...row, summary: publicText(row.summary, 256),
    eventRef: publicText(row.eventRef, 256),
    lastError: row.lastError ? "Delivery failed. Check destination and vault access." : undefined,
    payloadJson: {
      title: publicText(row.payloadJson?.title, 256),
      metadata: deliveryMetadata(row.payloadJson?.metadata),
    },
  };
}

function pendingDelivery(id: string, channelId: string, event: NotificationEventInput, createdAt: string): NotificationDelivery {
  return {
    id,
    channelId,
    eventKind: event.kind,
    eventRef: event.eventRef,
    summary: event.title,
    payloadJson: {
      title: event.title,
      body: event.body,
      severity: event.severity ?? null,
      metadata: event.metadata ?? {},
    },
    status: "pending",
    attempts: 0,
    createdAt,
    updatedAt: createdAt,
  };
}

export async function enqueueNotificationEvent(input: NotificationEventInput): Promise<number> {
  const event = safeEvent(input);
  const channels = stateStore.getNotificationChannels().filter((channel) => channelMatchesEvent(channel, event));
  let enqueued = 0;

  for (const channel of channels) {
    const delivery = pendingDelivery(randomUUID(), channel.id, event, nowIso());
    // The durable job owns the idempotency key. Only the winning insert
    // creates a delivery. A worker can rebuild it after a crash between DBs.
    const queued = stateStore.enqueueDurableJob(
      NOTIFICATION_JOB_KIND,
      {
        deliveryId: delivery.id,
        deliveryCreatedAt: delivery.createdAt,
        destinationBinding: destinationBinding(channel),
        channelId: channel.id,
        event,
      },
      `${NOTIFICATION_JOB_KIND}:${channel.id}:${event.dedupeKey}`,
    );
    if (queued) {
      stateStore.upsertNotificationDelivery(delivery, true);
      enqueued += 1;
    }
  }

  return enqueued;
}

export async function processNotificationJobs(limit = 25, mayClaim = () => true): Promise<NotificationWorkerSummary> {
  let claimed = 0;
  let delivered = 0;
  let failed = 0;

  while (claimed < limit && mayClaim()) {
    const [job] = stateStore.claimDurableJobs(1, { kinds: [NOTIFICATION_JOB_KIND] });
    if (!job) break;
    claimed++;
    if (!stateStore.ownsDurableJob(job)) continue;
    await withJobTrace(job, async () => {
      const deliveryId = typeof job.payload.deliveryId === "string" ? job.payload.deliveryId : "";
      const channelId = typeof job.payload.channelId === "string" ? job.payload.channelId : "";
      const event = safeEvent(asRecord(job.payload.event) as unknown as NotificationEventInput);

      let delivery = deliveryId ? stateStore.getNotificationDeliveryById(deliveryId) : null;
      const channel = channelId ? stateStore.getNotificationChannelById(channelId) : null;
      if (!delivery && channel && deliveryId && typeof job.payload.deliveryCreatedAt === "string") {
        stateStore.upsertNotificationDelivery(pendingDelivery(deliveryId, channelId, event, job.payload.deliveryCreatedAt), true);
        delivery = stateStore.getNotificationDeliveryById(deliveryId);
      }
      if (delivery?.status === "delivered") {
        stateStore.completeDurableJob(job);
        return;
      }
      const eligible = (current: NotificationChannel | null) => current !== null
        && channelMatchesEvent(current, event) && destinationBinding(current) === job.payload.destinationBinding;
      if (!delivery || delivery.channelId !== channelId || !channel || !eligible(channel)) {
        if (delivery) {
          stateStore.upsertNotificationDelivery({
            ...delivery,
            status: "failed",
            attempts: delivery.attempts + 1,
            lastError: "Notification destination missing, changed or no longer eligible",
            updatedAt: nowIso(),
          });
        }
        stateStore.completeDurableJob(job);
        failed += 1;
        return;
      }

      try {
        await deliverNotification(channel, event, {
          delivery,
          check() {
            // Vault reads yield. Recheck the claim and receiver immediately before fetch.
            if (!stateStore.ownsDurableJob(job) || !eligible(stateStore.getNotificationChannelById(channelId))) {
              throw new DeliveryFailure("Notification authorization changed before dispatch");
            }
          },
        });
      } catch (error) {
        if (!stateStore.ownsDurableJob(job)) return;
        const message = error instanceof DeliveryFailure ? error.message : "Notification delivery failed. Check destination and vault access.";
        stateStore.upsertNotificationDelivery({
          ...delivery,
          status: "failed",
          attempts: delivery.attempts + 1,
          lastError: message,
          updatedAt: nowIso(),
        });
        stateStore.failDurableJob(job, message, Math.min(15 * 60_000, 30_000 * Math.max(1, job.attempts)));
        failed += 1;
        return;
      }
      // A failed queue acknowledgement must never downgrade a recorded delivery.
      if (!stateStore.ownsDurableJob(job)) return;
      stateStore.upsertNotificationDelivery({
        ...delivery,
        status: "delivered",
        attempts: delivery.attempts + 1,
        lastError: undefined,
        deliveredAt: nowIso(),
        updatedAt: nowIso(),
      });
      stateStore.completeDurableJob(job);
      delivered += 1;

      void stateStore.addAction({
        actor: "steward",
        kind: "notification",
        message: `Delivered ${event.kind} notification via ${channel.kind}`,
        context: {
          channelId: channel.id,
          deliveryId: delivery.id,
          eventKind: event.kind,
          eventRef: event.eventRef,
        },
      });
    });
  }

  return {
    claimed,
    delivered,
    failed,
  };
}
