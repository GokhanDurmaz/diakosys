import fs from "node:fs";
import path from "node:path";
import { getDefaultEndpoint, DEFAULT_MODEL_ID, DEFAULT_PROVIDER } from "./defaults.ts";
import type { RetryPolicy } from "./retry.ts";
import { DEFAULT_RETRY_POLICY } from "./retry.ts";
import { resolveEffectiveModel, validateModelSelection } from "./server-model.ts";

export { getDefaultEndpoint, DEFAULT_MODEL_ID, DEFAULT_PROVIDER };

export interface OrchestratorConfig {
  projectDirectory: string;
  provider: string;
  modelId: string;
  /** "provider/modelId"; modelId may contain "/" (local gguf paths). */
  model: string;
  /** llama.cpp OpenAI-compatible endpoint the provider is expected to use. */
  endpoint: string;
  port: number;
  startupTimeoutMs: number;
  agent?: string;
  /** max validated proposals kept per discovery area */
  discoveryMaxProposals: number;
  /** max areas analyzed per discovery run */
  discoveryMaxAreas: number;
  /** Coordinator instance-lock TTL (ms). */
  lockTtlMs: number;
  /** Task execution/verification lease TTL (ms). */
  taskLeaseTtlMs: number;
  /** Retry policy for FAILED tasks with auto-retry categories. */
  retry: RetryPolicy;
  /** Run interrupted-lease recovery + retry passes at cycle start. */
  recoverOnStart: boolean;
  /** Interval between automatic abandoned-workflow recovery passes (ms). */
  recoveryCheckIntervalMs: number;
}

/**
 * User-level, machine-specific configuration: `~/.config/diakosys/config.json`.
 *
 * Machine-specific connection details (endpoint, port) live here instead of in
 * tracked source, so a different model server needs no code change.
 */
export interface UserConfig {
  /** OpenAI-compatible model server endpoint. */
  endpoint?: string;
  /** First-run setup schema version (1), written by src/first-run.ts. */
  version?: number;
  /** Provider id saved by the first-run setup (e.g. "mimo-q8-m5"). */
  provider?: string;
  /** Model id saved by the first-run setup (e.g. "mimo-q8"). */
  modelId?: string;
  /** Model display name saved by the first-run setup (informational). */
  modelName?: string;
  /** Primary agent saved by the first-run setup (e.g. "build"). */
  agent?: string;
  /** Orchestrator startup timeout override (ms). */
  startupTimeoutMs?: number;
  /** Task execution/verification lease TTL override (ms). */
  taskLeaseTtlMs?: number;
  /** Retry policy override; each field optional, validated on read. */
  retry?: { maxAttempts?: number; baseMs?: number; maxMs?: number };
  /** Run interrupted-lease recovery + retry passes at cycle start. */
  recoverOnStart?: boolean;
  /** Interval between automatic abandoned-workflow recovery passes (ms). */
  recoveryCheckIntervalMs?: number;
  /** Max validated proposals kept per discovery area. */
  discoveryMaxProposals?: number;
  /** Max areas analyzed per discovery run. */
  discoveryMaxAreas?: number;
  /**
   * Anything else is accepted and ignored. The keys the orchestrator reads
   * are `endpoint`, `provider`, `modelId`, `agent` and the execution-policy
   * fields above; extra keys are tolerated so a hand-written file is not
   * rejected wholesale. Credentials never belong here — they live in the
   * model registry, encrypted.
   */
  [key: string]: unknown;
}

/** Config location template (expanded against the caller's HOME at read time). */
export const CONFIG_HOME = "~/.config";
export const CONFIG_DIR_NAME = "diakosys";
export const CONFIG_FILE_NAME = "config.json";

