import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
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

// Only store an opaque turn ID and a salted fingerprint, never the draft.
// sessionStorage survives a reload but is scoped to this tab and origin.
type Receipt = { id: string; fingerprint: string; expires: number };
const hash = (parts: string[]) => bytesToHex(sha256(utf8ToBytes(JSON.stringify(parts))));
const prefix = "stewardess.pending.v1.";

export class PendingTurns {
  private readonly turns = new Map<string, Receipt>();
  constructor(private readonly identity?: string) {}

  private key(session: string) {
    return prefix + hash([this.identity ?? "", session]);
  }

  private read(key: string): Receipt | undefined {
    const memory = this.turns.get(key);
    if (memory) return memory;
    if (!this.identity) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (saved && typeof saved.id === "string" && /^[0-9a-f-]{36}$/i.test(saved.id)
        && Number.isFinite(saved.expires)) return saved;
    } catch { /* Storage blocked or invalid. Use the in-memory receipt. */ }
  }

  begin(session: string, text: string, create: () => string) {
    const key = this.key(session);
    const prior = this.read(key);
    if (prior && prior.expires > Date.now() && prior.fingerprint === hash([prior.id, text])) return prior.id;
    const id = create();
    const receipt = { id, fingerprint: hash([id, text]), expires: Date.now() + 86400000 };
    this.turns.set(key, receipt);
    if (this.identity) {
      try { sessionStorage.setItem(key, JSON.stringify(receipt)); } catch { /* memory only */ }
    }
    return id;
  }

  forget(session: string, id?: string) {
    const key = this.key(session);
    if (id && this.read(key)?.id !== id) return;
    this.turns.delete(key);
    if (this.identity) {
      try { sessionStorage.removeItem(key); } catch { /* memory only */ }
    }
  }

  clear() {
    this.turns.clear();
    if (!this.identity) return;
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
      }
    } catch { /* memory only */ }
  }
}
