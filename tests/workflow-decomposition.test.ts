import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "../src/sql-row.ts";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  createExecution,
} from "../src/workflow.ts";
import { executeWorkflowSequentially, retryStage } from "../src/workflow-sequential-executor.ts";
import { getWorkflowStageTaskId } from "../src/workflow-execution.ts";
import { decomposeStageInstructions } from "../src/workflow-decomposition.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { eventBus } from "../src/events.ts";
import type { EventEnvelope } from "../src/events.ts";
import { coordinatorAuth, asJsonObject } from "./helpers.ts";

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: { owner: string; generation: number; lockTtlMs: number };
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-decomp-"));
  const db = openDatabase(path.join(dir, "decomp.db"));
  createWorkflowsTable(db);
  createExecutionTables(db);
  return {
    db,
    store: new TaskStore(db),
    coordinator: coordinatorAuth(db),
    close: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorkflow(db: DatabaseSync, stages: { id: string; name: string; instructions?: string }[]) {
  return createWorkflow(db, {
    id: `wf_${stages.map((s) => s.id).join("_")}`,
    name: "Decompose Workflow",
    description: "",
    stages: stages.map((s, index) => ({
      id: s.id,
      name: s.name,
      description: "",
      instructions: s.instructions ?? `run ${s.name}`,
      agentAssignments: ["agent-a"],
      order: index,
    })),
  });
}

function decompositionRows(db: DatabaseSync, executionId: string, stageIndex: number): SqlRow[] {
  return db
    .prepare(
      `SELECT * FROM workflow_decomposition_tasks
       WHERE execution_id = ? AND stage_index = ?
       ORDER BY ordinal`,
    )
    .all(executionId, stageIndex) as SqlRow[];
}

function taskMeta(db: DatabaseSync, taskId: string): Record<string, unknown> {
  const row = db.prepare("SELECT execution_metadata FROM tasks WHERE id = ?").get(taskId) as
    | { execution_metadata: string | null }
    | undefined;
  assert.ok(row, `task ${taskId} must exist`);
  return asJsonObject(JSON.parse(String(row.execution_metadata ?? "{}")), "task execution_metadata");
}

// ——— deterministic decomposition units ————————————————————————————————

void test("decomposition: markdown headings become one deliverable each, order preserved", () => {
  const result = decomposeStageInstructions(
    [
      "# Design the schema",
      "Draft tables for users, sessions, and tasks with clear keys.",
      "",
      "## Write the migration",
      "Add an idempotent migration that preserves existing data.",
    ].join("\n"),
    "Build",
  );
  assert.equal(result.fallback, false);
  assert.equal(result.diagnostic, undefined);
  assert.equal(result.units.length, 2);
  assert.deepEqual(result.units.map((u) => u.ordinal), [0, 1]);
  assert.equal(result.units[0]?.title, "Design the schema");
  assert.equal(result.units[1]?.title, "Write the migration");
  assert.ok(String(result.units[0]?.body).includes("Draft tables"));
  assert.deepEqual(result.units[0]?.dependsOnOrdinals, []);
});

void test("decomposition: list items become one deliverable each", () => {
  const result = decomposeStageInstructions(
    "- Validate the input format\n- Reject oversized payloads\n- Return a structured error",
    "Harden",
  );
  assert.equal(result.fallback, false);
  assert.equal(result.units.length, 3);
  assert.deepEqual(result.units.map((u) => u.title), ["Validate the input format", "Reject oversized payloads", "Return a structured error"]);
  assert.deepEqual(result.units.map((u) => u.ordinal), [0, 1, 2]);
});

void test("decomposition: stray short paragraphs merge into neighbours", () => {
  const result = decomposeStageInstructions(
    "ok\n\nImplement the retry path with bounded backoff so failures recover cleanly.",
    "Resilience",
  );
  assert.equal(result.fallback, false);
  assert.equal(result.units.length, 1, "a stray fragment must not become its own task");
  assert.ok(String(result.units[0]?.body).includes("ok"));
  assert.ok(String(result.units[0]?.body).includes("retry path"));
});

void test("decomposition: empty instructions produce one fallback deliverable with a diagnostic", () => {
  const result = decomposeStageInstructions("", "Mystery");
  assert.equal(result.fallback, true);
  assert.equal(result.units.length, 1);
  assert.equal(result.units[0]?.title, "Mystery");
  assert.ok(result.diagnostic?.includes("Mystery"), "the diagnostic must name the stage");
});

void test("decomposition: undefined instructions behave like empty instructions", () => {
  const result = decomposeStageInstructions(undefined, "NoInstr");
  assert.equal(result.fallback, true);
  assert.equal(result.units.length, 1);
  assert.ok(result.diagnostic !== undefined);
});

void test("decomposition: whitespace-only instructions fall back, never return zero units", () => {
  const result = decomposeStageInstructions("   \n\n  ", "Blank");
  assert.equal(result.fallback, true);
  assert.ok(result.units.length >= 1);
  assert.ok(result.diagnostic !== undefined);
});

void test("decomposition: overflow beyond the cap is consolidated with a diagnostic", () => {
  const items = Array.from({ length: 25 }, (_, i) => `- Item number ${i} with enough text to matter`);
  const result = decomposeStageInstructions(items.join("\n"), "Many");
  assert.equal(result.fallback, false);
  assert.ok(result.units.length <= 20, `expected at most 20 deliverables, got ${String(result.units.length)}`);
  assert.equal(result.units.length, 20);
  assert.ok(result.diagnostic?.includes("consolidated"), "the consolidation must be diagnosed");
  const last = result.units[result.units.length - 1];
  assert.ok(last !== undefined);
  assert.ok(String(last.body).includes("Item number 24"), "the overflow must be preserved in the consolidated unit");
  assert.deepEqual(result.units.map((u) => u.ordinal), Array.from({ length: 20 }, (_, i) => i));
});

// ——— hierarchical decomposition: numbered deliverables (#75) ————————————

void test("hierarchical: intro prose, numbered deliverables, and requirement bullets produce one task per deliverable", () => {
  const instructions = [
    "Analyze the current project and perform a focused initial assessment.",
    "",
    "Break your findings into exactly three independent, actionable deliverables:",
    "",
    "1. **Project Structure Analysis:** Identify the main modules, entry points, responsibilities, and important dependencies.",
    "2. **Quality Baseline:** Inspect the existing test, lint, and typecheck setup. Run relevant checks and report their actual results.",
    "3. **Architecture Assessment:** Summarize the architecture, identify concrete technical risks, and explain their potential impact.",
    "",
    "Requirements:",
    "- Each deliverable must be independently actionable and suitable for tracking as a separate Backlog task.",
    "- Use clear, concise task titles and detailed descriptions.",
    "- Do not modify application source code.",
    "",
    "Conclude with a summary of verified facts.",
  ].join("\n");
  const result = decomposeStageInstructions(instructions, "analysis");
  assert.equal(result.fallback, false);
  // One task per top-level numbered deliverable — the prose paragraphs, the
  // requirement bullets, and the concluding line never become tasks.
  assert.equal(result.units.length, 3, "exactly three tasks for three top-level deliverables");
  assert.deepEqual(result.units.map((u) => u.ordinal), [0, 1, 2]);
  assert.deepEqual(result.units.map((u) => u.title), [
    "Project Structure Analysis",
    "Quality Baseline",
    "Architecture Assessment",
  ]);
  // The original Markdown structure stays inside each task body.
  assert.ok(String(result.units[0]?.body).startsWith("1. **Project Structure Analysis:**"));
  assert.ok(String(result.units[2]?.body).startsWith("3. **Architecture Assessment:**"));
  // Surrounding content is preserved (in the stage task description), never
  // silently discarded — and the diagnostic says so.
  assert.ok(
    result.diagnostic?.includes("preserved in the stage task description"),
    "the diagnostic must record where the surrounding content lives",
  );
});

void test("hierarchical: variable deliverable counts produce matching unit counts", () => {
  // The count always follows the actual top-level deliverable count — never a
  // hardcoded limit.
  for (const count of [1, 2, 3, 5]) {
    const lines = ["Prepare the following deliverables:"];
    for (let i = 0; i < count; i += 1) {
      lines.push(`${i + 1}. Deliverable number ${i + 1} with enough detail to matter`);
    }
    const result = decomposeStageInstructions(lines.join("\n"), "Varied");
    assert.equal(result.fallback, false);
    assert.equal(result.units.length, count, `${count} deliverables must produce ${count} tasks`);
    assert.deepEqual(result.units.map((u) => u.ordinal), Array.from({ length: count }, (_, i) => i));
    for (const [index, unit] of result.units.entries()) {
      assert.equal(unit.title, `Deliverable number ${index + 1} with enough detail to matter`);
    }
  }
});

void test("hierarchical: nested markdown stays inside its deliverable — no splitting, no content loss", () => {
  const instructions = [
    "Produce one comprehensive deliverable:",
    "",
    "1. **Comprehensive Assessment**",
    "   Summarize the findings across the codebase.",
    "",
    "   ## Evidence",
    "   - The test suite covers 80% of modules.",
    "   - Lint reports 3 warnings.",
    "",
    "   1. First acceptance step",
    "   2. Second acceptance step",
    "",
    "   ```text",
    "   acceptance criteria: all checks green",
    "   ```",
    "",
    "   yaml-like metadata follows:",
    "   risk: coupling between modules",
  ].join("\n");
  const result = decomposeStageInstructions(instructions, "Assess");
  assert.equal(result.fallback, false);
  // Nested bullets, nested numbered lists, headings, code blocks, acceptance
  // criteria, and metadata all remain inside the one deliverable.
  assert.equal(result.units.length, 1, "nested content never creates additional tasks");
  assert.equal(result.units[0]?.title, "Comprehensive Assessment");
  const body = String(result.units[0]?.body);
  assert.ok(body.includes("Summarize the findings across the codebase"));
  assert.ok(body.includes("## Evidence"));
  assert.ok(body.includes("The test suite covers 80% of modules"));
  assert.ok(body.includes("1. First acceptance step"));
  assert.ok(body.includes("acceptance criteria: all checks green"));
  assert.ok(body.includes("risk: coupling between modules"));
});

void test("hierarchical: legacy task lists without top-level numbered items keep flat decomposition", () => {
  // Backward compatibility (#66): with no column-0 numbered item, the legacy
  // parser applies — bullet task lists still decompose per item.
  const result = decomposeStageInstructions(
    "- Validate the input format\n- Reject oversized payloads\n- Return a structured error",
    "Harden",
  );
  assert.equal(result.fallback, false);
  assert.equal(result.units.length, 3);
  assert.deepEqual(result.units.map((u) => u.title), [
    "Validate the input format",
    "Reject oversized payloads",
    "Return a structured error",
  ]);
});

void test("hierarchical: only column-0 numbered items trigger hierarchical mode", () => {
  // Indented numbered items never trigger hierarchical mode: flat (legacy)
  // behavior applies, so nested lists inside a section stay list units.
  const result = decomposeStageInstructions("## Checklist\n   1. First sub-step\n   2. Second sub-step", "Check");
  assert.equal(result.fallback, false);
  assert.equal(result.units.length, 3, "legacy flat decomposition unchanged for indented items");
  assert.equal(result.units[0]?.title, "Checklist");
});

void test("hierarchical: overflow beyond the cap is consolidated with a diagnostic", () => {
  const lines = Array.from({ length: 25 }, (_, i) => `${i + 1}. Item number ${i} with enough text to matter`);
  const result = decomposeStageInstructions(lines.join("\n"), "Many");
  assert.equal(result.fallback, false);
  assert.equal(result.units.length, 20, "the cap applies to hierarchical mode too");
  assert.ok(result.diagnostic?.includes("consolidated"), "the consolidation must be diagnosed");
  assert.ok(String(result.units[19]?.body).includes("Item number 24"), "overflow content is preserved");
});

// ——— integration: deliverables created with the stage —————————————————

void test("integration: a structured stage decomposes into ordered deliverables linked to execution and stage, remaining in BACKLOG on a successful run", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      {
        id: "st_d",
        name: "Ship",
        instructions: "# Plan the release\nCut a release candidate and verify the changelog.\n\n## Run the checks\nExecute lint, typecheck, and the full test suite.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "shipped");

    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, true);

    const anchorTaskId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorTaskId);

    const rows = decompositionRows(h.db, execution.id, 0);
    assert.equal(rows.length, 2, "one deliverable per heading");
    assert.deepEqual(rows.map((r) => Number(r.ordinal)), [0, 1]);

    for (const [index, row] of rows.entries()) {
      const taskId = String(row.task_id);
      assert.notEqual(taskId, anchorTaskId, "deliverables are tasks distinct from the anchor");
      const task = h.db.prepare("SELECT status, title, description FROM tasks WHERE id = ?").get(taskId) as
        | { status: string; title: string; description: string }
        | undefined;
      assert.ok(task);
      // Issue #75: completing the stage does not complete its deliverables —
      // they are tracked follow-up work and stay in their initial state.
      assert.equal(task.status, "BACKLOG", "deliverables stay BACKLOG after the stage completes (#75)");
      assert.equal(String(row.title), task.title);
      assert.ok(String(row.dependencies).startsWith("["), "dependencies stored as a JSON array");
      assert.equal(Number(row.fallback), 0);

      const meta = taskMeta(h.db, taskId);
      assert.equal(meta.workflowDeliverable, true);
      assert.equal(meta.workflowStageTaskId, anchorTaskId);
      assert.equal(meta.decompositionOrdinal, index);
      assert.equal(meta.workflowExecutionId, execution.id);
      assert.equal(meta.workflowStageName, "Ship");
      assert.equal(meta.workflowName, "Decompose Workflow");
    }
  } finally {
    h.close();
  }
});

