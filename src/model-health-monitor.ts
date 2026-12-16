/**
 * Bounded periodic health monitoring for model providers and models.
 *
 * Two cadences, both configurable and both skippable (interval <= 0 disables
 * that pass; manual checks still work):
 *   - connectivity: cheap `GET /models`, checks the endpoint answers and which
 *     models it currently lists (availability), default 60s;
 *   - inference: one tiny generation per model, default 5 min, run only for
 *     providers whose connectivity passed — unreachable providers are never
 *     inference-probed, so a dead LAN server is not hammered.
 *
 * Guarantees:
 *   - one check per entity in flight at a time (never overlapping);
 *   - exponential backoff after failures (capped), reset on success;
 *   - manual checks bypass backoff but not the overlap guard;
 *   - history rows are bounded (ModelRegistry retention);
 *   - timers are unref'd and stop() is idempotent — the monitor never keeps
 *     the process alive and never blocks shutdown;
 *   - every recorded error is redacted (`ProbeError` already redacts).
 */

import {
  ModelRegistry,
  type HealthCheckKind,
  type HealthStatus,
  type ModelProvider,
  type RegisteredModel,
} from "./model-registry.ts";
import {
  ProbeError,
  checkConnectivity,
  probeInference,
  type ProbeTransport,
} from "./provider-probes.ts";

export const DEFAULT_CONNECTIVITY_INTERVAL_MS = 60_000;
export const DEFAULT_INFERENCE_INTERVAL_MS = 300_000;
const MAX_BACKOFF_MULTIPLIER = 16;

export interface ModelHealthMonitorOptions {
  registry: ModelRegistry;
  transport?: ProbeTransport;
  /** <= 0 disables the periodic connectivity pass. */
  connectivityIntervalMs?: number;
  /** <= 0 disables the periodic inference pass. */
  inferenceIntervalMs?: number;
  now?: () => number;
  /** Test seam for the scheduler timers. */
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void;
}

interface BackoffState {
  consecutiveFailures: number;
  /** ms since epoch before which the automatic pass skips this entity. */
  retryAfterMs: number;
}

/** Result of one manual or automatic check, safe to serialize. */
export interface CheckOutcome {
  status: HealthStatus;
  latencyMs: number | null;
  error?: string;
  errorCategory?: string;
  /** Model ids seen during a successful connectivity check, when available. */
  modelIds?: string[];
}

export class ModelHealthMonitor {
  private readonly registry: ModelRegistry;
  private readonly transport: ProbeTransport;
  private readonly connectivityIntervalMs: number;
  private readonly inferenceIntervalMs: number;
  private readonly now: () => number;
  private readonly setIntervalFn: NonNullable<ModelHealthMonitorOptions["setIntervalFn"]>;
  private readonly clearIntervalFn: NonNullable<ModelHealthMonitorOptions["clearIntervalFn"]>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private lastConnectivityPassMs = 0;
  private lastInferencePassMs = 0;
  /** Entities with a check in flight right now — the overlap guard. */
  private readonly inFlight = new Set<string>();
  private readonly backoff = new Map<string, BackoffState>();
  /** Providers that passed connectivity since the last inference pass. */
  private readonly connectiveProviders = new Set<string>();
  private tickRunning = false;

  constructor(options: ModelHealthMonitorOptions) {
    this.registry = options.registry;
    this.transport = options.transport ?? {};
    this.connectivityIntervalMs = options.connectivityIntervalMs ?? DEFAULT_CONNECTIVITY_INTERVAL_MS;
    this.inferenceIntervalMs = options.inferenceIntervalMs ?? DEFAULT_INFERENCE_INTERVAL_MS;
    this.now = options.now ?? Date.now;
    this.setIntervalFn =
      options.setIntervalFn ??
      ((fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref?.();
        return timer;
      });
    this.clearIntervalFn = options.clearIntervalFn ?? ((timer) => clearInterval(timer));
  }

  start(): void {
    if (this.timer !== null) return;
    if (this.connectivityIntervalMs <= 0 && this.inferenceIntervalMs <= 0) return;
    const tickMs = Math.max(
      1_000,
      Math.min(
        this.connectivityIntervalMs > 0 ? this.connectivityIntervalMs : Infinity,
        this.inferenceIntervalMs > 0 ? this.inferenceIntervalMs : Infinity,
      ),
    );
    this.timer = this.setIntervalFn(() => {
      void this.tick();
    }, tickMs);
  }

