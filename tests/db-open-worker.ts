import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, closeDatabase } from "../src/db.ts";

/**
 * Worker used by tests/db-concurrent-open.test.ts.
 *
 * Each worker opens its own SQLite connection to the same file, runs the
 * statements `openDatabase` runs, and reports whether it had to wait for the
 * write lock or was rejected with SQLITE_BUSY.
 */
const input = workerData as { dbPath: string };

try {
  const db = openDatabase(input.dbPath);
  closeDatabase(db);
  parentPort?.postMessage({ ok: true, error: null });
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
}
