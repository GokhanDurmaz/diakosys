/**
 * Fixture backend for the model-management Playwright suite.
 *
 * Runs the REAL createApiServer (model routes, execution chain, persistence)
 * against a dedicated SQLite file, with two substitutions that keep the suite
 * deterministic and offline:
 *
 *   1. The workflow execution adapter factory is a ModelRoutedAdapter whose
 *      sub-adapters call a local, deterministic OpenAI-compatible provider
 *      over real HTTP — so per-agent assignments and stage model snapshots
 *      are exercised exactly as in production, without a real LLM.
 *   2. The agent catalog comes from a fixed stub adapter.
 *
 * Fake endpoints (same process):
 *   - 3116: OpenAI-compatible provider (behaviour switchable at runtime),
 *           records every generation request, exposes GET /__requests and
 *           POST /__behavior {"mode":"ok"|"down"}
 *   - 3117: OpenAI-compatible endpoint that always answers 401 (degraded path)
 *   - 3118: nothing listening (offline path)
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openDatabase, closeDatabase } from "../src/db.ts";
import { createWorkflowsTable, createWorkflow } from "../src/workflow.ts";
import { ModelRegistry } from "../src/model-registry.ts";
import { createApiServer } from "../src/server/api.ts";
import { ModelRoutedAdapter } from "../src/server/model-routed-adapter.ts";
import { parseModelString, type AgentDescriptor, type OpenCodeAdapter, type OpenCodeAdapterOptions, type OpenCodePromptResult } from "../src/opencode.ts";

const API_PORT = Number(process.env.E2E_FIXTURE_PORT ?? 3115);
const PROVIDER_PORT = Number(process.env.E2E_MODEL_PROVIDER_PORT ?? 3116);
const AUTH_REJECT_PORT = PROVIDER_PORT + 1;
const DEAD_PORT = PROVIDER_PORT + 2;

const PROVIDER_MODELS = ["e2e-model", "e2e-model-2"];
const CATALOG_AGENTS: AgentDescriptor[] = [
  { id: "build", name: "build", description: "implementation agent", mode: "primary", hidden: false },
  { id: "plan", name: "plan", description: "planning agent", mode: "primary", hidden: false },
  { id: "explorer", name: "explorer", description: "read-only subagent", mode: "subagent", hidden: false },
];

interface GenerationRequest {
  model: string;
  at: number;
  path: string;
}

// --------------------------------------------------------- fake providers

function startProviderServer(): { requests: GenerationRequest[]; setMode(mode: "ok" | "down"): void } {
  let mode: "ok" | "down" = "ok";
  const requests: GenerationRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url.startsWith("/__requests")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ requests }));
      return;
    }
    if (req.method === "POST" && url.startsWith("/__behavior")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as { mode?: string };
          mode = parsed.mode === "down" ? "down" : "ok";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ mode }));
        } catch {
          res.writeHead(400).end();
        }
      });
      return;
    }
    if (req.method === "POST" && url.startsWith("/__reset")) {
      requests.length = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ requests }));
      return;
    }
    if (mode === "down") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fixture provider is down" } }));
      return;
    }
    if (req.method === "GET" && url.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: PROVIDER_MODELS.map((id) => ({ id, name: id.replace("e2e-", "E2E "), context_length: 8192 })),
      }));
      return;
    }
    if (req.method === "POST" && url.includes("chat/completions")) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        let model = "unknown";
        try {
          const parsed = JSON.parse(body) as { model?: string };
          if (typeof parsed.model === "string") model = parsed.model;
        } catch { /* keep unknown */ }
        requests.push({ model, at: Date.now(), path: url });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "e2e-completion",
          object: "chat.completion",
          created: 1,
          model,
          choices: [{ index: 0, message: { role: "assistant", content: `fixture output from ${model}` }, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(PROVIDER_PORT, "127.0.0.1");
  const authReject = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unauthorized" } }));
  });
  authReject.listen(AUTH_REJECT_PORT, "127.0.0.1");
  return {
    requests,
    setMode: (next) => { mode = next; },
  };
}

// ------------------------------------------------------- fixture adapters

class StubCatalogAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options: OpenCodeAdapterOptions;
  constructor(options: OpenCodeAdapterOptions) {
    this.options = options;
  }
  probe(): Promise<string> { return Promise.resolve("http://127.0.0.1:0 stub"); }
  isReady(): Promise<boolean> { return Promise.resolve(true); }
  prompt(input: { title: string; description: string; directory: string; agent?: string }): Promise<OpenCodePromptResult> {
    return Promise.resolve({
      sessionId: "ses_fixture",
      finish: "stop",
      role: "assistant",
      text: `fixture response for ${input.agent ?? "agent"}`,
      raw: { info: undefined, parts: [] },
    });
  }
  abort(): Promise<void> { return Promise.resolve(); }
  activeSessionId(): string | undefined { return "ses_fixture"; }
  close(): Promise<void> { return Promise.resolve(); }
  listAgents(): Promise<AgentDescriptor[]> { return Promise.resolve(CATALOG_AGENTS.map((agent) => ({ ...agent }))); }
  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = CATALOG_AGENTS.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new Error(`unknown agent ${agentId}`));
    return Promise.resolve({ ...agent });
  }
}

