import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type Trace = { requestId: string; jobId?: string; attempt?: number };
const context = new AsyncLocalStorage<Trace>();
const valid = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

export function tracePayload(payload: Record<string, unknown>) {
  const requestId = valid(payload.requestId) ? payload.requestId : context.getStore()?.requestId ?? randomUUID();
  return { ...payload, requestId };
}

export function tracedAction(fields: Record<string, unknown>) {
  const trace = context.getStore();
  return trace ? { ...fields, ...trace } : fields;
}

// Scope to a single claim. Concurrent jobs and the scheduler must not share context.
export function withJobTrace<T>(job: { id: string; payload: Record<string, unknown>; attempts: number },
  operation: () => T): T {
  const requestId = valid(job.payload.requestId) ? job.payload.requestId : randomUUID();
  return context.run({ requestId, jobId: job.id, attempt: job.attempts }, operation);
}

export function traceOutcome(outcome: "completed" | "retry", level: () => string | undefined) {
  const trace = context.getStore();
  if (!trace) return;
  try {
    const threshold = level() ?? "warn";
    if (threshold === "error" || (threshold !== "info" && outcome === "completed")) return;
    const severity = outcome === "retry" ? "warn" : "info";
    console[severity](JSON.stringify({ level: severity, event: "durable_job", outcome, ...trace }));
  } catch { /* A diagnostic failure cannot invalidate a committed acknowledgement. */ }
}
