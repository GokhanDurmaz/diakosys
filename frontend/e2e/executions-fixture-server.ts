import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Phase 2E Executions & Agents Playwright suite
 * (e2e/executions.spec.ts and e2e/agents.spec.ts).
 *
 * Those specs assert exact fixture counts, while the other specs create,
 * transition and delete tasks and workflows in the shared E2E database. To keep
 * both groups deterministic this setup seeds a dedicated SQLite file and runs a
 * real backend instance on FIXTURE_PORT; the specs route their /api requests
 * there. The server is the normal `createApiServer`, so the tests exercise the
 * actual execution, stage and agent-catalog endpoints rather than stubs.
 *
 * Fixtures (scripts/seed-executions-e2e.ts):
 *   - "E2E Orchestration Workflow" with 2 stages (Plan -> plan, Build -> build)
 *     and "Cancel Fixture Workflow" with 1 stage (Deploy -> build)
 *   - 9 executions: 2 running, 4 completed, 2 failed, 1 cancelled; one completed
 *     execution has no stage rows and one has a stage with no agent assignment.
 */

const FIXTURE_PORT = 3101;
const FIXTURE_DB = '.executions-e2e.db';

/** Locate the repository root that contains the seed script. */
function repoRoot(): string {
  const here = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));
  const candidates = [
    path.resolve(here, '..', '..'),
    path.resolve(here, '..'),
    path.resolve(process.cwd(), '..'),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'scripts', 'seed-executions-e2e.ts'))) return candidate;
  }
  throw new Error('could not locate scripts/seed-executions-e2e.ts from the Playwright global setup');
}

async function waitForHealth(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return true;
    } catch {
      // server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

export default async function executionsFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const dbPath = path.join(root, FIXTURE_DB);

  const seed = spawn('node', [path.join(root, 'scripts/seed-executions-e2e.ts')], { cwd: root, stdio: 'inherit' });
  await new Promise<void>((resolve, reject) => {
    seed.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`executions fixture seed failed with exit code ${code}`));
    });
  });

  if (await waitForHealth(FIXTURE_PORT, 2_000)) {
    console.log(`[executions-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
    cwd: root,
    env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(FIXTURE_PORT) },
    stdio: 'inherit',
  });

  if (!(await waitForHealth(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`executions fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[executions-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT} (db: ${dbPath})`);

  // Warm the live agent catalog once so the agents suite does not start with
  // several concurrent cold OpenCode adapter startups.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${FIXTURE_PORT}/api/agents`);
      if (response.ok) {
        const agents = await response.json();
        console.log(`[executions-e2e] agent catalog warm-up returned ${agents.length} agent(s)`);
        break;
      }
    } catch {
      // catalog not reachable yet; the suite retries through the UI
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  return () => {
    server.kill();
  };
}
