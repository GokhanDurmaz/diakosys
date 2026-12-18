import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "../src/sql-row.ts";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { createWorkflowsTable, createExecutionTables, createWorkflow, createExecution } from "../src/workflow.ts";
import { executeWorkflowSequentially, retryStage, recoverWorkflowExecutions } from "../src/workflow-sequential-executor.ts";
import { EXECUTION_LEASE_TTL_MS } from "../src/execution-lease.ts";
import { getWorkflowStageTaskId } from "../src/workflow-execution.ts";
import { executeTask } from "../src/runner.ts";
import {
  syncDeliverablesStageStarted,
  syncDeliverablesStageCompleted,
  syncDeliverablesStageFailed,
  syncDeliverablesRetryRewound,
} from "../src/workflow-lifecycle-sync.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { eventBus } from "../src/events.ts";
import type { EventEnvelope } from "../src/events.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";
import { coordinatorAuth, asJsonObject } from "./helpers.ts";

/**
 * Issue #69 acceptance scenarios, exercised through the real executor, the
 * real TaskStore and a real SQLite file — not isolated helpers.
 *
 * All scenarios are exercisable on this branch now that PRs #72 (#67 lifecycle
 * sync) and #73 (#68 task activity) are merged into main:
 *   A  decomposition → ordered deliverables starting in Backlog
 *   B  stage lifecycle vs deliverable lifecycle: stage completion never
 *      completes deliverables (#75); real execution walks the corridor
 *   C  stage failure blocks deliverables; retry rewinds them
 *   E  retry/idempotency: zero duplicates, restart-stable, terminal no-op
 *   F  multi-stage sequential execution + honest engine limits
 *   H  persistence across restart + abandoned-execution recovery
 *   I  manual-move conflicts are diagnosed (workflow.sync) and left alone
 * Scenarios D (Backlog view of failed deliverables) and G (task activity in
 * Monitor) are frontend scenarios covered in
 * frontend/e2e/workflow-sync-scenarios.spec.ts.
 */

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: CoordinatorAuthority;
  closeAndReopen(): void;
  dispose(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-sync-"));
  const dbPath = path.join(dir, "sync.db");
  const db = openDatabase(dbPath);
  createWorkflowsTable(db);
  createExecutionTables(db);
  const harness: Harness = {
    db,
    store: new TaskStore(db),
    coordinator: coordinatorAuth(db),
    closeAndReopen() {
      closeDatabase(harness.db);
      harness.db = openDatabase(dbPath);
      harness.store = new TaskStore(harness.db);
      harness.coordinator = coordinatorAuth(harness.db);
    },
    dispose() {
      closeDatabase(harness.db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

interface StageSpec {
  id: string;
  name: string;
  instructions?: string;
  agentAssignments?: string[];
  conditions?: Record<string, unknown>;
}

function makeWorkflow(db: DatabaseSync, id: string, name: string, stages: StageSpec[]) {
  return createWorkflow(db, {
    id,
    name,
    description: "",
    stages: stages.map((s, index) => ({
      id: s.id,
      name: s.name,
      description: "",
      instructions: s.instructions ?? `run ${s.name}`,
      agentAssignments: s.agentAssignments ?? ["agent-a"],
      conditions: s.conditions,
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

function decompositionCount(db: DatabaseSync, executionId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM workflow_decomposition_tasks WHERE execution_id = ?")
    .get(executionId) as { c: number };
  return Number(row.c);
}

function taskMeta(db: DatabaseSync, taskId: string): Record<string, unknown> {
  const row = db.prepare("SELECT execution_metadata FROM tasks WHERE id = ?").get(taskId) as
    | { execution_metadata: string | null }
    | undefined;
  assert.ok(row, `task ${taskId} must exist`);
  return asJsonObject(JSON.parse(String(row.execution_metadata ?? "{}")), "task execution_metadata");
}

function taskStatus(db: DatabaseSync, taskId: string): string {
  const row = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as
    | { status: string }
    | undefined;
  assert.ok(row, `task ${taskId} must exist`);
  return String(row.status);
}

/** Everything Issue #69 scenarios H cares about, captured for deep comparison. */
function captureState(db: DatabaseSync, executionId: string): Record<string, unknown> {
  return {
    execution: db
      .prepare("SELECT status, current_stage, total_stages, completed_at FROM workflow_executions WHERE id = ?")
      .get(executionId),
    stages: db
      .prepare("SELECT stage_index, status, output FROM execution_stages WHERE execution_id = ? ORDER BY stage_index")
      .all(executionId),
    anchors: db
      .prepare("SELECT stage_index, task_id FROM workflow_stage_tasks WHERE execution_id = ? ORDER BY stage_index")
      .all(executionId),
    tasks: db.prepare("SELECT id, status, execution_metadata FROM tasks ORDER BY id").all(),
    decomposition: db
      .prepare(
        "SELECT stage_index, ordinal, task_id, title, fallback FROM workflow_decomposition_tasks WHERE execution_id = ? ORDER BY stage_index, ordinal",
      )
      .all(executionId),
  };
}

// ——— Scenario A: decomposition → Backlog ——————————————————————————————

void test("A: every stage decomposes into ordered deliverables linked to execution and stage, starting from Backlog", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_a", "Sync A Workflow", [
      {
        id: "st_a1",
        name: "Plan",
        instructions: "# Define the schema\nDraft tables for users and sessions.\n\n## Write the migration\nAdd an idempotent migration.",
      },
      {
        id: "st_a2",
        name: "Build",
        instructions: "# Implement the feature\nWire the tables into the app.\n\n## Verify the build\nRun typecheck and lint.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "stage output");
    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, true);

    for (const stageIndex of [0, 1]) {
      const stage = workflow.stages[stageIndex];
      assert.ok(stage);
      const anchorTaskId = getWorkflowStageTaskId(h.db, execution.id, stageIndex);
      assert.ok(anchorTaskId);

      const rows = decompositionRows(h.db, execution.id, stageIndex);
      assert.equal(rows.length, 2, `stage ${String(stageIndex)} must decompose into two deliverables`);
      assert.deepEqual(rows.map((r) => Number(r.ordinal)), [0, 1]);

      for (const [ordinal, row] of rows.entries()) {
        const taskId = String(row.task_id);
        assert.notEqual(taskId, anchorTaskId, "deliverables are tasks distinct from the anchor");
        // Decomposition places every deliverable in BACKLOG; since #75 the
        // stage lifecycle never moves them — they stay BACKLOG until something
        // actually executes them.
        assert.equal(taskStatus(h.db, taskId), "BACKLOG", "deliverables stay in their initial Backlog state");
        assert.equal(String(row.title), String((h.db.prepare("SELECT title FROM tasks WHERE id = ?").get(taskId) as { title: string }).title));

        const meta = taskMeta(h.db, taskId);
        assert.equal(meta.workflowDeliverable, true);
        assert.equal(meta.workflowExecutionId, execution.id);
        assert.equal(meta.workflowStageIndex, stageIndex);
        assert.equal(meta.workflowStageName, stage.name);
        assert.equal(meta.workflowName, workflow.name);
        assert.equal(meta.workflowStageTaskId, anchorTaskId);
        assert.equal(meta.decompositionOrdinal, ordinal);
      }
    }
  } finally {
    h.dispose();
  }
});

void test("A: after success the anchors are DONE while deliverables stay BACKLOG (stage completion never completes them)", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_a2", "Sync A2 Workflow", [
      {
        id: "st_a21",
        name: "Plan",
        instructions: "# Define the schema\nDraft tables.\n\n## Write the migration\nAdd migration.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "done");
    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, true);

    // Issue #75: the executor runs the stage anchors, and the deliverables —
    // tracked follow-up work — stay in their initial BACKLOG state. They are
    // never completed merely because the stage that identified them completed.
    const anchorTaskId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorTaskId);
    assert.equal(taskStatus(h.db, anchorTaskId), "DONE");

    const rows = decompositionRows(h.db, execution.id, 0);
    assert.ok(rows.length >= 1);
    for (const row of rows) {
      assert.equal(taskStatus(h.db, String(row.task_id)), "BACKLOG", "deliverables stay BACKLOG");
    }

    const execRow = h.db.prepare("SELECT status FROM workflow_executions WHERE id = ?").get(execution.id) as
      | { status: string }
      | undefined;
    assert.equal(execRow?.status, "completed");

    const taskCount = h.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number };
    assert.equal(Number(taskCount.c), 1 + rows.length, "one anchor plus its deliverables, nothing else");
  } finally {
    h.dispose();
  }
});

// ——— Scenario E: retry / idempotency ————————————————————————————————————

void test("E: retrying a failed stage after a restart creates zero duplicate deliverables", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_e", "Sync E Workflow", [
      {
        id: "st_e1",
        name: "First",
        instructions: "# Prepare\nGather inputs.\n\n## Build\nCompile the artifact.",
      },
      {
        id: "st_e2",
        name: "Second",
        instructions: "# Deploy\nPublish the artifact.\n\n## Verify\nCheck the deployment.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const failing = new MockOpenCodeAdapter((input) => {
      const stageName = input.title.split(": ")[1];
      if (stageName === workflow.stages[1]?.name) throw new Error("stage 1 exploded");
      return `output-${stageName}`;
    });
    const first = await executeWorkflowSequentially(h.db, h.store, failing, execution.id, workflow, h.coordinator);
    assert.equal(first.success, false, "the seeded run must fail");

    // Both stages decomposed before the failure: 2 units each. Decomposition
    // happens before the adapter prompt, so the failed stage already owns its
    // deliverables.
    const before = decompositionCount(h.db, execution.id);
    assert.equal(before, 4);

    // Simulate a process restart: the database is the only surviving state.
    h.closeAndReopen();

    const retried = new MockOpenCodeAdapter(() => "retry-output");
    const retry = await retryStage(h.db, h.store, retried, execution.id, 1, workflow, h.coordinator);
    assert.equal(retry.success, true, "the retry must succeed");
    assert.equal(retry.started, true, "the retry must actually run");

    assert.equal(
      decompositionCount(h.db, execution.id),
      before,
      "a retried stage must not duplicate deliverables, even across a restart",
    );
    const anchors = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_stage_tasks WHERE execution_id = ?")
      .get(execution.id) as { c: number };
    assert.equal(Number(anchors.c), 2, "one anchor mapping per stage, reused not duplicated");

    const execRow = h.db.prepare("SELECT status FROM workflow_executions WHERE id = ?").get(execution.id) as
      | { status: string }
      | undefined;
    assert.equal(execRow?.status, "completed");
  } finally {
    h.dispose();
  }
});

void test("E: re-executing a completed execution is rejected and the state stays stable", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_e2", "Sync E2 Workflow", [
      {
        id: "st_e21",
        name: "Only",
        instructions: "# Do the thing\nWrite the code.\n\n## Check it\nRun the tests.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const first = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "fine"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(first.success, true);

    const snapshot = captureState(h.db, execution.id);

    const second = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "again"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(second.success, false);
    assert.match(String(second.error), /cannot be resumed/);

    assert.deepEqual(captureState(h.db, execution.id), snapshot, "a terminal execution must not change");
  } finally {
    h.dispose();
  }
});

