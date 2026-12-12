import { randomUUID } from "node:crypto";
import type { AuthContext } from "@/lib/auth/guard";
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
    const id = randomUUID();
    getDb().prepare("INSERT INTO chat_images(id, sessionId, principal, content) VALUES (?, ?, ?, ?)")
      .run(id, scope.sessionId, scope.principal, bytes);
    return id;
  } catch {
    // The transcript must never fall back to embedding the private image.
    return;
  }
}

export function readChatImage(id: string, principal: string): Buffer | undefined {
  const row = getDb().prepare("SELECT content FROM chat_images WHERE id = ? AND principal = ?")
    .get(id, principal) as { content: Buffer } | undefined;
  return row?.content;
}
