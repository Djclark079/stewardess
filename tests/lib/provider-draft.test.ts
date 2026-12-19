import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRequestProfile, defaultProfile, requestProfileSchema } from "@/lib/llm/request-profile";
import { generateText } from "ai";
import { permissionForApiRoute } from "@/lib/auth/rbac";
import { draftSchema } from "@/lib/llm/provider-draft";
import { listProviderModelsFromApi, modelListFailure } from "@/lib/llm/models";
import { buildLanguageModel } from "@/lib/llm/providers";

const mock = vi.hoisted(() => ({ config: vi.fn(), getSecret: vi.fn() }));
vi.mock("@/lib/llm/config", () => ({ getProviderConfig: mock.config }));
vi.mock("@/lib/security/vault", () => ({ vault: { getSecret: mock.getSecret } }));
const baseUrl = "https://fixture.invalid/v1";
const config = { provider: "custom", baseUrl, model: "alias" };
const fetchMock = vi.fn();

describe("provider connection test", () => {
  beforeEach(() => {
    mock.config.mockResolvedValue(config);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({ data: [{ id: "alias" }] })));
  });
  afterEach(() => vi.unstubAllGlobals());
  it("stops disabled model use before reading any credentials", async () => {
    mock.config.mockResolvedValue({ ...config, enabled: false });
    await expect(buildLanguageModel("custom")).rejects.toThrow("provider is disabled");
    expect(mock.getSecret).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("requires administrator permissions and rejects credentials embedded in URLs", () => {
    expect(permissionForApiRoute("/api/providers/models", "POST")).toBe("admin");
    for (const url of ["https://user:key@example.org", "file:///tmp/x", baseUrl+"?key=x", baseUrl+"#key"]) {
      expect(draftSchema.safeParse({ provider: "custom", baseUrl: url }).success).toBe(false);
    }
  });
  it("uses only draft credentials and never populates the saved model cache", async () => {
    const models = await listProviderModelsFromApi("custom", { draft: true, tokenOverride: "sample" });
    expect(models).toEqual(["alias"]);
    expect(fetchMock).toHaveBeenCalledWith(baseUrl+"/models", expect.objectContaining({
      redirect: "error", headers: { Authorization: "Bearer sample" },
    }));
    await listProviderModelsFromApi("custom");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].headers).toEqual({});
  });
  it("does not forward a stored key to a changed destination", async () => {
    mock.getSecret.mockResolvedValue("stored");
    await expect(listProviderModelsFromApi("custom", { draft: true, baseUrlOverride: "https://other.invalid" })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("does not echo provider-controlled text into diagnostics", async () => {
    fetchMock.mockResolvedValue(new Response("secret", { status: 401, statusText: "secret" }));
    const failure = await listProviderModelsFromApi("custom", { draft: true }).catch(modelListFailure);
    expect(failure).toMatch(/authentication/);
    expect(failure).not.toContain("secret");
  });
  it.each(["chat", "responses"] as const)("maps %s alias options for both request modes", async apiStyle => {
    mock.config.mockResolvedValue({ ...config, apiStyle, requestProfile: { ...defaultProfile, reasoning: "high", outputTokens: "completion" } });
    fetchMock.mockImplementation(async () => new Response("fixture", { status: 400 }));
    const model = await buildLanguageModel("custom");
    if (typeof model === "string" || model.specificationVersion !== "v3") throw new Error("Expected v3");
    const opts = { prompt: [] as [], maxOutputTokens: 41 };
    await expect(model.doGenerate(opts)).rejects.toThrow();
    await expect(model.doStream(opts)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [index, [, init]] of fetchMock.mock.calls.entries()) {
      const body = JSON.parse(init.body);
      expect(Boolean(body.stream)).toBe(index === 1);
      expect(body).toMatchObject(apiStyle === "responses"
        ? { reasoning: { effort: "high" }, max_output_tokens: 41 }
        : { reasoning_effort: "high", max_completion_tokens: 41 });
      expect(body.max_tokens).toBeUndefined();
    }
  });
  it("rejects unsupported features and preserves requested output limits", () => {
    expect(requestProfileSchema.safeParse({ reasoning: "invalid" }).success).toBe(false);
    const profile = { ...defaultProfile, tools: false, structured: false, streaming: false };
    for (const body of [{ tools: [{}] }, { response_format: {} }, { text: { format: {} } }, { stream: true }]) {
      expect(() => applyRequestProfile(JSON.stringify(body), "responses", profile)).toThrow();
    }
    expect(JSON.parse(applyRequestProfile('{"max_completion_tokens":20,"reasoning_effort":"low"}', "chat",
      { ...profile, outputTokens: "legacy", reasoning: "omit" }))).toEqual({ max_tokens: 20 });
  });
  it.each([["auto", "chat", "/chat/completions"], ["omit", "responses", "/responses"], ["send", "chat", "/chat/completions"]])(
    "sends the configured temperature mode %s over %s", async (temperatureMode, apiStyle, suffix) => {
      mock.config.mockResolvedValue({ ...config, apiStyle, temperatureMode });
      fetchMock.mockResolvedValue(new Response("fixture", { status: 400 }));
      const model = await buildLanguageModel("custom");
      await expect(generateText({ model, prompt: "hello", temperature: 0.2, maxRetries: 0 })).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toBe(baseUrl+suffix);
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      expect(JSON.parse(init.body).temperature).toBe(temperatureMode === "send" ? 0.2 : undefined);
    });
});
