/**
 * Persistent model registry: provider registrations, discovered models,
 * per-agent model assignments, and bounded health history.
 *
 * Identity rules:
 *  - A provider owns a unique machine name (usable as an OpenCode providerID).
 *  - A model's identity is (provider_id, provider_model_id); re-discovery
 *    updates metadata in place and never invents capabilities.
 *  - Execution history never references these rows; stages snapshot the
 *    identity they actually ran with, so deleting a provider or disabling a
 *    model cannot rewrite history.
 *
 * Secrets: `api_key` is stored only here. `listProviders`/`getProviderPublic`
 * return redacted views (`hasApiKey` boolean); the plaintext key is only ever
 * handed to the server-internal adapter factory.
 */

import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { decryptSecret, encryptSecret } from "./secret-cipher.ts";
import type { SqlRow, SqlValue } from "./sql-row.ts";

export type HealthStatus = "healthy" | "degraded" | "offline" | "unknown" | "checking" | "disabled";
export const HEALTH_STATUSES: readonly HealthStatus[] = [
  "healthy",
  "degraded",
  "offline",
  "unknown",
  "checking",
  "disabled",
];

export type HealthCheckKind = "connectivity" | "availability" | "inference";
export const HEALTH_CHECK_KINDS: readonly HealthCheckKind[] = ["connectivity", "availability", "inference"];

/** Maximum rows of health history kept per entity; older rows are pruned. */
export const HEALTH_HISTORY_RETENTION = 100;

export interface ModelProvider {
  id: string;
  name: string;
  displayName: string | null;
  baseUrl: string;
  /** True when a credential is stored. The credential itself is never exposed. */
  hasApiKey: boolean;
  enabled: boolean;
  status: HealthStatus;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  lastErrorCategory: string | null;
  latencyMs: number | null;
  createdAt: number;
  updatedAt: number;
  modelCount?: number;
  assignmentCount?: number;
}

export interface RegisteredModel {
  id: string;
  providerId: string;
  providerName: string;
  providerModelId: string;
  displayName: string | null;
  enabled: boolean;
  status: HealthStatus;
  discoveredAt: number;
  lastSeenAt: number | null;
  /** Set when a refresh enumerated the provider and this model was absent. */
  disappearedAt: number | null;
  /** Only from provider-reported data; never guessed. */
  contextWindow: number | null;
  capabilities: string[] | null;
  metadata: Record<string, unknown> | null;
  latencyMs: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError: string | null;
  lastErrorCategory: string | null;
}

export interface AgentAssignment {
  agentId: string;
  providerId: string;
  modelId: string;
  updatedAt: number;
}

export interface HealthHistoryEntry {
  id: number;
  entity: "provider" | "model";
  entityId: string;
  kind: HealthCheckKind;
  status: HealthStatus;
  latencyMs: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  error: string | null;
  errorCategory: string | null;
  checkedAt: number;
}

/** A model as reported by a provider's discovery endpoint. */
export interface DiscoveredModel {
  providerModelId: string;
  displayName?: string | null;
  contextWindow?: number | null;
  capabilities?: string[] | null;
  metadata?: Record<string, unknown> | null;
}

/** The internal, credential-bearing view used by the adapter factory. */
export interface ResolvedAgentModel {
  providerId: string;
  providerName: string;
  baseUrl: string;
  apiKey: string | null;
  providerModelId: string;
  modelId: string;
  /** False when the provider or the model row is disabled. */
  providerEnabled: boolean;
  modelEnabled: boolean;
  providerStatus: HealthStatus;
  modelStatus: HealthStatus;
}

export class RegistryValidationError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = "RegistryValidationError";
    this.field = field;
  }
}

/** Deletion blocked because active assignments still reference the target. */
export class ProviderInUseError extends Error {
  readonly agents: string[];
  constructor(id: string, agents: string[]) {
    super(`provider ${id} is referenced by active agent assignments: ${agents.join(", ")}`);
    this.name = "ProviderInUseError";
    this.agents = agents;
  }
}

export class NotFoundError extends Error {
  constructor(what: string, id: string) {
    super(`${what} ${id} not found`);
    this.name = "NotFoundError";
  }
}

