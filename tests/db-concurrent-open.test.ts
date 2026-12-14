import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDatabase, closeDatabase } from "../src/db.ts";

/**
 * Regression guard for the CI failure in issue #39.
 *
 * `openDatabase` ran `SELECT sqlite_version()` before applying
 * `PRAGMA busy_timeout`, so a connection that opened the file while another
 * connection held the write lock was rejected with SQLITE_BUSY (errcode 261)
 * instead of waiting. Several connections opening the same database at the
 * same instant is exactly what tests/workflow-recovery-multiprocess.test.ts
 * does, and that is where the failure showed up.
 */
const WORKER_PATH = path.join(import.meta.dirname, "db-open-worker.ts");
const CONNECTIONS = 8;

interface WorkerResult {
  ok: boolean;
  error: string | null;
}

function runWorker(dbPath: string): Promise<WorkerResult> {
  return new Promise<WorkerResult>((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { workerData: { dbPath } });
    worker.on("message", (message: WorkerResult) => resolve(message));
    worker.on("error", reject);
  });
}

void describe("openDatabase with concurrent connections", () => {
  void it("waits for the write lock instead of failing with SQLITE_BUSY", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-db-concurrent-"));
    const dbPath = path.join(dir, "concurrent.db");

    // Create the file and its schema once, then close the connection so every
    // worker below is a fresh, simultaneous open.
    const seed = openDatabase(dbPath);
    closeDatabase(seed);

    try {
      const results = await Promise.all(
        Array.from({ length: CONNECTIONS }, () => runWorker(dbPath)),
      );

      const failures = results.filter((result) => !result.ok);
      assert.equal(
        failures.length,
        0,
        `expected ${CONNECTIONS} concurrent opens to succeed, got ${failures.length} failures: ${failures
          .map((failure) => failure.error)
          .join("; ")}`,
      );

      // Every connection that opened the file must have reached the pragmas,
      // i.e. the database is in WAL mode with the busy timeout in effect.
      const db = openDatabase(dbPath);
      try {
        const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        const busy = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
        assert.equal(journal.journal_mode, "wal", "concurrent opens must leave the database in WAL mode");
        assert.ok(busy.timeout >= 5000, "busy_timeout must be applied before any statement runs");
      } finally {
        closeDatabase(db);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
