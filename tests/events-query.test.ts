/**
 * Frontend Events table query-state tests.
 *
 * The Events page keeps pagination and sorting in URL query parameters and
 * shares the parsing/serialization helpers in frontend/src/utils/events-query.ts
 * between the component and these tests. They run with the backend test runner
 * because the pure module has no DOM or React dependency.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EVENT_PAGE_SIZE,
  DEFAULT_EVENT_SORT,
  buildEventTableParams,
  defaultDirectionForSort,
  isEventPageSize,
  isEventSortColumn,
  isSortDirection,
  nextSortState,
  pageControls,
  parseEventTableQuery,
  visibleEventRange,
} from "../frontend/src/utils/events-query.ts";

void test("events query: absent parameters use page 1, size 10, sequence descending", () => {
  const query = parseEventTableQuery(new URLSearchParams());
  assert.equal(query.page, 1);
  assert.equal(query.pageSize, DEFAULT_EVENT_PAGE_SIZE);
  assert.equal(query.pageSize, 10);
  assert.equal(query.sort, DEFAULT_EVENT_SORT);
  assert.equal(query.sort, "sequence");
  assert.equal(query.direction, "desc");
});

void test("events query: valid URL parameters are parsed without changes", () => {
  const query = parseEventTableQuery(
    new URLSearchParams("page=3&pageSize=50&sort=timestamp&direction=desc"),
  );
  assert.deepEqual(query, {
    page: 3,
    pageSize: 50,
    sort: "timestamp",
    direction: "desc",
  });

  const custom = parseEventTableQuery(
    new URLSearchParams("page=2&pageSize=100&sort=aggregateId&direction=asc"),
  );
  assert.deepEqual(custom, {
    page: 2,
    pageSize: 100,
    sort: "aggregateId",
    direction: "asc",
  });
});

void test("events query: invalid page values fall back to page 1", () => {
  for (const value of ["", "0", "-1", "1.5", "abc", "Infinity"]) {
    const query = parseEventTableQuery(new URLSearchParams({ page: value }));
    assert.equal(query.page, 1, `page=${value}`);
  }
});

void test("events query: unsupported page sizes fall back to the default 10", () => {
  for (const value of ["", "0", "20", "1000", "abc", "-10"]) {
    const query = parseEventTableQuery(new URLSearchParams({ pageSize: value }));
    assert.equal(query.pageSize, 10, `pageSize=${value}`);
  }
  for (const value of ["10", "50", "100"]) {
    assert.equal(isEventPageSize(Number(value)), true, `pageSize=${value}`);
  }
  assert.equal(isEventPageSize(20), false);
});

void test("events query: invalid sort and direction values fall back predictably", () => {
  const unknownSort = parseEventTableQuery(new URLSearchParams("sort=payload&direction=sideways"));
  assert.equal(unknownSort.sort, "sequence");
  assert.equal(unknownSort.direction, "desc");

  // A valid sort with an absent direction starts in that column's natural
  // direction: descending for sequence, ascending for the other columns.
  const timestamp = parseEventTableQuery(new URLSearchParams("sort=timestamp"));
  assert.equal(timestamp.sort, "timestamp");
  assert.equal(timestamp.direction, "asc");
  assert.equal(defaultDirectionForSort("sequence"), "desc");
  assert.equal(defaultDirectionForSort("eventType"), "asc");

  assert.equal(isEventSortColumn("eventType"), true);
  assert.equal(isEventSortColumn("payload"), false);
  assert.equal(isSortDirection("asc"), true);
  assert.equal(isSortDirection("desc"), true);
  assert.equal(isSortDirection("up"), false);
});

void test("events query: clicking the active sort column reverses direction", () => {
  assert.deepEqual(nextSortState({ sort: "sequence", direction: "desc" }, "sequence"), {
    sort: "sequence",
    direction: "asc",
  });
  assert.deepEqual(nextSortState({ sort: "sequence", direction: "asc" }, "sequence"), {
    sort: "sequence",
    direction: "desc",
  });
  assert.deepEqual(nextSortState({ sort: "timestamp", direction: "asc" }, "timestamp"), {
    sort: "timestamp",
    direction: "desc",
  });
});

void test("events query: selecting a new sort column uses its natural direction", () => {
  assert.deepEqual(nextSortState({ sort: "sequence", direction: "desc" }, "eventType"), {
    sort: "eventType",
    direction: "asc",
  });
  assert.deepEqual(nextSortState({ sort: "aggregateId", direction: "desc" }, "timestamp"), {
    sort: "timestamp",
    direction: "asc",
  });
  assert.deepEqual(nextSortState({ sort: "eventType", direction: "asc" }, "sequence"), {
    sort: "sequence",
    direction: "desc",
  });
});

void test("events query: serialization keeps all table state in the URL", () => {
  const params = buildEventTableParams({
    page: 4,
    pageSize: 100,
    sort: "aggregateId",
    direction: "desc",
  });
  assert.equal(params.get("page"), "4");
  assert.equal(params.get("pageSize"), "100");
  assert.equal(params.get("sort"), "aggregateId");
  assert.equal(params.get("direction"), "desc");
  assert.deepEqual(parseEventTableQuery(params), {
    page: 4,
    pageSize: 100,
    sort: "aggregateId",
    direction: "desc",
  });
});

void test("events query: visible range covers first, middle, partial, and empty pages", () => {
  assert.deepEqual(visibleEventRange(1, 10, 122), { start: 1, end: 10 });
  assert.deepEqual(visibleEventRange(2, 10, 122), { start: 11, end: 20 });
  assert.deepEqual(visibleEventRange(13, 10, 122), { start: 121, end: 122 });
  assert.deepEqual(visibleEventRange(1, 100, 12), { start: 1, end: 12 });
  assert.deepEqual(visibleEventRange(1, 10, 0), { start: 0, end: 0 });
  assert.deepEqual(visibleEventRange(4, 50, 100), { start: 0, end: 0 });
});

void test("events query: page size is validated independently of the page number", () => {
  const query = parseEventTableQuery(new URLSearchParams("page=7&pageSize=100"));
  assert.equal(query.page, 7);
  assert.equal(query.pageSize, 100);
  assert.equal(query.sort, "sequence");
  assert.equal(query.direction, "desc");
});

void test("events query: page controls render every page for short logs", () => {
  assert.deepEqual(pageControls(1, 0), []);
  assert.deepEqual(pageControls(1, 1), [1]);
  assert.deepEqual(pageControls(1, 2), [1, 2]);
  assert.deepEqual(pageControls(3, 7), [1, 2, 3, 4, 5, 6, 7]);
  // 7 pages is the widest log that still fits the full list (1 + 2*2 + 2 last).
  assert.deepEqual(pageControls(1, 8), [1, 2, 3, "gap", 8]);
});

void test("events query: page controls keep first, current and last pages reachable", () => {
  assert.deepEqual(pageControls(1, 14), [1, 2, 3, "gap", 14]);
  assert.deepEqual(pageControls(2, 14), [1, 2, 3, 4, "gap", 14]);
  assert.deepEqual(pageControls(7, 14), [1, "gap", 5, 6, 7, 8, 9, "gap", 14]);
  assert.deepEqual(pageControls(13, 14), [1, "gap", 11, 12, 13, 14]);
  assert.deepEqual(pageControls(14, 14), [1, "gap", 12, 13, 14]);
  assert.deepEqual(pageControls(5, 10, 0), [1, "gap", 5, "gap", 10]);
});

void test("events query: page controls never emit an out-of-range or duplicated page", () => {
  for (const totalPages of [1, 2, 3, 8, 11, 14, 40, 101]) {
    for (let current = 1; current <= totalPages; current += 1) {
      const controls = pageControls(current, totalPages);
      const numbers = controls.filter((control) => control !== "gap");
      assert.ok(numbers.includes(1), `page 1 missing for ${totalPages} pages, current ${current}`);
      assert.ok(
        numbers.includes(totalPages),
        `last page missing for ${totalPages} pages, current ${current}`,
      );
      assert.ok(numbers.includes(current), `current page missing for ${current} of ${totalPages}`);
      assert.equal(new Set(numbers).size, numbers.length, `duplicate page numbers emitted`);
      for (const page of numbers) {
        assert.ok(
          Number.isInteger(page) && page >= 1 && page <= totalPages,
          `page ${page} is outside 1..${totalPages}`,
        );
      }
    }
  }
});
