import { afterAll, expect, it, vi } from "vitest";
import { getDb, getAuditDb, applyStateSchemaAndMigrations } from "@/lib/state/db";
import { stateStore } from "@/lib/state/store";
import { getProviderConfig } from "@/lib/llm/config";
import { defaultProfile } from "@/lib/llm/request-profile";

vi.mock("@/lib/state/db", async (original) => {
  const db = await original<typeof import("@/lib/state/db")>();
  const Database = (await import("better-sqlite3")).default;
  const state = new Database(":memory:");
  const audit = new Database(":memory:");
  db.applyStateSchemaAndMigrations(state);
  db.applyAuditSchemaAndMigrations(audit, { stateDatabase: state });
  return { ...db, getDb: () => state, getAuditDb: () => audit };
});

afterAll(() => { getDb().close(); getAuditDb().close(); });

it("preserves compatible provider profiles through schema migration and whole-state saves", async () => {
  const requestProfile = { ...defaultProfile, reasoning: "low" as const, tools: false };
  await stateStore.setProviderConfig({ provider: "custom", model: "alias", enabled: true, requestProfile });
  applyStateSchemaAndMigrations(getDb());
  expect(await getProviderConfig("custom")).toMatchObject({ requestProfile });
  await stateStore.updateState(state => {
    const provider = state.providerConfigs.find(item => item.provider === "custom")!;
    provider.apiStyle = "responses";
    return state;
  });
  expect(await getProviderConfig("custom")).toMatchObject({ requestProfile, apiStyle: "responses" });
});
