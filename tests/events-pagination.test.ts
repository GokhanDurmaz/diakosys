/**
 * Events pagination contract tests (issue #49).
 *
 * The real Fastify server runs against an isolated SQLite file seeded with an
 * exact number of events. Each case compares the page the API returns with the
 * total that the same WHERE clause counted, which is the invariant the Events
 * page footer depends on: `totalPages` must come from the matching record count,
 * never from the size of the current page slice.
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
import {
  arrayField,
  asJsonObject,
  nullableNumberField,
  numberField,
  stringField,
  type JsonObject,
} from "./helpers.ts";

type ApiServer = Awaited<ReturnType<typeof createApiServer>>;

interface Harness {
  server: ApiServer;
  baseUrl: string;
  dbPath: string;
  close(): Promise<void>;
}

interface EventPage {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  limit: number;
  nextCursor: number | null;
  sort: string;
  direction: string;
  events: { sequence: number; id: string; eventType: string; timestamp: number }[];
}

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
    return Promise.resolve([]);
  }
  getAgent(): Promise<AgentDescriptor> {
    return Promise.reject(new Error("catalog-only adapter has no agents"));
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

// Reference epoch: 2026-12-01T00:00:00Z. Every fixture uses absolute offsets from
// it so the range boundaries do not depend on the wall clock.
const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 11, 1);
/** The full seeded window: events sit at EPOCH + 1s … EPOCH + 120s. */
const RANGE = `from=${new Date(EPOCH).toISOString()}&to=${new Date(EPOCH + DAY).toISOString()}`;