/** Absolute path of the user-level config file: `<home>/.config/diakosys/config.json`. */
export function userConfigPath(): string {
  return path.join(expandHome(CONFIG_HOME), CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

/**
 * Absolute path of the global OpenCode config used for model discovery.
 *
 * Resolved at call time rather than module load: tests and commands rewrite
 * HOME, and a module-level constant would keep pointing at the old home.
 */
function opencodeConfigPath(): string {
  return path.join(process.env.HOME ?? ".", ".config", "opencode", "opencode.json");
}

/** Expand `~` in a config location; the location itself stays out of tracked source. */
function expandHome(h: string): string {
  const home = process.env.HOME ?? ".";
  return h.replace(/^~(?=[/])/u, () => home).replace(/^~[^/]+/u, () => path.join(home, "home"));
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** A saved config value usable as a string: present and non-blank. */
function savedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return parsed;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be a boolean (true/false), got "${raw}"`);
}

/**
 * Validate an OpenAI-compatible endpoint: an absolute http(s) URL with a
 * non-empty hostname. Anything else (relative URL, bare host, malformed,
 * https:// with no host) fails with an actionable message — never a silent
 * fall back to a stale endpoint.
 */
export function parseEndpoint(endpoint: string): { scheme: string; host: string; port?: number; path: string } | null {
  try {
    const parsed = new URL(endpoint);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    if (parsed.hostname === "") return null;
    return {
      scheme: parsed.protocol,
      host: parsed.host,
      port: parsed.port === "" ? undefined : Number(parsed.port),
      path: parsed.pathname,
    };
  } catch {
    return null;
  }
}

/**
 * Validate an endpoint value of any JSON type. A non-string, empty string or
 * a non-absolute URL fails with an actionable error; nothing falls back to a
 * stale or default endpoint when a configured value is malformed.
 */
export function validateEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string") {
    throw new Error(
      `endpoint must be a non-empty string, got ${typeof endpoint}${
        Array.isArray(endpoint) ? " (array)" : typeof endpoint === "object" ? " (object)" : ""
      }`,
    );
  }
  if (endpoint.length === 0) {
    throw new Error('endpoint must not be empty, e.g. http://localhost:8082/v1');
  }
  const info = parseEndpoint(endpoint);
  if (info === null) {
    throw new Error(
      `invalid endpoint "${endpoint}"; expected an absolute http(s) URL with a hostname, e.g. http://localhost:8082/v1`,
    );
  }
  return endpoint;
}

/** Strips embedded credentials so logs and diagnostics never leak them. */
export function redactEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return endpoint;
  }
}

/**
 * Narrow a parsed JSON value to a user config record, rejecting null, arrays,
 * primitives and other unusable shapes with an actionable error.
 */
function narrowUserConfig(parsed: unknown): UserConfig {
  if (parsed === null) throw new Error(`user config must be a JSON object, got null`);
  if (typeof parsed !== "object") throw new Error(`user config must be a JSON object, got ${typeof parsed}`);
  if (Array.isArray(parsed)) throw new Error(`user config must be a JSON object, got an array`);
  // A boxed value or a Date parses as an object but is never a usable config.
  if (Object.getPrototypeOf(parsed) !== Object.prototype) throw new Error(`user config must be a plain JSON object`);
  return parsed as UserConfig;
}

/**
 * Read the user-level configuration.
 *
 * A missing file is fine (the documented default stands). A file that exists
 * but is malformed must NOT silently fall back — it throws so the command can
 * report the problem instead of running on a stale endpoint.
 */
