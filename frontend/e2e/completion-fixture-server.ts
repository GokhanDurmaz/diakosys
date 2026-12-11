import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the completion-workflow suite (e2e/completion.spec.ts).
 *
 * Completing a task changes a real row: the task leaves the active board and a
 * completion event is appended. If the suite shared the Phase 2F fixture
 * database with overview.spec.ts and backlog.spec.ts, those suites' exact
 * counts would drift while the completion tests ran. Each Playwright project
 * therefore gets its own seeded SQLite file and fixture API port:
 *   - chromium desktop -> .completion-desktop-e2e.db on 3107
 *   - chromium laptop  -> .completion-laptop-e2e.db  on 3108
 *   - mobile           -> .completion-mobile-e2e.db  on 3109
 *
 * The fixture data is the Phase 2F seed, so the seeded DONE rows carry result
 * notes that the history list can be asserted against.
 */

const COMPLETION_FIXTURES = [
  { project: 'chromium desktop', port: 3107, db: '.completion-desktop-e2e.db' },
  { project: 'chromium laptop', port: 3108, db: '.completion-laptop-e2e.db' },
  { project: 'mobile', port: 3109, db: '.completion-mobile-e2e.db' },
];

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

export default async function completionFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const servers: Array<{ project: string; server: ReturnType<typeof spawn> }> = [];

  for (const fixture of COMPLETION_FIXTURES) {
    const dbPath = path.join(root, fixture.db);

    const seed = spawn('node', [path.join(root, 'scripts/seed-phase2f-e2e.ts')], {
      cwd: root,
      env: { ...process.env, PHASE2F_E2E_DB: fixture.db },
      stdio: 'inherit',
    });
    await new Promise<void>((resolve, reject) => {
      seed.once('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`completion fixture seed for ${fixture.project} failed with exit code ${code}`));
      });
    });

    if (await waitForHealth(fixture.port, 2_000)) {
      console.log(`[completion-e2e] reusing fixture API already listening on ${fixture.port}`);
      continue;
    }

    const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
      cwd: root,
      env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(fixture.port) },
      stdio: 'inherit',
    });

    if (!(await waitForHealth(fixture.port, 30_000))) {
      server.kill();
      throw new Error(`completion fixture API did not become healthy on port ${fixture.port}`);
    }

    console.log(`[completion-e2e] ${fixture.project} fixture ready on http://127.0.0.1:${fixture.port} (db: ${fixture.db})`);
    servers.push({ project: fixture.project, server });
  }

  return () => {
    for (const { server } of servers) server.kill();
  };
}
