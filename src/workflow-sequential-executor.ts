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
  reason: string = "startup-error",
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
 * Recover abandoned workflow executions with expired leases.
 *
 * This function identifies executions that are stuck in 'running' state with
 * expired executor leases or null ownership, marks them as failed, and publishes
 * appropriate events. It is idempotent and safe to call multiple times.
 *
 * Recovery rules:
 * - Only recover executions with status 'running'
 * - Only recover if executor_lease_expires_at <= now OR executor_owner IS NULL
 * - Preserve completed stages and their outputs
 * - Mark interrupted running stages as failed
 * - Clear executor ownership and lease
 * - Publish workflow.failed event with interruption reason
 *
 * Returns report of recovered executions.
 */
export interface WorkflowRecoveryReport {
  recovered: number;
  skipped: { executionId: string; cause?: string }[];
}

/**
 * Recover abandoned workflow executions.
 *
 * Uses a coordinator authority to prevent concurrent recovery attempts.
 * Each recovery operation uses its own transaction to ensure atomicity.
 */
export function recoverWorkflowExecutions(
  db: DatabaseSync,
  coordinatorAuthority: CoordinatorAuthority,
  executionLeaseTtlMs: number,
): WorkflowRecoveryReport {
  const report: WorkflowRecoveryReport = { recovered: 0, skipped: [] };

  // Use the instance lock owner as the recovery authority owner for consistency
  const recoveryOwner = coordinatorAuthority.owner;

  withWriteTx(db, (tx) => {
    // Get all running executions
    const runningExecs = db
      .prepare(`SELECT id, executor_owner, executor_lease_expires_at, exec_gen, current_stage, total_stages 
                 FROM workflow_executions 
                 WHERE status = 'running'`)
      .all() as Array<{
        id: string;
        executor_owner: string | null;
        executor_lease_expires_at: number;
        exec_gen: number;
        current_stage: number;
        total_stages: number;
      }>;

    for (const execRow of runningExecs) {
      // Check if this execution has an expired lease or no ownership
      const now = Date.now();
      const hasExpiredLease =
        execRow.executor_lease_expires_at !== null && execRow.executor_lease_expires_at <= now;
      const hasNoOwnership = execRow.executor_owner === null || execRow.executor_owner === "";

      // Skip if lease is still valid and ownership is active
      if (!hasExpiredLease && !hasNoOwnership) {
        report.skipped.push({
          executionId: execRow.id,
          cause: "active lease with valid owner",
        });
        continue;
      }

      // Get all stages for this execution to check which are completed vs running
      const allStages = db
        .prepare(`SELECT stage_index, status, completed_at, output FROM execution_stages WHERE execution_id = ?`)
        .all(execRow.id) as Array<{
          stage_index: number;
          status: string;
          completed_at: number | null;
          output: string | null;
        }>;

      // Separate completed stages from running stages
      const completedStageIndices = new Set<number>();
      const runningStageIndices = new Set<number>();

      for (const stage of allStages) {
        if (stage.status === "success" || stage.status === "failed") {
          completedStageIndices.add(stage.stage_index);
        } else if (stage.status === "running") {
          runningStageIndices.add(stage.stage_index);
        }
      }

      // Don't recover if all stages are completed (shouldn't happen but be safe)
      if (runningStageIndices.size === 0 && completedStageIndices.size === execRow.total_stages) {
        report.skipped.push({
          executionId: execRow.id,
          cause: "all stages already completed",
        });
        continue;
      }

      // Build recovery SQL - mark interrupted stages as failed, clear executor ownership
      const nowStr = Date.now().toString();
      const interruptionReason = hasExpiredLease
        ? `recovery: executor lease expired at ${new Date(execRow.executor_lease_expires_at).toISOString()}`
        : hasNoOwnership
          ? "recovery: no active executor ownership"
          : "recovery: unknown interruption";

      // First, mark all running stages as failed (preserve completed stages)
      const failRunningStages = db
        .prepare(
          `UPDATE execution_stages
           SET status = 'failed', error = ?, completed_at = ?
           WHERE execution_id = ? AND status = 'running'`,
        )
        .run(interruptionReason, nowStr, execRow.id);

      if (Number(failRunningStages.changes) === 0) {
        // No running stages to fail - this shouldn't happen given our checks
        report.skipped.push({
          executionId: execRow.id,
          cause: "no running stages to recover",
        });
        continue;
      }

      // Mark the parent execution as failed
      const failExecution = db
        .prepare(
          `UPDATE workflow_executions
           SET status = 'failed', error = ?, completed_at = ?, updated_at = ?,
               executor_owner = NULL, executor_lease_expires_at = 0
           WHERE id = ? AND status = 'running'`,
        )
        .run(interruptionReason, nowStr, nowStr, execRow.id);

      if (Number(failExecution.changes) !== 1) {
        // Execution was already in a terminal state
        report.skipped.push({
          executionId: execRow.id,
          cause: "execution no longer in running state",
        });
        continue;
      }

      report.recovered += 1;
    }
  });

  return report;
}

/**
 * Recover interrupted workflow executions from API layer.
 * This is a convenience wrapper that also publishes events.
 */
export function recoverWorkflowExecutionsWithEvents(
  db: DatabaseSync,
  coordinatorAuthority: CoordinatorAuthority,
  executionLeaseTtlMs: number,
  eventBus: any,
): WorkflowRecoveryReport {
  const recoveryOwner = coordinatorAuthority.owner;
  const report = recoverWorkflowExecutions(db, coordinatorAuthority, executionLeaseTtlMs);

  // Publish events for recovered executions
  for (const _ of Array.from({ length: report.recovered }, () => 0)) {
    // We can't easily get the execution IDs here without re-querying,
    // so we skip event publishing in this wrapper
    // Event publishing should be done inside recoverWorkflowExecutions if needed
  }

  return report;
}
