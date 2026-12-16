/**
 * Proof that a registry assignment reaches a REAL OpenCode execution.
 *
 * Spawns the real `opencode serve` binary (no adapter fakes) against a local
 * deterministic OpenAI-compatible provider and asserts the generation request
 * carries the assigned model id. The global opencode config is untouched: the
 * provider arrives only through the per-spawn `OPENCODE_CONFIG_CONTENT`.
 *
 * Skips only when the opencode binary is unavailable.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { ModelRegistry } from "../src/model-registry.ts";
import { ModelRoutedAdapter } from "../src/server/model-routed-adapter.ts";

function opencodeAvailable(): boolean {
  try {
    return spawnSync("opencode", ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  } catch {
    return false;
  }
}

const HAVE_OPENCODE = opencodeAvailable();

void test(
  "assigned model drives a real opencode serve run against a fake OpenAI-compatible provider",
  { skip: HAVE_OPENCODE ? false : "opencode binary not installed", timeout: 180_000 },
  async () => {
    const requestedModels: string[] = [];
    const providerServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model", object: "model" }] }));
        return;
      }
      if (req.method === "POST" && req.url?.includes("chat/completions")) {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          let parsed: { model?: string; stream?: boolean } = {};
          try {
            parsed = JSON.parse(body) as { model?: string; stream?: boolean };
            if (typeof parsed.model === "string") requestedModels.push(parsed.model);
          } catch {
            // ignore malformed probe bodies; the assertion below still fails truthfully
          }
          const model = typeof parsed.model === "string" ? parsed.model : "unknown";
          if (parsed.stream === true) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({ id: "cmp-1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "live ok" }, finish_reason: null }] })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({ id: "cmp-1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "cmp-1",
              object: "chat.completion",
              created: 1,
              model,
              choices: [{ index: 0, message: { role: "assistant", content: "live ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
    const address = providerServer.address();
    assert.ok(address !== null && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-live-route-"));
    const db = openDatabase(path.join(workDir, "live.db"));
    const routed = new ModelRoutedAdapter({
      registry: new ModelRegistry(db),
      defaults: {
        projectDirectory: workDir,
        model: "lan/fake-model",
        agent: "build",
        port: 4197,
        startupTimeoutMs: 90_000,
      },
      readGlobalConfig: () => ({}),
    });
    try {
      const registry = new ModelRegistry(db);
      const provider = registry.createProvider({
        name: "lan",
        baseUrl,
        apiKey: "sk-live-test-abcdefghijklmn",
      });
      const model = registry.upsertDiscoveredModel(provider.id, { providerModelId: "fake-model" });
      registry.setAssignment("build", provider.id, model.id);

      const result = await routed.prompt({
        title: "live model routing check",
        description: "reply with exactly: ok",
        directory: workDir,
        agent: "build",
        tools: { write: false, edit: false, bash: false },
      });
      assert.ok(typeof result.text === "string");
      assert.ok(requestedModels.includes("fake-model"), `provider saw models: ${requestedModels.join(", ")}`);

      const snapshot = routed.describeModel("build");
      assert.equal(snapshot.source, "assignment");
      assert.equal(snapshot.snapshot.providerModelId, "fake-model");
    } finally {
      await routed.close().catch(() => undefined);
      closeDatabase(db);
      await new Promise((resolve) => providerServer.close(resolve));
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  },
);
