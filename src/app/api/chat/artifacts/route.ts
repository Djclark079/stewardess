import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { getAuthContext } from "@/lib/auth/guard";
import { artifactPrincipal, imageType, readChatImage } from "@/lib/chat/artifacts";
import { getDataDir } from "@/lib/state/db";

// Legacy files have no recorded creator. Only Owners can retrieve them.
async function legacyImage(name: string) {
  if (!/^artifacts\/(browser-browse|remote-desktop)\/\d+-[0-9a-f-]{36}\.(png|jpg|webp)$/.test(name)) return;
  const root = await realpath(getDataDir());
  const target = path.join(root, name);
  if (await realpath(target) !== target) return;
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) return;
    if (process.platform === "linux" && await realpath("/proc/self/fd/" + file.fd) !== target) return;
    return await file.readFile();
  } finally { await file.close(); }
}

export async function GET(request: NextRequest) {
  const auth = getAuthContext(request);
  const principal = artifactPrincipal(auth);
  if (!principal) return NextResponse.json({ error: "Unauthorized" }, { status: auth.status === 403 ? 403 : 401 });
  const id = request.nextUrl.searchParams.get("path") ?? "";
  const content = /^[0-9a-f-]{36}$/.test(id) ? readChatImage(id, principal)
    : auth.role === "Owner" ? await legacyImage(id).catch(() => undefined) : undefined;
  const type = content && imageType(content);
  if (!content || !type) return NextResponse.json({ error: "Artifact not found." }, { status: 404 });
  return new NextResponse(new Uint8Array(content), { headers: {
    "Content-Type": type, "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'",
  } });
}
