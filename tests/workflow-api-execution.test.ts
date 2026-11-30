/**
 * API-level integration tests for the workflow execution endpoints.
 *
 * These tests start the real Fastify server against an isolated SQLite file and
 * inject deterministic adapters. They prove that an HTTP-started workflow
 * invokes the existing sequential executor, persists real adapter output, and
 * exposes the persisted execution state through GET.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import { closeDatabase, openDatabase } from "../src/db.ts";
import { createWorkflow } from "../src/workflow.ts";
import type { WorkflowExecution } from "../src/workflow.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import type { OpenCodeAdapter, OpenCodePromptResult } from "../src/opencode.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  /** Close the server (draining in-flight executions) and clean up by default. */
  close(options?: { keepFiles?: boolean }): Promise<void>;
  cleanup(): void;
}

interface StageInput {
  name: string;
  instructions?: string;
  agentAssignments?: string[];
}

async function startHarness(
  adapterFactory: () => OpenCodeAdapter,
  options: { lockTtlMs?: number } = {},
): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-api-"));
  const dbPath = path.join(dir, "api.db");

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    adapterFactory,
    lockTtlMs: options.lockTtlMs ?? 120_000,
  });
  const address = server.server.address() as AddressInfo;

  const cleanup = () => {
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    close: async (options = {}) => {
      if (server.server.listening) {
        await server.close();
      }
      if (!options.keepFiles) cleanup();
    },
    cleanup,
  };
}

async function createWorkflowViaApi(
  harness: Harness,
  stages: StageInput[],
  name: string = "API Workflow",
): Promise<{ id: string; name: string; stages: Array<{ id: string; name: string }> }> {
  const id = `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${harness.baseUrl}/api/workflows`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      name,
      description: "",
      stages: stages.map((stage, index) => ({
        id: `${id}_stage_${index}`,
        name: stage.name,
        description: "",
        instructions: stage.instructions ?? `run ${stage.name}`,
        agentAssignments: stage.agentAssignments ?? ["agent-a"],
        conditions: {},
        order: index,
      })),
    }),
  });

  if (response.status !== 201) {
    assert.fail(`workflow creation failed: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as { id: string; name: string; stages: Array<{ id: string; name: string }> };
}

/** Body-less POST, mirroring the fixed frontend request helper. */
async function startExecution(
  harness: Harness,
  workflowId: string,
): Promise<{ status: number; body: any }> {
  const response = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/execute`,
    { method: "POST" },
  );
  return { status: response.status, body: await response.json() };
}

async function getExecutionDetail(
  harness: Harness,
  workflowId: string,
  executionId: string,
): Promise<WorkflowExecution> {
  const response = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}`,
  );
  assert.equal(response.status, 200);
  return (await response.json()) as WorkflowExecution;
}

async function listExecutions(
  harness: Harness,
  workflowId: string,
): Promise<WorkflowExecution[]> {
  const response = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/executions`,
  );
  assert.equal(response.status, 200);
  return (await response.json()) as WorkflowExecution[];
}

