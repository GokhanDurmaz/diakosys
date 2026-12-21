import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {resolveConfig, resolveEndpoint, DEFAULT_PROVIDER, DEFAULT_MODEL_ID, getDefaultEndpoint, DEFAULT_TASK_LEASE_TTL_MS} from "../src/config.ts";

/**
 * Keep every config resolution independent from the developer's real HOME.
 * Without this, a global `~/.config/opencode/opencode.json` silently changes
 * the provider/model defaults these tests assert.
 */
const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-config-home-"));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = ISOLATED_HOME;
after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

async function withUserConfig(content: string, fn: () => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-home-"));
  const file = path.join(dir, ".config", "diakosys", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  try {
    await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const names = [
    "DIAKOSYS_ENDPOINT",
    "DIAKOSYS_ORCHESTRATOR_MODEL",
    "DIAKOSYS_ORCHESTRATOR_PROVIDER",
    "DIAKOSYS_ORCHESTRATOR_MODEL_ID",
    "DIAKOSYS_ORCHESTRATOR_PROJECT_DIR",
    "DIAKOSYS_PROJECT_DIR",
    "DIAKOSYS_ORCHESTRATOR_PORT",
    "DIAKOSYS_ORCHESTRATOR_STARTUP_TIMEOUT_MS",
    "DIAKOSYS_ORCHESTRATOR_PROMPT_TIMEOUT_MS",
    "DIAKOSYS_ORCHESTRATOR_AGENT",
    "DIAKOSYS_ORCHESTRATOR_DISCOVERY_TIMEOUT_MS",
    "DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_PROPOSALS",
    "DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_AREAS",
    "DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS",
    "DIAKOSYS_ORCHESTRATOR_LOCK_TTL_MS",
    "DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS",
    "DIAKOSYS_ORCHESTRATOR_RETRY_BASE_MS",
    "DIAKOSYS_ORCHESTRATOR_RETRY_MAX_MS",
    "DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START",
    "DIAKOSYS_ORCHESTRATOR_RECOVERY_INTERVAL_MS",
  ];
  const saved = new Map(names.map((n) => [n, process.env[n]]));
  try {
    for (const [n, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
    await fn();
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

void test("defaults resolve to the MiMo configuration", async () => {
  // Clean any existing config file to avoid stale state
  const configPath = path.join(process.env.HOME ?? ".", ".config", "diakosys", "config.json");
  if (fs.existsSync(configPath)) {
    fs.rmSync(configPath, { force: true });
  }

  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_PROJECT_DIR: "/repo",
      DIAKOSYS_ORCHESTRATOR_PROMPT_TIMEOUT_MS: undefined,
      DIAKOSYS_ORCHESTRATOR_PORT: undefined,
      DIAKOSYS_AUTO_DISCOVERY: "false",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.provider, DEFAULT_PROVIDER);
      assert.equal(c.modelId, DEFAULT_MODEL_ID);
      assert.equal(c.model, `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID}`);
      assert.equal(c.endpoint, getDefaultEndpoint());
      assert.equal(c.projectDirectory, "/repo");
      assert.equal(c.port, 4096);
      assert.equal(c.taskLeaseTtlMs, DEFAULT_TASK_LEASE_TTL_MS);
      assert.equal(c.agent, undefined);
    },
  );
});

void test("explicit full model string wins over provider/model-id pair", async () => {
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_MODEL: "Qwen-Mimo/Admin/model.gguf",
      DIAKOSYS_ORCHESTRATOR_PROVIDER: "Other",
      DIAKOSYS_ORCHESTRATOR_MODEL_ID: "ignored.gguf",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.provider, "Qwen-Mimo");
      assert.equal(c.modelId, "Admin/model.gguf");
      assert.equal(c.model, "Qwen-Mimo/Admin/model.gguf");
    },
  );
});

