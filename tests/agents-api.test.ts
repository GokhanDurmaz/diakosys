/**
 * HTTP contract tests for the /api/agents catalog route.
 *
 * Covers the acceptance criteria for the Workflow-page agents defect:
 * - an empty catalog answers 200 with an empty list (never an error);
 * - a missing or invalid ORCHESTRATOR configuration (malformed user config,
 *   invalid endpoint) answers the controlled 503 with an actionable detail,
 *   never an unexpected 500;
 * - the production 500 regression: a valid saved config WITH an endpoint and
 *   a provider that has no parsable block in the global opencode config must
 *   still answer 200 — the catalog never requires the endpoint override.
 *
 * The malformed-config, invalid-endpoint and endpoint-regression tests start
 * the server WITHOUT adapter factories, so the route exercises the production
 * catalog path (resolveConfig -> LiveOpenCodeAdapter). They isolate HOME to a
 * temp dir so the real user configuration is never read or written, and pin an
 * explicit model so auto-discovery can never reach the network. The
 * endpoint-regression test drives the headless-server startup through the
 * in-process fake spawn seam (tests/fake-opencode-spawn.ts) against a local
 * stub server: no real opencode binary, credential, or external call.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiServer } from "../src/server/api.ts";
import type { AgentDescriptor, OpenCodeAdapter, OpenCodePromptResult } from "../src/opencode.ts";
import { installFakeSpawn } from "./fake-opencode-spawn.ts";

// The production catalog path spawns a headless server; in this file the spawn
// is replaced by the documented test seam so the endpoint-regression test runs
// without the real `opencode` binary. The "opencode "-prefixed banner keeps the
// facade's protocol detection on the v1 backend (see fake-opencode-spawn.ts).
installFakeSpawn({ bannerPrefix: "opencode " });

/** Catalog-only test double: never prompts and never touches a live server. */
class CatalogStubAdapter implements OpenCodeAdapter {
  readonly kind = "mock" as const;
  readonly options = { projectDirectory: "", model: "" };
  private readonly agents: AgentDescriptor[];

  constructor(agents: AgentDescriptor[]) {
    this.agents = agents;
  }