async function waitForExecution(
  harness: Harness,
  workflowId: string,
  executionId: string,
  predicate: (execution: WorkflowExecution) => boolean,
  timeoutMs: number = 5_000,
): Promise<WorkflowExecution> {
  const deadline = Date.now() + timeoutMs;
  let last: WorkflowExecution | undefined;
  while (Date.now() < deadline) {
    last = await getExecutionDetail(harness, workflowId, executionId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for execution ${executionId}; last state: ${JSON.stringify(last)}`);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs: number = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** Adapter whose prompt only rejects when the server aborts it during shutdown. */
class AbortRejectingAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options = { projectDirectory: "", model: "" };
  private readonly sessionId = "ses_shutdown";
  private rejectPrompt: ((error: Error) => void) | null = null;
  private startedResolve!: () => void;
  readonly started = new Promise<void>((resolve) => {
    this.startedResolve = resolve;
  });

  async probe(): Promise<string> {
    return "mock:localhost:4096";
  }

  async prompt(_input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
  }): Promise<OpenCodePromptResult> {
    this.startedResolve();
    return new Promise<OpenCodePromptResult>((_resolve, reject) => {
      this.rejectPrompt = reject;
    });
  }

  async abort(): Promise<void> {
    this.rejectPrompt?.(new Error("aborted during server shutdown"));
  }

  activeSessionId(): string | undefined {
    return this.sessionId;
  }

  async close(): Promise<void> {
    return;
  }
}

test(
  "API: POST execute starts the existing executor and persists real adapter output",
  { timeout: 15_000 },
  async () => {
    const adapter = new MockOpenCodeAdapter(() => "api single-stage output");
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Build", instructions: "build it" }],
        "Single Stage",
      );

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);
      assert.equal(typeof started.body.id, "string");
      assert.equal(started.body.workflowId, workflow.id);
      assert.equal(started.body.totalStages, 1);

      const finished = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "completed");
      assert.equal(finished.currentStage, 1);
      assert.equal(finished.stages.length, 1);
      assert.equal(finished.stages[0]?.status, "success");
      assert.equal(finished.stages[0]?.output, "api single-stage output");

      assert.equal(adapter.calls.length, 1);
      assert.equal(adapter.calls[0]?.title, "Single Stage: Build");
      assert.equal(adapter.calls[0]?.description, "build it");

      // The list endpoint exposes the same persisted state.
      const executions = await listExecutions(harness, workflow.id);
      assert.equal(executions.length, 1);
      assert.equal(executions[0]?.id, started.body.id);
      assert.equal(executions[0]?.status, "completed");
      assert.equal(executions[0]?.stages[0]?.output, "api single-stage output");
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: HTTP-started workflow runs stages in order and persists each output",
  { timeout: 15_000 },
  async () => {
    const adapter = new MockOpenCodeAdapter((input) =>
      input.title.endsWith("First") ? "first-output" : "second-output",
    );
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [
          { name: "First", instructions: "do first" },
          { name: "Second", instructions: "do second" },
        ],
        "Pipeline",
      );

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);

      const finished = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "completed");
      assert.equal(finished.currentStage, 2);
      assert.deepEqual(
        finished.stages.map((stage) => [stage.stageIndex, stage.status, stage.output]),
        [
          [0, "success", "first-output"],
          [1, "success", "second-output"],
        ],
      );
      assert.deepEqual(
        adapter.calls.map((call) => call.title),
        ["Pipeline: First", "Pipeline: Second"],
      );
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: stage failure is visible through GET and prevents later stages",
  { timeout: 15_000 },
  async () => {
    let calls = 0;
    const adapter = new MockOpenCodeAdapter(() => {
      calls += 1;
      throw new Error("agent exploded over HTTP");
    });
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [
          { name: "Broken", instructions: "fail here" },
          { name: "Never", instructions: "must not run" },
        ],
        "Failing Pipeline",
      );

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);

      const finished = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "failed");
      assert.ok(String(finished.error).includes("agent exploded over HTTP"));
      assert.equal(finished.stages.length, 2);
      assert.equal(finished.stages[0]?.status, "failed");
      assert.ok(String(finished.stages[0]?.error).includes("agent exploded over HTTP"));
      assert.equal(finished.stages[1]?.status, "pending");
      assert.equal(calls, 1, "stage 2 must not invoke the adapter");
      assert.equal(adapter.calls.length, 1);
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: repeated execute requests dedupe to one running execution",
  { timeout: 15_000 },
  async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const created: MockOpenCodeAdapter[] = [];
    const harness = await startHarness(() => {
      const adapter = new MockOpenCodeAdapter(async () => {
        await gate;
        return "deduped output";
      });
      created.push(adapter);
      return adapter;
    });

    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Only", instructions: "wait for the gate" }],
        "Dedupe",
      );

      const first = await startExecution(harness, workflow.id);
      assert.equal(first.status, 201);
      assert.equal(first.body.status, "running");

      // The first executor is blocked inside the adapter, so the execution is
      // still running when the duplicate request arrives.
      const second = await startExecution(harness, workflow.id);
      assert.equal(second.status, 200);
      assert.equal(second.body.id, first.body.id);
      assert.equal(created.length, 1, "a second adapter must not be created");

      const before = await listExecutions(harness, workflow.id);
      assert.equal(before.length, 1);

      release();
      const finished = await waitForExecution(
        harness,
        workflow.id,
        first.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "completed");
      assert.equal(finished.stages[0]?.output, "deduped output");

      const after = await listExecutions(harness, workflow.id);
      assert.equal(after.length, 1, "duplicate request must not create a second execution");
      assert.equal(created.length, 1);
      assert.equal(created[0]?.calls.length, 1);
    } finally {
      release();
      await harness.close();
    }
  },
);

test(
  "API: coordinator lease is renewed while a long execution is running",
  { timeout: 20_000 },
  async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = new MockOpenCodeAdapter(async () => {
      await gate;
      return "survived the lease window";
    });
    // 3s lock TTL, renewed every 1s; hold the prompt longer than the TTL.
    const harness = await startHarness(() => adapter, { lockTtlMs: 3_000 });
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Long", instructions: "outlive the initial lease" }],
        "Lease Renewal",
      );
      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);
      await waitUntil(() => adapter.calls.length === 1, "adapter prompt to start");

      // Without the launcher's heartbeat the instance lock would expire here.
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      release();

      const finished = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "completed");
      assert.equal(finished.stages[0]?.output, "survived the lease window");
    } finally {
      release();
      await harness.close();
    }
  },
);

test(
  "API: execute rejects missing, agentless, and empty workflows",
  { timeout: 15_000 },
  async () => {
    const harness = await startHarness(() => new MockOpenCodeAdapter(() => "must not run"));
    try {
      // Missing workflow → 404.
      const missing = await startExecution(harness, "wf_does_not_exist");
      assert.equal(missing.status, 404);
      assert.ok(String(missing.body.message).includes("not found"));

      // A stage without an assigned agent is rejected before an execution exists.
      const agentless = await createWorkflowViaApi(
        harness,
        [{ name: "No Agent", agentAssignments: [] }],
        "Agentless",
      );
      const rejected = await startExecution(harness, agentless.id);
      assert.equal(rejected.status, 400);
      assert.ok(String(rejected.body.message).includes("no assigned agent"));
      assert.ok(JSON.stringify(rejected.body.details).includes("No Agent"));

      const afterReject = await listExecutions(harness, agentless.id);
      assert.equal(afterReject.length, 0, "invalid request must not create an execution");

      // An empty workflow created outside the create-validation path is rejected too.
      const emptyId = `wf_empty_${Date.now()}`;
      const db = openDatabase(harness.dbPath);
      try {
        createWorkflow(db, { id: emptyId, name: "Empty", description: "", stages: [] });
      } finally {
        closeDatabase(db);
      }

      const empty = await startExecution(harness, emptyId);
      assert.equal(empty.status, 400);
      assert.ok(JSON.stringify(empty.body.details).includes("At least one stage is required"));
      const afterEmpty = await listExecutions(harness, emptyId);
      assert.equal(afterEmpty.length, 0);
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: adapter startup failure leaves a failed, not running, execution",
  { timeout: 15_000 },
  async () => {
    const harness = await startHarness(() => {
      throw new Error("adapter factory exploded");
    });
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Only", instructions: "run" }],
        "Startup Failure",
      );

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 500);
      assert.equal(typeof started.body.executionId, "string");
      assert.equal(started.body.execution.id, started.body.executionId);
      assert.equal(started.body.execution.status, "failed");
      assert.ok(String(started.body.execution.error).includes("adapter factory exploded"));

      const detail = await getExecutionDetail(harness, workflow.id, started.body.executionId);
      assert.equal(detail.status, "failed");
      assert.ok(String(detail.error).includes("adapter factory exploded"));
      assert.equal(detail.stages.length, 1);
      assert.equal(detail.stages[0]?.status, "pending");

      const executions = await listExecutions(harness, workflow.id);
      assert.equal(executions.length, 1);
      assert.equal(executions[0]?.status, "failed");
      assert.ok(executions.every((execution) => execution.status !== "running"));
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: cancellation of a running execution is not overwritten by completion",
  { timeout: 15_000 },
  async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapter = new MockOpenCodeAdapter(async () => {
      await gate;
      return "late output";
    });
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Slow", instructions: "wait" }],
        "Cancel",
      );

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);
      await waitUntil(() => adapter.calls.length === 1, "adapter prompt to start");

      const cancelResponse = await fetch(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${started.body.id}/cancel`,
        { method: "POST" },
      );
      assert.equal(cancelResponse.status, 200);
      const cancelled = (await cancelResponse.json()) as WorkflowExecution;
      assert.equal(cancelled.status, "cancelled");

      release();
      const settled = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.stages.some((stage) => stage.status === "success"),
      );
      assert.equal(settled.status, "cancelled", "completion must not overwrite cancellation");
      assert.equal(settled.stages[0]?.output, "late output");
    } finally {
      release();
      await harness.close();
    }
  },
);

