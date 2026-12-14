/**
 * Phase 2D — Analytics & Observability: read-only aggregation queries.
 *
 * Every metric is derived from persisted lifecycle records, never from
 * application memory or simulated values:
 *   - Execution metrics:   workflow_executions (+ retry_attempts, durations)
 *   - Task throughput:     tasks + task_events transition history
 *   - Agent performance:   execution_stages (stage-level attribution)
 *   - Event log explorer:  the existing sse_events table used by SSE replay
 *
 * All queries are parameterized. Date ranges are half-open: [from, to).
 * Timestamps are epoch milliseconds (the unit used by the whole schema);
 * ISO strings are accepted as input and normalized to UTC milliseconds.
 */

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { redactSensitiveText } from "./workflow-activity.ts";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const DEFAULT_RANGE_MS = 30 * DAY_MS;
const MAX_BUCKETS = 500;
const MAX_PAYLOAD_CHARS = 4_000;
const MAX_SNIPPET_CHARS = 200;
const MAX_ERROR_TEXT_CHARS = 120;

/** Raised for malformed range/filter input; the API layer maps it to HTTP 400. */
export class AnalyticsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalyticsValidationError";
  }
}

/** Accept epoch milliseconds or an ISO 8601 string; normalize to integer ms. */
export function parseTimestamp(value: unknown, name: string): number {
  if (value === undefined || value === null || value === "") {
    throw new AnalyticsValidationError(`${name} must be a timestamp or ISO date`);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AnalyticsValidationError(`${name} is not a valid timestamp`);
    }
    return Math.trunc(value);
  }
  if (typeof value !== "string") {
    throw new AnalyticsValidationError(`${name} is not a valid ISO date or epoch milliseconds`);
  }
  const text = value.trim();
  if (/^-?\d+$/.test(text)) {
    return Math.trunc(Number(text));
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new AnalyticsValidationError(`${name} is not a valid ISO date or epoch milliseconds`);
  }
  return parsed;
}

export interface AnalyticsRange {
  from: number;
  to: number;
}

export function resolveRange(fromRaw: unknown, toRaw: unknown): AnalyticsRange {
  const to = toRaw === undefined || toRaw === null || toRaw === "" ? Date.now() : parseTimestamp(toRaw, "to");
  const from =
    fromRaw === undefined || fromRaw === null || fromRaw === "" ? to - DEFAULT_RANGE_MS : parseTimestamp(fromRaw, "from");
  if (from >= to) {
    throw new AnalyticsValidationError("from must be earlier than to");
  }
  return { from, to };
}

export function resolveBucket(intervalRaw: unknown, range: AnalyticsRange): number {
  if (intervalRaw !== undefined && intervalRaw !== null && typeof intervalRaw !== "string") {
    throw new AnalyticsValidationError("interval must be 'hour' or 'day'");
  }
  const interval = (intervalRaw ?? "day").toLowerCase();
  let bucketMs: number;
  if (interval === "hour") bucketMs = HOUR_MS;
  else if (interval === "day") bucketMs = DAY_MS;
  else throw new AnalyticsValidationError("interval must be 'hour' or 'day'");
  const buckets = Math.ceil((range.to - range.from) / bucketMs);
  if (buckets > MAX_BUCKETS) {
    throw new AnalyticsValidationError(
      `range too large for ${interval} buckets (would produce ${buckets} buckets; use a smaller range or 'day' interval)`,
    );
  }
  return bucketMs;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function safeRate(part: number, whole: number): number | null {
  if (whole <= 0) return null;
  return part / whole;
}

// ——————————————————————————————————————————————————————————————
// Execution metrics
// ——————————————————————————————————————————————————————————————

export interface ExecutionTrendPoint {
  bucketStart: string;
  bucketStartMs: number;
  executions: number;
  completed: number;
  failed: number;
  cancelled: number;
  averageDurationMs: number | null;
}

export interface ExecutionMetrics {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  totals: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    failureRate: number | null;
    averageDurationMs: number | null;
    finishedExecutions: number;
    retriedExecutions: number;
    totalRetryAttempts: number;
  };
  trend: ExecutionTrendPoint[];
}

/**
 * Executions are counted once per workflow_executions row. Stage retries are
 * attempts *inside* an execution (retry_attempts column); they never create
 * additional execution rows, so they are reported separately and never
 * inflate totals.
 */
