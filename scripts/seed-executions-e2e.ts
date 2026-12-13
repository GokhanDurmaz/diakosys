/**
 * Deterministic fixtures for the Phase 2E Executions & Agents Playwright suite
 * (frontend/e2e/executions.spec.ts and frontend/e2e/agents.spec.ts).
 *
 * Usage:
 *   1. node scripts/seed-executions-e2e.ts
 *   2. DIAKOSYS_ORCHESTRATOR_DB=.executions-e2e.db E2E_FIXTURE_PORT=3101 \
 *        node scripts/analytics-e2e-server.ts
 *   3. cd frontend && npm run dev
 *   4. cd frontend && npx playwright test e2e/executions.spec.ts
 *
 * The suite uses its own database on purpose: the analytics fixtures on port
 * 3100 are asserted with exact totals by analytics.spec.ts, and adding running
 * executions there would break those assertions.
 *
 * The script is idempotent: it clears the fixture tables before inserting.
 */

import path from "node:path";
import { applyMigrations, closeDatabase, openDatabase } from "../src/db.ts";
import { createExecutionTables, createWorkflowsTable } from "../src/workflow.ts";
import { initEventBus } from "../src/events.ts";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const T = (offsetMs: number) => NOW + offsetMs;

const dbPath = path.join(process.cwd(), ".executions-e2e.db");
const db = openDatabase(dbPath);
applyMigrations(db);
createWorkflowsTable(db);
createExecutionTables(db);
initEventBus(db);

// Children first: execution_stages cascade from workflow_executions and
// workflow_stages from workflows.
db.exec(
  "DELETE FROM execution_stages; DELETE FROM workflow_executions; DELETE FROM workflow_stages; DELETE FROM workflows;",
);

db.prepare(
  `INSERT INTO workflows (id, name, description, project_directory, created_at, updated_at)
   VALUES ('wf_exec_e2e', 'E2E Orchestration Workflow', 'Fixture workflow for the Executions page', '', ?, ?)`,
).run(T(-5 * DAY), T(-5 * DAY));

const insStage = db.prepare(
  `INSERT INTO workflow_stages (id, workflow_id, name, description, instructions, agent_assignments, conditions, order_index)
   VALUES (?, 'wf_exec_e2e', ?, '', '', ?, '{}', ?)`,
);
insStage.run("stg_plan", "Plan", '["plan"]', 0);
insStage.run("stg_build", "Build", '["build"]', 1);

const insExec = db.prepare(
  `INSERT INTO workflow_executions
     (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
insExec.run("exec_running", "wf_exec_e2e", "running", 1, 2, T(-30 * MIN), null, T(-20 * MIN), null, 0);
insExec.run("exec_clean", "wf_exec_e2e", "completed", 2, 2, T(-2 * HOUR), T(-2 * HOUR) + 45_000, T(-2 * HOUR) + 45_000, null, 0);
insExec.run("exec_retried", "wf_exec_e2e", "completed", 2, 2, T(-4 * HOUR), T(-4 * HOUR) + 120_000, T(-4 * HOUR) + 120_000, null, 2);
insExec.run("exec_failed", "wf_exec_e2e", "failed", 1, 2, T(-1 * DAY), T(-1 * DAY) + 90_000, T(-1 * DAY) + 90_000, "stage prompt failed: no VERDICT line", 3);
insExec.run("exec_cancelled", "wf_exec_e2e", "cancelled", 1, 2, T(-3 * DAY), T(-3 * DAY) + 10_000, T(-3 * DAY) + 10_000, null, 0);
insExec.run("exec_unassigned", "wf_exec_e2e", "completed", 2, 2, T(-2 * DAY), T(-2 * DAY) + 60_000, T(-2 * DAY) + 60_000, null, 0);
insExec.run("exec_no_stages", "wf_exec_e2e", "completed", 0, 0, T(-6 * HOUR), T(-6 * HOUR) + 2_000, T(-6 * HOUR) + 2_000, null, 0);
// Failed with one attempt spent, so the Retry affordance is still available.
insExec.run("exec_retryable", "wf_exec_e2e", "failed", 1, 2, T(-5 * HOUR), T(-5 * HOUR) + 70_000, T(-5 * HOUR) + 70_000, "stage prompt failed: model unavailable", 1);

// A second workflow exists so the cancel test can mutate a running execution
// without changing the counts asserted by the read-only tests.
db.prepare(
  `INSERT INTO workflows (id, name, description, project_directory, created_at, updated_at)
   VALUES ('wf_cancel_e2e', 'Cancel Fixture Workflow', 'Fixture workflow used by the cancel test', '', ?, ?)`,
).run(T(-5 * DAY), T(-5 * DAY));
db.prepare(
  `INSERT INTO workflow_stages (id, workflow_id, name, description, instructions, agent_assignments, conditions, order_index)
   VALUES ('stg_cancel', 'wf_cancel_e2e', 'Deploy', '', '', '["build"]', '{}', 0)`,
).run();
insExec.run("exec_cancel_running", "wf_cancel_e2e", "running", 0, 1, T(-40 * MIN), null, T(-40 * MIN), null, 0);
db.prepare(
  `INSERT INTO execution_stages (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error, retry_history)
   VALUES ('es_cancel_0', 'exec_cancel_running', 0, 'running', '["build"]', ?, NULL, NULL, '[]')`,
).run(T(-40 * MIN));

// A "running" execution is only credible to the recovery service when it has a
// live executor lease; ownerless running rows are treated as abandoned and are
// failed by the startup recovery pass. Give the fixture rows a valid lease so
// the page can show a genuine in-progress execution.
db.prepare(
  `UPDATE workflow_executions
   SET executor_owner = 'fixture_executor', executor_lease_expires_at = ?, exec_gen = 1
   WHERE id IN ('exec_running', 'exec_cancel_running')`,
).run(NOW + 12 * HOUR);

interface StageSeed {
  id: string;
  executionId: string;
  stageIndex: number;
  status: "pending" | "running" | "success" | "failed";
  agents: string[];
  startedAt: number | null;
  completedAt: number | null;
  error: string | null;
  retryHistory: unknown[];
}

const insStageRow = db.prepare(
  `INSERT INTO execution_stages
     (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error, retry_history)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);

