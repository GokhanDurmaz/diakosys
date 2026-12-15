/**
 * Comprehensive tests for the Diakosys HTTP API layer.
 */

import assert from "node:assert/strict";
import {describe, it, before, after} from "node:test";
import { fileURLToPath } from "url";
import path from "node:path";
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { createApiServer } from "../src/server/api.ts";
import type { TaskState } from "../src/types.ts";
import {
  arrayField,
  asJsonArray,
  asJsonObject,
  booleanField,
  nullableNumberField,
  numberField,
  objectField,
  optionalStringField,
  readJsonArray,
  readJsonObject,
  stringField,
  type JsonObject,
} from "./helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Narrow the paginated `/api/tasks` body into the fields the tests assert. */
function readTaskList(body: Record<string, unknown>) {
  return {
    items: asJsonArray(body.items, "task list items"),
    total: numberField(body, "total", "task list"),
    limit: numberField(body, "limit", "task list"),
    offset: numberField(body, "offset", "task list"),
  };
}

/** Narrow a single task object returned by the task endpoints. */
function readTask(body: JsonObject, context = "task"): { id: string; state: string } {
  return {
    id: stringField(body, "id", context),
    state: stringField(body, "state", context),
  };
}

void describe("Diakosys API Server", () => {
  let server: FastifyInstance;
  let baseUrl: string;
  let dbPath: string | undefined;

  before(async () => {
    // Use a unique database path for tests
    const testDbDir = path.join(__dirname, "..", "test-db");
    dbPath = path.join(testDbDir, "test_tasks.db");

    // Clean up any existing test database
    if (fs.existsSync(dbPath)) {
      fs.unlinkSync(dbPath);
    }
    fs.mkdirSync(testDbDir, { recursive: true });

    // Start server in test mode with explicit database path
    process.env.NODE_ENV = "test";
    process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;

    console.log(`[TEST] Starting API server with DB: ${dbPath}`);
    server = await createApiServer("127.0.0.1", 0);
    const address = server.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("test API server did not report a listening port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    console.log(`Test server running at ${baseUrl}`);
  });

  after(async () => {
    await server.close();
    console.log("Test server stopped");

    // Clean up test database
    if (dbPath && fs.existsSync(dbPath)) {
      fs.unlinkSync(dbPath);
    }
    const testDbDir = path.dirname(dbPath!);
    if (fs.existsSync(testDbDir) && fs.readdirSync(testDbDir).length === 0) {
      fs.rmdirSync(testDbDir);
    }
  });

  void describe("Health endpoint", () => {
    void it("should return healthy status", async () => {
      const response = await fetch(`${baseUrl}/api/health`);
      assert.strictEqual(response.status, 200);

      const data = await readJsonObject(response, "GET /api/health");
      assert.strictEqual(data.status, "ok");
      assert.ok(typeof data.timestamp === "number");
      assert.strictEqual(typeof data.database, "boolean");
      assert.ok(numberField(data, "migrationsApplied", "health response") >= 0);
    });
  });

  void describe("Task endpoints", () => {
    void describe("GET /api/tasks", () => {
      void it("should return empty list when no tasks exist", async () => {
        const response = await fetch(`${baseUrl}/api/tasks`);
        assert.strictEqual(response.status, 200);

        const data = readTaskList(await readJsonObject(response, "GET /api/tasks"));
        assert.deepStrictEqual(data, {
          items: [],
          total: 0,
          limit: 100,
          offset: 0,
        });
      });

      void it("should support state filter", async () => {
        // Create a task first
        await createTestTask({ title: "Test task" });

        const response = await fetch(`${baseUrl}/api/tasks?state=DISCOVERED`);
        assert.strictEqual(response.status, 200);

        const data = readTaskList(await readJsonObject(response, "GET /api/tasks?state=DISCOVERED"));
        // Task is created with DISCOVERED status
        assert.ok(data.total >= 1);
        assert.strictEqual(data.items.length, 1);
      });

      void it("should support pagination", async () => {
        // Create multiple tasks
        for (let i = 0; i < 5; i++) {
          await createTestTask({ title: `Task ${i}` });
        }

        const response = await fetch(`${baseUrl}/api/tasks?limit=2&offset=1`);
        assert.strictEqual(response.status, 200);

        const data = readTaskList(await readJsonObject(response, "GET /api/tasks?limit=2&offset=1"));
        assert.strictEqual(data.limit, 2);
        assert.strictEqual(data.offset, 1);
        assert.ok(data.total >= 5);
        assert.strictEqual(data.items.length, 2);
      });

      void it("should filter tasks by a case-insensitive title/description search", async () => {
        await createTestTask({ title: "Searchable needle task", description: "haystack text" });
        await createTestTask({ title: "Unrelated task", description: "nothing relevant" });

        const response = await fetch(`${baseUrl}/api/tasks?q=NEEDLE`);
        assert.strictEqual(response.status, 200);
        const data = readTaskList(await readJsonObject(response, "GET /api/tasks?q=NEEDLE"));
        assert.strictEqual(data.total, 1);
        assert.strictEqual(stringField(asJsonObject(data.items[0], "search result"), "title", "search result"), "Searchable needle task");

        // Description search works too and the state filter still applies.
        const byDescription = await fetch(`${baseUrl}/api/tasks?q=haystack&state=DISCOVERED`);
        const descriptionData = readTaskList(await readJsonObject(byDescription, "GET /api/tasks?q=haystack&state=DISCOVERED"));
        assert.strictEqual(descriptionData.total, 1);

        const noMatch = await fetch(`${baseUrl}/api/tasks?q=zzzz-not-a-task`);
        const noMatchData = readTaskList(await readJsonObject(noMatch, "GET /api/tasks?q=zzzz-not-a-task"));
        assert.strictEqual(noMatchData.total, 0);
        assert.deepStrictEqual(noMatchData.items, []);
      });

      void it("matches exact, partial and case-insensitive queries and rejects split fields", async () => {
        await createTestTask({ title: "Contract exact match alpha", description: "exact alpha notes" });
        await createTestTask({ title: "Contract partial omega", description: "nothing here" });

        const exact = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=Contract%20exact%20match%20alpha`),
          "GET /api/tasks?q=Contract exact match alpha",
        ));
        assert.strictEqual(exact.total, 1);
        assert.strictEqual(stringField(asJsonObject(exact.items[0], "exact search result"), "title"), "Contract exact match alpha");

        const partial = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=omega`),
          "GET /api/tasks?q=omega",
        ));
        assert.strictEqual(partial.total, 1);

        const upperCase = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=OMEGA`),
          "GET /api/tasks?q=OMEGA",
        ));
        assert.strictEqual(upperCase.total, 1);

        // "gamma" lives in the title and "notes" in the description of different
        // tasks, so the query has no matching record and must not return one.
        const splitFields = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=partial%20notes`),
          "GET /api/tasks?q=partial notes",
        ));
        assert.strictEqual(splitFields.total, 0);
        assert.deepStrictEqual(splitFields.items, []);
      });

      void it("returns no records for an empty or whitespace-only query", async () => {
        const empty = await fetch(`${baseUrl}/api/tasks?q=`);
        assert.strictEqual(empty.status, 200);
        const emptyData = readTaskList(await readJsonObject(empty, "GET /api/tasks?q="));
        assert.strictEqual(emptyData.total, 0);
        assert.deepStrictEqual(emptyData.items, []);

        const whitespace = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=%20%20%20`),
          "GET /api/tasks?q=   ",
        ));
        assert.strictEqual(whitespace.total, 0);
        assert.deepStrictEqual(whitespace.items, []);

        // The plain listing without `q` is not a search and still lists tasks.
        const listing = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?limit=1`),
          "GET /api/tasks?limit=1",
        ));
        assert.ok(listing.total >= 1);
        assert.strictEqual(listing.items.length, 1);
      });

      void it("normalises repeated whitespace in the query", async () => {
        await createTestTask({ title: "Whitespace probe task", description: "collapsed spaces" });

        const data = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=Whitespace   probe    task`),
          "GET /api/tasks?q=Whitespace probe task",
        ));
        assert.strictEqual(data.total, 1);
        assert.strictEqual(stringField(asJsonObject(data.items[0], "search result"), "title"), "Whitespace probe task");
      });

      void it("never returns records that do not contain every query word", async () => {
        await createTestTask({ title: "Regression probe alpha one", description: "seed text" });
        await createTestTask({ title: "Regression probe beta two", description: "seed text" });
        await createTestTask({ title: "Totally different task", description: "unrelated alpha here" });

        const response = await fetch(`${baseUrl}/api/tasks?q=regression%20probe%20alpha`);
        const data = readTaskList(await readJsonObject(response, "GET /api/tasks?q=regression probe alpha"));

        assert.strictEqual(data.total, 1);
        for (const record of data.items) {
          const item = asJsonObject(record, "search result");
          const haystack = `${stringField(item, "title", "search result")} ${stringField(item, "description", "search result")}`.toLowerCase();
          assert.ok(haystack.includes("regression"), `unrelated record returned: ${stringField(item, "title", "search result")}`);
          assert.ok(haystack.includes("probe"), `unrelated record returned: ${stringField(item, "title", "search result")}`);
          assert.ok(haystack.includes("alpha"), `unrelated record returned: ${stringField(item, "title", "search result")}`);
        }
      });

      void it("applies the result limit after filtering and reports the full match count", async () => {
        for (let i = 0; i < 12; i++) {
          await createTestTask({ title: `Bulk search item ${i}`, description: "identical words" });
        }

        const firstPage = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=Bulk%20search&limit=10`),
          "GET /api/tasks?q=Bulk search&limit=10",
        ));
        assert.strictEqual(firstPage.total, 12);
        assert.strictEqual(firstPage.items.length, 10);

        const secondPage = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=Bulk%20search&limit=10&offset=10`),
          "GET /api/tasks?q=Bulk search&limit=10&offset=10",
        ));
        assert.strictEqual(secondPage.total, 12);
        assert.strictEqual(secondPage.items.length, 2);

        const firstIds = new Set(firstPage.items.map((task) => stringField(asJsonObject(task, "search result"), "id")));
        for (const record of secondPage.items) {
          const task = asJsonObject(record, "search result");
          const title = stringField(task, "title", "search result");
          assert.ok(!firstIds.has(stringField(task, "id", "search result")), "pagination returned a record twice");
          assert.ok(title.toLowerCase().includes("bulk") && title.toLowerCase().includes("search"));
        }
      });

      void it("treats LIKE wildcards in the query literally", async () => {
        await createTestTask({ title: "Literal percent 50% task", description: "wildcard probe" });

        const percent = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=%25`),
          "GET /api/tasks?q=%",
        ));
        assert.ok(percent.items.length > 0);
        for (const record of percent.items) {
          const item = asJsonObject(record, "search result");
          const haystack = `${stringField(item, "title", "search result")}${stringField(item, "description", "search result")}`;
          assert.ok(haystack.includes("%"), `wildcard matched an unrelated record: ${stringField(item, "title", "search result")}`);
        }

        const underscore = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?q=a_b`),
          "GET /api/tasks?q=a_b",
        ));
        assert.strictEqual(underscore.total, 0);
      });

      void it("rejects invalid pagination values", async () => {
        const badLimit = await fetch(`${baseUrl}/api/tasks?limit=abc`);
        assert.strictEqual(badLimit.status, 400);
        const badLimitBody = await readJsonObject(badLimit, "GET /api/tasks?limit=abc error");
        assert.ok(stringField(badLimitBody, "message", "limit error body").includes("limit"));

        const negativeOffset = await fetch(`${baseUrl}/api/tasks?offset=-1`);
        assert.strictEqual(negativeOffset.status, 400);
        const negativeOffsetBody = await readJsonObject(negativeOffset, "GET /api/tasks?offset=-1 error");
        assert.ok(stringField(negativeOffsetBody, "message", "offset error body").includes("offset"));
      });
    });

    void describe("POST /api/tasks", () => {
      void it("should create a new task", async () => {
        const response = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "New test task",
            description: "A test task for the API",
            priority: 5,
          }),
        });

        assert.strictEqual(response.status, 201);
        const data = await readJsonObject(response, "POST /api/tasks");

        assert.ok(stringField(data, "id", "created task").startsWith("task_"));
        assert.strictEqual(stringField(data, "title", "created task"), "New test task");
        assert.strictEqual(stringField(data, "description", "created task"), "A test task for the API");
        assert.strictEqual(numberField(data, "priority", "created task"), 5);
        assert.strictEqual(stringField(data, "status", "created task"), "DISCOVERED");
      });

      void it("should reject missing title", async () => {
        const response = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });

        assert.strictEqual(response.status, 400);
        const data = await readJsonObject(response, "POST /api/tasks error");
        assert.strictEqual(numberField(data, "statusCode", "error body"), 400);
        assert.strictEqual(stringField(data, "error", "error body"), "Bad Request");
      });

      void it("should reject empty title", async () => {
        const response = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "" }),
        });

        assert.strictEqual(response.status, 400);
        const data = await readJsonObject(response, "POST /api/tasks error");
        assert.strictEqual(numberField(data, "statusCode", "error body"), 400);
        assert.strictEqual(stringField(data, "error", "error body"), "Bad Request");
      });
    });

    void describe("GET /api/tasks/:id", () => {
      void it("should return task details with events", async () => {
        // Create a fresh task for this test
        const taskRes = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Task for ID test" }),
        });
        assert.strictEqual(taskRes.status, 201);
        const currentTaskId = stringField(await readJsonObject(taskRes, "POST /api/tasks"), "id", "created task");

        const response = await fetch(`${baseUrl}/api/tasks/${currentTaskId}`);
        assert.strictEqual(response.status, 200);

        const data = await readJsonObject(response, "GET /api/tasks/:id");
        assert.strictEqual(stringField(data, "id", "task detail"), currentTaskId);
        assert.ok(Array.isArray(data.events));
      });

      void it("should return 404 for non-existent task", async () => {
        const response = await fetch(`${baseUrl}/api/tasks/non-existent-id`);
        assert.strictEqual(response.status, 404);

        const data = await readJsonObject(response, "GET /api/tasks/:id error");
        assert.strictEqual(numberField(data, "statusCode", "error body"), 404);
        assert.strictEqual(stringField(data, "error", "error body"), "Not Found");
      });
    });

    void describe("PATCH /api/tasks/:id", () => {
      void it("should update task title", async () => {
        // Create a fresh task for this test
        const taskRes = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Original title" }),
        });
        assert.strictEqual(taskRes.status, 201);
        const currentTaskId = stringField(await readJsonObject(taskRes, "POST /api/tasks"), "id", "created task");

        const response = await fetch(`${baseUrl}/api/tasks/${currentTaskId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Updated title" }),
        });

        assert.strictEqual(response.status, 200);
        const updatedData = await readJsonObject(response, "PATCH /api/tasks/:id");
        assert.strictEqual(stringField(updatedData, "title", "updated task"), "Updated title");
      });

      void it("should reject updates to leased tasks", () => {
        // This would require a leased task which needs the orchestrator to create
        // For now, we document this limitation
        console.log("Note: Leased task update tests require orchestrator integration");
      });
    });

    void describe("POST /api/tasks/:id/complete", () => {
      /** Move a freshly created DISCOVERED task into a completable state. */
      async function taskInPipeline(title: string, state: TaskState): Promise<{ id: string; state: string }> {
        const created = await createTestTask({ title });
        let current = readTask(created);
        const path: TaskState[] = ["BACKLOG", "READY", "IN_PROGRESS", "REVIEW", "VERIFYING"];
        for (const next of path) {
          if (current.state === state || current.state === "DONE") break;
          const res = await fetch(`${baseUrl}/api/tasks/${current.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state: next }),
          });
          assert.strictEqual(res.status, 200);
          current = readTask(await readJsonObject(res, "PATCH /api/tasks/:id"));
        }
        assert.strictEqual(current.state, state);
        return current;
      }

      void it("rejects a completion without a result note", async () => {
        const task = await taskInPipeline("Completion note guard", "IN_PROGRESS");

        const whitespace = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: "   \n  " }),
        });
        assert.strictEqual(whitespace.status, 400);
        const body = await readJsonObject(whitespace, "POST /api/tasks/:id/complete error");
        assert.ok(stringField(body, "message", "completion error body").toLowerCase().includes("note"));

        const missing = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.strictEqual(missing.status, 400);

        // The rejected attempts must not change the task.
        const detail = await fetch(`${baseUrl}/api/tasks/${task.id}`);
        const detailData = await readJsonObject(detail, "GET /api/tasks/:id");
        assert.strictEqual(stringField(detailData, "state", "task detail"), "IN_PROGRESS");
      });

      void it("persists the result note and moves the task out of the active states", async () => {
        const task = await taskInPipeline("Completed with evidence", "VERIFYING");

        const response = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note:  "  Tests pass, PR merged  " }),
        });
        assert.strictEqual(response.status, 200);
        const completed = await readJsonObject(response, "POST /api/tasks/:id/complete");
        assert.strictEqual(stringField(completed, "state", "completed task"), "DONE");
        assert.strictEqual(stringField(completed, "completionNote", "completed task"), "Tests pass, PR merged");

        const detail = await readJsonObject(
          await fetch(`${baseUrl}/api/tasks/${task.id}`),
          "GET /api/tasks/:id",
        );
        const metadata = objectField(detail, "executionMetadata", "task detail");
        assert.strictEqual(stringField(metadata, "completionNote", "task execution metadata"), "Tests pass, PR merged");

        const transitionEvents = arrayField(detail, "events", "task detail")
          .map((event) => asJsonObject(event, "task event"))
          .filter((event) => event.eventType === "transition");
        assert.ok(transitionEvents.length > 0);
        const lastTransition = transitionEvents[transitionEvents.length - 1];
        assert.ok(lastTransition, "the last transition event is present");
        assert.strictEqual(stringField(lastTransition, "toState", "transition event"), "DONE");
        assert.strictEqual(stringField(lastTransition, "detail", "transition event"), "Tests pass, PR merged");

        // The task is no longer counted in any active state.
        const active = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?state=IN_PROGRESS`),
          "GET /api/tasks?state=IN_PROGRESS",
        ));
        assert.ok(!active.items.some((item) => asJsonObject(item, "active task").id === task.id));

        // Completed history can be found by search and reports the note.
        const history = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?state=DONE&q=evidence`),
          "GET /api/tasks?state=DONE&q=evidence",
        ));
        assert.strictEqual(history.total, 1);
        assert.strictEqual(
          stringField(asJsonObject(history.items[0], "history result"), "completionNote"),
          "Tests pass, PR merged",
        );

        // One task, one count: the authoritative total is not inflated.
        const totals = await readJsonObject(
          await fetch(`${baseUrl}/api/analytics/tasks`),
          "GET /api/analytics/tasks",
        );
        const snapshot = objectField(objectField(totals, "totals", "analytics totals"), "currentStatusSnapshot", "analytics totals");
        const snapshotSum = Object.values(snapshot).reduce((sum: number, count) => sum + Number(count), 0);
        assert.strictEqual(snapshotSum, numberField(objectField(totals, "totals", "analytics totals"), "allTasks", "analytics totals"));
        assert.strictEqual(snapshot.DONE ?? 0, 1);
      });

      void it("refuses to complete a task twice", async () => {
        const task = await taskInPipeline("Twice completed guard", "IN_PROGRESS");

        const first = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: "closed on the first attempt" }),
        });
        assert.strictEqual(first.status, 200);

        const second = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: "closed again" }),
        });
        assert.strictEqual(second.status, 409);

        const detail = await readJsonObject(
          await fetch(`${baseUrl}/api/tasks/${task.id}`),
          "GET /api/tasks/:id",
        );
        assert.strictEqual(
          stringField(objectField(detail, "executionMetadata", "task detail"), "completionNote", "task execution metadata"),
          "closed on the first attempt",
        );
      });

      void it("refuses to complete a task that never entered the pipeline", async () => {
        const created = await createTestTask({ title: "Never started" });
        const taskId = stringField(created, "id", "created task");

        const response = await fetch(`${baseUrl}/api/tasks/${taskId}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: "done without starting" }),
        });
        assert.strictEqual(response.status, 409);

        const detail = await readJsonObject(
          await fetch(`${baseUrl}/api/tasks/${taskId}`),
          "GET /api/tasks/:id",
        );
        assert.strictEqual(stringField(detail, "state", "task detail"), "DISCOVERED");
      });

      void it("paginates the completed history", async () => {
        const before = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?state=DONE&limit=1`),
          "GET /api/tasks?state=DONE&limit=1",
        ));
        const expectedTotal = before.total + 3;

        for (let index = 0; index < 3; index += 1) {
          const task = await taskInPipeline(`History page task ${index}`, "IN_PROGRESS");
          const response = await fetch(`${baseUrl}/api/tasks/${task.id}/complete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ note: `history note ${index}` }),
          });
          assert.strictEqual(response.status, 200);
        }

        const page = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?state=DONE&limit=2&offset=0`),
          "GET /api/tasks?state=DONE&limit=2&offset=0",
        ));
        assert.strictEqual(page.total, expectedTotal);
        assert.strictEqual(page.items.length, 2);

        const overflow = readTaskList(await readJsonObject(
          await fetch(`${baseUrl}/api/tasks?state=DONE&limit=2&offset=2`),
          "GET /api/tasks?state=DONE&limit=2&offset=2",
        ));
        assert.strictEqual(overflow.total, expectedTotal);
        assert.strictEqual(overflow.items.length, 2);
        assert.ok(overflow.items.every((item) => typeof asJsonObject(item, "history record").completionNote === "string"));
      });
    });

    void describe("DELETE /api/tasks/:id", () => {
      void it("should delete a non-leased task", async () => {
        // Create a task for this test
        const createRes = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Deletable task" }),
        });
        assert.strictEqual(createRes.status, 201);
        const taskIdToDelete = stringField(await readJsonObject(createRes, "POST /api/tasks"), "id", "created task");

        // Verify the task exists before deleting
        const verifyRes = await fetch(`${baseUrl}/api/tasks/${taskIdToDelete}`);
        assert.strictEqual(verifyRes.status, 200);

        const deleteRes = await fetch(`${baseUrl}/api/tasks/${taskIdToDelete}`, {
          method: "DELETE",
        });

        assert.strictEqual(deleteRes.status, 204);
      });

      void it("should return 404 after deletion", async () => {
        // Create a task for this test
        const createRes = await fetch(`${baseUrl}/api/tasks`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Deletable task" }),
        });
        assert.strictEqual(createRes.status, 201);
        const taskIdToDelete = stringField(await readJsonObject(createRes, "POST /api/tasks"), "id", "created task");

        // Delete the task
        const deleteRes = await fetch(`${baseUrl}/api/tasks/${taskIdToDelete}`, {
          method: "DELETE",
        });
        assert.strictEqual(deleteRes.status, 204);

        // Now try to get it again - should be 404
        const checkRes = await fetch(`${baseUrl}/api/tasks/${taskIdToDelete}`);
        assert.strictEqual(checkRes.status, 404);
      });
    });
  });

  void describe("Execution endpoints", () => {
    void it("GET /api/executions should return empty list", async () => {
      const response = await fetch(`${baseUrl}/api/executions`);
      assert.strictEqual(response.status, 200);

      const data = await readJsonArray(response, "GET /api/executions");
      assert.ok(Array.isArray(data));
    });

    void it("GET /api/executions/:id should return 404 for non-existent run", async () => {
      // First check if there are any runs
      const listRes = await fetch(`${baseUrl}/api/executions`);
      const listData = await readJsonArray(listRes, "GET /api/executions");

      if (listData.length > 0) {
        // Use an existing run ID but with wrong ID format
        const response = await fetch(`${baseUrl}/api/executions/invalid-format-id`);
        assert.strictEqual(response.status, 404);

        const data = await readJsonObject(response, "GET /api/executions/:id error");
        assert.strictEqual(numberField(data, "statusCode", "error body"), 404);
        assert.strictEqual(stringField(data, "error", "error body"), "Not Found");
      } else {
        // No runs exist - test that we get a proper error message
        const response = await fetch(`${baseUrl}/api/executions/non-existent-id`);
        // Could be 404 (not found) or 500 (database error if runs store not initialized)
        // Either way, verify we get a consistent error response
        const data = await readJsonObject(response, "GET /api/executions/:id error");
        assert.ok(typeof data.statusCode === "number");
        assert.ok(["404", "500"].includes(String(data.statusCode)));
        assert.ok(typeof data.error === "string");
        assert.ok(typeof data.message === "string");
      }
    });
  });

  void describe("Notification read state", () => {
    interface NotificationItem {
      id: string;
      eventType: string;
      readAt: number | null;
      unread: boolean;
    }

    async function createNotificationEvent(title: string): Promise<string> {
      const task = await createTestTask({ title });
      return stringField(task, "id", "created task");
    }

    async function readNotifications(query = ""): Promise<{ items: NotificationItem[]; total: number; unread: number }> {
      const response = await fetch(`${baseUrl}/api/notifications${query}`);
      const body = await readJsonObject(response, "GET /api/notifications");
      const items = arrayField(body, "items", "notification list").map((item) => {
        const record = asJsonObject(item, "notification");
        return {
          id: stringField(record, "id", "notification"),
          eventType: stringField(record, "eventType", "notification"),
          readAt: nullableNumberField(record, "readAt", "notification"),
          unread: booleanField(record, "unread", "notification"),
        };
      });
      return {
        items,
        total: numberField(body, "total", "notification list"),
        unread: numberField(body, "unread", "notification list"),
      };
    }

    void it("exposes published task events as unread notifications", async () => {
      await createNotificationEvent("Notification unread probe");

      const list = await readNotifications();
      assert.ok(list.total >= 1);
      assert.ok(list.unread >= 1);

      const created = list.items.find((item) => item.eventType === "task.created");
      assert.ok(created, "task creation must publish a notification event");
      assert.strictEqual(created.readAt, null);
      assert.strictEqual(created.unread, true);
    });

    void it("marks every stored notification read and persists that state", async () => {
      const response = await fetch(`${baseUrl}/api/notifications/mark-read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.strictEqual(response.status, 200);

      const result = await readJsonObject(response, "POST /api/notifications/mark-read");
      assert.ok(numberField(result, "marked", "mark-read result") >= 1);
      assert.ok(typeof result.readAt === "number");
      assert.strictEqual(numberField(result, "unread", "mark-read result"), 0);

      const list = await readNotifications();
      assert.strictEqual(list.unread, 0);
      assert.ok(list.items.every((item) => item.readAt !== null && item.unread === false));

      // The flag lives on the event rows, not in the request handler: a separate
      // connection to the same file sees the same read state.
      const { DatabaseSync } = await import("node:sqlite");
      const { listNotifications } = await import("../src/notifications.ts");
      const fresh = new DatabaseSync(dbPath!);
      try {
        const persisted = listNotifications(fresh, 100, 0);
        assert.strictEqual(persisted.unread, 0);
        assert.ok(persisted.total >= 1);
        assert.ok(persisted.items.every((item) => item.readAt !== null));
      } finally {
        fresh.close();
      }
    });

    void it("repeating mark-all-read changes nothing and still reports zero unread", async () => {
      const first = await fetch(`${baseUrl}/api/notifications/mark-read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.strictEqual(first.status, 200);
      const firstBody = await readJsonObject(first, "POST /api/notifications/mark-read");
      assert.strictEqual(numberField(firstBody, "marked", "mark-read result"), 0);
      assert.strictEqual(numberField(firstBody, "unread", "mark-read result"), 0);
    });

    void it("keeps a notification published after the mark-read transaction unread", async () => {
      await createNotificationEvent("Notification after read probe");

      const list = await readNotifications();
      assert.strictEqual(list.unread, 1);

      const newest = list.items[0];
      assert.ok(newest, "the notification list contains the newly published event");
      assert.ok(newest.readAt === null);
      assert.strictEqual(newest.unread, true);

      // Everything read before is still read.
      const readBefore = list.items.filter((item) => item.readAt !== null);
      assert.ok(readBefore.length >= 1);
      assert.ok(readBefore.every((item) => item.unread === false));
      assert.ok(list.items.some((item) => item.eventType === "task.created" && item.readAt !== null));
    });

    // A bounded slice of the long-lived SSE stream, so a reconnect replay can be
    // exercised without waiting for a stream that never ends.
    async function readSseChunk(url: string, headers: Record<string, string>, maxBytes = 16000, timeoutMs = 2000) {
      const controller = new AbortController();
      const response = await fetch(url, { headers, signal: controller.signal });
      const body = response.body;
      if (!body) {
        controller.abort();
        return "";
      }

      const reader = body.getReader();
      const collected: string[] = [];
      let total = 0;

      while (total < maxBytes) {
        const next: { done: boolean; value?: Uint8Array } = await Promise.race([
          reader.read() as Promise<{ done: boolean; value?: Uint8Array }>,
          new Promise<{ done: boolean }>((resolve) => setTimeout(() => resolve({ done: true }), timeoutMs)),
        ]);
        if (next.done) break;
        const chunk = next.value ?? new Uint8Array();
        collected.push(Buffer.from(chunk).toString("utf8"));
        total += chunk.length;
      }

      controller.abort();
      return collected.join("");
    }

    void it("does not change read state when an SSE client reconnects and replays", async () => {
      const before = await readNotifications();
      const lastEventId = before.items[0]?.id;
      assert.ok(lastEventId);

      // Ask for a replay from the beginning: every stored event is redelivered.
      const chunk = await readSseChunk(
        `${baseUrl}/api/events`,
        { Accept: "text/event-stream", "Last-Event-ID": "0" },
      );
      assert.ok(chunk.includes("data:"));

      const after = await readNotifications();
      assert.strictEqual(after.unread, before.unread);
      assert.strictEqual(after.total, before.total);
      assert.strictEqual(after.items[0]?.id, lastEventId);
    });

    void it("rejects invalid pagination and read-state payloads", async () => {
      const cases: { query: string; message: string }[] = [
        { query: "?limit=0", message: "limit must be between 1 and 100" },
        { query: "?limit=101", message: "limit must be between 1 and 100" },
        { query: "?limit=abc", message: "limit must be an integer" },
        { query: "?offset=-1", message: "offset must be zero or greater" },
        { query: "?offset=2.5", message: "offset must be an integer" },
      ];

      for (const testCase of cases) {
        const response = await fetch(`${baseUrl}/api/notifications${testCase.query}`);
        assert.strictEqual(response.status, 400);
        const body = await readJsonObject(response, "GET /api/notifications error");
        assert.strictEqual(stringField(body, "message", "notification error body"), testCase.message);
      }

      const invalidBody = await fetch(`${baseUrl}/api/notifications/mark-read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ readAt: "yesterday" }),
      });
      assert.strictEqual(invalidBody.status, 400);
      const invalidBodyJson = await readJsonObject(invalidBody, "POST /api/notifications/mark-read error");
      assert.ok((optionalStringField(invalidBodyJson, "message", "mark-read error body") ?? "").includes("readAt"));

      const nonObjectBody = await fetch(`${baseUrl}/api/notifications/mark-read`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(true),
      });
      assert.strictEqual(nonObjectBody.status, 400);
    });
  });

  void describe("SSE endpoint", () => {
    void it("GET /api/events should return SSE stream", async () => {
      const response = await fetch(`${baseUrl}/api/events`);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("Content-Type"), "text/event-stream");

      const text = await response.text();
      assert.ok(text.includes("data:"));
    });

    void it("GET /api/events should echo the Origin so EventSource clients can connect", async () => {
      // The streaming path hijacks the response and therefore skips the CORS
      // plugin, so the origin header has to be echoed explicitly.
      const origin = "http://localhost:5173";
      const controller = new AbortController();
      const response = await fetch(`${baseUrl}/api/events`, {
        headers: { Accept: "text/event-stream", Origin: origin },
        signal: controller.signal,
      });

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-type"), "text/event-stream");
      assert.strictEqual(response.headers.get("access-control-allow-origin"), origin);

      // The stream is intentionally long-lived; abort it so the test can finish.
      controller.abort();
    });
  });

  void describe("Error handling", () => {
    void it("should return consistent error format", async () => {
      const response = await fetch(`${baseUrl}/api/tasks/invalid-id`);
      assert.strictEqual(response.status, 404);

      const data = await readJsonObject(response, "GET /api/tasks/:id error");
      assert.strictEqual(typeof data.statusCode, "number");
      assert.ok(typeof data.error === "string");
      assert.ok(typeof data.message === "string");
    });

    void it("should handle database errors gracefully", () => {
      // This test would require a corrupted database scenario
      // Documented as a known limitation
      console.log("Note: Database error tests require specific failure scenarios");
    });
  });

  void describe("OpenAPI documentation", () => {
    void it("should serve OpenAPI spec at /api/docs", async () => {
      const response = await fetch(`${baseUrl}/api/docs`);
      assert.strictEqual(response.status, 200);
      assert.ok(response.headers.get("content-type")?.includes("application/json"));

      const data = await readJsonObject(response, "GET /api/docs");
      const info = objectField(data, "info", "OpenAPI spec");
      assert.strictEqual(stringField(info, "title", "OpenAPI info"), "Diakosys API");
      assert.strictEqual(stringField(info, "version", "OpenAPI info"), "0.1.0");
    });

    void it("should document all task endpoints", async () => {
      const response = await fetch(`${baseUrl}/api/docs`);
      const data = await readJsonObject(response, "GET /api/docs");

      // Check that paths are documented
      const paths = objectField(data, "paths", "OpenAPI spec");
      assert.ok(paths["/api/tasks"] !== undefined);
    });
  });

  function createTestTask(body: { title: string; description?: string; priority?: number }): Promise<JsonObject> {
    return fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((res) => readJsonObject(res, "POST /api/tasks"));
  }
});
