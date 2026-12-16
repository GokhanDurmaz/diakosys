/**
 * Workflow execution integration: the agent picked in the workflow designer
 * must run with its saved Model Management assignment. These tests pin the
 * contract at the executor boundary: the assigned model reaches the
 * sub-adapter, the snapshot records what actually ran, assignment changes
 * only take effect at the next stage start, disabled targets fail explicitly
 * without starting anything, and credentials never leave the per-spawn
 * config override. Deterministic and in-process; no real credentials.
 *
 * Note on the harness: `executeWorkflowStage` probes adapter readiness before
 * any stage work, so the routed adapter spawns the default sub-adapter once
 * up front. Assertions therefore key sub-adapters by their wire model, not by
 * creation order.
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
  type Workflow,
} from "../src/workflow.ts";
import { executeWorkflowSequentially, retryStage } from "../src/workflow-sequential-executor.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter, type OpenCodeAdapterOptions } from "../src/opencode.ts";
import { ModelRegistry } from "../src/model-registry.ts";
import { coordinatorAuth } from "./helpers.ts";
import { ModelRoutedAdapter } from "../src/server/model-routed-adapter.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

type PromptHook = (model: string, promptNumber: number) => void;

interface ExecHarness {
  dir: string;
  db: DatabaseSync;
  reg: ModelRegistry;
  created: OpenCodeAdapterOptions[];
  mocks: MockOpenCodeAdapter[];
  routed: ModelRoutedAdapter;
  /** Mutable hook fired right before every mock reply, with the wire model
   *  this sub-adapter was created with and the running prompt number. */
  hook: PromptHook | null;
  cleanup(): void;
}

function execHarness(): ExecHarness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-agent-model-"));
  const db = openDatabase(path.join(dir, "agent-model.db"));
  createWorkflowsTable(db);
  createExecutionTables(db);
  const reg = new ModelRegistry(db);
  const created: OpenCodeAdapterOptions[] = [];
  const mocks: MockOpenCodeAdapter[] = [];
  const hookState: { hook: PromptHook | null } = { hook: null };
  const counters = { promptNumber: 0 };
  const routed = new ModelRoutedAdapter({
    registry: reg,
    defaults: { projectDirectory: dir, model: "anthropic/claude", agent: "build" },
    readGlobalConfig: () => ({}),
    createAdapter: (options) => {
      created.push(options);
      const mock = new MockOpenCodeAdapter(() => {
        counters.promptNumber += 1;
        hookState.hook?.(options.model, counters.promptNumber);
        return `output on ${options.model}`;
      });
      mocks.push(mock);
      return mock;
    },
  });
  return {
    dir,
    db,
    reg,
    created,
    mocks,
    routed,
    get hook() {
      return hookState.hook;
    },
    set hook(value) {
      hookState.hook = value;
    },
    cleanup: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const LAN_URL = "http://100.64.0.7:8080/v1";

function assigned(h: ExecHarness, agentId: string, providerName: string, modelWireId: string, baseUrl: string = LAN_URL) {
  const provider = h.reg.getProviderByName(providerName) ?? h.reg.createProvider({ name: providerName, baseUrl });
  const model = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: modelWireId });
  h.reg.setAssignment(agentId, provider.id, model.id);
  return { provider, model };
}

/** The sub-adapter created for `model`; asserts exactly one exists. */
function adapterFor(h: ExecHarness, model: string): { options: OpenCodeAdapterOptions; mock: MockOpenCodeAdapter } {
  const indices = h.created.map((options, index) => (options.model === model ? index : -1)).filter((index) => index >= 0);
  assert.equal(indices.length, 1, `expected exactly one sub-adapter for "${model}", found ${indices.length}`);
  const index = indices[0]!;
  return { options: h.created[index]!, mock: h.mocks[index]! };
}

function adapterCountFor(h: ExecHarness, model: string): number {
  return h.created.filter((options) => options.model === model).length;
}

