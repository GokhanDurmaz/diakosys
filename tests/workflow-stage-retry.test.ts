import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { asJsonObject, asJsonArray } from "./helpers.ts";
import type { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "../src/sql-row.ts";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  createExecution,
  getExecutionStages,
} from "../src/workflow.ts";
import { executeWorkflowSequentially, retryStage } from "../src/workflow-sequential-executor.ts";
import { getWorkflowStageTaskId } from "../src/workflow-execution.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { coordinatorAuth } from "./helpers.ts";

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: { owner: string; generation: number; lockTtlMs: number };
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-retry-"));
  const db = openDatabase(path.join(dir, "retry.db"));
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

function makeWorkflow(
  db: DatabaseSync,
  stages: { id: string; name: string; instructions?: string }[],
) {
  return createWorkflow(db, {
    id: `wf_${stages.map((s) => s.id).join("_")}`,
    name: "Retry Workflow",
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

function executionRow(db: DatabaseSync, executionId: string) {
  return db.prepare("SELECT * FROM workflow_executions WHERE id = ?").get(executionId) as Record<string, unknown>;
}

function stageRow(db: DatabaseSync, executionId: string, stageIndex: number) {
  return db
    .prepare("SELECT * FROM execution_stages WHERE execution_id = ? AND stage_index = ?")
    .get(executionId, stageIndex) as SqlRow | undefined;
}

/** Run a workflow that fails at `failAtStage`, leaving the execution failed. */
async function failExecutionAt(
  h: Harness,
  workflow: ReturnType<typeof makeWorkflow>,
  failAtStage: number,
): Promise<string> {
  const execution = createExecution(h.db, workflow);
  const failing = new MockOpenCodeAdapter((input) => {
    const index = workflow.stages.findIndex((stage) => stage.name === input.title.split(": ")[1]);
    if (index === failAtStage) throw new Error(`stage ${failAtStage} exploded`);
    return `output-${index}`;
  });
  const result = await executeWorkflowSequentially(h.db, h.store, failing, execution.id, workflow, h.coordinator);
  assert.equal(result.success, false, "the seeded run must fail");
  return execution.id;
}

void test("retry: a failed stage is re-run from that stage and predecessors are preserved", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_one", name: "One", instructions: "first step" },
      { id: "st_two", name: "Two", instructions: "second step" },
    ]);
    const executionId = await failExecutionAt(h, workflow, 1);

    assert.equal(executionRow(h.db, executionId).status, "failed");
    assert.equal(stageRow(h.db, executionId, 0)?.status, "success");
    assert.equal(stageRow(h.db, executionId, 0)?.output, "output-0");
    assert.equal(stageRow(h.db, executionId, 1)?.status, "failed");

    // A retry attempt record written by the caller must survive the rewind.
    h.db
      .prepare("UPDATE execution_stages SET retry_history = ? WHERE execution_id = ? AND stage_index = 1")
      .run(JSON.stringify([{ attempt: 1, error: "stage 1 exploded", started_at: Date.now() }]), executionId);


    const before = executionRow(h.db, executionId);
    const retried = new MockOpenCodeAdapter((input) => `retry-${input.title}`);

    const result = await retryStage(h.db, h.store, retried, executionId, 1, workflow, h.coordinator);

    assert.equal(result.success, true, result.error ?? "retry should succeed");
    // Only the retried stage runs: the successful predecessor is never re-run.
    assert.equal(retried.calls.length, 1);
    assert.equal(retried.calls[0]?.title, "Retry Workflow: Two");

    const after = executionRow(h.db, executionId);
    assert.equal(after.status, "completed");
    assert.equal(Number(after.current_stage), 2);
    assert.equal(after.error, null);
    // The retry claim and the executor claim each bump the generation.
    assert.ok(Number(after.exec_gen) > Number(before.exec_gen), "retry must bump exec_gen");
    assert.equal(after.executor_owner, null, "the lease is released when the execution finishes");
    assert.equal(Number(after.executor_lease_expires_at), 0);

    const stages = getExecutionStages(h.db, executionId);
    assert.deepEqual(
      stages.map((s) => [s.stageIndex, s.status, s.output]),
      [
        [0, "success", "output-0"],
        [1, "success", "retry-Retry Workflow: Two"],
      ],
    );
    const parsedHistory: unknown = JSON.parse(String(stageRow(h.db, executionId, 1)?.retry_history ?? "[]"));
    const history = asJsonArray(parsedHistory, "retry history");
    assert.equal(
      history.length,
      2,
      "the rewind preserves the existing retry history and appends the new attempt",
    );
    assert.equal(asJsonObject(history[0], "retry attempt record").error, "stage 1 exploded", "an existing retry attempt record is preserved");
    assert.equal(
      Number(h.db.prepare("SELECT retry_attempts FROM workflow_executions WHERE id = ?").get(executionId)?.retry_attempts),
      1,
      "the started retry is counted on the execution",
    );

    // The retry reuses the stage's task instead of creating a duplicate.
    const taskIds = h.db
      .prepare("SELECT COUNT(*) AS c FROM workflow_stage_tasks WHERE execution_id = ?")
      .get(executionId) as { c: number };
    assert.equal(Number(taskIds.c), 2, "one task mapping per stage");
    const retriedTaskId = getWorkflowStageTaskId(h.db, executionId, 1);
    assert.ok(retriedTaskId);
    const task = h.db.prepare("SELECT status, attempts FROM tasks WHERE id = ?").get(retriedTaskId) as
      | { status: string; attempts: number }
      | undefined;
    // A successful retried stage completes its task (DONE), proving it was
    // re-run through the engine — not recreated, not stranded in VERIFYING.
    assert.equal(task?.status, "DONE", "the retried task is re-run and completed, not recreated");
    assert.ok(Number(task?.attempts) >= 1, "the retry is recorded as an extra attempt");
  } finally {
    h.close();
  }
});

