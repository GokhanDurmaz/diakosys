/**
 * Settings configuration HTTP surface tests against the real Fastify API
 * (inject): the no-file/defaults view, validated merge-writes, unknown-key
 * preservation, clear semantics, malformed-file reporting, and the rule that
 * the response never serializes a credential-shaped field.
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

const ISOLATED = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-settings-routes-"));

let server: FastifyInstance;
let savedEnv: Record<string, string | undefined>;
let configPath: string;

type JsonObject = Record<string, unknown>;

async function call(method: "GET" | "PUT", url: string, payload?: unknown) {
  return server.inject({ method, url, payload: payload as Record<string, unknown> | undefined });
}

function writeConfigFile(value: unknown): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, typeof value === "string" ? value : JSON.stringify(value));
}

function removeConfigFile(): void {
  fs.rmSync(configPath, { force: true });
}

before(async () => {
  savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    DIAKOSYS_ORCHESTRATOR_DB: process.env.DIAKOSYS_ORCHESTRATOR_DB,
    DIAKOSYS_AUTO_DISCOVERY: process.env.DIAKOSYS_AUTO_DISCOVERY,
    HOME: process.env.HOME,
  };
  process.env.NODE_ENV = "test";
  process.env.DIAKOSYS_ORCHESTRATOR_DB = path.join(ISOLATED, "settings.db");
  process.env.DIAKOSYS_AUTO_DISCOVERY = "false";
  process.env.HOME = ISOLATED;
  configPath = path.join(ISOLATED, ".config", "diakosys", "config.json");
  server = await createApiServer("127.0.0.1", 0, {
    adapterFactory: () => new MockOpenCodeAdapter(() => "stub"),
    modelHealth: { disabled: true },
  });
});

after(async () => {
  await server.close();
  restoreEnv(savedEnv);
  fs.rmSync(ISOLATED, { recursive: true, force: true });
});

void test("GET without a config file reports exists=false with documented defaults", async () => {
  removeConfigFile();
  const response = await call("GET", "/api/settings/config");
  assert.equal(response.statusCode, 200);
  const body = response.json<{ exists: boolean; configFile: string; config: JsonObject; defaults: JsonObject }>();
  assert.equal(body.exists, false);
  assert.equal(body.configFile, configPath);
  // Every saved field is null (nothing persisted); defaults are populated.
  for (const key of ["endpoint", "provider", "modelId", "agent"]) {
    assert.equal(body.config[key], null, `${key} is null when unsaved`);
  }
  assert.equal(body.config.taskLeaseTtlMs, null);
  assert.equal(body.config.retry, null);
  assert.equal(typeof body.defaults.endpoint, "string");
  assert.equal(body.defaults.taskLeaseTtlMs, 1_200_000);
  assert.deepEqual(body.defaults.retry, { maxAttempts: 3, baseMs: 60_000, maxMs: 1_800_000 });
});

void test("PUT validates before writing: bad endpoint, bad retry, bad integers, bad body", async () => {
  removeConfigFile();
  const badEndpoint = await call("PUT", "/api/settings/config", { endpoint: "not-a-url" });
  assert.equal(badEndpoint.statusCode, 400);
  assert.equal(badEndpoint.json<JsonObject>().field, "endpoint");
  assert.ok(!fs.existsSync(configPath), "nothing was written");

  const badRetry = await call("PUT", "/api/settings/config", {
    retry: { maxAttempts: 3, baseMs: 5_000, maxMs: 1_000 },
  });
  assert.equal(badRetry.statusCode, 400);
  assert.equal(badRetry.json<JsonObject>().field, "retry");

  const partialRetry = await call("PUT", "/api/settings/config", { retry: { maxAttempts: 3 } });
  assert.equal(partialRetry.statusCode, 400);

  const negative = await call("PUT", "/api/settings/config", { taskLeaseTtlMs: -1 });
  assert.equal(negative.statusCode, 400);
  assert.equal(negative.json<JsonObject>().field, "taskLeaseTtlMs");

  const arrayBody = await call("PUT", "/api/settings/config", [1, 2, 3]);
  assert.equal(arrayBody.statusCode, 400);
});

void test("PUT merges known fields, preserves unknown keys, and stamps version on a new file", async () => {
  removeConfigFile();
  const response = await call("PUT", "/api/settings/config", {
    endpoint: "http://127.0.0.1:9090/v1",
    provider: "Qwen-Mimo",
    modelId: "Admin/model.gguf",
    agent: "build",
    taskLeaseTtlMs: 600_000,
    retry: { maxAttempts: 5, baseMs: 30_000, maxMs: 900_000 },
    recoverOnStart: false,
    discoveryMaxProposals: 4,
    discoveryMaxAreas: 6,
  });
  assert.equal(response.statusCode, 200);
  const body = response.json<{ exists: boolean; config: JsonObject }>();
  assert.equal(body.exists, true);
  assert.equal(body.config.endpoint, "http://127.0.0.1:9090/v1");
  assert.equal(body.config.provider, "Qwen-Mimo");
  assert.deepEqual(body.config.retry, { maxAttempts: 5, baseMs: 30_000, maxMs: 900_000 });
  assert.equal(body.config.recoverOnStart, false);

  const saved = JSON.parse(fs.readFileSync(configPath, "utf8")) as JsonObject;
  assert.equal(saved.version, 1, "a settings-created file carries the schema version");
  assert.equal(saved.endpoint, "http://127.0.0.1:9090/v1");

  // Unknown keys survive a later partial write.
  saved.handWritten = { keep: true };
  fs.writeFileSync(configPath, JSON.stringify(saved));
  const merged = await call("PUT", "/api/settings/config", { modelId: "Other/model.gguf" });
  assert.equal(merged.statusCode, 200);
  const after = JSON.parse(fs.readFileSync(configPath, "utf8")) as JsonObject;
  assert.deepEqual(after.handWritten, { keep: true }, "unknown keys are preserved");
  assert.equal(after.modelId, "Other/model.gguf");
  assert.equal(after.endpoint, "http://127.0.0.1:9090/v1", "untouched fields persist");
});

void test("PUT null clears a saved field", async () => {
  writeConfigFile({
    version: 1,
    endpoint: "http://127.0.0.1:9090/v1",
    provider: "Qwen-Mimo",
    modelId: "Admin/model.gguf",
    modelName: "Some Model",
    agent: "build",
    retry: { maxAttempts: 3, baseMs: 1_000, maxMs: 2_000 },
  });
  const response = await call("PUT", "/api/settings/config", {
    endpoint: null,
    provider: null,
    modelId: null,
    modelName: null,
    agent: null,
    retry: null,
  });
  assert.equal(response.statusCode, 200);
  const saved = JSON.parse(fs.readFileSync(configPath, "utf8")) as JsonObject;
  assert.ok(!("endpoint" in saved), "endpoint removed");
  assert.ok(!("provider" in saved), "provider removed");
  assert.ok(!("modelId" in saved), "modelId removed");
  assert.ok(!("modelName" in saved), "modelName removed");
  assert.ok(!("agent" in saved), "agent removed");
  assert.ok(!("retry" in saved), "retry removed");
  assert.equal(saved.version, 1, "the file itself survives");

  // An invalid endpoint is still refused, and nothing is written.
  const bad = await call("PUT", "/api/settings/config", { endpoint: "not-a-url" });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json<JsonObject>().field, "endpoint");
});

void test("a malformed or invalid stored file is reported as 409, never hidden", async () => {
  writeConfigFile("{ not valid json");
  const badGet = await call("GET", "/api/settings/config");
  assert.equal(badGet.statusCode, 409);
  assert.match(String(badGet.json<JsonObject>().message), /malformed|config/i);

  const badPut = await call("PUT", "/api/settings/config", { agent: "build" });
  assert.equal(badPut.statusCode, 409);

  // Valid JSON, unusable saved value.
  writeConfigFile({ version: 1, taskLeaseTtlMs: "not-a-number" });
  const unusable = await call("GET", "/api/settings/config");
  assert.equal(unusable.statusCode, 409);
  assert.match(String(unusable.json<JsonObject>().message), /taskLeaseTtlMs/);
});

void test("the response never serializes a credential-shaped field", async () => {
  writeConfigFile({ version: 1, apiKey: "sk-should-not-leak", endpoint: "http://127.0.0.1:9090/v1" });
  const response = await call("GET", "/api/settings/config");
  assert.equal(response.statusCode, 200);
  assert.ok(!response.payload.includes("sk-should-not-leak"), "no secret in the response");
  const body = response.json<{ config: JsonObject }>();
  assert.ok(!("apiKey" in body.config), "view has no apiKey field");
});
