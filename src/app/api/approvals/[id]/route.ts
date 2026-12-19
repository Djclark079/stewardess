import { randomUUID } from "node:crypto";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { getAuthContext } from "@/lib/auth/guard";
import { approveAction, denyAction, expireStale } from "@/lib/approvals/queue";
import { isPlaybookApprovalExpired } from "@/lib/playbooks/approval-utils";
import { stateStore } from "@/lib/state/store";

const ActionSchema = z.object({
  action: z.enum(["approve", "deny"]),
  reason: z.string().optional().default(""),
});

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const requestId = randomUUID();
  let response: NextResponse;
  try {
    response = await decide(request, context.params, requestId);
  } catch {
    response = NextResponse.json({ error: "Decision result unavailable. Refresh the run before retrying." }, { status: 500 });
  }
  response.headers.set("X-Request-Id", requestId);
  response.headers.set("Cache-Control", "no-store");
  if (response.status >= 500) console.error(JSON.stringify({ event: "approval_failed", requestId }));
  return response;
}

async function decide(request: NextRequest, params: Promise<{ id: string }>, requestId: string) {
  const auth = getAuthContext(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: auth.status });
  }

  const actor = auth.user?.id ?? (auth.serviceId && "service:" + auth.serviceId);
  const { id } = await params;
  const body = await request.json().catch(() => null);
  const current = getAuthContext(request);
  if (!actor || !current.authorized || current.serviceId !== auth.serviceId || current.user?.id !== auth.user?.id) {
    return NextResponse.json({ error: "Authorization changed" }, { status: 403 });
  }
  const parsed = ActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const run = stateStore.getPlaybookRunById(id);
  if (!run) {
    return NextResponse.json({ error: "Approval not found" }, { status: 404 });
  }

  if (run.status !== "pending_approval") {
    return NextResponse.json({ error: "Approval already processed" }, { status: 409 });
  }

  if (isPlaybookApprovalExpired(run)) {
    expireStale();
    return NextResponse.json({ error: "Approval expired" }, { status: 410 });
  }

  if (parsed.data.action === "approve") {
    const result = approveAction(id, actor, requestId);
    if (!result) {
      return NextResponse.json({ error: "Approval not found or already processed" }, { status: 404 });
    }
    return NextResponse.json(result);
  }

  const result = denyAction(id, actor, parsed.data.reason, requestId);
  if (!result) {
    return NextResponse.json({ error: "Approval not found or already processed" }, { status: 404 });
  }
  return NextResponse.json(result);
}