/** OpenAI-compatible adapter that talks to the local fixture provider. */
class FakeProviderAdapter implements OpenCodeAdapter {
  readonly kind = "live" as const;
  readonly options: OpenCodeAdapterOptions;

  constructor(options: OpenCodeAdapterOptions) {
    this.options = options;
  }

  probe(): Promise<string> { return Promise.resolve(`http://127.0.0.1:${PROVIDER_PORT}/v1`); }
  isReady(): Promise<boolean> { return Promise.resolve(true); }

  async prompt(input: {
    title: string;
    description: string;
    directory: string;
    agent?: string;
  }): Promise<OpenCodePromptResult> {
    const { modelID } = parseModelString(this.options.model);
    const response = await fetch(`http://127.0.0.1:${PROVIDER_PORT}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: modelID, messages: [{ role: "user", content: `${input.title}: ${input.description}` }] }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`fixture provider rejected the generation (HTTP ${response.status})${detail === "" ? "" : `: ${detail.slice(0, 200)}`}`);
    }
    const payload = (await response.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
    };
    const choice = payload.choices?.[0];
    return {
      sessionId: `ses_fixture_${Date.now()}`,
      finish: choice?.finish_reason ?? "stop",
      role: "assistant",
      text: choice?.message?.content ?? "",
      raw: { info: undefined, parts: [] },
    };
  }

  abort(): Promise<void> { return Promise.resolve(); }
  activeSessionId(): string | undefined { return undefined; }
  close(): Promise<void> { return Promise.resolve(); }
  listAgents(): Promise<AgentDescriptor[]> { return Promise.resolve(CATALOG_AGENTS.map((agent) => ({ ...agent }))); }
  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = CATALOG_AGENTS.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new Error(`unknown agent ${agentId}`));
    return Promise.resolve({ ...agent });
  }
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  const root = process.cwd();
  // Each suite owns its own database file; the env override lets a second
  // suite instance (own ports, own seed consumption) share this script.
  const dbPath = process.env.E2E_FIXTURE_DB ?? path.join(root, ".model-management-e2e.db");
  // createApiServer resolves its database from this env var; pin it to the
  // fixture file so a stray shell environment can never point it elsewhere.
  process.env.DIAKOSYS_ORCHESTRATOR_DB = dbPath;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (fs.existsSync(file)) fs.rmSync(file);
  }

  // Seed: three providers (healthy, always-401, dead) and one workflow whose
  // single stage dispatches the "build" agent.
  const seedDb = openDatabase(dbPath);
  const registry = new ModelRegistry(seedDb);
  registry.createProvider({ name: "e2e-ok", displayName: "E2E Healthy", baseUrl: `http://127.0.0.1:${PROVIDER_PORT}/v1` });
  registry.createProvider({
    name: "e2e-auth",
    displayName: "E2E Unauthorized",
    baseUrl: `http://127.0.0.1:${AUTH_REJECT_PORT}/v1`,
    apiKey: "sk-e2e-fixture-secret-0123456789",
  });
  registry.createProvider({ name: "e2e-dead", displayName: "E2E Unreachable", baseUrl: `http://127.0.0.1:${DEAD_PORT}/v1` });
  createWorkflowsTable(seedDb);
  createWorkflow(seedDb, {
    id: "wf_model_mgmt",
    name: "Model Routing E2E",
    description: "single-stage workflow used by the model management suite",
    stages: [
      {
        id: "stage-1",
        name: "generate",
        description: "",
        instructions: "produce one line of output",
        agentAssignments: ["build"],
        order: 0,
      },
    ],
  });
  closeDatabase(seedDb);

  startProviderServer();

  // The execution adapter and the HTTP routes must read the same registry
  // tables; a second connection to the same WAL file gives that safely.
  const runtimeDb = openDatabase(dbPath);
  const runtimeRegistry = new ModelRegistry(runtimeDb);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-model-e2e-"));

  const server = await createApiServer("127.0.0.1", API_PORT, {
    adapterFactory: () =>
      new ModelRoutedAdapter({
        registry: runtimeRegistry,
        defaults: { projectDirectory: workDir, model: "e2e-ok/e2e-model", agent: "build" },
        readGlobalConfig: () => ({}),
        createAdapter: (options) => new FakeProviderAdapter(options),
      }),
    catalogAdapterFactory: () => new StubCatalogAdapter({ projectDirectory: workDir, model: "e2e-ok/e2e-model", agent: "build" }),
    modelHealth: { disabled: true },
  });

  console.log(`[model-management-e2e] fixture API on http://127.0.0.1:${API_PORT} (provider ${PROVIDER_PORT}, db ${dbPath})`);

  const shutdown = async () => {
    try { await server.close(); } catch { /* already closed */ }
    try { closeDatabase(runtimeDb); } catch { /* never opened */ }
    fs.rmSync(workDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("[model-management-e2e] failed to start:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
