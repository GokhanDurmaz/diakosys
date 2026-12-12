/**
 * Notification read state.
 *
 * A notification is a persisted event row in `sse_events`: the header panel reads
 * the same rows the SSE stream replays on reconnect, so read state belongs to
 * those rows rather than to any client-side list. `read_at` is NULL while the
 * event is unread and is set to the timestamp of the "mark all read" operation.
 *
 * Because the flag is a column on the event row, a page refresh or an SSE
 * reconnect cannot resurrect a notification that was already read, and an event
 * published after the mark-read transaction keeps NULL and is therefore unread.
 */

import type { DatabaseSync } from "node:sqlite";
import { withWriteTx } from "./tx.ts";

export const NOTIFICATION_DEFAULT_LIMIT = 20;
export const NOTIFICATION_MAX_LIMIT = 100;

export interface NotificationItem {
  id: string;
  timestamp: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  readAt: number | null;
  unread: boolean;
}

export interface NotificationList {
  items: NotificationItem[];
  total: number;
  unread: number;
  limit: number;
  offset: number;
}

interface NotificationRow {
  id: string;
  timestamp: number;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: string;
  read_at: number | null;
}

function toItem(row: NotificationRow): NotificationItem {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed payload must not hide the notification itself.
    payload = {};
  }

  return {
    id: row.id,
    timestamp: row.timestamp,
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload,
    readAt: row.read_at ?? null,
    unread: row.read_at === null,
  };
}

export function listNotifications(
  db: DatabaseSync,
  limit: number,
  offset: number,
): NotificationList {
  const totals = db
    .prepare("SELECT COUNT(*) AS total, COUNT(CASE WHEN read_at IS NULL THEN 1 END) AS unread FROM sse_events")
    .get() as { total: number; unread: number };

  // Most recent first, matching the order the header panel renders.
  const rows = db
    .prepare(
      "SELECT id, timestamp, event_type, aggregate_type, aggregate_id, payload, read_at " +
        "FROM sse_events ORDER BY sequence DESC LIMIT ? OFFSET ?",
    )
    .all(limit, offset) as unknown as NotificationRow[];

  return {
    items: rows.map(toItem),
    total: Number(totals.total),
    unread: Number(totals.unread),
    limit,
    offset,
  };
}

export function countUnreadNotifications(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT COUNT(*) AS unread FROM sse_events WHERE read_at IS NULL")
    .get() as { unread: number };
  return Number(row.unread);
}

/**
 * Mark every stored notification as read in one transaction. The operation is
 * idempotent: a second call updates no rows and reports marked = 0. Events
 * published after this transaction are unaffected and stay unread.
 */
export function markAllNotificationsRead(db: DatabaseSync, readAt: number): { marked: number; readAt: number } {
  // `withWriteTx` opens BEGIN IMMEDIATE/COMMIT on the same connection, so the
  // statement is prepared on the database like everywhere else in the store.
  return withWriteTx(db, () => {
    const result = db.prepare("UPDATE sse_events SET read_at = ? WHERE read_at IS NULL").run(readAt);
    return { marked: Number(result.changes ?? 0), readAt };
  });
}
