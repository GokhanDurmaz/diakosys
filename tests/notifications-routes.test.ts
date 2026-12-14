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

async function getJson(port: number, route: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`);
  return { status: response.status, body: await response.json() };
}

async function postJson(port: number, route: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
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
    assert.strictEqual(body.limit, 20);
    assert.strictEqual(body.offset, 0);
    assert.ok(Array.isArray(body.items));
  });

  void it("returns an explicit empty list when no events have been published", async () => {
    const { status, body } = await getJson(port, "/api/notifications?limit=20");

    assert.strictEqual(status, 200);
    assert.strictEqual(body.total, 0);
    assert.strictEqual(body.unread, 0);
    assert.deepStrictEqual(body.items, []);
  });

  void it("exposes events created through the API as unread notifications", async () => {
    const created = await postJson(port, "/api/tasks", {
      title: "Entrypoint notification probe",
      description: "publishes a task.created event",
    });
    assert.strictEqual(created.status, 201);

    const { status, body } = await getJson(port, "/api/notifications?limit=20");
    assert.strictEqual(status, 200);
    assert.ok(body.total >= 1);
    assert.strictEqual(body.unread, body.total);

    const item = body.items[0];
    assert.strictEqual(typeof item.id, "string");
    assert.strictEqual(typeof item.timestamp, "number");
    assert.strictEqual(typeof item.eventType, "string");
    assert.strictEqual(item.readAt, null);
    assert.strictEqual(item.unread, true);
  });

  void it("uses the default limit when none is given and honours an explicit one", async () => {
    const withoutLimit = await getJson(port, "/api/notifications");
    assert.strictEqual(withoutLimit.status, 200);
    assert.strictEqual(withoutLimit.body.limit, 20);

    const withLimit = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(withLimit.status, 200);
    assert.strictEqual(withLimit.body.limit, 1);
    assert.strictEqual(withLimit.body.items.length, 1);
  });

  void it("pages notifications without double counting or dropping records", async () => {
    for (let i = 0; i < 3; i++) {
      await postJson(port, "/api/tasks", { title: `Notification paging probe ${i}` });
    }

    const first = await getJson(port, "/api/notifications?limit=2&offset=0");
    const second = await getJson(port, "/api/notifications?limit=2&offset=2");

    assert.strictEqual(first.status, 200);
    assert.strictEqual(second.status, 200);
    assert.strictEqual(first.body.total, second.body.total);
    assert.strictEqual(first.body.items.length, 2);
    assert.strictEqual(second.body.items.length, 2);

    const firstIds = first.body.items.map((item: { id: string }) => item.id);
    const secondIds = second.body.items.map((item: { id: string }) => item.id);
    for (const id of secondIds) {
      assert.ok(!firstIds.includes(id), "pagination returned the same notification twice");
    }

    const beyond = await getJson(port, "/api/notifications?limit=2&offset=1000");
    assert.strictEqual(beyond.status, 200);
    assert.strictEqual(beyond.body.total, first.body.total);
    assert.deepStrictEqual(beyond.body.items, []);
  });

  void it("rejects invalid pagination parameters", async () => {
    const cases = [
      ["limit=abc", "limit must be an integer"],
      ["limit=0", "limit must be between 1 and 100"],
      ["limit=101", "limit must be between 1 and 100"],
      ["offset=-1", "offset must be zero or greater"],
      ["offset=1.5", "offset must be an integer"],
    ];

    for (const [query, message] of cases) {
      const { status, body } = await getJson(port, `/api/notifications?${query}`);
      assert.strictEqual(status, 400, `invalid parameter ${query} was accepted`);
      assert.ok(body.message.includes(message), `unexpected message for ${query}: ${body.message}`);
    }
  });

  void it("marks every stored notification read and reports it on a fresh GET", async () => {
    const markRead = await postJson(port, "/api/notifications/mark-read", {});
    assert.strictEqual(markRead.status, 200);
    assert.ok(markRead.body.marked >= 1);
    assert.strictEqual(markRead.body.unread, 0);

    const refreshed = await getJson(port, "/api/notifications?limit=20");
    assert.strictEqual(refreshed.status, 200);
    assert.strictEqual(refreshed.body.unread, 0);
    for (const item of refreshed.body.items) {
      assert.strictEqual(item.unread, false);
      assert.strictEqual(typeof item.readAt, "number");
    }

    // Repeating the operation is safe and changes nothing.
    const again = await postJson(port, "/api/notifications/mark-read", {});
    assert.strictEqual(again.status, 200);
    assert.strictEqual(again.body.marked, 0);
  });

  void it("keeps a notification published after mark-read unread", async () => {
    const before = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(before.body.unread, 0);

    await postJson(port, "/api/tasks", { title: "Published after mark-read" });

    const after = await getJson(port, "/api/notifications?limit=1");
    assert.strictEqual(after.status, 200);
    assert.strictEqual(after.body.unread, 1);
    assert.strictEqual(after.body.items[0].unread, true);
    assert.strictEqual(after.body.items[0].readAt, null);
  });

  void it("keeps read state after the entrypoint is stopped and started again", async () => {
    await stopEntrypoint(child);

    const restartPort = await pickFreePort();
    child = startEntrypoint(restartPort);
    await waitForHealth(restartPort);
    port = restartPort;

    const { status, body } = await getJson(restartPort, "/api/notifications?limit=100");
    assert.strictEqual(status, 200);
    assert.ok(body.total >= 5, "the event rows were not reloaded from the persisted database");

    const unread = body.items.filter((item: { unread: boolean }) => item.unread);
    assert.strictEqual(unread.length, 1, "read state was not persisted across reinitialisation");
    assert.strictEqual(unread[0].eventType, "task.created");
  });

  void it("does not lose read state when the SSE stream replays history", async () => {
    // The SSE stream stays open, so only the first replayed chunk is read and
    // the connection is then aborted.
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: controller.signal });
    assert.strictEqual(response.status, 200);

    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    controller.abort();

    assert.ok((firstChunk.value ?? "").length > 0, "the SSE endpoint replayed no history");

    const { body } = await getJson(port, "/api/notifications?limit=100");
    const unread = body.items.filter((item: { unread: boolean }) => item.unread);
    assert.strictEqual(unread.length, 1, "replaying history changed persisted read state");
  });
});
