import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  approveAction: vi.fn(),
  denyAction: vi.fn(),
  buildGlobalBriefing: vi.fn(),
  buildOperatorStatusText: vi.fn(),
  getGatewayBindingById: vi.fn(),
  getOrCreateGatewayThread: vi.fn(),
  getGatewayInboundEvent: vi.fn(),
  recordGatewayInboundEvent: vi.fn(),
  touchGatewayBindingActivity: vi.fn(),
  touchGatewayThreadActivity: vi.fn(),
  upsertGatewayBinding: vi.fn(),
  getGatewayThreadByExternalKey: vi.fn(),
  listMissions: vi.fn(),
  listSubagentsWithMetrics: vi.fn(),
  listInvestigations: vi.fn(),
  getSecret: vi.fn(),
  addAction: vi.fn(),
  getState: vi.fn(),
}));

vi.mock("@/lib/approvals/queue", () => ({
  approveAction: mocks.approveAction,
  denyAction: mocks.denyAction,
}));

vi.mock("@/lib/autonomy/briefings", () => ({
  buildGlobalBriefing: mocks.buildGlobalBriefing,
  buildOperatorStatusText: mocks.buildOperatorStatusText,
}));

vi.mock("@/lib/autonomy/store", () => ({
  autonomyStore: {
    getGatewayBindingById: mocks.getGatewayBindingById,
    getOrCreateGatewayThread: mocks.getOrCreateGatewayThread,
    getGatewayInboundEvent: mocks.getGatewayInboundEvent,
    recordGatewayInboundEvent: mocks.recordGatewayInboundEvent,
    touchGatewayBindingActivity: mocks.touchGatewayBindingActivity,
    touchGatewayThreadActivity: mocks.touchGatewayThreadActivity,
    upsertGatewayBinding: mocks.upsertGatewayBinding,
    getGatewayThreadByExternalKey: mocks.getGatewayThreadByExternalKey,
    listMissions: mocks.listMissions,
    listSubagentsWithMetrics: mocks.listSubagentsWithMetrics,
    listInvestigations: mocks.listInvestigations,
  },
}));

vi.mock("@/lib/security/vault", () => ({
  vault: {
    getSecret: mocks.getSecret,
  },
}));

vi.mock("@/lib/state/store", () => ({
  stateStore: {
    addAction: mocks.addAction,
    getState: mocks.getState,
  },
}));

import { sendGatewayMessage, handleTelegramWebhook, syncTelegramWebhook } from "@/lib/autonomy/gateway";

