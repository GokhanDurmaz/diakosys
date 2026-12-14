import type { DatabaseSync } from "node:sqlite";
import { getExecutionStages } from "./workflow.ts";
import type { Workflow, WorkflowExecutionStage } from "./workflow.ts";
import type { TaskStore } from "./store.ts";
import type { OpenCodeAdapter } from "./opencode.ts";
import type { CoordinatorAuthority } from "./locks.ts";
import type { SupportedEventType } from "./events.ts";
import { eventBus } from "./events.ts";
import { withWriteTx } from "./tx.ts";
import { executeWorkflowStage } from "./workflow-execution.ts";

/** How long a claimed execution stays owned before another executor may take over. */
const EXECUTION_LEASE_TTL_MS = 10 * 60_000;

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function publishWorkflowEvent(
  eventType: SupportedEventType["eventType"],
  executionId: string,
  payload: Record<string, unknown>,
): void {
  const event: SupportedEventType = {
    eventType,
    id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    timestamp: Date.now(),
    aggregateType: "workflow",
    aggregateId: executionId,
    payload,
    schemaVersion: 1,
  };
  eventBus.publish(event);
}

interface ExecutionClaim {
  claimed: boolean;
  generation: number;
}

/**
 * Database-backed execution claim. The conditional UPDATE is the serialization
 * point: exactly one executor can move a running, unowned execution into the
 * owned state, regardless of process boundaries.
 */
function claimExecution(
  db: DatabaseSync,
  executionId: string,
  owner: string,
  ttlMs: number,
): ExecutionClaim {
  return withWriteTx(db, (tx) => {
    const now = tx.now();
    const result = db
      .prepare(
        `UPDATE workflow_executions
         SET executor_owner = ?, executor_lease_expires_at = ?, exec_gen = exec_gen + 1, updated_at = ?
         WHERE id = ? AND status = 'running'
           AND (executor_owner IS NULL OR executor_lease_expires_at <= ?)`,
      )
      .run(owner, now + ttlMs, now, executionId, now);
    if (Number(result.changes) !== 1) {
      return { claimed: false, generation: 0 };
    }
    const row = db.prepare(`SELECT exec_gen FROM workflow_executions WHERE id = ?`).get(executionId) as {
      exec_gen: number;
    };
    return { claimed: true, generation: Number(row.exec_gen) };
  });
}

/**
 * Claim a terminal execution for a retry.
 *
 * `claimExecution` can only be won against a `running` execution, so a failed
 * or cancelled execution has no lease to take over. This is the retry-specific
 * counterpart. One conditional UPDATE:
 * - rejects executions that are not `failed` or `cancelled`,
 * - rejects executions whose lease is still live for a different owner,
 * - moves the execution to `running`, records ownership, extends the lease and
 *   bumps `exec_gen` in the same statement.
 *
 * Exactly one concurrent retry can win: the second one no longer matches
 * `status IN ('failed', 'cancelled')` and reports zero changes.
 */
function claimExecutionForRetry(
  db: DatabaseSync,
  executionId: string,
  owner: string,
  ttlMs: number,
): ExecutionClaim {
  return withWriteTx(db, (tx) => {
    const now = tx.now();
    const result = db
      .prepare(
        `UPDATE workflow_executions
         SET status = 'running', error = NULL, completed_at = NULL,
             executor_owner = ?, executor_lease_expires_at = ?,
             exec_gen = exec_gen + 1, updated_at = ?
         WHERE id = ?
           AND status IN ('failed', 'cancelled')
           AND (executor_owner IS NULL OR executor_owner = ? OR executor_lease_expires_at <= ?)`,
      )
      .run(owner, now + ttlMs, now, executionId, owner, now);
    if (Number(result.changes) !== 1) {
      return { claimed: false, generation: 0 };
    }
    const row = db.prepare(`SELECT exec_gen FROM workflow_executions WHERE id = ?`).get(executionId) as {
      exec_gen: number;
    };
    return { claimed: true, generation: Number(row.exec_gen) };
  });
}