/** Machine-readable provider name usable as an OpenCode providerID. */
const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(6).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Metadata may come from arbitrary provider responses. Keep a small, typed
 * subset and drop anything credential-shaped before it is persisted or sent
 * to the browser.
 */
export function sanitizeModelMetadata(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (/api[_-]?key|secret|token|password|authorization/i.test(key)) continue;
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
      out[key] = typeof raw === "string" ? raw.slice(0, 512) : raw;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function stringOrNull(value: SqlValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

/**
 * Credential values at an internal read boundary: SQL NULL and the legacy
 * empty string pass through unchanged; anything else is decrypted. Legacy
 * plaintext rows (no `enc:v1:` prefix) survive untouched until their next
 * write upgrades them.
 */
function decryptCredential(value: SqlValue | undefined): string | null {
  const plain = stringOrNull(value);
  if (plain === null || plain === "") return plain;
  return decryptSecret(plain);
}

function numberOrNull(value: SqlValue | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function boolFromSql(value: SqlValue | undefined): boolean {
  return Number(value ?? 0) !== 0;
}

const PROVIDER_PUBLIC_COLUMNS = `
  id, name, display_name, base_url, api_key, enabled, status,
  last_checked_at, last_success_at, last_failure_at, last_error, last_error_category,
  latency_ms, created_at, updated_at`;

function providerPublicRow(row: SqlRow): ModelProvider {
  return {
    id: String(row.id),
    name: String(row.name),
    displayName: stringOrNull(row.display_name),
    baseUrl: String(row.base_url),
    hasApiKey: stringOrNull(row.api_key) !== null,
    enabled: boolFromSql(row.enabled),
    status: String(row.status) as HealthStatus,
    lastCheckedAt: numberOrNull(row.last_checked_at),
    lastSuccessAt: numberOrNull(row.last_success_at),
    lastFailureAt: numberOrNull(row.last_failure_at),
    lastError: stringOrNull(row.last_error),
    lastErrorCategory: stringOrNull(row.last_error_category),
    latencyMs: numberOrNull(row.latency_ms),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    modelCount: row.model_count === undefined ? undefined : Number(row.model_count),
    assignmentCount: row.assignment_count === undefined ? undefined : Number(row.assignment_count),
  };
}

function modelRow(row: SqlRow): RegisteredModel {
  let capabilities: string[] | null = null;
  if (row.capabilities !== null && row.capabilities !== undefined) {
    try {
      const parsed: unknown = JSON.parse(String(row.capabilities));
      if (Array.isArray(parsed)) capabilities = parsed.map((v) => String(v));
    } catch {
      capabilities = null;
    }
  }
  let metadata: Record<string, unknown> | null = null;
  if (row.metadata !== null && row.metadata !== undefined) {
    try {
      const parsed: unknown = JSON.parse(String(row.metadata));
      if (isRecord(parsed)) metadata = parsed;
    } catch {
      metadata = null;
    }
  }
  return {
    id: String(row.id),
    providerId: String(row.provider_id),
    providerName: String(row.provider_name ?? ""),
    providerModelId: String(row.provider_model_id),
    displayName: stringOrNull(row.display_name),
    enabled: boolFromSql(row.enabled),
    status: String(row.status) as HealthStatus,
    discoveredAt: Number(row.discovered_at),
    lastSeenAt: numberOrNull(row.last_seen_at),
    disappearedAt: numberOrNull(row.disappeared_at),
    contextWindow: numberOrNull(row.context_window),
    capabilities,
    metadata,
    latencyMs: numberOrNull(row.latency_ms),
    ttftMs: numberOrNull(row.ttft_ms),
    tokensPerSec: numberOrNull(row.tokens_per_sec),
    lastCheckedAt: numberOrNull(row.last_checked_at),
    lastSuccessAt: numberOrNull(row.last_success_at),
    lastFailureAt: numberOrNull(row.last_failure_at),
    lastError: stringOrNull(row.last_error),
    lastErrorCategory: stringOrNull(row.last_error_category),
  };
}

const MODEL_COLUMNS = `
  m.id, m.provider_id, p.name AS provider_name, m.provider_model_id, m.display_name,
  m.enabled, m.status, m.discovered_at, m.last_seen_at, m.disappeared_at,
  m.context_window, m.capabilities, m.metadata, m.latency_ms, m.ttft_ms, m.tokens_per_sec,
  m.last_checked_at, m.last_success_at, m.last_failure_at, m.last_error, m.last_error_category`;

export interface ModelRegistryOptions {
  now?: () => number;
}

/** Database-backed store; every method is synchronous (node:sqlite). */
export class ModelRegistry {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, options: ModelRegistryOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
  }

  // ---------------------------------------------------------------- providers

  createProvider(input: {
    name: string;
    displayName?: string | null;
    baseUrl: string;
    apiKey?: string | null;
  }): ModelProvider {
    const name = input.name.trim();
    if (!PROVIDER_NAME_PATTERN.test(name)) {
      throw new RegistryValidationError(
        "name",
        "provider name must be 1-64 characters of a-z, 0-9, '-' or '_', starting with a letter or digit",
      );
    }
    if (this.db.prepare("SELECT 1 AS x FROM model_providers WHERE name = ?").get(name)) {
      throw new RegistryValidationError("name", `provider name "${name}" is already registered`);
    }
    const baseUrl = input.baseUrl.trim();
    if (baseUrl.length === 0 || baseUrl.length > 512) {
      throw new RegistryValidationError("baseUrl", "baseUrl must be a non-empty string of at most 512 characters");
    }
    const now = this.now();
    const id = newId("prov");
    const displayName = input.displayName?.trim() ? input.displayName.trim() : null;
    this.db
      .prepare(
        `INSERT INTO model_providers
           (id, name, display_name, base_url, api_key, enabled, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 'unknown', ?, ?)`,
      )
      .run(id, name, displayName, baseUrl, input.apiKey === null || input.apiKey === undefined || input.apiKey === "" ? null : encryptSecret(input.apiKey), now, now);
    return this.getProviderPublic(id)!;
  }

  updateProvider(
    id: string,
    patch: {
      name?: string;
      displayName?: string | null;
      baseUrl?: string;
      /** undefined: keep; null: remove; string: replace. */
      apiKey?: string | null;
      enabled?: boolean;
    },
  ): ModelProvider {
    const existing = this.getProviderRow(id);
    if (existing === undefined) throw new NotFoundError("provider", id);
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!PROVIDER_NAME_PATTERN.test(name)) {
        throw new RegistryValidationError("name", "invalid provider name");
      }
      const clash = this.db
        .prepare("SELECT id FROM model_providers WHERE name = ? AND id != ?")
        .get(name, id);
      if (clash) throw new RegistryValidationError("name", `provider name "${name}" is already registered`);
      sets.push("name = ?");
      params.push(name);
    }
    if (patch.displayName !== undefined) {
      const displayName = patch.displayName?.trim() ? patch.displayName.trim() : null;
      sets.push("display_name = ?");
      params.push(displayName);
    }
    if (patch.baseUrl !== undefined) {
      const baseUrl = patch.baseUrl.trim();
      if (baseUrl.length === 0 || baseUrl.length > 512) {
        throw new RegistryValidationError("baseUrl", "baseUrl must be a non-empty string of at most 512 characters");
      }
      sets.push("base_url = ?");
      params.push(baseUrl);
    }
    if (patch.apiKey !== undefined) {
      sets.push("api_key = ?");
      // Encrypt on write; null (or an empty string) removes the stored credential.
      params.push(patch.apiKey === null || patch.apiKey === "" ? null : encryptSecret(patch.apiKey));
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      params.push(patch.enabled ? 1 : 0);
      // Disabled providers are not probed, so their health is "disabled".
      sets.push("status = ?");
      params.push(patch.enabled ? "unknown" : "disabled");
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      params.push(this.now());
      this.db.prepare(`UPDATE model_providers SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
    }
    return this.getProviderPublic(id)!;
  }

  /**
   * Delete a provider. Refuses while any agent assignment references it —
   * assignments must be moved or cleared first. Discovered models cascade;
   * execution history keeps its own snapshots and is untouched.
   */
  deleteProvider(id: string): void {
    if (this.getProviderRow(id) === undefined) throw new NotFoundError("provider", id);
    const agents = (
      this.db
        .prepare("SELECT agent_id FROM agent_model_assignments WHERE provider_id = ? ORDER BY agent_id")
        .all(id) as { agent_id: string }[]
    ).map((row) => row.agent_id);
    if (agents.length > 0) throw new ProviderInUseError(id, agents);
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM model_health_history WHERE entity = 'provider' AND entity_id = ?").run(id);
      this.db
        .prepare("DELETE FROM model_health_history WHERE entity = 'model' AND entity_id IN (SELECT id FROM models WHERE provider_id = ?)")
        .run(id);
      this.db.prepare("DELETE FROM models WHERE provider_id = ?").run(id);
      this.db.prepare("DELETE FROM model_providers WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Internal view INCLUDING the credential. Never serialize this. */
  getProviderRow(id: string): SqlRow | undefined {
    const row = this.db
      .prepare(`SELECT ${PROVIDER_PUBLIC_COLUMNS} FROM model_providers WHERE id = ?`)
      .get(id) as SqlRow | undefined;
    if (row === undefined) return undefined;
    // Decrypt at the internal boundary: every in-process consumer (adapter
    // factory, health monitor, discovery route) receives the plaintext key,
    // while public views still expose only the hasApiKey boolean.
    const apiKey = row.api_key;
    if (typeof apiKey === "string" && apiKey !== "") {
      return { ...row, api_key: decryptSecret(apiKey) };
    }
    return row;
  }

  getProviderPublic(id: string): ModelProvider | undefined {
    const row = this.getProviderRow(id);
    return row === undefined ? undefined : providerPublicRow(row);
  }

  getProviderByName(name: string): ModelProvider | undefined {
    const row = this.db.prepare(`SELECT ${PROVIDER_PUBLIC_COLUMNS} FROM model_providers WHERE name = ?`).get(name) as
      | SqlRow
      | undefined;
    return row === undefined ? undefined : providerPublicRow(row);
  }

  listProviders(): ModelProvider[] {
    const rows = this.db
      .prepare(
        `SELECT ${PROVIDER_PUBLIC_COLUMNS},
                (SELECT COUNT(*) FROM models m WHERE m.provider_id = p.id) AS model_count,
                (SELECT COUNT(*) FROM agent_model_assignments a WHERE a.provider_id = p.id) AS assignment_count
         FROM model_providers p ORDER BY p.name`,
      )
      .all() as SqlRow[];
    return rows.map(providerPublicRow);
  }

  setProviderHealth(
    id: string,
    patch: {
      status: HealthStatus;
      checkedAt: number;
      error?: string | null;
      errorCategory?: string | null;
      latencyMs?: number | null;
    },
  ): void {
    const row = this.getProviderRow(id);
    if (row === undefined) throw new NotFoundError("provider", id);
    const success = patch.status === "healthy";
    this.db
      .prepare(
        `UPDATE model_providers
         SET status = ?, last_checked_at = ?, ${success ? "last_success_at = ?," : ""}
             ${!success && patch.error ? "last_failure_at = ?," : ""}
             last_error = ?, last_error_category = ?, latency_ms = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        ...(success ? [patch.status, patch.checkedAt, patch.checkedAt] : [patch.status, patch.checkedAt]),
        ...(!success && patch.error ? [patch.checkedAt] : []),
        patch.error ?? null,
        patch.errorCategory ?? null,
        patch.latencyMs ?? null,
        patch.checkedAt,
        id,
      );
  }

  // ------------------------------------------------------------------- models

  /**
   * Upsert one discovery result. Existing rows keep their identity, their
   * `enabled` flag and their health history; only provider-reported metadata
   * refreshes. Missing fields stay untouched rather than being reset or
   * invented.
   */
  upsertDiscoveredModel(providerId: string, discovered: DiscoveredModel): RegisteredModel {
    if (this.getProviderRow(providerId) === undefined) throw new NotFoundError("provider", providerId);
    const providerModelId = discovered.providerModelId.trim();
    if (providerModelId.length === 0) {
      throw new RegistryValidationError("providerModelId", "discovered model id must not be empty");
    }
    const now = this.now();
    const existing = this.db
      .prepare("SELECT id FROM models WHERE provider_id = ? AND provider_model_id = ?")
      .get(providerId, providerModelId) as { id: string } | undefined;
    if (existing !== undefined) {
      const sets = ["last_seen_at = ?", "disappeared_at = NULL"];
      const params: (string | number | null)[] = [now];
      if (discovered.displayName !== undefined && discovered.displayName !== null) {
        sets.push("display_name = ?");
        params.push(String(discovered.displayName).slice(0, 200));
      }
      if (typeof discovered.contextWindow === "number" && Number.isFinite(discovered.contextWindow)) {
        sets.push("context_window = ?");
        params.push(Math.trunc(discovered.contextWindow));
      }
      if (discovered.capabilities !== undefined && discovered.capabilities !== null) {
        sets.push("capabilities = ?");
        params.push(JSON.stringify(discovered.capabilities.map((c) => String(c).slice(0, 64))));
      }
      const metadata = sanitizeModelMetadata(discovered.metadata);
      if (metadata !== null) {
        sets.push("metadata = ?");
        params.push(JSON.stringify(metadata));
      }
      this.db.prepare(`UPDATE models SET ${sets.join(", ")} WHERE id = ?`).run(...params, existing.id);
      return this.getModel(existing.id)!;
    }
    const id = newId("model");
    this.db
      .prepare(
        `INSERT INTO models
           (id, provider_id, provider_model_id, display_name, enabled, status, discovered_at,
            last_seen_at, context_window, capabilities, metadata)
         VALUES (?, ?, ?, ?, 1, 'unknown', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        providerId,
        providerModelId,
        discovered.displayName?.slice(0, 200) ?? null,
        now,
        now,
        typeof discovered.contextWindow === "number" && Number.isFinite(discovered.contextWindow)
          ? Math.trunc(discovered.contextWindow)
          : null,
        discovered.capabilities ? JSON.stringify(discovered.capabilities.map((c) => String(c).slice(0, 64))) : null,
        sanitizeModelMetadata(discovered.metadata) === null
          ? null
          : JSON.stringify(sanitizeModelMetadata(discovered.metadata)),
      );
    return this.getModel(id)!;
  }

  /**
   * A completed refresh defines the visible set: models the provider no longer
   * lists get `disappeared_at` set (rows survive for history); models that come
   * back have it cleared by the upsert.
   */
  markUndiscoveredModels(providerId: string, seenIds: readonly string[]): RegisteredModel[] {
    const placeholders = seenIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT id FROM models
         WHERE provider_id = ? AND disappeared_at IS NULL
           ${seenIds.length > 0 ? `AND provider_model_id NOT IN (${placeholders})` : ""}`,
      )
      .all(providerId, ...seenIds) as { id: string }[];
    const now = this.now();
    this.db.exec("BEGIN");
    try {
      for (const row of rows) {
        this.db
          .prepare("UPDATE models SET disappeared_at = ?, status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'offline' END WHERE id = ?")
          .run(now, row.id);
        this.recordHealthCheckRaw(row.id, "model", "availability", "offline", now, "model no longer listed by provider", "not-listed");
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return rows.map((row) => this.getModel(row.id)!);
  }

  getModel(id: string): RegisteredModel | undefined {
    const row = this.db
      .prepare(`SELECT ${MODEL_COLUMNS} FROM models m JOIN model_providers p ON p.id = m.provider_id WHERE m.id = ?`)
      .get(id) as SqlRow | undefined;
    return row === undefined ? undefined : modelRow(row);
  }

  listModels(providerId?: string): RegisteredModel[] {
    const rows = (
      providerId === undefined
        ? this.db
            .prepare(`${MODEL_SELECT} ORDER BY p.name, m.provider_model_id`)
            .all()
        : this.db
            .prepare(`${MODEL_SELECT} WHERE m.provider_id = ? ORDER BY p.name, m.provider_model_id`)
            .all(providerId)
    ) as SqlRow[];
    return rows.map(modelRow);
  }

  setModelEnabled(id: string, enabled: boolean): RegisteredModel {
    if (this.getModel(id) === undefined) throw new NotFoundError("model", id);
    this.db
      .prepare("UPDATE models SET enabled = ?, status = ? WHERE id = ?")
      .run(enabled ? 1 : 0, enabled ? "unknown" : "disabled", id);
    return this.getModel(id)!;
  }

  setModelHealth(
    id: string,
    patch: {
      status: HealthStatus;
      checkedAt: number;
      kind: HealthCheckKind;
      error?: string | null;
      errorCategory?: string | null;
      latencyMs?: number | null;
      ttftMs?: number | null;
      tokensPerSec?: number | null;
    },
  ): void {
    if (this.getModel(id) === undefined) throw new NotFoundError("model", id);
    const success = patch.status === "healthy";
    this.db
      .prepare(
        `UPDATE models
         SET status = ?,
             ${success ? "last_success_at = ?," : ""}${!success && patch.error ? "last_failure_at = ?," : ""}
             last_checked_at = ?, last_error = ?, last_error_category = ?,
             latency_ms = COALESCE(?, latency_ms), ttft_ms = COALESCE(?, ttft_ms),
             tokens_per_sec = COALESCE(?, tokens_per_sec)
         WHERE id = ?`,
      )
      .run(
        ...(success ? [patch.status, patch.checkedAt] : []),
        ...(!success && patch.error ? [patch.checkedAt] : []),
        patch.checkedAt,
        patch.error ?? null,
        patch.errorCategory ?? null,
        patch.latencyMs ?? null,
        patch.ttftMs ?? null,
        patch.tokensPerSec ?? null,
        id,
      );
  }

  // ------------------------------------------------------------- assignments

  getAssignment(agentId: string): AgentAssignment | undefined {
    const row = this.db
      .prepare("SELECT agent_id, provider_id, model_id, updated_at FROM agent_model_assignments WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    if (row === undefined) return undefined;
    return {
      agentId: String(row.agent_id),
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      updatedAt: Number(row.updated_at),
    };
  }

  listAssignments(): AgentAssignment[] {
    const rows = this.db
      .prepare("SELECT agent_id, provider_id, model_id, updated_at FROM agent_model_assignments ORDER BY agent_id")
      .all() as SqlRow[];
    return rows.map((row) => ({
      agentId: String(row.agent_id),
      providerId: String(row.provider_id),
      modelId: String(row.model_id),
      updatedAt: Number(row.updated_at),
    }));
  }

  /**
   * Assign (or replace) the model for one agent. The model row must exist and
   * belong to the given provider; assignments to disabled models are allowed
   * but surfaced, because executions refuse them explicitly rather than
   * silently substituting.
   */
  setAssignment(agentId: string, providerId: string, modelId: string): AgentAssignment {
    const agent = agentId.trim();
    if (agent.length === 0 || agent.length > 128) {
      throw new RegistryValidationError("agentId", "agent id must be 1-128 characters");
    }
    const model = this.getModel(modelId);
    if (model === undefined) throw new NotFoundError("model", modelId);
    if (model.providerId !== providerId) {
      throw new RegistryValidationError(
        "modelId",
        `model ${modelId} belongs to provider "${model.providerName}", not ${providerId}`,
      );
    }
    if (this.getProviderRow(providerId) === undefined) throw new NotFoundError("provider", providerId);
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO agent_model_assignments (agent_id, provider_id, model_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET provider_id = excluded.provider_id,
                                             model_id = excluded.model_id,
                                             updated_at = excluded.updated_at`,
      )
      .run(agent, providerId, modelId, now);
    return this.getAssignment(agent)!;
  }

  clearAssignment(agentId: string): void {
    this.db.prepare("DELETE FROM agent_model_assignments WHERE agent_id = ?").run(agentId);
  }

  /**
   * Resolve the model an agent should actually run with. Internal view —
   * includes the credential; call sites must never serialize the result.
   */
  resolveAgentModel(agentId: string | undefined): ResolvedAgentModel | undefined {
    if (agentId === undefined) return undefined;
    const assignment = this.getAssignment(agentId);
    if (assignment === undefined) return undefined;
    const row = this.db
      .prepare(
        `SELECT a.provider_id AS provider_id, p.name AS provider_name, p.base_url AS base_url,
                p.api_key AS api_key, p.enabled AS provider_enabled, p.status AS provider_status,
                m.id AS model_id, m.provider_model_id AS provider_model_id,
                m.enabled AS model_enabled, m.status AS model_status
         FROM agent_model_assignments a
         JOIN model_providers p ON p.id = a.provider_id
         JOIN models m ON m.id = a.model_id
         WHERE a.agent_id = ?`,
      )
      .get(agentId) as SqlRow | undefined;
    if (row === undefined) return undefined;
    return {
      providerId: String(row.provider_id),
      providerName: String(row.provider_name),
      baseUrl: String(row.base_url),
      apiKey: decryptCredential(row.api_key),
      providerModelId: String(row.provider_model_id),
      modelId: String(row.model_id),
      providerEnabled: boolFromSql(row.provider_enabled),
      modelEnabled: boolFromSql(row.model_enabled),
      providerStatus: String(row.provider_status) as HealthStatus,
      modelStatus: String(row.model_status) as HealthStatus,
    };
  }

  // ---------------------------------------------------------- health history

  recordHealthCheck(entry: Omit<HealthHistoryEntry, "id">): void {
    this.recordHealthCheckRaw(
      entry.entityId,
      entry.entity,
      entry.kind,
      entry.status,
      entry.checkedAt,
      entry.error,
      entry.errorCategory,
      entry.latencyMs,
      entry.ttftMs,
      entry.tokensPerSec,
    );
  }

  private recordHealthCheckRaw(
    entityId: string,
    entity: "provider" | "model",
    kind: HealthCheckKind,
    status: HealthStatus,
    checkedAt: number,
    error?: string | null,
    errorCategory?: string | null,
    latencyMs?: number | null,
    ttftMs?: number | null,
    tokensPerSec?: number | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO model_health_history
           (entity, entity_id, kind, status, latency_ms, ttft_ms, tokens_per_sec, error, error_category, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(entity, entityId, kind, status, latencyMs ?? null, ttftMs ?? null, tokensPerSec ?? null,
        error ?? null, errorCategory ?? null, checkedAt);
    this.pruneHistory(entity, entityId);
  }

  private pruneHistory(entity: "provider" | "model", entityId: string): void {
    this.db
      .prepare(
        `DELETE FROM model_health_history
         WHERE entity = ? AND entity_id = ? AND id NOT IN (
           SELECT id FROM model_health_history WHERE entity = ? AND entity_id = ?
           ORDER BY checked_at DESC LIMIT ?
         )`,
      )
      .run(entity, entityId, entity, entityId, HEALTH_HISTORY_RETENTION);
  }

  listHealthHistory(entity: "provider" | "model", entityId: string, limit = 20): HealthHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, entity, entity_id, kind, status, latency_ms, ttft_ms, tokens_per_sec,
                error, error_category, checked_at
         FROM model_health_history WHERE entity = ? AND entity_id = ?
         ORDER BY checked_at DESC, id DESC LIMIT ?`,
      )
      .all(entity, entityId, Math.max(1, Math.min(100, limit))) as SqlRow[];
    return rows.map((row) => ({
      id: Number(row.id),
      entity: String(row.entity) as "provider" | "model",
      entityId: String(row.entity_id),
      kind: String(row.kind) as HealthCheckKind,
      status: String(row.status) as HealthStatus,
      latencyMs: numberOrNull(row.latency_ms),
      ttftMs: numberOrNull(row.ttft_ms),
      tokensPerSec: numberOrNull(row.tokens_per_sec),
      error: stringOrNull(row.error),
      errorCategory: stringOrNull(row.error_category),
      checkedAt: Number(row.checked_at),
    }));
  }
}

const MODEL_SELECT = `SELECT ${MODEL_COLUMNS} FROM models m JOIN model_providers p ON p.id = m.provider_id`;
