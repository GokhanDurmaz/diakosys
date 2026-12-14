/**
 * Deterministic fixtures for the Phase 2D Analytics & Observability Playwright
 * suite (frontend/e2e/analytics.spec.ts).
 *
 * Usage:
 *   1. node scripts/seed-analytics-e2e.ts            (writes .analytics-e2e.db)
 *   2. DIAKOSYS_ORCHESTRATOR_DB=.analytics-e2e.db node src/server/api.ts
 *   3. cd frontend && npm run dev                    (proxies /api to :3000)
 *   4. cd frontend && npx playwright test e2e/analytics.spec.ts
 *
 * The script is idempotent: it clears the analytics tables before inserting,
 * so re-running it never duplicates fixtures.
 */

import path from "node:path";
import { applyMigrations, closeDatabase, openDatabase } from "../src/db.ts";
import { createExecutionTables, createWorkflowsTable } from "../src/workflow.ts";
import { initEventBus } from "../src/events.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const T = (offsetMs: number) => NOW + offsetMs;

const dbPath = path.join(process.cwd(), ".analytics-e2e.db");
const db = openDatabase(dbPath);
applyMigrations(db);
createWorkflowsTable(db);
createExecutionTables(db);
initEventBus(db);

// Child tables first: task_events and execution_stages reference tasks and
// workflow_executions with foreign keys.
db.exec(
  "DELETE FROM task_events; DELETE FROM execution_stages; DELETE FROM sse_events; DELETE FROM workflow_executions; DELETE FROM tasks;",
);

db.prepare(
  `INSERT OR IGNORE INTO workflows (id, name, description, project_directory, created_at, updated_at)
   VALUES ('wf_e2e', 'E2E Analytics Workflow', '', '', ?, ?)`,
).run(T(-2 * DAY), T(-2 * DAY));

// 6 executions: 4 completed, 1 failed, 1 cancelled, none running.
// Durations of the 5 that finished: 1000, 2000, 3000, 1500, 1000 → average 1700.
const insExec = db.prepare(
  `INSERT INTO workflow_executions
     (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, retry_attempts)
   VALUES (?, 'wf_e2e', ?, 0, 1, ?, ?, ?, ?)`,
);
insExec.run("ex_ok1", "completed", T(-2 * DAY), T(-2 * DAY) + 1000, T(-2 * DAY) + 1000, 0);
insExec.run("ex_ok2", "completed", T(-2 * DAY) + 3_600_000, T(-2 * DAY) + 3_600_000 + 2000, T(-2 * DAY) + 3_600_000 + 2000, 0);
insExec.run("ex_ok3", "completed", T(-3 * DAY), T(-3 * DAY) + 3000, T(-3 * DAY) + 3000, 3);
insExec.run("ex_bad", "failed", T(-3 * DAY) + 7_200_000, T(-3 * DAY) + 7_200_000 + 1500, T(-3 * DAY) + 7_200_000 + 1500, 0);
insExec.run("ex_cancel", "cancelled", T(-3 * DAY), null, T(-3 * DAY), 0);
insExec.run("ex_recent", "completed", T(-6 * 3_600_000), T(-6 * 3_600_000) + 1000, T(-6 * 3_600_000) + 1000, 0);

// 5 stages: build ×4 (2 success, 2 failed), plan ×1 (running), 1 unassigned.
const insStage = db.prepare(
  `INSERT INTO execution_stages
     (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error)
   VALUES (?, ?, 0, ?, ?, ?, ?, ?)`,
);
insStage.run("st1", "ex_ok1", "success", '["build"]', T(-2 * DAY), T(-2 * DAY) + 1000, null);
insStage.run("st2", "ex_bad", "failed", '["build"]', T(-3 * DAY) + 7_200_000, T(-3 * DAY) + 7_200_000 + 800, "stage prompt failed");
insStage.run("st3", "ex_ok3", "success", '["build","plan"]', T(-1 * DAY), T(-1 * DAY) + 600, null);
insStage.run("st5", "ex_cancel", "success", '[]', T(-3 * DAY), T(-3 * DAY) + 300, null);
insStage.run(
  "st6",
  "ex_bad",
  "failed",
  '["build"]',
  T(-3 * DAY) + 9_000_000,
  T(-3 * DAY) + 9_000_000 + 200,
  "upstream api_key: sk-AbcdEfgh123456 leaked in error",
);

