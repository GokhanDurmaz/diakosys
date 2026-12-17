/**
 * Fixture backend for the Workflow Monitor Activity Playwright suite
 * (frontend/e2e/activity.spec.ts).
 *
 * Runs the REAL createApiServer (workflow, execution, activity and SSE
 * endpoints) against a dedicated SQLite file, with two substitutions that keep
 * the suite deterministic and offline:
 *
 *   1. The execution adapter is ActivityFixtureAdapter, which dispatches by
 *      agent: "agent-live" streams a scripted activity timeline over ~7s
 *      (observable live updates), "agent-fail" emits error activity and then
 *      rejects (meaningful failure descriptions).
 *   2. The agent catalog is the same stub adapter's fixed agent list.
 *
 * A second plain HTTP server (control port) publishes malformed
 * `workflow.activity` envelopes on the real event bus, so the suite can verify
 * the frontend ignores bad events without crashing — through the actual SSE
 * transport, not a stub.
 *
 * Seeded fixtures (idempotent — the database file is recreated on startup):
 *   - wf_activity_history    completed 2-stage execution with a rich persisted
 *                            feed (every event kind, grouped text deltas)
 *   - wf_activity_running    running execution with a valid executor lease;
 *                            stage 0 completed, stage 1 in flight
 *   - wf_activity_noactivity completed execution with zero activity rows
 *   - wf_activity_live       1 stage (agent-live), no executions; the spec
 *                            triggers one to observe live updates
 *   - wf_activity_fail       1 stage (agent-fail), no executions; the spec
 *                            triggers one to observe failure descriptions
 *   - wf_activity_malformed  completed 1-stage execution with a single row;
 *                            the control endpoint's malformed envelopes and
 *                            valid probe target exactly this execution id, so
 *                            parallel suites never observe the probe elsewhere
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { applyMigrations, closeDatabase, openDatabase } from "../src/db.ts";
import { createExecutionTables, createWorkflowsTable } from "../src/workflow.ts";
import { createWorkflowActivityTable } from "../src/workflow-activity.ts";
import { eventBus } from "../src/events.ts";
import { createApiServer } from "../src/server/api.ts";
import type {
  AgentDescriptor,
  OpenCodeActivity,
  OpenCodeAdapter,
  OpenCodeAdapterOptions,
  OpenCodePromptResult,
} from "../src/opencode.ts";

const API_PORT = Number(process.env.E2E_FIXTURE_PORT ?? 3125);
const CONTROL_PORT = Number(process.env.E2E_ACTIVITY_CONTROL_PORT ?? 3126);
const dbPath = process.env.E2E_FIXTURE_DB ?? path.join(process.cwd(), ".activity-e2e.db");

const AGENT_LIVE = "agent-live";
const AGENT_FAIL = "agent-fail";

const CATALOG_AGENTS: AgentDescriptor[] = [
  { id: AGENT_LIVE, name: "Live Activity Agent", description: "Streams a scripted activity timeline", mode: "all", hidden: false },
  { id: AGENT_FAIL, name: "Failing Activity Agent", description: "Fails with a provider error", mode: "all", hidden: false },
];

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class ActivityFixtureAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions;

  constructor(options: OpenCodeAdapterOptions) {
    this.options = options;
  }

  probe(): Promise<string> {
    return Promise.resolve("mock:localhost:4096 fixture");
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  /** The executor runs stages with freshSession, so a session must exist. */
  beginSession(): Promise<string> {
    return Promise.resolve("ses_fixture");
  }

  async prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    const emit = input.onActivity;

    if (input.agent === AGENT_FAIL) {
      emit?.({ type: "status", status: "error" });
      emit?.({ type: "tool.failed", tool: "bash", toolCallId: "call_fail" });
      throw new Error("fixture provider failure: model unavailable");
    }

    // Streaming success timeline (~7s) so live updates are observable while
    // the execution is still running.
    emit?.({ type: "step.started", step: 1 });
    await delay(400);
    emit?.({ type: "tool.started", tool: "bash", toolCallId: "call_live" });
    await delay(500);
    emit?.({ type: "text.delta", text: "Analyzing the repository structure" });
    await delay(700);
    emit?.({ type: "text.delta", text: " and mapping the module graph." });
    await delay(600);
    emit?.({ type: "tool.completed", tool: "bash", toolCallId: "call_live", durationMs: 1500 });
    await delay(600);
    emit?.({ type: "text.delta", text: " Writing the implementation plan." });
    await delay(600);
    emit?.({ type: "text.completed" });
    await delay(400);
    emit?.({
      type: "step.completed",
      step: 1,
      finish: "stop",
      tokens: { input: 120, output: 45 },
    });
    await delay(2500);

    return {
      sessionId: "ses_fixture",
      finish: "stop",
      role: "assistant",
      text: "Analyzing the repository structure and mapping the module graph. Writing the implementation plan.",
      raw: { info: { finish: "stop", role: "assistant" }, parts: [] },
    };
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

  listAgents(): Promise<AgentDescriptor[]> {
    return Promise.resolve(CATALOG_AGENTS.map((agent) => ({ ...agent })));
  }

  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = CATALOG_AGENTS.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new Error(`unknown agent ${agentId}`));
    return Promise.resolve({ ...agent });
  }
}
// ------------------------------------------------------------------- seed

