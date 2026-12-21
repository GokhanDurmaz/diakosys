/**
 * Model registry store tests: provider CRUD and validation, model discovery
 * upsert semantics, per-agent assignments, deletion guards, health-history
 * retention, and the v13–v15 migrations (fresh bootstrap and upgrade).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createExecutionTables,
  createWorkflowsTable,
  createWorkflow,
  createExecution,
  getExecutionStages,
  parseModelSnapshotColumn,
} from "../src/workflow.ts";
import {
  ModelRegistry,
  HEALTH_HISTORY_RETENTION,
  NotFoundError,
  ProviderInUseError,
  RegistryValidationError,
  sanitizeModelMetadata,
} from "../src/model-registry.ts";

/**
 * The registry encrypts credentials with a key file under HOME. Isolate HOME
 * so these tests never touch the developer's real key file.
 */
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-registry-home-"));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = ISOLATED_HOME;
after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

function tempDb(name: string): { db: DatabaseSync; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `diakosys-registry-`));
  const db = openDatabase(path.join(dir, name));
  return {
    db,
    dir,
  };
}

function registry(now = 1_000): { reg: ModelRegistry; cleanup: () => void } {
  const { db, dir } = tempDb("registry.db");
  const reg = new ModelRegistry(db, { now: () => now });
  return { reg, cleanup: () => { closeDatabase(db); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function seed(reg: ModelRegistry) {
  const provider = reg.createProvider({
    name: "lan",
    displayName: "LAN server",
    baseUrl: "http://100.111.93.73:8080/v1",
    apiKey: "sk-secretvalue1234567890",
  });
  const model = reg.upsertDiscoveredModel(provider.id, {
    providerModelId: "qwen3-32b",
    displayName: "Qwen3 32B",
    contextWindow: 32768,
  });
  return { provider, model };
}

// ------------------------------------------------------------------- providers

void test("providers: create, list, and public view never exposes the credential", () => {
  const { reg, cleanup } = registry();
  try {
    const created = reg.createProvider({ name: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-abc123456789xyz" });
    assert.equal(created.hasApiKey, true);
    assert.equal(created.status, "unknown");
    assert.ok(!("apiKey" in created), "public view has no apiKey field");
    assert.ok(!JSON.stringify(created).includes("sk-abc123456789xyz"), "serialized view never contains the secret");

    const listed = reg.listProviders();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.modelCount, 0);
    assert.ok(!JSON.stringify(listed).includes("sk-abc123456789xyz"));
  } finally {
    cleanup();
  }
});

void test("providers: name uniqueness and format validation", () => {
  const { reg, cleanup } = registry();
  try {
    reg.createProvider({ name: "lan", baseUrl: "http://127.0.0.1:8080/v1" });
    assert.throws(() => reg.createProvider({ name: "lan", baseUrl: "http://example.com/v1" }), (err: unknown) =>
      err instanceof RegistryValidationError && err.field === "name",
    "duplicate name rejected");
    for (const bad of ["Lan", "-lan", "la n", "x".repeat(65)]) {
      assert.throws(() => reg.createProvider({ name: bad, baseUrl: "http://example.com/v1" }), RegistryValidationError, `rejects "${bad}"`);
    }
  } finally {
    cleanup();
  }
});

void test("providers: update patches only present fields; apiKey null removes it", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider } = seed(reg);
    const renamed = reg.updateProvider(provider.id, { displayName: "Tailscale Llama" });
    assert.equal(renamed.displayName, "Tailscale Llama");
    assert.equal(renamed.baseUrl, "http://100.111.93.73:8080/v1", "baseUrl untouched");
    assert.equal(renamed.hasApiKey, true, "credential untouched");

    const cleared = reg.updateProvider(provider.id, { apiKey: null });
    assert.equal(cleared.hasApiKey, false);

    const replaced = reg.updateProvider(provider.id, { apiKey: "sk-new-value-abcdefghij" });
    assert.equal(replaced.hasApiKey, true);
    assert.ok(!JSON.stringify(replaced).includes("sk-new-value-abcdefghij"));

    assert.throws(() => reg.updateProvider("missing", { displayName: "x" }), NotFoundError);
  } finally {
    cleanup();
  }
});

void test("providers: disabling sets status disabled; re-enabling resets to unknown", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider } = seed(reg);
    assert.equal(reg.updateProvider(provider.id, { enabled: false }).status, "disabled");
    assert.equal(reg.updateProvider(provider.id, { enabled: true }).status, "unknown");
  } finally {
    cleanup();
  }
});