void test("provider + model-id pair is honored without a full model string", async () => {
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_MODEL: undefined,
      DIAKOSYS_ORCHESTRATOR_PROVIDER: "Prov",
      DIAKOSYS_ORCHESTRATOR_MODEL_ID: "sub/other.gguf",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.provider, "Prov");
      assert.equal(c.modelId, "sub/other.gguf");
      assert.equal(c.model, "Prov/sub/other.gguf");
    },
  );
});

void test("numeric env overrides are parsed and validated", async () => {
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_PORT: "4099",
      DIAKOSYS_ORCHESTRATOR_PROMPT_TIMEOUT_MS: "900000",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.port, 4099);
      // no per-prompt deadline remains: the env var is inert and the lease
      // keeps its standalone default, regardless of the dropped value
      assert.equal(c.taskLeaseTtlMs, DEFAULT_TASK_LEASE_TTL_MS);
    },
  );
  await withEnv({ DIAKOSYS_ORCHESTRATOR_PORT: "zero" }, async () => {
    await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_PORT/);
  });
  await withEnv({ DIAKOSYS_ORCHESTRATOR_STARTUP_TIMEOUT_MS: "-5" }, async () => {
    await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_STARTUP_TIMEOUT_MS/);
  });
});

void test("project directory precedence and agent passthrough", async () => {
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_PROJECT_DIR: undefined,
      DIAKOSYS_PROJECT_DIR: undefined,
      DIAKOSYS_ORCHESTRATOR_AGENT: "build",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.projectDirectory, process.cwd());
      assert.equal(c.agent, "build");
    },
  );
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_PROJECT_DIR: "/first",
      DIAKOSYS_PROJECT_DIR: "/second",
    },
    async () => {
      assert.equal((await resolveConfig()).projectDirectory, "/first");
    },
  );
});