// 5 tasks: 3 DONE (only 2 with transition events), 2 BACKLOG.
const insTask = db.prepare(
  `INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, attempts)
   VALUES (?, ?, '', ?, 0, ?, ?, 0)`,
);
const insTaskEvent = db.prepare(
  `INSERT INTO task_events (task_id, event_type, from_state, to_state, detail, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
insTask.run("t1", "E2E task one", "DONE", T(-2 * DAY), T(-2 * DAY) + 5000);
insTaskEvent.run("t1", "transition", "READY", "DONE", "completed", T(-2 * DAY) + 5000);
insTask.run("t2", "E2E task two", "DONE", T(-2 * DAY) + 86400, T(-2 * DAY) + 86400 + 8000);
insTaskEvent.run("t2", "transition", "IN_PROGRESS", "DONE", "first completion", T(-2 * DAY) + 86400 + 8000);
insTaskEvent.run("t2", "transition", "DONE", "DONE", "replayed completion", T(-2 * DAY) + 86400 + 9000);
insTask.run("t3", "E2E task three", "DONE", T(-1 * DAY), T(-1 * DAY) + 1000);
insTask.run("t4", "E2E task four", "BACKLOG", T(-1 * DAY) + 7_200_000, T(-1 * DAY) + 7_200_000);
insTask.run("t5", "E2E old task", "BACKLOG", T(-10 * DAY), T(-10 * DAY));

// 12 events inside the default 7-day explorer window: 5 task.created,
// 5 task.transitioned, 1 credential-shaped payload, 1 malformed payload.
const insSse = db.prepare(
  `INSERT INTO sse_events (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
   VALUES (?, ?, ?, ?, ?, ?, 1)`,
);
for (let i = 1; i <= 10; i += 1) {
  const type = i % 2 === 1 ? "task.created" : "task.transitioned";
  insSse.run(
    `evt_e2e_${i}`,
    T(-DAY + i * 1000),
    type,
    "task",
    `task_page_${i}`,
    JSON.stringify({ taskId: `task_page_${i}`, agentId: i % 2 === 0 ? "build" : "plan" }),
  );
}
insSse.run(
  "evt_e2e_secret",
  T(-DAY + 11000),
  "workflow.activity",
  "execution",
  "exec_secret",
  JSON.stringify({ text: "connecting with api_key: abc123xyz and Bearer SuperToken999" }),
);
insSse.run("evt_e2e_malformed", T(-DAY + 12000), "workflow.activity", "execution", "exec_malformed", "{broken");

// 120 events 20 days back, outside the default explorer window. They exist so
// the UI pagination tests can exercise pages larger than 100 rows and sort
// across several page boundaries.
for (let i = 1; i <= 120; i += 1) {
  insSse.run(
    `evt_bulk_${i}`,
    T(-20 * DAY) + i * 1000,
    "task.created",
    "task",
    `task_bulk_${i}`,
    JSON.stringify({ taskId: `task_bulk_${i}`, agentId: "build" }),
  );
}

const counts = {
  executions: (db.prepare("SELECT COUNT(*) c FROM workflow_executions").get() as { c: number }).c,
  stages: (db.prepare("SELECT COUNT(*) c FROM execution_stages").get() as { c: number }).c,
  tasks: (db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c,
  events: (db.prepare("SELECT COUNT(*) c FROM sse_events").get() as { c: number }).c,
  migration: (db.prepare("SELECT MAX(version) v FROM schema_info").get() as { v: number }).v,
};
console.log("seeded:", JSON.stringify(counts));
closeDatabase(db);
