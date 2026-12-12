import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/providers/route";

const fixture = vi.hoisted(() => ({
  authorized: true, models: vi.fn(), write: vi.fn(), config: vi.fn(),
  initial: { provider: "custom", model: "alias", enabled: true, baseUrl: "https://fixture.invalid/v1" },
}));
vi.mock("@/lib/auth/guard", () => ({ isAuthorized: () => fixture.authorized }));
vi.mock("@/lib/llm/config", () => ({ listProviderConfigs: async () => [fixture.initial] }));
vi.mock("@/lib/llm/models", () => ({
  normalizeProviderModel: (_provider: string, model?: string) => model,
  listProviderModelsFromApi: fixture.models,
  invalidateProviderModels: vi.fn(),
  modelListFailure: () => "Validation failed",
}));
vi.mock("@/lib/security/vault-gate", () => ({ ensureVaultReadyForProviders: async () => ({ ok: true }) }));
vi.mock("@/lib/security/vault", () => ({ vault: { getSecret: async () => "old", setSecret: fixture.write } }));
vi.mock("@/lib/state/store", () => ({ stateStore: { updateProviderConfigs: fixture.config, addAction: vi.fn() } }));

const save = (fields: object) => POST(new NextRequest("https://test.local/api/providers", {
  method: "POST", body: JSON.stringify({ provider: "custom", ...fields }),
}));
beforeEach(() => {
  fixture.authorized = true;
  fixture.models.mockResolvedValue(["alias"]);
});

it("disables a sole unavailable provider without re-enabling it or consulting its API", async () => {
  const result = await save({ enabled: false });
  expect(result.status).toBe(200);
  expect(fixture.models).not.toHaveBeenCalled();
  expect(fixture.config.mock.calls[0][0]([{ ...fixture.initial }])).toEqual([{ ...fixture.initial, enabled: false }]);
});

it("rejects an expired session after draft validation without changing the vault", async () => {
  fixture.models.mockImplementationOnce(async () => { fixture.authorized = false; return ["alias"]; });
  expect((await save({ apiKey: "new" })).status).toBe(403);
  expect(fixture.write).not.toHaveBeenCalled();
  expect(fixture.config).not.toHaveBeenCalled();
});

it("restores the previous credential if authorization changes during the vault write", async () => {
  fixture.write.mockImplementationOnce(async () => { fixture.authorized = false; });
  expect((await save({ apiKey: "new" })).status).toBe(403);
  expect(fixture.write.mock.calls.map(call => call[1])).toEqual(["new", "old"]);
  expect(fixture.config).not.toHaveBeenCalled();
});

it("reports failed compensation without returning sensitive storage errors", async () => {
  fixture.config.mockImplementationOnce(() => { throw Error("sqlite"); });
  fixture.write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("sensitive"));
  const response = await save({ apiKey: "new" });
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).toContain("Credential recovery required");
  expect(body).not.toMatch(/sensitive|sqlite/);
});
