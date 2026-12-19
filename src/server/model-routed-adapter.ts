/**
 * Per-agent model routing for real executions.
 *
 * The execution chain (launcher -> sequential executor -> runner -> adapter)
 * keeps its existing shape: it receives one `OpenCodeAdapter` per execution.
 * This adapter routes each call to the sub-adapter configured for the calling
 * stage's agent:
 *
 *   - no assignment (or hidden default agent)  -> the default adapter, built
 *     from the resolved orchestrator config (existing behaviour, untouched);
 *   - an assignment                            -> a dedicated
 *     `LiveOpenCodeAdapter` whose model is `<provider>/<model>` and whose
 *     config carries the provider's endpoint, injected through the per-spawn
 *     `OPENCODE_CONFIG_CONTENT` (configOverrides). The global OpenCode config
 *     file is only READ, never written, so unrelated projects and users are
 *     unaffected.
 *
 * No silent substitution: when an assigned model's provider or model row is
 * disabled, routing throws `AssignedModelUnavailableError` and the stage fails
 * with that explicit message instead of running on another model.
 *
 * Model pinning: the executor snapshots a stage's model with `describeModel()`
 * BEFORE the task runs, while the live adapter's server spawn takes seconds.
 * To keep the snapshot truthful and a running stage on the config it started
 * with, `describeModel()` records the resolution as pending, `beginSession()`
 * consumes it and pins the result for the session, and `prompt()` reuses the
 * pin. Assignment changes therefore only take effect at the NEXT stage start
 * (or retry), never mid-stage.
 */

import fs from "node:fs";
import os from "node:os";
import {
  LiveOpenCodeAdapter,
  globalOpencodeConfigPath,
  parseModelString,
  type AgentDescriptor,
  type OpenCodeAdapter,
  type OpenCodeAdapterOptions,
  type OpenCodePromptResult,
} from "../opencode.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ModelSnapshot } from "../workflow.ts";

/** Identity + provenance of the model a call will actually run with. */
export interface StageModelInfo {
  snapshot: ModelSnapshot;
  source: "assignment" | "default";
}

