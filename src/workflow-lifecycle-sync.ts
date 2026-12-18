/**
 * Lifecycle-driven status synchronization for workflow deliverable tasks
 * (Issue #67, wiring corrected by Issue #75).
 *
 * The deliverable tasks decomposed from a stage's instructions (#66) are
 * tracked work items with their own lifecycle — they are NOT the stage's own
 * work units. Since Issue #75 the executor no longer drives them from the
 * forward stage moments (stage started, stage task claimed, stage completed):
 * a successfully completed analysis stage does not mean its proposed
 * follow-up deliverables were implemented, so deliverables keep their initial
 * state until something actually executes them through the established task
 * lifecycle (the runner's corridor plus the store completion API).
 *
 * What remains wired into the executor:
 * - stage failed  -> deliverables move to BLOCKED with the reason, so a
 *   failed stage never leaves deliverables ready or active;
 * - retry rewind  -> deliverables return to BACKLOG with the rewound stage.
 * Both preserve manual-move conflicts and idempotency.
 *
 * The forward steps (started/claimed/completed) remain exported: they are
 * covered by unit tests and usable programmatically, and the completion
 * corridor (IN_PROGRESS → REVIEW → VERIFYING → DONE) is the established path
 * an actually executed deliverable travels.
 *
 * Guarantees:
 * - Transitions go through TaskStore, so `task.transitioned` publishes on the
 *   bus and the Backlog board updates live through the existing SSE path.
 * - Every step is guarded by the existing state machine and idempotent: a
 *   deliverable already in or beyond the target state is skipped, so a
 *   re-delivered or older event can never regress newer state.
 * - Conflict policy (explicit): automation only moves states, never task
 *   content. A deliverable sitting in a state automation did not place it in
 *   (a manual user move) is left alone and a diagnostic is recorded (a
 *   task_events row plus a published `workflow.sync` event). User changes win.
 * - Sync failures are surfaced as diagnostics, never hidden behind success.
 * - No function here throws into the executor: every failure path records a
 *   diagnostic and continues.
 */

