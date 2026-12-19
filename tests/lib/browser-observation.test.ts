import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { observeBrowserSurfaces } from "@/lib/discovery/browser-observer";
import type { DiscoveryCandidate } from "@/lib/discovery/types";

const mock = vi.hoisted(() => ({ root: "", launch: vi.fn() }));
vi.mock("@/lib/state/db", () => ({ getDataDir: () => mock.root }));
vi.mock("@/lib/runtime/playwright", () => ({ loadPlaywrightChromiumRuntime: () => ({ launch: mock.launch }) }));
const candidate: DiscoveryCandidate = {
  ip: "192.0.2.1", source: "passive", observations: [], metadata: {},
  services: [{ id: "fixture", port: 443, transport: "tcp", name: "https", secure: true, lastSeenAt: "now" }],
};
afterEach(() => vi.unstubAllGlobals());

it("rejects redirects and invalid host strings without recording a successful observation", async () => {
  const send = vi.fn().mockRejectedValue(new Error("redirect"));
  vi.stubGlobal("fetch", send);
  expect(await observeBrowserSurfaces([candidate, { ...candidate, ip: "invalid.example" }])).toEqual([]);
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith("https://192.0.2.1:443/", expect.objectContaining({ redirect: "error", credentials: "omit" }));
  expect(mock.launch).not.toHaveBeenCalled();
});

it("bounds document data and renders exclusively offline without persisting raw markup", async () => {
  mock.root = mkdtempSync(join(tmpdir(), "observer-"));
  try {
    const page = { setContent: vi.fn(), screenshot: vi.fn() };
    const context = { route: vi.fn(), newPage: () => page, close: vi.fn() };
    const newContext = vi.fn(() => context);
    mock.launch.mockResolvedValue({ newContext, close: vi.fn() });
    const send = vi.fn().mockResolvedValueOnce(new Response("<title>Fixture</title><!--private-sentinel-->" + "x".repeat(250_000)))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", send);
    const results = await observeBrowserSurfaces([candidate], { captureScreenshots: true });
    expect(newContext).toHaveBeenCalledWith(expect.objectContaining({ offline: true, javaScriptEnabled: false, serviceWorkers: "block" }));
    expect(page.setContent.mock.calls[0][0].length).toBeLessThan(201_000);
    expect(page.screenshot).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(results[0].metadata.endpoints[0].title).toBe("Fixture");
    expect(JSON.stringify(results)).not.toContain("private-sentinel");
  } finally { rmSync(mock.root, { recursive: true, force: true }); }
});
