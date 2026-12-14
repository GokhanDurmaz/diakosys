/**
 * Persistent event storage using SQLite
 */

import type { DatabaseSync } from "node:sqlite";
import type { EventEnvelope, PersistedEvent } from "./events.ts";

const TABLE_NAME = "sse_events";

interface EventRow {
  id: string;
  timestamp: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: string;
  schemaVersion: number;
}

export function validateEventRow(row: EventEnvelope | PersistedEvent): boolean {
  if (!row.id || !row.eventType || !row.aggregateId) return false;
  const payload: unknown = row.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false;
  return true;
}

/**
 * Event payloads are JSON objects by contract. A malformed or non-object
 * payload becomes an empty object so replay never crashes on one bad row.
 */
function parseEventPayload(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

export function ensureEventsTable(db: DatabaseSync): void {
  // Check if table exists; create with v5 schema if not
  const existingColumns = db.prepare(`PRAGMA table_info(${TABLE_NAME})`).all() as unknown as { name: string }[];
  if (existingColumns.length > 0) {
    // Table exists - check for sequence column
    const hasSequence = existingColumns.some(c => c.name === 'sequence');
    if (!hasSequence) {
      // Need to migrate from v4 schema (id PRIMARY KEY) to v5 (sequence PRIMARY KEY)
      // Create new table with v5 schema
      db.exec(`CREATE TABLE ${TABLE_NAME}_new (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        timestamp INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        read_at INTEGER
      )`);
      // Copy data preserving order by rowid (insertion order)
      db.exec(`INSERT INTO ${TABLE_NAME}_new (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
               SELECT id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version
               FROM ${TABLE_NAME} ORDER BY rowid ASC`);
      // Drop old table and rename new one
      db.exec(`DROP TABLE ${TABLE_NAME}`);
      db.exec(`ALTER TABLE ${TABLE_NAME}_new RENAME TO ${TABLE_NAME}`);
      // Recreate indexes
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_timestamp ON ${TABLE_NAME}(timestamp)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_aggregate ON ${TABLE_NAME}(aggregate_type, aggregate_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_id ON ${TABLE_NAME}(id)`);
    } else {
      // Table has sequence column - ensure indexes exist
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_timestamp ON ${TABLE_NAME}(timestamp)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_aggregate ON ${TABLE_NAME}(aggregate_type, aggregate_id)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_id ON ${TABLE_NAME}(id)`);
      // Notification read state (migration 12) on databases created before it.
      if (!existingColumns.some((c) => c.name === "read_at")) {
        db.exec(`ALTER TABLE ${TABLE_NAME} ADD COLUMN read_at INTEGER`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_read_at ON ${TABLE_NAME}(read_at)`);
    }
  } else {
    // Create new table with v5 schema. `read_at` is part of the base schema so a
    // database created directly by this helper already supports notification
    // read state (migration 12 only has to add it to older databases).
    db.exec(`CREATE TABLE ${TABLE_NAME} (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      timestamp INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      read_at INTEGER
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_timestamp ON ${TABLE_NAME}(timestamp)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_aggregate ON ${TABLE_NAME}(aggregate_type, aggregate_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_id ON ${TABLE_NAME}(id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${TABLE_NAME}_read_at ON ${TABLE_NAME}(read_at)`);
  }
}

export function storeEvent(db: DatabaseSync, event: EventEnvelope): void {
  const payloadStr = JSON.stringify(event.payload);
  // Use INSERT to allow duplicates (they'll have different sequence values)
  db.prepare(`INSERT INTO ${TABLE_NAME} (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    event.id,
    event.timestamp,
    event.eventType,
    event.aggregateType,
    event.aggregateId,
    payloadStr,
    event.schemaVersion
  );
}

export function storeEventWithTx(tx: DatabaseSync, event: EventEnvelope): void {
  const payloadStr = JSON.stringify(event.payload);
  // Use INSERT to allow duplicates (they'll have different sequence values)
  tx.prepare(`INSERT INTO ${TABLE_NAME} (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    event.id,
    event.timestamp,
    event.eventType,
    event.aggregateType,
    event.aggregateId,
    payloadStr,
    event.schemaVersion
  );
}

/**
 * Retrieves events since a given event ID (for replay on reconnection)
 * When sinceEventId is undefined, returns all events (replay from beginning).
 * Events are returned in order by sequence (insertion order), which is the stable
 * ordering used for event replay and Last-Event-ID handling.
 */
export function getEventsSince(
  db: DatabaseSync | null,
  sinceEventId: string | undefined
): PersistedEvent[] {
  if (!db) return [];

  // If sinceEventId is undefined, return ALL events from the beginning
  if (sinceEventId === undefined) {
    const rows = db.prepare(`SELECT id, timestamp, event_type as eventType, aggregate_type as aggregateType, aggregate_id as aggregateId, payload, schema_version as schemaVersion FROM ${TABLE_NAME} ORDER BY sequence ASC`).all() as unknown as EventRow[];
    return rows.map(row => ({
      id: row.id,
      timestamp: row.timestamp,
      eventType: row.eventType,
      aggregateType: row.aggregateType,
      aggregateId: row.aggregateId,
      payload: parseEventPayload(row.payload),
      schemaVersion: row.schemaVersion
    }));
  }

  // Find the sequence number for the given event ID
  const result = db.prepare(`SELECT sequence FROM ${TABLE_NAME} WHERE id = ?`).get(sinceEventId) as Record<string, number> | undefined;

  if (!result?.sequence) {
    // Event not found - return all events (replay from beginning)
    const rows = db.prepare(`SELECT id, timestamp, event_type as eventType, aggregate_type as aggregateType, aggregate_id as aggregateId, payload, schema_version as schemaVersion FROM ${TABLE_NAME} ORDER BY sequence ASC`).all() as unknown as EventRow[];
    return rows.map(row => ({
      id: row.id,
      timestamp: row.timestamp,
      eventType: row.eventType,
      aggregateType: row.aggregateType,
      aggregateId: row.aggregateId,
      payload: parseEventPayload(row.payload),
      schemaVersion: row.schemaVersion
    }));
  }

  // Use sequence for filtering and ordering - this is the stable, monotonic ordering
  const rows = db.prepare(`SELECT id, timestamp, event_type as eventType, aggregate_type as aggregateType, aggregate_id as aggregateId, payload, schema_version as schemaVersion FROM ${TABLE_NAME} WHERE sequence > ? ORDER BY sequence ASC`).all(result.sequence) as unknown as EventRow[];
  return rows.map(row => ({
    id: row.id,
    timestamp: row.timestamp,
    eventType: row.eventType,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    payload: parseEventPayload(row.payload),
    schemaVersion: row.schemaVersion
  }));
}

export function getLastEventId(db: DatabaseSync | null): string | undefined {
  if (!db) return undefined;
  const result = db.prepare(`SELECT id FROM ${TABLE_NAME} ORDER BY sequence DESC LIMIT 1`).get() as Record<string, string> | undefined;
  return result?.id;
}

export function getEventCount(db: DatabaseSync | null): number {
  if (!db) return 0;
  const row = db.prepare(`SELECT COUNT(*) as count FROM ${TABLE_NAME}`).get();
  return Number(row?.count ?? 0);
}

export function clearAllEvents(db: DatabaseSync): void {
  db.prepare(`DELETE FROM ${TABLE_NAME}`).run();
}
