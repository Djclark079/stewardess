// Close admission synchronously before waiting. A timed-out process leaves
// leadership to expire so a successor cannot start on an early release.
export class WorkerDrain {
  private closed = false;
  private readonly pending = new Map<string, Promise<void>>();
  private result?: Promise<boolean>;

  start(name: string, task: () => Promise<unknown>, failure: (name: string, error: unknown) => void) {
    if (this.closed || this.pending.has(name)) return;
    const run = Promise.resolve().then(task).then(() => {}, error => failure(name, error))
      .finally(() => { this.pending.delete(name); });
    this.pending.set(name, run);
  }

  stop(close: () => Promise<void>, timeoutMs: number) {
    if (this.result) return this.result;
    this.closed = true;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const drain = Promise.all([...this.pending.values()]).then(close).then(() => true, () => false);
    this.result = Promise.race([drain, timeout]).finally(() => clearTimeout(timer));
    return this.result;
  }
}
