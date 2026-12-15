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
import { eventBus } from "../src/events.ts";
import type { EventEnvelope } from "../src/events.ts";
import { WorkflowRecoveryService } from "../src/workflow-recovery-service.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { TaskStore } from "../src/store.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";
import type { SqlRow } from "../src/sql-row.ts";
import { coordinatorAuth } from "./helpers.ts";

/** Execution row as recovery writes it. */
function executionRow(db: DatabaseSync, executionId: string): SqlRow {
  const row = db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(executionId) as
    | SqlRow
    | undefined;
  if (!row) throw new Error(`execution ${executionId} is missing from workflow_executions`);
  return row;
}

/** Stage rows for an execution, ordered by stage index. */
function stageRows(db: DatabaseSync, executionId: string): SqlRow[] {
  return db.prepare(`SELECT * FROM execution_stages WHERE execution_id = ? ORDER BY stage_index`).all(executionId) as unknown as SqlRow[];
}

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
  opts: { id: string; name: string; stages: { id: string; name: string }[] },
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

void test("recovery: a running execution with a valid lease is not recovered", () => {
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

void test("recovery: a recently renewed lease is not recovered", () => {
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

void test("recovery: an expired lease is recovered", () => {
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
    const execRowAfter = executionRow(h.db, execution.id);
    assert.equal(String(execRowAfter.status), "failed", "Execution should be marked failed");
    assert.equal(execRowAfter.executor_owner, null, "Executor owner should be cleared");
    assert.equal(execRowAfter.executor_lease_expires_at, 0, "Lease should be cleared");

    // Verify stage is now failed (was pending, now failed)
    const stages = stageRows(h.db, execution.id);
    assert.equal(stages.length, 1, "Should have one stage");
    assert.equal(String(stages[0]?.status), "failed", "Stage should be marked failed");
  } finally {
    h.close();
  }
});

void test("recovery: a fresh null-owner execution is inside the ownership-acquisition window", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_noowner_fresh",
      name: "Fresh No Owner Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // createExecution inserts running with NULL ownership and leaves it for
    // the launcher to claim. That window must never be treated as abandoned.
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = NULL, executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(Date.now(), Date.now(), execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 0, "Fresh ownerless execution must be protected");
    assert.equal(report.skipped.length, 1);
    assert.equal(report.skipped[0]?.cause, "ownership-acquisition window still open");

    const execRowAfter = executionRow(h.db, execution.id);
    assert.equal(String(execRowAfter.status), "running", "Execution must remain running");
    const stages = stageRows(h.db, execution.id);
    assert.equal(String(stages[0]?.status), "pending", "Stages must remain pending");
  } finally {
    h.close();
  }
});

void test("recovery: a stale null-owner execution is recovered after the grace period", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_noowner",
      name: "No Owner Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    // Older than the recovery grace (the execution lease TTL passed to the
    // pass): ownership was never acquired and no activity happened since.
    const stale = Date.now() - 130_000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = NULL, executor_lease_expires_at = ?, started_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(0, stale, stale, execution.id);

    const now = Date.now();
    h.db.prepare(
      `UPDATE execution_stages
       SET status = 'running', started_at = ?
       WHERE execution_id = ?`,
    ).run(now, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 1, "Should recover a stale ownerless execution");
    assert.deepEqual(report.recoveredExecutionIds, [execution.id]);
    assert.equal(report.skipped.length, 0);

    const execRowAfter = executionRow(h.db, execution.id);
    assert.equal(String(execRowAfter.status), "failed");
    assert.equal(execRowAfter.executor_owner, null);
  } finally {
    h.close();
  }
});

// ——— Data integrity ——————————————————————————————————————————————————————

void test("recovery: completed stages remain completed", () => {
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

    // This execution is abandoned: its executor lease expired.
    const expiredTime = Date.now() - 60_000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);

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
    const stages = stageRows(h.db, execution.id);
    assert.equal(stages.length, 2);
    assert.equal(String(stages[0]?.status), "success", "Completed stage should remain success");
    assert.equal(stages[0]?.output, "output from stage 1", "Output should be preserved");
    
    // Second stage should be failed
    assert.equal(String(stages[1]?.status), "failed", "Running stage should be marked failed");
  } finally {
    h.close();
  }
});

void test("recovery: does not re-execute completed stages", () => {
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

    // Backdate ownership so recovery would consider the execution abandoned,
    // then verify the all-stages-success guard still leaves it untouched.
    const stale = Date.now() - 130_000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = NULL, executor_lease_expires_at = 0, started_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(stale, stale, execution.id);

    const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);

    assert.equal(report.recovered, 0, "Should not recover fully completed execution");
    assert.equal(report.skipped[0]?.cause, "all stages already completed");
    
    // Verify stages are unchanged
    const stages = stageRows(h.db, execution.id);
    assert.equal(stages.length, 2);
    assert.equal(String(stages[0]?.status), "success");
    assert.equal(String(stages[1]?.status), "success");
  } finally {
    h.close();
  }
});

// ——— Concurrency and idempotency ————————————————————————————————————————

