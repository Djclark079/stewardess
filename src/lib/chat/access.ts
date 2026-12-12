import type { NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { artifactPrincipal } from "@/lib/chat/artifacts";
import type { ChatAccess } from "@/lib/state/types";

export function chatAccess(request: NextRequest, auth = getAuthContext(request)): ChatAccess | null {
  const principal = artifactPrincipal(auth);
  if (!principal || !auth.authorized) return null;
  return { principal, includeUnattributed: auth.role === "Owner" };
}