void test("endpoint precedence: env > config file > default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-home-"));
  const cfg = path.join(dir, ".config", "diakosys", "config.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ endpoint: "http://localhost:9090/v1" }));
  const previousHome = process.env.HOME;
  const previousEndpoint = process.env.DIAKOSYS_ENDPOINT;
  process.env.HOME = dir;
  try {
    assert.equal(resolveEndpoint(), "http://localhost:9090/v1", "config file endpoint is honored");
    process.env.DIAKOSYS_ENDPOINT = "http://localhost:9100/v1";
    assert.equal(resolveEndpoint(), "http://localhost:9100/v1", "DIAKOSYS_ENDPOINT beats the config file");
    delete process.env.DIAKOSYS_ENDPOINT;
    assert.equal(resolveEndpoint(), "http://localhost:9090/v1", "config file endpoint is honored once env is unset");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousEndpoint === undefined) delete process.env.DIAKOSYS_ENDPOINT;
    else process.env.DIAKOSYS_ENDPOINT = previousEndpoint;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

void test("endpoint from the user config file is honored", async () => {
  await withUserConfig(
    JSON.stringify({ endpoint: "http://localhost:9090/v1", apiKey: "should-not-appear" }),
    async () => {
      const c = await resolveConfig();
      assert.equal(c.endpoint, "http://localhost:9090/v1");
      assert.equal(c.model, `${DEFAULT_PROVIDER}/${DEFAULT_MODEL_ID}`);
    },
  );
});

void test("malformed user config fails explicitly instead of silently falling back", async () => {
  await withUserConfig("{ not valid json", () => {
    assert.throws(() => resolveEndpoint(), /malformed/);
  });
  await withUserConfig("null", () => {
    assert.throws(() => resolveEndpoint(), /must be a JSON object/);
  });
  await withUserConfig("[]", () => {
    assert.throws(() => resolveEndpoint(), /JSON object/);
  });
});

void test("invalid endpoint values fail explicitly instead of silently falling back", async () => {
  await withUserConfig(JSON.stringify({ endpoint: "not a url" }), () => {
    assert.throws(() => resolveEndpoint(), /invalid endpoint/);
  });
  await withUserConfig(JSON.stringify({ endpoint: "relative/path" }), () => {
    assert.throws(() => resolveEndpoint(), /invalid endpoint/);
  });
  await withEnv({ DIAKOSYS_ENDPOINT: "localhost" }, () => {
    assert.throws(() => resolveEndpoint(), /invalid endpoint/);
  });
  await withEnv({ DIAKOSYS_ENDPOINT: "://bad" }, () => {
    assert.throws(() => resolveEndpoint(), /invalid endpoint/);
  });
  // Non-string endpoint values are rejected, not coerced or silently skipped.
  await withUserConfig(JSON.stringify({ endpoint: null }), () => {
    assert.throws(() => resolveEndpoint(), /non-empty string/);
  });
  await withUserConfig(JSON.stringify({ endpoint: 42 }), () => {
    assert.throws(() => resolveEndpoint(), /non-empty string/);
  });
  await withUserConfig(JSON.stringify({ endpoint: [] }), () => {
    assert.throws(() => resolveEndpoint(), /non-empty string/);
  });
  await withUserConfig(JSON.stringify({ endpoint: { host: "localhost" } }), () => {
    assert.throws(() => resolveEndpoint(), /non-empty string/);
  });
  await withUserConfig(JSON.stringify({ endpoint: "" }), () => {
    assert.throws(() => resolveEndpoint(), /must not be empty/);
  });
});

void test("config file endpoint and provider settings are preserved when injecting", async () => {
  await withUserConfig(
    JSON.stringify({
      endpoint: "http://localhost:9090/v1",
      model: {
        provider: {
          "Qwen-Mimo": {
            npm: "@ai-sdk/openai-compatible",
            name: "Qwen-Mimo",
            options: { baseURL: "http://localhost:8080/v1", apiKey: "legacy-key" },
          },
        },
      },
    }),
    async () => {
      const c = await resolveConfig();
      assert.equal(c.endpoint, "http://localhost:9090/v1");
    },
  );
});

void test("the task lease is a standalone constant and the lock is derived from it", async () => {
  // With no per-prompt deadline left, the lease no longer derives from prompt
  // or discovery timeouts; it is a standalone constant (overridable via
  // DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS) and the lock is sized from it.
  await withEnv({}, async () => {
    const c = await resolveConfig();
    assert.equal(c.taskLeaseTtlMs, 1_200_000);
    assert.equal(c.lockTtlMs, 2_400_000); // 2 × the lease
  });
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS: "5000",
      DIAKOSYS_ORCHESTRATOR_LOCK_TTL_MS: "30000",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.taskLeaseTtlMs, 5_000);
      assert.equal(c.lockTtlMs, 30_000);
    },
  );
});

void test("discovery limits and retry policy env overrides are parsed and validated", async () => {
  await withEnv(
    {
      DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_PROPOSALS: "7",
      DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_AREAS: "2",
      DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS: "5",
      DIAKOSYS_ORCHESTRATOR_RETRY_BASE_MS: "250",
      DIAKOSYS_ORCHESTRATOR_RETRY_MAX_MS: "1000",
    },
    async () => {
      const c = await resolveConfig();
      assert.equal(c.discoveryMaxProposals, 7);
      assert.equal(c.discoveryMaxAreas, 2);
      assert.deepEqual(c.retry, { maxAttempts: 5, baseMs: 250, maxMs: 1000 });
    },
  );
  await withEnv({ DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS: "-1" }, async () => {
    await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS/);
  });
  await withEnv({ DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_AREAS: "0" }, async () => {
    await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_DISCOVERY_MAX_AREAS/);
  });
});

void test("recoverOnStart parses booleans strictly", async () => {
  await withEnv({}, async () => {
    const c = await resolveConfig();
    assert.equal(c.recoverOnStart, true); // default: recover at cycle start
  });
  for (const truthy of ["1", "true", "yes", "on"]) {
    await withEnv({ DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START: truthy }, async () => {
      const c = await resolveConfig();
      assert.equal(c.recoverOnStart, true, `value: ${truthy}`);
    });
  }
  for (const falsy of ["0", "false", "no", "off"]) {
    await withEnv({ DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START: falsy }, async () => {
      const c = await resolveConfig();
      assert.equal(c.recoverOnStart, false, `value: ${falsy}`);
    });
  }
  await withEnv({ DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START: "maybe" }, async () => {
    await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_RECOVER_ON_START/);
  });
});