async function runWorkflow(h: ExecHarness, workflow: Workflow): Promise<{ executionId: string; success: boolean; error?: string }> {
  const execution = createExecution(h.db, workflow);
  const result = await executeWorkflowSequentially(
    h.db,
    new TaskStore(h.db),
    h.routed,
    execution.id,
    workflow,
    coordinatorAuth(h.db),
  );
  return { executionId: execution.id, ...result };
}

// ---------------------------------------------------------------- routing

void test("assigned stage runs on its assigned model with per-spawn provider config", async () => {
  const h = execHarness();
  try {
    const { provider, model } = assigned(h, "agent-a", "lan", "qwen3-32b");
    const workflow = createWorkflow(h.db, {
      id: "wf_assigned",
      name: "Assigned",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do the work", agentAssignments: ["agent-a"], order: 0 }],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);

    const { options, mock } = adapterFor(h, "lan/qwen3-32b");
    assert.equal(options.model, "lan/qwen3-32b", "the sub-adapter runs the assigned <provider>/<model>");
    assert.equal(options.endpoint, undefined, "the endpoint travels in the injected config only");
    const overrides = options.configOverrides;
    assert.ok(overrides !== undefined, "provider config is injected per spawn");
    const providers = isRecord(overrides.providers) ? overrides.providers : {};
    assert.ok("lan" in providers, "the assigned provider is registered in the spawned config");

    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.equal(stage.status, "success");
    assert.deepEqual(stage.modelSnapshot, {
      providerId: provider.id,
      providerName: "lan",
      providerModelId: "qwen3-32b",
      modelId: model.id,
    });
    assert.equal(h.routed.describeModel("agent-a").source, "assignment");

    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0]!.agent, "agent-a", "the prompt ran as the stage's assigned agent");
  } finally {
    h.cleanup();
  }
});

void test("each stage snapshots the model it actually ran with", async () => {
  const h = execHarness();
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b");
    assigned(h, "agent-b", "lan", "llama3-8b");
    const workflow = createWorkflow(h.db, {
      id: "wf_two_models",
      name: "Two models",
      description: "",
      stages: [
        { id: "s0", name: "first", description: "", instructions: "run a", agentAssignments: ["agent-a"], order: 0 },
        { id: "s1", name: "second", description: "", instructions: "run b", agentAssignments: ["agent-b"], order: 1 },
      ],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);

    const stages = getExecutionStages(h.db, executionId);
    assert.equal(stages.length, 2);
    assert.equal(stages[0]!.modelSnapshot?.providerModelId, "qwen3-32b");
    assert.equal(stages[1]!.modelSnapshot?.providerModelId, "llama3-8b");
    // The snapshot must match what the sub-adapters actually ran with.
    assert.equal(adapterFor(h, "lan/qwen3-32b").mock.calls[0]!.agent, "agent-a");
    assert.equal(adapterFor(h, "lan/llama3-8b").mock.calls[0]!.agent, "agent-b");
    assert.equal(h.mocks.every((mock) => mock.calls.length <= 1), true, "no extra prompts ran");
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------- mid-run pin semantics

void test("assignment change between snapshot and session start keeps the stage on its start config", async () => {
  const h = execHarness();
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b");
    const info = h.routed.describeModel("agent-a"); // stage-start snapshot
    assert.equal(info.snapshot.providerModelId, "qwen3-32b");

    // Operator reassigns while the stage sits between snapshot and session spawn.
    const other = h.reg.createProvider({ name: "lan2", baseUrl: "http://100.64.0.8:8080/v1" });
    const otherModel = h.reg.upsertDiscoveredModel(other.id, { providerModelId: "mistral-large" });
    h.reg.setAssignment("agent-a", other.id, otherModel.id);

    await h.routed.beginSession("agent-a", "/tmp");
    const result = await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" });
    assert.equal(result.text, "output on lan/qwen3-32b", "the pinned start model ran");
    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 1, "the pinned model spawned exactly one adapter");
    assert.equal(adapterCountFor(h, "lan2/mistral-large"), 0, "the changed assignment never spawned an adapter");
  } finally {
    h.cleanup();
  }
});

void test("assignment change between session start and prompt does not move the prompt", async () => {
  const h = execHarness();
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b");
    await h.routed.beginSession("agent-a", "/tmp"); // resolves fresh and pins

    const other = h.reg.createProvider({ name: "lan2", baseUrl: "http://100.64.0.8:8080/v1" });
    const otherModel = h.reg.upsertDiscoveredModel(other.id, { providerModelId: "mistral-large" });
    h.reg.setAssignment("agent-a", other.id, otherModel.id);

    const result = await h.routed.prompt({ title: "t", description: "d", directory: "/tmp", agent: "agent-a" });
    assert.equal(result.text, "output on lan/qwen3-32b", "the session pin held across the change");
    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 1);
    assert.equal(adapterCountFor(h, "lan2/mistral-large"), 0);
  } finally {
    h.cleanup();
  }
});

