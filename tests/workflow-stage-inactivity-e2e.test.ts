/**
 * End-to-end proof that the progress-aware stage timeout works through the
 * real API surface (Issue #61).
 *
 * The real Fastify server runs in-process against an isolated SQLite file with
 * injected deterministic adapters. The inactivity window is configured to 2s
 * via the documented env var, so these tests take a few real seconds — never
 * the removed 8-minute fixed deadline.
 *
 * Two observable outcomes are pinned:
 * - A stage that keeps producing meaningful progress runs past the window and
 *   completes: execution `completed`, stage `success`, real output persisted.
 * - A fully silent stage fails with the inactivity error: execution `failed`,
 *   stage `failed`, the session is aborted, and the failure is not mistaken
 *   for a provider error.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import type {
  AgentDescriptor,
  OpenCodeAdapter,
  OpenCodeAdapterOptions,
  OpenCodeActivity,
  OpenCodePromptResult,
} from "../src/opencode.ts";
import { getStubAgent, listStubAgents, restoreEnv, stringField, type JsonObject } from "./helpers.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

const INACTIVITY_ENV = "DIAKOSYS_STAGE_INACTIVITY_TIMEOUT_MS";

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  close(): Promise<void>;
}

async function startHarness(adapterFactory: () => OpenCodeAdapter): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-inactivity-e2e-"));
  const dbPath = path.join(dir, "api.db");

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    adapterFactory,
    catalogAdapterFactory: () => ({
      kind: "mock" as const,
      options: { projectDirectory: "", model: "" },
      probe: () => Promise.resolve("catalog:stub"),
      isReady: () => Promise.resolve(true),
      listAgents: listStubAgents,
      getAgent: getStubAgent,
      prompt: () => Promise.reject(new Error("catalog adapter must not prompt")),
      abort: () => Promise.resolve(),
      activeSessionId: () => undefined,
      close: () => Promise.resolve(),
    }),
    lockTtlMs: 120_000,
  });
  const address = server.server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    dbPath,
    close: async () => {
      if (server.server.listening) await server.close();
      fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
    },
  };
}

async function postWorkflow(harness: Harness): Promise<{ id: string; status: number; body: JsonObject }> {
  const id = `wf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${harness.baseUrl}/api/workflows`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      name: "Inactivity E2E",
      description: "",
      stages: [
        {
          id: `${id}_stage_0`,
          name: "Work",
          description: "",
          instructions: "do the work",
          agentAssignments: ["agent-a"],
          conditions: {},
          order: 0,
        },
      ],
    }),
  });
  return { id, status: response.status, body: (await response.json()) as JsonObject };
}

async function startExecution(
  harness: Harness,
  workflowId: string,
): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/execute`,
    { method: "POST" },
  );
  return { status: response.status, body: (await response.json()) as JsonObject };
}

interface ExecutionView {
  id: string;
  status: string;
  currentStage: number;
  startedAt: number;
  completedAt: number | null;
  error?: string | null;
  stages: { stageIndex: number; status: string; output?: string; error?: string }[];
}

async function getExecution(harness: Harness, workflowId: string, executionId: string): Promise<ExecutionView> {
  const response = await fetch(
    `${harness.baseUrl}/api/workflows/${encodeURIComponent(workflowId)}/executions/${encodeURIComponent(executionId)}`,
  );
  assert.equal(response.status, 200);
  return (await response.json()) as ExecutionView;
}

async function waitForExecution(
  harness: Harness,
  workflowId: string,
  executionId: string,
  timeoutMs = 15_000,
): Promise<ExecutionView> {
  const deadline = Date.now() + timeoutMs;
  let last: ExecutionView | undefined;
  while (Date.now() < deadline) {
    last = await getExecution(harness, workflowId, executionId);
    if (last.status !== "running") return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for execution ${executionId}; last state: ${JSON.stringify(last)}`);
}

/** Prompt result mirroring the adapter contract. */
function promptResult(text: string, sessionId: string): OpenCodePromptResult {
  return {
    sessionId,
    finish: "stop",
    role: "assistant",
    text,
    raw: { info: { finish: "stop", role: "assistant" }, parts: [{ type: "text", text }] },
  };
}

/**
 * Adapter that streams a new delta every `intervalMs` (real time) for
 * `deltas` rounds, then completes. Total runtime exceeds the 2s window, so
 * elapsed duration alone would have failed the old fixed-deadline stage.
 */
class SlowProgressAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions = { projectDirectory: "", model: "" };
  readonly sessionId = "ses_slow";
  readonly calls: { title: string }[] = [];
  readonly aborted: (string | undefined)[] = [];
  private onActivity: ((activity: OpenCodeActivity) => void) | undefined;
  private resolvePrompt: ((result: OpenCodePromptResult) => void) | undefined;

  probe(): Promise<string> {
    return Promise.resolve("mock:slow");
  }
  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }
  beginSession(): Promise<string> {
    return Promise.resolve(this.sessionId);
  }
  listAgents(): Promise<AgentDescriptor[]> {
    return listStubAgents();
  }
  getAgent(agentId: string): Promise<AgentDescriptor> {
    return getStubAgent(agentId);
  }
  prompt(input: { title: string; description: string; directory: string; onActivity?: (activity: OpenCodeActivity) => void }): Promise<OpenCodePromptResult> {
    this.calls.push({ title: input.title });
    this.onActivity = input.onActivity;
    return new Promise<OpenCodePromptResult>((resolve) => {
      this.resolvePrompt = resolve;
      void this.run();
    });
  }
  private async run(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      this.onActivity?.({ type: "text.delta", text: `chunk ${i}` });
    }
    this.resolvePrompt?.(promptResult("slow but steady output", this.sessionId));
  }
  abort(sessionId?: string): Promise<void> {
    this.aborted.push(sessionId);
    return Promise.resolve();
  }
  activeSessionId(): string | undefined {
    return this.sessionId;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Adapter that never emits anything and never resolves until aborted. */
class SilentAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions = { projectDirectory: "", model: "" };
  readonly sessionId = "ses_silent";
  readonly calls: { title: string }[] = [];
  readonly aborted: (string | undefined)[] = [];
  private rejectPrompt: ((error: Error) => void) | undefined;

  probe(): Promise<string> {
    return Promise.resolve("mock:silent");
  }
  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }
  beginSession(): Promise<string> {
    return Promise.resolve(this.sessionId);
  }
  listAgents(): Promise<AgentDescriptor[]> {
    return listStubAgents();
  }
  getAgent(agentId: string): Promise<AgentDescriptor> {
    return getStubAgent(agentId);
  }
  prompt(input: { title: string; description: string; directory: string }): Promise<OpenCodePromptResult> {
    this.calls.push({ title: input.title });
    return new Promise<OpenCodePromptResult>((_resolve, reject) => {
      this.rejectPrompt = reject;
    });
  }
  abort(sessionId?: string): Promise<void> {
    this.aborted.push(sessionId);
    this.rejectPrompt?.(new Error("aborted: inactivity timeout"));
    return Promise.resolve();
  }
  activeSessionId(): string | undefined {
    return this.sessionId;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

void test(
  "E2E: a stage that keeps progressing runs past the inactivity window and completes",
  { timeout: 20_000 },
  async () => {
    const saved = {
      [INACTIVITY_ENV]: process.env[INACTIVITY_ENV],
      NODE_ENV: process.env.NODE_ENV,
      DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB,
    };
    process.env[INACTIVITY_ENV] = "2000";
    const adapter = new SlowProgressAdapter();
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await postWorkflow(harness);
      assert.equal(workflow.status, 201);

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);
      const executionId = stringField(started.body, "id", "execution response");

      const finished = await waitForExecution(harness, workflow.id, executionId);
      assert.equal(finished.status, "completed");
      assert.equal(finished.currentStage, 1);
      assert.equal(finished.stages.length, 1);
      assert.equal(finished.stages[0]?.status, "success");
      assert.equal(finished.stages[0]?.output, "slow but steady output");

      // The run lasted well past the 2s window: elapsed duration alone never
      // failed it, only absence of progress would have.
      assert.ok(finished.completedAt !== null);
      assert.ok(
        finished.completedAt - finished.startedAt > 2_000,
        `expected the stage to outlive the 2s window, ran for ${finished.completedAt - finished.startedAt}ms`,
      );
      assert.equal(adapter.calls.length, 1, "exactly one prompt submission");
      assert.deepEqual(adapter.aborted, [], "a progressing stage is never aborted");
    } finally {
      await harness.close();
      restoreEnv(saved);
    }
  },
);

void test(
  "E2E: a fully silent stage fails with the inactivity error, not a provider failure",
  { timeout: 20_000 },
  async () => {
    const saved = {
      [INACTIVITY_ENV]: process.env[INACTIVITY_ENV],
      NODE_ENV: process.env.NODE_ENV,
      DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB,
    };
    process.env[INACTIVITY_ENV] = "2000";
    const adapter = new SilentAdapter();
    const harness = await startHarness(() => adapter);
    try {
      const workflow = await postWorkflow(harness);
      assert.equal(workflow.status, 201);

      const started = await startExecution(harness, workflow.id);
      assert.equal(started.status, 201);
      const executionId = stringField(started.body, "id", "execution response");

      const finished = await waitForExecution(harness, workflow.id, executionId);
      assert.equal(finished.status, "failed");
      assert.match(finished.error ?? "", /prompt inactivity timeout/);

      // Observable stage status: failed with the inactivity reason.
      assert.equal(finished.stages[0]?.status, "failed");
      assert.match(finished.stages[0]?.error ?? "", /prompt inactivity timeout/);

      // The failure happened after ~2s of silence — not the removed 8-minute
      // fixed deadline.
      assert.ok(finished.completedAt !== null);
      const elapsed = finished.completedAt - finished.startedAt;
      assert.ok(elapsed < 15_000, `inactivity failure must be prompt, took ${elapsed}ms`);

      // Exactly one prompt submission, and the session was aborted so no
      // orphaned work continues past the timeout.
      assert.equal(adapter.calls.length, 1);
      assert.deepEqual(adapter.aborted, ["ses_silent"]);
    } finally {
      await harness.close();
      restoreEnv(saved);
    }
  },
);