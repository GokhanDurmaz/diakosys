/**
 * HTTP-level tests for the stage retry endpoint.
 *
 * These start the real Fastify server against an isolated SQLite file and
 * inject deterministic adapters, so the retry request is exercised through the
 * launcher, the executor, and the persisted execution records exactly as the
 * frontend uses them.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import { closeDatabase, openDatabase } from "../src/db.ts";
import type { WorkflowExecution } from "../src/workflow.ts";
import type { SqlRow } from "../src/sql-row.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import type { AgentDescriptor, OpenCodeAdapter, OpenCodePromptResult } from "../src/opencode.ts";
import { asJsonArray, asJsonObject, stringField, type JsonObject } from "./helpers.ts";
import { STUB_AGENTS } from "./helpers.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  close(): Promise<void>;
}

/** Catalog-only test double: catalog reads never prompt. */
class CatalogOnlyAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options = { projectDirectory: "", model: "" };

  probe(): Promise<string> {
    return Promise.resolve("catalog-only:localhost:4096");
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  listAgents(): Promise<AgentDescriptor[]> {
    return Promise.resolve([...STUB_AGENTS]);
  }

  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = STUB_AGENTS.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new Error(`unknown agent ${agentId}`));
    return Promise.resolve(agent);
  }

  prompt(): Promise<OpenCodePromptResult> {
    return Promise.reject(new Error("catalog-only adapter must not prompt"));
  }

  abort(): Promise<void> {
    return Promise.resolve();
  }

  activeSessionId(): string | undefined {
    return undefined;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

async function startHarness(adapterFactory: () => OpenCodeAdapter): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-wf-retry-api-"));
  const dbPath = path.join(dir, "api.db");

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    adapterFactory,
    catalogAdapterFactory: () => new CatalogOnlyAdapter(),
    lockTtlMs: 120_000,
    // The recovery service must not sweep a failed execution while a test is
    // inspecting it; the interval is far longer than any test here.
    recoveryCheckIntervalMs: 600_000,
  });
  const address = server.server.address() as AddressInfo;

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    close: async () => {
      if (server.server.listening) await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function createWorkflowViaApi(
  harness: Harness,
  stages: { name: string; instructions?: string }[],
  name: string,
): Promise<{ id: string }> {
  const id = `wf_retry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
        agentAssignments: ["agent-a"],
        conditions: {},
        order: index,
      })),
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 201, `workflow creation failed: ${JSON.stringify(body)}`);
  return { id };
}

async function postJson(url: string, body?: unknown): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(url, {
    method: "POST",
    // Fastify rejects an empty body when the content type is JSON, so requests
    // without a payload omit the header, like the frontend helper does.
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: asJsonObject(await response.json(), url) };
}

async function getExecution(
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

async function waitForTerminal(
  harness: Harness,
  workflowId: string,
  executionId: string,
  timeoutMs = 5_000,
): Promise<WorkflowExecution> {
  const deadline = Date.now() + timeoutMs;
  let last: WorkflowExecution | undefined;
  while (Date.now() < deadline) {
    last = await getExecution(harness, workflowId, executionId);
    if (last.status !== "running") return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for a terminal execution state; last: ${JSON.stringify(last)}`);
}

void test(
  "retry API: a failed stage is retried and the execution completes without re-running stage 0",
  { timeout: 20_000 },
  async () => {
    const firstRun = new MockOpenCodeAdapter((input) => {
      if (input.title.endsWith("Second")) throw new Error("stage two exploded");
      return "first-stage-output";
    });
    const retryRun = new MockOpenCodeAdapter((input) => `retry-${input.title}`);
    const adapters = [firstRun, retryRun];
    let nextAdapter = 0;

    const harness = await startHarness(() => {
      const adapter = adapters[nextAdapter] ?? retryRun;
      nextAdapter += 1;
      return adapter;
    });
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "First", instructions: "do first" }, { name: "Second", instructions: "do second" }],
        "Retry Pipeline",
      );

      const started = await postJson(`${harness.baseUrl}/api/workflows/${workflow.id}/execute`);
      assert.equal(started.status, 201, `execute failed: ${JSON.stringify(started.body)}`);
      const executionId = stringField(started.body, "id", "execution response");

      const failed = await waitForTerminal(harness, workflow.id, executionId);
      assert.equal(failed.status, "failed");
      assert.deepEqual(
        failed.stages?.map((stage) => [stage.stageIndex, stage.status]),
        [[0, "success"], [1, "failed"]],
      );
      assert.equal(firstRun.calls.length, 2);

      const retried = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/1/retry`,
      );
      assert.equal(retried.status, 200, `retry failed: ${JSON.stringify(retried.body)}`);
      assert.equal(retried.body.retryAttempt, 1);

      const completed = await waitForTerminal(harness, workflow.id, executionId);
      assert.equal(completed.status, "completed");
      assert.equal(completed.currentStage, 2);
      assert.deepEqual(
        completed.stages?.map((stage) => [stage.stageIndex, stage.status, stage.output]),
        [
          [0, "success", "first-stage-output"],
          [1, "success", "retry-Retry Pipeline: Second"],
        ],
      );

      // The successful predecessor was never re-run.
      assert.equal(retryRun.calls.length, 1);
      assert.equal(retryRun.calls[0]?.title, "Retry Pipeline: Second");

      // Attempt bookkeeping is visible through the API.
      assert.equal(completed.retryAttempts, 1);
      assert.equal(completed.stages?.[1]?.retryHistory?.length, 1);

      // A completed execution cannot be retried again.
      const again = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/1/retry`,
      );
      assert.equal(again.status, 400);
      assert.ok(stringField(again.body, "message", "retry error body").includes("cannot be retried"), stringField(again.body, "message", "retry error body"));
    } finally {
      await harness.close();
    }
  },
);

