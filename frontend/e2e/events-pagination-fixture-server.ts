import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Events pagination Playwright suite
 * (e2e/events-pagination.spec.ts).
 *
 * The suite asserts exact page counts (132 records -> 14 pages at size 10, 3 at
 * size 50, 2 at size 100), so it owns its own SQLite file and its own backend
 * instance instead of sharing the analytics fixture, whose counts other specs
 * assert. The server is the normal `createApiServer`, so the tests exercise the
 * real pagination endpoints rather than stubs.
 */

const FIXTURE_PORT = 3114;
const FIXTURE_DB = '.events-pagination-e2e.db';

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
    if (fs.existsSync(path.join(candidate, 'scripts', 'seed-events-pagination-e2e.ts'))) return candidate;
  }
  throw new Error('could not locate scripts/seed-events-pagination-e2e.ts from the Playwright global setup');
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

export default async function eventsPaginationFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const dbPath = path.join(root, FIXTURE_DB);

  const seed = spawn('node', [path.join(root, 'scripts/seed-events-pagination-e2e.ts')], {
    cwd: root,
    stdio: 'inherit',
  });
  await new Promise<void>((resolve, reject) => {
    seed.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`events pagination fixture seed failed with exit code ${code}`));
    });
  });

  if (await waitForHealth(FIXTURE_PORT, 2_000)) {
    console.log(`[events-pagination-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
    cwd: root,
    env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(FIXTURE_PORT) },
    stdio: 'inherit',
  });

  if (!(await waitForHealth(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`events pagination fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(`[events-pagination-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT} (db: ${dbPath})`);

  return () => {
    server.kill();
  };
}