// ——— Scenario F: multi-stage sequential execution ———————————————————————

void test("F: three stages run strictly sequentially with prior output carried forward", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_f", "Sync F Workflow", [
      { id: "st_f1", name: "Plan", instructions: "# Plan\nSketch the design." },
      { id: "st_f2", name: "Build", instructions: "# Build\nCompile the artifact." },
      { id: "st_f3", name: "Ship", instructions: "# Ship\nPublish the release." },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter((input) => `output-${input.title.split(": ")[1]}`);

    const captured: { eventType: string; stageIndex: number }[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.eventType === "workflow.stage.started" || event.eventType === "workflow.stage.completed") {
        const payload = asJsonObject(event.payload ?? {}, "stage event payload");
        captured.push({ eventType: event.eventType, stageIndex: Number(payload.stageIndex) });
      }
    });
    let result: { success: boolean; error?: string } | undefined;
    try {
      result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    } finally {
      unsubscribe();
    }
    assert.equal(result?.success, true);

    // One adapter call per stage, in configured order — never parallel.
    assert.equal(adapter.calls.length, 3);
    assert.deepEqual(
      adapter.calls.map((call) => call.title),
      ["Sync F Workflow: Plan", "Sync F Workflow: Build", "Sync F Workflow: Ship"],
    );

    // Later stages carry the previous stage's persisted output in an explicit
    // untrusted-data block, so the chain is observable, not implicit.
    assert.ok(String(adapter.calls[1]?.description).includes("BEGIN PREVIOUS STAGE OUTPUT"));
    assert.ok(String(adapter.calls[1]?.description).includes("output-Plan"));
    assert.ok(String(adapter.calls[2]?.description).includes("output-Build"));

    // Persisted stage rows: every stage success, execution completed.
    const stageRows = h.db
      .prepare("SELECT stage_index, status FROM execution_stages WHERE execution_id = ? ORDER BY stage_index")
      .all(execution.id) as { stage_index: number; status: string }[];
    assert.deepEqual(
      stageRows.map((row) => [Number(row.stage_index), row.status]),
      [
        [0, "success"],
        [1, "success"],
        [2, "success"],
      ],
    );
    const execRow = h.db
      .prepare("SELECT status, current_stage, total_stages FROM workflow_executions WHERE id = ?")
      .get(execution.id) as { status: string; current_stage: number; total_stages: number } | undefined;
    assert.equal(execRow?.status, "completed");
    assert.equal(Number(execRow?.current_stage), 3);
    assert.equal(Number(execRow?.total_stages), 3);

    // Events prove strict sequencing: each stage completes before the next
    // starts. This is the engine's sequential-only capability, documented
    // honestly for Issue #69 — parallel stages are not supported.
    assert.deepEqual(captured, [
      { eventType: "workflow.stage.started", stageIndex: 0 },
      { eventType: "workflow.stage.completed", stageIndex: 0 },
      { eventType: "workflow.stage.started", stageIndex: 1 },
      { eventType: "workflow.stage.completed", stageIndex: 1 },
      { eventType: "workflow.stage.started", stageIndex: 2 },
      { eventType: "workflow.stage.completed", stageIndex: 2 },
    ]);
  } finally {
    h.dispose();
  }
});

