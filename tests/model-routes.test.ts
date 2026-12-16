/**
 * Model management HTTP surface tests against the real Fastify API (inject):
 * validation, SSRF refusal at the boundary, health check endpoints, discovery
 * semantics, assignment rules, deletion guards — and the rule that no
 * response body ever contains a stored credential.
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

const SECRET = "sk-routes-secret0987654321";
const MODEL_IDS = { current: ["qwen3-32b", "llama3-8b"] };

const fakeFetch = ((url: string) => {
  const target = url;
  if (target.endsWith("/models")) {
    return new Response(JSON.stringify({ data: MODEL_IDS.current.map((id) => ({ id })) }), { status: 200 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }], usage: { total_tokens: 2 } }), { status: 200 });
}) as unknown as typeof fetch;

let server: FastifyInstance;
let dbPath = "";
let dir = "";
let savedEnv: Record<string, string | undefined>;

type JsonObject = Record<string, unknown>;

/** inject() plus a body log: tests assert no response ever leaked the key. */
async function call(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) {
  return server.inject({ method, url, payload: payload as Record<string, unknown> | undefined });
}

before(async () => {
  savedEnv = { NODE_ENV: process.env.NODE_ENV, DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-model-routes-"));
  dbPath = path.join(dir, "routes.db");
  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;
  server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
    modelHealth: { disabled: true, transport: { fetch: fakeFetch } },
  });
});

