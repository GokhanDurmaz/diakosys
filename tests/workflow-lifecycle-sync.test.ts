import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { createWorkflowsTable, createExecutionTables, createWorkflow, createExecution } from "../src/workflow.ts";
import type { Workflow } from "../src/workflow.ts";
import { executeWorkflowSequentially, retryStage } from "../src/workflow-sequential-executor.ts";
import { getWorkflowStageTaskId } from "../src/workflow-execution.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { eventBus } from "../src/events.ts";
import type { EventEnvelope } from "../src/events.ts";
import { canTransition } from "../src/state.ts";
import type { TaskState } from "../src/types.ts";
import {
  syncDeliverablesStageStarted,
  syncDeliverablesStageClaimed,
  syncDeliverablesStageCompleted,
  syncDeliverablesStageFailed,
  syncDeliverablesRetryRewound,
} from "../src/workflow-lifecycle-sync.ts";
import { coordinatorAuth, asJsonObject } from "./helpers.ts";

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: { owner: string; generation: number; lockTtlMs: number };
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-sync-"));
  const db = openDatabase(path.join(dir, "sync.db"));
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

function makeWorkflow(db: DatabaseSync, stages: { id: string; name: string; instructions?: string }[]): Workflow {
  return createWorkflow(db, {
    id: `wf_${stages.map((s) => s.id).join("_")}`,
    name: "Sync Workflow",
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

/** Seed one deliverable task plus its decomposition mapping in a chosen state. */
function seedDeliverable(db: DatabaseSync, executionId: string, stageIndex: number, taskId: string, ordinal: number, status: TaskState): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO tasks
       (id, title, description, status, priority, created_at, updated_at, attempts, last_run_at, execution_metadata, exec_gen, lease_owner, lease_expires_at)
     VALUES (?, ?, ?, ?, 50, ?, ?, 0, NULL, ?, 0, NULL, NULL)`,
  ).run(taskId, `Deliverable ${ordinal}`, `body for ${ordinal}`, status, now, now, JSON.stringify({ workflowDeliverable: true, decompositionOrdinal: ordinal }));
  db.prepare(
    `INSERT INTO workflow_decomposition_tasks
       (id, execution_id, stage_index, task_id, ordinal, title, dependencies, fallback, created_at)
     VALUES (?, ?, ?, ?, ?, ?, '[]', 0, ?)`,
  ).run(`wdt_seed_${executionId}_${stageIndex}_${ordinal}`, executionId, stageIndex, taskId, ordinal, `Deliverable ${ordinal}`, now);
}

function deliverableIds(db: DatabaseSync, executionId: string, stageIndex: number): string[] {
  const rows = db
    .prepare(`SELECT task_id FROM workflow_decomposition_tasks WHERE execution_id = ? AND stage_index = ? ORDER BY ordinal`)
    .all(executionId, stageIndex) as { task_id: string }[];
  return rows.map((r) => String(r.task_id));
}

function taskStatus(db: DatabaseSync, taskId: string): string {
  const row = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | undefined;
  return row?.status ?? "MISSING";
}

interface EventRow {
  from: string | null;
  to: string | null;
  detail: string | null;
}

function taskEventRows(db: DatabaseSync, taskId: string): EventRow[] {
  const rows = db
    .prepare(`SELECT from_state, to_state, detail FROM task_events WHERE task_id = ? ORDER BY rowid`)
    .all(taskId) as { from_state: string | null; to_state: string | null; detail: string | null }[];
  return rows.map((r) => ({ from: r.from_state, to: r.to_state, detail: r.detail }));
}

function completionNote(db: DatabaseSync, taskId: string): string | undefined {
  const row = db.prepare("SELECT execution_metadata FROM tasks WHERE id = ?").get(taskId) as
    | { execution_metadata: string | null }
    | undefined;
  if (!row) return undefined;
  const meta = asJsonObject(JSON.parse(String(row.execution_metadata ?? "{}")), "task execution_metadata");
  return typeof meta.completionNote === "string" ? meta.completionNote : undefined;
}

/** Capture every bus event of one type until stopped. */
function captureEvents(eventType: string): { events: EventEnvelope[]; stop(): void } {
  const events: EventEnvelope[] = [];
  const unsubscribe = eventBus.subscribe((event) => {
    if (event.eventType === eventType) events.push(event);
  });
  return { events, stop: unsubscribe };
}

// ——— the five lifecycle moments (unit level) ——————————————————————————

void test("sync: stage started moves BACKLOG deliverables to READY", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_s", name: "Ship" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_s0", 0, "BACKLOG");
    seedDeliverable(h.db, execution.id, 0, "task_s1", 1, "BACKLOG");

    const outcome = syncDeliverablesStageStarted(h.db, execution.id, 0);
    assert.equal(outcome.applied, 2);
    assert.equal(outcome.skipped, 0);
    assert.equal(outcome.conflicts, 0);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_s0"), "READY");
    assert.equal(taskStatus(h.db, "task_s1"), "READY");
  } finally {
    h.close();
  }
});

void test("sync: stage claimed moves READY deliverables to IN_PROGRESS", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_c", name: "Build" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_c0", 0, "READY");

    const outcome = syncDeliverablesStageClaimed(h.db, execution.id, 0);
    assert.equal(outcome.applied, 1);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_c0"), "IN_PROGRESS");
  } finally {
    h.close();
  }
});

void test("sync: stage completed drives the delivery corridor to DONE with an evidence note", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_d", name: "Ship" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_d0", 0, "IN_PROGRESS");

    const outcome = syncDeliverablesStageCompleted(h.db, execution.id, 0, "Ship", "Sync Workflow", "the release shipped cleanly");
    assert.equal(outcome.applied, 1);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_d0"), "DONE");

    // Evidence: the completion note names the stage and carries the output.
    const note = completionNote(h.db, "task_d0");
    assert.ok(note !== undefined, "the completion note must be persisted");
    assert.ok(String(note).includes("Ship"), "the note names the stage");
    assert.ok(String(note).includes("the release shipped cleanly"), "the note carries the delivery evidence");

    // The corridor is walked, not jumped: IN_PROGRESS → REVIEW → VERIFYING → DONE.
    const pairs = taskEventRows(h.db, "task_d0")
      .filter((r) => r.to !== null)
      .map((r) => `${r.from}→${r.to}`);
    assert.deepEqual(pairs, ["IN_PROGRESS→REVIEW", "REVIEW→VERIFYING", "VERIFYING→DONE"]);
  } finally {
    h.close();
  }
});

void test("sync: stage failed moves READY and IN_PROGRESS deliverables to BLOCKED with the reason", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_f", name: "Harden" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_f0", 0, "READY");
    seedDeliverable(h.db, execution.id, 0, "task_f1", 1, "IN_PROGRESS");

    const outcome = syncDeliverablesStageFailed(h.db, execution.id, 0, "Harden", "the adapter exploded");
    assert.equal(outcome.applied, 2);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_f0"), "BLOCKED");
    assert.equal(taskStatus(h.db, "task_f1"), "BLOCKED");

    // The reason is recorded in the audit trail, never dropped.
    for (const id of ["task_f0", "task_f1"]) {
      const rows = taskEventRows(h.db, id);
      const blocked = rows.find((r) => r.to === "BLOCKED");
      assert.ok(blocked !== undefined, `${id} must have a BLOCKED audit row`);
      assert.ok(String(blocked?.detail).includes("the adapter exploded"), `${id} must record the failure reason`);
    }
  } finally {
    h.close();
  }
});

void test("sync: retry rewind returns READY and BLOCKED deliverables to BACKLOG", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_r", name: "Retry" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_r0", 0, "READY");
    seedDeliverable(h.db, execution.id, 0, "task_r1", 1, "BLOCKED");

    const outcome = syncDeliverablesRetryRewound(h.db, execution.id, 0);
    assert.equal(outcome.applied, 2);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_r0"), "BACKLOG");
    assert.equal(taskStatus(h.db, "task_r1"), "BACKLOG");
  } finally {
    h.close();
  }
});

void test("sync: retry rewind walks an IN_PROGRESS deliverable through READY back to BACKLOG", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_rw", name: "Rewind" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_rw0", 0, "IN_PROGRESS");

    const outcome = syncDeliverablesRetryRewound(h.db, execution.id, 0);
    assert.equal(outcome.applied, 1);
    assert.equal(outcome.errors, 0);
    assert.equal(taskStatus(h.db, "task_rw0"), "BACKLOG");

    // The only legal corridor from IN_PROGRESS to BACKLOG runs through READY.
    const pairs = taskEventRows(h.db, "task_rw0")
      .filter((r) => r.to !== null)
      .map((r) => `${r.from}→${r.to}`);
    assert.deepEqual(pairs, ["IN_PROGRESS→READY", "READY→BACKLOG"]);
  } finally {
    h.close();
  }
});

// ——— idempotency and no-regression ————————————————————————————————————

void test("sync: a duplicate completion delivery is idempotent — the second call skips, never re-completes", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_i", name: "Idem" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_i0", 0, "IN_PROGRESS");

    const first = syncDeliverablesStageCompleted(h.db, execution.id, 0, "Idem", "Sync Workflow", "done once");
    assert.equal(first.applied, 1);
    assert.equal(taskStatus(h.db, "task_i0"), "DONE");

    // Re-delivering the same structured moment must be a no-op, not a second
    // completion and not a regression.
    const second = syncDeliverablesStageCompleted(h.db, execution.id, 0, "Idem", "Sync Workflow", "done again");
    assert.equal(second.applied, 0);
    assert.equal(second.skipped, 1);
    assert.equal(second.conflicts, 0);
    assert.equal(second.errors, 0);
    assert.equal(taskStatus(h.db, "task_i0"), "DONE");

    // Exactly one terminal transition to DONE was recorded.
    const doneRows = taskEventRows(h.db, "task_i0").filter((r) => r.to === "DONE");
    assert.equal(doneRows.length, 1, "a deliverable reaches DONE exactly once");
  } finally {
    h.close();
  }
});

void test("sync: DONE deliverables are never regressed by a late failure or rewind", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_n", name: "Never" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_n0", 0, "DONE");

    const failed = syncDeliverablesStageFailed(h.db, execution.id, 0, "Never", "late failure");
    assert.equal(failed.skipped, 1);
    assert.equal(failed.applied, 0);
    assert.equal(taskStatus(h.db, "task_n0"), "DONE");

    const rewound = syncDeliverablesRetryRewound(h.db, execution.id, 0);
    assert.equal(rewound.skipped, 1);
    assert.equal(rewound.applied, 0);
    assert.equal(taskStatus(h.db, "task_n0"), "DONE");
  } finally {
    h.close();
  }
});

void test("sync: earlier moments never pull an advanced deliverable backwards", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Advance" }]);
    const execution = createExecution(h.db, workflow);
    // IN_PROGRESS is already beyond READY: stage-start must skip, not regress.
    seedDeliverable(h.db, execution.id, 0, "task_a0", 0, "IN_PROGRESS");
    const started = syncDeliverablesStageStarted(h.db, execution.id, 0);
    assert.equal(started.skipped, 1);
    assert.equal(started.applied, 0);
    assert.equal(taskStatus(h.db, "task_a0"), "IN_PROGRESS");

    // VERIFYING resumes at that point and completes: no regression to IN_PROGRESS.
    // Both deliverables of the stage are in the corridor now, so both complete.
    seedDeliverable(h.db, execution.id, 0, "task_a1", 1, "VERIFYING");
    const completed = syncDeliverablesStageCompleted(h.db, execution.id, 0, "Advance", "Sync Workflow", "finished");
    assert.equal(completed.applied, 2, "the IN_PROGRESS and VERIFYING deliverables both complete");
    assert.equal(completed.errors, 0);
    assert.equal(taskStatus(h.db, "task_a0"), "DONE");
    assert.equal(taskStatus(h.db, "task_a1"), "DONE");
  } finally {
    h.close();
  }
});

// ——— conflict, missing task, state-machine validity, totality ————————

void test("sync: a manual move is diagnosed and left alone — task_events row plus a workflow.sync event", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_m", name: "Manual" }]);
    const execution = createExecution(h.db, workflow);
    // The user blocked this deliverable; automation did not place it there.
    seedDeliverable(h.db, execution.id, 0, "task_m0", 0, "BLOCKED");

    const captured = captureEvents("workflow.sync");
    let outcome;
    try {
      outcome = syncDeliverablesStageStarted(h.db, execution.id, 0);
    } finally {
      captured.stop();
    }

    // User change wins: the state is untouched and the move is a conflict.
    assert.equal(outcome.conflicts, 1);
    assert.equal(outcome.applied, 0);
    assert.equal(taskStatus(h.db, "task_m0"), "BLOCKED");

    // A diagnostic audit row exists: to_state NULL (no transition happened).
    const diag = taskEventRows(h.db, "task_m0").find((r) => r.to === null);
    assert.ok(diag !== undefined, "the conflict must leave a diagnostic audit row");
    assert.ok(String(diag?.detail).includes("workflow lifecycle sync"), "the row is marked as sync automation");
    assert.ok(String(diag?.detail).includes("conflict"), "the row names the conflict");

    // A structured workflow.sync event was published, never silent.
    assert.equal(captured.events.length, 1, "the conflict must publish a workflow.sync event");
    const payload = asJsonObject(captured.events[0]?.payload ?? {}, "workflow.sync payload");
    assert.equal(payload.kind, "conflict");
    assert.equal(payload.taskId, "task_m0");
  } finally {
    h.close();
  }
});

void test("sync: a missing deliverable task is surfaced as an error, never thrown", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_x", name: "Gone" }]);
    const execution = createExecution(h.db, workflow);
    // Decomposition mapping points at a task that no longer exists.
    const now = Date.now();
    h.db
      .prepare(
        `INSERT INTO workflow_decomposition_tasks
           (id, execution_id, stage_index, task_id, ordinal, title, dependencies, fallback, created_at)
         VALUES (?, ?, 0, 'task_missing', 0, 'gone', '[]', 0, ?)`,
      )
      .run("wdt_missing_0", execution.id, now);

    const captured = captureEvents("workflow.sync");
    let outcome;
    try {
      outcome = syncDeliverablesStageStarted(h.db, execution.id, 0);
    } finally {
      captured.stop();
    }

    assert.equal(outcome.errors, 1, "the missing task is counted as an error");
    assert.equal(outcome.applied, 0);
    assert.equal(captured.events.length, 1, "the missing task must publish a workflow.sync event");
    const payload = asJsonObject(captured.events[0]?.payload ?? {}, "workflow.sync payload");
    assert.equal(payload.kind, "missing-task");
  } finally {
    h.close();
  }
});

void test("sync: every applied transition across the lifecycle is valid in the state machine", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_v", name: "Valid" }]);
    const execution = createExecution(h.db, workflow);
    seedDeliverable(h.db, execution.id, 0, "task_v0", 0, "BACKLOG");

    syncDeliverablesStageStarted(h.db, execution.id, 0); // BACKLOG → READY
    syncDeliverablesStageClaimed(h.db, execution.id, 0); // READY → IN_PROGRESS
    syncDeliverablesStageCompleted(h.db, execution.id, 0, "Valid", "Sync Workflow", "valid run");

    const transitions = taskEventRows(h.db, "task_v0").filter((r) => r.from !== null && r.to !== null);
    assert.ok(transitions.length >= 4, "the full lifecycle must record every step");
    for (const row of transitions) {
      const from = row.from as TaskState;
      const to = row.to as TaskState;
      assert.notEqual(from, to, "no transition may target the current state");
      assert.ok(canTransition(from, to), `${from} → ${to} must be a legal transition`);
    }
  } finally {
    h.close();
  }
});

void test("sync: every function is total — empty executions and unknown stages never throw", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_t", name: "Total" }]);
    const execution = createExecution(h.db, workflow);

    // No decomposition rows exist for any stage: every sync is a clean no-op.
    assert.doesNotThrow(() => syncDeliverablesStageStarted(h.db, execution.id, 0));
    assert.doesNotThrow(() => syncDeliverablesStageClaimed(h.db, execution.id, 0));
    assert.doesNotThrow(() => syncDeliverablesStageCompleted(h.db, execution.id, 0, "Total", "Sync Workflow", "out"));
    assert.doesNotThrow(() => syncDeliverablesStageFailed(h.db, execution.id, 0, "Total", "why"));
    assert.doesNotThrow(() => syncDeliverablesRetryRewound(h.db, execution.id, 0));

    const started = syncDeliverablesStageStarted(h.db, execution.id, 99); // unknown stage index
    assert.equal(started.applied, 0);
    assert.equal(started.errors, 0);
  } finally {
    h.close();
  }
});

// ——— integration: real workflow execution ————————————————————————————

void test("integration: a successful run completes the anchor while deliverables stay BACKLOG (#75)", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      {
        id: "st_i0",
        name: "Ship",
        instructions:
          "# Plan the release\nCut a release candidate and verify the changelog.\n\n## Run the checks\nExecute lint, typecheck, and the full test suite.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "shipped cleanly");

    const captured = captureEvents("task.transitioned");
    let result;
    try {
      result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    } finally {
      captured.stop();
    }
    assert.equal(result.success, true, result.error);

    const ids = deliverableIds(h.db, execution.id, 0);
    assert.equal(ids.length, 2, "one deliverable per heading");
    // Issue #75: completing the stage does NOT complete its deliverables —
    // they are tracked follow-up work and stay in their initial state until
    // something actually executes them.
    for (const id of ids) {
      assert.equal(taskStatus(h.db, id), "BACKLOG", `deliverable ${id} must stay BACKLOG`);
    }

    // The stage anchor itself completes through the established completion
    // API, with the run output as delivery evidence.
    const anchorId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorId);
    assert.equal(taskStatus(h.db, anchorId), "DONE", "the stage anchor completes");
    const note = completionNote(h.db, anchorId);
    assert.ok(note !== undefined && String(note).includes("shipped cleanly"), "the evidence note carries the output");

    // No deliverable published a transition to DONE: the board must not show
    // proposed follow-up work as completed.
    const doneEvents = captured.events.filter((e) => {
      const payload = asJsonObject(e.payload ?? {}, "transition payload");
      return payload.toState === "DONE";
    });
    for (const id of ids) {
      assert.ok(
        !doneEvents.some((e) => String(e.aggregateId) === id),
        `deliverable ${id} must not publish a task.transitioned to DONE`,
      );
    }
  } finally {
    h.close();
  }
});

void test("integration: a failed stage blocks its deliverables with the reason", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_i1", name: "Harden", instructions: "# Fix the bug\nPatch the failing path and add a regression test." },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => {
      throw new Error("the agent exploded");
    });

    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, false, "the seeded run must fail");

    const ids = deliverableIds(h.db, execution.id, 0);
    assert.ok(ids.length >= 1, "the stage must have decomposed into deliverables");
    for (const id of ids) {
      assert.equal(taskStatus(h.db, id), "BLOCKED", `deliverable ${id} must be BLOCKED after the failure`);
      // The failure reason is recorded in the audit trail, never dropped.
      const blocked = taskEventRows(h.db, id).find((r) => r.to === "BLOCKED");
      assert.ok(blocked !== undefined, `${id} must have a BLOCKED audit row`);
      assert.ok(String(blocked?.detail).includes("the agent exploded"), `${id} must record the failure reason`);
    }
  } finally {
    h.close();
  }
});

void test("integration: retrying a failed stage rewinds its deliverables with zero duplicates (#75)", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      {
        id: "st_i2a",
        name: "First",
        instructions: "# Prepare\nGather the inputs and prepare the working copy.\n\n## Build\nCompile the artifact and verify it runs.",
      },
      { id: "st_i2b", name: "Second", instructions: "# Deploy\nPublish the artifact to the target environment." },
    ]);
    const execution = createExecution(h.db, workflow);
    const failing = new MockOpenCodeAdapter((input) => {
      const index = workflow.stages.findIndex((stage) => stage.name === input.title.split(": ")[1]);
      if (index === 1) throw new Error("stage 1 exploded");
      return `output-${index}`;
    });
    const first = await executeWorkflowSequentially(h.db, h.store, failing, execution.id, workflow, h.coordinator);
    assert.equal(first.success, false, "the seeded run must fail");

    const count = (): number =>
      Number(
        (h.db
          .prepare("SELECT COUNT(*) AS c FROM workflow_decomposition_tasks WHERE execution_id = ?")
          .get(execution.id) as { c: number }).c,
      );
    const before = count();
    assert.ok(before >= 3, "stage 0 has two deliverables and stage 1 has at least one");

    const retried = new MockOpenCodeAdapter(() => "retry-output");
    const retryResult = await retryStage(h.db, h.store, retried, execution.id, 1, workflow, h.coordinator);
    assert.equal(retryResult.success, true, retryResult.error);

    assert.equal(count(), before, "a retried stage must not duplicate deliverables");

    // Issue #75: deliverables are never completed merely because a stage
    // completed. Stage 1's deliverables were blocked by the failure and
    // rewound to BACKLOG by the retry; stage 0's never left BACKLOG. All
    // deliverables of both stages stay BACKLOG after the retry.
    for (const stageIndex of [0, 1]) {
      for (const id of deliverableIds(h.db, execution.id, stageIndex)) {
        assert.equal(taskStatus(h.db, id), "BACKLOG", `deliverable ${id} (stage ${stageIndex}) must stay BACKLOG`);
      }
    }
    // The rewind is recorded in the audit trail: stage 1's deliverables show
    // a BLOCKED → BACKLOG transition.
    const rewound = deliverableIds(h.db, execution.id, 1).some((id) =>
      taskEventRows(h.db, id).some((r) => r.from === "BLOCKED" && r.to === "BACKLOG"),
    );
    assert.ok(rewound, "the retry rewind must be recorded in the event history");
  } finally {
    h.close();
  }
});