export function getExecutionMetrics(
  db: DatabaseSync,
  range: AnalyticsRange,
  bucketMs: number,
): ExecutionMetrics {
  const statusRows = db
    .prepare(
      `SELECT status, COUNT(*) AS count, COALESCE(SUM(retry_attempts), 0) AS retry_attempts
       FROM workflow_executions
       WHERE started_at >= ? AND started_at < ?
       GROUP BY status`,
    )
    .all(range.from, range.to) as unknown as { status: string; count: number; retry_attempts: number }[];

  let total = 0;
  let running = 0;
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let retryAttempts = 0;
  for (const row of statusRows) {
    total += row.count;
    retryAttempts += row.retry_attempts;
    if (row.status === "running") running += row.count;
    else if (row.status === "completed") completed += row.count;
    else if (row.status === "failed") failed += row.count;
    else if (row.status === "cancelled") cancelled += row.count;
  }

  // Duration is only defined for executions that finished with a usable
  // completed_at; running or timestamp-less executions are excluded.
  const durationRow = db
    .prepare(
      `SELECT COUNT(*) AS finished, SUM(completed_at - started_at) AS total_ms
       FROM workflow_executions
       WHERE started_at >= ? AND started_at < ?
         AND completed_at IS NOT NULL
         AND completed_at >= started_at`,
    )
    .get(range.from, range.to) as { finished: number; total_ms: number | null } | undefined;

  const finished = durationRow?.finished ?? 0;
  const totalDurationMs = durationRow?.total_ms;
  const averageDurationMs =
    finished > 0 && totalDurationMs !== null && totalDurationMs !== undefined
      ? Math.round(totalDurationMs / finished)
      : null;

  const retriedRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM workflow_executions
       WHERE started_at >= ? AND started_at < ? AND retry_attempts > 0`,
    )
    .get(range.from, range.to) as { count: number } | undefined;

  const bucketRows = db
    .prepare(
      `SELECT CAST((started_at - ?) / ? AS INTEGER) AS bucket,
              status,
              COUNT(*) AS count,
              SUM(CASE WHEN completed_at IS NOT NULL AND completed_at >= started_at
                       THEN completed_at - started_at ELSE 0 END) AS duration_ms,
              SUM(CASE WHEN completed_at IS NOT NULL AND completed_at >= started_at THEN 1 ELSE 0 END) AS with_duration
       FROM workflow_executions
       WHERE started_at >= ? AND started_at < ?
       GROUP BY bucket, status`,
    )
    .all(range.from, bucketMs, range.from, range.to) as unknown as {
    bucket: number;
    status: string;
    count: number;
    duration_ms: number | null;
    with_duration: number;
  }[];

  interface BucketEntry {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    durationMs: number;
    withDuration: number;
  }
  const byBucket = new Map<number, BucketEntry>();
  for (const row of bucketRows) {
    const entry = byBucket.get(row.bucket) ?? { total: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0, withDuration: 0 };
    entry.total += row.count;
    if (row.status === "completed") entry.completed += row.count;
    else if (row.status === "failed") entry.failed += row.count;
    else if (row.status === "cancelled") entry.cancelled += row.count;
    entry.durationMs += row.duration_ms ?? 0;
    entry.withDuration += row.with_duration;
    byBucket.set(row.bucket, entry);
  }

  // Emit every bucket in the range, including zero-value buckets, so charts
  // and summary metrics share the same stable time axis.
  const trend: ExecutionTrendPoint[] = [];
  const bucketCount = Math.ceil((range.to - range.from) / bucketMs);
  for (let i = 0; i < bucketCount; i += 1) {
    const entry = byBucket.get(i);
    const bucketStart = range.from + i * bucketMs;
    trend.push({
      bucketStart: iso(bucketStart),
      bucketStartMs: bucketStart,
      executions: entry?.total ?? 0,
      completed: entry?.completed ?? 0,
      failed: entry?.failed ?? 0,
      cancelled: entry?.cancelled ?? 0,
      averageDurationMs:
        entry && entry.withDuration > 0 ? Math.round(entry.durationMs / entry.withDuration) : null,
    });
  }

  const finishedTotal = completed + failed + cancelled;
  return {
    range: { from: iso(range.from), to: iso(range.to), fromMs: range.from, toMs: range.to },
    interval: bucketMs === HOUR_MS ? "hour" : "day",
    totals: {
      total,
      running,
      completed,
      failed,
      cancelled,
      successRate: safeRate(completed, finishedTotal),
      failureRate: safeRate(failed, finishedTotal),
      averageDurationMs,
      finishedExecutions: finishedTotal,
      retriedExecutions: retriedRow?.count ?? 0,
      totalRetryAttempts: retryAttempts,
    },
    trend,
  };
}

// ——————————————————————————————————————————————————————————————
// Task throughput
// ——————————————————————————————————————————————————————————————

export interface TaskTrendPoint {
  bucketStart: string;
  bucketStartMs: number;
  created: number;
  completed: number;
  backlogAtBucketEnd: number;
}

export interface TaskThroughput {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  totals: {
    allTasks: number;
    createdInRange: number;
    completedInRange: number;
    averageCompletionDurationMs: number | null;
    currentStatusSnapshot: Record<string, number>;
    backlogNow: number;
  };
  trend: TaskTrendPoint[];
  limitations: string[];
}

/**
 * Historical completions come from task_events transition rows — never from
 * the current status column. A task is "completed" at the timestamp of its
 * first transition to DONE, so replays or later re-transitions cannot
 * double-count it.
 */
export function getTaskThroughput(
  db: DatabaseSync,
  range: AnalyticsRange,
  bucketMs: number,
): TaskThroughput {
  const allTasksRow = db.prepare("SELECT COUNT(*) AS count FROM tasks").get() as { count: number } | undefined;
  const createdRow = db
    .prepare("SELECT COUNT(*) AS count FROM tasks WHERE created_at >= ? AND created_at < ?")
    .get(range.from, range.to) as { count: number } | undefined;

  const statusRows = db
    .prepare("SELECT status, COUNT(*) AS count FROM tasks GROUP BY status")
    .all() as unknown as { status: string; count: number }[];
  const snapshot: Record<string, number> = {};
  let backlogNow = 0;
  for (const row of statusRows) {
    snapshot[row.status] = row.count;
    if (row.status !== "DONE") backlogNow += row.count;
  }

  // First DONE transition per task (completion time), restricted to the range.
  const completedRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM (
         SELECT task_id, MIN(created_at) AS completed_at
         FROM task_events
         WHERE event_type = 'transition' AND to_state = 'DONE'
         GROUP BY task_id
       ) WHERE completed_at >= ? AND completed_at < ?`,
    )
    .get(range.from, range.to) as { count: number } | undefined;

  const durationRow = db
    .prepare(
      `SELECT COUNT(*) AS count, AVG(completion_ms) AS avg_ms FROM (
         SELECT te.task_id, MIN(te.created_at) - t.created_at AS completion_ms
         FROM task_events te
         JOIN tasks t ON t.id = te.task_id
         WHERE te.event_type = 'transition' AND te.to_state = 'DONE'
           AND te.created_at >= t.created_at
         GROUP BY te.task_id
         HAVING MIN(te.created_at) >= ? AND MIN(te.created_at) < ?
       )`,
    )
    .get(range.from, range.to) as { count: number; avg_ms: number | null } | undefined;

  const createdPerBucket = db
    .prepare(
      `SELECT CAST((created_at - ?) / ? AS INTEGER) AS bucket, COUNT(*) AS count
       FROM tasks WHERE created_at >= ? AND created_at < ? GROUP BY bucket`,
    )
    .all(range.from, bucketMs, range.from, range.to) as unknown as { bucket: number; count: number }[];

  const completedPerBucket = db
    .prepare(
      `SELECT CAST((completed_at - ?) / ? AS INTEGER) AS bucket, COUNT(*) AS count FROM (
         SELECT task_id, MIN(created_at) AS completed_at
         FROM task_events
         WHERE event_type = 'transition' AND to_state = 'DONE'
         GROUP BY task_id
       ) WHERE completed_at >= ? AND completed_at < ? GROUP BY bucket`,
    )
    .all(range.from, bucketMs, range.from, range.to) as unknown as { bucket: number; count: number }[];

  const createdBeforeRange = (db
    .prepare("SELECT COUNT(*) AS count FROM tasks WHERE created_at < ?")
    .get(range.from) as { count: number } | undefined)?.count ?? 0;
  const completedBeforeRange = (db
    .prepare(
      `SELECT COUNT(*) AS count FROM (
         SELECT task_id, MIN(created_at) AS completed_at
         FROM task_events
         WHERE event_type = 'transition' AND to_state = 'DONE'
         GROUP BY task_id
       ) WHERE completed_at < ?`,
    )
    .get(range.from) as { count: number } | undefined)?.count ?? 0;

  const createdByBucket = new Map<number, number>();
  for (const row of createdPerBucket) createdByBucket.set(row.bucket, row.count);
  const completedByBucket = new Map<number, number>();
  for (const row of completedPerBucket) completedByBucket.set(row.bucket, row.count);

  const trend: TaskTrendPoint[] = [];
  const bucketCount = Math.ceil((range.to - range.from) / bucketMs);
  let cumulativeCreated = createdBeforeRange;
  let cumulativeCompleted = completedBeforeRange;
  for (let i = 0; i < bucketCount; i += 1) {
    const created = createdByBucket.get(i) ?? 0;
    const completed = completedByBucket.get(i) ?? 0;
    cumulativeCreated += created;
    cumulativeCompleted += completed;
    const bucketStart = range.from + i * bucketMs;
    trend.push({
      bucketStart: iso(bucketStart),
      bucketStartMs: bucketStart,
      created,
      completed,
      // Backlog = created on or before bucket end minus completed on or
      // before bucket end.
      backlogAtBucketEnd: Math.max(0, cumulativeCreated - cumulativeCompleted),
    });
  }

  const tasksWithoutCompletionEvents = (db
    .prepare(
      `SELECT COUNT(*) AS count FROM tasks t
       WHERE t.status = 'DONE'
         AND NOT EXISTS (
           SELECT 1 FROM task_events te
           WHERE te.task_id = t.id AND te.to_state = 'DONE'
         )`,
    )
    .get() as { count: number } | undefined)?.count ?? 0;

  const limitations: string[] = [];
  if (tasksWithoutCompletionEvents > 0) {
    limitations.push(
      `${tasksWithoutCompletionEvents} task(s) currently report DONE but have no recorded transition event; historical completion counts for them are unavailable.`,
    );
  }

  return {
    range: { from: iso(range.from), to: iso(range.to), fromMs: range.from, toMs: range.to },
    interval: bucketMs === HOUR_MS ? "hour" : "day",
    totals: {
      allTasks: allTasksRow?.count ?? 0,
      createdInRange: createdRow?.count ?? 0,
      completedInRange: completedRow?.count ?? 0,
      averageCompletionDurationMs:
        durationRow && durationRow.count > 0 && durationRow.avg_ms !== null && durationRow.avg_ms !== undefined
          ? Math.round(durationRow.avg_ms)
          : null,
      currentStatusSnapshot: snapshot,
      backlogNow,
    },
    trend,
    limitations,
  };
}

