import path from "path";
import { spawn } from "node:child_process";

/**
 * Fixture setup for the model-management Playwright suite
 * (e2e/model-management.spec.ts).
 *
 * The suite owns its own SQLite file and backend instance (port 3115) plus a
 * deterministic fake OpenAI-compatible provider (3116) and a reject-401
 * endpoint (3117). The database is rebuilt from scratch on every run because
 * providers, models, assignments and executions are all mutated by the suite.
 */

const FIXTURE_PORT = 3115;
const PROVIDER_PORT = 3116;

async function waitForReady(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (!health.ok) continue;
      const provider = await fetch(`http://127.0.0.1:${PROVIDER_PORT}/__requests`);
      if (provider.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

export default async function modelManagementFixtureSetup(): Promise<() => void> {
  const root = path.resolve(process.cwd(), '..');

  if (await waitForReady(FIXTURE_PORT, 1_000)) {
    console.log(`[model-management-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/model-management-e2e-server.ts')], {
    cwd: root,
    env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: path.join(root, '.model-management-e2e.db'), E2E_FIXTURE_PORT: String(FIXTURE_PORT) },
    stdio: 'inherit',
  });

  if (!(await waitForReady(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`model-management fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[model-management-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT}`);

  return () => {
    server.kill();
  };
}