const stages: StageSeed[] = [
  // Running execution: stage 1 finished, stage 2 in flight.
  { id: "es_running_0", executionId: "exec_running", stageIndex: 0, status: "success", agents: ["build"], startedAt: T(-30 * MIN), completedAt: T(-20 * MIN), error: null, retryHistory: [] },
  { id: "es_running_1", executionId: "exec_running", stageIndex: 1, status: "running", agents: ["plan"], startedAt: T(-20 * MIN), completedAt: null, error: null, retryHistory: [] },

  // Clean completed execution.
  { id: "es_clean_0", executionId: "exec_clean", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-2 * HOUR), completedAt: T(-2 * HOUR) + 20_000, error: null, retryHistory: [] },
  { id: "es_clean_1", executionId: "exec_clean", stageIndex: 1, status: "success", agents: ["build"], startedAt: T(-2 * HOUR) + 20_000, completedAt: T(-2 * HOUR) + 45_000, error: null, retryHistory: [] },

  // Completed after two successful retries.
  { id: "es_retried_0", executionId: "exec_retried", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-4 * HOUR), completedAt: T(-4 * HOUR) + 80_000, error: null, retryHistory: [
    { attempt: 1, error: "transient model error", started_at: T(-4 * HOUR) - 20_000 },
    { attempt: 2, error: "transient model error", started_at: T(-4 * HOUR) - 10_000 },
  ] },
  { id: "es_retried_1", executionId: "exec_retried", stageIndex: 1, status: "success", agents: ["build"], startedAt: T(-4 * HOUR) + 80_000, completedAt: T(-4 * HOUR) + 120_000, error: null, retryHistory: [] },

  // Failed with the execution-wide retry budget exhausted.
  { id: "es_failed_0", executionId: "exec_failed", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-1 * DAY), completedAt: T(-1 * DAY) + 30_000, error: null, retryHistory: [] },
  { id: "es_failed_1", executionId: "exec_failed", stageIndex: 1, status: "failed", agents: ["build"], startedAt: T(-1 * DAY) + 30_000, completedAt: T(-1 * DAY) + 90_000, error: "stage prompt failed: no VERDICT line", retryHistory: [
    { attempt: 1, error: "timeout waiting for model", started_at: T(-1 * DAY) + 30_000 },
    { attempt: 2, error: "timeout waiting for model", started_at: T(-1 * DAY) + 50_000 },
    { attempt: 3, error: "timeout waiting for model", started_at: T(-1 * DAY) + 70_000 },
  ] },

  // Failed with one retry attempt spent: the Retry affordance is still available.
  { id: "es_retryable_0", executionId: "exec_retryable", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-5 * HOUR), completedAt: T(-5 * HOUR) + 30_000, error: null, retryHistory: [] },
  { id: "es_retryable_1", executionId: "exec_retryable", stageIndex: 1, status: "failed", agents: ["build"], startedAt: T(-5 * HOUR) + 30_000, completedAt: T(-5 * HOUR) + 70_000, error: "stage prompt failed: model unavailable", retryHistory: [
    { attempt: 1, error: "model unavailable", started_at: T(-5 * HOUR) + 30_000 },
  ] },

  // Cancelled before the second stage started.
  { id: "es_cancelled_0", executionId: "exec_cancelled", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-3 * DAY), completedAt: T(-3 * DAY) + 5_000, error: null, retryHistory: [] },
  { id: "es_cancelled_1", executionId: "exec_cancelled", stageIndex: 1, status: "pending", agents: ["build"], startedAt: null, completedAt: null, error: null, retryHistory: [] },

  // Completed with a stage that has no agent assignment.
  { id: "es_unassigned_0", executionId: "exec_unassigned", stageIndex: 0, status: "success", agents: ["plan"], startedAt: T(-2 * DAY), completedAt: T(-2 * DAY) + 30_000, error: null, retryHistory: [] },
  { id: "es_unassigned_1", executionId: "exec_unassigned", stageIndex: 1, status: "success", agents: [], startedAt: T(-2 * DAY) + 30_000, completedAt: T(-2 * DAY) + 60_000, error: null, retryHistory: [] },
];

for (const stage of stages) {
  insStageRow.run(
    stage.id,
    stage.executionId,
    stage.stageIndex,
    stage.status,
    JSON.stringify(stage.agents),
    stage.startedAt,
    stage.completedAt,
    stage.error,
    JSON.stringify(stage.retryHistory),
  );
}

const counts = {
  workflows: (db.prepare("SELECT COUNT(*) c FROM workflows").get() as { c: number }).c,
  executions: (db.prepare("SELECT COUNT(*) c FROM workflow_executions").get() as { c: number }).c,
  stages: (db.prepare("SELECT COUNT(*) c FROM execution_stages").get() as { c: number }).c,
  migration: (db.prepare("SELECT MAX(version) v FROM schema_info").get() as { v: number }).v,
};
console.log("seeded executions fixtures:", JSON.stringify(counts));
closeDatabase(db);
