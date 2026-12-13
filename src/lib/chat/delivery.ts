import type { ChatMessage } from "@/lib/state/types";

export function hasDeliveryReceipt(messages: Pick<ChatMessage, "role" | "metadata">[], deliveryId: string): boolean {
  return messages.some(message => message.role === "user" && message.metadata?.deliveryId === deliveryId);
}

// Keep the last confirmed receipt even when a subsequent history refresh fails.
// Bound reconciliation independently of the lifetime of the provider stream.
export async function reconcileDelivery<T extends Pick<ChatMessage, "role" | "metadata">>(options: {
  attempts: number;
  deliveryId?: string;
  load: () => Promise<T[]>;
  terminal: (messages: T[]) => boolean;
}): Promise<T[]> {
  let latest: T[] = [];
  let confirmed: T[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10000); });
  try {
    for (let attempt = 0; attempt < options.attempts; attempt++) {
      if (attempt > 0) {
        const delay = new Promise<boolean>(resolve => setTimeout(() => resolve(true), 300 * attempt));
        if (!await Promise.race([deadline, delay])) break;
      }
      const messages = await Promise.race([deadline, options.load().catch(() => [])]);
      if (!messages) break;
      latest = messages;
      if (!options.deliveryId || hasDeliveryReceipt(messages, options.deliveryId)) {
        if (options.deliveryId) confirmed = messages;
        if (options.terminal(messages)) return messages;
      }
    }
    return confirmed ?? latest;
  } finally {
    clearTimeout(timer);
  }
}