import type { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "./sql-row.ts";
import type { TaskState } from "./types.ts";
import type { SupportedEventType } from "./events.ts";
import { eventBus } from "./events.ts";
import { TaskStore } from "./store.ts";

/** Prefix marking a task_events detail as automation-placed (#67 sync). */
const SYNC_DETAIL_PREFIX = "workflow lifecycle sync";

/** Excerpt size for completion evidence, mirroring the stage task note. */
const COMPLETION_EXCERPT_CHARS = 400;

export interface SyncOutcome {
  /** Transitions actually applied. */
  applied: number;
  /** Idempotent skips (already in or beyond the target state). */
  skipped: number;
  /** Manual-move conflicts: diagnosed and left alone. */
  conflicts: number;
  /** Surfaced sync failures (missing task, refused transition). */
  errors: number;
}

interface DeliverableRow {
  taskId: string;
  ordinal: number;
}

/**
 * Forward lifecycle corridor. Used to answer "is this deliverable already in
 * or beyond the target state" without inventing new states. Side states
 * (DISCOVERED, BLOCKED, FAILED) are outside the corridor and never count as
 * "beyond" a corridor target.
 */
const CORRIDOR_RANK: Partial<Record<TaskState, number>> = {
  BACKLOG: 0,
  READY: 1,
  IN_PROGRESS: 2,
  REVIEW: 3,
  VERIFYING: 4,
  DONE: 5,
};

function isAtOrBeyond(target: TaskState, current: TaskState): boolean {
  if (current === "DONE") return true; // terminal: never regress
  const rank = CORRIDOR_RANK[target];
  const currentRank = CORRIDOR_RANK[current];
  if (rank === undefined || currentRank === undefined) return false;
  return currentRank >= rank;
}

function deliverablesForStage(db: DatabaseSync, executionId: string, stageIndex: number): DeliverableRow[] {
  const rows = db
    .prepare(
      `SELECT task_id, ordinal FROM workflow_decomposition_tasks
       WHERE execution_id = ? AND stage_index = ? ORDER BY ordinal`,
    )
    .all(executionId, stageIndex) as SqlRow[];
  return rows.map((row) => ({ taskId: String(row.task_id), ordinal: Number(row.ordinal) }));
}

/**
 * Publish the structured `workflow.sync` diagnostic event. Best-effort by
 * design: a diagnostics transport failure must never throw into the executor.
 */
function publishSyncEvent(
  executionId: string,
  stageIndex: number | null,
  taskId: string | null,
  kind: "conflict" | "missing-task" | "sync-error",
  message: string,
  timestamp: number,
): void {
  const event: SupportedEventType = {
    eventType: "workflow.sync",
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    timestamp,
    aggregateType: "workflow",
    aggregateId: executionId,
    payload: { executionId, stageIndex, taskId, kind, message },
    schemaVersion: 1,
  };
  eventBus.publish(event);
}

/**
 * Record a sync diagnostic so it is never silent: an audit row on the task
 * (from_state = observed state, to_state NULL because no transition happened),
 * a console line, and a structured `workflow.sync` event on the bus. The audit
 * row is best-effort — a diagnostics write failure is surfaced, never thrown.
 */
function recordDiagnostic(
  db: DatabaseSync,
  executionId: string,
  stageIndex: number | null,
  taskId: string,
  kind: "conflict" | "missing-task" | "sync-error",
  message: string,
): void {
  const now = Date.now();
  try {
    const observed = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as
      | { status: string }
      | undefined;
    db.prepare(
      `INSERT INTO task_events (task_id, event_type, from_state, to_state, detail, created_at)
       VALUES (?, 'transition', ?, NULL, ?, ?)`,
    ).run(taskId, observed?.status ?? null, `${SYNC_DETAIL_PREFIX}: ${kind} — ${message}`, now);
  } catch (err) {
    console.error(
      `[WorkflowSync] failed to record the diagnostic row for task ${taskId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  console.error(`[WorkflowSync] stage ${stageIndex ?? "-"} task ${taskId}: ${message}`);
  publishSyncEvent(executionId, stageIndex, taskId, kind, message, now);
}

/** Run one store transition; returns undefined on success, the error message on failure. */
function tryTransition(store: TaskStore, taskId: string, to: TaskState, detail: string): string | undefined {
  try {
    store.transition(taskId, to, detail);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Run one store completion; returns undefined on success, the error message on failure. */
function tryComplete(store: TaskStore, taskId: string, note: string): string | undefined {
  try {
    store.completeTask(taskId, note);
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Total wrapper for a sync step: sync functions are contractually non-throwing
 * (the executor calls them at structured lifecycle moments), so any unexpected
 * failure — a broken DB read, a malformed row — is surfaced as a console
 * diagnostic and a zeroed outcome instead of propagating into execution.
 */
function guardedSync(
  db: DatabaseSync,
  executionId: string,
  stageIndex: number | null,
  label: string,
  run: () => SyncOutcome,
): SyncOutcome {
  try {
    return run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[WorkflowSync] stage ${stageIndex ?? "-"} ${label} failed: ${message}`);
    return { applied: 0, skipped: 0, conflicts: 0, errors: 1 };
  }
}

interface StepOptions {
  target: TaskState;
  /** States automation itself places the deliverable in for this step. */
  expectedSources: readonly TaskState[];
  detail: string;
}

/**
 * One lifecycle step for every deliverable of a stage: apply `target` from an
 * expected source state, skip idempotently when already in or beyond target,
 * and diagnose-and-leave-alone on any other state (manual-move conflict).
 */
function syncSingleStep(
  db: DatabaseSync,
  store: TaskStore,
  executionId: string,
  stageIndex: number | null,
  rows: DeliverableRow[],
  options: StepOptions,
): SyncOutcome {
  const outcome: SyncOutcome = { applied: 0, skipped: 0, conflicts: 0, errors: 0 };
  for (const row of rows) {
    const task = store.getTask(row.taskId);
    if (task === undefined) {
      outcome.errors++;
      recordDiagnostic(db, executionId, stageIndex, row.taskId, "missing-task", `deliverable task ${row.taskId} no longer exists`);
      continue;
    }
    if (task.status === options.target) {
      outcome.skipped++;
      continue;
    }
    if (isAtOrBeyond(options.target, task.status)) {
      outcome.skipped++;
      continue;
    }
    if (!options.expectedSources.includes(task.status)) {
      outcome.conflicts++;
      recordDiagnostic(
        db,
        executionId,
        stageIndex,
        row.taskId,
        "conflict",
        `task is ${task.status}; automation expected ${options.expectedSources.join(" or ")} for ${options.target} — user change wins, left alone`,
      );
      continue;
    }
    const failure = tryTransition(store, row.taskId, options.target, options.detail);
    if (failure !== undefined) {
      outcome.errors++;
      recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `transition to ${options.target} refused: ${failure}`);
      continue;
    }
    outcome.applied++;
  }
  return outcome;
}