function renewExecutionLease(
  db: DatabaseSync,
  executionId: string,
  owner: string,
  generation: number,
  ttlMs: number,
): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `UPDATE workflow_executions
       SET executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND executor_owner = ? AND exec_gen = ? AND status = 'running'`,
    )
    .run(now + ttlMs, now, executionId, owner, generation);
  return Number(result.changes) === 1;
}

function releaseExecutionLease(
  db: DatabaseSync,
  executionId: string,
  owner: string,
  generation: number,
): void {
  db.prepare(
    `UPDATE workflow_executions
     SET executor_owner = NULL, executor_lease_expires_at = 0
     WHERE id = ? AND executor_owner = ? AND exec_gen = ?`,
  ).run(executionId, owner, generation);
}

/** Complete a running execution. Returns false when it was already terminal. */
function markExecutionCompleted(db: DatabaseSync, executionId: string): boolean {
  const now = Date.now();
  const result = db.prepare(
    `UPDATE workflow_executions
     SET status = 'completed', error = NULL, completed_at = ?, updated_at = ?,
         executor_owner = NULL, executor_lease_expires_at = 0
     WHERE id = ? AND status = 'running'`,
  ).run(now, now, executionId);
  return Number(result.changes) === 1;
}

/** Fail a running execution. Returns false when it was already terminal. */
function markExecutionFailed(db: DatabaseSync, executionId: string, error: string): boolean {
  const now = Date.now();
  const result = db.prepare(
    `UPDATE workflow_executions
     SET status = 'failed', error = ?, completed_at = ?, updated_at = ?,
         executor_owner = NULL, executor_lease_expires_at = 0
     WHERE id = ? AND status = 'running'`,
  ).run(error, now, now, executionId);
  return Number(result.changes) === 1;
}

/**
 * Fail a running execution and publish the matching workflow event.
 *
 * This is the startup-safety path for callers (the HTTP launcher) that create
 * an execution but fail before `executeWorkflowSequentially` can persist a
 * failure. Returns false when the execution is no longer running, so a
 * concurrent terminal state is never overwritten or contradicted.
 */
export function failWorkflowExecution(
  db: DatabaseSync,
  executionId: string,
  error: string,
  reason = "startup-error",
): boolean {
  if (!markExecutionFailed(db, executionId, error)) return false;
  publishWorkflowEvent("workflow.failed", executionId, { reason, error });
  return true;
}

/** Read the current status without assuming it is still `running`. */
function currentExecutionStatus(db: DatabaseSync, executionId: string): string {
  const row = db.prepare(`SELECT status FROM workflow_executions WHERE id = ?`).get(executionId) as
    | { status: string }
    | undefined;
  return row?.status ?? "missing";
}

/** Ensure every not-yet-started stage has an observable pending row. */
function seedPendingStageRows(db: DatabaseSync, executionId: string, from: number, totalStages: number, workflow: Workflow): void {
  const sortedStages = [...workflow.stages].sort((a, b) => a.order - b.order);
  for (let i = from; i < totalStages; i++) {
    const stage = sortedStages[i];
    if (!stage) continue;
    const now = Date.now();
    db.prepare(
      `INSERT INTO execution_stages
         (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, output, error)
       SELECT ?, ?, ?, 'pending', ?, NULL, NULL, NULL, NULL
       WHERE NOT EXISTS (
         SELECT 1 FROM execution_stages WHERE execution_id = ? AND stage_index = ?
       )`,
    ).run(
      `es_${now}_${Math.random().toString(36).slice(2, 10)}`,
      executionId,
      i,
      JSON.stringify(stage.agentAssignments ?? []),
      executionId,
      i,
    );
  }
}