void test("integration: retrying a stage creates zero duplicate deliverables", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_r1", name: "First", instructions: "# Prepare\nGather the inputs and prepare the working copy.\n\n## Build\nCompile the artifact and verify it runs." },
      { id: "st_r2", name: "Second", instructions: "# Deploy\nPublish the artifact to the target environment." },
    ]);
    const execution = createExecution(h.db, workflow);
    const failing = new MockOpenCodeAdapter((input) => {
      const index = workflow.stages.findIndex((stage) => stage.name === input.title.split(": ")[1]);
      if (index === 1) throw new Error("stage 1 exploded");
      return `output-${index}`;
    });
    const first = await executeWorkflowSequentially(h.db, h.store, failing, execution.id, workflow, h.coordinator);
    assert.equal(first.success, false, "the seeded run must fail");

    const before = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_decomposition_tasks WHERE execution_id = ?")
      .get(execution.id) as { c: number };
    assert.ok(Number(before.c) >= 1, "the first run must have created deliverables");

    const retried = new MockOpenCodeAdapter(() => "retry-output");
    const retryResult = await retryStage(h.db, h.store, retried, execution.id, 1, workflow, h.coordinator);
    assert.equal(retryResult.success, true, "the retry must succeed");

    const after = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_decomposition_tasks WHERE execution_id = ?")
      .get(execution.id) as { c: number };
    assert.equal(Number(after.c), Number(before.c), "a retried stage must not duplicate deliverables");

    // The anchor task of the retried stage is also reused, not duplicated.
    const stageTaskCount = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_stage_tasks WHERE execution_id = ?")
      .get(execution.id) as { c: number };
    assert.equal(Number(stageTaskCount.c), 2, "one anchor mapping per stage");
  } finally {
    h.close();
  }
});

