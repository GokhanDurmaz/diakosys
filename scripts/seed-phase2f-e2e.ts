/**
 * Deterministic fixtures for the Phase 2F Overview & Backlog Playwright suite
 * (frontend/e2e/overview.spec.ts and frontend/e2e/backlog.spec.ts).
 *
 * Usage:
 *   1. node scripts/seed-phase2f-e2e.ts            (writes .phase2f-e2e.db)
 *   2. DIAKOSYS_ORCHESTRATOR_DB=.phase2f-e2e.db E2E_FIXTURE_PORT=3103 \
 *        node scripts/analytics-e2e-server.ts
 *   3. cd frontend && npm run dev
 *   4. cd frontend && npx playwright test e2e/overview.spec.ts e2e/backlog.spec.ts
 *
 * The suite needs its own database because Overview and Backlog assert exact
 * task, execution and run counts, while other specs mutate the shared E2E
 * database. The script is idempotent: it clears the fixture tables first.
 *
 * Fixture shape (timestamps relative to the script run):
 *   - 41 tasks. 40 created inside the last 3 days, 1 created 13 days ago, so the
 *     7-day window metrics and the all-time snapshot can be told apart.
 *   - BACKLOG holds 17 tasks while the other columns hold 1-6 each, which lets
 *     the Backlog layout be measured with one deliberately crowded column.
 *   - 7 DONE tasks: 4 completed inside the window, 1 completed 12 days ago, and
 *     2 with no transition event at all (the documented analytics limitation).
 *     Every recorded completion carries a result note in the event detail and in
 *     execution metadata, which is what the completed-task history displays.
 *   - 6 workflow executions: 5 started inside the last 7 days, 1 outside it.
 *   - 3 discovery runs: running, completed and failed.
 */

import path from "node:path";
import { applyMigrations, closeDatabase, openDatabase } from "../src/db.ts";
import { createExecutionTables, createWorkflowsTable } from "../src/workflow.ts";
import { initEventBus } from "../src/events.ts";
import { ensureEventsTable } from "../src/event-storage.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const T = (offsetMs: number) => NOW + offsetMs;

const dbPath = path.join(process.cwd(), process.env.PHASE2F_E2E_DB ?? ".phase2f-e2e.db");
const db = openDatabase(dbPath);
applyMigrations(db);
createWorkflowsTable(db);
createExecutionTables(db);
initEventBus(db);
ensureEventsTable(db);

// The SSE endpoint replays stored events on a new connection, so the fixture is
// only deterministic when the event log is cleared together with the tables.
db.exec(
  `DELETE FROM sse_events;
   DELETE FROM task_events;
   DELETE FROM execution_stages;
   DELETE FROM workflow_executions;
   DELETE FROM workflows;
   DELETE FROM discovery_runs;
   DELETE FROM tasks;`,
);

const insTask = db.prepare(
  `INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, attempts)
   VALUES (?, ?, '', ?, ?, ?, ?, 0)`,
);
const insTaskEvent = db.prepare(
  `INSERT INTO task_events (task_id, event_type, from_state, to_state, detail, created_at)
   VALUES (?, ?, ?, ?, ?, ?)`,
);

// ——— task columns: one crowded column and several sparse ones ———
const statePlan: { state: string; count: number }[] = [
  { state: "DISCOVERED", count: 2 },
  { state: "BACKLOG", count: 17 },
  { state: "READY", count: 4 },
  { state: "IN_PROGRESS", count: 3 },
  { state: "REVIEW", count: 2 },
  { state: "VERIFYING", count: 1 },
  { state: "BLOCKED", count: 3 },
  { state: "FAILED", count: 2 },
  { state: "DONE", count: 6 },
];

let taskIndex = 0;
const createdById = new Map<string, number>();
const totalPlanned = statePlan.reduce((sum, s) => sum + s.count, 0);
for (const { state, count } of statePlan) {
  for (let i = 0; i < count; i += 1) {
    taskIndex += 1;
    const id = `p2f_task_${taskIndex}`;
    // Spread creations over the last 3 days, ending well before "now" so the
    // window-scoped counters do not depend on millisecond rounding. The newest
    // task is created last so Overview's "recent tasks" order is deterministic.
    const createdAt = T(-(3 * DAY) + taskIndex * (3 * DAY / (totalPlanned + 1)));
    insTask.run(id, `Phase 2F task ${taskIndex} (${state})`, state, taskIndex % 5, createdAt, createdAt);
    createdById.set(id, createdAt);
  }
}

// One task created outside the 7-day analysis window: it must still appear in
// the all-time task snapshot but not in the window-scoped counters.
const oldTaskId = "p2f_task_old";
const oldCreatedAt = T(-13 * DAY);
insTask.run(oldTaskId, "Phase 2F task created outside the window", "BACKLOG", 3, oldCreatedAt, oldCreatedAt);
createdById.set(oldTaskId, oldCreatedAt);

// ——— completion events for the DONE tasks ———
const doneIds = db
  .prepare("SELECT id FROM tasks WHERE status = 'DONE' ORDER BY created_at ASC")
  .all()
  .map((row) => String(row.id));

/**
 * Result notes recorded when a task is closed. They are written twice, exactly
 * as the completion workflow does: as the transition event detail and as
 * `completionNote` in execution metadata, so the completed-task history is
 * asserted against persisted rows rather than invented data.
 */
const setCompletionNote = db.prepare("UPDATE tasks SET execution_metadata = ? WHERE id = ?");

