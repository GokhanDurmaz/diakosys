/**
 * HTTP surface for the application configuration file
 * (`~/.config/diakosys/config.json`) — the settings hub's persistence layer.
 *
 * Rules:
 *   - The config file never holds credentials; provider keys live in the model
 *     registry (encrypted at rest), and nothing in this module can serialize a
 *     secret — the config file has no credential-shaped field.
 *   - PUT merges known fields into the existing file. Unknown keys — including
 *     hand-written ones — are preserved, so a partial import cannot destroy
 *     unrelated configuration.
 *   - Validation is authoritative here (endpoint, positive integers with sane
 *     bounds, the retry invariant); the UI mirrors it for speed, the server
 *     for truth.
 *   - Writes are atomic (tmp + rename, config.ts); a failed write leaves the
 *     previous file intact.
 *   - A malformed or invalid stored file is reported as 409 with an actionable
 *     message — never silently replaced, never silently ignored.
 */

import fs from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  DEFAULT_DISCOVERY_MAX_AREAS,
  DEFAULT_DISCOVERY_MAX_PROPOSALS,
  DEFAULT_MODEL_ID,
  DEFAULT_PROVIDER,
  DEFAULT_RECOVERY_CHECK_INTERVAL_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_TASK_LEASE_TTL_MS,
  getDefaultEndpoint,
  readUserConfig,
  userConfigPath,
  validateEndpoint,
  writeUserConfig,
  type UserConfig,
} from "../config.ts";
import { DEFAULT_RETRY_POLICY } from "../retry.ts";

/**
 * One settings view. `null` means "not saved" — the effective value then comes
 * from the environment or the documented default. `defaults` carries the
 * documented fallback for every field so the UI can show what is unset.
 */
export interface SettingsConfigView {
  endpoint: string | null;
  provider: string | null;
  modelId: string | null;
  modelName: string | null;
  agent: string | null;
  startupTimeoutMs: number | null;
  taskLeaseTtlMs: number | null;
  retry: { maxAttempts: number | null; baseMs: number | null; maxMs: number | null } | null;
  recoverOnStart: boolean | null;
  recoveryCheckIntervalMs: number | null;
  discoveryMaxProposals: number | null;
  discoveryMaxAreas: number | null;
}

/** Validation errors name the field so the UI can highlight the input. */
class SettingsValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "SettingsValidationError";
    this.field = field;
  }
}

function fail(reply: FastifyReply, statusCode: number, message: string, extra?: Record<string, unknown>): FastifyReply {
  const error = statusCode === 400 ? "Bad Request" : statusCode === 409 ? "Conflict" : "Internal Server Error";
  return reply.status(statusCode).send({ statusCode, error, message, ...extra });
}

// Sane bounds: a runaway value must not brick the orchestrator. One day is the
// ceiling for every millisecond setting; counts and attempts stay small.
const MAX_MS = 86_400_000;
const MAX_COUNT = 1_000;
const MAX_ATTEMPTS = 100;

/** undefined = field absent; null = clear the stored value; string = set it. */
function nullableString(body: Record<string, unknown>, field: string): string | null | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.trim().length > 512) {
    throw new SettingsValidationError(field, `${field} must be a string of at most 512 characters, or null`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** undefined = field absent; null = clear the stored value; number = set it. */
function nullableInt(body: Record<string, unknown>, field: string, max: number): number | null | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new SettingsValidationError(field, `${field} must be an integer between 1 and ${max}, or null`);
  }
  return value;
}

function retryInt(r: Record<string, unknown>, key: string, max: number): number | null {
  const value = r[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new SettingsValidationError(`retry.${key}`, `retry.${key} must be an integer between 1 and ${max}`);
  }
  return value;
}

