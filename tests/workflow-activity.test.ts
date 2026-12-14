import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { createWorkflowsTable, createExecutionTables, createWorkflow, createExecution } from "../src/workflow.ts";
import { createWorkflowActivityTable, createStageActivityRecorder } from "../src/workflow-activity.ts";
import { TaskStore } from "../src/store.ts";

/**
 * Stage activity lifecycle.
 *
 * A stage prompt deadline can fire while the model is still generating. The
 * orchestrator then tears the execution down, but the adapter may keep emitting
 * activity for a short while. These tests pin the guard that makes that safe:
 * once the stage outcome is recorded, no further activity row may be written,
 * so an abandoned generation cannot mutate persisted stage state.
 */

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  executionId: string;
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-activity-"));
  const dbPath = path.join(dir, "activity.db");
  const db = openDatabase(dbPath);
  createWorkflowsTable(db);
  createExecutionTables(db);
  createWorkflowActivityTable(db);
  const workflow = createWorkflow(db, {
    id: "wf_activity",
    name: "Activity Workflow",
    description: "",
    stages: [
      {
        id: "st_1",
        name: "Only",
        description: "",
        instructions: "run",
        agentAssignments: ["agent-a"],
        order: 0,
      },
    ],
  });
  const execution = createExecution(db, workflow);
  return {
    db,
    store: new TaskStore(db),
    executionId: execution.id,
    close: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function rows(db: DatabaseSync, executionId: string) {
  return db
    .prepare(`SELECT sequence, kind, payload FROM workflow_activity WHERE execution_id = ? ORDER BY sequence`)
    .all(executionId) as { sequence: number; kind: string; payload: string }[];
}

function kinds(db: DatabaseSync, executionId: string): string[] {
  return rows(db, executionId).map((r) => r.kind);
}

void test("activity: a finished stage records its outcome exactly once", async () => {
  const h = setup();
  try {
    const recorder = createStageActivityRecorder(h.db, {
      executionId: h.executionId,
      stageIndex: 0,
      stageName: "Only",
      agentId: "agent-a",
      taskId: "task_x",
    });
    recorder.start();
    recorder.observe({ type: "text.delta", text: "hello" });
    recorder.finish("failed", { error: "prompt timed out after 480000ms" });

    const recorded = kinds(h.db, h.executionId);
    assert.deepEqual(recorded, ["stage.started", "text.delta", "stage.failed"], "the stage outcome is the last row");
    const last = rows(h.db, h.executionId).at(-1);
    assert.match(String(last?.payload), /prompt timed out after 480000ms/, "the failure reason is persisted");
  } finally {
    h.close();
  }
});

void test("activity: a timed-out stage refuses adapter activity emitted after the deadline", async () => {
  const h = setup();
  try {
    const recorder = createStageActivityRecorder(h.db, {
      executionId: h.executionId,
      stageIndex: 0,
      stageName: "Only",
      agentId: "agent-a",
      taskId: "task_x",
      flushIntervalMs: 1_000,
    });
    recorder.start();
    recorder.observe({ type: "text.delta", text: "before the deadline" });
    recorder.observe({ type: "tool.started", tool: "bash", toolCallId: "call_1" });

    // The stage prompt deadline fires: the outcome is recorded, the execution
    // is about to be torn down.
    recorder.finish("failed", { error: "prompt timed out after 480000ms" });
    const atDeadline = rows(h.db, h.executionId).length;

    // The abandoned generation keeps emitting. None of it may be persisted.
    recorder.observe({ type: "text.delta", text: "late output from the abandoned generation" });
    recorder.observe({ type: "text.completed" });
    recorder.observe({ type: "tool.completed", tool: "bash", toolCallId: "call_1", durationMs: 5 });
    recorder.observe({ type: "step.completed", step: 1, finish: "stop" });
    recorder.observe({ type: "status", status: "busy" });
    recorder.finish("completed");

    const after = rows(h.db, h.executionId);
    assert.equal(after.length, atDeadline, "no row is written after the stage outcome");
    assert.equal(after.at(-1)?.kind, "stage.failed", "the persisted outcome stays the timeout failure");
    assert.ok(
      !after.some((r) => String(r.payload).includes("late output from the abandoned generation")),
      "late text from the abandoned generation is never persisted",
    );
    assert.ok(
      !after.some((r) => r.kind === "tool.completed"),
      "late tool activity from the abandoned generation is never persisted",
    );
  } finally {
    h.close();
  }
});

void test("activity: disposing a stage stops the flush timer from writing afterwards", async () => {
  const h = setup();
  try {
    const recorder = createStageActivityRecorder(h.db, {
      executionId: h.executionId,
      stageIndex: 0,
      stageName: "Only",
      agentId: "agent-a",
      taskId: "task_x",
      flushIntervalMs: 5,
    });
    recorder.start();
    // A delta is buffered; the flush timer is pending when the stage ends.
    recorder.observe({ type: "text.delta", text: "buffered text" });
    recorder.dispose();

    const atDispose = rows(h.db, h.executionId).length;
    // Let any pending flush timer fire.
    await new Promise((resolve) => setTimeout(resolve, 40));
    recorder.observe({ type: "text.delta", text: "after dispose" });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const after = rows(h.db, h.executionId);
    assert.equal(after.length, atDispose, "no row appears after the recorder is disposed");
    assert.ok(
      !after.some((r) => String(r.payload).includes("after dispose")),
      "activity observed after dispose is never persisted",
    );
  } finally {
    h.close();
  }
});