void test("integration: an instruction-less stage creates one fallback deliverable and publishes a diagnostic event", async () => {
  const h = setup();
  try {
    const captured: EventEnvelope[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.eventType === "workflow.decomposition") captured.push(event);
    });
    try {
      const workflow = makeWorkflow(h.db, [{ id: "st_fb", name: "Silent", instructions: "" }]);
      const execution = createExecution(h.db, workflow);
      const adapter = new MockOpenCodeAdapter(() => "fallback output");

      const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
      assert.equal(result.success, true);

      const rows = decompositionRows(h.db, execution.id, 0);
      assert.equal(rows.length, 1, "exactly one fallback deliverable");
      assert.equal(Number(rows[0]?.fallback), 1);

      assert.equal(captured.length, 1, "the decomposition diagnostic must be published, never silent");
      const payload = asJsonObject(captured[0]?.payload ?? {}, "decomposition event payload");
      assert.equal(payload.fallback, true);
      assert.equal(payload.stageIndex, 0);
      assert.equal(payload.stageName, "Silent");
      assert.ok(String(payload.diagnostic).includes("Silent"));
    } finally {
      unsubscribe();
    }
  } finally {
    h.close();
  }
});

// ——— migration safety ————————————————————————————————————————————————

void test("migration: createExecutionTables is idempotent on an existing database", () => {
  const h = setup();
  try {
    // Re-running the migration on a populated database must be a no-op.
    createExecutionTables(h.db);
    createExecutionTables(h.db);
    const tables = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_decomposition_tasks'")
      .get() as { name: string } | undefined;
    assert.ok(tables, "the decomposition table must exist");
    const uniqueIndex = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_decomposition_tasks_unique'")
      .get() as { name: string } | undefined;
    assert.ok(uniqueIndex, "the unique index must exist");
    const anchorUnique = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stage_tasks_unique'")
      .get() as { name: string } | undefined;
    assert.ok(anchorUnique, "the anchor unique index must exist when no duplicates are present");
  } finally {
    h.close();
  }
});