void test("recovery interval defaults to 30s and rejects non-positive values", async () => {
  await withEnv({}, async () => {
    const c = await resolveConfig();
    assert.equal(c.recoveryCheckIntervalMs, 30_000);
  });
  await withEnv({ DIAKOSYS_ORCHESTRATOR_RECOVERY_INTERVAL_MS: "5000" }, async () => {
    const c = await resolveConfig();
    assert.equal(c.recoveryCheckIntervalMs, 5_000);
  });
  for (const bad of ["0", "-1", "not-a-number"]) {
    await withEnv({ DIAKOSYS_ORCHESTRATOR_RECOVERY_INTERVAL_MS: bad }, async () => {
      await assert.rejects(() => resolveConfig(), /DIAKOSYS_ORCHESTRATOR_RECOVERY_INTERVAL_MS/);
    });
  }
});

void test("execution policy resolves env > config file > default", async () => {
  await withUserConfig(
    JSON.stringify({
      taskLeaseTtlMs: 5_000,
      startupTimeoutMs: 9_000,
      recoveryCheckIntervalMs: 1_500,
      recoverOnStart: false,
      discoveryMaxProposals: 7,
      discoveryMaxAreas: 2,
      retry: { maxAttempts: 5, baseMs: 250, maxMs: 1_000 },
    }),
    async () => {
      const c = await resolveConfig({ autoDiscover: false });
      assert.equal(c.taskLeaseTtlMs, 5_000, "saved lease is honored");
      assert.equal(c.startupTimeoutMs, 9_000);
      assert.equal(c.recoveryCheckIntervalMs, 1_500);
      assert.equal(c.recoverOnStart, false);
      assert.equal(c.discoveryMaxProposals, 7);
      assert.equal(c.discoveryMaxAreas, 2);
      assert.deepEqual(c.retry, { maxAttempts: 5, baseMs: 250, maxMs: 1_000 });
    },
  );

  // Environment still wins over the saved file; unset env falls back to it.
  await withUserConfig(
    JSON.stringify({ taskLeaseTtlMs: 5_000, retry: { maxAttempts: 5, baseMs: 250, maxMs: 1_000 } }),
    () =>
      withEnv(
        {
          DIAKOSYS_ORCHESTRATOR_LEASE_TTL_MS: "7000",
          DIAKOSYS_ORCHESTRATOR_RETRY_MAX_ATTEMPTS: "2",
        },
        async () => {
          const c = await resolveConfig({ autoDiscover: false });
          assert.equal(c.taskLeaseTtlMs, 7_000, "env beats the saved file");
          assert.equal(c.retry.maxAttempts, 2);
          assert.equal(c.retry.baseMs, 250, "unset env falls back to the saved file");
        },
      ),
  );
});

void test("malformed saved execution policy fails explicitly instead of silently defaulting", async () => {
  await withUserConfig(JSON.stringify({ taskLeaseTtlMs: "abc" }), async () => {
    await assert.rejects(() => resolveConfig({ autoDiscover: false }), /taskLeaseTtlMs/);
  });
  await withUserConfig(
    JSON.stringify({ retry: { maxAttempts: 3, baseMs: 5_000, maxMs: 1_000 } }),
    async () => {
      await assert.rejects(() => resolveConfig({ autoDiscover: false }), /retry\.maxMs/);
    },
  );
  await withUserConfig(JSON.stringify({ recoverOnStart: "yes" }), async () => {
    await assert.rejects(() => resolveConfig({ autoDiscover: false }), /recoverOnStart/);
  });
});
