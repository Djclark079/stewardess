import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/state/db";
import { hashApiToken } from "@/lib/auth/token";

// Anonymous requests have no trusted proxy identity. Bound both the per-user
// and total work shared across processes, without storing attempted usernames.
export function reserveAuthAttempt(account: string, now = Date.now()): number {
  const db = getDb();
  const buckets = [["all", 60], [hashApiToken(account.toLowerCase().trim()), 8]] as const;
  return db.transaction(() => {
    db.prepare("DELETE FROM auth_attempts WHERE expiresAt <= ?").run(now);
    const read = db.prepare("SELECT attempts, expiresAt FROM auth_attempts WHERE bucket = ?");
    for (const [bucket, limit] of buckets) {
      const row = read.get(bucket) as { attempts: number; expiresAt: number } | undefined;
      if (row && row.attempts >= limit) return Math.ceil((row.expiresAt - now) / 1000);
    }
    const reserve = db.prepare(`
      INSERT INTO auth_attempts(bucket, attempts, expiresAt) VALUES (?, 1, ?)
      ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1
    `);
    for (const [bucket] of buckets) reserve.run(bucket, now + 60_000);
    return 0;
  }).immediate();
}

export function limitAuthAttempts(account: string) {
  const seconds = reserveAuthAttempt(account);
  if (seconds) return NextResponse.json({ error: "Too many sign-in attempts. Try again shortly." },
    { status: 429, headers: { "Retry-After": String(seconds), "Cache-Control": "no-store" } });
}

export function rejectCrossSite(request: NextRequest) {
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return NextResponse.json({ error: "Cross-site request denied." }, { status: 403 });
  }
}
