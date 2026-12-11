import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'path';

/**
 * Fixture setup for the Phase 2G navigation suite (e2e/navigation.spec.ts).
 *
 * The notification assertions count events delivered over the live SSE stream.
 * If every Playwright project shared one fixture database, the probe tasks
 * created by the desktop run would show up in the mobile run's notification
 * panel and the "mark all read" assertion would race with those events. Each
 * project therefore gets its own seeded SQLite file and its own fixture API
 * port:
 *   - chromium desktop -> .navigation-desktop-e2e.db on 3104
 *   - chromium laptop  -> .navigation-laptop-e2e.db  on 3105
 *   - mobile           -> .navigation-mobile-e2e.db  on 3106
 *
 * The fixture data is the Phase 2F seed, so search results are the same
 * deterministic task titles in every project.
 */

const NAVIGATION_FIXTURES = [
  { project: 'chromium desktop', port: 3104, db: '.navigation-desktop-e2e.db' },
  { project: 'chromium laptop', port: 3105, db: '.navigation-laptop-e2e.db' },
  { project: 'mobile', port: 3106, db: '.navigation-mobile-e2e.db' },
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

export default async function navigationFixtureSetup(): Promise<() => void> {
  const root = repoRoot();
  const servers: Array<{ project: string; server: ReturnType<typeof spawn> }> = [];

  for (const fixture of NAVIGATION_FIXTURES) {
    const dbPath = path.join(root, fixture.db);

    const seed = spawn('node', [path.join(root, 'scripts/seed-phase2f-e2e.ts')], {
      cwd: root,
      env: { ...process.env, PHASE2F_E2E_DB: fixture.db },
      stdio: 'inherit',
    });
    await new Promise<void>((resolve, reject) => {
      seed.once('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`navigation fixture seed for ${fixture.project} failed with exit code ${code}`));
      });
    });

    if (await waitForHealth(fixture.port, 2_000)) {
      console.log(`[navigation-e2e] reusing fixture API already listening on ${fixture.port}`);
      continue;
    }

    const server = spawn('node', [path.join(root, 'scripts/analytics-e2e-server.ts')], {
      cwd: root,
      env: { ...process.env, DIAKOSYS_ORCHESTRATOR_DB: dbPath, E2E_FIXTURE_PORT: String(fixture.port) },
      stdio: 'inherit',
    });

    if (!(await waitForHealth(fixture.port, 30_000))) {
      server.kill();
      throw new Error(`navigation fixture API did not become healthy on port ${fixture.port}`);
    }

    console.log(`[navigation-e2e] ${fixture.project} fixture ready on http://127.0.0.1:${fixture.port} (db: ${fixture.db})`);
    servers.push({ project: fixture.project, server });
  }

  return () => {
    for (const { server } of servers) server.kill();
  };
}