void test("F: engine limits — only the first agent assignment runs and conditions are never evaluated", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_f2", "Sync F2 Workflow", [
      {
        id: "st_f21",
        name: "Solo",
        instructions: "# Do it\nRun the work.",
        agentAssignments: ["agent-a", "agent-b", "agent-c"],
        conditions: { enabled: false, mode: "parallel" },
      },
      {
        id: "st_f22",
        name: "Follow",
        instructions: "# Then\nRun the follow-up.",
        agentAssignments: ["agent-b"],
        conditions: { retry: 3 },
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "ok");
    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, true, "conditions must not block or alter execution");

    // Engine limit (documented for Issue #69): the executor dispatches only
    // agentAssignments[0]; later assignments are stored but never used.
    assert.deepEqual(adapter.calls.map((call) => call.agent), ["agent-a", "agent-b"]);

    // Engine limit: conditions are persisted verbatim and never evaluated —
    // the run above succeeded despite enabled:false and a bogus retry count.
    for (const stage of workflow.stages) {
      const row = h.db.prepare("SELECT conditions FROM workflow_stages WHERE id = ?").get(stage.id) as
        | { conditions: string }
        | undefined;
      assert.ok(row);
      assert.deepEqual(asJsonObject(JSON.parse(String(row.conditions)), "stored conditions"), stage.conditions ?? {});
    }
  } finally {
    h.dispose();
  }
});