void test(
  "retry API: a stage with a failed predecessor is rejected and the execution stays failed",
  { timeout: 20_000 },
  async () => {
    const adapter = new MockOpenCodeAdapter(() => {
      throw new Error("stage one exploded");
    });
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await createWorkflowViaApi(
        harness,
        [{ name: "First" }, { name: "Second" }],
        "Blocked Retry",
      );

      const started = await postJson(`${harness.baseUrl}/api/workflows/${workflow.id}/execute`);
      assert.equal(started.status, 201, `execute failed: ${JSON.stringify(started.body)}`);
      const executionId = stringField(started.body, "id", "execution response");
      const failed = await waitForTerminal(harness, workflow.id, executionId);
      assert.equal(failed.status, "failed");

      // Stage 1 never ran, so it is not retryable.
      const notFailed = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/1/retry`,
      );
      assert.equal(notFailed.status, 400);
      assert.ok(stringField(notFailed.body, "message", "retry error body").includes("not in a failed state"), stringField(notFailed.body, "message", "retry error body"));

      // Mark stage 1 failed with a healthy stage 0 missing: the retry request is
      // still rejected because the predecessor did not succeed.
      const db = openDatabase(harness.dbPath);
      try {
        db
          .prepare(
            `UPDATE execution_stages SET status = 'failed', error = 'forced'
             WHERE execution_id = ? AND stage_index = 1`,
          )
          .run(executionId);
      } finally {
        closeDatabase(db);
      }

      const blocked = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/1/retry`,
      );
      assert.equal(blocked.status, 400);
      assert.ok(stringField(blocked.body, "message", "retry error body").includes("has not completed successfully"), stringField(blocked.body, "message", "retry error body"));

      const after = await getExecution(harness, workflow.id, executionId);
      assert.equal(after.status, "failed", "a rejected retry must not strand the execution as running");
      assert.equal(after.retryAttempts, 0, "a rejected retry must not consume an attempt");

      const exec = openDatabase(harness.dbPath).prepare(
        "SELECT executor_owner, executor_lease_expires_at FROM workflow_executions WHERE id = ?",
      ).get(executionId) as { executor_owner: string | null; executor_lease_expires_at: number };
      assert.equal(exec.executor_owner, null, "the execution lease must be free after a rejected retry");
      assert.equal(Number(exec.executor_lease_expires_at), 0);
    } finally {
      await harness.close();
    }
  },
);

void test(
  "retry API: the retry limit rejects the fourth attempt with 429",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness(() => {
      const adapter = new MockOpenCodeAdapter(() => {
        throw new Error("always broken");
      });
      return adapter;
    });
    try {
      const workflow = await createWorkflowViaApi(harness, [{ name: "Only" }], "Retry Limit");
      const started = await postJson(`${harness.baseUrl}/api/workflows/${workflow.id}/execute`);
      const executionId = stringField(started.body, "id", "execution response");
      await waitForTerminal(harness, workflow.id, executionId);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const result = await postJson(
          `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/0/retry`,
        );
        assert.equal(result.status, 200, `attempt ${attempt} should be allowed: ${JSON.stringify(result.body)}`);
        await waitForTerminal(harness, workflow.id, executionId);
      }

      const exhausted = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/0/retry`,
      );
      assert.equal(exhausted.status, 429);
      assert.ok(stringField(exhausted.body, "message", "retry error body").includes("Maximum retry attempts"), stringField(exhausted.body, "message", "retry error body"));

      const db = openDatabase(harness.dbPath);
      try {
        const exec = db
          .prepare("SELECT status, retry_attempts FROM workflow_executions WHERE id = ?")
          .get(executionId) as { status: string; retry_attempts: number };
        assert.equal(exec.status, "failed");
        assert.equal(Number(exec.retry_attempts), 3);

        const history = db
          .prepare("SELECT retry_history FROM execution_stages WHERE execution_id = ? AND stage_index = 0")
          .get(executionId) as SqlRow | undefined;
        assert.ok(history, "the retried stage row exists");
        const parsedHistory: unknown = JSON.parse(String(history.retry_history ?? "[]"));
        assert.equal(asJsonArray(parsedHistory, "retry history").length, 3);
      } finally {
        closeDatabase(db);
      }
    } finally {
      await harness.close();
    }
  },
);

void test(
  "retry API: an unknown execution and an out-of-range stage index are rejected",
  { timeout: 15_000 },
  async () => {
    const harness = await startHarness(() => new MockOpenCodeAdapter(() => "unused"));
    try {
      const workflow = await createWorkflowViaApi(harness, [{ name: "First" }], "Validation");

      const missing = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/does_not_exist/stages/0/retry`,
      );
      assert.equal(missing.status, 404);

      const started = await postJson(`${harness.baseUrl}/api/workflows/${workflow.id}/execute`);
      const executionId = stringField(started.body, "id", "execution response");
      await waitForTerminal(harness, workflow.id, executionId);

      const outOfRange = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/5/retry`,
      );
      assert.equal(outOfRange.status, 400);

      const malformed = await postJson(
        `${harness.baseUrl}/api/workflows/${workflow.id}/executions/${executionId}/stages/abc/retry`,
      );
      assert.equal(malformed.status, 400);
    } finally {
      await harness.close();
    }
  },
);