void test("recovery: idempotent - repeated calls produce same result", () => {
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
    const execRowAfter = executionRow(h.db, execution.id);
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

void test("recovery: publishes exactly one workflow.failed event per recovered execution", () => {
  const h = setup();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_event",
      name: "Event Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    const expiredTime = Date.now() - 60_000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);
    h.db.prepare(
      `UPDATE execution_stages SET status = 'running', started_at = ? WHERE execution_id = ?`,
    ).run(Date.now(), execution.id);

    const events: EventEnvelope[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.aggregateId === execution.id) events.push(event);
    });

    try {
      const report = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
      assert.equal(report.recovered, 1);
      assert.deepEqual(report.recoveredExecutionIds, [execution.id]);

      const failed = events.filter((event) => event.eventType === "workflow.failed");
      assert.equal(failed.length, 1, "exactly one recovery event");
      assert.equal(failed[0]?.payload.reason, "recovery");
      assert.equal(failed[0]?.payload.cause, "lease-expired");

      // A second pass sees no running execution and must not publish again.
      const second = recoverWorkflowExecutions(h.db, h.coordinator, 120_000);
      assert.equal(second.recovered, 0);
      assert.equal(
        events.filter((event) => event.eventType === "workflow.failed").length,
        1,
        "no duplicate event on an idempotent pass",
      );
    } finally {
      unsubscribe();
    }
  } finally {
    h.close();
  }
});

void test("recovery: handles concurrent recovery attempts safely", () => {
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

    // Run recovery twice back to back. recoverWorkflowExecutions is
    // synchronous, so the two calls cannot interleave: this is the
    // "second run sees the execution already failed" case.
    const results = [
      recoverWorkflowExecutions(h.db, h.coordinator, 120_000),
      recoverWorkflowExecutions(h.db, h.coordinator, 120_000),
    ];

    // Both calls should succeed but only one should report recovery
    // The second call will see the execution as already failed
    const totalRecovered = results.reduce((sum, r) => sum + r.recovered, 0);
    assert.ok(totalRecovered >= 1, "At least one recovery should occur");
    
    // Verify execution is failed (not corrupted)
    const execRowAfter = executionRow(h.db, execution.id);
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

void test("recovery: handles execution with no stages gracefully", () => {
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
    const cause = report.skipped[0]?.cause ?? "";
    const expectedCauses = [
      "workflow has no stages",
      "all stages already completed",
      "no running stages",
    ];
    assert.ok(
      expectedCauses.some((expected) => cause.includes(expected)),
      `unexpected skip cause: ${cause}`,
    );
  } finally {
    h.close();
  }
});

// ——— service lifecycle ————————————————————————————————————————————————————

function freeCoordinatorLock(db: DatabaseSync): void {
  db.prepare(
    "UPDATE instance_locks SET owner = '', generation = generation + 1, expires_at = 0 WHERE id = 1",
  ).run();
}

void test("recovery service: startup pass recovers once and stop is idempotent", async () => {
  const h = setup();
  try {
    freeCoordinatorLock(h.db);
    const workflow = makeWorkflow(h.db, {
      id: "wf_service",
      name: "Service Workflow",
      stages: [{ id: "st1", name: "Stage 1" }],
    });
    const execution = createExecution(h.db, workflow);

    const expiredTime = Date.now() - 60_000;
    h.db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'old-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expiredTime, expiredTime, execution.id);
    h.db.prepare(
      `UPDATE execution_stages SET status = 'running', started_at = ? WHERE execution_id = ?`,
    ).run(Date.now(), execution.id);

    const reports: WorkflowRecoveryReport[] = [];
    const service = new WorkflowRecoveryService({
      db: h.db,
      adapterFactory: () => new MockOpenCodeAdapter(() => "unused"),
      executionLeaseTtlMs: 120_000,
      checkIntervalMs: 1_000,
      onRecovery: (report) => reports.push(report),
    });

    service.start();
    assert.equal(reports.length, 1, "startup pass runs immediately");
    assert.equal(reports[0]?.recovered, 1);
    assert.deepEqual(reports[0]?.recoveredExecutionIds, [execution.id]);
    assert.equal(service.isPassInFlight(), false);

    service.stop();
    service.stop(); // idempotent
    service.start(); // a stopped service stays stopped
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(reports.length, 1, "no pass runs after stop");

    const execRowAfter = executionRow(h.db, execution.id);
    assert.equal(String(execRowAfter.status), "failed");
  } finally {
    h.close();
  }
});

void test("recovery service: a non-positive check interval is rejected", () => {
  const h = setup();
  try {
    for (const checkIntervalMs of [0, -1, Number.NaN]) {
      assert.throws(
        () =>
          new WorkflowRecoveryService({
            db: h.db,
            adapterFactory: () => new MockOpenCodeAdapter(() => "unused"),
            executionLeaseTtlMs: 120_000,
            checkIntervalMs,
          }),
        /checkIntervalMs must be a positive number/,
      );
    }
  } finally {
    h.close();
  }
});