  /** Stop the scheduler. In-flight checks finish on their own timers; no new
   *  passes start afterwards. Idempotent. */
  stop(): void {
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  private async tick(): Promise<void> {
    if (this.tickRunning) return;
    this.tickRunning = true;
    try {
      const now = this.now();
      if (this.connectivityIntervalMs > 0 && now - this.lastConnectivityPassMs >= this.connectivityIntervalMs) {
        this.lastConnectivityPassMs = now;
        await this.runConnectivityPass(now);
      }
      if (this.inferenceIntervalMs > 0 && now - this.lastInferencePassMs >= this.inferenceIntervalMs) {
        this.lastInferencePassMs = now;
        await this.runInferencePass(now);
      }
    } finally {
      this.tickRunning = false;
    }
  }

  /** Connectivity for every enabled provider whose backoff window has passed. */
  async runConnectivityPass(now = this.now()): Promise<void> {
    for (const provider of this.registry.listProviders()) {
      if (!provider.enabled || provider.status === "disabled") continue;
      if (this.isBackedOff(provider.id, now)) continue;
      const outcome = await this.checkProvider(provider, "automatic");
      // Availability within the same pass: compare the live model list, reusing
      // the catalogue fetched by the connectivity check.
      if (outcome.modelIds !== undefined) {
        this.applyAvailability(provider, outcome.modelIds);
      }
    }
  }

  /** Inference probes only for models of providers that passed connectivity. */
  async runInferencePass(now = this.now()): Promise<void> {
    for (const provider of this.registry.listProviders()) {
      if (!provider.enabled || provider.status === "disabled") continue;
      if (!this.connectiveProviders.has(provider.id)) continue;
      const models = this.registry.listModels(provider.id).filter((m) => m.enabled && m.disappearedAt === null);
      for (const model of models) {
        if (this.isBackedOff(model.id, now)) continue;
        await this.probeModel(model, "automatic");
      }
    }
  }

  // ---------------------------------------------------------------- checks

  /** Manual "test connection" for one provider; bypasses backoff, never overlaps. */
  async checkProviderById(providerId: string): Promise<CheckOutcome> {
    const provider = this.registry.getProviderPublic(providerId);
    if (provider === undefined) throw new Error(`provider ${providerId} not found`);
    const outcome = await this.checkProvider(provider, "manual");
    if (outcome.modelIds !== undefined) this.applyAvailability(provider, outcome.modelIds);
    return outcome;
  }

  /** Manual inference probe for one model; requires a reachable provider. */
  async probeModelById(modelId: string): Promise<CheckOutcome> {
    const model = this.registry.getModel(modelId);
    if (model === undefined) throw new Error(`model ${modelId} not found`);
    return this.probeModel(model, "manual");
  }

  private async checkProvider(provider: ModelProvider, mode: "automatic" | "manual"): Promise<CheckOutcome> {
    const key = `provider:${provider.id}`;
    if (this.inFlight.has(key)) return { status: provider.status, latencyMs: null, error: "check already in flight", errorCategory: "in-flight" };
    this.inFlight.add(key);
    const checkedAt = this.now();
    this.registry.setProviderHealth(provider.id, { status: "checking", checkedAt });
    try {
      const result = await checkConnectivity(provider.baseUrl, this.credential(provider.id), this.transport);
      this.registry.setProviderHealth(provider.id, {
        status: "healthy",
        checkedAt: this.now(),
        latencyMs: result.latencyMs,
      });
      this.record("provider", provider.id, "connectivity", "healthy", this.now(), result.latencyMs);
      this.clearBackoff(provider.id);
      this.connectiveProviders.add(provider.id);
      return { status: "healthy", latencyMs: result.latencyMs, modelIds: result.modelIds };
    } catch (err) {
      const { message, category } = categorize(err);
      const failedAt = this.now();
      this.registry.setProviderHealth(provider.id, {
        status: category === "auth" ? "degraded" : "offline",
        checkedAt: failedAt,
        error: message,
        errorCategory: category,
      });
      this.record("provider", provider.id, "connectivity", category === "auth" ? "degraded" : "offline", failedAt, null, message, category);
      if (mode === "automatic") this.applyBackoff(provider.id);
      this.connectiveProviders.delete(provider.id);
      return { status: category === "auth" ? "degraded" : "offline", latencyMs: null, error: message, errorCategory: category };
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Compare registry rows against the provider's live model list: models that
   * come back clear `disappeared_at`, models missing from the list are marked
   * disappeared (rows survive for history). No network call — this reuses the
   * catalogue fetched by the connectivity check.
   */
  private applyAvailability(provider: ModelProvider, liveIds: string[]): void {
    const seen = new Set(liveIds);
    for (const model of this.registry.listModels(provider.id)) {
      if (!model.enabled) continue;
      if (!seen.has(model.providerModelId)) continue;
      if (model.disappearedAt !== null) {
        // Coming back: the upsert clears disappeared_at and refreshes last_seen.
        this.registry.upsertDiscoveredModel(provider.id, { providerModelId: model.providerModelId });
      }
      if (model.status === "offline") {
        this.registry.setModelHealth(model.id, { status: "degraded", checkedAt: this.now(), kind: "availability" });
      }
    }
    this.registry.markUndiscoveredModels(provider.id, liveIds);
  }

  private async probeModel(model: RegisteredModel, mode: "automatic" | "manual"): Promise<CheckOutcome> {
    const key = `model:${model.id}`;
    if (this.inFlight.has(key)) return { status: model.status, latencyMs: null, error: "check already in flight", errorCategory: "in-flight" };
    const provider = this.registry.getProviderPublic(model.providerId);
    if (provider === undefined) return { status: "offline", latencyMs: null, error: "provider missing", errorCategory: "not-found" };
    if (!provider.enabled) return { status: "disabled", latencyMs: null, error: "provider disabled", errorCategory: "disabled" };
    if (!model.enabled) return { status: "disabled", latencyMs: null, error: "model disabled", errorCategory: "disabled" };
    this.inFlight.add(key);
    const started = this.now();
    this.registry.setModelHealth(model.id, { status: "checking", checkedAt: started, kind: "inference" });
    try {
      const result = await probeInference(provider.baseUrl, model.providerModelId, this.credential(provider.id), this.transport);
      const checkedAt = this.now();
      this.registry.setModelHealth(model.id, {
        status: "healthy",
        checkedAt,
        kind: "inference",
        latencyMs: result.latencyMs,
        ttftMs: result.ttftMs,
        tokensPerSec: result.tokensPerSec,
      });
      this.dbRecord("model", model.id, "inference", "healthy", checkedAt, result.latencyMs, null, null, result.ttftMs, result.tokensPerSec);
      this.clearBackoff(model.id);
      return { status: "healthy", latencyMs: result.latencyMs };
    } catch (err) {
      const { message, category } = categorize(err);
      const checkedAt = this.now();
      this.registry.setModelHealth(model.id, {
        status: "offline",
        checkedAt,
        kind: "inference",
        error: message,
        errorCategory: category,
      });
      this.dbRecord("model", model.id, "inference", "offline", checkedAt, null, message, category);
      if (mode === "automatic") this.applyBackoff(model.id);
      return { status: "offline", latencyMs: null, error: message, errorCategory: category };
    } finally {
      this.inFlight.delete(key);
    }
  }

  // --------------------------------------------------------------- internals

  /** Only the adapter factory and the monitor read credentials, in-process. */
  private credential(providerId: string): string | null {
    const row = this.registry.getProviderRow(providerId);
    if (row === undefined) return null;
    const value = (row as Record<string, unknown>).api_key;
    return typeof value === "string" && value !== "" ? value : null;
  }

  private isBackedOff(id: string, now: number): boolean {
    const state = this.backoff.get(id);
    return state !== undefined && now < state.retryAfterMs;
  }

  private applyBackoff(id: string): void {
    const state = this.backoff.get(id) ?? { consecutiveFailures: 0, retryAfterMs: 0 };
    state.consecutiveFailures += 1;
    const factor = Math.min(MAX_BACKOFF_MULTIPLIER, 2 ** (state.consecutiveFailures - 1));
    const base = this.connectivityIntervalMs > 0 ? this.connectivityIntervalMs : DEFAULT_CONNECTIVITY_INTERVAL_MS;
    state.retryAfterMs = this.now() + base * factor;
    this.backoff.set(id, state);
  }

  private clearBackoff(id: string): void {
    this.backoff.delete(id);
  }

  private record(
    entity: "provider" | "model",
    entityId: string,
    kind: HealthCheckKind,
    status: HealthStatus,
    checkedAt: number,
    latencyMs: number | null,
    error?: string,
    errorCategory?: string,
  ): void {
    this.dbRecord(entity, entityId, kind, status, checkedAt, latencyMs, error ?? null, errorCategory ?? null);
  }

  private dbRecord(
    entity: "provider" | "model",
    entityId: string,
    kind: HealthCheckKind,
    status: HealthStatus,
    checkedAt: number,
    latencyMs: number | null,
    error: string | null,
    errorCategory: string | null,
    ttftMs: number | null = null,
    tokensPerSec: number | null = null,
  ): void {
    this.registry.recordHealthCheck({
      entity,
      entityId,
      kind,
      status,
      latencyMs,
      ttftMs,
      tokensPerSec,
      error,
      errorCategory,
      checkedAt,
    });
  }
}

export function categorize(err: unknown): { message: string; category: string } {
  if (err instanceof ProbeError) {
    return { message: err.message, category: err.category };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { message, category: "network" };
}