// ——— Scenario H: persistence and recovery ——————————————————————————————

void test("H: a completed execution and its backlog state survive close and reopen", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_h", "Sync H Workflow", [
      {
        id: "st_h1",
        name: "Plan",
        instructions: "# Define the schema\nDraft tables.\n\n## Write the migration\nAdd migration.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const result = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "persisted"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(result.success, true);

    const before = captureState(h.db, execution.id);

    // Restart: close the database and reopen the same file.
    h.closeAndReopen();

    assert.deepEqual(captureState(h.db, execution.id), before, "execution, stage, task and decomposition rows must persist");

    // Meaningful invariants after restart: anchor DONE, deliverables still in
    // their initial BACKLOG state (#75), links intact on the task rows.
    const anchorTaskId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorTaskId);
    assert.equal(taskStatus(h.db, anchorTaskId), "DONE");
    const rows = decompositionRows(h.db, execution.id, 0);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      const taskId = String(row.task_id);
      assert.equal(taskStatus(h.db, taskId), "BACKLOG", "deliverables persist in their initial state");
      const meta = taskMeta(h.db, taskId);
      assert.equal(meta.workflowExecutionId, execution.id);
      assert.equal(meta.workflowDeliverable, true);
    }
  } finally {
    h.dispose();
  }
});

void test("H: an abandoned ownerless running execution is recovered to failed with an event", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_h2", "Sync H2 Workflow", [
      { id: "st_h21", name: "Stuck", instructions: "stuck" },
    ]);
    const now = Date.now();
    // Ownerless running row, last activity a full lease TTL in the past:
    // exactly the crashed-executor shape the recovery service exists for.
    h.db
      .prepare(
        `INSERT INTO workflow_executions
           (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts)
         VALUES (?, ?, 'running', 0, 1, ?, NULL, 0, NULL, 0)`,
      )
      .run("exec_abandoned", workflow.id, now - 20 * 60_000);
    h.db
      .prepare(
        `INSERT INTO execution_stages
           (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error)
         VALUES (?, ?, 0, 'running', '[]', ?, NULL, NULL)`,
      )
      .run("es_abandoned_0", "exec_abandoned", now - 19 * 60_000);

    const captured: EventEnvelope[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.eventType === "workflow.failed") captured.push(event);
    });
    try {
      const report = recoverWorkflowExecutions(h.db, h.coordinator, EXECUTION_LEASE_TTL_MS);

      assert.equal(report.recovered, 1);
      assert.deepEqual(report.recoveredExecutionIds, ["exec_abandoned"]);

      const execRow = h.db
        .prepare("SELECT status, error FROM workflow_executions WHERE id = ?")
        .get("exec_abandoned") as { status: string; error: string | null } | undefined;
      assert.equal(execRow?.status, "failed");
      assert.equal(execRow?.error, "recovery: no active executor ownership");
      const stageRow = h.db.prepare("SELECT status FROM execution_stages WHERE id = ?").get("es_abandoned_0") as
        | { status: string }
        | undefined;
      assert.equal(stageRow?.status, "failed", "the running stage row must not stay running");

      assert.equal(captured.length, 1, "exactly one workflow.failed event per recovered execution");
      const payload = asJsonObject(captured[0]?.payload ?? {}, "recovery event payload");
      assert.equal(payload.reason, "recovery");
      assert.equal(payload.cause, "ownerless-abandoned");
    } finally {
      unsubscribe();
    }

    // Idempotent: the execution is no longer running, so a second pass is a no-op.
    const second = recoverWorkflowExecutions(h.db, h.coordinator, EXECUTION_LEASE_TTL_MS);
    assert.equal(second.recovered, 0);
  } finally {
    h.dispose();
  }
});

