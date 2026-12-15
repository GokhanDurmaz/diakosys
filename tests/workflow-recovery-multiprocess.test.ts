import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, closeDatabase } from "../src/db.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  createExecution,
} from "../src/workflow.ts";

interface WorkerResult {
  recovered: number;
  recoveredExecutionIds: string[];
  skipped: { executionId: string; cause?: string }[];
  failedEvents: number;
}

interface SpawnedWorker {
  ready: Promise<void>;
  done: Promise<WorkerResult>;
}

const WORKER_URL = new URL("./recovery-worker.ts", import.meta.url);

function spawnRecoveryWorker(
  dbPath: string,
  executionId: string,
  barrier: SharedArrayBuffer,
  mode: "direct" | "service" = "direct",
): SpawnedWorker {
  const worker = new Worker(WORKER_URL, {
    workerData: { dbPath, executionId, barrier, mode },
  });

  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  let doneResolve!: (result: WorkerResult) => void;
  let doneReject!: (err: Error) => void;
  const done = new Promise<WorkerResult>((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });

  const timer = setTimeout(() => {
    const err = new Error("recovery worker did not finish within 15s");
    readyReject(err);
    doneReject(err);
    void worker.terminate();
  }, 15_000);
  timer.unref?.();

  let settled = false;
  worker.on("message", (message: { phase: string } & Record<string, unknown>) => {
    if (message.phase === "ready") {
      readyResolve();
      return;
    }
    if (message.phase === "done") {
      settled = true;
      clearTimeout(timer);
      doneResolve({
        recovered: Number(message.recovered),
        recoveredExecutionIds: (message.recoveredExecutionIds as string[]) ?? [],
        skipped: (message.skipped as WorkerResult["skipped"]) ?? [],
        failedEvents: Number(message.failedEvents),
      });
      return;
    }
    if (message.phase === "error") {
      settled = true;
      clearTimeout(timer);
      doneReject(new Error(String(message.error)));
    }
  });
  worker.on("error", (err: Error) => {
    clearTimeout(timer);
    readyReject(err);
    doneReject(err);
  });
  worker.on("exit", (code) => {
    if (settled) return;
    const err = new Error(`recovery worker exited with code ${code}`);
    readyReject(err);
    doneReject(err);
  });

  return { ready, done };
}

