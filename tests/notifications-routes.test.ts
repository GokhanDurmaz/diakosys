/**
 * Notification routes through the real application entrypoint.
 *
 * `frontend/vite.config.ts` proxies `/api` to the process started by
 * `npm run server`, i.e. `node src/server/api.ts`. The notification panel can
 * only work if `GET /api/notifications` and `POST /api/notifications/mark-read`
 * are registered by *that* process. Importing `createApiServer` in a unit test
 * does not prove the entrypoint reaches the registration code, so this suite
 * starts the entrypoint as a child process - the same command the developer
 * runs - and probes it over HTTP.
 */

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import {
  arrayField,
  asJsonObject,
  booleanField,
  nullableNumberField,
  numberField,
  stringField,
  type JsonObject,
} from "./helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const dbPath = path.join(repoRoot, "test-db", "notifications-entrypoint.db");

function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address() as { port: number };
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Start the API exactly the way the frontend's proxy expects: the direct
 * entrypoint file, with the port and database taken from the environment.
 */
function startEntrypoint(port: number): ChildProcess {
  const child = spawn("node", [path.join(repoRoot, "src", "server", "api.ts")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      DIAKOSYS_ORCHESTRATOR_DB: dbPath,
      DIAKOSYS_API_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  return child;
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

/** One notification row as the API returns it. */
interface NotificationItem {
  id: string;
  timestamp: number;
  eventType: string;
  readAt: number | null;
  unread: boolean;
}

/** The documented `GET /api/notifications` contract, validated field by field. */
function notificationResponse(body: JsonObject): {
  items: NotificationItem[];
  total: number;
  unread: number;
  limit: number;
  offset: number;
} {
  return {
    items: arrayField(body, "items", "notification response").map((item) => {
      const record = asJsonObject(item, "notification item");
      return {
        id: stringField(record, "id", "notification item"),
        timestamp: numberField(record, "timestamp", "notification item"),
        eventType: stringField(record, "eventType", "notification item"),
        readAt: nullableNumberField(record, "readAt", "notification item"),
        unread: booleanField(record, "unread", "notification item"),
      };
    }),
    total: numberField(body, "total", "notification response"),
    unread: numberField(body, "unread", "notification response"),
    limit: numberField(body, "limit", "notification response"),
    offset: numberField(body, "offset", "notification response"),
  };
}

async function getJson(port: number, route: string): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: response.status, body: asJsonObject(await response.json(), route) };
}

async function postJson(port: number, route: string, body: unknown): Promise<{ status: number; body: JsonObject }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: asJsonObject(await response.json(), route) };
}

