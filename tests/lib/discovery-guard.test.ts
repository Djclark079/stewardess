import { afterEach, expect, it, vi } from "vitest";
import { DiscoveryGuard } from "@/lib/agent/discovery-guard";
import { collectPacketIntelSnapshot } from "@/lib/discovery/packet-intel";
import { runCommand, runShell } from "@/lib/utils/shell";

vi.mock("@/lib/utils/shell", () => ({ runShell: vi.fn(), runCommand: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("discards late results and aborts the pending collector on lost authority", async () => {
  vi.useFakeTimers();
  let valid = true;
  const guard = new DiscoveryGuard(() => { if (!valid) throw Error("revoked"); });
  vi.mocked(runShell).mockResolvedValue({ ok: true, code: 0, stdout: "fixture", stderr: "" });
  vi.mocked(runCommand).mockImplementation((_file, _args, _timeout, _cwd, signal) => new Promise(resolve => {
    expect(signal).toBe(guard.signal);
    signal!.addEventListener("abort", () => resolve({ ok: false, code: 1, stdout: "partial", stderr: "" }));
  }));
  const pending = collectPacketIntelSnapshot({ signal: guard.signal });
  const observed = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(500);
  expect(runCommand).toHaveBeenCalledOnce();
  valid = false;
  await vi.advanceTimersByTimeAsync(500);
  await observed;
  valid = true;
  expect(guard.check).toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it("closing twice cancels a cycle before starting any transport", async () => {
  const guard = new DiscoveryGuard(() => {});
  guard.close();
  guard.close();
  await expect(collectPacketIntelSnapshot({ signal: guard.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(runShell).not.toHaveBeenCalled();
  expect(runCommand).not.toHaveBeenCalled();
});
