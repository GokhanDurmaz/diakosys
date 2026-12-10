import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Phase 2F Overview & Backlog Playwright suite
 * (e2e/overview.spec.ts and e2e/backlog.spec.ts).
 *
 * Those specs assert exact task, execution and discovery-run counts, while the
 * other specs create, transition and delete tasks in the shared E2E database.
 * This setup seeds a dedicated SQLite file and runs a real backend instance on
 * FIXTURE_PORT; the specs route their /api requests there, so the pages exercise
 * the actual task, analytics and execution endpoints rather than stubs.
 *
 * Fixtures (scripts/seed-phase2f-e2e.ts):
 *   - 37 tasks with an uneven state distribution (18 BACKLOG, 17 in the other
 *     eight states) so a crowded column can be measured
 *   - 6 workflow executions, 5 of them inside the last 7 days
 *   - 3 discovery runs: running, completed and failed
 */

const FIXTURE_PORT = 3103;
const FIXTURE_DB = '.phase2f-e2e.db';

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
    if (fs.existsSync(path.join(candidate, 'scripts', 'seed-phase2f-e2e.ts'))) return candidate;
  }
  throw new Error('could not locate scripts/seed-phase2f-e2e.ts from the Playwright global setup');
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

export default async function phase2fFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const dbPath = path.join(root, FIXTURE_DB);

  const seed = spawn('node', [path.join(root, 'scripts/seed-phase2f-e2e.ts')], { cwd: root, stdio: 'inherit' });
  await new Promise<void>((resolve, reject) => {
    seed.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`phase2f fixture seed failed with exit code ${code}`));
    });
  });

  if (await waitForHealth(FIXTURE_PORT, 2_000)) {
    console.log(`[phase2f-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
    cwd: root,
    env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(FIXTURE_PORT) },
    stdio: 'inherit',
  });

  if (!(await waitForHealth(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`phase2f fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[phase2f-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT} (db: ${dbPath})`);

  return () => {
    server.kill();
  };
}
