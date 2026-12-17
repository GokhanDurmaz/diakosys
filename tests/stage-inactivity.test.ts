/**
 * Progress-aware stage timeout tests (Issue #61).
 *
 * The contract pinned down here:
 * - Elapsed total duration alone never fails a stage. A stage that keeps
 *   producing meaningful progress may run as long as it needs — these tests
 *   advance simulated time far beyond the 480s default window.
 * - A stage fails only when no meaningful progress is observed for the
 *   configured window. Heartbeats, repeated identical deltas, and duplicate
 *   lifecycle events do not count as progress.
 * - Long-running tools are not misclassified as stalls.
 * - Inactivity timeouts stay distinguishable from provider failures, and
 *   cancellation/ownership-loss handling is preserved.
 *
 * Everything is deterministic: a controllable fake adapter plus mocked timers
 * and clock. There are no real waits anywhere in this file.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "../src/sql-row.ts";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { TaskStore } from "../src/store.ts";
import { executeNext } from "../src/runner.ts";
import {
  createWorkflowsTable,
  createExecutionTables,
  createWorkflow,
  createExecution,
  cancelExecution,
} from "../src/workflow.ts";
import type { Workflow } from "../src/workflow.ts";
import {
  executeWorkflowStage,
  resolveStageInactivityTimeoutMs,
  DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS,
  STAGE_INACTIVITY_TIMEOUT_ENV,
} from "../src/workflow-execution.ts";
import { EXECUTION_LEASE_TTL_MS } from "../src/execution-lease.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";
import type {
  AgentDescriptor,
  OpenCodeAdapter,
  OpenCodeAdapterOptions,
  OpenCodeActivity,
  OpenCodePromptResult,
} from "../src/opencode.ts";
import { coordinatorAuth, getStubAgent, listStubAgents, restoreEnv } from "./helpers.ts";

/** Structural view of the mocked timer controller (tick advances virtual time). */
interface TimerController {
  tick(ms: number): void;
}

/** Yield to microtasks so promise handlers scheduled by a tick can run. */
async function yieldMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function makePromptResult(text: string, sessionId: string): OpenCodePromptResult {
  return {
    sessionId,
    finish: "stop",
    role: "assistant",
    text,
    raw: { info: { finish: "stop", role: "assistant" }, parts: [{ type: "text", text }] },
  };
}

/**
 * Adapter whose prompt is driven entirely by the test: events are emitted and
 * the prompt is finished or failed on demand. Counts prompt submissions and
 * abort attempts so tests can prove single submission and orphan cleanup.
 */
class ControllableAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions = { projectDirectory: "", model: "" };
  readonly calls: { title: string; description: string }[] = [];
  readonly aborted: (string | undefined)[] = [];
  readonly sessionId = "ses_controllable";
  private onActivity: ((activity: OpenCodeActivity) => void) | undefined;
  private resolvePrompt: ((result: OpenCodePromptResult) => void) | undefined;
  private rejectPrompt: ((error: Error) => void) | undefined;

  probe(): Promise<string> {
    return Promise.resolve("mock:controllable");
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

  prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    this.calls.push({ title: input.title, description: input.description });
    this.onActivity = input.onActivity;
    return new Promise<OpenCodePromptResult>((resolve, reject) => {
      this.resolvePrompt = resolve;
      this.rejectPrompt = reject;
    });
  }

  /** Emit one activity event into the runner's onActivity channel. */
  emit(activity: OpenCodeActivity): void {
    this.onActivity?.(activity);
  }

  /** Resolve the in-flight prompt with a successful result. */
  finish(text: string): void {
    this.resolvePrompt?.(makePromptResult(text, this.sessionId));
  }

  /** Reject the in-flight prompt like a provider failure would. */
  fail(error: Error): void {
    this.rejectPrompt?.(error);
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

/**
 * Adapter that rejects the in-flight prompt when aborted, like real providers
 * do when a session is cancelled. Pins that the runner reports the canonical
 * inactivity reason rather than the adapter's incidental abort rejection.
 */
class AbortRejectingAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions = { projectDirectory: "", model: "" };
  readonly calls: { title: string; description: string }[] = [];
  readonly aborted: (string | undefined)[] = [];
  readonly sessionId = "ses_abort_rejecting";
  private rejectPrompt: ((error: Error) => void) | undefined;

  probe(): Promise<string> {
    return Promise.resolve("mock:controllable");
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

  prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
    tools?: Record<string, boolean>;
    onActivity?: (activity: OpenCodeActivity) => void;
  }): Promise<OpenCodePromptResult> {
    this.calls.push({ title: input.title, description: input.description });
    return new Promise<OpenCodePromptResult>((_resolve, reject) => {
      this.rejectPrompt = reject;
    });
  }

  abort(sessionId?: string): Promise<void> {
    this.aborted.push(sessionId);
    this.rejectPrompt?.(new Error("session aborted by provider"));
    return Promise.resolve();
  }

  activeSessionId(): string | undefined {
    return this.sessionId;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

// ——— runner-level harness ————————————————————————————————————————————————

interface RunnerHarness {
  db: DatabaseSync;
  store: TaskStore;
  close(): void;
}

function setupRunner(): RunnerHarness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-inactivity-run-"));
  const dbPath = path.join(dir, "tasks.db");
  const db = openDatabase(dbPath);
  return {
    db,
    store: new TaskStore(db),
    close: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Put one task into READY so executeNext can claim it. */
function readyTask(store: TaskStore): void {
  const task = store.addTask({ title: "stage-like task" });
  store.transition(task.id, "BACKLOG");
  store.transition(task.id, "READY");
}

// ——— stage-level harness ————————————————————————————————————————————————

interface StageHarness {
  db: DatabaseSync;
  store: TaskStore;
  coordinator: CoordinatorAuthority;
  close(): void;
}

function setupStage(): StageHarness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-inactivity-stage-"));
  const dbPath = path.join(dir, "workflow.db");
  const db = openDatabase(dbPath);
  createWorkflowsTable(db);
  createExecutionTables(db);
  return {
    db,
    store: new TaskStore(db),
    coordinator: coordinatorAuth(db),
    close: () => {
      closeDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWorkflow(
  db: DatabaseSync,
  opts: { id: string; name: string; stages: { id: string; name: string; instructions?: string }[] },
): Workflow {
  return createWorkflow(db, {
    id: opts.id,
    name: opts.name,
    description: "",
    stages: opts.stages.map((s, index) => ({
      id: s.id,
      name: s.name,
      description: "",
      instructions: s.instructions ?? `run ${s.name}`,
      agentAssignments: ["agent-a"],
      order: index,
    })),
  });
}

/** Execution row, or a clear failure when the row is missing. */
function executionRow(db: DatabaseSync, executionId: string): SqlRow {
  const row = db.prepare(`SELECT * FROM workflow_executions WHERE id = ?`).get(executionId) as
    | SqlRow
    | undefined;
  if (!row) throw new Error(`execution ${executionId} is missing from workflow_executions`);
  return row;
}

/** Latest persisted stage row for one execution/stage pair. */
function latestStageRow(db: DatabaseSync, executionId: string, stageIndex: number): SqlRow {
  const row = db
    .prepare(
      `SELECT * FROM execution_stages WHERE execution_id = ? AND stage_index = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(executionId, stageIndex) as SqlRow | undefined;
  if (!row) throw new Error(`stage row ${executionId}/${stageIndex} is missing`);
  return row;
}

// ——— runner level: elapsed duration vs inactivity —————————————————————————

void test("runner: elapsed duration beyond the 480s window never fails a progressing prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      // No heartbeat runs here, so the lease must outlive the whole run: the
      // finish is submitted at 540s but settles on the next driven tick (600s).
      taskLeaseTtlMs: 900_000,
      noHeartbeat: true,
      // The production default window: 8 minutes.
      inactivityTimeoutMs: DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // 9 minutes of steady progress (a delta every 60s), finishing at 540s:
    // far past the 480s window, but never silent for a full window.
    for (let i = 0; i < 12 && !settled; i++) {
      tm.tick(60_000);
      adapter.emit({ type: "text.delta", text: `progress ${i}` });
      await yieldMicrotasks();
      if (i === 8) adapter.finish("done after 540s of steady progress");
    }
    assert.ok(settled, "the progressing prompt did not settle");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "VERIFYING");
    assert.equal(outcome.output, "done after 540s of steady progress");
    assert.equal(adapter.calls.length, 1);
    assert.deepEqual(adapter.aborted, [], "a healthy progressing prompt is never aborted");
  } finally {
    s.close();
  }
});

void test("runner: pure silence beyond the window fails in-band, aborts, and records no verdict", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    for (let i = 0; i < 10 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    assert.ok(settled, "the silent prompt did not fail within the driven window");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    assert.match(
      outcome.output,
      /prompt inactivity timeout: no meaningful progress for 5000ms \(no meaningful progress observed since the prompt started\)/,
    );

    // The session is aborted so no orphaned work continues past the timeout.
    await yieldMicrotasks();
    assert.deepEqual(adapter.aborted, ["ses_controllable"]);
    // Inactivity never resubmits: exactly one prompt submission happened.
    assert.equal(adapter.calls.length, 1);

    // No verdict is recorded for inactivity: the task row stays leased
    // IN_PROGRESS and the supervisor's recovery pass owns it (contrast with
    // the provider-failure test below, where a verdict moves it to FAILED).
    const taskRow = s.db.prepare("SELECT status FROM tasks WHERE id = ?").get(outcome.task.id);
    assert.equal(String(taskRow?.status), "IN_PROGRESS");
  } finally {
    s.close();
  }
});

void test("runner: an adapter that rejects on abort still reports the inactivity reason", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new AbortRejectingAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    for (let i = 0; i < 10 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    assert.ok(settled, "the silent prompt did not fail within the driven window");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    // The abort rejection lands in the race before the watchdog rejects (the
    // abort runs inside onExpire); the runner must still report the canonical
    // inactivity reason so it stays distinguishable from provider failures.
    assert.match(outcome.output, /prompt inactivity timeout: no meaningful progress for 5000ms/);
    assert.doesNotMatch(outcome.output, /session aborted by provider/);

    // The session is aborted so no orphaned work continues past the timeout.
    await yieldMicrotasks();
    assert.deepEqual(adapter.aborted, ["ses_abort_rejecting"]);
    // Inactivity never resubmits: exactly one prompt submission happened.
    assert.equal(adapter.calls.length, 1);

    // No verdict is recorded: the task row stays leased IN_PROGRESS.
    const taskRow = s.db.prepare("SELECT status FROM tasks WHERE id = ?").get(outcome.task.id);
    assert.equal(String(taskRow?.status), "IN_PROGRESS");
  } finally {
    s.close();
  }
});

void test("runner: heartbeats without attempt progression do not count as progress", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // Eight heartbeats across 8s: an open connection is not progress.
    for (let i = 0; i < 8 && !settled; i++) {
      tm.tick(1_000);
      adapter.emit({ type: "status", status: "thinking" });
      await yieldMicrotasks();
    }
    assert.ok(settled, "heartbeats must not keep a stalled prompt alive");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    assert.match(outcome.output, /prompt inactivity timeout/);
  } finally {
    s.close();
  }
});

void test("runner: repeated identical deltas do not count as progress", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // One real delta anchors the window; every repeat is ignored.
    adapter.emit({ type: "text.delta", text: "identical" });
    for (let i = 0; i < 8 && !settled; i++) {
      tm.tick(1_000);
      adapter.emit({ type: "text.delta", text: "identical" });
      await yieldMicrotasks();
    }
    assert.ok(settled, "repeated identical deltas must not keep a stalled prompt alive");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    assert.match(outcome.output, /prompt inactivity timeout/);
  } finally {
    s.close();
  }
});

void test("runner: step advancement keeps a long-running stage alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // 32s total (far past the 5s window) with a new step every 4s.
    for (let i = 0; i < 10 && !settled; i++) {
      tm.tick(4_000);
      adapter.emit({ type: "step.started", step: i + 1 });
      await yieldMicrotasks();
      if (i === 7) adapter.finish("done after 32s of step advancement");
    }
    assert.ok(settled, "step advancement must keep the stage alive");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "VERIFYING");
    assert.equal(outcome.output, "done after 32s of step advancement");
  } finally {
    s.close();
  }
});

void test("runner: a long-running tool is not misclassified as a stall", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    adapter.emit({ type: "tool.started", tool: "bash", toolCallId: "c1" });
    // 30s of silence with the tool still running (6x the window): the tool is
    // work, not a stall, so expiry must be deferred the whole time.
    for (let i = 0; i < 30 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    assert.equal(settled, false, "an in-flight tool must defer expiry indefinitely");

    adapter.emit({ type: "tool.completed", tool: "bash", toolCallId: "c1" });
    adapter.finish("done after a 30s tool run");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "VERIFYING");
    assert.equal(outcome.output, "done after a 30s tool run");
  } finally {
    s.close();
  }
});

void test("runner: the inactivity window resumes after a tool terminal event", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    let settled = false;
    const startMs = Date.now();
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // Tool runs for 4s, then fails: the terminal event counts and re-arms the
    // window, so expiry lands exactly 5s after it (9s from the start).
    adapter.emit({ type: "tool.started", tool: "bash", toolCallId: "c1" });
    for (let i = 0; i < 4 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    adapter.emit({ type: "tool.failed", tool: "bash", toolCallId: "c1" });
    for (let i = 0; i < 8 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    assert.ok(settled, "the prompt must fail after the window following the tool failure");
    const settledAt = Date.now();
    assert.equal(settledAt - startMs, 9_000, "expiry is measured from the tool terminal event");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    assert.match(outcome.output, /prompt inactivity timeout/);
  } finally {
    s.close();
  }
});

void test("runner: a prompt completing before the window is never failed by a late expiry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    });

    tm.tick(2_000);
    adapter.finish("completed early");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "VERIFYING");
    assert.equal(outcome.output, "completed early");

    // Advance far past the original window: the stopped watchdog stays quiet.
    tm.tick(30_000);
    await yieldMicrotasks();
    assert.deepEqual(adapter.aborted, [], "a completed prompt must never be aborted late");
  } finally {
    s.close();
  }
});

void test("runner: inactivityTimeoutMs 0 disables enforcement entirely", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      // The lease must outlive the 10-minute silent window: no heartbeat here.
      taskLeaseTtlMs: 900_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 0,
    });

    // 10 minutes of total silence: with enforcement disabled, nothing fails.
    tm.tick(600_000);
    adapter.finish("still alive after long silence");
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "VERIFYING");
    assert.equal(adapter.calls.length, 1);
    assert.deepEqual(adapter.aborted, []);
  } finally {
    s.close();
  }
});

void test("runner: provider failures are distinguishable from inactivity timeouts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const s = setupRunner();
  try {
    readyTask(s.store);
    const adapter = new ControllableAdapter();
    const tracked = executeNext(s.db, s.store, adapter, {
      directory: "/tmp/project",
      coordinator: coordinatorAuth(s.db),
      taskLeaseTtlMs: 120_000,
      noHeartbeat: true,
      inactivityTimeoutMs: 5_000,
    });

    adapter.fail(new Error("provider connection refused"));
    const outcome = await tracked;
    assert.ok(outcome !== undefined);
    assert.equal(outcome.state, "FAILED");
    assert.equal(outcome.output, "provider connection refused");
    assert.doesNotMatch(outcome.output, /inactivity/, "a provider failure must not look like inactivity");

    // Provider failures DO record a verdict: the task row moves to FAILED,
    // unlike the inactivity path which leaves it leased for recovery.
    const taskRow = s.db.prepare("SELECT status FROM tasks WHERE id = ?").get(outcome.task.id);
    assert.equal(String(taskRow?.status), "FAILED");
    assert.deepEqual(adapter.aborted, [], "a provider failure is not an inactivity abort");
  } finally {
    s.close();
  }
});

// ——— stage level: configuration and observable outcomes ———————————————————

void test("stage config: the inactivity env var resolves leniently to the 480s default", () => {
  const saved = { [STAGE_INACTIVITY_TIMEOUT_ENV]: process.env[STAGE_INACTIVITY_TIMEOUT_ENV] };
  try {
    delete process.env[STAGE_INACTIVITY_TIMEOUT_ENV];
    assert.equal(DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS, 480_000);
    assert.equal(resolveStageInactivityTimeoutMs(), DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS);

    process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "";
    assert.equal(resolveStageInactivityTimeoutMs(), DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS);

    process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "not-a-number";
    assert.equal(resolveStageInactivityTimeoutMs(), DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS);

    process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "-1";
    assert.equal(resolveStageInactivityTimeoutMs(), DEFAULT_STAGE_INACTIVITY_TIMEOUT_MS);

    process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "0";
    assert.equal(resolveStageInactivityTimeoutMs(), 0, "zero disables enforcement");

    process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "2500";
    assert.equal(resolveStageInactivityTimeoutMs(), 2500);
  } finally {
    restoreEnv(saved);
  }
});

void test("stage: silence beyond the configured window fails the stage and the execution", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const saved = { [STAGE_INACTIVITY_TIMEOUT_ENV]: process.env[STAGE_INACTIVITY_TIMEOUT_ENV] };
  process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "5000";
  const h = setupStage();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_silent",
      name: "Silent",
      stages: [{ id: "st_silent", name: "Work", instructions: "work" }],
    });
    const execution = createExecution(h.db, workflow);
    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeWorkflowStage(
      h.db, h.store, adapter, execution.id, 0, workflow, h.coordinator,
    ).then((result) => {
      settled = true;
      return result;
    });

    for (let i = 0; i < 10 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    assert.ok(settled, "the silent stage did not fail within the driven window");
    const result = await tracked;
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /prompt inactivity timeout: no meaningful progress for 5000ms/);

    // Observable stage status: the stage row is failed with the inactivity reason.
    const stageRow = latestStageRow(h.db, execution.id, 0);
    assert.equal(String(stageRow.status), "failed");
    assert.match(String(stageRow.error), /prompt inactivity timeout/);

    // The execution is failed and its lease/owner released (not orphaned).
    const exec = executionRow(h.db, execution.id);
    assert.equal(String(exec.status), "failed");
    assert.match(String(exec.error), /prompt inactivity timeout/);
    assert.equal(exec.executor_owner, null);
    assert.equal(Number(exec.executor_lease_expires_at), 0);

    // Exactly one prompt submission, and the session was aborted.
    assert.equal(adapter.calls.length, 1);
    await yieldMicrotasks();
    assert.deepEqual(adapter.aborted, ["ses_controllable"]);

    // No verdict recorded: the stage task stays leased IN_PROGRESS for recovery.
    const taskRow = h.db.prepare("SELECT status FROM tasks WHERE id = ?").get(result.taskId ?? "");
    assert.equal(String(taskRow?.status), "IN_PROGRESS");
  } finally {
    restoreEnv(saved);
    h.close();
  }
});

void test("stage: DIAKOSYS_STAGE_INACTIVITY_TIMEOUT_MS=0 disables the inactivity window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const saved = { [STAGE_INACTIVITY_TIMEOUT_ENV]: process.env[STAGE_INACTIVITY_TIMEOUT_ENV] };
  process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "0";
  const h = setupStage();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_disabled",
      name: "Disabled",
      stages: [{ id: "st_disabled", name: "Work", instructions: "work" }],
    });
    const execution = createExecution(h.db, workflow);
    const adapter = new ControllableAdapter();
    const tracked = executeWorkflowStage(
      h.db, h.store, adapter, execution.id, 0, workflow, h.coordinator,
    );

    // The stage awaits the readiness probe before claiming, so yield first:
    // the claim and its lock/lease guards must land at t≈0, not at t=600s.
    tm.tick(1_000);
    await yieldMicrotasks();

    // 10 minutes of total silence: enforcement disabled means nothing fails.
    // Step in 100s chunks (the task-lease heartbeat period): a single 600s
    // mock tick collapses every pending timer to the end of the window, so
    // the heartbeat would fire once — after the lease already expired — and
    // abort the stage. Stepped ticks renew the lease every 100s as in
    // production (real timers).
    for (let i = 0; i < 6; i++) {
      tm.tick(100_000);
    }
    adapter.finish("late but alive");
    const result = await tracked;
    assert.equal(result.success, true);
    assert.equal(result.output, "late but alive");

    const stageRow = latestStageRow(h.db, execution.id, 0);
    assert.equal(String(stageRow.status), "success");
    const exec = executionRow(h.db, execution.id);
    assert.equal(String(exec.status), "running");
    assert.equal(Number(exec.current_stage), 1);
    assert.equal(adapter.calls.length, 1);
    assert.deepEqual(adapter.aborted, []);
  } finally {
    restoreEnv(saved);
    h.close();
  }
});

// ——— execution lease: renewal while progressing, silence on cancel ————————

/** Stamp an execution as leased by `owner`/`generation`, as the executor does. */
function stampExecutionLease(
  db: DatabaseSync,
  executionId: string,
  owner: string,
  generation: number,
): void {
  const now = Date.now();
  db.prepare(
    `UPDATE workflow_executions
     SET executor_owner = ?, exec_gen = ?, executor_lease_expires_at = ?
     WHERE id = ?`,
  ).run(owner, generation, now + EXECUTION_LEASE_TTL_MS, executionId);
}

void test("stage: a progressing stage renews the execution lease past its TTL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const saved = { [STAGE_INACTIVITY_TIMEOUT_ENV]: process.env[STAGE_INACTIVITY_TIMEOUT_ENV] };
  // 90s window: progress every 60s keeps both the inactivity window and the
  // 60s lease-renewal check alive.
  process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "90000";
  const h = setupStage();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_lease",
      name: "Lease",
      stages: [{ id: "st_lease", name: "Work", instructions: "work" }],
    });
    const execution = createExecution(h.db, workflow);
    const owner = "lease-owner";
    const generation = 3;
    stampExecutionLease(h.db, execution.id, owner, generation);
    const t0 = Date.now();

    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeWorkflowStage(
      h.db, h.store, adapter, execution.id, 0, workflow, h.coordinator, undefined,
      { owner, generation, ttlMs: EXECUTION_LEASE_TTL_MS },
    ).then((result) => {
      settled = true;
      return result;
    });

    // 13 minutes of steady progress: far past the 10-minute lease TTL. The
    // stage starts after the first tick (readiness probe), so progress paces
    // at 60s intervals from there.
    for (let i = 0; i < 26 && !settled; i++) {
      tm.tick(60_000);
      adapter.emit({ type: "text.delta", text: `progress ${i}` });
      await yieldMicrotasks();
      if (i === 12) adapter.finish("done past the lease TTL");
    }
    assert.ok(settled, "the progressing stage did not settle");
    const result = await tracked;
    assert.equal(result.success, true);
    assert.equal(result.output, "done past the lease TTL");

    const exec = executionRow(h.db, execution.id);
    assert.equal(String(exec.status), "running");
    assert.equal(Number(exec.current_stage), 1);
    // The lease was renewed while the stage progressed: it is still in the
    // future, which is impossible without renewal (the original lease expired
    // 3 minutes before the stage finished).
    assert.equal(String(exec.executor_owner), owner);
    assert.ok(
      Number(exec.executor_lease_expires_at) > t0 + EXECUTION_LEASE_TTL_MS,
      `lease must be renewed past the original TTL, got ${String(exec.executor_lease_expires_at)}`,
    );
    assert.equal(adapter.calls.length, 1);
    assert.deepEqual(adapter.aborted, []);
  } finally {
    restoreEnv(saved);
    h.close();
  }
});

void test("stage: cancellation stops lease renewal and a late finish cannot fight it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const tm: TimerController = t.mock.timers;
  const saved = { [STAGE_INACTIVITY_TIMEOUT_ENV]: process.env[STAGE_INACTIVITY_TIMEOUT_ENV] };
  // 90s window keeps the inactivity watchdog quiet while the 60s renewal
  // interval fires and observes the lost ownership.
  process.env[STAGE_INACTIVITY_TIMEOUT_ENV] = "90000";
  const h = setupStage();
  try {
    const workflow = makeWorkflow(h.db, {
      id: "wf_cancel",
      name: "Cancel",
      stages: [{ id: "st_cancel", name: "Work", instructions: "work" }],
    });
    const execution = createExecution(h.db, workflow);
    const owner = "lease-owner";
    const generation = 2;
    stampExecutionLease(h.db, execution.id, owner, generation);

    const adapter = new ControllableAdapter();
    let settled = false;
    const tracked = executeWorkflowStage(
      h.db, h.store, adapter, execution.id, 0, workflow, h.coordinator, undefined,
      { owner, generation, ttlMs: EXECUTION_LEASE_TTL_MS },
    ).then((result) => {
      settled = true;
      return result;
    });

    // Start the stage (readiness probe resolves on the first yield) and keep
    // fresh progress until just before the first renewal at +60s.
    tm.tick(1_000);
    await yieldMicrotasks();
    for (let i = 0; i < 58 && !settled; i++) {
      tm.tick(1_000);
      adapter.emit({ type: "text.delta", text: `progress ${i}` });
      await yieldMicrotasks();
    }
    // Cancel while the stage is still alive: the next renewal sees the lost
    // ownership and stops renewing instead of fighting the cancellation.
    assert.equal(cancelExecution(h.db, execution.id), true);
    tm.tick(2_000);
    await yieldMicrotasks();

    // The renewal interval is gone; run past every possible renewal point.
    for (let i = 0; i < 60 && !settled; i++) {
      tm.tick(1_000);
      await yieldMicrotasks();
    }
    // A late finish: the stage outcome is persisted, but the cancelled
    // execution status is never overwritten.
    adapter.finish("late output after cancel");
    const result = await tracked;
    assert.equal(result.success, true);

    const exec = executionRow(h.db, execution.id);
    assert.equal(String(exec.status), "cancelled", "a cancelled execution stays cancelled");
    assert.equal(exec.executor_owner, null);
    assert.equal(Number(exec.executor_lease_expires_at), 0, "no renewal may resurrect the lease");
    const stageRow = latestStageRow(h.db, execution.id, 0);
    assert.equal(String(stageRow.status), "success", "the stage outcome itself is still recorded");
    assert.equal(adapter.calls.length, 1);
  } finally {
    restoreEnv(saved);
    h.close();
  }
});