// ——————————————————————————————————————————————————————————————
// Agent performance
// ——————————————————————————————————————————————————————————————

export interface AgentActivityPoint {
  bucketStart: string;
  bucketStartMs: number;
  stages: number;
  successes: number;
  failures: number;
  pending: number;
  averageDurationMs: number | null;
}

export interface AgentPerformanceEntry {
  agentId: string;
  stageCount: number;
  successCount: number;
  failedCount: number;
  pendingCount: number;
  successRate: number | null;
  averageDurationMs: number | null;
  errorDistribution: { error: string; count: number }[];
  activity: AgentActivityPoint[];
}

export interface AgentPerformance {
  range: { from: string; to: string; fromMs: number; toMs: number };
  interval: string;
  source: string;
  totals: {
    stagesInRange: number;
    stagesWithoutAgentAssignment: number;
  };
  agents: AgentPerformanceEntry[];
  note: string;
}

/**
 * Attribution is stage-level: each stage lists its agent assignments, and a
 * stage assigned to several agents is counted for each of them. Stages with
 * no assignment are reported in `totals.stagesWithoutAgentAssignment` instead
 * of being attributed to a guessed agent. `activity` is a per-agent time
 * series over the same buckets as the execution/task trends, so every chart on
 * one page shares one date filter.
 */