/** The saved file as a settings view; unusable stored values throw (409). */
function toView(config: UserConfig | undefined): SettingsConfigView {
  const str = (key: string): string | null => {
    const value = config?.[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };
  const int = (key: string): number | null => {
    const value = config?.[key];
    if (value === undefined) return null;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new Error(`${key} in user config must be a positive integer, got ${JSON.stringify(value)}`);
    }
    return value;
  };
  const bool = (key: string): boolean | null => {
    const value = config?.[key];
    if (value === undefined) return null;
    if (typeof value !== "boolean") {
      throw new Error(`${key} in user config must be a boolean, got ${JSON.stringify(value)}`);
    }
    return value;
  };

  let retry: SettingsConfigView["retry"] = null;
  const savedRetry = config?.retry;
  if (savedRetry !== undefined) {
    if (typeof savedRetry !== "object" || savedRetry === null || Array.isArray(savedRetry)) {
      throw new Error(`retry in user config must be an object, got ${JSON.stringify(savedRetry)}`);
    }
    const r = savedRetry as Record<string, unknown>;
    retry = {
      maxAttempts: r.maxAttempts === undefined ? null : retryViewInt(r, "maxAttempts"),
      baseMs: r.baseMs === undefined ? null : retryViewInt(r, "baseMs"),
      maxMs: r.maxMs === undefined ? null : retryViewInt(r, "maxMs"),
    };
  }

  return {
    endpoint: str("endpoint"),
    provider: str("provider"),
    modelId: str("modelId"),
    modelName: str("modelName"),
    agent: str("agent"),
    startupTimeoutMs: int("startupTimeoutMs"),
    taskLeaseTtlMs: int("taskLeaseTtlMs"),
    retry,
    recoverOnStart: bool("recoverOnStart"),
    recoveryCheckIntervalMs: int("recoveryCheckIntervalMs"),
    discoveryMaxProposals: int("discoveryMaxProposals"),
    discoveryMaxAreas: int("discoveryMaxAreas"),
  };
}

