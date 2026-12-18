/**
 * Display logic for the Workflow Monitor activity timeline.
 *
 * Pure functions only, so the rendering rules are testable without a browser
 * (the backend `node --test` suite imports this module directly, which is why
 * the relative imports carry explicit `.ts` extensions — the same convention
 * as `frontend/src/utils/events-query.ts`).
 *
 * Semantic separation: agent-generated text and execution events are two
 * distinct entry classes in one chronological timeline. Consecutive
 * `text.delta` rows of one logical message accumulate into a single
 * "Agent Message" entry (no per-token rows). The message ends at a real
 * lifecycle boundary — `text.completed` (the adapter's per-message end
 * marker) or any execution event (step/tool/stage/status/task) — and later
 * deltas open a NEW entry. Messages are never merged across those boundaries and
 * execution events are never merged into agent text. Malformed input is
 * rejected (null) instead of rendered, so a bad event can never crash the
 * feed.
 *
 * Transport contract (src/workflow-activity.ts `publishActivity`): the live
 * `workflow.activity` SSE payload is FLAT — the whitelisted activity payload
 * fields are spread next to `activityId`, `executionId`, `stageIndex`, `kind`,
 * `at` and `sequence`. There is no nested `payload` object inside it.
 */

import type {
  WorkflowActivity,
  WorkflowActivityKind,
  WorkflowActivityPayload,
} from '../api/types.ts';
import { isRecord, readNumber, readString } from '../utils/json.ts';

const ACTIVITY_KINDS = new Set<string>([
  'stage.started',
  'stage.completed',
  'stage.failed',
  'step.started',
  'step.completed',
  'text.delta',
  'text.completed',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'status',
  'task.created',
  'task.transition',
]);

export function isActivityKind(value: unknown): value is WorkflowActivityKind {
  return typeof value === 'string' && ACTIVITY_KINDS.has(value);
}

/** Visual weight of one entry; mapped to a Badge variant by the component. */
export type ActivityTone = 'info' | 'success' | 'warning' | 'destructive' | 'secondary' | 'neutral';

export type ActivityEntryCategory = 'stage' | 'step' | 'message' | 'tool' | 'status' | 'task';

export interface ActivityDescription {
  title: string;
  detail?: string;
  tone: ActivityTone;
}

/** Cap the activity rows kept in component state; mirrors the backend cap. */
export const MAX_ACTIVITY_ROWS = 2_000;

/** Cap the rendered entries so a huge history cannot stall the dialog. */
export const MAX_RENDERED_ENTRIES = 400;

export interface ActivityFeedEntry {
  id: string;
  stageIndex: number;
  /** First timestamp of the source rows merged into this entry. */
  timestamp: number;
  /** Last timestamp of the source rows (differs from timestamp for messages). */
  lastTimestamp: number;
  category: ActivityEntryCategory;
  title: string;
  detail?: string;
  tone: ActivityTone;
  /** Grouped agent-message text; undefined for every other category. */
  text?: string;
  /** The source activity rows behind this entry, for the raw-detail view. */
  sourceRows: WorkflowActivity[];
}

/** Narrow one activity payload field by field; unknown keys are dropped. */
export function parseActivityPayload(value: unknown): WorkflowActivityPayload {
  if (!isRecord(value)) return {};
  return {
    stageName: readString(value, 'stageName'),
    agentId: readString(value, 'agentId'),
    taskId: readString(value, 'taskId'),
    // Task lifecycle fields (#68): whitelisted on the backend per kind.
    title: readString(value, 'title'),
    fromState: readString(value, 'fromState'),
    toState: readString(value, 'toState'),
    step: readNumber(value, 'step'),
    finish: readString(value, 'finish'),
    tokens: parseTokens(value.tokens),
    text: readString(value, 'text'),
    tool: readString(value, 'tool'),
    toolCallId: readString(value, 'toolCallId'),
    durationMs: readNumber(value, 'durationMs'),
    status: readString(value, 'status'),
    attempt: readNumber(value, 'attempt'),
    error: readString(value, 'error'),
  };
}

