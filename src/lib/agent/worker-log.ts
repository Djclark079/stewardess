import { stateStore } from "@/lib/state/store";

const priority = { error: 0, warn: 1, info: 2 };
const lanes = new Set(["scanner", "runtime", "discovery enrichment", "mission autonomy", "coordinator",
  "protocol sweep", "web sweep", "gateway", "notification", "assurance queue", "discovery enrichment queue",
  "mission autonomy queue", "leadership", "cleanup", "persistence", "shutdown"]);

export function failureCategory(error: unknown) {
  if (error instanceof Error) {
    switch (error.name) {
      case "AbortError": return "cancelled";
      case "TimeoutError": return "timeout";
      case "SqliteError": return "database";
      case "ZodError": return "validation";
    }
  }
  return "operation_failed";
}

export function workerLog(level: keyof typeof priority, lane: string,
  event: "failed" | "lease_acquired" | "lease_lost" | "drain_timeout" | "legacy_jobs_removed", error?: unknown) {
  if (level !== "error") {
    try {
      const threshold = stateStore.getRuntimeSettings().workerLogLevel ?? "warn";
      if (priority[level] > priority[threshold]) return;
    } catch { return; }
  }
  console[level](JSON.stringify({
    level, lane: lanes.has(lane) ? lane : "background", event,
    category: event === "failed" ? failureCategory(error) : undefined,
  }));
}
