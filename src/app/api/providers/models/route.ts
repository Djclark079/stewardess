import { NextResponse, type NextRequest } from "next/server";
import { isAuthorized } from "@/lib/auth/guard";
import { getProviderMeta } from "@/lib/llm/registry";
import { draftSchema, validEndpoint } from "@/lib/llm/provider-draft";
import { modelListFailure, listProviderModelsFromApi } from "@/lib/llm/models";
import type { LLMProvider } from "@/lib/state/types";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const provider = request.nextUrl.searchParams.get("provider") as LLMProvider | null;
  const refresh = request.nextUrl.searchParams.get("refresh") === "1";

  if (!provider) {
    return NextResponse.json({ error: "Missing provider parameter" }, { status: 400 });
  }

  const meta = getProviderMeta(provider);
  if (!meta) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 400 });
  }

  try {
    const models = await listProviderModelsFromApi(provider, { forceRefresh: refresh });
    return NextResponse.json({ models });
  } catch (error) {
    const message = modelListFailure(error);
    return NextResponse.json({ models: [], error: message }, { status: 502 });
  }
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) return NextResponse.json({ error: "Admin access required." }, { status: 403 });
  const payload = draftSchema.strict().safeParse(await request.json().catch(() => null));
  if (!payload.success || !validEndpoint(payload.data.provider as LLMProvider, payload.data.baseUrl)) {
    return NextResponse.json({ error: "Use an HTTP(S) provider URL without credentials, query or fragment." }, { status: 400 });
  }
  const { provider, apiKey, baseUrl } = payload.data;
  try {
    const models = await listProviderModelsFromApi(provider as LLMProvider, {
      draft: true, forceRefresh: true, tokenOverride: apiKey, baseUrlOverride: baseUrl,
    });
    return NextResponse.json({ models }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ models: [], error: modelListFailure(error) }, { status: 502 });
  }
}
