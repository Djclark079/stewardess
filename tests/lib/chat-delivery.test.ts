import { expect, it } from "vitest";
import { hasDeliveryReceipt } from "@/lib/chat/delivery";

it("only acknowledges the submitted turn against saved user records", () => {
  expect(hasDeliveryReceipt([], "new")).toBe(false);
  expect(hasDeliveryReceipt([
    { role: "user", metadata: { deliveryId: "old" } },
    { role: "assistant", metadata: { deliveryId: "new" } },
  ], "new")).toBe(false);
  expect(hasDeliveryReceipt([{ role: "user", metadata: { deliveryId: "new" } }], "new")).toBe(true);
});

import { vi } from "vitest";
import { reconcileDelivery } from "@/lib/chat/delivery";

it("returns the saved receipt when later reads fail or stall, and times out without one", async () => {
  vi.useFakeTimers();
  try {
    const receipt = [{ role: "user" as const, metadata: { deliveryId: "new" } }];
    for (const initial of [receipt, []]) {
      const load = vi.fn<() => Promise<typeof receipt>>().mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(new Error("offline")).mockImplementation(() => new Promise(() => {}));
      const result = reconcileDelivery({ attempts: 6, deliveryId: "new", load, terminal: () => false });
      await vi.advanceTimersByTimeAsync(10000);
      expect(await result).toEqual(initial);
      expect(load).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});
