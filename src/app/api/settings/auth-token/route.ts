import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { hashApiToken, TokenConflict } from "@/lib/auth/token";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

const schema = z.object({
  role: z.enum(["ReadOnly", "Auditor", "Operator", "Admin", "Owner"]).default("ReadOnly"),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  token: z.string().trim().min(16).max(256).regex(/^[!-~]+$/).nullable(),
});

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: auth.status });
  }
  const settings = stateStore.getAuthSettings();
  return NextResponse.json(settings);
}

export async function POST(request: NextRequest) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: auth.status });
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const current = getAuthContext(request);
  if (!current.authorized || current.user?.id !== auth.user?.id || current.serviceId !== auth.serviceId) {
    return NextResponse.json({ error: "Authorization changed" }, { status: 403 });
  }
  const token = parsed.data.token;
  if (token?.startsWith("st_site_")) {
    return NextResponse.json({ error: "Reserved site credential prefix" }, { status: 400 });
  }
  const { role, expiresAt } = parsed.data;
  if (expiresAt && (!token || !(Date.parse(expiresAt) > Date.now()))) {
    return NextResponse.json({ error: "Expiration requires a new token and a future date" }, { status: 400 });
  }
  try {
    stateStore.setApiTokenHash(token ? hashApiToken(token) : null, { actor: "user", role, expiresAt, serviceId: auth.serviceId });
  } catch (error) {
    if (error instanceof TokenConflict) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  await stateStore.addAction({
    actor: "user",
    kind: "config",
    message: token ? "Updated API auth token" : "Cleared API auth token",
    context: {
      changedBy: auth.user?.id ?? auth.serviceId,
      auth: {
        role: token ? role : null,
        expiresAt: expiresAt ?? null,
        apiTokenEnabled: Boolean(token),
      },
    },
  });

  return NextResponse.json(stateStore.getAuthSettings());
}