// Four completions inside the window with known durations (2h, 3h, 4h, 5h) so
// the average completion duration asserted by the tests is exact.
const inWindowCompletions = [
  { duration: 2 * HOUR, note: "Result: pipeline contract tests added and green" },
  { duration: 3 * HOUR, note: "Result: SSE reconnect handled, regression covered" },
  { duration: 4 * HOUR, note: "Result: board layout fixed, columns measured in Playwright" },
  { duration: 5 * HOUR, note: "Result: drawer deep links verified on mobile and desktop" },
];

// doneIds[4] is the one completed 12 days ago (outside the 7-day window) and
// doneIds[5] gets no note at all on purpose.
if (doneIds.length < inWindowCompletions.length + 2) {
  throw new Error(
    `phase2f fixture expects at least ${inWindowCompletions.length + 2} DONE tasks, found ${doneIds.length}`,
  );
}

for (const [index, { duration, note }] of inWindowCompletions.entries()) {
  const id = doneIds[index]!;
  const completedAt = createdById.get(id)! + duration;
  insTaskEvent.run(id, "transition", "IN_PROGRESS", "DONE", note, completedAt);
  db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(completedAt, id);
  setCompletionNote.run(JSON.stringify({ completionNote: note, completedAt }), id);
}

// One DONE task whose completion happened 12 days ago: outside the 7-day window.
// The length guard above guarantees index 4 exists.
const lateId = doneIds[4]!;
const lateNote = "Result: legacy reporting migrated before the analysis window";
db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(T(-13 * DAY), T(-12 * DAY), lateId);
insTaskEvent.run(lateId, "transition", "IN_PROGRESS", "DONE", lateNote, T(-12 * DAY));
setCompletionNote.run(JSON.stringify({ completionNote: lateNote, completedAt: T(-12 * DAY) }), lateId);

// doneIds[5] intentionally has no transition event and no completion note: the
// analytics endpoint reports such tasks as a limitation instead of inventing a
// completion time, and the history list shows the missing-note fallback.

// ——— planning events for a few active tasks ———
// The detail drawer shows real history for tasks that are still on the board,
// not only for completed ones.
const planningEvents = [
  { id: "p2f_task_3", detail: "Planned: scope and acceptance criteria recorded" },
  { id: "p2f_task_20", detail: "Planned: follow-up work broken into stages" },
  { id: "p2f_task_24", detail: "Planned: waiting for a reviewer before starting" },
];
for (const event of planningEvents) {
  insTaskEvent.run(event.id, "planned", null, null, event.detail, createdById.get(event.id)!);
}

// ——— workflow executions: five inside the window, one outside ———
db.prepare(
  `INSERT INTO workflows (id, name, description, project_directory, created_at, updated_at)
   VALUES ('wf_p2f', 'Phase 2F Fixture Workflow', '', '', ?, ?)`,
).run(T(-15 * DAY), T(-15 * DAY));

const insExec = db.prepare(
  `INSERT INTO workflow_executions
     (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts)
   VALUES (?, 'wf_p2f', ?, 1, 2, ?, ?, ?, ?, ?)`,
);
insExec.run("p2f_exec_1", "completed", T(-2 * DAY), T(-2 * DAY) + 60_000, T(-2 * DAY) + 60_000, null, 0);
insExec.run("p2f_exec_2", "completed", T(-1 * DAY), T(-1 * DAY) + 120_000, T(-1 * DAY) + 120_000, null, 1);
insExec.run("p2f_exec_3", "failed", T(-1 * DAY) + HOUR, T(-1 * DAY) + HOUR + 30_000, T(-1 * DAY) + HOUR + 30_000, "stage prompt failed: no VERDICT line", 3);
insExec.run("p2f_exec_4", "completed", T(-6 * DAY), T(-6 * DAY) + 90_000, T(-6 * DAY) + 90_000, null, 0);
insExec.run("p2f_exec_5", "completed", T(-10 * DAY), T(-10 * DAY) + 45_000, T(-10 * DAY) + 45_000, null, 0);

// A running execution needs a live executor lease, otherwise the startup
// recovery pass fails it as abandoned and the Overview "running" count would
// not match the persisted rows.
const runningId = "p2f_exec_running";
insExec.run(runningId, "running", T(-3 * HOUR), null, T(-3 * HOUR), null, 0);
db.prepare(
  `UPDATE workflow_executions
   SET executor_owner = 'fixture_executor', executor_lease_expires_at = ?, exec_gen = 1
   WHERE id = ?`,
).run(NOW + 12 * HOUR, runningId);

// ——— discovery runs: three runs with different lifecycle states ———
const insRun = db.prepare(
  `INSERT INTO discovery_runs (id, started_at, finished_at, status, areas_total, areas_completed, raw_proposals, accepted, rejected, error, model)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'gpt-4o')`,
);
insRun.run("p2f_run_1", T(-1 * DAY), T(-1 * DAY) + 420_000, "completed", 4, 4, 12, 7, 5, null);
insRun.run("p2f_run_2", T(-2 * HOUR), null, "running", 3, 1, 4, 2, 1, null);
insRun.run("p2f_run_3", T(-3 * DAY), T(-3 * DAY) + 180_000, "failed", 2, 1, 3, 0, 3, "opencode adapter unavailable");

const counts = {
  tasks: (db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c,
  taskEvents: (db.prepare("SELECT COUNT(*) c FROM task_events").get() as { c: number }).c,
  executions: (db.prepare("SELECT COUNT(*) c FROM workflow_executions").get() as { c: number }).c,
  discoveryRuns: (db.prepare("SELECT COUNT(*) c FROM discovery_runs").get() as { c: number }).c,
  migration: (db.prepare("SELECT MAX(version) v FROM schema_info").get() as { v: number }).v,
};
console.log("seeded phase2f fixtures:", JSON.stringify(counts));
closeDatabase(db);
