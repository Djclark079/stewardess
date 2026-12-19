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
    clearInterval(this.timer);
    this.controller.abort();
  }
}
