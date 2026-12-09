/**
 * Phase 2D — Analytics & Observability backend tests.
 *
 * The real Fastify server runs against an isolated SQLite file; analytics
 * fixtures are seeded directly into that file so aggregation semantics
 * (status classification, retry counting, duration handling, date-range
 * boundaries, cursor pagination stability, payload redaction) are verified
 * against persisted data exactly as the endpoints read it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import { closeDatabase, openDatabase } from "../src/db.ts";
import type { AgentDescriptor, OpenCodeAdapter, OpenCodePromptResult } from "../src/opencode.ts";
import { STUB_AGENTS } from "./helpers.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  close(): Promise<void>;
}

class CatalogOnlyAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options = { projectDirectory: "", model: "" };

  async probe(): Promise<string> {
    return "catalog-only:localhost:4096";
  }
  async isReady(): Promise<boolean> {
    return true;
  }
  async listAgents(): Promise<AgentDescriptor[]> {
    return [...STUB_AGENTS];
  }
  async getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = STUB_AGENTS.find((candidate) => candidate.id === agentId);
    if (agent === undefined) throw new Error(`unknown agent ${agentId}`);
    return agent;
  }
  async prompt(): Promise<OpenCodePromptResult> {
    throw new Error("catalog-only adapter must not prompt");
  }
  async abort(): Promise<void> {
    return;
  }
  activeSessionId(): string | undefined {
    return undefined;
  }
  async close(): Promise<void> {
    return;
  }
}

async function startHarness(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-analytics-"));
  const dbPath = path.join(dir, "analytics.db");

  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

  const server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new CatalogOnlyAdapter(),
    catalogAdapterFactory: () => new CatalogOnlyAdapter(),
    lockTtlMs: 120_000,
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

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

// Reference epoch: 2026-12-01T00:00:00Z. All fixtures use absolute days from
// here so range boundaries are deterministic regardless of the wall clock.
const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 11, 1);

function seedExecutions(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    db.prepare(
      `INSERT INTO workflows (id, name, description, project_directory, created_at, updated_at)
       VALUES ('wf_analytics', 'Analytics Workflow', '', '', ?, ?)`,
    ).run(EPOCH, EPOCH);

    const insert = db.prepare(
      `INSERT INTO workflow_executions
        (id, workflow_id, status, current_stage, total_stages, started_at, completed_at, updated_at, retry_attempts)
       VALUES (?, 'wf_analytics', ?, 0, 1, ?, ?, ?, ?)`,
    );
    // completed: durations 1000, 2000; the third is also retried (3 attempts)
    insert.run("ex_ok1", "completed", EPOCH + 1 * DAY, EPOCH + 1 * DAY + 1000, EPOCH + 1 * DAY + 1000, 0);
    insert.run("ex_ok2", "completed", EPOCH + 2 * DAY, EPOCH + 2 * DAY + 2000, EPOCH + 2 * DAY + 2000, 0);
    insert.run("ex_ok3", "completed", EPOCH + 2 * DAY + 500, EPOCH + 2 * DAY + 2500, EPOCH + 2 * DAY + 2500, 3);
    // failed with a usable duration
    insert.run("ex_bad", "failed", EPOCH + 3 * DAY, EPOCH + 3 * DAY + 1500, EPOCH + 3 * DAY + 1500, 0);
    // cancelled without a completion timestamp → excluded from duration math
    insert.run("ex_cancel", "cancelled", EPOCH + 4 * DAY, null, EPOCH + 4 * DAY, 0);
    // still running → counted in totals but never as finished
    insert.run("ex_run", "running", EPOCH + 5 * DAY, null, EPOCH + 5 * DAY, 0);
    // outside the reference range (day 60) → excluded by range filters
    insert.run("ex_out", "completed", EPOCH + 60 * DAY, EPOCH + 60 * DAY + 900, EPOCH + 60 * DAY + 900, 0);
  } finally {
    closeDatabase(db);
  }
}

function seedStages(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(
      `INSERT INTO execution_stages
        (id, execution_id, stage_index, status, agent_assignments, started_at, completed_at, error)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?)`,
    );
    insert.run("st1", "ex_ok1", "success", '["build"]', EPOCH + 1 * DAY, EPOCH + 1 * DAY + 1000, null);
    insert.run("st2", "ex_bad", "failed", '["build"]', EPOCH + 3 * DAY, EPOCH + 3 * DAY + 800, "stage prompt failed");
    insert.run("st3", "ex_ok3", "success", '["build","plan"]', EPOCH + 2 * DAY, EPOCH + 2 * DAY + 600, null);
    insert.run("st4", "ex_run", "running", '["plan"]', EPOCH + 5 * DAY, null, null);
    insert.run("st5", "ex_cancel", "success", '[]', EPOCH + 4 * DAY, EPOCH + 4 * DAY + 300, null);
    insert.run(
      "st6",
      "ex_bad",
      "failed",
      '["build"]',
      EPOCH + 3 * DAY + 2000,
      EPOCH + 3 * DAY + 2200,
      "upstream api_key: sk-AbcdEfgh123456 leaked in error",
    );
  } finally {
    closeDatabase(db);
  }
}

function seedTasks(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    const insertTask = db.prepare(
      `INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, attempts)
       VALUES (?, ?, '', ?, 0, ?, ?, 0)`,
    );
    const insertEvent = db.prepare(
      `INSERT INTO task_events (task_id, event_type, from_state, to_state, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );

    // task1: created day 1, transition to DONE day 1 + 5000ms
    insertTask.run("t1", "Task one", "DONE", EPOCH + 1 * DAY, EPOCH + 1 * DAY + 5000);
    insertEvent.run("t1", "transition", "READY", "DONE", "completed", EPOCH + 1 * DAY + 5000);

    // task2: created day 2, two DONE transitions — must be counted once,
    // using the FIRST completion for duration.
    insertTask.run("t2", "Task two", "DONE", EPOCH + 2 * DAY, EPOCH + 2 * DAY + 8000);
    insertEvent.run("t2", "transition", "IN_PROGRESS", "DONE", "first completion", EPOCH + 2 * DAY + 8000);
    insertEvent.run("t2", "transition", "DONE", "DONE", "replayed completion", EPOCH + 2 * DAY + 9000);

    // task3: currently DONE but has no transition history at all
    insertTask.run("t3", "Task three", "DONE", EPOCH + 3 * DAY, EPOCH + 3 * DAY + 1000);

    // task4: still in backlog
    insertTask.run("t4", "Task four", "BACKLOG", EPOCH + 4 * DAY, EPOCH + 4 * DAY);

    // task5: created before the reference range (day 0 is inside [1..6]; use day -1 semantics below)
    insertTask.run("t5", "Old task", "BACKLOG", EPOCH - 1 * DAY, EPOCH - 1 * DAY);
  } finally {
    closeDatabase(db);
  }
}

function seedEvents(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(
      `INSERT INTO sse_events (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    );
    for (let i = 1; i <= 10; i += 1) {
      const type = i % 2 === 1 ? "task.created" : "task.transitioned";
      insert.run(
        `evt_seed_${i}`,
        EPOCH + i * 1000,
        type,
        "task",
        `task_page_${i}`,
        JSON.stringify({ taskId: `task_page_${i}`, agentId: i % 2 === 0 ? "build" : "plan" }),
      );
    }
    // Payload with a credential shape that must be redacted.
    insert.run(
      "evt_seed_secret",
      EPOCH + 11 * 1000,
      "workflow.activity",
      "execution",
      "exec_secret",
      JSON.stringify({ text: "connecting with api_key: abc123xyz and Bearer SuperToken999" }),
    );
    // A malformed (non-JSON) payload must not crash the explorer.
    insert.run("evt_seed_malformed", EPOCH + 12 * 1000, "workflow.activity", "execution", "exec_malformed", "{broken");
  } finally {
    closeDatabase(db);
  }
}

test("analytics: execution totals, rates, durations and retry semantics", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const { status, body } = await getJson(`${harness.baseUrl}/api/analytics/executions?from=${from}&to=${to}&interval=day`);
    assert.equal(status, 200);
    const metrics = body as { totals: Record<string, number | null>; trend: unknown[] };

    assert.equal(metrics.totals.total, 6);
    assert.equal(metrics.totals.running, 1);
    assert.equal(metrics.totals.completed, 3);
    assert.equal(metrics.totals.failed, 1);
    assert.equal(metrics.totals.cancelled, 1);
    assert.equal(metrics.totals.finishedExecutions, 5);
    // success/failure rates use finished executions as the denominator
    assert.equal(metrics.totals.successRate, 3 / 5);
    assert.equal(metrics.totals.failureRate, 1 / 5);
    // Finished durations: 1000, 2000, 2000, 1500 → average 1625.
    assert.equal(metrics.totals.averageDurationMs, 1625);
    // one execution used retries; it is still ONE execution, and the retry
    // attempts are reported separately
    assert.equal(metrics.totals.retriedExecutions, 1);
    assert.equal(metrics.totals.totalRetryAttempts, 3);
  } finally {
    await harness.close();
  }
});

test("analytics: range boundaries are half-open [from, to)", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    const from = new Date(EPOCH + 1 * DAY).toISOString();
    const to = new Date(EPOCH + 2 * DAY).toISOString();
    const { body } = await getJson(`${harness.baseUrl}/api/analytics/executions?from=${from}&to=${to}&interval=hour`);
    const metrics = body as { totals: { total: number; completed: number } };
    // ex_ok1 starts exactly at from (inclusive); ex_ok2 starts exactly at to
    // (exclusive), so it must not be counted.
    assert.equal(metrics.totals.total, 1);
    assert.equal(metrics.totals.completed, 1);

    const exclusiveTo = new Date(EPOCH + 1 * DAY).toISOString();
    const toExclusive = new Date(EPOCH + 1 * DAY + 1000).toISOString();
    const boundaryBody = (await getJson(
      `${harness.baseUrl}/api/analytics/executions?from=${exclusiveTo}&to=${toExclusive}`,
    ).then((r) => r.body)) as { totals: { total: number } };
    assert.equal(boundaryBody.totals.total, 1);

    // The day-60 execution stays out of every reference range.
    const wide = (await getJson(
      `${harness.baseUrl}/api/analytics/executions?from=${new Date(EPOCH).toISOString()}&to=${new Date(EPOCH + 30 * DAY).toISOString()}`,
    ).then((r) => r.body)) as { totals: { total: number } };
    assert.equal(wide.totals.total, 6);
  } finally {
    await harness.close();
  }
});

test("analytics: empty dataset yields zeros and null rates, zero-filled trend", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 3 * DAY).toISOString();
    const { status, body } = await getJson(`${harness.baseUrl}/api/analytics/executions?from=${from}&to=${to}&interval=day`);
    assert.equal(status, 200);
    const metrics = body as { totals: Record<string, number | null>; trend: Array<Record<string, number | null>> };
    assert.equal(metrics.totals.total, 0);
    assert.equal(metrics.totals.successRate, null);
    assert.equal(metrics.totals.failureRate, null);
    assert.equal(metrics.totals.averageDurationMs, null);
    assert.equal(metrics.trend.length, 3);
    for (const point of metrics.trend) {
      assert.equal(point.executions, 0);
      assert.equal(point.averageDurationMs, null);
    }
  } finally {
    await harness.close();
  }
});

test("analytics: invalid ranges and intervals return 400", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    const badRange = await getJson(
      `${harness.baseUrl}/api/analytics/executions?from=${new Date(EPOCH + 5 * DAY).toISOString()}&to=${new Date(EPOCH + 1 * DAY).toISOString()}`,
    );
    assert.equal(badRange.status, 400);

    const badDate = await getJson(`${harness.baseUrl}/api/analytics/executions?from=not-a-date`);
    assert.equal(badDate.status, 400);

    const badInterval = await getJson(`${harness.baseUrl}/api/analytics/executions?interval=week`);
    assert.equal(badInterval.status, 400);

    // Hourly buckets over 600 days would explode the response size.
    const tooWide = await getJson(
      `${harness.baseUrl}/api/analytics/executions?from=${new Date(EPOCH).toISOString()}&to=${new Date(EPOCH + 600 * DAY).toISOString()}&interval=hour`,
    );
    assert.equal(tooWide.status, 400);
  } finally {
    await harness.close();
  }
});

test("analytics: task throughput counts completions from event history, not current status", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    seedTasks(harness.dbPath);
    const from = new Date(EPOCH + 1 * DAY).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const { status, body } = await getJson(`${harness.baseUrl}/api/analytics/tasks?from=${from}&to=${to}&interval=day`);
    assert.equal(status, 200);
    const throughput = body as {
      totals: { allTasks: number; createdInRange: number; completedInRange: number; averageCompletionDurationMs: number | null; backlogNow: number };
      trend: Array<{ created: number; completed: number; backlogAtBucketEnd: number }>;
      limitations: string[];
    };

    assert.equal(throughput.totals.allTasks, 5);
    // task5 was created before the range; the other four are inside [from, to)
    assert.equal(throughput.totals.createdInRange, 4);
    // task2 has two DONE transition events but counts once (no double counting)
    assert.equal(throughput.totals.completedInRange, 2);
    // durations use the FIRST completion: task1 5000ms, task2 8000ms
    assert.equal(throughput.totals.averageCompletionDurationMs, 6500);
    assert.equal(throughput.totals.backlogNow, 2);
    // task3 is DONE without events → the limitation is surfaced explicitly
    assert.ok(throughput.limitations.some((text) => text.includes("no recorded transition event")));
    assert.equal(throughput.trend.length, 5);
    const totalCreated = throughput.trend.reduce((sum, point) => sum + point.created, 0);
    const totalCompleted = throughput.trend.reduce((sum, point) => sum + point.completed, 0);
    assert.equal(totalCreated, 4);
    assert.equal(totalCompleted, 2);
  } finally {
    await harness.close();
  }
});

test("analytics: backlog trend never goes negative and uses cumulative history", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedTasks(harness.dbPath);
    const from = new Date(EPOCH + 1 * DAY).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const body = (await getJson(`${harness.baseUrl}/api/analytics/tasks?from=${from}&to=${to}&interval=day`).then((r) => r.body)) as {
      trend: Array<{ backlogAtBucketEnd: number }>;
    };
    for (const point of body.trend) {
      assert.ok(point.backlogAtBucketEnd >= 0, `backlog must never be negative, got ${point.backlogAtBucketEnd}`);
    }
    // t5 was created before the range and t1 completed inside bucket 0, so
    // the backlog at the end of bucket 0 is (t5 + t1) - t1 = 1.
    const firstPoint = body.trend[0];
    assert.ok(firstPoint);
    assert.equal(firstPoint.backlogAtBucketEnd, 1);
  } finally {
    await harness.close();
  }
});

test("analytics: agent performance attributes stages, redacts errors, and isolates unassigned stages", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    seedStages(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const body = (await getJson(`${harness.baseUrl}/api/analytics/agents?from=${from}&to=${to}`).then((r) => r.body)) as {
      agents: Array<{ agentId: string; stageCount: number; successCount: number; failedCount: number; pendingCount: number; successRate: number | null; averageDurationMs: number | null; errorDistribution: Array<{ error: string; count: number }> }>;
      totals: { stagesInRange: number; stagesWithoutAgentAssignment: number };
    };

    const build = body.agents.find((agent) => agent.agentId === "build");
    assert.ok(build);
    // st1, st2, st3 (shared with plan), st6
    assert.equal(build.stageCount, 4);
    assert.equal(build.successCount, 2);
    assert.equal(build.failedCount, 2);
    assert.equal(build.successRate, 2 / 4);
    assert.equal(build.averageDurationMs, Math.round((1000 + 800 + 600 + 200) / 4));

    const plan = body.agents.find((agent) => agent.agentId === "plan");
    assert.ok(plan);
    assert.equal(plan.stageCount, 2); // st3 + st4 (running)
    assert.equal(plan.successCount, 1);
    assert.equal(plan.pendingCount, 1);
    // running stage has no completed_at → duration only from st3
    assert.equal(plan.averageDurationMs, 600);

    assert.equal(body.totals.stagesWithoutAgentAssignment, 1);

    // The secret-shaped error text must be redacted in the distribution.
    const redacted = build.errorDistribution.find((entry) => entry.error.includes("upstream"));
    assert.ok(redacted);
    assert.ok(redacted.error.includes("[redacted]"), `expected redacted api key, got ${redacted.error}`);
    assert.ok(!redacted.error.includes("sk-AbcdEfgh123456"));
  } finally {
    await harness.close();
  }
});

test("analytics: event explorer filtering, search, and detail endpoint", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedEvents(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 13 * 1000).toISOString();
    const base = `${harness.baseUrl}/api/analytics/events?from=${from}&to=${to}`;

    const all = (await getJson(base).then((r) => r.body)) as { total: number; events: Array<{ eventType: string }> };
    assert.equal(all.total, 12);
    assert.equal(all.events.length, 12);

    const createdOnly = (await getJson(`${base}&eventType=task.created`).then((r) => r.body)) as { total: number; events: Array<{ eventType: string; id: string }> };
    assert.equal(createdOnly.total, 5);
    for (const event of createdOnly.events) {
      assert.equal(event.eventType, "task.created");
    }

    const byTask = (await getJson(`${base}&aggregateId=task_page_3`).then((r) => r.body)) as { total: number };
    assert.equal(byTask.total, 1);

    const byAgent = (await getJson(`${base}&agentId=build`).then((r) => r.body)) as { total: number };
    assert.equal(byAgent.total, 5); // even-numbered seed events

    const search = (await getJson(`${base}&q=task_page_7`).then((r) => r.body)) as { total: number };
    assert.equal(search.total, 1);

    // LIKE metacharacters in the query are treated as literals, not wildcards.
    const wildcard = (await getJson(`${base}&q=%`).then((r) => r.body)) as { total: number };
    assert.equal(wildcard.total, 0);

    const detail = await getJson(`${base}&q=secret`).then((r) => r.body);
    const detailResponse = await getJson(`${harness.baseUrl}/api/analytics/events/evt_seed_secret`);
    assert.equal(detailResponse.status, 200);
    const detailEvent = detailResponse.body as { payload: { text: string } };
    assert.ok(detailEvent.payload.text.includes("[redacted]"), "payload credentials must be redacted");
    assert.ok(!detailEvent.payload.text.includes("abc123xyz"));
    void detail;

    const malformed = (await getJson(`${harness.baseUrl}/api/analytics/events/evt_seed_malformed`).then((r) => r.body)) as { payload: { malformedPayload: boolean } };
    assert.equal(malformed.payload.malformedPayload, true);

    const missing = await getJson(`${harness.baseUrl}/api/analytics/events/does-not-exist`);
    assert.equal(missing.status, 404);

    const types = (await getJson(`${harness.baseUrl}/api/analytics/events/types`).then((r) => r.body)) as { eventTypes: string[] };
    assert.ok(types.eventTypes.includes("task.created"));
  } finally {
    await harness.close();
  }
});

test("analytics: cursor pagination is stable when new events arrive between pages", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedEvents(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 13 * 1000).toISOString();
    const base = `${harness.baseUrl}/api/analytics/events?from=${from}&to=${to}`;

    const page1 = (await getJson(`${base}&limit=3`).then((r) => r.body)) as { total: number; nextCursor: number | null; events: Array<{ id: string; sequence: number }> };
    assert.equal(page1.total, 12);
    assert.equal(page1.events.length, 3);
    assert.ok(page1.nextCursor !== null);

    // A new event is inserted while the user is still on page 1.
    const db = openDatabase(harness.dbPath);
    db
      .prepare(
        `INSERT INTO sse_events (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      )
      .run("evt_late_arrival", EPOCH + 12_500, "task.created", "task", "task_late", "{}");
    closeDatabase(db);

    const page2 = (await getJson(`${base}&limit=3&cursor=${page1.nextCursor}`).then((r) => r.body)) as { events: Array<{ id: string; sequence: number }> };
    // The late event must NOT appear on page 2: the cursor defines the snapshot.
    assert.ok(!page2.events.some((event) => event.id === "evt_late_arrival"));
    assert.ok(page1.events.every((first) => page2.events.every((second) => second.sequence < first.sequence)));

    // Walk all pages and verify no duplicates and no skips. The late-arrival
    // event is deliberately NOT part of this snapshot: the cursor defines the
    // page range, so events newer than the first page never shift pages.
    const seen: string[] = [];
    let cursor: number | null = page1.nextCursor;
    seen.push(...page1.events.map((event) => event.id));
    while (cursor !== null) {
      const page = (await getJson(`${base}&limit=3&cursor=${cursor}`).then((r) => r.body)) as {
        events: Array<{ id: string; sequence: number }>;
        nextCursor: number | null;
      };
      seen.push(...page.events.map((event) => event.id));
      cursor = page.nextCursor;
    }
    assert.equal(seen.length, 12);
    assert.equal(new Set(seen).size, 12);
  } finally {
    await harness.close();
  }
});

test("analytics: invalid event filter parameters return 400", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    const badLimit = await getJson(`${harness.baseUrl}/api/analytics/events?limit=0`);
    assert.equal(badLimit.status, 400);
    const hugeLimit = await getJson(`${harness.baseUrl}/api/analytics/events?limit=1000`);
    assert.equal(hugeLimit.status, 400);
    const badCursor = await getJson(`${harness.baseUrl}/api/analytics/events?cursor=-5`);
    assert.equal(badCursor.status, 400);
    const badFrom = await getJson(`${harness.baseUrl}/api/analytics/events?from=yesterday-ish`);
    assert.equal(badFrom.status, 400);
  } finally {
    await harness.close();
  }
});

test("analytics: agent activity is a bucketed time series consistent with the totals", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    seedStages(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const body = (await getJson(`${harness.baseUrl}/api/analytics/agents?from=${from}&to=${to}&interval=day`).then((r) => r.body)) as {
      interval: string;
      agents: Array<{ agentId: string; stageCount: number; activity: Array<{ bucketStartMs: number; stages: number; successes: number; failures: number; pending: number; averageDurationMs: number | null }> }>;
    };

    assert.equal(body.interval, "day");
    const build = body.agents.find((agent) => agent.agentId === "build");
    assert.ok(build);
    // One bucket per day across the range, including zero-activity buckets.
    assert.equal(build.activity.length, 6);
    assert.equal(build.activity.reduce((sum, point) => sum + point.stages, 0), build.stageCount);

    // Bucket 0 is day 0 (no stage started there); st1 starts on day 1, st3 on
    // day 2, st2 and st6 on day 3, and the still-running stage (assigned to
    // "plan") on day 5.
    const day0 = build.activity[0];
    assert.ok(day0);
    assert.equal(day0.bucketStartMs, EPOCH);
    assert.equal(day0.stages, 0);
    const day1 = build.activity[1];
    assert.ok(day1);
    assert.equal(day1.stages, 1);
    assert.equal(day1.successes, 1);
    assert.equal(day1.averageDurationMs, 1000);
    const day3 = build.activity[3];
    assert.ok(day3);
    assert.equal(day3.stages, 2);
    assert.equal(day3.successes, 0);
    assert.equal(day3.failures, 2);
    assert.equal(day3.averageDurationMs, 500);
    // A bucket with no finished stages reports null instead of 0.
    assert.equal(day0.averageDurationMs, null);
    assert.equal(build.activity[5]?.stages, 0);

    const plan = body.agents.find((agent) => agent.agentId === "plan");
    assert.ok(plan);
    assert.equal(plan.activity.length, 6);
    assert.equal(plan.activity[2]?.stages, 1);
    assert.equal(plan.activity[2]?.successes, 1);
    const planDay5 = plan.activity[5];
    assert.ok(planDay5);
    assert.equal(planDay5.stages, 1);
    assert.equal(planDay5.pending, 1);
    assert.equal(planDay5.averageDurationMs, null);

    // Hourly buckets over a one-day window produce 24 points.
    const hourly = (await getJson(`${harness.baseUrl}/api/analytics/agents?from=${from}&to=${new Date(EPOCH + 1 * DAY).toISOString()}&interval=hour`).then((r) => r.body)) as {
      interval: string;
      agents: Array<{ activity: unknown[] }>;
    };
    assert.equal(hourly.interval, "hour");
    for (const agent of hourly.agents) {
      assert.equal(agent.activity.length, 24);
    }
  } finally {
    await harness.close();
  }
});

test("analytics: the agents endpoint rejects an unsupported interval", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    const response = await getJson(`${harness.baseUrl}/api/analytics/agents?interval=week`);
    assert.equal(response.status, 400);
    const tooWide = await getJson(
      `${harness.baseUrl}/api/analytics/agents?from=${new Date(EPOCH).toISOString()}&to=${new Date(EPOCH + 600 * DAY).toISOString()}&interval=hour`,
    );
    assert.equal(tooWide.status, 400);
  } finally {
    await harness.close();
  }
});

test("analytics: execution trend durations use finished executions per bucket", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedExecutions(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 6 * DAY).toISOString();
    const body = (await getJson(`${harness.baseUrl}/api/analytics/executions?from=${from}&to=${to}&interval=day`).then((r) => r.body)) as {
      trend: Array<{ bucketStartMs: number; executions: number; averageDurationMs: number | null }>;
    };

    assert.equal(body.trend.length, 6);
    // Day 1: one finished execution of 1000ms.
    assert.equal(body.trend[0]?.executions, 0);
    assert.equal(body.trend[1]?.executions, 1);
    assert.equal(body.trend[1]?.averageDurationMs, 1000);
    // Day 2: ex_ok2 (2000ms) and ex_ok3 (2000ms) → average 2000.
    assert.equal(body.trend[2]?.averageDurationMs, 2000);
    // Day 4: the cancelled execution has no completed_at → duration is null,
    // it is still counted as an execution in that bucket.
    assert.equal(body.trend[4]?.executions, 1);
    assert.equal(body.trend[4]?.averageDurationMs, null);
  } finally {
    await harness.close();
  }
});

test("analytics: event facets list event types and aggregate types", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedEvents(harness.dbPath);
    const body = (await getJson(`${harness.baseUrl}/api/analytics/events/types`).then((r) => r.body)) as {
      eventTypes: string[];
      aggregateTypes: string[];
    };
    assert.deepEqual(body.eventTypes, ["task.created", "task.transitioned", "workflow.activity"]);
    assert.deepEqual(body.aggregateTypes, ["execution", "task"]);
  } finally {
    await harness.close();
  }
});

test("analytics: the event explorer filters by aggregate type (task vs execution)", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    seedEvents(harness.dbPath);
    const from = new Date(EPOCH).toISOString();
    const to = new Date(EPOCH + 13 * 1000).toISOString();
    const base = `${harness.baseUrl}/api/analytics/events?from=${from}&to=${to}`;

    const tasks = (await getJson(`${base}&aggregateType=task`).then((r) => r.body)) as { total: number; events: Array<{ aggregateType: string }> };
    assert.equal(tasks.total, 10);
    for (const event of tasks.events) {
      assert.equal(event.aggregateType, "task");
    }

    const executions = (await getJson(`${base}&aggregateType=execution`).then((r) => r.body)) as { total: number };
    assert.equal(executions.total, 2);

    // Combining an aggregate type with a type filter and a cursor still works.
    const combined = (await getJson(`${base}&aggregateType=task&eventType=task.created&limit=2`).then((r) => r.body)) as {
      total: number;
      nextCursor: number | null;
      events: Array<{ sequence: number }>;
    };
    assert.equal(combined.total, 5);
    assert.equal(combined.events.length, 2);
    assert.ok(combined.nextCursor !== null);
  } finally {
    await harness.close();
  }
});

test("analytics: migration v11 creates the analytics indexes and query plans use them", { timeout: 15_000 }, async () => {
  const harness = await startHarness();
  try {
    const db = openDatabase(harness.dbPath);
    try {
      const migration = db
        .prepare("SELECT version, name FROM schema_info WHERE version = 11")
        .get() as { version: number; name: string } | undefined;
      assert.ok(migration, "migration v11 (add-analytics-indexes) must be recorded");

      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT sequence FROM sse_events WHERE sequence < ? AND timestamp >= ? AND event_type = ? ORDER BY sequence DESC LIMIT ?",
        )
        .all(1000, 0, "task.created", 50) as unknown as { detail: string }[];
      assert.ok(
        plan.some((row) => row.detail.includes("idx_sse_events_event_type")),
        `event explorer must use the event-type index, got: ${JSON.stringify(plan.map((r) => r.detail))}`,
      );

      const plan2 = db
        .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM task_events WHERE to_state = ? AND created_at >= ? AND created_at < ?")
        .all("DONE", 0, 100000) as unknown as { detail: string }[];
      assert.ok(
        plan2.some((row) => row.detail.includes("idx_task_events_to_state_created")),
        `completion queries must use the transition index, got: ${JSON.stringify(plan2.map((r) => r.detail))}`,
      );
    } finally {
      closeDatabase(db);
    }
  } finally {
    await harness.close();
  }
});