describe("telegram gateway", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getGatewayBindingById.mockReturnValue({
      id: "binding-1",
      kind: "telegram",
      name: "Telegram Ops",
      enabled: true,
      target: "",
      vaultSecretRef: "secret-ref",
      webhookSecret: "secret",
      defaultThreadTitle: "Ops",
      configJson: {},
      createdAt: "2026-03-17T12:00:00.000Z",
      updatedAt: "2026-03-17T12:00:00.000Z",
    });
    mocks.getOrCreateGatewayThread.mockReturnValue({
      id: "thread-1",
      bindingId: "binding-1",
      externalThreadKey: "1001:0",
      title: "Ops",
      createdAt: "2026-03-17T12:00:00.000Z",
      updatedAt: "2026-03-17T12:00:00.000Z",
    });
    mocks.getGatewayThreadByExternalKey.mockReturnValue({
      id: "thread-1",
    });
    mocks.getSecret.mockResolvedValue("123:token");
    mocks.buildOperatorStatusText.mockResolvedValue("Steward status");
    mocks.getState.mockResolvedValue({
      devices: [],
      incidents: [],
      recommendations: [],
    });
    mocks.addAction.mockResolvedValue(undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  });

  it.each(["/approve", "/deny"])("does not authorize %s through a shared gateway", async command => {
    const payload = JSON.parse(readFileSync(path.join(process.cwd(), "tests/fixtures/autonomy/telegram-update.json"), "utf8"));
    payload.message.text = command + " synthetic";
    mocks.getGatewayInboundEvent.mockReturnValueOnce(undefined);
    const result = await handleTelegramWebhook("binding-1", new Request("http://localhost/webhook", {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "secret" },
      body: JSON.stringify(payload),
    }));
    expect(result.ok).toBe(true);
    expect(mocks.approveAction).not.toHaveBeenCalled();
    expect(mocks.denyAction).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(fetch).mock.calls)).toContain("No decision was recorded");
  });

  it("deduplicates repeated Telegram webhook updates", async () => {
    const fixturePath = path.join(process.cwd(), "tests", "fixtures", "autonomy", "telegram-update.json");
    const payload = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>;

    mocks.getGatewayInboundEvent
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({
        id: "event-1",
        bindingId: "binding-1",
        externalUpdateId: "424242",
        threadId: "thread-1",
        receivedAt: "2026-03-17T12:00:00.000Z",
      });

    const first = await handleTelegramWebhook(
      "binding-1",
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify(payload),
      }),
    );
    const second = await handleTelegramWebhook(
      "binding-1",
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret",
        },
        body: JSON.stringify(payload),
      }),
    );

    expect(first.ok).toBe(true);
    expect(second.ignored).toBe(true);
    expect(mocks.recordGatewayInboundEvent).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to deleteWebhook when polling mode is enabled", async () => {
    mocks.getGatewayBindingById.mockReturnValue({
      id: "binding-1",
      kind: "telegram",
      name: "Telegram Ops",
      enabled: true,
      target: "",
      vaultSecretRef: "secret-ref",
      webhookSecret: "secret",
      defaultThreadTitle: "Ops",
      configJson: {
        transportMode: "polling",
      },
      createdAt: "2026-03-17T12:00:00.000Z",
      updatedAt: "2026-03-17T12:00:00.000Z",
    });

    await syncTelegramWebhook("binding-1");

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(mocks.getSecret.mock.calls.length)).toBe("1");
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("/deleteWebhook");
  });
});

describe("outbound Discord gateway", () => {
  const target = "123456789012345678";
  const token = "synthetic.discord.bot-secret";
  const binding = { enabled: true, id: "discord", kind: "discord", vaultSecretRef: "ref", target };
  beforeEach(() => {
    mocks.getGatewayBindingById.mockReturnValue(binding);
    mocks.getSecret.mockResolvedValue(token);
  });

  it("binds the destination, bounds content, suppresses mentions and keeps a stable retry nonce", async () => {
    const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    for (let i = 0; i < 2; i++) {
      await sendGatewayMessage("discord", "@everyone " + token + " https://private.invalid " + "a".repeat(2200), { deliveryId: "same" });
    }
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://discord.com/api/v10/channels/" + target + "/messages");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bot " + token } });
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ allowed_mentions: { parse: [] }, enforce_nonce: true });
    expect(body.nonce).toHaveLength(24);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.content).not.toContain(token);
    expect(body.content).not.toContain("private.invalid");
    expect(init?.body).toEqual(send.mock.calls[1][1]?.body);
  });

  it("rejects rerouting, disabled destinations and revocation during vault reads", async () => {
    const send = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected"));
    await expect(sendGatewayMessage("discord", "report", { threadKey: "other" })).rejects.toThrow("changed");
    mocks.getGatewayBindingById.mockReturnValueOnce(binding).mockReturnValue({ ...binding, enabled: false });
    await expect(sendGatewayMessage("discord", "report")).rejects.toThrow("authorization");
    await expect(sendGatewayMessage("discord", "report")).rejects.toThrow("disabled");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps error bodies and credentials out of retry diagnostics", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(token, { status: 429 }));
    await expect(sendGatewayMessage("discord", "report")).rejects.toThrow(/^Discord delivery failed \(HTTP 429\)$/);
  });
});