export class AssignedModelUnavailableError extends Error {
  readonly agentId: string;
  constructor(agentId: string, message: string) {
    super(`agent "${agentId}": ${message}`);
    this.name = "AssignedModelUnavailableError";
    this.agentId = agentId;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read the global OpenCode config; missing/malformed reads as empty. Never logs content. */
function readGlobalConfig(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(globalOpencodeConfigPath(os.homedir()), "utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Build the per-spawn config override that registers the assigned provider,
 * in BOTH config schemas opencode reads: the current `providers` schema
 * (`package` + `settings`) and the legacy `provider` schema (`npm` +
 * `options`). Shallow top-level merging means the override must carry the
 * COMPLETE provider maps, so the global maps are cloned and the assigned
 * entry is added on top — every other provider the default model may need
 * stays present.
 */
export function buildProviderConfigOverrides(
  globalConfig: Record<string, unknown>,
  providerName: string,
  baseUrl: string,
  apiKey: string | null,
  knownModels: readonly { providerModelId: string; displayName: string | null; contextWindow: number | null }[],
): Record<string, unknown> {
  const models: Record<string, unknown> = {};
  for (const model of knownModels) {
    const entry: Record<string, unknown> = {
      name: model.displayName ?? model.providerModelId,
    };
    if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
      entry.limit = { context: model.contextWindow };
    }
    models[model.providerModelId] = entry;
  }
  const settings: Record<string, unknown> = { baseURL: baseUrl, timeout: false };
  if (apiKey !== null && apiKey !== "") settings.apiKey = apiKey;
  const currentBlock = {
    name: providerName,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { ...settings },
    models,
  };
  const legacyBlock = {
    npm: "@ai-sdk/openai-compatible",
    name: providerName,
    options: { ...settings },
    settings: { ...settings },
    models,
  };
  const mergedProvider = { ...(isRecord(globalConfig.provider) ? globalConfig.provider : {}), [providerName]: legacyBlock };
  const mergedProviders = {
    ...(isRecord(globalConfig.providers) ? globalConfig.providers : {}),
    [providerName]: currentBlock,
  };
  return { provider: mergedProvider, providers: mergedProviders };
}

const DEFAULT_KEY = "\u0000default";

/** A resolved routing target: pool key, sub-adapter, and snapshot identity. */
interface RoutedTarget {
  key: string;
  adapter: OpenCodeAdapter;
  info: StageModelInfo;
}

export interface ModelRoutedAdapterDeps {
  registry: ModelRegistry;
  defaults: OpenCodeAdapterOptions;
  /** Test seam: replaces LiveOpenCodeAdapter construction. */
  createAdapter?: (options: OpenCodeAdapterOptions) => OpenCodeAdapter;
  /** Test seam for the global config read. */
  readGlobalConfig?: () => Record<string, unknown>;
}

/**
 * One routed adapter per execution (like the adapter it wraps). Sub-adapters
 * are created lazily per distinct (model, endpoint) pair and closed together,
 * so a workflow whose stages use two models spawns exactly two OpenCode
 * servers and running executions never share state with assignment changes.
 */
export class ModelRoutedAdapter implements OpenCodeAdapter {
  readonly kind = "live" as const;
  readonly options: OpenCodeAdapterOptions;

  private readonly registry: ModelRegistry;
  private readonly defaults: OpenCodeAdapterOptions;
  private readonly createAdapter: (options: OpenCodeAdapterOptions) => OpenCodeAdapter;
  private readonly readGlobalConfig: () => Record<string, unknown>;
  private readonly adapters = new Map<string, OpenCodeAdapter>();
  /** Agent used by the most recent routed call; abort()/activeSessionId() fall back to it. */
  private lastAdapter: OpenCodeAdapter | null = null;
  /**
   * Resolution recorded by describeModel() at stage start, consumed by the
   * next beginSession() for the same agent (keyed like the adapter pool).
   * Keeps a running stage on the model its snapshot recorded, even when the
   * assignment changes while the OpenCode server is spawning.
   */
  private readonly pending = new Map<string, RoutedTarget>();
  /**
   * Resolution pinned by beginSession() for the agent's session lifetime;
   * prompt() reuses it so a prompt can never run on a different model than
   * the session that was spawned for it.
   */
  private readonly pins = new Map<string, RoutedTarget>();

  constructor(deps: ModelRoutedAdapterDeps) {
    this.registry = deps.registry;
    this.defaults = deps.defaults;
    this.createAdapter = deps.createAdapter ?? ((options) => new LiveOpenCodeAdapter(options));
    this.readGlobalConfig = deps.readGlobalConfig ?? readGlobalConfig;
    this.options = deps.defaults;
  }

  /**
   * Resolve which sub-adapter serves `agentId`. Throws when an assignment
   * exists but its target is disabled — the explicit, no-fallback behaviour.
   */
  private resolve(agentId: string | undefined): RoutedTarget {
    const resolved = this.registry.resolveAgentModel(agentId);
    if (resolved === undefined) {
      return { key: DEFAULT_KEY, adapter: this.ensureDefault(), info: this.defaultInfo() };
    }
    if (!resolved.providerEnabled || resolved.providerStatus === "disabled") {
      throw new AssignedModelUnavailableError(
        agentId ?? "",
        `assigned provider "${resolved.providerName}" is disabled — assign another model or re-enable the provider (no automatic fallback)`,
      );
    }
    if (!resolved.modelEnabled || resolved.modelStatus === "disabled") {
      throw new AssignedModelUnavailableError(
        agentId ?? "",
        `assigned model "${resolved.providerName}/${resolved.providerModelId}" is disabled — assign another model or re-enable it (no automatic fallback)`,
      );
    }
    const modelString = `${resolved.providerName}/${resolved.providerModelId}`;
    const knownModels = this.registry
      .listModels(resolved.providerId)
      .filter((m) => m.enabled)
      .map((m) => ({ providerModelId: m.providerModelId, displayName: m.displayName, contextWindow: m.contextWindow }));
    const key = `${modelString}\u0000${resolved.baseUrl}`;
    let adapter = this.adapters.get(key);
    if (adapter === undefined) {
      const overrides = buildProviderConfigOverrides(
        this.readGlobalConfig(),
        resolved.providerName,
        resolved.baseUrl,
        resolved.apiKey,
        knownModels,
      );
      adapter = this.createAdapter({
        ...this.defaults,
        model: modelString,
        endpoint: undefined, // endpoint comes from the injected provider block instead
        configOverrides: { ...(this.defaults.configOverrides ?? {}), ...overrides },
      });
      this.adapters.set(key, adapter);
    }
    const info: StageModelInfo = {
      source: "assignment",
      snapshot: {
        providerId: resolved.providerId,
        providerName: resolved.providerName,
        providerModelId: resolved.providerModelId,
        modelId: resolved.modelId,
      },
    };
    return { key, adapter, info };
  }

  private ensureDefault(): OpenCodeAdapter {
    let adapter = this.adapters.get(DEFAULT_KEY);
    if (adapter === undefined) {
      adapter = this.createAdapter(this.defaults);
      this.adapters.set(DEFAULT_KEY, adapter);
    }
    return adapter;
  }

  private defaultInfo(): StageModelInfo {
    let providerName = "";
    let providerModelId = "";
    try {
      const parsed = parseModelString(this.defaults.model);
      providerName = parsed.providerID;
      providerModelId = parsed.modelID;
    } catch {
      // malformed default model string: snapshot best-effort, never fatal
    }
    return {
      source: "default",
      snapshot: { providerId: null, providerName, providerModelId, modelId: null },
    };
  }

  /**
   * Identity the stage starting now for `agentId` will run with. Records the
   * resolution as pending so the next beginSession() for the same agent runs
   * on exactly this model even if the assignment changes meanwhile; an older
   * pin for the agent is stale (a new stage execution is starting) and is
   * dropped. Never exposes credentials.
   */
  describeModel(agentId?: string): StageModelInfo {
    const key = agentId ?? DEFAULT_KEY;
    this.pins.delete(key);
    const target = this.resolve(agentId);
    this.pending.set(key, target);
    return target.info;
  }

  async probe(): Promise<string> {
    return this.ensureDefault().probe();
  }

  async isReady(): Promise<boolean> {
    return this.ensureDefault().isReady();
  }

  /**
   * Agent-aware readiness: resolve the target this agent actually runs with
   * and probe exactly that sub-adapter — never a shape that differs from the
   * execution's routing. A disabled assignment throws
   * `AssignedModelUnavailableError` (explicit, no fallback); no assignment
   * resolves the default target. When the target is not ready, the underlying
   * probe cause is captured as a secret-safe detail (agent + resolution source
   * + cause) so the stage failure is actionable — `isReady()` collapses the
   * cause to `false` by contract, so the probe is repeated once on the failure
   * path to surface it. Test doubles whose probe does not model readiness may
   * yield no cause; the gate then falls back to its generic message.
   */
  async readinessFor(agentId?: string): Promise<{ ready: boolean; detail?: string }> {
    const target = this.resolve(agentId);
    if (await target.adapter.isReady()) return { ready: true };
    try {
      await target.adapter.probe();
      return { ready: false };
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      return {
        ready: false,
        detail: `agent "${agentId ?? "default"}" resolved via ${target.info.source}: ${cause}`,
      };
    }
  }

  async beginSession(agent?: string, directory?: string): Promise<string> {
    const key = agent ?? DEFAULT_KEY;
    const recorded = this.pending.get(key);
    this.pending.delete(key);
    const target = recorded ?? this.resolve(agent);
    this.pins.set(key, target);
    this.lastAdapter = target.adapter;
    return target.adapter.beginSession?.(agent, directory) ?? "";
  }

  async prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: import("../opencode.ts").OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    const key = input.agent ?? DEFAULT_KEY;
    const pinned = this.pins.get(key);
    const target = pinned ?? this.resolve(input.agent);
    this.lastAdapter = target.adapter;
    return target.adapter.prompt(input);
  }

  async abort(sessionId?: string): Promise<void> {
    const adapters = new Set<OpenCodeAdapter>([...this.adapters.values()]);
    await Promise.allSettled([...adapters].map((adapter) => adapter.abort(sessionId)));
  }

  activeSessionId(): string | undefined {
    return this.lastAdapter?.activeSessionId();
  }

  async close(): Promise<void> {
    const adapters = [...this.adapters.values()];
    this.adapters.clear();
    this.pending.clear();
    this.pins.clear();
    this.lastAdapter = null;
    await Promise.allSettled(adapters.map((adapter) => adapter.close()));
  }

  async listAgents(): Promise<AgentDescriptor[]> {
    return this.ensureDefault().listAgents();
  }

  async getAgent(agentId: string): Promise<AgentDescriptor> {
    return this.ensureDefault().getAgent(agentId);
  }
}
