import type { TaskState } from './types';

/**
 * Single authoritative definition of the task lifecycle groups.
 *
 * Overview and Backlog previously each kept their own copies of the state
 * groupings, so the same task could be counted in one place and not the other.
 * Every page that reports task counts must import these constants; nothing
 * may derive a global total from a page-limited task list.
 */

export const ALL_TASK_STATES: readonly TaskState[] = [
  'DISCOVERED',
  'BACKLOG',
  'READY',
  'IN_PROGRESS',
  'REVIEW',
  'VERIFYING',
  'BLOCKED',
  'FAILED',
  'DONE',
];

// The six summary groups are disjoint and cover every state, so their counts
// always add up to the total number of tasks in the store.
export const BACKLOG_STATES: readonly TaskState[] = ['DISCOVERED', 'BACKLOG', 'READY'];
export const ACTIVE_STATES: readonly TaskState[] = ['IN_PROGRESS', 'REVIEW', 'VERIFYING'];
export const BLOCKED_STATES: readonly TaskState[] = ['BLOCKED'];
export const FAILED_STATES: readonly TaskState[] = ['FAILED'];
export const COMPLETED_STATE: TaskState = 'DONE';

/**
 * The task list endpoint has no ordering parameter, so pages that need the
 * whole store fetch it in one request with this limit and show a truncation
 * notice when the store is larger than the fetched page.
 */
export const TASK_FETCH_LIMIT = 1000;

export const COLUMN_LABELS: Record<TaskState, string> = {
  DISCOVERED: 'Discovered',
  BACKLOG: 'Backlog',
  READY: 'Ready',
  IN_PROGRESS: 'In Progress',
  REVIEW: 'Review',
  VERIFYING: 'Verifying',
  BLOCKED: 'Blocked',
  FAILED: 'Failed',
  DONE: 'Done',
};

/**
 * The board shows only the states a task can still move through. Completed
 * tasks leave the board and live in the completed history instead, so DONE is
 * not a column. `ALL_TASK_STATES` stays the authoritative partition for counts.
 */
export const BOARD_STATES: readonly TaskState[] = ALL_TASK_STATES.filter(
  (state) => state !== COMPLETED_STATE,
);

/**
 * States the completion workflow accepts. This mirrors COMPLETABLE_STATES in
 * src/state.ts and only decides which affordance the UI offers; the server
 * validates the note and the transition independently.
 */
export const COMPLETABLE_STATES: readonly TaskState[] = [
  'IN_PROGRESS',
  'REVIEW',
  'VERIFYING',
  'BLOCKED',
];

/** Page size used by the completed-task history list. */
export const COMPLETED_HISTORY_LIMIT = 20;
