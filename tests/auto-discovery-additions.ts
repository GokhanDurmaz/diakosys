import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import {
} from "../src/server-model.ts";
import {resolveConfig} from "../src/config.ts";
import { asJsonObject, objectField, stringField } from "./helpers.ts";

/** Listening port of a server started with `listen(0)`. */
function listeningPort(server: http.Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("test server did not bind to a TCP port");
  }
  return address.port;
}

const OXCODER_GGUF = "/Users/example/Desktop/llama.cpp/models/OxCoder-9B-Q8_0.gguf";


void test("automatic model discovery runs when no explicit model or saved config exists", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-home-"));
  const configPath = path.join(dir, ".config", "diakosys", "config.json");
  const opencodePath = path.join(dir, ".config", "opencode", "opencode.json");
  process.env.HOME = dir;

  if (fs.existsSync(configPath)) {
    fs.rmSync(configPath, { force: true });
  }

  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL;
  delete process.env.DIAKOSYS_ORCHESTRATOR_PROVIDER;
  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL_ID;
  delete process.env.DIAKOSYS_ENDPOINT;
  delete process.env.DIAKOSYS_AUTO_DISCOVERY;

  const server = http.createServer((req, res) => {
    if (req.url === "/models" || req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: OXCODER_GGUF, object: "model" }] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = listeningPort(server);
  const endpoint = `http://localhost:${port}/v1`;

  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
  fs.writeFileSync(opencodePath, JSON.stringify({
    providers: {
      "oxcoder-q8-m5": {
        settings: { baseURL: endpoint },
        models: {
          "oxcoder-q8": { name: "OxCoder-9B Q8_0", modelID: OXCODER_GGUF },
        },
      },
    },
  }, null, 2) + "\n");

  try {
    const result = await resolveConfig();
    assert.ok(result.provider, "provider should be set after discovery");
    assert.ok(result.modelId, "modelId should be set after discovery");
    assert.ok(result.model, "model should be set after discovery");
    assert.equal(result.provider, "oxcoder-q8-m5");
    assert.equal(result.modelId, "oxcoder-q8");
    assert.equal(result.model, "oxcoder-q8-m5/oxcoder-q8");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("discovered model configuration is persisted to user config", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-home-"));
  const configPath = path.join(dir, ".config", "diakosys", "config.json");
  const opencodePath = path.join(dir, ".config", "opencode", "opencode.json");
  process.env.HOME = dir;

  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL;
  delete process.env.DIAKOSYS_ORCHESTRATOR_PROVIDER;
  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL_ID;
  delete process.env.DIAKOSYS_ENDPOINT;
  delete process.env.DIAKOSYS_AUTO_DISCOVERY;

  const server = http.createServer((req, res) => {
    if (req.url === "/models" || req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: OXCODER_GGUF, object: "model" }] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = listeningPort(server);
  const endpoint = `http://localhost:${port}/v1`;

  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });
  fs.writeFileSync(opencodePath, JSON.stringify({
    providers: {
      "oxcoder-q8-m5": {
        settings: { baseURL: endpoint },
        models: {
          "oxcoder-q8": { name: "OxCoder-9B Q8_0", modelID: OXCODER_GGUF },
        },
      },
    },
  }, null, 2) + "\n");

  try {
    await resolveConfig();
    assert.ok(fs.existsSync(configPath), "config file should exist after discovery");
    const config: unknown = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const savedConfig = asJsonObject(config, "saved user config");
    assert.equal(stringField(savedConfig, "provider", "saved user config"), "oxcoder-q8-m5");
    assert.equal(stringField(savedConfig, "modelId", "saved user config"), "oxcoder-q8");
    assert.equal(stringField(savedConfig, "modelName", "saved user config"), "OxCoder-9B Q8_0");
    const parsedOpencode: unknown = JSON.parse(fs.readFileSync(opencodePath, "utf-8"));
    const providers = objectField(asJsonObject(parsedOpencode, "opencode config"), "providers", "opencode config");
    const provider = objectField(providers, "oxcoder-q8-m5", "opencode providers");
    assert.equal(stringField(provider, "defaultModel", "opencode provider"), "oxcoder-q8");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
