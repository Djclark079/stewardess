import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { backupStatus, configureBackups, policySchema } from "@/lib/agent/backups";
import { getAuthContext } from "@/lib/auth/guard";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";
const body = z.object({ version: z.number().int().nonnegative(), policy: policySchema }).strict();

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) return NextResponse.json({ error: "Owner required" }, { status: auth.status });
  const time = request.nextUrl.searchParams.get("asOf");
  if (time !== null && !z.string().datetime().safeParse(time).success) {
    return NextResponse.json({ error: "Expected a UTC timestamp" }, { status: 400 });
  }
  return NextResponse.json(backupStatus(time === null ? undefined : new Date(time).toISOString()),
    { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) return NextResponse.json({ error: "Owner required" }, { status: auth.status });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Invalid backup policy or version" }, { status: 400 });
  const current = getAuthContext(request);
  if (!current.authorized || current.user?.id !== auth.user?.id || current.serviceId !== auth.serviceId) {
    return NextResponse.json({ error: "Authorization changed" }, { status: 403 });
  }
  if (!configureBackups(input.data.policy, input.data.version)) {
    return NextResponse.json({ error: "Reload the current policy" }, { status: 409 });
  }
  await stateStore.addAction({
    actor: "user", kind: "config", message: "Updated encrypted backup schedule",
    context: { changedBy: auth.user?.id ?? auth.serviceId, enabled: input.data.policy.enabled, version: input.data.version + 1 },
  });
  return NextResponse.json(backupStatus());
}