void test("providers: deletion refuses while an assignment exists, cascades models otherwise", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider, model } = seed(reg);
    reg.setAssignment("agent-a", provider.id, model.id);
    assert.throws(() => reg.deleteProvider(provider.id), (err: unknown) =>
      err instanceof ProviderInUseError && err.agents[0] === "agent-a",
    "assignment blocks deletion");
    assert.ok(reg.getProviderPublic(provider.id), "provider still present after refusal");

    reg.clearAssignment("agent-a");
    reg.deleteProvider(provider.id);
    assert.equal(reg.getProviderPublic(provider.id), undefined);
    assert.equal(reg.getModel(model.id), undefined, "discovered models cascade");
    assert.deepEqual(reg.listHealthHistory("model", model.id), [], "model history is deleted with the model");
  } finally {
    cleanup();
  }
});

// --------------------------------------------------------------------- models

void test("models: re-discovery updates metadata in place and keeps identity, health and enabled flag", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider, model } = seed(reg);
    reg.setModelHealth(model.id, { status: "healthy", checkedAt: 2_000, kind: "inference", latencyMs: 120 });
    reg.setModelEnabled(model.id, false);

    const refreshed = reg.upsertDiscoveredModel(provider.id, {
      providerModelId: "qwen3-32b",
      displayName: "Qwen3 32B Instruct",
      metadata: { owned_by: "local" },
    });
    assert.equal(refreshed.id, model.id, "identity stable across discovery");
    assert.equal(refreshed.displayName, "Qwen3 32B Instruct", "provider-reported fields refresh");
    assert.equal(refreshed.enabled, false, "operator choice survives discovery");
    assert.equal(refreshed.status, "disabled", "health/disabled state survives discovery");
    assert.equal(refreshed.latencyMs, 120);
    assert.deepEqual(refreshed.metadata, { owned_by: "local" });
  } finally {
    cleanup();
  }
});

void test("models: discovery missing fields never reset stored values", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider } = seed(reg);
    const again = reg.upsertDiscoveredModel(provider.id, { providerModelId: "qwen3-32b" });
    assert.equal(again.contextWindow, 32768, "context window kept when not reported");
    assert.equal(again.displayName, "Qwen3 32B", "display name kept when not reported");
    assert.equal(again.disappearedAt, null, "presence clears disappearance");
  } finally {
    cleanup();
  }
});

void test("models: a refresh that drops a model marks it disappeared, re-listing restores it", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider, model } = seed(reg);
    const other = reg.upsertDiscoveredModel(provider.id, { providerModelId: "llama3-8b" });
    const gone = reg.markUndiscoveredModels(provider.id, ["qwen3-32b"]);
    assert.equal(gone.length, 1);
    assert.ok(reg.getModel(other.id)!.disappearedAt !== null, "absent model marked disappeared");
    assert.equal(reg.getModel(other.id)!.status, "offline");
    assert.equal(reg.getModel(model.id)!.disappearedAt, null, "listed model untouched");

    const back = reg.upsertDiscoveredModel(provider.id, { providerModelId: "llama3-8b" });
    assert.equal(back.disappearedAt, null, "reappearing model is restored");
  } finally {
    cleanup();
  }
});

