/**
 * Task deletion is a live event, not just a row removal.
 *
 * `frontend/src/pages/Backlog.tsx` removes a card when it receives a
 * `task.deleted` event and `frontend/src/components/layout/header.tsx` renders
 * one in the notification panel, but the DELETE route used to stop at the SQL
 * statement. These tests drive the real entrypoint (`node src/server/api.ts`),
 * the process the frontend proxy talks to, and check both the live SSE stream
 * and the persisted event log.
 */

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import { asJsonObject, arrayField, stringField, type JsonObject } from "./helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const dbPath = path.join(repoRoot, "test-db", "task-deleted-event.db");

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
}

function startEntrypoint(port: number): ChildProcess {
  return spawn("node", [path.join(repoRoot, "src", "server", "api.ts")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DIAKOSYS_ORCHESTRATOR_DB: dbPath,
      DIAKOSYS_API_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForHealth(port: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return;
    } catch {
      // the process is still binding the socket
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`API entrypoint did not become healthy on port ${port}`);
}

async function stopEntrypoint(child: ChildProcess): Promise<void> {
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

/** Event envelope as the SSE stream delivers it. */
interface StreamEvent {
  id: string;
  timestamp: number;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

async function postJson(port: number, route: string, body: unknown): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: asJsonObject(await response.json(), route) };
}

async function getJson(port: number, route: string): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: response.status, body: asJsonObject(await response.json(), route) };
}

async function deleteTask(port: number, id: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/api/tasks/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return response.status;
}

/**
 * SSE subscription. With `live` the connection skips the historical replay, so
 * only events published after it opens arrive; without it the stored log is
 * replayed first, which is how a reconnecting client recovers.
 */
function openEventStream(port: number, live = true): {
  events: StreamEvent[];
  close: () => void;
  waitFor: (predicate: (event: StreamEvent) => boolean, timeoutMs: number) => Promise<StreamEvent | null>;
} {
  const events: StreamEvent[] = [];
  const request = http.get(
    `http://127.0.0.1:${port}/api/events${live ? "?live=1" : ""}`,
    { headers: { Accept: "text/event-stream" } },
    (response) => {
      let buffer = "";
      response.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          if (!dataLine) continue;
          try {
            const parsed: unknown = JSON.parse(dataLine.slice(6));
            const record = asJsonObject(parsed, "SSE event frame");
            events.push({
              id: stringField(record, "id", "SSE event frame"),
              timestamp: Number(record.timestamp),
              eventType: stringField(record, "eventType", "SSE event frame"),
              aggregateType: stringField(record, "aggregateType", "SSE event frame"),
              aggregateId: stringField(record, "aggregateId", "SSE event frame"),
              payload: asJsonObject(record.payload ?? {}, "SSE event payload"),
            });
          } catch {
            // Not an event frame; skip it.
          }
        }
      });
    },
  );

  return {
    events,
    close: () => request.destroy(),
    waitFor: async (predicate, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = events.find(predicate);
        if (match) return match;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    },
  };
}

void describe("DELETE /api/tasks/:id publishes a task.deleted event", () => {
  let port: number;
  let child: ChildProcess;

  before(async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);

    port = await pickFreePort();
    child = startEntrypoint(port);
    await waitForHealth(port);
  });

  after(async () => {
    await stopEntrypoint(child);
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  });

  void it("publishes task.deleted on the live stream with the deleted task's data", async () => {
    const created = await postJson(port, "/api/tasks", {
      title: "Deletion event probe",
      description: "removed over the API while a client is connected",
      state: "DISCOVERED",
      priority: 7,
    });
    assert.strictEqual(created.status, 201, "task creation failed");
    const taskId = stringField(created.body, "id", "created task");

    const stream = openEventStream(port);
    try {
      // Wait until the subscription is registered; publishing before it exists
      // would make the test pass or fail on timing rather than on behaviour.
      await stream.waitFor((event) => event.eventType === "system.connected", 10_000);

      const status = await deleteTask(port, taskId);
      assert.strictEqual(status, 204, "the delete request did not succeed");

      const event = await stream.waitFor(
        (candidate) => candidate.eventType === "task.deleted" && candidate.aggregateId === taskId,
        8_000,
      );

      assert.ok(event, `no task.deleted event reached the live stream (received: ${stream.events.map((e) => e.eventType).join(", ")})`);
      assert.strictEqual(event.aggregateType, "task", "the deleted event must be a task aggregate");
      assert.strictEqual(event.payload.title, "Deletion event probe");
      assert.strictEqual(event.payload.previousState, "DISCOVERED");
    } finally {
      stream.close();
    }
  });

  void it("stores the deleted event so the notification panel can replay it", async () => {
    const created = await postJson(port, "/api/tasks", { title: "Replay probe", state: "BACKLOG" });
    const taskId = stringField(created.body, "id", "created task");
    assert.strictEqual(await deleteTask(port, taskId), 204);

    const { status, body } = await getJson(port, "/api/notifications?limit=50");
    assert.strictEqual(status, 200);
    const notifications = arrayField(body, "items", "notification list").map((item) => asJsonObject(item, "notification item"));
    const deleted = notifications.find(
      (item) => item.eventType === "task.deleted" && item.aggregateId === taskId,
    );
    assert.ok(deleted, "the task.deleted event is missing from the persisted event log");
  });

  void it("removes the task from the store", async () => {
    const created = await postJson(port, "/api/tasks", { title: "Removed from store", state: "READY" });
    const taskId = stringField(created.body, "id", "created task");
    assert.strictEqual(await deleteTask(port, taskId), 204);

    const { status } = await getJson(port, `/api/tasks/${encodeURIComponent(taskId)}`);
    assert.strictEqual(status, 404, "the deleted task is still readable");
  });

  void it("publishes nothing when the task does not exist", async () => {
    const stream = openEventStream(port);
    try {
      const status = await deleteTask(port, "task-that-does-not-exist");
      assert.strictEqual(status, 404);

      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const bogus = stream.events.find(
        (event) => event.eventType === "task.deleted" && event.aggregateId === "task-that-does-not-exist",
      );
      assert.strictEqual(bogus, undefined, "a failed delete must not publish an event");
    } finally {
      stream.close();
    }
  });

  void it("keeps the deletion event ordered after the creation event in replay", async () => {
    const created = await postJson(port, "/api/tasks", { title: "Order probe", state: "DISCOVERED" });
    const taskId = stringField(created.body, "id", "created task");
    assert.strictEqual(await deleteTask(port, taskId), 204);

    // A connection without live=1 replays the stored log, which is how a
    // reconnecting client recovers the deletion.
    const stream = openEventStream(port, false);
    try {
      const created = await stream.waitFor(
        (event) => event.eventType === "task.created" && event.aggregateId === taskId,
        10_000,
      );
      const deleted = await stream.waitFor(
        (event) => event.eventType === "task.deleted" && event.aggregateId === taskId,
        10_000,
      );

      assert.ok(created, "the creation event is not in the replay");
      assert.ok(deleted, "the deletion event is not in the replay");
      assert.ok(
        stream.events.indexOf(deleted) > stream.events.indexOf(created),
        "the deletion must be replayed after the creation",
      );
    } finally {
      stream.close();
    }
  });
});