void test("H: a valid live lease and a fresh ownerless row are never recovered", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_h3", "Sync H3 Workflow", [
      { id: "st_h31", name: "Leased", instructions: "leased" },
    ]);
    const now = Date.now();
    // Case 1: owned execution whose lease is still valid in the future. Recovery
    // must never touch a live executor.
    h.db
      .prepare(
        `INSERT INTO workflow_executions
           (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts, executor_owner, executor_lease_expires_at)
         VALUES (?, ?, 'running', 0, 1, ?, NULL, ?, NULL, 0, 'executor-alive', ?)`,
      )
      .run("exec_leased", workflow.id, now - 60_000, now - 30_000, now + 5 * 60_000);
    // Case 2: ownerless execution whose last activity is inside the grace
    // window — the legitimate insert -> claim window. It must not be mistaken
    // for an abandoned execution.
    h.db
      .prepare(
        `INSERT INTO workflow_executions
           (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts)
         VALUES (?, ?, 'running', 0, 1, ?, NULL, ?, NULL, 0)`,
      )
      .run("exec_fresh", workflow.id, now - 1_000, now - 1_000);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, EXECUTION_LEASE_TTL_MS);

    assert.equal(report.recovered, 0, "neither execution may be recovered");
    assert.deepEqual(report.recoveredExecutionIds, []);
    assert.equal(report.skipped.length, 2);

    const leased = report.skipped.find((entry) => entry.executionId === "exec_leased");
    assert.ok(leased, "the leased execution must be reported as skipped");
    assert.equal(leased.cause, "active lease with valid owner");
    const fresh = report.skipped.find((entry) => entry.executionId === "exec_fresh");
    assert.ok(fresh, "the fresh ownerless execution must be reported as skipped");
    assert.equal(fresh.cause, "ownership-acquisition window still open");

    for (const id of ["exec_leased", "exec_fresh"]) {
      const row = h.db.prepare("SELECT status FROM workflow_executions WHERE id = ?").get(id) as
        | { status: string }
        | undefined;
      assert.equal(row?.status, "running", `${id} must stay running`);
    }
  } finally {
    h.dispose();
  }
});

// ——— Scenario B: stage lifecycle vs deliverable lifecycle (#75) ————————

interface TransitionRow {
  from_state: string | null;
  to_state: string | null;
  detail: string | null;
}

function transitionRows(db: DatabaseSync, taskId: string): TransitionRow[] {
  return db
    .prepare(
      "SELECT from_state, to_state, detail FROM task_events WHERE task_id = ? AND event_type = 'transition' AND to_state IS NOT NULL ORDER BY rowid",
    )
    .all(taskId) as unknown as TransitionRow[];
}

function allEventRows(db: DatabaseSync, taskId: string): TransitionRow[] {
  return db
    .prepare("SELECT from_state, to_state, detail FROM task_events WHERE task_id = ? ORDER BY rowid")
    .all(taskId) as unknown as TransitionRow[];
}

/** Hierarchical instructions: intro prose + three numbered deliverables. */
const THREE_DELIVERABLE_INSTRUCTIONS = [
  "Analyze the project and prepare the following deliverables.",
  "",
  "1. **Project Structure Analysis**",
  "   - Identify the main modules.",
  "   - Map important dependencies.",
  "2. **Quality Baseline**",
  "   - Run the test suite.",
  "   - Record existing warnings.",
  "3. **Architecture Assessment**",
  "   - Identify architectural risks.",
  "   - Document improvement opportunities.",
].join("\n");

void test("B: stage completion never completes deliverables — they stay BACKLOG", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_b", "Sync B Workflow", [
      { id: "st_b1", name: "Assess", instructions: THREE_DELIVERABLE_INSTRUCTIONS },
    ]);
    const execution = createExecution(h.db, workflow);
    const result = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "analysis complete"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(result.success, true, result.error);

    // Three top-level deliverables became exactly three tasks; the intro
    // prose and nested bullets never became tasks of their own.
    const rows = decompositionRows(h.db, execution.id, 0);
    assert.equal(rows.length, 3, "one task per top-level deliverable");
    assert.deepEqual(rows.map((r) => Number(r.ordinal)), [0, 1, 2]);
    const deliverableIds = rows.map((row) => String(row.task_id));

    for (const taskId of deliverableIds) {
      // Issue #75: completing the stage does not complete its deliverables.
      // They stay in their initial state — no transitions at all.
      assert.equal(taskStatus(h.db, taskId), "BACKLOG", "deliverables stay BACKLOG after stage completion");
      assert.deepEqual(transitionRows(h.db, taskId), [], "no deliverable transition was ever applied");
    }

    // The stage anchor itself completed through the established mechanism.
    const anchorId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorId);
    assert.equal(taskStatus(h.db, anchorId), "DONE");
    const execRow = h.db.prepare("SELECT status FROM workflow_executions WHERE id = ?").get(execution.id) as
      | { status: string }
      | undefined;
    assert.equal(execRow?.status, "completed");
  } finally {
    h.dispose();
  }
});