async function startHarness(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-events-pagination-"));
  const dbPath = path.join(dir, "events.db");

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

/** Seed exactly `count` events, with deterministic types, aggregates and ids. */
function seedEvents(dbPath: string, count: number): void {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(
      `INSERT INTO sse_events (id, timestamp, event_type, aggregate_type, aggregate_id, payload, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    );
    for (let index = 1; index <= count; index += 1) {
      const remainder = index % 3;
      insert.run(
        `evt_pg_${index}`,
        EPOCH + index * 1000,
        remainder === 0 ? "task.created" : remainder === 1 ? "task.transitioned" : "workflow.activity",
        index % 2 === 0 ? "task" : "execution",
        `aggregate_${index}`,
        JSON.stringify({ index, agentId: index % 2 === 0 ? "build" : "plan" }),
      );
    }
  } finally {
    closeDatabase(db);
  }
}

async function getJson(url: string): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(url);
  return { status: response.status, body: asJsonObject(await response.json(), url) };
}

function parseEventPage(body: JsonObject, context: string): EventPage {
  const events = arrayField(body, "events", context).map((item) => {
    const record = asJsonObject(item, `${context}: event record`);
    return {
      sequence: numberField(record, "sequence", "event record"),
      id: stringField(record, "id", "event record"),
      eventType: stringField(record, "eventType", "event record"),
      timestamp: numberField(record, "timestamp", "event record"),
    };
  });

  return {
    total: numberField(body, "total", context),
    page: numberField(body, "page", context),
    pageSize: numberField(body, "pageSize", context),
    totalPages: numberField(body, "totalPages", context),
    limit: numberField(body, "limit", context),
    nextCursor: nullableNumberField(body, "nextCursor", context),
    sort: stringField(body, "sort", context),
    direction: stringField(body, "direction", context),
    events,
  };
}

async function fetchPage(baseUrl: string, query: string): Promise<EventPage> {
  const response = await getJson(`${baseUrl}/api/analytics/events?${RANGE}&${query}`);
  assert.equal(response.status, 200, `events query failed: ${query}`);
  return parseEventPage(response.body, `events page ${query}`);
}

void test(
  "events pagination: total pages are derived from the matching record count, not the page slice",
  { timeout: 30_000 },
  async () => {
    const cases = [
      { total: 7, pageSize: 10, expectedPages: 1, expectedRows: 7 },
      { total: 10, pageSize: 10, expectedPages: 1, expectedRows: 10 },
      { total: 11, pageSize: 10, expectedPages: 2, expectedRows: 10 },
      { total: 20, pageSize: 10, expectedPages: 2, expectedRows: 10 },
      { total: 21, pageSize: 10, expectedPages: 3, expectedRows: 10 },
      { total: 101, pageSize: 10, expectedPages: 11, expectedRows: 10 },
      { total: 101, pageSize: 50, expectedPages: 3, expectedRows: 50 },
      { total: 101, pageSize: 100, expectedPages: 2, expectedRows: 100 },
      { total: 132, pageSize: 10, expectedPages: 14, expectedRows: 10 },
      { total: 132, pageSize: 50, expectedPages: 3, expectedRows: 50 },
      { total: 132, pageSize: 100, expectedPages: 2, expectedRows: 100 },
    ];

    for (const testCase of cases) {
      const harness = await startHarness();
      try {
        seedEvents(harness.dbPath, testCase.total);
        const page = await fetchPage(harness.baseUrl, `page=1&pageSize=${testCase.pageSize}`);

        assert.equal(page.total, testCase.total, `total for ${testCase.total} seeded events`);
        assert.equal(page.page, 1, `page for ${testCase.total} seeded events`);
        assert.equal(page.pageSize, testCase.pageSize, `pageSize for ${testCase.total} seeded events`);
        assert.equal(
          page.totalPages,
          testCase.expectedPages,
          `totalPages for ${testCase.total} records at size ${testCase.pageSize}`,
        );
        assert.equal(page.events.length, testCase.expectedRows, `rows on page 1`);
        // The legacy cursor fields must describe the page mode, not a 50-row snapshot.
        assert.equal(page.limit, testCase.pageSize, `limit mirrors pageSize in page mode`);
        assert.equal(page.nextCursor, null, "page mode never exposes a cursor");
      } finally {
        await harness.close();
      }
    }
  },
);

void test(
  "events pagination: page 2 and the last page return the correct remainder with no duplicates or skips",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 21);

      const first = await fetchPage(harness.baseUrl, "page=1&pageSize=10");
      const second = await fetchPage(harness.baseUrl, "page=2&pageSize=10");
      const third = await fetchPage(harness.baseUrl, "page=3&pageSize=10");

      assert.equal(first.totalPages, 3);
      assert.equal(second.events.length, 10, "page 2 is a full page");
      assert.equal(third.events.length, 1, "the last page carries only the remainder");
      assert.equal(third.page, 3);

      // Default sort is sequence descending, so each page continues where the
      // previous one stopped.
      const firstIds = first.events.map((event) => event.id);
      const secondIds = second.events.map((event) => event.id);
      const thirdIds = third.events.map((event) => event.id);
      assert.deepEqual(firstIds, ["evt_pg_21", "evt_pg_20", "evt_pg_19", "evt_pg_18", "evt_pg_17", "evt_pg_16", "evt_pg_15", "evt_pg_14", "evt_pg_13", "evt_pg_12"]);
      assert.deepEqual(secondIds, ["evt_pg_11", "evt_pg_10", "evt_pg_9", "evt_pg_8", "evt_pg_7", "evt_pg_6", "evt_pg_5", "evt_pg_4", "evt_pg_3", "evt_pg_2"]);
      assert.deepEqual(thirdIds, ["evt_pg_1"]);

      const walked = [...firstIds, ...secondIds, ...thirdIds];
      assert.equal(walked.length, 21, "walking every page must yield every record exactly once");
      assert.equal(new Set(walked).size, 21, "no record appears on two pages");

      assert.equal(
        Math.min(...first.events.map((event) => event.sequence)),
        Math.max(...second.events.map((event) => event.sequence)) + 1,
        "page 2 starts immediately after page 1 ends",
      );
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: page sizes 50 and 100 change the returned rows and the page count",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 101);

      const at50 = await fetchPage(harness.baseUrl, "page=1&pageSize=50");
      assert.equal(at50.totalPages, 3);
      assert.equal(at50.events.length, 50);
      const lastAt50 = await fetchPage(harness.baseUrl, "page=3&pageSize=50");
      assert.equal(lastAt50.page, 3);
      assert.equal(lastAt50.events.length, 1, "101 = 50 + 50 + 1");

      const at100 = await fetchPage(harness.baseUrl, "page=1&pageSize=100");
      assert.equal(at100.totalPages, 2);
      assert.equal(at100.events.length, 100);
      const lastAt100 = await fetchPage(harness.baseUrl, "page=2&pageSize=100");
      assert.equal(lastAt100.events.length, 1);
      assert.equal(lastAt100.nextCursor, null);
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: a page past the end is clamped to the last page instead of returning nothing",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 21);
      const overflow = await fetchPage(harness.baseUrl, "page=99&pageSize=10");
      assert.equal(overflow.page, 3, "page 99 of 3 is clamped to the last page");
      assert.equal(overflow.totalPages, 3);
      assert.equal(overflow.events.length, 1);
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: sorting applies to the whole dataset across pages",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 30);
      const collator = new Intl.Collator("en", { sensitivity: "base" });

      const pages: EventPage[] = [];
      for (let page = 1; page <= 3; page += 1) {
        const result = await fetchPage(harness.baseUrl, `page=${page}&pageSize=10&sort=eventType&direction=asc`);
        assert.equal(result.sort, "eventType");
        assert.equal(result.direction, "asc");
        pages.push(result);
      }

      const types = pages.flatMap((page) => page.events.map((event) => event.eventType));
      assert.equal(types.length, 30, "sorting must not drop records across pages");
      assert.deepEqual(types, [...types].sort((left, right) => collator.compare(left, right)));
      assert.equal(new Set(pages.flatMap((page) => page.events.map((event) => event.id))).size, 30);

      const ascending = await fetchPage(harness.baseUrl, "page=1&pageSize=10&sort=timestamp&direction=asc");
      const lastAscending = await fetchPage(harness.baseUrl, "page=3&pageSize=10&sort=timestamp&direction=asc");
      const oldest = ascending.events[0];
      const newest = lastAscending.events.at(-1);
      if (oldest === undefined || newest === undefined) {
        assert.fail("ascending timestamp pages must both contain records");
      }
      assert.ok(
        oldest.timestamp < newest.timestamp,
        "the oldest record is on page 1 and the newest on the last page when sorting ascending",
      );
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: filters change the total page count and the page contents",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 30);

      const createdOnly = await fetchPage(harness.baseUrl, "page=1&pageSize=10&eventType=task.created");
      assert.equal(createdOnly.total, 10, "every third seeded event is task.created");
      assert.equal(createdOnly.totalPages, 1, "10 filtered records is a single page");
      assert.equal(createdOnly.events.length, 10);
      for (const event of createdOnly.events) {
        assert.equal(event.eventType, "task.created", "a filtered page must not contain other types");
      }

      const taskAggregates = await fetchPage(harness.baseUrl, "page=1&pageSize=10&aggregateType=task");
      assert.equal(taskAggregates.total, 15);
      assert.equal(taskAggregates.totalPages, 2);

      const searched = await fetchPage(harness.baseUrl, "page=1&pageSize=10&q=aggregate_7");
      assert.equal(searched.total, 1, "aggregate_7 matches exactly one record");
      assert.equal(searched.totalPages, 1);
      assert.equal(searched.events.length, 1);
      assert.equal(searched.events[0]?.id, "evt_pg_7");
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: an empty result set reports one page and no rows",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 21);
      const empty = await fetchPage(harness.baseUrl, "page=1&pageSize=10&q=nothing-matches-this");
      assert.equal(empty.total, 0);
      assert.equal(empty.totalPages, 1, "an empty log still has a single, empty page");
      assert.equal(empty.page, 1);
      assert.equal(empty.events.length, 0);
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: invalid page and page size values are rejected, not silently ignored",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 11);
      for (const query of ["page=0", "page=abc", "page=1.5", "pageSize=20", "pageSize=1000", "pageSize=0"]) {
        const response = await getJson(`${harness.baseUrl}/api/analytics/events?${RANGE}&${query}`);
        assert.equal(response.status, 400, `${query} must be rejected with 400`);
      }
    } finally {
      await harness.close();
    }
  },
);

void test(
  "events pagination: a page request never falls back to the legacy cursor slice",
  { timeout: 20_000 },
  async () => {
    const harness = await startHarness();
    try {
      seedEvents(harness.dbPath, 132);

      // Mixing the two modes is a contract violation, not a silent fallback.
      const mixed = await getJson(`${harness.baseUrl}/api/analytics/events?${RANGE}&page=1&pageSize=10&limit=50`);
      assert.equal(mixed.status, 400, "cursor/limit cannot be combined with page/pageSize");

      // Walking every page keeps each page within the requested size and covers
      // the whole dataset exactly once.
      const seen: string[] = [];
      for (let page = 1; page <= 14; page += 1) {
        const result = await fetchPage(harness.baseUrl, `page=${page}&pageSize=10`);
        assert.equal(result.page, page);
        assert.equal(result.pageSize, 10);
        assert.ok(result.events.length <= 10, `page ${page} returned ${result.events.length} rows`);
        seen.push(...result.events.map((event) => event.id));
      }
      assert.equal(seen.length, 132, "every record appears exactly once across the 14 pages");
      assert.equal(new Set(seen).size, 132, "no record is duplicated across pages");
    } finally {
      await harness.close();
    }
  },
);
