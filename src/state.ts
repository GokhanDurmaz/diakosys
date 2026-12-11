import type { TaskState } from "./types.ts";

/**
 * Valid task state transitions.
 *
 * Linear flow: DISCOVERED → BACKLOG → READY → IN_PROGRESS → REVIEW → VERIFYING → DONE
 * SIDE STATES: BLOCKED (unblocks to READY or returns to BACKLOG),
 *              FAILED (retries back to BACKLOG).
 * RECOVERY:    IN_PROGRESS → READY (crash recovery; a claimed task whose
 *              lease expired with no recorded output goes back to READY)
 *              and stale REVIEW → VERIFYING restarts verification.
 */
export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  DISCOVERED: ["BACKLOG"],
  BACKLOG: ["READY", "BLOCKED"],
  READY: ["IN_PROGRESS", "BACKLOG", "BLOCKED"],
  IN_PROGRESS: ["REVIEW", "BLOCKED", "FAILED", "READY", "DONE"],
  REVIEW: ["VERIFYING", "IN_PROGRESS", "DONE"],
  VERIFYING: ["DONE", "FAILED"],
  BLOCKED: ["READY", "BACKLOG", "DONE"],
  FAILED: ["BACKLOG"],
  DONE: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
  const allowed = TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}

/**
 * States a task may be closed from by the explicit completion workflow.
 *
 * Only states that represent work already entered in the pipeline can be
 * completed. DISCOVERED/BACKLOG/READY have not been executed, and FAILED needs
 * a retry decision before it can be closed, so completing those states is
 * rejected rather than silently accepted.
 */
export const COMPLETABLE_STATES: readonly TaskState[] = ["IN_PROGRESS", "REVIEW", "VERIFYING", "BLOCKED"];

export function canComplete(state: TaskState): boolean {
  return COMPLETABLE_STATES.includes(state);
}
