/**
 * Persisted, privacy-safe workflow activity.
 *
 * Activity is derived only from events the OpenCode adapters actually receive.
 * It never contains hidden reasoning, tool input/output, prompts, credentials,
 * or environment values. Text that reaches the activity feed is redacted for
 * common secret shapes and bounded before it is stored.
 */

import type { DatabaseSync } from "node:sqlite";
import type { EventBus, SupportedEventType } from "./events.ts";
import { eventBus } from "./events.ts";
import type { OpenCodeActivity } from "./opencode.ts";

/** Hard cap per execution so a long-running or chatty model cannot grow the DB without bound. */
export const MAX_ACTIVITY_ROWS_PER_EXECUTION = 2_000;

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const MAX_TEXT_CHUNK = 4_000;

export type WorkflowActivityKind =
  | "stage.started"
  | "stage.completed"
  | "stage.failed"
  | "step.started"
  | "step.completed"
  | "text.delta"
  | "text.completed"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "status"
  | "task.created"
  | "task.transition";

export interface WorkflowActivity {
  id: string;
  executionId: string;
  stageIndex: number;
  kind: WorkflowActivityKind;
  timestamp: number;
  /** Monotonic persistence order. */
  sequence: number;
  payload: Record<string, unknown>;
}

export interface RecordWorkflowActivityOptions {
  bus?: EventBus;
  maxRows?: number;
}

export interface WorkflowActivityInput {
  executionId: string;
  stageIndex: number;
  kind: WorkflowActivityKind;
  payload?: Record<string, unknown>;
}

