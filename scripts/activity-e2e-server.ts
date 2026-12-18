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
 *   - wf_activity_messages   completed 1-stage execution whose feed holds three
 *                            logical agent messages (separated by
 *                            text.completed) around independent tool events
 *                            (Issue #63)
 *   - wf_activity_running    running execution with a valid executor lease;
 *                            stage 0 completed, stage 1 in flight
 *   - wf_activity_noactivity completed execution with zero activity rows
 *   - wf_activity_live       1 stage (agent-live), no executions; the spec
 *                            triggers one to observe live updates
 *   - wf_activity_fail       1 stage (agent-fail), no executions; the spec
 *                            triggers one to observe failure descriptions
 *   - wf_activity_messages_live 1 stage (agent-messages), no executions; the
 *                            spec triggers one to observe multiple logical
 *                            messages streaming around tool events (Issue #63)
 *   - wf_activity_malformed  completed 1-stage execution with a single row;
 *                            the control endpoint's malformed envelopes and
 *                            valid probe target exactly this execution id, so
 *                            parallel suites never observe the probe elsewhere
 *   - wf_activity_tasks      completed 1-stage execution whose persisted feed
 *                            interleaves task.created / task.transition rows
 *                            with agent messages (Issue #68 task lifecycle)
 *   - wf_activity_tasks_live 1 stage (agent-live) with markdown instructions
 *                            that decompose into deliverables; the spec
 *                            triggers one to observe task.created rows
 *                            streaming live (Issue #68)
 *   - wf_activity_origin     completed 1-stage execution; the Backlog task
 *                            drawer deep-links its Workflow Monitor here and
 *                            seeded origin tasks carry its metadata
 *                            (Issue #68)
 *   - wf_activity_origin_live completed 1-stage execution dedicated to the
 *                            live task.transition test; its seeded task is
 *                            moved through the real task API while the
 *                            Monitor is subscribed (Issue #68)
 *   - wf_activity_sync       2 sequential stages (agent-live) carrying real
 *                            Markdown instructions; no executions; the Issue
 *                            #69 spec triggers one to observe decomposition
 *                            into ordered deliverables and the strict stage
 *                            ordering in the activity feed
 *   - wf_activity_sync_seq   dedicated second sync workflow (different stage
 *                            names, so its deliverable titles are unique)
 *                            used by the sequential-ordering scenario test;
 *                            a separate workflow keeps the two scenarios
 *                            independent under fully-parallel workers, because
 *                            the Monitor dialog shows the latest execution of
 *                            the workflow it opens
 *   - wf_activity_sync_fail  1 stage (agent-fail) carrying real Markdown
 *                            instructions; no executions; the Issue #69 spec
 *                            triggers one to observe a real stage failure
 *                            blocking its deliverables and the retry rewind
 *   - wf_sync_hierarchy      1 stage (agent-live) whose instructions enumerate
 *                            three top-level numbered deliverables with nested
 *                            bullets and surrounding prose; the Issue #75 spec
 *                            triggers one execution to observe exactly three
 *                            Backlog tasks that stay BACKLOG after the stage
 *                            completes
 *   - wf_sync_hierarchy_exec dedicated second hierarchy workflow for the
 *                            lifecycle-via-task-API scenario; its own workflow
 *                            keeps parallel tests from sharing executions and
 *                            racing on deliverable states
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
const AGENT_MESSAGES = "agent-messages";

const CATALOG_AGENTS: AgentDescriptor[] = [
  { id: AGENT_LIVE, name: "Live Activity Agent", description: "Streams a scripted activity timeline", mode: "all", hidden: false },
  { id: AGENT_FAIL, name: "Failing Activity Agent", description: "Fails with a provider error", mode: "all", hidden: false },
  { id: AGENT_MESSAGES, name: "Multi-Message Activity Agent", description: "Streams multiple logical messages around tool executions", mode: "all", hidden: false },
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

    // Multi-message timeline (~7s, Issue #63): message 2 streams as three
    // chunks AFTER the dialog has subscribed, so the suite observes live
    // accumulation into ONE "Agent Message" entry. `text.completed` closes
    // each logical message; tool events stay independent entries between
    // messages, including a visible tool failure. 16 scripted events + the
    // executor's stage.started/stage.completed = 18 rows -> 12 entries.
    if (input.agent === AGENT_MESSAGES) {
      emit?.({ type: "step.started", step: 1 });
      await delay(300);
      emit?.({ type: "text.delta", text: "First message opens the turn." });
      await delay(400);
      emit?.({ type: "text.completed" });
      await delay(300);
      emit?.({ type: "tool.started", tool: "read", toolCallId: "call_live_r" });
      await delay(500);
      emit?.({ type: "text.delta", text: "Second message accumulates " });
      await delay(400);
      emit?.({ type: "text.delta", text: "across chunks " });
      await delay(400);
      emit?.({ type: "text.delta", text: "while streaming." });
      await delay(300);
      emit?.({ type: "text.completed" });
      await delay(400);
      emit?.({ type: "tool.completed", tool: "read", toolCallId: "call_live_r", durationMs: 850 });
      await delay(400);
      emit?.({ type: "text.delta", text: "Third message follows the tool." });
      await delay(300);
      emit?.({ type: "text.completed" });
      await delay(300);
      emit?.({ type: "tool.started", tool: "bash", toolCallId: "call_live_b" });
      await delay(400);
      emit?.({ type: "tool.failed", tool: "bash", toolCallId: "call_live_b" });
      await delay(400);
      emit?.({ type: "text.delta", text: "Fourth message after the failure." });
      await delay(300);
      emit?.({ type: "text.completed" });
      await delay(300);
      emit?.({
        type: "step.completed",
        step: 1,
        finish: "stop",
        tokens: { input: 200, output: 80 },
      });
      await delay(1500);

      return {
        sessionId: "ses_fixture",
        finish: "stop",
        role: "assistant",
        text:
          "First message opens the turn." +
          "Second message accumulates across chunks while streaming." +
          "Third message follows the tool." +
          "Fourth message after the failure.",
        raw: { info: { finish: "stop", role: "assistant" }, parts: [] },
      };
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
  // Same shape but with real stage instructions, for fixtures whose
  // decomposition output the tests assert (Issue #68). The Issue #69 sync
  // fixtures reuse it so their stages decompose into deterministic, uniquely
  // titled deliverables.
  const insStageWithInstructions = db.prepare(
    `INSERT INTO workflow_stages (id, workflow_id, name, description, instructions, agent_assignments, conditions, order_index)
     VALUES (?, ?, ?, '', ?, ?, '{}', ?)`,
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

  // 1b. Multi-message history (Issue #63): three logical agent messages, each
  //     closed by `text.completed`, around independent tool entries. The two
  //     deltas of message 1 collapse into ONE entry; the three
  //     `text.completed` markers never render. 15 rows -> 11 entries.
  insWorkflow.run("wf_activity_messages", "Message Boundary Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_msg_main", "wf_activity_messages", "Messages Stage", `["${AGENT_MESSAGES}"]`, 0);
  insExec.run(
    "exec_activity_messages", "wf_activity_messages", "completed", 1, 1,
    NOW - 15 * MINUTE, NOW - 15 * MINUTE + 45_000, NOW - 15 * MINUTE + 45_000, null,
  );
  insExecStage.run("es_msg_0", "exec_activity_messages", 0, "success", `["${AGENT_MESSAGES}"]`, NOW - 15 * MINUTE, NOW - 15 * MINUTE + 45_000, null);

  const tm = NOW - 15 * MINUTE;
  addActivity("exec_activity_messages", 0, "stage.started", tm, { stageName: "Messages Stage", agentId: AGENT_MESSAGES, taskId: "task_msg_0" });
  addActivity("exec_activity_messages", 0, "step.started", tm + 1_000, { step: 1 });
  addActivity("exec_activity_messages", 0, "text.delta", tm + 2_000, { text: "First logical message: analyzing " });
  addActivity("exec_activity_messages", 0, "text.delta", tm + 2_400, { text: "the repository layout." });
  addActivity("exec_activity_messages", 0, "text.completed", tm + 2_600, {});
  addActivity("exec_activity_messages", 0, "tool.started", tm + 3_000, { tool: "read", toolCallId: "call_read_m" });
  addActivity("exec_activity_messages", 0, "tool.completed", tm + 4_200, { tool: "read", toolCallId: "call_read_m", durationMs: 1200 });
  addActivity("exec_activity_messages", 0, "text.delta", tm + 5_000, { text: "Second message after the read tool." });
  addActivity("exec_activity_messages", 0, "text.completed", tm + 5_200, {});
  addActivity("exec_activity_messages", 0, "tool.started", tm + 6_000, { tool: "bash", toolCallId: "call_bash_m" });
  addActivity("exec_activity_messages", 0, "tool.failed", tm + 7_000, { tool: "bash", toolCallId: "call_bash_m" });
  addActivity("exec_activity_messages", 0, "text.delta", tm + 8_000, { text: "Third message after the failed tool." });
  addActivity("exec_activity_messages", 0, "text.completed", tm + 8_200, {});
  addActivity("exec_activity_messages", 0, "status", tm + 9_000, { status: "retry", attempt: 1 });
  addActivity("exec_activity_messages", 0, "stage.completed", tm + 45_000, { stageName: "Messages Stage", agentId: AGENT_MESSAGES, taskId: "task_msg_0", durationMs: 45_000 });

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

  // 5./6./7. Spec-triggered workflows (no executions until the suite runs them).
  insWorkflow.run("wf_activity_live", "Live Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_live", "wf_activity_live", "Live Stage", `["${AGENT_LIVE}"]`, 0);
  insWorkflow.run("wf_activity_fail", "Failing Activity Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_fail", "wf_activity_fail", "Failing Stage", `["${AGENT_FAIL}"]`, 0);
  // Multi-message streaming: agent-messages emits four logical messages
  // around independent tool events (see the AGENT_MESSAGES prompt timeline).
  insWorkflow.run("wf_activity_messages_live", "Message Boundary Live Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_msg_live", "wf_activity_messages_live", "Streaming Stage", `["${AGENT_MESSAGES}"]`, 0);

  // 8. Task lifecycle history (Issue #68): a completed execution whose
  //    persisted feed interleaves task.created / task.transition rows with
  //    agent messages. The task event at +4s closes the open message, so the
  //    two deltas render as two distinct agent messages. 12 rows -> 11
  //    entries (the text.completed marker never renders).
  insWorkflow.run("wf_activity_tasks", "Task Lifecycle Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_tasks_main", "wf_activity_tasks", "Task Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_tasks", "wf_activity_tasks", "completed", 1, 1,
    NOW - 12 * MINUTE, NOW - 12 * MINUTE + 60_000, NOW - 12 * MINUTE + 60_000, null,
  );
  insExecStage.run("es_tasks_0", "exec_activity_tasks", 0, "success", `["${AGENT_LIVE}"]`, NOW - 12 * MINUTE, NOW - 12 * MINUTE + 60_000, null);

  const tl = NOW - 12 * MINUTE;
  addActivity("exec_activity_tasks", 0, "stage.started", tl, { stageName: "Task Stage", agentId: AGENT_LIVE, taskId: "task_lc_anchor" });
  addActivity("exec_activity_tasks", 0, "task.created", tl + 1_000, { taskId: "task_lc_1", title: "Draft the design document", stageName: "Task Stage" });
  addActivity("exec_activity_tasks", 0, "task.created", tl + 1_500, { taskId: "task_lc_2", title: "Write the migration script", stageName: "Task Stage" });
  addActivity("exec_activity_tasks", 0, "task.transition", tl + 2_000, { taskId: "task_lc_1", fromState: "BACKLOG", toState: "READY", stageName: "Task Stage" });
  addActivity("exec_activity_tasks", 0, "text.delta", tl + 3_000, { text: "Reviewing the repository layout before drafting. " });
  addActivity("exec_activity_tasks", 0, "task.transition", tl + 4_000, { taskId: "task_lc_1", fromState: "READY", toState: "IN_PROGRESS", stageName: "Task Stage" });
  addActivity("exec_activity_tasks", 0, "text.delta", tl + 5_000, { text: "Continuing after the task event closed the previous message." });
  addActivity("exec_activity_tasks", 0, "text.completed", tl + 5_500, {});
  addActivity("exec_activity_tasks", 0, "tool.started", tl + 6_000, { tool: "read", toolCallId: "call_read_tasks" });
  addActivity("exec_activity_tasks", 0, "tool.completed", tl + 7_000, { tool: "read", toolCallId: "call_read_tasks", durationMs: 1000 });
  addActivity("exec_activity_tasks", 0, "task.transition", tl + 8_000, { taskId: "task_lc_2", fromState: "BACKLOG", toState: "READY", stageName: "Task Stage" });
  addActivity("exec_activity_tasks", 0, "stage.completed", tl + 60_000, { stageName: "Task Stage", agentId: AGENT_LIVE, taskId: "task_lc_anchor", durationMs: 60_000 });

  // 9. Origin-linked workflow (Issue #68): the Backlog task drawer deep-links
  //    its Workflow Monitor here, and the seeded origin tasks below carry
  //    this execution's metadata (the issue #65 origin shape).
  insWorkflow.run("wf_activity_origin", "Origin Link Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_origin_main", "wf_activity_origin", "Origin Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_origin", "wf_activity_origin", "completed", 1, 1,
    NOW - 11 * MINUTE, NOW - 11 * MINUTE + 30_000, NOW - 11 * MINUTE + 30_000, null,
  );
  insExecStage.run("es_origin_0", "exec_activity_origin", 0, "success", `["${AGENT_LIVE}"]`, NOW - 11 * MINUTE, NOW - 11 * MINUTE + 30_000, null);
  addActivity("exec_activity_origin", 0, "stage.started", NOW - 11 * MINUTE, { stageName: "Origin Stage", agentId: AGENT_LIVE, taskId: "task_origin_anchor" });
  addActivity("exec_activity_origin", 0, "stage.completed", NOW - 11 * MINUTE + 30_000, { stageName: "Origin Stage", agentId: AGENT_LIVE, taskId: "task_origin_anchor", durationMs: 30_000 });

  // 10. Spec-triggered task lifecycle workflow (Issue #68): the real executor
  //     decomposes these markdown instructions into two deliverables and
  //     records the task.created rows over the activity channel.
  insWorkflow.run("wf_activity_tasks_live", "Task Lifecycle Live Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_tasks_live",
    "wf_activity_tasks_live",
    "Task Live Stage",
    "# Draft the plan\nOutline the steps and checkpoints.\n\n## Review the plan\nCheck the outline against the requirements.",
    `["${AGENT_LIVE}"]`,
    0,
  );

  // 11. Live task.created probe target (Issue #68): dedicated completed
  //     execution with a single persisted row, so the control endpoint's live
  //     task.created delivery is deterministic and no other test counts it.
  insWorkflow.run("wf_activity_tasks_probe", "Task Probe Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_tasks_probe", "wf_activity_tasks_probe", "Probe Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_tasks_probe", "wf_activity_tasks_probe", "completed", 1, 1,
    NOW - 9 * MINUTE, NOW - 9 * MINUTE + 10_000, NOW - 9 * MINUTE + 10_000, null,
  );
  insExecStage.run("es_tasks_probe_0", "exec_activity_tasks_probe", 0, "success", `["${AGENT_LIVE}"]`, NOW - 9 * MINUTE, NOW - 9 * MINUTE + 10_000, null);
  addActivity("exec_activity_tasks_probe", 0, "stage.started", NOW - 9 * MINUTE, { stageName: "Probe Stage", agentId: AGENT_LIVE, taskId: "task_probe_anchor" });

  // 12. Live transition workflow (Issue #68): dedicated execution so the live
  //     task.transition test mutates an activity feed no other test counts.
  insWorkflow.run("wf_activity_origin_live", "Origin Live Transition Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStage.run("stg_origin_live", "wf_activity_origin_live", "Live Origin Stage", `["${AGENT_LIVE}"]`, 0);
  insExec.run(
    "exec_activity_origin_live", "wf_activity_origin_live", "completed", 1, 1,
    NOW - 10 * MINUTE, NOW - 10 * MINUTE + 20_000, NOW - 10 * MINUTE + 20_000, null,
  );
  insExecStage.run("es_origin_live_0", "exec_activity_origin_live", 0, "success", `["${AGENT_LIVE}"]`, NOW - 10 * MINUTE, NOW - 10 * MINUTE + 20_000, null);
  addActivity("exec_activity_origin_live", 0, "stage.started", NOW - 10 * MINUTE, { stageName: "Live Origin Stage", agentId: AGENT_LIVE, taskId: "task_origin_live_anchor" });

  // Backlog origin tasks (Issue #68): three tasks with real workflow-origin
  // metadata in two states, one manual task with empty metadata. The board
  // and the task drawer render the origin from execution_metadata alone.
  const insOriginTask = db.prepare(
    `INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, attempts, execution_metadata)
     VALUES (?, ?, '', ?, ?, ?, ?, 0, ?)`,
  );
  const originMetadata = (
    workflowId: string,
    workflowName: string,
    executionId: string,
    stageIndex: number,
    stageName: string,
  ): string =>
    JSON.stringify({
      workflowDeliverable: true,
      workflowExecutionId: executionId,
      workflowId,
      workflowStageIndex: stageIndex,
      workflowName,
      workflowStageName: stageName,
    });
  insOriginTask.run(
    "task_origin_backlog", "Origin task waiting in backlog", "BACKLOG", 100,
    NOW - 9 * MINUTE, NOW - 9 * MINUTE,
    originMetadata("wf_activity_origin", "Origin Link Workflow", "exec_activity_origin", 0, "Origin Stage"),
  );
  insOriginTask.run(
    "task_origin_progress", "Origin task in progress", "IN_PROGRESS", 100,
    NOW - 8 * MINUTE, NOW - 8 * MINUTE,
    originMetadata("wf_activity_origin", "Origin Link Workflow", "exec_activity_origin", 0, "Origin Stage"),
  );
  insOriginTask.run(
    "task_origin_manual", "Manual task without workflow origin", "BACKLOG", 10,
    NOW - 7 * MINUTE, NOW - 7 * MINUTE,
    "{}",
  );
  // Partial origin metadata: execution link and stage index only, no workflow
  // identity. The origin UI must degrade to generic labels, never crash.
  insOriginTask.run(
    "task_origin_partial", "Origin task with partial metadata", "BACKLOG", 50,
    NOW - 6 * MINUTE, NOW - 6 * MINUTE,
    JSON.stringify({
      workflowDeliverable: true,
      workflowExecutionId: "exec_activity_origin",
      workflowStageIndex: 0,
    }),
  );
  insOriginTask.run(
    "task_origin_live", "Origin task for the live transition", "BACKLOG", 100,
    NOW - 6 * MINUTE, NOW - 6 * MINUTE,
    originMetadata("wf_activity_origin_live", "Origin Live Transition Workflow", "exec_activity_origin_live", 0, "Live Origin Stage"),
  );

  // 13. Issue #69 sync fixture: a 2-stage agent-live workflow whose stages
  //    carry real Markdown instructions. The spec triggers one execution; each
  //    stage decomposes into two deterministic BACKLOG deliverables with
  //    unique heading titles, the stage anchors complete through the existing
  //    completion mechanism, and the activity feed records the two stages'
  //    started/completed entries in strict sequential order.
  insWorkflow.run("wf_activity_sync", "Sync Scenario Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_sync_plan",
    "wf_activity_sync",
    "Sync Plan",
    "# Sync scenario planning\nDraft the backlog deliverables for the sync workflow.\n\n## Sync scenario migration\nAdd the migration that prepares the workflow tasks.",
    `["${AGENT_LIVE}"]`,
    0,
  );
  insStageWithInstructions.run(
    "stg_sync_build",
    "wf_activity_sync",
    "Sync Build",
    "# Sync scenario build\nCompile the artifacts produced by the planning stage.\n\n## Sync scenario verification\nRun the verification checks on the built artifact.",
    `["${AGENT_LIVE}"]`,
    1,
  );

  // 14. Issue #69 sequential-ordering fixture: a second sync workflow with its
  //    own stage names so its deliverable titles never collide with the
  //    decomposition fixture above. The dedicated workflow guarantees the
  //    Monitor dialog (which shows the latest execution of the workflow) can
  //    only ever display the execution this scenario triggered.
  insWorkflow.run("wf_activity_sync_seq", "Sequential Scenario Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_seq_draft",
    "wf_activity_sync_seq",
    "Seq Draft",
    "# Seq draft heading\nFirst planning unit for the sequential scenario.\n\n## Seq draft follow-up\nSecond planning unit for the sequential scenario.",
    `["${AGENT_LIVE}"]`,
    0,
  );
  insStageWithInstructions.run(
    "stg_seq_verify",
    "wf_activity_sync_seq",
    "Seq Verify",
    "# Seq verify heading\nFirst verification unit for the sequential scenario.\n\n## Seq verify follow-up\nSecond verification unit for the sequential scenario.",
    `["${AGENT_LIVE}"]`,
    1,
  );

  // 15. Issue #69 failure fixture: a 1-stage agent-fail workflow carrying
  //    real Markdown instructions. The spec triggers one execution; the
  //    stage fails for real, the lifecycle sync blocks its deliverables with
  //    the reason, and the retry rewinds them. Unique titles keep it isolated.
  insWorkflow.run("wf_activity_sync_fail", "Sync Fail Scenario Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_sync_fail",
    "wf_activity_sync_fail",
    "Sync Fail",
    "# Sync fail unit one\nFirst deliverable that the failing stage blocks.\n\n## Sync fail unit two\nSecond deliverable that the failing stage blocks.",
    `["${AGENT_FAIL}"]`,
    0,
  );

  // 16. Issue #75 hierarchy fixture: instructions enumerate three top-level
  //    numbered deliverables with nested requirement bullets and surrounding
  //    prose. The spec triggers one execution; exactly three tasks are
  //    created — one per numbered deliverable — and they stay BACKLOG after
  //    the stage completes (stage completion never completes deliverables).
  insWorkflow.run("wf_sync_hierarchy", "Hierarchy Scenario Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_sync_hierarchy",
    "wf_sync_hierarchy",
    "Hierarchy Stage",
    "Analyze the project and prepare the following deliverables.\n\n1. **Project Structure Analysis**\n   - Identify the main modules.\n   - Map important dependencies.\n2. **Quality Baseline**\n   - Run the test suite.\n   - Record existing warnings.\n3. **Architecture Assessment**\n   - Identify architectural risks.\n   - Document improvement opportunities.\n\nRequirements:\n- Keep each deliverable independently actionable.",
    `["${AGENT_LIVE}"]`,
    0,
  );

  // 17. Issue #75 dedicated hierarchy workflow for the lifecycle scenario:
  //     same hierarchical instructions, own workflow identity, so the
  //     lifecycle-via-task-API test never shares an execution with the
  //     decomposition test under parallel workers.
  insWorkflow.run("wf_sync_hierarchy_exec", "Hierarchy Execution Workflow", NOW - 30 * MINUTE, NOW - 30 * MINUTE);
  insStageWithInstructions.run(
    "stg_sync_hierarchy_exec",
    "wf_sync_hierarchy_exec",
    "Hierarchy Exec Stage",
    "Analyze the project and prepare the following deliverables.\n\n1. **Project Structure Analysis**\n   - Identify the main modules.\n   - Map important dependencies.\n2. **Quality Baseline**\n   - Run the test suite.\n   - Record existing warnings.\n3. **Architecture Assessment**\n   - Identify architectural risks.\n   - Document improvement opportunities.\n\nRequirements:\n- Keep each deliverable independently actionable.",
    `["${AGENT_LIVE}"]`,
    0,
  );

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
 *
 * POST /__task-event?executionId=… publishes one valid `task.created`
 * envelope (Issue #68) so the live task lifecycle delivery can be tested
 * deterministically; it writes nothing to the database.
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
    if (req.method === "POST" && url.pathname === "/__task-event") {
      // Issue #68: one VALID task.created envelope on the real bus, shaped
      // exactly like a persisted activity row. The suite subscribes first, so
      // the live task.created delivery is deterministic without racing a real
      // execution's decomposition. Nothing is written to the database.
      const executionId = url.searchParams.get("executionId") ?? "";
      const now = Date.now();
      eventBus.publish({
        id: `task_event_${now}`,
        timestamp: now,
        eventType: "workflow.activity",
        aggregateType: "workflow_execution",
        aggregateId: executionId,
        schemaVersion: 1 as const,
        payload: {
          activityId: `act_task_event_${now}`,
          executionId,
          stageIndex: 0,
          kind: "task.created",
          at: now,
          sequence: now,
          taskId: "task_probe_live",
          title: "Probe deliverable streamed live",
          stageName: "Origin Stage",
        },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ published: 1, executionId }));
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
