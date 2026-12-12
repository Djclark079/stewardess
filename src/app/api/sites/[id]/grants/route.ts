import { randomBytes, randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { hashApiToken } from "@/lib/auth/token";
import { getDb } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";

type Context = { params: Promise<{ id: string }> };
const issue = z.object({
  role: z.enum(["ReadOnly", "Auditor"]),
  hours: z.number().int().min(1).max(24 * 30),
}).strict();
const revoke = z.object({ grantId: z.string().uuid() }).strict();
const missing = () => NextResponse.json({ error: "Not found" }, { status: 404 });

function owner(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized || auth.role !== "Owner") return;
  if (auth.user) return "user:" + auth.user.id;
  if (auth.serviceId) return "service:" + auth.serviceId;
}

export async function GET(request: NextRequest, context: Context) {
  const { id } = await context.params;
  if (!owner(request)) return missing();
  const grants = getDb().prepare(`
    SELECT id, role, issuedBy, issuedAt, expiresAt, revokedAt, revokedBy FROM site_grants
    WHERE siteId = ? ORDER BY issuedAt DESC
  `).all(id);
  return NextResponse.json({ grants }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest, context: Context) {
  const actor = owner(request);
  if (!actor) return missing();
  const { id: siteId } = await context.params;
  const parsed = issue.safeParse(await request.json().catch(() => null));
  if (owner(request) !== actor) return missing();
  if (!parsed.success || stateStore.getAuthSettings().mode === "session") {
    return NextResponse.json({ error: "Invalid grant or token access disabled" }, { status: 400 });
  }
  const db = getDb();
  const token = "st_site_" + randomBytes(32).toString("base64url");
  const now = Date.now();
  const grant = {
    id: randomUUID(), siteId, role: parsed.data.role, issuedBy: actor,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + parsed.data.hours * 3600000).toISOString(),
  };
  const result = db.prepare(`
    INSERT INTO site_grants(id,siteId,role,issuedBy,issuedAt,expiresAt,tokenHash)
    SELECT @id,@siteId,@role,@issuedBy,@issuedAt,@expiresAt,@tokenHash
    WHERE EXISTS (SELECT 1 FROM sites WHERE id = @siteId)
  `).run({ ...grant, tokenHash: hashApiToken(token) });
  if (!result.changes) return missing();
  try {
    await stateStore.addAction({ actor: "user", kind: "config", message: "Issued site access", context: grant });
  } catch (error) {
    db.prepare("DELETE FROM site_grants WHERE id = ?").run(grant.id);
    throw error;
  }
  return NextResponse.json({ ...grant, token }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest, context: Context) {
  const actor = owner(request);
  if (!actor) return missing();
  const { id: siteId } = await context.params;
  const parsed = revoke.safeParse(await request.json().catch(() => null));
  if (!parsed.success || owner(request) !== actor) return missing();
  const { grantId } = parsed.data;
  const result = getDb().prepare(`
    UPDATE site_grants SET revokedAt = ?, revokedBy = ?
    WHERE id = ? AND siteId = ? AND revokedAt IS NULL
  `).run(new Date().toISOString(), actor, grantId, siteId);
  if (!result.changes) return missing();
  await stateStore.addAction({ actor: "user", kind: "config", message: "Revoked site access",
    context: { siteId, grantId, revokedBy: actor } });
  return NextResponse.json({ ok: true });
}