  probe(): Promise<string> {
    return Promise.resolve("stub:localhost:4096");
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  listAgents(): Promise<AgentDescriptor[]> {
    return Promise.resolve([...this.agents]);
  }

  getAgent(agentId: string): Promise<AgentDescriptor> {
    const agent = this.agents.find((candidate) => candidate.id === agentId);
    if (agent === undefined) return Promise.reject(new Error(`Unknown agent: ${agentId}`));
    return Promise.resolve(agent);
  }

  prompt(): Promise<OpenCodePromptResult> {
    return Promise.reject(new Error("stub adapter must not prompt"));
  }

  abort(): Promise<void> {
    return Promise.resolve();
  }

  activeSessionId(): string | undefined {
    return undefined;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Env vars the catalog path reads. Every test isolates them and restores the
 * originals, so the suite never depends on — or writes — the real config.
 */
const GUARDED_ENV = [
  "HOME",
  "DIAKOSYS_ENDPOINT",
  "DIAKOSYS_ORCHESTRATOR_PROVIDER",
  "DIAKOSYS_ORCHESTRATOR_MODEL_ID",
  "DIAKOSYS_ORCHESTRATOR_MODEL",
  "DIAKOSYS_AUTO_DISCOVERY",
  "DIAKOSYS_ORCHESTRATOR_DB",
] as const;

async function withIsolatedEnv<T>(
  run: (apply: (values: Partial<Record<(typeof GUARDED_ENV)[number], string | undefined>>) => void) => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const name of GUARDED_ENV) saved.set(name, process.env[name]);
  const apply: Parameters<typeof run>[0] = (values) => {
    for (const name of GUARDED_ENV) {
      if (!(name in values)) continue;
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  try {
    return await run(apply);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Write a fake HOME with the given ~/.config/diakosys/config.json content and,
 * optionally, a ~/.config/opencode/opencode.json content. */
function fakeHome(configContent: string | undefined, opencodeConfigContent?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-agents-api-"));
  if (configContent !== undefined) {
    const configDir = path.join(dir, ".config", "diakosys");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.json"), configContent, "utf8");
  }
  if (opencodeConfigContent !== undefined) {
    const opencodeDir = path.join(dir, ".config", "opencode");
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(path.join(opencodeDir, "opencode.json"), opencodeConfigContent, "utf8");
  }
  return dir;
}

/** Minimal stub headless server: serves the v1 agent-list route only. The
 * fake spawn's banner points the real SDK client here, so listAgents reads the
 * stub catalog over local HTTP — no real server process is ever started. */
async function startCatalogStub(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/agent") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([{ name: "stub-build", description: "Stub build agent", mode: "primary" }]),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ name: "not_found", data: { message: `no route: ${req.method} ${url.pathname}` } }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

void test(
  "API: GET /api/agents answers 200 with an empty list when the catalog has no agents",
  async () => {
    await withIsolatedEnv(async (apply) => {
      const dir = fakeHome(undefined);
      apply({
        HOME: dir,
        DIAKOSYS_ORCHESTRATOR_DB: path.join(dir, "api.db"),
        DIAKOSYS_ORCHESTRATOR_MODEL: "provider/model",
        DIAKOSYS_ENDPOINT: undefined,
        DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
        DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
        DIAKOSYS_AUTO_DISCOVERY: "false",
      });
      const server = await createApiServer("127.0.0.1", 0, {
        adapterFactory: () => new CatalogStubAdapter([]),
        catalogAdapterFactory: () => new CatalogStubAdapter([]),
        modelHealth: { disabled: true },
      });
      try {
        const address = server.server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${address.port}/api/agents`);
        assert.equal(response.status, 200, "an empty catalog is a valid empty list, not an error");
        assert.deepEqual(await response.json(), []);
      } finally {
        await server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

void test(
  "API: GET /api/agents answers a controlled 503 for a malformed orchestrator config, never an unexpected 500",
  async () => {
    await withIsolatedEnv(async (apply) => {
      const dir = fakeHome("{ this is not valid JSON");
      apply({
        HOME: dir,
        DIAKOSYS_ORCHESTRATOR_DB: path.join(dir, "api.db"),
        // Pin an explicit model so auto-discovery can never reach the network.
        DIAKOSYS_ORCHESTRATOR_MODEL: "provider/model",
        DIAKOSYS_ENDPOINT: undefined,
        DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
        DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
        DIAKOSYS_AUTO_DISCOVERY: "false",
      });
      // No adapter factories: the route takes the production catalog path.
      const server = await createApiServer("127.0.0.1", 0, {
        modelHealth: { disabled: true },
      });
      try {
        const address = server.server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${address.port}/api/agents`);
        assert.equal(
          response.status,
          503,
          "a malformed config is a known, actionable state: controlled 503, not unexpected 500",
        );
        const body = (await response.json()) as {
          statusCode: number;
          message: string;
          details?: string[];
        };
        assert.equal(body.statusCode, 503);
        assert.equal(body.message, "OpenCode agent catalog unavailable");
        assert.match(
          JSON.stringify(body.details ?? []),
          /malformed/,
          "the detail must name the malformed config so the user can act on it",
        );
      } finally {
        await server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

void test(
  "API: GET /api/agents answers a controlled 503 for an invalid saved endpoint, never an unexpected 500",
  async () => {
    await withIsolatedEnv(async (apply) => {
      const dir = fakeHome(JSON.stringify({ version: 1, endpoint: "not-a-url" }));
      apply({
        HOME: dir,
        DIAKOSYS_ORCHESTRATOR_DB: path.join(dir, "api.db"),
        DIAKOSYS_ORCHESTRATOR_MODEL: "provider/model",
        DIAKOSYS_ENDPOINT: undefined,
        DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
        DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
        DIAKOSYS_AUTO_DISCOVERY: "false",
      });
      const server = await createApiServer("127.0.0.1", 0, {
        modelHealth: { disabled: true },
      });
      try {
        const address = server.server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${address.port}/api/agents`);
        assert.equal(
          response.status,
          503,
          "an invalid endpoint is a known, actionable state: controlled 503, not unexpected 500",
        );
        const body = (await response.json()) as {
          statusCode: number;
          message: string;
          details?: string[];
        };
        assert.equal(body.statusCode, 503);
        assert.equal(body.message, "OpenCode agent catalog unavailable");
        assert.match(
          JSON.stringify(body.details ?? []),
          /invalid endpoint/,
          "the detail must carry the endpoint validation message",
        );
      } finally {
        await server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

void test(
  "API: GET /api/agents answers 200 when the saved provider has no parsable block in the global opencode config (production 500 regression)",
  async () => {
    // The exact production shape behind the browser-visible 500: a valid saved
    // orchestrator config WITH an endpoint and a saved provider (`strata`),
    // while the global opencode config carries only a DIFFERENT provider block
    // (`metal`). Listing agents never infers, so the catalog must not require a
    // parsable provider block for the saved provider — the endpoint override is
    // not honored here. Under the pre-fix code this shape threw
    // "cannot honor endpoint override (no parsable provider block in the global
    // opencode config)" and answered an unexpected 500.
    const stub = await startCatalogStub();
    (globalThis as { __diakosysSdkStub?: unknown }).__diakosysSdkStub = {
      url: stub.url,
      createServerCalls: 0,
      closeCalls: 0,
    };
    try {
      await withIsolatedEnv(async (apply) => {
        const dir = fakeHome(
          JSON.stringify({
            version: 1,
            endpoint: "http://127.0.0.1:9/v1",
            provider: "strata",
            modelId: "fake-model",
            modelName: "Fake Model",
            agent: "build",
          }),
          // Global opencode config: a parsable block exists, but NOT for the
          // saved provider — configWithEndpoint returns undefined for `strata`.
          JSON.stringify({ providers: { metal: { options: { baseURL: "http://127.0.0.1:9/v1" } } } }),
        );
        apply({
          HOME: dir,
          DIAKOSYS_ORCHESTRATOR_DB: path.join(dir, "api.db"),
          // Pin an explicit model so auto-discovery can never reach the network.
          DIAKOSYS_ORCHESTRATOR_MODEL: "strata/fake-model",
          DIAKOSYS_ENDPOINT: undefined,
          DIAKOSYS_ORCHESTRATOR_PROVIDER: undefined,
          DIAKOSYS_ORCHESTRATOR_MODEL_ID: undefined,
          DIAKOSYS_AUTO_DISCOVERY: "false",
        });
        // No adapter factories: the route takes the production catalog path
        // (resolveConfig -> LiveOpenCodeAdapter -> fake-spawned headless server).
        const server = await createApiServer("127.0.0.1", 0, {
          modelHealth: { disabled: true },
        });
        try {
          const address = server.server.address() as AddressInfo;
          const response = await fetch(`http://127.0.0.1:${address.port}/api/agents`);
          assert.equal(
            response.status,
            200,
            "a saved provider without a global config block must not fail the catalog read",
          );
          const body = (await response.json()) as AgentDescriptor[];
          assert.ok(Array.isArray(body), "the catalog is an array");
          assert.ok(
            body.some((agent) => agent.id === "stub-build"),
            "the catalog carries the agents the headless server exposes",
          );
        } finally {
          await server.close();
          fs.rmSync(dir, { recursive: true, force: true });
        }
      });
    } finally {
      delete (globalThis as { __diakosysSdkStub?: unknown }).__diakosysSdkStub;
      await stub.close();
    }
  },
);