void test("B: duplicate and stale lifecycle events never regress task state", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_b2", "Sync B2 Workflow", [
      { id: "st_b21", name: "Only", instructions: "# Do it\nWrite the code.\n\n## Check it\nRun the tests." },
    ]);
    const execution = createExecution(h.db, workflow);
    const result = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "done"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(result.success, true);

    const rows = decompositionRows(h.db, execution.id, 0);
    assert.ok(rows.length >= 1);
    const deliverableIds = rows.map((row) => String(row.task_id));

    // Complete every deliverable through the established lifecycle (ready-ing,
    // claim, completion) — the state real execution produces.
    for (const id of deliverableIds) {
      h.store.transition(id, "READY", "ready-ing for execution");
      h.store.transition(id, "IN_PROGRESS", "claimed for execution");
      h.store.completeTask(id, "completed after real execution");
    }
    const before = deliverableIds.map((taskId) => taskStatus(h.db, taskId));
    assert.ok(before.every((status) => status === "DONE"));
    const eventsBefore = deliverableIds.map((taskId) => transitionRows(h.db, taskId).length);

    // A re-delivered completion, a stale stage-start, and a late failure must
    // all be no-ops on completed deliverables: nothing re-applies, no
    // transition duplicates, no state regresses.
    const completed = syncDeliverablesStageCompleted(h.db, execution.id, 0, "Only", workflow.name, "done again");
    assert.equal(completed.applied, 0, "a duplicate completion applies nothing");
    const started = syncDeliverablesStageStarted(h.db, execution.id, 0);
    assert.equal(started.applied, 0, "a stale stage-start event applies nothing beyond DONE");
    const failed = syncDeliverablesStageFailed(h.db, execution.id, 0, "Only", "late failure");
    assert.equal(failed.applied, 0, "a late failure never regresses a completed deliverable");
    const rewound = syncDeliverablesRetryRewound(h.db, execution.id, 0);
    assert.equal(rewound.applied, 0, "a late rewind never regresses a completed deliverable");

    assert.deepEqual(
      deliverableIds.map((taskId) => taskStatus(h.db, taskId)),
      before,
      "no state regression from repeated or stale events",
    );
    assert.deepEqual(
      deliverableIds.map((taskId) => transitionRows(h.db, taskId).length),
      eventsBefore,
      "no duplicate transition history from repeated or stale events",
    );
  } finally {
    h.dispose();
  }
});

void test("B: real execution of a deliverable progresses it through the established lifecycle", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_b3", "Sync B3 Workflow", [
      { id: "st_b31", name: "Assess", instructions: THREE_DELIVERABLE_INSTRUCTIONS },
    ]);
    const execution = createExecution(h.db, workflow);
    const result = await executeWorkflowSequentially(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "analysis complete"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(result.success, true, result.error);

    const rows = decompositionRows(h.db, execution.id, 0);
    assert.equal(rows.length, 3);
    const ids = rows.map((row) => String(row.task_id));
    const executedId = ids[0];
    assert.ok(executedId !== undefined, "the stage must decompose into deliverables");

    // The ready-ing step through the real transition API, then the actual
    // task execution mechanism claims and runs the deliverable.
    h.store.transition(executedId, "READY", "deliverable ready for execution");
    const outcome = await executeTask(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "deliverable output"),
      executedId,
      {
        directory: process.cwd(),
        coordinator: h.coordinator,
        taskLeaseTtlMs: 300_000,
        noHeartbeat: true,
        agent: "agent-a",
      },
    );
    if (outcome.state !== "VERIFYING") assert.fail(`expected VERIFYING, got ${outcome.state}`);
    assert.equal(outcome.output, "deliverable output");

    // The established completion mechanism closes the task under the lease the
    // runner still holds (the same path the stage anchor completion uses).
    const completed = h.store.recordVerdictHeld(
      executedId,
      { owner: outcome.lease.owner, execGen: outcome.lease.execGen },
      { completionNote: "deliverable completed after real execution" },
      "DONE",
      "deliverable completed after real execution",
    );
    assert.ok(completed, "completion under the held lease");
    assert.equal(taskStatus(h.db, executedId), "DONE");

    // Persisted event history: every corridor step is a real lifecycle event.
    assert.deepEqual(
      allEventRows(h.db, executedId).map((row) => [row.from_state, row.to_state]),
      [
        ["BACKLOG", "READY"],
        ["READY", "IN_PROGRESS"],
        ["IN_PROGRESS", "REVIEW"],
        ["REVIEW", "VERIFYING"],
        ["VERIFYING", "DONE"],
      ],
      "the deliverable advances only through real lifecycle events",
    );

    // The unexecuted deliverables stay in their initial state.
    for (const untouched of ids.slice(1)) {
      assert.equal(taskStatus(h.db, untouched), "BACKLOG");
    }
  } finally {
    h.dispose();
  }
});

// ——— Scenario C: failed deliverables, BLOCKED sync, retry rewind ——————

function failingAdapter(failingStageName: string, message: string): MockOpenCodeAdapter {
  return new MockOpenCodeAdapter((input) => {
    const stageName = input.title.split(": ")[1];
    if (stageName === failingStageName) throw new Error(message);
    return `output-${stageName ?? "unknown"}`;
  });
}

