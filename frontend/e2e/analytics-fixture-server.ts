import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Playwright global setup for the Phase 2D Analytics & Observability suite.
 *
 * analytics.spec.ts asserts exact fixture counts (6 executions, 5 stages, 5
 * tasks, 12 events), while the other specs create, transition and delete tasks
 * against the shared E2E database. To keep both groups deterministic, this
 * setup seeds a dedicated SQLite file and runs an analytics API instance on
 * FIXTURE_PORT; analytics.spec.ts routes every /api/analytics request there.
 */

const FIXTURE_PORT = 3100;
const FIXTURE_DB = '.analytics-e2e.db';

/**
 * Locate the repository root: the directory that contains the seed script.
 * Playwright's bundled global setup does not guarantee a useful `__dirname`,
 * so several candidates are checked.
 */
function repoRoot(): string {
  // Playwright's global setup runs as an ES module, so `import.meta.url` is the
  // reliable way to find this file's directory.
  const here = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));
  const candidates = [
    path.resolve(here, '..', '..'),
    path.resolve(here, '..'),
    path.resolve(process.cwd(), '..'),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'scripts', 'seed-analytics-e2e.ts'))) return candidate;
  }
  throw new Error('could not locate scripts/seed-analytics-e2e.ts from the Playwright global setup');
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

export default async function globalSetup(): Promise<() => void> {
  const root = repoRoot();
  const dbPath = path.join(root, FIXTURE_DB);

  const seed = spawn('node', [path.join(root, 'scripts/seed-analytics-e2e.ts')], { cwd: root, stdio: 'inherit' });
  await new Promise<void>((resolve, reject) => {
    seed.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`analytics fixture seed failed with exit code ${code}`));
    });
  });

  if (await waitForHealth(FIXTURE_PORT, 2_000)) {
    console.log(`[analytics-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
    cwd: root,
    env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, ANALYTICS_E2E_PORT: String(FIXTURE_PORT) },
    stdio: 'inherit',
  });

  if (!(await waitForHealth(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`analytics fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[analytics-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT} (db: ${dbPath})`);

  return () => {
    server.kill();
  };
}
