import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { recoverWorkflowExecutions } from "../src/workflow-sequential-executor.ts";
import { WorkflowRecoveryService } from "../src/workflow-recovery-service.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { eventBus } from "../src/events.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";

/**
 * Worker used by tests/workflow-recovery-multiprocess.test.ts.
 *
 * Each worker opens its own SQLite connection to the same database and runs a
 * recovery pass at the same barrier instant. This is the multi-process safety
 * harness: the two calls cannot share an in-memory lock.
 */
interface WorkerInput {
  dbPath: string;
  executionId: string;
  barrier: SharedArrayBuffer;
  mode: "direct" | "service";
}

interface WorkerMessage {
  phase: "done" | "error";
  recovered?: number;
  recoveredExecutionIds?: string[];
  skipped?: Array<{ executionId: string; cause?: string }>;
  failedEvents: number;
  error?: string;
}

const input = workerData as WorkerInput;

const db = openDatabase(input.dbPath);
const gate = new Int32Array(input.barrier);
let failedEvents = 0;
const unsubscribe = eventBus.subscribe((event) => {
  if (event.aggregateId === input.executionId && event.eventType === "workflow.failed") {
    failedEvents += 1;
  }
});

// Signal readiness only after this worker owns a separate DB connection.
parentPort?.postMessage({ phase: "ready" });

// Wait until the main thread releases both workers together.
Atomics.add(gate, 1, 1);
Atomics.notify(gate, 1);
while (Atomics.load(gate, 0) === 0) {
  Atomics.wait(gate, 0, 0, 100);
}

const authority: CoordinatorAuthority = {
  owner: `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  generation: 1,
  lockTtlMs: 120_000,
};

let message: WorkerMessage;
try {
  if (input.mode === "service") {
    let recovered = 0;
    const recoveredExecutionIds: string[] = [];
    const service = new WorkflowRecoveryService({
      db,
      adapterFactory: () => new MockOpenCodeAdapter(() => "unused"),
      executionLeaseTtlMs: 120_000,
      checkIntervalMs: 60_000,
      onRecovery: (report) => {
        recovered += report.recovered;
        recoveredExecutionIds.push(...report.recoveredExecutionIds);
      },
    });
    service.start();
    service.stop();
    message = {
      phase: "done",
      recovered,
      recoveredExecutionIds,
      skipped: [],
      failedEvents,
    };
  } else {
    const report = recoverWorkflowExecutions(db, authority, 120_000);
    message = {
      phase: "done",
      recovered: report.recovered,
      recoveredExecutionIds: report.recoveredExecutionIds,
      skipped: report.skipped,
      failedEvents,
    };
  }
} catch (err) {
  message = {
    phase: "error",
    error: err instanceof Error ? err.message : String(err),
    failedEvents,
  };
} finally {
  unsubscribe();
  // Close before reporting completion: the parent opens its own connection as
  // soon as the done message arrives and must never race this handle's lock.
  closeDatabase(db);
}

parentPort?.postMessage(message);