void test("migration: pre-existing duplicate mappings are preserved and the unique index is skipped", () => {
  const h = setup();
  try {
    // Simulate a legacy database: drop the unique index, insert duplicates,
    // then re-run the migration. Data must survive and startup must not throw.
    h.db.exec("DROP INDEX IF EXISTS idx_stage_tasks_unique");
    const now = Date.now();
    const workflow = createWorkflow(h.db, {
      id: "wf_dup",
      name: "Dup Workflow",
      description: "",
      stages: [{ id: "st_dup", name: "Dup", description: "", instructions: "dup", agentAssignments: ["agent-a"], order: 0 }],
    });
    const execution = createExecution(h.db, workflow);
    for (const suffix of ["a", "b"]) {
      h.db
        .prepare(
          `INSERT INTO workflow_stage_tasks (id, execution_id, stage_index, task_id, title, created_at)
           VALUES (?, ?, 0, ?, ?, ?)`,
        )
        .run(`wst_dup_${suffix}`, execution.id, `task_dup_${suffix}`, "dup", now);
    }

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (message?: unknown) => {
      errors.push(String(message));
    };
    try {
      createExecutionTables(h.db);
    } finally {
      console.error = originalError;
    }

    const count = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_stage_tasks WHERE execution_id = ? AND stage_index = 0")
      .get(execution.id) as { c: number };
    assert.equal(Number(count.c), 2, "duplicate rows must be preserved, never destroyed");
    const index = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stage_tasks_unique'")
      .get() as { name: string } | undefined;
    assert.equal(index, undefined, "the unique index must be skipped while duplicates exist");
    assert.ok(errors.some((e) => e.includes("duplicate workflow_stage_tasks")), "the skip must be diagnosed");

    // Once the duplicates are gone, the next startup heals the constraint.
    h.db.prepare("DELETE FROM workflow_stage_tasks WHERE id = ?").run("wst_dup_b");
    createExecutionTables(h.db);
    const healed = h.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_stage_tasks_unique'")
      .get() as { name: string } | undefined;
    assert.ok(healed, "the unique index must be created once duplicates are removed");
  } finally {
    h.close();
  }
});

void test("migration: the decomposition unique constraint rejects duplicate (execution, stage, task) rows", () => {
  const h = setup();
  try {
    const workflow = createWorkflow(h.db, {
      id: "wf_uq",
      name: "Uq Workflow",
      description: "",
      stages: [{ id: "st_uq", name: "Uq", description: "", instructions: "uq", agentAssignments: ["agent-a"], order: 0 }],
    });
    const execution = createExecution(h.db, workflow);
    const now = Date.now();
    const insert = h.db.prepare(
      `INSERT INTO workflow_decomposition_tasks (id, execution_id, stage_index, task_id, ordinal, title, dependencies, fallback, created_at)
       VALUES (?, ?, 0, ?, 0, 't', '[]', 0, ?)`,
    );
    insert.run("wdt_uq_1", execution.id, "task_uq", now);
    assert.throws(() => insert.run("wdt_uq_2", execution.id, "task_uq", now), /UNIQUE|constraint/i);
  } finally {
    h.close();
  }
});