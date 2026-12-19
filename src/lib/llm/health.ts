import type { LlmHealthState } from "@/lib/state/types";

interface ProviderHealth {
  state: LlmHealthState;
  failures: number;
  lastChangedAt: string;
  lastFailureAt?: string;
}

class LlmHealthController {
  private readonly health = new Map<string, ProviderHealth>();

  // Only observations made in this process count. Reading health never probes a provider.
  summary() {
    const counts = { AVAILABLE: 0, DEGRADED: 0, UNAVAILABLE: 0, SAFE_MODE: 0 };
    let latestObservation: string | null = null;
    for (const { state, lastChangedAt } of this.health.values()) {
      counts[state]++;
      if (!latestObservation || latestObservation < lastChangedAt) latestObservation = lastChangedAt;
    }
    return { observed: this.health.size, counts, latestObservation };
  }

  getState(provider: string): ProviderHealth {
    return this.health.get(provider) ?? {
      state: "AVAILABLE",
      failures: 0,
      lastChangedAt: new Date().toISOString(),
    };
  }

  reportSuccess(provider: string): ProviderHealth {
    const next: ProviderHealth = {
      state: "AVAILABLE",
      failures: 0,
      lastChangedAt: new Date().toISOString(),
    };
    this.health.set(provider, next);
    return next;
  }

  reportFailure(provider: string, options?: { safeMode?: boolean }): ProviderHealth {
    const current = this.getState(provider);
    const failures = current.failures + 1;

    let state: LlmHealthState = "DEGRADED";
    if (options?.safeMode) {
      state = "SAFE_MODE";
    } else if (failures >= 5) {
      state = "UNAVAILABLE";
    } else if (failures >= 2) {
      state = "DEGRADED";
    }

    const next: ProviderHealth = {
      state,
      failures,
      lastChangedAt: new Date().toISOString(),
      lastFailureAt: new Date().toISOString(),
    };
    this.health.set(provider, next);
    return next;
  }

  laneBAllowed(provider: string): boolean {
    const state = this.getState(provider).state;
    return state === "AVAILABLE" || state === "DEGRADED";
  }
}

export const llmHealthController = new LlmHealthController();
