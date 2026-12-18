import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Workflow Monitor Activity Playwright suite
 * (e2e/activity.spec.ts).
 *
 * The suite asserts a deterministic activity timeline, so it gets its own
 * SQLite file and API instance: scripts/activity-e2e-server.ts seeds the
 * fixtures (rich completed history, a running execution, an empty history,
 * task lifecycle fixtures for the Backlog origin UI, and spec-triggered
 * workflows) and runs the real createApiServer with a scripted adapter on
 * FIXTURE_PORT. A control endpoint on CONTROL_PORT publishes malformed
 * `workflow.activity` envelopes on the real event bus.
 *
 * The fixture script re-seeds (recreating the database file) on every start,
 * so a fresh run always begins from the same fixtures.
 */

const FIXTURE_PORT = 3125;
const CONTROL_PORT = 3126;
const FIXTURE_DB = '.activity-e2e.db';

/** Locate the repository root that contains the fixture script. */
function repoRoot(): string {
  const here = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));
  const candidates = [
    path.resolve(here, '..', '..'),
    path.resolve(here, '..'),
    path.resolve(process.cwd(), '..'),
    process.cwd(),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'scripts', 'activity-e2e-server.ts'))) return candidate;
  }
  throw new Error('could not locate scripts/activity-e2e-server.ts from the Playwright global setup');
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

export default async function activityFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const dbPath = path.join(root, FIXTURE_DB);

  if (await waitForHealth(FIXTURE_PORT, 2_000)) {
    console.log(`[activity-e2e] reusing fixture API already listening on ${FIXTURE_PORT}`);
    return () => {};
  }

  const server = spawn('node', [path.join(root, 'scripts/activity-e2e-server.ts')], {
    cwd: root,
    env: {
      ...process.env,
      E2E_FIXTURE_PORT: String(FIXTURE_PORT),
      E2E_ACTIVITY_CONTROL_PORT: String(CONTROL_PORT),
      E2E_FIXTURE_DB: dbPath,
    },
    stdio: 'inherit',
  });

  if (!(await waitForHealth(FIXTURE_PORT, 30_000))) {
    server.kill();
    throw new Error(`activity fixture API did not become healthy on port ${FIXTURE_PORT}`);
  }

  console.log(
    `[activity-e2e] fixture API ready on http://127.0.0.1:${FIXTURE_PORT} (control ${CONTROL_PORT}, db ${dbPath})`,
  );

  return () => {
    server.kill();
  };
}