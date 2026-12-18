/**
 * Workflow task lifecycle activity recording tests (issue #68).
 *
 * The Workflow Monitor must show task creation and transitions as distinct
 * structured activity rows, persisted per execution and published over the
 * existing activity channel. These tests pin the recording contract:
 *
 * - decomposition records one `task.created` row per deliverable, with only
 *   the whitelisted payload fields (taskId, title, stageName);
 * - `store.transition()` and `store.completeTask()` both record
 *   `task.transition` rows for workflow deliverables (taskId, fromState,
 *   toState, stageName), because both route through the same transition
 *   chokepoint;
 * - manual tasks, stage anchors, and tasks with invalid or incomplete
 *   workflow metadata record nothing;
 * - activity recording is best-effort: a storage failure can never break the
 *   task transition itself.
 */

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
import { executeWorkflowSequentially } from "../src/workflow-sequential-executor.ts";
import { getWorkflowStageTaskId } from "../src/workflow-execution.ts";
import { TaskStore } from "../src/store.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { coordinatorAuth, asJsonObject } from "./helpers.ts";

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: { owner: string; generation: number; lockTtlMs: number };
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-task-activity-"));
  const db = openDatabase(path.join(dir, "task-activity.db"));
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
    name: "Task Activity Workflow",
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

function activityRows(db: DatabaseSync, executionId: string, kind?: string): SqlRow[] {
  const where = kind === undefined ? "execution_id = ?" : "execution_id = ? AND kind = ?";
  const params = kind === undefined ? [executionId] : [executionId, kind];
  return db
    .prepare(`SELECT sequence, kind, payload FROM workflow_activity WHERE ${where} ORDER BY sequence`)
    .all(...params) as SqlRow[];
}

/** A task row carrying valid workflow-deliverable origin metadata. */
function createDeliverable(h: Harness, executionId: string, workflowId: string): string {
  const task = h.store.createTaskWithCoordinator(
    {
      title: "Deliverable",
      description: "",
      priority: 100,
      metadata: {
        workflowDeliverable: true,
        workflowExecutionId: executionId,
        workflowId,
        workflowStageIndex: 0,
        workflowName: "Task Activity Workflow",
        workflowStageName: "Plan",
      },
      planningDetail: "",
    },
    h.coordinator,
  );
  return task.id;
}

// ——— decomposition: task.created per deliverable ————————————————————————

void test("task activity: decomposition records one task.created row per deliverable", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [
      {
        id: "st_a",
        name: "Plan",
        instructions:
          "# Draft the plan\nOutline the steps and checkpoints.\n\n## Review the plan\nCheck the outline against the requirements.",
      },
    ]);
    const execution = createExecution(h.db, workflow);
    const adapter = new MockOpenCodeAdapter(() => "planned");

    const result = await executeWorkflowSequentially(h.db, h.store, adapter, execution.id, workflow, h.coordinator);
    assert.equal(result.success, true);

    const anchorTaskId = getWorkflowStageTaskId(h.db, execution.id, 0);
    assert.ok(anchorTaskId);

    const created = activityRows(h.db, execution.id, "task.created");
    assert.equal(created.length, 2, "one task.created row per deliverable");

    // The rows mirror the decomposition order and reference the deliverables.
    const decomp = h.db
      .prepare(
        `SELECT task_id, title FROM workflow_decomposition_tasks
         WHERE execution_id = ? AND stage_index = ? ORDER BY ordinal`,
      )
      .all(execution.id, 0) as SqlRow[];
    assert.equal(decomp.length, 2);

    for (const [index, row] of created.entries()) {
      const payload = asJsonObject(JSON.parse(String(row.payload)), "task.created payload");
      const expectedTaskId = String(decomp[index]?.task_id);
      assert.equal(String(payload.taskId), expectedTaskId);
      assert.notEqual(expectedTaskId, anchorTaskId, "deliverables are distinct from the stage anchor");
      assert.equal(String(payload.stageName), "Plan");
      assert.equal(String(payload.title), String(decomp[index]?.title));
      // Whitelist: only the contract fields are persisted.
      assert.deepEqual(Object.keys(payload).sort(), ["stageName", "taskId", "title"]);
    }
  } finally {
    h.close();
  }
});

// ——— store transitions: task.transition rows ————————————————————————————

void test("task activity: store.transition records task.transition rows for deliverables", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Plan" }]);
    const execution = createExecution(h.db, workflow);
    const taskId = createDeliverable(h, execution.id, workflow.id);

    const backlog = h.store.transition(taskId, "BACKLOG");
    assert.equal(backlog.status, "BACKLOG");
    const ready = h.store.transition(taskId, "READY");
    assert.equal(ready.status, "READY");

    const transitions = activityRows(h.db, execution.id, "task.transition");
    assert.equal(transitions.length, 2, "one task.transition row per transition");

    const first = asJsonObject(JSON.parse(String(transitions[0]?.payload)), "first transition payload");
    assert.equal(String(first.taskId), taskId);
    assert.equal(String(first.fromState), "DISCOVERED");
    assert.equal(String(first.toState), "BACKLOG");
    assert.equal(String(first.stageName), "Plan");
    assert.deepEqual(Object.keys(first).sort(), ["fromState", "stageName", "taskId", "toState"]);

    const second = asJsonObject(JSON.parse(String(transitions[1]?.payload)), "second transition payload");
    assert.equal(String(second.fromState), "BACKLOG");
    assert.equal(String(second.toState), "READY");
  } finally {
    h.close();
  }
});