void test("later stages use the assignment applicable at their start", async () => {
  const h = execHarness();
  try {
    const provider = h.reg.createProvider({ name: "lan", baseUrl: LAN_URL });
    const first = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: "qwen3-32b" });
    const second = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: "llama3-8b" });
    h.reg.setAssignment("agent-a", provider.id, first.id);
    h.reg.setAssignment("agent-b", provider.id, first.id);

    let switched = false;
    h.hook = (model, promptNumber) => {
      // Stage 0 is running: reassign agent-b mid-run.
      if (promptNumber === 1 && !switched && model === "lan/qwen3-32b") {
        switched = true;
        h.reg.setAssignment("agent-b", provider.id, second.id);
      }
    };

    const workflow = createWorkflow(h.db, {
      id: "wf_midrun",
      name: "Mid-run change",
      description: "",
      stages: [
        { id: "s0", name: "first", description: "", instructions: "run a", agentAssignments: ["agent-a"], order: 0 },
        { id: "s1", name: "second", description: "", instructions: "run b", agentAssignments: ["agent-b"], order: 1 },
      ],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);
    assert.equal(switched, true, "the mid-run reassignment actually happened");

    const stages = getExecutionStages(h.db, executionId);
    assert.equal(stages[0]!.modelSnapshot?.providerModelId, "qwen3-32b", "stage 0 kept the config it started with");
    assert.equal(stages[1]!.modelSnapshot?.providerModelId, "llama3-8b", "stage 1 uses the assignment applicable at its start");
    assert.equal(adapterFor(h, "lan/qwen3-32b").mock.calls[0]!.agent, "agent-a");
    assert.equal(adapterFor(h, "lan/llama3-8b").mock.calls[0]!.agent, "agent-b");
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------- disabled targets

void test("disabled provider assignment fails the stage explicitly without starting any adapter", async () => {
  const h = execHarness();
  try {
    const { provider } = assigned(h, "agent-a", "lan", "qwen3-32b");
    h.reg.updateProvider(provider.id, { enabled: false });

    const workflow = createWorkflow(h.db, {
      id: "wf_provider_disabled",
      name: "Provider disabled",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["agent-a"], order: 0 }],
    });
    const { executionId, success, error } = await runWorkflow(h, workflow);
    assert.equal(success, false);
    assert.match(error ?? "", /assigned provider "lan" is disabled/);
    assert.match(error ?? "", /no automatic fallback/);
    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 0, "no adapter (and no OpenCode server) started for a disabled provider");
    assert.ok(h.mocks.every((mock) => mock.calls.length === 0), "nothing was prompted for a disabled assignment");

    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.equal(stage.status, "failed");
    assert.equal(stage.modelSnapshot, null, "no snapshot when routing refused the model");
  } finally {
    h.cleanup();
  }
});