/**
 * Execute a workflow sequentially through all its stages.
 *
 * Guarantees:
 * - exactly one executor owns a running execution (database conditional UPDATE)
 * - stages run in configured order, one at a time
 * - a stage is persisted as `running` before the adapter is invoked and as
 *   `success`/`failed` afterwards, with the actual output or error
 * - any failure marks the execution failed and no later stage starts
 * - a stage left `running` by a stopped process is never retried blindly: it is
 *   marked failed with an explicit `interrupted:` error and the execution is
 *   failed, so deliberate recovery is required
 * - terminal executions (completed/failed/cancelled) are never resumed
 */
export async function executeWorkflowSequentially(
  db: DatabaseSync,
  store: TaskStore,
  adapter: OpenCodeAdapter,
  executionId: string,
  workflow: Workflow,
  coordinatorAuthority: CoordinatorAuthority,
): Promise<{ success: boolean; error?: string }> {
  if (!workflow.stages || workflow.stages.length === 0) {
    return { success: false, error: "Workflow has no stages" };
  }

  const execRow = db.prepare("SELECT * FROM workflow_executions WHERE id = ?").get(executionId) as
    | Record<string, unknown>
    | undefined;
  if (!execRow) {
    return { success: false, error: `Execution ${executionId} not found` };
  }

  const initialStatus = String(execRow.status);
  if (initialStatus !== "running") {
    return { success: false, error: `Execution ${executionId} is ${initialStatus} and cannot be resumed` };
  }

  const totalStages = workflow.stages.length;
  const owner = coordinatorAuthority.owner;
  const claim = claimExecution(db, executionId, owner, EXECUTION_LEASE_TTL_MS);
  if (!claim.claimed) {
    return { success: false, error: `Execution ${executionId} is already being executed by another executor` };
  }

  try {
    // Re-read after winning the claim: another executor may have completed
    // stages between the pre-check and the claim, so current_stage from the
    // earlier read can be stale.
    const claimedRow = db.prepare("SELECT * FROM workflow_executions WHERE id = ?").get(executionId) as Record<
      string,
      unknown
    >;
    if (String(claimedRow.status) !== "running") {
      return { success: false, error: `Execution ${executionId} became ${String(claimedRow.status)} before execution` };
    }

    // Recovery policy: an interrupted stage has an unknown outcome. Never
    // retry it; persist the interruption and require deliberate recovery.
    const runningStages = db
      .prepare(`SELECT stage_index FROM execution_stages WHERE execution_id = ? AND status = 'running' ORDER BY stage_index`)
      .all(executionId) as { stage_index: number }[];
    if (runningStages.length > 0) {
      const indexes = runningStages.map((s) => Number(s.stage_index));
      const now = Date.now();
      const message = `interrupted: process stopped while stage ${indexes.join(", ")} was running; deliberate recovery required`;
      for (const index of indexes) {
        db.prepare(
          `UPDATE execution_stages
           SET status = 'failed', error = ?, completed_at = ?
           WHERE execution_id = ? AND stage_index = ? AND status = 'running'`,
        ).run(message, now, executionId, index);
      }
      markExecutionFailed(db, executionId, message);
      if (currentExecutionStatus(db, executionId) === "failed") {
        publishWorkflowEvent("workflow.failed", executionId, { reason: "interrupted", stageIndexes: indexes, error: message });
      }
      return { success: false, error: message };
    }

    // Consistency: every stage before current_stage must be recorded successful.
    const currentStage = Number(claimedRow.current_stage);
    const priorBad = db
      .prepare(
        `SELECT stage_index, status FROM execution_stages
         WHERE execution_id = ? AND stage_index < ? AND status != 'success'`,
      )
      .all(executionId, currentStage) as { stage_index: number; status: string }[];
    const priorSuccess = db
      .prepare(
        `SELECT COUNT(DISTINCT stage_index) AS c FROM execution_stages
         WHERE execution_id = ? AND stage_index < ? AND status = 'success'`,
      )
      .get(executionId, currentStage) as { c: number };
    if (priorBad.length > 0 || Number(priorSuccess.c) !== currentStage) {
      const firstBad = priorBad[0];
      const detail = firstBad !== undefined ? `stage ${firstBad.stage_index} is ${firstBad.status}` : `${priorSuccess.c} successful stages recorded`;
      const message = `inconsistent execution state: current_stage is ${currentStage} but ${detail}`;
      markExecutionFailed(db, executionId, message);
      if (currentExecutionStatus(db, executionId) === "failed") {
        publishWorkflowEvent("workflow.failed", executionId, { reason: "inconsistent-state", error: message });
      }
      return { success: false, error: message };
    }

    seedPendingStageRows(db, executionId, currentStage, totalStages, workflow);

    // Crash after the last stage succeeded but before the completion write:
    // finishing is safe because every stage result is already persisted.
    if (currentStage >= totalStages) {
      const successes = db
        .prepare(`SELECT COUNT(DISTINCT stage_index) AS c FROM execution_stages WHERE execution_id = ? AND status = 'success'`)
        .get(executionId) as { c: number };
      if (Number(successes.c) === totalStages) {
        if (markExecutionCompleted(db, executionId)) {
          publishWorkflowEvent("workflow.completed", executionId, { totalStages, recovered: true });
          return { success: true };
        }
        const status = currentExecutionStatus(db, executionId);
        return { success: false, error: `Execution ${executionId} became ${status} during completion` };
      }
      const message = `inconsistent execution state: current_stage ${currentStage} of ${totalStages} but only ${successes.c} stages succeeded`;
      markExecutionFailed(db, executionId, message);
      if (currentExecutionStatus(db, executionId) === "failed") {
        publishWorkflowEvent("workflow.failed", executionId, { reason: "inconsistent-state", error: message });
      }
      return { success: false, error: message };
    }

    for (let i = currentStage; i < totalStages; i++) {
      const statusRow = db.prepare(`SELECT status FROM workflow_executions WHERE id = ?`).get(executionId) as {
        status: string;
      };
      if (statusRow.status !== "running") {
        return { success: false, error: `Execution ${executionId} became ${statusRow.status} during execution` };
      }

      if (!renewExecutionLease(db, executionId, owner, claim.generation, EXECUTION_LEASE_TTL_MS)) {
        return { success: false, error: `Execution lease lost for ${executionId}` };
      }

      const result = await executeWorkflowStage(
        db,
        store,
        adapter,
        executionId,
        i,
        workflow,
        coordinatorAuthority,
        workflow.projectDirectory,
      );

      if (!result.success) {
        // executeWorkflowStage persists the stage failure and usually the
        // execution failure; this second write covers exception paths and is a
        // no-op when the execution is already failed. Publish only when the
        // persisted status is failed so a concurrent cancellation stays honest.
        const message = result.error ?? `Stage ${i} failed`;
        markExecutionFailed(db, executionId, message);
        if (currentExecutionStatus(db, executionId) === "failed") {
          publishWorkflowEvent("workflow.failed", executionId, { failedStage: i, error: message });
        }
        return { success: false, error: message };
      }
    }

    const finalSuccesses = db
      .prepare(`SELECT COUNT(DISTINCT stage_index) AS c FROM execution_stages WHERE execution_id = ? AND status = 'success'`)
      .get(executionId) as { c: number };
    if (Number(finalSuccesses.c) !== totalStages) {
      const message = `incomplete execution: ${finalSuccesses.c} of ${totalStages} stages succeeded`;
      markExecutionFailed(db, executionId, message);
      if (currentExecutionStatus(db, executionId) === "failed") {
        publishWorkflowEvent("workflow.failed", executionId, { reason: "incomplete", error: message });
      }
      return { success: false, error: message };
    }

    if (!markExecutionCompleted(db, executionId)) {
      const status = currentExecutionStatus(db, executionId);
      return { success: false, error: `Execution ${executionId} became ${status} during execution` };
    }
    publishWorkflowEvent("workflow.completed", executionId, {
      totalStages,
      durationMs: Date.now() - Number(claimedRow.started_at),
    });
    return { success: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    markExecutionFailed(db, executionId, message);
    if (currentExecutionStatus(db, executionId) === "failed") {
      publishWorkflowEvent("workflow.failed", executionId, { reason: "error", error: message });
    }
    return { success: false, error: message };
  } finally {
    releaseExecutionLease(db, executionId, owner, claim.generation);
  }
}

/**
 * Retry one failed stage of a terminal execution and continue from there.
 *
 * Sequence:
 * 1. `claimExecutionForRetry` atomically moves `failed`/`cancelled` to
 *    `running` and takes the execution lease, so only one retry can win.
 * 2. The target stage must be `failed` and every preceding stage `success`.
 * 3. The target stage and every later stage are reset to `pending`; earlier
 *    successful stages and their outputs are left untouched.
 * 4. `current_stage` is rewound to the retried stage.
 * 5. The retry lease is handed back and {@link executeWorkflowSequentially}
 *    re-claims it, so the normal claim/renew/release path remains the single
 *    owner of the execution while stages run. Successful predecessors are not
 *    re-run, and later stages run only after the retried stage succeeds.
 */
export interface RetryResult {
  /** True only when the retried execution finished successfully. */
  success: boolean;
  /**
   * True when the retry claim was won and the executor actually ran the
   * rewound stages. A rejected retry never starts, so callers can tell
   * "retry could not start" apart from "retry ran and failed again".
   */
  started: boolean;
  /** 1-based retry attempt recorded for this stage, 0 when nothing ran. */
  attempt?: number;
  error?: string;
}

export async function retryStage(
  db: DatabaseSync,
  store: TaskStore,
  adapter: OpenCodeAdapter,
  executionId: string,
  targetStageIndex: number,
  workflow: Workflow,
  coordinatorAuthority: CoordinatorAuthority,
): Promise<RetryResult> {
  if (!workflow.stages || workflow.stages.length === 0) {
    return { success: false, started: false, error: "Workflow has no stages" };
  }

  const owner = coordinatorAuthority.owner;
  const claim = claimExecutionForRetry(db, executionId, owner, EXECUTION_LEASE_TTL_MS);
  if (!claim.claimed) {
    const status = currentExecutionStatus(db, executionId);
    return {
      success: false,
      started: false,
      error: `Execution ${executionId} cannot be retried: it is ${status} or its lease is still held by another executor`,
    };
  }

  // A retry that is rejected after the claim must leave the execution failed
  // again, so a rejected retry never strands a `running` execution with a
  // lease nobody owns.
  const rejectRetry = (error: string): RetryResult => {
    markExecutionFailed(db, executionId, error);
    return { success: false, started: false, error };
  };

  // Number of the retry attempt recorded once the retry actually starts.
  let attemptNumber = 0;

  try {
    // Re-read after winning the claim: a concurrent transition may have moved
    // the execution out of `running` between the claim and this read.
    const claimedRow = db.prepare("SELECT * FROM workflow_executions WHERE id = ?").get(executionId) as Record<
      string,
      unknown
    >;
    if (String(claimedRow.status) !== "running") {
      return rejectRetry(`Execution ${executionId} became ${String(claimedRow.status)} before retry`);
    }

    if (targetStageIndex < 0 || targetStageIndex >= workflow.stages.length) {
      return rejectRetry(`Stage ${targetStageIndex} does not exist in execution ${executionId}`);
    }

    const targetStage = db
      .prepare(
        `SELECT stage_index, status, error, retry_history
         FROM execution_stages WHERE execution_id = ? AND stage_index = ?`,
      )
      .get(executionId, targetStageIndex) as
      | { stage_index: number; status: string; error: string | null; retry_history: string | null }
      | undefined;
    if (targetStage?.status !== "failed") {
      const status = targetStage?.status ?? "missing";
      return rejectRetry(`Stage ${targetStageIndex} is ${status} and cannot be retried`);
    }

    const priorBad = db
      .prepare(
        `SELECT stage_index, status FROM execution_stages
         WHERE execution_id = ? AND stage_index < ? AND status != 'success'`,
      )
      .all(executionId, targetStageIndex) as { stage_index: number; status: string }[];
    if (priorBad.length > 0) {
      const firstBad = priorBad[0];
      return rejectRetry(
        `Cannot retry stage ${targetStageIndex}: stage ${firstBad?.stage_index ?? "unknown"} is ${firstBad?.status ?? "unknown"}, not success`,
      );
    }

    const now = Date.now();
    // Attempt bookkeeping happens only after the claim was won and the retry
    // validated, so a rejected retry never consumes one of the limited attempts.
    let previousHistory: unknown[] = [];
    if (targetStage.retry_history) {
      try {
        const parsed: unknown = JSON.parse(String(targetStage.retry_history));
        if (isUnknownArray(parsed)) previousHistory = parsed;
      } catch {
        previousHistory = [];
      }
    }
    attemptNumber = Number(claimedRow.retry_attempts ?? 0) + 1;
    db.prepare(
      `UPDATE execution_stages
       SET retry_history = ?, updated_at = ?
       WHERE execution_id = ? AND stage_index = ?`,
    ).run(
      JSON.stringify([
        ...previousHistory,
        {
          attempt: attemptNumber,
          error: targetStage.error ?? "Unknown error",
          started_at: now,
        },
      ]),
      now,
      executionId,
      targetStageIndex,
    );
    db.prepare(
      `UPDATE workflow_executions SET retry_attempts = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run(attemptNumber, now, executionId);

    // Rewind the retried stage and everything after it. `retry_history` is not
    // touched, so previous attempts stay observable.
    db.prepare(
      `UPDATE execution_stages
       SET status = 'pending', started_at = NULL, completed_at = NULL,
           output = NULL, error = NULL, updated_at = ?
       WHERE execution_id = ? AND stage_index >= ?`,
    ).run(now, executionId, targetStageIndex);

    db.prepare(
      `UPDATE workflow_executions SET current_stage = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`,
    ).run(targetStageIndex, now, executionId);

    // Hand the lease back so the executor's own claim/renew/release cycle owns
    // the execution while the stages run. The coordinator instance lock kept by
    // the caller serializes retry requests meanwhile.
    releaseExecutionLease(db, executionId, owner, claim.generation);

    const executed = await executeWorkflowSequentially(
      db,
      store,
      adapter,
      executionId,
      workflow,
      coordinatorAuthority,
    );
    return { success: executed.success, started: true, attempt: attemptNumber, error: executed.error };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    markExecutionFailed(db, executionId, message);
    if (currentExecutionStatus(db, executionId) === "failed") {
      publishWorkflowEvent("workflow.failed", executionId, { reason: "retry-error", error: message });
    }
    return { success: false, started: true, attempt: attemptNumber, error: message };
  } finally {
    // Only clears the lease when this retry claim is still the current one; a
    // re-claim by the executor bumps `exec_gen` and makes this a no-op.
    releaseExecutionLease(db, executionId, owner, claim.generation);
  }
}

/**
 * Get the next stage index to execute, or null when the execution is terminal,
 * complete, or in an ambiguous interrupted state that needs deliberate recovery.
 */
export function getNextStageIndex(db: DatabaseSync, executionId: string): number | null {
  const execRow = db.prepare("SELECT status, current_stage, total_stages FROM workflow_executions WHERE id = ?").get(executionId) as
    | { status: string; current_stage: number; total_stages: number }
    | undefined;
  if (!execRow) return null;
  if (execRow.status !== "running") return null;

  const running = db
    .prepare(`SELECT 1 FROM execution_stages WHERE execution_id = ? AND status = 'running' LIMIT 1`)
    .get(executionId);
  if (running !== undefined) return null;

  const currentStage = Number(execRow.current_stage);
  return currentStage < Number(execRow.total_stages) ? currentStage : null;
}

/**
 * Get stage results for a workflow execution, including persisted output/error.
 */
export function getStageResults(db: DatabaseSync, executionId: string): WorkflowExecutionStage[] {
  return getExecutionStages(db, executionId);
}

/**
 * A running execution is abandoned only when its recorded lease has expired,
 * or when it never acquired ownership and has been idle for a full lease TTL.
 *
 * The null-owner grace is essential: `insertExecution` deliberately inserts a
 * `running` row with no owner, and the launcher/executor claims it a moment
 * later. That legitimate ownership-acquisition window must never be mistaken
 * for an abandoned execution.
 */
export interface WorkflowRecoveryReport {
  /** Number of executions moved to a terminal state by this pass. */
  recovered: number;
  /** IDs moved to a terminal state, one per published `workflow.failed` event. */
  recoveredExecutionIds: string[];
  skipped: { executionId: string; cause?: string }[];
}

interface RecoverableExecutionRow {
  id: string;
  executor_owner: string | null;
  executor_lease_expires_at: number | null;
  exec_gen: number;
  started_at: number;
  updated_at: number | null;
  total_stages: number;
}

/** Last time the execution showed activity; `updated_at` is 0 on legacy rows. */
function executionLastActivity(row: RecoverableExecutionRow): number {
  const updated = Number(row.updated_at ?? 0);
  return updated > 0 ? updated : Number(row.started_at);
}

interface RecoveredExecution {
  executionId: string;
  cause: "lease-expired" | "ownerless-abandoned";
  error: string;
  stageIndexes: number[];
}

/**
 * Recover abandoned workflow executions.
 *
 * Safety rules:
 * - Only `running` executions are candidates.
 * - An owned execution is recoverable only when `executor_lease_expires_at`
 *   has passed. A valid lease is never touched.
 * - An unowned execution is recoverable only after a full lease TTL of
 *   inactivity, so the insert -> claim window is protected.
 * - The execution transition is a conditional UPDATE evaluated inside a
 *   `BEGIN IMMEDIATE` transaction. It matches the observed `exec_gen`, so a
 *   concurrent claim (which bumps the generation) wins cleanly and recovery
 *   skips instead of failing a newly owned execution.
 * - The execution row is failed before its running stages, all in the same
 *   transaction, so a concurrent executor can never observe a failed
 *   execution with stages still marked running.
 * - `workflow.failed` is published only after the transaction commits and only
 *   for executions whose conditional transition reported exactly one change.
 */
export function recoverWorkflowExecutions(
  db: DatabaseSync,
  _coordinatorAuthority: CoordinatorAuthority,
  executionLeaseTtlMs: number,
): WorkflowRecoveryReport {
  const ownerlessGraceMs =
    Number.isFinite(executionLeaseTtlMs) && executionLeaseTtlMs > 0
      ? executionLeaseTtlMs
      : EXECUTION_LEASE_TTL_MS;
  const report: WorkflowRecoveryReport = {
    recovered: 0,
    recoveredExecutionIds: [],
    skipped: [],
  };

  const recoveredExecutions = withWriteTx(db, (tx): RecoveredExecution[] => {
    const now = tx.now();
    const ownerlessBefore = now - ownerlessGraceMs;
    const recovered: RecoveredExecution[] = [];

    const candidates = db
      .prepare(
        `SELECT id, executor_owner, executor_lease_expires_at, exec_gen,
                started_at, updated_at, total_stages
         FROM workflow_executions
         WHERE status = 'running'`,
      )
      .all() as unknown as RecoverableExecutionRow[];

    for (const row of candidates) {
      const owner = typeof row.executor_owner === "string" ? row.executor_owner.trim() : "";
      const ownerless = owner === "";
      const leaseExpiresAt =
        row.executor_lease_expires_at === null ? null : Number(row.executor_lease_expires_at);
      const expiredLease = !ownerless && leaseExpiresAt !== null && leaseExpiresAt <= now;
      const staleOwnerless = ownerless && executionLastActivity(row) <= ownerlessBefore;

      if (!expiredLease && !staleOwnerless) {
        report.skipped.push({
          executionId: row.id,
          cause: ownerless
            ? "ownership-acquisition window still open"
            : "active lease with valid owner",
        });
        continue;
      }

      if (Number(row.total_stages) === 0) {
        report.skipped.push({ executionId: row.id, cause: "workflow has no stages" });
        continue;
      }

      const stages = db
        .prepare(`SELECT stage_index, status FROM execution_stages WHERE execution_id = ?`)
        .all(row.id) as unknown as { stage_index: number; status: string }[];
      const runningIndexes = stages
        .filter((stage) => stage.status === "running")
        .map((stage) => Number(stage.stage_index))
        .sort((a, b) => a - b);
      const successCount = stages.filter((stage) => stage.status === "success").length;

      // A crashed executor may have persisted every stage result but died
      // before the completion write. Failing that execution would contradict
      // its own successful stage rows; leave it for the resumable completion
      // path instead of corrupting the record.
      if (runningIndexes.length === 0 && successCount === Number(row.total_stages)) {
        report.skipped.push({ executionId: row.id, cause: "all stages already completed" });
        continue;
      }

      const cause: RecoveredExecution["cause"] = expiredLease
        ? "lease-expired"
        : "ownerless-abandoned";
      const interruptionReason = expiredLease
        ? `recovery: executor lease expired at ${new Date(leaseExpiresAt ?? 0).toISOString()}`
        : "recovery: no active executor ownership";

      // Conditional terminal transition first: this is the serialization
      // point against a concurrent claim. `exec_gen` ties the update to the
      // ownership generation observed above; a claim bumps it.
      const transitioned = db
        .prepare(
          `UPDATE workflow_executions
           SET status = 'failed', error = ?, completed_at = ?, updated_at = ?,
               executor_owner = NULL, executor_lease_expires_at = 0
           WHERE id = ? AND status = 'running' AND exec_gen = ?
             AND (
               (executor_owner IS NOT NULL AND executor_owner != ''
                 AND executor_lease_expires_at IS NOT NULL
                 AND executor_lease_expires_at <= ?)
               OR
               ((executor_owner IS NULL OR executor_owner = '')
                 AND (CASE WHEN updated_at IS NULL OR updated_at = 0
                           THEN started_at ELSE updated_at END) <= ?)
             )`,
        )
        .run(
          interruptionReason,
          now,
          now,
          row.id,
          Number(row.exec_gen),
          now,
          ownerlessBefore,
        );

      if (Number(transitioned.changes) !== 1) {
        report.skipped.push({
          executionId: row.id,
          cause: "execution changed before recovery transition",
        });
        continue;
      }

      if (runningIndexes.length > 0) {
        db.prepare(
          `UPDATE execution_stages
           SET status = 'failed', error = ?, completed_at = ?
           WHERE execution_id = ? AND status = 'running'`,
        ).run(interruptionReason, now, row.id);
      }

      recovered.push({
        executionId: row.id,
        cause,
        error: interruptionReason,
        stageIndexes: runningIndexes,
      });
    }

    return recovered;
  });

  for (const recovered of recoveredExecutions) {
    publishWorkflowEvent("workflow.failed", recovered.executionId, {
      reason: "recovery",
      cause: recovered.cause,
      stageIndexes: recovered.stageIndexes,
      error: recovered.error,
    });
  }

  report.recovered = recoveredExecutions.length;
  report.recoveredExecutionIds = recoveredExecutions.map((execution) => execution.executionId);
  return report;
}

/**
 * Backwards-compatible wrapper.
 *
 * Events are published by {@link recoverWorkflowExecutions} itself, after the
 * terminal transition commits, so there is no second event path here.
 */
export function recoverWorkflowExecutionsWithEvents(
  db: DatabaseSync,
  coordinatorAuthority: CoordinatorAuthority,
  executionLeaseTtlMs: number,
): WorkflowRecoveryReport {
  return recoverWorkflowExecutions(db, coordinatorAuthority, executionLeaseTtlMs);
}
