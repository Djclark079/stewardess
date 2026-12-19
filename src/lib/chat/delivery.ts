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

// Keep at most one uncertain submission per session, in memory only.
export class PendingTurns {
  private readonly turns = new Map<string, { text: string; id: string }>();

  begin(session: string, text: string, create: () => string) {
    const prior = this.turns.get(session);
    if (prior?.text === text) return prior.id;
    const id = create();
    this.turns.set(session, { text, id });
    return id;
  }

  forget(session: string, id?: string) {
    if (!id || this.turns.get(session)?.id === id) this.turns.delete(session);
  }

  clear() {
    this.turns.clear();
  }
}
