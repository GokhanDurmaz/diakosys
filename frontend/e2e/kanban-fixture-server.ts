import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Kanban multi-client suite (e2e/kanban-multi-client.spec.ts).
 *
 * Those scenarios create, transition and delete tasks and then compare the
 * column counts before and after. When every Playwright project shares one live
 * database, the desktop run's mutations show up in the mobile run's "before"
 * count and the deltas stop meaning anything. Each project therefore gets its
 * own seeded SQLite file and its own fixture API port:
 *   - chromium desktop -> .kanban-desktop-e2e.db on 3110
 *   - chromium laptop  -> .kanban-laptop-e2e.db  on 3111
 *   - mobile           -> .kanban-mobile-e2e.db  on 3112
 *
 * The fixtures are the Phase 2F seed, so the board starts with a known task set
 * and each scenario can create, transition and delete its own rows.
 */

const KANBAN_FIXTURES = [
  { project: 'chromium desktop', port: 3110, db: '.kanban-desktop-e2e.db' },
  { project: 'chromium laptop', port: 3111, db: '.kanban-laptop-e2e.db' },
  { project: 'mobile', port: 3112, db: '.kanban-mobile-e2e.db' },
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

export default async function kanbanFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const servers: Array<{ project: string; server: ReturnType<typeof spawn> }> = [];

  for (const fixture of KANBAN_FIXTURES) {
    const dbPath = path.join(root, fixture.db);

    const seed = spawn('node', [path.join(root, 'scripts/seed-phase2f-e2e.ts')], {
      cwd: root,
      env: { ...process.env, PHASE2F_E2E_DB: fixture.db },
      stdio: 'inherit',
    });
    await new Promise<void>((resolve, reject) => {
      seed.once('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`kanban fixture seed for ${fixture.project} failed with exit code ${code}`));
      });
    });

    if (await waitForHealth(fixture.port, 2_000)) {
      console.log(`[kanban-e2e] reusing fixture API already listening on ${fixture.port}`);
      continue;
    }

    const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
      cwd: root,
      env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(fixture.port) },
      stdio: 'inherit',
    });

    if (!(await waitForHealth(fixture.port, 30_000))) {
      server.kill();
      throw new Error(`kanban fixture API did not become healthy on port ${fixture.port}`);
    }

    console.log(`[kanban-e2e] ${fixture.project} fixture ready on http://127.0.0.1:${fixture.port} (db: ${fixture.db})`);
    servers.push({ project: fixture.project, server });
  }

  return () => {
    for (const { server } of servers) server.kill();
  };
}