const NOW = Date.now();
const MINUTE = 60_000;

function seed(): void {
  // Recreate the database file so every run starts from the same fixtures.
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (fs.existsSync(file)) fs.rmSync(file);
  }

  const db = openDatabase(dbPath);
  applyMigrations(db);
  createWorkflowsTable(db);
  createExecutionTables(db);
  createWorkflowActivityTable(db);

  const insWorkflow = db.prepare(
    `INSERT INTO workflows (id, name, description, project_directory, created_at, updated_at)
     VALUES (?, ?, '', '', ?, ?)`,
  );
  const insStage = db.prepare(
    `INSERT INTO workflow_stages (id, workflow_id, name, description, instructions, agent_assignments, conditions, order_index)
     VALUES (?, ?, ?, '', '', ?, '{}', ?)`,
  );
  const insExec = db.prepare(
    `INSERT INTO workflow_executions
       (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, error, retry_attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  );
  const insExecStage = db.prepare(
    `INSERT INTO execution_stages
       (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error, retry_history)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]')`,
  );
  const insActivity = db.prepare(
    `INSERT INTO workflow_activity (id, execution_id, stage_index, kind, timestamp, payload)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  let activityCounter = 0;
  const addActivity = (
    executionId: string,
    stageIndex: number,
    kind: string,
    timestamp: number,
    payload: Record<string, unknown>,
  ): void => {
    activityCounter += 1;
    insActivity.run(`act_seed_${activityCounter}`, executionId, stageIndex, kind, timestamp, JSON.stringify(payload));
  };

  // 1. Rich completed history: every event kind, two consecutive text deltas
  //    (grouped into one agent message), a failed tool and a provider retry.
  insWorkflow.run("wf_activity_history", "Activity History Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_hist_research", "wf_activity_history", "Research", `["${AGENT_LIVE}"]`, 0);
  insStage.run("stg_hist_implement", "wf_activity_history", "Implement", `["${AGENT_LIVE}"]`, 1);
  insExec.run(
    "exec_activity_history", "wf_activity_history", "completed", 2, 2,
    NOW - 20 * MINUTE, NOW - 20 * MINUTE + 106_000, NOW - 20 * MINUTE + 106_000, null,
  );
  insExecStage.run("es_hist_0", "exec_activity_history", 0, "success", `["${AGENT_LIVE}"]`, NOW - 20 * MINUTE, NOW - 20 * MINUTE + 45_000, null);
  insExecStage.run("es_hist_1", "exec_activity_history", 1, "success", `["${AGENT_LIVE}"]`, NOW - 20 * MINUTE + 46_000, NOW - 20 * MINUTE + 106_000, null);

  const t0 = NOW - 20 * MINUTE;
  addActivity("exec_activity_history", 0, "stage.started", t0, { stageName: "Research", agentId: AGENT_LIVE, taskId: "task_hist_0" });
  addActivity("exec_activity_history", 0, "step.started", t0 + 1_000, { step: 1 });
  addActivity("exec_activity_history", 0, "text.delta", t0 + 2_000, { text: "Analyzing the repository structure" });
  addActivity("exec_activity_history", 0, "text.delta", t0 + 2_400, { text: " and mapping the module graph." });
  addActivity("exec_activity_history", 0, "text.completed", t0 + 2_600, {});
  addActivity("exec_activity_history", 0, "tool.started", t0 + 3_000, { tool: "read", toolCallId: "call_read" });
  addActivity("exec_activity_history", 0, "tool.completed", t0 + 4_200, { tool: "read", toolCallId: "call_read", durationMs: 1200 });
  addActivity("exec_activity_history", 0, "tool.failed", t0 + 5_000, { tool: "bash", toolCallId: "call_bash" });
  addActivity("exec_activity_history", 0, "status", t0 + 5_500, { status: "retry", attempt: 2 });
  addActivity("exec_activity_history", 0, "stage.completed", t0 + 45_000, { stageName: "Research", agentId: AGENT_LIVE, taskId: "task_hist_0", durationMs: 45_000 });
  addActivity("exec_activity_history", 1, "stage.started", t0 + 46_000, { stageName: "Implement", agentId: AGENT_LIVE, taskId: "task_hist_1" });
  addActivity("exec_activity_history", 1, "stage.completed", t0 + 106_000, { stageName: "Implement", agentId: AGENT_LIVE, taskId: "task_hist_1", durationMs: 60_000 });

  // 2. Running execution with a valid executor lease: stage 0 completed,
  //    stage 1 started without a terminal outcome. A per-stage running
  //    heuristic must keep the feed marked as running here.
  insWorkflow.run("wf_activity_running", "Running Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_run_one", "wf_activity_running", "First Stage", `["${AGENT_LIVE}"]`, 0);
  insStage.run("stg_run_two", "wf_activity_running", "Second Stage", `["${AGENT_LIVE}"]`, 1);
  insExec.run(
    "exec_activity_running", "wf_activity_running", "running", 1, 2,
    NOW - 20 * MINUTE, null, NOW - 13 * MINUTE, null,
  );
  insExecStage.run("es_run_0", "exec_activity_running", 0, "success", `["${AGENT_LIVE}"]`, NOW - 20 * MINUTE, NOW - 15 * MINUTE, null);
  insExecStage.run("es_run_1", "exec_activity_running", 1, "running", `["${AGENT_LIVE}"]`, NOW - 14 * MINUTE, null, null);
  addActivity("exec_activity_running", 0, "stage.started", NOW - 20 * MINUTE, { stageName: "First Stage", agentId: AGENT_LIVE, taskId: "task_run_0" });
  addActivity("exec_activity_running", 0, "stage.completed", NOW - 15 * MINUTE, { stageName: "First Stage", agentId: AGENT_LIVE, taskId: "task_run_0", durationMs: 300_000 });
  addActivity("exec_activity_running", 1, "stage.started", NOW - 14 * MINUTE, { stageName: "Second Stage", agentId: AGENT_LIVE, taskId: "task_run_1" });
  addActivity("exec_activity_running", 1, "step.started", NOW - 13 * MINUTE, { step: 1 });
  // A "running" execution is only credible to the recovery service with a
  // live executor lease; ownerless running rows are failed at startup.
  db.prepare(
    `UPDATE workflow_executions
     SET executor_owner = 'fixture_executor', executor_lease_expires_at = ?, exec_gen = 1
     WHERE id = 'exec_activity_running'`,
  ).run(NOW + 12 * 3_600_000);

  // 3. Completed execution with zero activity rows (empty-feed state).
  insWorkflow.run("wf_activity_noactivity", "No Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_noact", "wf_activity_noactivity", "Quiet Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_noactivity", "wf_activity_noactivity", "completed", 1, 1,
    NOW - 10 * MINUTE, NOW - 9 * MINUTE, NOW - 9 * MINUTE, null,
  );
  insExecStage.run("es_noact_0", "exec_activity_noactivity", 0, "success", `["${AGENT_LIVE}"]`, NOW - 10 * MINUTE, NOW - 9 * MINUTE, null);

  // 4. Malformed-event probe target: completed execution with a single row.
  //    The control endpoint publishes its malformed envelopes and valid probe
  //    for exactly this execution id, so no other test's feed can observe the
  //    probe (the suite runs fully in parallel).
  insWorkflow.run("wf_activity_malformed", "Malformed Event Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_malformed", "wf_activity_malformed", "Probe Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_malformed", "wf_activity_malformed", "completed", 1, 1,
    NOW - 5 * MINUTE, NOW - 4 * MINUTE, NOW - 4 * MINUTE, null,
  );
  insExecStage.run("es_malformed_0", "exec_activity_malformed", 0, "success", `["${AGENT_LIVE}"]`, NOW - 5 * MINUTE, NOW - 4 * MINUTE, null);
  addActivity("exec_activity_malformed", 0, "stage.started", NOW - 5 * MINUTE, { stageName: "Probe Stage", agentId: AGENT_LIVE, taskId: "task_malformed_0" });

  // 5./6. Spec-triggered workflows (no executions until the suite runs them).
  insWorkflow.run("wf_activity_live", "Live Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_live", "wf_activity_live", "Live Stage", `["${AGENT_LIVE}"]`, 0);
  insWorkflow.run("wf_activity_fail", "Failing Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_fail", "wf_activity_fail", "Failing Stage", `["${AGENT_FAIL}"]`, 0);

  closeDatabase(db);
}

// --------------------------------------------------------- control server

/**
 * Plain HTTP control endpoint on its own port (same process as the API).
 *
 * POST /__malformed?executionId=… publishes three `workflow.activity`
 * envelopes on the real event bus:
 *   1. an envelope whose kind is not in the whitelist,
 *   2. an envelope missing activityId/stageIndex,
 *   3. a VALID activity event after the bad ones, proving the feed keeps
 *      processing events instead of stalling or crashing.
 * The frontend must ignore 1 and 2 and render 3.
 */
function startControlServer(): void {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${CONTROL_PORT}`);
    if (req.method === "POST" && url.pathname === "/__malformed") {
      const executionId = url.searchParams.get("executionId") ?? "";
      const base = {
        timestamp: Date.now(),
        aggregateType: "workflow_execution",
        aggregateId: executionId,
        schemaVersion: 1 as const,
      };
      eventBus.publish({
        ...base,
        id: `malformed_kind_${Date.now()}`,
        eventType: "workflow.activity",
        payload: { activityId: "malformed_kind", stageIndex: 0, kind: "not-a-kind" },
      });
      eventBus.publish({
        ...base,
        id: `malformed_fields_${Date.now() + 1}`,
        eventType: "workflow.activity",
        payload: { kind: "text.delta", text: "orphan text without identity" },
      });
      eventBus.publish({
        ...base,
        id: `malformed_probe_${Date.now() + 2}`,
        timestamp: Date.now() + 2,
        eventType: "workflow.activity",
        payload: {
          activityId: `act_probe_${Date.now() + 2}`,
          executionId,
          stageIndex: 0,
          kind: "tool.started",
          at: Date.now() + 2,
          sequence: Date.now() + 2,
          tool: "probe",
          toolCallId: "call_probe",
        },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ published: 3, executionId }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  server.listen(CONTROL_PORT, "127.0.0.1");
}

// ------------------------------------------------------------------- main

async function main(): Promise<void> {
  seed();

  const adapterOptions = { projectDirectory: process.cwd(), model: "" };
  const server = await createApiServer("127.0.0.1", API_PORT, {
    adapterFactory: () => new ActivityFixtureAdapter(adapterOptions),
    catalogAdapterFactory: () => new ActivityFixtureAdapter(adapterOptions),
  });

  startControlServer();

  console.log(
    `[activity-e2e] fixture API on http://127.0.0.1:${API_PORT} (control ${CONTROL_PORT}, db ${dbPath})`,
  );

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("[activity-e2e] failed to start:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
