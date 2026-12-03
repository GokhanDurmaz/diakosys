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
} from "../src/workflow.ts";
import {
  recoverWorkflowExecutions,
  type WorkflowRecoveryReport,
} from "../src/workflow-sequential-executor.ts";
import { TaskStore } from "../src/store.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";
import { coordinatorAuth } from "./helpers.ts";

interface Harness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: CoordinatorAuthority;
  close(): void;
}

function setup(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-recover-"));
  const dbPath = path.join(dir, "workflow.db");
  const db = openDatabase(dbPath);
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
  opts: { id: string; name: string; stages: Array<{ id: string; name: string }> },
) {
  return createWorkflow(db, {
    id: opts.id,
    name: opts.name,
    description: "",
    stages: opts.stages.map((s, index) => ({
      id: s.id,
      name: s.name,
      description: "",
      instructions: `run ${s.name}`,
      agentAssignments: ["agent-a"],
      order: index,
    })),
  });
}

// ——— Active execution protection ————————————————————————————————————————

test("recovery: a running execution with a valid lease is not recovered", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_protect",
      name: "Protected Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Simulate an active executor that just claimed the execution
    const now = Date.now();
    const execRow = h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'active-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(now + 60000, now, execution.id);
    
    if (!execRow) throw new Error("Failed to claim execution");

    assert.ok(Number(execRow?.changes) === 1, "Should claim execution");

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 0, "Should not recover active execution");
    assert.equal(report.skipped.length, 1, "Should skip the active execution");
    const skip0 = report.skipped[0];
    assert.ok(skip0?.executionId === execution.id);
    assert.ok(skip0?.cause === "active lease with valid owner");
  } finally {
    h.close();
  }
});

test("recovery: a recently renewed lease is not recovered", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_renew",
      name: "Renewable Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Claim the execution and set a far future expiration
    const now = Date.now();
    const execRow = h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'active-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(now + 3600000, now, execution.id); // 1 hour from now
    
    if (!execRow) throw new Error("Failed to claim execution");
    assert.ok(Number(execRow.changes) === 1);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 0, "Should not recover with valid lease");
    assert.equal(report.skipped.length, 1);
    const skip0 = report.skipped[0];
    assert.ok(skip0?.executionId === execution.id);
    assert.ok(skip0?.cause === "active lease with valid owner");
  } finally {
    h.close();
  }
});

// ——— Abandoned execution recovery ——————————————————————————————————————

test("recovery: an expired lease is recovered", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_expired",
      name: "Expired Lease Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Set an expired lease (in the past)
    const expiredTime = Date.now() - 60000; // 1 minute ago
    const execRow = h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);

    assert.ok(Number(execRow.changes) === 1);

    // Mark stage as running to simulate interrupted execution
    // Note: createExecution creates stages with 'pending' status, so we need to update them
    const now = Date.now();
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'running', started_at = ?
       WHERE execution_id = ?`,
    ).run(now, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 1, "Should recover expired lease");
    assert.equal(report.skipped.length, 0);

    // Verify execution is now failed
    const execRowAfter = h.db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(execution.id) as any;
    assert.equal(String(execRowAfter.status), "failed", "Execution should be marked failed");
    assert.equal(execRowAfter.executor_owner, null, "Executor owner should be cleared");
    assert.equal(execRowAfter.executor_lease_expires_at, 0, "Lease should be cleared");

    // Verify stage is now failed (was pending, now failed)
    const stages = h.db.prepare(`SELECT * FROM execution_stages WHERE execution_id = ?`).all(execution.id) as any[];
    assert.equal(stages.length, 1, "Should have one stage");
    assert.equal(String(stages[0].status), "failed", "Stage should be marked failed");
  } finally {
    h.close();
  }
});

test("recovery: no ownership (null executor_owner) is recovered", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_noowner",
      name: "No Owner Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Set null ownership
    const execRow = h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = NULL, executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(Date.now(), Date.now(), execution.id);

    assert.ok(Number(execRow.changes) === 1);

    // Mark stage as running (update from pending)
    const now = Date.now();
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'running', started_at = ?
       WHERE execution_id = ?`,
    ).run(now, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 1, "Should recover with no ownership");
    assert.equal(report.skipped.length, 0);

    // Verify execution is now failed
    const execRowAfter = h.db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(execution.id) as any;
    assert.equal(String(execRowAfter.status), "failed");
    assert.equal(execRowAfter.executor_owner, null);
  } finally {
    h.close();
  }
});

// ——— Data integrity ——————————————————————————————————————————————————————