void test("disabled model assignment fails the stage explicitly", async () => {
  const h = execHarness();
  try {
    const { model } = assigned(h, "agent-a", "lan", "qwen3-32b");
    h.reg.setModelEnabled(model.id, false);

    const workflow = createWorkflow(h.db, {
      id: "wf_model_disabled",
      name: "Model disabled",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["agent-a"], order: 0 }],
    });
    const { executionId, success, error } = await runWorkflow(h, workflow);
    assert.equal(success, false);
    assert.match(error ?? "", /assigned model "lan\/qwen3-32b" is disabled/);
    assert.match(error ?? "", /no automatic fallback/);
    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 0, "no adapter started for a disabled model");
    assert.ok(h.mocks.every((mock) => mock.calls.length === 0), "nothing was prompted for a disabled assignment");

    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.equal(stage.status, "failed");
    assert.equal(stage.modelSnapshot, null);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------- compatibility contract

void test("selected agent without a registry assignment runs on the default orchestrator model", async () => {
  const h = execHarness();
  try {
    // "ghost-agent" is selectable in the designer but has no assignment row.
    const workflow = createWorkflow(h.db, {
      id: "wf_unassigned",
      name: "Unassigned agent",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["ghost-agent"], order: 0 }],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);

    assert.equal(h.created.length, 1, "the unassigned agent reuses the default adapter, no second server");
    assert.equal(h.created[0]!.model, "anthropic/claude", "compatibility contract: unassigned agents keep the default model");
    assert.equal(h.created[0]!.configOverrides, undefined, "no provider override for the default adapter");

    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.deepEqual(stage.modelSnapshot, {
      providerId: null,
      providerName: "anthropic",
      providerModelId: "claude",
      modelId: null,
    });
    assert.equal(h.mocks[0]!.calls[0]!.agent, "ghost-agent");
  } finally {
    h.cleanup();
  }
});

void test("stage with no agent assignment fails explicitly", async () => {
  const h = execHarness();
  try {
    const workflow = createWorkflow(h.db, {
      id: "wf_no_agent",
      name: "No agent",
      description: "",
      stages: [{ id: "s0", name: "empty", description: "", instructions: "do it", agentAssignments: [], order: 0 }],
    });
    const { executionId, success, error } = await runWorkflow(h, workflow);
    assert.equal(success, false);
    assert.equal(error, 'Stage "empty" has no agent assigned');
    assert.ok(h.mocks.every((mock) => mock.calls.length === 0), "nothing ran for a stage without an agent");

    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.equal(stage.status, "pending", "the stage was never started");
    const taskRows = h.db
      .prepare("SELECT COUNT(*) AS n FROM workflow_stage_tasks WHERE execution_id = ?")
      .get(executionId) as { n: number };
    assert.equal(Number(taskRows.n), 0, "no task was created for a stage without an agent");
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------- retry and multi

void test("retry resolves the assignment applicable at retry start", async () => {
  const h = execHarness();
  try {
    const { provider, model: firstModel } = assigned(h, "agent-a", "lan", "qwen3-32b");
    h.reg.setModelEnabled(firstModel.id, false);

    const workflow = createWorkflow(h.db, {
      id: "wf_retry",
      name: "Retry",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["agent-a"], order: 0 }],
    });
    const execution = createExecution(h.db, workflow);
    const first = await executeWorkflowSequentially(
      h.db,
      new TaskStore(h.db),
      h.routed,
      execution.id,
      workflow,
      coordinatorAuth(h.db),
    );
    assert.equal(first.success, false);
    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 0, "the disabled target never started an adapter");

    // Operator reassigns to a different model, then retries the failed stage.
    const replacement = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: "llama3-8b" });
    h.reg.setAssignment("agent-a", provider.id, replacement.id);

    const retry = await retryStage(h.db, new TaskStore(h.db), h.routed, execution.id, 0, workflow, coordinatorAuth(h.db));
    assert.equal(retry.success, true);
    assert.equal(retry.started, true);

    const stage = getExecutionStages(h.db, execution.id)[0]!;
    assert.equal(stage.status, "success");
    assert.equal(stage.modelSnapshot?.providerModelId, "llama3-8b", "the retry ran with the assignment at retry start");
    assert.equal(adapterFor(h, "lan/llama3-8b").mock.calls[0]!.agent, "agent-a");
  } finally {
    h.cleanup();
  }
});