/**
 * Stage started: the stage is running, so its deliverables are genuinely
 * ready. BACKLOG → READY.
 */
export function syncDeliverablesStageStarted(db: DatabaseSync, executionId: string, stageIndex: number): SyncOutcome {
  return guardedSync(db, executionId, stageIndex, "stage-start sync", () => {
    const store = new TaskStore(db);
    const rows = deliverablesForStage(db, executionId, stageIndex);
    return syncSingleStep(db, store, executionId, stageIndex, rows, {
      target: "READY",
      expectedSources: ["BACKLOG"],
      detail: `${SYNC_DETAIL_PREFIX}: stage started — deliverable is genuinely ready`,
    });
  });
}

/**
 * Stage task claimed: the stage is actively executing, so its deliverables
 * move READY → IN_PROGRESS.
 */
export function syncDeliverablesStageClaimed(db: DatabaseSync, executionId: string, stageIndex: number): SyncOutcome {
  return guardedSync(db, executionId, stageIndex, "stage-claim sync", () => {
    const store = new TaskStore(db);
    const rows = deliverablesForStage(db, executionId, stageIndex);
    return syncSingleStep(db, store, executionId, stageIndex, rows, {
      target: "IN_PROGRESS",
      expectedSources: ["READY"],
      detail: `${SYNC_DETAIL_PREFIX}: stage task claimed — deliverable in progress`,
    });
  });
}

/**
 * Stage completed: drive the deliverables along the delivery corridor
 * IN_PROGRESS → REVIEW → VERIFYING → DONE with the stage completion as
 * delivery evidence in each transition detail. A deliverable already DONE is
 * an idempotent skip; a deliverable further along the corridor (REVIEW or
 * VERIFYING) resumes at that point. Any other state is a manual-move
 * conflict: diagnosed and left alone.
 */
export function syncDeliverablesStageCompleted(
  db: DatabaseSync,
  executionId: string,
  stageIndex: number,
  stageName: string,
  workflowName: string,
  output: string,
): SyncOutcome {
  return guardedSync(db, executionId, stageIndex, "stage-completion sync", () =>
    syncStageCompletedInternal(db, executionId, stageIndex, stageName, workflowName, output),
  );
}

function syncStageCompletedInternal(
  db: DatabaseSync,
  executionId: string,
  stageIndex: number,
  stageName: string,
  workflowName: string,
  output: string,
): SyncOutcome {
  const store = new TaskStore(db);
  const rows = deliverablesForStage(db, executionId, stageIndex);
  const outcome: SyncOutcome = { applied: 0, skipped: 0, conflicts: 0, errors: 0 };
  const excerpt = output.trim().slice(0, COMPLETION_EXCERPT_CHARS);
  const completionNote =
    `Workflow stage "${stageName}" of "${workflowName}" completed successfully.` +
    (excerpt === "" ? "" : ` Result: ${excerpt}`);
  const intermediateDetail = `${SYNC_DETAIL_PREFIX}: stage "${stageName}" completed`;

  for (const row of rows) {
    const task = store.getTask(row.taskId);
    if (task === undefined) {
      outcome.errors++;
      recordDiagnostic(db, executionId, stageIndex, row.taskId, "missing-task", `deliverable task ${row.taskId} no longer exists`);
      continue;
    }
    if (task.status === "DONE") {
      outcome.skipped++;
      continue;
    }
    if (task.status !== "IN_PROGRESS" && task.status !== "REVIEW" && task.status !== "VERIFYING") {
      outcome.conflicts++;
      recordDiagnostic(
        db,
        executionId,
        stageIndex,
        row.taskId,
        "conflict",
        `task is ${task.status}; completion expected the delivery corridor (IN_PROGRESS, REVIEW or VERIFYING) — user change wins, left alone`,
      );
      continue;
    }
    const steps: readonly TaskState[] =
      task.status === "IN_PROGRESS" ? ["REVIEW", "VERIFYING"] : task.status === "REVIEW" ? ["VERIFYING"] : [];
    let failed = false;
    for (const step of steps) {
      const failure = tryTransition(store, row.taskId, step, intermediateDetail);
      if (failure !== undefined) {
        outcome.errors++;
        recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `transition to ${step} refused: ${failure}`);
        failed = true;
        break;
      }
    }
    if (!failed) {
      const failure = tryComplete(store, row.taskId, completionNote);
      if (failure !== undefined) {
        outcome.errors++;
        recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `completion refused: ${failure}`);
      } else {
        outcome.applied++;
      }
    }
  }
  return outcome;
}

