// Next may load route and worker modules separately in the same process.
const shared = globalThis as typeof globalThis & { stewardDiscoveryGuards?: Set<DiscoveryGuard> };
const guards = shared.stewardDiscoveryGuards ??= new Set<DiscoveryGuard>();

export function recheckDiscoveryGuards() {
  for (const guard of guards) {
    try { guard.check(); } catch { /* check closes the revoked guard */ }
  }
}

// Stop accepting results as soon as the cycle loses its lease, authorization
// or deadline. Closing the guard is permanent even if authority later returns.
export class DiscoveryGuard {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly validate: () => void) {
    this.timer = setInterval(() => {
      try { this.check(); } catch { /* The abort signal conveys revocation. */ }
    }, 1000);
    this.timer.unref?.();
    guards.add(this);
  }

  check = () => {
    this.signal.throwIfAborted();
    try {
      this.validate();
    } catch (error) {
      this.close();
      throw error;
    }
  };

  close() {
    guards.delete(this);
    clearInterval(this.timer);
    this.controller.abort();
  }
}