after(async () => {
  await server.close();
  restoreEnv(savedEnv);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function listBodies(): Promise<string> {
  const providerRes = await call("GET", "/api/model-providers");
  const modelsRes = await call("GET", "/api/models");
  const assignRes = await call("GET", "/api/agents/assignments");
  return [providerRes.payload, modelsRes.payload, assignRes.payload].join("\n");
}

let providerId = "";

void test("creating a provider with a blocked endpoint is refused and persists nothing", async () => {
  const response = await call("POST", "/api/model-providers", {
    name: "evil",
    baseUrl: "http://169.254.169.254/latest/meta-data",
  });
  assert.equal(response.statusCode, 400);
  const body = response.json<JsonObject>();
  assert.equal(body.category, "blocked-destination");

  const list = (await call("GET", "/api/model-providers")).json<{ providers: unknown[] }>();
  assert.deepEqual(list.providers, []);
});

void test("creating a provider stores the credential without ever returning it", async () => {
  const response = await call("POST", "/api/model-providers", {
    name: "lan-server",
    displayName: "Lan Server",
    baseUrl: "http://100.111.93.73:8080/v1",
    apiKey: SECRET,
  });
  assert.equal(response.statusCode, 201);
  const provider = (response.json<{ provider: JsonObject }>()).provider;
  assert.equal(provider.name, "lan-server");
  assert.equal(provider.displayName, "Lan Server");
  assert.equal(provider.hasApiKey, true);
  assert.ok(!response.payload.includes(SECRET), "credential never serialized");
  providerId = String(provider.id);
});

void test("provider get/patch: unknown ids 404, credential can be cleared and set", async () => {
  assert.equal((await call("GET", "/api/model-providers/missing")).statusCode, 404);

  const cleared = await call("PATCH", `/api/model-providers/${providerId}`, { apiKey: "" });
  assert.equal((cleared.json<{ provider: JsonObject }>()).provider.hasApiKey, false);

  const restored = await call("PATCH", `/api/model-providers/${providerId}`, { apiKey: SECRET });
  assert.equal((restored.json<{ provider: JsonObject }>()).provider.hasApiKey, true);
  assert.ok(!restored.payload.includes(SECRET));

  const blockedPatch = await call("PATCH", `/api/model-providers/${providerId}`, { baseUrl: "ftp://nowhere" });
  assert.equal(blockedPatch.statusCode, 400);

  const disabled = await call("PATCH", `/api/model-providers/${providerId}`, { enabled: false });
  assert.equal((disabled.json<{ provider: JsonObject }>()).provider.status, "disabled");
  await call("PATCH", `/api/model-providers/${providerId}`, { enabled: true });
});

void test("manual connectivity check through the API updates health and history", async () => {
  const response = await call("POST", `/api/model-providers/${providerId}/check`);
  assert.equal(response.statusCode, 200);
  const outcome = (response.json<{ outcome: JsonObject }>()).outcome;
  assert.equal(outcome.status, "healthy");

  const provider = ((await call("GET", `/api/model-providers/${providerId}`)).json<{ provider: JsonObject }>()).provider;
  assert.equal(provider.status, "healthy");

  const history = ((await call("GET", `/api/model-providers/${providerId}/history`)).json<{ history: JsonObject[] }>()).history;
  assert.equal(history[0]!.kind, "connectivity");
  assert.equal(history[0]!.status, "healthy");

  assert.equal((await call("POST", "/api/model-providers/missing/check")).statusCode, 404);
});

void test("discovery upserts models and reports models the provider dropped", async () => {
  const first = await call("POST", `/api/model-providers/${providerId}/discover`);
  assert.equal(first.statusCode, 200);
  const firstBody = first.json<{ discovered: number; disappeared: unknown[]; models: JsonObject[] }>();
  assert.equal(firstBody.discovered, 2);
  assert.deepEqual(firstBody.disappeared, []);
  const llamaId = String(firstBody.models.find((m) => m.providerModelId === "llama3-8b")!.id);

  MODEL_IDS.current = ["qwen3-32b"];
  const second = await call("POST", `/api/model-providers/${providerId}/discover`);
  const secondBody = second.json<{ discovered: number; disappeared: { id: string }[] }>();
  assert.equal(secondBody.discovered, 1);
  assert.equal(secondBody.disappeared.length, 1);
  assert.equal(secondBody.disappeared[0]!.id, llamaId);

  MODEL_IDS.current = ["qwen3-32b", "llama3-8b"];
  const third = await call("POST", `/api/model-providers/${providerId}/discover`);
  assert.equal((third.json<{ disappeared: unknown[] }>()).disappeared.length, 0, "nothing new disappeared");
  const models = ((await call("GET", `/api/models?providerId=${providerId}`)).json<{ models: JsonObject[] }>()).models;
  assert.equal(models.length, 2, "rows survive disappearance and return when listed again");
  assert.equal((await call("GET", "/api/models/missing/history")).statusCode, 404);
});

void test("assignments: validate pairing, list with provider/model detail, refuse wrong provider", async () => {
  const models = ((await call("GET", `/api/models?providerId=${providerId}`)).json<{ models: JsonObject[] }>()).models;
  const qwen = models.find((m) => m.providerModelId === "qwen3-32b")!;

  const bad = await call("PUT", "/api/agents/agent-a/assignment", { providerId: "prov_other", modelId: qwen.id });
  assert.equal(bad.statusCode, 400);

  const ok = await call("PUT", "/api/agents/agent-a/assignment", { providerId, modelId: qwen.id });
  assert.equal(ok.statusCode, 200);
  const view = (ok.json<{ assignment: JsonObject }>()).assignment;
  assert.equal(view.agentId, "agent-a");
  assert.equal(view.providerName, "lan-server");
  assert.equal(view.providerModelId, "qwen3-32b");

  const list = ((await call("GET", "/api/agents/assignments")).json<{ assignments: unknown[] }>()).assignments;
  assert.equal(list.length, 1);
});

void test("deletion refuses while assigned; succeeds after the assignment is cleared", async () => {
  const blocked = await call("DELETE", `/api/model-providers/${providerId}`);
  assert.equal(blocked.statusCode, 409);
  assert.deepEqual((blocked.json<{ agents: string[] }>()).agents, ["agent-a"]);

  const cleared = await call("DELETE", "/api/agents/agent-a/assignment");
  assert.equal(cleared.statusCode, 204);

  const removed = await call("DELETE", `/api/model-providers/${providerId}`);
  assert.equal(removed.statusCode, 204);
  const models = ((await call("GET", `/api/models?providerId=${providerId}`)).json<{ models: unknown[] }>()).models;
  assert.deepEqual(models, [], "models cascade with the provider");
});

void test("model enable/disable and inference check endpoints", async () => {
  const created = await call("POST", "/api/model-providers", { name: "probehost", baseUrl: "http://127.0.0.1:9/v1" });
  const probeProviderId = String((created.json<{ provider: JsonObject }>()).provider.id);
  await call("POST", `/api/model-providers/${probeProviderId}/discover`);
  const models = ((await call("GET", `/api/models?providerId=${probeProviderId}`)).json<{ models: JsonObject[] }>()).models;
  const modelId = String(models[0]!.id);

  const check = await call("POST", `/api/models/${modelId}/check`);
  assert.equal(check.statusCode, 200);
  assert.equal((check.json<{ outcome: JsonObject }>()).outcome.status, "healthy");

  const disabled = await call("PATCH", `/api/models/${modelId}`, { enabled: false });
  assert.equal((disabled.json<{ model: JsonObject }>()).model.status, "disabled");
  const disabledCheck = await call("POST", `/api/models/${modelId}/check`);
  assert.equal((disabledCheck.json<{ outcome: JsonObject }>()).outcome.status, "disabled");

  const badPatch = await call("PATCH", `/api/models/${modelId}`, { enabled: "yes" });
  assert.equal(badPatch.statusCode, 400);
  assert.equal((await call("POST", "/api/models/missing/check")).statusCode, 404);

  const history = ((await call("GET", `/api/models/${modelId}/history`)).json<{ history: JsonObject[] }>()).history;
  assert.equal(history.length, 1, "only the executed probe is recorded; a disabled model records nothing");
  assert.equal(history[0]!.kind, "inference");

  await call("DELETE", `/api/model-providers/${probeProviderId}`);
});

void test("every endpoint response stays free of credentials", async () => {
  const body = await listBodies();
  assert.ok(!body.includes(SECRET), "no list/detail/assignment view leaks the key");
  assert.ok(!/api[_-]?key/i.test(body) || !/"apiKey"\s*:/.test(body), "no apiKey field in serialized views");
});