/**
 * Stage failed: deliverables still in BACKLOG, READY or IN_PROGRESS move to
 * BLOCKED with the failure reason. A deliverable already BLOCKED is an
 * idempotent skip; DONE is never regressed by a late failure. Any other state
 * is a manual-move conflict: diagnosed and left alone.
 */
export function syncDeliverablesStageFailed(
  db: DatabaseSync,
  executionId: string,
  stageIndex: number,
  stageName: string,
  reason: string,
): SyncOutcome {
  return guardedSync(db, executionId, stageIndex, "stage-failure sync", () => {
    const store = new TaskStore(db);
    const rows = deliverablesForStage(db, executionId, stageIndex);
    return syncSingleStep(db, store, executionId, stageIndex, rows, {
      target: "BLOCKED",
      expectedSources: ["BACKLOG", "READY", "IN_PROGRESS"],
      detail: `${SYNC_DETAIL_PREFIX}: stage "${stageName}" failed — ${reason.slice(0, 200)}`,
    });
  });
}

/**
 * Stage retry rewind: the stage will run again, so its deliverables return to
 * BACKLOG (BLOCKED and READY directly; IN_PROGRESS via READY → BACKLOG, the
 * only legal corridor). A deliverable already BACKLOG is an idempotent skip;
 * DONE is terminal and never rewound. Any other state is a manual-move
 * conflict: diagnosed and left alone.
 */
export function syncDeliverablesRetryRewound(db: DatabaseSync, executionId: string, stageIndex: number): SyncOutcome {
  return guardedSync(db, executionId, stageIndex, "retry-rewind sync", () =>
    syncRetryRewoundInternal(db, executionId, stageIndex),
  );
}

function syncRetryRewoundInternal(db: DatabaseSync, executionId: string, stageIndex: number): SyncOutcome {
  const store = new TaskStore(db);
  const rows = deliverablesForStage(db, executionId, stageIndex);
  const outcome: SyncOutcome = { applied: 0, skipped: 0, conflicts: 0, errors: 0 };
  const detail = `${SYNC_DETAIL_PREFIX}: workflow stage retry rewound deliverable to BACKLOG`;

  for (const row of rows) {
    const task = store.getTask(row.taskId);
    if (task === undefined) {
      outcome.errors++;
      recordDiagnostic(db, executionId, stageIndex, row.taskId, "missing-task", `deliverable task ${row.taskId} no longer exists`);
      continue;
    }
    if (task.status === "BACKLOG" || task.status === "DONE") {
      outcome.skipped++;
      continue;
    }
    if (task.status === "READY" || task.status === "BLOCKED") {
      const failure = tryTransition(store, row.taskId, "BACKLOG", detail);
      if (failure !== undefined) {
        outcome.errors++;
        recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `rewind to BACKLOG refused: ${failure}`);
      } else {
        outcome.applied++;
      }
      continue;
    }
    if (task.status === "IN_PROGRESS") {
      const first = tryTransition(store, row.taskId, "READY", detail);
      if (first !== undefined) {
        outcome.errors++;
        recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `rewind via READY refused: ${first}`);
        continue;
      }
      const second = tryTransition(store, row.taskId, "BACKLOG", detail);
      if (second !== undefined) {
        outcome.errors++;
        recordDiagnostic(db, executionId, stageIndex, row.taskId, "sync-error", `rewind to BACKLOG refused: ${second}`);
        continue;
      }
      outcome.applied++;
      continue;
    }
    outcome.conflicts++;
    recordDiagnostic(
      db,
      executionId,
      stageIndex,
      row.taskId,
      "conflict",
      `task is ${task.status}; retry rewind expected BACKLOG, READY, IN_PROGRESS or BLOCKED — user change wins, left alone`,
    );
  }
  return outcome;
}

