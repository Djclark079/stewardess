import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/lib/auth/guard";
import { stateStore } from "@/lib/state/store";
import { getDb } from "@/lib/state/db";

export function artifactPrincipal(auth: AuthContext): string | undefined {
  if (!auth.authorized) return;
  if (auth.user) return "user:" + auth.user.id;
  if (auth.source === "token" && auth.serviceId) return auth.serviceId === "legacy" ? "service" : "service:" + auth.serviceId;
}

export function imageType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
}

export type ArtifactScope = { principal?: string; sessionId?: string };

export function saveChatImage(scope: ArtifactScope | undefined, base64: string): string | undefined {
  if (!scope?.principal || !scope.sessionId || base64.length > 12 * 1024 * 1024) return;
  const bytes = Buffer.from(base64, "base64");
  if (!imageType(bytes) || bytes.length > 8 * 1024 * 1024) return;
  try {
    const days = stateStore.getRuntimeSettings().chatImageRetentionDays;
    if (!days) return;
    pruneExpiredChatImages();
    const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();
    const id = randomUUID();
    const result = getDb().prepare(`
      INSERT INTO chat_images(id, sessionId, principal, content, expiresAt)
      SELECT ?, id, ?, ?, ? FROM chat_sessions
      WHERE id = ? AND (principal IS NULL OR principal = ?)
    `).run(id, scope.principal, bytes, expiresAt, scope.sessionId, scope.principal);
    return result.changes === 1 ? id : undefined;
  } catch {
    // The transcript must never fall back to embedding the private image.
    return;
  }
}

export function readChatImage(id: string, principal: string): Buffer | undefined {
  const row = getDb().prepare(`
    SELECT i.content FROM chat_images i JOIN chat_sessions s ON s.id = i.sessionId
    WHERE i.id = ? AND i.principal = ? AND (s.principal IS NULL OR s.principal = i.principal)
    AND (expiresAt IS NULL OR julianday(expiresAt) > julianday('now'))
  `).get(id, principal) as { content: Buffer } | undefined;
  return row?.content;
}

export function pruneExpiredChatImages(): number {
  // Keep each sweep small even if the instance was offline for months.
  return getDb().prepare(`
    DELETE FROM chat_images WHERE id IN (
      SELECT id FROM chat_images WHERE expiresAt <= ? ORDER BY expiresAt LIMIT 16
    )
  `).run(new Date().toISOString()).changes;
}