void describe("Notification routes via the application entrypoint", () => {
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

  void it("registers GET /api/notifications on the process the frontend proxies to", async () => {
    const { status, body } = await getJson(port, "/api/notifications?limit=20");

    assert.strictEqual(status, 200, "the entrypoint answered 404 for the notification route");
    assert.deepStrictEqual(
      Object.keys(body).sort(),
      ["items", "limit", "offset", "total", "unread"],
      "the notification response contract changed",
    );
    assert.strictEqual(numberField(body, "limit", "notification response"), 20);
    assert.strictEqual(numberField(body, "offset", "notification response"), 0);
    assert.ok(Array.isArray(body.items));
  });

  void it("returns an explicit empty list when no events have been published", async () => {
    const { status, body } = await getJson(port, "/api/notifications?limit=20");

    assert.strictEqual(status, 200);
    const list = notificationResponse(body);
    assert.strictEqual(list.total, 0);
    assert.strictEqual(list.unread, 0);
    assert.deepStrictEqual(list.items, []);
  });

  void it("exposes events created through the API as unread notifications", async () => {
    const created = await postJson(port, "/api/tasks", {
      title: "Entrypoint notification probe",
      description: "publishes a task.created event",
    });
    assert.strictEqual(created.status, 201);

    const { status, body } = await getJson(port, "/api/notifications?limit=20");
    assert.strictEqual(status, 200);
    const list = notificationResponse(body);
    assert.ok(list.total >= 1);
    assert.strictEqual(list.unread, list.total);

    const item = list.items[0];
    assert.ok(item, "the notification list contains the created task event");
    assert.strictEqual(typeof item.id, "string");
    assert.strictEqual(typeof item.timestamp, "number");
    assert.strictEqual(typeof item.eventType, "string");
    assert.strictEqual(item.readAt, null);
    assert.strictEqual(item.unread, true);
  });

  void it("uses the default limit when none is given and honours an explicit one", async () => {
    const withoutLimit = await getJson(port, "/api/notifications");
    assert.strictEqual(withoutLimit.status, 200);
    assert.strictEqual(numberField(withoutLimit.body, "limit", "notification response"), 20);

    const withLimit = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(withLimit.status, 200);
    const limited = notificationResponse(withLimit.body);
    assert.strictEqual(limited.limit, 1);
    assert.strictEqual(limited.items.length, 1);
  });

  void it("pages notifications without double counting or dropping records", async () => {
    for (let i = 0; i < 3; i++) {
      await postJson(port, "/api/tasks", { title: `Notification paging probe ${i}` });
    }

    const first = await getJson(port, "/api/notifications?limit=2&offset=0");
    const second = await getJson(port, "/api/notifications?limit=2&offset=2");

    assert.strictEqual(first.status, 200);
    assert.strictEqual(second.status, 200);
    const firstList = notificationResponse(first.body);
    const secondList = notificationResponse(second.body);
    assert.strictEqual(firstList.total, secondList.total);
    assert.strictEqual(firstList.items.length, 2);
    assert.strictEqual(secondList.items.length, 2);

    const firstIds = firstList.items.map((item) => item.id);
    const secondIds = secondList.items.map((item) => item.id);
    for (const id of secondIds) {
      assert.ok(!firstIds.includes(id), "pagination returned the same notification twice");
    }

    const beyond = await getJson(port, "/api/notifications?limit=2&offset=1000");
    assert.strictEqual(beyond.status, 200);
    const beyondList = notificationResponse(beyond.body);
    assert.strictEqual(beyondList.total, firstList.total);
    assert.deepStrictEqual(beyondList.items, []);
  });

  void it("rejects invalid pagination parameters", async () => {
    const cases: [string, string][] = [
      ["limit=abc", "limit must be an integer"],
      ["limit=0", "limit must be between 1 and 100"],
      ["limit=101", "limit must be between 1 and 100"],
      ["offset=-1", "offset must be zero or greater"],
      ["offset=1.5", "offset must be an integer"],
    ];

    for (const [query, message] of cases) {
      const { status, body } = await getJson(port, `/api/notifications?${query}`);
      assert.strictEqual(status, 400, `invalid parameter ${query} was accepted`);
      const responseMessage = stringField(body, "message", "notification error body");
      assert.ok(responseMessage.includes(message), `unexpected message for ${query}: ${responseMessage}`);
    }
  });

  void it("marks every stored notification read and reports it on a fresh GET", async () => {
    const markRead = await postJson(port, "/api/notifications/mark-read", {});
    assert.strictEqual(markRead.status, 200);
    assert.ok(numberField(markRead.body, "marked", "mark-read result") >= 1);
    assert.strictEqual(numberField(markRead.body, "unread", "mark-read result"), 0);

    const refreshed = await getJson(port, "/api/notifications?limit=20");
    assert.strictEqual(refreshed.status, 200);
    const refreshedItems = notificationResponse(refreshed.body).items;
    for (const item of refreshedItems) {
      assert.strictEqual(item.unread, false);
      assert.strictEqual(typeof item.readAt, "number");
    }

    // Repeating the operation is safe and changes nothing.
    const again = await postJson(port, "/api/notifications/mark-read", {});
    assert.strictEqual(again.status, 200);
    assert.strictEqual(numberField(again.body, "marked", "mark-read result"), 0);
  });

  void it("keeps a notification published after mark-read unread", async () => {
    const before = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(numberField(before.body, "unread", "notification response"), 0);

    await postJson(port, "/api/tasks", { title: "Published after mark-read" });

    const after = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(after.status, 200);
    const afterList = notificationResponse(after.body);
    assert.strictEqual(afterList.unread, 1);
    const newest = afterList.items[0];
    assert.ok(newest, "the newest notification is present");
    assert.strictEqual(newest.unread, true);
    assert.strictEqual(newest.readAt, null);
  });

  void it("keeps read state after the entrypoint is stopped and started again", async () => {
    await stopEntrypoint(child);

    const restartPort = await pickFreePort();
    child = startEntrypoint(restartPort);
    await waitForHealth(restartPort);
    port = restartPort;

    const { status, body } = await getJson(restartPort, "/api/notifications?limit=100");
    assert.strictEqual(status, 200);
    const list = notificationResponse(body);
    assert.ok(list.total >= 5, "the event rows were not reloaded from the persisted database");

    const unread = list.items.filter((item) => item.unread);
    assert.strictEqual(unread.length, 1, "read state was not persisted across reinitialisation");
    const unreadItem = unread[0];
    assert.ok(unreadItem, "the unread notification is present");
    assert.strictEqual(unreadItem.eventType, "task.created");
  });

  void it("does not lose read state when the SSE stream replays history", async () => {
    // The SSE stream stays open, so only the first replayed chunk is read and
    // the connection is then aborted.
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: controller.signal });
    assert.strictEqual(response.status, 200);

    const body = response.body;
    assert.ok(body, "the SSE endpoint returned a body");
    const stream: ReadableStream<Uint8Array> = body;
    const reader = stream.getReader();
    const firstChunk = await reader.read();
    controller.abort();

    assert.ok((firstChunk.value ?? new Uint8Array()).length > 0, "the SSE endpoint replayed no history");

    const { body: listBody } = await getJson(port, "/api/notifications?limit=100");
    const unread = notificationResponse(listBody).items.filter((item) => item.unread);
    assert.strictEqual(unread.length, 1, "replaying history changed persisted read state");
  });
});