function parseTokens(value: unknown): WorkflowActivityPayload['tokens'] {
  if (!isRecord(value)) return undefined;
  const tokens: NonNullable<WorkflowActivityPayload['tokens']> = {};
  for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'] as const) {
    const amount = readNumber(value, key);
    if (amount !== undefined) tokens[key] = amount;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

/**
 * Parse one live `workflow.activity` SSE payload (flat shape). Returns null
 * for a malformed payload so callers can ignore it instead of rendering it.
 */
export function parseLiveActivity(
  payload: Record<string, unknown>,
  envelopeTimestamp: number,
  executionId: string,
): WorkflowActivity | null {
  const rawId = payload.activityId;
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return null;
  const stageIndex = readNumber(payload, 'stageIndex');
  const kind = payload.kind;
  if (stageIndex === undefined || !isActivityKind(kind)) return null;
  return {
    id: String(rawId),
    executionId,
    stageIndex,
    kind,
    timestamp: readNumber(payload, 'at') ?? envelopeTimestamp,
    sequence: readNumber(payload, 'sequence'),
    payload: parseActivityPayload(payload),
  };
}

/**
 * Validate one persisted row from GET .../activity. The backend sanitizes on
 * write, but the feed still refuses rows with an unusable shape so a corrupt
 * database cannot crash the timeline.
 */
export function parsePersistedActivity(value: unknown): WorkflowActivity | null {
  if (!isRecord(value)) return null;
  const id = readString(value, 'id');
  const executionId = readString(value, 'executionId');
  const stageIndex = readNumber(value, 'stageIndex');
  const timestamp = readNumber(value, 'timestamp');
  const kind = value.kind;
  if (id === undefined || executionId === undefined || stageIndex === undefined) return null;
  if (timestamp === undefined || !isActivityKind(kind)) return null;
  const payloadValue = value.payload;
  return {
    id,
    executionId,
    stageIndex,
    kind,
    timestamp,
    sequence: readNumber(value, 'sequence'),
    payload: parseActivityPayload(isRecord(payloadValue) ? payloadValue : undefined),
  };
}

function compareActivities(a: WorkflowActivity, b: WorkflowActivity): number {
  if (a.sequence !== undefined && b.sequence !== undefined && a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  return a.timestamp - b.timestamp;
}

/**
 * Merge incoming rows into the existing list, deduplicating by activity id
 * (incoming wins — a freshly persisted row replaces an earlier live copy).
 * The result stays chronological and is capped so state cannot grow without
 * bound. This is what prevents duplicates on reconnect replay and on reopen.
 */
export function mergeActivities(
  existing: WorkflowActivity[],
  incoming: WorkflowActivity[],
): WorkflowActivity[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, WorkflowActivity>();
  for (const row of existing) byId.set(row.id, row);
  for (const row of incoming) byId.set(row.id, row);
  const merged = [...byId.values()].sort(compareActivities);
  return merged.length > MAX_ACTIVITY_ROWS ? merged.slice(merged.length - MAX_ACTIVITY_ROWS) : merged;
}

/**
 * A stage is in flight when it started and has no terminal outcome yet. This
 * is per-stage, so a completed first stage does not hide a running later one.
 */
export function isExecutionRunning(activities: WorkflowActivity[]): boolean {
  const started = new Set<number>();
  const terminal = new Set<number>();
  for (const activity of activities) {
    if (activity.kind === 'stage.started') started.add(activity.stageIndex);
    else if (activity.kind === 'stage.completed' || activity.kind === 'stage.failed') {
      terminal.add(activity.stageIndex);
    }
  }
  for (const stageIndex of started) {
    if (!terminal.has(stageIndex)) return true;
  }
  return false;
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function tokenSummary(payload: WorkflowActivityPayload): string | undefined {
  const tokens = payload.tokens;
  if (tokens === undefined) return undefined;
  const parts: string[] = [];
  if (tokens.input !== undefined) parts.push(`${tokens.input} in`);
  if (tokens.output !== undefined) parts.push(`${tokens.output} out`);
  return parts.length > 0 ? parts.join(' / ') + ' tokens' : undefined;
}

/** Human-readable description for one activity row, per event class. */
export function describeActivity(
  kind: WorkflowActivityKind,
  payload: WorkflowActivityPayload,
): ActivityDescription {
  const stageName = payload.stageName;
  const stageSuffix = stageName === undefined ? '' : ` — ${stageName}`;
  switch (kind) {
    case 'stage.started':
      return {
        title: `Stage started${stageSuffix}`,
        detail: payload.agentId === undefined ? undefined : `Agent: ${payload.agentId}`,
        tone: 'info',
      };
    case 'stage.completed':
      return {
        title: `Stage completed${stageSuffix}`,
        detail: payload.durationMs === undefined ? undefined : `Took ${formatDuration(payload.durationMs)}`,
        tone: 'success',
      };
    case 'stage.failed':
      return {
        title: `Stage failed${stageSuffix}`,
        detail: payload.error,
        tone: 'destructive',
      };
    case 'step.started':
      return {
        title: payload.step === undefined ? 'Step started' : `Step ${payload.step} started`,
        tone: 'secondary',
      };
    case 'step.completed': {
      const tokens = tokenSummary(payload);
      const details: string[] = [];
      if (payload.finish !== undefined) details.push(`finish: ${payload.finish}`);
      if (tokens !== undefined) details.push(tokens);
      return {
        title: payload.step === undefined ? 'Step completed' : `Step ${payload.step} completed`,
        detail: details.length > 0 ? details.join(' · ') : undefined,
        tone: 'secondary',
      };
    }
    case 'tool.started':
      return { title: `Running tool: ${payload.tool ?? 'unknown'}`, tone: 'info' };
    case 'tool.completed':
      return {
        title: `Tool completed: ${payload.tool ?? 'unknown'}`,
        detail: payload.durationMs === undefined ? undefined : `Took ${formatDuration(payload.durationMs)}`,
        tone: 'success',
      };
    case 'tool.failed':
      return { title: `Tool failed: ${payload.tool ?? 'unknown'}`, tone: 'destructive' };
    case 'status': {
      const status = payload.status ?? 'unknown';
      if (status === 'retry') {
        return {
          title: 'Provider retrying',
          detail: payload.attempt === undefined ? undefined : `Attempt ${payload.attempt}`,
          tone: 'warning',
        };
      }
      if (status === 'error') return { title: 'Provider error', tone: 'destructive' };
      if (status === 'interrupted') return { title: 'Execution interrupted', tone: 'warning' };
      return { title: `Status: ${status}`, tone: 'secondary' };
    }
    // Task lifecycle rows (#68): distinct chronological entries with the
    // backlog task id and stage context. Never merged into agent text.
    case 'task.created': {
      const details: string[] = [];
      if (payload.taskId !== undefined) details.push(`Backlog task: ${payload.taskId}`);
      if (stageName !== undefined) details.push(`Stage: ${stageName}`);
      return {
        title: payload.title === undefined ? 'Task created' : `Task created: ${payload.title}`,
        detail: details.length > 0 ? details.join(' · ') : undefined,
        tone: 'info',
      };
    }
    case 'task.transition': {
      const { fromState, toState } = payload;
      if (fromState === undefined || toState === undefined) {
        return { title: `Task transition${stageSuffix}`, tone: 'info' };
      }
      const details: string[] = [];
      if (payload.taskId !== undefined) details.push(`Backlog task: ${payload.taskId}`);
      if (stageName !== undefined) details.push(`Stage: ${stageName}`);
      return {
        // Raw lifecycle state names on purpose: the Monitor must agree with
        // the task API state values, not the Backlog column display labels.
        title: `Task ${fromState} → ${toState}`,
        detail: details.length > 0 ? details.join(' · ') : undefined,
        tone: transitionTone(toState),
      };
    }
    // text.delta / text.completed are grouped into message entries by
    // buildFeedEntries and never described as standalone rows; text.completed
    // is the per-message lifecycle boundary that closes the open entry.
    case 'text.delta':
    case 'text.completed':
      return { title: 'Agent Message', tone: 'neutral' };
  }
}

/** Tone for a task transition: done is success, blocked/failed a warning. */
function transitionTone(toState: string): ActivityTone {
  if (toState === 'DONE') return 'success';
  if (toState === 'BLOCKED' || toState === 'FAILED') return 'warning';
  return 'info';
}

function categoryFor(kind: WorkflowActivityKind): ActivityEntryCategory {
  switch (kind) {
    case 'stage.started':
    case 'stage.completed':
    case 'stage.failed':
      return 'stage';
    case 'step.started':
    case 'step.completed':
      return 'step';
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
      return 'tool';
    case 'status':
      return 'status';
    case 'task.created':
    case 'task.transition':
      return 'task';
    case 'text.delta':
    case 'text.completed':
      return 'message';
  }
}

/**
 * Turn chronological activity rows into render entries.
 *
 * Agent messages: consecutive `text.delta` rows of one logical message
 * collapse into ONE "Agent Message" entry (the backend already coalesces the
 * token stream; this keeps the UI a timeline, not a transcript). The open
 * message is closed by a real lifecycle boundary — `text.completed` (the
 * adapter's per-message end marker) or any execution event — so later deltas
 * open a NEW entry instead of merging into an older message. This is what
 * keeps one logical message per entry and prevents indefinite merging.
 *
 * Execution events: step, tool, stage, status and task lifecycle rows each
 * render as their own described entry, never merged into agent text. Entry
 * order always follows the chronological row order, so an event between two
 * messages stays between them.
 */
export function buildFeedEntries(activities: WorkflowActivity[]): ActivityFeedEntry[] {
  const entries: ActivityFeedEntry[] = [];
  // The message the latest text rows still belong to, if any. null means the
  // previous message was finalized (or none was open), so the next delta
  // starts a fresh entry.
  let openMessage: ActivityFeedEntry | null = null;

  for (const activity of activities) {
    const { kind, payload, stageIndex } = activity;

    if (kind === 'text.delta') {
      const text = payload.text;
      if (text === undefined || text.length === 0) continue;
      if (openMessage !== null && openMessage.stageIndex === stageIndex) {
        // Message entries always carry text (set when the entry was opened);
        // ?? '' only satisfies the optional field type.
        openMessage.text = (openMessage.text ?? '') + text;
        openMessage.lastTimestamp = activity.timestamp;
        openMessage.sourceRows.push(activity);
        continue;
      }
      openMessage = {
        id: activity.id,
        stageIndex,
        timestamp: activity.timestamp,
        lastTimestamp: activity.timestamp,
        category: 'message',
        title: 'Agent Message',
        tone: 'neutral',
        text,
        sourceRows: [activity],
      };
      entries.push(openMessage);
      continue;
    }

    if (kind === 'text.completed') {
      // Message lifecycle boundary: finalize the open message. Never a
      // standalone row; later deltas open a new entry.
      openMessage = null;
      continue;
    }

    // Any execution event (step/tool/stage/status/task) closes the open
    // message: agent text is never grouped across it.
    openMessage = null;
    const description = describeActivity(kind, payload);
    entries.push({
      id: activity.id,
      stageIndex,
      timestamp: activity.timestamp,
      lastTimestamp: activity.timestamp,
      category: categoryFor(kind),
      title: description.title,
      detail: description.detail,
      tone: description.tone,
      sourceRows: [activity],
    });
  }
  return entries;
}

/** One consistent clock format for every row of the timeline. */
export function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}