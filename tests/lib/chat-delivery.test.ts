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
