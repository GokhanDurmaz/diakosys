import path from "path";
import { spawn } from "node:child_process";

/**
 * Fixture setup for the workflow-model-integration Playwright suite
 * (e2e/workflow-model-integration.spec.ts, issue #57).
 *
 * The suite owns its own SQLite file and backend instance (port 3119) plus a
 * deterministic fake OpenAI-compatible provider (3120, plus a reject-401
 * endpoint on 3121 and a dead port on 3122). It reuses
 * scripts/model-management-e2e-server.ts with a separate database so the
 * stateful mutations of this suite (assignments, model toggles, executions)
 * can never race the model-management suite sharing port 3115.
 */

const FIXTURE_PORT = 3119;
const PROVIDER_PORT = 3120;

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

export default async function workflowModelFixtureSetup(): Promise<() => void> {
  const root = path.resolve(process.cwd(), '..');

  if (await waitForReady(FIXTURE_PORT, 1_000)) {
    console.log(`[workflow-model-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/model-management-e2e-server.ts')], {
    cwd: root,
    env: {
      ...process.env,
      E2E_FIXTURE_DB: path.join(root, '.workflow-model-e2e.db'),
      E2E_FIXTURE_PORT: String(FIXTURE_PORT),
      E2E_MODEL_PROVIDER_PORT: String(PROVIDER_PORT),
    },
    stdio: 'inherit',
  });

  if (!(await waitForReady(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`workflow-model fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[workflow-model-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT}`);

  return () => {
    server.kill();
  };
}