void test("recovery: two database connections recover exactly one terminal transition and event", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-multiproc-"));
  const dbPath = path.join(dir, "workflow.db");
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(dbPath);
    createWorkflowsTable(db);
    createExecutionTables(db);

    const workflow = createWorkflow(db, {
      id: "wf_multiproc",
      name: "Multi-process Recovery",
      description: "",
      stages: [
        {
          id: "st1",
          name: "Stage 1",
          description: "",
          instructions: "run stage 1",
          agentAssignments: ["agent-a"],
          order: 0,
        },
        {
          id: "st2",
          name: "Stage 2",
          description: "",
          instructions: "run stage 2",
          agentAssignments: ["agent-a"],
          order: 1,
        },
      ],
    });
    const execution = createExecution(db, workflow);

    // Abandoned execution: expired lease, stage 1 running, stage 2 pending.
    const expired = Date.now() - 60_000;
    db.prepare(
      `UPDATE workflow_executions
       SET executor_owner = 'dead-executor', executor_lease_expires_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(expired, expired, execution.id);
    db.prepare(
      `UPDATE execution_stages SET status = 'running', started_at = ? WHERE execution_id = ? AND stage_index = 0`,
    ).run(Date.now(), execution.id);

    const barrier = new SharedArrayBuffer(8);
    const gate = new Int32Array(barrier);
    const workers = [
      spawnRecoveryWorker(dbPath, execution.id, barrier),
      spawnRecoveryWorker(dbPath, execution.id, barrier),
    ];

    await Promise.all(workers.map((worker) => worker.ready));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);

    const results = await Promise.all(workers.map((worker) => worker.done));

    // Exactly one conditional transition, regardless of which connection won.
    assert.equal(
      results.reduce((sum, result) => sum + result.recovered, 0),
      1,
      "exactly one recovery pass must win",
    );
    assert.equal(
      results.reduce((sum, result) => sum + result.recoveredExecutionIds.length, 0),
      1,
      "exactly one recovered execution id",
    );
    assert.equal(
      results.reduce((sum, result) => sum + result.failedEvents, 0),
      1,
      "exactly one workflow.failed event",
    );

    const finalExecution = db
      .prepare(`SELECT status, error, completed_at, executor_owner, executor_lease_expires_at FROM workflow_executions WHERE id = ?`)
      .get(execution.id) as {
      status: string;
      error: string | null;
      completed_at: number | null;
      executor_owner: string | null;
      executor_lease_expires_at: number | null;
    };
    assert.equal(finalExecution.status, "failed");
    assert.match(String(finalExecution.error), /^recovery:/);
    assert.ok(finalExecution.completed_at !== null);
    assert.equal(finalExecution.executor_owner, null);
    assert.equal(Number(finalExecution.executor_lease_expires_at), 0);

    const stageRows = db
      .prepare(`SELECT stage_index, status, error FROM execution_stages WHERE execution_id = ? ORDER BY stage_index`)
      .all(execution.id) as { stage_index: number; status: string; error: string | null }[];
    assert.equal(stageRows.length, 2, "recovery must not duplicate stage rows");
    assert.equal(stageRows[0]?.status, "failed", "interrupted stage is failed");
    assert.match(String(stageRows[0]?.error), /^recovery:/);
    assert.equal(stageRows[1]?.status, "pending", "a pending stage is not rewritten");
  } finally {
    if (db !== undefined) closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("recovery service: two service instances recover exactly one terminal transition", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-svc-multiproc-"));
  const dbPath = path.join(dir, "workflow.db");
  // No open connection here: the service workers must own their connections.
  const setupDb = openDatabase(dbPath);
  createWorkflowsTable(setupDb);
  createExecutionTables(setupDb);
  const workflow = createWorkflow(setupDb, {
    id: "wf_service_multiproc",
    name: "Service Multi-process Recovery",
    description: "",
    stages: [
      {
        id: "st1",
        name: "Stage 1",
        description: "",
        instructions: "run stage 1",
        agentAssignments: ["agent-a"],
        order: 0,
      },
    ],
  });
  const execution = createExecution(setupDb, workflow);
  const expired = Date.now() - 60_000;
  setupDb.prepare(
    `UPDATE workflow_executions
     SET executor_owner = 'dead-executor', executor_lease_expires_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(expired, expired, execution.id);
  setupDb.prepare(
    `UPDATE execution_stages SET status = 'running', started_at = ? WHERE execution_id = ?`,
  ).run(Date.now(), execution.id);
  closeDatabase(setupDb);

  try {
    const barrier = new SharedArrayBuffer(8);
    const gate = new Int32Array(barrier);
    const workers = [
      spawnRecoveryWorker(dbPath, execution.id, barrier, "service"),
      spawnRecoveryWorker(dbPath, execution.id, barrier, "service"),
    ];

    await Promise.all(workers.map((worker) => worker.ready));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const results = await Promise.all(workers.map((worker) => worker.done));

    assert.equal(
      results.reduce((sum, result) => sum + result.recovered, 0),
      1,
      "exactly one service pass must recover the execution",
    );
    assert.equal(
      results.reduce((sum, result) => sum + result.failedEvents, 0),
      1,
      "exactly one workflow.failed event",
    );

    const db = openDatabase(dbPath);
    try {
      const finalExecution = db
        .prepare(`SELECT status FROM workflow_executions WHERE id = ?`)
        .get(execution.id) as { status: string };
      assert.equal(finalExecution.status, "failed");
    } finally {
      closeDatabase(db);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