void test("task activity: completeTask records the completion transition to DONE", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Plan" }]);
    const execution = createExecution(h.db, workflow);
    const taskId = createDeliverable(h, execution.id, workflow.id);

    h.store.transition(taskId, "BACKLOG");
    h.store.transition(taskId, "READY");
    h.store.transition(taskId, "IN_PROGRESS");

    const completed = h.store.completeTask(taskId, "Plan drafted and reviewed; evidence attached.");
    assert.equal(completed.status, "DONE");

    const transitions = activityRows(h.db, execution.id, "task.transition");
    assert.equal(transitions.length, 4, "three manual moves plus the completion");
    const last = asJsonObject(
      JSON.parse(String(transitions[transitions.length - 1]?.payload)),
      "completion transition payload",
    );
    assert.equal(String(last.taskId), taskId);
    assert.equal(String(last.fromState), "IN_PROGRESS");
    assert.equal(String(last.toState), "DONE");
    assert.deepEqual(Object.keys(last).sort(), ["fromState", "stageName", "taskId", "toState"]);
  } finally {
    h.close();
  }
});

// ——— exclusions: manual tasks, anchors, invalid metadata —————————————————

void test("task activity: manual tasks and anchor-shaped metadata record nothing", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Plan" }]);
    const execution = createExecution(h.db, workflow);

    // Manual task: no workflow metadata at all.
    const manual = h.store.createTaskWithCoordinator(
      { title: "Manual chore", description: "", priority: 10, metadata: {}, planningDetail: "" },
      h.coordinator,
    );
    h.store.transition(manual.id, "BACKLOG");
    h.store.transition(manual.id, "READY");
    assert.equal(h.store.getTask(manual.id)?.status, "READY");

    // Anchor-shaped metadata: origin fields but NOT workflowDeliverable.
    const anchorLike = h.store.createTaskWithCoordinator(
      {
        title: "Stage anchor",
        description: "",
        priority: 100,
        metadata: {
          workflowExecutionId: execution.id,
          workflowId: workflow.id,
          workflowStageIndex: 0,
          workflowName: workflow.name,
          workflowStageName: "Plan",
        },
        planningDetail: "",
      },
      h.coordinator,
    );
    h.store.transition(anchorLike.id, "BACKLOG");
    assert.equal(h.store.getTask(anchorLike.id)?.status, "BACKLOG");

    assert.equal(activityRows(h.db, execution.id).length, 0, "neither task may produce activity rows");
  } finally {
    h.close();
  }
});

void test("task activity: invalid or incomplete workflow metadata is excluded", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Plan" }]);
    const execution = createExecution(h.db, workflow);

    const cases: { name: string; metadata: Record<string, unknown> }[] = [
      { name: "deliverable flag without execution id", metadata: { workflowDeliverable: true, workflowStageIndex: 0 } },
      { name: "non-string execution id", metadata: { workflowDeliverable: true, workflowExecutionId: 42, workflowStageIndex: 0 } },
      { name: "empty execution id", metadata: { workflowDeliverable: true, workflowExecutionId: "", workflowStageIndex: 0 } },
      { name: "negative stage index", metadata: { workflowDeliverable: true, workflowExecutionId: execution.id, workflowStageIndex: -1 } },
      { name: "non-integer stage index", metadata: { workflowDeliverable: true, workflowExecutionId: execution.id, workflowStageIndex: 1.5 } },
      { name: "execution that does not exist", metadata: { workflowDeliverable: true, workflowExecutionId: "exec_missing", workflowStageIndex: 0 } },
    ];

    for (const testCase of cases) {
      const task = h.store.createTaskWithCoordinator(
        { title: testCase.name, description: "", priority: 100, metadata: testCase.metadata, planningDetail: "" },
        h.coordinator,
      );
      // The transition itself must still succeed for every case.
      const moved = h.store.transition(task.id, "BACKLOG");
      assert.equal(moved.status, "BACKLOG", `${testCase.name}: transition must succeed`);
    }

    assert.equal(activityRows(h.db, execution.id).length, 0, "no invalid-metadata task may record activity");
    assert.equal(activityRows(h.db, "exec_missing").length, 0);
  } finally {
    h.close();
  }
});

// ——— resilience: recording failures never break transitions —————————————————

void test("task activity: activity storage failures never break task transitions", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, [{ id: "st_a", name: "Plan" }]);
    const execution = createExecution(h.db, workflow);
    const taskId = createDeliverable(h, execution.id, workflow.id);

    // Simulate a storage failure for the activity table: every recording
    // attempt throws internally and is caught, so the transition completes.
    h.db.exec("DROP TABLE workflow_activity");

    const moved = h.store.transition(taskId, "BACKLOG");
    assert.equal(moved.status, "BACKLOG", "the transition must succeed despite the activity failure");

    // The task transition and its audit event still persisted. Creation also
    // records a `created` event, so select the transition event explicitly.
    const events = h.db
      .prepare("SELECT from_state, to_state FROM task_events WHERE task_id = ? AND event_type = 'transition'")
      .all(taskId) as SqlRow[];
    assert.equal(events.length, 1, "the transition audit event must persist");
    assert.equal(String(events[0]?.from_state), "DISCOVERED");
    assert.equal(String(events[0]?.to_state), "BACKLOG");
  } finally {
    h.close();
  }
});