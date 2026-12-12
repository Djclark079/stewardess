import type { ChatMessage } from "@/lib/state/types";

export function hasDeliveryReceipt(messages: Pick<ChatMessage, "role" | "metadata">[], deliveryId: string): boolean {
  return messages.some(message => message.role === "user" && message.metadata?.deliveryId === deliveryId);
}
