/**
 * Workflow origin narrowing for backlog tasks (issue #68).
 *
 * The task API returns the raw execution metadata object, so every origin
 * field is narrowed here before any component renders it. Workflow-created
 * tasks carry the origin fields populated at decomposition; manual tasks and
 * legacy rows have none and simply render no origin UI.
 */

import type { Task } from '../api/types.ts';
import { isRecord, readNumber, readString } from './json.ts';

export interface TaskWorkflowOrigin {
  /** The execution the task was created by; the detail view links to it. */
  executionId: string;
  workflowId?: string;
  stageIndex?: number;
  workflowName?: string;
  stageName?: string;
}

export function taskWorkflowOrigin(task: Task | null | undefined): TaskWorkflowOrigin | null {
  if (task === null || task === undefined) return null;
  const metadata = task.executionMetadata;
  if (!isRecord(metadata)) return null;
  const executionId = readString(metadata, 'workflowExecutionId');
  if (executionId === undefined || executionId === '') return null;
  return {
    executionId,
    workflowId: readString(metadata, 'workflowId'),
    stageIndex: readNumber(metadata, 'workflowStageIndex'),
    workflowName: readString(metadata, 'workflowName'),
    stageName: readString(metadata, 'workflowStageName'),
  };
}

/** One short label for the origin badge: workflow name, plus stage when known. */
export function originLabel(origin: TaskWorkflowOrigin): string {
  const workflow = origin.workflowName ?? 'Workflow';
  return origin.stageName === undefined ? workflow : `${workflow} · ${origin.stageName}`;
}