export function getAgentPerformance(
  db: DatabaseSync,
  range: AnalyticsRange,
  bucketMs: number = DAY_MS,
): AgentPerformance {
  const stageRows = db
    .prepare(
      `SELECT agent.value AS agent_id,
              es.status,
              es.started_at,
              es.completed_at,
              es.error
       FROM execution_stages es
       JOIN json_each(es.agent_assignments) AS agent
       WHERE es.started_at IS NOT NULL
         AND es.started_at >= ?
         AND es.started_at < ?`,
    )
    .all(range.from, range.to) as unknown as {
    agent_id: string | null;
    status: string;
    started_at: number | null;
    completed_at: number | null;
    error: string | null;
  }[];

  const unassignedRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM execution_stages es
       WHERE es.started_at IS NOT NULL
         AND es.started_at >= ?
         AND es.started_at < ?
         AND NOT EXISTS (SELECT 1 FROM json_each(es.agent_assignments))`,
    )
    .get(range.from, range.to) as { count: number } | undefined;

  const bucketCount = Math.max(1, Math.ceil((range.to - range.from) / bucketMs));

  interface BucketAcc {
    stages: number;
    successes: number;
    failures: number;
    pending: number;
    durationSumMs: number;
    durationCount: number;
  }
  interface AgentAcc {
    agentId: string;
    stageCount: number;
    successCount: number;
    failedCount: number;
    pendingCount: number;
    durationSumMs: number;
    durationCount: number;
    errors: Map<string, number>;
    buckets: BucketAcc[];
  }
  const agents = new Map<string, AgentAcc>();
  for (const row of stageRows) {
    const agentId = row.agent_id === null || row.agent_id === "" ? "unknown" : String(row.agent_id);
    const acc = agents.get(agentId) ?? {
      agentId,
      stageCount: 0,
      successCount: 0,
      failedCount: 0,
      pendingCount: 0,
      durationSumMs: 0,
      durationCount: 0,
      errors: new Map<string, number>(),
      buckets: Array.from({ length: bucketCount }, () => ({
        stages: 0,
        successes: 0,
        failures: 0,
        pending: 0,
        durationSumMs: 0,
        durationCount: 0,
      })),
    };
    acc.stageCount += 1;
    if (row.status === "success") acc.successCount += 1;
    else if (row.status === "failed") acc.failedCount += 1;
    else acc.pendingCount += 1;

    // started_at is guaranteed non-null by the WHERE clause.
    const bucketIndex = Math.min(
      bucketCount - 1,
      Math.floor(((row.started_at!) - range.from) / bucketMs),
    );
    const bucket = acc.buckets[bucketIndex];
    if (bucket !== undefined) {
      bucket.stages += 1;
      if (row.status === "success") bucket.successes += 1;
      else if (row.status === "failed") bucket.failures += 1;
      else bucket.pending += 1;
    }

    if (
      row.completed_at !== null &&
      row.completed_at !== undefined &&
      row.started_at !== null &&
      row.completed_at >= row.started_at
    ) {
      const durationMs = row.completed_at - row.started_at;
      acc.durationSumMs += durationMs;
      acc.durationCount += 1;
      if (bucket !== undefined) {
        bucket.durationSumMs += durationMs;
        bucket.durationCount += 1;
      }
    }
    if (row.status === "failed" && typeof row.error === "string" && row.error.trim() !== "") {
      const key = redactSensitiveText(row.error).trim().slice(0, MAX_ERROR_TEXT_CHARS);
      acc.errors.set(key, (acc.errors.get(key) ?? 0) + 1);
    }
    agents.set(agentId, acc);
  }

  const entries: AgentPerformanceEntry[] = [];
  for (const acc of agents.values()) {
    const finished = acc.successCount + acc.failedCount;
    const activity: AgentActivityPoint[] = [];
    for (let i = 0; i < bucketCount; i += 1) {
      const bucket = acc.buckets[i]!;
      const bucketStart = range.from + i * bucketMs;
      activity.push({
        bucketStart: iso(bucketStart),
        bucketStartMs: bucketStart,
        stages: bucket.stages,
        successes: bucket.successes,
        failures: bucket.failures,
        pending: bucket.pending,
        averageDurationMs:
          bucket.durationCount > 0 ? Math.round(bucket.durationSumMs / bucket.durationCount) : null,
      });
    }
    entries.push({
      agentId: acc.agentId,
      stageCount: acc.stageCount,
      successCount: acc.successCount,
      failedCount: acc.failedCount,
      pendingCount: acc.pendingCount,
      // Success rate is only meaningful once at least one stage reached a
      // terminal state; incomplete data yields null instead of a guessed score.
      successRate: safeRate(acc.successCount, finished),
      averageDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSumMs / acc.durationCount) : null,
      errorDistribution: [...acc.errors.entries()]
        .map(([error, count]) => ({ error, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      activity,
    });
  }
  entries.sort((a, b) => b.stageCount - a.stageCount);

  return {
    range: { from: iso(range.from), to: iso(range.to), fromMs: range.from, toMs: range.to },
    interval: bucketMs === HOUR_MS ? "hour" : "day",
    source: "workflow stage executions (execution_stages)",
    totals: {
      stagesInRange: entries.reduce((sum, entry) => sum + entry.stageCount, 0),
      stagesWithoutAgentAssignment: unassignedRow?.count ?? 0,
    },
    agents: entries,
    note:
      "Counts are stage-level execution attempts attributed to each agent in the stage's assignment list. Discovery runs and backlog tasks are not attributed to agents.",
  };
}

// ——————————————————————————————————————————————————————————————
// Event log explorer (built on the existing sse_events table)
// ——————————————————————————————————————————————————————————————

/**
 * Page sizes offered by the event explorer. The API validates against this
 * list so a client cannot request an unbounded page or an unsupported size.
 */
export const EVENT_PAGE_SIZES = [10, 50, 100] as const;
export type EventPageSize = (typeof EVENT_PAGE_SIZES)[number];
export const DEFAULT_EVENT_PAGE_SIZE: EventPageSize = 10;

/**
 * Sortable event columns. These are the columns the UI renders as sortable;
 * payload/snippet is deliberately absent because it is free-form JSON rather
 * than a meaningful ordering key.
 */
export const EVENT_SORT_COLUMNS = [
  "sequence",
  "timestamp",
  "eventType",
  "aggregateType",
  "aggregateId",
] as const;
export type EventSortColumn = (typeof EVENT_SORT_COLUMNS)[number];
export type SortDirection = "asc" | "desc";
export const DEFAULT_EVENT_SORT: EventSortColumn = "sequence";
export const DEFAULT_EVENT_SORT_DIRECTION: SortDirection = "desc";

export interface EventSearchFilters {
  range: AnalyticsRange;
  eventType?: string;
  aggregateType?: string;
  aggregateId?: string;
  agentId?: string;
  query?: string;
  /** Conventional page number, 1-based. Used with pageSize. */
  page?: number;
  /** Conventional page size. Validated against EVENT_PAGE_SIZES by the API. */
  pageSize?: EventPageSize;
  /** Column to sort the complete filtered dataset by. */
  sort?: EventSortColumn;
  direction?: SortDirection;
  /** Legacy cursor snapshot pagination, retained for existing clients/tests. */
  cursor?: number;
  /** Legacy cursor page size, retained alongside cursor. */
  limit?: number;
}

export interface EventLogEntry {
  sequence: number;
  id: string;
  timestamp: number;
  timestampIso: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  snippet: string;
}

export interface EventSearchResult {
  range: { from: string; to: string; fromMs: number; toMs: number };
  filters: Record<string, unknown>;
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  sort: EventSortColumn;
  direction: SortDirection;
  /**
   * The legacy cursor response fields remain present in both modes. In page
   * mode they describe the requested page size and nextCursor is null.
   */
  limit: number;
  nextCursor: number | null;
  events: EventLogEntry[];
}

/** Recursively redact secrets from untrusted event payloads. */
function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return redactSensitiveText(value).slice(0, MAX_PAYLOAD_CHARS);
  }
  if (depth >= 8 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = redactValue(item, depth + 1);
  }
  return out;
}

function sanitizePayload(rawPayload: string): { payload: unknown; malformed: boolean } {
  try {
    return { payload: redactValue(JSON.parse(rawPayload), 0), malformed: false };
  } catch {
    // Rows written before strict validation can hold non-JSON payloads; keep
    // the row visible but mark it malformed instead of crashing the explorer.
    return { payload: null, malformed: true };
  }
}

/** Escape user input for LIKE matching (parameterized, with literal wildcards). */
function likePattern(query: string): string {
  const escaped = query.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
  return `%${escaped}%`;
}

interface EventRow {
  sequence: number;
  id: string;
  timestamp: number;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: string;
  schema_version: number;
}

/** Build the filter-only conditions shared by both pagination modes. */
function eventFilterSql(filters: EventSearchFilters): { conditions: string[]; params: SQLInputValue[] } {
  const conditions: string[] = ["timestamp >= ?", "timestamp < ?"];
  const params: SQLInputValue[] = [filters.range.from, filters.range.to];

  if (filters.eventType) {
    conditions.push("event_type = ?");
    params.push(filters.eventType);
  }
  if (filters.aggregateType) {
    conditions.push("aggregate_type = ?");
    params.push(filters.aggregateType);
  }
  if (filters.aggregateId) {
    conditions.push("aggregate_id = ?");
    params.push(filters.aggregateId);
  }
  if (filters.agentId) {
    // json_valid guards rows whose payload is not JSON; malformed payloads
    // must not make the whole explorer query fail.
    conditions.push("json_valid(payload) AND json_extract(payload, '$.agentId') = ?");
    params.push(filters.agentId);
  }
  if (filters.query) {
    const pattern = likePattern(filters.query);
    conditions.push("(event_type LIKE ? ESCAPE '\\' OR aggregate_id LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern, pattern);
  }

  return { conditions, params };
}

function toEventLogEntry(row: EventRow): EventLogEntry {
  const { payload, malformed } = sanitizePayload(row.payload);
  const snippet = (malformed ? row.payload : JSON.stringify(payload)).slice(0, MAX_SNIPPET_CHARS);
  return {
    sequence: row.sequence,
    id: row.id,
    timestamp: row.timestamp,
    timestampIso: iso(row.timestamp),
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload: malformed ? { malformedPayload: true } : payload,
    snippet,
  };
}

/**
 * Text comparison for the event explorer. `Intl.Collator` is locale-aware and
 * case-insensitive, matching the A–Z / Z–A expectation of the UI. Numeric
 * columns never go through this path.
 */
const EVENT_TEXT_COLLATOR = new Intl.Collator("en", { sensitivity: "base", numeric: false });

/**
 * Return the canonical sort value for a row. Dates use epoch milliseconds and
 * sequence uses the integer column, so neither is ever compared as a display
 * string. All sortable columns are NOT NULL in schema v5; the `null` arm keeps
 * the explicit missing-value policy (missing sorts last) if a legacy row ever
 * violates that constraint.
 */
function eventSortValue(row: EventRow, sort: EventSortColumn): string | number | null {
  switch (sort) {
    case "sequence":
      return row.sequence;
    case "timestamp":
      return row.timestamp;
    case "eventType":
      return row.event_type;
    case "aggregateType":
      return row.aggregate_type;
    case "aggregateId":
      return row.aggregate_id;
  }
}

/**
 * Sort the complete matching dataset before pagination. Missing values are
 * always last, independent of direction. Equal values are broken by sequence
 * in the same direction, which makes every page boundary deterministic.
 */
function compareEventRows(
  left: EventRow,
  right: EventRow,
  sort: EventSortColumn,
  direction: SortDirection,
): number {
  const leftValue = eventSortValue(left, sort);
  const rightValue = eventSortValue(right, sort);

  if (leftValue === null) return rightValue === null ? 0 : 1;
  if (rightValue === null) return -1;

  let comparison: number;
  if (typeof leftValue === "number" && typeof rightValue === "number") {
    comparison = leftValue - rightValue;
  } else if (typeof leftValue === "string" && typeof rightValue === "string") {
    comparison = EVENT_TEXT_COLLATOR.compare(leftValue, rightValue);
  } else {
    // A column cannot mix numeric and string values; treat an impossible mixed
    // row as equal and let the sequence tie-breaker keep the order stable.
    comparison = 0;
  }

  if (comparison === 0) {
    const tieBreak = left.sequence - right.sequence;
    return direction === "asc" ? tieBreak : -tieBreak;
  }
  return direction === "asc" ? comparison : -comparison;
}

/**
 * Page-number pagination over the complete filtered dataset. The sort runs
 * before the page slice, so page 2 continues exactly where page 1 stopped even
 * when the sort column has duplicate values. `page` is clamped to the last page
 * when a caller asks past the end (the last page is still useful, not an empty
 * page with misleading metadata).
 *
 * Cursor pagination on `sequence` remains available when `limit` or `cursor` is
 * supplied. The cursor is the last sequence already returned, so events that
 * arrive while the user pages never shift rows into or out of a page.
 */
export function searchEventLog(db: DatabaseSync, filters: EventSearchFilters): EventSearchResult {
  const { conditions, params } = eventFilterSql(filters);
  const where = conditions.join(" AND ");

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM sse_events WHERE ${where}`)
    .get(...params) as { count: number } | undefined;
  const total = totalRow?.count ?? 0;

  const cursorMode = filters.cursor !== undefined || filters.limit !== undefined;
  if (cursorMode) {
    const limit = filters.limit ?? 50;
    const cursorConditions = [...conditions];
    const cursorParams = [...params];
    if (filters.cursor !== undefined && Number.isFinite(filters.cursor)) {
      cursorConditions.push("sequence < ?");
      cursorParams.push(filters.cursor);
    }
    const cursorWhere = cursorConditions.join(" AND ");

    const rows = db
      .prepare(
        `SELECT sequence, id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version
         FROM sse_events
         WHERE ${cursorWhere}
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(...cursorParams, limit + 1) as unknown as EventRow[];

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      range: { from: iso(filters.range.from), to: iso(filters.range.to), fromMs: filters.range.from, toMs: filters.range.to },
      filters: {
        eventType: filters.eventType,
        aggregateType: filters.aggregateType,
        aggregateId: filters.aggregateId,
        agentId: filters.agentId,
        query: filters.query,
      },
      total,
      page: 1,
      pageSize: limit,
      totalPages,
      sort: DEFAULT_EVENT_SORT,
      direction: DEFAULT_EVENT_SORT_DIRECTION,
      limit,
      nextCursor: hasMore ? pageRows.at(-1)?.sequence ?? null : null,
      events: pageRows.map(toEventLogEntry),
    };
  }

  const sort = filters.sort ?? DEFAULT_EVENT_SORT;
  const direction =
    filters.direction ?? (sort === DEFAULT_EVENT_SORT ? DEFAULT_EVENT_SORT_DIRECTION : "asc");
  const pageSize = filters.pageSize ?? DEFAULT_EVENT_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = filters.page ?? 1;
  const page = Math.min(Math.max(requestedPage, 1), totalPages);

  // Sort before slicing: a LIMIT/OFFSET before ORDER BY would paginate an
  // arbitrary subset and repeat or skip rows across pages.
  const rows = db
    .prepare(
      `SELECT sequence, id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version
       FROM sse_events
       WHERE ${where}`,
    )
    .all(...params) as unknown as EventRow[];
  rows.sort((left, right) => compareEventRows(left, right, sort, direction));

  const offset = (page - 1) * pageSize;
  const pageRows = rows.slice(offset, offset + pageSize);

  return {
    range: { from: iso(filters.range.from), to: iso(filters.range.to), fromMs: filters.range.from, toMs: filters.range.to },
    filters: {
      eventType: filters.eventType,
      aggregateType: filters.aggregateType,
      aggregateId: filters.aggregateId,
      agentId: filters.agentId,
      query: filters.query,
    },
    total,
    page,
    pageSize,
    totalPages,
    sort,
    direction,
    limit: pageSize,
    nextCursor: null,
    events: pageRows.map(toEventLogEntry),
  };
}

export function getEventDetail(db: DatabaseSync, eventId: string): EventLogEntry | null {
  const row = db
    .prepare(
      `SELECT sequence, id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version
       FROM sse_events WHERE id = ? ORDER BY sequence DESC LIMIT 1`,
    )
    .get(eventId) as unknown as {
    sequence: number;
    id: string;
    timestamp: number;
    event_type: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: string;
    schema_version: number;
  } | undefined;
  if (!row) return null;
  const { payload, malformed } = sanitizePayload(row.payload);
  return {
    sequence: row.sequence,
    id: row.id,
    timestamp: row.timestamp,
    timestampIso: iso(row.timestamp),
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload: malformed ? { malformedPayload: true } : payload,
    snippet: (malformed ? row.payload : JSON.stringify(payload)).slice(0, MAX_SNIPPET_CHARS),
  };
}

export function distinctEventTypes(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT DISTINCT event_type FROM sse_events ORDER BY event_type ASC")
    .all() as unknown as { event_type: string }[];
  return rows.map((row) => row.event_type);
}

/** Aggregate types present in the log — used by the explorer to offer task/execution filters. */
export function distinctAggregateTypes(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT DISTINCT aggregate_type FROM sse_events ORDER BY aggregate_type ASC")
    .all() as unknown as { aggregate_type: string }[];
  return rows.map((row) => row.aggregate_type);
}
