import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * Hermetic default-endpoint tests.
 *
 * `src/defaults.ts` may infer a default endpoint from the developer's global
 * `~/.config/opencode/opencode.json`. These assertions describe the documented
 * fallback when no such file exists, so HOME must be redirected before the
 * module is loaded. Keeping this in its own test file guarantees a fresh module
 * graph (the test runner isolates files in separate processes).
 */
void test("endpoint default is the local llama.cpp server when no config exists", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-config-default-"));
  const saved = {
    HOME: process.env.HOME,
    DIAKOSYS_ENDPOINT: process.env.DIAKOSYS_ENDPOINT,
    DIAKOSYS_ORCHESTRATOR_MODEL: process.env.DIAKOSYS_ORCHESTRATOR_MODEL,
    DIAKOSYS_ORCHESTRATOR_PROVIDER: process.env.DIAKOSYS_ORCHESTRATOR_PROVIDER,
    DIAKOSYS_ORCHESTRATOR_MODEL_ID: process.env.DIAKOSYS_ORCHESTRATOR_MODEL_ID,
    DIAKOSYS_AUTO_DISCOVERY: process.env.DIAKOSYS_AUTO_DISCOVERY,
  };

  process.env.HOME = home;
  delete process.env.DIAKOSYS_ENDPOINT;
  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL;
  delete process.env.DIAKOSYS_ORCHESTRATOR_PROVIDER;
  delete process.env.DIAKOSYS_ORCHESTRATOR_MODEL_ID;
  process.env.DIAKOSYS_AUTO_DISCOVERY = "false";

  try {
    const config = await import("../src/config.ts");
    assert.equal(config.getDefaultEndpoint(), "http://localhost:8082/v1");
    assert.equal(config.resolveEndpoint(), "http://localhost:8082/v1");
    assert.equal((await config.resolveConfig()).endpoint, "http://localhost:8082/v1");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
