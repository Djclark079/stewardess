import { NextResponse, type NextRequest } from "next/server";
import { isAuthorized } from "@/lib/auth/guard";
import { vault } from "@/lib/security/vault";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const ready = await vault.ensureUnlocked();

  return NextResponse.json({
    initialized: await vault.isInitialized(),
    unlocked: vault.isUnlocked(),
    keyCount: ready ? (await vault.listSecretKeys()).length : 0,
    protection: vault.protection(),
  });
}
