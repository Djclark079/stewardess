import { expect, it, vi } from "vitest";
import { WorkerDrain } from "@/lib/agent/drain";

it("drains one running task per lane before closing sessions and stops admission", async () => {
  const drain = new WorkerDrain();
  const blocked = vi.fn();
  const close = vi.fn(async () => {});
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  drain.start("runtime", () => wait, blocked);
  drain.start("runtime", blocked, blocked);
  await Promise.resolve();
  const finished = drain.stop(close, 1000);
  drain.start("notification", blocked, blocked);
  expect(close).not.toHaveBeenCalled();
  expect(drain.stop(close, 1000)).toBe(finished);
  release();
  expect(await finished).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(blocked).not.toHaveBeenCalled();
});

it("keeps the lease when a task or session does not drain", async () => {
  vi.useFakeTimers();
  try {
    const drain = new WorkerDrain();
    drain.start("web", () => new Promise<void>(() => {}), vi.fn());
    const result = drain.stop(async () => {}, 8000);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await result).toBe(false);
    expect(await new WorkerDrain().stop(async () => { throw Error(); }, 100)).toBe(false);
  } finally { vi.useRealTimers(); }
});
