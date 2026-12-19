import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/providers/disconnect/route";

const mocks = vi.hoisted(() => ({
  enabled: true, failDb: false, failVault: false, action: vi.fn(),
  names: [] as string[],
}));
vi.mock("@/lib/auth/guard", () => ({ isAuthorized: () => true }));
vi.mock("@/lib/llm/models", () => ({ invalidateProviderModels: vi.fn() }));
vi.mock("@/lib/state/store", () => ({ stateStore: {
  updateProviderConfigs(update: (items: { provider: string, enabled: boolean }[]) => void) {
    if (mocks.failDb) throw new Error("sqlite");
    const config = { provider: "openai", enabled: mocks.enabled };
    update([config]);
    mocks.enabled = config.enabled;
  },
  addAction: mocks.action,
} }));
vi.mock("@/lib/security/vault", () => ({ vault: {
  ensureUnlocked: async () => true,
  deleteMatchingSecrets: async (matches: (name: string) => boolean) => {
    if (mocks.failVault) throw new Error("storage");
    const count = mocks.names.length;
    mocks.names = mocks.names.filter(name => !matches(name));
    return count - mocks.names.length;
  },
} }));
const run = () => POST(new NextRequest("https://test.local/api/providers/disconnect", {
  method: "POST", body: JSON.stringify({ provider: "openai" }),
}));
beforeEach(() => {
  mocks.enabled = true;
  mocks.failDb = mocks.failVault = false;
  mocks.names = ["llm.api.openai.key", "llm.api.openai.key.old", "llm.oauth.openai.refresh_token",
    "llm.api.openai2.key", "llm.oauth.openai2.access_token", "other"];
});

it("leaves the vault intact if the database cannot disable the provider", async () => {
  mocks.failDb = true;
  expect((await run()).status).toBe(500);
  expect(mocks.enabled).toBe(true);
  expect(mocks.names).toHaveLength(6);
});

it("reports incomplete cleanup, retries safely and scopes deletion to the provider", async () => {
  mocks.failVault = true;
  expect((await run()).status).toBe(500);
  expect(mocks.enabled).toBe(false);
  expect(mocks.action).toHaveBeenCalledWith(expect.objectContaining({ context: { provider: "openai", cleanupPending: true } }));
  mocks.failVault = false;
  expect(await (await run()).json()).toEqual({ ok: true, deletedCount: 3 });
  expect(mocks.names).toEqual(["llm.api.openai2.key", "llm.oauth.openai2.access_token", "other"]);
  expect(await (await run()).json()).toEqual({ ok: true, deletedCount: 0 });
});