void test("C: a real stage failure blocks its deliverables with the reason in the event history", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_c", "Sync C Workflow", [
      { id: "st_c1", name: "First", instructions: "# Prepare\nGather inputs.\n\n## Build\nCompile the artifact." },
      { id: "st_c2", name: "Second", instructions: "# Deploy\nPublish the artifact.\n\n## Verify\nCheck the deployment." },
    ]);
    const execution = createExecution(h.db, workflow);
    const first = await executeWorkflowSequentially(
      h.db,
      h.store,
      failingAdapter("Second", "stage exploded on purpose"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(first.success, false, "the seeded run must fail");

    // The completed stage's deliverables stay BACKLOG (#75 — stage completion
    // never completes them); the failed stage's deliverables are blocked.
    for (const row of decompositionRows(h.db, execution.id, 0)) {
      assert.equal(taskStatus(h.db, String(row.task_id)), "BACKLOG");
    }
    const blockedRows = decompositionRows(h.db, execution.id, 1);
    assert.equal(blockedRows.length, 2, "the failed stage already owns its deliverables");
    for (const row of blockedRows) {
      const taskId = String(row.task_id);
      assert.equal(taskStatus(h.db, taskId), "BLOCKED", "a failed stage blocks its deliverables");
      // Since #75 the stage lifecycle never moves deliverables, so the failure
      // sync blocks them from their initial BACKLOG state.
      const last = transitionRows(h.db, taskId).at(-1);
      assert.equal(last?.from_state, "BACKLOG");
      assert.equal(last?.to_state, "BLOCKED");
      assert.match(
        String(last?.detail),
        /stage "Second" failed — stage exploded on purpose/,
        "the failure reason reaches the persisted event history",
      );
    }

    const execRow = h.db.prepare("SELECT status FROM workflow_executions WHERE id = ?").get(execution.id) as
      | { status: string }
      | undefined;
    assert.equal(execRow?.status, "failed", "the execution records the terminal failure");
  } finally {
    h.dispose();
  }
});

void test("C: retry rewinds blocked deliverables to BACKLOG; repeat events are idempotent", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_c2", "Sync C2 Workflow", [
      { id: "st_c21", name: "First", instructions: "# Prepare\nGather inputs.\n\n## Build\nCompile the artifact." },
      { id: "st_c22", name: "Second", instructions: "# Deploy\nPublish the artifact.\n\n## Verify\nCheck the deployment." },
    ]);
    const execution = createExecution(h.db, workflow);
    const first = await executeWorkflowSequentially(
      h.db,
      h.store,
      failingAdapter("Second", "stage exploded on purpose"),
      execution.id,
      workflow,
      h.coordinator,
    );
    assert.equal(first.success, false);

    // The real retry path: rewind, then re-execute with a healthy adapter.
    const retry = await retryStage(
      h.db,
      h.store,
      new MockOpenCodeAdapter(() => "retry-output"),
      execution.id,
      1,
      workflow,
      h.coordinator,
    );
    assert.equal(retry.success, true, "the retry must succeed");
    assert.equal(retry.started, true, "the retry must actually run");

    const blockedRows = decompositionRows(h.db, execution.id, 1);
    for (const row of blockedRows) {
      const taskId = String(row.task_id);
      const chain = transitionRows(h.db, taskId).map((event) => [event.from_state, event.to_state]);
      assert.ok(
        chain.some(([from, to]) => from === "BACKLOG" && to === "BLOCKED"),
        "the failure blocked the deliverable",
      );
      assert.ok(
        chain.some(([from, to]) => from === "BLOCKED" && to === "BACKLOG"),
        "the retry rewound the deliverable to BACKLOG",
      );
      // Issue #75: the retried stage completing does NOT complete the
      // deliverables — they stay BACKLOG until actually executed.
      assert.equal(chain.at(-1)?.[1], "BACKLOG", "the deliverable stays BACKLOG after the retry");
      assert.equal(chain.filter(([, to]) => to === "DONE").length, 0, "stage completion never completes deliverables");
    }
    assert.equal(decompositionCount(h.db, execution.id), 4, "retry creates zero duplicate deliverables");

    // Idempotency: repeat rewind and a late completion event on the rewound
    // deliverables change nothing — no duplicate transitions, no regression.
    const rewound1 = syncDeliverablesRetryRewound(h.db, execution.id, 1);
    assert.equal(rewound1.applied, 0, "a repeat rewind applies nothing beyond BACKLOG");
    const rewound2 = syncDeliverablesRetryRewound(h.db, execution.id, 1);
    assert.equal(rewound2.applied, 0, "a second repeat rewind applies nothing");
    const completed = syncDeliverablesStageCompleted(h.db, execution.id, 1, "Second", workflow.name, "late output");
    assert.equal(completed.applied, 0, "a late completion never completes rewound deliverables");
    for (const row of blockedRows) {
      assert.equal(taskStatus(h.db, String(row.task_id)), "BACKLOG", "repeat events never move the rewound deliverables");
    }
  } finally {
    h.dispose();
  }
});

// ——— Scenario I: manual-move conflict diagnostics ——————————————————————

