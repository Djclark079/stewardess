import { NextResponse, type NextRequest } from "next/server";
import { chatAccess } from "@/lib/chat/access";
import { getOnboardingSession } from "@/lib/adoption/conversation";
import { reopenDeviceOnboarding } from "@/lib/adoption/orchestrator";
import { stateStore } from "@/lib/state/store";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const access = chatAccess(request);
  if (!access) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const device = stateStore.getDeviceById(id);
  if (!device) {
    return NextResponse.json({ error: "Device not found" }, { status: 404 });
  }

  const session = getOnboardingSession(id, access);
  if (session) {
    stateStore.deleteChatSession(session.id);
  }

  try {
    const snapshot = await reopenDeviceOnboarding(id, "user");
    return NextResponse.json({ snapshot });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to reset onboarding status" },
      { status: 400 },
    );
  }
}
