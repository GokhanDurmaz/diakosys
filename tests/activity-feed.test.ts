/**
 * Workflow Monitor activity-feed display logic tests (Issue #63).
 *
 * frontend/src/pages/activity-feed.ts is pure (no DOM/React), so the backend
 * test runner imports it directly with explicit .ts extensions — the same
 * convention as tests/events-query.test.ts. These tests pin the semantic
 * separation rules: one logical agent message per entry, message boundaries
 * at text.completed and at any execution event, execution events never
 * merged into agent text, stable chronology, id-based dedup, and rejection
 * of malformed payloads. The task lifecycle kinds of issue #68 (task.created
 * / task.transition) are covered at the end: distinct entries, raw state
 * names, outcome tones, and whitelist parsing.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ACTIVITY_ROWS,
  MAX_RENDERED_ENTRIES,
  buildFeedEntries,
  describeActivity,
  formatTimestamp,
  isActivityKind,
  isExecutionRunning,
  mergeActivities,
  parseLiveActivity,
  parsePersistedActivity,
} from "../frontend/src/pages/activity-feed.ts";
import type {
  WorkflowActivity,
  WorkflowActivityKind,
  WorkflowActivityPayload,
} from "../frontend/src/api/types.ts";

function activity(
  id: string,
  kind: WorkflowActivityKind,
  timestamp: number,
  payload: WorkflowActivityPayload = {},
  stageIndex = 0,
  sequence?: number,
): WorkflowActivity {
  return { id, executionId: "exec_test", stageIndex, kind, timestamp, sequence, payload };
}

void test("activity feed: consecutive deltas of one logical message collapse into ONE entry", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, { text: "Hello " }),
    activity("a2", "text.delta", 1_200, { text: "world" }),
    activity("a3", "text.delta", 1_400, { text: "!" }),
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.category, "message");
  assert.equal(entries[0]?.title, "Agent Message");
  assert.equal(entries[0]?.text, "Hello world!");
  assert.equal(entries[0]?.sourceRows.length, 3);
  assert.equal(entries[0]?.timestamp, 1_000);
  assert.equal(entries[0]?.lastTimestamp, 1_400);
});

void test("activity feed: text.completed closes the message; later deltas open a NEW entry", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, { text: "First message." }),
    activity("a2", "text.completed", 1_100, {}),
    activity("a3", "text.delta", 2_000, { text: "Second message." }),
    activity("a4", "text.completed", 2_100, {}),
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.text, "First message.");
  assert.equal(entries[1]?.text, "Second message.");
  assert.equal(entries[1]?.id, "a3");
  // text.completed never renders as a standalone row.
  assert.equal(entries.some((e) => e.sourceRows.some((r) => r.kind === "text.completed")), false);
});

void test("activity feed: no indefinite merging across many message lifecycles", () => {
  const rows: WorkflowActivity[] = [];
  for (let i = 0; i < 5; i += 1) {
    rows.push(activity(`d${i}`, "text.delta", 1_000 + i * 100, { text: `Message ${i}. ` }));
    rows.push(activity(`c${i}`, "text.completed", 1_050 + i * 100, {}));
  }
  const entries = buildFeedEntries(rows);
  assert.equal(entries.length, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(entries[i]?.text, `Message ${i}. `);
    assert.equal(entries[i]?.sourceRows.length, 1);
  }
});

void test("activity feed: a tool between two messages stays between them; text is never merged across it", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, { text: "Before the tool. " }),
    activity("a2", "text.delta", 1_100, { text: "Same message." }),
    activity("t1", "tool.started", 2_000, { tool: "read", toolCallId: "call_1" }),
    activity("t2", "tool.completed", 2_500, { tool: "read", toolCallId: "call_1", durationMs: 500 }),
    activity("a3", "text.delta", 3_000, { text: "After the tool." }),
  ]);
  assert.equal(entries.length, 4);
  assert.equal(entries[0]?.category, "message");
  assert.equal(entries[0]?.text, "Before the tool. Same message.");
  assert.equal(entries[1]?.category, "tool");
  assert.equal(entries[1]?.title, "Running tool: read");
  assert.equal(entries[2]?.category, "tool");
  assert.equal(entries[2]?.title, "Tool completed: read");
  assert.equal(entries[3]?.category, "message");
  // The execution event closed the open message even without text.completed.
  assert.equal(entries[3]?.text, "After the tool.");
  assert.equal(entries[3]?.id, "a3");
});

void test("activity feed: deltas of a different stage never merge into the open message", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, { text: "Stage 0 text." }, 0),
    activity("a2", "text.delta", 1_500, { text: "Stage 1 text." }, 1),
  ]);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.stageIndex, 0);
  assert.equal(entries[1]?.stageIndex, 1);
});

void test("activity feed: empty and malformed deltas are skipped without creating entries", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, {}),
    activity("a2", "text.delta", 1_100, { text: "" }),
    activity("a3", "text.delta", 1_200, { text: "Real text." }),
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.text, "Real text.");
  assert.equal(entries[0]?.id, "a3");
});

void test("activity feed: execution events keep their own entries with names, statuses and tones", () => {
  const entries = buildFeedEntries([
    activity("s1", "stage.started", 100, { stageName: "Main", agentId: "agent-x" }),
    activity("p1", "step.started", 200, { step: 1 }),
    activity("t1", "tool.failed", 300, { tool: "bash", toolCallId: "call_b" }),
    activity("r1", "status", 400, { status: "retry", attempt: 2 }),
    activity("e1", "stage.failed", 500, { stageName: "Main", error: "boom" }),
    activity("c1", "step.completed", 600, { step: 1, finish: "stop", tokens: { input: 10, output: 5 } }),
    activity("d1", "stage.completed", 700, { stageName: "Main", durationMs: 61_000 }),
  ]);
  assert.equal(entries.length, 7);
  assert.deepEqual(
    entries.map((e) => e.category),
    ["stage", "step", "tool", "status", "stage", "step", "stage"],
  );
  assert.equal(entries[0]?.title, "Stage started — Main");
  assert.equal(entries[0]?.detail, "Agent: agent-x");
  assert.equal(entries[0]?.tone, "info");
  assert.equal(entries[1]?.title, "Step 1 started");
  assert.equal(entries[1]?.tone, "secondary");
  assert.equal(entries[2]?.title, "Tool failed: bash");
  assert.equal(entries[2]?.tone, "destructive");
  assert.equal(entries[3]?.title, "Provider retrying");
  assert.equal(entries[3]?.detail, "Attempt 2");
  assert.equal(entries[3]?.tone, "warning");
  assert.equal(entries[4]?.title, "Stage failed — Main");
  assert.equal(entries[4]?.detail, "boom");
  assert.equal(entries[4]?.tone, "destructive");
  assert.equal(entries[5]?.title, "Step 1 completed");
  assert.equal(entries[5]?.detail, "finish: stop · 10 in / 5 out tokens");
  assert.equal(entries[6]?.title, "Stage completed — Main");
  assert.equal(entries[6]?.detail, "Took 1m 1s");
  assert.equal(entries[6]?.tone, "success");
});

void test("activity feed: status classification covers error, interrupted and generic statuses", () => {
  assert.equal(describeActivity("status", { status: "error" }).title, "Provider error");
  assert.equal(describeActivity("status", { status: "error" }).tone, "destructive");
  assert.equal(describeActivity("status", { status: "interrupted" }).title, "Execution interrupted");
  assert.equal(describeActivity("status", { status: "interrupted" }).tone, "warning");
  assert.equal(describeActivity("status", {}).title, "Status: unknown");
  assert.equal(describeActivity("status", { status: "queued" }).title, "Status: queued");
  assert.equal(describeActivity("tool.started", {}).title, "Running tool: unknown");
});

void test("activity feed: merge deduplicates by id, incoming wins, stays chronological", () => {
  const existing = [
    activity("a1", "text.delta", 1_000, { text: "x" }, 0, 1),
    activity("a2", "tool.started", 2_000, { tool: "read" }, 0, 2),
  ];
  const incoming = [
    // Same id as existing but richer payload: the persisted copy replaces it.
    activity("a2", "tool.started", 2_000, { tool: "read", toolCallId: "call_9" }, 0, 2),
    activity("a3", "tool.completed", 2_500, { tool: "read", durationMs: 500 }, 0, 3),
  ];
  const merged = mergeActivities(existing, incoming);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((r) => r.id), ["a1", "a2", "a3"]);
  assert.equal(merged[1]?.payload.toolCallId, "call_9");
  assert.equal(mergeActivities(existing, []).length, 2);
  assert.equal(mergeActivities([], incoming).length, 2);
});

void test("activity feed: identical timestamps order by sequence for stability", () => {
  const rows = [
    activity("b", "text.delta", 5_000, { text: "second" }, 0, 2),
    activity("a", "text.delta", 5_000, { text: "first" }, 0, 1),
    activity("c", "tool.started", 5_000, { tool: "read" }, 0, 3),
  ];
  const sorted = mergeActivities([], rows);
  assert.deepEqual(sorted.map((r) => r.id), ["a", "b", "c"]);
  // Rows without sequence fall back to timestamp order.
  const noSequence = mergeActivities([], [
    activity("x", "text.delta", 9_000, { text: "late" }),
    activity("y", "text.delta", 1_000, { text: "early" }),
  ]);
  assert.deepEqual(noSequence.map((r) => r.id), ["y", "x"]);
});

void test("activity feed: running state is per-stage, not per-execution", () => {
  const bothDone = [
    activity("s0", "stage.started", 100, {}, 0),
    activity("s1", "stage.started", 500, {}, 1),
    activity("c0", "stage.completed", 400, {}, 0),
    activity("c1", "stage.completed", 900, {}, 1),
  ];
  assert.equal(isExecutionRunning(bothDone), false);
  const stageOneRunning = bothDone.filter((r) => r.id !== "c1");
  assert.equal(isExecutionRunning(stageOneRunning), true);
  const failedStage = [
    activity("s0", "stage.started", 100, {}, 0),
    activity("f0", "stage.failed", 400, {}, 0),
  ];
  assert.equal(isExecutionRunning(failedStage), false);
  assert.equal(isExecutionRunning([]), false);
});

void test("activity feed: malformed live and persisted payloads are rejected, not rendered", () => {
  assert.equal(parseLiveActivity({}, 0, "exec_x"), null);
  assert.equal(parseLiveActivity({ activityId: 7, kind: "tool.started" }, 0, "exec_x"), null);
  assert.equal(parseLiveActivity({ activityId: 7, stageIndex: 0, kind: "bogus.kind" }, 0, "exec_x"), null);
  const live = parseLiveActivity(
    { activityId: 7, stageIndex: 0, kind: "text.delta", at: 1_234, sequence: 3, text: "hi", tool: "read" },
    9_999,
    "exec_x",
  );
  assert.ok(live);
  assert.equal(live?.id, "7");
  assert.equal(live?.timestamp, 1_234);
  assert.equal(live?.sequence, 3);
  assert.equal(live?.payload.text, "hi");
  // Unknown payload keys are dropped.
  assert.equal((live?.payload as Record<string, unknown>).bogus, undefined);

  assert.equal(parsePersistedActivity(null), null);
  assert.equal(parsePersistedActivity("not-a-row"), null);
  assert.equal(parsePersistedActivity({ id: "1", executionId: "e", stageIndex: 0 }), null);
  assert.equal(parsePersistedActivity({ id: "1", executionId: "e", stageIndex: 0, timestamp: 5, kind: "nope" }), null);
  const row = parsePersistedActivity({
    id: "1",
    executionId: "e",
    stageIndex: 0,
    timestamp: 5,
    kind: "stage.started",
    sequence: 2,
    payload: { stageName: "Main" },
  });
  assert.ok(row);
  assert.equal(row?.payload.stageName, "Main");
});

void test("activity feed: kind validation covers exactly the contract kinds", () => {
  assert.equal(isActivityKind("text.delta"), true);
  assert.equal(isActivityKind("status"), true);
  assert.equal(isActivityKind("message.sent"), false);
  assert.equal(isActivityKind(undefined), false);
});

void test("activity feed: state caps are preserved for huge feeds", () => {
  assert.equal(MAX_ACTIVITY_ROWS, 2_000);
  assert.equal(MAX_RENDERED_ENTRIES, 400);
  const rows: WorkflowActivity[] = [];
  for (let i = 0; i < MAX_ACTIVITY_ROWS + 50; i += 1) {
    rows.push(activity(`r${i}`, "status", i, { status: "progress" }, 0, i));
  }
  const merged = mergeActivities([], rows);
  assert.equal(merged.length, MAX_ACTIVITY_ROWS);
  assert.equal(merged[0]?.id, "r50");
});

void test("activity feed: timestamps render in one consistent clock format", () => {
  const formatted = formatTimestamp(0);
  assert.match(formatted, /^\d{2}:\d{2}:\d{2}$/);
});

// ——— task lifecycle entries (issue #68) ————————————————————————————————

void test("activity feed: task lifecycle kinds are recognized contract kinds (#68)", () => {
  assert.equal(isActivityKind("task.created"), true);
  assert.equal(isActivityKind("task.transition"), true);
});

void test("activity feed: task.created describes the deliverable with backlog id and stage (#68)", () => {
  const described = describeActivity("task.created", {
    taskId: "task_abc",
    title: "Write the migration",
    stageName: "Build",
  });
  assert.equal(described.title, "Task created: Write the migration");
  assert.equal(described.detail, "Backlog task: task_abc · Stage: Build");
  assert.equal(described.tone, "info");
  // Missing optional fields degrade gracefully and never fabricate content.
  assert.equal(describeActivity("task.created", {}).title, "Task created");
  assert.equal(describeActivity("task.created", {}).detail, undefined);
  assert.equal(describeActivity("task.created", { taskId: "task_abc" }).detail, "Backlog task: task_abc");
});

void test("activity feed: task.transition uses raw state names and outcome tones (#68)", () => {
  const described = describeActivity("task.transition", {
    taskId: "task_abc",
    fromState: "READY",
    toState: "IN_PROGRESS",
    stageName: "Build",
  });
  assert.equal(described.title, "Task READY → IN_PROGRESS");
  assert.equal(described.detail, "Backlog task: task_abc · Stage: Build");
  assert.equal(described.tone, "info");
  // Raw lifecycle state names, not Backlog column display labels: the Monitor
  // must agree with the task API state values.
  assert.notEqual(described.title, "Task Ready → In Progress");

  // Outcome-driven tones.
  assert.equal(describeActivity("task.transition", { fromState: "VERIFYING", toState: "DONE" }).tone, "success");
  assert.equal(describeActivity("task.transition", { fromState: "READY", toState: "BLOCKED" }).tone, "warning");
  assert.equal(describeActivity("task.transition", { fromState: "IN_PROGRESS", toState: "FAILED" }).tone, "warning");

  // Incomplete transitions degrade to a generic title instead of guessing.
  assert.equal(describeActivity("task.transition", { taskId: "task_abc" }).title, "Task transition");
});

void test("activity feed: task events close open messages and are never grouped into them (#68)", () => {
  const entries = buildFeedEntries([
    activity("a1", "text.delta", 1_000, { text: "Before the task. " }),
    activity("tc", "task.created", 2_000, { taskId: "task_1", title: "Deliverable", stageName: "Build" }),
    activity("a2", "text.delta", 3_000, { text: "After the task." }),
  ]);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.category, "message");
  assert.equal(entries[0]?.text, "Before the task. ");
  assert.equal(entries[1]?.category, "task");
  assert.equal(entries[1]?.title, "Task created: Deliverable");
  // Task entries never carry grouped agent text.
  assert.equal(entries[1]?.text, undefined);
  assert.equal(entries[2]?.category, "message");
  assert.equal(entries[2]?.text, "After the task.");
  assert.equal(entries[2]?.id, "a2");

  // Consecutive task transitions stay distinct chronological entries.
  const transitions = buildFeedEntries([
    activity("t1", "task.transition", 100, { taskId: "task_1", fromState: "BACKLOG", toState: "READY" }),
    activity("t2", "task.transition", 200, { taskId: "task_1", fromState: "READY", toState: "IN_PROGRESS" }),
  ]);
  assert.equal(transitions.length, 2);
  assert.deepEqual(transitions.map((e) => e.category), ["task", "task"]);
  assert.equal(transitions[0]?.title, "Task BACKLOG → READY");
  assert.equal(transitions[1]?.title, "Task READY → IN_PROGRESS");
});

void test("activity feed: task lifecycle rows parse from live and persisted payloads (#68)", () => {
  const live = parseLiveActivity(
    {
      activityId: 11,
      stageIndex: 0,
      kind: "task.transition",
      at: 5_000,
      sequence: 4,
      taskId: "task_1",
      fromState: "READY",
      toState: "IN_PROGRESS",
      stageName: "Build",
    },
    9_999,
    "exec_x",
  );
  assert.ok(live);
  assert.equal(live?.kind, "task.transition");
  assert.equal(live?.payload.taskId, "task_1");
  assert.equal(live?.payload.fromState, "READY");
  assert.equal(live?.payload.toState, "IN_PROGRESS");

  const persisted = parsePersistedActivity({
    id: "12",
    executionId: "exec_x",
    stageIndex: 0,
    timestamp: 6_000,
    kind: "task.created",
    sequence: 5,
    payload: { taskId: "task_1", title: "Deliverable", stageName: "Build", bogus: "dropped" },
  });
  assert.ok(persisted);
  assert.equal(persisted?.payload.title, "Deliverable");
  // Whitelist: unknown payload keys are dropped, never rendered.
  assert.equal((persisted?.payload as Record<string, unknown>).bogus, undefined);
});