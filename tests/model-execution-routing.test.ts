/**
 * Model routing tests: how assignments reach real executions. The routed
 * adapter builds one sub-adapter per (model, endpoint) pair, injects the
 * provider block through per-spawn config overrides only, fails explicitly on
 * disabled targets, and snapshots the identity the stage actually ran with.
 * The stage readiness gate probes the sub-adapter the stage's agent actually
 * runs with (readinessFor), never a shape that differs from the routing, and a
 * not-ready target reports its actionable, secret-safe cause.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  createExecution,
  getExecutionStages,
} from "../src/workflow.ts";
import { executeWorkflowSequentially } from "../src/workflow-sequential-executor.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter, type OpenCodeAdapter, type OpenCodeAdapterOptions } from "../src/opencode.ts";
import { ModelRegistry } from "../src/model-registry.ts";
import { coordinatorAuth } from "./helpers.ts";
import {
  AssignedModelUnavailableError,
  ModelRoutedAdapter,
  buildProviderConfigOverrides,
} from "../src/server/model-routed-adapter.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// --------------------------------------------------------- config overrides

void test("buildProviderConfigOverrides adds the assigned provider without dropping global ones", () => {
  const overrides = buildProviderConfigOverrides(
    { provider: { openai: { options: { baseURL: "https://global" } } }, model: "openai/gpt" },
    "lan",
    "http://100.111.93.73:8080/v1",
    "sk-topsecret-abcdefghijklmn",
    [{ providerModelId: "qwen3-32b", displayName: "Qwen3", contextWindow: 32768 }],
  );
  const providers = isRecord(overrides.provider) ? overrides.provider : {};
  assert.deepEqual(providers.openai, { options: { baseURL: "https://global" } }, "global providers survive shallow merge");
  const lan = providers.lan;
  assert.ok(isRecord(lan));
  assert.equal(lan.npm, "@ai-sdk/openai-compatible");
  const options = isRecord(lan.options) ? lan.options : {};
  assert.equal(options.baseURL, "http://100.111.93.73:8080/v1");
  assert.equal(options.apiKey, "sk-topsecret-abcdefghijklmn");
  const models = isRecord(lan.models) ? lan.models : {};
  const qwen = isRecord(models["qwen3-32b"]) ? models["qwen3-32b"] : {};
  assert.equal(qwen.name, "Qwen3");
  assert.deepEqual(qwen.limit, { context: 32768 });
  assert.ok(isRecord(overrides.providers) && "lan" in overrides.providers, "both config schemas carry the block");
  const currentBlock = overrides.providers.lan as Record<string, unknown>;
  assert.equal(currentBlock.package, "@opencode/ai/providers/openai-compatible", "current schema uses package");
  assert.deepEqual((currentBlock.settings as Record<string, unknown>).baseURL, "http://100.111.93.73:8080/v1");

  const keyless = buildProviderConfigOverrides({}, "lan", "http://h/v1", null, []);
  const keylessOptions = ((keyless.provider as Record<string, unknown>).lan as Record<string, unknown>).options as Record<string, unknown>;
  assert.equal("apiKey" in keylessOptions, false, "no apiKey key when the provider has no credential");
});

// ------------------------------------------------------------- routed adapter

interface Harness {
  db: DatabaseSync;
  reg: ModelRegistry;
  created: OpenCodeAdapterOptions[];
  closed: { count: number };
  routed: ModelRoutedAdapter;
  cleanup(): void;
}

function harness(readyFor?: (options: OpenCodeAdapterOptions) => boolean): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-routing-"));
  const db = openDatabase(path.join(dir, "routing.db"));
  const reg = new ModelRegistry(db);
  const created: OpenCodeAdapterOptions[] = [];
  const closed = { count: 0 };
  const routed = new ModelRoutedAdapter({
    registry: reg,
    defaults: { projectDirectory: dir, model: "anthropic/claude", agent: "build" },
    readGlobalConfig: () => ({}),
    createAdapter: (options) => {
      created.push(options);
      const mock = new MockOpenCodeAdapter(() => "model output");
      return {
        kind: "live",
        options,
        // The stub probe models readiness like the live adapter: it rejects
        // with the model-specific cause when the target is not ready, so the
        // readiness gate's cause capture is exercised faithfully.
        probe: () =>
          readyFor === undefined || readyFor(options)
            ? Promise.resolve("ok")
            : Promise.reject(new Error(`stub probe failed for ${options.model}`)),
        isReady: () => Promise.resolve(readyFor === undefined ? true : readyFor(options)),
        prompt: (input) => mock.prompt(input),
        abort: (sessionId) => mock.abort(sessionId),
        activeSessionId: () => mock.activeSessionId(),
        listAgents: () => mock.listAgents(),
        getAgent: (agentId: string) => mock.getAgent(agentId),
        close: () => {
          closed.count += 1;
          return mock.close();
        },
      } satisfies OpenCodeAdapter;
    },
  });
  return {
    db,
    reg,
    created,
    closed,
    routed,
    cleanup: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function assigned(h: Harness, agentId: string, providerName: string, modelWireId: string, baseUrl: string) {
  const provider = h.reg.getProviderByName(providerName) ?? h.reg.createProvider({ name: providerName, baseUrl });
  const model = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: modelWireId });
  h.reg.setAssignment(agentId, provider.id, model.id);
  return { provider, model };
}

void test("assigned agents route to a dedicated adapter with per-spawn provider config", async () => {
  const h = harness();
  try {
    const { provider, model } = assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");

    const result = await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" });
    assert.equal(result.text, "model output");

    assert.equal(h.created.length, 1, "exactly one sub-adapter");
    const options = h.created[0]!;
    assert.equal(options.model, "lan/qwen3-32b", "model string is <provider>/<provider-model-id>");
    assert.equal(options.endpoint, undefined, "endpoint travels in the injected config, not as a separate flag");
    const overrides = options.configOverrides!;
    const lanBlock = ((overrides.provider as Record<string, unknown>).lan as Record<string, unknown>).options as Record<string, unknown>;
    assert.equal(lanBlock.baseURL, "http://100.111.93.73:8080/v1");

    const info = h.routed.describeModel("agent-a");
    assert.equal(info.source, "assignment");
    assert.deepEqual(info.snapshot, {
      providerId: provider.id,
      providerName: "lan",
      providerModelId: "qwen3-32b",
      modelId: model.id,
    });
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("unassigned agents keep the default configuration untouched", async () => {
  const h = harness();
  try {
    await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-none" });
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0]!.model, "anthropic/claude");
    assert.equal(h.created[0]!.configOverrides, undefined, "no overrides for the default adapter");

    const info = h.routed.describeModel("agent-none");
    assert.equal(info.source, "default");
    assert.deepEqual(info.snapshot, { providerId: null, providerName: "anthropic", providerModelId: "claude", modelId: null });
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("pool: same model reuses its adapter, different models get separate ones, close stops all", async () => {
  const h = harness();
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");
    assigned(h, "agent-b", "lan", "llama3-8b", "http://100.111.93.73:8080/v1");
    await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" });
    await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-b" });
    await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" });
    assert.equal(h.created.length, 2, "one adapter per distinct model, reused across prompts");
    assert.equal(h.closed.count, 0);
    await h.routed.close();
    assert.equal(h.closed.count, 2, "close shuts down every sub-adapter server");
  } finally {
    h.cleanup();
  }
});

void test("disabled assignment fails explicitly and never falls back to the default model", async () => {
  const h = harness();
  try {
    const { model } = assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");
    h.reg.setModelEnabled(model.id, false);

    await assert.rejects(
      h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" }),
      (err: unknown) =>
        err instanceof AssignedModelUnavailableError &&
        err.message.includes("disabled") &&
        err.message.includes("no automatic fallback"),
    );

    h.reg.setModelEnabled(model.id, true);
    const provider = h.reg.getProviderByName("lan")!;
    h.reg.updateProvider(provider.id, { enabled: false });
    await assert.rejects(
      h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" }),
      AssignedModelUnavailableError,
    );
    assert.equal(h.created.length, 0, "no adapter (and no OpenCode server) was ever started for the disabled target");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

// -------------------------------------------------- execution integration

void test("execution stages snapshot the provider/model they actually ran with", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-routed-exec-"));
  const db = openDatabase(path.join(dir, "exec.db"));
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    const reg = new ModelRegistry(db);
    const routed = new ModelRoutedAdapter({
      registry: reg,
      defaults: { projectDirectory: dir, model: "anthropic/claude", agent: "build" },
      readGlobalConfig: () => ({}),
      createAdapter: (options) => new MockOpenCodeAdapter(() => `output for ${options.model}`),
    });

    const provider = reg.createProvider({ name: "lan", baseUrl: "http://100.111.93.73:8080/v1" });
    const model = reg.upsertDiscoveredModel(provider.id, { providerModelId: "qwen3-32b" });
    reg.setAssignment("agent-a", provider.id, model.id);

    const workflow = createWorkflow(db, {
      id: "wf_routed",
      name: "Routed",
      description: "",
      stages: [
        { id: "s0", name: "assigned", description: "", instructions: "run a", agentAssignments: ["agent-a"], order: 0 },
        { id: "s1", name: "default", description: "", instructions: "run b", agentAssignments: ["agent-b"], order: 1 },
      ],
    });
    const execution = createExecution(db, workflow);
    const result = await executeWorkflowSequentially(db, new TaskStore(db), routed, execution.id, workflow, coordinatorAuth(db));
    assert.equal(result.success, true);

    const stages = getExecutionStages(db, execution.id);
    assert.equal(stages.length, 2);
    assert.deepEqual(stages[0]!.modelSnapshot, {
      providerId: provider.id,
      providerName: "lan",
      providerModelId: "qwen3-32b",
      modelId: model.id,
    }, "assigned stage records the registry identity");
    assert.deepEqual(stages[1]!.modelSnapshot, {
      providerId: null,
      providerName: "anthropic",
      providerModelId: "claude",
      modelId: null,
    }, "unassigned stage records the default wire identity");

    // History survives provider deletion: snapshots are plain JSON copies.
    reg.clearAssignment("agent-a");
    reg.deleteProvider(provider.id);
    const after = getExecutionStages(db, execution.id);
    assert.deepEqual(after[0]!.modelSnapshot?.providerName, "lan");
    assert.deepEqual(after[0]!.modelSnapshot?.providerModelId, "qwen3-32b");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("a disabled assignment fails the stage with the explicit reason", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-routed-fail-"));
  const db = openDatabase(path.join(dir, "exec-fail.db"));
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    const reg = new ModelRegistry(db);
    const routed = new ModelRoutedAdapter({
      registry: reg,
      defaults: { projectDirectory: dir, model: "anthropic/claude", agent: "build" },
      readGlobalConfig: () => ({}),
      createAdapter: () => new MockOpenCodeAdapter(() => "should never run"),
    });

    const provider = reg.createProvider({ name: "lan", baseUrl: "http://100.111.93.73:8080/v1" });
    const model = reg.upsertDiscoveredModel(provider.id, { providerModelId: "qwen3-32b" });
    reg.setAssignment("agent-a", provider.id, model.id);
    reg.setModelEnabled(model.id, false);

    const workflow = createWorkflow(db, {
      id: "wf_routed_fail",
      name: "Routed fail",
      description: "",
      stages: [{ id: "s0", name: "only", description: "", instructions: "run", agentAssignments: ["agent-a"], order: 0 }],
    });
    const execution = createExecution(db, workflow);
    const result = await executeWorkflowSequentially(db, new TaskStore(db), routed, execution.id, workflow, coordinatorAuth(db));
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /disabled/);
    assert.match(result.error ?? "", /no automatic fallback/);

    const stage = getExecutionStages(db, execution.id)[0]!;
    assert.equal(stage.status, "failed");
    assert.equal(stage.modelSnapshot, null, "identity provenance is skipped when routing refused the model");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------- agent-aware readiness gate

void test("readinessFor probes the assigned sub-adapter, not the default shape", async () => {
  // The production failure shape: the default adapter (saved endpoint override,
  // no parsable provider block in the global opencode config) is NOT ready,
  // while the assigned target the stage actually runs with IS.
  const h = harness((options) => options.model !== "anthropic/claude");
  try {
    assigned(h, "build", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");

    assert.equal(await h.routed.isReady(), false, "the default shape stays not-ready");
    const readiness = await h.routed.readinessFor("build");
    assert.equal(readiness.ready, true, "the assigned target is ready");

    const assignedOptions = h.created.find((options) => options.model === "lan/qwen3-32b");
    assert.ok(assignedOptions !== undefined, "readinessFor probed the assigned sub-adapter");
    assert.equal(assignedOptions.endpoint, undefined, "the assigned sub-adapter carries no endpoint override");
    assert.ok(assignedOptions.configOverrides !== undefined, "the provider block travels in config overrides");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("readinessFor surfaces the probe cause when the target is not ready", async () => {
  // The opaque-failure regression: a not-ready target must report WHY, with
  // the agent and the resolution source, so the stage failure is actionable.
  const h = harness((options) => options.model !== "lan/qwen3-32b");
  try {
    assigned(h, "build", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");

    const readiness = await h.routed.readinessFor("build");
    assert.equal(readiness.ready, false);
    assert.ok(readiness.detail !== undefined, "a cause is reported, never swallowed");
    assert.match(readiness.detail, /agent "build"/, "the detail names the agent");
    assert.match(readiness.detail, /resolved via assignment/, "the detail names the resolution source");
    assert.match(readiness.detail, /stub probe failed for lan\/qwen3-32b/, "the detail carries the underlying cause");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("readinessFor fails explicitly on a disabled assignment, never falls back", async () => {
  const h = harness();
  try {
    const { model } = assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");
    h.reg.setModelEnabled(model.id, false);

    await assert.rejects(h.routed.readinessFor("agent-a"), AssignedModelUnavailableError);
    assert.equal(h.created.length, 0, "no adapter (and no OpenCode server) was started for the disabled target");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("readinessFor without an assignment probes the default target", async () => {
  const h = harness();
  try {
    const readiness = await h.routed.readinessFor("agent-none");
    assert.equal(readiness.ready, true);
    assert.equal(h.created[0]?.model, "anthropic/claude", "the default target was probed");
    assert.equal(h.created[0]?.configOverrides, undefined, "no overrides for the default target");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("execution proceeds when the assigned target is ready even though the default shape is not", async () => {
  // Regression for the reported Run Workflow failure: the agent-blind gate
  // probed the default shape (not ready under the production config) and failed
  // the execution with "readiness probe failed" even though the assigned target
  // the stage runs with was ready. The gate must probe the routed target.
  const h = harness((options) => options.model !== "anthropic/claude");
  try {
    const { provider, model } = assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");
    createWorkflowsTable(h.db);
    createExecutionTables(h.db);
    const workflow = createWorkflow(h.db, {
      id: "wf_readiness_assigned",
      name: "Readiness assigned",
      description: "",
      stages: [
        { id: "s0", name: "assigned", description: "", instructions: "run a", agentAssignments: ["agent-a"], order: 0 },
      ],
    });
    const execution = createExecution(h.db, workflow);

    const result = await executeWorkflowSequentially(
      h.db,
      new TaskStore(h.db),
      h.routed,
      execution.id,
      workflow,
      coordinatorAuth(h.db),
    );
    assert.equal(result.success, true, "the assigned target's readiness carries the stage");
    assert.equal(h.created.length, 1, "the gate never touched the default shape");
    assert.equal(h.created[0]?.model, "lan/qwen3-32b");
    assert.equal(h.created[0]?.endpoint, undefined);

    const stages = getExecutionStages(h.db, execution.id);
    assert.equal(stages[0]?.status, "success");
    assert.deepEqual(stages[0]?.modelSnapshot, {
      providerId: provider.id,
      providerName: "lan",
      providerModelId: "qwen3-32b",
      modelId: model.id,
    });
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("execution fails with the readiness error when the stage's assigned target is not ready", async () => {
  const h = harness((options) => options.model !== "lan/qwen3-32b");
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b", "http://100.111.93.73:8080/v1");
    createWorkflowsTable(h.db);
    createExecutionTables(h.db);
    const workflow = createWorkflow(h.db, {
      id: "wf_readiness_blocked",
      name: "Readiness blocked",
      description: "",
      stages: [
        { id: "s0", name: "assigned", description: "", instructions: "run a", agentAssignments: ["agent-a"], order: 0 },
      ],
    });
    const execution = createExecution(h.db, workflow);

    const result = await executeWorkflowSequentially(
      h.db,
      new TaskStore(h.db),
      h.routed,
      execution.id,
      workflow,
      coordinatorAuth(h.db),
    );
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /readiness probe failed/);
    // The gate carries the actionable cause through to the execution error —
    // agent, resolution source, and the underlying probe failure.
    assert.match(result.error ?? "", /agent "agent-a"/);
    assert.match(result.error ?? "", /resolved via assignment/);
    assert.match(result.error ?? "", /stub probe failed for lan\/qwen3-32b/);

    // The failure is finalized on the stage row — observable and retryable —
    // exactly like every other post-persistence stage failure.
    const stages = getExecutionStages(h.db, execution.id);
    assert.equal(stages[0]?.status, "failed");
  } finally {
    await h.routed.close().catch(() => undefined);
    h.cleanup();
  }
});

void test("adapters without routing fall back to isReady() for the gate", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-readiness-fallback-"));
  const db = openDatabase(path.join(dir, "fallback.db"));
  try {
    createWorkflowsTable(db);
    createExecutionTables(db);
    const workflow = createWorkflow(db, {
      id: "wf_readiness_fallback",
      name: "Readiness fallback",
      description: "",
      stages: [{ id: "s0", name: "only", description: "", instructions: "run", agentAssignments: ["build"], order: 0 }],
    });

    const notReady = new MockOpenCodeAdapter(() => "out");
    notReady.ready = false;
    const failingExecution = createExecution(db, workflow);
    const failing = await executeWorkflowSequentially(
      db,
      new TaskStore(db),
      notReady,
      failingExecution.id,
      workflow,
      coordinatorAuth(db),
    );
    assert.equal(failing.success, false);
    assert.match(failing.error ?? "", /readiness probe failed/);
    assert.equal(getExecutionStages(db, failingExecution.id)[0]?.status, "failed");

    const readyMock = new MockOpenCodeAdapter(() => "out");
    const okExecution = createExecution(db, workflow);
    const ok = await executeWorkflowSequentially(
      db,
      new TaskStore(db),
      readyMock,
      okExecution.id,
      workflow,
      coordinatorAuth(db),
    );
    assert.equal(ok.success, true, "a ready adapter without routing proceeds as before");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
