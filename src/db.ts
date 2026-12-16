import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  apply: (db: DatabaseSync) => void;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "create-tasks-and-events",
    apply(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id                 TEXT PRIMARY KEY,
          title              TEXT NOT NULL,
          description        TEXT NOT NULL DEFAULT '',
          status             TEXT NOT NULL,
          priority           INTEGER NOT NULL DEFAULT 0,
          created_at         INTEGER NOT NULL,
          updated_at         INTEGER NOT NULL,
          attempts           INTEGER NOT NULL DEFAULT 0,
          last_run_at        INTEGER,
          execution_metadata JSON NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS task_events (
          seq         INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id     TEXT NOT NULL REFERENCES tasks(id),
          event_type  TEXT NOT NULL,
          from_state  TEXT,
          to_state    TEXT,
          detail      TEXT,
          created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
        CREATE INDEX IF NOT EXISTS idx_events_task  ON task_events(task_id, seq);
      `);
    },
  },
  {
    version: 2,
    name: "create-discovery-runs",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS discovery_runs (
          id              TEXT PRIMARY KEY,
          started_at      INTEGER NOT NULL,
          finished_at     INTEGER,
          status          TEXT NOT NULL CHECK (status IN ('running','completed','failed','interrupted')),
          areas_total     INTEGER NOT NULL,
          areas_completed INTEGER NOT NULL,
          raw_proposals   INTEGER NOT NULL DEFAULT 0,
          accepted        INTEGER NOT NULL DEFAULT 0,
          rejected        INTEGER NOT NULL DEFAULT 0,
          error           TEXT,
          model           TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_runs_status ON discovery_runs(status);
        CREATE INDEX IF NOT EXISTS idx_runs_status_finished ON discovery_runs(status, finished_at);
      `);
    },
  },
  {
    version: 3,
    name: "add-leases-and-instance-lock",
    apply: (db) => {
      const taskColumns = new Set(
        (db.prepare("PRAGMA table_info(tasks)").all() as unknown as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (taskColumns.size > 0) {
        if (!taskColumns.has("exec_gen")) {
          db.exec("ALTER TABLE tasks ADD COLUMN exec_gen INTEGER NOT NULL DEFAULT 0");
        }
        if (!taskColumns.has("lease_owner")) {
          db.exec("ALTER TABLE tasks ADD COLUMN lease_owner TEXT");
        }
        if (!taskColumns.has("lease_expires_at")) {
          db.exec("ALTER TABLE tasks ADD COLUMN lease_expires_at INTEGER");
        }
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS instance_locks (
          id         INTEGER PRIMARY KEY CHECK (id = 1),
          owner      TEXT NOT NULL,
          generation INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
      `);
      db.exec(
        "INSERT OR IGNORE INTO instance_locks (id, owner, generation, expires_at) VALUES (1, '', 0, 0)",
      );
    },
  },
  {
    version: 4,
    name: "create-sse-event-storage",
    apply(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sse_events (
          id              TEXT PRIMARY KEY,
          timestamp       INTEGER NOT NULL,
          event_type      TEXT NOT NULL,
          aggregate_type  TEXT NOT NULL,
          aggregate_id    TEXT NOT NULL,
          payload         TEXT NOT NULL,
          schema_version  INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_sse_events_timestamp ON sse_events(timestamp);
        CREATE INDEX IF NOT EXISTS idx_sse_events_aggregate ON sse_events(aggregate_type, aggregate_id);
      `);
    },
  },
  {
    version: 5,
    name: "migrate-sse-events-to-sequence",
    apply(db) {
      // Check if migration already completed by checking for sequence column
      const hasSequence = db.prepare(
        "PRAGMA table_info(sse_events)",
      ).all() as unknown as { name: string }[];
      if (hasSequence.some((c) => c.name === "sequence")) return;

      // Create the new table with sequence as primary key
      db.exec(`
        CREATE TABLE sse_events_new (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          timestamp INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          aggregate_type TEXT NOT NULL,
          aggregate_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          schema_version INTEGER NOT NULL DEFAULT 1
        );
      `);

      // Copy all records maintaining order
      db.exec(`INSERT INTO sse_events_new (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
                SELECT id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version
                FROM sse_events
                ORDER BY rowid ASC;`);

      // Drop old table and rename new one
      db.exec("DROP TABLE sse_events;");
      db.exec("ALTER TABLE sse_events_new RENAME TO sse_events;");

      // Recreate indexes
      db.exec("CREATE INDEX IF NOT EXISTS idx_sse_events_timestamp ON sse_events(timestamp);");
      db.exec("CREATE INDEX IF NOT EXISTS idx_sse_events_aggregate ON sse_events(aggregate_type, aggregate_id);");
      db.exec("CREATE INDEX IF NOT EXISTS idx_sse_events_id ON sse_events(id);");
    },
  },
  // Migration v6: Add project_directory column to workflows table
  {
    version: 6,
    name: "add-workflow-project-directory",
    apply: (db) => {
      // Check if table exists - this can happen during initial schema creation before the table is created
      try {
        const columns = db.prepare("PRAGMA table_info(workflows)").all() as unknown as { name: string }[];
        const hasColumn = columns.some((c) => c.name === "project_directory");
        
        if (!hasColumn) {
          db.exec(`ALTER TABLE workflows ADD COLUMN project_directory TEXT DEFAULT NULL`);
        }
      } catch {
        // Table doesn't exist yet - workflow table will be created with the column by createWorkflowsTable
        return;
      }
    },
  },
  // Migration v7: Create projects table for registered project directories
  {
    version: 7,
    name: "create-projects-table",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id           TEXT PRIMARY KEY,
          name         TEXT NOT NULL,
          path         TEXT NOT NULL UNIQUE,
          is_default   INTEGER NOT NULL DEFAULT 0,
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_projects_is_default ON projects(is_default);
        CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(path);
      `);
    },
  },
  // Migration v8: Record which host/process owns the coordinator lock so a
  // lock left by a terminated process can be distinguished from one held by
  // a live coordinator.
  {
    version: 8,
    name: "add-instance-lock-owner-metadata",
    apply: (db) => {
      const columns = new Set(
        (db.prepare("PRAGMA table_info(instance_locks)").all() as unknown as { name: string }[]).map(
          (column) => column.name,
        ),
      );
      if (columns.size === 0) return;
      if (!columns.has("owner_host")) {
        db.exec("ALTER TABLE instance_locks ADD COLUMN owner_host TEXT NOT NULL DEFAULT ''");
      }
      if (!columns.has("owner_pid")) {
        db.exec("ALTER TABLE instance_locks ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0");
      }
    },
  },

  // Migration v9: Add retry tracking columns to support stage-level retry and recovery.
  // This migration is backward compatible: existing executions without retry data
  // will have retry_attempts=0 and empty history arrays.
  {
    version: 9,
    name: "add-retry-tracking-columns",
    apply: (db) => {
      // Add retry_attempts to workflow_executions (default 0 for existing rows)
      try {
        const hasRetryAttempts = db.prepare(
          "PRAGMA table_info(workflow_executions)",
        ).all() as unknown as { name: string }[];
        if (!hasRetryAttempts.some((c) => c.name === "retry_attempts")) {
          db.exec(
            "ALTER TABLE workflow_executions ADD COLUMN retry_attempts INTEGER NOT NULL DEFAULT 0",
          );
        }
      } catch {
        // Table doesn't exist yet - will be created by createExecutionTables
      }

      // Add retry_history JSON column to execution_stages (empty array for existing)
      try {
        const hasRetryHistory = db.prepare(
          "PRAGMA table_info(execution_stages)",
        ).all() as unknown as { name: string }[];
        if (!hasRetryHistory.some((c) => c.name === "retry_history")) {
          db.exec(
            "ALTER TABLE execution_stages ADD COLUMN retry_history TEXT DEFAULT '[]'",
          );
        }
      } catch {
        // Table doesn't exist yet - will be created by createExecutionTables
      }
    },
  },

  // Migration v10: Add updated_at timestamp to execution_stages table.
  // This migration is backward compatible: existing rows without updated_at
  // will get the current timestamp as default.
  {
    version: 10,
    name: "add-execution-stages-updated-at",
    apply: (db) => {
      // Add updated_at to execution_stages (current timestamp for existing rows)
      try {
        const hasUpdatedAt = db.prepare(
          "PRAGMA table_info(execution_stages)",
        ).all() as unknown as { name: string }[];
        if (!hasUpdatedAt.some((c) => c.name === "updated_at")) {
          db.exec(
            "ALTER TABLE execution_stages ADD COLUMN updated_at INTEGER DEFAULT 0",
          );
        }
      } catch {
        // Table doesn't exist yet - will be created by createExecutionTables
      }
    },
  },

  // Migration v11: Indexes supporting Phase 2D analytics queries.
  // Justified by EXPLAIN QUERY PLAN: without them, the task-completion trend,
  // the agent stage range scan, and the event explorer's type filter fall back
  // to full table scans; with them they become index searches.
  {
    version: 11,
    name: "add-analytics-indexes",
    apply: (db) => {
      const tablePresent = (table: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).length > 0;

      // Legacy databases can be missing tables that later bootstrap code
      // creates (createExecutionTables already defines its own indexes), so
      // each index is only added when its table exists.
      if (tablePresent("task_events")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_task_events_to_state_created ON task_events(to_state, created_at);");
      }
      if (tablePresent("sse_events")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_sse_events_event_type ON sse_events(event_type, sequence DESC);");
      }
      if (tablePresent("execution_stages")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_execution_stages_started ON execution_stages(started_at);");
      }
    },
  },

  // Migration v12: Persist notification read state on the event rows.
  // The header's notification panel is a view over `sse_events`, so the unread
  // indicator has to survive a page refresh and an SSE reconnect. NULL means
  // unread; "mark all read" writes the timestamp of that operation.
  {
    version: 12,
    name: "add-notification-read-state",
    apply: (db) => {
      const columns = (db.prepare("PRAGMA table_info(sse_events)").all() as unknown as { name: string }[]).map(
        (column) => column.name,
      );
      if (columns.length === 0) return; // created later by ensureEventsTable, which defines read_at too

      if (!columns.includes("read_at")) {
        db.exec("ALTER TABLE sse_events ADD COLUMN read_at INTEGER");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_sse_events_read_at ON sse_events(read_at);");
    },
  },

  // Migration v13: Model management — provider registrations and the persistent
  // model registry. Providers and models are separate entities; a model's
  // identity is (provider, provider_model_id). `api_key` is sensitive: it is
  // never serialized by the API (see src/server/model-routes.ts) and only
  // reaches the spawned OpenCode child process through its per-spawn config.
  {
    version: 13,
    name: "create-model-registry",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_providers (
          id                TEXT PRIMARY KEY,
          name              TEXT NOT NULL UNIQUE,
          display_name      TEXT,
          base_url          TEXT NOT NULL,
          api_key           TEXT,
          enabled           INTEGER NOT NULL DEFAULT 1,
          status            TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (status IN ('healthy','degraded','offline','unknown','checking','disabled')),
          last_checked_at   INTEGER,
          last_success_at   INTEGER,
          last_failure_at   INTEGER,
          last_error        TEXT,
          last_error_category TEXT,
          latency_ms        REAL,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS models (
          id                  TEXT PRIMARY KEY,
          provider_id         TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
          provider_model_id   TEXT NOT NULL,
          display_name        TEXT,
          enabled             INTEGER NOT NULL DEFAULT 1,
          status              TEXT NOT NULL DEFAULT 'unknown'
                              CHECK (status IN ('healthy','degraded','offline','unknown','checking','disabled')),
          discovered_at       INTEGER NOT NULL,
          last_seen_at        INTEGER,
          disappeared_at      INTEGER,
          context_window      INTEGER,
          capabilities        TEXT,
          metadata            TEXT,
          latency_ms          REAL,
          ttft_ms             REAL,
          tokens_per_sec      REAL,
          last_checked_at     INTEGER,
          last_success_at     INTEGER,
          last_failure_at     INTEGER,
          last_error          TEXT,
          last_error_category TEXT,
          UNIQUE (provider_id, provider_model_id)
        );
        CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);
        CREATE INDEX IF NOT EXISTS idx_model_providers_enabled ON model_providers(enabled);
      `);
    },
  },

  // Migration v14: per-agent model assignments and bounded health history.
  // An assignment survives reload/restart; the model row it points at is the
  // single source of truth for the model's identity and health.
  {
    version: 14,
    name: "create-agent-assignments-and-health-history",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_model_assignments (
          agent_id    TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL REFERENCES model_providers(id),
          model_id    TEXT NOT NULL REFERENCES models(id),
          updated_at  INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS model_health_history (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          entity         TEXT NOT NULL CHECK (entity IN ('provider','model')),
          entity_id      TEXT NOT NULL,
          kind           TEXT NOT NULL CHECK (kind IN ('connectivity','availability','inference')),
          status         TEXT NOT NULL,
          latency_ms     REAL,
          ttft_ms        REAL,
          tokens_per_sec REAL,
          error          TEXT,
          error_category TEXT,
          checked_at     INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_health_history_entity
          ON model_health_history(entity, entity_id, checked_at DESC);
      `);
    },
  },

  // Migration v15: execution stages snapshot the provider/model actually used.
  // The snapshot is plain JSON copied at stage start, so historical executions
  // keep their identity even after a provider is edited or removed. Like v10,
  // skip silently when the stages table does not exist yet — createExecution-
  // Tables adds the column for databases that bootstrap the table later.
  {
    version: 15,
    name: "add-execution-stage-model-snapshot",
    apply: (db) => {
      try {
        const columns = (db.prepare("PRAGMA table_info(execution_stages)").all() as unknown as { name: string }[]).map(
          (c) => c.name,
        );
        if (columns.length > 0 && !columns.includes("model_snapshot")) {
          db.exec("ALTER TABLE execution_stages ADD COLUMN model_snapshot TEXT");
        }
      } catch {
        // Table doesn't exist yet - createExecutionTables adds the column too.
      }
    },
  },
];

/** A table that never existed is invisible to `IF NOT EXISTS`; detect absence explicitly. */
function discoveryRunsTablePresent(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA table_info(discovery_runs)").all() as unknown[];
  return rows.some((r) => (r as { name: string }).name !== "");
}

/**
 * Stale-schema upgrade: a database created while an earlier migration was the
 * newest has no tables introduced by later migrations. Upgrade in place before
 * applying any migration, so `CREATE TABLE IF NOT EXISTS` is never asked to
 * create a table that never existed.
 */
function upgradeStaleSchema(db: DatabaseSync): void {
  if (discoveryRunsTablePresent(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_runs (
      id              TEXT PRIMARY KEY,
      started_at      INTEGER NOT NULL,
      finished_at     INTEGER,
      status          TEXT NOT NULL CHECK (status IN ('running','completed','failed','interrupted')),
      areas_total     INTEGER NOT NULL,
      areas_completed INTEGER NOT NULL,
      raw_proposals   INTEGER NOT NULL DEFAULT 0,
      accepted        INTEGER NOT NULL DEFAULT 0,
      rejected        INTEGER NOT NULL DEFAULT 0,
      error           TEXT,
      model           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_status ON discovery_runs(status);
    CREATE INDEX IF NOT EXISTS idx_runs_status_finished ON discovery_runs(status, finished_at);
  `);
}

function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_info (
      version INTEGER NOT NULL,
      name    TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
}

/**
 * Versions already recorded in `schema_info`. Tracking every version instead of
 * only the highest one means a later migration cannot hide a missing earlier
 * record, and each migration is applied exactly once.
 */
function appliedVersions(db: DatabaseSync): Set<number> {
  const rows = db.prepare("SELECT version FROM schema_info").all() as unknown as { version: number }[];
  return new Set(rows.map((row) => Number(row.version)));
}

/** Apply pending migrations to a database. */
export function applyMigrations(db: DatabaseSync): void {
  ensureMigrationsTable(db);
  const applied = appliedVersions(db);
  upgradeStaleSchema(db);
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN");
    try {
      migration.apply(db);
      db.prepare(
        "INSERT INTO schema_info (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, Date.now());
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${migration.version} (${migration.name}) failed: ${String(err)}`);
    }
  }
}

/** Refuse to open anything that exists but is not a real SQLite database file. */
function validateDatabaseFile(path: string): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(path);
  } catch {
    return; // absent file is created by DatabaseSync, as before
  }
  if (!stat.isFile()) return;
  let header: string;
  try {
    header = fs.readFileSync(path, { encoding: "utf8" });
  } catch (err) {
    throw new Error(`refusing to open '${path}': cannot read database file (${String(err)})`);
  }
  if (!header.startsWith(SQLITE_MAGIC)) {
    throw new Error(
      `refusing to open '${path}': not a SQLite database file (missing '${SQLITE_MAGIC}' magic)`,
    );
  }
  if (stat.size < SQLITE_HEADER_SIZE) {
    throw new Error(`refusing to open '${path}': file is truncated at ${stat.size} bytes (< ${SQLITE_HEADER_SIZE})`);
  }
}

const SQLITE_MAGIC = "SQLite format 3";
const SQLITE_HEADER_SIZE = 100;

/** Assert the SQLite version meets the minimum floor. */
function assertSqliteVersionFloor(db: DatabaseSync): void {
  const raw = db.prepare("SELECT sqlite_version() AS v").get() as { v: string } | undefined;
  const parts = (raw?.v ?? "").split(".").map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  const atLeastFloor =
    major > 3 ||
    (major === 3 && (minor > 35 || (minor === 35 && patch >= 0)));
  if (!atLeastFloor) {
    const version = raw?.v ?? "unknown";
    throw new Error(
      `SQLite version ${version} is below the required minimum 3.35.0`,
    );
  }
}
/** Open a database, applying migrations if the file exists. */
export function openDatabase(path: string): DatabaseSync {
  validateDatabaseFile(path);
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  // `busy_timeout` has to be the first statement. Until it is set SQLite
  // rejects a contended connection with SQLITE_BUSY immediately (errcode 261),
  // so a version probe or a WAL switch that runs before it fails instead of
  // waiting — which is what killed the multi-process recovery test (issue #39).
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  assertSqliteVersionFloor(db);
  applyMigrations(db);
  return db;
}

/** Close a database, idempotent when already closed. */
export function closeDatabase(db: DatabaseSync): void {
  if (!db.isOpen) return;
  db.close();
}
