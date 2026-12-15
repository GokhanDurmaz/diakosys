/**
 * Deterministic fixtures for the Events pagination Playwright suite
 * (frontend/e2e/events-pagination.spec.ts).
 *
 * Usage:
 *   1. node scripts/seed-events-pagination-e2e.ts        (writes .events-pagination-e2e.db)
 *   2. DIAKOSYS_ORCHESTRATOR_DB=.events-pagination-e2e.db E2E_FIXTURE_PORT=3113 \
 *        node scripts/analytics-e2e-server.ts
 *   3. cd frontend && npm run dev
 *
 * The suite needs a log that is bigger than one page inside the explorer's
 * default 7-day window: 132 records give 14 pages at size 10, 3 pages at size
 * 50 and 2 pages at size 100. Every record is inserted inside the last 24 hours
 * so the page can be opened without touching the date filters.
 *
 * The script is idempotent: it clears sse_events before inserting.
 */

import path from "node:path";
import { applyMigrations, closeDatabase, openDatabase } from "../src/db.ts";
import { initEventBus } from "../src/events.ts";

const TOTAL_EVENTS = 132;
const NOW = Date.now();

/** Newest first: event 1 is the most recent, event 132 the oldest. */
function eventType(index: number): string {
  const remainder = index % 3;
  if (remainder === 1) return "task.created";
  if (remainder === 2) return "task.transitioned";
  return "workflow.activity";
}

const dbPath = path.join(process.cwd(), ".events-pagination-e2e.db");
const db = openDatabase(dbPath);
applyMigrations(db);
initEventBus(db);

// Reset AUTOINCREMENT so every run produces the same sequence numbers: the
// suite asserts exact page boundaries and record counts.
db.exec("DELETE FROM sse_events;");
db.exec("DELETE FROM sqlite_sequence WHERE name = 'sse_events';");

const insert = db.prepare(
  `INSERT INTO sse_events (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
   VALUES (?, ?, ?, ?, ?, ?, 1)`,
);

for (let index = TOTAL_EVENTS; index >= 1; index -= 1) {
  // Insert oldest first so the sequence column and the default
  // sequence-descending sort agree: sequence 132 is the newest record.
  insert.run(
    `evt_pg_${index}`,
    NOW - index * 60_000,
    eventType(index),
    index % 2 === 0 ? "task" : "execution",
    `pg_agg_${index}`,
    JSON.stringify({ index, agentId: index % 2 === 0 ? "build" : "plan" }),
  );
}

const counts = db
  .prepare("SELECT event_type, COUNT(*) AS count FROM sse_events GROUP BY event_type ORDER BY event_type")
  .all() as { event_type: string; count: number }[];

console.log(
  `[seed-events-pagination] ${TOTAL_EVENTS} events in ${dbPath}: ` +
    counts.map((row) => `${row.event_type}=${row.count}`).join(", "),
);

closeDatabase(db);