export function readUserConfig(): UserConfig | undefined {
  const configFile = userConfigPath();
  if (!fs.existsSync(configFile)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch (err) {
    throw new Error(`user config ${configFile} is malformed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return narrowUserConfig(parsed);
}

/** mkdir -p the parent, then an atomic tmp+rename write. */
function writeUserConfigAtomic(configFile: string, config: UserConfig): void {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const tempPath = `${configFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    fs.renameSync(tempPath, configFile);
  } catch (err) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors; the original write error is more useful.
    }
    throw err;
  }
}

/**
 * Persist the user config atomically. Exported for the settings API, which
 * validates incoming values and then writes the merged config.
 */
export function writeUserConfig(config: UserConfig): void {
  writeUserConfigAtomic(userConfigPath(), config);
}

/**
 * A saved positive-integer config value. Invalid values throw with an
 * actionable message: a hand-edited file must not silently fall back to a
 * default, the same philosophy as the endpoint validation above.
 */
function savedPositiveInt(config: UserConfig | undefined, key: string): number | undefined {
  const value = config?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${key} in user config must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** A saved boolean config value; invalid values throw. */
function savedBool(config: UserConfig | undefined, key: string): boolean | undefined {
  const value = config?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${key} in user config must be a boolean, got ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * The saved retry policy, validated as a whole. Absent fields stay undefined
 * so one bad field does not discard the others; an unusable value throws.
 */
function savedRetryPolicy(
  config: UserConfig | undefined,
): { maxAttempts?: number; baseMs?: number; maxMs?: number } | undefined {
  const value = config?.retry;
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error(`retry in user config must be an object, got ${JSON.stringify(value)}`);
  }
  const policy: { maxAttempts?: number; baseMs?: number; maxMs?: number } = {};
  for (const key of ["maxAttempts", "baseMs", "maxMs"] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
      throw new Error(`retry.${key} in user config must be a positive integer, got ${JSON.stringify(raw)}`);
    }
    policy[key] = raw;
  }
  if (policy.baseMs !== undefined && policy.maxMs !== undefined && policy.maxMs < policy.baseMs) {
    throw new Error(`retry.maxMs (${policy.maxMs}) in user config must be >= retry.baseMs (${policy.baseMs})`);
  }
  return policy;
}

/** Resolution order for one setting: env override, saved config, default. */
function resolvedInt(envName: string, savedValue: number | undefined, fallback: number): number {
  if (env(envName) !== undefined) return num(envName, fallback);
  return savedValue ?? fallback;
}

/** Resolution order for one setting: env override, saved config, default. */
function resolvedBool(envName: string, savedValue: boolean | undefined, fallback: boolean): boolean {
  if (env(envName) !== undefined) return bool(envName, fallback);
  return savedValue ?? fallback;
}

/**
 * Resolve the model endpoint in precedence order:
 *   1. DIAKOSYS_ENDPOINT
 *   2. ~/.config/diakosys/config.json "endpoint"
 *   3. global OpenCode config provider baseURL (if available)
 *   4. documented safe default (localhost)
 *
 * Every candidate is validated; a missing or invalid value fails with an
 * actionable error rather than silently falling back to a stale endpoint.
 */
export function resolveEndpoint(): string {
  const explicit = env("DIAKOSYS_ENDPOINT");
  if (explicit !== undefined) return validateEndpoint(explicit);
  const fromConfig = readUserConfig()?.endpoint;
  if (fromConfig !== undefined) return validateEndpoint(fromConfig);
  // Fall back to global OpenCode config or documented default
  return validateEndpoint(getDefaultEndpoint());
}

/**
 * Resolve effective configuration in priority order:
 * DIAKOSYS_ORCHESTRATOR_MODEL ("provider/modelId")
 *   > DIAKOSYS_ORCHESTRATOR_PROVIDER + DIAKOSYS_ORCHESTRATOR_MODEL_ID
 *   > provider/modelId saved in `~/.config/diakosys/config.json` by the
 *   first-run setup > automatic server model discovery > documented safe defaults.
 * The endpoint resolves as DIAKOSYS_ENDPOINT > saved endpoint > safe default
 * (see resolveEndpoint); the agent resolves as DIAKOSYS_ORCHESTRATOR_AGENT >
 * saved agent, with no default (absent means the opencode default agent).
 * Everything is overridable; nothing is secret — credentials stay in the
 * opencode/llama.cpp configuration, never here or in logs.
 *
 * If no explicit model is configured, the function attempts to auto-discover
 * a model from the configured endpoint and configure it in the user's config.
 * This is an async operation that may require network access.
 */
export async function resolveConfig(options: { autoDiscover?: boolean } = {}): Promise<OrchestratorConfig> {
  const fullModel = env("DIAKOSYS_ORCHESTRATOR_MODEL");
  // The first-run setup's saved values sit between the environment and the
  // built-in defaults: explicit env vars still win, but a saved
  // provider/modelId/agent replaces the defaults when no env override exists.
  const user = readUserConfig();
  const savedRetry = savedRetryPolicy(user);

  // Fallback to global OpenCode config if no explicit model is configured
  let providerOnly: string | undefined;
  let modelIdOnly: string | undefined;

  if (fullModel === undefined) {
    // Try to read provider/model from global OpenCode config
    try {
      const pathMod = await import("node:path");
      const fsMod = await import("node:fs");
      const path = pathMod.default || pathMod;
      const fs = fsMod.default || fsMod;
      const configPath = path.join(process.env.HOME ?? ".", ".config", "opencode", "opencode.json");
      if (fs.existsSync(configPath)) {
        const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
        const providers = isRecord(parsed) && isRecord(parsed.providers) ? parsed.providers : {};
        for (const [providerId, block] of Object.entries(providers)) {
          if (isRecord(block)) {
            const defaultModel =
              typeof block.defaultModel === "string" ? block.defaultModel : undefined;
            const models = isRecord(block.models) ? block.models : undefined;
            // Use defaultModel if present, otherwise use the first available model
            if (defaultModel && models) {
              providerOnly = providerId;
              modelIdOnly = defaultModel;
              break;
            } else if (models && Object.keys(models).length > 0) {
              // No defaultModel but models exist - use the first one
              providerOnly = providerId;
              modelIdOnly = Object.keys(models)[0];
              break;
            }
          }
        }
      }
    } catch {
      // Fall through to built-in defaults
    }
  }

  providerOnly =
    env("DIAKOSYS_ORCHESTRATOR_PROVIDER") ??
    (fullModel === undefined
      ? savedString(user?.provider) ?? providerOnly ?? DEFAULT_PROVIDER
      : undefined);
  modelIdOnly =
    env("DIAKOSYS_ORCHESTRATOR_MODEL_ID") ??
    (fullModel === undefined
      ? savedString(user?.modelId) ?? modelIdOnly ?? DEFAULT_MODEL_ID
      : undefined);
  const model = fullModel ?? `${providerOnly}/${modelIdOnly}`;
  const provider = fullModel === undefined ? (providerOnly!) : model.slice(0, model.indexOf("/"));
  const modelId = fullModel === undefined ? (modelIdOnly!) : model.slice(model.indexOf("/") + 1);
  const endpoint = resolveEndpoint();

  const base = {
    projectDirectory: env("DIAKOSYS_ORCHESTRATOR_PROJECT_DIR") ?? env("DIAKOSYS_PROJECT_DIR") ?? DEFAULT_PROJECT_DIR,
    provider,
    modelId,
    model,
    endpoint,
    port: num("DIAKOSYS_ORCHESTRATOR_PORT", DEFAULT_PORT),
    startupTimeoutMs: resolvedInt(
      "DIAKOSYS_ORCHESTRATOR_STARTUP_TIMEOUT_MS",
      savedPositiveInt(user, "startupTimeoutMs"),
      DEFAULT_STARTUP_TIMEOUT_MS,
    ),
    agent: env("DIAKOSYS_ORCHESTRATOR_AGENT") ?? savedString(user?.agent),
    discoveryMaxProposals: resolvedInt(
      "DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_PROPOSALS",
      savedPositiveInt(user, "discoveryMaxProposals"),
      DEFAULT_DISCOVERY_MAX_PROPOSALS,
    ),
    discoveryMaxAreas: resolvedInt(
      "DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_AREAS",
      savedPositiveInt(user, "discoveryMaxAreas"),
      DEFAULT_DISCOVERY_MAX_AREAS,
    ),
  };
  // The lease used to be sized from the two prompt deadlines; with no
  // per-prompt deadline left, it is a standalone constant (overridable via
  // DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS or the saved config).
  const taskLeaseTtlMs = resolvedInt(
    "DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS",
    savedPositiveInt(user, "taskLeaseTtlMs"),
    DEFAULT_TASK_LEASE_TTL_MS,
  );

  // If no explicit model was configured (env var or saved config), auto-discover
  // from the server and update the user config. This happens after all explicit
  // sources are checked but before returning, ensuring precedence is maintained.
  // Auto-discovery can be disabled via DIAKOSYS_AUTO_DISCOVERY=false for testing.
  // Note: We check if the user explicitly set a model (env var or saved config),
  // not if they used defaults. providerOnly/modelIdOnly may be set to defaults
  // even when no explicit model is configured.
  const hasExplicitModel = fullModel !== undefined ||
    (!!user?.provider && !!user?.modelId) ||
    (providerOnly !== undefined && modelIdOnly !== undefined);

  let effective: Awaited<ReturnType<typeof resolveEffectiveModel>> | undefined;

  if (!hasExplicitModel) {
    // Allow tests to disable auto-discovery
    if (options.autoDiscover !== false && env("DIAKOSYS_AUTO_DISCOVERY") !== "false") {
      const discoveryConfigPath = opencodeConfigPath();
      const discovered = await resolveEffectiveModel(
        endpoint,
        discoveryConfigPath,
        true, // autoDiscover
        (msg) => process.stderr.write(msg + "\n"),
      );
      effective = discovered;

      // Never persist an incomplete or fabricated discovery result: the
      // provider/model must still resolve in the OpenCode config and belong
      // to the endpoint we are about to save.
      if (discovered.provider === undefined || discovered.modelId === undefined) {
        throw new Error("server-model discovery returned no provider/model");
      }
      const validation = validateModelSelection(
        endpoint,
        discovered.provider,
        discovered.modelId,
        discoveryConfigPath,
      );
      if (!validation.valid) {
        throw new Error(
          `server-model discovery returned an invalid selection: ${validation.reason ?? "unknown reason"}`,
        );
      }

      // Preserve unrelated saved fields (version, agent, extra keys) and keep
      // an existing display name when discovery does not provide one.
      const updatedConfig: UserConfig = {
        ...(user ?? {}),
        provider: discovered.provider,
        modelId: discovered.modelId,
        modelName: discovered.modelName ?? savedString(user?.modelName),
        endpoint: discovered.endpoint,
      };
      writeUserConfigAtomic(userConfigPath(), updatedConfig);
    }
  }

  // Use the effective model from discovery (if auto-discovery was performed)
  let returnedConfig = { ...base };
  if (effective) {
    returnedConfig = {
      ...returnedConfig,
      provider: effective?.provider ?? base.provider,
      modelId: effective?.modelId ?? base.modelId,
      model: effective?.model ?? `${returnedConfig.provider}/${returnedConfig.modelId}`,
      endpoint: effective?.endpoint ?? base.endpoint,
    };
  } else {
    // No effective model from discovery - use base config as-is
    returnedConfig = {
      ...returnedConfig,
      provider: base.provider,
      modelId: base.modelId,
      model: base.model,
      endpoint: base.endpoint,
    };
  }

  return {
    ...returnedConfig,
    lockTtlMs: num("DIAKOSYS_ORCHESTRATOR_LOCK_TTL_MS", Math.max(120_000, 2 * taskLeaseTtlMs)),
    taskLeaseTtlMs,
    retry: {
      maxAttempts: resolvedInt(
        "DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS",
        savedRetry?.maxAttempts,
        DEFAULT_RETRY_POLICY.maxAttempts,
      ),
      baseMs: resolvedInt("DIAKOSYS_ORCHESTRATOR_RETRY_BASE_MS", savedRetry?.baseMs, DEFAULT_RETRY_POLICY.baseMs),
      maxMs: resolvedInt("DIAKOSYS_ORCHESTRATOR_RETRY_MAX_MS", savedRetry?.maxMs, DEFAULT_RETRY_POLICY.maxMs),
    },
    recoverOnStart: resolvedBool("DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START", savedBool(user, "recoverOnStart"), true),
    recoveryCheckIntervalMs: resolvedInt(
      "DIAKOSYS_ORCHESTRATOR_RECOVERY_INTERVAL_MS",
      savedPositiveInt(user, "recoveryCheckIntervalMs"),
      DEFAULT_RECOVERY_CHECK_INTERVAL_MS,
    ),
  };
}

const DEFAULT_PROJECT_DIR = process.cwd();
const DEFAULT_PORT = 4096;
export const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
export const DEFAULT_TASK_LEASE_TTL_MS = 1_200_000;
/** Default interval between automatic workflow-recovery passes. */
export const DEFAULT_RECOVERY_CHECK_INTERVAL_MS = 30_000;
export const DEFAULT_DISCOVERY_MAX_PROPOSALS = 3;
export const DEFAULT_DISCOVERY_MAX_AREAS = 8;
export const ALL_DISCOVERY_AREAS = [
  "architecture",
  "reliability",
  "tests",
  "quality",
  "performance",
  "usability",
  "docs",
  "build",
] as const;