void test("I: a manual move wins — the failure sync diagnoses the conflict and leaves the task alone", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_i", "Sync I Workflow", [
      {
        id: "st_i1",
        name: "Plan",
        instructions: "# Define the schema\nDraft tables.\n\n## Write the migration\nAdd migration.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const captured: EventEnvelope[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.eventType === "workflow.sync") captured.push(event);
    });

    let manualTaskId: string | undefined;
    const adapter = new MockOpenCodeAdapter(() => {
      // The adapter prompt runs after decomposition. Since #75 the
      // deliverables are in BACKLOG here (the stage lifecycle no longer moves
      // them); a manual walk to FAILED is a legal user drag that automation
      // did not place. The stage then fails for real.
      const rows = decompositionRows(h.db, execution.id, 0);
      const first = rows[0];
      if (first !== undefined && manualTaskId === undefined) {
        manualTaskId = String(first.task_id);
        h.store.transition(manualTaskId, "READY", "manual move");
        h.store.transition(manualTaskId, "IN_PROGRESS", "manual move");
        h.store.transition(manualTaskId, "FAILED", "manual user move to Failed");
      }
      throw new Error("stage exploded on purpose");
    });
    let result: { success: boolean } | undefined;
    try {
      result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    } finally {
      unsubscribe();
    }
    assert.equal(result?.success, false, "the stage must fail for the failure sync to run");
    assert.ok(manualTaskId, "the manual move must have been applied mid-execution");

    // The manually failed deliverable keeps the user's state — automation
    // never silently overwrites it.
    assert.equal(taskStatus(h.db, manualTaskId), "FAILED", "the manual move wins");
    const diagnostic = h.db
      .prepare(
        "SELECT from_state, to_state, detail FROM task_events WHERE task_id = ? AND event_type = 'transition' ORDER BY rowid DESC LIMIT 1",
      )
      .get(manualTaskId) as { from_state: string | null; to_state: string | null; detail: string | null } | undefined;
    assert.equal(diagnostic?.to_state, null, "a diagnostic records no transition");
    assert.equal(diagnostic?.from_state, "FAILED", "the diagnostic records the observed state");
    assert.match(String(diagnostic?.detail), /workflow lifecycle sync: conflict —/, "the structured diagnostic kind is conflict");
    assert.match(String(diagnostic?.detail), /user change wins, left alone/, "the diagnostic communicates the conflict was left alone");

    // The structured workflow.sync diagnostic event carries the conflict.
    assert.ok(captured.length >= 1, "a workflow.sync event is published for the conflict");
    const payload = asJsonObject(captured[0]?.payload ?? {}, "workflow.sync payload");
    assert.equal(payload.kind, "conflict");
    assert.equal(payload.taskId, manualTaskId);
    assert.equal(payload.executionId, execution.id);

    // The untouched deliverable of the same stage is blocked normally: the
    // conflict is per-task and never blocks the rest of the sync.
    const rows = decompositionRows(h.db, execution.id, 0);
    const other = rows.map((row) => String(row.task_id)).find((taskId) => taskId !== manualTaskId);
    assert.ok(other);
    assert.equal(taskStatus(h.db, other), "BLOCKED", "the untouched deliverable is blocked with the failure");
  } finally {
    h.dispose();
  }
});

void test("I: repeated lifecycle events never corrupt the manual state", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, "wf_sync_i2", "Sync I2 Workflow", [
      { id: "st_i21", name: "Plan", instructions: "# Define the schema\nDraft tables.\n\n## Write the migration\nAdd migration." },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => {
      // Manual walk to FAILED mid-execution, then a real stage failure.
      const rows = decompositionRows(h.db, execution.id, 0);
      const first = rows[0];
      if (first !== undefined && taskStatus(h.db, String(first.task_id)) === "BACKLOG") {
        const taskId = String(first.task_id);
        h.store.transition(taskId, "READY", "manual move");
        h.store.transition(taskId, "IN_PROGRESS", "manual move");
        h.store.transition(taskId, "FAILED", "manual user move to Failed");
      }
      throw new Error("stage exploded on purpose");
    });
    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, false, "the stage must fail for the failure sync to run");

    const manualTaskId = String(decompositionRows(h.db, execution.id, 0)[0]?.task_id);
    assert.equal(taskStatus(h.db, manualTaskId), "FAILED");

    // A repeated failure event and a retry rewind both diagnose the manual
    // state and leave it alone: nothing re-applies, nothing regresses.
    const failedAgain = syncDeliverablesStageFailed(h.db, execution.id, 0, "Plan", "stage exploded on purpose");
    assert.equal(failedAgain.applied, 0, "a repeat failure event applies nothing");
    const rewound = syncDeliverablesRetryRewound(h.db, execution.id, 0);
    // The untouched BLOCKED deliverable rewinds legitimately (applied); the
    // manually FAILED one is diagnosed and left alone (conflict, never applied).
    assert.equal(rewound.applied, 1, "only the untouched blocked deliverable rewinds");
    assert.equal(rewound.conflicts, 1, "the manually failed deliverable is diagnosed, never rewound");

    assert.equal(taskStatus(h.db, manualTaskId), "FAILED", "the manual state survives every later event");
    // Every processed conflicting event diagnoses exactly once: the initial
    // failure conflict, the repeated failure conflict, and the rewind
    // conflict — three diagnostics, and the state never moved.
    const countConflicts = (pattern: string) =>
      Number(
        (h.db
          .prepare("SELECT COUNT(*) AS c FROM task_events WHERE task_id = ? AND detail LIKE ?")
          .get(manualTaskId, pattern) as { c: number }).c,
      );
    assert.equal(countConflicts("%workflow lifecycle sync: conflict%"), 3, "one diagnostic per processed conflicting event");
  } finally {
    h.dispose();
  }
});
