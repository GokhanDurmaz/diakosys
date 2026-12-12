import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

/**
 * Vite proxy integration for the notification panel.
 *
 * `frontend/vite.config.ts` proxies `/api` to the API process. Every other
 * suite intercepts `/api/**` and sends it to a fixture port, so the proxy itself
 * was never exercised. This spec starts the real entrypoint
 * (`node src/server/api.ts`, the command `npm run server` runs) and a real Vite
 * dev server pointed at it through `DIAKOSYS_API_URL`, then drives the panel
 * through that proxy - the exact request path that produced the reported
 * `GET /api/notifications?limit=20 404`.
 *
 * It runs once, in the desktop project, because the fixture processes are per
 * spec rather than per project.
 */

const PROXY_API_PORT = 3113;
const PROXY_VITE_PORT = 5190;
const FIXTURE_DB = '.notifications-proxy-e2e.db';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const frontendRoot = path.join(repoRoot, 'frontend');

/** A fixture process plus everything it printed, so failures are explainable. */
interface Fixture {
  child: ChildProcess;
  output: () => string;
  exitCode: () => number | null;
}

function startFixture(args: string[], cwd: string, env: Record<string, string>): Fixture {
  const child = spawn('node', args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });

  let exitCode: number | null = null;
  child.on('exit', (code) => {
    exitCode = code;
  });

  return { child, output: () => output, exitCode: () => exitCode };
}

async function waitForUrl(url: string, timeoutMs: number, fixture: Fixture): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // the fixture is not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  throw new Error(
    `fixture at ${url} did not become reachable (exit code ${fixture.exitCode()}):\n${fixture.output()}`,
  );
}

async function request(
  url: string,
  init?: { method?: string; body?: string },
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: init?.method ?? 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: init?.body,
  });
  return { status: response.status, json: await response.json() };
}

test('the notification routes are reachable through the Vite dev proxy', async ({ page }) => {
  test.skip(test.info().project.name !== 'chromium desktop', 'the proxy fixture runs in one project');
  test.setTimeout(180_000);

  const dbPath = path.join(repoRoot, FIXTURE_DB);
  fs.rmSync(dbPath, { force: true });

  const api = startFixture([path.join(repoRoot, 'src', 'server', 'api.ts')], repoRoot, {
    DIAKOSYS_ORCHESTRATOR_DB: dbPath,
    DIAKOSYS_API_PORT: String(PROXY_API_PORT),
  });

  const vite = startFixture(
    [
      path.join(frontendRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--port',
      String(PROXY_VITE_PORT),
      '--host',
      '127.0.0.1',
      '--strictPort',
    ],
    frontendRoot,
    { DIAKOSYS_API_URL: `http://127.0.0.1:${PROXY_API_PORT}` },
  );

  try {
    await waitForUrl(`http://127.0.0.1:${PROXY_API_PORT}/api/health`, 30_000, api);
    const devServer = `http://127.0.0.1:${PROXY_VITE_PORT}`;
    await waitForUrl(`${devServer}/api/health`, 60_000, vite);

    // 1. The request the browser reported as a 404, sent through the proxy.
    const list = await request(`${devServer}/api/notifications?limit=20`);
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ items: [], total: 0, unread: 0, limit: 20, offset: 0 });

    // 2. Pagination validation is enforced on the proxied path too.
    const invalid = await request(`${devServer}/api/notifications?limit=0`);
    expect(invalid.status).toBe(400);

    // 3. Events published through the API arrive as unread notifications.
    for (const title of ['Proxy notification probe A', 'Proxy notification probe B']) {
      const created = await request(`${devServer}/api/tasks`, {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      expect(created.status).toBe(201);
    }

    const withEvents = (await request(`${devServer}/api/notifications?limit=20`))
      .json as { total: number; unread: number; items: Array<{ eventType: string; unread: boolean }> };
    expect(withEvents.total).toBe(2);
    expect(withEvents.unread).toBe(2);
    expect(withEvents.items[0].eventType).toBe('task.created');
    expect(withEvents.items[0].unread).toBe(true);

    // 4. The panel renders what the proxied endpoint returned.
    await page.goto(`${devServer}/overview`);
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-status', 'connected', {
      timeout: 20_000,
    });

    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
    await expect(page.getByTestId('notifications-unread-count')).toContainText('2 unread');
    await expect(page.getByTestId('notification-item')).toHaveCount(2);

    // 5. Mark-all-read goes through the same proxy and the state survives a reload.
    await page.getByTestId('notifications-mark-read').click();
    await expect(page.getByTestId('notifications-unread-count')).toContainText('0 unread');

    const afterMarkRead = (await request(`${devServer}/api/notifications?limit=20`))
      .json as { unread: number; items: Array<{ readAt: number | null }> };
    expect(afterMarkRead.unread).toBe(0);
    expect(afterMarkRead.items.every((item) => typeof item.readAt === 'number')).toBe(true);

    await page.reload();
    await page.getByTestId('notifications-button').click();
    await expect(page.getByTestId('notifications-panel')).toBeVisible();
    await expect(page.getByTestId('notifications-unread-count')).toContainText('0 unread');

    // 6. An event arriving after mark-read is unread again.
    const created = await request(`${devServer}/api/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title: 'Proxy notification probe C' }),
    });
    expect(created.status).toBe(201);

    const latest = (await request(`${devServer}/api/notifications?limit=20`))
      .json as { unread: number; total: number };
    expect(latest.unread).toBe(1);
    expect(latest.total).toBe(3);
  } finally {
    vite.child.kill('SIGTERM');
    api.child.kill('SIGTERM');
  }
});