void test("models: metadata keeps only small scalars and drops credential-shaped keys", () => {
  const sanitized = sanitizeModelMetadata({
    owned_by: "local",
    context_length: 8192,
    vision: true,
    api_key: "sk-keepmeout-abcdefgh",
    nested: { anything: 1 },
    long: "x".repeat(2000),
  });
  assert.deepEqual(sanitized, {
    owned_by: "local",
    context_length: 8192,
    vision: true,
    long: "x".repeat(512),
  });
  assert.ok(!JSON.stringify(sanitized).includes("sk-keepmeout"));
});

// -------------------------------------------------------------- assignments

void test("assignments: set, replace, reject cross-provider models, clear", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider, model } = seed(reg);
    const other = reg.createProvider({ name: "hosted", baseUrl: "https://api.example.com/v1" });
    const otherModel = reg.upsertDiscoveredModel(other.id, { providerModelId: "gpt-test" });

    const assignment = reg.setAssignment("agent-a", provider.id, model.id);
    assert.equal(assignment.modelId, model.id);
    assert.equal(reg.getAssignment("agent-a")?.modelId, model.id);

    assert.throws(() => reg.setAssignment("agent-a", other.id, model.id), (err: unknown) =>
      err instanceof RegistryValidationError && err.field === "modelId",
    "model must belong to the given provider");
    assert.equal(reg.getAssignment("agent-a")?.modelId, model.id, "rejected assignment left nothing behind");

    reg.setAssignment("agent-a", other.id, otherModel.id);
    assert.equal(reg.listAssignments().length, 1, "one row per agent");

    reg.clearAssignment("agent-a");
    assert.equal(reg.getAssignment("agent-a"), undefined);
  } finally {
    cleanup();
  }
});

void test("assignments: resolveAgentModel returns the internal credential-bearing view", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider, model } = seed(reg);
    reg.setAssignment("agent-a", provider.id, model.id);

    const resolved = reg.resolveAgentModel("agent-a")!;
    assert.equal(resolved.providerName, "lan");
    assert.equal(resolved.baseUrl, "http://100.111.93.73:8080/v1");
    assert.equal(resolved.apiKey, "sk-secretvalue1234567890", "internal view carries the credential");
    assert.equal(resolved.providerModelId, "qwen3-32b");
    assert.equal(resolved.providerEnabled, true);
    assert.equal(resolved.modelEnabled, true);

    reg.updateProvider(provider.id, { enabled: false });
    assert.equal(reg.resolveAgentModel("agent-a")!.providerEnabled, false);
    reg.setModelEnabled(model.id, false);
    assert.equal(reg.resolveAgentModel("agent-a")!.modelEnabled, false);

    assert.equal(reg.resolveAgentModel("agent-none"), undefined);
    assert.equal(reg.resolveAgentModel(undefined), undefined);
  } finally {
    cleanup();
  }
});

// ----------------------------------------------------------- health history

void test("health history is bounded per entity and ordered newest first", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider } = seed(reg);
    for (let i = 1; i <= HEALTH_HISTORY_RETENTION + 15; i++) {
      reg.recordHealthCheck({
        entity: "provider",
        entityId: provider.id,
        kind: "connectivity",
        status: i % 5 === 0 ? "offline" : "healthy",
        latencyMs: i,
        ttftMs: null,
        tokensPerSec: null,
        error: i % 5 === 0 ? "connection refused" : null,
        errorCategory: i % 5 === 0 ? "network" : null,
        checkedAt: 10_000 + i,
      });
    }
    const history = reg.listHealthHistory("provider", provider.id, 100);
    assert.equal(history.length, HEALTH_HISTORY_RETENTION, "older rows pruned");
    assert.equal(history[0]!.checkedAt, 10_000 + HEALTH_HISTORY_RETENTION + 15, "newest first");
    assert.ok(history.every((entry) => entry.checkedAt > 10_015), "oldest 15 rows were pruned");

    const limited = reg.listHealthHistory("provider", provider.id, 5);
    assert.equal(limited.length, 5);
  } finally {
    cleanup();
  }
});

