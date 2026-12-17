import type { DatabaseSync } from "node:sqlite";

/**
 * TTL of the workflow execution lease (ms).
 *
 * The executor owns a running execution through this lease. The automatic
 * recovery pass only reclaims executions whose lease has expired (or that have
 * been ownerless beyond the grace window), so a live executor is never
 * reclaimed. A stage that keeps making meaningful progress renews the lease
 * (see {@link renewExecutionLease}), so a long-running but progressing stage
 * is not reclaimed while it is still alive; a stalled stage stops renewing and
 * the existing recovery/cancellation paths remain the safety net.
 *
 * Lives in its own module so both the sequential executor and the stage
 * executor can use it without a circular import.
 */
export const EXECUTION_LEASE_TTL_MS = 10 * 60_000;

/**
 * Extend the execution lease while the current owner still holds it.
 *
 * The conditional UPDATE matches owner + generation + running status, so it
 * returns false once ownership is lost (the execution was cancelled, reclaimed
 * by recovery, or completed). Callers must stop treating the execution as
 * theirs when it returns false — never fight a cancellation.
 */
export function renewExecutionLease(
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
