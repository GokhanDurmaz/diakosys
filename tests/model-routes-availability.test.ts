/**
 * Regression coverage for the Model Management API 404 incident (Issue #55):
 * the three endpoints the UI polls on page load must be served by the real
 * HTTP server started through the normal workflow (`createApiServer` listens
 * on a TCP port — the same path `npm run server` takes), not merely via
 * Fastify's in-process inject(). The failure signatures a stale backend
 * process produces are pinned as well: an unregistered API path answers
 * Fastify's plain 404, and a stopped backend surfaces a connection failure
 * to the frontend's error boundary instead of a silent success.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createApiServer } from "../src/server/api.ts";
import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { restoreEnv } from "./helpers.ts";

let server: FastifyInstance;
let baseUrl = "";
let dbPath = "";
let dir = "";
let savedEnv: Record<string, string | undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The real listening port chosen by createApiServer (ephemeral via port 0). */
function listeningPort(instance: FastifyInstance): number {
  const address = instance.server.address();
  assert.ok(address !== null && typeof address === "object", "server must listen on a TCP port");
  return address.port;
}

before(async () => {
  savedEnv = { NODE_ENV: process.env.NODE_ENV, DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-model-availability-"));
  dbPath = path.join(dir, "availability.db");
  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;
  server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
    modelHealth: { disabled: true },
  });
  baseUrl = `http://127.0.0.1:${listeningPort(server)}`;
});

after(async () => {
  await server.close();
  restoreEnv(savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function getJson(url: string): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(url);
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

// ------------------------------------------------------------------ endpoints

void test("GET /api/model-providers answers 200 with the providers envelope over real HTTP", async () => {
  const { status, body, text } = await getJson(`${baseUrl}/api/model-providers`);
  assert.equal(status, 200);
  assert.ok(isRecord(body) && Array.isArray(body.providers), "providers envelope must be present");
  assert.ok(!text.includes("api_key"), "no stored credential may appear in the response");
});

void test("GET /api/models answers 200 with the models envelope over real HTTP", async () => {
  const { status, body } = await getJson(`${baseUrl}/api/models`);
  assert.equal(status, 200);
  assert.ok(isRecord(body) && Array.isArray(body.models), "models envelope must be present");
});

void test("GET /api/agents/assignments answers 200 with the assignments envelope over real HTTP", async () => {
  const { status, body } = await getJson(`${baseUrl}/api/agents/assignments`);
  assert.equal(status, 200);
  assert.ok(isRecord(body) && Array.isArray(body.assignments), "assignments envelope must be present");
});

// ------------------------------------------------- stale-process signatures

void test("an unregistered API path answers Fastify's plain 404 — the stale-process signature", async () => {
  // A backend that predates the Model Management routes answers exactly this
  // way for /api/model-providers, /api/models and /api/agents/assignments:
  // the route simply is not registered. Pinning the shape makes the failure
  // diagnosable instead of looking like a frontend routing problem.
  const { status, text } = await getJson(`${baseUrl}/api/model-providers-not-registered`);
  assert.equal(status, 404);
  assert.ok(text.includes("Not Found"), "Fastify's default not-found payload");
});

void test("a stopped backend surfaces a connection failure to the caller", async () => {
  // The frontend's request() lets fetch rejections propagate to its error
  // boundary; a dead backend must never masquerade as an empty success.
  const stopped = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
    modelHealth: { disabled: true },
  });
  const url = `http://127.0.0.1:${listeningPort(stopped)}/api/model-providers`;
  await stopped.close();
  await assert.rejects(fetch(url), "fetch must reject when no backend is listening");
});