void test("retry: a cancelled execution can be resumed from its failed stage", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_c1", name: "CancelOne", instructions: "first" },
      { id: "st_c2", name: "CancelTwo", instructions: "second" },
    ]);
    const executionId = await failExecutionAt(h, workflow, 0);

    // The operator cancels the failed execution before retrying stage 0.
    h.db
      .prepare("UPDATE workflow_executions SET status = 'cancelled', completed_at = ? WHERE id = ?")
      .run(Date.now(), executionId);

    const retried = new MockOpenCodeAdapter(() => "cancel-retry-output");
    const result = await retryStage(h.db, h.store, retried, executionId, 0, workflow, h.coordinator);

    assert.equal(result.success, true, result.error ?? "cancelled retry should succeed");
    assert.equal(retried.calls.length, 2, "stage 0 and its downstream stage run after the retry");
    assert.equal(executionRow(h.db, executionId).status, "completed");
    assert.deepEqual(
      getExecutionStages(h.db, executionId).map((s) => [s.stageIndex, s.status]),
      [[0, "success"], [1, "success"]],
    );
  } finally {
    h.close();
  }
});

void test("retry: a stage whose predecessor did not succeed cannot be retried", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_p1", name: "PreOne", instructions: "first" },
      { id: "st_p2", name: "PreTwo", instructions: "second" },
      { id: "st_p3", name: "PreThree", instructions: "third" },
    ]);
    const executionId = await failExecutionAt(h, workflow, 0);

    // Stage 2 is recorded as failed too, so the retry request targets a
    // genuinely failed stage while its predecessor is still failed.
    h.db
      .prepare(
        `UPDATE execution_stages SET status = 'failed', error = 'marked failed', completed_at = ?
         WHERE execution_id = ? AND stage_index = 2`,
      )
      .run(Date.now(), executionId);

    const retried = new MockOpenCodeAdapter(() => "should never run");
    const result = await retryStage(h.db, h.store, retried, executionId, 2, workflow, h.coordinator);

    assert.equal(result.success, false);
    assert.equal(result.started, false, "a rejected retry never reaches the executor");
    assert.ok(result.error?.includes("not success"), result.error);
    assert.equal(retried.calls.length, 0, "a rejected retry must not invoke the adapter");
    assert.equal(executionRow(h.db, executionId).status, "failed", "a rejected retry stays failed");
    assert.equal(stageRow(h.db, executionId, 0)?.status, "failed");
    assert.equal(executionRow(h.db, executionId).executor_owner, null, "the retry lease is released");
    assert.equal(
      Number(executionRow(h.db, executionId).retry_attempts),
      0,
      "a rejected retry does not consume one of the limited attempts",
    );
  } finally {
    h.close();
  }
});