test(
  "API: cancel returns 409 for a completed execution and preserves its terminal state",
  { timeout: 15_000 },
  async () => {
    const adapter = new MockOpenCodeAdapter(() => "done");
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Only", instructions: "finish" }],
        "Completed",
      );

      const started = await startExecution(harness, workflow.id);
      const finished = await waitForExecution(
        harness,
        workflow.id,
        started.body.id,
        (execution) => execution.status !== "running",
      );
      assert.equal(finished.status, "completed");

      const cancelResponse = await fetch(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${started.body.id}/cancel`,
        { method: "POST" },
      );
      assert.equal(cancelResponse.status, 409);
      const body = (await cancelResponse.json()) as { execution: WorkflowExecution };
      assert.equal(body.execution.status, "completed");

      const detail = await getExecutionDetail(harness, workflow.id, started.body.id);
      assert.equal(detail.status, "completed");
      assert.equal(detail.stages[0]?.output, "done");
    } finally {
      await harness.close();
    }
  },
);

test(
  "API: server shutdown drains an in-flight execution and persists a terminal state",
  { timeout: 20_000 },
  async () => {
    const adapter = new AbortRejectingAdapter();
    const harness = await startHarness(() => adapter);

    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "Blocked", instructions: "block until shutdown" }],
        "Shutdown",
      );
      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);

      await adapter.started;
      await harness.close({ keepFiles: true });

      // The server closed only after the in-flight execution settled. Reopen
      // the database to prove the outcome was persisted and no running record
      // remains.
      const db = openDatabase(harness.dbPath);
      try {
        const row = db
          .prepare("SELECT status, error FROM workflow_executions WHERE id = ?")
          .get(started.body.id) as { status: string; error: string | null } | undefined;
        assert.ok(row, "execution row must still exist");
        assert.equal(row.status, "failed");
        assert.ok(String(row.error).includes("aborted during server shutdown"));

        const stages = db
          .prepare(
            "SELECT status, error FROM execution_stages WHERE execution_id = ? ORDER BY stage_index",
          )
          .all(started.body.id) as Array<{ status: string; error: string | null }>;
        assert.equal(stages.length, 1);
        assert.equal(stages[0]?.status, "failed");
        assert.ok(String(stages[0]?.error).includes("aborted during server shutdown"));

        const running = db
          .prepare("SELECT COUNT(*) AS c FROM workflow_executions WHERE status = 'running'")
          .get() as { c: number };
        assert.equal(Number(running.c), 0);
      } finally {
        closeDatabase(db);
      }
    } finally {
      harness.cleanup();
    }
  },
);