test("recovery: completed stages remain completed", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_completed",
      name: "Completed Stages Workflow",
      stages: [
        { id: "st1", name: "Stage 1" },
        { id: "st2", name: "Stage 2" },
      ],
    });
    const execution = createExecution(h.db, workflow);

    // Mark first stage as successful (completed) - update from pending
    const now = Date.now();
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'success', started_at = ?, completed_at = ?, output = ?
       WHERE execution_id = ? AND stage_index = 0`,
    ).run(now, now, "output from stage 1", execution.id);

    // Mark second stage as running (interrupted)
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'running', started_at = ?
       WHERE execution_id = ? AND stage_index = 1`,
    ).run(now, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 1);

    // Verify first stage is still successful
    const stages = h.db.prepare(`SELECT * FROM execution_stages WHERE execution_id = ?`).all(execution.id) as any[];
    assert.equal(stages.length, 2);
    assert.equal(String(stages[0].status), "success", "Completed stage should remain success");
    assert.equal(stages[0].output, "output from stage 1", "Output should be preserved");
    
    // Second stage should be failed
    assert.equal(String(stages[1].status), "failed", "Running stage should be marked failed");
  } finally {
    h.close();
  }
});

test("recovery: does not re-execute completed stages", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_no_reexec",
      name: "No Re-execution Workflow",
      stages: [
        { id: "st1", name: "Stage 1" },
        { id: "st2", name: "Stage 2" },
      ],
    });
    const execution = createExecution(h.db, workflow);

    // Mark both stages as successful
    const now = Date.now();
    for (let i = 0; i < 2; i++) {
      h.db.prepare(
        `UPDATE execution_stages 
         SET status = 'success', started_at = ?, completed_at = ?, output = ?
         WHERE execution_id = ? AND stage_index = ?`,
      ).run(now, now, `output ${i}`, execution.id, i);
    }

    // Clear ownership to trigger recovery
    h.db.prepare(`UPDATE workflow_executions SET executor_owner = NULL WHERE id = ?`).run(execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 0, "Should not recover fully completed execution");
    
    // Verify stages are unchanged
    const stages = h.db.prepare(`SELECT * FROM execution_stages WHERE execution_id = ?`).all(execution.id) as any[];
    assert.equal(stages.length, 2);
    assert.equal(String(stages[0].status), "success");
    assert.equal(String(stages[1].status), "success");
  } finally {
    h.close();
  }
});

// ——— Concurrency and idempotency ————————————————————————————————————————

test("recovery: idempotent - repeated calls produce same result", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_idempotent",
      name: "Idempotent Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Set expired lease
    const expiredTime = Date.now() - 60000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);

    // Mark stage as running (update from pending)
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'running', started_at = ?
       WHERE execution_id = ?`,
    ).run(Date.now(), execution.id);

    // First recovery pass
    const report1 = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
    assert.equal(report1.recovered, 1);
    
    // Verify execution is now failed
    const execRowAfter = h.db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(execution.id) as any;
    assert.equal(String(execRowAfter.status), "failed");

    // Second recovery pass - should skip because execution is already failed
    // The recovery function only processes 'running' executions, so this will return empty report
    const report2 = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
    assert.equal(report2.recovered, 0, "Second call should not recover again");
    assert.equal(report2.skipped.length, 0, "No skipped executions - failed ones are simply not processed");
  } finally {
    h.close();
  }
});

test("recovery: handles concurrent recovery attempts safely", async () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_concurrent",
      name: "Concurrent Recovery Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Set expired lease
    const expiredTime = Date.now() - 60000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);

    // Mark stage as running
    h.db.prepare(
      `UPDATE execution_stages 
       SET status = 'running', started_at = ?
       WHERE execution_id = ?`,
    ).run(Date.now(), execution.id);

    // Run recovery twice concurrently (simulating race condition)
    const results = await Promise.all([
      recoverWorkflowExecutions(h.db, h.coordinator, 120_000),
      recoverWorkflowExecutions(h.db, h.coordinator, 120_000),
    ]);

    // Both calls should succeed but only one should report recovery
    // The second call will see the execution as already failed
    const totalRecovered = results.reduce((sum, r) => sum + r.recovered, 0);
    assert.ok(totalRecovered >= 1, "At least one recovery should occur");
    
    // Verify execution is failed (not corrupted)
    const execRowAfter = h.db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(execution.id) as any;
    assert.equal(String(execRowAfter.status), "failed");
    
    // Subsequent calls should skip
    const report1 = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
    const report2 = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
    assert.equal(report1.recovered + report2.recovered, 0, "Should not recover again");
  } finally {
    h.close();
  }
});

// ——— Startup behavior ——————————————————————————————————————————————————————————

test("recovery: handles execution with no stages gracefully", async () => {
  const h = setup();
  try {
    // Create an empty workflow
    const workflow = createWorkflow(h.db, {
      id: "wf_empty",
      name: "Empty Workflow",
      description: "",
      stages: [],
    });
    const execution = createExecution(h.db, workflow);

    // Set expired lease (edge case)
    const expiredTime = Date.now() - 60000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
    
    // Should skip because there are no stages to fail
    assert.equal(report.recovered, 0);
    assert.ok(report.skipped.length > 0);
    const firstSkip = report.skipped[0];
    assert.ok(firstSkip?.cause?.includes("all stages already completed") || 
                  firstSkip?.cause?.includes("no running stages"));
  } finally {
    h.close();
  }
});