void test("multi-agent stage runs only its first assignment", async () => {
  const h = execHarness();
  try {
    assigned(h, "agent-a", "lan", "qwen3-32b");
    assigned(h, "agent-b", "lan", "llama3-8b");

    const workflow = createWorkflow(h.db, {
      id: "wf_multi",
      name: "Multi agent",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["agent-a", "agent-b"], order: 0 }],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);

    assert.equal(adapterCountFor(h, "lan/qwen3-32b"), 1, "only the first assignment is routed");
    assert.equal(adapterCountFor(h, "lan/llama3-8b"), 0, "the second assignment never runs");
    const stage = getExecutionStages(h.db, executionId)[0]!;
    assert.equal(stage.modelSnapshot?.providerModelId, "qwen3-32b");
    assert.deepEqual(stage.agentAssignments, ["agent-a", "agent-b"], "all assignments persist, but only the first runs");
    assert.equal(adapterFor(h, "lan/qwen3-32b").mock.calls[0]!.agent, "agent-a");
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------ credentials

void test("credentials never appear in snapshots, execution rows, or serialized views", async () => {
  const h = execHarness();
  try {
    const secret = "sk-e2e-test-secret-abcdef123456";
    const provider = h.reg.createProvider({ name: "lan", baseUrl: LAN_URL, apiKey: secret });
    const model = h.reg.upsertDiscoveredModel(provider.id, { providerModelId: "qwen3-32b" });
    h.reg.setAssignment("agent-a", provider.id, model.id);

    const workflow = createWorkflow(h.db, {
      id: "wf_secret",
      name: "Secret",
      description: "",
      stages: [{ id: "s0", name: "run", description: "", instructions: "do it", agentAssignments: ["agent-a"], order: 0 }],
    });
    const { executionId, success } = await runWorkflow(h, workflow);
    assert.equal(success, true);

    const stages = getExecutionStages(h.db, executionId);
    assert.equal(JSON.stringify(stages).includes(secret), false, "execution history carries no credential");
    const row = h.db
      .prepare("SELECT model_snapshot FROM execution_stages WHERE execution_id = ? AND stage_index = 0")
      .get(executionId) as { model_snapshot: string | null } | undefined;
    assert.ok(row !== undefined);
    assert.equal(Boolean(row.model_snapshot?.includes(secret)), false, "the stored snapshot carries no credential");
    assert.equal(
      JSON.stringify(h.routed.describeModel("agent-a")).includes(secret),
      false,
      "describeModel exposes identity only",
    );

    // The credential travels only through the per-spawn config override.
    const { options } = adapterFor(h, "lan/qwen3-32b");
    const overrides = options.configOverrides;
    assert.ok(overrides !== undefined);
    const legacyBlock = isRecord(overrides.provider) ? overrides.provider.lan : undefined;
    assert.ok(isRecord(legacyBlock), "legacy provider schema carries the assigned provider");
    const legacyOptions = isRecord(legacyBlock.options) ? legacyBlock.options : {};
    assert.equal(legacyOptions.apiKey, secret, "the assigned provider key reaches the spawned config");
    const currentBlock = isRecord(overrides.providers) ? overrides.providers.lan : undefined;
    assert.ok(isRecord(currentBlock), "current provider schema carries the assigned provider");
    const currentSettings = isRecord(currentBlock.settings) ? currentBlock.settings : {};
    assert.equal(currentSettings.apiKey, secret, "the key is present in both config schemas");
    assert.equal(currentSettings.baseURL, LAN_URL, "the endpoint travels in the injected config");
  } finally {
    h.cleanup();
  }
});