void test("retry: a live lease owned by another executor blocks the retry claim", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_l1", name: "LeaseOne", instructions: "only" }]);
    const executionId = await failExecutionAt(h, workflow, 0);

    const liveLease = Date.now() + 60_000;
    h.db
      .prepare(
        `UPDATE workflow_executions
         SET executor_owner = 'other-executor', executor_lease_expires_at = ?, exec_gen = 7
         WHERE id = ?`,
      )
      .run(liveLease, executionId);

    const retried = new MockOpenCodeAdapter(() => "must not run");
    const result = await retryStage(h.db, h.store, retried, executionId, 0, workflow, h.coordinator);

    assert.equal(result.success, false);
    assert.equal(result.started, false, "a lost claim never reaches the executor");
    assert.ok(result.error?.includes("cannot be retried"), result.error);
    assert.equal(retried.calls.length, 0, "the losing retry never touches the adapter");

    const exec = executionRow(h.db, executionId);
    assert.equal(exec.status, "failed", "the execution stays failed");
    assert.equal(exec.executor_owner, "other-executor", "the other owner's lease is untouched");
    assert.equal(Number(exec.executor_lease_expires_at), liveLease);
    assert.equal(Number(exec.exec_gen), 7, "the generation is not bumped by a lost claim");
  } finally {
    h.close();
  }
});

void test("retry: an expired foreign lease is claimable, a concurrent retry is not", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_r1", name: "RaceOne", instructions: "first" },
      { id: "st_r2", name: "RaceTwo", instructions: "second" },
    ]);
    const executionId = await failExecutionAt(h, workflow, 0);

    // A crashed executor left an already expired lease behind.
    h.db
      .prepare(
        `UPDATE workflow_executions
         SET executor_owner = 'dead-executor', executor_lease_expires_at = ?
         WHERE id = ?`,
      )
      .run(Date.now() - 1_000, executionId);

    const first = new MockOpenCodeAdapter(() => "race-first");
    const second = new MockOpenCodeAdapter(() => "race-second");

    const [a, b] = await Promise.all([
      retryStage(h.db, h.store, first, executionId, 0, workflow, h.coordinator),
      retryStage(h.db, h.store, second, executionId, 0, workflow, h.coordinator),
    ]);

    const successes = [a, b].filter((r) => r.success);
    const failures = [a, b].filter((r) => !r.success);
    assert.equal(successes.length, 1, "exactly one retry claim may win");
    assert.equal(failures.length, 1);
    assert.ok(failures[0]?.error?.includes("cannot be retried"), failures[0]?.error);
    assert.equal(first.calls.length + second.calls.length, 2, "only the winning retry ran both stages");
    assert.equal(executionRow(h.db, executionId).status, "completed");
  } finally {
    h.close();
  }
});

void test("retry: a retried stage that fails again leaves the execution failed and the lease free", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      { id: "st_f1", name: "FailOne", instructions: "first" },
      { id: "st_f2", name: "FailTwo", instructions: "second" },
    ]);
    const executionId = await failExecutionAt(h, workflow, 0);

    const stillFailing = new MockOpenCodeAdapter(() => {
      throw new Error("still broken");
    });
    const result = await retryStage(h.db, h.store, stillFailing, executionId, 0, workflow, h.coordinator);

    assert.equal(result.success, false);
    assert.equal(result.started, true, "the retry ran and the stage failed again");
    const exec = executionRow(h.db, executionId);
    assert.equal(exec.status, "failed");
    assert.equal(exec.executor_owner, null, "a failed retry releases the execution lease");
    assert.equal(Number(exec.executor_lease_expires_at), 0);
    assert.equal(stageRow(h.db, executionId, 0)?.status, "failed");
    assert.equal(stageRow(h.db, executionId, 0)?.error, "still broken");
    assert.equal(stageRow(h.db, executionId, 1)?.status, "pending", "downstream stages never started");
  } finally {
    h.close();
  }
});
