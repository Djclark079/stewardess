import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { vault } from "@/lib/security/vault";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import type { NotificationChannel } from "@/lib/state/types";
import { redactNotificationChannel } from "./manager";

export function channelActor(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized || (auth.role !== "Owner" && auth.role !== "Admin")) return;
  if (auth.user) return "user:" + auth.user.id;
  if (auth.serviceId) return "service:" + auth.serviceId;
}

export const denied = () => NextResponse.json({ error: "Channel administration required" }, { status: 403 });

async function discard(ref: string) {
  try {
    await vault.deleteSecret(ref);
    return true;
  } catch {
    console.error(JSON.stringify({ event: "notification_secret_cleanup_failed" }));
    return false;
  }
}

// Never overwrite or delete the active credential before committing the new reference.
export async function saveChannel(request: NextRequest, actor: string,
  previous: NotificationChannel | null, next: NotificationChannel | null, secret?: string) {
  if (channelActor(request) !== actor) return denied();
  const id = next?.id ?? previous!.id;
  const staged = secret && next ? `notification.channel.${id}.${randomUUID()}.secret` : undefined;
  let committed = false;
  try {
    if (staged && secret && next) {
      await vault.setSecret(staged, secret);
      next.vaultSecretRef = staged;
    }
    const conflict = getDb().transaction(() => {
      if (channelActor(request) !== actor) return denied();
      const current = stateStore.getNotificationChannelById(id);
      if (JSON.stringify(current) !== JSON.stringify(previous)) {
        return NextResponse.json({ error: "Channel changed. Reload before retrying." }, { status: 409 });
      }
      if (next) stateStore.upsertNotificationChannel(next);
      else stateStore.deleteNotificationChannel(id);
      return null;
    }).immediate();
    if (conflict) return conflict;
    committed = true;
  } finally {
    if (!committed && staged) await discard(staged);
  }
  const old = previous?.vaultSecretRef;
  const cleanupFailed = old && old !== next?.vaultSecretRef && !await discard(old);
  const channel = next ?? previous!;
  const verb = !next ? "Deleted" : previous ? "Updated" : "Created";
  await stateStore.addAction({
    actor: "user", kind: "config", message: verb + " notification channel",
    context: { changedBy: actor, channelId: id, kind: channel.kind, enabled: channel.enabled,
      eventKinds: channel.eventKinds, cleanupFailed: Boolean(cleanupFailed) },
  });
  return NextResponse.json({
    ...(next ? { channel: redactNotificationChannel(next) } : { ok: true }),
    ...(cleanupFailed ? { warning: "Retired vault entry could not be removed. Rotate the old credential." } : {}),
  }, { status: previous ? 200 : 201, headers: { "Cache-Control": "no-store" } });
}