function retryViewInt(r: Record<string, unknown>, key: string): number {
  const value = r[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`retry.${key} in user config must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** The documented fallback for every field (environment overrides live elsewhere). */
function defaultView(): SettingsConfigView {
  return {
    endpoint: getDefaultEndpoint(),
    provider: DEFAULT_PROVIDER,
    modelId: DEFAULT_MODEL_ID,
    modelName: null,
    agent: null,
    startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
    taskLeaseTtlMs: DEFAULT_TASK_LEASE_TTL_MS,
    retry: {
      maxAttempts: DEFAULT_RETRY_POLICY.maxAttempts,
      baseMs: DEFAULT_RETRY_POLICY.baseMs,
      maxMs: DEFAULT_RETRY_POLICY.maxMs,
    },
    recoverOnStart: true,
    recoveryCheckIntervalMs: DEFAULT_RECOVERY_CHECK_INTERVAL_MS,
    discoveryMaxProposals: DEFAULT_DISCOVERY_MAX_PROPOSALS,
    discoveryMaxAreas: DEFAULT_DISCOVERY_MAX_AREAS,
  };
}

export function registerSettingsRoutes(server: FastifyInstance): void {
  server.get("/api/settings/config", async (_request, reply) => {
    let saved: UserConfig | undefined;
    try {
      saved = readUserConfig();
    } catch (err) {
      return fail(reply, 409, err instanceof Error ? err.message : "user config is unreadable");
    }
    try {
      return reply.send({
        configFile: userConfigPath(),
        exists: saved !== undefined,
        config: toView(saved),
        defaults: defaultView(),
      });
    } catch (err) {
      // A hand-edited file with an unusable value: report it, do not hide it.
      return fail(reply, 409, err instanceof Error ? err.message : "user config contains invalid values");
    }
  });

  server.put("/api/settings/config", async (request, reply) => {
    const body = request.body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return fail(reply, 400, "request body must be a JSON object");
    }
    const payload = body as Record<string, unknown>;

    let existing: UserConfig;
    try {
      existing = readUserConfig() ?? {};
    } catch (err) {
      return fail(reply, 409, err instanceof Error ? err.message : "user config is unreadable");
    }

    // Merge semantics: known fields are replaced or cleared; every other key
    // in the stored file survives untouched.
    const merged: UserConfig = { ...existing };
    try {
      // String identity fields are nullable: null clears the saved value so
      // resolution falls back to the environment and the documented default.
      const endpoint = nullableString(payload, "endpoint");
      if (endpoint !== undefined) {
        if (endpoint === null) {
          delete merged.endpoint;
        } else {
          try {
            validateEndpoint(endpoint);
          } catch (err) {
            throw new SettingsValidationError("endpoint", err instanceof Error ? err.message : "invalid endpoint");
          }
          merged.endpoint = endpoint;
        }
      }
      const provider = nullableString(payload, "provider");
      if (provider !== undefined) setOrDelete(merged, "provider", provider);
      const modelId = nullableString(payload, "modelId");
      if (modelId !== undefined) setOrDelete(merged, "modelId", modelId);

      const modelName = nullableString(payload, "modelName");
      if (modelName !== undefined) {
        if (modelName === null) delete merged.modelName;
        else merged.modelName = modelName;
      }
      const agent = nullableString(payload, "agent");
      if (agent !== undefined) {
        if (agent === null) delete merged.agent;
        else merged.agent = agent;
      }

      const startupTimeoutMs = nullableInt(payload, "startupTimeoutMs", MAX_MS);
      if (startupTimeoutMs !== undefined) setOrDelete(merged, "startupTimeoutMs", startupTimeoutMs);
      const taskLeaseTtlMs = nullableInt(payload, "taskLeaseTtlMs", MAX_MS);
      if (taskLeaseTtlMs !== undefined) setOrDelete(merged, "taskLeaseTtlMs", taskLeaseTtlMs);
      const recoveryCheckIntervalMs = nullableInt(payload, "recoveryCheckIntervalMs", MAX_MS);
      if (recoveryCheckIntervalMs !== undefined) setOrDelete(merged, "recoveryCheckIntervalMs", recoveryCheckIntervalMs);
      const discoveryMaxProposals = nullableInt(payload, "discoveryMaxProposals", MAX_COUNT);
      if (discoveryMaxProposals !== undefined) setOrDelete(merged, "discoveryMaxProposals", discoveryMaxProposals);
      const discoveryMaxAreas = nullableInt(payload, "discoveryMaxAreas", MAX_COUNT);
      if (discoveryMaxAreas !== undefined) setOrDelete(merged, "discoveryMaxAreas", discoveryMaxAreas);

      if (payload.retry !== undefined) {
        if (payload.retry === null) {
          delete merged.retry;
        } else {
          if (typeof payload.retry !== "object" || Array.isArray(payload.retry)) {
            throw new SettingsValidationError("retry", "retry must be an object with maxAttempts, baseMs and maxMs, or null");
          }
          const r = payload.retry as Record<string, unknown>;
          const maxAttempts = retryInt(r, "maxAttempts", MAX_ATTEMPTS);
          const baseMs = retryInt(r, "baseMs", MAX_MS);
          const maxMs = retryInt(r, "maxMs", MAX_MS);
          if (maxAttempts === null || baseMs === null || maxMs === null) {
            throw new SettingsValidationError("retry", "retry requires maxAttempts, baseMs and maxMs (positive integers), or null to clear");
          }
          if (maxMs < baseMs) {
            throw new SettingsValidationError("retry", `retry.maxMs (${maxMs}) must be >= retry.baseMs (${baseMs})`);
          }
          merged.retry = { maxAttempts, baseMs, maxMs };
        }
      }

      if (payload.recoverOnStart !== undefined) {
        if (payload.recoverOnStart === null) {
          delete merged.recoverOnStart;
        } else if (typeof payload.recoverOnStart === "boolean") {
          merged.recoverOnStart = payload.recoverOnStart;
        } else {
          throw new SettingsValidationError("recoverOnStart", "recoverOnStart must be a boolean, or null");
        }
      }
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        return fail(reply, 400, err.message, { field: err.field });
      }
      return fail(reply, 400, err instanceof Error ? err.message : String(err));
    }

    // A config created from the settings hub carries the first-run schema
    // version: the file now exists, so the interactive setup must not run
    // over it again (maybeFirstRunSetup skips any existing file).
    if (!fs.existsSync(userConfigPath()) && merged.version === undefined) {
      merged.version = 1;
    }

    try {
      writeUserConfig(merged);
    } catch (err) {
      return fail(reply, 500, err instanceof Error ? err.message : "config write failed");
    }
    try {
      return reply.send({
        configFile: userConfigPath(),
        exists: true,
        config: toView(merged),
        defaults: defaultView(),
      });
    } catch (err) {
      // A value carried over from the stored file is unusable: the write
      // succeeded, but the saved config cannot be presented as-is.
      return fail(reply, 409, err instanceof Error ? err.message : "saved config contains invalid values");
    }
  });
}

/** Assign a validated value, or remove the key when the value is null. */
function setOrDelete(config: UserConfig, key: string, value: string | number | null): void {
  if (value === null) delete config[key];
  else config[key] = value;
}