void test("setProviderHealth writes success/failure timestamps and the checking state", () => {
  const { reg, cleanup } = registry();
  try {
    const { provider } = seed(reg);
    reg.setProviderHealth(provider.id, { status: "checking", checkedAt: 5_000 });
    let row = reg.getProviderPublic(provider.id)!;
    assert.equal(row.status, "checking");
    assert.equal(row.lastCheckedAt, 5_000);
    assert.equal(row.lastSuccessAt, null);

    reg.setProviderHealth(provider.id, { status: "healthy", checkedAt: 6_000, latencyMs: 42 });
    row = reg.getProviderPublic(provider.id)!;
    assert.equal(row.lastSuccessAt, 6_000);
    assert.equal(row.latencyMs, 42);

    reg.setProviderHealth(provider.id, { status: "offline", checkedAt: 7_000, error: "connect ECONNREFUSED", errorCategory: "network" });
    row = reg.getProviderPublic(provider.id)!;
    assert.equal(row.lastFailureAt, 7_000);
    assert.equal(row.lastErrorCategory, "network");
    assert.ok(reg.getProviderPublic("missing") === undefined);
    assert.throws(() => reg.setProviderHealth("missing", { status: "healthy", checkedAt: 1 }), NotFoundError);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- migration

void test("migrations v13-v15: fresh databases contain the model tables and stage snapshot column", () => {
  const { db, dir } = tempDb("fresh.db");
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'model%' OR name = 'agent_model_assignments'").all() as { name: string }[])
      .map((row) => row.name)
      .sort();
    assert.deepEqual(tables, ["agent_model_assignments", "model_health_history", "model_providers", "models"]);

    // execution_stages only exists after the workflow bootstrap; the fresh-
    // database path must include model_snapshot in createExecutionTables too.
    createExecutionTables(db);
    const columns = (db.prepare("PRAGMA table_info(execution_stages)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(columns.includes("model_snapshot"), "stage rows can store the model identity");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("migration v15: upgrading a database whose stage rows predate the column preserves them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-mig15-"));
  const dbPath = path.join(dir, "legacy.db");
  const db1 = openDatabase(dbPath);
  createWorkflowsTable(db1);
  createExecutionTables(db1);
  const workflow = createWorkflow(db1, {
    id: "wf_legacy",
    name: "Legacy",
    description: "",
    stages: [{ id: "s0", name: "only", description: "", instructions: "run", agentAssignments: ["agent-a"], order: 0 }],
  });
  const execution = createExecution(db1, workflow);
  db1
    .prepare(
      `INSERT INTO execution_stages (id, execution_id, stage_index, status, agent_assignments)
       VALUES ('es_old', ?, 0, 'success', '["agent-a"]')`,
    )
    .run(execution.id);
  // Backdate the database to just before v15: remove the column v15 adds and
  // forget the migration, exactly like a database left at v14 would look.
  db1.exec("ALTER TABLE execution_stages DROP COLUMN model_snapshot");
  db1.prepare("DELETE FROM schema_info WHERE version >= 15").run();
  closeDatabase(db1);

  const db2 = openDatabase(dbPath);
  try {
    const columns = (db2.prepare("PRAGMA table_info(execution_stages)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(columns.includes("model_snapshot"), "v15 added the column in place");
    const row = db2
      .prepare("SELECT * FROM execution_stages WHERE id = 'es_old'")
      .get() as Record<string, unknown>;
    assert.equal(row.status, "success", "existing stage rows survive the ALTER");
    assert.equal(row.model_snapshot, null, "historical rows have no snapshot");
    const version = (db2.prepare("SELECT MAX(version) v FROM schema_info").get() as { v: number }).v;
    assert.equal(version, 15);
  } finally {
    closeDatabase(db2);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("model snapshot parsing tolerates missing and malformed JSON", () => {
  assert.equal(parseModelSnapshotColumn(null), null);
  assert.equal(parseModelSnapshotColumn("not json"), null);
  assert.equal(parseModelSnapshotColumn('{"providerName":"","providerModelId":"m"}'), null);
  const snapshot = parseModelSnapshotColumn(
    JSON.stringify({ providerId: "prov_1", providerName: "lan", providerModelId: "qwen3-32b", modelId: "model_1" }),
  );
  assert.deepEqual(snapshot, {
    providerId: "prov_1",
    providerName: "lan",
    providerModelId: "qwen3-32b",
    modelId: "model_1",
  });
});

void test("getExecutionStages surfaces the stored snapshot", () => {
  const { db, dir } = tempDb("stages.db");
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    const workflow = createWorkflow(db, {
      id: "wf_snap",
      name: "Snapshot",
      description: "",
      stages: [{ id: "s0", name: "only", description: "", instructions: "run", agentAssignments: ["agent-a"], order: 0 }],
    });
    const execution = createExecution(db, workflow);
    db.prepare(
      `INSERT INTO execution_stages (id, execution_id, stage_index, status, agent_assignments, model_snapshot)
       VALUES ('es_1', ?, 0, 'success', '["agent-a"]', ?)`,
    ).run(execution.id, JSON.stringify({ providerId: null, providerName: "anthropic", providerModelId: "claude", modelId: null }));
    const stages = getExecutionStages(db, execution.id);
    assert.equal(stages.length, 1);
    assert.deepEqual(stages[0]!.modelSnapshot, {
      providerId: null,
      providerName: "anthropic",
      providerModelId: "claude",
      modelId: null,
    });
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- credential encryption

void test("provider credentials are encrypted at rest and decrypted only at the internal boundary", () => {
  const { db, dir } = tempDb("registry.db");
  try {
    const reg = new ModelRegistry(db, { now: () => 1_000 });
    const secret = "sk-at-rest-secret-123456";
    const provider = reg.createProvider({
      name: "lan",
      baseUrl: "http://100.111.93.73:8080/v1",
      apiKey: secret,
    });

    // The raw SQL row must NOT contain the plaintext.
    const raw = db
      .prepare("SELECT api_key FROM model_providers WHERE id = ?")
      .get(provider.id) as { api_key: string | null };
    assert.equal(typeof raw.api_key, "string");
    assert.ok(raw.api_key!.startsWith("enc:v1:"), "stored credential is encrypted, not plaintext");
    assert.ok(!raw.api_key!.includes(secret), "plaintext never reaches disk");

    // The internal view decrypts for in-process consumers.
    const row = reg.getProviderRow(provider.id);
    assert.equal((row as Record<string, unknown>).api_key, secret);

    // Public views still expose only the boolean.
    const publicView = reg.listProviders()[0];
    assert.equal(publicView?.hasApiKey, true);
    assert.ok(!JSON.stringify(reg.listProviders()).includes(secret));
    assert.ok(!JSON.stringify(reg.getProviderPublic(provider.id)).includes(secret));
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("legacy plaintext rows keep working; a key rewrite encrypts them", () => {
  const { db, dir } = tempDb("registry.db");
  try {
    const reg = new ModelRegistry(db, { now: () => 1_000 });
    const legacy = "sk-legacy-plaintext-row";
    const provider = reg.createProvider({
      name: "legacy",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiKey: legacy,
    });
    // Simulate a row written before encryption existed.
    db.prepare("UPDATE model_providers SET api_key = ? WHERE id = ?").run(legacy, provider.id);

    // Legacy passthrough: the internal view returns the plaintext unchanged.
    const row = reg.getProviderRow(provider.id);
    assert.equal((row as Record<string, unknown>).api_key, legacy);

    // The next credential write encrypts the row.
    const updated = reg.updateProvider(provider.id, { apiKey: "sk-rotated-key" });
    assert.equal(updated.hasApiKey, true);
    const raw = db
      .prepare("SELECT api_key FROM model_providers WHERE id = ?")
      .get(provider.id) as { api_key: string | null };
    assert.ok(raw.api_key!.startsWith("enc:v1:"), "rewritten credential is encrypted");
    assert.equal((reg.getProviderRow(provider.id) as Record<string, unknown>).api_key, "sk-rotated-key");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