/** Create the activity table. Safe to call repeatedly on existing databases. */
export function createWorkflowActivityTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_activity (
      sequence     INTEGER PRIMARY KEY AUTOINCREMENT,
      id           TEXT NOT NULL UNIQUE,
      execution_id TEXT NOT NULL REFERENCES workflow_executions(id) ON DELETE CASCADE,
      stage_index  INTEGER NOT NULL,
      kind         TEXT NOT NULL,
      timestamp    INTEGER NOT NULL,
      payload      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_activity_execution
      ON workflow_activity(execution_id, sequence);
  `);
}

/**
 * Remove common credential shapes from free text. This is a defensive filter,
 * not a guarantee: the activity feed never receives tool inputs/outputs or
 * reasoning, which is where secrets are most likely to appear.
 */
export function redactSensitiveText(value: string): string {
  return value
    .replace(
      /(\b(?:api[_-]?key|secret|token|password|passwd|authorization)\b\s*[:=]\s*)([^\s,;]+)/gi,
      "$1[redacted]",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b(?:sk|ghp|gho|ghu|ghs|ghr)-[A-Za-z0-9_-]{8,}/g, "[redacted]");
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  return text.slice(0, maxLength);
}

function boundedNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function sanitizeTokens(value: unknown): Record<string, number> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const tokens: Record<string, number> = {};
  for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"]) {
    const number = boundedNumber(source[key]);
    if (number !== undefined) tokens[key] = number;
  }
  return Object.keys(tokens).length > 0 ? tokens : undefined;
}

/** Whitelist every field by kind; unknown keys and free-form objects are dropped. */
function sanitizePayload(
  kind: WorkflowActivityKind,
  payload: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const source = payload ?? {};
  switch (kind) {
    case "stage.started":
      return {
        stageName: boundedString(source.stageName, 200),
        agentId: boundedString(source.agentId, 200),
        taskId: boundedString(source.taskId, 200),
      };
    case "stage.completed":
    case "stage.failed":
      return {
        stageName: boundedString(source.stageName, 200),
        agentId: boundedString(source.agentId, 200),
        taskId: boundedString(source.taskId, 200),
        durationMs: boundedNumber(source.durationMs),
        error:
          kind === "stage.failed" && typeof source.error === "string"
            ? redactSensitiveText(source.error).slice(0, 2_000)
            : undefined,
      };
    case "step.started":
      return { step: boundedNumber(source.step) };
    case "step.completed":
      return {
        step: boundedNumber(source.step),
        finish: boundedString(source.finish, 80),
        tokens: sanitizeTokens(source.tokens),
      };
    case "text.delta":
      return {
        text:
          typeof source.text === "string"
            ? redactSensitiveText(source.text).slice(0, MAX_TEXT_CHUNK)
            : undefined,
      };
    case "text.completed":
      return {};
    case "tool.started":
    case "tool.completed":
    case "tool.failed":
      return {
        tool: boundedString(source.tool, 80),
        toolCallId: boundedString(source.toolCallId, 120),
        durationMs: boundedNumber(source.durationMs),
      };
    case "status":
      return {
        status: boundedString(source.status, 80),
        attempt: boundedNumber(source.attempt),
      };
    // Task lifecycle rows (#68): the Monitor renders these as their own
    // chronological entries, so they carry the backlog task id, the state
    // change, and the stage context — nothing else.
    case "task.created":
      return {
        taskId: boundedString(source.taskId, 200),
        title: boundedString(source.title, 200),
        stageName: boundedString(source.stageName, 200),
      };
    case "task.transition":
      return {
        taskId: boundedString(source.taskId, 200),
        fromState: boundedString(source.fromState, 40),
        toState: boundedString(source.toState, 40),
        stageName: boundedString(source.stageName, 200),
      };
  }
}

function publishActivity(
  bus: EventBus,
  activity: WorkflowActivity,
): void {
  const event: SupportedEventType = {
    id: `evt_${activity.id}`,
    timestamp: activity.timestamp,
    eventType: "workflow.activity",
    aggregateType: "workflow",
    aggregateId: activity.executionId,
    payload: {
      ...activity.payload,
      activityId: activity.id,
      executionId: activity.executionId,
      stageIndex: activity.stageIndex,
      kind: activity.kind,
      at: activity.timestamp,
      sequence: activity.sequence,
    },
    schemaVersion: 1,
  };
  try {
    bus.publish(event);
  } catch (err) {
    console.error("[WorkflowActivity] Failed to publish activity event:", err);
  }
}

/**
 * Persist one activity row and publish the matching `workflow.activity` event.
 * Returns null when the execution no longer exists or the insert was ignored.
 * Never throws: activity is observational and must not break execution.
 */
export function recordWorkflowActivity(
  db: DatabaseSync,
  input: WorkflowActivityInput,
  options: RecordWorkflowActivityOptions = {},
): WorkflowActivity | null {
  try {
    const exists = db
      .prepare(`SELECT 1 AS present FROM workflow_executions WHERE id = ?`)
      .get(input.executionId) as { present?: number } | undefined;
    if (exists === undefined) return null;

    const timestamp = Date.now();
    const id = `act_${timestamp}_${Math.random().toString(36).slice(2, 10)}`;
    const payload = sanitizePayload(input.kind, input.payload);
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO workflow_activity
           (id, execution_id, stage_index, kind, timestamp, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.executionId,
        input.stageIndex,
        input.kind,
        timestamp,
        JSON.stringify(payload),
      );

    if (Number(result.changes) === 0) return null;
    const sequence = Number(result.lastInsertRowid);

    const maxRows = Math.max(1, Math.trunc(options.maxRows ?? MAX_ACTIVITY_ROWS_PER_EXECUTION));
    db.prepare(
      `DELETE FROM workflow_activity
       WHERE execution_id = ?
         AND sequence < (
           SELECT sequence FROM workflow_activity
           WHERE execution_id = ?
           ORDER BY sequence DESC
           LIMIT 1 OFFSET ?
         )`,
    ).run(input.executionId, input.executionId, maxRows);

    const activity: WorkflowActivity = {
      id,
      executionId: input.executionId,
      stageIndex: input.stageIndex,
      kind: input.kind,
      timestamp,
      sequence,
      payload,
    };
    publishActivity(options.bus ?? eventBus, activity);
    return activity;
  } catch (err) {
    console.error("[WorkflowActivity] Failed to record activity:", err);
    return null;
  }
}

/** Load persisted activity for one execution, oldest first, newest `limit` rows. */
export function listWorkflowActivity(
  db: DatabaseSync,
  executionId: string,
  limit = 500,
): WorkflowActivity[] {
  const safeLimit = Math.max(1, Math.min(MAX_ACTIVITY_ROWS_PER_EXECUTION, Math.trunc(limit)));
  const rows = db
    .prepare(
      `SELECT sequence, id, execution_id, stage_index, kind, timestamp, payload
       FROM (
         SELECT sequence, id, execution_id, stage_index, kind, timestamp, payload
         FROM workflow_activity
         WHERE execution_id = ?
         ORDER BY sequence DESC
         LIMIT ?
       )
       ORDER BY sequence ASC`,
    )
    .all(executionId, safeLimit) as Record<string, unknown>[];

  return rows.map((row) => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(String(row.payload));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // A malformed row is skipped defensively rather than breaking the feed.
    }
    return {
      id: String(row.id),
      executionId: String(row.execution_id),
      stageIndex: Number(row.stage_index),
      kind: String(row.kind) as WorkflowActivityKind,
      timestamp: Number(row.timestamp),
      sequence: Number(row.sequence),
      payload,
    };
  });
}

export interface StageActivityRecorderOptions {
  executionId: string;
  stageIndex: number;
  stageName: string;
  agentId: string;
  taskId: string;
  bus?: EventBus;
  maxRows?: number;
  flushIntervalMs?: number;
}

export interface StageActivityRecorder {
  /** Record the real stage start (called after the stage row is persisted). */
  start(): void;
  /** Observe one adapter activity event. Never throws. */
  observe(activity: OpenCodeActivity): void;
  /** Flush pending text and record the stage outcome. */
  finish(status: "completed" | "failed", extra?: { error?: string; durationMs?: number }): void;
  /** Flush and stop without recording an outcome. */
  dispose(): void;
}

/**
 * Per-stage activity collector. Text deltas are coalesced so a token stream
 * produces a bounded number of rows instead of one row per token.
 */
export function createStageActivityRecorder(
  db: DatabaseSync,
  options: StageActivityRecorderOptions,
): StageActivityRecorder {
  const startedAt = Date.now();
  let textBuffer = "";
  let timer: NodeJS.Timeout | null = null;
  let finished = false;

  const record = (kind: WorkflowActivityKind, payload?: Record<string, unknown>) => {
    recordWorkflowActivity(
      db,
      {
        executionId: options.executionId,
        stageIndex: options.stageIndex,
        kind,
        payload,
      },
      { bus: options.bus, maxRows: options.maxRows },
    );
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (textBuffer.length === 0) return;
    const text = redactSensitiveText(textBuffer);
    textBuffer = "";
    for (let offset = 0; offset < text.length; offset += MAX_TEXT_CHUNK) {
      record("text.delta", { text: text.slice(offset, offset + MAX_TEXT_CHUNK) });
    }
  };

  const scheduleFlush = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        flush();
      } catch (err) {
        console.error("[WorkflowActivity] Failed to flush text activity:", err);
      }
    }, Math.max(0, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS));
    timer.unref?.();
  };

  return {
    start(): void {
      try {
        record("stage.started", {
          stageName: options.stageName,
          agentId: options.agentId,
          taskId: options.taskId,
        });
      } catch (err) {
        console.error("[WorkflowActivity] Failed to record stage start:", err);
      }
    },

    observe(activity: OpenCodeActivity): void {
      if (finished) return;
      try {
        switch (activity.type) {
          case "text.delta": {
            if (typeof activity.text !== "string" || activity.text.length === 0) return;
            textBuffer += activity.text;
            if (textBuffer.length >= MAX_TEXT_CHUNK) flush();
            else scheduleFlush();
            return;
          }
          case "text.completed": {
            flush();
            record("text.completed");
            return;
          }
          case "step.started": {
            record("step.started", { step: activity.step });
            return;
          }
          case "step.completed": {
            record("step.completed", {
              step: activity.step,
              finish: activity.finish,
              tokens: activity.tokens,
            });
            return;
          }
          case "tool.started":
          case "tool.completed":
          case "tool.failed": {
            record(activity.type, {
              tool: activity.tool,
              toolCallId: activity.toolCallId,
              durationMs: activity.durationMs,
            });
            return;
          }
          case "status": {
            record("status", { status: activity.status, attempt: activity.attempt });
            return;
          }
        }
      } catch (err) {
        console.error("[WorkflowActivity] Failed to observe adapter activity:", err);
      }
    },

    finish(status, extra): void {
      if (finished) return;
      finished = true;
      try {
        flush();
        record(status === "completed" ? "stage.completed" : "stage.failed", {
          stageName: options.stageName,
          agentId: options.agentId,
          taskId: options.taskId,
          durationMs: extra?.durationMs ?? Math.max(0, Date.now() - startedAt),
          error: extra?.error,
        });
      } catch (err) {
        console.error("[WorkflowActivity] Failed to record stage outcome:", err);
      }
    },

    dispose(): void {
      if (finished) return;
      finished = true;
      try {
        flush();
      } catch (err) {
        console.error("[WorkflowActivity] Failed to dispose activity recorder:", err);
      }
    },
  };
}
